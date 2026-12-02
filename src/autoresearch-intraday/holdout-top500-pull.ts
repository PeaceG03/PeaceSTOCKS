/**
 * Targeted point-in-time top-500 10-minute pull for the ONE-SHOT sealed holdout (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.10).
 *
 * What it fetches: for each of the three holdout ranges (2026-07-01_2026-08-31, 2026-09-01_2026-10-31, 2026-11-01_2026-12-31) the
 * union of the PIT top-500 universes of every warmup + holdout session (2026-07-01 .. 2026-11-20) that the holdout cache needs, plus the
 * SPY benchmark id. The sets come from `holdoutRangeNeeds` (md-holdout-data.ts: `loadHoldoutDaily` + `holdoutUniverses` + `pitRangeNeeds`)
 * on the stored May..Nov 2026 daily bars, so the pull asks for exactly the names `syncHoldoutData` will read, and each universe uses
 * only daily sessions strictly before its date (zero lookahead).
 *
 * How: the SAME chain code path as the ten-minute history / the 2024-10 one-off: `universeForTenMinRange` (ticker spans from the
 * master, one span per security from its first to its last stored daily session inside [range start or 2026-07-01, range end or
 * 2026-11-20], so the open Nov..Dec range asks Massive for 2026-11-01..2026-11-20 only and never for a future bar) ->
 * `writeTenMinRangeReplyDust` -> `MassiveMarketProvider.getTenMinuteRangeReplies` (the existing `/v2/aggs/ticker/{t}/range/10/minute`
 * endpoint, `adjusted=false`, every page's exact reply bytes: extended hours, vw, n, volumes, request_id) -> Reply Dust pages
 * (pinned zstd 1.5.7, level 19, the pinned dictionary) -> sealed manifest. No new endpoint, no field dropped.
 *
 * Where: ONLY under `intraday-holdout-top500/ranges/<from>_<to>/` (the Reply Dust helpers write canonical keys; `holdoutSourceStore`
 * re-roots exactly the three holdout range folders, and `top500WriteGuard` refuses every PUT whose physical key is outside
 * `intraday-holdout-top500/` and every overwrite). Nothing is ever written to `permanent/` or any full-market prefix.
 *
 * Resumable / idempotent: a sealed range manifest is skipped (alreadySealed); otherwise every stored page is listed and verified, and a
 * verified fetch is never re-requested (the writer's resume-by-verify). Each fetched security is persisted before the next request, so
 * a budget stop or a crash loses at most one request; a re-dispatch resumes.
 *
 * Pacing: 12.5 s between Massive requests (4.8 / min, the same spacing as the history chain and the one-off), a pause while a
 * scanner run is active or in a scan guard window (shared Massive key), a clean stop at the time budget (default 5 h 15 min).
 * Logs: counts / PASS-FAIL only. No tickers, no security ids, no prices, no URLs, no secrets.
 */
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SecurityMasterRecord, TenMinuteRangeReply } from "../contracts";
import type { ReplyDustStore } from "../intraday-reply-dust";
import { MassiveMarketProvider } from "../massive-provider";
import { R2ObjectClient } from "../object-store";
import { assertPinnedZstdForWriting } from "../reply-dust-pin";
import { createScanYieldCheck, isScanCheckFailure } from "../scan-yield";
import { universeForTenMinRange } from "../tenmin-history";
import {
  readTenMinRangeManifest,
  TENMIN_DELISTED_COVERAGE_MISSING,
  type TenMinRangeGapEntry,
  type TenMinRangePlannedFetch,
} from "../tenmin-range-reply-dust";
import { writeTenMinRangeReplyDust } from "../tenmin-range-reply-dust";
import { HOLDOUT_END } from "./constants";
import type { IntradayDaily, IntradaySyncReader } from "./data";
import { UNIVERSE_SIZE } from "./constants";
import { HOLDOUT_TOP500_PREFIX, HOLDOUT_WARMUP_START, holdoutRangeNeeds, holdoutSourceStore, loadHoldoutDaily, syncHoldoutDailyInputs } from "./md-holdout-data";

export const TOP500_PULL = "INTRADAY_HOLDOUT_TOP500_PULL";
export const TOP500_SPACING_MS = 12_500;
export const TOP500_DEFAULT_BUDGET_MS = 5 * 3_600_000 + 15 * 60_000;
export const TOP500_PAUSE_MS = 60_000;
const fail = (why: string): never => {
  throw new Error(`${TOP500_PULL}:${why}`);
};

/** Message class only (text before the first ':' or space): logs never carry tickers, keys or URLs. */
export function errorClass(e: unknown): string {
  const m = String((e as Error)?.message ?? e);
  return (m.split(/[:\s]/u)[0] || "ERROR").slice(0, 60);
}

/** TOP500_BUDGET_MS: unset / blank -> default; otherwise plain digits, 1 ms .. 5 h 20 min (inside the 330-minute job). Fail closed. */
export function parseTop500BudgetMs(input: string | undefined): number {
  const s = input?.trim();
  if (!s) return TOP500_DEFAULT_BUDGET_MS;
  if (!/^\d{1,8}$/u.test(s) || Number(s) < 1 || Number(s) > 320 * 60_000) return fail("budget-ms");
  return Number(s);
}

type RawStore = { get(k: string): Promise<Uint8Array | undefined>; head(k: string): Promise<unknown>; list(p: string): Promise<string[]>; put(k: string, b: Uint8Array, m?: Record<string, string>): Promise<unknown> };

/**
 * Hard write-prefix guard on the PHYSICAL R2 client: every PUT must be under `intraday-holdout-top500/` (no `..`, no leading `/`) and
 * must not overwrite an existing object; dry runs refuse every PUT. Reads are passed through.
 */
export function top500WriteGuard(r2: RawStore, opts: { dry?: boolean; onPut?: () => void } = {}): ReplyDustStore {
  return {
    get: (k) => r2.get(k),
    head: (k) => r2.head(k) as never,
    list: (p) => r2.list(p),
    async put(k, b, m) {
      if (opts.dry) return fail("dry-run-put");
      if (typeof k !== "string" || !k.startsWith(`${HOLDOUT_TOP500_PREFIX}/`) || k.includes("..") || k.includes("\\") || k.includes("//")) return fail("put-outside-prefix");
      if (await r2.head(k)) return fail("would-overwrite");
      opts.onPut?.();
      await r2.put(k, b, m as Record<string, string> | undefined);
    },
  };
}

/** The canonical-key store the Reply Dust writer uses: holdout range folders re-rooted under the top-500 prefix, behind the write guard. */
export function top500Store(r2: RawStore, opts: { dry?: boolean; onPut?: () => void } = {}): ReplyDustStore {
  return holdoutSourceStore(top500WriteGuard(r2, opts), "top500");
}

export interface Top500RangePlan {
  calendarFrom: string;
  calendarTo: string;
  /** Massive request window: [max(range start, 2026-07-01), min(range end, 2026-11-20)]. */
  fetchFrom: string;
  fetchTo: string;
  needed: number;
  fetches: TenMinRangePlannedFetch[];
  gaps: TenMinRangeGapEntry[];
  securityLink: { status: "PROVISIONAL"; source: string };
}

/**
 * Per-range fetch plan from the shared PIT needs. Ticker spans: `universeForTenMinRange` (the chain's own planner) restricted to the
 * needed ids; the SPY benchmark (often absent from the stock daily bars) is planned over the whole window with its current ticker.
 */
export function planTop500Pull(daily: IntradayDaily, n = UNIVERSE_SIZE, nowIso = new Date().toISOString()): { plans: Top500RangePlan[]; universeNames: number } {
  const { ranges, needs, universeNames } = holdoutRangeNeeds(daily, n);
  const byId = new Map(daily.master.map((s) => [s.securityId, s] as const));
  const plans = ranges.map((r, ri): Top500RangePlan => {
    const fetchFrom = r.calendarFrom > HOLDOUT_WARMUP_START ? r.calendarFrom : HOLDOUT_WARMUP_START;
    const fetchTo = r.calendarTo < HOLDOUT_END ? r.calendarTo : HOLDOUT_END;
    if (!(fetchFrom <= fetchTo) || fetchTo > HOLDOUT_END) return fail("fetch-window");
    const ids = new Set(needs[ri]);
    const index = new Map<string, Set<string>>();
    for (const d of daily.sessions) {
      if (d < fetchFrom || d > fetchTo) continue;
      for (const row of daily.bySession.get(d) ?? []) {
        if (!ids.has(row.securityId)) continue;
        let set = index.get(row.securityId);
        if (!set) index.set(row.securityId, (set = new Set()));
        set.add(d);
      }
    }
    const securities = [...ids].map((id) => byId.get(id)).filter((s): s is SecurityMasterRecord => !!s);
    const u = universeForTenMinRange(securities, index as never, fetchFrom, fetchTo, { nowIso });
    if (u.missingSessions.length) return fail(`daily-coverage-hole:${r.calendarFrom}_${r.calendarTo}:${u.missingSessions.length}`);
    const fetches = [...u.fetches];
    if (daily.spyId && !fetches.some((f) => f.securityId === daily.spyId)) {
      const spy = byId.get(daily.spyId);
      if (spy?.currentSymbol) fetches.push({ securityId: daily.spyId, symbol: spy.currentSymbol, fetchFrom, fetchTo });
    }
    for (const f of fetches) if (f.fetchFrom < fetchFrom || f.fetchTo > fetchTo || f.fetchTo > HOLDOUT_END) return fail("fetch-span-outside-window");
    return { calendarFrom: r.calendarFrom, calendarTo: r.calendarTo, fetchFrom, fetchTo, needed: ids.size, fetches, gaps: u.gaps, securityLink: { status: u.securityLink, source: u.linkSource } };
  });
  return { plans, universeNames };
}

export interface Top500PullDeps {
  /** Read-only reader for the daily inputs (master, splits, daily months). */
  reader: IntradaySyncReader;
  /** Physical R2 client for the top-500 prefix (wrapped by the write guard here). */
  r2: RawStore;
  fetchPages: (security: { securityId: string; symbol: string }, from: string, to: string) => Promise<TenMinuteRangeReply[]>;
  workDir: string;
  dry?: boolean;
  budgetMs?: number;
  n?: number;
  clock?: () => number;
  /** Scanner yield check (undefined reason = go on). A failed check stops the run cleanly (resumable). */
  scanCheck?: () => Promise<string | undefined>;
  sleep?: (ms: number) => Promise<void>;
  log?: (s: string) => void;
  out?: (k: string, v: string | number) => void;
}

export type Top500Result = "sealed" | "budget" | "dry" | "stopped" | "fatal";

/** One pull run over the three ranges (in order). Returns the overall result; every count logged is aggregate. */
export async function runTop500Pull(deps: Top500PullDeps): Promise<{ result: Top500Result; ranges: Array<Record<string, number | string>> }> {
  const log = deps.log ?? ((s: string) => console.log(`${new Date().toISOString()} ${s}`));
  const out = deps.out ?? (() => {});
  const clock = deps.clock ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const budgetMs = deps.budgetMs ?? TOP500_DEFAULT_BUDGET_MS;
  const t0 = clock();
  if (!deps.dry) assertPinnedZstdForWriting();
  const phase1 = await syncHoldoutDailyInputs({ reader: deps.reader, dest: join(deps.workDir, "daily") });
  const daily = await loadHoldoutDaily(join(deps.workDir, "daily"));
  const { plans, universeNames } = planTop500Pull(daily, deps.n ?? UNIVERSE_SIZE);
  log(`plan: dailyMonths=${phase1.dailyMonths} universeNames=${universeNames} ranges=${plans.length} ${plans.map((p) => `[${p.calendarFrom}_${p.calendarTo} window=${p.fetchFrom}..${p.fetchTo} needed=${p.needed} planned=${p.fetches.length} gaps=${p.gaps.length}]`).join(" ")}`);
  out("planned_fetches", plans.reduce((a, p) => a + p.fetches.length, 0));
  let puts = 0;
  const store = top500Store(deps.r2, { dry: !!deps.dry, onPut: () => void (puts += 1) });
  if (deps.dry) {
    for (const p of plans) {
      const sealed = !!(await readTenMinRangeManifest(store, p.calendarFrom, p.calendarTo, { allowEmpty: true }).catch(() => undefined));
      log(`dry: ${p.calendarFrom}_${p.calendarTo} sealed=${sealed} planned=${p.fetches.length}`);
    }
    log("DRY PASS (no Massive requests, no PUTs)");
    return { result: "dry", ranges: plans.map((p) => ({ range: `${p.calendarFrom}_${p.calendarTo}`, planned: p.fetches.length })) };
  }
  let stopReason: string | undefined;
  let requests = 0;
  const shouldYield = async (): Promise<string | undefined> => {
    let paused = false;
    for (;;) {
      if (clock() - t0 >= budgetMs) return (stopReason = "BUDGET");
      const reason = deps.scanCheck ? await deps.scanCheck() : undefined;
      if (!reason) break;
      if (isScanCheckFailure(reason)) return (stopReason = "SCAN_CHECK_FAILED");
      if (!paused) log("pause: scanner active or scan guard window");
      paused = true;
      await sleep(TOP500_PAUSE_MS);
    }
    if (paused) log("resume");
    return undefined;
  };
  const fetchPages = async (sec: { securityId: string; symbol: string }, from: string, to: string): Promise<TenMinuteRangeReply[]> => {
    if (to > HOLDOUT_END || from < HOLDOUT_WARMUP_START) return fail("request-outside-holdout-window");
    requests += 1;
    const pages = await deps.fetchPages(sec, from, to);
    if (requests % 50 === 0) log(`progress: requests=${requests} puts=${puts}`);
    return pages;
  };
  const rangeReports: Array<Record<string, number | string>> = [];
  let allSealed = true;
  for (const p of plans) {
    const res = await writeTenMinRangeReplyDust({
      store,
      root: join(deps.workDir, "progress"),
      provider: "massive-stocks",
      from: p.calendarFrom,
      to: p.calendarTo,
      fetches: p.fetches,
      initialGaps: p.gaps,
      securityLink: p.securityLink,
      delistedCoverage: TENMIN_DELISTED_COVERAGE_MISSING,
      shouldYield,
      fetchPages,
    });
    const rep = {
      range: `${p.calendarFrom}_${p.calendarTo}`,
      planned: p.fetches.length,
      sealed: res.sealed ? 1 : 0,
      alreadySealed: res.alreadySealed ? 1 : 0,
      written: res.fetchesWritten,
      resumed: res.fetchesResumed,
      stored: res.fetchesStored,
      gaps: res.gaps.length,
      massiveRequests: res.massiveRequests,
    };
    rangeReports.push(rep);
    log(`range ${rep.range}: sealed=${rep.sealed} alreadySealed=${rep.alreadySealed} written=${rep.written} resumed=${rep.resumed} stored=${rep.stored} gaps=${rep.gaps} massiveRequests=${rep.massiveRequests} puts=${puts}${res.outageStop ? " outage=yes" : ""}`);
    if (res.sealed) {
      const m = await readTenMinRangeManifest(store, p.calendarFrom, p.calendarTo, { allowEmpty: true });
      const ok = !!m && m.securityCount > 0;
      log(`seal read-back ${rep.range}: ${ok ? "PASS" : "FAIL"} securities=${m?.securityCount ?? 0}`);
      if (!ok) return { result: "fatal", ranges: rangeReports };
      continue;
    }
    allSealed = false;
    if (res.outageStop) stopReason ??= "MASSIVE_OUTAGE";
    break;
  }
  const result: Top500Result = allSealed ? "sealed" : stopReason === "BUDGET" ? "budget" : stopReason ? "stopped" : "fatal";
  log(`RESULT ${result}${stopReason ? ` (${errorClass(stopReason)}; a re-dispatch resumes by verify)` : ""} requests=${requests} puts=${puts} elapsedMin=${((clock() - t0) / 60_000).toFixed(1)}`);
  out("result", result);
  out("requests", requests);
  out("puts", puts);
  return { result, ranges: rangeReports };
}

async function main(): Promise<number> {
  const mode = process.argv[2] ?? "";
  if (process.argv.length > 3 || (mode !== "run" && mode !== "dry-run")) {
    console.log("usage: holdout-top500-pull.ts run|dry-run");
    return 64;
  }
  const env = process.env;
  const out = (k: string, v: string | number): void => {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`);
  };
  const r2 = R2ObjectClient.fromEnv(env);
  const provider = new MassiveMarketProvider({ keepRawReplies: true, minRequestIntervalMs: TOP500_SPACING_MS });
  const dry = mode === "dry-run";
  const { result } = await runTop500Pull({
    reader: { get: (k) => r2.get(k), list: (p) => r2.list(p) },
    r2: r2 as unknown as RawStore,
    fetchPages: (sec, from, to) => provider.getTenMinuteRangeReplies(sec, from, to),
    workDir: mkdtempSync(join(env.RUNNER_TEMP ?? tmpdir(), "holdout-top500-")),
    dry,
    budgetMs: parseTop500BudgetMs(env.TOP500_BUDGET_MS),
    ...(env.GITHUB_ACTIONS === "true" && !dry ? { scanCheck: createScanYieldCheck({ env }) } : {}),
    out,
  });
  return result === "sealed" || result === "budget" || result === "dry" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (e) => {
      console.log(`${new Date().toISOString()} RESULT fatal: ${errorClass(e)}`);
      process.exitCode = 1;
    },
  );
}

/**
 * Delisted-stock survivorship pull (manual-only `.github/workflows/delisted-survivorship-pull.yml`; docs/DELISTED_SURVIVORSHIP.md).
 *
 * Phases, in order, each resumable / idempotent (a sealed manifest is never refetched; stored pages are verified and reused; a
 * manifest is written LAST, so a partial unit never looks sealed; the guard refuses every overwrite):
 *   1. catalog   exact /v3/reference/tickers?active=false pages -> delisted-survivorship/catalog/v1/ (+ sealed manifest)
 *   2. daily     per required listing: exact daily aggregate pages over [max(window.from - 45 d, listDate), min(delistedAt, window.to)]
 *   3. actions   per required listing: exact splits + dividends pages
 *   4. tenmin    the window's two-month ranges through the SHARED range writer (`writeTenMinRangeReplyDust`), re-rooted under
 *                delisted-survivorship/tenmin/ranges/; only once every required listing's daily bars are sealed (no gap open)
 * Required listings: CS / ETF delisted on or after window.from and listed on or before window.to (`listingsInWindow`).
 *
 * Window: the sealed DEVELOPMENT window only (2024-11-25..2025-12-31; every request date is checked < 2026-08-27). The sealed
 * holdout window is never requested by this pull.
 * Pacing: one 12.5 s pacer for every Massive request; before each request the pull checks the time budget and pauses while any
 * scanner.yml / intraday-holdout-top500-pull.yml / bars-only-catchup.yml run is active (shared Massive key); a failed check stops
 * the run cleanly (fail closed, resumable). Dry run: zero Massive requests, zero PUTs (the client cannot send, the guard refuses).
 * Logs: counts / PASS-FAIL / error classes only. No tickers, no security / listing ids, no prices, no URLs, no secrets.
 */
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertIntradayDevDate, INTRADAY_DEV_FROM, INTRADAY_DEV_TO } from "../autoresearch-intraday/constants";
import { DAILY_LOOKBACK_DAYS, intradayRangesForWindow } from "../autoresearch-intraday/data";
import type { TenMinuteRangeReply } from "../contracts";
import type { ReplyDustStore } from "../intraday-reply-dust";
import { R2ObjectClient } from "../object-store";
import type { ReplyDustBackend } from "../reply-dust";
import { assertPinnedZstdForWriting, type ZstdVersionProbe } from "../reply-dust-pin";
import { pickActiveScannerRun, type ScannerRunLike } from "../scan-yield";
import { easternSessionDate, readTenMinRangeManifest, TENMIN_DELISTED_COVERAGE_MISSING, writeTenMinRangeReplyDust, type TenMinRangePlannedFetch } from "../tenmin-range-reply-dust";
import { listingsInWindow, mergeCatalogListings, parseCatalogPage, type DelistedListing } from "./catalog";
import {
  ACTIONS_MANIFEST_SCHEMA,
  CATALOG_MANIFEST_SCHEMA,
  DAILY_MANIFEST_SCHEMA,
  evaluateDelistedCoverageVerified,
  loadDelistedCoverageState,
  type ActionsManifest,
  type CatalogManifest,
  type DailyManifest,
  type DelistedCoverageReport,
} from "./coverage";
import { DELISTED_CATALOG_PAGE_CAP, DELISTED_PAGE_CAP, DelistedMassiveClient, nextFromStoredBody, type DelistedReply } from "./massive-delisted";
import {
  actionPageKey,
  actionsManifestKey,
  catalogManifestKey,
  catalogPageKey,
  dailyManifestKey,
  dailyPageKey,
  delistedTenMinStore,
  delistedWriteGuard,
  readDelistedManifest,
  readDelistedPage,
  writeDelistedManifest,
  writeDelistedPage,
  type DelistedPageRef,
  type RawStore,
} from "./store";

export const DELISTED_PULL = "DELISTED_SURVIVORSHIP_PULL";
export const DELISTED_STOP = "DELISTED_STOP";
export const DELISTED_DEFAULT_BUDGET_MS = 5 * 3_600_000 + 15 * 60_000;
export const DELISTED_PAUSE_MS = 60_000;
export const DELISTED_OUTAGE_STREAK = 5;
/** Development window only (never the sealed holdout). */
export const DELISTED_PULL_WINDOW = Object.freeze({ from: INTRADAY_DEV_FROM, to: INTRADAY_DEV_TO });
const shiftDays = (s: string, n: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const DELISTED_DAILY_FROM = shiftDays(DELISTED_PULL_WINDOW.from, -DAILY_LOOKBACK_DAYS);
export const delistedTenMinRanges = (): Array<{ calendarFrom: string; calendarTo: string }> => intradayRangesForWindow(DELISTED_PULL_WINDOW);
/** Workflows whose active runs share the Massive key: the pull pauses while any of them is queued / running. */
export const DELISTED_PAUSE_WORKFLOWS = ["scanner.yml", "intraday-holdout-top500-pull.yml", "bars-only-catchup.yml"] as const;
export const ACTIVE_RUN_CHECK_FAILED = "ACTIVE_RUN_CHECK_FAILED";

const fail = (why: string): never => {
  throw new Error(`${DELISTED_PULL}:${why}`);
};
const stop = (why: string): never => {
  throw new Error(`${DELISTED_STOP}:${why}`);
};

/** Message class only (text before the first ':' or space): logs never carry tickers, keys or URLs. */
export function errorClass(e: unknown): string {
  const m = String((e as Error)?.message ?? e);
  return (m.split(/[:\s]/u)[0] || "ERROR").slice(0, 60);
}

export type DelistedErrorKind = "stop" | "abort" | "outage" | "gap";
export function delistedErrorKind(e: unknown): DelistedErrorKind {
  const m = String((e as Error)?.message ?? e);
  if (m.startsWith(`${DELISTED_STOP}:`)) return "stop";
  if (m === "MASSIVE_NETWORK" || /^MASSIVE_HTTP_5\d\d\b/u.test(m)) return "outage";
  if (
    m.startsWith("MASSIVE_CREDENTIAL_REJECTED") ||
    m.startsWith("MASSIVE_API_KEY") ||
    /^MASSIVE_HTTP_(401|403|429)\b/u.test(m) ||
    m.startsWith("MASSIVE_UNTRUSTED_NEXT_URL") ||
    m.startsWith("DELISTED_MASSIVE_ENDPOINT_REFUSED") ||
    m.startsWith("R2_") ||
    m.startsWith("OBJECT_") ||
    m.startsWith("REPLY_DUST_") ||
    m.startsWith("DELISTED_SURVIVORSHIP") ||
    m.startsWith("INTRADAY_")
  )
    return "abort";
  return "gap";
}

/** DELISTED_BUDGET_MS: unset / blank -> default; otherwise digits, 1 ms .. 5 h 20 min. Fail closed. */
export function parseDelistedBudgetMs(input: string | undefined): number {
  const s = input?.trim();
  if (!s) return DELISTED_DEFAULT_BUDGET_MS;
  if (!/^\d{1,8}$/u.test(s) || Number(s) < 1 || Number(s) > 320 * 60_000) return fail("budget-ms");
  return Number(s);
}

// ---------------------------------------------------------------------------------------------------------------
// Active-run pause check (GitHub API, actions: read)
// ---------------------------------------------------------------------------------------------------------------

const ACTIVE = new Set(["queued", "in_progress", "waiting", "pending", "requested"]);

/** Pure: the reason to pause for one workflow's recent runs (scanner.yml ignores its idle restarter / switched-off runs). */
export function pickDelistedPauseRun(file: string, runs: readonly ScannerRunLike[], selfRunId: number): string | undefined {
  if (file === "scanner.yml") return pickActiveScannerRun(runs, selfRunId) ? `ACTIVE_RUN:${file}` : undefined;
  return runs.some((r) => r.id !== selfRunId && ACTIVE.has(r.status)) ? `ACTIVE_RUN:${file}` : undefined;
}

/**
 * Stateful check: undefined = go on; `ACTIVE_RUN:<workflow>` = pause; `ACTIVE_RUN_CHECK_FAILED:<why>` = stop (fail closed).
 * A clear result is cached for `intervalMs` (60 s); an active result is never cached.
 */
export function createDelistedActiveRunCheck(o: { env: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; clock?: () => number; intervalMs?: number }): () => Promise<string | undefined> {
  const clock = o.clock ?? Date.now;
  const interval = o.intervalMs ?? 60_000;
  let clearAt: number | undefined;
  return async () => {
    if (clearAt !== undefined && clock() - clearAt < interval) return undefined;
    const token = o.env.GITHUB_TOKEN;
    const repo = o.env.GITHUB_REPOSITORY;
    if (!token || !repo) return `${ACTIVE_RUN_CHECK_FAILED}:no-token`;
    const api = o.env.GITHUB_API_URL ?? "https://api.github.com";
    for (const file of DELISTED_PAUSE_WORKFLOWS) {
      let body: { workflow_runs?: ScannerRunLike[] };
      try {
        const res = await (o.fetchImpl ?? fetch)(`${api}/repos/${repo}/actions/workflows/${file}/runs?per_page=30`, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" }, redirect: "error" });
        if (!res.ok) {
          clearAt = undefined;
          return `${ACTIVE_RUN_CHECK_FAILED}:http-${res.status}`;
        }
        body = (await res.json()) as { workflow_runs?: ScannerRunLike[] };
        // a reply without a workflow_runs array (e.g. {}) is NOT "0 active runs": fail closed
        if (!body || !Array.isArray(body.workflow_runs)) {
          clearAt = undefined;
          return `${ACTIVE_RUN_CHECK_FAILED}:bad-response`;
        }
      } catch {
        clearAt = undefined;
        return `${ACTIVE_RUN_CHECK_FAILED}:fetch`;
      }
      const reason = pickDelistedPauseRun(file, body.workflow_runs!, Number(o.env.GITHUB_RUN_ID));
      if (reason) {
        clearAt = undefined;
        return reason;
      }
    }
    clearAt = clock();
    return undefined;
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------------------------------------------

/** Required listings and their daily fetch spans (development window only). */
export function planDelistedDaily(listings: readonly DelistedListing[]): Array<{ listing: DelistedListing; fetchFrom: string; fetchTo: string }> {
  const w = DELISTED_PULL_WINDOW;
  const out: Array<{ listing: DelistedListing; fetchFrom: string; fetchTo: string }> = [];
  for (const l of listingsInWindow(listings, w.from, w.to)) {
    const fetchFrom = l.listDate && l.listDate > DELISTED_DAILY_FROM ? l.listDate : DELISTED_DAILY_FROM;
    const fetchTo = l.delistedAt < w.to ? l.delistedAt : w.to;
    if (fetchFrom > fetchTo) continue;
    assertIntradayDevDate(fetchFrom, "delisted-daily-from");
    assertIntradayDevDate(fetchTo, "delisted-daily-to");
    out.push({ listing: l, fetchFrom, fetchTo });
  }
  return out;
}

/** Per-range 10-minute fetches from sealed daily manifests: one span [first, last stored daily session] per listing per range. */
export function planDelistedTenMin(range: { calendarFrom: string; calendarTo: string }, sealed: ReadonlyArray<{ listing: DelistedListing; daily: Pick<DailyManifest, "sessionDates"> }>): TenMinRangePlannedFetch[] {
  const lo = range.calendarFrom > DELISTED_PULL_WINDOW.from ? range.calendarFrom : DELISTED_PULL_WINDOW.from;
  const hi = range.calendarTo < DELISTED_PULL_WINDOW.to ? range.calendarTo : DELISTED_PULL_WINDOW.to;
  const out: TenMinRangePlannedFetch[] = [];
  for (const { listing, daily } of sealed) {
    const inRange = daily.sessionDates.filter((s) => s >= lo && s <= hi);
    if (!inRange.length) continue;
    const fetchFrom = inRange[0]!;
    const fetchTo = inRange[inRange.length - 1]!;
    assertIntradayDevDate(fetchTo, "delisted-tenmin-to");
    out.push({ securityId: listing.securityId, symbol: listing.symbol, fetchFrom, fetchTo });
  }
  return out.sort((a, b) => (a.securityId < b.securityId ? -1 : a.securityId > b.securityId ? 1 : a.fetchFrom < b.fetchFrom ? -1 : 1));
}

// ---------------------------------------------------------------------------------------------------------------
// Resumable paged fetch
// ---------------------------------------------------------------------------------------------------------------

export interface DelistedClientLike {
  baseUrl: URL;
  requests: number;
  beforeRequest: (() => Promise<void>) | undefined;
  getPage(pathOrUrl: string, params?: Record<string, string>): Promise<DelistedReply>;
  getTenMinuteRangeReplies(security: { securityId: string; symbol: string }, from: string, to: string): Promise<TenMinuteRangeReply[]>;
}

/** Fetches every page of one request chain, reusing (verified) stored pages and fetching only the missing tail. */
export async function pagedResumable(o: { store: ReplyDustStore; keyFor: (page: number) => string; first: { path: string; params: Record<string, string> }; cap: number; client: DelistedClientLike; backend?: ReplyDustBackend }): Promise<{ pages: DelistedPageRef[]; bodies: Uint8Array[]; fetched: number; resumed: number }> {
  const pages: DelistedPageRef[] = [];
  const bodies: Uint8Array[] = [];
  let fetched = 0;
  let resumed = 0;
  let next: { path: string; params?: Record<string, string> } | undefined = o.first;
  for (let page = 1; next; page += 1) {
    if (page > o.cap) throw new Error("DELISTED_PAGE_CAP");
    const key = o.keyFor(page);
    const stored = await readDelistedPage(o.store, key, page, o.backend);
    let nextUrl: string | undefined;
    if (stored) {
      pages.push(stored.ref);
      bodies.push(stored.body);
      nextUrl = nextFromStoredBody(stored.body, stored.ref.request, o.client.baseUrl);
      resumed += 1;
    } else {
      const r = await o.client.getPage(next.path, next.params);
      pages.push(await writeDelistedPage(o.store, key, page, r, o.backend));
      bodies.push(r.body);
      nextUrl = r.nextUrl;
      fetched += 1;
    }
    next = nextUrl ? { path: nextUrl } : undefined;
  }
  return { pages, bodies, fetched, resumed };
}

const resultsOf = (body: Uint8Array): Array<Record<string, unknown>> => {
  const r = JSON.parse(new TextDecoder().decode(body)) as { results?: unknown };
  return Array.isArray(r.results) ? r.results.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
};

// ---------------------------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------------------------

export interface DelistedPullDeps {
  /** Physical R2 client (wrapped by the write guard here). */
  r2: RawStore;
  client: DelistedClientLike;
  workDir: string;
  dry?: boolean;
  budgetMs?: number;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Pause check (undefined = go on). `ACTIVE_RUN_CHECK_FAILED:*` stops the run cleanly. */
  activeRunCheck?: () => Promise<string | undefined>;
  backend?: ReplyDustBackend;
  zstdVersionProbe?: ZstdVersionProbe;
  now?: () => string;
  log?: (s: string) => void;
  out?: (k: string, v: string | number) => void;
}

export type DelistedPullResult = "complete" | "budget" | "stopped" | "dry" | "fatal";

export interface DelistedPullReport {
  result: DelistedPullResult;
  stopReason?: string;
  requests: number;
  puts: number;
  catalog: { sealed: boolean; alreadySealed: boolean; pages: number; listings: number };
  daily: { required: number; alreadySealed: number; sealed: number; gaps: number; pending: number };
  actions: { required: number; alreadySealed: number; sealed: number; gaps: number; pending: number };
  tenmin: { ranges: number; alreadySealed: number; sealed: number; gaps: number; planned: number; blocked: boolean };
  coverage: DelistedCoverageReport;
}

export async function runDelistedPull(deps: DelistedPullDeps): Promise<DelistedPullReport> {
  const log = deps.log ?? ((s: string) => console.log(`${new Date().toISOString()} ${s}`));
  const out = deps.out ?? (() => {});
  const clock = deps.clock ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => new Date().toISOString());
  const budgetMs = deps.budgetMs ?? DELISTED_DEFAULT_BUDGET_MS;
  const dry = deps.dry === true;
  const t0 = clock();
  if (!dry) assertPinnedZstdForWriting(deps.zstdVersionProbe);
  let puts = 0;
  const store = delistedWriteGuard(deps.r2, { dry, onPut: () => void (puts += 1) });
  const ranges = delistedTenMinRanges();
  const rep: Omit<DelistedPullReport, "coverage" | "result" | "requests" | "puts"> = {
    catalog: { sealed: false, alreadySealed: false, pages: 0, listings: 0 },
    daily: { required: 0, alreadySealed: 0, sealed: 0, gaps: 0, pending: 0 },
    actions: { required: 0, alreadySealed: 0, sealed: 0, gaps: 0, pending: 0 },
    tenmin: { ranges: ranges.length, alreadySealed: 0, sealed: 0, gaps: 0, planned: 0, blocked: false },
  };
  let stopReason: string | undefined;
  let fatal = false;

  // pause / budget check before every Massive request (never during a dry run: the client is never called then)
  const gate = async (): Promise<string | undefined> => {
    let paused = false;
    for (;;) {
      if (clock() - t0 >= budgetMs) return "BUDGET";
      const reason = deps.activeRunCheck ? await deps.activeRunCheck() : undefined;
      if (!reason) break;
      if (reason.startsWith(`${ACTIVE_RUN_CHECK_FAILED}:`)) return ACTIVE_RUN_CHECK_FAILED;
      if (!paused) log("pause: a Massive-sharing workflow run is active");
      paused = true;
      await sleep(DELISTED_PAUSE_MS);
    }
    if (paused) log("resume");
    return undefined;
  };
  deps.client.beforeRequest = async () => {
    if (dry) return fail("dry-run-request");
    const why = await gate();
    if (why) stop(why);
  };

  const finish = async (): Promise<DelistedPullReport> => {
    deps.client.beforeRequest = undefined;
    const state = await loadDelistedCoverageState(store, DELISTED_PULL_WINDOW, ranges);
    const coverage = await evaluateDelistedCoverageVerified(store, DELISTED_PULL_WINDOW, state, ranges);
    const result: DelistedPullResult = dry ? "dry" : fatal ? "fatal" : stopReason === "BUDGET" ? "budget" : stopReason ? "stopped" : "complete";
    log(`catalog: sealed=${rep.catalog.sealed} alreadySealed=${rep.catalog.alreadySealed} pages=${rep.catalog.pages} listings=${rep.catalog.listings}`);
    log(`daily: required=${rep.daily.required} alreadySealed=${rep.daily.alreadySealed} sealed=${rep.daily.sealed} gaps=${rep.daily.gaps} pending=${rep.daily.pending}`);
    log(`actions: required=${rep.actions.required} alreadySealed=${rep.actions.alreadySealed} sealed=${rep.actions.sealed} gaps=${rep.actions.gaps} pending=${rep.actions.pending}`);
    log(`tenmin: ranges=${rep.tenmin.ranges} alreadySealed=${rep.tenmin.alreadySealed} sealed=${rep.tenmin.sealed} gaps=${rep.tenmin.gaps} planned=${rep.tenmin.planned} blocked=${rep.tenmin.blocked}`);
    log(`coverage ${coverage.window.from}..${coverage.window.to}: delistedCoverage=${coverage.status} ratio=${coverage.coverageRatio.toFixed(4)} proven=false reasons=${coverage.reasons.join(",") || "none"}`);
    log(`RESULT ${result}${stopReason ? ` (${errorClass(stopReason)}; a re-dispatch resumes)` : ""} requests=${deps.client.requests} puts=${puts} elapsedMin=${((clock() - t0) / 60_000).toFixed(1)}`);
    out("result", result);
    out("requests", deps.client.requests);
    out("puts", puts);
    out("delisted_coverage", coverage.status);
    return { result, ...(stopReason ? { stopReason } : {}), requests: deps.client.requests, puts, ...rep, coverage };
  };
  const onError = (e: unknown): "continue" | "halt" => {
    const kind = delistedErrorKind(e);
    if (kind === "stop") {
      stopReason = String((e as Error).message).slice(DELISTED_STOP.length + 1);
      return "halt";
    }
    if (kind === "abort") {
      fatal = true;
      stopReason = errorClass(e);
      log(`abort: ${errorClass(e)}`);
      return "halt";
    }
    return "continue";
  };

  // 1. catalog
  let catalog = await readDelistedManifest<CatalogManifest>(store, catalogManifestKey(), CATALOG_MANIFEST_SCHEMA);
  if (catalog) {
    rep.catalog = { sealed: true, alreadySealed: true, pages: catalog.pages.length, listings: catalog.listings.length };
    if (catalog.listings.length === 0 || planDelistedDaily(catalog.listings).length === 0) {
      fatal = !dry;
      stopReason = "CATALOG_EMPTY";
      log("refuse: the sealed catalog has 0 listings or 0 required listings (nothing is fetched)");
      return finish();
    }
  } else if (dry) {
    rep.catalog.pages = (await store.list(`${catalogManifestKey().replace(/manifest\.json$/u, "")}pages/`)).length;
    log("dry: catalog unsealed (later phases are planned once it is sealed)");
    return finish();
  } else {
    try {
      const { pages, bodies } = await pagedResumable({ store, keyFor: catalogPageKey, first: DelistedMassiveClient.tickersFirst(), cap: DELISTED_CATALOG_PAGE_CAP, client: deps.client, ...(deps.backend ? { backend: deps.backend } : {}) });
      const parsed = bodies.map((b, i) => parseCatalogPage(b, i + 1));
      const skipped = { active: 0, notUsStocks: 0, type: 0, noDelistedDate: 0 };
      for (const p of parsed) for (const k of Object.keys(skipped) as Array<keyof typeof skipped>) skipped[k] += p.skipped[k];
      const listings = mergeCatalogListings(parsed);
      // never seal an immutable catalog with 0 listings or 0 required listings (an empty / wrong reply would freeze a false catalog)
      if (listings.length === 0 || planDelistedDaily(listings).length === 0) {
        fatal = true;
        stopReason = "CATALOG_EMPTY";
        rep.catalog.pages = pages.length;
        log(`refuse: catalog not sealed (listings=${listings.length} required=${planDelistedDaily(listings).length}); stored pages are kept`);
        return finish();
      }
      catalog = await writeDelistedManifest(store, catalogManifestKey(), {
        schemaVersion: CATALOG_MANIFEST_SCHEMA,
        provider: "massive-stocks",
        pages,
        results: parsed.reduce((a, p) => a + p.results, 0),
        skipped,
        listings,
        sealedAt: now(),
      } as Omit<CatalogManifest, "checksum">) as CatalogManifest;
      rep.catalog = { sealed: true, alreadySealed: false, pages: pages.length, listings: catalog.listings.length };
    } catch (e) {
      if (onError(e) === "continue") {
        fatal = true;
        stopReason = errorClass(e);
      }
      return finish();
    }
  }

  // 2. daily + 3. actions
  const plan = planDelistedDaily(catalog.listings);
  rep.daily.required = plan.length;
  rep.actions.required = plan.length;
  const sealedDaily: Array<{ listing: DelistedListing; daily: DailyManifest }> = [];
  const gapped = new Set<string>();
  let outage = 0;
  let halted = false;
  for (const { listing, fetchFrom, fetchTo } of plan) {
    const existing = await readDelistedManifest<DailyManifest>(store, dailyManifestKey(listing.listingId), DAILY_MANIFEST_SCHEMA);
    if (existing) {
      rep.daily.alreadySealed += 1;
      sealedDaily.push({ listing, daily: existing });
      continue;
    }
    if (dry || halted) {
      rep.daily.pending += 1;
      continue;
    }
    try {
      const { pages, bodies } = await pagedResumable({ store, keyFor: (p) => dailyPageKey(listing.listingId, p), first: DelistedMassiveClient.dailyFirst(listing.symbol, fetchFrom, fetchTo), cap: DELISTED_PAGE_CAP, client: deps.client, ...(deps.backend ? { backend: deps.backend } : {}) });
      const dates = new Set<string>();
      let barCount = 0;
      for (const b of bodies)
        for (const r of resultsOf(b)) {
          barCount += 1;
          if (typeof r.t === "number") dates.add(easternSessionDate(r.t));
        }
      const sessionDates = [...dates].filter((d) => d >= fetchFrom && d <= fetchTo).sort();
      const m = (await writeDelistedManifest(store, dailyManifestKey(listing.listingId), {
        schemaVersion: DAILY_MANIFEST_SCHEMA,
        listingId: listing.listingId,
        securityId: listing.securityId,
        symbol: listing.symbol,
        fetchFrom,
        fetchTo,
        pages,
        barCount,
        sessionDates,
        gaps: 0,
        sealedAt: now(),
      } as Omit<DailyManifest, "checksum">)) as DailyManifest;
      rep.daily.sealed += 1;
      sealedDaily.push({ listing, daily: m });
      outage = 0;
    } catch (e) {
      if (onError(e) === "halt") {
        halted = true;
        rep.daily.pending += 1;
        continue;
      }
      if (delistedErrorKind(e) === "outage" && (outage += 1) >= DELISTED_OUTAGE_STREAK) {
        stopReason = "MASSIVE_OUTAGE";
        halted = true;
      }
      rep.daily.gaps += 1;
      gapped.add(listing.listingId);
    }
  }
  for (const { listing } of plan) {
    const existing = await readDelistedManifest<ActionsManifest>(store, actionsManifestKey(listing.listingId), ACTIONS_MANIFEST_SCHEMA);
    if (existing) {
      rep.actions.alreadySealed += 1;
      continue;
    }
    if (dry || halted) {
      rep.actions.pending += 1;
      continue;
    }
    try {
      const chain = async (kind: "splits" | "dividends") => {
        const r = await pagedResumable({ store, keyFor: (p) => actionPageKey(listing.listingId, kind, p), first: DelistedMassiveClient.actionsFirst(kind, listing.symbol), cap: DELISTED_PAGE_CAP, client: deps.client, ...(deps.backend ? { backend: deps.backend } : {}) });
        return { pages: r.pages, count: r.bodies.reduce((a, b) => a + resultsOf(b).length, 0) };
      };
      const splits = await chain("splits");
      const dividends = await chain("dividends");
      await writeDelistedManifest(store, actionsManifestKey(listing.listingId), {
        schemaVersion: ACTIONS_MANIFEST_SCHEMA,
        listingId: listing.listingId,
        securityId: listing.securityId,
        symbol: listing.symbol,
        splits,
        dividends,
        gaps: 0,
        sealedAt: now(),
      } as Omit<ActionsManifest, "checksum">);
      rep.actions.sealed += 1;
      outage = 0;
    } catch (e) {
      if (onError(e) === "halt") {
        halted = true;
        rep.actions.pending += 1;
        continue;
      }
      if (delistedErrorKind(e) === "outage" && (outage += 1) >= DELISTED_OUTAGE_STREAK) {
        stopReason = "MASSIVE_OUTAGE";
        halted = true;
      }
      rep.actions.gaps += 1;
    }
  }

  // 4. tenmin: only once every required listing's daily bars are sealed (an open gap or pending listing would freeze an
  //    incomplete range plan into an immutable manifest)
  const tenStore = delistedTenMinStore(store, ranges);
  const dailyComplete = sealedDaily.length === plan.length && gapped.size === 0;
  for (const r of ranges) {
    const m = await readTenMinRangeManifest(tenStore, r.calendarFrom, r.calendarTo, { allowEmpty: true });
    if (m) {
      rep.tenmin.alreadySealed += 1;
      rep.tenmin.gaps += m.gaps.length;
      continue;
    }
    if (dry || halted || !dailyComplete) {
      rep.tenmin.blocked = rep.tenmin.blocked || !dailyComplete;
      continue;
    }
    const fetches = planDelistedTenMin(r, sealedDaily);
    rep.tenmin.planned += fetches.length;
    if (!fetches.length) continue; // nothing traded inside this range: vacuously covered, nothing to seal
    deps.client.beforeRequest = undefined; // the range writer calls shouldYield before every fetch (a throw there would be a gap)
    try {
      const res = await writeTenMinRangeReplyDust({
        store: tenStore,
        root: join(deps.workDir, "tenmin-progress"),
        provider: "massive-stocks",
        from: r.calendarFrom,
        to: r.calendarTo,
        fetches,
        securityLink: { status: "PROVISIONAL", source: "delisted-survivorship-catalog-v1" },
        delistedCoverage: TENMIN_DELISTED_COVERAGE_MISSING,
        shouldYield: gate,
        fetchPages: (sec, from, to) => {
          if (to >= "2026-08-27" || from < DELISTED_DAILY_FROM) return fail("tenmin-request-outside-window");
          return deps.client.getTenMinuteRangeReplies(sec, from, to);
        },
        ...(deps.backend ? { backend: deps.backend } : {}),
        ...(deps.zstdVersionProbe ? { zstdVersionProbe: deps.zstdVersionProbe } : {}),
        now,
      });
      if (res.sealed) {
        rep.tenmin.sealed += 1;
        rep.tenmin.gaps += res.gaps.length;
        continue;
      }
      stopReason ??= res.yieldedForScan ? (res.yieldedForScan === "BUDGET" ? "BUDGET" : errorClass(res.yieldedForScan)) : res.outageStop ? "MASSIVE_OUTAGE" : res.sealRefused ? "SEAL_REFUSED" : "TENMIN_UNSEALED";
      halted = true;
    } catch (e) {
      onError(e);
      if (!stopReason) {
        fatal = true;
        stopReason = errorClass(e);
      }
      halted = true;
    }
  }
  return finish();
}

// ---------------------------------------------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------------------------------------------

async function main(): Promise<number> {
  const mode = process.argv[2] ?? "";
  if (process.argv.length > 3 || (mode !== "run" && mode !== "dry-run")) {
    console.log("usage: pull.ts run|dry-run");
    return 64;
  }
  const env = process.env;
  const dry = mode === "dry-run";
  // a real pull only on GitHub Actions (scanner-data environment): never a local live Massive run by accident
  if (!dry && env.GITHUB_ACTIONS !== "true") {
    console.log(`${new Date().toISOString()} RESULT fatal: run-needs-github-actions`);
    return 1;
  }
  const out = (k: string, v: string | number): void => {
    if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`);
  };
  const r2 = R2ObjectClient.fromEnv(env);
  const client = dry
    ? new DelistedMassiveClient({ apiKey: "dry-run", fetchImpl: async () => fail("dry-run-request") })
    : new DelistedMassiveClient({ apiKey: env.MASSIVE_API_KEY ?? "" });
  const report = await runDelistedPull({
    r2: r2 as unknown as RawStore,
    client,
    workDir: mkdtempSync(join(env.RUNNER_TEMP ?? tmpdir(), "delisted-survivorship-")),
    dry,
    budgetMs: parseDelistedBudgetMs(env.DELISTED_BUDGET_MS),
    ...(dry ? {} : { activeRunCheck: createDelistedActiveRunCheck({ env }) }),
    out,
  });
  if (dry && (report.requests !== 0 || report.puts !== 0)) return 1;
  return report.result === "fatal" ? 1 : 0;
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

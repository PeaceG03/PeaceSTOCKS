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
 * Plan window: Massive Basic serves ~2 years of history counted back from today (Starter: 5). planFloor = today - planLookbackYears
 * + 2 days (the `effectiveHistoryWindowStart` rule). A listing whose daily span ends before the floor is never requested
 * (`outsidePlanWindow`); a span that starts before it is clamped to it and the manifest says so (`clampedFromPlanFloor`); 10-minute
 * ranges starting before the floor are not sealed (`beforePlanFloor`). Coverage stays honestly PARTIAL for all of these.
 * 403s: CREDENTIAL_REJECTED aborts (like 401); PLAN_WINDOW / NOT_AUTHORIZED are per-listing gaps (never sealed, never covered);
 * 10 consecutive PLAN_WINDOW 403s in one phase stop the run (`PLAN_WINDOW_CONSECUTIVE`, exit 1). Startup and finish index the
 * existing manifests with two prefix LISTs and GET only those (never one 404 GET per listing).
 * Logs: counts / PASS-FAIL / error classes only. No tickers, no security / listing ids, no prices, no URLs, no secrets.
 */
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { assertIntradayDevDate, INTRADAY_DEV_FROM, INTRADAY_DEV_TO } from "../autoresearch-intraday/constants";
import { DAILY_LOOKBACK_DAYS, intradayRangesForWindow } from "../autoresearch-intraday/data";
import type { TenMinuteRangeReply } from "../contracts";
import { addCalendarDays, addCalendarYears } from "../tenmin-history";
import type { ReplyDustStore } from "../intraday-reply-dust";
import { R2ObjectClient } from "../object-store";
import type { ReplyDustBackend } from "../reply-dust";
import { assertPinnedZstdForWriting, type ZstdVersionProbe } from "../reply-dust-pin";
import { pickActiveScannerRun, type ScannerRunLike } from "../scan-yield";
import { easternSessionDate, readTenMinRangeManifest, TENMIN_DELISTED_COVERAGE_MISSING, writeTenMinRangeReplyDust, type TenMinRangePlannedFetch } from "../tenmin-range-reply-dust";
import { listingsInWindow, mergeCatalogListings, parseCatalogPage, type DelistedListing } from "./catalog";
import { CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS, cleanDelistedOrphans, parseDelistedBoolEnv, type DelistedOrphanReport } from "./orphans";
import {
  ACTIONS_MANIFEST_SCHEMA,
  CATALOG_MANIFEST_SCHEMA,
  DAILY_MANIFEST_SCHEMA,
  delistedManifestIndex,
  evaluateDelistedCoverageVerified,
  loadDelistedCoverageState,
  type ActionsManifest,
  type CatalogManifest,
  type DailyManifest,
  type DelistedCoverageReport,
} from "./coverage";
import { DELISTED_CATALOG_PAGE_CAP, DELISTED_PAGE_CAP, DelistedMassiveClient, delistedRequestString, massive403Of, nextFromStoredBody, type DelistedReply } from "./massive-delisted";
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
/** The dev window's two-month 10-minute ranges that overlap `window` (default: the whole dev window, 7 ranges). */
export const delistedTenMinRanges = (window: { from: string; to: string } = DELISTED_PULL_WINDOW): Array<{ calendarFrom: string; calendarTo: string }> =>
  intradayRangesForWindow(DELISTED_PULL_WINDOW).filter((r) => r.calendarFrom <= window.to && r.calendarTo >= window.from);

/** Strict real calendar date `YYYY-MM-DD` (no whitespace, no other characters, the day exists). */
export function isStrictCalendarDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v;
}

/**
 * Scoped pull / coverage window (workflow `window_from` / `window_to`, env WINDOW_FROM / WINDOW_TO, CLI --window-from / --window-to).
 * Unset / blank -> the full dev window. Otherwise strict calendar dates with 2024-11-25 <= from <= to <= 2025-12-31 (never a date
 * outside the dev window, so never the sealed holdout >= 2026-08-27). Fail closed: throws before any request or write.
 */
export function parseDelistedWindow(fromInput?: string, toInput?: string): { from: string; to: string } {
  const from = fromInput === undefined || fromInput === "" ? DELISTED_PULL_WINDOW.from : fromInput;
  const to = toInput === undefined || toInput === "" ? DELISTED_PULL_WINDOW.to : toInput;
  if (!isStrictCalendarDate(from)) return fail("window-from-invalid");
  if (!isStrictCalendarDate(to)) return fail("window-to-invalid");
  if (from < DELISTED_PULL_WINDOW.from) return fail("window-from-before-dev-window");
  if (to > DELISTED_PULL_WINDOW.to) return fail("window-to-after-dev-window");
  if (from > to) return fail("window-from-after-to");
  return Object.freeze({ from, to });
}

/** Daily warmup start of a window: window.from - 45 days. */
export const delistedDailyFrom = (window: { from: string }): string => shiftDays(window.from, -DAILY_LOOKBACK_DAYS);

/** A 10-minute range may be sealed by a scoped run only when its whole dev-window span lies inside the scoped window. */
export function delistedRangeInsideWindow(r: { calendarFrom: string; calendarTo: string }, window: { from: string; to: string }): boolean {
  const lo = r.calendarFrom > DELISTED_PULL_WINDOW.from ? r.calendarFrom : DELISTED_PULL_WINDOW.from;
  const hi = r.calendarTo < DELISTED_PULL_WINDOW.to ? r.calendarTo : DELISTED_PULL_WINDOW.to;
  return window.from <= lo && hi <= window.to;
}
/** Workflows whose active runs share the Massive key: the pull pauses while any of them is queued / running. */
export const DELISTED_PAUSE_WORKFLOWS = ["scanner.yml", "intraday-holdout-top500-pull.yml", "bars-only-catchup.yml"] as const;
export const ACTIVE_RUN_CHECK_FAILED = "ACTIVE_RUN_CHECK_FAILED";
/** Massive plan history: 2 years (Basic, default) or 5 years (Starter). */
export const DELISTED_PLAN_LOOKBACK_YEARS = [2, 5] as const;
export type DelistedPlanLookbackYears = (typeof DELISTED_PLAN_LOOKBACK_YEARS)[number];
export const DELISTED_DEFAULT_PLAN_LOOKBACK_YEARS: DelistedPlanLookbackYears = 2;
/** Consecutive PLAN_WINDOW 403s in one phase that stop the run (a systemic plan-floor mismatch, not a per-listing gap). */
export const DELISTED_PLAN_WINDOW_STREAK = 10;
export const PLAN_WINDOW_CONSECUTIVE = "PLAN_WINDOW_CONSECUTIVE";
/** Consecutive NOT_AUTHORIZED 403s in one phase that stop the run (a systemic entitlement problem, not per-ticker gaps). */
export const DELISTED_NOT_AUTHORIZED_STREAK = 25;
export const NOT_AUTHORIZED_CONSECUTIVE = "NOT_AUTHORIZED_CONSECUTIVE";
/** A stored page whose recorded request is not the request this pull would make: never reused (fail closed, abort). */
export const STORED_PAGE_REQUEST_MISMATCH = "STORED_PAGE_REQUEST_MISMATCH";
/** Stop reasons that exit 1 (visibly flagged) although they are clean, resumable stops. */
export const DELISTED_FLAGGED_STOPS: ReadonlySet<string> = new Set([PLAN_WINDOW_CONSECUTIVE, NOT_AUTHORIZED_CONSECUTIVE, "PLAN_WINDOW"]);

/** DELISTED_PLAN_LOOKBACK_YEARS / workflow plan_lookback_years: unset / blank -> 2; otherwise exactly "2" or "5". Fail closed. */
export function parseDelistedPlanLookbackYears(input: string | undefined): DelistedPlanLookbackYears {
  const s = input?.trim();
  if (!s) return DELISTED_DEFAULT_PLAN_LOOKBACK_YEARS;
  if (s === "2") return 2;
  if (s === "5") return 5;
  return fail("plan-lookback-years");
}

/** Massive plan floor for requests made on `today` (UTC date): today - years + 2 days (`effectiveHistoryWindowStart`'s rule). */
export function delistedPlanFloor(today: string, years: number): string {
  if (!(DELISTED_PLAN_LOOKBACK_YEARS as readonly number[]).includes(years)) return fail("plan-lookback-years");
  return addCalendarDays(addCalendarYears(today, -years), 2);
}

/** First 10-minute range start that a plan floor can verify with the full daily lookback (none: undefined). */
export function delistedVerifiableFrom(planFloor: string, ranges: ReadonlyArray<{ calendarFrom: string }>): string | undefined {
  const need = shiftDays(planFloor, DAILY_LOOKBACK_DAYS);
  return ranges.map((r) => r.calendarFrom).filter((f) => f >= need).sort()[0];
}

function fail(why: string): never {
  throw new Error(`${DELISTED_PULL}:${why}`);
}
const stop = (why: string): never => {
  throw new Error(`${DELISTED_STOP}:${why}`);
};

/** Message class only (text before the first ':' or space): logs never carry tickers, keys or URLs. */
export function errorClass(e: unknown): string {
  const m = String((e as Error)?.message ?? e);
  const c = massive403Of(e);
  if (c) return `MASSIVE_HTTP_403:${c.cls}`;
  return (m.split(/[:\s]/u)[0] || "ERROR").slice(0, 60);
}

export type DelistedErrorKind = "stop" | "abort" | "outage" | "gap";
export function delistedErrorKind(e: unknown): DelistedErrorKind {
  const m = String((e as Error)?.message ?? e);
  if (m.startsWith(`${DELISTED_STOP}:`)) return "stop";
  // a classified per-request 403 (plan window / per-ticker entitlement) is a gap; a credential 403 or an unclassified 403 aborts
  const c403 = massive403Of(e);
  if (c403 && c403.cls !== "CREDENTIAL_REJECTED") return "gap";
  if (m === "MASSIVE_NETWORK" || /^MASSIVE_HTTP_5\d\d\b/u.test(m)) return "outage";
  if (
    m.startsWith("MASSIVE_CREDENTIAL_REJECTED") ||
    m.startsWith("MASSIVE_API_KEY") ||
    /^MASSIVE_HTTP_(401|403|429)\b/u.test(m) ||
    m.startsWith("MASSIVE_UNTRUSTED_NEXT_URL") ||
    m.startsWith(STORED_PAGE_REQUEST_MISMATCH) ||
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

export interface DelistedDailyPlanItem {
  listing: DelistedListing;
  /** Start to request (= idealFrom unless clamped to the plan floor). */
  fetchFrom: string;
  fetchTo: string;
  /** max(listDate, window.from - 45 d): the start the window ideally needs. */
  idealFrom: string;
  clampedFromPlanFloor: boolean;
  /** The whole span ends before the plan floor: never requested, never covered. */
  outsidePlanWindow: boolean;
}

/**
 * Required listings of `window` (delisted on/after window.from, listed on/before window.to; default the whole dev window) and their
 * daily fetch spans [max(listDate, window.from - 45 d), min(delistedAt, window.to)], clamped to the Massive plan floor when given.
 */
export function planDelistedDaily(listings: readonly DelistedListing[], planFloor?: string, window: { from: string; to: string } = DELISTED_PULL_WINDOW): DelistedDailyPlanItem[] {
  const w = window;
  const dailyFrom = delistedDailyFrom(w);
  const out: DelistedDailyPlanItem[] = [];
  for (const l of listingsInWindow(listings, w.from, w.to)) {
    const idealFrom = l.listDate && l.listDate > dailyFrom ? l.listDate : dailyFrom;
    const fetchTo = l.delistedAt < w.to ? l.delistedAt : w.to;
    if (idealFrom > fetchTo) continue;
    assertIntradayDevDate(idealFrom, "delisted-daily-from");
    assertIntradayDevDate(fetchTo, "delisted-daily-to");
    const outsidePlanWindow = planFloor !== undefined && fetchTo < planFloor;
    const clampedFromPlanFloor = planFloor !== undefined && !outsidePlanWindow && idealFrom < planFloor;
    out.push({ listing: l, fetchFrom: clampedFromPlanFloor ? planFloor! : idealFrom, fetchTo, idealFrom, clampedFromPlanFloor, outsidePlanWindow });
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

/**
 * Fetches every page of one request chain, reusing (verified) stored pages and fetching only the missing tail. A stored page is
 * reused ONLY when its recorded request equals the request this pull would make now (page 1: the first request; later pages: the
 * link taken from the previous page), otherwise `STORED_PAGE_REQUEST_MISMATCH` (no URL, ticker or key in the message): e.g. a page
 * stored by a run with a different plan floor (clamped start) is never sealed under a different span.
 */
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
      const expected = delistedRequestString(next.path, next.params, o.client.baseUrl);
      if (stored.ref.request !== expected) throw new Error(STORED_PAGE_REQUEST_MISMATCH);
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
  /** Massive plan history in years (2 = Basic, default; 5 = Starter). */
  planLookbackYears?: DelistedPlanLookbackYears;
  /** Scoped window inside the dev window (validated by parseDelistedWindow; default the whole dev window). */
  window?: { from: string; to: string };
  /**
   * Opt-in (default false): before the catalog phase, delete the stored daily / actions pages of directories WITHOUT a sealed manifest
   * (orphans of a cancelled run) so STORED_PAGE_REQUEST_MISMATCH cannot block the pull. Dry run: scan and log only, never a delete.
   */
  cleanUnsealedOrphans?: boolean;
  /** Opt-in (default false): ONLY the orphan cleanup, no catalog / daily / actions / 10-minute phase, 0 Massive requests. Needs cleanUnsealedOrphans. */
  cleanOrphansOnly?: boolean;
}

export type DelistedPullResult = "complete" | "budget" | "stopped" | "dry" | "fatal";

export interface DelistedPullReport {
  result: DelistedPullResult;
  stopReason?: string;
  requests: number;
  puts: number;
  catalog: { sealed: boolean; alreadySealed: boolean; pages: number; listings: number };
  window: { from: string; to: string; dailyFrom: string };
  daily: { required: number; alreadySealed: number; storedSpanShort: number; sealed: number; gaps: number; pending: number; planWindowGaps: number; notAuthorizedGaps: number; outsidePlanWindow: number; clampedFromPlanFloor: number };
  actions: { required: number; alreadySealed: number; sealed: number; gaps: number; pending: number; planWindowGaps: number; notAuthorizedGaps: number };
  tenmin: { ranges: number; alreadySealed: number; sealed: number; gaps: number; planned: number; blocked: boolean; beforePlanFloor: number; partialOverlap: number; planWindowGaps: number; notAuthorizedGaps: number };
  plan: { lookbackYears: DelistedPlanLookbackYears; floor: string; verifiedFrom?: string };
  coverage: DelistedCoverageReport;
  /** Only when cleanUnsealedOrphans was on. */
  orphans?: DelistedOrphanReport;
}

export interface DelistedOrphansOnlyReport {
  result: "clean_orphans_only";
  requests: number;
  puts: 0;
  orphans: DelistedOrphanReport;
}

/** Combination check shared by every entry: clean_orphans_only is meaningless (and refused) without clean_unsealed_orphans. */
function assertOrphanOptions(deps: Pick<DelistedPullDeps, "cleanUnsealedOrphans" | "cleanOrphansOnly">): void {
  if (deps.cleanOrphansOnly === true && deps.cleanUnsealedOrphans !== true) throw new Error(CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS);
}

/**
 * clean_orphans_only: scan (dry run) or clean (real run) unsealed orphan pages and nothing else. No Massive request is possible
 * (the client's beforeRequest refuses), no zstd probe, no PUT, no catalog / daily / actions / 10-minute phase.
 */
async function runDelistedOrphansOnly(deps: DelistedPullDeps): Promise<DelistedOrphansOnlyReport> {
  assertOrphanOptions(deps);
  parseDelistedWindow(deps.window?.from, deps.window?.to);
  const log = deps.log ?? ((s: string) => console.log(`${new Date().toISOString()} ${s}`));
  const out = deps.out ?? (() => {});
  const clock = deps.clock ?? Date.now;
  const t0 = clock();
  const dry = deps.dry === true;
  deps.client.beforeRequest = async () => fail("clean-orphans-only-request");
  const orphans = await cleanDelistedOrphans({ r2: deps.r2, enabled: true, dry, log });
  deps.client.beforeRequest = undefined;
  log(`RESULT clean_orphans_only requests=${deps.client.requests} puts=0 deletedObjects=${orphans.deletedObjects} dry=${dry} elapsedMin=${((clock() - t0) / 60_000).toFixed(1)}`);
  out("result", "clean_orphans_only");
  out("requests", deps.client.requests);
  out("puts", 0);
  out("deleted_objects", orphans.deletedObjects);
  return { result: "clean_orphans_only", requests: deps.client.requests, puts: 0, orphans };
}

export async function runDelistedPull(deps: DelistedPullDeps & { cleanOrphansOnly: true }): Promise<DelistedOrphansOnlyReport>;
export async function runDelistedPull(deps: DelistedPullDeps): Promise<DelistedPullReport>;
export async function runDelistedPull(deps: DelistedPullDeps): Promise<DelistedPullReport | DelistedOrphansOnlyReport> {
  // an invalid orphan option combination fails closed first: before any request, write, delete or zstd check
  assertOrphanOptions(deps);
  if (deps.cleanOrphansOnly === true) return runDelistedOrphansOnly(deps);
  // validate the scoped window first: fail closed before any request, write or zstd check
  const window = parseDelistedWindow(deps.window?.from, deps.window?.to);
  const dailyFrom = delistedDailyFrom(window);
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
  const ranges = delistedTenMinRanges(window);
  const lookbackYears = deps.planLookbackYears ?? DELISTED_DEFAULT_PLAN_LOOKBACK_YEARS;
  const planFloor = delistedPlanFloor(now().slice(0, 10), lookbackYears);
  const rep: Omit<DelistedPullReport, "coverage" | "result" | "requests" | "puts"> = {
    window: { from: window.from, to: window.to, dailyFrom },
    catalog: { sealed: false, alreadySealed: false, pages: 0, listings: 0 },
    daily: { required: 0, alreadySealed: 0, storedSpanShort: 0, sealed: 0, gaps: 0, pending: 0, planWindowGaps: 0, notAuthorizedGaps: 0, outsidePlanWindow: 0, clampedFromPlanFloor: 0 },
    actions: { required: 0, alreadySealed: 0, sealed: 0, gaps: 0, pending: 0, planWindowGaps: 0, notAuthorizedGaps: 0 },
    tenmin: { ranges: ranges.length, alreadySealed: 0, sealed: 0, gaps: 0, planned: 0, blocked: false, beforePlanFloor: 0, partialOverlap: 0, planWindowGaps: 0, notAuthorizedGaps: 0 },
    plan: { lookbackYears, floor: planFloor },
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
    const state = await loadDelistedCoverageState(store, window, ranges, { planFloor, index: await delistedManifestIndex(store) });
    const coverage = await evaluateDelistedCoverageVerified(store, window, state, ranges);
    // honest in-plan view: never replaces the window's status; verifiedFrom is set only when [verifiableFrom, to] fully verifies
    let inPlan: DelistedCoverageReport | undefined;
    const verifiableFrom = coverage.status !== "VERIFIED_WINDOW" && state.catalog && planFloor > dailyFrom ? delistedVerifiableFrom(planFloor, ranges) : undefined;
    if (verifiableFrom && verifiableFrom > window.from && verifiableFrom <= window.to) {
      inPlan = await evaluateDelistedCoverageVerified(store, { from: verifiableFrom, to: window.to }, state, ranges);
      if (inPlan.status === "VERIFIED_WINDOW") rep.plan.verifiedFrom = verifiableFrom;
    }
    const result: DelistedPullResult = dry ? "dry" : fatal ? "fatal" : stopReason === "BUDGET" ? "budget" : stopReason ? "stopped" : "complete";
    log(`catalog: sealed=${rep.catalog.sealed} alreadySealed=${rep.catalog.alreadySealed} pages=${rep.catalog.pages} listings=${rep.catalog.listings}`);
    log(`window: ${window.from}..${window.to} dailyFrom=${dailyFrom} tenminRanges=${ranges.length}${window.from === DELISTED_PULL_WINDOW.from && window.to === DELISTED_PULL_WINDOW.to ? " (full dev window)" : " (scoped slice of the dev window, never the full window)"}`);
    log(`plan: lookbackYears=${lookbackYears} floor=${planFloor}`);
    log(`daily: required=${rep.daily.required} alreadySealed=${rep.daily.alreadySealed} storedSpanShort=${rep.daily.storedSpanShort} sealed=${rep.daily.sealed} gaps=${rep.daily.gaps} pending=${rep.daily.pending} planWindowGaps=${rep.daily.planWindowGaps} notAuthorizedGaps=${rep.daily.notAuthorizedGaps} outsidePlanWindow=${rep.daily.outsidePlanWindow} clampedFromPlanFloor=${rep.daily.clampedFromPlanFloor}`);
    log(`actions: required=${rep.actions.required} alreadySealed=${rep.actions.alreadySealed} sealed=${rep.actions.sealed} gaps=${rep.actions.gaps} pending=${rep.actions.pending} planWindowGaps=${rep.actions.planWindowGaps} notAuthorizedGaps=${rep.actions.notAuthorizedGaps}`);
    log(`tenmin: ranges=${rep.tenmin.ranges} alreadySealed=${rep.tenmin.alreadySealed} sealed=${rep.tenmin.sealed} gaps=${rep.tenmin.gaps} planned=${rep.tenmin.planned} blocked=${rep.tenmin.blocked} beforePlanFloor=${rep.tenmin.beforePlanFloor} partialOverlap=${rep.tenmin.partialOverlap} planWindowGaps=${rep.tenmin.planWindowGaps} notAuthorizedGaps=${rep.tenmin.notAuthorizedGaps}`);
    log(`coverage ${coverage.window.from}..${coverage.window.to}: delistedCoverage=${coverage.status} ratio=${coverage.coverageRatio.toFixed(4)} proven=false reasons=${coverage.reasons.join(",") || "none"}`);
    if (inPlan) log(`coverage in-plan ${inPlan.window.from}..${inPlan.window.to}: delistedCoverage=${inPlan.status} ratio=${inPlan.coverageRatio.toFixed(4)} proven=false reasons=${inPlan.reasons.join(",") || "none"}`);
    log(`verifiedFrom=${rep.plan.verifiedFrom ?? "none"}`);
    log(`RESULT ${result}${stopReason ? ` (${errorClass(stopReason)}; a re-dispatch resumes)` : ""} requests=${deps.client.requests} puts=${puts} elapsedMin=${((clock() - t0) / 60_000).toFixed(1)}`);
    out("result", result);
    out("requests", deps.client.requests);
    out("puts", puts);
    out("delisted_coverage", coverage.status);
    out("coverage_window", `${window.from}..${window.to}`);
    out("verified_from", rep.plan.verifiedFrom ?? "none");
    return { result, ...(stopReason ? { stopReason } : {}), requests: deps.client.requests, puts, ...rep, coverage };
  };
  // aggregate-only 403 line: class, phase and the sanitized request id (never a ticker, URL, body or secret)
  const note403 = (e: unknown, phase: "catalog" | "daily" | "actions" | "tenmin"): ReturnType<typeof massive403Of> => {
    const c = massive403Of(e);
    if (c) log(`massive 403: class=${c.cls} phase=${phase} requestId=${c.requestId}`);
    return c;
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

  // 0. opt-in orphan cleanup (clean_unsealed_orphans): unsealed daily / actions pages of a cancelled run would otherwise stop the
  // pull with STORED_PAGE_REQUEST_MISMATCH. A dry run only scans and logs; the default (off) scans nothing and deletes nothing.
  if (deps.cleanUnsealedOrphans === true) {
    rep.orphans = await cleanDelistedOrphans({ r2: deps.r2, enabled: true, dry, log });
    out("deleted_objects", rep.orphans.deletedObjects);
  }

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
      note403(e, "catalog");
      if (onError(e) === "continue") {
        fatal = true;
        stopReason = errorClass(e);
      }
      return finish();
    }
  }

  // 2. daily + 3. actions
  const plan = planDelistedDaily(catalog.listings, planFloor, window);
  rep.daily.required = plan.length;
  rep.actions.required = plan.length;
  // one index of the existing manifests (two prefix LISTs): GET only what exists, never one 404 GET per listing
  const index = await delistedManifestIndex(store);
  const sealedDaily: Array<{ listing: DelistedListing; daily: DailyManifest }> = [];
  const gapped = new Set<string>();
  let outsideUnsealed = 0;
  let outage = 0;
  let planStreak = 0;
  let naStreak = 0;
  let halted = false;
  /** Classified per-request 403 gap: counts, and the consecutive PLAN_WINDOW / NOT_AUTHORIZED circuit breakers of the phase. */
  const gap403 = (c: ReturnType<typeof massive403Of>, counts: { planWindowGaps: number; notAuthorizedGaps: number }): void => {
    if (c?.cls === "PLAN_WINDOW") {
      naStreak = 0;
      counts.planWindowGaps += 1;
      if ((planStreak += 1) >= DELISTED_PLAN_WINDOW_STREAK) {
        stopReason = PLAN_WINDOW_CONSECUTIVE;
        halted = true;
        log(`stop: ${DELISTED_PLAN_WINDOW_STREAK} consecutive PLAN_WINDOW 403s (systemic plan floor mismatch); sealed progress is kept`);
      }
      return;
    }
    planStreak = 0;
    if (c?.cls === "NOT_AUTHORIZED") {
      counts.notAuthorizedGaps += 1;
      if ((naStreak += 1) >= DELISTED_NOT_AUTHORIZED_STREAK) {
        stopReason = NOT_AUTHORIZED_CONSECUTIVE;
        halted = true;
        log(`stop: ${DELISTED_NOT_AUTHORIZED_STREAK} consecutive NOT_AUTHORIZED 403s (systemic entitlement problem); sealed progress is kept`);
      }
      return;
    }
    naStreak = 0;
  };
  for (const [i, item] of plan.entries()) {
    const { listing, fetchFrom, fetchTo } = item;
    if (halted) {
      // count the rest from the index (no R2 call, no request)
      for (const rest of plan.slice(i)) {
        if (index.daily.has(dailyManifestKey(rest.listing.listingId))) rep.daily.alreadySealed += 1;
        else if (rest.outsidePlanWindow) rep.daily.outsidePlanWindow += 1;
        else rep.daily.pending += 1;
      }
      break;
    }
    const mKey = dailyManifestKey(listing.listingId);
    const existing = index.daily.has(mKey) ? await readDelistedManifest<DailyManifest>(store, mKey, DAILY_MANIFEST_SCHEMA) : undefined;
    if (existing) {
      // a manifest sealed by an earlier (e.g. broader) run is reused only when its stored span covers this window's span
      const storedFrom = existing.requestedFrom ?? existing.fetchFrom;
      if (storedFrom <= fetchFrom && existing.fetchTo >= fetchTo) {
        rep.daily.alreadySealed += 1;
        sealedDaily.push({ listing, daily: existing });
      } else {
        // immutable and too short for this window: never extended, never used to plan a range (blocks the 10-minute phase)
        rep.daily.storedSpanShort += 1;
      }
      continue;
    }
    if (item.outsidePlanWindow) {
      // the whole span is before the Massive plan floor: no request, never sealed, never covered
      rep.daily.outsidePlanWindow += 1;
      outsideUnsealed += 1;
      continue;
    }
    if (dry) {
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
        ...(item.clampedFromPlanFloor ? { clampedFromPlanFloor: true, requestedFrom: fetchFrom, idealFrom: item.idealFrom } : {}),
        sealedAt: now(),
      } as Omit<DailyManifest, "checksum">)) as DailyManifest;
      rep.daily.sealed += 1;
      if (item.clampedFromPlanFloor) rep.daily.clampedFromPlanFloor += 1;
      sealedDaily.push({ listing, daily: m });
      outage = 0;
      planStreak = 0;
      naStreak = 0;
    } catch (e) {
      const c = note403(e, "daily");
      if (onError(e) === "halt") {
        halted = true;
        rep.daily.pending += 1;
        continue;
      }
      gap403(c, rep.daily);
      if (delistedErrorKind(e) === "outage" && (outage += 1) >= DELISTED_OUTAGE_STREAK) {
        stopReason = "MASSIVE_OUTAGE";
        halted = true;
      }
      rep.daily.gaps += 1;
      gapped.add(listing.listingId);
    }
  }
  planStreak = 0;
  naStreak = 0;
  for (const [i, { listing }] of plan.entries()) {
    if (halted) {
      for (const rest of plan.slice(i)) {
        if (index.actions.has(actionsManifestKey(rest.listing.listingId))) rep.actions.alreadySealed += 1;
        else rep.actions.pending += 1;
      }
      break;
    }
    if (index.actions.has(actionsManifestKey(listing.listingId))) {
      // verified (checksum) like before, but only for manifests that exist
      await readDelistedManifest<ActionsManifest>(store, actionsManifestKey(listing.listingId), ACTIONS_MANIFEST_SCHEMA);
      rep.actions.alreadySealed += 1;
      continue;
    }
    if (dry) {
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
      planStreak = 0;
      naStreak = 0;
    } catch (e) {
      const c = note403(e, "actions");
      if (onError(e) === "halt") {
        halted = true;
        rep.actions.pending += 1;
        continue;
      }
      gap403(c, rep.actions);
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
  // listings wholly before the plan floor have no session inside a range that starts on/after the floor, so they do not block it
  const dailyComplete = sealedDaily.length === plan.length - outsideUnsealed && gapped.size === 0;
  let tenminPlanWindow = false;
  let rangeNotAuthorized = 0;
  for (const r of ranges) {
    rangeNotAuthorized = 0;
    const m = await readTenMinRangeManifest(tenStore, r.calendarFrom, r.calendarTo, { allowEmpty: true });
    if (m) {
      rep.tenmin.alreadySealed += 1;
      rep.tenmin.gaps += m.gaps.length;
      continue;
    }
    if (!delistedRangeInsideWindow(r, window)) {
      // only part of this range is inside the scoped window: its member set is not fully planned here, so never seal it
      rep.tenmin.partialOverlap += 1;
      continue;
    }
    if (r.calendarFrom < planFloor) {
      // the plan cannot supply the whole range: never freeze an incomplete range manifest (stays PARTIAL, re-openable on upgrade)
      rep.tenmin.beforePlanFloor += 1;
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
        fetchPages: async (sec, from, to) => {
          if (to >= "2026-08-27" || to > DELISTED_PULL_WINDOW.to || from < DELISTED_DAILY_FROM) return fail("tenmin-request-outside-window");
          try {
            return await deps.client.getTenMinuteRangeReplies(sec, from, to);
          } catch (e) {
            const c = note403(e, "tenmin");
            if (c?.cls === "PLAN_WINDOW") {
              // a range on/after the floor refused for the plan window is systemic: abort the range (unsealed), stop the run
              rep.tenmin.planWindowGaps += 1;
              tenminPlanWindow = true;
            } else if (c?.cls === "NOT_AUTHORIZED") {
              rep.tenmin.notAuthorizedGaps += 1;
              rangeNotAuthorized += 1;
              throw new Error("DELISTED_TENMIN_NOT_AUTHORIZED"); // a recorded per-security gap of the range (never covered)
            }
            throw e;
          }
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
      if (tenminPlanWindow && massive403Of(e)?.cls === "PLAN_WINDOW") stopReason ??= "PLAN_WINDOW";
      else if (rangeNotAuthorized > 0 && errorClass(e) === "TENMIN_UNIVERSE_EMPTY") {
        // every member of this range was refused per ticker: the range stays unsealed (PARTIAL, retried next dispatch); go on
        log("tenmin: range left unsealed (every member refused NOT_AUTHORIZED)");
        continue;
      } else {
        onError(e);
        if (!stopReason) {
          fatal = true;
          stopReason = errorClass(e);
        }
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
  const flags = new Map<string, string>();
  const rest = process.argv.slice(3);
  for (let i = 0; i < rest.length; i += 1) {
    const m = /^--(window-from|window-to)(?:=(.*))?$/u.exec(rest[i]!);
    const v = m ? (m[2] ?? rest[(i += 1)]) : undefined;
    if (!m || v === undefined || flags.has(m[1]!)) {
      console.log("usage: pull.ts run|dry-run [--window-from YYYY-MM-DD] [--window-to YYYY-MM-DD]");
      return 64;
    }
    flags.set(m[1]!, v);
  }
  if (mode !== "run" && mode !== "dry-run") {
    console.log("usage: pull.ts run|dry-run [--window-from YYYY-MM-DD] [--window-to YYYY-MM-DD]");
    return 64;
  }
  const env = process.env;
  // CLI flags win over WINDOW_FROM / WINDOW_TO; validated before anything else (fail closed)
  const window = parseDelistedWindow(flags.get("window-from") ?? env.WINDOW_FROM, flags.get("window-to") ?? env.WINDOW_TO);
  // strict opt-in booleans ("true" / "false" / blank = false; anything else refused); an inconsistent pair is refused before any R2 or Massive access
  const cleanUnsealedOrphans = parseDelistedBoolEnv("clean-unsealed-orphans", env.DELISTED_CLEAN_UNSEALED_ORPHANS);
  const cleanOrphansOnly = parseDelistedBoolEnv("clean-orphans-only", env.DELISTED_CLEAN_ORPHANS_ONLY);
  if (cleanOrphansOnly && !cleanUnsealedOrphans) {
    console.log(`${new Date().toISOString()} RESULT fatal: ${CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS}`);
    return 1;
  }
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
  if (cleanOrphansOnly) {
    // no Massive client with a key: every request is refused; MASSIVE_API_KEY is neither read nor needed
    const refusing = new DelistedMassiveClient({ apiKey: "clean-orphans-only", fetchImpl: async () => fail("clean-orphans-only-request") });
    const only = await runDelistedPull({ r2: r2 as unknown as RawStore, client: refusing, workDir: tmpdir(), dry, window, cleanUnsealedOrphans: true, cleanOrphansOnly: true, out });
    return only.requests === 0 && only.puts === 0 ? 0 : 1;
  }
  const client = dry
    ? new DelistedMassiveClient({ apiKey: "dry-run", fetchImpl: async () => fail("dry-run-request") })
    : new DelistedMassiveClient({ apiKey: env.MASSIVE_API_KEY ?? "" });
  const report = await runDelistedPull({
    r2: r2 as unknown as RawStore,
    client,
    workDir: mkdtempSync(join(env.RUNNER_TEMP ?? tmpdir(), "delisted-survivorship-")),
    dry,
    budgetMs: parseDelistedBudgetMs(env.DELISTED_BUDGET_MS),
    planLookbackYears: parseDelistedPlanLookbackYears(env.DELISTED_PLAN_LOOKBACK_YEARS),
    window,
    cleanUnsealedOrphans,
    ...(dry ? {} : { activeRunCheck: createDelistedActiveRunCheck({ env }) }),
    out,
  });
  if (dry && (report.requests !== 0 || report.puts !== 0)) return 1;
  return report.result === "fatal" || (report.stopReason !== undefined && DELISTED_FLAGGED_STOPS.has(report.stopReason)) ? 1 : 0;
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

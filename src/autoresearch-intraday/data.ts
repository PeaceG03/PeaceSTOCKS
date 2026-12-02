/**
 * Intraday data layer (docs/AUTORESEARCH_INTRADAY_DESIGN.md). Offline except `syncIntradayData`,
 * which uses an injected READ-ONLY reader (GET / LIST only; the workflow passes ReadOnlyR2Client).
 *
 *  - Window: the sealed continuous dev range 2024-11-25..2025-12-31 (two-month Reply Dust ranges
 *    2024-11-01_2024-12-31 .. 2025-11-01_2025-12-31). Every date is refused when > 2026-08-26, and the
 *    sync refuses any range or daily-bar month after the window end (never a holdout object).
 *  - Universe: for each session D, the top 500 by trailing 20-session daily dollar volume computed
 *    strictly from daily sessions <= D-1 (never D itself, never the full sample), with NO filter on
 *    today's ACTIVE status (names that later went inactive keep their history) and both sides of every
 *    ticker-date collision dropped (`applyTickerDateCollisionExclusions` on the daily rows,
 *    `excludedTickerDateKeys` for the session's own slots). Dollar volume (close x volume) is
 *    invariant under split adjustment, so no split factor is needed for the ranking.
 *  - 10-minute bars: decoded from the stored Reply Dust pages through `massiveTenMinuteBarsFromReply`
 *    (the same normalizer the live fetch uses), preserving VALID_TRADED / NO_TRADE / PROVIDER_MISSING
 *    states and 39 vs 21 (half-day) bar counts.
 *  - vol_z_interval_20d: z of log1p(volume at bar b on D) against log1p of the SAME bar index on the
 *    20 prior daily sessions (<= D-1), each split-adjusted to D's share basis (prior volume / product of
 *    split factors effective in (prior, D]); >= 10 observations, else NaN.
 *  - delistedCoverage "MISSING": the stored ranges were planned from today's master links, so names
 *    delisted before the fetch can be absent (survivorship disclosure stamped everywhere).
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { stableJson } from "../append-only-log";
import { assertOutsideRepo } from "../autoresearch/forward-data";
import type { CanonicalTenMinuteBar, CorporateAction, SecurityMasterRecord } from "../contracts";
import type { ReplyDustStore } from "../intraday-reply-dust";
import { sha256Hex } from "../intraday-reply-dust";
import { intradaySessionSpec } from "../intraday";
import { massiveTenMinuteBarsFromReply } from "../massive-provider";
import { applyTickerDateCollisionExclusions, excludedTickerDateKeys } from "../pit-universe";
import { decodeReplyDust, nodeReplyDustBackend, type ReplyDustBackend } from "../reply-dust";
import { resolveSpyBenchmarkId } from "../scanner";
import { splitEventsBySecurity, type SplitEvent } from "../split-adjust";
import { pairRangeForDate } from "../tenmin-history";
import { easternSessionDate, readTenMinRangeManifest, tenMinRangeManifestKey, tenMinRangePrefix, type TenMinRangeManifest } from "../tenmin-range-reply-dust";
import {
  assertIntradayDevDate,
  INTRADAY_CACHE_VERSION,
  INTRADAY_DEV_FROM,
  INTRADAY_DEV_TO,
  LIQUIDITY_LOOKBACK_SESSIONS,
  MAX_BARS,
  UNIVERSE_SIZE,
  VOL_Z_LOOKBACK_SESSIONS,
  VOL_Z_MIN_OBSERVATIONS,
} from "./constants";
import { allocateIntradayColumnar, cell, type IntradayColumnar } from "./columnar";

export const INTRADAY_DATA = "INTRADAY_DATA";
export const INTRADAY_LOOKAHEAD = "INTRADAY_LOOKAHEAD";
export const SECURITY_MASTER_KEY = "permanent/security-master.json";
export const CORPORATE_ACTIONS_KEY = "permanent/corporate-actions.jsonl";
export const DAILY_BARS_PREFIX = "permanent/daily-bars/";
const DAILY_BAR_KEY = /^permanent\/daily-bars\/(\d{4}-\d{2})\.jsonl$/u;
/** Calendar days of daily bars loaded before `from` (covers the 20-session liquidity + vol z lookback). */
export const DAILY_LOOKBACK_DAYS = 45;

const shiftDays = (s: string, n: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface IntradayWindow {
  from: string;
  to: string;
}

export function assertIntradayWindow(w: IntradayWindow): IntradayWindow {
  assertIntradayDevDate(w.from, "window-from");
  assertIntradayDevDate(w.to, "window-to");
  if (!(w.from <= w.to)) throw new Error(`${INTRADAY_DATA}:window-order`);
  return w;
}

export const DEFAULT_INTRADAY_WINDOW: IntradayWindow = { from: INTRADAY_DEV_FROM, to: INTRADAY_DEV_TO };

/** Two-month Reply Dust ranges covering the window; refuses any range ending after the window end. */
export function intradayRangesForWindow(w: IntradayWindow = DEFAULT_INTRADAY_WINDOW): Array<{ calendarFrom: string; calendarTo: string }> {
  assertIntradayWindow(w);
  const out: Array<{ calendarFrom: string; calendarTo: string }> = [];
  let cur = pairRangeForDate(w.from);
  while (cur.calendarFrom <= w.to) {
    if (cur.calendarTo > w.to) throw new Error(`${INTRADAY_DATA}:range-after-window:${cur.calendarFrom}_${cur.calendarTo}`);
    assertIntradayDevDate(cur.calendarTo, "range-to");
    out.push(cur);
    cur = pairRangeForDate(shiftDays(cur.calendarTo, 1));
  }
  return out;
}

export interface LiquidityRow {
  securityId: string;
  sessionDate: string;
  open: number;
  close: number;
  volume: number;
  revision: number;
}

/**
 * PIT top-n by trailing daily dollar volume. Only rows whose sessionDate is in `trailingSessions`
 * (every one strictly before D, else throws) count; rows of D or later can never change the pick.
 * `exclude` drops ids (e.g. a ticker-date collision on D). Ties break by id (code-unit order).
 */
export function selectPitTopLiquid(input: { sessionDate: string; trailingSessions: readonly string[]; rows: Iterable<LiquidityRow>; n: number; exclude?: ReadonlySet<string> }): string[] {
  for (const s of input.trailingSessions) if (!(s < input.sessionDate)) throw new Error(`${INTRADAY_LOOKAHEAD}:${s}>=${input.sessionDate}`);
  const window = new Set(input.trailingSessions);
  const totals = new Map<string, number>();
  for (const r of input.rows) {
    if (!window.has(r.sessionDate)) continue;
    const dv = r.close * r.volume;
    if (!Number.isFinite(dv) || dv <= 0) continue;
    totals.set(r.securityId, (totals.get(r.securityId) ?? 0) + dv);
  }
  return [...totals.entries()]
    .filter(([id]) => !input.exclude?.has(id))
    .sort((a, b) => b[1] - a[1] || byCodeUnit(a[0], b[0]))
    .slice(0, Math.max(0, input.n))
    .map(([id]) => id);
}

export interface IntradayDaily {
  /** Daily sessions present in the data (sorted), all <= window end. */
  sessions: string[];
  bySession: Map<string, LiquidityRow[]>;
  master: SecurityMasterRecord[];
  splits: Map<string, SplitEvent[]>;
  /** securityId|sessionDate keys on either side of a ticker-date collision. */
  collisionKeys: Set<string>;
  spyId: string | undefined;
  collidingTickerDates: number;
  excludedBars: number;
}

/** Loads synced daily bars (loadFrom..to), master and split records from a local data root. */
export async function loadIntradayDaily(root: string, w: IntradayWindow = DEFAULT_INTRADAY_WINDOW): Promise<IntradayDaily> {
  assertIntradayWindow(w);
  const loadFrom = shiftDays(w.from, -DAILY_LOOKBACK_DAYS);
  const kept = new Map<string, LiquidityRow>();
  const dir = join(root, DAILY_BARS_PREFIX);
  const months = existsSync(dir) ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.jsonl$/u.test(f)).map((f) => f.slice(0, 7)).filter((m) => m >= loadFrom.slice(0, 7) && m <= w.to.slice(0, 7)).sort() : [];
  if (!months.length) throw new Error(`${INTRADAY_DATA}:no-daily-bars`);
  for (const m of months) {
    const lines = createInterface({ input: createReadStream(join(dir, `${m}.jsonl`)), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const b = JSON.parse(line) as Partial<LiquidityRow>;
      if (typeof b.securityId !== "string" || typeof b.sessionDate !== "string" || typeof b.close !== "number" || typeof b.volume !== "number") continue;
      if (b.sessionDate < loadFrom || b.sessionDate > w.to) continue;
      const key = `${b.securityId}|${b.sessionDate}`;
      const rev = typeof b.revision === "number" ? b.revision : 0;
      if (!kept.has(key) || rev >= kept.get(key)!.revision) kept.set(key, { securityId: b.securityId, sessionDate: b.sessionDate, open: typeof b.open === "number" ? b.open : Number.NaN, close: b.close, volume: b.volume, revision: rev });
    }
  }
  const master = JSON.parse(readFileSync(join(root, SECURITY_MASTER_KEY), "utf8")) as SecurityMasterRecord[];
  const dates = [...new Set([...kept.values()].map((r) => r.sessionDate))].sort();
  const collision = excludedTickerDateKeys(master, (id, d) => kept.has(`${id}|${d}`), dates);
  const summary = applyTickerDateCollisionExclusions(kept, master); // both sides dropped before ranking
  const actions = readFileSync(join(root, CORPORATE_ACTIONS_KEY), "utf8").split("\n").filter(Boolean).map((s) => JSON.parse(s) as CorporateAction).filter((a) => a.effectiveDate <= w.to);
  const bySession = new Map<string, LiquidityRow[]>();
  for (const r of kept.values()) {
    let list = bySession.get(r.sessionDate);
    if (!list) bySession.set(r.sessionDate, (list = []));
    list.push(r);
  }
  return {
    sessions: [...bySession.keys()].sort(),
    bySession,
    master,
    splits: splitEventsBySecurity(actions),
    collisionKeys: collision.keys,
    spyId: resolveSpyBenchmarkId(master),
    collidingTickerDates: summary.collidingTickerDates,
    excludedBars: summary.excludedBars,
  };
}

/** Window sessions with their 20 prior daily sessions (strictly before D) and PIT top-n universe. */
export function intradayUniverses(daily: IntradayDaily, w: IntradayWindow = DEFAULT_INTRADAY_WINDOW, n = UNIVERSE_SIZE): Array<{ sessionDate: string; barCount: number; ids: string[] }> {
  assertIntradayWindow(w);
  const out: Array<{ sessionDate: string; barCount: number; ids: string[] }> = [];
  for (const [i, D] of daily.sessions.entries()) {
    if (D < w.from || D > w.to) continue;
    assertIntradayDevDate(D, "universe-session");
    const barCount = intradaySessionSpec(D).expectedIntervals;
    if (barCount !== 39 && barCount !== 21) continue;
    const trailing = daily.sessions.slice(Math.max(0, i - LIQUIDITY_LOOKBACK_SESSIONS), i);
    if (trailing.length < LIQUIDITY_LOOKBACK_SESSIONS) continue;
    const rows = trailing.flatMap((d) => daily.bySession.get(d) ?? []);
    const exclude = new Set<string>();
    for (const key of daily.collisionKeys) if (key.endsWith(`|${D}`)) exclude.add(key.slice(0, key.length - D.length - 1));
    out.push({ sessionDate: D, barCount, ids: selectPitTopLiquid({ sessionDate: D, trailingSessions: trailing, rows, n, exclude }) });
  }
  return out;
}

/** Index of the sealed range holding session `d` (-1 when none). */
const rangeIndexOf = (ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>, d: string): number => ranges.findIndex((r) => d >= r.calendarFrom && d <= r.calendarTo);

/**
 * Exact (range, name) Reply Dust needs of the build, per range index. A name's pages in a range feed the
 * cache only through (a) its own bars on a session D in that range where it is in D's PIT top-n and
 * (b) the vol z history of a session D (any later range) where it is in D's top-n and the range holds one
 * of D's 20 prior sessions. Everything else is never read, so it never needs to be synced.
 */
export function pitRangeNeeds(
  universes: ReadonlyArray<{ sessionDate: string; ids: readonly string[] }>,
  dailySessions: readonly string[],
  ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>,
): Array<Set<string>> {
  const needs = ranges.map(() => new Set<string>());
  const dailyIndex = new Map(dailySessions.map((d, i) => [d, i] as const));
  for (const u of universes) {
    const di = dailyIndex.get(u.sessionDate);
    if (di === undefined) continue;
    const priors = dailySessions.slice(Math.max(0, di - VOL_Z_LOOKBACK_SESSIONS), di);
    for (const p of priors) if (!(p < u.sessionDate)) throw new Error(`${INTRADAY_LOOKAHEAD}:range-needs`);
    for (const ri of new Set([u.sessionDate, ...priors].map((d) => rangeIndexOf(ranges, d)))) {
      if (ri < 0) continue;
      for (const id of u.ids) needs[ri]!.add(id);
    }
  }
  return needs;
}

/** Local read-only Reply Dust mirror (files at <root>/<key>). */
export class LocalReplyDustStore implements ReplyDustStore {
  constructor(readonly root: string) {}
  async get(key: string): Promise<Uint8Array | undefined> {
    const p = join(this.root, key);
    return existsSync(p) ? new Uint8Array(readFileSync(p)) : undefined;
  }
  async put(): Promise<void> {
    throw new Error(`${INTRADAY_DATA}:read-only`);
  }
  async head(): Promise<undefined> {
    return undefined;
  }
  async list(): Promise<string[]> {
    throw new Error(`${INTRADAY_DATA}:no-list`);
  }
}

/**
 * Canonical 10-minute bars of one security for the wanted sessions of one sealed range: every stored
 * page verified (byte length, file sha256, reply sha256) and decoded, results grouped by Eastern
 * session date, and each session rebuilt with `massiveTenMinuteBarsFromReply`.
 */
export async function decodeRangeSecurity(
  store: Pick<ReplyDustStore, "get">,
  manifest: TenMinRangeManifest,
  securityId: string,
  wanted: ReadonlySet<string>,
  backend: ReplyDustBackend = nodeReplyDustBackend,
): Promise<Map<string, CanonicalTenMinuteBar[]>> {
  const out = new Map<string, CanonicalTenMinuteBar[]>();
  const sec = manifest.securities.find((s) => s.securityId === securityId);
  if (!sec) return out;
  for (const fetch of sec.fetches) {
    // Compact v2 manifests (the production format) hydrate `fetch.sessionDates` as [] and `file.sessionDates`
    // as [], so session membership can NOT come from the manifest: decode every page of any fetch whose
    // [fetchFrom, fetchTo] touches a wanted session and take the days from the decoded results themselves.
    let touches = false;
    for (const d of wanted) if (d >= fetch.fetchFrom && d <= fetch.fetchTo) touches = true;
    if (!touches) continue;
    const byDay = new Map<string, Array<Record<string, unknown>>>();
    let requestId: unknown;
    for (const file of [...fetch.files].sort((a, b) => a.page - b.page)) {
      const bytes = await store.get(`${tenMinRangePrefix(manifest.rangeFrom, manifest.rangeTo)}/${file.relativePath}`);
      if (!bytes) throw new Error(`${INTRADAY_DATA}:page-missing:p${file.page}`);
      if (file.byteLength > 0 && bytes.length !== file.byteLength) throw new Error(`${INTRADAY_DATA}:page-length:p${file.page}`);
      if (file.fileSha256 && sha256Hex(bytes) !== file.fileSha256) throw new Error(`${INTRADAY_DATA}:page-sha256:p${file.page}`);
      const reply = decodeReplyDust(bytes, backend);
      if (file.replySha256 && sha256Hex(reply) !== file.replySha256) throw new Error(`${INTRADAY_DATA}:reply-sha256:p${file.page}`);
      if (file.replyByteLength > 0 && reply.length !== file.replyByteLength) throw new Error(`${INTRADAY_DATA}:reply-length:p${file.page}`);
      const parsed = JSON.parse(new TextDecoder().decode(reply)) as Record<string, unknown>;
      if (requestId === undefined) requestId = parsed.request_id;
      for (const raw of Array.isArray(parsed.results) ? parsed.results : []) {
        if (!raw || typeof raw !== "object" || typeof (raw as { t?: unknown }).t !== "number") continue;
        const d = easternSessionDate((raw as { t: number }).t);
        let list = byDay.get(d);
        if (!list) byDay.set(d, (list = []));
        list.push(raw as Record<string, unknown>);
      }
    }
    const days = [...byDay.keys()].filter((d) => wanted.has(d)).sort(byCodeUnit);
    for (const d of days) {
      if (out.has(d)) throw new Error(`${INTRADAY_DATA}:overlapping-fetches`);
      out.set(
        d,
        massiveTenMinuteBarsFromReply({
          provider: manifest.provider,
          sessionDate: d,
          securityId,
          symbol: fetch.symbol,
          reply: { results: byDay.get(d) ?? [], ...(requestId === undefined ? {} : { request_id: requestId }) },
          observedAt: fetch.observedAt || `sealed-range:${manifest.rangeFrom}_${manifest.rangeTo}`,
        }),
      );
    }
  }
  return out;
}

export interface IntradaySyncReader {
  get(key: string): Promise<Uint8Array | undefined>;
  list(prefix: string): Promise<string[]>;
}

export function allowedSyncKey(key: string, w: IntradayWindow): boolean {
  if (key.includes("..") || key.includes("\\") || key.startsWith("/")) return false; // no traversal out of the sealed prefixes
  if (key === SECURITY_MASTER_KEY || key === CORPORATE_ACTIONS_KEY) return true;
  const m = DAILY_BAR_KEY.exec(key);
  if (m) return m[1]! <= w.to.slice(0, 7);
  return intradayRangesForWindow(w).some((r) => key.startsWith(`${tenMinRangePrefix(r.calendarFrom, r.calendarTo)}/`));
}

export const INTRADAY_SYNC_CONCURRENCY_DEFAULT = 16;
export const INTRADAY_SYNC_CONCURRENCY_MAX = 24;

/** Bounded-parallel map: at most `concurrency` calls in flight; the first failure stops new work and rejects. */
export async function runBounded<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: { error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const item = items[next]!;
      next += 1;
      try {
        await fn(item);
      } catch (error) {
        failed ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failed) throw failed.error;
}

/**
 * Read-only two-phase PIT sync to a local folder OUTSIDE the repo.
 *  Phase 1: security master, split records and the dev daily-bar months (<= window end month; every 2026 key refused).
 *  Phase 2: from those local files, the exact PIT top-n universes decide which sealed-range pages are needed
 *           (`pitRangeNeeds`; plus the SPY benchmark id when the master has it); the sealed manifests give the
 *           exact page keys, so nothing is listed.
 *  Phase 3: only those pages (and the range manifests) download, with bounded concurrency.
 * Any other key is refused. Counts are aggregate only.
 */
export async function syncIntradayData(options: { reader: IntradaySyncReader; dest: string; window?: IntradayWindow; n?: number; concurrency?: number; repoRoot?: string; log?: (s: string) => void }): Promise<Record<string, number>> {
  const w = assertIntradayWindow(options.window ?? DEFAULT_INTRADAY_WINDOW);
  const requested = options.concurrency ?? INTRADAY_SYNC_CONCURRENCY_DEFAULT;
  if (!Number.isInteger(requested) || requested < 1) throw new Error(`${INTRADAY_DATA}:sync-concurrency`);
  const concurrency = Math.min(requested, INTRADAY_SYNC_CONCURRENCY_MAX);
  assertOutsideRepo(options.dest, options.repoRoot);
  const counts: Record<string, number> = { objects: 0, bytes: 0, dailyMonths: 0, ranges: 0, rangePages: 0, universeNames: 0, pitUnionSecurities: 0, tenminObjectsMatched: 0, tenminObjectsSkipped: 0, concurrency };
  const write = (key: string, body: Uint8Array): void => {
    if (!allowedSyncKey(key, w)) throw new Error(`${INTRADAY_DATA}:sync-key-refused`);
    const p = join(options.dest, key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    counts.objects! += 1;
    counts.bytes! += body.byteLength;
  };
  const fetchKey = async (key: string): Promise<Uint8Array> => {
    if (!allowedSyncKey(key, w)) throw new Error(`${INTRADAY_DATA}:sync-key-refused`);
    const body = await options.reader.get(key);
    if (!body) throw new Error(`${INTRADAY_DATA}:missing-object`);
    write(key, body);
    return body;
  };
  // Phase 1: master, split records, dev daily-bar months.
  const loadMonth = shiftDays(w.from, -DAILY_LOOKBACK_DAYS).slice(0, 7);
  const dailyKeys = (await options.reader.list(DAILY_BARS_PREFIX))
    .sort()
    .filter((key) => {
      const m = DAILY_BAR_KEY.exec(key);
      return !!m && m[1]! >= loadMonth && allowedSyncKey(key, w); // months after the window (including every 2026 month) are refused
    });
  await runBounded([SECURITY_MASTER_KEY, CORPORATE_ACTIONS_KEY, ...dailyKeys], concurrency, async (key) => {
    await fetchKey(key);
  });
  counts.dailyMonths = dailyKeys.length;
  options.log?.(`intraday sync: phase 1 objects=${counts.objects} dailyMonths=${counts.dailyMonths}; aggregate only`);
  // Phase 2: exact PIT union per sealed range (same loader + universe function as the cache build).
  const daily = await loadIntradayDaily(options.dest, w);
  const ranges = intradayRangesForWindow(w);
  const universes = intradayUniverses(daily, w, options.n ?? UNIVERSE_SIZE);
  const needs = pitRangeNeeds(universes, daily.sessions, ranges);
  counts.universeNames = new Set(universes.flatMap((u) => u.ids)).size;
  counts.pitUnionSecurities = counts.universeNames;
  const mirror: ReplyDustStore = {
    get: async (key) => fetchKey(key),
    put: async () => {
      throw new Error(`${INTRADAY_DATA}:read-only`);
    },
    head: async () => undefined,
    list: async () => {
      throw new Error(`${INTRADAY_DATA}:no-list`);
    },
  };
  const manifests = new Array<TenMinRangeManifest>(ranges.length);
  await runBounded(ranges.map((r, ri) => ri), concurrency, async (ri) => {
    const r = ranges[ri]!;
    const manifest = await readTenMinRangeManifest(mirror, r.calendarFrom, r.calendarTo);
    if (!manifest) throw new Error(`${INTRADAY_DATA}:range-manifest-missing:${r.calendarFrom}_${r.calendarTo}`);
    manifests[ri] = manifest;
  });
  counts.ranges = ranges.length;
  const pageKeys = new Set<string>();
  let manifestPages = 0;
  ranges.forEach((r, ri) => {
    const want = new Set(needs[ri]);
    if (daily.spyId) want.add(daily.spyId);
    for (const sec of manifests[ri]!.securities)
      for (const f of sec.fetches)
        for (const file of f.files) {
          manifestPages += 1;
          if (want.has(sec.securityId)) pageKeys.add(`${tenMinRangePrefix(r.calendarFrom, r.calendarTo)}/${file.relativePath}`);
        }
  });
  // Phase 3: matched pages only, in a deterministic order, bounded-parallel.
  const keys = [...pageKeys].sort(byCodeUnit);
  counts.tenminObjectsMatched = keys.length;
  counts.tenminObjectsSkipped = manifestPages - keys.length;
  counts.rangePages = keys.length;
  let done = 0;
  await runBounded(keys, concurrency, async (key) => {
    await fetchKey(key);
    done += 1;
    if (done % 1000 === 0) options.log?.(`intraday sync: pages ${done}/${keys.length}; aggregate only`);
  });
  options.log?.(`intraday sync: pitUnionSecurities=${counts.pitUnionSecurities} tenminObjectsMatched=${counts.tenminObjectsMatched} tenminObjectsSkipped=${counts.tenminObjectsSkipped} concurrency=${concurrency}; aggregate only`);
  return counts;
}

function fileSha(path: string): string {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "absent";
}

/** Cache key: sha256 over daily month files, master, split records, range manifests, version, window. */
export function intradayDataManifestSha256(root: string, w: IntradayWindow = DEFAULT_INTRADAY_WINDOW, n = UNIVERSE_SIZE): string {
  assertIntradayWindow(w);
  const loadMonth = shiftDays(w.from, -DAILY_LOOKBACK_DAYS).slice(0, 7);
  const dir = join(root, DAILY_BARS_PREFIX);
  const daily = existsSync(dir)
    ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.jsonl$/u.test(f) && f.slice(0, 7) >= loadMonth && f.slice(0, 7) <= w.to.slice(0, 7)).sort().map((f) => [f, fileSha(join(dir, f))])
    : [];
  const ranges = intradayRangesForWindow(w).map((r) => [`${r.calendarFrom}_${r.calendarTo}`, fileSha(join(root, tenMinRangeManifestKey(r.calendarFrom, r.calendarTo)))]);
  return createHash("sha256")
    .update(stableJson({ cacheVersion: INTRADAY_CACHE_VERSION, window: w, n, daily, master: fileSha(join(root, SECURITY_MASTER_KEY)), splits: fileSha(join(root, CORPORATE_ACTIONS_KEY)), ranges }))
    .digest("hex");
}

/** Split multiplier for a prior session's volume onto session D's share basis (NaN = unusable record). */
export function volumeSplitDivisor(events: readonly SplitEvent[] | undefined, prior: string, D: string): number {
  let m = 1;
  for (const e of events ?? []) if (e.effectiveDate > prior && e.effectiveDate <= D) m *= e.factor;
  return m;
}

/**
 * vol_z of `current` against prior same-bar volumes (already split-adjusted). log1p space, sample sd,
 * >= VOL_Z_MIN_OBSERVATIONS finite observations, else NaN.
 */
export function volumeZ(current: number, prior: readonly number[]): number {
  if (!Number.isFinite(current) || current < 0) return Number.NaN;
  const xs = prior.filter((v) => Number.isFinite(v) && v >= 0).map((v) => Math.log1p(v));
  if (xs.length < VOL_Z_MIN_OBSERVATIONS) return Number.NaN;
  const mean = xs.reduce((a, v) => a + v, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, v) => a + (v - mean) ** 2, 0) / (xs.length - 1));
  return sd > 1e-12 ? (Math.log1p(current) - mean) / sd : Number.NaN;
}

/** Bar volume for history: VALID_TRADED volume, NO_TRADE 0, any other state NaN. */
const barVolume = (b: CanonicalTenMinuteBar): number => (b.state === "VALID_TRADED" ? (b.volume ?? Number.NaN) : b.state === "NO_TRADE" ? 0 : Number.NaN);

/** Source of decoded bars for the builder (Reply Dust in production, synthetic in tests). */
export type BarsSource = (rangeIndex: number, ids: ReadonlySet<string>, wanted: ReadonlySet<string>) => Promise<Map<string, Map<string, CanonicalTenMinuteBar[]>>>;

export function replyDustBarsSource(root: string, w: IntradayWindow = DEFAULT_INTRADAY_WINDOW): BarsSource {
  const store = new LocalReplyDustStore(root);
  const ranges = intradayRangesForWindow(w);
  return async (ri, ids, wanted) => {
    const r = ranges[ri]!;
    const manifest = await readTenMinRangeManifest(store, r.calendarFrom, r.calendarTo);
    if (!manifest) throw new Error(`${INTRADAY_DATA}:range-manifest-missing:${r.calendarFrom}_${r.calendarTo}`);
    const out = new Map<string, Map<string, CanonicalTenMinuteBar[]>>();
    for (const id of [...ids].sort(byCodeUnit)) {
      const got = await decodeRangeSecurity(store, manifest, id, wanted);
      if (got.size) out.set(id, got);
    }
    return out;
  };
}

/**
 * Builds the columnar dev cache. Price columns come only from session D's own bars; vol z for D uses
 * only the 20 daily sessions strictly before D (split-adjusted); SPY open->close from daily bars.
 */
export async function buildIntradayColumnar(options: { daily: IntradayDaily; bars: BarsSource; window?: IntradayWindow; n?: number; manifestSha256?: string; ranges?: Array<{ calendarFrom: string; calendarTo: string }>; fullUnion?: boolean }): Promise<IntradayColumnar> {
  const w = assertIntradayWindow(options.window ?? DEFAULT_INTRADAY_WINDOW);
  const n = options.n ?? UNIVERSE_SIZE;
  const { daily } = options;
  const universes = intradayUniverses(daily, w, n);
  const ranges = options.ranges ?? intradayRangesForWindow(w);
  const data = allocateIntradayColumnar(universes.map((u) => u.sessionDate), n);
  const sIndex = new Map(universes.map((u, s) => [u.sessionDate, s] as const));
  const slotOf = new Map<string, number>(); // `${s}|${id}` -> slot
  universes.forEach((u, s) => {
    data.barCount[s] = u.barCount;
    u.ids.forEach((id, k) => {
      slotOf.set(`${s}|${id}`, k);
      data.slotFilled[s * n + k] = 1;
    });
  });
  const union = new Set(universes.flatMap((u) => u.ids));
  // Decode only the (range, name) pairs the cache can read (a two-phase PIT sync leaves the rest unsynced).
  // `fullUnion` is the reference mode (every union name in every range) used to prove byte parity in tests.
  const needs = options.fullUnion ? undefined : pitRangeNeeds(universes, daily.sessions, ranges);
  const history = new Map<string, Map<string, Float32Array>>(); // id -> date -> per-bar volume
  let barsDecoded = 0;
  let validBars = 0;
  for (const [ri, r] of ranges.entries()) {
    const wanted = new Set(daily.sessions.filter((d) => d >= r.calendarFrom && d <= r.calendarTo && d <= w.to));
    for (const d of wanted) assertIntradayDevDate(d, "range-session");
    const got = await options.bars(ri, needs ? needs[ri]! : union, wanted);
    for (const [id, days] of got) {
      let h = history.get(id);
      if (!h) history.set(id, (h = new Map()));
      for (const [d, bars] of days) {
        assertIntradayDevDate(d, "bar-session");
        if (daily.collisionKeys.has(`${id}|${d}`)) continue;
        const vol = new Float32Array(MAX_BARS).fill(Number.NaN);
        for (const b of bars) if (b.intervalIndex >= 0 && b.intervalIndex < MAX_BARS) vol[b.intervalIndex] = barVolume(b);
        h.set(d, vol);
        const s = sIndex.get(d);
        const k = s === undefined ? undefined : slotOf.get(`${s}|${id}`);
        if (s === undefined || k === undefined) continue;
        for (const b of bars) {
          if (b.intervalIndex < 0 || b.intervalIndex >= data.barCount[s]!) continue;
          const i = cell(n, s, b.intervalIndex, k);
          barsDecoded += 1;
          if (b.state === "VALID_TRADED" && b.open! > 0 && b.close! > 0) {
            data.valid[i] = 1;
            data.open[i] = b.open!;
            data.high[i] = b.high!;
            data.low[i] = b.low!;
            data.close[i] = b.close!;
            data.vwap[i] = b.vwap ?? Number.NaN;
            data.volume[i] = b.volume!;
            validBars += 1;
          } else if (b.state === "NO_TRADE") data.volume[i] = 0;
        }
      }
    }
  }
  // Cross-session interval-matched volume z (strictly sessions <= D-1, split-adjusted to D).
  const dailyIndex = new Map(daily.sessions.map((d, i) => [d, i] as const));
  universes.forEach((u, s) => {
    const di = dailyIndex.get(u.sessionDate)!;
    const priors = daily.sessions.slice(Math.max(0, di - VOL_Z_LOOKBACK_SESSIONS), di);
    for (const p of priors) if (!(p < u.sessionDate)) throw new Error(`${INTRADAY_LOOKAHEAD}:vol-z`);
    u.ids.forEach((id, k) => {
      const h = history.get(id);
      const today = h?.get(u.sessionDate);
      if (!h || !today) return;
      const divisors = priors.map((p) => volumeSplitDivisor(daily.splits.get(id), p, u.sessionDate));
      for (let b = 0; b < u.barCount; b += 1) {
        const prior: number[] = [];
        priors.forEach((p, j) => {
          const v = h.get(p)?.[b];
          if (v !== undefined && Number.isFinite(divisors[j]!) && divisors[j]! > 0) prior.push(v / divisors[j]!);
        });
        data.volZ[cell(n, s, b, k)] = volumeZ(today[b]!, prior);
      }
    });
    if (daily.spyId) {
      const row = daily.bySession.get(u.sessionDate)?.find((x) => x.securityId === daily.spyId);
      if (row && row.open > 0 && row.close > 0) data.spySession[s] = row.close / row.open - 1;
    }
  });
  // Anonymous cross-session link (cache v3): the slot of the same name in the previous cached session and the
  // split factor product effective in (prev, D] (prices x factor -> D's share basis). An unusable split record
  // (NaN / <= 0) breaks the link, so the multi-day engine exits instead of carrying a mis-scaled position.
  let linkedSlots = 0;
  let brokenSplitLinks = 0;
  universes.forEach((u, s) => {
    if (s === 0) return;
    const prev = universes[s - 1]!.sessionDate;
    u.ids.forEach((id, k) => {
      const p = slotOf.get(`${s - 1}|${id}`);
      if (p === undefined) return;
      const factor = volumeSplitDivisor(daily.splits.get(id), prev, u.sessionDate);
      if (!(Number.isFinite(factor) && factor > 0)) {
        brokenSplitLinks += 1;
        return;
      }
      data.prevSlot[s * n + k] = p;
      data.prevPriceFactor[s * n + k] = factor;
      linkedSlots += 1;
    });
  });
  // Fail closed: an empty / all-NaN cache must never be produced (the v1 production build silently decoded 0 bars).
  if (barsDecoded === 0) throw new Error(`${INTRADAY_DATA}:no-bars-decoded`);
  if (validBars === 0) throw new Error(`${INTRADAY_DATA}:no-valid-bars`);
  data.coverage = {
    sessions: universes.length,
    halfDays: universes.filter((u) => u.barCount === 21).length,
    universeNames: union.size,
    slotsFilled: universes.reduce((a, u) => a + u.ids.length, 0),
    barsDecoded,
    validBars,
    linkedSlots,
    brokenSplitLinks,
    collidingTickerDates: daily.collidingTickerDates,
    excludedDailyBars: daily.excludedBars,
  };
  if (options.manifestSha256) data.manifestSha256 = options.manifestSha256;
  return data;
}

export const resolveOut = (p: string): string => resolve(p);

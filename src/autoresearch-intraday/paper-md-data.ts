/**
 * Paper-zone data layer for the daily paper picker (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.11 / 8.12). Reads a LOCAL synced
 * data root (outside the repo); `syncPaperData` fills that root read-only (GET / LIST) from R2.
 *
 * Same building blocks as the holdout layer (`loadDailyWindow`, `windowUniverses`, `buildColumnarWithGuard`, the verified Reply
 * Dust decoder), with a paper guard:
 *   - every CACHED session (what the engine simulates) is a paper-zone date: strictly after the sealed holdout end
 *     (2026-11-20) and <= the target date D; only COMPLETED sessions are cached (see below);
 *   - lookback inputs (the 20 trailing daily sessions for the PIT universe and the 20 prior sessions' 10-minute volume for
 *     vol z) may precede the paper zone, but never precede the dev end and never follow the last cached session: they are feature
 *     inputs only and no return of a pre-paper session is ever simulated or scored;
 *   - nothing after the last cached session (<= D) is ever loaded.
 *
 * 10-minute sources per day (so daily pick sheets work on the OPEN current month, before its two-month range is sealed):
 *   1. `top500` source and day <= 2026-11-20: the sealed targeted pull under `intraday-holdout-top500/` (lookback only);
 *   2. the sealed full-market two-month range, when its manifest exists;
 *   3. otherwise the open range's per-session `tenmin-daily` objects through the checksummed daily index
 *      (`<range>/daily/<D>.json`), every page verified (byte length, file sha256, reply sha256) exactly like a sealed range.
 * A paper session counts as COMPLETED when its range is sealed or its daily index carries the done-day stamp (`done`); the
 * dataset ends at the last completed session of the unbroken prefix (an open, not-done day and everything after it is dropped).
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CanonicalTenMinuteBar } from "../contracts";
import type { ReplyDustStore } from "../intraday-reply-dust";
import { readTenMinDailyIndex, tenMinDailyIndexKey, type TenMinDailyIndex } from "../tenmin-daily-liquid";
import { pairRangeForDate } from "../tenmin-history";
import { readTenMinRangeManifest, tenMinRangeManifestKey, tenMinRangePrefix, type TenMinRangeManifest } from "../tenmin-range-reply-dust";
import { allocateIntradayColumnar } from "./columnar";
import { HOLDOUT_END, INTRADAY_DEV_TO, UNIVERSE_SIZE, isRealDate } from "./constants";
import {
  CORPORATE_ACTIONS_KEY,
  DAILY_BARS_PREFIX,
  DAILY_LOOKBACK_DAYS,
  INTRADAY_DATA,
  INTRADAY_SYNC_CONCURRENCY_DEFAULT,
  INTRADAY_SYNC_CONCURRENCY_MAX,
  LocalReplyDustStore,
  SECURITY_MASTER_KEY,
  decodeRangeSecurity,
  pitRangeNeeds,
  runBounded,
  type BarsSource,
  type IntradayDaily,
  type IntradaySyncReader,
} from "./data";
import { buildColumnarWithGuard, holdoutPhysicalKey, holdoutSourceStore, loadDailyWindow, surrogateDevDates, windowUniverses, type WindowUniverse } from "./md-holdout-data";
import { assertPaperDate, PAPER_REFUSED, PAPER_ZONE_FROM, type PaperDataset } from "./paper-md";
import { assertOutsideRepoReal } from "./paper-fs";

const shiftDays = (s: string, n: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const refuse = (why: string): never => {
  throw new Error(`${PAPER_REFUSED}:data:${why}`);
};
type Range = { calendarFrom: string; calendarTo: string };

/** First daily-bar date loaded (lookback of the first paper universes). */
export const PAPER_DAILY_FROM = shiftDays(PAPER_ZONE_FROM, -DAILY_LOOKBACK_DAYS);
export const PAPER_TENMIN_SOURCES = ["full", "top500"] as const;
export type PaperTenMinSource = (typeof PAPER_TENMIN_SOURCES)[number];
export function assertPaperTenMinSource(v: unknown): PaperTenMinSource {
  if (!PAPER_TENMIN_SOURCES.includes(v as PaperTenMinSource)) return refuse(`tenmin-source:${String(v).slice(0, 20)}`);
  return v as PaperTenMinSource;
}

/** Two-month Reply Dust ranges touching [PAPER_DAILY_FROM, D] (lookback volume history + paper sessions). */
export function paperRanges(date: string): Range[] {
  assertPaperDate(date, "target-date");
  const out: Range[] = [];
  let cur = pairRangeForDate(PAPER_DAILY_FROM);
  while (cur.calendarFrom <= date) {
    out.push(cur);
    cur = pairRangeForDate(shiftDays(cur.calendarTo, 1));
  }
  return out;
}

/** Guard injected into the shared builder: cached sessions are paper-zone and <= D; lookback inputs are (dev end, D]. */
export function paperGuard(date: string): (d: string, role: string) => void {
  return (d, role) => {
    if (role === "cache-session" || role === "universe-session") {
      assertPaperDate(d, role);
      if (d > date) refuse(`${role}:after-target-date`);
      return;
    }
    if (!isRealDate(d) || !(d > INTRADAY_DEV_TO) || d > date) refuse(`${role}:${d}`);
  };
}

const usesTop500 = (source: PaperTenMinSource, d: string): boolean => source === "top500" && d <= HOLDOUT_END;

/** Verified bars of one security from one open-range daily index entry (pseudo one-fetch manifest, same verifying decoder). */
async function decodeDailyIndexSecurity(store: Pick<ReplyDustStore, "get">, index: TenMinDailyIndex, securityId: string, day: string): Promise<CanonicalTenMinuteBar[] | undefined> {
  const entry = index.stored.find((e) => e.securityId === securityId);
  if (!entry) return undefined;
  const pseudo = { provider: index.provider, rangeFrom: index.rangeFrom, rangeTo: index.rangeTo, securities: [{ securityId, fetches: [entry.fetch] }] } as unknown as TenMinRangeManifest;
  return (await decodeRangeSecurity(store, pseudo, securityId, new Set([day]))).get(day);
}

export interface PaperSourceCounts {
  sealedRangeSessions: number;
  openDailySessions: number;
  top500Sessions: number;
}

/** 10-minute bars source over sealed ranges, the top-500 holdout pull (lookback) and open-range daily objects. */
export function paperBarsSource(root: string, ranges: readonly Range[], source: PaperTenMinSource = "full", counts?: PaperSourceCounts): BarsSource {
  const store = new LocalReplyDustStore(root);
  const top = holdoutSourceStore(store, "top500");
  const fullManifests = new Map<number, Promise<TenMinRangeManifest | undefined>>();
  const topManifests = new Map<number, Promise<TenMinRangeManifest | undefined>>();
  const indexes = new Map<string, Promise<TenMinDailyIndex | undefined>>();
  return async (ri, ids, wanted) => {
    const r = ranges[ri]!;
    const out = new Map<string, Map<string, CanonicalTenMinuteBar[]>>();
    const put = (id: string, d: string, bars: CanonicalTenMinuteBar[]): void => {
      let m = out.get(id);
      if (!m) out.set(id, (m = new Map()));
      if (m.has(d)) throw new Error(`${INTRADAY_DATA}:overlapping-fetches`);
      m.set(d, bars);
    };
    const days = [...wanted].sort(byCodeUnit);
    const low = new Set(days.filter((d) => usesTop500(source, d)));
    const rest = new Set(days.filter((d) => !low.has(d)));
    const sortedIds = [...ids].sort(byCodeUnit);
    if (low.size) {
      if (!topManifests.has(ri)) topManifests.set(ri, readTenMinRangeManifest(top, r.calendarFrom, r.calendarTo));
      const m = await topManifests.get(ri)!;
      if (!m) throw new Error(`${INTRADAY_DATA}:range-manifest-missing:top500:${r.calendarFrom}_${r.calendarTo}`);
      for (const id of sortedIds) for (const [d, bars] of await decodeRangeSecurity(top, m, id, low)) put(id, d, bars);
      if (counts) counts.top500Sessions += low.size;
    }
    if (!rest.size) return out;
    if (!fullManifests.has(ri)) fullManifests.set(ri, readTenMinRangeManifest(store, r.calendarFrom, r.calendarTo));
    const sealed = await fullManifests.get(ri)!;
    if (sealed) {
      for (const id of sortedIds) for (const [d, bars] of await decodeRangeSecurity(store, sealed, id, rest)) put(id, d, bars);
      if (counts) counts.sealedRangeSessions += rest.size;
      return out;
    }
    for (const d of rest) {
      if (!indexes.has(d)) indexes.set(d, readTenMinDailyIndex(store, d)); // checksum-verified
      const index = await indexes.get(d)!;
      if (!index) continue; // no bars that day (an absent day is handled like any missing bar: never invented)
      if (index.rangeFrom !== r.calendarFrom || index.rangeTo !== r.calendarTo) throw new Error(`${INTRADAY_DATA}:daily-index-range:${d}`);
      for (const id of sortedIds) {
        const bars = await decodeDailyIndexSecurity(store, index, id, d);
        if (bars) put(id, d, bars);
      }
      if (counts) counts.openDailySessions += 1;
    }
    return out;
  };
}

/** Number of leading paper sessions that are COMPLETED (sealed full-market range, or a daily index with the done-day stamp). */
export async function completedPaperPrefix(root: string, sessions: readonly string[]): Promise<number> {
  const store = new LocalReplyDustStore(root);
  const sealed = new Map<string, boolean>();
  for (const [i, d] of sessions.entries()) {
    const r = pairRangeForDate(d);
    const key = `${r.calendarFrom}_${r.calendarTo}`;
    if (!sealed.has(key)) sealed.set(key, existsSync(join(root, tenMinRangeManifestKey(r.calendarFrom, r.calendarTo))));
    if (sealed.get(key)) continue;
    const index = await readTenMinDailyIndex(store, d);
    if (!index?.done) return i;
  }
  return sessions.length;
}

export interface PaperLoadMeta {
  asOf: string;
  sessionDate: string;
  sessions: number;
  droppedOpenSessions: number;
  counts: PaperSourceCounts;
}

/**
 * Loads the paper dataset as of date D: cached sessions [PAPER_ZONE_FROM, last completed session <= D]. The target session of
 * the picker is `meta.sessionDate` (= D when D itself is completed).
 */
export async function loadPaperDataset(root: string, date: string, options: { n?: number; source?: PaperTenMinSource; bars?: BarsSource } = {}): Promise<PaperDataset & { meta: PaperLoadMeta }> {
  assertPaperDate(date, "as-of-date");
  const n = options.n ?? UNIVERSE_SIZE;
  const source = assertPaperTenMinSource(options.source ?? "full");
  const first = await loadDailyWindow(root, PAPER_DAILY_FROM, date);
  const all = windowUniverses(first, PAPER_ZONE_FROM, date, paperGuard(date), n);
  const keep = await completedPaperPrefix(root, all.map((u) => u.sessionDate));
  if (!keep) return refuse("no-completed-paper-session");
  const last = all[keep - 1]!.sessionDate;
  // Re-load everything with the window cut at the last completed session (nothing after it is ever read).
  const daily: IntradayDaily = last === date ? first : await loadDailyWindow(root, PAPER_DAILY_FROM, last);
  const universes: WindowUniverse[] = windowUniverses(daily, PAPER_ZONE_FROM, last, paperGuard(last), n);
  if (universes.length !== keep || universes.at(-1)!.sessionDate !== last) return refuse("universe-cut-mismatch");
  const ranges = paperRanges(last);
  const counts: PaperSourceCounts = { sealedRangeSessions: 0, openDailySessions: 0, top500Sessions: 0 };
  const engine = await buildColumnarWithGuard({
    daily,
    bars: options.bars ?? paperBarsSource(root, ranges, source, counts),
    universes,
    ranges,
    windowTo: last,
    guard: paperGuard(last),
    allocate: (dates, slots) => {
      for (const d of dates) paperGuard(last)(d, "cache-session");
      return allocateIntradayColumnar(surrogateDevDates(dates.length), slots); // engine view: the engine never reads dates
    },
    n,
  });
  const symbols = new Map(daily.master.map((m) => [m.securityId, m.currentSymbol] as const));
  return {
    dates: universes.map((u) => u.sessionDate),
    engine,
    slotIds: universes.map((u) => [...u.ids]),
    symbols,
    meta: { asOf: date, sessionDate: last, sessions: keep, droppedOpenSessions: all.length - keep, counts },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Read-only sync (GET / LIST only) of exactly the paper inputs
// ---------------------------------------------------------------------------------------------------------------

const DAILY_BAR_KEY = /^permanent\/daily-bars\/(\d{4}-\d{2})\.jsonl$/u;

/** Sync allow-list for date D: master, splits, daily-bar months [PAPER_DAILY_FROM .. D], and objects under the paper ranges (full or top-500 physical prefix). */
export function allowedPaperSyncKey(key: string, date: string): boolean {
  if (key.includes("..") || key.includes("\\") || key.startsWith("/")) return false;
  if (key === SECURITY_MASTER_KEY || key === CORPORATE_ACTIONS_KEY) return true;
  const m = DAILY_BAR_KEY.exec(key);
  if (m) return m[1]! >= PAPER_DAILY_FROM.slice(0, 7) && m[1]! <= date.slice(0, 7);
  for (const r of paperRanges(date)) {
    const logical = tenMinRangePrefix(r.calendarFrom, r.calendarTo);
    if (key.startsWith(`${logical}/`)) return true;
    if (r.calendarFrom <= HOLDOUT_END && key.startsWith(`${holdoutPhysicalKey(`${logical}/x`, "top500").slice(0, -2)}/`)) return true;
  }
  return false;
}

/**
 * Read-only sync for as-of date D to a local folder OUTSIDE the repo: phase 1 master, splits and daily-bar months; phase 2 the
 * PIT universes decide the needed names; then per range only those names' pages: the top-500 pull (days <= 2026-11-20, source
 * top500), the sealed full-market range when sealed, else the open range's daily indexes and their per-session objects.
 * Only a range manifest or a daily index may be absent. Counts are aggregate only.
 */
export async function syncPaperData(options: { reader: IntradaySyncReader; dest: string; date: string; repoRoot: string; source?: PaperTenMinSource; n?: number; concurrency?: number; log?: (s: string) => void }): Promise<Record<string, number>> {
  const date = assertPaperDate(options.date, "as-of-date");
  const source = assertPaperTenMinSource(options.source ?? "full");
  const concurrency = Math.min(options.concurrency ?? INTRADAY_SYNC_CONCURRENCY_DEFAULT, INTRADAY_SYNC_CONCURRENCY_MAX);
  if (!Number.isInteger(concurrency) || concurrency < 1) return refuse("sync-concurrency");
  assertOutsideRepoReal(options.dest, options.repoRoot);
  const counts: Record<string, number> = { objects: 0, bytes: 0, dailyMonths: 0, ranges: 0, sealedRanges: 0, openDailyIndexes: 0, top500Ranges: 0, pages: 0, universeNames: 0 };
  const fetchKey = async (key: string, optional: boolean): Promise<Uint8Array | undefined> => {
    if (!allowedPaperSyncKey(key, date)) return refuse("sync-key-refused");
    const body = await options.reader.get(key);
    if (!body) return optional ? undefined : refuse("missing-object");
    const p = join(options.dest, key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    counts.objects! += 1;
    counts.bytes! += body.byteLength;
    return body;
  };
  const loadMonth = PAPER_DAILY_FROM.slice(0, 7);
  const dailyKeys = (await options.reader.list(DAILY_BARS_PREFIX)).sort().filter((k) => {
    const m = DAILY_BAR_KEY.exec(k);
    return !!m && m[1]! >= loadMonth && allowedPaperSyncKey(k, date);
  });
  await runBounded([SECURITY_MASTER_KEY, CORPORATE_ACTIONS_KEY, ...dailyKeys], concurrency, async (k) => void (await fetchKey(k, false)));
  counts.dailyMonths = dailyKeys.length;
  const daily = await loadDailyWindow(options.dest, PAPER_DAILY_FROM, date);
  const universes = windowUniverses(daily, PAPER_ZONE_FROM, date, paperGuard(date), options.n ?? UNIVERSE_SIZE);
  if (!universes.length) return refuse("no-paper-sessions");
  const ranges = paperRanges(date);
  const needs = pitRangeNeeds(universes, daily.sessions, ranges).map((set) => {
    const want = new Set(set);
    if (daily.spyId) want.add(daily.spyId);
    return want;
  });
  counts.universeNames = new Set(universes.flatMap((u) => u.ids)).size;
  counts.ranges = ranges.length;
  const pages = new Set<string>();
  const mirror = (physical: (k: string) => string, optionalKey: (k: string) => boolean): ReplyDustStore => ({
    get: async (k) => fetchKey(physical(k), optionalKey(k)),
    put: async () => refuse("read-only"),
    head: async () => undefined,
    list: async () => refuse("no-list"),
  });
  for (const [ri, r] of ranges.entries()) {
    const days = daily.sessions.filter((d) => d >= r.calendarFrom && d <= r.calendarTo && d <= date);
    const manifestKey = tenMinRangeManifestKey(r.calendarFrom, r.calendarTo);
    const prefix = tenMinRangePrefix(r.calendarFrom, r.calendarTo);
    const want = needs[ri]!;
    const addPages = (m: TenMinRangeManifest, physical: (k: string) => string): void => {
      for (const sec of m.securities) if (want.has(sec.securityId)) for (const f of sec.fetches) for (const file of f.files) pages.add(physical(`${prefix}/${file.relativePath}`));
    };
    if (days.some((d) => usesTop500(source, d))) {
      const phys = (k: string): string => holdoutPhysicalKey(k, "top500");
      const m = await readTenMinRangeManifest(mirror(phys, (k) => k === manifestKey), r.calendarFrom, r.calendarTo);
      if (!m) throw new Error(`${INTRADAY_DATA}:range-manifest-missing:top500:${r.calendarFrom}_${r.calendarTo}`);
      addPages(m, phys);
      counts.top500Ranges! += 1;
    }
    const rest = days.filter((d) => !usesTop500(source, d));
    if (!rest.length) continue;
    const full = mirror((k) => k, (k) => k === manifestKey || k.startsWith(`${prefix}/daily/`));
    const sealed = await readTenMinRangeManifest(full, r.calendarFrom, r.calendarTo);
    if (sealed) {
      addPages(sealed, (k) => k);
      counts.sealedRanges! += 1;
      continue;
    }
    for (const d of rest) {
      if (tenMinDailyIndexKey(d).slice(0, prefix.length) !== prefix) return refuse("daily-index-prefix");
      const index = await readTenMinDailyIndex(full, d);
      if (!index) continue;
      counts.openDailyIndexes! += 1;
      for (const e of index.stored) if (want.has(e.securityId)) for (const file of e.fetch.files) pages.add(`${prefix}/${file.relativePath}`);
    }
  }
  const keys = [...pages].sort(byCodeUnit);
  counts.pages = keys.length;
  await runBounded(keys, concurrency, async (k) => void (await fetchKey(k, false)));
  options.log?.(`paper sync: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ")}; aggregate only`);
  return counts;
}

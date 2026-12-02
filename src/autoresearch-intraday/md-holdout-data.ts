/**
 * Sealed-holdout data layer for the ONE-SHOT multi-day evaluation (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.9).
 *
 * `data.ts`, `columnar.ts` and `constants.ts` (cache-key files) are dev-only by design: every date guard there
 * refuses anything after 2026-08-26 and every cache carries `zone: "dev"`. They are NOT modified. This module
 * builds the holdout columnar from the SAME building blocks (`selectPitTopLiquid`, `pitRangeNeeds`,
 * `decodeRangeSecurity`, `LocalReplyDustStore`, `volumeSplitDivisor`, `volumeZ`, `allocateIntradayColumnar`,
 * `assertIntradayColumnar`, `runBounded`, the manifest readers) with the date guard swapped for a holdout guard:
 *
 *   - warmup window starts at HOLDOUT_WARMUP_START (2026-07-01) which is strictly after the dev end (2025-12-31);
 *   - nothing after HOLDOUT_END (2026-11-20) is ever loaded into the cache (daily rows, sessions and bars after it
 *     are dropped before use, and a cache with such a date is refused);
 *   - the cache is stamped `zone: "holdout"` / `heldOutEvaluated: true` and can never be mistaken for a dev cache
 *     (`assertIntradayColumnar` refuses it; the engine adapter below is the single, explicit bridge).
 *
 * A parity test builds a dev-window fixture with this module's generic builder and with `buildIntradayColumnar`
 * and requires byte-identical arrays, so the holdout build is the dev build with only the date guard changed.
 * Aggregate counts only; nothing per-name is ever logged.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, createReadStream } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { assertOutsideRepo } from "../autoresearch/forward-data";
import type { CanonicalTenMinuteBar, CorporateAction, SecurityMasterRecord } from "../contracts";
import type { ReplyDustStore } from "../intraday-reply-dust";
import { intradaySessionSpec } from "../intraday";
import { applyTickerDateCollisionExclusions, excludedTickerDateKeys } from "../pit-universe";
import { resolveSpyBenchmarkId } from "../scanner";
import { splitEventsBySecurity } from "../split-adjust";
import { pairRangeForDate } from "../tenmin-history";
import { readTenMinRangeManifest, tenMinRangeManifestKey, tenMinRangePrefix, type TenMinRangeManifest } from "../tenmin-range-reply-dust";
import { allocateIntradayColumnar, assertIntradayColumnar, cell, type IntradayColumnar } from "./columnar";
import { HOLDOUT_END, HOLDOUT_START, INTRADAY_DEV_TO, LIQUIDITY_LOOKBACK_SESSIONS, MAX_BARS, UNIVERSE_SIZE, VOL_Z_LOOKBACK_SESSIONS, isRealDate } from "./constants";
import {
  CORPORATE_ACTIONS_KEY,
  DAILY_BARS_PREFIX,
  DAILY_LOOKBACK_DAYS,
  INTRADAY_DATA,
  INTRADAY_LOOKAHEAD,
  INTRADAY_SYNC_CONCURRENCY_DEFAULT,
  INTRADAY_SYNC_CONCURRENCY_MAX,
  LocalReplyDustStore,
  SECURITY_MASTER_KEY,
  decodeRangeSecurity,
  pitRangeNeeds,
  runBounded,
  selectPitTopLiquid,
  volumeSplitDivisor,
  volumeZ,
  type BarsSource,
  type IntradayDaily,
  type IntradaySyncReader,
  type LiquidityRow,
} from "./data";

export const HOLDOUT_DATA = "INTRADAY_HOLDOUT_DATA";
/** First cached (warmup) session date. Strictly after the dev end 2025-12-31 and ~40 sessions before the holdout. */
export const HOLDOUT_WARMUP_START = "2026-07-01";
const DAILY_BAR_KEY = /^permanent\/daily-bars\/(\d{4}-\d{2})\.jsonl$/u;

const shiftDays = (s: string, n: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const refuse = (why: string): never => {
  throw new Error(`${HOLDOUT_DATA}:${why}`);
};

/** First daily-bar date loaded (covers the 20-session liquidity and vol-z lookback before the warmup start). */
export const HOLDOUT_DAILY_FROM = shiftDays(HOLDOUT_WARMUP_START, -DAILY_LOOKBACK_DAYS);

/**
 * Holdout-era date guard: a real calendar date strictly after the dev end (2025-12-31) and not after the holdout end
 * (2026-11-20). Nothing later than 2026-11-20 may ever be read, cached or scored.
 */
export function assertHoldoutEraDate(date: string, role: string): string {
  if (!isRealDate(date)) return refuse(`${role}:invalid-date`);
  if (!(date > INTRADAY_DEV_TO)) return refuse(`${role}:${date}<=dev-end-${INTRADAY_DEV_TO}`);
  if (date > HOLDOUT_END) return refuse(`${role}:${date}>holdout-end-${HOLDOUT_END}`);
  return date;
}

/** The two-month Reply Dust ranges touching [HOLDOUT_WARMUP_START, HOLDOUT_END] (the last may end after HOLDOUT_END; later sessions are never wanted). */
export function holdoutRanges(): Array<{ calendarFrom: string; calendarTo: string }> {
  const out: Array<{ calendarFrom: string; calendarTo: string }> = [];
  let cur = pairRangeForDate(HOLDOUT_WARMUP_START);
  while (cur.calendarFrom <= HOLDOUT_END) {
    out.push(cur);
    cur = pairRangeForDate(shiftDays(cur.calendarTo, 1));
  }
  return out;
}

/** Sync allow-list: master, split records, daily-bar months [loadMonth .. holdout end month], and only the holdout ranges' objects of the chosen 10-minute source. */
export function allowedHoldoutSyncKey(key: string, source: HoldoutTenMinSource = "full"): boolean {
  if (key.includes("..") || key.includes("\\") || key.startsWith("/")) return false;
  if (key === SECURITY_MASTER_KEY || key === CORPORATE_ACTIONS_KEY) return true;
  const m = DAILY_BAR_KEY.exec(key);
  if (m) return m[1]! >= HOLDOUT_DAILY_FROM.slice(0, 7) && m[1]! <= HOLDOUT_END.slice(0, 7);
  return holdoutRanges().some((r) => key.startsWith(`${holdoutRangePhysicalPrefix(r, assertHoldoutTenMinSource(source))}/`));
}

// ---------------------------------------------------------------------------------------------------------------
// 10-minute source: the full-market Reply Dust ranges, or the targeted PIT top-500 pull under its own prefix
// ---------------------------------------------------------------------------------------------------------------

/** Separate, non-polluting R2 prefix of the targeted holdout pull (holdout-top500-pull.ts writes ONLY here). */
export const HOLDOUT_TOP500_PREFIX = "intraday-holdout-top500";
export const HOLDOUT_TENMIN_SOURCES = ["full", "top500"] as const;
export type HoldoutTenMinSource = (typeof HOLDOUT_TENMIN_SOURCES)[number];

export function assertHoldoutTenMinSource(source: unknown): HoldoutTenMinSource {
  if (source !== "full" && source !== "top500") return refuse(`tenmin-source:${String(source).slice(0, 20)}`);
  return source;
}

/** Physical folder of one holdout range: `permanent/tenmin-reply-dust/<from>_<to>` (full) or `intraday-holdout-top500/ranges/<from>_<to>` (top500). */
export function holdoutRangePhysicalPrefix(r: { calendarFrom: string; calendarTo: string }, source: HoldoutTenMinSource): string {
  return source === "full" ? tenMinRangePrefix(r.calendarFrom, r.calendarTo) : `${HOLDOUT_TOP500_PREFIX}/ranges/${r.calendarFrom}_${r.calendarTo}`;
}

/**
 * Canonical (logical) range key -> physical key. The Reply Dust helpers always speak canonical keys
 * (`permanent/tenmin-reply-dust/<from>_<to>/...`, also inside manifests); for `top500` exactly the three holdout range folders are
 * re-rooted under `intraday-holdout-top500/ranges/<from>_<to>/`, and any other key is refused (fail closed).
 */
export function holdoutPhysicalKey(key: string, source: HoldoutTenMinSource): string {
  if (source === "full") return key;
  for (const r of holdoutRanges()) {
    const logical = `${tenMinRangePrefix(r.calendarFrom, r.calendarTo)}/`;
    if (key.startsWith(logical) && key.length > logical.length && !key.includes("..")) return `${holdoutRangePhysicalPrefix(r, source)}/${key.slice(logical.length)}`;
  }
  return refuse("top500-key-outside-holdout-ranges");
}

/** Physical key -> canonical key (inverse of holdoutPhysicalKey; used for listings). */
export function holdoutLogicalKey(physical: string, source: HoldoutTenMinSource): string {
  if (source === "full") return physical;
  for (const r of holdoutRanges()) {
    const p = `${holdoutRangePhysicalPrefix(r, source)}/`;
    if (physical.startsWith(p)) return `${tenMinRangePrefix(r.calendarFrom, r.calendarTo)}/${physical.slice(p.length)}`;
  }
  return refuse("top500-listing-outside-prefix");
}

/** A Reply Dust store that speaks canonical keys over the chosen physical source (identity for `full`). */
export function holdoutSourceStore(inner: ReplyDustStore, source: HoldoutTenMinSource): ReplyDustStore {
  const s = assertHoldoutTenMinSource(source);
  if (s === "full") return inner;
  return {
    get: async (key) => inner.get(holdoutPhysicalKey(key, s)),
    head: async (key) => inner.head(holdoutPhysicalKey(key, s)),
    put: async (key, body, metadata) => inner.put(holdoutPhysicalKey(key, s), body, metadata),
    list: async (prefix) => {
      const physicalPrefix = holdoutPhysicalKey(prefix.endsWith("/") ? `${prefix}x` : `${prefix}/x`, s).slice(0, -1);
      return (await inner.list(physicalPrefix)).map((k) => holdoutLogicalKey(k, s));
    },
  };
}

/** The canonical manifest key of a holdout range, or undefined for any other key. */
function holdoutManifestRange(key: string): { calendarFrom: string; calendarTo: string } | undefined {
  return holdoutRanges().find((r) => key === tenMinRangeManifestKey(r.calendarFrom, r.calendarTo));
}

/**
 * The exact per-range security sets the holdout cache needs (PIT top-n universes of every warmup + holdout session, including the
 * vol-z prior sessions, via `pitRangeNeeds`) plus the SPY benchmark id. Shared by the read-only sync and the targeted top-500 pull,
 * so both ask for exactly the same names (zero lookahead: every universe uses only daily sessions strictly before its date).
 */
export function holdoutRangeNeeds(daily: IntradayDaily, n = UNIVERSE_SIZE): { ranges: Array<{ calendarFrom: string; calendarTo: string }>; universes: WindowUniverse[]; needs: string[][]; universeNames: number } {
  const ranges = holdoutRanges();
  const universes = holdoutUniverses(daily, n);
  if (!universes.length) return refuse("no-sessions");
  const needs = pitRangeNeeds(universes, daily.sessions, ranges).map((set) => {
    const want = new Set(set);
    if (daily.spyId) want.add(daily.spyId);
    return [...want].sort(byCodeUnit);
  });
  return { ranges, universes, needs, universeNames: new Set(universes.flatMap((u) => u.ids)).size };
}

/** Loads synced daily bars (HOLDOUT_DAILY_FROM..HOLDOUT_END only), the master and the split records (effective <= HOLDOUT_END). */
export async function loadHoldoutDaily(root: string): Promise<IntradayDaily> {
  return loadDailyWindow(root, HOLDOUT_DAILY_FROM, HOLDOUT_END);
}

/**
 * Daily bars [from, to] (by session date; rows outside are dropped before use), the master and the split records effective <= to.
 * The holdout loader is exactly `loadDailyWindow(root, HOLDOUT_DAILY_FROM, HOLDOUT_END)`; the paper picker uses its own window.
 */
export async function loadDailyWindow(root: string, from: string, to: string): Promise<IntradayDaily> {
  if (!(isRealDate(from) && isRealDate(to) && from <= to)) return refuse("daily-window");
  const kept = new Map<string, LiquidityRow>();
  const dir = join(root, DAILY_BARS_PREFIX);
  const months = existsSync(dir)
    ? readdirSync(dir).filter((f) => /^\d{4}-\d{2}\.jsonl$/u.test(f)).map((f) => f.slice(0, 7)).filter((m) => m >= from.slice(0, 7) && m <= to.slice(0, 7)).sort()
    : [];
  if (!months.length) return refuse("no-daily-bars");
  for (const m of months) {
    const lines = createInterface({ input: createReadStream(join(dir, `${m}.jsonl`)), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      const b = JSON.parse(line) as Partial<LiquidityRow>;
      if (typeof b.securityId !== "string" || typeof b.sessionDate !== "string" || typeof b.close !== "number" || typeof b.volume !== "number") continue;
      if (b.sessionDate < from || b.sessionDate > to) continue; // never a row after the window end
      const key = `${b.securityId}|${b.sessionDate}`;
      const rev = typeof b.revision === "number" ? b.revision : 0;
      if (!kept.has(key) || rev >= kept.get(key)!.revision) kept.set(key, { securityId: b.securityId, sessionDate: b.sessionDate, open: typeof b.open === "number" ? b.open : Number.NaN, close: b.close, volume: b.volume, revision: rev });
    }
  }
  const master = JSON.parse(readFileSync(join(root, SECURITY_MASTER_KEY), "utf8")) as SecurityMasterRecord[];
  const dates = [...new Set([...kept.values()].map((r) => r.sessionDate))].sort();
  const collision = excludedTickerDateKeys(master, (id, d) => kept.has(`${id}|${d}`), dates);
  const summary = applyTickerDateCollisionExclusions(kept, master);
  const actions = readFileSync(join(root, CORPORATE_ACTIONS_KEY), "utf8").split("\n").filter(Boolean).map((s) => JSON.parse(s) as CorporateAction).filter((a) => a.effectiveDate <= to);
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

export interface WindowUniverse {
  sessionDate: string;
  barCount: number;
  ids: string[];
}

/** Warmup + holdout sessions [HOLDOUT_WARMUP_START, HOLDOUT_END] with their PIT top-n universe (20 trailing daily sessions strictly before D). */
export function holdoutUniverses(daily: IntradayDaily, n = UNIVERSE_SIZE): WindowUniverse[] {
  return windowUniverses(daily, HOLDOUT_WARMUP_START, HOLDOUT_END, assertHoldoutEraDate, n);
}

/** Sessions [from, to] with their PIT top-n universe (20 trailing daily sessions strictly before D); every session passes `guard`. */
export function windowUniverses(daily: IntradayDaily, from: string, to: string, guard: (date: string, role: string) => string | void, n = UNIVERSE_SIZE): WindowUniverse[] {
  const out: WindowUniverse[] = [];
  for (const [i, D] of daily.sessions.entries()) {
    if (D < from || D > to) continue;
    guard(D, "universe-session");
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

const rangeIndexOf = (ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>, d: string): number => ranges.findIndex((r) => d >= r.calendarFrom && d <= r.calendarTo);

export interface ColumnarBuildOptions {
  daily: IntradayDaily;
  bars: BarsSource;
  universes: readonly WindowUniverse[];
  ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>;
  /** Last session date any range may contribute (dev: the window end; holdout: 2026-11-20). */
  windowTo: string;
  /** Date guard applied to every cached session and every decoded bar session (dev: assertIntradayDevDate; holdout: assertHoldoutEraDate). */
  guard: (date: string, role: string) => string | void;
  n?: number;
  manifestSha256?: string;
}

/**
 * The dev `buildIntradayColumnar` algorithm with the date guard injected (byte parity with it is pinned by a test on a
 * dev-window fixture). Price columns come only from session D's own bars; vol z for D uses only the 20 daily sessions
 * strictly before D (split-adjusted); anonymous cross-session links carry the split factor product.
 * Returns a dev-stamped columnar for dates the guard accepts; `buildHoldoutColumnar` re-stamps it.
 */
export async function buildColumnarWithGuard(options: ColumnarBuildOptions & { allocate: (dates: string[], n: number) => IntradayColumnar }): Promise<IntradayColumnar> {
  const n = options.n ?? UNIVERSE_SIZE;
  const { daily, universes, ranges } = options;
  const data = options.allocate(universes.map((u) => u.sessionDate), n);
  const sIndex = new Map(universes.map((u, s) => [u.sessionDate, s] as const));
  const slotOf = new Map<string, number>(); // `${s}|${id}` -> slot
  universes.forEach((u, s) => {
    options.guard(u.sessionDate, "cache-session");
    data.barCount[s] = u.barCount;
    u.ids.forEach((id, k) => {
      slotOf.set(`${s}|${id}`, k);
      data.slotFilled[s * n + k] = 1;
    });
  });
  const union = new Set(universes.flatMap((u) => u.ids));
  const needs = pitRangeNeeds(universes, daily.sessions, ranges);
  const history = new Map<string, Map<string, Float32Array>>(); // id -> date -> per-bar volume
  let barsDecoded = 0;
  let validBars = 0;
  for (const [ri, r] of ranges.entries()) {
    const wanted = new Set(daily.sessions.filter((d) => d >= r.calendarFrom && d <= r.calendarTo && d <= options.windowTo));
    for (const d of wanted) options.guard(d, "range-session");
    const got = await options.bars(ri, needs[ri]!, wanted);
    for (const [id, days] of got) {
      let h = history.get(id);
      if (!h) history.set(id, (h = new Map()));
      for (const [d, bars] of days) {
        options.guard(d, "bar-session");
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

/** Bar volume for history: VALID_TRADED volume, NO_TRADE 0, any other state NaN (identical to data.ts). */
const barVolume = (b: CanonicalTenMinuteBar): number => (b.state === "VALID_TRADED" ? (b.volume ?? Number.NaN) : b.state === "NO_TRADE" ? 0 : Number.NaN);

// ---------------------------------------------------------------------------------------------------------------
// Holdout columnar type, structural check, and the single engine adapter
// ---------------------------------------------------------------------------------------------------------------

export const HOLDOUT_COLUMNAR_ZONE = "holdout" as const;

/** The dev columnar layout, stamped as a holdout cache (never accepted by `assertIntradayColumnar`, never saved to the dev cache). */
export type HoldoutColumnar = Omit<IntradayColumnar, "zone" | "heldOutEvaluated"> & { zone: typeof HOLDOUT_COLUMNAR_ZONE; heldOutEvaluated: true };

/** Strictly increasing, dev-valid surrogate session labels (the layout checks only care about order, never about the calendar). */
export function surrogateDevDates(count: number): string[] {
  if (!(Number.isInteger(count) && count >= 0 && count <= 600)) return refuse("surrogate-count");
  return Array.from({ length: count }, (_, i) => shiftDays("2025-01-01", i));
}

function stampDev(h: HoldoutColumnar): IntradayColumnar {
  return { ...h, zone: "dev", heldOutEvaluated: false, dates: surrogateDevDates(h.sessionCount) } as IntradayColumnar;
}

/**
 * Fail-closed checks of a holdout columnar: stamps, every date a holdout-era date (> 2025-12-31 and <= 2026-11-20), strictly
 * increasing, and the FULL dev structural check (`assertIntradayColumnar`: bar counts 39 / 21, array lengths, link integrity,
 * no duplicate prevSlot) run on the same arrays with surrogate session labels.
 */
export function assertHoldoutColumnar(h: HoldoutColumnar): HoldoutColumnar {
  if (h.zone !== HOLDOUT_COLUMNAR_ZONE || h.heldOutEvaluated !== true) return refuse("not-a-holdout-cache");
  if (!(Array.isArray(h.dates) && h.dates.length === h.sessionCount && h.sessionCount > 0)) return refuse("sessionCount");
  h.dates.forEach((d, s) => {
    assertHoldoutEraDate(d, "cache-session");
    if (s > 0 && !(d > h.dates[s - 1]!)) refuse("dates-not-increasing");
  });
  assertIntradayColumnar(stampDev(h));
  return h;
}

/**
 * THE bridge into the unchanged engine: `computeMdFeatures` / `simulateMdWindow` read only the numeric arrays, `barCount`,
 * `slots` and `sessionCount` (never dates or the zone stamp). Used only after `assertHoldoutColumnar`.
 */
export function holdoutEngineView(h: HoldoutColumnar): IntradayColumnar {
  return stampDev(assertHoldoutColumnar(h));
}

/** Allocates the dev layout with surrogate labels, then stamps the real holdout-era dates (guarded) and the holdout zone. */
function allocateHoldout(dates: string[], n: number): IntradayColumnar {
  for (const d of dates) assertHoldoutEraDate(d, "cache-session");
  const base = allocateIntradayColumnar(surrogateDevDates(dates.length), n);
  return { ...base, dates: [...dates] };
}

export async function buildHoldoutColumnar(options: { daily: IntradayDaily; bars: BarsSource; n?: number; ranges?: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>; manifestSha256?: string }): Promise<HoldoutColumnar> {
  const universes = holdoutUniverses(options.daily, options.n ?? UNIVERSE_SIZE);
  if (!universes.length) return refuse("no-sessions");
  const dev = await buildColumnarWithGuard({
    daily: options.daily,
    bars: options.bars,
    universes,
    ranges: options.ranges ?? holdoutRanges(),
    windowTo: HOLDOUT_END,
    guard: assertHoldoutEraDate,
    allocate: allocateHoldout,
    ...(options.n === undefined ? {} : { n: options.n }),
    ...(options.manifestSha256 ? { manifestSha256: options.manifestSha256 } : {}),
  });
  return assertHoldoutColumnar({ ...dev, zone: HOLDOUT_COLUMNAR_ZONE, heldOutEvaluated: true } as unknown as HoldoutColumnar);
}

/** Reply Dust bars of the holdout ranges from a local synced mirror (same decoder as the dev source). */
export function holdoutBarsSource(root: string, source: HoldoutTenMinSource = "full"): BarsSource {
  const store = holdoutSourceStore(new LocalReplyDustStore(root), source);
  const ranges = holdoutRanges();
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

/** Loads a synced local data root and builds the holdout columnar (warmup + holdout sessions). */
export async function loadHoldoutColumnar(root: string, n?: number, source: HoldoutTenMinSource = "full"): Promise<HoldoutColumnar> {
  const daily = await loadHoldoutDaily(root);
  return buildHoldoutColumnar({ daily, bars: holdoutBarsSource(root, assertHoldoutTenMinSource(source)), ...(n === undefined ? {} : { n }) });
}

/**
 * Phase 1 of the holdout sync (also the input of the targeted top-500 pull): security master, split records and daily-bar months
 * [HOLDOUT_DAILY_FROM month .. 2026-11] to a local folder outside the repo, read-only (GET / LIST only).
 */
export async function syncHoldoutDailyInputs(options: { reader: IntradaySyncReader; dest: string; concurrency?: number; repoRoot?: string }): Promise<{ objects: number; bytes: number; dailyMonths: number }> {
  const requested = options.concurrency ?? INTRADAY_SYNC_CONCURRENCY_DEFAULT;
  if (!Number.isInteger(requested) || requested < 1) return refuse("sync-concurrency");
  const concurrency = Math.min(requested, INTRADAY_SYNC_CONCURRENCY_MAX);
  assertOutsideRepo(options.dest, options.repoRoot);
  const counts = { objects: 0, bytes: 0, dailyMonths: 0 };
  const loadMonth = HOLDOUT_DAILY_FROM.slice(0, 7);
  const dailyKeys = (await options.reader.list(DAILY_BARS_PREFIX)).sort().filter((key) => {
    const m = DAILY_BAR_KEY.exec(key);
    return !!m && m[1]! >= loadMonth && allowedHoldoutSyncKey(key);
  });
  await runBounded([SECURITY_MASTER_KEY, CORPORATE_ACTIONS_KEY, ...dailyKeys], concurrency, async (key) => {
    if (!allowedHoldoutSyncKey(key)) return refuse("sync-key-refused");
    const body = await options.reader.get(key);
    if (!body) return refuse("missing-object");
    const p = join(options.dest, key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    counts.objects += 1;
    counts.bytes += body.byteLength;
  });
  counts.dailyMonths = dailyKeys.length;
  return counts;
}

/**
 * Read-only sync of exactly the holdout inputs to a local folder OUTSIDE the repo (GET / LIST only through the injected reader):
 *  1. security master, split records, daily-bar months [HOLDOUT_DAILY_FROM month .. 2026-11];
 *  2. from those local files the exact PIT universes of the warmup + holdout sessions decide which sealed-range pages are needed;
 *  3. only those pages (and the range manifests) download, from the chosen 10-minute source (`full` = the full-market Reply Dust ranges,
 *     `top500` = the targeted pull under `intraday-holdout-top500/`). Any other key is refused. Counts are aggregate only.
 * An absent range manifest yields `INTRADAY_DATA:range-manifest-missing:<from>_<to>`; any other absent object (a page, the entries
 * object) still fails closed.
 */
export async function syncHoldoutData(options: { reader: IntradaySyncReader; dest: string; n?: number; concurrency?: number; repoRoot?: string; log?: (s: string) => void; source?: HoldoutTenMinSource }): Promise<Record<string, number>> {
  const source = assertHoldoutTenMinSource(options.source ?? "full");
  const requested = options.concurrency ?? INTRADAY_SYNC_CONCURRENCY_DEFAULT;
  if (!Number.isInteger(requested) || requested < 1) return refuse("sync-concurrency");
  const concurrency = Math.min(requested, INTRADAY_SYNC_CONCURRENCY_MAX);
  assertOutsideRepo(options.dest, options.repoRoot);
  const phase1 = await syncHoldoutDailyInputs({ reader: options.reader, dest: options.dest, concurrency, ...(options.repoRoot ? { repoRoot: options.repoRoot } : {}) });
  const counts: Record<string, number> = { objects: phase1.objects, bytes: phase1.bytes, dailyMonths: phase1.dailyMonths, ranges: 0, rangePages: 0, universeNames: 0, tenminObjectsMatched: 0, tenminObjectsSkipped: 0, concurrency };
  options.log?.(`holdout sync: phase 1 objects=${counts.objects} dailyMonths=${counts.dailyMonths} source=${source}; aggregate only`);
  /** GET one PHYSICAL key into the local mirror (same physical path), allow-listed for the source. */
  const fetchPhysical = async (physical: string, optional: boolean): Promise<Uint8Array | undefined> => {
    if (!allowedHoldoutSyncKey(physical, source)) return refuse("sync-key-refused");
    const body = await options.reader.get(physical);
    if (!body) return optional ? undefined : refuse("missing-object");
    const p = join(options.dest, physical);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    counts.objects! += 1;
    counts.bytes! += body.byteLength;
    return body;
  };
  const daily = await loadHoldoutDaily(options.dest);
  const { ranges, needs, universeNames } = holdoutRangeNeeds(daily, options.n ?? UNIVERSE_SIZE);
  counts.universeNames = universeNames;
  // Canonical keys in, physical keys out. Only a range MANIFEST may be absent (-> undefined -> range-manifest-missing below).
  const mirror: ReplyDustStore = {
    get: async (key) => fetchPhysical(holdoutPhysicalKey(key, source), holdoutManifestRange(key) !== undefined),
    put: async () => {
      throw new Error(`${INTRADAY_DATA}:read-only`);
    },
    head: async () => undefined,
    list: async () => {
      throw new Error(`${INTRADAY_DATA}:no-list`);
    },
  };
  const manifests = new Array<TenMinRangeManifest>(ranges.length);
  await runBounded(ranges.map((_, ri) => ri), concurrency, async (ri) => {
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
    for (const sec of manifests[ri]!.securities)
      for (const f of sec.fetches)
        for (const file of f.files) {
          manifestPages += 1;
          if (want.has(sec.securityId)) pageKeys.add(holdoutPhysicalKey(`${tenMinRangePrefix(r.calendarFrom, r.calendarTo)}/${file.relativePath}`, source));
        }
  });
  const keys = [...pageKeys].sort(byCodeUnit);
  counts.tenminObjectsMatched = keys.length;
  counts.tenminObjectsSkipped = manifestPages - keys.length;
  counts.rangePages = keys.length;
  let done = 0;
  await runBounded(keys, concurrency, async (key) => {
    await fetchPhysical(key, false);
    done += 1;
    if (done % 1000 === 0) options.log?.(`holdout sync: pages ${done}/${keys.length}; aggregate only`);
  });
  options.log?.(`holdout sync: universeNames=${counts.universeNames} tenminObjectsMatched=${counts.tenminObjectsMatched} tenminObjectsSkipped=${counts.tenminObjectsSkipped}; aggregate only`);
  return counts;
}

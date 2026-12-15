/**
 * bakeoff500_v1 simulation engine (PAPER / RESEARCH ONLY, zero orders): ONE generic long-only, single-position, all-in daily engine used by both
 * lanes, the buy-and-hold control and the matched random-timing control, so every number compares like with like. Decisions use only bars up to
 * the completed close of day i; the fill is the OPEN of day i+1. Positions are fractional units of a total-return index, compounding all proceeds.
 */
import { CRYPTO_SPEC, START_CAPITAL_USD, STOCK_SPEC, refuse, RANDOM_QUANTILE } from "./spec";

export interface LaneData {
  /** Calendar dates (YYYY-MM-DD), strictly increasing, identical for every asset. */
  dates: string[];
  assets: string[];
  /** Raw split-adjusted opens/closes and the cash dividend per share that goes ex on each date (0 when none). */
  o: Record<string, number[]>;
  c: Record<string, number[]>;
  div: Record<string, number[]>;
}
export interface TrIndex {
  /** Total-return index at the open / close of each day (dividend credited open to close on its ex-date). */
  Ro: Record<string, number[]>;
  Rc: Record<string, number[]>;
}

export function assertLaneData(d: LaneData): void {
  if (!d.dates.length || !d.assets.length) refuse("lane-data-empty");
  for (let i = 1; i < d.dates.length; i += 1) if (!(d.dates[i]! > d.dates[i - 1]!)) refuse("lane-data-dates-not-increasing");
  for (const a of d.assets) {
    for (const k of ["o", "c", "div"] as const) if (d[k][a]?.length !== d.dates.length) refuse("lane-data-length:" + a + ":" + k);
    for (let i = 0; i < d.dates.length; i += 1) {
      const o = d.o[a]![i]!, c = d.c[a]![i]!, v = d.div[a]![i]!;
      if (!(Number.isFinite(o) && o > 0 && Number.isFinite(c) && c > 0 && Number.isFinite(v) && v >= 0)) refuse("lane-data-value:" + a + ":" + i);
    }
  }
}

export function buildTr(d: LaneData): TrIndex {
  assertLaneData(d);
  const Ro: Record<string, number[]> = {};
  const Rc: Record<string, number[]> = {};
  for (const a of d.assets) {
    const o = d.o[a]!, c = d.c[a]!, v = d.div[a]!;
    const ro: number[] = [];
    const rc: number[] = [];
    for (let i = 0; i < o.length; i += 1) {
      const prevRc = i === 0 ? 1 : rc[i - 1]!;
      const prevC = i === 0 ? c[0]! : c[i - 1]!;
      ro.push((prevRc * o[i]!) / prevC);
      rc.push((prevRc * (c[i]! + v[i]!)) / prevC);
    }
    Ro[a] = ro;
    Rc[a] = rc;
  }
  return { Ro, Rc };
}

/** A rule returns the desired holding after the completed close of day i: an asset, null (cash) or undefined (no decision, keep as is). */
export type Rule = (i: number, held: string | null, d: LaneData) => string | null | undefined;

const dow = (date: string): number => new Date(date + "T00:00:00Z").getUTCDay();

export function stockRule(): Rule {
  const L = STOCK_SPEC.rule.lookbackSessions;
  return (i, _held, d) => {
    if (i < L || dow(d.dates[i]!) !== 5) return undefined;
    let best: string | null = null;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const a of STOCK_SPEC.universe) {
      const s = d.c[a]![i]! / d.c[a]![i - L]! - 1;
      if (s > bestScore) {
        bestScore = s;
        best = a;
      }
    }
    return bestScore > 0 ? best : null;
  };
}

export function cryptoRule(): Rule {
  const N = CRYPTO_SPEC.rule.entryChannelDays;
  const M = CRYPTO_SPEC.rule.exitChannelDays;
  return (i, held, d) => {
    if (i < N) return undefined;
    if (held) {
      let lo = Number.POSITIVE_INFINITY;
      for (let k = i - M; k < i; k += 1) lo = Math.min(lo, d.c[held]![k]!);
      return d.c[held]![i]! < lo ? null : undefined;
    }
    let best: string | undefined;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const a of CRYPTO_SPEC.universe) {
      let hi = Number.NEGATIVE_INFINITY;
      for (let k = i - N; k < i; k += 1) hi = Math.max(hi, d.c[a]![k]!);
      if (d.c[a]![i]! > hi) {
        const s = d.c[a]![i]! / d.c[a]![i - N]! - 1;
        if (s > bestScore) {
          bestScore = s;
          best = a;
        }
      }
    }
    return best;
  };
}

export interface RoundTrip {
  asset: string;
  entryIdx: number;
  /** Index of the exit fill (open), or d.dates.length for a position still open at the end (liquidated at the last close). */
  exitIdx: number;
  open: boolean;
  netReturn: number;
}
export interface SimResult {
  /** Mark-to-close equity (USD, before any liquidation cost) for each day startIdx..n-1. */
  equityClose: number[];
  startIdx: number;
  /** Final value after liquidating at the last completed close, net of the exit cost. */
  finalNetUsd: number;
  maxDrawdown: number;
  roundTrips: RoundTrip[];
  held: string | null;
  /** The decision taken at the last completed close (executes at the NEXT open): asset, null = cash, undefined = keep. */
  pendingTarget: string | null | undefined;
}

export const maxDrawdownOfSeries = (eq: readonly number[]): number => {
  let peak = eq[0] ?? 0;
  let dd = 0;
  for (const v of eq) {
    peak = Math.max(peak, v);
    if (peak > 0) dd = Math.max(dd, (peak - v) / peak);
  }
  return dd;
};

export function simulate(input: { d: LaneData; tr: TrIndex; rule: Rule; costBpsPerSide: number; startIdx: number; startCash?: number }): SimResult {
  const { d, tr, rule, startIdx } = input;
  const n = d.dates.length;
  if (!(Number.isInteger(startIdx) && startIdx >= 0 && startIdx < n)) refuse("sim-start-index");
  const cost = input.costBpsPerSide / 10_000;
  let cash = input.startCash ?? START_CAPITAL_USD;
  let units = 0;
  let held: string | null = null;
  let entryIdx = -1;
  let entryValue = 0;
  let pending: string | null | undefined;
  const trips: RoundTrip[] = [];
  const equityClose: number[] = [];
  for (let i = startIdx; i < n; i += 1) {
    if (i > startIdx && pending !== undefined && pending !== held) {
      if (held) {
        cash = units * tr.Ro[held]![i]! * (1 - cost);
        trips.push({ asset: held, entryIdx, exitIdx: i, open: false, netReturn: cash / entryValue - 1 });
        units = 0;
        held = null;
      }
      if (pending) {
        entryValue = cash;
        units = (cash * (1 - cost)) / tr.Ro[pending]![i]!;
        cash = 0;
        held = pending;
        entryIdx = i;
      }
    }
    equityClose.push(held ? units * tr.Rc[held]![i]! : cash);
    pending = rule(i, held, d);
  }
  let finalNetUsd = cash;
  if (held) {
    finalNetUsd = units * tr.Rc[held]![n - 1]! * (1 - cost);
    trips.push({ asset: held, entryIdx, exitIdx: n, open: true, netReturn: finalNetUsd / entryValue - 1 });
  }
  return { equityClose, startIdx, finalNetUsd, maxDrawdown: maxDrawdownOfSeries([input.startCash ?? START_CAPITAL_USD, ...equityClose]), roundTrips: trips, held, pendingTarget: pending };
}

export interface BuyHoldResult {
  equityClose: number[];
  finalNetUsd: number;
  maxDrawdown: number;
}
/** Static equal-weight buy and hold of `assets`: cash until the fill at the open of `fillIdx`, same costs, liquidated at the last close. */
export function buyAndHold(input: { d: LaneData; tr: TrIndex; assets: readonly string[]; costBpsPerSide: number; startIdx: number; fillIdx: number }): BuyHoldResult {
  const { d, tr, assets, startIdx, fillIdx } = input;
  const n = d.dates.length;
  if (!(fillIdx > startIdx && fillIdx < n)) refuse("bh-fill-index");
  const cost = input.costBpsPerSide / 10_000;
  const each = START_CAPITAL_USD / assets.length;
  const units = assets.map((a) => (each * (1 - cost)) / tr.Ro[a]![fillIdx]!);
  const equityClose: number[] = [];
  for (let i = startIdx; i < n; i += 1) equityClose.push(i < fillIdx ? START_CAPITAL_USD : assets.reduce((s, a, k) => s + units[k]! * tr.Rc[a]![i]!, 0));
  const finalNetUsd = assets.reduce((s, a, k) => s + units[k]! * tr.Rc[a]![n - 1]! * (1 - cost), 0);
  return { equityClose, finalNetUsd, maxDrawdown: maxDrawdownOfSeries([START_CAPITAL_USD, ...equityClose]) };
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Nearest-rank quantile: sorted[ceil(q n) - 1]. */
export const nearestRank = (sortedAsc: readonly number[], q: number): number => {
  if (!sortedAsc.length) return Number.NaN;
  return sortedAsc[Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(q * sortedAsc.length) - 1))]!;
};

export interface RandomControl {
  resamples: number;
  roundTrips: number;
  /** Sorted final net USD of every random schedule. */
  finalsUsd: number[];
  p10: number;
  p50: number;
  p90: number;
  /** Share of random schedules whose final is >= the strategy's (a one-sided p-value). */
  pValue: number;
  /** Strategy net final minus the 90th percentile. */
  beatsP90: boolean;
}

/**
 * Matched random-timing control: the strategy's exact round-trip count and hold lengths (in strategy order), at random positions of the free
 * sessions, each on a uniformly random asset of the lane universe, same costs, same end liquidation. Seeded and reproducible.
 */
export function randomTiming(input: { d: LaneData; tr: TrIndex; universe: readonly string[]; holds: readonly number[]; costBpsPerSide: number; fillIdx: number; seed: number; resamples: number; strategyFinalUsd: number }): RandomControl {
  const { tr, universe, holds, fillIdx } = input;
  const n = input.d.dates.length;
  const span = n - fillIdx;
  const total = holds.reduce((a, b) => a + b, 0);
  const free = span - total;
  const cost = input.costBpsPerSide / 10_000;
  const rng = mulberry32(input.seed);
  const finals: number[] = [];
  if (holds.length > 0 && free < 0) refuse("random-control-holds-exceed-window");
  for (let r = 0; r < input.resamples; r += 1) {
    const cuts = Array.from({ length: holds.length }, () => Math.floor(rng() * (free + 1))).sort((a, b) => a - b);
    let value = START_CAPITAL_USD;
    let used = 0;
    holds.forEach((h, k) => {
      const entry = fillIdx + cuts[k]! + used;
      const exit = entry + h;
      const a = universe[Math.min(universe.length - 1, Math.floor(rng() * universe.length))]!;
      const buy = tr.Ro[a]![entry]!;
      const sell = exit >= n ? tr.Rc[a]![n - 1]! : tr.Ro[a]![exit]!;
      value = (value * (1 - cost) * sell * (1 - cost)) / buy;
      used += h;
    });
    finals.push(value);
  }
  finals.sort((a, b) => a - b);
  const p90 = nearestRank(finals, RANDOM_QUANTILE);
  return {
    resamples: input.resamples,
    roundTrips: holds.length,
    finalsUsd: finals,
    p10: nearestRank(finals, 0.1),
    p50: nearestRank(finals, 0.5),
    p90,
    pValue: finals.length ? finals.filter((v) => v >= input.strategyFinalUsd).length / finals.length : Number.NaN,
    beatsP90: input.strategyFinalUsd > p90,
  };
}

export const holdSessions = (trips: readonly RoundTrip[], n: number): number[] => trips.map((t) => Math.min(n, t.exitIdx) - t.entryIdx);

export function ruleFor(lane: "STOCKS" | "CRYPTO"): Rule {
  return lane === "STOCKS" ? stockRule() : cryptoRule();
}

/** Sessions of history a lane's rule needs before its first decision. */
export const warmupOf = (lane: "STOCKS" | "CRYPTO"): number => (lane === "STOCKS" ? STOCK_SPEC.rule.lookbackSessions : CRYPTO_SPEC.rule.entryChannelDays);

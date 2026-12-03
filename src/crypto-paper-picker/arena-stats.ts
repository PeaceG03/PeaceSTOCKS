/**
 * Arena statistics, PAPER / RESEARCH ONLY: deterministic circular block bootstrap, Holm step-down adjustment and regime / position overlap reporting.
 * Pure functions over aggregate daily series (no pair data). Zero `NaN` / `Infinity` ever leaves this module: degenerate series return neutral values.
 */
export const BOOTSTRAP_BLOCK_DAYS = 6;
export const BOOTSTRAP_RESAMPLES = 1000;
export const FAMILY_ALPHA = 0.05;
export const OVERLAP_WARN_FRACTION = 0.9;

/** FNV-1a 32-bit. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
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

const r6 = (x: number): number => (Number.isFinite(x) ? Math.round(x * 1e6) / 1e6 : 0);

/** Sorted bootstrap means of a circular moving-block resample (block length `block`, wrapping) of `xs`; deterministic in `seedText`. */
export function blockBootstrapMeans(xs: readonly number[], seedText: string, resamples = BOOTSTRAP_RESAMPLES, block = BOOTSTRAP_BLOCK_DAYS): Float64Array {
  const n = xs.length;
  const out = new Float64Array(resamples);
  if (n === 0) return out;
  const rng = mulberry32(fnv1a(seedText));
  for (let b = 0; b < resamples; b += 1) {
    let sum = 0;
    let taken = 0;
    while (taken < n) {
      const start = Math.floor(rng() * n);
      for (let k = 0; k < block && taken < n; k += 1, taken += 1) sum += xs[(start + k) % n]!;
    }
    out[b] = sum / n;
  }
  return out.sort();
}

/** Linear-interpolated quantile of an ascending array. */
export function quantileSorted(sorted: ArrayLike<number>, q: number): number {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * Math.min(1, Math.max(0, q));
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export interface SeriesTest {
  /** Daily excess series that must have a positive mean. */
  daily: readonly number[];
  seed: string;
}

export interface RawTest {
  nDays: number;
  meanDailyExcess: number;
  /** One-sided p-value for mean(excess) > 0: (#resampled means <= 0 + 1) / (B + 1). All-zero series give exactly 1. */
  pValue: number;
  ci95: { lower: number; upper: number };
  /** Sorted bootstrap means, one array per constituent series (a strategy that must beat TWO baselines has two). */
  means: Float64Array[];
}

/** A strategy "beats" its baseline only if it beats ALL constituent series: p = max p, raw CI = element-wise min of the constituent CIs. */
export function rawTest(series: readonly SeriesTest[], resamples = BOOTSTRAP_RESAMPLES, block = BOOTSTRAP_BLOCK_DAYS): RawTest {
  const nDays = series[0]?.daily.length ?? 0;
  // fail closed: any non-finite input makes the whole test neutral (p = 1, mean / bounds 0) so NaN can never look significant
  if (series.some((s) => s.daily.some((x) => !Number.isFinite(x)))) return { nDays, meanDailyExcess: 0, pValue: 1, ci95: { lower: 0, upper: 0 }, means: [new Float64Array(0)] };
  const means = series.map((s) => blockBootstrapMeans(s.daily, s.seed, resamples, block));
  const ps = means.map((m) => {
    let le = 0;
    for (const x of m) if (x <= 0) le += 1;
    return (le + 1) / (m.length + 1);
  });
  const mean = series.length ? Math.min(...series.map((s) => (s.daily.length ? s.daily.reduce((a, b) => a + b, 0) / s.daily.length : 0))) : 0;
  const lows = means.map((m) => quantileSorted(m, 0.025));
  const highs = means.map((m) => quantileSorted(m, 0.975));
  const pValue = series.length ? Math.max(...ps) : 1;
  const lower = lows.length ? Math.min(...lows) : 0;
  const upper = highs.length ? Math.min(...highs) : 0;
  if (![mean, pValue, lower, upper].every(Number.isFinite)) return { nDays, meanDailyExcess: 0, pValue: 1, ci95: { lower: 0, upper: 0 }, means: [new Float64Array(0)] };
  return { nDays, meanDailyExcess: r6(mean), pValue, ci95: { lower: r6(lower), upper: r6(upper) }, means };
}

export interface HolmResult {
  holmRank: number;
  holmPValue: number;
  /** Lower bound of the one-sided (1 - alpha_j) bootstrap interval, alpha_j = 0.05 / (m - rank + 1). */
  holmLower95: number;
}

/** Holm step-down over ALL `m` registered strategies (rank by raw p ascending, ties by roster order). */
export function holmAdjust(tests: readonly RawTest[], alpha = FAMILY_ALPHA): HolmResult[] {
  const m = tests.length;
  const order = tests.map((t, i) => ({ i, p: t.pValue })).sort((a, b) => a.p - b.p || a.i - b.i);
  const out = new Array<HolmResult>(m);
  let running = 0;
  order.forEach(({ i, p }, k) => {
    const rank = k + 1;
    running = Math.max(running, Math.min(1, (m - rank + 1) * p));
    const aj = alpha / (m - rank + 1);
    const lows = tests[i]!.means.map((mm) => quantileSorted(mm, aj));
    out[i] = { holmRank: rank, holmPValue: r6(running), holmLower95: r6(lows.length ? Math.min(...lows) : 0) };
  });
  return out;
}

export interface DayRecord {
  /** UTC day number (ms / 86400000) -> daily net return of the strategy, and whether it held no position at all that day. */
  returns: Map<number, number>;
  cash: Map<number, boolean>;
}

export interface OverlapPair {
  a: string;
  b: string;
  overlapDays: number;
  sharedCashDayFraction: number | null;
  dailyReturnCorrelation: number | null;
  note?: "ZERO_VARIANCE" | "NO_OVERLAP" | "NOT_STARTED_YET";
  warning?: string;
}

export interface OverlapReport {
  strategies: number;
  warnThreshold: number;
  matchups: OverlapPair[];
  allCashDays: number;
  allCashOverlapDays: number;
  /** Fraction of days on which ALL strategies had data and ALL sat in cash; null when no day has all strategies. */
  allCashDayFraction: number | null;
  warnings: string[];
}

export const OVERLAP_WARNING = "Strategies sharing the same bear-regime cash breaker are NOT independent confirmations";

const pearson = (x: readonly number[], y: readonly number[]): number | null => {
  const n = x.length;
  if (n < 2) return null;
  const mx = x.reduce((s, v) => s + v, 0) / n;
  const my = y.reduce((s, v) => s + v, 0) / n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (let i = 0; i < n; i += 1) {
    sxx += (x[i]! - mx) ** 2;
    syy += (y[i]! - my) ** 2;
    sxy += (x[i]! - mx) * (y[i]! - my);
  }
  if (!(sxx > 1e-24) || !(syy > 1e-24)) return null;
  return r6(Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy))));
};

/** Pairwise shared-cash fraction and daily-return correlation over aligned overlapping forward UTC days, plus the all-strategies-in-cash fraction. */
export function overlapReport(ids: readonly string[], recs: readonly DayRecord[], notStarted: ReadonlySet<string> = new Set()): OverlapReport {
  const matchups: OverlapPair[] = [];
  const warnings: string[] = [];
  for (let i = 0; i < ids.length; i += 1)
    for (let j = i + 1; j < ids.length; j += 1) {
      const A = recs[i]!;
      const B = recs[j]!;
      const days = [...A.returns.keys()].filter((d) => B.returns.has(d)).sort((x, y) => x - y);
      const base: OverlapPair = { a: ids[i]!, b: ids[j]!, overlapDays: days.length, sharedCashDayFraction: null, dailyReturnCorrelation: null };
      if (notStarted.has(ids[i]!) || notStarted.has(ids[j]!)) matchups.push({ ...base, overlapDays: 0, note: "NOT_STARTED_YET" });
      else if (!days.length) matchups.push({ ...base, note: "NO_OVERLAP" });
      else {
        const shared = days.filter((d) => A.cash.get(d) === true && B.cash.get(d) === true).length / days.length;
        const corr = pearson(days.map((d) => A.returns.get(d)!), days.map((d) => B.returns.get(d)!));
        const p: OverlapPair = { ...base, sharedCashDayFraction: r6(shared), dailyReturnCorrelation: corr, ...(corr === null ? { note: "ZERO_VARIANCE" as const } : {}) };
        if (shared >= OVERLAP_WARN_FRACTION) {
          p.warning = `${OVERLAP_WARNING}: ${ids[i]} and ${ids[j]} sat in cash together on ${(shared * 100).toFixed(1)}% of ${days.length} overlapping days`;
          warnings.push(p.warning);
        }
        matchups.push(p);
      }
    }
  const live = recs.filter((_r, i) => !notStarted.has(ids[i]!));
  const common = live.length ? [...live[0]!.returns.keys()].filter((d) => live.every((r) => r.returns.has(d))) : [];
  const allCash = common.filter((d) => live.every((r) => r.cash.get(d) === true)).length;
  return { strategies: ids.length, warnThreshold: OVERLAP_WARN_FRACTION, matchups, allCashDays: allCash, allCashOverlapDays: common.length, allCashDayFraction: common.length ? r6(allCash / common.length) : null, warnings };
}

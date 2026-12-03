/** Date-clustered statistics for eq_dip_rebound_v1 (self-contained; deterministic; never coin/stock-level). */
import { FROZEN_SPEC } from "./spec";

export const fnv1a = (s: string): number => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
};

export const mulberry32 = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

export const mean = (x: readonly number[]): number => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : Number.NaN);
export const sampleSd = (x: readonly number[]): number => {
  if (x.length < 2) return Number.NaN;
  const m = mean(x);
  return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1));
};
export const seMean = (x: readonly number[]): number => (x.length < 2 ? Number.NaN : sampleSd(x) / Math.sqrt(x.length));
export const tStat = (x: readonly number[]): number => {
  const se = seMean(x);
  return Number.isFinite(se) && se > 0 ? mean(x) / se : Number.NaN;
};

export interface ClusteredStat {
  n: number;
  mean: number;
  se: number;
  t: number;
  ci95: [number, number];
}
export const clustered = (x: readonly number[]): ClusteredStat => {
  const m = mean(x);
  const se = seMean(x);
  const z = FROZEN_SPEC.stats.ciZ;
  return { n: x.length, mean: m, se, t: tStat(x), ci95: [m - z * se, m + z * se] };
};

/** Newey-West (Bartlett) SE of the mean with `lag` lags; t = mean / SE. */
export function neweyWest(x: readonly number[], lag: number = FROZEN_SPEC.stats.newey.lag): { n: number; mean: number; se: number; t: number; lag: number } {
  const n = x.length;
  if (n < 2) return { n, mean: mean(x), se: Number.NaN, t: Number.NaN, lag };
  const m = mean(x);
  const d = x.map((v) => v - m);
  const gamma = (l: number): number => {
    let s = 0;
    for (let i = l; i < n; i += 1) s += d[i]! * d[i - l]!;
    return s / n;
  };
  let omega = gamma(0);
  for (let l = 1; l <= Math.min(lag, n - 1); l += 1) omega += 2 * (1 - l / (lag + 1)) * gamma(l);
  const se = omega > 0 ? Math.sqrt(omega / n) : Number.NaN;
  return { n, mean: m, se, t: Number.isFinite(se) && se > 0 ? m / se : Number.NaN, lag };
}

/** Deterministic moving-block bootstrap of the mean (default block 7, 1000 resamples), 95% percentile CI. */
export function blockBootstrap(x: readonly number[], seedKey: string, blockSize: number = FROZEN_SPEC.stats.blockBootstrap.blockSize, resamples: number = FROZEN_SPEC.stats.blockBootstrap.resamples): { n: number; blockSize: number; resamples: number; ci95: [number, number] } {
  const n = x.length;
  const b = Math.max(1, Math.min(blockSize, n));
  if (n < 2) return { n, blockSize: b, resamples, ci95: [Number.NaN, Number.NaN] };
  const rnd = mulberry32(fnv1a(seedKey));
  const means: number[] = [];
  const blocks = Math.ceil(n / b);
  for (let r = 0; r < resamples; r += 1) {
    let s = 0;
    let c = 0;
    for (let k = 0; k < blocks; k += 1) {
      const start = Math.floor(rnd() * (n - b + 1));
      for (let j = 0; j < b && c < n; j += 1) {
        s += x[start + j]!;
        c += 1;
      }
    }
    means.push(s / c);
  }
  means.sort((p, q) => p - q);
  const lo = means[Math.floor(0.025 * (resamples - 1))]!;
  const hi = means[Math.ceil(0.975 * (resamples - 1))]!;
  return { n, blockSize: b, resamples, ci95: [lo, hi] };
}

/** 80%-power two-sided minimum detectable effect = 2.8 x SE. */
export const mde = (se: number): number => (Number.isFinite(se) ? FROZEN_SPEC.stats.mdeMultiple * se : Number.NaN);

export interface Verdict {
  verdict: "DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT" | "DEV_KILL";
  gates: { excessAtLeast: boolean; clusteredT: boolean; positiveYears: boolean; twoTimesCosts: boolean; finite: boolean; delistedCoverageNotMissing: boolean };
  requiredPositiveYears: number;
  reasons: string[];
}

export interface GateInput {
  /** [vs A, vs B] primary non-overlapping stats at 1x costs. */
  primary: [ClusteredStat, ClusteredStat];
  /** [vs A, vs B] primary non-overlapping mean net excess at 2x costs. */
  twoX: [number, number];
  /** [vs A, vs B] number of dev years with positive primary net excess. */
  positiveYears: [number, number];
  devYears: number;
  delistedCoverage: string;
}

export function decideVerdict(g: GateInput): Verdict {
  const gate = FROZEN_SPEC.gate;
  const required = Math.ceil(gate.minPositiveYearShare * g.devYears);
  const fin = [g.primary[0].mean, g.primary[1].mean, g.primary[0].t, g.primary[1].t, g.twoX[0], g.twoX[1]].every((v) => Number.isFinite(v)) && g.devYears > 0;
  const excessAtLeast = fin && g.primary[0].mean >= gate.minNetExcessPerTrade && g.primary[1].mean >= gate.minNetExcessPerTrade;
  const clusteredT = fin && g.primary[0].t >= gate.minClusteredT && g.primary[1].t >= gate.minClusteredT;
  const positiveYears = fin && g.positiveYears[0] >= required && g.positiveYears[1] >= required;
  const twoTimesCosts = fin && g.twoX[0] >= 0 && g.twoX[1] >= 0;
  const delistedCoverageNotMissing = g.delistedCoverage !== "MISSING" && (g.delistedCoverage === "FULL" || g.delistedCoverage === "PARTIAL");
  const gates = { excessAtLeast, clusteredT, positiveYears, twoTimesCosts, finite: fin, delistedCoverageNotMissing };
  const reasons: string[] = [];
  if (!fin) reasons.push("non-finite statistic (fail closed)");
  if (!excessAtLeast) reasons.push("net excess vs A and B below +0.0025 per trade");
  if (!clusteredT) reasons.push("clustered t below 2.0 vs A and B");
  if (!positiveYears) reasons.push(`fewer than ${required} positive dev years`);
  if (!twoTimesCosts) reasons.push("net excess below 0 at 2x costs");
  if (!delistedCoverageNotMissing) reasons.push("delisted coverage MISSING (fail closed)");
  const pass = Object.values(gates).every(Boolean);
  return { verdict: pass ? "DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT" : "DEV_KILL", gates, requiredPositiveYears: required, reasons };
}

/** Day-clustered statistics for eq_intraday_10m_v1 (one observation per day; deterministic). */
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

/** Standard normal CDF (Abramowitz-Stegun 7.1.26), for one-sided p-values. */
export function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989423 * Math.exp((-z * z) / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z > 0 ? 1 - p : p;
}

/** Newey-West (Bartlett) SE of the mean; t = mean / SE. */
export function neweyWestMean(x: readonly number[], lag: number = FROZEN_SPEC.stats.newey.lag): { n: number; mean: number; se: number; t: number; lag: number } {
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

/**
 * D = mean(y | signal) - mean(y | no signal) as the slope of y_t = a + D s_t + e_t over days in time order, with a Newey-West (Bartlett, lag 5)
 * HAC covariance. One-sided p = 1 - Phi(t).
 */
export function neweyWestDifference(y: readonly number[], s: readonly boolean[], lag: number = FROZEN_SPEC.stats.newey.lag): { n: number; D: number; se: number; t: number; pOneSided: number; lag: number } {
  const n = y.length;
  const n1 = s.filter(Boolean).length;
  const n0 = n - n1;
  const nan = { n, D: Number.NaN, se: Number.NaN, t: Number.NaN, pOneSided: Number.NaN, lag };
  if (n1 < 2 || n0 < 2) return nan;
  const m1 = mean(y.filter((_, i) => s[i]));
  const m0 = mean(y.filter((_, i) => !s[i]));
  const D = m1 - m0;
  const e = y.map((v, i) => v - (s[i] ? m1 : m0));
  // X = [1, s]; (X'X)^-1 for the 2x2 case.
  const sxx = [
    [n, n1],
    [n1, n1],
  ];
  const det = sxx[0]![0]! * sxx[1]![1]! - sxx[0]![1]! * sxx[1]![0]!;
  const inv = [
    [sxx[1]![1]! / det, -sxx[0]![1]! / det],
    [-sxx[1]![0]! / det, sxx[0]![0]! / det],
  ];
  const g = (l: number): number[][] => {
    const m = [
      [0, 0],
      [0, 0],
    ];
    for (let t = l; t < n; t += 1) {
      const xt = [1, s[t] ? 1 : 0];
      const xl = [1, s[t - l] ? 1 : 0];
      const w = e[t]! * e[t - l]!;
      for (let a = 0; a < 2; a += 1) for (let b = 0; b < 2; b += 1) m[a]![b]! += xt[a]! * w * xl[b]!;
    }
    return m;
  };
  const S = g(0);
  for (let l = 1; l <= Math.min(lag, n - 1); l += 1) {
    const gl = g(l);
    const w = 1 - l / (lag + 1);
    for (let a = 0; a < 2; a += 1) for (let b = 0; b < 2; b += 1) S[a]![b]! += w * (gl[a]![b]! + gl[b]![a]!);
  }
  // Var(beta) = inv S inv; element [1][1].
  let v = 0;
  for (let a = 0; a < 2; a += 1) for (let b = 0; b < 2; b += 1) v += inv[1]![a]! * S[a]![b]! * inv[b]![1]!;
  const se = v > 0 ? Math.sqrt(v) : Number.NaN;
  const t = Number.isFinite(se) && se > 0 ? D / se : Number.NaN;
  return { n, D, se, t, pOneSided: Number.isFinite(t) ? 1 - normalCdf(t) : Number.NaN, lag };
}

/** Deterministic moving-block bootstrap (5-day blocks over day indices) of a statistic of (y, s); 95% percentile CI. */
export function blockBootstrapCi(y: readonly number[], s: readonly boolean[], stat: (yy: number[], ss: boolean[]) => number, seedKey: string = FROZEN_SPEC.stats.blockBootstrap.seedKey, block: number = FROZEN_SPEC.stats.blockBootstrap.blockDays, resamples: number = FROZEN_SPEC.stats.blockBootstrap.resamples): { blockDays: number; resamples: number; ci95: [number, number] } {
  const n = y.length;
  const b = Math.max(1, Math.min(block, n));
  if (n < 2 * b) return { blockDays: b, resamples, ci95: [Number.NaN, Number.NaN] };
  const rnd = mulberry32(fnv1a(seedKey));
  const vals: number[] = [];
  const nb = Math.ceil(n / b);
  for (let r = 0; r < resamples; r += 1) {
    const yy: number[] = [];
    const ss: boolean[] = [];
    for (let k = 0; k < nb; k += 1) {
      const start = Math.floor(rnd() * (n - b + 1));
      for (let j = 0; j < b && yy.length < n; j += 1) {
        yy.push(y[start + j]!);
        ss.push(s[start + j]!);
      }
    }
    const v = stat(yy, ss);
    if (Number.isFinite(v)) vals.push(v);
  }
  vals.sort((p, q) => p - q);
  if (vals.length < resamples / 2) return { blockDays: b, resamples, ci95: [Number.NaN, Number.NaN] };
  return { blockDays: b, resamples, ci95: [vals[Math.floor(0.025 * (vals.length - 1))]!, vals[Math.ceil(0.975 * (vals.length - 1))]!] };
}

/** Ex-ante MDE from the variance of gross r alone: 2.5 x sigma_r x sqrt(1/n_sig + 1/n_other). */
export const mdeEx = (sigmaR: number, nSig: number, nOther: number): number => (nSig > 0 && nOther > 0 && Number.isFinite(sigmaR) ? 2.5 * sigmaR * Math.sqrt(1 / nSig + 1 / nOther) : Number.NaN);

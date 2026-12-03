// Statistics for etf_trend_rot_v1: pure functions; NaN propagates so a bad input fails its gate closed.
export const mean = (xs: readonly number[]): number => (xs.length === 0 ? Number.NaN : xs.reduce((a, b) => a + b, 0) / xs.length);
export const sampleSd = (xs: readonly number[]): number => {
  if (xs.length < 2) return Number.NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
};
/** mean(x) / sd(x) x sqrt(12); NaN when sd is 0 or undefined. */
export const annualizedSharpe = (xs: readonly number[]): number => {
  const sd = sampleSd(xs);
  return sd > 0 ? (mean(xs) / sd) * Math.sqrt(12) : Number.NaN;
};
export const excessSharpe = (r: readonly number[], rf: readonly number[]): number => {
  if (r.length !== rf.length) return Number.NaN;
  return annualizedSharpe(r.map((x, i) => x - rf[i]!));
};
export const finalValue = (r: readonly number[]): number => r.reduce((v, x) => v * (1 + x), 1);
export const cagr = (value: number, calendarDays: number): number => (value > 0 && calendarDays > 0 ? value ** (365.25 / calendarDays) - 1 : Number.NaN);
/** Positive magnitude of the max peak-to-trough drop of the equity curve [1, ...cumulative]. */
export function maxDrawdown(r: readonly number[]): number {
  let v = 1;
  let peak = 1;
  let worst = 0;
  for (const x of r) {
    v *= 1 + x;
    peak = Math.max(peak, v);
    worst = Math.max(worst, 1 - v / peak);
  }
  return Number.isFinite(v) ? worst : Number.NaN;
}
/** Nearest-rank percentile: sorted[ceil(q n) - 1]. */
export function percentileNearestRank(xs: readonly number[], q: number): number {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (s.length === 0 || s.length !== xs.length) return Number.NaN;
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))]!;
}

/**
 * Strictly causal 24/7 crypto features. The value at bar t reads ONLY bars <= t of the same pair
 * (plus bars <= t of the benchmark pair for relative strength / regime), and only VALID bars: any
 * window touching a missing bar is NaN (or requires >= 80% valid coverage for the dispersion
 * statistics), never zero-filled. Horizons are defined in hours and converted to bars by the grid.
 *
 * Scoring features (cross-sectionally z-scored by the simulator):
 *   mom_{12,24,72,168,336}h  close(t) / close(t - h) - 1
 *   vol_{24,168}h            sample sd of 1-bar log returns in (t - h, t]
 *   volz_24h_168h            (mean ln(1+volume) over 24h - mean over 168h) / sd over 168h
 *   rsi_rev_24h              (50 - RSI_24h) / 50  (short-term mean reversion)
 *   rel_btc_{24,168}h        mom_h(pair) - mom_h(BTC-USD)
 *   mom_{720,1440}h          slow (30d / 60d) momentum
 *   vol_adj_mom_{336,720}h   mom_h / (sd of 1-bar log returns over h x sqrt(h))  (return per unit realized vol)
 *   trend_sma_720h           close(t) / SMA_720h(close)(t) - 1
 * Regime features (benchmark only): btc_trend_{168,336,720,1440}h = close(t) / SMA_h(close)(t) - 1.
 * Breadth (universe): breadth_720h = fraction of pairs with a finite mom_720h at t whose mom_720h > 0
 *   (NaN below 2 such pairs); reads only bars <= t of every pair.
 */
import { hoursToBars } from "./config";
import type { CryptoColumnar } from "./columnar-cache";

export const CRYPTO_FEATURES = [
  "mom_12h",
  "mom_24h",
  "mom_72h",
  "mom_168h",
  "mom_336h",
  "vol_24h",
  "vol_168h",
  "volz_24h_168h",
  "rsi_rev_24h",
  "rel_btc_24h",
  "rel_btc_168h",
  "mom_720h",
  "mom_1440h",
  "vol_adj_mom_336h",
  "vol_adj_mom_720h",
  "trend_sma_720h",
] as const;
export type CryptoFeature = (typeof CRYPTO_FEATURES)[number];
export const REGIME_FEATURES = ["btc_trend_168h", "btc_trend_336h", "btc_trend_720h", "btc_trend_1440h"] as const;
export type RegimeFeature = (typeof REGIME_FEATURES)[number];
export const MAX_LOOKBACK_HOURS = 1440;
export const MIN_WINDOW_COVERAGE = 0.8;

export interface CryptoFeatureSet {
  /** values[feature][pairIndex][bar] */
  values: Record<CryptoFeature, Float64Array[]>;
  regime: Record<RegimeFeature, Float64Array>;
  breadth_720h: Float64Array;
  maxLookbackBars: number;
}

const nanArr = (n: number): Float64Array => new Float64Array(n).fill(Number.NaN);

function momentum(close: Float64Array, valid: Uint8Array, h: number): Float64Array {
  const out = nanArr(close.length);
  for (let t = h; t < close.length; t += 1) if (valid[t] && valid[t - h]) out[t] = close[t]! / close[t - h]! - 1;
  return out;
}

function logReturns(close: Float64Array, valid: Uint8Array): Float64Array {
  const out = nanArr(close.length);
  for (let t = 1; t < close.length; t += 1) if (valid[t] && valid[t - 1]) out[t] = Math.log(close[t]! / close[t - 1]!);
  return out;
}

/** Rolling (sum, sumSq, count) over finite entries of x in (t - h, t]. */
function rolling(x: Float64Array, h: number): { sum: Float64Array; sq: Float64Array; cnt: Float64Array } {
  const n = x.length;
  const sum = new Float64Array(n);
  const sq = new Float64Array(n);
  const cnt = new Float64Array(n);
  let s = 0;
  let q = 0;
  let c = 0;
  for (let t = 0; t < n; t += 1) {
    const a = x[t]!;
    if (Number.isFinite(a)) {
      s += a;
      q += a * a;
      c += 1;
    }
    if (t - h >= 0) {
      const b = x[t - h]!;
      if (Number.isFinite(b)) {
        s -= b;
        q -= b * b;
        c -= 1;
      }
    }
    sum[t] = s;
    sq[t] = q;
    cnt[t] = c;
  }
  return { sum, sq, cnt };
}

function rollingSd(x: Float64Array, h: number, valid: Uint8Array): Float64Array {
  const { sum, sq, cnt } = rolling(x, h);
  const out = nanArr(x.length);
  const need = Math.max(2, Math.ceil(MIN_WINDOW_COVERAGE * h));
  for (let t = h - 1; t < x.length; t += 1) {
    const c = cnt[t]!;
    if (!valid[t] || c < need) continue;
    const m = sum[t]! / c;
    out[t] = Math.sqrt(Math.max(0, (sq[t]! - c * m * m) / (c - 1)));
  }
  return out;
}

function rollingMean(x: Float64Array, h: number, valid: Uint8Array): Float64Array {
  const { sum, cnt } = rolling(x, h);
  const out = nanArr(x.length);
  const need = Math.max(1, Math.ceil(MIN_WINDOW_COVERAGE * h));
  for (let t = h - 1; t < x.length; t += 1) if (valid[t] && cnt[t]! >= need) out[t] = sum[t]! / cnt[t]!;
  return out;
}

function volumeZ(volume: Float64Array, valid: Uint8Array, short: number, long: number): Float64Array {
  const lv = nanArr(volume.length);
  for (let t = 0; t < volume.length; t += 1) if (valid[t]) lv[t] = Math.log1p(volume[t]!);
  const ms = rollingMean(lv, short, valid);
  const ml = rollingMean(lv, long, valid);
  const sl = rollingSd(lv, long, valid);
  const out = nanArr(volume.length);
  for (let t = 0; t < volume.length; t += 1) if (Number.isFinite(ms[t]!) && Number.isFinite(ml[t]!) && sl[t]! > 0) out[t] = (ms[t]! - ml[t]!) / sl[t]!;
  return out;
}

function rsiReversion(r: Float64Array, valid: Uint8Array, h: number): Float64Array {
  const gains = r.map((x) => (Number.isFinite(x) ? Math.max(0, x) : Number.NaN));
  const losses = r.map((x) => (Number.isFinite(x) ? Math.max(0, -x) : Number.NaN));
  const g = rolling(gains, h);
  const l = rolling(losses, h);
  const out = nanArr(r.length);
  const need = Math.max(2, Math.ceil(MIN_WINDOW_COVERAGE * h));
  for (let t = h; t < r.length; t += 1) {
    if (!valid[t] || g.cnt[t]! < need) continue;
    const tot = g.sum[t]! + l.sum[t]!;
    const rsi = tot > 0 ? (100 * g.sum[t]!) / tot : 50;
    out[t] = (50 - rsi) / 50;
  }
  return out;
}

function volAdjMomentum(mom: Float64Array, vol: Float64Array, h: number): Float64Array {
  const out = nanArr(mom.length);
  for (let t = 0; t < mom.length; t += 1) if (Number.isFinite(mom[t]!) && vol[t]! > 0) out[t] = mom[t]! / (vol[t]! * Math.sqrt(h));
  return out;
}

/** Fraction of pairs whose (finite) momentum at t is positive; NaN with fewer than 2 such pairs. */
export function breadthOf(moms: readonly Float64Array[], n: number): Float64Array {
  const out = nanArr(n);
  for (let t = 0; t < n; t += 1) {
    let c = 0;
    let pos = 0;
    for (const m of moms) {
      const x = m[t]!;
      if (!Number.isFinite(x)) continue;
      c += 1;
      if (x > 0) pos += 1;
    }
    if (c >= 2) out[t] = pos / c;
  }
  return out;
}

function trend(close: Float64Array, valid: Uint8Array, h: number): Float64Array {
  const c = close.map((x, t) => (valid[t] ? x : Number.NaN));
  const sma = rollingMean(c, h, valid);
  const out = nanArr(close.length);
  for (let t = 0; t < close.length; t += 1) if (valid[t] && sma[t]! > 0) out[t] = close[t]! / sma[t]! - 1;
  return out;
}

export function computeCryptoFeatures(d: CryptoColumnar): CryptoFeatureSet {
  const b = (hours: number): number => hoursToBars(hours, d.granularity);
  const values = Object.fromEntries(CRYPTO_FEATURES.map((f) => [f, [] as Float64Array[]])) as Record<CryptoFeature, Float64Array[]>;
  const bench = d.columns[d.benchmarkIndex]!;
  const benchMom24 = momentum(bench.close, bench.validMask, b(24));
  const benchMom168 = momentum(bench.close, bench.validMask, b(168));
  for (const col of d.columns) {
    const { close, volume, validMask: v } = col;
    const r = logReturns(close, v);
    const m24 = momentum(close, v, b(24));
    const m168 = momentum(close, v, b(168));
    values.mom_12h.push(momentum(close, v, b(12)));
    values.mom_24h.push(m24);
    values.mom_72h.push(momentum(close, v, b(72)));
    values.mom_168h.push(m168);
    values.mom_336h.push(momentum(close, v, b(336)));
    values.vol_24h.push(rollingSd(r, b(24), v));
    values.vol_168h.push(rollingSd(r, b(168), v));
    values.volz_24h_168h.push(volumeZ(volume, v, b(24), b(168)));
    values.rsi_rev_24h.push(rsiReversion(r, v, b(24)));
    values.rel_btc_24h.push(m24.map((x, t) => x - benchMom24[t]!));
    values.rel_btc_168h.push(m168.map((x, t) => x - benchMom168[t]!));
    const m336 = values.mom_336h.at(-1)!;
    const m720 = momentum(close, v, b(720));
    values.mom_720h.push(m720);
    values.mom_1440h.push(momentum(close, v, b(1440)));
    values.vol_adj_mom_336h.push(volAdjMomentum(m336, rollingSd(r, b(336), v), b(336)));
    values.vol_adj_mom_720h.push(volAdjMomentum(m720, rollingSd(r, b(720), v), b(720)));
    values.trend_sma_720h.push(trend(close, v, b(720)));
  }
  return {
    values,
    regime: {
      btc_trend_168h: trend(bench.close, bench.validMask, b(168)),
      btc_trend_336h: trend(bench.close, bench.validMask, b(336)),
      btc_trend_720h: trend(bench.close, bench.validMask, b(720)),
      btc_trend_1440h: trend(bench.close, bench.validMask, b(1440)),
    },
    breadth_720h: breadthOf(values.mom_720h, d.barCount),
    maxLookbackBars: b(MAX_LOOKBACK_HOURS) + 1,
  };
}

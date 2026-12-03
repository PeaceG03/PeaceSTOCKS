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
 *   resid_mom_{168,720}h     pair mom_h - beta x BTC mom_h; beta = OLS slope of the pair's 1-bar log returns on
 *                            BTC's over the trailing h hours (overlapping valid bars only, >= 80% coverage),
 *                            clamped to [-3, 3]; beta 0 when BTC is flat (variance ~ 0)
 *   vol_compress_24h_336h    ln(vol_336h / vol_24h), capped at 5 (about [-1.32, 5]; higher = recent vol compressed vs 14d)
 *   breakout_336h            (close(t) - minLow) / (maxHigh - minLow) - 0.5 over the trailing 336h valid bars
 *                            (in [-0.5, 0.5]; NaN when the range is 0)
 *   atr_pullback_72h         (SMA_72h(close) - close(t)) / ATR_72h clamped to [-20, 20] (positive = below its mean);
 *                            true range uses the previous close only when that bar is valid
 *   dvol_surge_24h_168h      ln((D24 + 1) / (D168 + 1)), D24 = USD volume (close x volume) over the last 24h and
 *                            D168 = the 168h mean scaled to 24h; floored at -5 (at most ln 7 = 1.95)
 *   downside_vol_168h        7-day realized downside semideviation: sqrt(mean over the trailing 168 valid 1-bar log returns
 *                            of min(r, 0)^2) (>= 0; only negative returns contribute; needs >= 80% return coverage)
 *   drawdown_336h            close(t) / max(close[t-335..t]) - 1 in [-1, 0] (>= 80% valid coverage; NaN during warm-up)
 *   rel_btc_{336,720}h       mom_h(pair) - mom_h(BTC-USD) (same simple-return convention as rel_btc_{24,168}h; 0 for BTC itself)
 *   breakout_720h            breakout_336h over the trailing 720h valid bars (same causal formula, in [-0.5, 0.5])
 *   downside_adj_mom_336h    mom_336h / (downside_vol_168h x sqrt(336)): return per unit of realized DOWNSIDE risk (same scaling and
 *                            guard as vol_adj_mom_*: NaN unless mom is finite and downside_vol_168h > 0)
 * Regime features (benchmark only): btc_trend_{168,336,720,1440}h = close(t) / SMA_h(close)(t) - 1, and
 *   btc_dd_720h = close(t) / max(close over the trailing 720h valid bars) - 1, in [-1, 0] (risk-on when >= a
 *   negative threshold, so a deep drawdown switches the strategy to cash; a missing value is risk-off).
 * Every window is <= 1,440 hours, so the fold embargo (maxLookbackBars + delay) is unchanged.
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
  "resid_mom_168h",
  "resid_mom_720h",
  "vol_compress_24h_336h",
  "breakout_336h",
  "atr_pullback_72h",
  "dvol_surge_24h_168h",
  "downside_vol_168h",
  "drawdown_336h",
  "rel_btc_336h",
  "rel_btc_720h",
  "breakout_720h",
  "downside_adj_mom_336h",
] as const;
export type CryptoFeature = (typeof CRYPTO_FEATURES)[number];
/** Defensive-profile-only features (valid in any spec, but the standard search profile never proposes them: its RNG stream is unchanged). */
export const DEFENSIVE_ONLY_FEATURES = ["downside_vol_168h", "drawdown_336h", "rel_btc_336h", "rel_btc_720h", "breakout_720h", "downside_adj_mom_336h"] as const;
/** The 22 features the standard (default) search profile draws from, in their original order. */
export const STANDARD_SEARCH_FEATURES: readonly CryptoFeature[] = CRYPTO_FEATURES.filter((f) => !(DEFENSIVE_ONLY_FEATURES as readonly string[]).includes(f));
export const REGIME_FEATURES = ["btc_trend_168h", "btc_trend_336h", "btc_trend_720h", "btc_trend_1440h", "btc_dd_720h"] as const;
export type RegimeFeature = (typeof REGIME_FEATURES)[number];
export const MAX_LOOKBACK_HOURS = 1440;
export const MIN_WINDOW_COVERAGE = 0.8;
/** Longest window (hours) each feature added after v2 reads; all must stay <= MAX_LOOKBACK_HOURS. */
export const NEW_FEATURE_LOOKBACK_HOURS = {
  resid_mom_168h: 168,
  resid_mom_720h: 720,
  vol_compress_24h_336h: 336,
  breakout_336h: 336,
  atr_pullback_72h: 72,
  dvol_surge_24h_168h: 168,
  btc_dd_720h: 720,
  downside_vol_168h: 168,
  drawdown_336h: 336,
  rel_btc_336h: 336,
  rel_btc_720h: 720,
  breakout_720h: 720,
  downside_adj_mom_336h: 336,
} as const;
export const RESID_BETA_CLAMP = 3;
export const BETA_MIN_BENCH_VARIANCE = 1e-12;
export const VOL_COMPRESS_CLAMP = 5;
export const ATR_PULLBACK_CLAMP = 20;
export const DVOL_SURGE_CLAMP = 5;
export const DVOL_EPS_USD = 1;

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

const clampTo = (x: number, c: number): number => Math.min(c, Math.max(-c, x));

/**
 * Residual momentum: mom_h(pair) - beta x mom_h(benchmark) with beta = cov(r_pair, r_bench) / var(r_bench) over the
 * trailing h bars, computed on bars where BOTH 1-bar returns are finite (>= 80% overlap), clamped to [-3, 3].
 * A flat benchmark window (variance ~ 0) gives beta 0 (the residual is the raw momentum).
 */
function residualMomentum(rp: Float64Array, rb: Float64Array, momPair: Float64Array, momBench: Float64Array, h: number): Float64Array {
  const n = rp.length;
  const xp = nanArr(n);
  const xb = nanArr(n);
  const xpb = nanArr(n);
  const xbb = nanArr(n);
  for (let t = 0; t < n; t += 1) {
    if (Number.isFinite(rp[t]!) && Number.isFinite(rb[t]!)) {
      xp[t] = rp[t]!;
      xb[t] = rb[t]!;
      xpb[t] = rp[t]! * rb[t]!;
      xbb[t] = rb[t]! * rb[t]!;
    }
  }
  const sp = rolling(xp, h);
  const sb = rolling(xb, h);
  const spb = rolling(xpb, h);
  const sbb = rolling(xbb, h);
  const out = nanArr(n);
  const need = Math.max(2, Math.ceil(MIN_WINDOW_COVERAGE * h));
  for (let t = h; t < n; t += 1) {
    const c = sp.cnt[t]!;
    if (c < need || !Number.isFinite(momPair[t]!) || !Number.isFinite(momBench[t]!)) continue;
    const mp = sp.sum[t]! / c;
    const mb = sb.sum[t]! / c;
    const varB = (sbb.sum[t]! - c * mb * mb) / (c - 1);
    const cov = (spb.sum[t]! - c * mp * mb) / (c - 1);
    const beta = varB > BETA_MIN_BENCH_VARIANCE ? clampTo(cov / varB, RESID_BETA_CLAMP) : 0;
    out[t] = momPair[t]! - beta * momBench[t]!;
  }
  return out;
}

/**
 * ln(vol_long / vol_short), capped above at 5; NaN when either vol is missing or not positive. The 24h window sits
 * inside the 336h one, so the ratio cannot fall below ~ -ln(sqrt(14)) = -1.32: only the upper cap can bind.
 */
export function volCompression(volShort: Float64Array, volLong: Float64Array): Float64Array {
  const out = nanArr(volShort.length);
  for (let t = 0; t < out.length; t += 1) if (volShort[t]! > 0 && volLong[t]! > 0) out[t] = Math.min(VOL_COMPRESS_CLAMP, Math.log(volLong[t]! / volShort[t]!));
  return out;
}

/** Trailing min(low) / max(high) over the last h bars (valid bars only, >= 80% coverage), via monotonic deques. */
function rollingRange(high: Float64Array, low: Float64Array, valid: Uint8Array, h: number): { lo: Float64Array; hi: Float64Array } {
  const n = valid.length;
  const lo = nanArr(n);
  const hi = nanArr(n);
  const minQ: number[] = [];
  const maxQ: number[] = [];
  let minHead = 0;
  let maxHead = 0;
  const prefix = new Int32Array(n + 1);
  for (let t = 0; t < n; t += 1) prefix[t + 1] = prefix[t]! + (valid[t] ? 1 : 0);
  const need = Math.max(1, Math.ceil(MIN_WINDOW_COVERAGE * h));
  for (let t = 0; t < n; t += 1) {
    if (valid[t]) {
      while (minQ.length > minHead && low[minQ.at(-1)!]! >= low[t]!) minQ.pop();
      minQ.push(t);
      while (maxQ.length > maxHead && high[maxQ.at(-1)!]! <= high[t]!) maxQ.pop();
      maxQ.push(t);
    }
    while (minQ.length > minHead && minQ[minHead]! <= t - h) minHead += 1;
    while (maxQ.length > maxHead && maxQ[maxHead]! <= t - h) maxHead += 1;
    if (t >= h - 1 && valid[t] && prefix[t + 1]! - prefix[t + 1 - h]! >= need && minQ.length > minHead && maxQ.length > maxHead) {
      lo[t] = low[minQ[minHead]!]!;
      hi[t] = high[maxQ[maxHead]!]!;
    }
  }
  return { lo, hi };
}

function breakoutPosition(close: Float64Array, high: Float64Array, low: Float64Array, valid: Uint8Array, h: number): Float64Array {
  const { lo, hi } = rollingRange(high, low, valid, h);
  const out = nanArr(close.length);
  for (let t = 0; t < out.length; t += 1) {
    const range = hi[t]! - lo[t]!;
    if (range > 0) out[t] = Math.min(0.5, Math.max(-0.5, (close[t]! - lo[t]!) / range - 0.5));
  }
  return out;
}

/** (SMA_h(close) - close) / ATR_h, clamped to [-20, 20]; true range uses the previous close only if that bar is valid. */
function atrPullback(close: Float64Array, high: Float64Array, low: Float64Array, valid: Uint8Array, h: number): Float64Array {
  const n = close.length;
  const tr = nanArr(n);
  for (let t = 0; t < n; t += 1) {
    if (!valid[t]) continue;
    let x = high[t]! - low[t]!;
    if (t > 0 && valid[t - 1]) x = Math.max(x, Math.abs(high[t]! - close[t - 1]!), Math.abs(low[t]! - close[t - 1]!));
    tr[t] = x;
  }
  const atr = rollingMean(tr, h, valid);
  const sma = rollingMean(close.map((x, t) => (valid[t] ? x : Number.NaN)), h, valid);
  const out = nanArr(n);
  for (let t = 0; t < n; t += 1) if (valid[t] && atr[t]! > 0 && Number.isFinite(sma[t]!)) out[t] = clampTo((sma[t]! - close[t]!) / atr[t]!, ATR_PULLBACK_CLAMP);
  return out;
}

/**
 * ln((D_short + eps) / (D_long_per_short + eps)): USD volume of the last `short` bars vs the long-window mean scaled
 * to the same length, floored at -5 (the short window is inside the long one, so the value cannot exceed ln(168/24) = 1.95).
 */
function dollarVolumeSurge(close: Float64Array, volume: Float64Array, valid: Uint8Array, short: number, long: number): Float64Array {
  const dv = nanArr(close.length);
  for (let t = 0; t < dv.length; t += 1) if (valid[t]) dv[t] = close[t]! * volume[t]!;
  const ms = rollingMean(dv, short, valid);
  const ml = rollingMean(dv, long, valid);
  const out = nanArr(close.length);
  for (let t = 0; t < out.length; t += 1)
    if (Number.isFinite(ms[t]!) && Number.isFinite(ml[t]!)) out[t] = Math.max(-DVOL_SURGE_CLAMP, Math.log((ms[t]! * short + DVOL_EPS_USD) / (ml[t]! * short + DVOL_EPS_USD)));
  return out;
}

/** close(t) / max(close over the last h valid bars) - 1 in [-1, 0]; needs >= 80% valid coverage and a valid bar t. */
function drawdownFromMax(close: Float64Array, valid: Uint8Array, h: number): Float64Array {
  const { hi } = rollingRange(close, close, valid, h);
  const out = nanArr(close.length);
  for (let t = 0; t < out.length; t += 1) if (Number.isFinite(hi[t]!) && hi[t]! > 0) out[t] = Math.min(0, close[t]! / hi[t]! - 1);
  return out;
}

/**
 * Realized downside semideviation over the trailing h bars: sqrt(mean(min(r, 0)^2)) over the finite 1-bar log returns
 * (positive returns count as 0 but still count toward coverage). Needs a valid bar t and >= 80% return coverage; NaN otherwise.
 */
function downsideSemideviation(r: Float64Array, h: number, valid: Uint8Array): Float64Array {
  const neg = r.map((x) => (Number.isFinite(x) ? Math.min(0, x) : Number.NaN));
  const { sq, cnt } = rolling(neg, h);
  const out = nanArr(r.length);
  const need = Math.max(2, Math.ceil(MIN_WINDOW_COVERAGE * h));
  for (let t = h - 1; t < r.length; t += 1) if (valid[t] && cnt[t]! >= need) out[t] = Math.sqrt(Math.max(0, sq[t]! / cnt[t]!));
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
  const benchMom720 = momentum(bench.close, bench.validMask, b(720));
  const benchMom336 = momentum(bench.close, bench.validMask, b(336));
  const benchR = logReturns(bench.close, bench.validMask);
  for (const col of d.columns) {
    const { close, high, low, volume, validMask: v } = col;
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
    values.resid_mom_168h.push(residualMomentum(r, benchR, m168, benchMom168, b(168)));
    values.resid_mom_720h.push(residualMomentum(r, benchR, m720, benchMom720, b(720)));
    values.vol_compress_24h_336h.push(volCompression(values.vol_24h.at(-1)!, rollingSd(r, b(336), v)));
    values.breakout_336h.push(breakoutPosition(close, high, low, v, b(336)));
    values.atr_pullback_72h.push(atrPullback(close, high, low, v, b(72)));
    values.dvol_surge_24h_168h.push(dollarVolumeSurge(close, volume, v, b(24), b(168)));
    values.downside_vol_168h.push(downsideSemideviation(r, b(168), v));
    values.drawdown_336h.push(drawdownFromMax(close, v, b(336)));
    values.rel_btc_336h.push(m336.map((x, t) => x - benchMom336[t]!));
    values.rel_btc_720h.push(m720.map((x, t) => x - benchMom720[t]!));
    values.breakout_720h.push(breakoutPosition(close, high, low, v, b(720)));
    values.downside_adj_mom_336h.push(volAdjMomentum(m336, values.downside_vol_168h.at(-1)!, b(336)));
  }
  return {
    values,
    regime: {
      btc_trend_168h: trend(bench.close, bench.validMask, b(168)),
      btc_trend_336h: trend(bench.close, bench.validMask, b(336)),
      btc_trend_720h: trend(bench.close, bench.validMask, b(720)),
      btc_trend_1440h: trend(bench.close, bench.validMask, b(1440)),
      btc_dd_720h: drawdownFromMax(bench.close, bench.validMask, b(720)),
    },
    breadth_720h: breadthOf(values.mom_720h, d.barCount),
    maxLookbackBars: b(MAX_LOOKBACK_HOURS) + 1,
  };
}

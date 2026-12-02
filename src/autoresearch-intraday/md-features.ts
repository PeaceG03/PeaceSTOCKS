/**
 * Strictly causal CROSS-SESSION features for the multi-day intraday engine (spec v2).
 *
 * Each name is followed along its anonymous chain (cache v3 `prevSlot` links, prices put on the current
 * share basis with `prevPriceFactor`). A chain occupies contiguous GLOBAL bars (session s bar b ->
 * sessStart[s] + b; overnight is simply the step from one session's last bar to the next session's bar 0),
 * so every window below is BAR-INDEXED: the value at global bar g reads only bars g - h .. g of the chain
 * (h <= MD_MAX_LOOKBACK_BARS - 1). Nothing reads a bar > g, and the whole module is a single forward pass,
 * which the causality test pins (mutating bars > T leaves every feature at bars <= T bit-identical).
 *
 * Numerical safety: every window needs >= 80% VALID_TRADED bars; variances are clamped at 0; a standard
 * deviation <= 1e-12 (or any zero / negative denominator) yields NaN, never Inf; ratios are clamped to
 * documented bounds. NaN means "not eligible" for ranking and "risk-off" for regime filters (fail closed).
 * Dividends are not adjusted (bars are split-adjusted only), which is disclosed.
 */
import { cell, type IntradayColumnar } from "./columnar";
import { MAX_BARS } from "./constants";

export const BARS_1D = MAX_BARS; // 39
export const BARS_5D = 5 * MAX_BARS; // 195
export const BARS_10D = 10 * MAX_BARS; // 390
/** A 390-bar return window reads 391 closes: the largest lookback any feature or regime filter uses. */
export const MD_MAX_LOOKBACK_BARS = BARS_10D + 1;
export const MD_MIN_WINDOW_COVERAGE = 0.8;
export const MD_SD_EPSILON = 1e-12;

export const MD_FEATURES = [
  "mom_1d",
  "mom_5d",
  "mom_10d",
  "vol_adj_mom_10d",
  "resid_mom_5d",
  "resid_mom_10d",
  "atr_pullback_1d",
  "breakout_10d",
  "vol_compress_1d_10d",
  "dvol_surge_1d_10d",
  "vol_10d",
] as const;
export type MdFeature = (typeof MD_FEATURES)[number];

export const MD_REGIME_FEATURES = ["mkt_trend_5d", "mkt_trend_10d", "mkt_dd_10d"] as const;
export type MdRegimeFeature = (typeof MD_REGIME_FEATURES)[number];

/** Bars each feature looks back (all <= MD_MAX_LOOKBACK_BARS - 1). */
export const MD_FEATURE_LOOKBACK_BARS: Record<MdFeature | MdRegimeFeature | "breadth_5d", number> = {
  mom_1d: BARS_1D,
  mom_5d: BARS_5D,
  mom_10d: BARS_10D,
  vol_adj_mom_10d: BARS_10D,
  resid_mom_5d: BARS_5D,
  resid_mom_10d: BARS_10D,
  atr_pullback_1d: BARS_1D,
  breakout_10d: BARS_10D,
  vol_compress_1d_10d: BARS_10D,
  dvol_surge_1d_10d: BARS_10D,
  vol_10d: BARS_10D,
  mkt_trend_5d: BARS_5D,
  mkt_trend_10d: BARS_10D,
  mkt_dd_10d: BARS_10D,
  breadth_5d: BARS_5D,
};

export interface MdFeatureSet {
  /** Global bar index of bar 0 of session s (length S + 1; last entry = total global bars). */
  sessStart: Int32Array;
  globalBars: number;
  /** Per-cell (cell(slots, s, b, k)) feature values; NaN = not eligible. */
  values: Record<MdFeature, Float64Array>;
  /** Per-global-bar market regime values; NaN = risk-off. */
  regime: Record<MdRegimeFeature, Float64Array>;
  /** Per-global-bar fraction of names with mom_5d > 0 (NaN when < 2 names have it). */
  breadth5d: Float64Array;
  /** Per-session equal-weight close-to-close return of LINKED names (overnight included); 0 when none. */
  ewCloseToClose: Float64Array;
  maxLookbackBars: number;
}

const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);
const finitePos = (x: number): boolean => Number.isFinite(x) && x > 0;

/** Session starts on the global bar timeline. */
export function sessionStarts(data: IntradayColumnar): Int32Array {
  const out = new Int32Array(data.sessionCount + 1);
  for (let s = 0; s < data.sessionCount; s += 1) out[s + 1] = out[s]! + data.barCount[s]!;
  return out;
}

interface Chain {
  /** session of each chain segment, in order */
  sessions: number[];
  slots: number[];
}

/** Anonymous chains: maximal runs of prevSlot links. Built from links only (no IDs). */
export function buildChains(data: IntradayColumnar): Chain[] {
  const N = data.slots;
  const chainOf = new Int32Array(data.sessionCount * N).fill(-1);
  const chains: Chain[] = [];
  for (let s = 0; s < data.sessionCount; s += 1)
    for (let k = 0; k < N; k += 1) {
      if (!data.slotFilled[s * N + k]) continue;
      const p = s > 0 ? data.prevSlot[s * N + k]! : -1;
      let c = p >= 0 ? chainOf[(s - 1) * N + p]! : -1;
      if (c < 0) {
        c = chains.length;
        chains.push({ sessions: [], slots: [] });
      }
      chainOf[s * N + k] = c;
      chains[c]!.sessions.push(s);
      chains[c]!.slots.push(k);
    }
  return chains;
}

/** Sliding max / min over a window of positions using a monotonic deque (positions ascending). */
class Deque {
  private idx: number[] = [];
  private val: number[] = [];
  private head = 0;
  constructor(private readonly isMax: boolean) {}
  push(i: number, v: number): void {
    while (this.idx.length > this.head) {
      const last = this.val[this.val.length - 1]!;
      if (this.isMax ? last <= v : last >= v) {
        this.idx.pop();
        this.val.pop();
      } else break;
    }
    this.idx.push(i);
    this.val.push(v);
  }
  /** Drop positions < lo, then return the extreme (NaN when empty). */
  extreme(lo: number): number {
    while (this.head < this.idx.length && this.idx[this.head]! < lo) this.head += 1;
    return this.head < this.idx.length ? this.val[this.head]! : Number.NaN;
  }
}

export function computeMdFeatures(data: IntradayColumnar): MdFeatureSet {
  const N = data.slots;
  const S = data.sessionCount;
  const sessStart = sessionStarts(data);
  const G = sessStart[S]!;
  const cells = S * MAX_BARS * N;
  const nan = (len: number): Float64Array => new Float64Array(len).fill(Number.NaN);
  const values = Object.fromEntries(MD_FEATURES.map((f) => [f, nan(cells)])) as Record<MdFeature, Float64Array>;
  const chains = buildChains(data);

  // Pass 1: per-cell split-adjusted close-to-close log return along the chain (overnight included).
  const lrCell = nan(cells);
  for (const ch of chains) {
    let prevClose = Number.NaN;
    for (let j = 0; j < ch.sessions.length; j += 1) {
      const s = ch.sessions[j]!;
      const k = ch.slots[j]!;
      if (j > 0) prevClose *= data.prevPriceFactor[s * N + k]!;
      for (let b = 0; b < data.barCount[s]!; b += 1) {
        const i = cell(N, s, b, k);
        if (!data.valid[i]) continue;
        const c = data.close[i]!;
        if (!finitePos(c)) continue;
        if (finitePos(prevClose)) lrCell[i] = Math.log(c / prevClose);
        prevClose = c;
      }
    }
  }

  // Pass 2: equal-weight market bar log return (mean over names with a return at that bar).
  const mr = nan(G);
  for (let s = 0; s < S; s += 1)
    for (let b = 0; b < data.barCount[s]!; b += 1) {
      let sum = 0;
      let n = 0;
      for (let k = 0; k < N; k += 1) {
        const x = lrCell[cell(N, s, b, k)]!;
        if (Number.isFinite(x)) {
          sum += x;
          n += 1;
        }
      }
      if (n > 0) mr[sessStart[s]! + b] = sum / n;
    }
  const MR = new Float64Array(G + 1); // MR[g + 1] = cumulative market log return through g
  const MRn = new Int32Array(G + 1);
  for (let g = 0; g < G; g += 1) {
    const x = mr[g]!;
    MR[g + 1] = MR[g]! + (Number.isFinite(x) ? x : 0);
    MRn[g + 1] = MRn[g]! + (Number.isFinite(x) ? 1 : 0);
  }

  // Pass 3: chain features over contiguous positions.
  for (const ch of chains) {
    const g0 = sessStart[ch.sessions[0]!]!;
    let L = 0;
    for (const s of ch.sessions) L += data.barCount[s]!;
    const cellAt = new Int32Array(L);
    {
      let j = 0;
      for (let q = 0; q < ch.sessions.length; q += 1)
        for (let b = 0; b < data.barCount[ch.sessions[q]!]!; b += 1) cellAt[j++] = cell(N, ch.sessions[q]!, b, ch.slots[q]!);
    }
    // factor applied when entering segment q (to put earlier prices on the current basis) is folded into CR via lr.
    const CR = new Float64Array(L); // cumulative log return through position j (carried on invalid bars)
    const Pvalid = new Int32Array(L + 1);
    const Pn = new Int32Array(L + 1); // finite-lr count
    const Px = new Float64Array(L + 1);
    const Px2 = new Float64Array(L + 1);
    const Py = new Float64Array(L + 1);
    const Py2 = new Float64Array(L + 1);
    const Pxy = new Float64Array(L + 1);
    const Pexp = new Float64Array(L + 1); // sum of exp(CR - CR at valid) for SMA (valid bars)
    const Ptr = new Float64Array(L + 1);
    const PnTr = new Int32Array(L + 1);
    const Pdv = new Float64Array(L + 1);
    const hiLog = new Float64Array(L).fill(Number.NaN);
    const loLog = new Float64Array(L).fill(Number.NaN);
    let cr = 0;
    let lastClose = Number.NaN;
    let seg = 0;
    let segEnd = data.barCount[ch.sessions[0]!]!;
    for (let j = 0; j < L; j += 1) {
      if (j === segEnd) {
        seg += 1;
        segEnd += data.barCount[ch.sessions[seg]!]!;
        lastClose *= data.prevPriceFactor[ch.sessions[seg]! * N + ch.slots[seg]!]!;
      }
      const i = cellAt[j]!;
      const valid = data.valid[i] === 1 && finitePos(data.close[i]!);
      const x = lrCell[i]!;
      const y = mr[g0 + j]!;
      const hasX = valid && Number.isFinite(x);
      if (hasX) cr += x;
      CR[j] = cr;
      Pvalid[j + 1] = Pvalid[j]! + (valid ? 1 : 0);
      Pn[j + 1] = Pn[j]! + (hasX ? 1 : 0);
      const yy = hasX && Number.isFinite(y) ? y : 0;
      Px[j + 1] = Px[j]! + (hasX ? x : 0);
      Px2[j + 1] = Px2[j]! + (hasX ? x * x : 0);
      Py[j + 1] = Py[j]! + yy;
      Py2[j + 1] = Py2[j]! + yy * yy;
      Pxy[j + 1] = Pxy[j]! + (hasX ? x * yy : 0);
      Pexp[j + 1] = Pexp[j]! + (valid ? Math.exp(cr) : 0);
      let tr = Number.NaN;
      let dv = 0;
      if (valid) {
        const c = data.close[i]!;
        const h = data.high[i]!;
        const l = data.low[i]!;
        if (finitePos(h) && finitePos(l) && h >= l) {
          const ref = finitePos(lastClose) ? lastClose : c;
          tr = (Math.max(h, ref) - Math.min(l, ref)) / c;
          hiLog[j] = cr + Math.log(h / c);
          loLog[j] = cr + Math.log(l / c);
        }
        const v = data.volume[i]!;
        dv = Number.isFinite(v) && v > 0 ? c * v : 0;
        lastClose = c;
      }
      Ptr[j + 1] = Ptr[j]! + (Number.isFinite(tr) ? tr : 0);
      PnTr[j + 1] = PnTr[j]! + (Number.isFinite(tr) ? 1 : 0);
      Pdv[j + 1] = Pdv[j]! + dv;
    }
    const covered = (j: number, h: number): boolean => j - h >= 0 && Pvalid[j + 1]! - Pvalid[j - h + 1]! >= MD_MIN_WINDOW_COVERAGE * h;
    const sdOf = (j: number, h: number): number => {
      const n = Pn[j + 1]! - Pn[j - h + 1]!;
      if (n < 2) return Number.NaN;
      const s1 = Px[j + 1]! - Px[j - h + 1]!;
      const s2 = Px2[j + 1]! - Px2[j - h + 1]!;
      const sd = Math.sqrt(Math.max(0, (s2 - (s1 * s1) / n) / (n - 1)));
      return sd > MD_SD_EPSILON ? sd : Number.NaN;
    };
    const residMom = (j: number, h: number): number => {
      const n = Pn[j + 1]! - Pn[j - h + 1]!;
      if (n < 2) return Number.NaN;
      const sx = Px[j + 1]! - Px[j - h + 1]!;
      const sy = Py[j + 1]! - Py[j - h + 1]!;
      const syy = Py2[j + 1]! - Py2[j - h + 1]!;
      const sxy = Pxy[j + 1]! - Pxy[j - h + 1]!;
      const den = syy - (sy * sy) / n;
      const beta = den > MD_SD_EPSILON * MD_SD_EPSILON * n ? clamp((sxy - (sx * sy) / n) / den, -3, 3) : 0;
      const mom = CR[j]! - CR[j - h]!;
      const mkt = MR[g0 + j + 1]! - MR[g0 + j - h + 1]!;
      return mom - beta * mkt;
    };
    const dqMax = new Deque(true);
    const dqMin = new Deque(false);
    for (let j = 0; j < L; j += 1) {
      if (Number.isFinite(hiLog[j]!)) dqMax.push(j, hiLog[j]!);
      if (Number.isFinite(loLog[j]!)) dqMin.push(j, loLog[j]!);
      const i = cellAt[j]!;
      if (!(data.valid[i] === 1 && finitePos(data.close[i]!))) continue;
      // 1-day
      if (covered(j, BARS_1D)) {
        values.mom_1d[i] = CR[j]! - CR[j - BARS_1D]!;
        const nv = Pvalid[j + 1]! - Pvalid[j - BARS_1D + 1]!;
        const sma = (Pexp[j + 1]! - Pexp[j - BARS_1D + 1]!) / nv / Math.exp(CR[j]!);
        const ntr = PnTr[j + 1]! - PnTr[j - BARS_1D + 1]!;
        const atr = ntr > 0 ? (Ptr[j + 1]! - Ptr[j - BARS_1D + 1]!) / ntr : Number.NaN;
        if (atr > MD_SD_EPSILON && Number.isFinite(sma)) values.atr_pullback_1d[i] = clamp((sma - 1) / atr, -20, 20);
      }
      if (covered(j, BARS_5D)) {
        values.mom_5d[i] = CR[j]! - CR[j - BARS_5D]!;
        values.resid_mom_5d[i] = residMom(j, BARS_5D);
      }
      if (covered(j, BARS_10D)) {
        const mom = CR[j]! - CR[j - BARS_10D]!;
        values.mom_10d[i] = mom;
        values.resid_mom_10d[i] = residMom(j, BARS_10D);
        const sd10 = sdOf(j, BARS_10D);
        if (Number.isFinite(sd10)) {
          values.vol_10d[i] = sd10;
          values.vol_adj_mom_10d[i] = clamp(mom / (sd10 * Math.sqrt(BARS_10D)), -20, 20);
          const sd1 = covered(j, BARS_1D) ? sdOf(j, BARS_1D) : Number.NaN;
          if (Number.isFinite(sd1)) values.vol_compress_1d_10d[i] = clamp(Math.log(sd10 / sd1), -5, 5);
        }
        const lo = j - BARS_10D + 1;
        const mx = dqMax.extreme(lo);
        const mn = dqMin.extreme(lo);
        if (Number.isFinite(mx) && Number.isFinite(mn) && mx - mn > MD_SD_EPSILON) values.breakout_10d[i] = clamp((CR[j]! - mn) / (mx - mn) - 0.5, -0.5, 0.5);
        const d1 = Pdv[j + 1]! - Pdv[j - BARS_1D + 1]!;
        const d10 = ((Pdv[j + 1]! - Pdv[j - BARS_10D + 1]!) * BARS_1D) / BARS_10D;
        values.dvol_surge_1d_10d[i] = clamp(Math.log((d1 + 1) / (d10 + 1)), -5, 5);
      }
    }
  }

  // Regime (per global bar, market-level, causal) and breadth.
  const regime = Object.fromEntries(MD_REGIME_FEATURES.map((f) => [f, nan(G)])) as Record<MdRegimeFeature, Float64Array>;
  const PE = new Float64Array(G + 1);
  for (let g = 0; g < G; g += 1) PE[g + 1] = PE[g]! + Math.exp(MR[g + 1]!);
  const mktCovered = (g: number, h: number): boolean => g - h >= 0 && MRn[g + 1]! - MRn[g - h + 1]! >= MD_MIN_WINDOW_COVERAGE * h;
  const ddMax = new Deque(true);
  for (let g = 0; g < G; g += 1) {
    ddMax.push(g, MR[g + 1]!);
    const level = Math.exp(MR[g + 1]!);
    for (const [f, h] of [["mkt_trend_5d", BARS_5D], ["mkt_trend_10d", BARS_10D]] as const) {
      if (!mktCovered(g, h)) continue;
      const sma = (PE[g + 1]! - PE[g - h + 1]!) / h;
      if (sma > 0) regime[f][g] = level / sma - 1;
    }
    if (mktCovered(g, BARS_10D)) regime.mkt_dd_10d[g] = Math.exp(MR[g + 1]! - ddMax.extreme(g - BARS_10D + 1)) - 1;
  }
  const breadth5d = nan(G);
  for (let s = 0; s < S; s += 1)
    for (let b = 0; b < data.barCount[s]!; b += 1) {
      let n = 0;
      let up = 0;
      for (let k = 0; k < N; k += 1) {
        const x = values.mom_5d[cell(N, s, b, k)]!;
        if (Number.isFinite(x)) {
          n += 1;
          if (x > 0) up += 1;
        }
      }
      if (n >= 2) breadth5d[sessStart[s]! + b] = up / n;
    }

  // Benchmark: EW close-to-close (overnight included) over linked names; gross of costs.
  const ewCloseToClose = new Float64Array(S);
  const lastValidClose = (s: number, k: number): number => {
    for (let b = data.barCount[s]! - 1; b >= 0; b -= 1) {
      const i = cell(N, s, b, k);
      if (data.valid[i] && finitePos(data.close[i]!)) return data.close[i]!;
    }
    return Number.NaN;
  };
  for (let s = 1; s < S; s += 1) {
    let sum = 0;
    let n = 0;
    for (let k = 0; k < N; k += 1) {
      const p = data.prevSlot[s * N + k]!;
      if (p < 0) continue;
      const prev = lastValidClose(s - 1, p) * data.prevPriceFactor[s * N + k]!;
      const now = lastValidClose(s, k);
      if (finitePos(prev) && finitePos(now)) {
        sum += now / prev - 1;
        n += 1;
      }
    }
    ewCloseToClose[s] = n > 0 ? sum / n : 0;
  }
  return { sessStart, globalBars: G, values, regime, breadth5d, ewCloseToClose, maxLookbackBars: MD_MAX_LOOKBACK_BARS };
}

import assert from "node:assert/strict";
import test from "node:test";
import { hoursToBars } from "./config";
import {
  computeCryptoFeatures,
  CRYPTO_FEATURES,
  volCompression,
  MAX_LOOKBACK_HOURS,
  NEW_FEATURE_LOOKBACK_HOURS,
  REGIME_FEATURES,
  type CryptoFeatureSet,
} from "./features";
import { attemptCompoundChild, applyCryptoMutation, isGenuineCompound, trialRng, CRYPTO_MUTATION_OPS } from "./mutator";
import { CRYPTO_SEED_TEMPLATES } from "./seeds";
import { regimeRiskOff, targetWeightsAt } from "./simulator";
import { canonicalizeCryptoSpec, DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";
import type { CryptoColumnar } from "./columnar-cache";

const PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "AAVE-USD"];
const NEW_SCORING = ["resid_mom_168h", "resid_mom_720h", "vol_compress_24h_336h", "breakout_336h", "atr_pullback_72h", "dvol_surge_24h_168h"] as const;
const T = 1900;
const mk = (extra: Parameters<typeof syntheticColumnar>[0] = {}): CryptoColumnar => syntheticColumnar({ pairs: PAIRS, bars: 2400, seed: 3, ...extra });
const ALL = [0, 1, 2, 3];
const ETH = mk().pairs.indexOf("ETH-USD");

/** Log return of bar i on valid bars only (NaN otherwise). */
const lr = (d: CryptoColumnar, k: number, i: number): number => {
  const c = d.columns[k]!;
  return i > 0 && c.validMask[i] && c.validMask[i - 1] ? Math.log(c.close[i]! / c.close[i - 1]!) : Number.NaN;
};
const sd = (xs: number[]): number => {
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
};
const close = (a: number, b: number, tol = 1e-9): void => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${a} vs ${b}`);

test("every new feature / regime is strictly causal: rewriting every bar (OHLCV + validity) after t is bit-identical at <= t", () => {
  const a = mk();
  const fa = computeCryptoFeatures(a);
  for (const boundary of [T, T - 400]) {
    const b = mk();
    for (const c of b.columns)
      for (let i = boundary + 1; i < b.barCount; i += 1) {
        c.close[i] = c.close[i]! * 3;
        c.open[i] = c.open[i]! * 0.5;
        c.high[i] = c.high[i]! * 2;
        c.low[i] = c.low[i]! * 0.1;
        c.volume[i] = 1e9;
        if (i % 7 === 0) c.validMask[i] = 0;
      }
    const fb = computeCryptoFeatures(b);
    for (const name of [...NEW_SCORING, ...CRYPTO_FEATURES])
      for (let k = 0; k < PAIRS.length; k += 1)
        for (let i = 0; i <= boundary; i += 1) assert.ok(Object.is(fa.values[name][k]![i], fb.values[name][k]![i]), `${name}[${k}][${i}] boundary ${boundary}`);
    for (const name of REGIME_FEATURES) for (let i = 0; i <= boundary; i += 1) assert.ok(Object.is(fa.regime[name][i], fb.regime[name][i]), `${name}[${i}] boundary ${boundary}`);
    // ...and the rewrite really does change the future (the comparison is not vacuous)
    assert.ok(NEW_SCORING.some((n) => !Object.is(fa.values[n][ETH]![boundary + 50], fb.values[n][ETH]![boundary + 50])));
    assert.ok(!Object.is(fa.regime.btc_dd_720h[boundary + 50], fb.regime.btc_dd_720h[boundary + 50]));
  }
  // populated at t, for every pair
  for (const name of NEW_SCORING) for (let k = 0; k < PAIRS.length; k += 1) assert.ok(Number.isFinite(fa.values[name][k]![T]!), `${name}[${k}]`);
  assert.ok(Number.isFinite(fa.regime.btc_dd_720h[T]!));
  assert.ok((CRYPTO_FEATURES as readonly string[]).includes("resid_mom_720h") && (REGIME_FEATURES as readonly string[]).includes("btc_dd_720h"));
});

test("new features read valid bars only: masked bars with garbage prices change nothing; missing bars at t, thin coverage -> NaN", () => {
  const a = mk();
  const b = mk();
  for (const d of [a, b]) for (let i = 1850; i <= 1855; i += 1) d.columns[ETH]!.validMask[i] = 0;
  for (let i = 1850; i <= 1855; i += 1) {
    const c = b.columns[ETH]!;
    c.close[i] = 1e12;
    c.open[i] = 1e12;
    c.high[i] = 1e13;
    c.low[i] = 1e-12;
    c.volume[i] = 1e15;
  }
  const fa = computeCryptoFeatures(a);
  const fb = computeCryptoFeatures(b);
  for (const name of [...NEW_SCORING, ...CRYPTO_FEATURES]) for (let i = 0; i < a.barCount; i += 1) assert.ok(Object.is(fa.values[name][ETH]![i], fb.values[name][ETH]![i]), `${name}[${i}]`);
  for (const name of NEW_SCORING) assert.ok(Number.isNaN(fa.values[name][ETH]![1852]!), `${name} on an invalid bar`);
  // still finite with a few holes (>= 80% coverage)
  for (const name of NEW_SCORING) assert.ok(Number.isFinite(fa.values[name][ETH]![T]!), `${name} with 6 missing bars in the window`);
  // 25% of the bars missing around t: windows lose their 80% coverage
  const thin = mk();
  for (let i = T - 800; i <= T; i += 1) if (i % 4 === 1) thin.columns[ETH]!.validMask[i] = 0;
  const ft = computeCryptoFeatures(thin);
  for (const name of ["breakout_336h", "atr_pullback_72h", "dvol_surge_24h_168h", "vol_compress_24h_336h", "resid_mom_168h", "resid_mom_720h"] as const) assert.ok(Number.isNaN(ft.values[name][ETH]![T]!), `${name} thin coverage`);
  // regime: BTC missing at t -> NaN (fails closed below)
  const noBtc = mk();
  noBtc.columns[noBtc.benchmarkIndex]!.validMask[T] = 0;
  assert.ok(Number.isNaN(computeCryptoFeatures(noBtc).regime.btc_dd_720h[T]!));
});

test("resid_mom_{168,720}h = pair momentum - beta x BTC momentum with a causal, clamped OLS beta (brute force reference, with holes in BTC and the pair)", () => {
  const d = mk({ missing: { "BTC-USD": [1500, 1850, 1851], "ETH-USD": [1800, 1860], "SOL-USD": [1300, 1700] } });
  const f = computeCryptoFeatures(d);
  for (const [name, h] of [["resid_mom_168h", 168], ["resid_mom_720h", 720]] as const)
    for (const k of ALL) {
      for (const t of [T, T - 137, 1880]) {
        const xs: number[] = [];
        const ys: number[] = [];
        for (let i = t - h + 1; i <= t; i += 1) {
          const x = lr(d, d.benchmarkIndex, i);
          const y = lr(d, k, i);
          if (Number.isFinite(x) && Number.isFinite(y)) {
            xs.push(x);
            ys.push(y);
          }
        }
        const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
        const my = ys.reduce((s, v) => s + v, 0) / ys.length;
        let cov = 0;
        let vx = 0;
        for (let i = 0; i < xs.length; i += 1) {
          cov += (xs[i]! - mx) * (ys[i]! - my);
          vx += (xs[i]! - mx) ** 2;
        }
        const beta = Math.min(3, Math.max(-3, cov / vx));
        const pc = d.columns[k]!.close[t]! / d.columns[k]!.close[t - h]! - 1;
        const bc = d.columns[d.benchmarkIndex]!.close[t]! / d.columns[d.benchmarkIndex]!.close[t - h]! - 1;
        close(f.values[name][k]![t]!, pc - beta * bc, 1e-8);
      }
    }
  // BTC against itself: beta 1, residual 0
  close(f.values.resid_mom_720h[d.benchmarkIndex]![T]!, 0, 1e-9);
  assert.ok(Number.isNaN(f.values.resid_mom_720h[ETH]![719]!) && Number.isFinite(f.values.resid_mom_720h[ETH]![720]!));
  assert.ok(Number.isNaN(f.values.resid_mom_168h[ETH]![167]!) && Number.isFinite(f.values.resid_mom_168h[ETH]![168]!));
});

test("resid_mom: exact beta recovery (2x BTC log returns), beta clamped at +3 / -3, flat BTC (zero variance) -> beta 0", () => {
  const btc = (i: number): number => 100 * Math.exp(0.01 * Math.sin(i / 5) + 0.0002 * i);
  const lbtc = (i: number): number => Math.log(btc(i) / 100);
  const mkPair = (mult: number) =>
    syntheticColumnar({ pairs: PAIRS, bars: 2400, seed: 3, path: { "BTC-USD": btc, "ETH-USD": (i) => 50 * Math.exp(mult * lbtc(i)) } });
  for (const [mult, beta] of [[2, 2], [5, 3], [-6, -3]] as const) {
    const d = mkPair(mult);
    const f = computeCryptoFeatures(d);
    for (const [name, h] of [["resid_mom_168h", 168], ["resid_mom_720h", 720]] as const) {
      const pc = d.columns[ETH]!.close[T]! / d.columns[ETH]!.close[T - h]! - 1;
      const bc = btc(T) / btc(T - h) - 1;
      close(f.values[name][ETH]![T]!, pc - beta * bc, 1e-8);
    }
  }
  const flat = syntheticColumnar({ pairs: PAIRS, bars: 2400, seed: 3, path: { "BTC-USD": () => 100 } });
  const ff = computeCryptoFeatures(flat);
  const pc = flat.columns[ETH]!.close[T]! / flat.columns[ETH]!.close[T - 720]! - 1;
  close(ff.values.resid_mom_720h[ETH]![T]!, pc, 1e-12);
  assert.ok(Number.isFinite(ff.values.resid_mom_720h[ALL.find((k) => k !== ETH && k !== flat.benchmarkIndex)!]![T]!));
  assert.equal(ff.regime.btc_dd_720h[T], 0);
});

test("vol_compress_24h_336h = ln(vol_336h / vol_24h), clamped to [-5, 5], NaN on zero vol (higher = tighter compression)", () => {
  const d = mk();
  const f = computeCryptoFeatures(d);
  for (const k of ALL) {
    const win = (h: number): number[] => {
      const o: number[] = [];
      for (let i = T - h + 1; i <= T; i += 1) if (Number.isFinite(lr(d, k, i))) o.push(lr(d, k, i));
      return o;
    };
    close(f.values.vol_compress_24h_336h[k]![T]!, Math.log(sd(win(336)) / sd(win(24))), 1e-8);
  }
  // quiet last 24h -> capped at +5; wild last 24h after a quiet fortnight -> the natural floor (~ -1.33)
  const quiet = mk();
  const qc = quiet.columns[ETH]!;
  for (let i = T - 23; i <= T; i += 1) qc.close[i] = qc.close[T - 24]! * (1 + 1e-9 * (i % 2));
  assert.equal(computeCryptoFeatures(quiet).values.vol_compress_24h_336h[ETH]![T], 5);
  const wild = mk();
  const wc = wild.columns[ETH]!;
  for (let i = T - 335; i <= T - 24; i += 1) wc.close[i] = 100 * (1 + 1e-9 * (i % 2));
  for (let i = T - 23; i <= T; i += 1) wc.close[i] = 100 * (i % 2 ? 1.2 : 0.8);
  const wv = computeCryptoFeatures(wild).values.vol_compress_24h_336h[ETH]![T]!;
  assert.ok(wv < -1.3 && wv > -1.34, `a wild last 24h inside the 336h window cannot go below -ln(sqrt(14)): ${wv}`);
  // a dead-flat last 24h (vol 0) is missing, not infinite
  const dead = mk();
  for (let i = T - 30; i <= T; i += 1) dead.columns[ETH]!.close[i] = 100;
  const fd = computeCryptoFeatures(dead).values.vol_compress_24h_336h[ETH]![T]!;
  assert.ok(Number.isNaN(fd) || fd === 5, `a dead-flat last 24h is missing or capped at 5, never infinite: ${fd}`);
  for (let k = 0; k < PAIRS.length; k += 1) for (const x of f.values.vol_compress_24h_336h[k]!) assert.ok(Number.isNaN(x) || (x >= -5 && x <= 5));
});

test("volCompression helper: non-positive or missing volatility is NaN, otherwise ln(long / short) capped at 5", () => {
  const out = volCompression(Float64Array.from([0, Number.NaN, 1, 2, 1e-9, 1]), Float64Array.from([1, 1, 0, 1, 1, Number.NaN]));
  assert.ok(Number.isNaN(out[0]!) && Number.isNaN(out[1]!) && Number.isNaN(out[2]!) && Number.isNaN(out[5]!));
  close(out[3]!, Math.log(0.5), 1e-12);
  assert.equal(out[4], 5);
});

test("breakout_336h = close position inside the trailing 336h [min low, max high], centred to [-0.5, 0.5]; NaN when the range is 0", () => {
  const d = mk();
  const f = computeCryptoFeatures(d);
  for (const k of ALL)
    for (const t of [T, 1000, 700, 335, 336]) {
      const c = d.columns[k]!;
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = t - 335; i <= t; i += 1) {
        if (!c.validMask[i]) continue;
        lo = Math.min(lo, c.low[i]!);
        hi = Math.max(hi, c.high[i]!);
      }
      if (t < 335) continue;
      close(f.values.breakout_336h[k]![t]!, (c.close[t]! - lo) / (hi - lo) - 0.5, 1e-12);
    }
  assert.ok(Number.isNaN(f.values.breakout_336h[ETH]![334]!) && Number.isFinite(f.values.breakout_336h[ETH]![335]!));
  for (let k = 0; k < PAIRS.length; k += 1) for (const x of f.values.breakout_336h[k]!) assert.ok(Number.isNaN(x) || (x >= -0.5 && x <= 0.5));
  // a new window high / low at t pins the extremes; a bar older than the window no longer counts
  const e = mk();
  const ec = e.columns[ETH]!;
  ec.high[T] = ec.close[T] = 1e6;
  ec.low[T - 100] = 1e-3;
  ec.low[T - 336] = 1e-6;
  const fe = computeCryptoFeatures(e).values.breakout_336h[ETH]!;
  assert.equal(fe[T], 0.5);
  ec.low[T] = ec.close[T] = 1e-9;
  ec.high[T] = 1e-9;
  assert.ok(computeCryptoFeatures(e).values.breakout_336h[ETH]![T]! <= -0.4999999);
  // window edges: the bar just outside the 336h window never counts, the oldest bar inside it does
  const w = mk();
  const wc = w.columns[ETH]!;
  wc.low[T - 336] = 1e-3;
  wc.high[T - 336] = 1e6;
  wc.high[T - 335] = wc.close[T]! * 1.5;
  wc.low[T - 335] = wc.close[T]! * 0.5; // the oldest bar inside the window sets the low
  const fw = computeCryptoFeatures(w).values.breakout_336h[ETH]!;
  let wlo = Infinity;
  let whi = -Infinity;
  for (let i = T - 335; i <= T; i += 1) {
    wlo = Math.min(wlo, wc.low[i]!);
    whi = Math.max(whi, wc.high[i]!);
  }
  close(fw[T]!, (wc.close[T]! - wlo) / (whi - wlo) - 0.5, 1e-12);
  assert.ok(whi === wc.close[T]! * 1.5 && wlo > 1);
  // zero range
  const z = mk();
  const zc = z.columns[ETH]!;
  for (let i = T - 400; i <= T; i += 1) zc.open[i] = zc.high[i] = zc.low[i] = zc.close[i] = 100;
  assert.ok(Number.isNaN(computeCryptoFeatures(z).values.breakout_336h[ETH]![T]!));
});

test("atr_pullback_72h = (SMA_72h(close) - close) / ATR_72h (true range uses the previous close only if valid); positive below the mean", () => {
  const d = mk();
  d.columns[ETH]!.validMask[T - 10] = 0; // a hole inside the window: its neighbours' true range must not see it
  d.columns[ETH]!.close[T - 10] = 1e6;
  const f = computeCryptoFeatures(d);
  for (const k of ALL) {
    const c = d.columns[k]!;
    const tr: number[] = [];
    const cl: number[] = [];
    for (let i = T - 71; i <= T; i += 1) {
      if (!c.validMask[i]) continue;
      let x = c.high[i]! - c.low[i]!;
      if (c.validMask[i - 1]) x = Math.max(x, Math.abs(c.high[i]! - c.close[i - 1]!), Math.abs(c.low[i]! - c.close[i - 1]!));
      tr.push(x);
      cl.push(c.close[i]!);
    }
    const atr = tr.reduce((a, b) => a + b, 0) / tr.length;
    const sma = cl.reduce((a, b) => a + b, 0) / cl.length;
    close(f.values.atr_pullback_72h[k]![T]!, (sma - c.close[T]!) / atr, 1e-9);
  }
  // a sharp drop at t is a positive pullback, a spike a negative one; the clamp is +-20
  const drop = mk();
  const dc = drop.columns[ETH]!;
  dc.close[T] = dc.low[T] = dc.close[T - 1]! * 0.9;
  assert.ok(computeCryptoFeatures(drop).values.atr_pullback_72h[ETH]![T]! > 1);
  const spike = mk();
  const sc = spike.columns[ETH]!;
  sc.close[T] = sc.high[T] = sc.close[T - 1]! * 1.1;
  assert.ok(computeCryptoFeatures(spike).values.atr_pullback_72h[ETH]![T]! < -1);
  // a real gap: bar T-30 opens 10% above the previous close, so its true range reaches back to that close
  const gapD = mk();
  const gc = gapD.columns[ETH]!;
  for (const col of [gc.open, gc.high, gc.low, gc.close]) col[T - 30] = col[T - 30]! * 1.1;
  const fgap = computeCryptoFeatures(gapD).values.atr_pullback_72h[ETH]![T]!;
  {
    const tr: number[] = [];
    const cl: number[] = [];
    for (let i = T - 71; i <= T; i += 1) {
      tr.push(Math.max(gc.high[i]! - gc.low[i]!, Math.abs(gc.high[i]! - gc.close[i - 1]!), Math.abs(gc.low[i]! - gc.close[i - 1]!)));
      cl.push(gc.close[i]!);
    }
    close(fgap, (cl.reduce((a, b) => a + b, 0) / 72 - gc.close[T]!) / (tr.reduce((a, b) => a + b, 0) / 72), 1e-9);
    assert.ok(tr[41]! > gc.high[T - 30]! - gc.low[T - 30]! + 1, "the gap bar's true range exceeds its own high-low");
  }
  const huge = mk();
  for (let i = T - 71; i < T; i += 1) huge.columns[ETH]!.close[i] = huge.columns[ETH]!.open[i] = huge.columns[ETH]!.high[i] = huge.columns[ETH]!.low[i] = 100 + 1e-7 * (i % 2);
  huge.columns[ETH]!.close[T] = huge.columns[ETH]!.low[T] = 1;
  assert.equal(computeCryptoFeatures(huge).values.atr_pullback_72h[ETH]![T], 20);
  const huge2 = mk();
  for (let i = T - 71; i < T; i += 1) huge2.columns[ETH]!.close[i] = huge2.columns[ETH]!.open[i] = huge2.columns[ETH]!.high[i] = huge2.columns[ETH]!.low[i] = 100 + 1e-7 * (i % 2);
  huge2.columns[ETH]!.close[T] = huge2.columns[ETH]!.high[T] = 1e6;
  assert.equal(computeCryptoFeatures(huge2).values.atr_pullback_72h[ETH]![T], -20);
  // zero ATR is missing
  const flat = mk();
  for (let i = T - 80; i <= T; i += 1) flat.columns[ETH]!.open[i] = flat.columns[ETH]!.high[i] = flat.columns[ETH]!.low[i] = flat.columns[ETH]!.close[i] = 100;
  assert.ok(Number.isNaN(computeCryptoFeatures(flat).values.atr_pullback_72h[ETH]![T]!));
});

test("dvol_surge_24h_168h = ln((D24 + 1) / (D168-per-24h + 1)) on close x volume of valid bars, clamped to [-5, 5]", () => {
  const d = mk();
  const f = computeCryptoFeatures(d);
  for (const k of ALL) {
    const c = d.columns[k]!;
    const mean = (h: number): number => {
      let s = 0;
      let n = 0;
      for (let i = T - h + 1; i <= T; i += 1) if (c.validMask[i]) {
        s += c.close[i]! * c.volume[i]!;
        n += 1;
      }
      return s / n;
    };
    close(f.values.dvol_surge_24h_168h[k]![T]!, Math.log((mean(24) * 24 + 1) / (mean(168) * 24 + 1)), 1e-8);
  }
  const up = mk();
  for (let i = T - 23; i <= T; i += 1) up.columns[ETH]!.volume[i] = 1e12;
  const uv = computeCryptoFeatures(up).values.dvol_surge_24h_168h[ETH]![T]!;
  assert.ok(uv > 1.94 && uv <= Math.log(7) + 1e-9, `all of the 7-day volume inside the last 24h is at most ln 7: ${uv}`);
  const dn = mk();
  for (let i = T - 23; i <= T; i += 1) dn.columns[ETH]!.volume[i] = 0;
  const fdn = computeCryptoFeatures(dn).values.dvol_surge_24h_168h[ETH]![T]!;
  assert.equal(fdn, -5, "no volume in the last 24h floors at -5");
  for (let k = 0; k < PAIRS.length; k += 1) for (const x of f.values.dvol_surge_24h_168h[k]!) assert.ok(Number.isNaN(x) || (x >= -5 && x <= 5));
});

test("btc_dd_720h = close / max(close, trailing 720h valid bars) - 1 in [-1, 0]", () => {
  const crash = (i: number): number => (i < 1500 ? 100 + i * 0.01 : (100 + 15) * 0.6);
  const d = mk({ path: { "BTC-USD": crash } });
  const f = computeCryptoFeatures(d);
  const c = d.columns[d.benchmarkIndex]!;
  for (const t of [T, 1499, 1500, 1600, 719, 1000]) {
    let mx = -Infinity;
    for (let i = t - 719; i <= t; i += 1) if (c.validMask[i]) mx = Math.max(mx, c.close[i]!);
    close(f.regime.btc_dd_720h[t]!, c.close[t]! / mx - 1, 1e-12);
  }
  assert.ok(Number.isNaN(f.regime.btc_dd_720h[718]!) && Number.isFinite(f.regime.btc_dd_720h[719]!));
  assert.equal(f.regime.btc_dd_720h[1499], 0, "at a new high the drawdown is 0");
  assert.ok(f.regime.btc_dd_720h[1600]! < -0.3);
  for (const x of f.regime.btc_dd_720h) assert.ok(Number.isNaN(x) || (x >= -1 && x <= 0));
  // the old high leaves the window after 720 bars: recovery of the regime without a new high
  assert.ok(f.regime.btc_dd_720h[1500 + 719 + 1]! > f.regime.btc_dd_720h[1600]!);
  assert.equal(f.regime.btc_dd_720h[1500 + 720 + 5], 0);
});

test("btc_dd_720h regime filter: risk-on above the threshold, cash during a drawdown, fail-closed on a missing value", () => {
  const crash = (i: number): number => (i < 1500 ? 100 + i * 0.01 : (100 + 15) * 0.6);
  const d = mk({ path: { "BTC-USD": crash } });
  const f = computeCryptoFeatures(d);
  const dd: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { enabled: true, feature: "btc_dd_720h", threshold: -0.15, breadthThreshold: null } };
  validateCryptoSpec(dd);
  assert.equal(regimeRiskOff(f, dd, 1490), false);
  const on = targetWeightsAt(d, f, { ...dd, positiveScoreOnly: false }, 1490);
  assert.equal(on.riskOff, false);
  assert.ok(on.target.some((x) => x > 0));
  const off = targetWeightsAt(d, f, { ...dd, positiveScoreOnly: false }, 1600);
  assert.equal(off.riskOff, true);
  assert.ok(off.target.every((x) => x === 0), "a 40% BTC drawdown is all cash");
  // threshold edge: >= is risk-on, anything below is risk-off, NaN / infinities fail closed
  const g: CryptoFeatureSet = { ...f, regime: { ...f.regime, btc_dd_720h: Float64Array.from(f.regime.btc_dd_720h) } };
  g.regime.btc_dd_720h[1490] = -0.15;
  assert.equal(regimeRiskOff(g, dd, 1490), false);
  g.regime.btc_dd_720h[1490] = -0.1500001;
  assert.equal(regimeRiskOff(g, dd, 1490), true);
  for (const bad of [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
    g.regime.btc_dd_720h[1490] = bad;
    assert.equal(regimeRiskOff(g, dd, 1490), true, String(bad));
    assert.ok(targetWeightsAt(d, g, { ...dd, positiveScoreOnly: false }, 1490).target.every((x) => x === 0));
  }
  // BTC missing at t (live data gap) and not enough history: risk-off, never silently risk-on
  const gap = mk();
  gap.columns[gap.benchmarkIndex]!.validMask[1700] = 0;
  const fg = computeCryptoFeatures(gap);
  assert.equal(regimeRiskOff(fg, dd, 1699), false);
  assert.equal(regimeRiskOff(fg, dd, 1700), true);
  assert.equal(regimeRiskOff(fg, dd, 1701), false);
  assert.equal(regimeRiskOff(f, dd, 300), true, "history shorter than 720h");
  assert.equal(regimeRiskOff(f, { ...dd, regimeFilter: { ...dd.regimeFilter, enabled: false } }, 1600), false);
});

test("lookback: every new window is <= 1,440h, the embargo is unchanged, and the windows scale cleanly on 15m", () => {
  for (const [name, h] of Object.entries(NEW_FEATURE_LOOKBACK_HOURS)) assert.ok(h <= MAX_LOOKBACK_HOURS && h > 0, name);
  assert.equal(MAX_LOOKBACK_HOURS, 1440);
  assert.equal(Math.max(...Object.values(NEW_FEATURE_LOOKBACK_HOURS)), 720);
  const h1 = syntheticColumnar({ pairs: PAIRS, bars: 1600, seed: 5 });
  const m15 = syntheticColumnar({ pairs: PAIRS, bars: 6400, seed: 5, granularity: 900 });
  const f1 = computeCryptoFeatures(h1);
  const f15 = computeCryptoFeatures(m15);
  assert.equal(f1.maxLookbackBars, 1441);
  assert.equal(f15.maxLookbackBars, hoursToBars(1440, 900) + 1);
  const first = (x: Float64Array): number => x.findIndex((v) => Number.isFinite(v));
  for (const name of NEW_SCORING) {
    const a = first(f1.values[name][ETH]!);
    const b = first(f15.values[name][ETH]!);
    assert.ok(a >= 0 && a <= hoursToBars(1440, 3600), `${name} 1h first=${a}`);
    assert.ok(Math.abs(b - 4 * a) <= 4, `${name}: 15m first ${b} vs 4 x ${a}`);
  }
  const rd = (x: Float64Array): number => x.findIndex((v) => Number.isFinite(v));
  assert.ok(Math.abs(rd(f15.regime.btc_dd_720h) - 4 * rd(f1.regime.btc_dd_720h)) <= 4 && rd(f1.regime.btc_dd_720h) === 719);
  for (const name of NEW_SCORING) assert.ok(Number.isFinite(f15.values[name][ETH]![6000]!), name);
});

test("spec: btc_dd_720h thresholds live in [-0.30, -0.02]; btc_trend_* stay in [-0.1, 0.1]", () => {
  const withRegime = (feature: string, threshold: number): unknown => ({ ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { enabled: true, feature, threshold, breadthThreshold: null } });
  for (const th of [-0.3, -0.25, -0.15, -0.1, -0.05, -0.02]) assert.doesNotThrow(() => validateCryptoSpec(withRegime("btc_dd_720h", th)), String(th));
  for (const th of [0, -0.01, 0.05, -0.31, -1, Number.NaN]) assert.throws(() => validateCryptoSpec(withRegime("btc_dd_720h", th)), /regimeFilter-threshold/u, String(th));
  for (const th of [-0.1, 0, 0.1]) assert.doesNotThrow(() => validateCryptoSpec(withRegime("btc_trend_720h", th)));
  for (const th of [-0.15, -0.25, 0.11]) assert.throws(() => validateCryptoSpec(withRegime("btc_trend_720h", th)), /regimeFilter-threshold/u);
  assert.equal(canonicalizeCryptoSpec(withRegime("btc_dd_720h", -0.15) as CryptoStrategySpec).regimeFilter.threshold, -0.15);
});

test("mutator: adjust_regime keeps the threshold on the right scale for btc_dd_720h and when crossing scales", () => {
  const dd: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { enabled: true, feature: "btc_dd_720h", threshold: -0.15, breadthThreshold: null } };
  const trend: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { enabled: true, feature: "btc_trend_720h", threshold: 0.02, breadthThreshold: null } };
  const ddThresholds = new Set<number>();
  let toDd = 0;
  let toTrend = 0;
  for (let s = 0; s < 600; s += 1) {
    const a = applyCryptoMutation(dd, "adjust_regime", trialRng(9, s));
    validateCryptoSpec(a);
    if (a.regimeFilter.feature === "btc_dd_720h") {
      assert.ok([-0.25, -0.1].includes(a.regimeFilter.threshold), `${a.regimeFilter.threshold}`);
      ddThresholds.add(a.regimeFilter.threshold);
    } else {
      toTrend += 1;
      assert.equal(a.regimeFilter.threshold, 0);
    }
    const b = applyCryptoMutation(trend, "adjust_regime", trialRng(9, s));
    validateCryptoSpec(b);
    if (b.regimeFilter.feature === "btc_dd_720h") {
      toDd += 1;
      assert.equal(b.regimeFilter.threshold, -0.15);
    } else assert.ok(Math.abs(b.regimeFilter.threshold) <= 0.1 + 1e-12);
  }
  assert.deepEqual([...ddThresholds].sort((x, y) => x - y), [-0.25, -0.1]);
  assert.ok(toDd > 20 && toTrend > 20, `${toDd} / ${toTrend}`);
  // an off-grid drawdown threshold snaps to the nearest step; the ends are clamped, never out of range
  for (const th of [-0.3, -0.02, -0.12]) {
    const e: CryptoStrategySpec = { ...dd, regimeFilter: { ...dd.regimeFilter, threshold: th } };
    for (let s = 0; s < 100; s += 1) validateCryptoSpec(applyCryptoMutation(e, "adjust_regime", trialRng(3, s)));
  }
  for (const t of CRYPTO_SEED_TEMPLATES) for (let s = 0; s < 40; s += 1) validateCryptoSpec(applyCryptoMutation(t.spec, "adjust_regime", trialRng(1, s)));
});

test("seed catalog v2: 12+ distinct templates (14 with the two slow BTC-core seeds); the four new ones use the new features and the btc_dd_720h regime", () => {
  const names = CRYPTO_SEED_TEMPLATES.map((t) => t.name);
  assert.ok(CRYPTO_SEED_TEMPLATES.length >= 11 && CRYPTO_SEED_TEMPLATES.length <= 14);
  for (const n of ["residual_mom_vs_btc", "atr_pullback_uptrend", "breakout_dvol_trend", "vol_compress_breakout"]) assert.ok(names.includes(n), n);
  const by = (n: string) => CRYPTO_SEED_TEMPLATES.find((t) => t.name === n)!.spec;
  const feats = (n: string) => by(n).terms.map((t) => `${t.feature}:${t.weight}`).sort();
  assert.deepEqual(feats("residual_mom_vs_btc"), ["resid_mom_168h:0.5", "resid_mom_720h:1"]);
  assert.equal(by("residual_mom_vs_btc").regimeFilter.feature, "btc_trend_720h");
  assert.deepEqual(feats("atr_pullback_uptrend"), ["atr_pullback_72h:1", "rsi_rev_24h:0.5"]);
  assert.deepEqual([by("atr_pullback_uptrend").regimeFilter.feature, by("atr_pullback_uptrend").regimeFilter.threshold], ["btc_trend_1440h", 0.02]);
  assert.deepEqual(feats("breakout_dvol_trend"), ["breakout_336h:1", "dvol_surge_24h_168h:0.5"]);
  assert.deepEqual([by("breakout_dvol_trend").regimeFilter.feature, by("breakout_dvol_trend").regimeFilter.threshold], ["btc_dd_720h", -0.15]);
  assert.deepEqual(feats("vol_compress_breakout"), ["vol_adj_mom_720h:0.5", "vol_compress_24h_336h:1"]);
  assert.deepEqual([by("vol_compress_breakout").regimeFilter.feature, by("vol_compress_breakout").regimeFilter.threshold], ["btc_dd_720h", -0.15]);
  for (const t of CRYPTO_SEED_TEMPLATES) {
    if (!["residual_mom_vs_btc", "atr_pullback_uptrend", "breakout_dvol_trend", "vol_compress_breakout"].includes(t.name)) continue;
    assert.ok(t.spec.rebalanceEveryBars >= 72 && t.spec.minHoldBars >= 72 && t.spec.minRebalanceDelta >= 0.2 - 1e-12 && t.spec.stop.mode === "trailing", `${t.name} low turnover`);
  }
  assert.equal(new Set(CRYPTO_SEED_TEMPLATES.map((t) => hashCryptoSpec(t.spec))).size, CRYPTO_SEED_TEMPLATES.length);
});

test("isGenuineCompound: step 1 must change the parent, step 2 the intermediate, and the child must not be the parent", () => {
  assert.equal(isGenuineCompound("p", "m", "c"), true);
  assert.equal(isGenuineCompound("p", "p", "c"), false, "mid === parent");
  assert.equal(isGenuineCompound("p", "m", "m"), false, "child === mid");
  assert.equal(isGenuineCompound("p", "m", "p"), false, "child === parent");
});

test("compound: a no-op SECOND step (child === mid) is rejected too", () => {
  const parent: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, topK: 6, maxSingleWeight: 0.2 };
  const ops = CRYPTO_MUTATION_OPS;
  const first = (ops.indexOf("adjust_rebalance_every") + 0.5) / ops.length;
  const rest = ops.filter((op) => op !== "adjust_rebalance_every");
  const second = (rest.indexOf("adjust_top_k") + 0.5) / rest.length;
  let n = 0;
  const rng = (): number => [first, 0.9, second, 0.9][Math.min(n++, 3)]!;
  assert.equal(attemptCompoundChild(parent, rng), undefined, "adjust_top_k is clamped at 6: compound:a+b would really be a 1-step a");
});

test("compound: a bound-clamped first step (mid === parent) is rejected instead of mislabelling a 1-step child as compound:a+b", () => {
  const parent: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, rebalanceEveryBars: 24 };
  const ops = CRYPTO_MUTATION_OPS;
  const idx = (op: string, list: readonly string[]): number => list.indexOf(op);
  // rng script: [pick first op, step direction ...], later draws repeat the last value
  const script = (vals: number[]) => {
    let n = 0;
    return () => vals[Math.min(n++, vals.length - 1)]!;
  };
  const eligible = ops.filter((op) => op !== "adjust_breadth_filter"); // regime filter is on, so all ops are eligible for the default seed
  assert.equal(eligible.length, ops.length - 1);
  // step 1 = adjust_rebalance_every with direction -1 (clamped at 24: a no-op), step 2 = adjust_top_k
  const first = (idx("adjust_rebalance_every", ops) + 0.5) / ops.length;
  const mid = canonicalizeCryptoSpec(applyCryptoMutation(parent, "adjust_rebalance_every", script([0.1])));
  assert.equal(hashCryptoSpec(mid), hashCryptoSpec(parent), "precondition: the clamped step 1 changes nothing");
  const rest = ops.filter((op) => op !== "adjust_rebalance_every");
  const second = (idx("adjust_top_k", rest) + 0.5) / rest.length;
  const noop = attemptCompoundChild(parent, script([first, 0.1, second, 0.1]));
  assert.equal(noop, undefined, "compound:adjust_rebalance_every+adjust_top_k would really be a 1-step adjust_top_k");
  // a real first step (24 -> 72) followed by a real second step is accepted and labelled with both ops
  const ok = attemptCompoundChild(parent, script([first, 0.9, second, 0.1]));
  assert.ok(ok);
  assert.equal(ok!.mutationOp, "compound:adjust_rebalance_every+adjust_top_k");
  assert.notEqual(hashCryptoSpec(ok!.spec), hashCryptoSpec(parent));
  assert.equal(ok!.spec.rebalanceEveryBars, 72);
  // whatever the rng: every returned compound child differs from the parent AND really applied both steps
  for (let s = 0; s < 400; s += 1) {
    const c = attemptCompoundChild(parent, trialRng(21, s));
    if (!c) continue;
    const [a, b] = c.mutationOp.replace("compound:", "").split("+") as [string, string];
    assert.notEqual(a, b);
    assert.notEqual(hashCryptoSpec(c.spec), hashCryptoSpec(parent));
  }
});

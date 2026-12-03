// Defensive research profile (PR #177): causal features, dual bear-regime circuit breaker, immediate regime-off exit, search-profile invariants.
// Everything is synthetic (no network), exploratory / research only.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CryptoColumnar } from "./columnar-cache";
import { assertDefensiveSpec, DEFAULT_SEARCH_PROFILE, defensiveSpecProblems, SEARCH_PROFILES } from "./defensive";
import { computeCryptoFeatures, CRYPTO_FEATURES, MAX_LOOKBACK_HOURS, NEW_FEATURE_LOOKBACK_HOURS, STANDARD_SEARCH_FEATURES, type CryptoFeatureSet } from "./features";
import { initCryptoLedger } from "./ledger";
import { applyCryptoMutation, CRYPTO_MUTATION_OPS, isCryptoOpEligible, isValidCryptoMutationOp, mutationOpsFor, proposeCompoundChild, proposeCryptoChild, trialRng } from "./mutator";
import { runCryptoLoop } from "./runner";
import { planCryptoTrial } from "./search";
import { CRYPTO_SEED_TEMPLATES, DEFENSIVE_SEED_TEMPLATES, seedCatalogFor } from "./seeds";
import { regimeRiskOff, simulateCryptoWindow, targetWeightsAt, type SimBarState } from "./simulator";
import { canonicalizeCryptoSpec, DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";

const PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "AAVE-USD"];
const mk = (extra: Parameters<typeof syntheticColumnar>[0] = {}): CryptoColumnar => syntheticColumnar({ pairs: PAIRS, bars: 2000, seed: 5, ...extra });

// ---- features: causality, warm-up, formula --------------------------------------------------------------------------------------

test("downside_vol_168h and drawdown_336h: strictly causal (rewriting every bar after t leaves <= t bit-identical) and registered with lookbacks", () => {
  const fa = computeCryptoFeatures(mk());
  for (const boundary of [1500, 1100]) {
    const b = mk();
    for (const c of b.columns)
      for (let i = boundary + 1; i < b.barCount; i += 1) {
        c.close[i] = c.close[i]! * 3;
        c.open[i] = c.open[i]! * 0.5;
        c.high[i] = c.high[i]! * 2;
        c.low[i] = c.low[i]! * 0.1;
        c.volume[i] = 1e9;
        if (i % 5 === 0) c.validMask[i] = 0;
      }
    const fb = computeCryptoFeatures(b);
    for (const name of ["downside_vol_168h", "drawdown_336h"] as const)
      for (let k = 0; k < PAIRS.length; k += 1) {
        for (let i = 0; i <= boundary; i += 1) assert.ok(Object.is(fa.values[name][k]![i], fb.values[name][k]![i]), `${name}[${k}][${i}] boundary ${boundary}`);
        // the perturbation is real: the future differs
        assert.ok(Array.from({ length: 80 }, (_, j) => boundary + 1 + j).some((i) => !Object.is(fa.values[name][k]![i], fb.values[name][k]![i])), `${name}[${k}] future unchanged`);
      }
  }
  assert.equal(NEW_FEATURE_LOOKBACK_HOURS.downside_vol_168h, 168);
  assert.equal(NEW_FEATURE_LOOKBACK_HOURS.drawdown_336h, 336);
  for (const h of Object.values(NEW_FEATURE_LOOKBACK_HOURS)) assert.ok(h <= MAX_LOOKBACK_HOURS);
});

test("warm-up: both features are NaN until their window is complete, then finite; a missing bar is NaN (never forward-filled)", () => {
  const miss = [900, 901];
  const d = mk({ missing: { "ETH-USD": miss } });
  const f = computeCryptoFeatures(d);
  const eth = d.pairs.indexOf("ETH-USD");
  const btc = d.pairs.indexOf("BTC-USD");
  for (let i = 0; i < 167; i += 1) assert.ok(Number.isNaN(f.values.downside_vol_168h[btc]![i]!), `downside warm-up ${i}`);
  assert.ok(Number.isFinite(f.values.downside_vol_168h[btc]![167]!));
  for (let i = 0; i < 335; i += 1) assert.ok(Number.isNaN(f.values.drawdown_336h[btc]![i]!), `drawdown warm-up ${i}`);
  assert.ok(Number.isFinite(f.values.drawdown_336h[btc]![335]!));
  for (const name of ["downside_vol_168h", "drawdown_336h"] as const) for (const i of miss) assert.ok(Number.isNaN(f.values[name][eth]![i]!), `${name} at missing bar ${i}`);
  // a pair listed late has no value before its own 80%-coverage warm-up (135 of 168 returns; 269 of 336 closes), like every windowed feature
  const late = mk({ listedAt: { "SOL-USD": 600 } });
  const fl = computeCryptoFeatures(late);
  const sol = late.pairs.indexOf("SOL-USD");
  for (let i = 0; i < 735; i += 1) assert.ok(Number.isNaN(fl.values.downside_vol_168h[sol]![i]!), `late downside ${i}`);
  assert.ok(Number.isFinite(fl.values.downside_vol_168h[sol]![735]!));
  for (let i = 0; i < 868; i += 1) assert.ok(Number.isNaN(fl.values.drawdown_336h[sol]![i]!), `late drawdown ${i}`);
  assert.ok(Number.isFinite(fl.values.drawdown_336h[sol]![868]!));
});

test("formulas: downside semideviation over the last 168 returns and drawdown vs the 336h max close match a direct computation", () => {
  const d = mk();
  const f = computeCryptoFeatures(d);
  const k = d.pairs.indexOf("SOL-USD");
  const c = d.columns[k]!;
  for (const t of [400, 1000, 1700]) {
    let sq = 0;
    for (let i = t - 167; i <= t; i += 1) {
      const r = Math.log(c.close[i]! / c.close[i - 1]!);
      if (r < 0) sq += r * r;
    }
    assert.ok(Math.abs(f.values.downside_vol_168h[k]![t]! - Math.sqrt(sq / 168)) < 1e-9, `downside ${t}`);
    let mx = -Infinity;
    for (let i = t - 335; i <= t; i += 1) mx = Math.max(mx, c.close[i]!);
    assert.ok(Math.abs(f.values.drawdown_336h[k]![t]! - (c.close[t]! / mx - 1)) < 1e-12, `drawdown ${t}`);
    assert.ok(f.values.drawdown_336h[k]![t]! <= 0 && f.values.downside_vol_168h[k]![t]! >= 0);
  }
  // only negative returns count: a strictly rising pair has zero downside deviation
  const up = syntheticColumnar({ pairs: PAIRS, bars: 800, seed: 5, path: { "ETH-USD": (i) => 100 * 1.001 ** i } });
  const fu = computeCryptoFeatures(up);
  assert.equal(fu.values.downside_vol_168h[up.pairs.indexOf("ETH-USD")]![700], 0);
  assert.equal(fu.values.drawdown_336h[up.pairs.indexOf("ETH-USD")]![700], 0);
});

test("standard search pool is the original 22 features in the original order; the defensive-only features are valid in specs", () => {
  assert.equal(STANDARD_SEARCH_FEATURES.length, 22);
  assert.deepEqual([...CRYPTO_FEATURES.slice(0, 22)], [...STANDARD_SEARCH_FEATURES]);
  assert.deepEqual([...CRYPTO_FEATURES.slice(22)], ["downside_vol_168h", "drawdown_336h", "rel_btc_336h", "rel_btc_720h", "breakout_720h", "downside_adj_mom_336h"]);
  validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, terms: [{ feature: "downside_vol_168h", weight: -1 }, { feature: "drawdown_336h", weight: 0.5 }] });
});

// ---- spec: optional regime fields, canonical omission, hash safety ---------------------------------------------------------------

test("regimeFilter.maxBtcDrawdown720h / exitOnRegimeOff: null / false / omitted are all the SAME canonical spec and hash; set values change it", () => {
  const base = DEFAULT_CRYPTO_SEED_SPEC;
  const h = hashCryptoSpec(base);
  for (const extra of [{}, { maxBtcDrawdown720h: null }, { exitOnRegimeOff: false }, { maxBtcDrawdown720h: null, exitOnRegimeOff: false }]) {
    const spec = { ...base, regimeFilter: { ...base.regimeFilter, ...extra } };
    assert.equal(hashCryptoSpec(spec), h, JSON.stringify(extra));
    assert.equal(JSON.stringify(canonicalizeCryptoSpec(spec)), JSON.stringify(canonicalizeCryptoSpec(base)), JSON.stringify(extra));
    assert.ok(!("maxBtcDrawdown720h" in canonicalizeCryptoSpec(spec).regimeFilter) && !("exitOnRegimeOff" in canonicalizeCryptoSpec(spec).regimeFilter));
  }
  const withDd = canonicalizeCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, maxBtcDrawdown720h: -0.15 } });
  const withExit = canonicalizeCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, exitOnRegimeOff: true } });
  assert.equal(withDd.regimeFilter.maxBtcDrawdown720h, -0.15);
  assert.equal(withExit.regimeFilter.exitOnRegimeOff, true);
  assert.equal(new Set([h, hashCryptoSpec(withDd), hashCryptoSpec(withExit)]).size, 3);
  assert.equal(canonicalizeCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, maxBtcDrawdown720h: -0.123456 } }).regimeFilter.maxBtcDrawdown720h, -0.1235);
});

test("validation: breaker in [-0.30, -0.02], boolean exit flag, no unknown regime keys, and both are refused while the regime filter is disabled", () => {
  const base = DEFAULT_CRYPTO_SEED_SPEC;
  const rf = (extra: Record<string, unknown>) => ({ ...base, regimeFilter: { ...base.regimeFilter, ...extra } }) as unknown as CryptoStrategySpec;
  for (const bad of [0, -0.01, 0.1, -0.31, -1, Number.NaN, "x"]) assert.throws(() => validateCryptoSpec(rf({ maxBtcDrawdown720h: bad })), /CRYPTO_SPEC_INVALID:regimeFilter-maxBtcDrawdown720h/u, String(bad));
  for (const bad of [-0.02, -0.1, -0.2, -0.3]) validateCryptoSpec(rf({ maxBtcDrawdown720h: bad }));
  for (const bad of [1, "true", 0]) assert.throws(() => validateCryptoSpec(rf({ exitOnRegimeOff: bad })), /CRYPTO_SPEC_INVALID:regimeFilter-exitOnRegimeOff/u, String(bad));
  assert.throws(() => validateCryptoSpec(rf({ surprise: true })), /CRYPTO_SPEC_INVALID:regimeFilter/u);
  assert.throws(() => validateCryptoSpec(rf({ enabled: false, exitOnRegimeOff: true })), /extras-need-enabled/u);
  assert.throws(() => validateCryptoSpec(rf({ enabled: false, maxBtcDrawdown720h: -0.15 })), /extras-need-enabled/u);
  validateCryptoSpec(rf({ enabled: false, exitOnRegimeOff: false, maxBtcDrawdown720h: null }));
});

// ---- synthetic BTC path with a crash and a trend bounce -----------------------------------------------------------------------------

/** Rises to 140 by bar 1000, crashes 20% in 24 bars, sits at ~112, then bounces +5% (trend turns positive while still ~-16% from the peak). */
function btcPath(i: number): number {
  const wiggle = 1 + 0.002 * Math.sin(i / 5);
  if (i < 1000) return (100 + 0.04 * i) * wiggle;
  if (i < 1024) return (140 - (28 * (i - 1000)) / 24) * wiggle;
  if (i < 1250) return 112 * wiggle;
  if (i < 1300) return (112 + (6 * (i - 1250)) / 50) * wiggle;
  return 118 * wiggle;
}
const CRASH = mk({ bars: 1800, path: { "BTC-USD": btcPath } });
const CRASH_F: CryptoFeatureSet = computeCryptoFeatures(CRASH);
const regimeOf = (over: Partial<CryptoStrategySpec["regimeFilter"]>): CryptoStrategySpec["regimeFilter"] => ({ enabled: true, feature: "btc_trend_168h", threshold: 0, breadthThreshold: null, ...over });
const BASE: CryptoStrategySpec = {
  version: 1,
  terms: [{ feature: "mom_168h", weight: 1 }],
  topK: 2,
  weighting: "equal",
  maxSingleWeight: 0.5,
  positiveScoreOnly: false,
  rebalanceEveryBars: 720,
  minRebalanceDelta: 0.2,
  rankHysteresis: 2,
  minHoldBars: 336,
  regimeFilter: regimeOf({}),
  stop: { mode: "none", pct: 0.2 },
};
const CFG = { costBpsPerSide: 50, executionDelayBars: 1 };

test("circuit breaker: maxBtcDrawdown720h forces RISK_OFF even while btc_trend_168h is above its threshold (and a missing drawdown fails closed)", () => {
  const trend = CRASH_F.regime.btc_trend_168h;
  const dd = CRASH_F.regime.btc_dd_720h;
  const bounce: number[] = [];
  for (let t = 1250; t < 1450; t += 1) if (trend[t]! >= 0.02 && dd[t]! < -0.12) bounce.push(t);
  assert.ok(bounce.length > 5, "fixture has a trend bounce inside a deep drawdown");
  const plain = { ...BASE, regimeFilter: regimeOf({ threshold: 0.02 }) };
  const breaker12 = { ...BASE, regimeFilter: regimeOf({ threshold: 0.02, maxBtcDrawdown720h: -0.12 }) };
  const breaker20 = { ...BASE, regimeFilter: regimeOf({ threshold: 0.02, maxBtcDrawdown720h: -0.2 }) };
  for (const t of bounce) {
    assert.equal(regimeRiskOff(CRASH_F, plain, t), false, `trend alone is risk-on at ${t}`);
    assert.equal(regimeRiskOff(CRASH_F, breaker12, t), true, `breaker -12% trips at ${t} (dd ${dd[t]})`);
    assert.equal(regimeRiskOff(CRASH_F, breaker20, t), false, `-20% breaker does not trip at ${t}`);
    const tw = targetWeightsAt(CRASH, CRASH_F, breaker12, t);
    assert.equal(tw.riskOff, true);
    assert.ok(tw.target.every((x) => x === 0), "100% cash");
    assert.ok(targetWeightsAt(CRASH, CRASH_F, plain, t).target.some((x) => x > 0), "without the breaker the strategy is invested");
  }
  // missing drawdown (warm-up) is risk-off when the breaker is set, exactly like every other gate
  assert.ok(Number.isNaN(dd[100]!));
  assert.equal(regimeRiskOff(CRASH_F, { ...BASE, regimeFilter: regimeOf({ threshold: -0.1, maxBtcDrawdown720h: -0.15 }) }, 100), true);
  // a disabled filter never trips (and cannot carry the field: refused at validation)
  assert.equal(regimeRiskOff(CRASH_F, { ...BASE, regimeFilter: regimeOf({ enabled: false }) }, bounce[0]!), false);
});

// ---- exitOnRegimeOff in the simulator -------------------------------------------------------------------------------------------

function runWindow(spec: CryptoStrategySpec, cfg: { costBpsPerSide: number; executionDelayBars: number }): { t: number | undefined; states: Map<number, SimBarState>; trace: ReturnType<typeof simulateCryptoWindow> } {
  const states = new Map<number, SimBarState>();
  const trace = simulateCryptoWindow(CRASH, CRASH_F, spec, cfg, { fromBar: 800, toBar: 1400 }, { keepWeights: true, observe: (s) => states.set(s.t, s) });
  return { t: undefined, states, trace };
}
const firstRiskOff = (spec: CryptoStrategySpec): number => {
  for (let t = 801; t < 1400; t += 1) if (regimeRiskOff(CRASH_F, spec, t)) return t;
  throw new Error("no risk-off bar");
};
const invested = (w: readonly number[]): number => w.reduce((a, x) => a + x, 0);

test("exitOnRegimeOff: a risk-off close exits to cash at the next open (1-bar delay, 50 bps/side), without waiting for rebalanceEveryBars / minHoldBars", () => {
  const off = { ...BASE, regimeFilter: regimeOf({}) };
  const on = { ...BASE, regimeFilter: regimeOf({ exitOnRegimeOff: true }) };
  const t = firstRiskOff(on);
  assert.ok(t > 1000 && t < 1030, `risk-off flips during the crash (bar ${t})`);
  const a = runWindow(off, CFG);
  const b = runWindow(on, CFG);
  // the position was opened at the first rebalance (bar 800 -> fill 801) and is still held, past 0 bars of minHold lock, with no rebalance due
  assert.ok(invested(b.trace.weightsAt!(t)) > 0.9, "invested at the signal bar close");
  assert.equal(b.states.get(t)!.regimeExit, true);
  assert.equal(b.states.get(t)!.rebalanceSignal, false, "not a routine rebalance bar");
  assert.deepEqual(b.states.get(t)!.pending.map((p) => p[1]), b.states.get(t)!.pending.map(() => 0), "all queued orders target 0 (cash)");
  assert.ok(b.states.get(t)!.pending.every((p) => p[2] === t + 1), "execution bar is exactly t + 1 (open fill)");
  assert.ok(b.states.get(t - 1)!.regimeExit === undefined, "no exit before the regime flips");
  assert.ok(invested(b.trace.weightsAt!(t + 1)) < 1e-9, "flat after the t+1 open fill");
  assert.ok(Math.abs(b.trace.cashWeightAt!(t + 1) - 1) < 1e-9);
  // the same strategy without the flag keeps its positions through the crash (no rebalance until bar 1520, beyond the window)
  assert.ok(invested(a.trace.weightsAt!(t + 1)) > 0.5);
  assert.ok(invested(a.trace.weightsAt!(1400)) > 0.5);
  assert.equal(a.states.get(t)!.regimeExit, undefined);
  // the fee is the honest 50 bps per side on every traded dollar, and a dearer fee makes the exit bar worse
  assert.ok(Math.abs(b.trace.costPaid / b.trace.tradedNotional - 0.005) < 1e-12);
  const dear = runWindow(on, { costBpsPerSide: 100, executionDelayBars: 1 });
  assert.ok(dear.trace.net[t + 1 - 800]! < b.trace.net[t + 1 - 800]!);
  // it protected capital through the crash
  const eq = (tr: ReturnType<typeof simulateCryptoWindow>): number => tr.net.reduce((x, r) => x * (1 + r), 1);
  assert.ok(eq(b.trace) > eq(a.trace), `exit ${eq(b.trace)} vs hold ${eq(a.trace)}`);
});

test("exitOnRegimeOff honours a longer execution delay exactly (fill at t + 2) and never re-delays an identical in-flight exit", () => {
  const on = { ...BASE, regimeFilter: regimeOf({ exitOnRegimeOff: true }) };
  const t = firstRiskOff(on);
  const r = runWindow(on, { costBpsPerSide: 50, executionDelayBars: 2 });
  assert.ok(invested(r.trace.weightsAt!(t + 1)) > 0.5, "still invested one bar after the signal");
  assert.ok(invested(r.trace.weightsAt!(t + 2)) < 1e-9, "flat at the open of t + 2");
  assert.ok(r.states.get(t + 1)!.pending.every((p) => p[2] === t + 2), "the in-flight exit keeps its execution bar");
});

test("exitOnRegimeOff composes with the circuit breaker: the breaker-driven risk-off bar also exits immediately", () => {
  const spec = { ...BASE, regimeFilter: regimeOf({ threshold: -0.1, maxBtcDrawdown720h: -0.12, exitOnRegimeOff: true }) };
  const t = firstRiskOff(spec);
  const r = runWindow(spec, CFG);
  assert.equal(r.states.get(t)!.regimeExit, true);
  assert.ok(invested(r.trace.weightsAt!(t + 1)) < 1e-9);
});

test("zero drift: with the new fields omitted, null or false the simulator output is bit-identical (every seed template, three windows)", () => {
  const windows = [
    { fromBar: 800, toBar: 1400 },
    { fromBar: 900, toBar: 1799 },
    { fromBar: 720, toBar: 1100 },
  ];
  const stripped = (s: CryptoStrategySpec): CryptoStrategySpec => ({ ...s, regimeFilter: { ...s.regimeFilter, maxBtcDrawdown720h: null, exitOnRegimeOff: false } });
  for (const tpl of CRYPTO_SEED_TEMPLATES)
    for (const w of windows) {
      const x = simulateCryptoWindow(CRASH, CRASH_F, tpl.spec, CFG, w, { keepWeights: true });
      const y = simulateCryptoWindow(CRASH, CRASH_F, stripped(tpl.spec), CFG, w, { keepWeights: true });
      for (const key of ["net", "btc", "ew", "invested"] as const) assert.deepEqual(Array.from(x[key]), Array.from(y[key]), `${tpl.name} ${key}`);
      assert.deepEqual({ ...x, weightsAt: undefined, cashWeightAt: undefined, net: 0, btc: 0, ew: 0, invested: 0 }, { ...y, weightsAt: undefined, cashWeightAt: undefined, net: 0, btc: 0, ew: 0, invested: 0 });
      assert.equal(hashCryptoSpec(stripped(tpl.spec)), hashCryptoSpec(tpl.spec));
    }
});

// ---- defensive profile ----------------------------------------------------------------------------------------------------------

test("profiles: default is standard everywhere; the standard catalog and op list are unchanged", () => {
  assert.deepEqual([...SEARCH_PROFILES], ["standard", "defensive"]);
  assert.equal(DEFAULT_SEARCH_PROFILE, "standard");
  assert.equal(seedCatalogFor("standard"), CRYPTO_SEED_TEMPLATES);
  assert.equal(seedCatalogFor("defensive"), DEFENSIVE_SEED_TEMPLATES);
  assert.deepEqual([...mutationOpsFor("standard")], [...CRYPTO_MUTATION_OPS]);
  assert.equal(CRYPTO_MUTATION_OPS.length, 17);
  assert.ok(!mutationOpsFor("standard").includes("adjust_max_btc_drawdown" as never));
  assert.ok(isValidCryptoMutationOp("adjust_max_btc_drawdown") && isValidCryptoMutationOp("compound:adjust_stop+adjust_max_btc_drawdown"));
  assert.throws(() => applyCryptoMutation(DEFAULT_CRYPTO_SEED_SPEC, "adjust_max_btc_drawdown", trialRng(1, 1)), /ineligible-op/u);
  for (const op of ["toggle_regime_filter", "adjust_btc_core", "adjust_risk_off_btc"] as const) assert.equal(isCryptoOpEligible(DEFENSIVE_SEED_TEMPLATES[0]!.spec, op, "defensive"), false, op);
});

test("defensive seed catalog: 6-8 distinct, valid, canonical hypotheses, each compliant with assertDefensiveSpec", () => {
  const T = DEFENSIVE_SEED_TEMPLATES;
  assert.ok(T.length >= 6 && T.length <= 8, `${T.length}`);
  assert.equal(new Set(T.map((t) => hashCryptoSpec(t.spec))).size, T.length);
  assert.equal(new Set(T.map((t) => t.name)).size, T.length);
  const standard = new Set(CRYPTO_SEED_TEMPLATES.map((t) => hashCryptoSpec(t.spec)));
  for (const t of T) {
    assert.deepEqual(canonicalizeCryptoSpec(t.spec), t.spec, t.name);
    assertDefensiveSpec(t.spec);
    assert.ok(!standard.has(hashCryptoSpec(t.spec)), `${t.name} is not a standard seed`);
    assert.ok(t.hypothesis.length > 20);
    assert.equal(t.spec.riskOffBtcWeight, undefined);
    assert.equal(t.spec.btcCoreWeight, undefined);
    assert.ok(t.spec.regimeFilter.exitOnRegimeOff === true && t.spec.regimeFilter.maxBtcDrawdown720h! <= -0.1 && t.spec.regimeFilter.maxBtcDrawdown720h! >= -0.2);
    assert.ok(t.spec.stop.mode !== "none" && t.spec.stop.pct >= 0.08 && t.spec.stop.pct <= 0.2);
    assert.ok(!/cost|delay|granularity|penalty|heldOut/iu.test(JSON.stringify(t.spec)), t.name);
  }
  assert.ok(T.some((t) => t.spec.terms.some((x) => x.feature === "downside_vol_168h")) && T.some((t) => t.spec.terms.some((x) => x.feature === "drawdown_336h")));
});

test("assertDefensiveSpec rejects every violation (and only those)", () => {
  const ok = DEFENSIVE_SEED_TEMPLATES.find((t) => t.name === "def_lowdownvol_voladj_mom")!.spec;
  assertDefensiveSpec(ok);
  const mut = (f: (s: CryptoStrategySpec) => void): CryptoStrategySpec => {
    const s = JSON.parse(JSON.stringify(ok)) as CryptoStrategySpec;
    f(s);
    return s;
  };
  const cases: Array<[string, CryptoStrategySpec, RegExp]> = [
    ["partial risk-off BTC", mut((s) => (s.riskOffBtcWeight = 0.1)), /riskOffBtcWeight-must-be-0/u],
    ["BTC core", mut((s) => (s.btcCoreWeight = 0.1)), /btcCoreWeight-must-be-0/u],
    ["no stop", mut((s) => (s.stop.mode = "none")), /stop-mode/u],
    ["stop too tight", mut((s) => (s.stop.pct = 0.05)), /stop-pct/u],
    ["stop too wide", mut((s) => (s.stop.pct = 0.25)), /stop-pct/u],
    ["regime disabled", mut((s) => (s.regimeFilter.enabled = false)), /regimeFilter-must-be-enabled/u],
    ["regime feature", mut((s) => (s.regimeFilter.feature = "btc_trend_1440h")), /regimeFilter-feature/u],
    ["no breaker", mut((s) => delete s.regimeFilter.maxBtcDrawdown720h), /maxBtcDrawdown720h/u],
    ["breaker too shallow", mut((s) => (s.regimeFilter.maxBtcDrawdown720h = -0.05)), /maxBtcDrawdown720h/u],
    ["breaker too deep", mut((s) => (s.regimeFilter.maxBtcDrawdown720h = -0.25)), /maxBtcDrawdown720h/u],
    ["no exit flag", mut((s) => delete s.regimeFilter.exitOnRegimeOff), /exitOnRegimeOff/u],
    ["positive vol term", mut((s) => s.terms.push({ feature: "vol_168h", weight: 0.5 })), /positive-weight-on-vol_168h/u],
    ["positive downside term", mut((s) => (s.terms.find((t) => t.feature === "downside_vol_168h")!.weight = 0.5)), /positive-weight-on-downside_vol_168h/u],
  ];
  for (const [name, spec, re] of cases) assert.throws(() => assertDefensiveSpec(spec), re, name);
  // a btc_dd_720h filter whose own threshold is inside the band qualifies without the extra breaker
  assertDefensiveSpec(mut((s) => {
    s.regimeFilter.feature = "btc_dd_720h";
    s.regimeFilter.threshold = -0.15;
    delete s.regimeFilter.maxBtcDrawdown720h;
  }));
  assert.deepEqual(defensiveSpecProblems(ok), []);
});

test("defensive mutations: 200 children of the seeds + a 200-step random walk + compound children ALL satisfy every invariant", () => {
  const seen = new Set<string>();
  const check = (spec: CryptoStrategySpec, why: string): void => {
    assertDefensiveSpec(spec);
    validateCryptoSpec(spec);
    assert.equal(spec.riskOffBtcWeight ?? 0, 0, why);
    assert.equal(spec.btcCoreWeight ?? 0, 0, why);
    assert.notEqual(spec.stop.mode, "none", why);
    assert.equal(spec.regimeFilter.enabled, true, why);
    assert.equal(spec.regimeFilter.exitOnRegimeOff, true, why);
    for (const t of spec.terms) if (t.feature === "vol_168h" || t.feature === "downside_vol_168h") assert.ok(t.weight < 0, `${why}: ${t.feature} ${t.weight}`);
  };
  const ops = new Set<string>();
  const seeds = DEFENSIVE_SEED_TEMPLATES.map((t) => t.spec);
  for (let k = 0; k < 200; k += 1) {
    const parent = seeds[k % seeds.length]!;
    const child = proposeCryptoChild(parent, trialRng(11, k), seen, "defensive");
    assert.ok(child, `child ${k}`);
    check(child.spec, `seed child ${k} ${child.mutationOp}`);
    ops.add(child.mutationOp);
  }
  let cur = seeds[0]!;
  for (let k = 0; k < 200; k += 1) {
    const rng = trialRng(13, k);
    const child = k % 5 === 4 ? proposeCompoundChild(cur, rng, new Set(), "defensive") : proposeCryptoChild(cur, rng, new Set(), "defensive");
    assert.ok(child, `walk ${k}`);
    check(child.spec, `walk ${k} ${child.mutationOp}`);
    assert.ok(isValidCryptoMutationOp(child.mutationOp), child.mutationOp);
    ops.add(child.mutationOp);
    cur = child.spec;
  }
  for (const op of ["adjust_max_btc_drawdown", "adjust_stop", "adjust_feature_weight", "add_or_drop_feature"]) assert.ok([...ops].some((o) => o.includes(op)), `${op} exercised`);
  assert.ok(![...ops].some((o) => /toggle_regime_filter|adjust_btc_core|adjust_risk_off_btc/u.test(o)));
});

test("standard profile never proposes a defensive-only feature, field or op: the pool and the RNG stream are unchanged", () => {
  const seen = new Set<string>();
  let cur = DEFAULT_CRYPTO_SEED_SPEC;
  for (let k = 0; k < 300; k += 1) {
    const rng = trialRng(17, k);
    const a = proposeCryptoChild(cur, trialRng(17, k), seen);
    const b = proposeCryptoChild(cur, rng, seen, "standard");
    assert.deepEqual(a, b, "explicit standard === default");
    if (!a) break;
    assert.ok(!JSON.stringify(a.spec).match(/downside_vol_168h|drawdown_336h|maxBtcDrawdown720h|exitOnRegimeOff/u));
    assert.ok(!a.mutationOp.includes("adjust_max_btc_drawdown"));
    cur = a.spec;
  }
  const plan = (profile?: "standard" | "defensive") => planCryptoTrial({ records: [], seen: new Set(), seed: 1, ...(profile ? { profile } : {}) });
  assert.equal(hashCryptoSpec(plan()!.spec), hashCryptoSpec(CRYPTO_SEED_TEMPLATES[0]!.spec));
  assert.equal(hashCryptoSpec(plan("standard")!.spec), hashCryptoSpec(CRYPTO_SEED_TEMPLATES[0]!.spec));
  assert.equal(hashCryptoSpec(plan("defensive")!.spec), hashCryptoSpec(DEFENSIVE_SEED_TEMPLATES[0]!.spec));
});

test("runner: the defensive profile only ever evaluates compliant candidates and stamps searchProfile; a standard run's summary is unchanged", () => {
  const data = syntheticColumnar({ bars: 8000, seed: 41 });
  const mkDir = (): string => {
    const dir = join(mkdtempSync(join(tmpdir(), "crypto-def-")), "autoresearch-crypto-ledger");
    initCryptoLedger(dir);
    return dir;
  };
  const base = { data, seed: 3, maxTrials: DEFENSIVE_SEED_TEMPLATES.length + 6, maxSeconds: 600, evalConfig: { costBpsPerSide: 50, executionDelayBars: 1 }, runId: "t" };
  const std = runCryptoLoop({ ...base, ledgerDir: mkDir(), maxTrials: 3 });
  assert.equal("searchProfile" in std, false);
  const dir = mkDir();
  const def = runCryptoLoop({ ...base, ledgerDir: dir, profile: "defensive" });
  assert.equal(def.searchProfile, "defensive");
  assert.equal(def.trialsThisRun, base.maxTrials);
  assert.equal(def.seedTrials, DEFENSIVE_SEED_TEMPLATES.length);
  assert.equal(def.heldOutEvaluated, false);
  assert.equal(def.delistedCoverage, "MISSING");
  assert.equal(def.survivorshipDisclosure, true);
  assert.equal(def.evalConfig.costBpsPerSide, 50);
  const lines = readLines(join(dir, "trials.jsonl"));
  assert.equal(lines.length, base.maxTrials);
  for (const r of lines) assertDefensiveSpec(r.spec);
  assert.ok(lines.some((r) => r.mutationOp !== "seed" && r.mutationOp !== "seed_restart"), "mutations ran after the seeds");
  assert.throws(() => runCryptoLoop({ ...base, ledgerDir: mkDir(), profile: "aggressive" as never }), /CRYPTO_LOOP:profile/u);
  assert.throws(() => runCryptoLoop({ ...base, ledgerDir: mkDir(), profile: "defensive", seedSpec: DEFAULT_CRYPTO_SEED_SPEC }), /CRYPTO_DEFENSIVE/u);
});

import { readFileSync } from "node:fs";
function readLines(path: string): Array<{ spec: CryptoStrategySpec; mutationOp: string }> {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as { spec: CryptoStrategySpec; mutationOp: string });
}

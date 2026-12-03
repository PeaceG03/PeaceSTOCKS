// PR #178: opt-in strictly causal anti-whipsaw controls (regimeExitBuffer, regimeCooldownBars, stopCooldownBars), the exit/riskOffBtcWeight refusal,
// pending-buy cancellation at delay >= 2, and the widened defensive profile. Synthetic data only; exploratory / research only.
import assert from "node:assert/strict";
import test from "node:test";
import type { CryptoColumnar } from "./columnar-cache";
import { assertDefensiveSpec } from "./defensive";
import { computeCryptoFeatures, type CryptoFeatureSet, type RegimeFeature } from "./features";
import { applyCryptoMutation, isCryptoOpEligible, isValidCryptoMutationOp, mutationOpsFor, proposeCompoundChild, proposeCryptoChild, trialRng } from "./mutator";
import { DEFENSIVE_SEED_TEMPLATES } from "./seeds";
import { regimeOffSeries, regimeRiskOff, simulateCryptoWindow, type SimBarState } from "./simulator";
import { canonicalizeCryptoSpec, DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";

const PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "AAVE-USD"];
const mk = (extra: Parameters<typeof syntheticColumnar>[0] = {}): CryptoColumnar => syntheticColumnar({ pairs: PAIRS, bars: 1800, seed: 5, ...extra });
const D = mk();
const F = computeCryptoFeatures(D);
const N = D.barCount;
const CFG = { costBpsPerSide: 50, executionDelayBars: 1 };
const invested = (w: readonly number[]): number => w.reduce((a, x) => a + x, 0);
const arr = (fn: (t: number) => number): Float64Array => Float64Array.from({ length: N }, (_, t) => fn(t));
const withRegime = (f: CryptoFeatureSet, patch: Partial<Record<RegimeFeature, Float64Array>>): CryptoFeatureSet => ({ ...f, regime: { ...f.regime, ...patch } });
const rf = (extra: Partial<CryptoStrategySpec["regimeFilter"]> = {}): CryptoStrategySpec["regimeFilter"] => ({ enabled: true, feature: "btc_trend_168h", threshold: 0.02, breadthThreshold: null, ...extra });
const BASE: CryptoStrategySpec = {
  version: 1,
  terms: [{ feature: "mom_168h", weight: 1 }],
  topK: 2,
  weighting: "equal",
  maxSingleWeight: 0.5,
  positiveScoreOnly: false,
  rebalanceEveryBars: 24,
  minRebalanceDelta: 0,
  rankHysteresis: 0,
  minHoldBars: 0,
  regimeFilter: rf(),
  stop: { mode: "none", pct: 0.2 },
};
const specOf = (over: Partial<CryptoStrategySpec>, regime: Partial<CryptoStrategySpec["regimeFilter"]> = {}): CryptoStrategySpec => ({ ...BASE, ...over, regimeFilter: rf(regime) });
const offAt = (f: CryptoFeatureSet, spec: CryptoStrategySpec, from: number, to: number): string => Array.from({ length: to - from + 1 }, (_, k) => (regimeRiskOff(f, spec, from + k) ? "0" : "1")).join("");

// ---- spec: zero drift, validation, refusals ----------------------------------------------------------------------------------

test("zero drift: regimeExitBuffer / regimeCooldownBars / stopCooldownBars omitted, 0 or null are the SAME canonical spec and hash; set values change it", () => {
  const base = DEFAULT_CRYPTO_SEED_SPEC;
  const h = hashCryptoSpec(base);
  for (const [regime, top] of [
    [{ regimeExitBuffer: 0 }, {}],
    [{ regimeCooldownBars: 0 }, {}],
    [{ regimeExitBuffer: null, regimeCooldownBars: null }, {}],
    [{}, { stopCooldownBars: 0 }],
    [{ regimeExitBuffer: 0, regimeCooldownBars: 0, maxBtcDrawdown720h: null, exitOnRegimeOff: false }, { stopCooldownBars: 0 }],
  ] as Array<[Partial<CryptoStrategySpec["regimeFilter"]>, Partial<CryptoStrategySpec>]>) {
    const spec = { ...base, ...top, regimeFilter: { ...base.regimeFilter, ...regime } };
    assert.equal(hashCryptoSpec(spec), h, JSON.stringify([regime, top]));
    assert.equal(JSON.stringify(canonicalizeCryptoSpec(spec)), JSON.stringify(canonicalizeCryptoSpec(base)));
  }
  const a = canonicalizeCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, regimeExitBuffer: 0.02 } });
  const b = canonicalizeCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, regimeCooldownBars: 48 } });
  const c = canonicalizeCryptoSpec({ ...base, stopCooldownBars: 72 });
  assert.equal(a.regimeFilter.regimeExitBuffer, 0.02);
  assert.equal(b.regimeFilter.regimeCooldownBars, 48);
  assert.equal(c.stopCooldownBars, 72);
  assert.equal(new Set([h, hashCryptoSpec(a), hashCryptoSpec(b), hashCryptoSpec(c)]).size, 4);
  assert.equal(canonicalizeCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, regimeExitBuffer: 0.023456 } }).regimeFilter.regimeExitBuffer, 0.0235);
});

test("validation: buffer in [0, 0.1], integer cooldowns in [0, 720], inert-without-gate / inert-without-stop are refused", () => {
  const base = DEFAULT_CRYPTO_SEED_SPEC;
  const withR = (extra: Record<string, unknown>) => ({ ...base, regimeFilter: { ...base.regimeFilter, ...extra } }) as unknown as CryptoStrategySpec;
  for (const bad of [-0.01, 0.11, Number.NaN, "x"]) assert.throws(() => validateCryptoSpec(withR({ regimeExitBuffer: bad })), /regimeFilter-regimeExitBuffer/u, String(bad));
  for (const bad of [-1, 1.5, 721, "24"]) assert.throws(() => validateCryptoSpec(withR({ regimeCooldownBars: bad })), /regimeFilter-regimeCooldownBars/u, String(bad));
  for (const bad of [-1, 1.5, 721, "24"]) assert.throws(() => validateCryptoSpec({ ...base, stopCooldownBars: bad } as unknown as CryptoStrategySpec), /CRYPTO_SPEC_INVALID:stopCooldownBars/u, String(bad));
  for (const ok of [0, 0.02, 0.1]) validateCryptoSpec(withR({ regimeExitBuffer: ok }));
  for (const ok of [0, 24, 720]) validateCryptoSpec(withR({ regimeCooldownBars: ok }));
  assert.throws(() => validateCryptoSpec(withR({ enabled: false, regimeExitBuffer: 0.02 })), /extras-need-enabled/u);
  assert.throws(() => validateCryptoSpec(withR({ enabled: false, regimeCooldownBars: 24 })), /extras-need-enabled/u);
  validateCryptoSpec(withR({ enabled: false, regimeExitBuffer: 0, regimeCooldownBars: 0 }));
  assert.throws(() => validateCryptoSpec({ ...base, stop: { mode: "none", pct: 0.2 }, stopCooldownBars: 24 }), /stopCooldownBars-needs-stop/u);
  validateCryptoSpec({ ...base, stopCooldownBars: 24 });
});

test("exitOnRegimeOff: true together with riskOffBtcWeight > 0 is refused with a clear error; each alone is fine; frozen candidates unaffected", () => {
  const base = DEFAULT_CRYPTO_SEED_SPEC;
  const both = { ...base, riskOffBtcWeight: 0.2, regimeFilter: { ...base.regimeFilter, exitOnRegimeOff: true } };
  assert.throws(() => validateCryptoSpec(both), /CRYPTO_SPEC_INVALID:exitOnRegimeOff-incompatible-with-riskOffBtcWeight.*churn/u);
  assert.throws(() => canonicalizeCryptoSpec(both), /exitOnRegimeOff-incompatible-with-riskOffBtcWeight/u);
  assert.throws(() => simulateCryptoWindow(D, F, both, CFG, { fromBar: 800, toBar: 900 }), /exitOnRegimeOff-incompatible/u);
  validateCryptoSpec({ ...base, riskOffBtcWeight: 0.2 });
  validateCryptoSpec({ ...base, riskOffBtcWeight: 0, regimeFilter: { ...base.regimeFilter, exitOnRegimeOff: true } });
  validateCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, exitOnRegimeOff: false }, riskOffBtcWeight: 0.2 });
});

// ---- regimeExitBuffer: Schmitt trigger -----------------------------------------------------------------------------------------

test("regimeExitBuffer: risk-OFF is instant, risk-ON needs threshold + buffer after a risk-off bar, then ON persists above the plain threshold", () => {
  // trend: 0.10 ON | 100: 0.01 (< 0.02 -> OFF) | 101-109: 0.03 (above threshold, below 0.02 + 0.03) | 110: 0.06 | 111: 0.03 | 112: 0.019 | 113: 0.06
  const trend = arr((t) => (t < 100 ? 0.1 : t === 100 ? 0.01 : t <= 109 ? 0.03 : t === 110 ? 0.06 : t === 111 ? 0.03 : t === 112 ? 0.019 : 0.06));
  const f = withRegime(F, { btc_trend_168h: trend });
  const buf = specOf({}, { regimeExitBuffer: 0.03 });
  const plain = specOf({});
  // plain (main) behaviour: memoryless
  const expectPlain = Array.from({ length: 17 }, (_, k) => (trend[98 + k]! >= 0.02 ? "1" : "0")).join("");
  assert.equal(offAt(f, plain, 98, 114), expectPlain);
  // buffered: 98,99 ON | 100 OFF (instant) | 101..109 still OFF (0.03 < 0.05) | 110 ON | 111 ON (0.03 >= threshold) | 112 OFF (instant) | 113 ON (0.06)
  assert.equal(offAt(f, buf, 98, 114), "11" + "0" + "000000000" + "1" + "1" + "0" + "1" + "1");
  // the hair trigger is NOT delayed by the buffer: the flip bar is the same as the plain one
  assert.equal(regimeRiskOff(f, buf, 100), true);
  assert.equal(regimeRiskOff(f, buf, 99), false);
  // buffer 0 / omitted / null is exactly the plain gate (bit-identical decision on every bar)
  for (const zero of [{ regimeExitBuffer: 0 }, { regimeExitBuffer: null }, {}]) for (let t = 0; t < N; t += 1) assert.equal(regimeRiskOff(f, specOf({}, zero), t), regimeRiskOff(f, plain, t));
});

test("regimeExitBuffer with the drawdown breaker: re-entry needs btc_dd_720h >= maxBtcDrawdown720h + buffer; the breaker still trips instantly", () => {
  const trend = arr(() => 0.1);
  // dd: -0.05 | 50: -0.11 (< -0.10 breaker) | 51..59: -0.09 (above -0.10, below -0.10 + 0.03) | 60: -0.06 | 61: -0.09 | 62: -0.101
  const dd = arr((t) => (t < 50 ? -0.05 : t === 50 ? -0.11 : t <= 59 ? -0.09 : t === 60 ? -0.06 : t === 61 ? -0.09 : t === 62 ? -0.101 : -0.05));
  const f = withRegime(F, { btc_trend_168h: trend, btc_dd_720h: dd });
  const buf = specOf({}, { maxBtcDrawdown720h: -0.1, regimeExitBuffer: 0.03 });
  const nobuf = specOf({}, { maxBtcDrawdown720h: -0.1 });
  assert.equal(offAt(f, nobuf, 49, 64), "1" + "0" + "111111111" + "1" + "1" + "0" + "11");
  assert.equal(offAt(f, buf, 49, 64), "1" + "0" + "000000000" + "1" + "1" + "0" + "11");
  // the buffer also lifts the INDICATOR re-entry level independently: trend must clear threshold + buffer even when dd is fine
  const trend2 = arr((t) => (t === 70 ? 0.01 : t > 70 && t < 75 ? 0.03 : 0.1));
  const f2 = withRegime(F, { btc_trend_168h: trend2, btc_dd_720h: arr(() => -0.05) });
  assert.equal(offAt(f2, specOf({}, { maxBtcDrawdown720h: -0.1, regimeExitBuffer: 0.03 }), 69, 76), "1" + "0" + "0000" + "1" + "1");
});

test("regime memory is strictly causal: rewriting every indicator after bar t leaves the series at <= t bit-identical", () => {
  const spec = specOf({}, { regimeExitBuffer: 0.03, regimeCooldownBars: 20, maxBtcDrawdown720h: -0.1 });
  const trendOf = (cut: number, salt: number): Float64Array => arr((t) => (t <= cut ? 0.1 * Math.sin(t / 7) : 0.5 * Math.cos(t / (3 + salt))));
  const ddOf = (cut: number, salt: number): Float64Array => arr((t) => (t <= cut ? -0.12 * Math.abs(Math.sin(t / 11)) : -0.5 * Math.abs(Math.cos(t / (5 + salt)))));
  for (const cut of [200, 777, 1200]) {
    const a = regimeOffSeries(withRegime(F, { btc_trend_168h: trendOf(cut, 0), btc_dd_720h: ddOf(cut, 0) }), spec.regimeFilter);
    const b = regimeOffSeries(withRegime(F, { btc_trend_168h: trendOf(cut, 4), btc_dd_720h: ddOf(cut, 9) }), spec.regimeFilter);
    assert.deepEqual(Array.from(a.slice(0, cut + 1)), Array.from(b.slice(0, cut + 1)), `prefix <= ${cut}`);
    assert.ok(Array.from(a.slice(cut + 1)).some((x, i) => x !== b[cut + 1 + i]), "the rewrite really changes the future (not vacuous)");
    // the series exercises both states before the cut (not a constant)
    assert.ok(new Set(Array.from(a.slice(0, cut + 1))).size === 2);
  }
});

// ---- regimeCooldownBars --------------------------------------------------------------------------------------------------------

test("regimeCooldownBars: after an ON->OFF flip at t the regime stays OFF for bars t .. t + N - 1; re-flips inside the cooldown do not extend it", () => {
  // ON, 100: OFF-trigger, 101..: ON again (indicator fine) -> blocked by the 5-bar cooldown until bar 105
  const trend = arr((t) => (t === 100 || t === 103 ? 0.01 : 0.1));
  const f = withRegime(F, { btc_trend_168h: trend });
  const cd = specOf({}, { regimeCooldownBars: 5 });
  assert.equal(offAt(f, cd, 98, 108), "11" + "00000" + "1111".slice(0, 4));
  assert.equal(offAt(f, specOf({}), 98, 108), "11" + "0" + "11" + "0" + "11111".slice(0, 6));
  // N = 1 only covers the flip bar itself: identical to no cooldown
  for (let t = 0; t < N; t += 1) assert.equal(regimeRiskOff(f, specOf({}, { regimeCooldownBars: 1 }), t), regimeRiskOff(f, specOf({}), t));
  // 0 / omitted / null: bit-identical to main
  for (const zero of [{ regimeCooldownBars: 0 }, { regimeCooldownBars: null }]) for (let t = 0; t < N; t += 1) assert.equal(regimeRiskOff(f, specOf({}, zero), t), regimeRiskOff(f, specOf({}), t));
  // a NaN indicator is a risk-off flip like any other
  const nan = withRegime(F, { btc_trend_168h: arr((t) => (t === 100 ? Number.NaN : 0.1)) });
  assert.equal(offAt(nan, cd, 99, 106), "1" + "00000" + "11");
  // the cooldown is NOT charged at the start of the grid (state starts OFF during warm-up, no flip happened)
  const early = withRegime(F, { btc_trend_168h: arr((t) => (t < 30 ? Number.NaN : 0.1)) });
  assert.equal(regimeRiskOff(early, cd, 29), true);
  assert.equal(regimeRiskOff(early, cd, 30), false);
});

test("regimeCooldownBars combines with the buffer: both must be satisfied before risk-on", () => {
  const trend = arr((t) => (t < 100 ? 0.1 : t === 100 ? 0.01 : t < 108 ? 0.03 : 0.06));
  const f = withRegime(F, { btc_trend_168h: trend });
  // cooldown 3 ends at 103, but 0.03 < 0.02 + 0.03 until bar 108
  assert.equal(offAt(f, specOf({}, { regimeCooldownBars: 3, regimeExitBuffer: 0.03 }), 99, 110), "1" + "00000000" + "111");
  // the buffer is already satisfied at 108; a 10-bar cooldown (bars 100..109) outlasts it
  assert.equal(offAt(f, specOf({}, { regimeCooldownBars: 10, regimeExitBuffer: 0.03 }), 108, 111), "0011");
  // cooldown alone (no buffer): 0.03 >= 0.02, so only the cooldown holds
  assert.equal(offAt(f, specOf({}, { regimeCooldownBars: 4 }), 99, 106), "1" + "0000" + "111");
});

// ---- simulator integration -----------------------------------------------------------------------------------------------------

function run(spec: CryptoStrategySpec, f: CryptoFeatureSet, cfg = CFG, w = { fromBar: 800, toBar: 1300 }): { trace: ReturnType<typeof simulateCryptoWindow>; states: Map<number, SimBarState> } {
  const states = new Map<number, SimBarState>();
  const trace = simulateCryptoWindow(D, f, spec, cfg, w, { keepWeights: true, observe: (s) => states.set(s.t, s) });
  return { trace, states };
}

test("regimeCooldownBars in the simulator: after a one-bar risk-off flip the book stays in cash for the cooldown, then re-enters at the next signal", () => {
  const f = withRegime(F, { btc_trend_168h: arr((t) => (t === 900 ? 0.01 : 0.1)) });
  const without = run(specOf({}, { exitOnRegimeOff: true }), f);
  const cd = run(specOf({}, { exitOnRegimeOff: true, regimeCooldownBars: 100 }), f);
  assert.equal(without.states.get(900)!.regimeExit, true);
  assert.ok(invested(without.trace.weightsAt!(900)) > 0.9);
  assert.ok(invested(without.trace.weightsAt!(901)) < 1e-9, "flat at the t + 1 open");
  assert.ok(invested(without.trace.weightsAt!(925)) > 0.9, "no cooldown: back in at the next signal (920)");
  for (let b = 901; b <= 1016; b += 1) assert.ok(invested(cd.trace.weightsAt!(b)) < 1e-9, `cooldown: still in cash at ${b}`);
  assert.ok(invested(cd.trace.weightsAt!(1018)) > 0.9, "re-entered at the first signal after the cooldown (1016 -> fill 1017)");
  assert.ok(cd.trace.tradedNotional < without.trace.tradedNotional, "the cooldown skips the early re-entry, so it trades (and pays) less");
});

test("regimeExitBuffer in the simulator: risk-off is instant, re-entry waits for the buffered level", () => {
  const f = withRegime(F, { btc_trend_168h: arr((t) => (t < 900 ? 0.1 : t === 900 ? 0.01 : t < 940 ? 0.03 : 0.06)) });
  const plain = run(specOf({}, { exitOnRegimeOff: true }), f);
  const buf = run(specOf({}, { exitOnRegimeOff: true, regimeExitBuffer: 0.03 }), f);
  assert.ok(invested(buf.trace.weightsAt!(901)) < 1e-9, "the hair-trigger exit is not delayed");
  assert.ok(invested(plain.trace.weightsAt!(925)) > 0.9, "plain gate re-enters at 920");
  for (let b = 901; b <= 944; b += 1) assert.ok(invested(buf.trace.weightsAt!(b)) < 1e-9, `buffer: cash at ${b}`);
  assert.ok(invested(buf.trace.weightsAt!(946)) > 0.9, "buffered level reached at 940, first signal 944");
});

// ---- stopCooldownBars ----------------------------------------------------------------------------------------------------------

const wiggle = (i: number, amp = 0.001): number => 1 + amp * Math.sin(i / 7);
const STOPPY = mk({
  path: {
    "BTC-USD": (i) => 100 * 1.0001 ** i * wiggle(i),
    "ETH-USD": (i) => 100 * 1.0006 ** i * wiggle(i + 3),
    "SOL-USD": (i) => 100 * 1.0015 ** i * wiggle(i + 5) * (i >= 1000 ? 0.85 : 1),
    "AAVE-USD": (i) => 100 * 1.0003 ** i * wiggle(i + 9),
  },
});
const STOPPY_F = computeCryptoFeatures(STOPPY);
const sol = STOPPY.pairs.indexOf("SOL-USD");
const eth = STOPPY.pairs.indexOf("ETH-USD");
const STOP_SPEC = (cooldown: number): CryptoStrategySpec => ({ ...BASE, regimeFilter: rf({ enabled: false, threshold: 0 }), stop: { mode: "trailing", pct: 0.1 }, ...(cooldown ? { stopCooldownBars: cooldown } : {}) });

test("stopCooldownBars: the stopped pair is not re-bought for the cooldown, other pairs are, and 0 / omitted re-buys at the next signal", () => {
  const runStop = (cooldown: number) => {
    const states = new Map<number, SimBarState>();
    const trace = simulateCryptoWindow(STOPPY, STOPPY_F, STOP_SPEC(cooldown), CFG, { fromBar: 800, toBar: 1300 }, { keepWeights: true, observe: (s) => states.set(s.t, s) });
    return { trace, states };
  };
  const none = runStop(0);
  const cd = runStop(96);
  const stopBar = [...none.states.values()].find((s) => s.stopPending.includes(sol))!.t;
  assert.equal(stopBar, 1000, "the 15% drop trips the 10% trailing stop on SOL");
  assert.equal([...cd.states.values()].find((s) => s.stopPending.includes(sol))!.t, stopBar, "identical until the stop");
  for (let b = 800; b <= stopBar; b += 1) assert.equal(cd.trace.net[b - 800], none.trace.net[b - 800], `identical before the stop (${b})`);
  // no cooldown: SOL (still a top-2 name) is bought again at the very next signal (1008 -> fill 1009)
  assert.ok(none.trace.weightsAt!(stopBar + 1)[sol]! === 0);
  assert.ok(Array.from({ length: 30 }, (_, k) => none.trace.weightsAt!(stopBar + 1 + k)[sol]!).some((w) => w > 0.2), "re-bought quickly without a cooldown");
  // cooldown 96: blocked on signals stopBar .. stopBar + 95 -> flat in SOL through stopBar + 96, others stay invested
  for (let b = stopBar + 1; b <= stopBar + 96; b += 1) assert.equal(cd.trace.weightsAt!(b)[sol], 0, `SOL blocked at ${b}`);
  for (const b of [stopBar + 30, stopBar + 60, stopBar + 90]) assert.ok(invested(cd.trace.weightsAt!(b)) > 0.9 && cd.trace.weightsAt!(b)[eth]! > 0.4, `other pairs still traded at ${b}`);
  assert.ok(Array.from({ length: 60 }, (_, k) => cd.trace.weightsAt!(stopBar + 97 + k)[sol]!).some((w) => w > 0.2), "allowed again once the cooldown has expired");
  assert.deepEqual(cd.states.get(stopBar)!.stopCooldown, [sol]);
  assert.deepEqual(cd.states.get(stopBar + 96)!.stopCooldown, []);
  assert.equal(none.states.get(stopBar)!.stopCooldown, undefined, "no new observer field when the control is off");
  // zero drift: omitted === explicit 0 === the original simulator output
  const zero = simulateCryptoWindow(STOPPY, STOPPY_F, { ...STOP_SPEC(0), stopCooldownBars: 0 }, CFG, { fromBar: 800, toBar: 1300 });
  assert.deepEqual(Array.from(zero.net), Array.from(none.trace.net));
});

// ---- follow-up: cancel in-flight pending buys when an all-cash book turns risk-off at delay >= 2 -------------------------------

test("exitOnRegimeOff cancels a pending buy when an all-cash book turns risk-off at executionDelayBars = 2 (and leaves delay 1 alone)", () => {
  // signal bar 800: regime ON -> buys queued for open(802); regime flips OFF at bar 801 while the book is still all cash
  const f = withRegime(F, { btc_trend_168h: arr((t) => (t <= 800 ? 0.1 : 0.01)) });
  const exit = specOf({ rebalanceEveryBars: 168 }, { exitOnRegimeOff: true });
  const noExit = specOf({ rebalanceEveryBars: 168 });
  const cfg2 = { costBpsPerSide: 50, executionDelayBars: 2 };
  const a = run(exit, f, cfg2, { fromBar: 800, toBar: 1100 });
  const b = run(noExit, f, cfg2, { fromBar: 800, toBar: 1100 });
  assert.ok(a.states.get(800)!.pending.length > 0 && a.states.get(800)!.pending.every((p) => p[2] === 802 && p[1] > 0), "buys are queued for t + 2");
  assert.deepEqual(a.states.get(801)!.pending, [], "the stale buys are cancelled on the risk-off bar");
  for (let t = 800; t <= 1100; t += 1) assert.equal(invested(a.trace.weightsAt!(t)), 0, `never invested at ${t}`);
  assert.equal(a.trace.trades, 0);
  assert.equal(a.trace.costPaid, 0);
  // control: without the flag (main behaviour) the stale buys fill into the risk-off regime
  assert.ok(b.states.get(801)!.pending.length > 0);
  assert.ok(invested(b.trace.weightsAt!(802)) > 0.9);
  // delay 1: the buy has already filled at open(801) before the risk-off bar closes, so the ordinary exit applies at 802 (behaviour unchanged)
  const c = run(exit, f, CFG, { fromBar: 800, toBar: 1100 });
  assert.ok(invested(c.trace.weightsAt!(801)) > 0.9);
  assert.ok(invested(c.trace.weightsAt!(802)) < 1e-9);
  assert.equal(c.states.get(801)!.regimeExit, true);
});

// ---- zero drift of the simulator ---------------------------------------------------------------------------------------------

test("zero drift: new fields omitted / 0 / null give bit-identical simulator output for every defensive-free seed shape", () => {
  const variants = (s: CryptoStrategySpec): CryptoStrategySpec[] => [
    s,
    { ...s, stopCooldownBars: 0, regimeFilter: { ...s.regimeFilter, regimeExitBuffer: 0, regimeCooldownBars: 0 } },
    { ...s, regimeFilter: { ...s.regimeFilter, regimeExitBuffer: null, regimeCooldownBars: null } },
  ];
  const specs: CryptoStrategySpec[] = [DEFAULT_CRYPTO_SEED_SPEC, specOf({ stop: { mode: "trailing", pct: 0.1 } }, { maxBtcDrawdown720h: -0.12, exitOnRegimeOff: true }), BASE];
  for (const s of specs)
    for (const w of [{ fromBar: 800, toBar: 1500 }, { fromBar: 760, toBar: 1799 }]) {
      const [x, ...rest] = variants(s).map((v) => simulateCryptoWindow(D, F, v, CFG, w, { keepWeights: true }));
      for (const y of rest) {
        for (const key of ["net", "btc", "ew", "invested"] as const) assert.deepEqual(Array.from(x![key]), Array.from(y[key]), key);
        assert.deepEqual([x!.trades, x!.rebalances, x!.skippedRebalances, x!.stopExits, x!.tradedNotional, x!.costPaid], [y.trades, y.rebalances, y.skippedRebalances, y.stopExits, y.tradedNotional, y.costPaid]);
      }
    }
});

// ---- defensive profile: widened grids, new ops, invariants --------------------------------------------------------------------

test("defensive seeds: 8 clean seeds, several with hysteresis + cooldowns + 240h/336h cadence + 12-18% stops", () => {
  const T = DEFENSIVE_SEED_TEMPLATES;
  assert.equal(T.length, 8);
  for (const t of T) assertDefensiveSpec(t.spec);
  const n = (p: (s: CryptoStrategySpec) => boolean): number => T.filter((t) => p(t.spec)).length;
  assert.ok(n((s) => (s.regimeFilter.regimeExitBuffer ?? 0) > 0) >= 4, "hysteresis seeds");
  assert.ok(n((s) => (s.regimeFilter.regimeCooldownBars ?? 0) > 0) >= 5, "regime cooldown seeds");
  assert.ok(n((s) => (s.stopCooldownBars ?? 0) > 0) >= 4, "stop cooldown seeds");
  assert.ok(n((s) => s.rebalanceEveryBars >= 240) >= 5, "slow cadence seeds");
  assert.ok(n((s) => s.stop.pct >= 0.12 && s.stop.pct <= 0.18) >= 6, "12-18% stops");
  assert.ok(n((s) => (s.regimeFilter.regimeExitBuffer ?? 0) > 0 && (s.regimeFilter.regimeCooldownBars ?? 0) > 0 && (s.stopCooldownBars ?? 0) > 0 && s.rebalanceEveryBars >= 240 && s.stop.pct >= 0.12 && s.stop.pct <= 0.18) >= 3, "the full anti-whipsaw combination");
  for (const t of T) assert.ok(t.spec.stop.mode !== "none" && t.spec.regimeFilter.exitOnRegimeOff === true && (t.spec.riskOffBtcWeight ?? 0) === 0);
});

test("defensive ops: the three whipsaw ops exist only in the defensive profile and stay on their grids", () => {
  const NEW = ["adjust_regime_exit_buffer", "adjust_regime_cooldown", "adjust_stop_cooldown"] as const;
  for (const op of NEW) {
    assert.ok(mutationOpsFor("defensive").includes(op), op);
    assert.ok(!mutationOpsFor("standard").includes(op), op);
    assert.ok(isValidCryptoMutationOp(op) && isValidCryptoMutationOp(`compound:adjust_stop+${op}`));
    assert.equal(isCryptoOpEligible(DEFENSIVE_SEED_TEMPLATES[0]!.spec, op, "defensive"), true);
    assert.equal(isCryptoOpEligible(DEFENSIVE_SEED_TEMPLATES[0]!.spec, op, "standard"), false);
    assert.throws(() => applyCryptoMutation(DEFAULT_CRYPTO_SEED_SPEC, op, trialRng(1, 1)), /ineligible-op/u);
  }
  assert.equal(isCryptoOpEligible(DEFAULT_CRYPTO_SEED_SPEC, "adjust_stop_cooldown", "defensive"), true);
  assert.equal(isCryptoOpEligible({ ...DEFAULT_CRYPTO_SEED_SPEC, stop: { mode: "none", pct: 0.2 } }, "adjust_stop_cooldown", "defensive"), false);
});

test("defensive random mutations: 600 children + a 400-step walk (incl. compounds) - zero invariant violations, every value on its defensive grid", () => {
  const STOPS = [0.08, 0.1, 0.12, 0.15, 0.18, 0.2];
  const CAD = [168, 240, 336];
  const HOLD = [72, 120, 168, 240];
  const DELTA = [0.1, 0.15, 0.2, 0.25];
  const BUF = [0, 0.02, 0.04, 0.06];
  const CD = [0, 24, 48, 72, 120, 168];
  const near = (x: number, grid: number[]): boolean => grid.some((g) => Math.abs(g - x) < 1e-9);
  const seenOps = new Set<string>();
  const check = (s: CryptoStrategySpec, why: string): void => {
    assertDefensiveSpec(s);
    validateCryptoSpec(s);
    assert.equal(s.riskOffBtcWeight ?? 0, 0, why);
    assert.equal(s.btcCoreWeight ?? 0, 0, why);
    assert.notEqual(s.stop.mode, "none", why);
    assert.equal(s.regimeFilter.enabled, true, why);
    assert.equal(s.regimeFilter.exitOnRegimeOff, true, why);
    for (const t of s.terms) if (t.feature === "vol_168h" || t.feature === "downside_vol_168h") assert.ok(t.weight < 0, `${why}: ${t.feature}`);
    // grids (seeds and every descendant stay on them; none of these can be moved off-grid by a defensive op)
    assert.ok(near(s.stop.pct, STOPS), `${why}: stop ${s.stop.pct}`);
    assert.ok(CAD.includes(s.rebalanceEveryBars), `${why}: cadence ${s.rebalanceEveryBars}`);
    assert.ok(HOLD.includes(s.minHoldBars), `${why}: minHold ${s.minHoldBars}`);
    assert.ok(near(s.minRebalanceDelta, DELTA), `${why}: delta ${s.minRebalanceDelta}`);
    assert.ok(near(s.regimeFilter.regimeExitBuffer ?? 0, BUF), `${why}: buffer`);
    assert.ok(CD.includes(s.regimeFilter.regimeCooldownBars ?? 0), `${why}: regime cooldown`);
    assert.ok(CD.includes(s.stopCooldownBars ?? 0), `${why}: stop cooldown`);
  };
  const seeds = DEFENSIVE_SEED_TEMPLATES.map((t) => t.spec);
  for (let k = 0; k < 600; k += 1) {
    const child = proposeCryptoChild(seeds[k % seeds.length]!, trialRng(21, k), new Set(), "defensive");
    assert.ok(child, `child ${k}`);
    check(child.spec, `child ${k} ${child.mutationOp}`);
    seenOps.add(child.mutationOp);
  }
  let cur = seeds[3]!;
  for (let k = 0; k < 400; k += 1) {
    const rng = trialRng(23, k);
    const c = k % 4 === 3 ? proposeCompoundChild(cur, rng, new Set(), "defensive") : proposeCryptoChild(cur, rng, new Set(), "defensive");
    assert.ok(c, `walk ${k}`);
    check(c.spec, `walk ${k} ${c.mutationOp}`);
    seenOps.add(c.mutationOp);
    cur = c.spec;
  }
  for (const op of ["adjust_regime_exit_buffer", "adjust_regime_cooldown", "adjust_stop_cooldown", "adjust_stop", "adjust_rebalance_every", "adjust_min_hold", "adjust_min_rebalance_delta"]) assert.ok([...seenOps].some((o) => o.includes(op)), `${op} exercised`);
});

test("standard profile never proposes or mutates the new fields (700 proposals incl. compounds from several parents)", () => {
  const NEWF = /regimeExitBuffer|regimeCooldownBars|stopCooldownBars/u;
  for (const start of [DEFAULT_CRYPTO_SEED_SPEC]) {
    let cur = start;
    const seen = new Set<string>();
    for (let k = 0; k < 700; k += 1) {
      const rng = trialRng(31, k);
      const c = k % 5 === 4 ? proposeCompoundChild(cur, rng, seen) : proposeCryptoChild(cur, rng, seen);
      if (!c) break;
      assert.doesNotMatch(JSON.stringify(c.spec), NEWF);
      assert.doesNotMatch(c.mutationOp, /regime_exit_buffer|regime_cooldown|stop_cooldown/u);
      seen.add(hashCryptoSpec(c.spec));
      cur = c.spec;
    }
  }
});

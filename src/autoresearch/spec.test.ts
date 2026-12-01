import assert from "node:assert/strict";
import test from "node:test";
import { assertEngineCost, MIN_COST_BPS_PER_SIDE, VOL_FLOOR_ANNUALIZED } from "./constants";
import { canonicalizeSpec, cloneSpec, hashStrategySpec, LEGACY_SPECS, PIT_FEATURES, validateStrategySpec, type StrategySpec } from "./spec";

const base = (): StrategySpec => cloneSpec(LEGACY_SPECS.lowvol_q50_comp_hyst25_ew);
const bad = (mutate: (s: Record<string, any>) => void, re: RegExp): void => {
  const s = base() as unknown as Record<string, any>;
  mutate(s);
  assert.throws(() => validateStrategySpec(s), re);
};

test("engine constants: 10 bps/side floor and 0.05 vol floor", () => {
  assert.equal(MIN_COST_BPS_PER_SIDE, 10);
  assert.equal(VOL_FLOOR_ANNUALIZED, 0.05);
  assert.equal(assertEngineCost(10), 10);
  for (const v of [9.99, 5, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => assertEngineCost(v), /AUTORESEARCH_COST_FLOOR/u);
});

test("cost is engine-level: a spec carrying costBpsPerSide (any level) is refused", () => {
  bad((s) => (s.costBpsPerSide = 10), /cost-is-engine-level/u);
  bad((s) => (s.weighting.costBpsPerSide = 25), /cost-is-engine-level/u);
  bad((s) => (s.weighting.slippageBpsPerSide = 5), /cost-is-engine-level/u);
});

test("hard bounds fail closed", () => {
  bad((s) => (s.volFloorAnnualized = 0.049), /volFloorAnnualized/u);
  bad((s) => (s.volFloorAnnualized = 0), /volFloorAnnualized/u);
  bad((s) => (s.selection.topK = 9), /selection.topK/u);
  bad((s) => (s.selection.topK = 3), /selection.topK/u);
  bad((s) => (s.selection.topK = 61), /selection.topK/u);
  bad((s) => (s.selection.topK = 12.5), /selection.topK/u);
  bad((s) => (s.selection.exitRank = 20), /selection.exitRank/u);
  bad((s) => (s.selection.exitRank = 121), /selection.exitRank/u);
  bad((s) => (s.weighting.maxSingleWeight = 0.21), /maxSingleWeight/u);
  bad((s) => (s.weighting.maxSingleWeight = 0.02), /topK-times-cap-below-1/u); // topK 25 x 0.02 = 50% < 100%
  bad((s) => (s.weighting.maxSingleWeight = 1), /maxSingleWeight/u);
  bad((s) => (s.weighting.volTargetAnnualized = 0.5), /volTargetAnnualized/u);
  bad((s) => (s.weighting.volTargetAnnualized = 0.01), /volTargetAnnualized/u);
  bad((s) => (s.eligibility.maxVolQuantile = 0.2), /maxVolQuantile/u);
  bad((s) => (s.eligibility.maxVolQuantile = 1.2), /maxVolQuantile/u);
  bad((s) => (s.rebalanceCadence = 2), /rebalanceCadence/u);
  bad((s) => (s.rebalanceCadence = 0), /rebalanceCadence/u);
  bad((s) => (s.weighting.mode = "leveraged"), /weighting.mode/u);
  bad((s) => (s.signal.kind = "short"), /signal.kind/u);
});

test("weights: negative, NaN, infinite, zero, > 1 are refused; terms 1..6, no duplicates", () => {
  for (const w of [-0.2, Number.NaN, Number.POSITIVE_INFINITY, 0, 1.5]) bad((s) => (s.signal.terms[0].weight = w), /weight/u);
  bad((s) => (s.signal.terms = []), /terms.count/u);
  bad((s) => {
    s.signal.terms = PIT_FEATURES.slice(0, 7).map((feature) => ({ feature, direction: 1, weight: 0.1, transform: "z" }));
  }, /terms.count/u);
  bad((s) => s.signal.terms.push({ ...s.signal.terms[0] }), /duplicate/u);
  bad((s) => (s.signal.terms[0].direction = 2), /direction/u);
  bad((s) => (s.signal.terms[0].direction = 0), /direction/u);
  bad((s) => (s.signal.terms[0].transform = "raw"), /transform/u);
});

test("only pre-verified PIT features; market-level SPY features and unknown features are refused", () => {
  for (const f of ["spyReturn5d", "spyReturn20d", "spyVolatility20d"]) bad((s) => (s.signal.terms[0].feature = f), /market-level/u);
  for (const f of ["outcome", "FUTURE_RETURN_1D", "nextOpen", "close"]) bad((s) => (s.signal.terms[0].feature = f), /not-pit/u);
});

test("no dates, regimes, gates, leverage, or shorting fields anywhere (strict keys)", () => {
  bad((s) => (s.startDate = "2026-01-01"), /unknown-key/u);
  bad((s) => (s.selection.from = "2026-01-01"), /unknown-key/u);
  bad((s) => (s.regime = { spyAbove200d: true }), /unknown-key/u);
  bad((s) => (s.eligibility.downMarketGate = true), /unknown-key/u);
  bad((s) => (s.weighting.leverage = 2), /unknown-key/u);
  bad((s) => (s.weighting.allowShort = true), /unknown-key/u);
  bad((s) => (s.signal.terms[0].lag = -1), /unknown-key/u);
});

test("risk_adjusted requires requirePositiveSignal (no sign inversion)", () => {
  const s = cloneSpec(LEGACY_SPECS.risk_adj_comp_hyst25_ew) as unknown as Record<string, any>;
  s.signal.requirePositiveSignal = false;
  assert.throws(() => validateStrategySpec(s), /risk_adjusted-requires-positive/u);
});

test("M1: topK * maxSingleWeight >= 1 (cap can never force cash): topK 10 with maxSingleWeight 0.02 is refused", () => {
  const s = base() as unknown as Record<string, any>;
  s.selection = { topK: 10, exitRank: 60 };
  s.weighting.maxSingleWeight = 0.02;
  assert.throws(() => validateStrategySpec(s), /topK-times-cap-below-1/u);
  s.weighting.maxSingleWeight = 0.09; // 10 x 0.09 = 0.9 < 1
  assert.throws(() => validateStrategySpec(s), /topK-times-cap-below-1/u);
  s.weighting.maxSingleWeight = 0.1; // exactly 1.0
  assert.doesNotThrow(() => validateStrategySpec(s));
  s.selection = { topK: 20, exitRank: 60 };
  s.weighting.maxSingleWeight = 0.05;
  assert.doesNotThrow(() => validateStrategySpec(s));
  s.weighting.maxSingleWeight = 0.049;
  assert.throws(() => validateStrategySpec(s), /topK-times-cap-below-1/u);
});

test("hashStrategySpec is canonical: key order AND term order independent, deterministic", () => {
  const a = base();
  const reordered: Record<string, unknown> = {};
  for (const k of Object.keys(a).reverse()) reordered[k] = (a as unknown as Record<string, unknown>)[k];
  assert.equal(hashStrategySpec(reordered as unknown as StrategySpec), hashStrategySpec(a));
  assert.equal(hashStrategySpec(cloneSpec(a)), hashStrategySpec(a));
  assert.match(hashStrategySpec(a), /^[0-9a-f]{64}$/u);
  // hash(terms [A, B]) === hash(terms [B, A]) (and every permutation of the 5-term composite)
  const two = cloneSpec(a);
  two.signal.terms = two.signal.terms.slice(0, 2);
  const swapped = cloneSpec(two);
  swapped.signal.terms.reverse();
  assert.notDeepEqual(swapped.signal.terms, two.signal.terms);
  assert.equal(hashStrategySpec(swapped), hashStrategySpec(two));
  const rev = cloneSpec(a);
  rev.signal.terms.reverse();
  assert.equal(hashStrategySpec(rev), hashStrategySpec(a));
  assert.deepEqual(canonicalizeSpec(rev), canonicalizeSpec(a));
  // Canonical form follows PIT_FEATURES order; the legacy composite order is canonical.
  assert.deepEqual(canonicalizeSpec(rev).signal.terms.map((t) => t.feature), a.signal.terms.map((t) => t.feature));
  const d = cloneSpec(a);
  d.selection.topK = 30;
  assert.notEqual(hashStrategySpec(d), hashStrategySpec(a));
  const w = cloneSpec(a);
  w.signal.terms[0]!.weight = 0.3;
  assert.notEqual(hashStrategySpec(w), hashStrategySpec(a));
});

test("every legacy spec validates", () => {
  for (const s of Object.values(LEGACY_SPECS)) assert.doesNotThrow(() => validateStrategySpec(s));
});

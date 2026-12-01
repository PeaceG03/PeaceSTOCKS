import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { DevMetrics } from "./evaluator";
import { evaluateSpec } from "./evaluator";
import { columnarFromSessions } from "./columnar";
import { syntheticSessions } from "./fixture";
import { cloneSpec, LEGACY_SPECS } from "./spec";
import { judgeTrial, MIN_IMPROVEMENT_EPSILON, searchObjective, TRIAL_STATUSES } from "./judge";
import { mulberry32 } from "./mutator";
import { passingMetrics } from "./fixture";
import { deflatedSharpeRatio, EULER_GAMMA, expectedMaxSharpe, holmAdjustedForTrial, normalCdf, normalInv } from "./stats";

const judge = (m: DevMetrics, championScore: number | null = null, bps = 10, trials = 5) =>
  judgeTrial({ metrics: m, costBpsPerSide: bps, heldOutEvaluated: false, championScore, cumulativeSearchTrials: trials });

test("gates: passing metrics with no champion => EXPLORATORY_KEEP", () => {
  const r = judge(passingMetrics());
  assert.equal(r.decision, "EXPLORATORY_KEEP");
  assert.deepEqual(r.gateFailures, []);
  assert.equal(r.objective, Math.min(0.9, 0.7) + 0.01 * 3);
});

test("gate: cost < 10 bps/side rejected", () => {
  for (const bps of [9.99, 5, Number.NaN]) assert.deepEqual(judge(passingMetrics(), null, bps).gateFailures, ["cost-below-10bps"]);
});

test("gate: drawdown > 15% or > 1.25x SPY rejected (and SPY drawdown required)", () => {
  assert.deepEqual(judge(passingMetrics({ maxDrawdownNet: 0.1501, maxDrawdownSpy: 0.2 })).gateFailures, ["max-drawdown-above-15pct"]);
  assert.deepEqual(judge(passingMetrics({ maxDrawdownNet: 0.105, maxDrawdownSpy: 0.083 })).gateFailures, ["max-drawdown-above-1.25x-spy"]);
  assert.equal(judge(passingMetrics({ maxDrawdownNet: 0.10375, maxDrawdownSpy: 0.083 })).decision, "EXPLORATORY_KEEP");
  assert.deepEqual(judge(passingMetrics({ maxDrawdownSpy: null })).gateFailures, ["spy-drawdown-missing"]);
  assert.deepEqual(judge(passingMetrics({ maxDrawdownNet: 0.274, maxDrawdownSpy: 0.083 })).gateFailures, ["max-drawdown-above-15pct", "max-drawdown-above-1.25x-spy"]);
});

test("gate: anti-cash-hiding (active sessions >= 80% AND mean holdings >= 10)", () => {
  assert.deepEqual(judge(passingMetrics({ activeSessionFraction: 0.79 })).gateFailures, ["active-sessions-below-80pct"]);
  assert.equal(judge(passingMetrics({ activeSessionFraction: 0.8 })).decision, "EXPLORATORY_KEEP");
  assert.deepEqual(judge(passingMetrics({ meanHoldingsOnActiveDays: 9.9 })).gateFailures, ["mean-holdings-below-10"]);
  assert.equal(judge(passingMetrics({ meanHoldingsOnActiveDays: 10 })).decision, "EXPLORATORY_KEEP");
});

test("M1 gate: meanInvestedWeight >= 0.80 (cash-hiding via a tight vol target is rejected)", () => {
  assert.deepEqual(judge(passingMetrics({ meanInvestedWeight: 0.79 })).gateFailures, ["MEAN_INVESTED_WEIGHT_BELOW_MIN"]);
  assert.equal(judge(passingMetrics({ meanInvestedWeight: 0.79 })).decision, "EXPLORATORY_REJECT_GATE");
  assert.equal(judge(passingMetrics({ meanInvestedWeight: 0.8 })).decision, "EXPLORATORY_KEEP");
  assert.deepEqual(judge(passingMetrics({ meanInvestedWeight: Number.NaN })).gateFailures, ["MEAN_INVESTED_WEIGHT_BELOW_MIN"]);
  // End to end: a tight volTarget really does sit in cash, passes the drawdown gates, and is still rejected.
  const tight = cloneSpec(LEGACY_SPECS.hyst25_voltarget_10);
  tight.weighting.volTargetAnnualized = 0.05;
  const r = evaluateSpec(columnarFromSessions(syntheticSessions({ emptySessionIndexes: [] })), tight, { costBpsPerSide: 10 });
  assert.ok(r.metrics.meanInvestedWeight < 0.8, `meanInvestedWeight=${r.metrics.meanInvestedWeight}`);
  assert.ok(r.metrics.activeSessionFraction >= 0.8 && r.metrics.meanHoldingsOnActiveDays >= 10, "coverage gates alone would not catch it");
  const j = judgeTrial({ metrics: r.metrics, costBpsPerSide: 10, heldOutEvaluated: false, championScore: null, cumulativeSearchTrials: 1 });
  assert.equal(j.decision, "EXPLORATORY_REJECT_GATE");
  assert.ok(j.gateFailures.includes("MEAN_INVESTED_WEIGHT_BELOW_MIN"));
});

test("gate: heldOutEvaluated must be false", () => {
  const r = judgeTrial({ metrics: passingMetrics(), costBpsPerSide: 10, heldOutEvaluated: true, championScore: null, cumulativeSearchTrials: 1 });
  assert.equal(r.decision, "EXPLORATORY_REJECT_GATE");
  assert.deepEqual(r.gateFailures, ["held-out-evaluated"]);
});

test("keep iff score >= champion + epsilon, else revert", () => {
  const m = passingMetrics();
  const score = searchObjective(m);
  assert.equal(MIN_IMPROVEMENT_EPSILON, 0.02);
  assert.equal(judge(m, score - 0.02).decision, "EXPLORATORY_KEEP");
  assert.equal(judge(m, score - 0.0199).decision, "EXPLORATORY_REVERT");
  assert.equal(judge(m, score).decision, "EXPLORATORY_REVERT");
  assert.equal(judge(m, score + 1).decision, "EXPLORATORY_REVERT");
});

test("never PROVEN: random metrics only ever produce EXPLORATORY_* statuses", () => {
  const rng = mulberry32(3);
  for (let i = 0; i < 2000; i += 1) {
    const m = passingMetrics({ maxDrawdownNet: rng() * 0.3, maxDrawdownSpy: rng() * 0.2, activeSessionFraction: rng(), meanHoldingsOnActiveDays: rng() * 40, excessSpySharpe: rng() * 6 - 3, excessUniverseSharpe: rng() * 6 - 3, rawP: rng() });
    const r = judge(m, rng() < 0.5 ? null : rng(), 10, 1 + Math.floor(rng() * 1000));
    assert.ok((TRIAL_STATUSES as readonly string[]).includes(r.decision));
    assert.notEqual(r.decision as string, "PROVEN");
  }
  assert.ok(!(TRIAL_STATUSES as readonly string[]).includes("PROVEN"));
  assert.doesNotMatch(readFileSync(new URL("./judge.ts", import.meta.url), "utf8").replace(/never PROVEN|ever PROVEN|is ever PROVEN/gu, ""), /"PROVEN"/u);
});

test("normal CDF / inverse", () => {
  assert.ok(Math.abs(normalInv(0.975) - 1.959963985) < 1e-8);
  assert.ok(Math.abs(normalInv(0.5)) < 1e-12);
  assert.ok(Math.abs(normalInv(0.001) + 3.090232306) < 1e-7);
  assert.ok(Math.abs(normalCdf(1.959963985) - 0.975) < 1e-6);
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-7);
});

test("Deflated Sharpe: pinned closed form, monotonic penalty as cumulativeSearchTrials grows", () => {
  const T = 307;
  const sr = 0.08;
  const skew = -0.3;
  const kurt = 5;
  const N = 36;
  const sr0 = Math.sqrt(1 / (T - 1)) * ((1 - EULER_GAMMA) * normalInv(1 - 1 / N) + EULER_GAMMA * normalInv(1 - 1 / (N * Math.E)));
  assert.ok(Math.abs(expectedMaxSharpe(N, T) - sr0) < 1e-15);
  const expected = normalCdf(((sr - sr0) * Math.sqrt(T - 1)) / Math.sqrt(1 - skew * sr + ((kurt - 1) / 4) * sr * sr));
  assert.ok(Math.abs(deflatedSharpeRatio({ sharpePerSession: sr, sessions: T, skew, kurtosis: kurt, trials: N }) - expected) < 1e-15);
  assert.equal(expectedMaxSharpe(1, T), 0);
  let prev = Number.POSITIVE_INFINITY;
  for (const n of [1, 2, 5, 10, 36, 100, 1000, 10000]) {
    const d = deflatedSharpeRatio({ sharpePerSession: sr, sessions: T, skew, kurtosis: kurt, trials: n });
    assert.ok(d < prev, `DSR must fall as trials grow (n=${n})`);
    prev = d;
  }
  assert.equal(deflatedSharpeRatio({ sharpePerSession: sr, sessions: 2, skew, kurtosis: kurt, trials: 3 }), 0);
});

test("Holm diagnostic: min(1, rawP * cumulativeSearchTrials)", () => {
  assert.ok(Math.abs(holmAdjustedForTrial(0.001, 36) - 0.036) < 1e-15);
  assert.equal(holmAdjustedForTrial(0.2, 36), 1);
  assert.equal(holmAdjustedForTrial(Number.NaN, 3), 1);
  assert.throws(() => holmAdjustedForTrial(0.1, 0), /HOLM_TRIALS/u);
  const a = judge(passingMetrics({ rawP: 0.01 }), null, 10, 2);
  const b = judge(passingMetrics({ rawP: 0.01 }), null, 10, 20);
  assert.ok(b.holmAdjustedP > a.holmAdjustedP && b.deflatedSharpe < a.deflatedSharpe);
});

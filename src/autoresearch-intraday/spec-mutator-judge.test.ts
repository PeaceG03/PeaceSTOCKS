import assert from "node:assert/strict";
import test from "node:test";
import { resolveEvalConfig } from "./constants";
import { evaluateIntradaySpec, type IntradayMetrics } from "./evaluator";
import { judgeIntradayTrial, intradayGateFailures, MEAN_INVESTED_WEIGHT_BELOW_MIN, MIN_IMPROVEMENT_EPSILON } from "./judge";
import { applyIntradayMutation, INTRADAY_MUTATION_OPS, mulberry32, proposeIntradayChild, trialRng } from "./mutator";
import { CAP_EPSILON, canonicalIntradaySpecJson, DEFAULT_INTRADAY_SEED_SPEC, hashIntradaySpec, validateIntradaySpec } from "./spec";
import { randomColumnar } from "./test-fixtures";

const base = (): Record<string, unknown> => JSON.parse(JSON.stringify(DEFAULT_INTRADAY_SEED_SPEC)) as Record<string, unknown>;
const withPath = (path: string[], value: unknown): Record<string, unknown> => {
  const s = base();
  let o = s as Record<string, unknown>;
  for (const p of path.slice(0, -1)) o = o[p] as Record<string, unknown>;
  o[path.at(-1)!] = value;
  return s;
};

test("spec: topK * maxSingleWeight >= 1 - 1e-12 is enforced (no hidden cash)", () => {
  assert.throws(() => validateIntradaySpec({ ...base(), selection: { topK: 10 }, weighting: { mode: "equal", maxSingleWeight: 0.05 } }), /INTRADAY_SPEC_INVALID/u);
  assert.throws(() => validateIntradaySpec({ ...base(), selection: { topK: 5 }, weighting: { mode: "equal", maxSingleWeight: 0.19 } }), /INTRADAY_SPEC_INVALID/u);
  validateIntradaySpec({ ...base(), selection: { topK: 5 }, weighting: { mode: "equal", maxSingleWeight: 0.2 } });
  validateIntradaySpec({ ...base(), selection: { topK: 25 }, weighting: { mode: "rank", maxSingleWeight: 0.04 } });
  // 1 - 1e-12 tolerance: 0.1 * 10 rounding noise is accepted, a real shortfall is not
  validateIntradaySpec({ ...base(), selection: { topK: 10 }, weighting: { mode: "equal", maxSingleWeight: 0.1 } });
  assert.ok(CAP_EPSILON === 1e-12);
  assert.throws(() => validateIntradaySpec({ ...base(), selection: { topK: 20 }, weighting: { mode: "equal", maxSingleWeight: 0.0499999 } }), /INTRADAY_SPEC_INVALID/u);
});

test("spec: engine-level keys, unknown features, out-of-range schedule and duplicate terms are refused", () => {
  for (const key of ["executionDelayBars", "costBpsPerSide", "untradedClosePenaltyBps"]) {
    assert.throws(() => validateIntradaySpec({ ...base(), [key]: 3 }), /engine-level/u);
    assert.throws(() => validateIntradaySpec(withPath(["schedule", key], 1)), /engine-level/u);
  }
  assert.throws(() => validateIntradaySpec(withPath(["signal", "terms", "0", "feature"], "next_bar_return")), /not-pit/u);
  assert.throws(() => validateIntradaySpec(withPath(["schedule", "entryMaxInterval"], 35)), /INTRADAY_SPEC_INVALID/u);
  assert.throws(() => validateIntradaySpec(withPath(["schedule", "rebalanceEveryBars"], 4)), /INTRADAY_SPEC_INVALID/u);
  assert.throws(() => validateIntradaySpec(withPath(["schedule", "holdBars"], 2)), /INTRADAY_SPEC_INVALID/u);
  assert.throws(() => validateIntradaySpec(withPath(["exits", "trailingStopPct"], 0.004)), /INTRADAY_SPEC_INVALID/u);
  const dup = base();
  (dup.signal as { terms: unknown[] }).terms = [{ feature: "mom_3bar", direction: 1, weight: 1, transform: "z" }, { feature: "mom_3bar", direction: -1, weight: 1, transform: "z" }];
  assert.throws(() => validateIntradaySpec(dup), /duplicate/u);
  for (const every of [3, 6, 12]) validateIntradaySpec(withPath(["schedule", "rebalanceEveryBars"], every));
});

test("spec: canonical JSON and hash ignore term order and key order", () => {
  const s = base();
  const terms = (s.signal as { terms: unknown[] }).terms;
  (s.signal as { terms: unknown[] }).terms = [...terms].reverse();
  const a = validateIntradaySpec(s);
  assert.equal(hashIntradaySpec(a), hashIntradaySpec(DEFAULT_INTRADAY_SEED_SPEC));
  assert.equal(canonicalIntradaySpecJson(a), canonicalIntradaySpecJson(DEFAULT_INTRADAY_SEED_SPEC));
  const changed = validateIntradaySpec(withPath(["selection", "topK"], 21));
  assert.notEqual(hashIntradaySpec(changed), hashIntradaySpec(DEFAULT_INTRADAY_SEED_SPEC));
});

test("mutator: every proposal is a valid, unseen, cap-feasible spec; deterministic for (seed, trialSeq)", () => {
  const seen = new Set<string>([hashIntradaySpec(DEFAULT_INTRADAY_SEED_SPEC)]);
  let parent = DEFAULT_INTRADAY_SEED_SPEC;
  for (let i = 0; i < 300; i += 1) {
    const p = proposeIntradayChild(parent, trialRng(1, i), seen);
    assert.ok(p, `proposal ${i}`);
    const v = validateIntradaySpec(p.spec);
    assert.ok(v.selection.topK * v.weighting.maxSingleWeight >= 1 - 1e-12);
    assert.ok(!seen.has(p.strategyHash));
    assert.equal(p.strategyHash, hashIntradaySpec(v));
    for (const k of ["executionDelayBars", "costBpsPerSide", "untradedClosePenaltyBps"]) assert.ok(!JSON.stringify(p.spec).includes(k));
    seen.add(p.strategyHash);
    if (i % 7 === 0) parent = p.spec;
  }
  const a = proposeIntradayChild(DEFAULT_INTRADAY_SEED_SPEC, trialRng(5, 9), new Set());
  const b = proposeIntradayChild(DEFAULT_INTRADAY_SEED_SPEC, trialRng(5, 9), new Set());
  assert.deepEqual(a, b);
  const rng = mulberry32(3);
  for (const op of INTRADAY_MUTATION_OPS) applyIntradayMutation(DEFAULT_INTRADAY_SEED_SPEC, op, rng);
});

const passing = (): IntradayMetrics => {
  const m = evaluateIntradaySpec(randomColumnar({ sessions: 10, slots: 30, seed: 2 }), DEFAULT_INTRADAY_SEED_SPEC, {}).metrics;
  return { ...m, meanInvestedWeight: 0.95, activeSessionFraction: 1, totalTrades: 500, untradedCloseExitRate: 0.01, maxDrawdownNet: 0.05, benchmarkMaxDrawdown: 0.06, excessEwSharpe: 1, foldsPositive: 3 };
};
const judgeInput = (m: IntradayMetrics, championScore: number | null = null) => ({ metrics: m, evalConfig: resolveEvalConfig({}), heldOutEvaluated: false, delistedCoverage: "MISSING", survivorshipDisclosure: true, championScore, cumulativeSearchTrials: 3 });

test("judge: gates (invested >= 0.80, active >= 0.80, trades >= 100, untraded <= 5%, drawdown) and KEEP margin", () => {
  const m = passing();
  assert.deepEqual(intradayGateFailures(judgeInput(m)), []);
  const v = judgeIntradayTrial(judgeInput(m));
  assert.equal(v.decision, "EXPLORATORY_KEEP");
  assert.equal(v.objective, 1 + 0.01 * 3);
  assert.equal(judgeIntradayTrial(judgeInput(m, 1.03 - MIN_IMPROVEMENT_EPSILON)).decision, "EXPLORATORY_KEEP");
  assert.equal(judgeIntradayTrial(judgeInput(m, 1.03 - MIN_IMPROVEMENT_EPSILON + 1e-9)).decision, "EXPLORATORY_REVERT");
  const cases: Array<[Partial<IntradayMetrics>, string]> = [
    [{ meanInvestedWeight: 0.7999 }, MEAN_INVESTED_WEIGHT_BELOW_MIN],
    [{ activeSessionFraction: 0.79 }, "active-sessions-below-80pct"],
    [{ totalTrades: 99 }, "total-trades-below-100"],
    [{ untradedCloseExitRate: 0.0501 }, "UNTRADED_CLOSE_EXIT_RATE_ABOVE_MAX"],
    [{ maxDrawdownNet: 0.151, benchmarkMaxDrawdown: 0.2 }, "max-drawdown-above-15pct"],
    [{ maxDrawdownNet: 0.1, benchmarkMaxDrawdown: 0.07 }, "max-drawdown-above-1.25x-benchmark"],
    [{ excessEwSharpe: Number.NaN }, "objective-not-finite"],
  ];
  for (const [over, gate] of cases) {
    const r = judgeIntradayTrial(judgeInput({ ...m, ...over }));
    assert.equal(r.decision, "EXPLORATORY_REJECT_GATE", gate);
    assert.ok(r.gateFailures.includes(gate), `${gate} not in ${r.gateFailures.join(",")}`);
  }
  assert.ok(intradayGateFailures({ ...judgeInput(m), heldOutEvaluated: true }).includes("held-out-evaluated"));
  assert.ok(intradayGateFailures({ ...judgeInput(m), delistedCoverage: "FULL" }).includes("delisted-coverage-stamp"));
  assert.ok(intradayGateFailures({ ...judgeInput(m), survivorshipDisclosure: false }).includes("survivorship-disclosure-stamp"));
});

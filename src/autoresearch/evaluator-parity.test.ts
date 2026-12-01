import assert from "node:assert/strict";
import test from "node:test";
import { simulateList, type DailyResult } from "../research-costs";
import { walkForwardFolds } from "../research-folds";
import { ideaListsForSessions } from "../research-idea-scores";
import { HYST25_REBALANCE_RULE } from "../research-round2";
import { seriesMetrics, type SeriesMetrics } from "../research-stats";
import { columnarFromSessions } from "./columnar";
import { DEFAULT_FOLDS, evaluateSpec } from "./evaluator";
import { syntheticSessions } from "./fixture";
import { LEGACY_SPECS } from "./spec";

const flatten = (m: SeriesMetrics): number[] => [
  m.sessions, m.meanGross, m.meanNet, m.meanCost, m.meanTurnover, m.meanUniverse, m.meanSpy ?? Number.NaN,
  m.excessUniverse.sessions, m.excessUniverse.mean, m.excessUniverse.t, m.excessUniverse.p,
  m.excessSpy.sessions, m.excessSpy.mean, m.excessSpy.t, m.excessSpy.p,
  m.sharpeNet, m.maxDrawdownNet, m.maxDrawdownSpy ?? Number.NaN,
];
const dailyFlat = (d: readonly DailyResult[]): number[] => d.flatMap((x) => [x.holdings, x.gross, x.turnover, x.cost, x.net, x.universe, x.spy ?? Number.NaN]);

function maxAbsDiff(a: readonly number[], b: readonly number[]): number {
  assert.equal(a.length, b.length);
  let max = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (Number.isNaN(a[i]!) && Number.isNaN(b[i]!)) continue;
    max = Math.max(max, Math.abs(a[i]! - b[i]!));
  }
  return max;
}

/** Streaming harness (research-ideas path) vs columnar evaluator; returns max |diff| over every metric and daily field. */
function parity(id: keyof typeof LEGACY_SPECS, missingOutcomeRate: number, seed: number): { maxAbsDiff: number; sessions: number; folds: number } {
  const sessions = syntheticSessions({ seed, missingOutcomeRate });
  const legacy = ideaListsForSessions(sessions, [{ id, topN: 25, rebalanceRule: HYST25_REBALANCE_RULE }]);
  const folds = walkForwardFolds(legacy.length, DEFAULT_FOLDS);
  assert.equal(folds.length, 5, "fixture spans exactly 5 walk-forward folds (63/63/2 rolling)");
  const legacyDaily: DailyResult[] = [];
  const legacyFolds = folds.map((f) => {
    const d = simulateList(legacy, f.test, id, { slippageBpsPerSide: 10 });
    legacyDaily.push(...d);
    return seriesMetrics(d);
  });
  const legacyPooled = seriesMetrics(legacyDaily);
  const got = evaluateSpec(columnarFromSessions(sessions), LEGACY_SPECS[id], { costBpsPerSide: 10 });
  let max = maxAbsDiff(flatten(got.pooled), flatten(legacyPooled));
  for (const [k, f] of got.folds.entries()) max = Math.max(max, maxAbsDiff(flatten(f.metrics), flatten(legacyFolds[k]!)));
  max = Math.max(max, maxAbsDiff(dailyFlat(got.daily), dailyFlat(legacyDaily)));
  // Sanity: the strategy actually traded.
  assert.ok(got.pooled.meanTurnover > 0);
  assert.ok(got.metrics.meanHoldingsOnActiveDays >= 10);
  return { maxAbsDiff: max, sessions: got.pooled.sessions, folds: got.folds.length };
}

const CASES: Array<[keyof typeof LEGACY_SPECS, number]> = [
  // Round 1 renormalizes over names with an outcome; the DSL never does, so parity uses outcome-complete data.
  ["hysteresis_hold_top25", 0],
  ["hyst25_invvol", 0.03],
  ["hyst25_voltarget_10", 0.03],
  ["hyst25_invvol_voltarget_10", 0.03],
  ["lowvol_q50_comp_hyst25_ew", 0.03],
  ["lowvol_q50_comp_hyst25_invvol", 0.03],
  ["risk_adj_comp_hyst25_ew", 0.03],
];

for (const [id, miss] of CASES) {
  test(`parity < 1e-12: ${id} (columnar Float64Array vs streaming harness, 5 folds, 2 seeds)`, () => {
    for (const seed of [7, 31]) {
      const r = parity(id, miss, seed);
      console.log(`PARITY ${id} seed=${seed} sessions=${r.sessions} folds=${r.folds} maxAbsDiff=${r.maxAbsDiff}`);
      assert.ok(r.maxAbsDiff < 1e-12, `${id}: maxAbsDiff=${r.maxAbsDiff}`);
    }
  });
}

test("Round 1 with missing outcomes: the DSL deliberately does NOT renormalize survivors (documented difference)", () => {
  const sessions = syntheticSessions({ seed: 11, missingOutcomeRate: 0.1 });
  const got = evaluateSpec(columnarFromSessions(sessions), LEGACY_SPECS.hysteresis_hold_top25, { costBpsPerSide: 10 });
  const legacy = ideaListsForSessions(sessions, [{ id: "hysteresis_hold_top25", topN: 25, rebalanceRule: HYST25_REBALANCE_RULE }]);
  const f = walkForwardFolds(legacy.length, DEFAULT_FOLDS)[0]!;
  const old = simulateList(legacy, f.test, "hysteresis_hold_top25", { slippageBpsPerSide: 10 });
  const mine = got.daily.slice(0, old.length);
  let differs = 0;
  for (const [k, d] of mine.entries()) {
    const picks = legacy[f.test.start + k]!.lists.hysteresis_hold_top25;
    if (!picks) continue;
    const n = picks.ids.length;
    const expected = picks.returns.reduce<number>((s, r) => (r === null ? s : s + (1 / n) * r), 0);
    assert.ok(Math.abs(d.gross - expected) < 1e-15, "missing outcome contributes 0, weights stay 1/N of all held");
    if (Math.abs(d.gross - old[k]!.gross) > 1e-15) differs += 1;
  }
  assert.ok(differs > 0);
});

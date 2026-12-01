import assert from "node:assert/strict";
import test from "node:test";
import { cell, deriveIntradayFeatures } from "./columnar";
import { resolveEvalConfig } from "./constants";
import { decideTargets, decisionBars, evaluateIntradaySpec, simulateSession } from "./evaluator";
import { intradayGateFailures, MEAN_INVESTED_WEIGHT_BELOW_MIN, UNTRADED_CLOSE_EXIT_RATE_ABOVE_MAX } from "./judge";
import { DEFAULT_INTRADAY_SEED_SPEC, hashIntradaySpec, validateIntradaySpec, type IntradayStrategySpec } from "./spec";
import { flatColumnar, randomColumnar, setBar, stepPrice, untrade } from "./test-fixtures";

const C = 0.0015; // 15 bps per side
const PEN = 0.005; // 50 bps
const cfg = resolveEvalConfig({ executionDelayBars: 3, costBpsPerSide: 15, untradedClosePenaltyBps: 50 });
const close = (a: number, b: number, eps = 1e-12): void => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

const spec = (over: Partial<Record<keyof IntradayStrategySpec, unknown>> = {}): IntradayStrategySpec =>
  validateIntradaySpec({
    version: 1,
    signal: { terms: [{ feature: "ret_since_open", direction: 1, weight: 1, transform: "rank" }], requirePositiveSignal: false },
    selection: { topK: 5 },
    weighting: { mode: "equal", maxSingleWeight: 0.2 },
    schedule: { entryMinInterval: 6, entryMaxInterval: 6, rebalanceEveryBars: 6 },
    exits: {},
    ...over,
  });

const run = (data: ReturnType<typeof flatColumnar>, sp: IntradayStrategySpec, s = 0, c = cfg) => simulateSession(data, deriveIntradayFeatures(data), sp, s, c);

test("floors: delay < 3 bars, cost < 10 bps, untraded-close penalty < 50 bps are refused", () => {
  const data = flatColumnar();
  for (const bad of [0, 1, 2, 2.5, 13, Number.NaN]) assert.throws(() => evaluateIntradaySpec(data, spec(), { executionDelayBars: bad }), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
  for (const bad of [0, 9.99, Number.NaN, Number.POSITIVE_INFINITY]) assert.throws(() => evaluateIntradaySpec(data, spec(), { costBpsPerSide: bad }), /AUTORESEARCH_COST_FLOOR/u);
  for (const bad of [0, 49.99, Number.NaN]) assert.throws(() => evaluateIntradaySpec(data, spec(), { untradedClosePenaltyBps: bad }), /INTRADAY_PENALTY_FLOOR/u);
  assert.deepEqual(resolveEvalConfig({}), { executionDelayBars: 3, costBpsPerSide: 15, untradedClosePenaltyBps: 50 });
  const gates = intradayGateFailures({ metrics: evaluateIntradaySpec(data, spec(), {}).metrics, evalConfig: { executionDelayBars: 2, costBpsPerSide: 9, untradedClosePenaltyBps: 49 }, heldOutEvaluated: false, delistedCoverage: "MISSING", survivorshipDisclosure: true });
  for (const g of ["cost-below-10bps", "execution-delay-below-3-bars", "untraded-close-penalty-below-50bps"]) assert.ok(gates.includes(g), g);
});

test("decision at close(t) fills at open(t + delay), never earlier; delay 4 fills one bar later", () => {
  const data = flatColumnar();
  for (let k = 0; k < 5; k += 1) stepPrice(data, 0, k, 9, 110); // the jump lands on bar 9's open
  assert.deepEqual(decisionBars(spec(), 39, 3), [6]);
  const r3 = run(data, spec());
  close(r3.gross, 0); // bought at open(9) = 110, out at open(38) = 110
  close(r3.net, (1 - C) * (1 - C) - 1);
  assert.equal(r3.entries, 5);
  assert.equal(r3.exits, 5);
  close(r3.turnover, 2);
  const data8 = flatColumnar();
  for (let k = 0; k < 5; k += 1) stepPrice(data8, 0, k, 10, 110);
  close(run(data8, spec()).gross, 0.1); // jump at bar 10 is captured by a fill at open(9)
  close(run(data8, spec(), 0, { ...cfg, executionDelayBars: 4 }).gross, 0); // delay 4 fills at open(10)
});

test("trailing stop: completed closes only (an intrabar low spike never fills), fills at open(t + 3)", () => {
  const data = flatColumnar();
  const sp = spec({ schedule: { entryMinInterval: 3, entryMaxInterval: 3, rebalanceEveryBars: 6 }, exits: { trailingStopPct: 0.02 } });
  for (let k = 0; k < 5; k += 1) {
    setBar(data, 0, 10, k, 100, 100, { low: 50, high: 100 }); // spike through the stop inside the bar
    setBar(data, 0, 20, k, 100, 97); // completed close 3% below the peak
    setBar(data, 0, 21, k, 97, 97);
    setBar(data, 0, 22, k, 97, 97);
    stepPrice(data, 0, k, 23, 90); // the stop fills at open(23) = 90, not at 97 or 98
    stepPrice(data, 0, k, 30, 120); // recovery the stopped book must not see
  }
  const r = run(data, sp);
  assert.equal(r.entries, 5);
  assert.equal(r.exits, 5);
  close(r.gross, -0.1);
  close(r.net, (1 - C) * 0.9 * (1 - C) - 1);
  // Without the stop the book rides the recovery to the final open.
  const noStop = run(data, spec({ schedule: { entryMinInterval: 3, entryMaxInterval: 3, rebalanceEveryBars: 6 } }));
  close(noStop.gross, 0.2);
  // A spike-only bar (low far below, close unchanged) never triggers: with recovery after bar 10 the book stays in.
  const spikeOnly = flatColumnar();
  for (let k = 0; k < 5; k += 1) {
    setBar(spikeOnly, 0, 10, k, 100, 100, { low: 50, high: 100 });
    stepPrice(spikeOnly, 0, k, 14, 105);
  }
  close(run(spikeOnly, sp).gross, 0.05);
});

test("untraded bars: a due exit carries to the next VALID_TRADED bar of the session", () => {
  const data = flatColumnar();
  const sp = spec({ schedule: { entryMinInterval: 3, entryMaxInterval: 3, rebalanceEveryBars: 6, holdBars: 6 } });
  for (let k = 0; k < 5; k += 1) {
    untrade(data, 0, 15, k); // time exit due at open(15): untraded
    untrade(data, 0, 16, k);
    stepPrice(data, 0, k, 17, 120); // first traded bar after the due bar
    stepPrice(data, 0, k, 30, 130);
  }
  const r = run(data, sp);
  assert.equal(r.exits, 5);
  assert.equal(r.untradedCloseExits, 0);
  close(r.gross, 0.2);
  close(r.net, (1 - C) * 1.2 * (1 - C) - 1);
});

test("untraded final bar: valued at last traded close minus the 50 bps penalty, counted, and gated", () => {
  const data = flatColumnar({ sessions: 5 });
  for (let s = 0; s < 5; s += 1) for (let k = 0; k < 5; k += 1) untrade(data, s, 38, k);
  const r = run(data, spec());
  assert.equal(r.untradedCloseExits, 5);
  assert.equal(r.exits, 5);
  close(r.net, (1 - C) * (1 - 0.2 * PEN) ** 5 - 1);
  const m = evaluateIntradaySpec(data, spec(), {}).metrics;
  assert.equal(m.untradedCloseExitRate, 1);
  assert.ok(intradayGateFailures({ metrics: m, evalConfig: cfg, heldOutEvaluated: false, delistedCoverage: "MISSING", survivorshipDisclosure: true }).includes(UNTRADED_CLOSE_EXIT_RATE_ABOVE_MAX));
  const higher = run(data, spec(), 0, { ...cfg, untradedClosePenaltyBps: 100 });
  close(higher.net, (1 - C) * (1 - 0.2 * 0.01) ** 5 - 1);
});

test("flat by the close: exit at the final RTH bar's open on 39-bar and 21-bar days, no overnight carry", () => {
  const full = flatColumnar({ sessions: 2 });
  for (let k = 0; k < 5; k += 1) setBar(full, 0, 38, k, 105, 200); // final open 105, final close ignored
  close(run(full, spec(), 0).gross, 0.05);
  close(run(full, spec(), 1).gross, 0); // next session starts flat
  const half = flatColumnar({ barCounts: [21] });
  for (let k = 0; k < 5; k += 1) setBar(half, 0, 20, k, 105, 300);
  const r = run(half, spec());
  close(r.gross, 0.05);
  assert.equal(r.exits, 5);
  const every6 = spec({ schedule: { entryMinInterval: 6, entryMaxInterval: 27, rebalanceEveryBars: 6 } });
  assert.deepEqual(decisionBars(every6, 39, 3), [6, 12, 18, 24]);
  assert.deepEqual(decisionBars(every6, 21, 3), [6, 12]);
  assert.deepEqual(decisionBars(spec({ schedule: { entryMinInterval: 30, entryMaxInterval: 34, rebalanceEveryBars: 3 } }), 39, 3), [30, 33]);
});

test("decision bars: a fill must land strictly before the final RTH bar (t + delay < last, never <=)", () => {
  // 39-bar day, last index 38. A decision at entryMax = 38 - delay fills ON the forced-exit bar and is refused.
  // delay=3 => entryMax=35 (also 35 = 38-delay). 35 is past ENTRY_INTERVAL_MAX, so this schedule is assembled by hand.
  const late = { ...spec({ schedule: { entryMinInterval: 32, entryMaxInterval: 34, rebalanceEveryBars: 3 } }), schedule: { entryMinInterval: 32, entryMaxInterval: 35, rebalanceEveryBars: 3 as const } };
  assert.deepEqual(decisionBars(late, 39, 3), [32]); // 35+3=38 === last, excluded; 32+3=35 < 38
  // Valid entryMax=34 with delay=4: 34+4=38 === last, also excluded; delay=3 keeps 34 (34+3=37 < 38).
  const d4 = spec({ schedule: { entryMinInterval: 28, entryMaxInterval: 34, rebalanceEveryBars: 3 } });
  assert.deepEqual(decisionBars(d4, 39, 4), [28, 31]);
  assert.deepEqual(decisionBars(d4, 39, 3), [28, 31, 34]);
  // Half day (21 bars, last=20): entryMax = 20 - 3 = 17 is excluded; 14 is kept.
  const half = spec({ schedule: { entryMinInterval: 11, entryMaxInterval: 17, rebalanceEveryBars: 3 } });
  assert.deepEqual(decisionBars(half, 21, 3), [11, 14]);
});

test("drifted weights: V' = V(1 + sum w r); interior holds have zero turnover; rebalance trades exact |target - drifted|", () => {
  const data = flatColumnar();
  stepPrice(data, 0, 0, 10, 200); // slot 0 doubles on bar 9 -> 10
  const sp = spec({ schedule: { entryMinInterval: 6, entryMaxInterval: 12, rebalanceEveryBars: 3 } }); // fills at 9, 12, 15
  const r = run(data, sp);
  const drift = (0.4 / 1.2 - 0.2) + 4 * (0.2 - 0.2 / 1.2);
  close(r.turnover, 1 + drift + 0 + 1, 1e-12);
  close(r.gross, 0.2);
  close(r.net, (1 - C) * 1.2 * (1 - drift * C) * (1 - C) - 1, 1e-12);
  assert.equal(r.entries, 5);
});

test("mean invested weight is measured on active trade bars and gated at 0.80", () => {
  const full = flatColumnar({ sessions: 5 });
  const m = evaluateIntradaySpec(full, spec(), {}).metrics;
  close(m.meanInvestedWeight, 1);
  const thin = flatColumnar({ sessions: 5 });
  for (let s = 0; s < 5; s += 1) for (const k of [2, 3, 4]) untrade(thin, s, 9, k); // three names miss the fill bar
  const r = run(thin, spec());
  assert.equal(r.entries, 2);
  close(r.investedSum / r.activeBars, 0.4);
  assert.equal(r.activeBars, 29); // bars 9..37
  const mt = evaluateIntradaySpec(thin, spec(), {}).metrics;
  close(mt.meanInvestedWeight, 0.4);
  assert.ok(intradayGateFailures({ metrics: mt, evalConfig: cfg, heldOutEvaluated: false, delistedCoverage: "MISSING", survivorshipDisclosure: true }).includes(MEAN_INVESTED_WEIGHT_BELOW_MIN));
  // holdBars: active bars end at the time-exit fill
  const held = run(full, spec({ schedule: { entryMinInterval: 6, entryMaxInterval: 6, rebalanceEveryBars: 6, holdBars: 6 } }));
  assert.equal(held.activeBars, 9); // fill 9 .. time exit decided at 15, filled at 18
});

test("EW top-500 benchmark: every slot from open(3) to the final open (gross)", () => {
  const a = flatColumnar();
  for (let k = 0; k < 5; k += 1) stepPrice(a, 0, k, 3, 110);
  close(deriveIntradayFeatures(a).ewSession[0]!, 0);
  const b = flatColumnar();
  for (let k = 0; k < 5; k += 1) stepPrice(b, 0, k, 4, 110);
  for (let k = 0; k < 5; k += 1) setBar(b, 0, 38, k, 110, 500);
  close(deriveIntradayFeatures(b).ewSession[0]!, 0.1);
});

test("canonical terms: reordered signal terms hash identically and evaluate identically", () => {
  const data = randomColumnar({ sessions: 10, slots: 30, seed: 3 });
  const t1 = { feature: "ret_since_open", direction: 1, weight: 0.6, transform: "z" };
  const t2 = { feature: "vol_z_interval_20d", direction: -1, weight: 0.4, transform: "rank" };
  const base = { selection: { topK: 10 }, weighting: { mode: "rank", maxSingleWeight: 0.15 } };
  const a = spec({ ...base, signal: { terms: [t1, t2], requirePositiveSignal: false } });
  const b = spec({ ...base, signal: { terms: [t2, t1], requirePositiveSignal: false } });
  assert.equal(hashIntradaySpec(a), hashIntradaySpec(b));
  assert.deepEqual(evaluateIntradaySpec(data, a, {}).metrics, evaluateIntradaySpec(data, b, {}).metrics);
});

test("no lookahead: perturbing future bars or future sessions never changes a decision or an earlier session", () => {
  const data = randomColumnar({ sessions: 12, slots: 40, seed: 11, halfDayEvery: 5 });
  const sp = DEFAULT_INTRADAY_SEED_SPEC;
  const before = deriveIntradayFeatures(data);
  const s = 6;
  const t = 12;
  const targets = decideTargets(data, before, sp, s, t);
  assert.ok(targets.length > 0);
  const evBefore = evaluateIntradaySpec(data, sp, {}, before);
  const pert = { ...data, open: data.open.slice(), high: data.high.slice(), low: data.low.slice(), close: data.close.slice(), vwap: data.vwap.slice(), volume: data.volume.slice(), valid: data.valid.slice(), volZ: data.volZ.slice() };
  let seed = 99;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (let ss = s; ss < data.sessionCount; ss += 1)
    for (let b = ss === s ? t + 1 : 0; b < 39; b += 1)
      for (let k = 0; k < data.slots; k += 1) {
        const i = cell(data.slots, ss, b, k);
        const f = 0.5 + rnd();
        pert.open[i]! *= f;
        pert.close[i]! *= 2 - f;
        pert.high[i]! *= 1.5;
        pert.low[i]! *= 0.5;
        pert.vwap[i]! *= f;
        pert.volume[i]! *= 3;
        pert.volZ[i] = 5 * (rnd() - 0.5);
        if (rnd() < 0.1) pert.valid[i] = 0;
      }
  const after = deriveIntradayFeatures(pert);
  assert.deepEqual(decideTargets(pert, after, sp, s, t), targets, "future bars of the same session / later sessions leaked into a decision");
  const evAfter = evaluateIntradaySpec(pert, sp, {}, after);
  for (let ss = 0; ss < s; ss += 1) assert.deepEqual(evAfter.sessionResults[ss], evBefore.sessionResults[ss], `session ${ss} changed after perturbing later sessions`);
  // Bars between the decision and its fill (t+1, t+2) never change the targets either.
  for (const sp2 of [sp, spec({ signal: { terms: [{ feature: "mom_3bar", direction: 1, weight: 1, transform: "z" }, { feature: "close_vs_vwap", direction: -1, weight: 0.5, transform: "rank" }], requirePositiveSignal: true }, selection: { topK: 10 }, weighting: { mode: "rank", maxSingleWeight: 0.2 } })])
    assert.deepEqual(decideTargets(pert, after, sp2, s, t), decideTargets(data, before, sp2, s, t));
});

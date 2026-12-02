import assert from "node:assert/strict";
import test from "node:test";
import { resolveCryptoEvalConfig } from "./config";
import { computeCryptoFeatures } from "./features";
import { benchmarks, cryptoFolds, evaluateCryptoSpec, simulateCryptoWindow, targetWeightsAt } from "./simulator";
import { DEFAULT_CRYPTO_SEED_SPEC, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";

const PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const BASE: CryptoStrategySpec = {
  ...DEFAULT_CRYPTO_SEED_SPEC,
  terms: [{ feature: "mom_12h", weight: 1 }],
  topK: 2,
  weighting: "equal",
  maxSingleWeight: 1,
  positiveScoreOnly: false,
  rebalanceEveryBars: 24,
  minRebalanceDelta: 0,
  rankHysteresis: 0,
  minHoldBars: 0,
  regimeFilter: { enabled: false, feature: "btc_trend_168h", threshold: 0, breadthThreshold: null },
  stop: { mode: "none", pct: 0.1 },
};
const CFG = { costBpsPerSide: 50, executionDelayBars: 1 };

test("fee floor < 35 bps, delay < 1 bar (< 2 on 15m), and penalty < 50 bps are refused everywhere", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 400 });
  const f = computeCryptoFeatures(d);
  const w = { fromBar: 200, toBar: 399 };
  for (const bad of [34.99, 0, -1, Number.NaN, 501]) assert.throws(() => simulateCryptoWindow(d, f, BASE, { costBpsPerSide: bad, executionDelayBars: 1 }, w), /CRYPTO_COST_FLOOR/u, String(bad));
  for (const bad of [0, -1, 0.5, 13]) assert.throws(() => simulateCryptoWindow(d, f, BASE, { costBpsPerSide: 50, executionDelayBars: bad }, w), /CRYPTO_EXECUTION_DELAY_FLOOR/u, String(bad));
  assert.throws(() => simulateCryptoWindow(d, f, BASE, { ...CFG, untradedEndPenaltyBps: 49 }, w), /CRYPTO_PENALTY_FLOOR/u);
  assert.throws(() => resolveCryptoEvalConfig({ granularity: 900, executionDelayBars: 1 }), /CRYPTO_EXECUTION_DELAY_FLOOR/u);
  assert.equal(resolveCryptoEvalConfig({ granularity: 900 }).executionDelayBars, 2);
  assert.deepEqual(resolveCryptoEvalConfig(), { granularity: 3600, costBpsPerSide: 50, executionDelayBars: 1, untradedEndPenaltyBps: 50 });
  assert.equal(resolveCryptoEvalConfig({ costBpsPerSide: 35 }).costBpsPerSide, 35);
  assert.throws(() => evaluateCryptoSpec(d, f, BASE, { costBpsPerSide: 10 }), /CRYPTO_COST_FLOOR/u);
  assert.throws(() => simulateCryptoWindow(d, f, { ...BASE, costBpsPerSide: 50 } as unknown as CryptoStrategySpec, CFG, w), /CRYPTO_SPEC_INVALID:keys/u);
});

test("anti-lookahead: mutating bars > t changes neither the target at t nor any simulated return at <= t", () => {
  const a = syntheticColumnar({ pairs: PAIRS, bars: 800, seed: 11 });
  const b = syntheticColumnar({ pairs: PAIRS, bars: 800, seed: 11 });
  const t = 500;
  for (const c of b.columns)
    for (let i = t + 1; i < b.barCount; i += 1) {
      c.open[i] = c.open[i]! * 1.7;
      c.close[i] = c.close[i]! * 0.4;
      c.high[i] = c.high[i]! * 2;
      c.low[i] = c.low[i]! * 0.1;
    }
  const fa = computeCryptoFeatures(a);
  const fb = computeCryptoFeatures(b);
  for (let s = 200; s <= t; s += 1) assert.deepEqual(targetWeightsAt(a, fa, BASE, s), targetWeightsAt(b, fb, BASE, s));
  const spec = { ...BASE, stop: { mode: "trailing" as const, pct: 0.03 } };
  const ra = simulateCryptoWindow(a, fa, spec, CFG, { fromBar: 200, toBar: 799 });
  const rb = simulateCryptoWindow(b, fb, spec, CFG, { fromBar: 200, toBar: 799 });
  for (let k = 0; k <= t - 200; k += 1) assert.ok(Object.is(ra.net[k], rb.net[k]), `bar ${200 + k}`);
  assert.notDeepEqual([...ra.net], [...rb.net]);
});

test("drifted weights are exact, sum(w) + cash = 1, no leverage or shorting, and cost = fee x traded notional", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 900, seed: 5 });
  const f = computeCryptoFeatures(d);
  const spec = { ...BASE, rebalanceEveryBars: 72 as const };
  const w = { fromBar: 200, toBar: 899 };
  const r = simulateCryptoWindow(d, f, spec, CFG, w, { keepWeights: true });
  assert.ok(r.trades > 0);
  let checked = 0;
  for (let t = w.fromBar; t <= w.toBar; t += 1) {
    const wt = r.weightsAt!(t);
    const cash = r.cashWeightAt!(t);
    assert.ok(cash >= 0 && wt.every((x) => x >= 0), "long-only, no leverage");
    assert.ok(Math.abs(wt.reduce((a, b) => a + b, 0) + cash - 1) < 1e-12, "weights + cash = 1");
    // between fills: w_i(t) = w_i(t-1) (1 + r_i) / (1 + R_p), with r_i from completed closes
    const filled = (t - w.fromBar - 1) % 72 === 0;
    if (t > w.fromBar && !filled) {
      const prev = r.weightsAt!(t - 1);
      const ri = d.columns.map((c) => c.close[t]! / c.close[t - 1]! - 1);
      const Rp = r.net[t - w.fromBar]!;
      wt.forEach((x, i) => assert.ok(Math.abs(x - (prev[i]! * (1 + ri[i]!)) / (1 + Rp)) < 1e-12, `bar ${t} pair ${i}`));
      checked += 1;
    }
  }
  assert.ok(checked > 600);
  assert.ok(Math.abs(r.costPaid - 0.005 * r.tradedNotional) < 1e-12);
});

test("fees reduce portfolio value exactly: flat prices lose exactly fee x traded notional on both sides", () => {
  const flat = () => 100;
  const d = syntheticColumnar({ pairs: PAIRS, bars: 600, path: { "BTC-USD": flat, "ETH-USD": flat, "SOL-USD": flat } });
  const f = computeCryptoFeatures(d);
  const spec: CryptoStrategySpec = { ...BASE, terms: [{ feature: "volz_24h_168h", weight: 1 }], topK: 1, rebalanceEveryBars: 24 };
  const r = simulateCryptoWindow(d, f, spec, CFG, { fromBar: 200, toBar: 599 });
  assert.ok(r.trades >= 1 && r.tradedNotional > 0.9);
  const total = r.net.reduce((a, x) => a * (1 + x), 1);
  assert.ok(Math.abs(1 - total - r.costPaid) < 1e-12, `value lost ${1 - total} vs cost ${r.costPaid}`);
  assert.ok(Math.abs(r.costPaid - 0.005 * r.tradedNotional) < 1e-12);
  const first = r.net.findIndex((x) => x !== 0);
  assert.equal(first, 1, "first fill at open(201) = open(t + 1)");
  assert.ok(Math.abs(r.net[first]! + 0.005 / 1.005) < 1e-12, "an all-in buy (cash / (1 + fee)) at flat prices costs exactly 50 bps of its notional");
});

test("rebalance fills wait the full delay: open(t + 2) with executionDelayBars = 2", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 600, seed: 5 });
  const f = computeCryptoFeatures(d);
  const r = simulateCryptoWindow(d, f, { ...BASE, rebalanceEveryBars: 168 }, { costBpsPerSide: 50, executionDelayBars: 2 }, { fromBar: 200, toBar: 599 }, { keepWeights: true });
  assert.equal(r.cashWeightAt!(200), 1);
  assert.equal(r.cashWeightAt!(201), 1, "nothing fills at open(t + 1)");
  assert.ok(r.cashWeightAt!(202) < 0.01, "fills at open(t + 2)");
});

test("multi-day holds: no forced daily flat-by-close; positions span UTC midnights without trading", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 900, seed: 9 });
  const f = computeCryptoFeatures(d);
  const r = simulateCryptoWindow(d, f, { ...BASE, rebalanceEveryBars: 168, topK: 1 }, CFG, { fromBar: 200, toBar: 899 });
  // invested through whole multi-day stretches: count bars at 00:00 UTC that stay invested
  let midnights = 0;
  for (let k = 1; k < r.invested.length; k += 1) {
    const hour = new Date(d.startMs + (200 + k) * 3_600_000).getUTCHours();
    if (hour === 0 && r.invested[k]! > 0.9) midnights += 1;
  }
  assert.ok(midnights >= 25, `invested across ${midnights} midnights`);
  assert.ok(r.trades <= 2 * Math.ceil(700 / 168) + 2, `few trades: ${r.trades}`);
});

test("minRebalanceDelta turnover band skips small weight changes", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 900, seed: 13 });
  const f = computeCryptoFeatures(d);
  const spec = { ...BASE, weighting: "inverse_vol" as const, topK: 3 };
  const w = { fromBar: 200, toBar: 899 };
  const tight = simulateCryptoWindow(d, f, { ...spec, minRebalanceDelta: 0 }, CFG, w);
  const banded = simulateCryptoWindow(d, f, { ...spec, minRebalanceDelta: 0.2 }, CFG, w);
  assert.ok(banded.skippedRebalances > tight.skippedRebalances);
  assert.ok(banded.tradedNotional < tight.tradedNotional);
  assert.ok(banded.costPaid < tight.costPaid);
});

test("stops: completed-close only (no intrabar high/low lookahead), executed at open(t + delay) with full cost", () => {
  // BTC flat; ETH rises then crashes on close of bar 260; SOL flat. Lows dip far below every bar.
  const flat = () => 100;
  const eth = (i: number) => (i < 230 ? 100 + i * 0.2 : i < 260 ? 146 : 100);
  const d = syntheticColumnar({ pairs: PAIRS, bars: 400, path: { "BTC-USD": flat, "SOL-USD": flat, "ETH-USD": eth } });
  const k = d.pairs.indexOf("ETH-USD");
  for (let i = 0; i < d.barCount; i += 1) d.columns[k]!.low[i] = d.columns[k]!.open[i]! * 0.5;
  const f = computeCryptoFeatures(d);
  const spec: CryptoStrategySpec = { ...BASE, topK: 1, rebalanceEveryBars: 168, stop: { mode: "trailing", pct: 0.1 } };
  const w = { fromBar: 200, toBar: 399 };
  const t1 = simulateCryptoWindow(d, f, spec, CFG, w, { keepWeights: true });
  assert.equal(targetWeightsAt(d, f, spec, 200).target[k], 1);
  assert.ok(t1.weightsAt!(201)[k]! > 0.99, "bought at open(201)");
  assert.ok(t1.weightsAt!(258)[k]! > 0.99, "intrabar lows 50% below never trigger the stop");
  assert.ok(t1.weightsAt!(259)[k]! > 0.99, "close(259) = 146 flat");
  assert.ok(t1.weightsAt!(260)[k]! > 0.99, "still held at close(260): exit cannot happen on the signal bar");
  assert.equal(t1.weightsAt!(261)[k], 0, "exited at open(261) = open(t + 1)");
  assert.equal(t1.stopExits, 1);
  const t2 = simulateCryptoWindow(d, f, spec, { costBpsPerSide: 50, executionDelayBars: 2 }, w, { keepWeights: true });
  assert.ok(t2.weightsAt!(261)[k]! > 0.99, "delay 2: still held at close(261)");
  assert.equal(t2.weightsAt!(262)[k], 0, "exited at open(262)");
  assert.ok(Math.abs(t1.costPaid - 0.005 * t1.tradedNotional) < 1e-12, "stop exit pays full cost");
});

test("missing bars: no trade on an invalid bar; pending fills carry to the next valid bar; untraded end is penalized", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 600, seed: 21 });
  const f = computeCryptoFeatures(d);
  const spec = { ...BASE, topK: 3, rebalanceEveryBars: 168 as const };
  const target = targetWeightsAt(d, f, spec, 200).target;
  const victim = target.findIndex((x) => x > 0);
  for (const i of [201, 202, 203]) d.columns[victim]!.validMask[i] = 0;
  const r = simulateCryptoWindow(d, f, spec, CFG, { fromBar: 200, toBar: 599 }, { keepWeights: true });
  assert.ok(r.carriedFills >= 3);
  assert.equal(r.weightsAt!(203)[victim], 0, "cannot buy on invalid bars");
  assert.ok(r.weightsAt!(204)[victim]! > 0, "fills at the next valid bar");
  // a pending order that can never fill before the window end pays the penalty
  const e = syntheticColumnar({ pairs: PAIRS, bars: 600, seed: 21 });
  const fe = computeCryptoFeatures(e);
  const victim2 = targetWeightsAt(e, fe, spec, 200).target.findIndex((x) => x > 0);
  for (let i = 201; i < 600; i += 1) e.columns[victim2]!.validMask[i] = 0;
  const r2 = simulateCryptoWindow(e, fe, spec, CFG, { fromBar: 200, toBar: 360 }); // no later signal supersedes it
  assert.ok(r2.untradedEndPending >= 1);
  assert.ok(r2.untradedEndPenalty > 0);
});

test("dual benchmarks on the same grid: BTC buy-and-hold and equal-weight universe, each paying one entry side", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 500, seed: 2 });
  const cfg = resolveCryptoEvalConfig(CFG);
  const w = { fromBar: 200, toBar: 499 };
  const bm = benchmarks(d, cfg, w);
  const btc = d.columns[d.benchmarkIndex]!;
  const total = bm.btc.reduce((a, r) => a * (1 + r), 1);
  assert.ok(Math.abs(total - (1 - 0.005) * (btc.close[499]! / btc.open[200]!)) < 1e-12);
  assert.equal(bm.ew.length, 300);
  const ewTotal = bm.ew.reduce((a, r) => a * (1 + r), 1);
  const expect = d.columns.reduce((a, c) => a + (c.close[499]! / c.open[200]!) / 3, 0) * (1 - 0.005);
  assert.ok(Math.abs(ewTotal - expect) < 1e-12);
});

test("5 chronological folds with purge/embargo >= maxLookbackBars + delay; aggregate metrics only", () => {
  // live 1h dev grid: 19,608 bars; embargo = maxLookbackBars (1441) + delay (1) = 1442
  const folds = cryptoFolds(19_608, 1442);
  assert.equal(folds.length, 5);
  for (let k = 1; k < 5; k += 1) assert.ok(folds[k]!.fromBar - folds[k - 1]!.toBar - 1 >= 1442, "embargo gap");
  for (const w of folds) assert.ok(w.toBar - w.fromBar + 1 >= 2400, `fold trading bars ${w.toBar - w.fromBar + 1}`);
  assert.equal(folds[4]!.toBar, 19_607);
  assert.throws(() => cryptoFolds(1000, 338), /fold-too-short/u);
  assert.throws(() => cryptoFolds(19_608, 0), /embargo/u);
  const d = syntheticColumnar({ bars: 8000, seed: 4 });
  const f = computeCryptoFeatures(d);
  const short = syntheticColumnar({ bars: 2400, seed: 4 });
  assert.throws(() => evaluateCryptoSpec(short, computeCryptoFeatures(short), DEFAULT_CRYPTO_SEED_SPEC, CFG), /fold-too-short/u);
  const { metrics } = evaluateCryptoSpec(d, f, DEFAULT_CRYPTO_SEED_SPEC, CFG);
  assert.equal(metrics.folds, 5);
  assert.equal(f.maxLookbackBars, 1441);
  assert.equal(metrics.embargoBars, 1442);
  assert.equal(metrics.foldExcessBtcSharpe.length, 5);
  assert.ok(metrics.meanCostBps === 0 || Math.abs(metrics.meanCostBps - 50) < 1e-9);
  for (const [key, v] of Object.entries(metrics)) if (!Array.isArray(v)) assert.ok(Number.isFinite(v), key);
});

/** ETH trends up (top by mom_336h) and drops 20% on bar `crashBar`; BTC / SOL flat. topK 2 x 0.5 keeps ETH in every target. */
function stopFixture(crashBar: number) {
  const flat = () => 100;
  const base = (i: number) => 100 + 0.5 * i;
  const eth = (i: number) => (i < crashBar ? base(i) : base(crashBar - 1) * 0.8);
  const d = syntheticColumnar({ pairs: PAIRS, bars: 900, path: { "BTC-USD": flat, "SOL-USD": flat, "ETH-USD": eth } });
  const f = computeCryptoFeatures(d);
  const spec: CryptoStrategySpec = { ...BASE, terms: [{ feature: "mom_336h", weight: 1 }], topK: 2, maxSingleWeight: 0.5, rebalanceEveryBars: 24, stop: { mode: "trailing", pct: 0.1 } };
  return { d, f, spec, k: d.pairs.indexOf("ETH-USD"), w: { fromBar: 400, toBar: 470 } };
}

test("B1 (delay 1): a stop triggering on a rebalance bar exits at open(t + 1); the rebalance does not cancel it or re-enter", () => {
  const { d, f, spec, k, w } = stopFixture(448); // bar 448 = 400 + 2 x 24 is a rebalance bar and the stop bar
  assert.ok(targetWeightsAt(d, f, spec, 448).target[k]! > 0, "the rebalance on the stop bar still wants ETH");
  const r = simulateCryptoWindow(d, f, spec, CFG, w, { keepWeights: true });
  assert.ok(r.weightsAt!(448)[k]! > 0.3, "held at close of the stop bar");
  assert.equal(r.weightsAt!(449)[k], 0, "exited at open(449) = open(t + 1), not kept by the rebalance");
  assert.equal(r.weightsAt!(450)[k], 0, "not re-entered on the next bars");
  assert.equal(r.stopExits, 1, "stopExits equals the executed stop exits");
  assert.ok(r.rebalances >= 3);
  for (let t = w.fromBar; t <= w.toBar; t += 1) assert.ok(Math.abs(r.weightsAt!(t).reduce((a, x) => a + x, 0) + r.cashWeightAt!(t) - 1) < 1e-12 && r.cashWeightAt!(t) >= 0);
});

test("B1 (delay 2): an in-flight stop exit survives a rebalance and executes at open(triggerBar + 2)", () => {
  const { d, f, spec, k, w } = stopFixture(447); // stop at close(447); rebalance at 448 while the exit is in flight
  const cfg = { costBpsPerSide: 50, executionDelayBars: 2 };
  assert.ok(targetWeightsAt(d, f, spec, 448).target[k]! > 0);
  const r = simulateCryptoWindow(d, f, spec, cfg, w, { keepWeights: true });
  assert.ok(r.weightsAt!(447)[k]! > 0.3);
  assert.ok(r.weightsAt!(448)[k]! > 0.3, "still held while the exit waits out the delay");
  assert.equal(r.weightsAt!(449)[k], 0, "stop exit executes at open(447 + 2)");
  assert.equal(r.weightsAt!(450)[k], 0, "the rebalance fill at open(450) does not re-enter the stopped pair");
  assert.equal(r.stopExits, 1);
});

test("B1: a stop still pending at the window end is not counted as an executed stop exit", () => {
  const { d, f, spec, w } = stopFixture(447);
  const r = simulateCryptoWindow(d, f, spec, { costBpsPerSide: 50, executionDelayBars: 2 }, { fromBar: w.fromBar, toBar: 448 });
  assert.equal(r.stopExits, 0);
});

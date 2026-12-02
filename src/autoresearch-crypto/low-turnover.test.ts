import assert from "node:assert/strict";
import test from "node:test";
import { computeCryptoFeatures } from "./features";
import { evaluateCryptoSpec, regimeRiskOff, simulateCryptoWindow, targetWeightsAt, type RebalanceContext } from "./simulator";
import { DEFAULT_CRYPTO_SEED_SPEC, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";

const CFG = { costBpsPerSide: 50, executionDelayBars: 1 };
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

/** Five pairs with a fixed mom_12h ranking: ETH > SOL > XRP > DOGE > BTC. */
const RANKED = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD"];
function rankedFixture() {
  // BTC falls (always last, and its trend is < 0); the others rise with distinct slopes
  const slope: Record<string, number> = { "BTC-USD": -0.5, "ETH-USD": 5, "SOL-USD": 4, "XRP-USD": 3, "DOGE-USD": 2 };
  const path = Object.fromEntries(RANKED.map((p) => [p, (i: number) => 300 + slope[p]! * i]));
  const d = syntheticColumnar({ pairs: RANKED, bars: 400, path });
  const f = computeCryptoFeatures(d);
  const order = ["ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD", "BTC-USD"].map((p) => d.pairs.indexOf(p));
  return { d, f, order, n: d.pairs.length };
}
function ctxHolding(n: number, held: number, age: number, stopped: number[] = []): RebalanceContext {
  const drift = new Array<number>(n).fill(0);
  const ageBars = new Array<number>(n).fill(Number.NaN);
  drift[held] = 0.5;
  ageBars[held] = age;
  return { drift, ageBars, stopped: new Set(stopped) };
}

test("rankHysteresis: a held pair is retained while rank <= topK + H and rotated out beyond it", () => {
  const { d, f, order, n } = rankedFixture();
  const t = 300;
  const fresh = targetWeightsAt(d, f, BASE, t).target;
  assert.deepEqual(fresh.map((x, i) => (x > 0 ? i : -1)).filter((i) => i >= 0).sort(), [order[0]!, order[1]!].sort());
  const fourth = order[3]!; // rank 4 of 5 (0-based 3)
  for (const [h, kept] of [[0, false], [1, false], [2, true], [3, true]] as const) {
    const { target } = targetWeightsAt(d, f, { ...BASE, rankHysteresis: h }, t, ctxHolding(n, fourth, 1000));
    assert.equal(target[fourth]! > 0, kept, `H=${h}`);
    assert.equal(target.filter((x) => x > 0).length, 2, `still exactly topK picks at H=${h}`);
    assert.ok(target.reduce((a, x) => a + x, 0) <= 1 + 1e-12);
    if (kept) assert.ok(target[order[0]!]! > 0 && target[order[1]!]! === 0, "the kept pair takes the last slot; the best pair fills the other");
  }
  // the hysteresis band never retains a pair the positive-score filter excludes
  const worst = order[4]!;
  const pos = targetWeightsAt(d, f, { ...BASE, rankHysteresis: 3, positiveScoreOnly: true }, t, ctxHolding(n, worst, 1000)).target;
  assert.equal(pos[worst], 0);
});

test("rankHysteresis and minHoldBars never override a stop exit or a risk-off regime", () => {
  const { d, f, order, n } = rankedFixture();
  const t = 300;
  const held = order[2]!;
  const sticky = { ...BASE, rankHysteresis: 3 as const, minHoldBars: 336 as const };
  assert.ok(targetWeightsAt(d, f, sticky, t, ctxHolding(n, held, 5)).target[held]! > 0, "kept when not stopped");
  const stopped = targetWeightsAt(d, f, sticky, t, ctxHolding(n, held, 5, [held]));
  assert.equal(stopped.target[held], 0, "stopped pair goes to 0 despite H and min hold");
  const best = order[0]!;
  const stoppedBest = targetWeightsAt(d, f, sticky, t, ctxHolding(n, best, 5, [best]));
  assert.equal(stoppedBest.target[best], 0, "a stopped pair is never re-entered, even at rank 1");
  // BTC trend < 0: the regime filter switches risk off
  const off = { ...sticky, regimeFilter: { enabled: true, feature: "btc_trend_168h" as const, threshold: 0, breadthThreshold: null } };
  assert.equal(regimeRiskOff(f, { ...off, regimeFilter: { ...off.regimeFilter, enabled: false } }, t), false);
  assert.ok(regimeRiskOff(f, off, t));
  const r = targetWeightsAt(d, f, off, t, ctxHolding(n, held, 5));
  assert.ok(r.riskOff);
  assert.deepEqual(r.target, new Array<number>(n).fill(0), "risk-off: all cash, young held pair included");
});

test("minHoldBars: a young held pair is protected from routine rotation; at age >= minHoldBars it rotates", () => {
  const { d, f, order, n } = rankedFixture();
  const t = 300;
  const worst = order[4]!;
  const spec = { ...BASE, minHoldBars: 168 as const };
  assert.ok(targetWeightsAt(d, f, spec, t, ctxHolding(n, worst, 167)).target[worst]! > 0, "age 167 < 168: kept");
  assert.equal(targetWeightsAt(d, f, spec, t, ctxHolding(n, worst, 168)).target[worst], 0, "age 168: rotated");
  assert.equal(targetWeightsAt(d, f, { ...BASE, minHoldBars: 0 }, t, ctxHolding(n, worst, 0)).target[worst], 0, "minHoldBars 0 never protects");
  const kept = targetWeightsAt(d, f, spec, t, ctxHolding(n, worst, 10)).target;
  assert.equal(kept.filter((x) => x > 0).length, 2);
  assert.ok(kept[order[0]!]! > 0);
});

/** ETH leads until bar 500 then goes flat; SOL takes the lead after 500; BTC drifts down (always last). */
function rotationFixture(btc?: (i: number) => number) {
  const pairs = ["BTC-USD", "ETH-USD", "SOL-USD"];
  const d = syntheticColumnar({
    pairs,
    bars: 1000,
    path: {
      "BTC-USD": btc ?? ((i) => 100 - 0.01 * i),
      "ETH-USD": (i) => 100 + Math.min(i, 500),
      "SOL-USD": (i) => 100 + 2 * Math.max(0, i - 500),
    },
  });
  return { d, f: computeCryptoFeatures(d), eth: d.pairs.indexOf("ETH-USD"), sol: d.pairs.indexOf("SOL-USD") };
}
const ROT: CryptoStrategySpec = { ...BASE, topK: 1, rebalanceEveryBars: 24 };
const W = { fromBar: 400, toBar: 999 };

test("simulated minHoldBars / rankHysteresis delay rotation; minHoldBars 0 + H 0 rotates at the first rebalance", () => {
  const { d, f, eth, sol } = rotationFixture();
  const plain = simulateCryptoWindow(d, f, ROT, CFG, W, { keepWeights: true });
  assert.ok(plain.weightsAt!(450)[eth]! > 0.9);
  assert.equal(plain.weightsAt!(530)[eth], 0, "rotated out after SOL takes the lead");
  assert.ok(plain.weightsAt!(530)[sol]! > 0.9);
  const hold = simulateCryptoWindow(d, f, { ...ROT, minHoldBars: 336 }, CFG, W, { keepWeights: true });
  // entered at open(401); rebalance bars are 400 + 24k: age 335 at 736 (kept), 359 at 760 (rotates, exits at open(761))
  assert.ok(hold.weightsAt!(530)[eth]! > 0.9, "protected while young");
  assert.ok(hold.weightsAt!(760)[eth]! > 0.9, "still held through the age-335 rebalance at 736");
  assert.equal(hold.weightsAt!(761)[eth], 0, "rotates at the first rebalance with age >= minHoldBars");
  const hyst = simulateCryptoWindow(d, f, { ...ROT, rankHysteresis: 1 }, CFG, W, { keepWeights: true });
  assert.ok(hyst.weightsAt!(900)[eth]! > 0.9, "rank 2 <= topK + 1: retained");
  const hyst0 = simulateCryptoWindow(d, f, { ...ROT, rankHysteresis: 0 }, CFG, W, { keepWeights: true });
  assert.equal(hyst0.weightsAt!(900)[eth], 0);
});

test("simulated risk-off regime exits a young, hysteresis-protected position at the next rebalance", () => {
  // BTC rises (trend > 0) until 600 then falls hard (trend < 0 within a few bars)
  const { d, f, eth } = rotationFixture((i) => (i < 600 ? 100 + 0.05 * i : 130 - 0.2 * (i - 600)));
  const spec: CryptoStrategySpec = { ...ROT, rankHysteresis: 3, minHoldBars: 336, regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0, breadthThreshold: null } };
  const r = simulateCryptoWindow(d, f, spec, CFG, W, { keepWeights: true });
  assert.ok(r.weightsAt!(590)[eth]! > 0.9, "held (young) before the regime turns");
  let flatAt = -1;
  for (let t = 600; t <= 700 && flatAt < 0; t += 1) if (r.weightsAt!(t).every((x) => x === 0)) flatAt = t;
  assert.ok(flatAt > 600 && flatAt < 737, `risk-off exit at ${flatAt} while age < minHoldBars`);
  assert.ok(regimeRiskOff(f, spec, flatAt - 1));
});

/** ETH trends up and drops 20% on `crashBar`; BTC / SOL flat. */
function stopFixture(crashBar: number) {
  const flat = () => 100;
  const base = (i: number) => 100 + 0.5 * i;
  const eth = (i: number) => (i < crashBar ? base(i) : base(crashBar - 1) * 0.8);
  const d = syntheticColumnar({ pairs: ["BTC-USD", "ETH-USD", "SOL-USD"], bars: 900, path: { "BTC-USD": flat, "SOL-USD": flat, "ETH-USD": eth } });
  const f = computeCryptoFeatures(d);
  const spec: CryptoStrategySpec = { ...BASE, terms: [{ feature: "mom_336h", weight: 1 }], topK: 2, maxSingleWeight: 0.5, rankHysteresis: 3, minHoldBars: 336, stop: { mode: "trailing", pct: 0.1 } };
  return { d, f, spec, k: d.pairs.indexOf("ETH-USD"), w: { fromBar: 400, toBar: 470 } };
}

test("stops override minHoldBars + rankHysteresis and keep B1 stopPending semantics (delay 1 and 2)", () => {
  {
    const { d, f, spec, k, w } = stopFixture(448); // stop on a rebalance bar
    const r = simulateCryptoWindow(d, f, spec, CFG, w, { keepWeights: true });
    assert.ok(r.weightsAt!(448)[k]! > 0.3);
    assert.equal(r.weightsAt!(449)[k], 0, "exit at open(t + 1) although age < minHoldBars and H = 3");
    assert.equal(r.weightsAt!(450)[k], 0);
    assert.equal(r.stopExits, 1);
  }
  {
    const { d, f, spec, k, w } = stopFixture(447); // stop at 447; rebalance at 448 while the exit is in flight
    const r = simulateCryptoWindow(d, f, spec, { costBpsPerSide: 50, executionDelayBars: 2 }, w, { keepWeights: true });
    assert.ok(r.weightsAt!(448)[k]! > 0.3, "in flight");
    assert.equal(r.weightsAt!(449)[k], 0, "stop exit executes at open(447 + 2); the protecting rebalance did not cancel it");
    assert.equal(r.weightsAt!(450)[k], 0, "not re-entered");
    assert.equal(r.stopExits, 1);
    const end = simulateCryptoWindow(d, f, spec, { costBpsPerSide: 50, executionDelayBars: 2 }, { fromBar: 400, toBar: 448 });
    assert.equal(end.stopExits, 0, "a pending stop at the window end is not counted as executed");
  }
});

test("breadth regime: breadth_720h is the fraction of pairs with a positive 30d return; a breadth threshold gates risk", () => {
  // BTC rises; the other four fall -> breadth = 1/5 once 720 bars of history exist
  const pairs = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "DOGE-USD"];
  const path = Object.fromEntries(pairs.map((p) => [p, p === "BTC-USD" ? (i: number) => 100 + 0.05 * i : (i: number) => 200 - 0.05 * i]));
  const d = syntheticColumnar({ pairs, bars: 1000, path });
  const f = computeCryptoFeatures(d);
  const t = 900;
  assert.ok(Math.abs(f.breadth_720h[t]! - 0.2) < 1e-12);
  assert.ok(Number.isNaN(f.breadth_720h[700]!), "NaN before 720 bars of history");
  const reg = (b: number | null): CryptoStrategySpec => ({ ...BASE, regimeFilter: { enabled: true, feature: "btc_trend_720h", threshold: 0, breadthThreshold: b } });
  assert.equal(regimeRiskOff(f, reg(null), t), false, "BTC trend alone is on");
  assert.equal(regimeRiskOff(f, reg(0.2), t), false);
  assert.equal(regimeRiskOff(f, reg(0.5), t), true, "breadth 0.2 < 0.5: risk-off");
  assert.equal(regimeRiskOff(f, reg(0.5), 700), true, "NaN breadth (and NaN 30d trend) fails closed");
  const fast = (b: number | null): CryptoStrategySpec => ({ ...BASE, regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0, breadthThreshold: b } });
  assert.ok(Number.isFinite(f.regime.btc_trend_168h[700]!) && f.regime.btc_trend_168h[700]! > 0);
  assert.equal(regimeRiskOff(f, fast(null), 700), false);
  assert.equal(regimeRiskOff(f, fast(0.2), 700), true, "NaN breadth fails closed even when the BTC trend is on");
  assert.equal(regimeRiskOff(f, { ...reg(0.5), regimeFilter: { ...reg(0.5).regimeFilter, enabled: false } }, t), false);
  validateCryptoSpec(reg(0.5));
});

/** v1 (PR #157) seed, the 173x/yr live baseline, expressed in the v2 schema (no hysteresis / min hold). */
const V1_SEED: CryptoStrategySpec = {
  ...DEFAULT_CRYPTO_SEED_SPEC,
  terms: [
    { feature: "mom_168h", weight: 1 },
    { feature: "mom_24h", weight: 0.5 },
  ],
  rebalanceEveryBars: 24,
  minRebalanceDelta: 0.1,
  rankHysteresis: 0,
  minHoldBars: 0,
  regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0, breadthThreshold: null },
  stop: { mode: "trailing", pct: 0.15 },
};

test("full-size dry run (12 pairs x 19,608 1h bars, 5 folds): the low-turnover seed trades far less than the v1 seed", () => {
  const d = syntheticColumnar({ bars: 19_608, seed: 23 });
  const f = computeCryptoFeatures(d);
  const lo = evaluateCryptoSpec(d, f, DEFAULT_CRYPTO_SEED_SPEC, CFG).metrics;
  const v1 = evaluateCryptoSpec(d, f, V1_SEED, CFG).metrics;
  assert.equal(lo.folds, 5);
  assert.equal(lo.embargoBars, 1442);
  assert.ok(lo.barsEvaluated >= 5 * 2400, `bars evaluated ${lo.barsEvaluated}`);
  assert.ok(lo.annualizedTurnover < 30, `low-turnover seed ${lo.annualizedTurnover}x/yr`);
  assert.ok(lo.annualizedTurnover < v1.annualizedTurnover / 3, `${lo.annualizedTurnover} vs v1 ${v1.annualizedTurnover}`);
  assert.ok(lo.annualizedTurnover < 173);
  console.log(`# dry-run annualizedTurnover: low-turnover seed ${lo.annualizedTurnover.toFixed(2)}x/yr vs v1 seed ${v1.annualizedTurnover.toFixed(2)}x/yr`);
});

/**
 * M1 fixtures: BTC + 3 crashers (ETH / SOL / XRP) rise together and are held equally (topK 4 of 5; ADA is the laggard).
 * The crashers fall 40% at bar 450 (stops exit them), leaving only BTC at ~0.36 invested.
 */
const M1_PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "ADA-USD"];
const M1_SLOPE: Record<string, number> = { "BTC-USD": 7.5, "ETH-USD": 7, "SOL-USD": 6.5, "XRP-USD": 6, "ADA-USD": 0.5 };
function m1Data(btc: (i: number) => number) {
  const crash = (p: string) => (i: number) => (i < 450 ? 100 + M1_SLOPE[p]! * i * 0.01 : (100 + M1_SLOPE[p]! * 450 * 0.01) * 0.6);
  const ada = (i: number) => 100 + M1_SLOPE["ADA-USD"]! * Math.min(i, 450) * 0.01;
  const d = syntheticColumnar({ pairs: M1_PAIRS, bars: 900, path: { "BTC-USD": btc, "ETH-USD": crash("ETH-USD"), "SOL-USD": crash("SOL-USD"), "XRP-USD": crash("XRP-USD"), "ADA-USD": ada } });
  return { d, f: computeCryptoFeatures(d), btc: d.pairs.indexOf("BTC-USD") };
}
const M1_SPEC: CryptoStrategySpec = {
  ...BASE,
  terms: [{ feature: "mom_12h", weight: 1 }],
  topK: 4,
  maxSingleWeight: 1,
  positiveScoreOnly: false,
  rebalanceEveryBars: 168,
  minRebalanceDelta: 0.4,
  regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0, breadthThreshold: null },
  stop: { mode: "trailing", pct: 0.3 },
};
const M1_WINDOW = { fromBar: 400, toBar: 899 };
const investedAt = (r: { weightsAt?: (b: number) => number[] }, t: number): number => r.weightsAt!(t).reduce((a, x) => a + x, 0);

test("M1: a risk-off exit to cash is never blocked by minRebalanceDelta, even when only ~0.36 is invested after stops", () => {
  // BTC rises to bar 480 then falls: the 168h trend is negative at the 568 (= 400 + 168) rebalance
  const { d, f, btc } = m1Data((i) => (i < 480 ? 100 + 0.04 * i : 119.2 - 0.1 * (i - 480)));
  const spec = M1_SPEC;
  const r = simulateCryptoWindow(d, f, spec, CFG, M1_WINDOW, { keepWeights: true });
  assert.ok(investedAt(r, 401) > 0.95, "fully invested after the first rebalance");
  const mid = investedAt(r, 560);
  assert.ok(mid > 0.25 && mid < 0.4, `after the stops only BTC is held: ${mid}`);
  assert.ok(r.stopExits >= 3, `stopExits ${r.stopExits}`);
  assert.ok(regimeRiskOff(f, spec, 568), "risk-off at the 568 rebalance");
  assert.ok(targetWeightsAt(d, f, spec, 568).riskOff);
  assert.ok(mid < spec.minRebalanceDelta, "the band alone would have skipped this exit");
  assert.equal(investedAt(r, 569), 0, "exited to 0% invested at open(569)");
  assert.ok(Math.abs(r.cashWeightAt!(569) - 1) < 1e-12 && r.weightsAt!(569)[btc] === 0, "100% cash");
  // the band still damps invested -> invested rebalances: with the regime off the same bar trades nothing
  const calm = simulateCryptoWindow(d, f, { ...spec, regimeFilter: { ...spec.regimeFilter, enabled: false } }, CFG, M1_WINDOW, { keepWeights: true });
  assert.ok(investedAt(calm, 569) > 0.25, "regime off + band 0.40: the same rebalance stays skipped");
  // B1 and the cash identity still hold on every bar
  for (let t = M1_WINDOW.fromBar; t <= M1_WINDOW.toBar; t += 1) assert.ok(Math.abs(r.weightsAt!(t).reduce((a, x) => a + x, 0) + r.cashWeightAt!(t) - 1) < 1e-12 && r.cashWeightAt!(t) >= -1e-15);
});

test("M1: an all-zero (non risk-off) target also bypasses the band; a non-cash target inside the band is still skipped", () => {
  // BTC goes flat with everything else after bar 450: every score ties at 0, so positiveScoreOnly leaves no pick
  const { d, f } = m1Data((i) => 100 + 7.5 * Math.min(i, 450) * 0.01);
  const spec: CryptoStrategySpec = { ...M1_SPEC, positiveScoreOnly: true, regimeFilter: { ...M1_SPEC.regimeFilter, enabled: false } };
  const { riskOff, target } = targetWeightsAt(d, f, spec, 568);
  assert.equal(riskOff, false);
  assert.ok(target.every((x) => x === 0), "no positive score: empty target");
  const r = simulateCryptoWindow(d, f, spec, CFG, M1_WINDOW, { keepWeights: true });
  const mid = investedAt(r, 560);
  assert.ok(mid > 0.25 && mid < 0.4, `only BTC held after the stops: ${mid}`);
  assert.equal(investedAt(r, 569), 0, "empty target exits to cash despite delta < minRebalanceDelta");
  const keep = simulateCryptoWindow(d, f, { ...spec, positiveScoreOnly: false }, CFG, M1_WINDOW, { keepWeights: true });
  assert.ok(investedAt(keep, 569) > 0.25, "a non-cash target inside the band is still skipped");
});

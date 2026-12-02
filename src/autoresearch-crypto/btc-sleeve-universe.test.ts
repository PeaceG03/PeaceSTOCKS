// BTC core sleeve / partial risk-off, slower cadence + wider hysteresis, the opt-in v2 universe, and point-in-time
// listing eligibility. Defaults (keys omitted / 0) must keep every existing hash and simulation bit-identical.
import assert from "node:assert/strict";
import test from "node:test";
import { BENCHMARK_PAIR, minHistoryBars, PAIR_PATTERN, UNIVERSE } from "./config";
import { computeCryptoFeatures } from "./features";
import { CRYPTO_MUTATION_OPS, applyCryptoMutation, isCryptoOpEligible, trialRng } from "./mutator";
import { CRYPTO_SEED_TEMPLATES } from "./seeds";
import { rankPairsAt, simulateCryptoWindow, targetWeightsAt } from "./simulator";
import { canonicalizeCryptoSpec, DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";
import { resolveUniverse, UNIVERSE_V2 } from "./universe";

/** Frozen exploratory candidates (dev ledger artifacts, trialSeq 364 and 100): their hashes must never move. */
const SEQ364: CryptoStrategySpec = {
  version: 1,
  terms: [
    { feature: "atr_pullback_72h", weight: 0.75 },
    { feature: "rsi_rev_24h", weight: 0.5 },
  ],
  topK: 4,
  weighting: "equal",
  maxSingleWeight: 0.4,
  positiveScoreOnly: false,
  rebalanceEveryBars: 168,
  minRebalanceDelta: 0.2,
  rankHysteresis: 3,
  minHoldBars: 72,
  regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0.02, breadthThreshold: null },
  stop: { mode: "fixed", pct: 0.2 },
};
const SEQ100: CryptoStrategySpec = {
  version: 1,
  terms: [
    { feature: "mom_24h", weight: -0.5 },
    { feature: "rsi_rev_24h", weight: 1 },
    { feature: "vol_adj_mom_720h", weight: -0.5 },
  ],
  topK: 4,
  weighting: "equal",
  maxSingleWeight: 0.4,
  positiveScoreOnly: false,
  rebalanceEveryBars: 72,
  minRebalanceDelta: 0.15,
  rankHysteresis: 3,
  minHoldBars: 72,
  regimeFilter: { enabled: true, feature: "btc_trend_1440h", threshold: 0.02, breadthThreshold: null },
  stop: { mode: "trailing", pct: 0.2 },
};
const H364 = "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678";
const H100 = "bc184b4d8359b5c5ea9496db8fabb04dd4c02596c6e3a8c4ed004d22b536e64f";

test("backward compatibility: seq364 / seq100 hashes unchanged; explicit 0 BTC keys canonicalize away (same hash)", () => {
  assert.equal(hashCryptoSpec(SEQ364), H364);
  assert.equal(hashCryptoSpec(SEQ100), H100);
  assert.equal(hashCryptoSpec({ ...SEQ364, btcCoreWeight: 0, riskOffBtcWeight: 0 }), H364);
  assert.deepEqual(Object.keys(canonicalizeCryptoSpec({ ...SEQ100, btcCoreWeight: 0 })).sort(), Object.keys(SEQ100).sort());
  assert.notEqual(hashCryptoSpec({ ...SEQ364, btcCoreWeight: 0.2 }), H364);
  assert.equal(hashCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC }), hashCryptoSpec(CRYPTO_SEED_TEMPLATES[0]!.spec));
});

test("spec bounds: BTC keys in [0, 0.5]; partial risk-off needs the regime gate; 240h cadence and hysteresis 4 / 6 accepted", () => {
  for (const v of [-0.01, 0.51, Number.NaN, "0.2"]) {
    assert.throws(() => validateCryptoSpec({ ...SEQ364, btcCoreWeight: v }), /btcCoreWeight/u, String(v));
    assert.throws(() => validateCryptoSpec({ ...SEQ364, riskOffBtcWeight: v }), /riskOffBtcWeight/u, String(v));
  }
  assert.throws(() => validateCryptoSpec({ ...SEQ364, riskOffBtcWeight: 0.2, regimeFilter: { ...SEQ364.regimeFilter, enabled: false } }), /riskOffBtcWeight-needs-regimeFilter/u);
  assert.throws(() => validateCryptoSpec({ ...SEQ364, btcCore: 0.2 }), /keys/u);
  for (const r of [240, 336] as const) validateCryptoSpec({ ...SEQ364, rebalanceEveryBars: r });
  for (const h of [4, 6] as const) validateCryptoSpec({ ...SEQ364, rankHysteresis: h });
  assert.throws(() => validateCryptoSpec({ ...SEQ364, rankHysteresis: 5 }), /rankHysteresis/u);
  // the mutator reaches the new keys / values, bounded
  for (const op of ["adjust_btc_core", "adjust_risk_off_btc"] as const) {
    assert.ok((CRYPTO_MUTATION_OPS as readonly string[]).includes(op));
    for (let s = 0; s < 20; s += 1) {
      const c = canonicalizeCryptoSpec(applyCryptoMutation(SEQ364, op, trialRng(s, 1)));
      const v = op === "adjust_btc_core" ? c.btcCoreWeight : c.riskOffBtcWeight;
      assert.ok(v === undefined || (v > 0 && v <= 0.5), `${op} ${v}`);
    }
  }
  assert.equal(isCryptoOpEligible({ ...SEQ364, regimeFilter: { ...SEQ364.regimeFilter, enabled: false } }, "adjust_risk_off_btc"), false);
  const slow = CRYPTO_SEED_TEMPLATES.filter((t) => t.name.startsWith("btc_core_slow_"));
  assert.equal(slow.length, 2);
  for (const t of slow) assert.ok((t.spec.btcCoreWeight ?? 0) > 0 && (t.spec.riskOffBtcWeight ?? 0) > 0 && t.spec.rebalanceEveryBars >= 240 && t.spec.rankHysteresis >= 4, t.name);
});

const PAIRS = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "ADA-USD"];
const CFG = { costBpsPerSide: 50, executionDelayBars: 1 };

test("defaults are bit-identical: omitted vs explicit-0 BTC keys give the exact same simulation", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 2200, seed: 3 });
  const f = computeCryptoFeatures(d);
  const w = { fromBar: 1500, toBar: 2199 };
  for (const spec of [SEQ364, SEQ100]) {
    const a = simulateCryptoWindow(d, f, spec, CFG, w, { keepWeights: true });
    const b = simulateCryptoWindow(d, f, { ...spec, btcCoreWeight: 0, riskOffBtcWeight: 0 }, CFG, w, { keepWeights: true });
    assert.deepEqual([...a.net], [...b.net]);
    assert.equal(a.trades, b.trades);
    // the observer is passive: same trace with and without it
    let seen = 0;
    const c = simulateCryptoWindow(d, f, spec, CFG, w, { observe: () => (seen += 1) });
    assert.deepEqual([...a.net], [...c.net]);
    assert.equal(seen, w.toBar - w.fromBar + 1);
  }
});

test("BTC core sleeve (risk-on) and partial risk-off: BTC carries exactly the configured weight; sums stay <= 1", () => {
  const d = syntheticColumnar({ pairs: PAIRS, bars: 2200, seed: 5 });
  const f = computeCryptoFeatures(d);
  const b = d.pairs.indexOf(BENCHMARK_PAIR);
  const on: CryptoStrategySpec = { ...SEQ364, topK: 3, maxSingleWeight: 0.4, regimeFilter: { ...SEQ364.regimeFilter, enabled: false }, btcCoreWeight: 0.3 };
  const t = 2000;
  const { target } = targetWeightsAt(d, f, on, t);
  const ranked = rankPairsAt(d, f, on, t).ranked.slice(0, 3);
  const sleeveBtc = ranked.includes(b) ? Math.min(0.4, 0.7 / 3) : 0;
  assert.ok(Math.abs(target[b]! - (0.3 + sleeveBtc)) < 1e-12, `btc ${target[b]}`);
  assert.ok(target.reduce((a, x) => a + x, 0) <= 1 + 1e-12);
  // risk-off (threshold above any trend) -> only the partial BTC weight remains
  const off: CryptoStrategySpec = { ...SEQ364, regimeFilter: { ...SEQ364.regimeFilter, threshold: 0.1 }, riskOffBtcWeight: 0.2 };
  const r = targetWeightsAt(d, f, off, t);
  assert.equal(r.riskOff, true);
  assert.deepEqual(r.target.map((x, i) => (i === b ? x : x === 0)), r.target.map((_, i) => (i === b ? 0.2 : true)));
  // a stopped BTC is never re-targeted by the sleeve
  const stopped = targetWeightsAt(d, f, off, t, { drift: new Array(d.pairs.length).fill(0), ageBars: new Array(d.pairs.length).fill(Number.NaN), stopped: new Set([b]) });
  assert.equal(stopped.target[b], 0);
  // in a full simulation the core shows up as a persistent BTC weight; without it, no core
  const w = { fromBar: 1500, toBar: 2199 };
  const sim = simulateCryptoWindow(d, f, { ...on, stop: { mode: "none", pct: 0.2 } }, CFG, w, { keepWeights: true });
  let minBtc = 1;
  for (let k = 2; k <= w.toBar - w.fromBar; k += 1) minBtc = Math.min(minBtc, sim.weightsAt!(w.fromBar + k)[b]!);
  assert.ok(minBtc > 0.2, `BTC core held throughout (min ${minBtc})`);
});

test("BTC core + protected alts cannot sum over 1 (no negative target cash)", () => {
  const t = 2000;
  const d = syntheticColumnar({
    pairs: PAIRS,
    bars: 2200,
    seed: 5,
    missing: { "ETH-USD": [t], "SOL-USD": [t], "XRP-USD": [t], "ADA-USD": [t] },
  });
  const f = computeCryptoFeatures(d);
  const b = d.pairs.indexOf(BENCHMARK_PAIR);
  const spec: CryptoStrategySpec = {
    ...SEQ364,
    topK: 4,
    maxSingleWeight: 0.4,
    minHoldBars: 72,
    regimeFilter: { ...SEQ364.regimeFilter, enabled: false },
    btcCoreWeight: 0.5,
  };
  const n = d.pairs.length;
  const drift = new Array<number>(n).fill(0);
  const ageBars = new Array<number>(n).fill(Number.NaN);
  for (let i = 0; i < n; i += 1) if (i !== b) {
    drift[i] = 0.25;
    ageBars[i] = 10;
  }
  assert.equal(drift.filter((x) => x === 0.25).length, 4);
  const { target, riskOff } = targetWeightsAt(d, f, spec, t, { drift, ageBars, stopped: new Set() });
  assert.equal(riskOff, false);
  const sum = target.reduce((a, x) => a + x, 0);
  assert.ok(sum <= 1 + 1e-12, `sum ${sum}`);
  const cash = 1 - sum;
  assert.ok(cash >= -1e-12, `target cash ${cash}`);
  assert.ok(target[b]! <= 1e-12, `BTC core must be capped to fit, got ${target[b]}`);
  for (let i = 0; i < n; i += 1) if (i !== b) assert.ok(Math.abs(target[i]! - 0.25) < 1e-12, `${d.pairs[i]} ${target[i]}`);
});

test("point-in-time listing eligibility: a pair listed mid-window is never ranked or held before listing + warm-up; no forward fill", () => {
  const LIST = 1200;
  const d = syntheticColumnar({ pairs: PAIRS, bars: 2400, seed: 9, listedAt: { "SOL-USD": LIST }, missing: { "XRP-USD": [1900, 1901] } });
  const f = computeCryptoFeatures(d);
  const sol = d.pairs.indexOf("SOL-USD");
  const xrp = d.pairs.indexOf("XRP-USD");
  assert.equal(d.columns[sol]!.firstValidBarIndex, LIST);
  const spec: CryptoStrategySpec = { ...SEQ100, topK: 5, maxSingleWeight: 0.4, regimeFilter: { ...SEQ100.regimeFilter, enabled: false } };
  const hist = minHistoryBars(d.granularity);
  let firstEligible = -1;
  for (let t = 1000; t < 2400; t += 1) {
    const { eligible } = rankPairsAt(d, f, spec, t);
    if (eligible.includes(sol)) {
      firstEligible = t;
      break;
    }
  }
  // listing + MIN_HISTORY and the longest term lookback (vol_adj_mom_720h) must both have elapsed
  assert.ok(firstEligible >= LIST + Math.max(hist, 720), `first eligible ${firstEligible}`);
  for (const t of [1900, 1901]) assert.ok(!rankPairsAt(d, f, spec, t).eligible.includes(xrp), `no forward fill at ${t}`);
  assert.ok(Number.isNaN(d.columns[xrp]!.close[1900]!));
  const sim = simulateCryptoWindow(d, f, { ...spec, rebalanceEveryBars: 24, minRebalanceDelta: 0 }, CFG, { fromBar: 1000, toBar: 2399 }, { keepWeights: true });
  for (let t = 1000; t <= firstEligible; t += 1) assert.equal(sim.weightsAt!(t)[sol], 0, `never held at ${t}`);
});

test("universes: v1 stays the 12-pair ledger universe; v2 is 26 unique, well-formed pairs that include v1 and the benchmark", () => {
  assert.equal(UNIVERSE.length, 12);
  assert.equal(resolveUniverse("v1"), UNIVERSE);
  assert.equal(UNIVERSE_V2.length, 26);
  assert.equal(new Set(UNIVERSE_V2).size, 26);
  for (const p of UNIVERSE) assert.ok((UNIVERSE_V2 as readonly string[]).includes(p), p);
  for (const p of UNIVERSE_V2) assert.match(p, PAIR_PATTERN);
  assert.ok((UNIVERSE_V2 as readonly string[]).includes(BENCHMARK_PAIR));
  assert.ok(!(UNIVERSE_V2 as readonly string[]).includes("MATIC-USD"), "renamed / delisted pairs are not in the list");
  assert.throws(() => resolveUniverse("v3"), /CRYPTO_UNIVERSE:unknown/u);
});

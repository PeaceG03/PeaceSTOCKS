// PR #177: the paper picker reflects exitOnRegimeOff / maxBtcDrawdown720h (REGIME_RISK_OFF_EXIT), and the four frozen candidates are untouched.
import assert from "node:assert/strict";
import test from "node:test";
import { UNIVERSE } from "../autoresearch-crypto/config";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures, type CryptoFeatureSet } from "../autoresearch-crypto/features";
import { regimeRiskOff, simulateCryptoWindow } from "../autoresearch-crypto/simulator";
import { canonicalizeCryptoSpec, hashCryptoSpec, type CryptoStrategySpec } from "../autoresearch-crypto/spec";
import { CANDIDATE_IDS, FROZEN_CANDIDATES, resolveCandidate, type ResolvedCandidate } from "./candidates";
import { assertPaperSummary, renderPickSheetMarkdown, runCryptoPaperPicker, type PickerRun } from "./picker";
import { buildWindowColumnar } from "./scanner";
import { HOUR_MS, PAPER_ZONE_FROM_MS, resolveCost, resolveEngine, WARMUP_HOURS } from "./stamps";
import { candlesFor } from "./test-fixtures";

const PAIRS = UNIVERSE.slice(0, 6);
const INCEPTION = PAPER_ZONE_FROM_MS;
const START = INCEPTION - WARMUP_HOURS * HOUR_MS;
const END = INCEPTION + 900 * HOUR_MS;
const data: CryptoColumnar = buildWindowColumnar({ startMs: START, endMs: END, candlesByPair: Object.fromEntries(PAIRS.map((p, k) => [p, candlesFor(p, k, START, END)])) });
const features: CryptoFeatureSet = computeCryptoFeatures(data);
const cost = resolveCost(undefined);
const engine = resolveEngine(cost);

const BASE: CryptoStrategySpec = {
  version: 1,
  terms: [{ feature: "mom_24h", weight: 1 }],
  topK: 2,
  weighting: "equal",
  maxSingleWeight: 0.5,
  positiveScoreOnly: false,
  rebalanceEveryBars: 168,
  minRebalanceDelta: 0,
  rankHysteresis: 0,
  minHoldBars: 168,
  regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0.02, breadthThreshold: null },
  stop: { mode: "none", pct: 0.1 },
};
const withRegime = (extra: Partial<CryptoStrategySpec["regimeFilter"]>): CryptoStrategySpec => ({ ...BASE, regimeFilter: { ...BASE.regimeFilter, ...extra } });
const cand = (spec: CryptoStrategySpec): ResolvedCandidate => ({ candidateId: "custom_test", strategyHash: "a".repeat(64), spec, universe: "v1", frozen: false });
const run = (spec: CryptoStrategySpec, bar: number): PickerRun => runCryptoPaperPicker({ data, features, candidate: cand(spec), asOfMs: INCEPTION + bar * HOUR_MS, inceptionMs: INCEPTION, cost, engine });

test("exitOnRegimeOff: an off-cadence risk-off as-of bar queues SELL / REGIME_RISK_OFF_EXIT to cash; without the flag the same bar only HOLDs", () => {
  const on = withRegime({ exitOnRegimeOff: true });
  const off = withRegime({});
  let hit = -1;
  for (let bar = 1; bar <= 700 && hit < 0; bar += 1) {
    const r = run(on, bar);
    if (r.sheet.regimeExit === true) hit = bar;
  }
  assert.ok(hit > 0, "an exit bar exists");
  const a = run(on, hit);
  const b = run(off, hit);
  assert.equal(a.sheet.regime, "RISK_OFF_CASH");
  assert.equal(a.sheet.rebalanceDue, false, "off the rebalance cadence");
  assert.equal(a.sheet.rebalanceApplied, false);
  const sells = a.sheet.picks.filter((p) => p.action === "SELL");
  assert.ok(sells.length > 0);
  for (const p of a.sheet.picks) {
    assert.equal(p.targetWeight, 0);
    if (p.action === "SELL") assert.equal(p.reason, "REGIME_RISK_OFF_EXIT");
  }
  assert.equal(a.summary.investedWeightAfter, 0);
  assert.equal(a.summary.cashWeightAfter, 1);
  assert.equal(a.sheet.fillBarUtc, new Date(INCEPTION + (hit + 1) * HOUR_MS).toISOString().replace(".000Z", "Z"), "fills at the next open (1-bar delay)");
  assert.ok(a.sheet.estFeesUsd > 0 && sells.every((p) => Math.abs(p.estFeeUsd - Math.abs(p.tradeUsd) * 0.005) < 0.011), "50 bps/side fee on the exit");
  assert.ok(b.sheet.picks.every((p) => p.action === "HOLD" && p.reason === "NOT_REBALANCE_BAR"), "flag off: nothing happens between rebalances");
  assert.equal(b.sheet.regimeExit, undefined);
  assert.match(renderPickSheetMarkdown(a.sheet), /Exit on regime-off: YES/u);
  assertPaperSummary(a.summary);
  // the engine replay agrees: the next bar's sheet is flat in cash (the exit really fills at open(t + 1))
  const next = run(on, hit + 1);
  assert.equal(next.summary.investedWeightBefore, 0);
  assert.equal(next.sheet.cashUsd, next.sheet.equityUsd);
  assert.ok(next.sheet.picks.every((p) => p.action === "HOLD" || p.currentWeight === 0));
});

test("maxBtcDrawdown720h: the picker regime is RISK_OFF_CASH with the breaker tripped while the BTC trend alone is risk-on", () => {
  const breaker = withRegime({ maxBtcDrawdown720h: -0.12 });
  let seen = 0;
  for (let bar = 24; bar <= 700; bar += 24) {
    const r = run(breaker, bar);
    const plain = run(withRegime({}), bar);
    assert.ok(r.sheet.drawdownBreaker && r.sheet.drawdownBreaker.maxBtcDrawdown720h === -0.12);
    if (plain.sheet.regime === "RISK_ON" && r.sheet.drawdownBreaker.tripped) {
      seen += 1;
      assert.equal(r.sheet.regime, "RISK_OFF_CASH");
      assert.ok(r.sheet.btcDrawdown720h! < -0.12);
      assert.ok(r.sheet.btcTrend.value! >= r.sheet.btcTrend.threshold);
    } else if (!r.sheet.drawdownBreaker.tripped) assert.equal(r.sheet.regime, plain.sheet.regime);
    assert.equal(plain.sheet.drawdownBreaker, undefined);
  }
  assert.ok(seen > 0, "the fixture has a bounce inside a drawdown");
});

test("the engine's own step-5b exit and the picker agree: a replay that continues past the exit bar is flat at t + 1", () => {
  const on = withRegime({ exitOnRegimeOff: true });
  const g = (INCEPTION - START) / HOUR_MS;
  let hit = -1;
  for (let bar = 1; bar <= 700 && hit < 0; bar += 1) if (run(on, bar).sheet.regimeExit === true) hit = bar;
  const tr = simulateCryptoWindow(data, features, on, engine, { fromBar: g, toBar: g + hit + 3 }, { keepWeights: true });
  assert.ok(tr.weightsAt!(g + hit).some((x) => x > 0));
  assert.ok(tr.weightsAt!(g + hit + 1).every((x) => x === 0));
});

test("zero drift on the four frozen candidates: exact hashes, canonical specs without the new optional keys, same tokens", () => {
  assert.deepEqual([...CANDIDATE_IDS], ["crypto_seq364", "crypto_seq100", "crypto_seq387", "crypto_v2_seq390", "crypto_v2_def_seq308", "crypto_btc_trend_cash", "crypto_btc_core_def_alts", "crypto_dual_mom_majors", "crypto_v2_def_seq308_weekly"]);
  const pins: Record<string, [string, string]> = { crypto_seq364: ["08ad3ce7", "3678"], crypto_seq100: ["bc184b4d", "e64f"], crypto_seq387: ["e29c602a", "0835"], crypto_v2_seq390: ["ae471fa3", "15e4"] };
  for (const c of FROZEN_CANDIDATES.filter((x) => x.id in pins)) {
    const [head, tail] = pins[c.id]!;
    assert.ok(c.strategyHash.startsWith(head) && c.strategyHash.endsWith(tail), `${c.id} ${c.strategyHash}`);
    assert.equal(hashCryptoSpec(c.spec), c.strategyHash);
    assert.equal(JSON.stringify(canonicalizeCryptoSpec(c.spec)), JSON.stringify(c.spec));
    assert.ok(!("maxBtcDrawdown720h" in c.spec.regimeFilter) && !("exitOnRegimeOff" in c.spec.regimeFilter), c.id);
    assert.equal(resolveCandidate({ candidate: c.id }).strategyHash, c.strategyHash);
  }
});

test("picker + anti-whipsaw controls: the sheet regime is the engine's stateful regime, and a stop-cooled pair is never BUY-ed inside its cooldown", () => {
  const g = (INCEPTION - START) / HOUR_MS;
  // regime memory: sheet regime === regimeRiskOff (buffer + cooldown) at every as-of bar, and the memory really bites somewhere
  const mem = withRegime({ regimeExitBuffer: 0.04, regimeCooldownBars: 48 });
  const plain = withRegime({});
  let differs = 0;
  for (let bar = 1; bar <= 600; bar += 7) {
    const r = run(mem, bar);
    assert.equal(r.sheet.regime === "RISK_OFF_CASH", regimeRiskOff(features, mem, g + bar), `bar ${bar}`);
    if (regimeRiskOff(features, mem, g + bar) !== regimeRiskOff(features, plain, g + bar)) differs += 1;
  }
  assert.ok(differs > 0, "the buffer / cooldown change the regime on this fixture");
  // stop cooldown: a pair with STOP_EXIT at as-of bar b is not BUY-ed at any as-of bar in (b, b + 96)
  const stopSpec = (cd: number): CryptoStrategySpec => ({
    ...BASE,
    terms: [{ feature: "mom_24h", weight: -1 }],
    rebalanceEveryBars: 24,
    minHoldBars: 0,
    regimeFilter: { enabled: false, feature: "btc_trend_168h", threshold: 0, breadthThreshold: null },
    stop: { mode: "fixed", pct: 0.1 },
    ...(cd ? { stopCooldownBars: cd } : {}),
  });
  const firstStops = new Map<string, number>();
  for (let bar = 1; bar <= 800; bar += 1)
    for (const p of run(stopSpec(96), bar).sheet.picks) if (p.action === "STOP_EXIT" && !firstStops.has(p.pair)) firstStops.set(p.pair, bar);
  assert.ok(firstStops.size > 0, "fixture produces stop exits");
  let rebuyWithoutCooldown = 0;
  for (const [pair, b] of firstStops)
    for (let bar = b + 1; bar < b + 96 && bar <= 800; bar += 1) {
      const withCd = run(stopSpec(96), bar).sheet.picks.find((p) => p.pair === pair);
      assert.ok(!withCd || withCd.action !== "BUY", `${pair} cooled at ${bar}`);
      const without = run(stopSpec(0), bar).sheet.picks.find((p) => p.pair === pair);
      if (without?.action === "BUY") rebuyWithoutCooldown += 1;
    }
  assert.ok(rebuyWithoutCooldown > 0, "without the cooldown the same pair is bought again (the check is not vacuous)");
});

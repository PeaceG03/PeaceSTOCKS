// crypto_v2_def_seq308: the best trial (trialSeq 308) of the first post-whipsaw-controls `profile=defensive` 26-pair v2 dev search (run 47007048557).
// Exact canonical hash + verbatim artifact spec, defaultUniverse v2, stamps, paper-forward only (NOT eligible for the spent sealed holdout),
// workflow registration (picker only), docs row, and picker-vs-engine parity.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { assertDefensiveSpec } from "../autoresearch-crypto/defensive";
import { CRYPTO_SEED_TEMPLATES, DEFENSIVE_SEED_TEMPLATES } from "../autoresearch-crypto/seeds";
import { regimeRiskOff, simulateCryptoWindow } from "../autoresearch-crypto/simulator";
import { canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec } from "../autoresearch-crypto/spec";
import { resolveUniverse, UNIVERSE_V2 } from "../autoresearch-crypto/universe";
import { assertDispatchOnly, workflowCode, workflowTriggers } from "../autoresearch-workflow-policy";
import { CANDIDATE_IDS, assertFrozenCandidates, frozenCandidate, FROZEN_CANDIDATES, resolveCandidate, unsealTokenFor, type FrozenCandidate } from "./candidates";
import { assertHoldoutRequest, runCryptoHoldout } from "./holdout";
import { runCryptoPaperPicker } from "./picker";
import { buildWindowColumnar } from "./scanner";
import { HOUR_MS, PAPER_ZONE_FROM_MS, resolveCost, resolveEngine, WARMUP_HOURS } from "./stamps";
import { candlesFor, fakeCoinbase } from "./test-fixtures";

const ID = "crypto_v2_def_seq308";
const H308 = "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8";
/** The `spec` of trialSeq 308 in the run 47007048557 new-trials.jsonl artifact, byte for byte. */
const SPEC308_JSON =
  '{"version":1,"terms":[{"feature":"breakout_336h","weight":0.75},{"feature":"rel_btc_168h","weight":-0.5},{"feature":"vol_168h","weight":-0.5}],"topK":3,"weighting":"equal","maxSingleWeight":0.4,"positiveScoreOnly":false,"rebalanceEveryBars":336,"minRebalanceDelta":0.2,"rankHysteresis":0,"minHoldBars":240,"regimeFilter":{"enabled":true,"feature":"btc_dd_720h","threshold":-0.12,"breadthThreshold":null,"maxBtcDrawdown720h":-0.1,"exitOnRegimeOff":true,"regimeExitBuffer":0.04,"regimeCooldownBars":48},"stop":{"mode":"trailing","pct":0.1},"stopCooldownBars":72}';

test("crypto_v2_def_seq308: registered with the exact canonical hash of the artifact spec (trialSeq 308, run 47007048557)", () => {
  const c = frozenCandidate(ID);
  assert.equal(c.strategyHash, H308);
  assert.equal(hashCryptoSpec(c.spec), H308);
  const fromArtifact = canonicalizeCryptoSpec(validateCryptoSpec(JSON.parse(SPEC308_JSON) as unknown));
  assert.equal(JSON.stringify(fromArtifact), SPEC308_JSON, "the artifact spec is canonical");
  assert.equal(JSON.stringify(c.spec), SPEC308_JSON, "registered verbatim");
  assert.equal(hashCryptoSpec(fromArtifact), H308);
  assert.equal(c.trialSeq, 308);
  assert.equal(c.sourceRunId, "47007048557");
  assertDefensiveSpec(c.spec); // it is a defensive-profile spec: 100% cash risk-off, mandatory stop + bear regime
  assert.equal(c.spec.riskOffBtcWeight, undefined);
  assert.ok((CANDIDATE_IDS as readonly string[]).includes(ID));
  assert.equal(FROZEN_CANDIDATES.length, CANDIDATE_IDS.length);
  assert.equal(FROZEN_CANDIDATES[4]!.id, ID, "registered after the four earlier candidates; the principled-prior candidates follow it");
});

test("no defensive (or standard) seed hash matches crypto_v2_def_seq308 or any other registered candidate", () => {
  const frozen = new Set(FROZEN_CANDIDATES.map((c) => c.strategyHash));
  assert.ok(frozen.has(H308));
  assert.equal(frozen.size, CANDIDATE_IDS.length);
  for (const t of [...DEFENSIVE_SEED_TEMPLATES, ...CRYPTO_SEED_TEMPLATES]) {
    const h = hashCryptoSpec(t.spec);
    assert.ok(!frozen.has(h), `${t.name} reuses ${h.slice(0, 8)}`);
  }
});

test("crypto_v2_def_seq308: v2 default universe, exploratory / paper-only stamps, never proven, not eligible for the spent holdout", () => {
  const c = frozenCandidate(ID);
  assert.equal(c.defaultUniverse, "v2");
  assert.equal(c.universe, "v2");
  assert.deepEqual(
    [c.proven, c.exploratory, c.paperOnly, c.delistedCoverage, c.survivorshipDisclosure, c.mode, c.devDecision, c.venue],
    [false, true, true, "MISSING", true, "PAPER_SHADOW_ONLY", "EXPLORATORY_REJECT_GATE", "COINBASE_EXCHANGE_PUBLIC"],
  );
  assert.deepEqual(c.devEvalConfig, { granularity: 3600, costBpsPerSide: 50, executionDelayBars: 1, untradedEndPenaltyBps: 50 });
  assert.equal(c.holdoutEligible, false);
  const r = resolveCandidate({ candidate: ID });
  assert.deepEqual([r.candidateId, r.strategyHash, r.universe, r.frozen], [ID, H308, "v2", true]);
  assert.equal(resolveUniverse(r.universe).length, 26);
  assert.equal(resolveCandidate({ candidate: ID, universe: "v1" }).universe, "v1", "--universe still overrides");
  assert.equal(resolveCandidate({ candidate: ID, expectedHash: H308 }).strategyHash, H308);
  assert.throws(() => resolveCandidate({ candidate: ID, expectedHash: "a".repeat(64) }), /expected-hash-mismatch/u);
  // older candidates, their hashes and their eligibility are untouched
  for (const [id, h] of [
    ["crypto_seq364", "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678"],
    ["crypto_seq100", "bc184b4d8359b5c5ea9496db8fabb04dd4c02596c6e3a8c4ed004d22b536e64f"],
    ["crypto_seq387", "e29c602a0f31ace179d46533ee401b75f5717ff614edec2fb5663ddb8ef90835"],
    ["crypto_v2_seq390", "ae471fa37eea7f5d9a773dad9e17fa51fef4067cfbdcb5f951ee5b7e812415e4"],
  ] as const) {
    assert.equal(frozenCandidate(id).strategyHash, h);
    assert.equal(frozenCandidate(id).holdoutEligible, undefined);
  }
  // fails closed on any drift
  const bad = (f: (x: FrozenCandidate) => void): FrozenCandidate => {
    const x = JSON.parse(JSON.stringify(c)) as FrozenCandidate;
    f(x);
    return x;
  };
  assert.throws(() => assertFrozenCandidates([bad((x) => (x.spec.regimeFilter.regimeCooldownBars = 24))]), /hash-mismatch/u);
  assert.throws(() => assertFrozenCandidates([bad((x) => (x.proven = true as unknown as false))]), /stamps/u);
  assert.throws(() => assertFrozenCandidates([bad((x) => (x.defaultUniverse = "v1"))]), /default-universe/u);
});

test("crypto_v2_def_seq308: the sealed holdout refuses it even with its own unseal token, before any fetch", async () => {
  const token = unsealTokenFor(H308);
  assert.equal(token, "UNSEAL-CRYPTO-77B6F920");
  assert.throws(() => assertHoldoutRequest({ candidate: ID, confirmUnseal: token }), /holdout:candidate-not-eligible:crypto_v2_def_seq308/u);
  assert.throws(() => assertHoldoutRequest({ candidate: ID, confirmUnseal: "wrong" }), /holdout:candidate-not-eligible/u);
  const fake = fakeCoinbase({ pairs: UNIVERSE_V2 });
  await assert.rejects(
    runCryptoHoldout({ candidate: ID, confirmUnseal: token }, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: Date.parse("2026-12-02T00:30:00Z"), minIntervalMs: 0 }),
    /candidate-not-eligible/u,
  );
  assert.equal(fake.calls.length, 0, "no network access");
  // every other candidate keeps working with its token
  assert.equal(assertHoldoutRequest({ candidate: "crypto_v2_seq390", confirmUnseal: "UNSEAL-CRYPTO-AE471FA3" }).candidateId, "crypto_v2_seq390");
});

test("crypto_v2_def_seq308: only the picker workflow lists it (dispatch-only, zero secrets); the holdout and autoresearch workflows do not", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  const picker = readFileSync(new URL("crypto-paper-picker.yml", dir), "utf8");
  assert.match(picker, /- crypto_seq387\n {10}- crypto_v2_seq390\n {10}- crypto_v2_def_seq308\n/u);
  assert.match(picker, /crypto_seq364\|crypto_seq100\|crypto_seq387\|crypto_v2_seq390\|crypto_v2_def_seq308\|crypto_btc_trend_cash\|crypto_btc_core_def_alts\|crypto_dual_mom_majors\|crypto_v2_def_seq308_weekly\) ;;/u);
  assertDispatchOnly("crypto-paper-picker.yml", picker);
  assert.doesNotMatch(workflowCode(picker), /secrets\.|--universe/u);
  assert.match(workflowTriggers(picker), /\n {6}cost_bps:\n(?: {8}.*\n)*? {8}default: "50"\n/u);
  for (const f of ["autoresearch-crypto-holdout.yml", "autoresearch-crypto.yml", "autoresearch-crypto-v2.yml"]) assert.doesNotMatch(readFileSync(new URL(f, dir), "utf8"), /crypto_v2_def_seq308|77B6F920/u, f);
});

test("crypto_v2_def_seq308: documented with its run 47007048557 dev metrics, exploratory / paper-forward only", () => {
  const docs = readFileSync(new URL("../../docs/CRYPTO_PAPER_PICKER.md", import.meta.url), "utf8");
  assert.match(docs, /`crypto_v2_def_seq308` \| 308 \| 47007048557 \| `77b6f920…57a8` \| v2 \(26 pairs\)/u);
  for (const needle of ["+128.86%", "netSharpe 1.914", "excessBtcSharpe +0.934", "16.34%", "4/5", "DSR", "Holm", "2026-11-21"]) assert.ok(docs.includes(needle), needle);
});

// ---- picker vs engine parity on the 26-pair universe ------------------------------------------------------------------------------

const INCEPTION = PAPER_ZONE_FROM_MS;
const START = INCEPTION - WARMUP_HOURS * HOUR_MS;
const END = INCEPTION + 1200 * HOUR_MS;
const data: CryptoColumnar = buildWindowColumnar({ startMs: START, endMs: END, candlesByPair: Object.fromEntries(UNIVERSE_V2.map((p, k) => [p, candlesFor(p, k, START, END)])) });
const features = computeCryptoFeatures(data);
const cost = resolveCost(undefined);
const engine = resolveEngine(cost);
const G = (INCEPTION - START) / HOUR_MS;

test("crypto_v2_def_seq308 paper picker: v2 / 26 pairs / 50 bps / delay 1, stamps held, sheet regime == the engine's stateful regime, risk-off is 100% cash", () => {
  const candidate = resolveCandidate({ candidate: ID });
  assert.equal(data.pairs.length, 26);
  assert.equal(cost.costBpsPerSide, 50);
  assert.equal(engine.executionDelayBars, 1);
  let offBars = 0;
  let onBars = 0;
  for (let bar = 1; bar <= 1100; bar += 1) {
    const r = runCryptoPaperPicker({ data, features, candidate, asOfMs: INCEPTION + bar * HOUR_MS, inceptionMs: INCEPTION, cost, engine });
    assert.deepEqual(
      [r.summary.paperOnly, r.summary.proven, r.summary.exploratory, r.summary.delistedCoverage, r.summary.survivorshipDisclosure, r.summary.candidateId, r.summary.universeId, r.summary.universeSize],
      [true, false, true, "MISSING", true, ID, "v2", 26],
    );
    const off = regimeRiskOff(features, candidate.spec, G + bar);
    assert.equal(r.sheet.regime === "RISK_OFF_CASH", off, `regime at bar ${bar}`);
    const wsum = r.sheet.picks.reduce((a, p) => a + p.targetWeight, 0);
    assert.ok(wsum <= 1 + 1e-9);
    if (off) {
      offBars += 1;
      assert.equal(wsum, 0, "100% cash while risk-off (no BTC sleeve)");
    } else {
      onBars += 1;
      assert.ok(r.sheet.picks.filter((p) => p.targetWeight > 0).length <= 3, "topK 3");
      assert.ok(r.sheet.picks.every((p) => p.targetWeight <= 0.4 + 1e-9), "maxSingleWeight 0.4");
    }
    // the picker replays the unchanged engine: its pre-trade invested weight is what the engine holds going into this bar
    const tr = simulateCryptoWindow(data, features, candidate.spec, engine, { fromBar: G, toBar: G + bar }, { keepWeights: true });
    const held = tr.weightsAt!(G + bar).reduce((a, x) => a + x, 0);
    assert.ok(Math.abs(r.summary.investedWeightBefore - held) < 1e-6 , `bar ${bar}: picker ${r.summary.investedWeightBefore} engine ${held}`);
    if (bar > 60 && bar % 3 !== 0) bar += 5; // sparse sampling after the first 60 bars keeps the replay cost bounded
  }
  assert.ok(onBars > 0 && offBars > 0, `fixture exercises both regimes (on ${onBars}, off ${offBars})`);
});

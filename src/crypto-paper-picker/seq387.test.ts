// crypto_seq387: the frozen exploratory candidate from dev run 46986859000 (trialSeq 387): exact canonical hash, stamps, universe
// default, unseal token, holdout / picker workflow wiring, and paper-picker execution incl. its 50% BTC risk-off sleeve.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { UNIVERSE } from "../autoresearch-crypto/config";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec } from "../autoresearch-crypto/spec";
import { CANDIDATE_IDS, assertFrozenCandidates, frozenCandidate, FROZEN_CANDIDATES, resolveCandidate, unsealTokenFor, type FrozenCandidate } from "./candidates";
import { assertHoldoutRequest } from "./holdout";
import { runCryptoPaperPicker } from "./picker";
import { buildWindowColumnar } from "./scanner";
import { HOUR_MS, PAPER_ZONE_FROM_MS, resolveCost, resolveEngine, WARMUP_HOURS } from "./stamps";
import { candlesFor } from "./test-fixtures";

const H387 = "e29c602a0f31ace179d46533ee401b75f5717ff614edec2fb5663ddb8ef90835";
const SPEC387_JSON =
  '{"version":1,"terms":[{"feature":"atr_pullback_72h","weight":0.5},{"feature":"mom_720h","weight":0.75}],"topK":3,"weighting":"equal","maxSingleWeight":0.4,"positiveScoreOnly":true,"rebalanceEveryBars":240,"minRebalanceDelta":0.2,"rankHysteresis":1,"minHoldBars":336,"regimeFilter":{"enabled":true,"feature":"btc_trend_168h","threshold":0.04,"breadthThreshold":0.4},"stop":{"mode":"none","pct":0.29},"riskOffBtcWeight":0.5}';

test("crypto_seq387: exact canonical hash of the artifact spec (trialSeq 387, run 46986859000)", () => {
  const c = frozenCandidate("crypto_seq387");
  assert.equal(c.strategyHash, H387);
  assert.equal(hashCryptoSpec(c.spec), H387);
  // the verbatim artifact JSON is already canonical and hashes to the same value
  const fromArtifact = canonicalizeCryptoSpec(validateCryptoSpec(JSON.parse(SPEC387_JSON) as unknown));
  assert.equal(JSON.stringify(fromArtifact), JSON.stringify(c.spec));
  assert.equal(JSON.stringify(fromArtifact), SPEC387_JSON);
  assert.equal(hashCryptoSpec(fromArtifact), H387);
  assert.equal(c.trialSeq, 387);
  assert.equal(c.sourceRunId, "46986859000");
  assert.equal(c.spec.riskOffBtcWeight, 0.5);
  assert.equal(c.spec.btcCoreWeight, undefined);
  assert.ok((CANDIDATE_IDS as readonly string[]).includes("crypto_seq387"));
  assert.equal(FROZEN_CANDIDATES.length, CANDIDATE_IDS.length);
  // the older candidates' hashes are unchanged
  assert.equal(frozenCandidate("crypto_seq364").strategyHash, "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678");
  assert.equal(frozenCandidate("crypto_seq100").strategyHash, "bc184b4d8359b5c5ea9496db8fabb04dd4c02596c6e3a8c4ed004d22b536e64f");
});

test("crypto_seq387: any spec / stamp drift fails closed at the load-time assertion", () => {
  const c = frozenCandidate("crypto_seq387");
  assert.doesNotThrow(() => assertFrozenCandidates([c]));
  const drift = (patch: Partial<FrozenCandidate>) => assertFrozenCandidates([{ ...c, ...patch }]);
  assert.throws(() => drift({ spec: { ...c.spec, topK: 4 } }), /hash-mismatch/u);
  assert.throws(() => drift({ spec: { ...c.spec, riskOffBtcWeight: 0.4 } }), /hash-mismatch/u);
  assert.throws(() => drift({ strategyHash: "0".repeat(64) }), /hash-mismatch/u);
  assert.throws(() => drift({ defaultUniverse: "v2" }), /default-universe/u);
  assert.throws(() => drift({ proven: true as unknown as false }), /stamps/u);
  assert.throws(() => drift({ exploratory: false as unknown as true }), /stamps/u);
  assert.throws(() => drift({ delistedCoverage: "COMPLETE" as unknown as "MISSING" }), /stamps/u);
  assert.throws(() => drift({ survivorshipDisclosure: false as unknown as true }), /stamps/u);
});

test("crypto_seq387: stamps, v1 default universe (v2 still opt-in), unseal token, resolve + holdout request", () => {
  const c = frozenCandidate("crypto_seq387");
  assert.deepEqual([c.exploratory, c.proven, c.delistedCoverage, c.survivorshipDisclosure, c.defaultUniverse, c.universe, c.paperOnly, c.mode, c.devDecision], [true, false, "MISSING", true, "v1", "v1", true, "PAPER_SHADOW_ONLY", "EXPLORATORY_REJECT_GATE"]);
  assert.equal(c.devEvalConfig.costBpsPerSide, 50);
  assert.equal(unsealTokenFor(c.strategyHash), "UNSEAL-CRYPTO-E29C602A");
  assert.equal(resolveCandidate({ candidate: "crypto_seq387" }).universe, "v1");
  assert.equal(resolveCandidate({ candidate: "crypto_seq387", universe: "v2" }).universe, "v2");
  assert.equal(resolveCandidate({ candidate: "crypto_seq387", expectedHash: H387 }).strategyHash, H387);
  assert.throws(() => resolveCandidate({ candidate: "crypto_seq387", expectedHash: "a".repeat(64) }), /expected-hash-mismatch/u);
  assert.throws(() => resolveCandidate({ candidate: "crypto_seq387", universe: "v3" }), /universe/u);
  assert.equal(resolveCandidate({ candidate: "crypto_seq364" }).universe, "v1");
  // the one-shot holdout request needs the exact token for THIS candidate
  assert.equal(assertHoldoutRequest({ candidate: "crypto_seq387", confirmUnseal: "UNSEAL-CRYPTO-E29C602A" }).candidateId, "crypto_seq387");
  for (const bad of ["", "UNSEAL-CRYPTO-08AD3CE7", "UNSEAL-CRYPTO-BC184B4D", "unseal-crypto-e29c602a", "UNSEAL-CRYPTO-E29C602A "]) assert.throws(() => assertHoldoutRequest({ candidate: "crypto_seq387", confirmUnseal: bad }), /./u, bad);
  assert.throws(() => assertHoldoutRequest({ candidate: "crypto_seq364", confirmUnseal: "UNSEAL-CRYPTO-E29C602A" }), /./u);
});

test("crypto_seq387: both workflows list it; the holdout token case is derived from the same hash", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  for (const f of ["crypto-paper-picker.yml", "autoresearch-crypto-holdout.yml"]) assert.match(readFileSync(new URL(f, dir), "utf8"), /- crypto_seq100\n {10}- crypto_seq387\n {10}- crypto_v2_seq390\n/u, f);
  assert.match(readFileSync(new URL("autoresearch-crypto-holdout.yml", dir), "utf8"), new RegExp(`crypto_seq387\\) want="${unsealTokenFor(H387)}" ;;`, "u"));
  assert.match(readFileSync(new URL("crypto-paper-picker.yml", dir), "utf8"), /crypto_seq364\|crypto_seq100\|crypto_seq387\|crypto_v2_seq390\|crypto_v2_def_seq308\)/u);
  const docs = readFileSync(new URL("../../docs/CRYPTO_PAPER_PICKER.md", import.meta.url), "utf8");
  assert.match(docs, /`crypto_seq387` \| 387 \| 46986859000 \| `e29c602a…0835` \| v1 \(12 pairs\) \| `UNSEAL-CRYPTO-E29C602A`/u);
});

const PAIRS = UNIVERSE.slice(0, 6);
const INCEPTION = PAPER_ZONE_FROM_MS;
const START = INCEPTION - WARMUP_HOURS * HOUR_MS;
const END = INCEPTION + 900 * HOUR_MS;
const data: CryptoColumnar = buildWindowColumnar({ startMs: START, endMs: END, candlesByPair: Object.fromEntries(PAIRS.map((p, k) => [p, candlesFor(p, k, START, END)])) });
const features = computeCryptoFeatures(data);
const cost = resolveCost(undefined);
const engine = resolveEngine(cost);

test("crypto_seq387 paper picker: executes, stamps held, and a risk-off rebalance holds exactly a 50% BTC sleeve (never cash-only, never > 50%)", () => {
  const candidate = resolveCandidate({ candidate: "crypto_seq387" });
  assert.equal(cost.costBpsPerSide, 50);
  let off: ReturnType<typeof runCryptoPaperPicker> | undefined;
  let on: ReturnType<typeof runCryptoPaperPicker> | undefined;
  for (let bar = 1; bar <= 800; bar += 1) {
    const r = runCryptoPaperPicker({ data, features, candidate, asOfMs: INCEPTION + bar * HOUR_MS, inceptionMs: INCEPTION, cost, engine });
    assert.deepEqual([r.summary.paperOnly, r.summary.proven, r.summary.exploratory, r.summary.delistedCoverage, r.summary.survivorshipDisclosure, r.summary.candidateId], [true, false, true, "MISSING", true, "crypto_seq387"]);
    const wsum = r.sheet.picks.reduce((a, p) => a + p.targetWeight, 0);
    assert.ok(wsum <= 1 + 1e-9, `targets ${wsum}`);
    if (!off && r.sheet.regime === "RISK_OFF_CASH" && r.sheet.rebalanceApplied) off = r;
    if (!on && r.sheet.regime === "RISK_ON" && r.sheet.rebalanceApplied) on = r;
    if (off && on) break;
  }
  assert.ok(off, "a risk-off rebalance occurs in the synthetic window");
  const pos = off.sheet.picks.filter((p) => p.targetWeight > 0);
  assert.deepEqual(pos.map((p) => p.pair), ["BTC-USD"]);
  assert.ok(Math.abs(pos[0]!.targetWeight - 0.5) < 1e-6, `risk-off BTC sleeve ${pos[0]!.targetWeight}`);
  assert.equal(pos[0]!.reason, "RISK_OFF_BTC");
  assert.ok(Math.abs(off.summary.cashWeightAfter - 0.5) < 1e-6, `cash ${off.summary.cashWeightAfter}`);
  if (on) {
    const invested = on.sheet.picks.reduce((a, p) => a + p.targetWeight, 0);
    assert.ok(invested <= 1 + 1e-9);
    assert.ok(on.sheet.picks.filter((p) => p.targetWeight > 0).length <= 3, "topK 3");
    assert.ok(on.sheet.picks.every((p) => p.targetWeight <= 0.4 + 1e-9 || p.pair === "BTC-USD"), "maxSingleWeight 0.4");
  }
});

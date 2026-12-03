// crypto_v2_seq390: the frozen exploratory candidate from the first 26-pair v2 dev search (run 46990942110, trialSeq 390):
// exact canonical hash, defaultUniverse v2, stamps, unseal token, and picker + holdout resolution onto the 26-pair universe.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec } from "../autoresearch-crypto/spec";
import { resolveUniverse, UNIVERSE_V2 } from "../autoresearch-crypto/universe";
import { UNIVERSE } from "../autoresearch-crypto/config";
import { assertDispatchOnly, workflowCode, workflowTriggers } from "../autoresearch-workflow-policy";
import {
  CANDIDATE_IDS,
  assertFrozenCandidates,
  frozenCandidate,
  FROZEN_CANDIDATES,
  resolveCandidate,
  unsealTokenFor,
  type FrozenCandidate,
} from "./candidates";
import { assertHoldoutRequest, runCryptoHoldout } from "./holdout";
import { runCryptoPaperPicker } from "./picker";
import { buildWindowColumnar } from "./scanner";
import { HOUR_MS, PAPER_ZONE_FROM_MS, resolveCost, resolveEngine, WARMUP_HOURS } from "./stamps";
import { candlesFor, fakeCoinbase } from "./test-fixtures";

const H390 = "ae471fa37eea7f5d9a773dad9e17fa51fef4067cfbdcb5f951ee5b7e812415e4";
const TOKEN390 = "UNSEAL-CRYPTO-AE471FA3";
const SPEC390_JSON =
  '{"version":1,"terms":[{"feature":"dvol_surge_24h_168h","weight":-0.25},{"feature":"trend_sma_720h","weight":0.75},{"feature":"vol_168h","weight":1},{"feature":"vol_adj_mom_336h","weight":0.5}],"topK":3,"weighting":"equal","maxSingleWeight":0.4,"positiveScoreOnly":true,"rebalanceEveryBars":240,"minRebalanceDelta":0.3,"rankHysteresis":6,"minHoldBars":336,"regimeFilter":{"enabled":true,"feature":"btc_trend_168h","threshold":0.02,"breadthThreshold":null},"stop":{"mode":"none","pct":0.29},"riskOffBtcWeight":0.5}';

test("crypto_v2_seq390: exact canonical hash of the artifact spec (trialSeq 390, run 46990942110)", () => {
  const c = frozenCandidate("crypto_v2_seq390");
  assert.equal(c.strategyHash, H390);
  assert.equal(hashCryptoSpec(c.spec), H390);
  const fromArtifact = canonicalizeCryptoSpec(validateCryptoSpec(JSON.parse(SPEC390_JSON) as unknown));
  assert.equal(JSON.stringify(fromArtifact), JSON.stringify(c.spec));
  assert.equal(JSON.stringify(fromArtifact), SPEC390_JSON);
  assert.equal(hashCryptoSpec(fromArtifact), H390);
  assert.equal(c.trialSeq, 390);
  assert.equal(c.sourceRunId, "46990942110");
  assert.equal(c.spec.riskOffBtcWeight, 0.5);
  assert.ok((CANDIDATE_IDS as readonly string[]).includes("crypto_v2_seq390"));
  assert.equal(FROZEN_CANDIDATES.length, CANDIDATE_IDS.length);
  // older candidates and their default universes are unchanged
  assert.equal(frozenCandidate("crypto_seq364").strategyHash, "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678");
  assert.equal(frozenCandidate("crypto_seq100").strategyHash, "bc184b4d8359b5c5ea9496db8fabb04dd4c02596c6e3a8c4ed004d22b536e64f");
  assert.equal(frozenCandidate("crypto_seq387").strategyHash, "e29c602a0f31ace179d46533ee401b75f5717ff614edec2fb5663ddb8ef90835");
  for (const id of ["crypto_seq364", "crypto_seq100", "crypto_seq387"] as const) {
    assert.equal(frozenCandidate(id).defaultUniverse, "v1");
    assert.equal(frozenCandidate(id).universe, "v1");
    assert.equal(resolveCandidate({ candidate: id }).universe, "v1");
  }
});

test("crypto_v2_seq390: any spec / stamp / defaultUniverse drift fails closed at the load-time assertion", () => {
  const c = frozenCandidate("crypto_v2_seq390");
  assert.doesNotThrow(() => assertFrozenCandidates([c]));
  const drift = (patch: Partial<FrozenCandidate>) => assertFrozenCandidates([{ ...c, ...patch }]);
  assert.throws(() => drift({ spec: { ...c.spec, topK: 4 } }), /hash-mismatch/u);
  assert.throws(() => drift({ spec: { ...c.spec, riskOffBtcWeight: 0.4 } }), /hash-mismatch/u);
  assert.throws(() => drift({ strategyHash: "0".repeat(64) }), /hash-mismatch/u);
  assert.throws(() => drift({ defaultUniverse: "v1" }), /default-universe/u);
  assert.throws(() => drift({ universe: "v1" }), /default-universe/u);
  assert.throws(() => drift({ proven: true as unknown as false }), /stamps/u);
  assert.throws(() => drift({ exploratory: false as unknown as true }), /stamps/u);
  assert.throws(() => drift({ delistedCoverage: "COMPLETE" as unknown as "MISSING" }), /stamps/u);
  assert.throws(() => drift({ survivorshipDisclosure: false as unknown as true }), /stamps/u);
});

test("crypto_v2_seq390: stamps, defaultUniverse v2 (26 pairs), unseal token, resolve + holdout request", () => {
  const c = frozenCandidate("crypto_v2_seq390");
  assert.deepEqual(
    [c.exploratory, c.proven, c.delistedCoverage, c.survivorshipDisclosure, c.defaultUniverse, c.universe, c.paperOnly, c.mode, c.devDecision],
    [true, false, "MISSING", true, "v2", "v2", true, "PAPER_SHADOW_ONLY", "EXPLORATORY_REJECT_GATE"],
  );
  assert.equal(c.devEvalConfig.costBpsPerSide, 50);
  assert.equal(c.devEvalConfig.executionDelayBars, 1);
  assert.equal(unsealTokenFor(c.strategyHash), TOKEN390);
  assert.equal(unsealTokenFor(H390), "UNSEAL-CRYPTO-AE471FA3");
  const resolved = resolveCandidate({ candidate: "crypto_v2_seq390" });
  assert.equal(resolved.universe, "v2");
  assert.equal(resolveUniverse(resolved.universe).length, 26);
  assert.equal(resolveUniverse(resolved.universe), UNIVERSE_V2);
  assert.equal(UNIVERSE.length, 12);
  // explicit override still works both ways
  assert.equal(resolveCandidate({ candidate: "crypto_v2_seq390", universe: "v1" }).universe, "v1");
  assert.equal(resolveCandidate({ candidate: "crypto_seq364", universe: "v2" }).universe, "v2");
  assert.equal(resolveCandidate({ candidate: "crypto_v2_seq390", expectedHash: H390 }).strategyHash, H390);
  assert.throws(() => resolveCandidate({ candidate: "crypto_v2_seq390", expectedHash: "a".repeat(64) }), /expected-hash-mismatch/u);
  assert.throws(() => resolveCandidate({ candidate: "crypto_v2_seq390", universe: "v3" }), /universe/u);
  assert.equal(assertHoldoutRequest({ candidate: "crypto_v2_seq390", confirmUnseal: TOKEN390 }).candidateId, "crypto_v2_seq390");
  for (const bad of ["", "UNSEAL-CRYPTO-E29C602A", "UNSEAL-CRYPTO-08AD3CE7", "unseal-crypto-ae471fa3", "UNSEAL-CRYPTO-AE471FA3 "]) {
    assert.throws(() => assertHoldoutRequest({ candidate: "crypto_v2_seq390", confirmUnseal: bad }), /./u, bad);
  }
  assert.throws(() => assertHoldoutRequest({ candidate: "crypto_seq364", confirmUnseal: TOKEN390 }), /./u);
});

test("crypto_v2_seq390: both workflows list it and the holdout token; dispatch-only, no schedule, no secrets, no ${{ }} in run:", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  for (const f of ["crypto-paper-picker.yml", "autoresearch-crypto-holdout.yml"]) {
    const yml = readFileSync(new URL(f, dir), "utf8");
    const c = workflowCode(yml);
    assert.match(yml, /- crypto_seq387\n {10}- crypto_v2_seq390\n/u, f);
    assertDispatchOnly(f, yml);
    assert.doesNotMatch(workflowTriggers(yml), /^ {2}(schedule|push|pull_request|pull_request_target|workflow_run|repository_dispatch):|^ +- cron:/mu);
    assert.doesNotMatch(c, /\bschedule:|\bcron:/u, f);
    assert.doesNotMatch(c, /secrets\./u, `${f}: zero secrets`);
    let inRun = false;
    let indent = 0;
    for (const line of yml.split("\n")) {
      const m = /^(\s*)(?:- )?run:\s*(\|)?(.*)$/u.exec(line);
      if (m) {
        inRun = m[2] === "|";
        indent = m[1]!.length;
        assert.doesNotMatch(m[3]!, /\$\{\{/u, `${f}: expression in run: ${line}`);
        continue;
      }
      if (inRun) {
        if (line.trim() !== "" && line.length - line.trimStart().length <= indent) inRun = false;
        else assert.doesNotMatch(line, /\$\{\{/u, `${f}: expression in run body: ${line}`);
      }
    }
  }
  assert.match(readFileSync(new URL("autoresearch-crypto-holdout.yml", dir), "utf8"), new RegExp(`crypto_v2_seq390\\) want="${TOKEN390}" ;;`, "u"));
  assert.match(readFileSync(new URL("crypto-paper-picker.yml", dir), "utf8"), /crypto_seq364\|crypto_seq100\|crypto_seq387\|crypto_v2_seq390\|crypto_v2_def_seq308\|/u);
  // workflows do not pass --universe: the CLI / holdout use the candidate's defaultUniverse
  assert.doesNotMatch(workflowCode(readFileSync(new URL("crypto-paper-picker.yml", dir), "utf8")), /--universe/u);
  assert.doesNotMatch(workflowCode(readFileSync(new URL("autoresearch-crypto-holdout.yml", dir), "utf8")), /--universe/u);
  const holdout = readFileSync(new URL("autoresearch-crypto-holdout.yml", dir), "utf8");
  assert.match(workflowTriggers(holdout), /\n {6}cost_bps:\n(?: {8}.*\n)*? {8}default: "50"\n/u);
  assert.match(workflowTriggers(holdout), /\n {6}execution_delay_bars:\n(?: {8}.*\n)*? {8}default: "1"\n/u);
  const docs = readFileSync(new URL("../../docs/CRYPTO_PAPER_PICKER.md", import.meta.url), "utf8");
  assert.match(docs, /`crypto_v2_seq390` \| 390 \| 46990942110 \| `ae471fa3…15e4` \| v2 \(26 pairs\) \| `UNSEAL-CRYPTO-AE471FA3`/u);
});

const PAIRS = UNIVERSE_V2;
const INCEPTION = PAPER_ZONE_FROM_MS;
const START = INCEPTION - WARMUP_HOURS * HOUR_MS;
const END = INCEPTION + 900 * HOUR_MS;
const data: CryptoColumnar = buildWindowColumnar({ startMs: START, endMs: END, candlesByPair: Object.fromEntries(PAIRS.map((p, k) => [p, candlesFor(p, k, START, END)])) });
const features = computeCryptoFeatures(data);
const cost = resolveCost(undefined);
const engine = resolveEngine(cost);

test("crypto_v2_seq390 paper picker: defaults to the 26-pair v2 universe, stamps held, 50 bps, and risk-off holds a 50% BTC sleeve", () => {
  const candidate = resolveCandidate({ candidate: "crypto_v2_seq390" });
  assert.equal(candidate.universe, "v2");
  assert.equal(cost.costBpsPerSide, 50);
  assert.equal(engine.executionDelayBars, 1);
  assert.equal(data.pairs.length, 26);
  let off: ReturnType<typeof runCryptoPaperPicker> | undefined;
  let on: ReturnType<typeof runCryptoPaperPicker> | undefined;
  for (let bar = 1; bar <= 800; bar += 1) {
    const r = runCryptoPaperPicker({ data, features, candidate, asOfMs: INCEPTION + bar * HOUR_MS, inceptionMs: INCEPTION, cost, engine });
    assert.deepEqual(
      [r.summary.paperOnly, r.summary.proven, r.summary.exploratory, r.summary.delistedCoverage, r.summary.survivorshipDisclosure, r.summary.candidateId, r.summary.universeId, r.summary.universeSize],
      [true, false, true, "MISSING", true, "crypto_v2_seq390", "v2", 26],
    );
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
    assert.ok(on.sheet.picks.filter((p) => p.targetWeight > 0).length <= 3, "topK 3");
    assert.ok(on.sheet.picks.every((p) => p.targetWeight <= 0.4 + 1e-9 || p.pair === "BTC-USD"), "maxSingleWeight 0.4");
  }
});

test("crypto_v2_seq390 holdout: with its unseal token, evaluates the 26-pair v2 universe by default (50 bps, delay 1)", async () => {
  const fake = fakeCoinbase({ pairs: UNIVERSE_V2 });
  const report = await runCryptoHoldout(
    { candidate: "crypto_v2_seq390", confirmUnseal: TOKEN390 },
    { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: Date.parse("2026-12-02T00:30:00Z"), minIntervalMs: 0 },
  );
  assert.equal(report.candidateId, "crypto_v2_seq390");
  assert.equal(report.strategyHash, H390);
  assert.equal(report.universeId, "v2");
  assert.equal(report.universeSize, 26);
  assert.equal(report.evalConfig.costBpsPerSide, 50);
  assert.equal(report.evalConfig.executionDelayBars, 1);
  assert.equal(report.costSensitivityOnly, false);
  assert.deepEqual([report.oneShot, report.exploratory, report.proven, report.delistedCoverage, report.survivorshipDisclosure], [true, true, false, "MISSING", true]);
  const products = new Set(fake.calls.map((u) => new URL(u).pathname.split("/")[2]!));
  assert.equal(products.size, 26);
  assert.deepEqual([...products].sort(), [...UNIVERSE_V2].sort());
  // a wrong token still fetches nothing
  const blocked = fakeCoinbase({ pairs: UNIVERSE_V2 });
  await assert.rejects(
    runCryptoHoldout({ candidate: "crypto_v2_seq390", confirmUnseal: "UNSEAL-CRYPTO-E29C602A" }, { fetchImpl: blocked.fetchImpl, sleep: blocked.sleep, nowMs: Date.parse("2026-12-02T00:30:00Z") }),
    /confirm-unseal-mismatch/u,
  );
  assert.equal(blocked.calls.length, 0);
});

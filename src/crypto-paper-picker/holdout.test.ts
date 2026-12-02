import assert from "node:assert/strict";
import test from "node:test";
import { HOLDOUT_END, HOLDOUT_END_MS, HOLDOUT_START, HOLDOUT_START_MS, UNIVERSE } from "../autoresearch-crypto/config";
import { assertCryptoArtifactFile } from "../autoresearch-crypto/artifact-check";
import { assertArtifactFileAggregateOnly } from "../autoresearch-artifact-check";
import { frozenCandidate, unsealTokenFor } from "./candidates";
import { assertHoldoutReport, assertHoldoutRequest, runCryptoHoldout, type HoldoutReport } from "./holdout";
import { HOUR_MS } from "./stamps";
import { fakeCoinbase } from "./test-fixtures";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const NOW = Date.parse("2026-12-02T00:30:00Z");
const TOKEN364 = "UNSEAL-CRYPTO-08AD3CE7";
const TOKEN100 = "UNSEAL-CRYPTO-BC184B4D";

test("unseal token is UNSEAL-CRYPTO-<first 8 upper hex of the hash> per candidate", () => {
  assert.equal(unsealTokenFor(frozenCandidate("crypto_seq364").strategyHash), TOKEN364);
  assert.equal(unsealTokenFor(frozenCandidate("crypto_seq100").strategyHash), TOKEN100);
});

test("a wrong / missing / lower-case / other-candidate token is refused BEFORE any fetch", async () => {
  for (const [candidate, token] of [["crypto_seq364", ""], ["crypto_seq364", "UNSEAL"], ["crypto_seq364", TOKEN364.toLowerCase()], ["crypto_seq364", `${TOKEN364} `], ["crypto_seq364", TOKEN100], ["crypto_seq100", TOKEN364], ["crypto_seq100", "yes"]] as const) {
    const fake = fakeCoinbase();
    await assert.rejects(runCryptoHoldout({ candidate, confirmUnseal: token }, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW }), /confirm-unseal-mismatch/u, `${candidate}:${token}`);
    assert.equal(fake.calls.length, 0, "no network access before the token check");
  }
  await assert.rejects(runCryptoHoldout({ candidate: "nope", confirmUnseal: TOKEN364 }), /unknown-candidate/u);
  assert.deepEqual(assertHoldoutRequest({ candidate: "crypto_seq364", confirmUnseal: TOKEN364 }).candidateId, "crypto_seq364");
});

test("floors are refused before any fetch: cost < 35, 35..49 without the sensitivity flag, delay < 1", async () => {
  for (const req of [{ costBpsPerSide: 34 }, { costBpsPerSide: 20, costSensitivityOnly: true }, { costBpsPerSide: 40 }, { executionDelayBars: 0 }] as const) {
    const fake = fakeCoinbase();
    await assert.rejects(runCryptoHoldout({ confirmUnseal: TOKEN364, ...req }, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW }), /CRYPTO_COST_FLOOR|CRYPTO_PAPER|CRYPTO_EXECUTION/u, JSON.stringify(req));
    assert.equal(fake.calls.length, 0);
  }
});

let report: HoldoutReport;
let fakeRun: ReturnType<typeof fakeCoinbase>;
test("with the right token the run fetches exactly the sealed window plus warm-up (public, allowlisted) and returns an aggregate report", async () => {
  fakeRun = fakeCoinbase();
  report = await runCryptoHoldout({ confirmUnseal: TOKEN364 }, { fetchImpl: fakeRun.fetchImpl, sleep: fakeRun.sleep, nowMs: NOW, minIntervalMs: 0 });
  let minStart = Infinity;
  let maxEnd = 0;
  for (const url of fakeRun.calls) {
    assert.ok(url.startsWith("https://api.exchange.coinbase.com/products/"));
    const u = new URL(url);
    minStart = Math.min(minStart, Date.parse(u.searchParams.get("start")!));
    maxEnd = Math.max(maxEnd, Date.parse(u.searchParams.get("end")!));
  }
  assert.equal(minStart, HOLDOUT_START_MS - 1442 * HOUR_MS);
  assert.equal(maxEnd, HOLDOUT_END_MS);
  assert.equal(HOLDOUT_START, "2026-08-27T00:00:00Z");
  assert.equal(HOLDOUT_END, "2026-11-20T23:00:00Z");
  assert.deepEqual(report.window, { from: "2026-08-27T00:00:00Z", to: "2026-11-20T23:00:00Z" });
  assert.equal(report.barCount, 86 * 24);
  assert.equal(report.dayCount, 86);
  assert.equal(report.universeSize, UNIVERSE.length);
  for (const init of fakeRun.inits) assert.equal(init?.redirect, "error");
});

test("report stamps: one-shot, exploratory, proven false, MISSING / survivorship, floors, no heldOutEvaluated true", () => {
  assert.deepEqual([report.oneShot, report.sealedWindowEvaluated, report.exploratory, report.proven, report.delistedCoverage, report.survivorshipDisclosure], [true, true, true, false, "MISSING", true]);
  assert.deepEqual(report.evalConfig, { granularity: 3600, costBpsPerSide: 50, executionDelayBars: 1, untradedEndPenaltyBps: 50 });
  assert.equal(report.costSensitivityOnly, false);
  assert.match(report.decision, /^EXPLORATORY_HOLDOUT_(SUPPORT|NO_SUPPORT)$/u);
  assert.ok(!JSON.stringify(report).includes('"heldOutEvaluated":true'));
  assert.ok(Number.isFinite(report.metrics.excessBtcSharpe) && report.metrics.tradeCount >= 0);
});

test("aggregate-only: no pair names, prices, or per-bar series; both shared and crypto artifact checks pass; tampered reports are refused", () => {
  const text = JSON.stringify(report);
  for (const p of UNIVERSE) assert.ok(!text.includes(p), p);
  assert.doesNotThrow(() => assertHoldoutReport(report));
  const dir = mkdtempSync(join(tmpdir(), "cph-"));
  const f = join(dir, "holdout-report.json");
  writeFileSync(f, JSON.stringify(report));
  assert.equal(assertArtifactFileAggregateOnly(f), 1);
  assert.equal(assertCryptoArtifactFile(f), 1);
  const bad = (o: Record<string, unknown>) => assert.throws(() => assertHoldoutReport({ ...report, ...o }));
  bad({ proven: true });
  bad({ oneShot: false });
  bad({ delistedCoverage: "COMPLETE" });
  bad({ survivorshipDisclosure: false });
  bad({ window: { from: "2026-08-26T00:00:00Z", to: HOLDOUT_END } });
  bad({ evalConfig: { ...report.evalConfig, costBpsPerSide: 20 } });
  bad({ evalConfig: { ...report.evalConfig, executionDelayBars: 0 } });
  bad({ costSensitivityOnly: true });
  bad({ heldOutEvaluated: true });
  bad({ note: "held BTC-USD" });
  bad({ prices: [1] });
  bad({ decision: "PROVEN" });
  bad({ strategyHash: "e".repeat(64) });
});

test("cost sensitivity run (35 bps with the explicit flag) is stamped costSensitivityOnly", async () => {
  const fake = fakeCoinbase();
  const r = await runCryptoHoldout({ confirmUnseal: TOKEN364, costBpsPerSide: 35, costSensitivityOnly: true }, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW, minIntervalMs: 0 });
  assert.equal(r.costSensitivityOnly, true);
  assert.equal(r.evalConfig.costBpsPerSide, 35);
});

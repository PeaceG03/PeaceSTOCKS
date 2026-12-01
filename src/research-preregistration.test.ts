import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { AppendOnlyLog } from "./append-only-log";
import { RESEARCH_LEDGER_DIR } from "./research-harness-cli";
import type { VariantRecord } from "./research-variants";

interface PreregisteredCandidate {
  id: string;
  family: string;
  description: string;
  rationale: string;
  featuresUsed: string[];
  topN: number;
  rebalanceRule: string;
  status: string;
}

interface PreregistrationFile {
  version: string;
  developmentWindow: { from: string; to: string };
  heldOutWindow: { from: string; to: string };
  contaminationDisclosure: string;
  passBar: {
    requireEveryFoldPositive: boolean;
    minFolds: number;
    alphaHolm: number;
    minCostBpsPerSide: number;
    maxDrawdownNet: number;
    maxDrawdownSpyMultiple: number;
  };
  candidates: PreregisteredCandidate[];
}

test("pre-registration file lists <= 20 well-formed, unrun candidate scoring ideas with contamination guard", () => {
  const raw = readFileSync(new URL("../config/research-preregistration-v1.json", import.meta.url), "utf8");
  const doc = JSON.parse(raw) as PreregistrationFile;
  assert.equal(doc.version, "research-preregistration-v1");
  assert.deepEqual(doc.developmentWindow, { from: "2025-03-03", to: "2026-08-26" });
  assert.deepEqual(doc.heldOutWindow, { from: "2026-08-27", to: "2026-11-20" });
  assert.match(doc.contaminationDisclosure, /2026-08-27.*2026-11-19/u);
  assert.equal(doc.passBar.requireEveryFoldPositive, true);
  assert.equal(doc.passBar.minFolds, 3);
  assert.equal(doc.passBar.alphaHolm, 0.05);
  assert.equal(doc.passBar.minCostBpsPerSide, 10);
  assert.equal(doc.passBar.maxDrawdownNet, 0.15);
  assert.equal(doc.passBar.maxDrawdownSpyMultiple, 1.25);
  assert.ok(doc.candidates.length >= 1 && doc.candidates.length <= 20, `count=${doc.candidates.length}`);

  const ids = new Set<string>();
  for (const c of doc.candidates) {
    assert.ok(c.id.length > 0 && !ids.has(c.id), `duplicate/empty id: ${c.id}`);
    ids.add(c.id);
    assert.ok(c.family.length > 0 && c.description.length > 10 && c.rationale.length > 20, c.id);
    assert.ok(Array.isArray(c.featuresUsed) && c.featuresUsed.length >= 1, c.id);
    assert.ok(Number.isInteger(c.topN) && c.topN >= 10 && c.topN <= 50, c.id);
    assert.ok(c.rebalanceRule.length > 0, c.id);
    assert.equal(c.status, "NOT_RUN", `${c.id} must remain NOT_RUN in Phase 2a`);
  }


  // B2: no defensive/down-market or regime-switch candidates tuned around the peeked stretch
  assert.equal(doc.candidates.length, 13);
  for (const forbidden of ["low_vol_mom_quality_top30", "regime_vol_scaled_mom_top20", "regime_rev_vs_mom_top20"]) {
    assert.equal(ids.has(forbidden), false, `forbidden candidate: ${forbidden}`);
  }
  for (const c of doc.candidates) {
    assert.notEqual(c.family, "regime_conditioned", c.id);
    for (const feat of c.featuresUsed) {
      assert.equal(/^spy/u.test(feat), false, `${c.id} uses market regime feature ${feat}`);
    }
  }

  // Ledger carries the three official baselines (5+5+5) plus 13 Round 1, 4 Round 2, and 4 Round 3 idea results.
  const ledger = new AppendOnlyLog<VariantRecord>(`${RESEARCH_LEDGER_DIR}/variants.jsonl`).entries();
  assert.equal(ledger.length, 36);
});

test("research-ledger/preregistration.jsonl anchors prereg config, doc, and Aug 27-Nov 19 peek disclosure", async () => {
  const { createHash } = await import("node:crypto");
  const { gitCommittedHead } = await import("./append-only-log");
  const { holmFamily } = await import("./research-variants");
  const { preregisteredPoolSize } = await import("./research-variants");
  const preregLogPath = `${RESEARCH_LEDGER_DIR}/preregistration.jsonl`;
  const log = new AppendOnlyLog<Record<string, unknown>>(preregLogPath, undefined, { anchor: () => gitCommittedHead(preregLogPath) });
  const entries = log.entries();
  const peek = entries.find((e) => e.type === "PEEK_DISCLOSURE");
  assert.ok(peek, "PEEK_DISCLOSURE missing in research-ledger/preregistration.jsonl");
  assert.match(JSON.stringify(peek), /2026-08-27.*2026-11-19/u);
  assert.match(JSON.stringify(peek), /-0\.558%/u);

  const reg = entries.find((e) => e.type === "PREREGISTER" && e.version === "research-preregistration-v1") as Record<string, unknown> | undefined;
  assert.ok(reg, "PREREGISTER missing in research-ledger/preregistration.jsonl");
  const sha = (rel: string) => createHash("sha256").update(readFileSync(new URL(`../${rel}`, import.meta.url))).digest("hex");
  assert.equal(reg.configSha256, sha("config/research-preregistration-v1.json"));
  assert.equal(reg.docSha256, sha("docs/RESEARCH_PREREGISTRATION.md"));
  assert.equal(reg.candidateCount, 13);

  const variants = new AppendOnlyLog<VariantRecord>(`${RESEARCH_LEDGER_DIR}/variants.jsonl`).entries();
  const poolSize = preregisteredPoolSize(RESEARCH_LEDGER_DIR);
  assert.equal(poolSize, 36); // 15 baseline + 13 Round 1 ideas + 4 Round 2 sizing variants + 4 Round 3 low-vol variants
  const fam = holmFamily(variants, poolSize);
  assert.equal(fam.familySize, 36);
  assert.equal(holmFamily(variants).familySize, 36); // 36 variants have actually been evaluated

  const post = entries.find((e) => e.type === "PREREGISTER" && e.baselineVariantsCount === 15) as Record<string, unknown> | undefined;
  assert.ok(post, "post-backfill PREREGISTER missing");
  assert.equal(post.candidateCount, 13);
  assert.equal(post.holmFamilySize, 28);
  assert.equal(post.configSha256, sha("config/research-preregistration-v1.json"));
  assert.equal(post.docSha256, sha("docs/RESEARCH_PREREGISTRATION.md"));
  const provenance = entries.find((e) => e.type === "BASELINE_PROVENANCE") as Record<string, unknown> | undefined;
  assert.ok(provenance, "BASELINE_PROVENANCE missing");
  assert.equal(provenance.runId, "46611085101");
  assert.equal(provenance.heldOutEvaluated, false);
  assert.equal((provenance.mainSha as string).startsWith("4bd94e92"), true);

  const ideas = entries.find((e) => e.type === "IDEAS_PROVENANCE") as Record<string, unknown> | undefined;
  assert.ok(ideas, "IDEAS_PROVENANCE missing");
  assert.equal(ideas.runId, "46620216311");
  assert.equal(ideas.mainSha, "a1d3da46a1927828c817af9dfec08acefcd082ca");
  assert.equal(ideas.devCacheVersion, 3);
  assert.equal(ideas.preregistrationHead, "cf05c376fe4e837c5a64ba2a02a6a8a4ff701cb6c919bff73c842671a56f2acc");
  assert.equal(ideas.holmFamilySize, 28);
  assert.equal(ideas.variantsTried, 28);
  assert.equal(ideas.heldOutEvaluated, false);
  assert.equal(ideas.passedDevCount, 0);
  const verdicts = ideas.verdicts as Record<string, string>;
  assert.equal(Object.keys(verdicts).length, 13);
  assert.ok(Object.values(verdicts).every((v) => v === "NOT_PROVEN"));
  const round2Ideas = entries.find((e) => e.type === "IDEAS_PROVENANCE" && e.runId === "46647040446") as Record<string, unknown> | undefined;
  assert.ok(round2Ideas, "Round 2 IDEAS_PROVENANCE missing");
  assert.equal(round2Ideas.mainSha, "e444ebad8fb067d157b1180c16a417b73485b05f");
  assert.equal(round2Ideas.devCacheVersion, 3);
  assert.equal(round2Ideas.preregistrationHead, "a0d90d533f9ed55996bf17548f1f2b9e2a0b94e14704f0243c88cefe8218fdea");
  assert.equal(round2Ideas.holmFamilySize, 32);
  assert.equal(round2Ideas.variantsTried, 32);
  assert.equal(round2Ideas.heldOutEvaluated, false);
  assert.equal(round2Ideas.passedDevCount, 0);
  assert.equal(round2Ideas.variantRecords, 4);
  const round2Verdicts = round2Ideas.verdicts as Record<string, string>;
  assert.deepEqual(Object.keys(round2Verdicts), [
    "hyst25_invvol",
    "hyst25_voltarget_10",
    "hyst25_invvol_voltarget_10",
    "hyst25_invvol_voltarget_12",
  ]);
  assert.ok(Object.values(round2Verdicts).every((v) => v === "NOT_PROVEN"));
  const round3Ideas = entries.find((e) => e.type === "IDEAS_PROVENANCE" && e.runId === "46720126362") as Record<string, unknown> | undefined;
  assert.ok(round3Ideas, "Round 3 IDEAS_PROVENANCE missing");
  assert.equal(round3Ideas.mainSha, "a4f115930f40c8de6cd32ad69ad41aa10e516bde");
  assert.equal(round3Ideas.devCacheVersion, 3);
  assert.equal(round3Ideas.preregistrationHead, "00a09477c9f5b03b1739ff60edd7e7f580e6bdbba1b9ddf0d223d537c5812b5b");
  assert.equal(round3Ideas.holmFamilySize, 36);
  assert.equal(round3Ideas.variantsTried, 36);
  assert.equal(round3Ideas.heldOutEvaluated, false);
  assert.equal(round3Ideas.passedDevCount, 0);
  assert.equal(round3Ideas.variantRecords, 4);
  const round3Verdicts = round3Ideas.verdicts as Record<string, string>;
  assert.deepEqual(Object.keys(round3Verdicts), [
    "lowvol_q50_comp_hyst25_ew",
    "lowvol_q50_comp_hyst25_invvol",
    "risk_adj_comp_hyst25_ew",
    "risk_adj_comp_hyst25_invvol",
  ]);
  assert.ok(Object.values(round3Verdicts).every((v) => v === "NOT_PROVEN"));
  assert.equal(log.read().at(-1)?.entry.type, "IDEAS_PROVENANCE");
  const round2PreregLine = log.read().find((line) => line.entry.type === "PREREGISTER" && line.entry.version === "research-preregistration-round2");
  const round3PreregLine = log.read().find((line) => line.entry.type === "PREREGISTER" && line.entry.version === "research-preregistration-round3");
  assert.equal(round3PreregLine?.seq, 7);
  const round3Prereg = round3PreregLine?.entry as Record<string, unknown>;
  assert.equal(round3Prereg.baselineVariantsCount, 32);
  assert.equal(round3Prereg.candidateCount, 4);
  assert.equal(round3Prereg.holmFamilySize, 36);
  assert.equal(round3Prereg.configSha256, sha("config/research-preregistration-round3.json"));
  assert.equal(round3Prereg.docSha256, sha("docs/RESEARCH_PREREGISTRATION_ROUND3.md"));
  assert.deepEqual(round3Prereg.candidateIds, [
    "lowvol_q50_comp_hyst25_ew",
    "lowvol_q50_comp_hyst25_invvol",
    "risk_adj_comp_hyst25_ew",
    "risk_adj_comp_hyst25_invvol",
  ]);
  const lastPreregLine = round2PreregLine;
  const lastPrereg = lastPreregLine?.entry as Record<string, unknown> | undefined;
  assert.equal(lastPrereg?.version, "research-preregistration-round2");
  assert.equal(lastPrereg?.baselineVariantsCount, 28);
  assert.equal(lastPrereg?.candidateCount, 4);
  assert.equal(lastPrereg?.holmFamilySize, 32);
  assert.equal(lastPrereg?.configSha256, sha("config/research-preregistration-round2.json"));
  assert.equal(lastPrereg?.docSha256, sha("docs/RESEARCH_PREREGISTRATION_ROUND2.md"));
  assert.deepEqual(lastPrereg?.candidateIds, [
    "hyst25_invvol",
    "hyst25_voltarget_10",
    "hyst25_invvol_voltarget_10",
    "hyst25_invvol_voltarget_12",
  ]);
  const { verifyCommittedPreregistration } = await import("./research-ideas-cli");
  const verified = verifyCommittedPreregistration(RESEARCH_LEDGER_DIR);
  assert.equal(verified.holmFamilySize, 28);
  assert.equal(verified.preregistrationHead, "cf05c376fe4e837c5a64ba2a02a6a8a4ff701cb6c919bff73c842671a56f2acc");
  const verified2 = verifyCommittedPreregistration(RESEARCH_LEDGER_DIR, { round: 2 });
  assert.equal(verified2.holmFamilySize, 32);
  assert.equal(verified2.baselineVariantsCount, 28);
  assert.equal(verified2.candidateCount, 4);
  assert.equal(verified2.preregistrationHead, lastPreregLine!.hash);
  assert.equal(verified2.preregistrationHead, "a0d90d533f9ed55996bf17548f1f2b9e2a0b94e14704f0243c88cefe8218fdea");
  const verified3 = verifyCommittedPreregistration(RESEARCH_LEDGER_DIR, { round: 3 });
  assert.equal(verified3.holmFamilySize, 36);
  assert.equal(verified3.baselineVariantsCount, 32);
  assert.equal(verified3.candidateCount, 4);
  assert.equal(verified3.preregistrationHead, round3PreregLine!.hash);
  assert.equal(verified3.preregistrationHead, "00a09477c9f5b03b1739ff60edd7e7f580e6bdbba1b9ddf0d223d537c5812b5b");
});

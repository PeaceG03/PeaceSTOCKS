// PR #153 runner tooling: ledger check on a run's working copy (--ledger-dir), the artifact gate,
// and the dev cache key (pinned to the 2026-08-27 held-out start).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertArtifactFileAggregateOnly } from "../autoresearch-artifact-check";
import { devCacheKey } from "../autoresearch-dev-cache-key";
import { autoresearchCheckBase, autoresearchLedgerProblems } from "../autoresearch-ledger-check";
import { computeDevDataManifest } from "../research-dev-cache";
import { writeSyntheticStore } from "../research-fixture";
import { passingMetrics } from "./fixture";
import { AutoresearchLedger, type TrialBody } from "./ledger";
import { DEFAULT_SEED_SPEC, hashStrategySpec, type StrategySpec } from "./spec";

const tmp = () => mkdtempSync(join(tmpdir(), "ar-runner-"));
const body = (i: number): TrialBody => {
  const spec: StrategySpec = { ...DEFAULT_SEED_SPEC, selection: { topK: 10 + i, exitRank: 60 } };
  return {
    timestamp: "2026-11-01T00:00:00.000Z", runId: "t", parentStrategyHash: null, mutationOp: "seed", strategyHash: hashStrategySpec(spec), spec,
    costBpsPerSide: 10, devWindow: { from: "2025-03-03", to: "2026-08-26" }, devMetrics: passingMetrics(), objective: 0.5, championScoreBefore: null,
    decision: "EXPLORATORY_KEEP", gateFailures: [], cumulativeSearchTrials: i + 1, rawP: 0.2, deflatedSharpe: 0.3, holmAdjustedP: 0.2, heldOutEvaluated: false,
  };
};
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

test("ledger check --ledger-dir: a run's copy must extend the committed ledger byte-for-byte", () => {
  const dir = tmp();
  try {
    git(dir, "init", "-q", "-b", "main");
    const ld = join(dir, "autoresearch-ledger");
    mkdirSync(ld);
    writeFileSync(join(ld, "promoted.jsonl"), "");
    new AutoresearchLedger(ld).append(body(0));
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const run = join(dir, "..", `${dir.split("/").at(-1)}-run`);
    cpSync(ld, run, { recursive: true });
    try {
      const base = autoresearchCheckBase(dir, "HEAD");
      new AutoresearchLedger(run).append(body(1));
      assert.deepEqual(autoresearchLedgerProblems(dir, base, run), []);
      // A run that rewrites the committed history is refused even though its own chain is valid.
      const fresh = join(run, "fresh");
      mkdirSync(fresh);
      const other: TrialBody = { ...body(0), spec: { ...DEFAULT_SEED_SPEC, selection: { topK: 20, exitRank: 70 } }, strategyHash: hashStrategySpec({ ...DEFAULT_SEED_SPEC, selection: { topK: 20, exitRank: 70 } }) };
      new AutoresearchLedger(fresh).append(other); // fresh trialSeq 0 with a different spec
      assert.ok(autoresearchLedgerProblems(dir, base, fresh).some((p) => /not-append-only-vs-base/u.test(p)));
      // Tampering inside the run copy is refused.
      const t = readFileSync(join(run, "trials.jsonl"), "utf8").replace('"rawP":0.2', '"rawP":0.01');
      writeFileSync(join(run, "trials.jsonl"), t);
      assert.ok(autoresearchLedgerProblems(dir, base, run).some((p) => /hash/u.test(p)));
      assert.throws(() => autoresearchLedgerProblems(dir, base, join(dir, "research-ledger")), /official-research-ledger/u);
    } finally { rmSync(run, { recursive: true, force: true }); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("artifact gate: JSON and JSONL must be aggregate-only, never PROVEN, heldOutEvaluated false", () => {
  const dir = tmp();
  try {
    const ok = join(dir, "summary.json");
    writeFileSync(ok, JSON.stringify({ kind: "autoresearch-report", heldOutEvaluated: false, decisions: { EXPLORATORY_KEEP: 1 } }));
    assert.equal(assertArtifactFileAggregateOnly(ok), 1);
    const lines = join(dir, "new-trials.jsonl");
    writeFileSync(lines, `${JSON.stringify({ a: 1, heldOutEvaluated: false })}\n${JSON.stringify({ b: 2 })}\n`);
    assert.equal(assertArtifactFileAggregateOnly(lines), 2);
    writeFileSync(join(dir, "empty.jsonl"), "");
    assert.equal(assertArtifactFileAggregateOnly(join(dir, "empty.jsonl")), 0);
    const cases: Array<[unknown, RegExp]> = [
      [{ securityId: "x" }, /AGGREGATE_ONLY_LEAK/u],
      [{ nested: { tickers: [] } }, /AGGREGATE_ONLY_LEAK/u],
      [{ close: 12.3 }, /AGGREGATE_ONLY_LEAK/u],
      [{ status: "PROVEN" }, /proven/u],
      [{ daily: [] }, /AUTORESEARCH_AGGREGATE_ONLY/u],
      [{ deep: { heldOutEvaluated: true } }, /heldOutEvaluated/u],
    ];
    for (const [doc, re] of cases) {
      const f = join(dir, "bad.json");
      writeFileSync(f, JSON.stringify(doc));
      assert.throws(() => assertArtifactFileAggregateOnly(f), re, JSON.stringify(doc));
      const fl = join(dir, "bad.jsonl");
      writeFileSync(fl, `${JSON.stringify({ fine: 1 })}\n${JSON.stringify(doc)}\n`);
      assert.throws(() => assertArtifactFileAggregateOnly(fl), re, JSON.stringify(doc));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dev cache key: manifest of development months only (held-out start pinned), refuses holdout from", () => {
  const dir = tmp();
  try {
    writeSyntheticStore(dir, { from: "2025-01-01", to: "2026-12-10", names: 3 });
    const key = devCacheKey(dir, "2025-03-03");
    assert.equal(key.devCacheVersion, 3);
    assert.equal(key.manifestSha256, computeDevDataManifest(dir, "2025-03-03", "2026-08-27").manifestSha256);
    // Months after the held-out start month do not move the key (they are not dev data).
    writeFileSync(join(dir, "permanent/daily-bars/2026-12.jsonl"), "changed\n");
    assert.equal(devCacheKey(dir, "2025-03-03").manifestSha256, key.manifestSha256);
    writeFileSync(join(dir, "permanent/daily-bars/2026-05.jsonl"), "changed\n");
    assert.notEqual(devCacheKey(dir, "2025-03-03").manifestSha256, key.manifestSha256);
    assert.throws(() => devCacheKey(dir, "2026-08-27"), /AUTORESEARCH_REFUSED_HOLDOUT/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

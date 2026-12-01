import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoresearchMain } from "../autoresearch-cli";
import { assertDevSealed } from "../research-baseline-artifact";
import { syntheticSessions } from "./fixture";
import { assertAutoresearchArtifactAggregateOnly } from "./ledger";

function cache(dir: string, mutateLast?: (s: Record<string, unknown>) => void): string {
  const sessions = syntheticSessions({ emptySessionIndexes: [] });
  const path = join(dir, "features.jsonl");
  const rows = sessions.map((s) => ({ kind: "session", ...s })) as Record<string, unknown>[];
  if (mutateLast) mutateLast(rows.at(-1)!);
  writeFileSync(path, [JSON.stringify({ kind: "dev-cache-meta", version: 3, from: "2024-06-03", heldOutStart: "2026-08-27", sessionCount: rows.length, manifest: { manifestSha256: "m" } }), ...rows.map((r) => JSON.stringify(r))].join("\n") + "\n");
  return path;
}

test("CLI: runs the bounded loop and writes an aggregate-only, dev-sealed report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-cli-"));
  try {
    const out = join(dir, "out", "report.json");
    const args = ["--dev-cache", cache(dir), "--ledger-dir", join(dir, "ledger"), "--out", out, "--seed", "3", "--max-trials", "3", "--manifest-sha256", "m"];
    const report = await autoresearchMain(args);
    assert.equal(report.trialsThisRun, 3);
    assert.equal(report.heldOutEvaluated, false);
    const disk = JSON.parse(readFileSync(out, "utf8")) as unknown;
    assert.doesNotThrow(() => assertAutoresearchArtifactAggregateOnly(disk));
    assert.doesNotThrow(() => assertDevSealed(disk));
    assert.doesNotMatch(readFileSync(out, "utf8"), /SYN\d{4}/u, "no security IDs in the artifact");
    assert.doesNotMatch(readFileSync(join(dir, "ledger", "trials.jsonl"), "utf8"), /SYN\d{4}/u, "no security IDs in the ledger");
    const again = await autoresearchMain(args);
    assert.equal(again.startTrialSeq, 3);
    assert.equal(again.cumulativeSearchTrials, 6);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI refuses: --bps < 10, holdout dates, holdout/unseal args, research-ledger, holdout rows in cache", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ar-cli-"));
  try {
    const path = cache(dir);
    const base = ["--dev-cache", path, "--ledger-dir", join(dir, "l"), "--out", join(dir, "r.json"), "--max-trials", "1"];
    for (const bps of ["5", "9.99", "0", "abc"]) await assert.rejects(autoresearchMain([...base, "--bps", bps]), /AUTORESEARCH_COST_FLOOR/u);
    await assert.rejects(autoresearchMain([...base, "--dev-to", "2026-08-27"]), /AUTORESEARCH_REFUSED_HOLDOUT/u);
    await assert.rejects(autoresearchMain([...base, "--dev-to", "2026-10-01"]), /AUTORESEARCH_REFUSED_HOLDOUT/u);
    for (const flag of ["--heldout-from", "--holdout", "unseal", "--live"]) await assert.rejects(autoresearchMain([...base, flag, "x"]), /AUTORESEARCH_DEV_ONLY/u);
    await assert.rejects(autoresearchMain([...base, "--run-id", "holdout-eval"]), /AUTORESEARCH_DEV_ONLY/u);
    await assert.rejects(autoresearchMain(["--dev-cache", path, "--ledger-dir", join(dir, "research-ledger"), "--out", join(dir, "r.json")]), /official-research-ledger/u);
    const bad = cache(dir, (s) => {
      s.sessionDate = "2026-08-27";
      s.entryDate = "2026-08-28";
      s.exitDate = "2026-08-31";
    });
    await assert.rejects(autoresearchMain(["--dev-cache", bad, "--ledger-dir", join(dir, "l2"), "--out", join(dir, "r2.json")]), /AUTORESEARCH_REFUSED_HOLDOUT/u);
    assert.ok(!existsSync(join(dir, "l2", "trials.jsonl")), "nothing logged when the firewall trips");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

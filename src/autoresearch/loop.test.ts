import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { columnarFromSessions } from "./columnar";
import { syntheticSessions } from "./fixture";
import { AutoresearchLedger } from "./ledger";
import { runAutoresearchLoop } from "./loop";
import { applyMutation, MUTATION_OPS, mulberry32, proposeChild, trialRng } from "./mutator";
import { cloneSpec, hashStrategySpec, LEGACY_SPECS, validateStrategySpec } from "./spec";

const data = columnarFromSessions(syntheticSessions({ emptySessionIndexes: [] }));
const tmp = () => mkdtempSync(join(tmpdir(), "ar-loop-"));
const fixedNow = () => "2026-12-01T00:00:00.000Z";
const run = (ledgerDir: string, maxTrials: number, extra: Partial<Parameters<typeof runAutoresearchLoop>[0]> = {}) =>
  runAutoresearchLoop({ data, ledgerDir, seed: 42, maxTrials, maxSeconds: 3600, costBpsPerSide: 10, runId: "t", now: fixedNow, ...extra });

test("mutator: deterministic PRNG, exactly one bounded atomic change, always valid, never a seen hash", () => {
  const a = mulberry32(1);
  const b = mulberry32(1);
  for (let i = 0; i < 5; i += 1) assert.equal(a(), b());
  const parent = cloneSpec(LEGACY_SPECS.lowvol_q50_comp_hyst25_ew);
  const seen = new Set<string>([hashStrategySpec(parent)]);
  let proposed = 0;
  for (let i = 0; i < 300; i += 1) {
    const p = proposeChild(parent, trialRng(9, i), seen);
    if (!p) continue; // bounded one-step neighbourhood can be exhausted
    proposed += 1;
    assert.doesNotThrow(() => validateStrategySpec(p.spec));
    assert.ok(!seen.has(p.strategyHash));
    // Exactly one top-level component differs (atomic change).
    const diffs = (["signal", "eligibility", "selection", "rebalanceCadence", "weighting", "volFloorAnnualized"] as const).filter(
      (k) => JSON.stringify(p.spec[k]) !== JSON.stringify(parent[k]),
    );
    assert.equal(diffs.length, 1, `${p.mutationOp}: ${diffs.join(",")}`);
    seen.add(p.strategyHash);
  }
  assert.ok(proposed >= 40, `proposed=${proposed}`);
  const p1 = proposeChild(parent, trialRng(5, 3), new Set());
  const p2 = proposeChild(parent, trialRng(5, 3), new Set());
  assert.deepEqual(p1, p2);
});

test("mutator: hard bounds cannot be mutated around (topK >= 10, maxSingleWeight <= 0.2, vol floor, cost not in spec)", () => {
  const rng = mulberry32(77);
  let spec = cloneSpec(LEGACY_SPECS.hyst25_invvol);
  for (let i = 0; i < 2000; i += 1) {
    const op = MUTATION_OPS[i % MUTATION_OPS.length]!;
    const child = applyMutation(spec, op, rng);
    try {
      spec = validateStrategySpec(child);
    } catch {
      continue;
    }
    assert.ok(spec.selection.topK >= 10 && spec.selection.exitRank >= spec.selection.topK);
    assert.ok(spec.weighting.maxSingleWeight <= 0.2);
    assert.ok(spec.volFloorAnnualized >= 0.05);
    assert.ok(spec.selection.topK * spec.weighting.maxSingleWeight >= 1 - 1e-12, "never proposes topK x cap < 1");
    assert.ok(!("costBpsPerSide" in spec));
  }
});

test("loop: deterministic, budget-capped, resumable with monotonic cumulativeSearchTrials and seenHashes", () => {
  const one = tmp();
  const two = tmp();
  try {
    const full = run(one, 10);
    assert.equal(full.trialsThisRun, 10);
    assert.equal(full.cumulativeSearchTrials, 10);
    const first = run(two, 6);
    assert.equal(first.cumulativeSearchTrials, 6);
    const resumed = run(two, 4);
    assert.equal(resumed.startTrialSeq, 6);
    assert.equal(resumed.cumulativeSearchTrials, 10);
    const a = new AutoresearchLedger(one).read();
    const b = new AutoresearchLedger(two).read();
    assert.deepEqual(a.map((r) => [r.strategyHash, r.decision, r.mutationOp, r.cumulativeSearchTrials]), b.map((r) => [r.strategyHash, r.decision, r.mutationOp, r.cumulativeSearchTrials]));
    assert.equal(readFileSync(join(one, "trials.jsonl"), "utf8"), readFileSync(join(two, "trials.jsonl"), "utf8"));
    assert.equal(new Set(a.map((r) => r.strategyHash)).size, a.length, "no spec evaluated twice");
    assert.deepEqual(a.map((r) => r.cumulativeSearchTrials), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(a[0]!.mutationOp, "seed");
    assert.ok(a.every((r) => r.heldOutEvaluated === false && r.costBpsPerSide === 10));
    assert.ok(a.every((r) => r.devWindow.to < "2026-08-27"));
    // Deflated Sharpe penalty uses the cumulative count (same spec metrics at larger N would be lower).
    for (const r of a) assert.ok(r.holmAdjustedP >= Math.min(1, r.rawP));
    assert.ok(a.some((r) => r.decision === "EXPLORATORY_KEEP"), "fixture yields at least one keep");
    // Parent of every mutated trial is the champion at that time (or the seed).
    let champion: string | null = null;
    for (const r of a) {
      if (r.mutationOp !== "seed") assert.equal(r.parentStrategyHash, champion ?? hashStrategySpec(LEGACY_SPECS.lowvol_q50_comp_hyst25_ew));
      if (r.decision === "EXPLORATORY_KEEP") champion = r.strategyHash;
    }
  } finally {
    rmSync(one, { recursive: true, force: true });
    rmSync(two, { recursive: true, force: true });
  }
});

test("loop: --max-seconds budget stops before the next trial; bps < 10 refused; research-ledger refused", () => {
  const dir = tmp();
  try {
    let t = 0;
    const s = run(dir, 100, { maxSeconds: 2, clockMs: () => (t += 1000) });
    assert.equal(s.stopReason, "max-seconds");
    assert.ok(s.trialsThisRun < 100);
    assert.throws(() => run(dir, 1, { costBpsPerSide: 9.99 }), /AUTORESEARCH_COST_FLOOR/u);
    assert.throws(() => run(join(dir, "research-ledger"), 1), /official-research-ledger/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

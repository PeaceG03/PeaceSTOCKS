import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoresearchCheckBase, autoresearchLedgerProblems } from "../autoresearch-ledger-check";
import { passingMetrics } from "./fixture";
import {
  assertAutoresearchArtifactAggregateOnly,
  isStrictDate,
  isStrictTimestamp,
  assertAutoresearchLedgerDir,
  AutoresearchLedger,
  GENESIS_HASH,
  recordHash,
  verifyPromotedText,
  verifyTrialsText,
  type TrialBody,
} from "./ledger";
import { cloneSpec, hashStrategySpec, LEGACY_SPECS } from "./spec";

function body(seq: number, over: Partial<TrialBody> = {}): TrialBody {
  const spec = cloneSpec(LEGACY_SPECS.lowvol_q50_comp_hyst25_ew);
  spec.selection.topK = 10 + seq;
  spec.selection.exitRank = 60;
  return {
    timestamp: `2026-12-01T00:00:0${seq % 10}.000Z`, runId: "test", parentStrategyHash: null, mutationOp: seq ? "adjust_top_k" : "seed",
    strategyHash: hashStrategySpec(spec), spec, costBpsPerSide: 10, devWindow: { from: "2025-03-03", to: "2026-08-24" },
    devMetrics: passingMetrics(), objective: 0.73, championScoreBefore: null, decision: "EXPLORATORY_KEEP", gateFailures: [],
    cumulativeSearchTrials: seq + 1, rawP: 0.2, deflatedSharpe: 0.3, holmAdjustedP: 1, heldOutEvaluated: false, ...over,
  };
}
const tmp = () => mkdtempSync(join(tmpdir(), "ar-ledger-"));
const lines = (p: string) => readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
const rewrite = (p: string, rows: Record<string, unknown>[]) => writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");

test("append-only hash chain: append, read, head = tip", () => {
  const dir = tmp();
  try {
    const l = new AutoresearchLedger(dir);
    assert.deepEqual(l.read(), []);
    const a = l.append(body(0));
    const b = l.append(body(1, { decision: "EXPLORATORY_REVERT" }));
    assert.equal(a.prevHash, GENESIS_HASH);
    assert.equal(b.prevHash, a.hash);
    assert.equal(l.read().length, 2);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "trials.jsonl.head"), "utf8")), { trialSeq: 1, hash: b.hash });
    assert.throws(() => l.append(body(5)), /cumulativeSearchTrials/u);
    assert.throws(() => l.append({ ...body(2), strategyHash: a.strategyHash, spec: a.spec }), /duplicate-strategyHash/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("tamper detection: edited field, reordered lines, truncated tail, reset cumulativeSearchTrials, PROVEN, heldOutEvaluated", () => {
  const dir = tmp();
  try {
    const l = new AutoresearchLedger(dir);
    for (let i = 0; i < 3; i += 1) l.append(body(i));
    const p = join(dir, "trials.jsonl");
    const orig = readFileSync(p, "utf8");
    const rows = lines(p);
    const cases: Array<[string, (r: Record<string, unknown>[]) => Record<string, unknown>[], RegExp]> = [
      ["edit", (r) => { r[1]!.objective = 9; return r; }, /line-1:hash/u],
      ["reorder", (r) => [r[0]!, r[2]!, r[1]!], /trialSeq/u],
      ["truncate", (r) => r.slice(0, 2), /head-not-tip/u],
      ["reset-trials", (r) => { r[2]!.cumulativeSearchTrials = 1; r[2]!.hash = recordHash(r[2]!); return r; }, /cumulativeSearchTrials/u],
      ["proven", (r) => { r[2]!.decision = "PROVEN"; r[2]!.hash = recordHash(r[2]!); return r; }, /PROVEN/u],
      ["heldout", (r) => { r[2]!.heldOutEvaluated = true; r[2]!.hash = recordHash(r[2]!); return r; }, /heldOutEvaluated/u],
      ["cost", (r) => { r[2]!.costBpsPerSide = 5; r[2]!.hash = recordHash(r[2]!); return r; }, /cost-floor/u],
      ["holdout-window", (r) => { r[2]!.devWindow = { from: "2025-03-03", to: "2026-09-01" }; r[2]!.hash = recordHash(r[2]!); return r; }, /dev-window/u],
      ["leak", (r) => { (r[2]!.devMetrics as Record<string, unknown>).securityIds = ["X"]; r[2]!.hash = recordHash(r[2]!); return r; }, /aggregate-only/u],
    ];
    for (const [name, f, re] of cases) {
      rewrite(p, f(JSON.parse(JSON.stringify(rows)) as Record<string, unknown>[]));
      assert.throws(() => l.read(), re, name);
      writeFileSync(p, orig);
    }
    assert.equal(l.read().length, 3);
    // Text-level guard (independent of the enum check): PROVEN anywhere in the file is refused.
    const proven = JSON.parse(JSON.stringify(rows)) as Record<string, unknown>[];
    proven[2]!.decision = "PROVEN";
    proven[2]!.hash = recordHash(proven[2]!);
    const text = proven.map((r) => JSON.stringify(r)).join("\n") + "\n";
    assert.ok(verifyTrialsText(text).problems.includes("trials:forbidden-status-PROVEN"));
    assert.ok(verifyTrialsText(text).problems.some((x) => /decision:PROVEN/u.test(x)));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("aggregate-only artifact assertion", () => {
  assert.doesNotThrow(() => assertAutoresearchArtifactAggregateOnly({ meanNet: 0.1, perFold: [{ meanNet: 1 }], spec: LEGACY_SPECS.hyst25_invvol }));
  for (const bad of [{ securityId: "x" }, { tickers: ["A"] }, { close: 3 }, { daily: [] }, { weights: [0.1] }, { note: "PROVEN edge" }, { s: Array(65).fill(0) }, { x: "figi BBG000BLNNH6" }]) {
    assert.throws(() => assertAutoresearchArtifactAggregateOnly(bad), /AGGREGATE_ONLY|AUTORESEARCH_AGGREGATE_ONLY/u);
  }
});

test("strict date helpers", () => {
  assert.ok(isStrictDate("2024-02-29") && !isStrictDate("2026-02-29") && !isStrictDate("2026-12-01garbage"));
  assert.ok(isStrictTimestamp("2026-12-01T00:00:00.000Z") && isStrictTimestamp("2026-12-01") && !isStrictTimestamp("2026-12-01T24:00:00Z"));
});

test("ledger location: research-ledger/ is refused", () => {
  assert.throws(() => new AutoresearchLedger("/tmp/x/research-ledger"), /official-research-ledger/u);
  assert.throws(() => assertAutoresearchLedgerDir("/repo/research-ledger/sub"), /official-research-ledger/u);
  assert.doesNotThrow(() => assertAutoresearchLedgerDir("/repo/autoresearch-ledger"));
});

test("promoted.jsonl: anti-retroactive promotedAt < firstScoredSessionDate, after holdout, KEEP trial only", () => {
  const dir = tmp();
  try {
    const l = new AutoresearchLedger(dir);
    const keep = l.append(body(0));
    l.append(body(1, { decision: "EXPLORATORY_REVERT" }));
    const trials = l.read();
    const mk = (over: Record<string, unknown>) => {
      const r: Record<string, unknown> = { promotedSeq: 0, prevHash: GENESIS_HASH, strategyHash: keep.strategyHash, spec: keep.spec, sourceTrialSeq: 0, sourceTrialHash: keep.hash, promotedAt: "2026-12-01T20:00:00.000Z", firstScoredSessionDate: "2026-12-02", status: "FORWARD_PAPER_EXPLORATORY", heldOutEvaluated: false, ...over };
      r.hash = recordHash(r);
      return `${JSON.stringify(r)}\n`;
    };
    assert.deepEqual(verifyPromotedText(mk({}), trials), []);
    assert.deepEqual(verifyPromotedText("", trials), []);
    assert.match(verifyPromotedText(mk({ firstScoredSessionDate: "2026-12-01" }), trials).join(), /retroactive/u);
    assert.match(verifyPromotedText(mk({ firstScoredSessionDate: "2026-11-30" }), trials).join(), /retroactive/u);
    assert.match(verifyPromotedText(mk({ promotedAt: "2026-08-01T00:00:00Z", firstScoredSessionDate: "2026-09-01" }), trials).join(), /first-scored-not-after-holdout/u);
    assert.match(verifyPromotedText(mk({ sourceTrialSeq: 1, strategyHash: trials[1]!.strategyHash }), trials).join(), /not-a-kept-trial/u);
    assert.match(verifyPromotedText(mk({ status: "PROVEN" }), trials).join(), /PROVEN/u);
    // M2: strict ISO-8601 (or exact YYYY-MM-DD) and real calendar dates only.
    assert.deepEqual(verifyPromotedText(mk({ promotedAt: "2026-12-01" }), trials), []);
    assert.deepEqual(verifyPromotedText(mk({ promotedAt: "2026-12-01T20:00:00Z" }), trials), []);
    for (const bad of ["2026-12-01garbage", "2026-12-01T20:00:00", "2026-12-01T20:00:00+00:00", "2026-02-30", "2026-13-01T00:00:00Z", "2026-12-01T25:00:00Z", "2026-12-01T20:00:00.5Z", " 2026-12-01", "2026-12-01\n", "", 5]) {
      assert.match(verifyPromotedText(mk({ promotedAt: bad }), trials).join(), /promotedAt-not-strict-iso/u, String(bad));
    }
    for (const bad of ["2026-12-02garbage", "2026-02-30", "2026-12-2", "20261202"]) {
      assert.match(verifyPromotedText(mk({ firstScoredSessionDate: bad }), trials).join(), /firstScoredSessionDate-not-strict-date/u, bad);
    }
    // M3: aggregate-only on every promoted entry; no duplicate promotions of one strategyHash.
    assert.match(verifyPromotedText(mk({ securityIds: ["x"] }), trials).join(), /aggregate-only/u);
    assert.match(verifyPromotedText(mk({ note: "ticker AAPL" }), trials).join(), /aggregate-only/u);
    const first = JSON.parse(mk({}).trim()) as Record<string, unknown>;
    const second: Record<string, unknown> = { ...first, promotedSeq: 1, prevHash: first.hash, firstScoredSessionDate: "2026-12-03" };
    second.hash = recordHash(second);
    const dup = `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`;
    assert.match(verifyPromotedText(dup, trials).join(), /line-1:duplicate-promotion/u);
    // PR #153 schema: the frozen spec and the source trial's own chain hash are pinned.
    assert.match(verifyPromotedText(mk({ sourceTrialHash: "f".repeat(64) }), trials).join(), /sourceTrialHash/u);
    assert.match(verifyPromotedText(mk({ spec: trials[1]!.spec }), trials).join(), /spec-hash-mismatch/u);
    assert.match(verifyPromotedText(mk({ spec: { version: 1 } }), trials).join(), /spec-invalid/u);
    assert.match(verifyPromotedText(mk({ firstScoredSessionDate: "2026-11-20", promotedAt: "2026-11-01T00:00:00Z" }), trials).join(), /first-scored-not-after-holdout/u);
    assert.deepEqual(verifyPromotedText(mk({ firstScoredSessionDate: "2026-11-21", promotedAt: "2026-11-20T23:59:59Z" }), trials), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("promote(): stamps promotedAt from the clock, pins spec + source hash, refuses retroactive / holdout / non-KEEP", () => {
  const dir = tmp();
  try {
    const l = new AutoresearchLedger(dir);
    const keep = l.append(body(0));
    l.append(body(1, { decision: "EXPLORATORY_REVERT" }));
    const now = () => "2026-12-01T20:00:00.000Z";
    assert.throws(() => l.promote({ sourceTrialSeq: 1, firstScoredSessionDate: "2026-12-03", now }), /not-a-kept-trial/u);
    assert.throws(() => l.promote({ sourceTrialSeq: 0, firstScoredSessionDate: "2026-12-01", now }), /retroactive/u);
    assert.throws(() => l.promote({ sourceTrialSeq: 0, firstScoredSessionDate: "2026-11-30", now }), /retroactive/u);
    assert.throws(() => l.promote({ sourceTrialSeq: 0, firstScoredSessionDate: "2026-11-20", now: () => "2026-11-01T00:00:00.000Z" }), /first-scored-not-after-holdout/u);
    const rec = l.promote({ sourceTrialSeq: 0, firstScoredSessionDate: "2026-12-02", now });
    assert.equal(rec.promotedAt, "2026-12-01T20:00:00.000Z");
    assert.equal(rec.sourceTrialHash, keep.hash);
    assert.equal(rec.strategyHash, keep.strategyHash);
    assert.deepEqual(rec.spec, keep.spec);
    assert.equal(l.readPromoted().length, 1);
    assert.throws(() => l.promote({ sourceTrialSeq: 0, firstScoredSessionDate: "2026-12-04", now }), /duplicate-promotion/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });

test("CI check: append-only against the base branch (byte prefix), rewrites and truncations fail", () => {
  const dir = tmp();
  try {
    git(dir, "init", "-q", "-b", "main");
    const ld = join(dir, "autoresearch-ledger");
    mkdirSync(ld);
    writeFileSync(join(ld, "promoted.jsonl"), "");
    const l = new AutoresearchLedger(ld);
    l.append(body(0));
    l.append(body(1));
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    git(dir, "checkout", "-q", "-b", "feature");
    assert.deepEqual(autoresearchLedgerProblems(dir, autoresearchCheckBase(dir, "main")), []);
    l.append(body(2));
    assert.deepEqual(autoresearchLedgerProblems(dir, autoresearchCheckBase(dir, "main")), []);
    // A fully re-chained rewrite (valid on its own) is still caught against the base.
    const p = join(ld, "trials.jsonl");
    const saved = readFileSync(p, "utf8");
    const savedHead = readFileSync(`${p}.head`, "utf8");
    rmSync(p);
    rmSync(`${p}.head`);
    const l2 = new AutoresearchLedger(ld);
    l2.append(body(0, { objective: 5 }));
    assert.deepEqual(autoresearchLedgerProblems(dir), []);
    assert.match(autoresearchLedgerProblems(dir, autoresearchCheckBase(dir, "main")).join(), /not-append-only-vs-base/u);
    writeFileSync(p, saved);
    writeFileSync(`${p}.head`, savedHead);
    assert.deepEqual(autoresearchLedgerProblems(dir, autoresearchCheckBase(dir, "main")), []);
    assert.throws(() => autoresearchCheckBase(dir, "nope"), /AUTORESEARCH_BASE_REF_MISSING/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("committed autoresearch-ledger/ in this repo verifies (and against HEAD)", () => {
  const top = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  assert.deepEqual(autoresearchLedgerProblems(top, "HEAD"), []);
  const readme = readFileSync(join(top, "autoresearch-ledger", "README.md"), "utf8");
  for (const zone of ["Zone 1", "Zone 2", "Zone 3", "Zone 4"]) assert.match(readme, new RegExp(zone, "u"));
  const { problems } = verifyTrialsText(readFileSync(join(top, "autoresearch-ledger", "trials.jsonl"), "utf8"));
  assert.deepEqual(problems, []);
});

test("CI (tests.yml) runs the autoresearch ledger check against main; pnpm test includes src/autoresearch", () => {
  const yml = readFileSync(new URL("../../.github/workflows/tests.yml", import.meta.url), "utf8");
  assert.match(yml, /run: pnpm -s exec tsx src\/autoresearch-ledger-check\.ts origin\/main\n/u);
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts.test ?? "", /src\/autoresearch\/\*\.test\.ts/u);
});

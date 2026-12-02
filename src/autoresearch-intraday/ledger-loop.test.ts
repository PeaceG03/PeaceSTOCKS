import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { intradayCheckBase, intradayLedgerProblems } from "../autoresearch-intraday-ledger-check";
import { autoresearchIntradayMain } from "../autoresearch-intraday-cli";
import { saveIntradayColumnar } from "./columnar";
import { assertIntradayLedgerDir, IntradayLedger, verifyIntradayPromotedText, verifyIntradayTrialsText } from "./ledger";
import { runIntradayLoop } from "./loop";
import { randomColumnar } from "./test-fixtures";

const tmp = (): string => mkdtempSync(join(tmpdir(), "intraday-ledger-"));
let tick = 0;
const fixedNow = (): string => new Date(Date.UTC(2026, 10, 30, 12, 0, tick++)).toISOString();
const data = randomColumnar({ sessions: 25, slots: 40, seed: 5, halfDayEvery: 9, driftScale: 0.002 }); // planted within-session momentum -> KEEPs exist
const loop = (ledgerDir: string, maxTrials: number, seed = 1) => runIntradayLoop({ data, ledgerDir, seed, maxTrials, maxSeconds: 600, evalConfig: {}, runId: "syn", now: fixedNow, clockMs: () => 0 });
const stripTs = (text: string) => text.split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l) as Record<string, unknown>; return r.strategyHash; });

test("loop: deterministic and resumable (3 + 3 trials == 6 trials), seed first, cumulative trials monotonic", () => {
  const dir = tmp();
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    const s1 = loop(a, 6);
    assert.equal(s1.trialsThisRun, 6);
    assert.equal(s1.cumulativeSearchTrials, 6);
    loop(b, 3);
    const s2 = loop(b, 3);
    assert.equal(s2.startTrialSeq, 3);
    assert.equal(s2.cumulativeSearchTrials, 6);
    const ta = readFileSync(join(a, "trials.jsonl"), "utf8");
    const tb = readFileSync(join(b, "trials.jsonl"), "utf8");
    assert.deepEqual(stripTs(ta), stripTs(tb));
    const { records, problems } = verifyIntradayTrialsText(ta);
    assert.deepEqual(problems, []);
    assert.equal(records[0]!.mutationOp, "seed");
    records.forEach((r, k) => {
      assert.equal(r.cumulativeSearchTrials, k + 1);
      assert.equal(r.heldOutEvaluated, false);
      assert.equal(r.delistedCoverage, "MISSING");
      assert.deepEqual(r.evalConfig, { executionDelayBars: 3, costBpsPerSide: 15, untradedClosePenaltyBps: 50 });
      assert.match(r.decision, /^EXPLORATORY_(KEEP|REVERT|REJECT_GATE)$/u);
      assertAutoresearchArtifactAggregateOnly(r, `line-${k}`); // workflow artifact check must pass on new trials
    });
    assert.throws(() => runIntradayLoop({ data, ledgerDir: join(dir, "c"), seed: 1, maxTrials: 1, maxSeconds: 600, evalConfig: { executionDelayBars: 2 }, runId: "x" }), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
    assert.throws(() => runIntradayLoop({ data, ledgerDir: join(dir, "c"), seed: 1, maxTrials: 1, maxSeconds: 600, evalConfig: { costBpsPerSide: 9 }, runId: "x" }), /AUTORESEARCH_COST_FLOOR/u);
    // Budget: max-seconds stops before evaluating.
    let t = 0;
    const s3 = runIntradayLoop({ data, ledgerDir: join(dir, "d"), seed: 1, maxTrials: 50, maxSeconds: 1, evalConfig: {}, runId: "x", now: fixedNow, clockMs: () => (t += 600) });
    assert.equal(s3.stopReason, "max-seconds");
    assert.ok(s3.trialsThisRun < 50);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger: tampering, PROVEN, stamps, floors and duplicate promotions are detected", () => {
  const dir = tmp();
  try {
    const ld = join(dir, "l");
    loop(ld, 4);
    const text = readFileSync(join(ld, "trials.jsonl"), "utf8");
    const lines = text.split("\n").filter(Boolean);
    const edit = (k: number, f: (r: Record<string, unknown>) => void): string => lines.map((l, j) => { if (j !== k) return l; const r = JSON.parse(l) as Record<string, unknown>; f(r); return JSON.stringify(r); }).join("\n") + "\n";
    const expectProblem = (t: string, re: RegExp): void => assert.ok(verifyIntradayTrialsText(t).problems.some((p) => re.test(p)), re.source);
    expectProblem(edit(1, (r) => (r.heldOutEvaluated = true)), /heldOutEvaluated/u);
    expectProblem(edit(1, (r) => (r.delistedCoverage = "FULL")), /delistedCoverage/u);
    expectProblem(edit(1, (r) => (r.survivorshipDisclosure = false)), /survivorshipDisclosure/u);
    expectProblem(edit(1, (r) => ((r.evalConfig as Record<string, number>).executionDelayBars = 2)), /execution-delay-floor/u);
    expectProblem(edit(1, (r) => ((r.evalConfig as Record<string, number>).costBpsPerSide = 9)), /cost-floor/u);
    expectProblem(edit(1, (r) => ((r.evalConfig as Record<string, number>).untradedClosePenaltyBps = 10)), /penalty-floor/u);
    expectProblem(edit(1, (r) => (r.timestamp = "2026-11-31T25:00:00Z")), /timestamp-not-strict-iso/u);
    expectProblem(edit(1, (r) => (r.devWindow = { from: "2025-01-06", to: "2026-09-01" })), /dev-window/u);
    expectProblem(edit(1, (r) => (r.tickers = ["SYN0001"])), /aggregate-only/u);
    expectProblem(edit(2, (r) => (r.objective = 99)), /hash/u);
    expectProblem(edit(1, (r) => (r.decision = "PROVEN")), /^trials:forbidden-status-PROVEN$/u);
    expectProblem(edit(1, (r) => (r.decision = "PROVEN")), /decision:PROVEN/u);
    expectProblem(lines.slice(1).join("\n") + "\n", /trialSeq|prevHash/u);
    // Promotions: only KEEP trials, no duplicates, firstScored after the holdout and after promotedAt.
    const l = new IntradayLedger(ld);
    const keep = l.read().find((r) => r.decision === "EXPLORATORY_KEEP");
    assert.ok(keep, "fixture must produce a KEEP");
    {
      l.promote({ sourceTrialSeq: keep!.trialSeq, firstScoredSessionDate: "2026-12-02", now: () => "2026-12-01T10:00:00.000Z" });
      assert.throws(() => l.promote({ sourceTrialSeq: keep!.trialSeq, firstScoredSessionDate: "2026-12-03", now: () => "2026-12-01T10:00:00.000Z" }), /duplicate-promotion/u);
      const p = readFileSync(join(ld, "promoted.jsonl"), "utf8");
      assert.deepEqual(verifyIntradayPromotedText(p, l.read()), []);
      assert.ok(verifyIntradayPromotedText(p.replace('"firstScoredSessionDate":"2026-12-02"', '"firstScoredSessionDate":"2026-11-01"'), l.read()).length > 0);
    }
    const reject = l.read().find((r) => r.decision !== "EXPLORATORY_KEEP");
    assert.ok(reject);
    assert.throws(() => l.promote({ sourceTrialSeq: reject!.trialSeq, firstScoredSessionDate: "2026-12-02", now: () => "2026-12-01T10:00:00.000Z" }), /not-a-kept-trial/u);
    // Ledger location: never inside the research or daily autoresearch ledgers.
    for (const bad of ["research-ledger", "autoresearch-ledger", "research-ledger/sub", "autoresearch-ledger/x"]) assert.throws(() => assertIntradayLedgerDir(join(dir, bad)), /INTRADAY_LEDGER_LOCATION/u);
    assertIntradayLedgerDir(join(dir, "autoresearch-intraday-ledger"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const gitEnv = (dir: string, date?: string) => ({ PATH: process.env.PATH ?? "", HOME: dir, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) });
const git = (dir: string, date: string | undefined, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv(dir, date) });

test("ledger check: append-only vs base, --require-committed via git blame --first-parent, shallow clones refused", () => {
  const dir = tmp();
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, undefined, "init", "-q", "-b", "main");
    const ld = join(repo, "autoresearch-intraday-ledger");
    mkdirSync(ld);
    writeFileSync(join(ld, "trials.jsonl"), "");
    writeFileSync(join(ld, "promoted.jsonl"), "");
    git(repo, "2026-11-28T12:00:00Z", "add", "-A");
    git(repo, "2026-11-28T12:00:00Z", "commit", "-qm", "empty ledger");
    assert.deepEqual(intradayLedgerProblems(repo, intradayCheckBase(repo, "main")), []);
    // Grow the ledger on a branch with a KEEP and a promotion.
    const keepData = randomColumnar({ sessions: 25, slots: 40, seed: 5, halfDayEvery: 9, driftScale: 0.002 }); // planted within-session momentum -> KEEPs exist
    runIntradayLoop({ data: keepData, ledgerDir: ld, seed: 1, maxTrials: 3, maxSeconds: 600, evalConfig: {}, runId: "syn", now: fixedNow, clockMs: () => 0 });
    const l = new IntradayLedger(ld);
    const trials = l.read();
    const keep = trials.find((r) => r.decision === "EXPLORATORY_KEEP");
    assert.ok(keep);
    git(repo, undefined, "checkout", "-qb", "feature");
    l.promote({ sourceTrialSeq: keep!.trialSeq, firstScoredSessionDate: "2026-12-03", now: () => "2026-12-01T10:00:00.000Z" });
    git(repo, "2026-12-01T12:00:00Z", "add", "-A");
    git(repo, "2026-12-01T12:00:00Z", "commit", "-qm", "trials + promotion");
    git(repo, undefined, "checkout", "-q", "main");
    git(repo, "2026-12-04T12:00:00Z", "merge", "--no-ff", "-qm", "merge late", "feature");
    assert.deepEqual(intradayLedgerProblems(repo, intradayCheckBase(repo, "main")), []);
    // On the branch itself the promotion commit (12-01) is strictly before firstScored (12-03).
    git(repo, undefined, "checkout", "-q", "feature");
    assert.deepEqual(intradayLedgerProblems(repo, undefined, undefined, { requireCommitted: true }), []);
    git(repo, undefined, "checkout", "-q", "main");
    {
      // The branch commit is on time, but main got it on 12-04 (after firstScored 12-03): --first-parent flags it.
      assert.ok(intradayLedgerProblems(repo, undefined, undefined, { requireCommitted: true }).some((p) => /committed-on-or-after-firstScoredSessionDate/u.test(p)));
    }
    // Rewriting history of a committed line is caught against the base.
    const head = git(repo, undefined, "rev-parse", "HEAD").trim();
    const t = readFileSync(join(ld, "trials.jsonl"), "utf8").split("\n");
    writeFileSync(join(ld, "trials.jsonl"), [t[1], t[0], ...t.slice(2)].join("\n"));
    const problems = intradayLedgerProblems(repo, head);
    assert.ok(problems.some((p) => /not-append-only-vs-base/u.test(p)));
    assert.ok(problems.some((p) => /trialSeq|prevHash/u.test(p)));
    git(repo, undefined, "checkout", "-q", "--", ".");
    assert.throws(() => intradayCheckBase(repo, "no-such-ref"), /INTRADAY_BASE_REF_MISSING/u);
    assert.throws(() => intradayLedgerProblems(repo, undefined, join(repo, "autoresearch-ledger")), /INTRADAY_LEDGER_LOCATION/u);
    // Shallow clone: --require-committed refuses.
    const shallow = join(dir, "shallow");
    execFileSync("git", ["-c", "protocol.file.allow=always", "clone", "-q", "--depth", "1", `file://${repo}`, shallow], { encoding: "utf8", env: gitEnv(dir) });
    assert.throws(() => intradayLedgerProblems(shallow, undefined, undefined, { requireCommitted: true }), /shallow-repository/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: refuses delay < 3, cost < 10, holdout / unseal / live args, held-out dates, ledgers in research dirs", async () => {
  const dir = tmp();
  try {
    const cache = join(dir, "cache");
    saveIntradayColumnar(cache, data);
    const base = ["run", "--cache", cache, "--ledger-dir", join(dir, "ld"), "--out", join(dir, "r.json"), "--max-trials", "3", "--engine", "flat-v1"];
    await assert.rejects(autoresearchIntradayMain([...base, "--execution-delay-bars", "2"], { log: () => {} }), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
    await assert.rejects(autoresearchIntradayMain([...base, "--cost-bps", "9.5"], { log: () => {} }), /AUTORESEARCH_COST_FLOOR/u);
    for (const bad of ["unseal", "--holdout", "--live", "--heldout-from", "holdout-eval-cli"]) await assert.rejects(autoresearchIntradayMain([...base, bad], { log: () => {} }), /refused|INTRADAY/u);
    await assert.rejects(autoresearchIntradayMain([...base, "--note", "2026-09-01"], { log: () => {} }), /INTRADAY_REFUSED_HOLDOUT/u);
    await assert.rejects(autoresearchIntradayMain(["run", "--cache", cache, "--ledger-dir", join(dir, "research-ledger"), "--out", join(dir, "r.json")], { log: () => {} }), /INTRADAY_LEDGER_LOCATION/u);
    const report = (await autoresearchIntradayMain(base, { log: () => {} })) as Record<string, unknown>;
    assert.equal(report.kind, "autoresearch-intraday-report");
    assert.equal(report.trialsThisRun, 3);
    assert.equal(report.heldOutEvaluated, false);
    const written = readFileSync(join(dir, "r.json"), "utf8");
    assertAutoresearchArtifactAggregateOnly(JSON.parse(written));
    assert.doesNotMatch(written, /SYN\d|securityId|"ids"/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

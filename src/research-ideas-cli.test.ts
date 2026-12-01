import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppendOnlyLog } from "./append-only-log";
import { RESEARCH_LEDGER_DIR } from "./research-harness-cli";
import { writeSyntheticStore } from "./research-fixture";
import { computeDevDataManifest } from "./research-dev-cache";
import { PREREGISTERED_IDEA_IDS } from "./research-idea-scores";
import {
  ideasMain,
  loadValidatedIdeaDevCache,
  PREREGISTER_UNVERIFIED,
  verifyCommittedPreregistration,
} from "./research-ideas-cli";
import {
  AGGREGATE_ONLY_LEAK,
  DEV_BASELINE_NOT_SEALED,
  IDEAS_DEV_CACHE,
  IDEAS_FAMILY_SIZE,
  IDEAS_SUMMARY_TITLE,
  assertAggregateOnly,
  assertDevSealed,
  assertIdeasReport,
  researchIdeasSummaryMain,
} from "./research-ideas-artifact";
import { formatBaselineSummaryMarkdown, writeBaselineSummary } from "./research-baseline-artifact";

const base = (root: string, out: string, heldOutTo = "2025-08-29") => [
  "ideas", "--data", root, "--out", out, "--from", "2025-04-01", "--heldout-from", "2025-08-01", "--heldout-to", heldOutTo,
  "--train", "20", "--test", "20", "--embargo", "1", "--min-bars", "1",
];

const sha = (rel: string): string =>
  createHash("sha256").update(readFileSync(new URL(`../${rel}`, import.meta.url))).digest("hex");

function writeTestPreregistration(
  ledgerDir: string,
  tweak?: (entry: Record<string, unknown>) => void,
  opts?: { skipPeek?: boolean; skipPrereg?: boolean },
): void {
  mkdirSync(ledgerDir, { recursive: true });
  const log = new AppendOnlyLog<Record<string, unknown>>(join(ledgerDir, "preregistration.jsonl"));
  if (!opts?.skipPeek) {
    log.append({
      type: "PEEK_DISCLOSURE",
      window: { from: "2026-08-27", to: "2026-11-20" },
      peekedWindow: { from: "2026-08-27", to: "2026-11-19" },
      disclosure: "2026-08-27..2026-11-19 peeked; no candidate was designed or tuned around that peek.",
    });
  }
  if (!opts?.skipPrereg) {
    const entry: Record<string, unknown> = {
      type: "PREREGISTER",
      version: "research-preregistration-v1",
      configPath: "config/research-preregistration-v1.json",
      configSha256: sha("config/research-preregistration-v1.json"),
      docPath: "docs/RESEARCH_PREREGISTRATION.md",
      docSha256: sha("docs/RESEARCH_PREREGISTRATION.md"),
      baselineVariantsCount: 15,
      candidateIds: [...PREREGISTERED_IDEA_IDS],
      candidateCount: 13,
      holmFamilySize: 28,
      heldOutWindow: { from: "2026-08-27", to: "2026-11-20" },
    };
    tweak?.(entry);
    log.append(entry);
  }
}

test("ideas CLI is pinned, refuses unseal and holdout-eval, and does not write the repository ledger on a refusal", async () => {
  const files = ["variants.jsonl", "variants.jsonl.head", "heldout.jsonl", "heldout.jsonl.head", "preregistration.jsonl", "preregistration.jsonl.head"];
  const before = files.map((f) => readFileSync(join(RESEARCH_LEDGER_DIR, f), "utf8"));
  const out = mkdtempSync(join(tmpdir(), "ideas-refuse-"));
  try {
    await assert.rejects(ideasMain(["unseal", "--out", out]), /IDEAS_DEV_ONLY:unseal/u);
    await assert.rejects(ideasMain(["ideas", "--out", out, "src/holdout-eval-cli.ts"]), /IDEAS_DEV_ONLY:holdout-eval/u);
    await assert.rejects(ideasMain(["baseline", "--out", out]), /EXPECTED_IDEAS/u);
    await assert.rejects(ideasMain(["ideas", "--out", out, "--ledger", "x"]), /LEDGER_IS_PINNED/u);
    await assert.rejects(ideasMain(["ideas", "--out", out, "--scanner", "x"]), /SCANNER_LABEL_IS_DERIVED/u);
    assert.deepEqual(files.map((f) => readFileSync(join(RESEARCH_LEDGER_DIR, f), "utf8")), before);
    assert.deepEqual(readdirSync(out), []);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("verifyCommittedPreregistration accepts the committed m=28 record and a valid temp ledger", () => {
  const official = verifyCommittedPreregistration(RESEARCH_LEDGER_DIR);
  assert.equal(official.holmFamilySize, 28);
  assert.equal(official.baselineVariantsCount, 15);
  assert.equal(official.candidateCount, 13);
  assert.match(official.preregistrationHead, /^[0-9a-f]{64}$/u);
  const dir = mkdtempSync(join(tmpdir(), "prereg-ok-"));
  try {
    writeTestPreregistration(join(dir, "ledger"));
    const verified = verifyCommittedPreregistration(join(dir, "ledger"));
    assert.equal(verified.holmFamilySize, 28);
    assert.match(verified.preregistrationHead, /^[0-9a-f]{64}$/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("tampered configSha256, missing PREREGISTER, wrong holmFamilySize, and missing PEEK_DISCLOSURE all throw before evaluation", async () => {
  const cases: Array<{ name: string; tweak?: (e: Record<string, unknown>) => void; opts?: { skipPeek?: boolean; skipPrereg?: boolean }; pattern: RegExp }> = [
    { name: "tampered-sha", tweak: (e) => { e.configSha256 = "ab".repeat(32); }, pattern: new RegExp(`${PREREGISTER_UNVERIFIED}:config-sha256`) },
    { name: "missing-prereg", opts: { skipPrereg: true }, pattern: new RegExp(`${PREREGISTER_UNVERIFIED}:preregister`) },
    { name: "wrong-holm", tweak: (e) => { e.holmFamilySize = 23; }, pattern: new RegExp(`${PREREGISTER_UNVERIFIED}:holm-family-size:23`) },
    { name: "missing-peek", opts: { skipPeek: true }, pattern: new RegExp(`${PREREGISTER_UNVERIFIED}:peek-disclosure`) },
  ];
  for (const row of cases) {
    const root = mkdtempSync(join(tmpdir(), `prereg-fail-${row.name}-`));
    const ledgerDir = join(root, "ledger");
    const out = join(root, "out");
    try {
      writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
      writeTestPreregistration(ledgerDir, row.tweak, row.opts);
      assert.throws(() => verifyCommittedPreregistration(ledgerDir), row.pattern, row.name);
      await assert.rejects(ideasMain(base(root, out), { ledgerDir, scannerLabel: "test-scanner" }), row.pattern, row.name);
      assert.equal(existsSync(join(out, "ideas.json")), false, `${row.name} wrote ideas.json`);
      assert.equal(existsSync(join(ledgerDir, "variants.jsonl")), false, `${row.name} opened the variant log`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("ideas CLI evaluates all 13 preregistered ideas on the development window, Holm-corrected, holdout sealed", async () => {
  const root = mkdtempSync(join(tmpdir(), "ideas-cli-"));
  const ledgerDir = join(root, "ledger");
  const out = join(root, "out");
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    writeTestPreregistration(ledgerDir);
    await ideasMain(base(root, out), { ledgerDir, scannerLabel: "test-scanner" });
    const report = JSON.parse(readFileSync(join(out, "ideas.json"), "utf8")) as {
      heldOutEvaluated: boolean;
      developmentTo: string;
      familySize: number;
      holmFamilySize: number;
      preregistrationHead: string;
      devCacheVersion: number;
      variantsTried: number;
      dataWarning: string;
      results: Array<{ record: { name: string }; familySize: number; verdict: { verdict: string } }>;
    };
    assert.equal(report.heldOutEvaluated, false);
    assert.ok(report.developmentTo < "2025-08-01");
    assert.equal(report.results.length, 13);
    assert.equal(report.familySize, 28);
    assert.equal(report.holmFamilySize, 28);
    assert.equal(report.devCacheVersion, 3);
    assert.match(report.preregistrationHead, /^[0-9a-f]{64}$/u);
    assert.ok(report.results.every((r) => r.familySize === 28));
    assert.equal(new Set(report.results.map((r) => r.record.name)).size, 13);
    assert.doesNotMatch(JSON.stringify(report), /\b(securityId|currentSymbol|ticker|figi|cusip|isin)\b/iu);
    assert.doesNotMatch(report.dataWarning, /\bticker\b/iu);
    assert.doesNotThrow(() => assertIdeasReport(report));
    const variants = readFileSync(join(ledgerDir, "variants.jsonl"), "utf8").trimEnd().split("\n");
    const heldout = readFileSync(join(ledgerDir, "heldout.jsonl"), "utf8").trimEnd().split("\n");
    assert.equal(variants.length, 13);
    assert.equal(heldout.length, 13);
    assert.ok(heldout.every((line) => line.includes('"type":"REGISTER"') && !/EVALUAT|UNSEAL/u.test(line)));
    assert.deepEqual(readdirSync(out).filter((f) => /jsonl|head|marker/u.test(f)), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("loadValidatedIdeaDevCache refuses a v2 cache and any session date >= 2026-08-27", () => {
  const root = mkdtempSync(join(tmpdir(), "ideas-cache-"));
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    const manifest = computeDevDataManifest(root, "2025-03-03", "2026-08-27");
    const session = {
      kind: "session",
      sessionDate: "2026-08-24",
      entryDate: "2026-08-25",
      exitDate: "2026-08-26",
      universeSize: 0,
      universeMean: 0,
      candidates: [],
    };
    const v2 = join(root, "v2.jsonl");
    writeFileSync(v2, `${JSON.stringify({ kind: "dev-cache-meta", version: 2, from: "2025-03-03", heldOutStart: "2026-08-27", sessionCount: 1, manifest })}\n${JSON.stringify(session)}\n`);
    assert.throws(
      () => loadValidatedIdeaDevCache({ cachePath: v2, dataRoot: root, from: "2025-03-03", heldOutStart: "2026-08-27" }),
      /DEV_CACHE_INVALID_META/u,
    );
    const late = join(root, "late.jsonl");
    writeFileSync(
      late,
      `${JSON.stringify({ kind: "dev-cache-meta", version: 3, from: "2025-03-03", heldOutStart: "2026-08-27", sessionCount: 1, manifest })}\n${JSON.stringify({ ...session, sessionDate: "2026-08-27", entryDate: "2026-08-28", exitDate: "2026-08-31" })}\n`,
    );
    assert.throws(
      () => loadValidatedIdeaDevCache({ cachePath: late, dataRoot: root, from: "2025-03-03", heldOutStart: "2026-08-27" }),
      /DEV_CACHE_REFUSED_HELDOUT:cached-session:2026-08-27>=2026-08-27/u,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const cleanReport = {
  scanner: "abc123def456:deadbeef",
  from: "2025-03-03",
  developmentTo: "2026-08-26",
  heldOut: { from: "2026-08-27", to: "2026-11-20" },
  heldOutEvaluated: false,
  variantsTried: 28,
  familySize: 28,
  holmFamilySize: 28,
  devCacheVersion: 3,
  preregistrationHead: "aa".repeat(32),
  tickerDateCollisions: { collidingTickerDates: 2, excludedSecurityDates: 4, excludedBars: 4 },
  foldsConfig: { trainSessions: 63, testSessions: 63, embargoSessions: 2, mode: "rolling" },
  results: [
    {
      file: "zscore_baseline_top15.json",
      record: {
        name: "zscore_baseline_top15",
        folds: [{ train: { from: "2025-03-03", to: "2025-06-02" }, testWindow: { from: "2025-06-05", to: "2025-09-02" } }],
        pooled: {
          sessions: 200, meanNet: 0.0005, excessUniverse: { mean: 0.0001 }, excessSpy: { mean: 0.0002 }, maxDrawdownNet: 0.04,
        },
      },
      adjustedP: 1,
      foldsPositive: 2,
      verdict: { verdict: "NOT_PROVEN" },
    },
  ],
};

test("ideas artifact validator kills leaks, requires familySize 28 and dev-cache v3, and refuses a held-out evaluation", () => {
  assert.doesNotThrow(() => assertAggregateOnly(cleanReport));
  assert.doesNotThrow(() => assertDevSealed(cleanReport));
  assert.doesNotThrow(() => assertIdeasReport(cleanReport));
  const markdown = formatBaselineSummaryMarkdown({ ...cleanReport, title: IDEAS_SUMMARY_TITLE });
  assert.match(markdown, /Development Ideas/u);
  assert.match(markdown, /Holm family size:\*\* 28/u);
  assert.match(markdown, /Colliding symbol-dates excluded:\*\* 2 dates/u);
  assert.doesNotMatch(markdown, /\bticker\b/iu);
  assert.doesNotThrow(() => assertAggregateOnly(markdown));
  assert.throws(() => assertDevSealed({ ...cleanReport, heldOutEvaluated: true }), new RegExp(DEV_BASELINE_NOT_SEALED));
  assert.throws(() => assertAggregateOnly({ ...cleanReport, ticker: "AAA" }), new RegExp(AGGREGATE_ONLY_LEAK));
  assert.throws(() => assertIdeasReport({ ...cleanReport, familySize: 23 }), new RegExp(IDEAS_FAMILY_SIZE));
  assert.throws(() => assertIdeasReport({ ...cleanReport, holmFamilySize: 23 }), new RegExp(IDEAS_FAMILY_SIZE));
  assert.throws(() => assertIdeasReport({ ...cleanReport, devCacheVersion: 2 }), new RegExp(IDEAS_DEV_CACHE));
  assert.throws(
    () => assertIdeasReport({
      ...cleanReport,
      results: [{ ...cleanReport.results[0], record: { ...cleanReport.results[0]!.record, folds: [{ train: { from: "2025-03-03", to: "2025-06-02" }, testWindow: { from: "2026-08-27", to: "2026-11-20" } }] } }],
    }),
    new RegExp(DEV_BASELINE_NOT_SEALED),
  );

  const dir = mkdtempSync(join(tmpdir(), "ideas-art-"));
  try {
    const input = join(dir, "ideas.json");
    const summary = join(dir, "summary.md");
    const output = join(dir, "out.json");
    writeFileSync(input, `${JSON.stringify(cleanReport, null, 2)}\n`);
    const written = researchIdeasSummaryMain(["--in", input, "--out", output], { GITHUB_STEP_SUMMARY: summary });
    assert.equal(written.heldOutEvaluated, false);
    const text = readFileSync(summary, "utf8");
    assert.match(text, /Development Ideas/u);
    assert.doesNotMatch(text, /\bticker\b/iu);
    const leaky = join(dir, "leaky.json");
    writeFileSync(leaky, `${JSON.stringify({ ...cleanReport, securityId: "sec_inactive_OLD" }, null, 2)}\n`);
    assert.throws(() => writeBaselineSummary({ inFile: leaky, env: { GITHUB_STEP_SUMMARY: summary }, title: IDEAS_SUMMARY_TITLE }), new RegExp(AGGREGATE_ONLY_LEAK));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

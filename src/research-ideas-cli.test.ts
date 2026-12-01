import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RESEARCH_LEDGER_DIR } from "./research-harness-cli";
import { ideasMain } from "./research-ideas-cli";
import { writeSyntheticStore } from "./research-fixture";
import {
  AGGREGATE_ONLY_LEAK,
  DEV_BASELINE_NOT_SEALED,
  assertAggregateOnly,
  assertDevSealed,
  IDEAS_SUMMARY_TITLE,
  researchIdeasSummaryMain,
} from "./research-ideas-artifact";
import { formatBaselineSummaryMarkdown, writeBaselineSummary } from "./research-baseline-artifact";

const base = (root: string, out: string, heldOutTo = "2025-08-29") => [
  "ideas", "--data", root, "--out", out, "--from", "2025-04-01", "--heldout-from", "2025-08-01", "--heldout-to", heldOutTo,
  "--train", "20", "--test", "20", "--embargo", "1", "--min-bars", "1",
];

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

test("ideas CLI evaluates all 13 preregistered ideas on the development window, Holm-corrected, holdout sealed", async () => {
  const root = mkdtempSync(join(tmpdir(), "ideas-cli-"));
  const ledgerDir = join(root, "ledger");
  const out = join(root, "out");
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    await ideasMain(base(root, out), { ledgerDir, scannerLabel: "test-scanner" });
    const report = JSON.parse(readFileSync(join(out, "ideas.json"), "utf8")) as {
      heldOutEvaluated: boolean;
      developmentTo: string;
      familySize: number;
      variantsTried: number;
      dataWarning: string;
      results: Array<{ record: { name: string }; familySize: number; verdict: { verdict: string } }>;
    };
    assert.equal(report.heldOutEvaluated, false);
    assert.ok(report.developmentTo < "2025-08-01");
    assert.equal(report.results.length, 13);
    assert.ok(report.results.every((r) => r.familySize === report.familySize));
    assert.ok(report.familySize >= 13);
    assert.equal(new Set(report.results.map((r) => r.record.name)).size, 13);
    assert.doesNotMatch(JSON.stringify(report), /\b(securityId|currentSymbol|ticker|figi|cusip|isin)\b/iu);
    assert.doesNotMatch(report.dataWarning, /\bticker\b/iu);
    assert.doesNotThrow(() => assertAggregateOnly(report));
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

test("ideas artifact validator kills leaks, refuses a held-out evaluation, and writes an ideas title without the word ticker", () => {
  const clean = {
    scanner: "abc123def456:deadbeef",
    from: "2025-03-03",
    developmentTo: "2026-08-26",
    heldOut: { from: "2026-08-27", to: "2026-11-20" },
    heldOutEvaluated: false,
    variantsTried: 28,
    familySize: 28,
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
  assert.doesNotThrow(() => assertAggregateOnly(clean));
  assert.doesNotThrow(() => assertDevSealed(clean));
  const markdown = formatBaselineSummaryMarkdown({ ...clean, title: IDEAS_SUMMARY_TITLE });
  assert.match(markdown, /Development Ideas/u);
  assert.match(markdown, /Holm family size:\*\* 28/u);
  assert.match(markdown, /Colliding symbol-dates excluded:\*\* 2 dates/u);
  assert.doesNotMatch(markdown, /\bticker\b/iu);
  assert.doesNotThrow(() => assertAggregateOnly(markdown));
  assert.throws(() => assertDevSealed({ ...clean, heldOutEvaluated: true }), new RegExp(DEV_BASELINE_NOT_SEALED));
  assert.throws(() => assertAggregateOnly({ ...clean, ticker: "AAA" }), new RegExp(AGGREGATE_ONLY_LEAK));

  const dir = mkdtempSync(join(tmpdir(), "ideas-art-"));
  try {
    const input = join(dir, "ideas.json");
    const summary = join(dir, "summary.md");
    const output = join(dir, "out.json");
    writeFileSync(input, `${JSON.stringify(clean, null, 2)}\n`);
    const written = researchIdeasSummaryMain(["--in", input, "--out", output], { GITHUB_STEP_SUMMARY: summary });
    assert.equal(written.heldOutEvaluated, false);
    const text = readFileSync(summary, "utf8");
    assert.match(text, /Development Ideas/u);
    assert.doesNotMatch(text, /\bticker\b/iu);
    const leaky = join(dir, "leaky.json");
    writeFileSync(leaky, `${JSON.stringify({ ...clean, securityId: "sec_inactive_OLD" }, null, 2)}\n`);
    assert.throws(() => writeBaselineSummary({ inFile: leaky, env: { GITHUB_STEP_SUMMARY: summary }, title: IDEAS_SUMMARY_TITLE }), new RegExp(AGGREGATE_ONLY_LEAK));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

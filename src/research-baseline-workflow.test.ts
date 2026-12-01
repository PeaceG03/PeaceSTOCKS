import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AGGREGATE_ONLY_LEAK,
  DEV_BASELINE_NOT_SEALED,
  assertAggregateOnly,
  assertDevSealed,
  formatBaselineSummaryMarkdown,
  writeBaselineSummary,
} from "./research-baseline-artifact";

const cleanReport = {
  scanner: "abc123def456:deadbeef",
  from: "2025-03-03",
  developmentTo: "2026-08-26",
  heldOut: { from: "2026-08-27", to: "2026-11-20" },
  heldOutEvaluated: false,
  contaminationWarning: "Reserved for this harness only.",
  dataWarning: "Diagnostic baseline.",
  splitKnowledge: "as-known",
  revisions: "latest stored revisions (not original publication vintages)",
  ledger: { dir: "research-ledger", variants: "abc", variantRecords: 5 },
  variantsTried: 5,
  foldsConfig: { trainSessions: 63, testSessions: 63, embargoSessions: 2, mode: "rolling" },
  folds: [{ index: 0, train: { start: 0, end: 62 }, test: { start: 65, end: 127 }, embargo: { start: 63, end: 64 } }],
  excludedBySplitAdjust: 0,
  results: [
    {
      file: "TOP_15_OVERALL.json",
      record: {
        strategyHash: "h1",
        name: "TOP_15_OVERALL",
        candidateHashes: ["c1"],
        folds: [
          {
            index: 0,
            train: { from: "2025-03-03", to: "2025-06-02" },
            testWindow: { from: "2025-06-05", to: "2025-09-02" },
            chosen: "c1",
            trainScore: 0.001,
            test: {
              sessions: 63,
              meanGross: 0.001,
              meanNet: 0.0005,
              meanCost: 0.0005,
              meanTurnover: 0.2,
              meanUniverse: 0.0002,
              meanSpy: 0.0001,
              excessUniverse: { sessions: 63, mean: 0.0003, t: 1.2, p: 0.2 },
              excessSpy: { sessions: 63, mean: 0.0004, t: 1.3, p: 0.2 },
              sharpeNet: 0.5,
              maxDrawdownNet: 0.04,
              maxDrawdownSpy: 0.05,
            },
            positive: true,
          },
        ],
        pooled: {
          sessions: 200,
          meanGross: 0.001,
          meanNet: 0.0005,
          meanCost: 0.0005,
          meanTurnover: 0.2,
          meanUniverse: 0.0002,
          meanSpy: 0.0001,
          excessUniverse: { sessions: 200, mean: 0.0003, t: 1.2, p: 0.2 },
          excessSpy: { sessions: 200, mean: 0.0004, t: 1.3, p: 0.2 },
          sharpeNet: 0.5,
          maxDrawdownNet: 0.04,
          maxDrawdownSpy: 0.05,
        },
        pooledP: 0.2,
      },
      daily: undefined,
      variantsTried: 5,
      familySize: 5,
      adjustedP: 0.4,
      foldsPositive: 1,
      costBpsPerSide: 10,
      verdict: { verdict: "NOT_PROVEN" },
    },
  ],
};

test("assertAggregateOnly passes a clean baseline report and kills ticker, id, FIGI, and price-bar leaks", () => {
  assert.doesNotThrow(() => assertAggregateOnly(cleanReport));
  assert.throws(() => assertAggregateOnly({ ...cleanReport, securityId: "sec_inactive_OLD" }), new RegExp(AGGREGATE_ONLY_LEAK));
  assert.throws(() => assertAggregateOnly({ ...cleanReport, ticker: "AAA" }), new RegExp(AGGREGATE_ONLY_LEAK));
  assert.throws(() => assertAggregateOnly({ ...cleanReport, currentSymbol: "AAA" }), new RegExp(AGGREGATE_ONLY_LEAK));
  assert.throws(() => assertAggregateOnly({ ...cleanReport, figi: "BBG00ABCDEFGH" }), new RegExp(AGGREGATE_ONLY_LEAK));
  assert.throws(
    () => assertAggregateOnly({ ...cleanReport, results: [{ ...cleanReport.results[0], ids: ["sec_1", "sec_2"] }] }),
    new RegExp(AGGREGATE_ONLY_LEAK),
  );
  assert.throws(
    () => assertAggregateOnly({ ...cleanReport, bars: [{ open: 11.5, close: 12.0, volume: 1000 }] }),
    new RegExp(AGGREGATE_ONLY_LEAK),
  );
});

test("assertDevSealed requires heldOutEvaluated=false and development windows strictly before 2026-08-27", () => {
  assert.doesNotThrow(() => assertDevSealed(cleanReport));
  assert.throws(() => assertDevSealed({ ...cleanReport, heldOutEvaluated: true }), new RegExp(DEV_BASELINE_NOT_SEALED));
  assert.throws(
    () => assertDevSealed({ ...cleanReport, developmentTo: "2026-08-27" }),
    new RegExp(DEV_BASELINE_NOT_SEALED),
  );
  assert.throws(
    () => assertDevSealed({ ...cleanReport, heldOut: { from: "2026-08-28", to: "2026-11-20" } }),
    new RegExp(DEV_BASELINE_NOT_SEALED),
  );
  const lateFold = structuredClone(cleanReport);
  lateFold.results[0]!.record.folds[0]!.testWindow = { from: "2026-08-27", to: "2026-11-20" };
  assert.throws(() => assertDevSealed(lateFold), new RegExp(DEV_BASELINE_NOT_SEALED));
});

test("formatBaselineSummaryMarkdown and writeBaselineSummary are aggregate-only and refuse leaks", () => {
  const markdown = formatBaselineSummaryMarkdown(cleanReport);
  assert.match(markdown, /\*\*Held-out evaluated:\*\* \*\*false\*\*/u);
  assert.match(markdown, /2026-08-27/);
  assert.match(markdown, /TOP_15_OVERALL/);
  assert.match(markdown, /NOT_PROVEN/);
  assert.doesNotMatch(markdown, /sec_|BBG00|ticker|figi/i);
  assert.doesNotThrow(() => assertAggregateOnly(markdown));

  const dir = mkdtempSync(join(tmpdir(), "research-summary-"));
  try {
    const input = join(dir, "baseline.json");
    const summary = join(dir, "summary.md");
    writeFileSync(input, `${JSON.stringify(cleanReport, null, 2)}\n`);
    const written = writeBaselineSummary({ inFile: input, env: { GITHUB_STEP_SUMMARY: summary } });
    assert.match(readFileSync(summary, "utf8"), /\*\*Held-out evaluated:\*\* \*\*false\*\*/u);
    assert.equal(written.heldOutEvaluated, false);

    const leaky = join(dir, "leaky.json");
    writeFileSync(leaky, `${JSON.stringify({ ...cleanReport, securityId: "sec_inactive_OLD" }, null, 2)}\n`);
    assert.throws(() => writeBaselineSummary({ inFile: leaky, env: { GITHUB_STEP_SUMMARY: summary } }), new RegExp(AGGREGATE_ONLY_LEAK));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("research-baseline.yml workflow wiring: manual-only, main-only, site env, read-only, no holdout, aggregate artifact", () => {
  const yml = readFileSync(new URL("../.github/workflows/research-baseline.yml", import.meta.url), "utf8");
  const triggers = yml.slice(yml.indexOf("\non:"), yml.indexOf("\npermissions:"));
  assert.match(triggers, /workflow_dispatch:/u);
  assert.doesNotMatch(triggers, /\b(push|pull_request|pull_request_target|schedule|workflow_run|repository_dispatch|workflow_call):/u);
  assert.doesNotMatch(yml, /cron:/u);
  assert.match(yml, /\npermissions:\n  contents: read\n/u);

  assert.match(yml, /\nconcurrency:\n  group: research-baseline\n  cancel-in-progress: false\n/u);
  assert.doesNotMatch(yml, /peacestocks-r2-writer/u);

  const jobStart = yml.indexOf("\n  baseline:\n");
  assert.ok(jobStart >= 0, "baseline job present");
  const jobHeader = yml.slice(jobStart, yml.indexOf("\n    steps:\n", jobStart));
  assert.match(jobHeader, /\n    if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}|\n    if: github\.ref == 'refs\/heads\/main'\n/u);
  assert.match(jobHeader, /\n    environment: site\n/u);

  assert.doesNotMatch(yml, /PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u);
  assert.doesNotMatch(yml, /MASSIVE_API_KEY|CLOUDFLARE_API_TOKEN|NET_RERUN_DISPATCH_TOKEN|PEACESTOCKS_SITE_ALLOWED_EMAIL/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_READ_ACCESS_KEY_ID\b/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY\b/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_ACCOUNT_ID\b/u);
  assert.match(yml, /secrets\.PEACESTOCKS_R2_BUCKET\b/u);
  assert.match(yml, /scripts\/trim-step-env\.cjs/u);
  assert.match(yml, /zstd 1\.5\.7/u);
  assert.match(yml, /src\/research-r2-sync\.ts/u);
  assert.match(yml, /src\/research-harness-cli\.ts/u);
  assert.match(yml, /src\/research-baseline-artifact\.ts/u);
  assert.doesNotMatch(yml, /holdout-eval/u);
  assert.doesNotMatch(yml, /\bunseal\b/u);
  assert.match(yml, /--heldout-from 2026-08-27/u);
  assert.match(yml, /baseline \\/u);
  assert.match(yml, /actions\/upload-artifact@v4/u);
  assert.match(yml, /name: research-baseline-report/u);
  assert.match(yml, /path: baseline\.json/u);
  assert.match(yml, /\n        if: \$\{\{ success\(\) \}\}\n        uses: actions\/upload-artifact@v4\n/u);
  assert.doesNotMatch(yml, /continue-on-error:.*research/u);

  // R2 read keys reach the sync step only, not the offline baseline step.
  const syncStart = yml.indexOf("- name: Sync research data from R2");
  const baselineStart = yml.indexOf("- name: Run development baseline");
  const summaryStart = yml.indexOf("- name: Write aggregate baseline summary");
  assert.ok(syncStart > 0 && baselineStart > syncStart && summaryStart > baselineStart);
  const syncStep = yml.slice(syncStart, baselineStart);
  const baselineStep = yml.slice(baselineStart, summaryStart);
  assert.match(syncStep, /PEACESTOCKS_R2_READ_ACCESS_KEY_ID/u);
  assert.match(syncStep, /trim-step-env\.cjs PEACESTOCKS_R2_ACCOUNT_ID PEACESTOCKS_R2_BUCKET PEACESTOCKS_R2_READ_ACCESS_KEY_ID PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY --/u);
  assert.doesNotMatch(baselineStep, /PEACESTOCKS_R2_|MASSIVE_|CLOUDFLARE_/u);
  assert.match(baselineStep, /research-harness-cli\.ts baseline/u);
  assert.doesNotMatch(baselineStep, /holdout-eval|unseal/u);

  for (const line of yml.split("\n")) {
    if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, line);
  }
});

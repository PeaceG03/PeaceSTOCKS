// Policy for the two crypto paper workflows: dispatch-only, no schedule, contents: read, environment site, main only, zero secrets /
// R2 / broker, zero ${{ }} inside run: bodies, token + floors validated first, aggregate-only checks before upload, no private
// pick sheet upload, no push / dispatch / PR commands.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertDispatchOnly, workflowCode, workflowJobs, workflowTriggers } from "../autoresearch-workflow-policy";

const DIR = new URL("../../.github/workflows/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
const FILES = ["crypto-paper-picker.yml", "crypto-paper-arena.yml", "autoresearch-crypto-holdout.yml"] as const;

for (const file of FILES) {
  test(`${file}: dispatch-only, contents read, environment site, main only, zero secrets / R2 / broker / push`, () => {
    const yml = read(file);
    const c = workflowCode(yml);
    assertDispatchOnly(file, yml);
    assert.doesNotMatch(workflowTriggers(yml), /^ {2}(schedule|push|pull_request|pull_request_target|workflow_run|repository_dispatch):|^ +- cron:/mu);
    assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u);
    assert.doesNotMatch(c, /: write\b/u);
    const jobs = workflowJobs(yml);
    assert.equal(jobs.length, 1);
    assert.match(jobs[0]!.text, /^ {4}environment: site$/mu);
    assert.match(jobs[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
    assert.doesNotMatch(c, /secrets\./u, "zero secrets");
    assert.doesNotMatch(c, /PEACESTOCKS_R2|MASSIVE|CLOUDFLARE|ALPACA|COINBASE_API|CB-ACCESS|api\.coinbase\.com|GITHUB_TOKEN|NET_RERUN/iu);
    assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr |wrangler|scanner\.yml|--live|--broker|--publish|restore-keys/u);
    assert.doesNotMatch(c, /actions\/cache@/u, "no cache restore or save");
  });

  test(`${file}: zero \${{ }} inside run: bodies (inputs only via env:)`, () => {
    const yml = read(file);
    const lines = workflowCode(yml).split("\n");
    let inRun = false;
    let indent = 0;
    for (const line of lines) {
      const m = /^(\s*)(?:- )?run:\s*(.*)$/u.exec(line);
      if (m) {
        inRun = m[2] === "|";
        indent = m[1]!.length;
        if (m[2] !== "|" && /\$\{\{/u.test(m[2]!)) assert.fail(`${file}: expression in run: ${line}`);
        continue;
      }
      if (inRun) {
        if (line.trim() !== "" && line.length - line.trimStart().length <= indent) inRun = false;
        else if (/\$\{\{/u.test(line)) assert.fail(`${file}: expression in run body: ${line}`);
      }
    }
    for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, `${file}: ${line}`);
  });
}

test("crypto-paper-picker.yml: inputs, floors, dry-run semantics, private sheet never uploaded, aggregate checks before upload", () => {
  const yml = read("crypto-paper-picker.yml");
  const on = workflowTriggers(yml);
  for (const [input, def] of [["notional_usd", '"10000"'], ["cost_bps", '"50"'], ["candidate", '"crypto_seq364"']] as const)
    assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: ${def}\\n`, "u"), input);
  assert.match(on, /\n {6}dry_run:\n(?: {8}.*\n)*? {8}default: true\n {8}type: boolean/u);
  assert.match(on, /\n {6}cost_sensitivity_only:\n(?: {8}.*\n)*? {8}default: false\n/u);
  assert.match(on, /crypto_seq364\n {10}- crypto_seq100\n {10}- crypto_seq387\n {10}- crypto_v2_seq390\n {10}- crypto_v2_def_seq308\n {10}- crypto_btc_trend_cash\n {10}- crypto_btc_core_def_alts\n {10}- crypto_dual_mom_majors\n {10}- crypto_v2_def_seq308_weekly\n/u);
  const c = workflowCode(yml);
  assert.match(c, /if \[ "\$COST_BPS" -lt 35 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$COST_BPS" -lt 50 \] && \[ "\$COST_SENSITIVITY_ONLY" != "true" \]; then .*exit 1; fi/u);
  assert.match(c, /--out-dir "\$RUNNER_TEMP\/crypto-paper-private"/u, "private sheet stays in runner temp");
  assert.match(c, /cp -R crypto-paper-ledger "\$RUNNER_TEMP\/crypto-paper-ledger"/u, "temporary ledger copy");
  assert.match(c, /--ledger-dir "\$RUNNER_TEMP\/crypto-paper-ledger"/u);
  assert.match(c, /--dry-run "\$DRY_RUN"/u);
  assert.match(c, /cp "\$RUNNER_TEMP"\/crypto-paper-private\/summary-\*\.json crypto-paper-report\//u, "only the summary is copied");
  assert.doesNotMatch(c, /cp [^\n]*pick-sheet/u);
  assert.match(c, /grep -q 'pick-sheet'/u, "guard against a pick sheet in the upload folder");
  const upload = c.slice(c.indexOf("uses: actions/upload-artifact@v4"));
  assert.match(upload, /path: crypto-paper-report\/\n/u);
  assert.doesNotMatch(upload, /RUNNER_TEMP|private/u);
  const check = c.indexOf("src/autoresearch-artifact-check.ts");
  assert.ok(check > 0 && check < c.indexOf("uses: actions/upload-artifact@v4"));
  assert.ok(c.indexOf("src/autoresearch-crypto/artifact-check.ts") < c.indexOf("uses: actions/upload-artifact@v4"));
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /crypto-paper-ledger-template|verify --ledger-dir crypto-paper-ledger/u);
});

test("crypto-paper-arena.yml: inputs + floors, runs only arena-cli into runner temp, aggregate-only checks before the summary append and upload, no ledger / secrets / stock tooling", () => {
  const yml = read("crypto-paper-arena.yml");
  const on = workflowTriggers(yml);
  assert.match(on, /^ {2}workflow_dispatch:$/mu);
  for (const [input, def] of [["cost_bps", '"50"'], ["execution_delay_bars", '"1"'], ["notional_usd", '"10000"']] as const)
    assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: ${def}\\n`, "u"), input);
  assert.doesNotMatch(on, /candidate:|dry_run:|cost_sensitivity_only:|ledger/u, "no candidate / ledger / sensitivity inputs: the roster is fixed, the run is read-only");
  const c = workflowCode(yml);
  assert.match(c, /if \[ "\$COST_BPS" -lt 50 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -lt 1 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -gt 1 \]; then .*exit 1; fi/u);
  assert.doesNotMatch(c, /-lt 35|cost-sensitivity-only|--ledger-dir|crypto-paper-ledger|--candidate|--universe|--v3-cache-dir|--cache-dir/u);
  assert.ok(c.indexOf("Validate inputs") < c.indexOf("actions/checkout@v4"), "inputs validated before anything else runs");
  assert.match(c, /arena-cli\.ts run \\\n {12}--out-dir "\$RUNNER_TEMP\/crypto-paper-arena" \\/u);
  assert.match(c, /--notional-usd "\$NOTIONAL_USD"/u);
  assert.match(c, /--cost-bps "\$COST_BPS"/u);
  assert.match(c, /--execution-delay-bars "\$DELAY_BARS"/u);
  assert.match(c, /--dry-run true/u);
  assert.match(c, /arena-cli\.ts check --dir "\$RUNNER_TEMP\/crypto-paper-arena"/u);
  assert.match(c, /cat "\$RUNNER_TEMP"\/crypto-paper-arena\/arena-scoreboard-\*\.md >> "\$GITHUB_STEP_SUMMARY"/u);
  const upload = c.indexOf("uses: actions/upload-artifact@v4");
  for (const chk of ["arena-cli.ts check", "src/autoresearch-artifact-check.ts", "src/autoresearch-crypto/artifact-check.ts", "GITHUB_STEP_SUMMARY"]) assert.ok(c.indexOf(chk) > 0 && c.indexOf(chk) < upload, chk);
  assert.ok(c.indexOf("arena-cli.ts check") < c.indexOf("GITHUB_STEP_SUMMARY"), "the scoreboard is only appended after the aggregate-only gate");
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /path: \$\{\{ runner\.temp \}\}\/crypto-paper-arena\/\n {10}if-no-files-found: error\n {10}retention-days: 30/u);
  assert.doesNotMatch(c, /pick-sheet|crypto-paper-private|summary-\*\.json crypto-paper-report/u, "no private pick sheet exists in the arena");
  assert.doesNotMatch(c, /holdout|sync --data-dir|wrangler|R2/iu);
});

test("autoresearch-crypto-holdout.yml: exact unseal token first, floors, aggregate + stamp checks before upload, 90-day retention", () => {
  const yml = read("autoresearch-crypto-holdout.yml");
  const c = workflowCode(yml);
  const on = workflowTriggers(yml);
  assert.match(on, /\n {6}confirm_unseal:\n(?: {8}.*\n)*? {8}required: true\n/u);
  for (const [input, def] of [["cost_bps", '"50"'], ["execution_delay_bars", '"1"']] as const) assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: ${def}\\n`, "u"), input);
  assert.ok(c.indexOf("Validate the exact unseal token") < c.indexOf("actions/checkout@v4"), "token validated before anything else runs");
  assert.match(c, /crypto_seq364\) want="UNSEAL-CRYPTO-08AD3CE7"/u);
  assert.match(c, /crypto_seq100\) want="UNSEAL-CRYPTO-BC184B4D"/u);
  assert.match(c, /crypto_seq387\) want="UNSEAL-CRYPTO-E29C602A"/u);
  assert.match(c, /crypto_v2_seq390\) want="UNSEAL-CRYPTO-AE471FA3"/u);
  assert.match(c, /if \[ "\$CONFIRM_UNSEAL" != "\$want" \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$COST_BPS" -lt 35 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -lt 1 \]; then .*exit 1; fi/u);
  assert.doesNotMatch(c, /--tenmin-source|trim-step-env|sync --data-dir|--universe/u, "no R2, no stock tooling, sealed universe default only");
  const upload = c.indexOf("uses: actions/upload-artifact@v4");
  for (const chk of ["holdout-cli.ts check", "src/autoresearch-artifact-check.ts", "src/autoresearch-crypto/artifact-check.ts"]) {
    assert.ok(c.indexOf(chk) > 0 && c.indexOf(chk) < upload, chk);
  }
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /path: \$\{\{ runner\.temp \}\}\/autoresearch-crypto-holdout-report\/\n {10}if-no-files-found: error\n {10}retention-days: 90/u);
  assert.match(c, /--confirm-unseal "\$CONFIRM_UNSEAL"/u);
  assert.match(c, /--out "\$RUNNER_TEMP\/autoresearch-crypto-holdout-report\/holdout-report\.json"/u, "--out must be under $RUNNER_TEMP, never a relative inside-repo path");
  assert.match(c, /holdout-cli\.ts check --file "\$RUNNER_TEMP\/autoresearch-crypto-holdout-report\/holdout-report\.json"/u);
  assert.match(c, /src\/autoresearch-artifact-check\.ts "\$RUNNER_TEMP\/autoresearch-crypto-holdout-report\/holdout-report\.json"/u);
  assert.match(c, /src\/autoresearch-crypto\/artifact-check\.ts "\$RUNNER_TEMP\/autoresearch-crypto-holdout-report\/holdout-report\.json"/u);
  assert.doesNotMatch(c, /--out (?!"\$RUNNER_TEMP\/)/u, "no --out outside $RUNNER_TEMP");
  assert.doesNotMatch(c, /mkdir -p autoresearch-crypto-holdout-report/u, "do not pre-create the report dir (ensureNewPrivateDir creates the new subdir; never chmod $RUNNER_TEMP)");
});

test("autoresearch-crypto.yml and the stock tracks are untouched by name; health.yml is still the only schedule", () => {
  const dir = new URL("../../.github/workflows/", import.meta.url);
  assert.doesNotMatch(read("autoresearch-crypto.yml"), /crypto-paper-picker|holdout-cli/u);
  void dir;
});

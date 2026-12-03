// Policy for autoresearch-crypto-back-holdout.yml (one-shot sealed pre-2024 back-holdout): dispatch-only, never scheduled, contents: read, environment
// site, main only, zero secrets, zero ${{ }} inside run:, 30-minute timeout, candidate + exact token + floors validated BEFORE checkout / cache / sync (a bad
// token does zero fetches), its OWN v3 cache key (never the v1 / v2 dev caches), report strictly under $RUNNER_TEMP, aggregate-only checks before upload.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertDispatchOnly, workflowCode, workflowJobs, workflowTriggers } from "./autoresearch-workflow-policy";

const DIR = new URL("../.github/workflows/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
const F = "autoresearch-crypto-back-holdout.yml";
const yml = read(F);
const c = workflowCode(yml);

test(`${F}: workflow_dispatch ONLY (never on.schedule), contents read, environment site, main only, zero secrets / R2 / broker / push, 30-minute timeout`, () => {
  assertDispatchOnly(F, yml);
  const on = workflowTriggers(yml);
  assert.match(on, /^ {2}workflow_dispatch:/mu);
  assert.doesNotMatch(on, /^ {2}(schedule|push|pull_request|pull_request_target|workflow_run|repository_dispatch):|^ +- cron:/mu);
  assert.doesNotMatch(c, /\bschedule:|\bcron:/u);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u);
  assert.match(c, /\nconcurrency:\n {2}group: autoresearch-crypto-back-holdout\n {2}cancel-in-progress: false\n/u);
  assert.doesNotMatch(c, /: write\b/u);
  const jobs = workflowJobs(yml);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0]!.text, /^ {4}environment: site$/mu);
  assert.match(jobs[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.match(jobs[0]!.text, /^ {4}timeout-minutes: 30$/mu);
  assert.doesNotMatch(c, /secrets\./u, "zero secrets");
  assert.doesNotMatch(c, /PEACESTOCKS_R2|MASSIVE|CLOUDFLARE|ALPACA|COINBASE_API|CB-ACCESS|api\.coinbase\.com|GITHUB_TOKEN|NET_RERUN/iu);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr |wrangler|scanner\.yml|--live|--broker|--publish|restore-keys|--universe|--tenmin-source/u);
  assert.doesNotMatch(c, /crypto-paper-picker|(?<!back-)holdout-cli\.ts|2026-(?:0[89]|1[0-2])-\d\d/u, "no paper picker, no forward-holdout dates");
});

test(`${F}: zero \${{ }} inside run: bodies (inputs only via env:)`, () => {
  let inRun = false;
  let indent = 0;
  for (const line of c.split("\n")) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/u.exec(line);
    if (m) {
      inRun = m[2] === "|";
      indent = m[1]!.length;
      if (m[2] !== "|" && /\$\{\{/u.test(m[2]!)) assert.fail(`expression in run: ${line}`);
      continue;
    }
    if (inRun) {
      if (line.trim() !== "" && line.length - line.trimStart().length <= indent) inRun = false;
      else if (/\$\{\{/u.test(line)) assert.fail(`expression in run body: ${line}`);
    }
  }
  for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, line);
});

test(`${F}: inputs candidate (choice), unseal_token (required string), cost_bps 50, execution_delay_bars 1`, () => {
  const on = workflowTriggers(yml);
  assert.match(on, /\n {6}candidate:\n(?: {8}.*\n)*? {8}type: choice\n {8}options:\n {10}- crypto_v2_def_seq308\n(?! {10}- )/u, "the only choice is crypto_v2_def_seq308");
  assert.match(on, /\n {6}unseal_token:\n(?: {8}.*\n)*? {8}required: true\n(?: {8}.*\n)*? {8}type: string\n/u);
  assert.doesNotMatch(on, /\n {6}unseal_token:\n(?: {8}.*\n)*? {8}default:/u, "no default token");
  for (const [input, def] of [["cost_bps", '"50"'], ["execution_delay_bars", '"1"']] as const) assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: ${def}\\n`, "u"), input);
  assert.deepEqual([...on.matchAll(/^ {6}([a-z_]+):/gmu)].map((m) => m[1]), ["candidate", "unseal_token", "cost_bps", "execution_delay_bars"]);
});

test(`${F}: pre-flight validates candidate + exact token + floors BEFORE checkout, cache restore and sync (a bad token does zero fetches)`, () => {
  const validate = c.indexOf("Validate candidate, exact unseal token and engine floors");
  assert.ok(validate >= 0);
  for (const later of ["actions/checkout@v4", "pnpm install", "actions/cache@v4", "v3-sync-cli.ts", "back-holdout-cli.ts run"]) assert.ok(c.indexOf(later) > validate, `${later} after validation`);
  assert.match(c, /crypto_v2_def_seq308\) want="UNSEAL-CRYPTO-PRE2024-77B6F920"/u);
  assert.match(c, /\*\) echo "::error::unknown candidate"; exit 1 ;;/u);
  assert.match(c, /if \[ "\$UNSEAL_TOKEN" != "\$want" \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$COST_BPS" -lt 50 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$COST_BPS" -gt 500 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -lt 1 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -gt 12 \]; then .*exit 1; fi/u);
  assert.match(c, /\^\[0-9\]\{1,6\}\$/u, "cost and delay are plain integers");
  const step = /- name: Validate candidate[^\n]*\n {8}env:\n((?: {10}.*\n)+) {8}run: \|/u.exec(c)!;
  assert.match(step[1]!, /UNSEAL_TOKEN: \$\{\{ inputs\.unseal_token \}\}/u);
});

test(`${F}: its OWN v3 cache key (never the v1 / v2 dev caches), sync only on a cache miss, aggregate-only checks before a success-only 90-day upload, report strictly under $RUNNER_TEMP`, () => {
  const key = /key: (autoresearch-crypto-v3-pre2024-v1-[^\n]+)\n/u.exec(c)![1]!;
  assert.equal(
    key,
    "autoresearch-crypto-v3-pre2024-v1-${{ hashFiles('src/autoresearch-crypto/v3-config.ts', 'src/autoresearch-crypto/v3-sync-cli.ts', 'src/autoresearch-crypto/universe.ts', 'src/autoresearch-crypto/coinbase-client.ts', 'src/autoresearch-crypto/columnar-cache.ts') }}",
  );
  assert.doesNotMatch(c, /autoresearch-crypto-v2-v1|autoresearch-crypto-v1-|crypto-v2-cache|crypto-cache\b/u);
  assert.match(c, /path: \$\{\{ runner\.temp \}\}\/crypto-v3-pre2024-cache\n/u);
  assert.match(c, /if: \$\{\{ steps\.cryptocache\.outputs\.cache-hit != 'true' \}\}\n {8}run: \|\n {10}set -euo pipefail\n {10}pnpm -s exec tsx src\/autoresearch-crypto\/v3-sync-cli\.ts --out "\$RUNNER_TEMP\/crypto-v3-pre2024-cache"/u);
  assert.match(c, /--cache-dir "\$RUNNER_TEMP\/crypto-v3-pre2024-cache"/u);
  assert.match(c, /--unseal-token "\$UNSEAL_TOKEN"/u);
  assert.match(c, /--candidate "\$CANDIDATE"/u);
  assert.match(c, /--cost-bps "\$COST_BPS"/u);
  assert.match(c, /--execution-delay-bars "\$DELAY_BARS"/u);
  const rep = "$RUNNER_TEMP/autoresearch-crypto-back-holdout-report/back-holdout-report.json";
  assert.match(c, new RegExp(`--out "${rep.replace(/[$/.]/gu, "\\$&")}"`, "u"), "--out strictly under $RUNNER_TEMP");
  assert.doesNotMatch(c, /--out (?!"\$RUNNER_TEMP\/)/u, "no --out outside $RUNNER_TEMP");
  assert.doesNotMatch(c, /mkdir -p/u, "the report dir is created by the CLI (0700), never pre-created");
  const upload = c.indexOf("uses: actions/upload-artifact@v4");
  for (const chk of ["back-holdout-cli.ts check", "src/autoresearch-artifact-check.ts", "src/autoresearch-crypto/artifact-check.ts"]) assert.ok(c.indexOf(chk) > 0 && c.indexOf(chk) < upload, chk);
  for (const f of ["src/autoresearch-artifact-check.ts", "src/autoresearch-crypto/artifact-check.ts"]) assert.ok(c.includes(`${f} "${rep}"`), f);
  assert.ok(c.includes(`back-holdout-cli.ts check --file "${rep}"`));
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /path: \$\{\{ runner\.temp \}\}\/autoresearch-crypto-back-holdout-report\/\n {10}if-no-files-found: error\n {10}retention-days: 90/u);
  assert.doesNotMatch(c, /continue-on-error: true/u);
});

test("the v2 workflow cache key and the protected crypto / holdout / picker workflows are untouched by v3 (byte-identical keys)", () => {
  const v2 = workflowCode(read("autoresearch-crypto-v2.yml"));
  assert.ok(
    v2.includes(
      "key: autoresearch-crypto-v2-v1-${{ hashFiles('src/autoresearch-crypto/universe.ts', 'src/autoresearch-crypto/v2-sync-cli.ts', 'src/autoresearch-crypto/config.ts', 'src/autoresearch-crypto/coinbase-client.ts', 'src/autoresearch-crypto/columnar-cache.ts') }}",
    ),
  );
  for (const f of ["autoresearch-crypto.yml", "autoresearch-crypto-v2.yml", "autoresearch-crypto-holdout.yml", "crypto-paper-picker.yml"]) assert.doesNotMatch(read(f), /back-holdout|v3-sync-cli|v3-config|PRE2024|pre2024/u, f);
});

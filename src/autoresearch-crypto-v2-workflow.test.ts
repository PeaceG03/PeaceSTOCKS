// Policy for autoresearch-crypto-v2.yml (opt-in 26-pair dev search): dispatch-only, no schedule, contents: read, environment site, main only,
// zero secrets, zero ${{ }} inside run:, its OWN cache key (never the v1 crypto cache), a $RUNNER_TEMP ledger copy, aggregate-only artifact
// checks before upload. And the v1 crypto workflow + v1 cache key stay exactly as they were.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertReadOnlyResearchWorkflow, workflowCode, workflowJobs, workflowTriggers } from "./autoresearch-workflow-policy";

const DIR = new URL("../.github/workflows/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
const V2 = "autoresearch-crypto-v2.yml";

test(`${V2}: dispatch-only, no schedule, contents read, environment site, main-ref guard, zero secrets, zero write`, () => {
  const yml = read(V2);
  const c = workflowCode(yml);
  assertReadOnlyResearchWorkflow(V2, yml);
  const on = workflowTriggers(yml);
  assert.match(on, /^ {2}workflow_dispatch:/mu);
  assert.doesNotMatch(on, /^ {2}(schedule|push|pull_request|pull_request_target|workflow_run|repository_dispatch):|^ +- cron:/mu);
  assert.doesNotMatch(c, /\bschedule:|\bcron:/u);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u);
  assert.doesNotMatch(c, /: write\b/u);
  const jobs = workflowJobs(yml);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0]!.text, /^ {4}environment: site$/mu);
  assert.match(jobs[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.doesNotMatch(c, /secrets\./u, "zero secrets");
  assert.doesNotMatch(c, /PEACESTOCKS_R2|MASSIVE|CLOUDFLARE|ALPACA|COINBASE_API|CB-ACCESS|api\.coinbase\.com|GITHUB_TOKEN|NET_RERUN/iu);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr |wrangler|scanner\.yml|--live|--broker|--publish|holdout-eval|unseal|holdout-cli|crypto-paper-picker/iu);
});

test(`${V2}: zero \${{ }} inside run: bodies (inputs only via env:)`, () => {
  const yml = read(V2);
  const lines = yml.split("\n");
  let inRun = false;
  let indent = 0;
  for (const line of lines) {
    const m = /^(\s*)(?:- )?run:\s*(\|)?(.*)$/u.exec(line);
    if (m) {
      inRun = m[2] === "|";
      indent = m[1]!.length;
      assert.doesNotMatch(m[3]!, /\$\{\{/u, `expression in run: ${line}`);
      continue;
    }
    if (inRun) {
      if (line.trim() !== "" && line.length - line.trimStart().length <= indent) inRun = false;
      else assert.doesNotMatch(line, /\$\{\{/u, `expression in run body: ${line}`);
    }
  }
});

test(`${V2}: its own cache key (universe.ts + v2 sync file), never the v1 crypto cache; v2 entrypoints and ledger only`, () => {
  const yml = read(V2);
  const c = workflowCode(yml);
  const key = /key: (autoresearch-crypto-v2-[^\n]+)\n/u.exec(c)![1]!;
  assert.match(key, /^autoresearch-crypto-v2-v1-\$\{\{ hashFiles\(.*\) \}\}$/u);
  assert.match(key, /'src\/autoresearch-crypto\/universe\.ts'/u);
  assert.match(key, /'src\/autoresearch-crypto\/v2-sync-cli\.ts'/u);
  const v1 = read("autoresearch-crypto.yml");
  const v1Key = /key: (autoresearch-crypto-v1-[^\n]+)\n/u.exec(v1)![1]!;
  assert.notEqual(key, v1Key);
  assert.ok(!key.startsWith("autoresearch-crypto-v1-"), "no shared prefix with the v1 key");
  assert.doesNotMatch(c, /autoresearch-crypto-v1-|restore-keys/u);
  assert.equal(v1Key, "autoresearch-crypto-v1-${{ hashFiles('src/autoresearch-crypto/config.ts', 'src/autoresearch-crypto/coinbase-client.ts', 'src/autoresearch-crypto/columnar-cache.ts', 'src/autoresearch-crypto/sync-cli.ts') }}", "the v1 cache key is byte-identical");
  assert.match(c, /path: \$\{\{ runner\.temp \}\}\/crypto-v2-cache\n/u);
  assert.doesNotMatch(c, /crypto-cache\b(?!.*v2)/u);
  assert.match(c, /src\/autoresearch-crypto\/v2-sync-cli\.ts --out "\$RUNNER_TEMP\/crypto-v2-cache"/u);
  assert.match(c, /src\/autoresearch-crypto\/v2-cli\.ts run \\\n\s+--cache "\$RUNNER_TEMP\/crypto-v2-cache" \\\n\s+--ledger-dir "\$RUNNER_TEMP\/autoresearch-crypto-v2-ledger"/u);
  assert.doesNotMatch(c, /autoresearch-crypto\/(sync-cli|run-cli)\.ts/u, "never the v1 entrypoints");
  assert.match(c, /cp -R autoresearch-crypto-v2-ledger "\$RUNNER_TEMP\/autoresearch-crypto-v2-ledger"/u);
  assert.doesNotMatch(c, /autoresearch-crypto-ledger\b/u, "never reads or writes the v1 ledger");
  assert.match(c, /autoresearch-crypto-v2-ledger-check\.ts HEAD --ledger-dir "\$RUNNER_TEMP\/autoresearch-crypto-v2-ledger"/u);
});

test(`${V2}: floors validated first, aggregate-only checks before the artifact upload, one cap-limited upload`, () => {
  const yml = read(V2);
  const c = workflowCode(yml);
  assert.ok(c.indexOf("Validate budget inputs") < c.indexOf("v2-sync-cli.ts"), "inputs validated before any fetch");
  assert.match(c, /if \[ "\$COST_BPS" -lt 35 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -lt 1 \]; then .*exit 1; fi/u);
  assert.match(c, /default: "50"/u);
  const upload = c.indexOf("uses: actions/upload-artifact@v4");
  for (const chk of ["src/autoresearch-artifact-check.ts", "src/autoresearch-crypto/artifact-check.ts"]) assert.ok(c.indexOf(chk) > 0 && c.indexOf(chk) < upload, chk);
  assert.equal([...c.matchAll(/uses: actions\/upload-artifact@v4/gu)].length, 1);
  assert.match(c, /name: autoresearch-crypto-v2-report\n\s+path: autoresearch-crypto-v2-report\/\n\s+if-no-files-found: error/u);
  assert.match(c, /if: \$\{\{ success\(\) \}\}\n\s+uses: actions\/upload-artifact@v4/u);
});

test(`${V2}: profile input (standard | defensive, default standard), passed only through env:, validated before any fetch, still dispatch-only with zero secrets`, () => {
  const yml = read(V2);
  const c = workflowCode(yml);
  const on = workflowTriggers(yml);
  assert.match(on, /^ {6}profile:\n {8}description: .*\n {8}type: choice\n {8}required: false\n {8}default: standard\n {8}options:\n {10}- standard\n {10}- defensive\n/mu);
  assert.deepEqual([...on.matchAll(/^ {10}- (\w+)$/gmu)].map((m) => m[1]), ["standard", "defensive"], "exactly the two profiles");
  assert.equal([...c.matchAll(/PROFILE: \$\{\{ inputs\.profile \}\}/gu)].length, 2, "validated and used via env only");
  assert.match(c, /case "\$PROFILE" in standard \| defensive\) ;; \*\) echo "::error::profile must be standard or defensive"; exit 1 ;; esac/u);
  assert.match(c, /--execution-delay-bars "\$DELAY_BARS" \\\n\s+--profile "\$PROFILE" \\\n\s+--prior-trials "\$PRIOR_TRIALS" \\\n\s+--run-id "\$RUN_ID"/u);
  assert.ok(c.indexOf('case "$PROFILE"') < c.indexOf("v2-sync-cli.ts"), "profile validated before any fetch");
  assert.doesNotMatch(c.replace(/PROFILE: \$\{\{ inputs\.profile \}\}/gu, ""), /inputs\.profile/u, "no other use of the input");
  // prior_trials floor 1600, env-only, validated before any fetch; cache key unchanged
  assert.match(on, /\n {6}prior_trials:\n(?: {8}.*\n)*? {8}default: "1600"\n/u);
  assert.equal([...c.matchAll(/PRIOR_TRIALS: \$\{\{ inputs\.prior_trials \}\}/gu)].length, 2, "validated and used via env only");
  assert.match(c, /if \[ "\$PRIOR_TRIALS" -lt 1600 \]; then .*exit 1; fi/u);
  assert.doesNotMatch(c.replace(/PRIOR_TRIALS: \$\{\{ inputs\.prior_trials \}\}/gu, ""), /inputs\.prior_trials/u, "no other use of prior_trials");
  assert.match(c, /for v in "\$MAX_TRIALS" "\$MAX_SECONDS" "\$SEED" "\$COST_BPS" "\$DELAY_BARS" "\$PRIOR_TRIALS"/u);
  const key = /key: (autoresearch-crypto-v2-[^\n]+)\n/u.exec(c)![1]!;
  assert.equal(key, "autoresearch-crypto-v2-v1-${{ hashFiles('src/autoresearch-crypto/universe.ts', 'src/autoresearch-crypto/v2-sync-cli.ts', 'src/autoresearch-crypto/config.ts', 'src/autoresearch-crypto/coinbase-client.ts', 'src/autoresearch-crypto/columnar-cache.ts') }}", "v2 cache key is byte-identical");
  assert.doesNotMatch(on, /^ {2}(schedule|push|pull_request|pull_request_target|workflow_run|repository_dispatch):/mu);
  assert.doesNotMatch(c, /secrets\./u);
  // the defensive profile cannot soften a floor: the cost / delay / budget validation is unchanged and the 50 bps default stays
  assert.match(c, /default: "50"/u);
  assert.match(c, /if \[ "\$COST_BPS" -lt 35 \]/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -lt 1 \]/u);
});

test("tests.yml verifies both crypto ledgers against main; the v1 crypto workflow is not wired to v2", () => {
  const tests = readFileSync(new URL("tests.yml", DIR), "utf8");
  assert.match(tests, /run: pnpm -s exec tsx src\/autoresearch-crypto-ledger-check\.ts origin\/main/u);
  assert.match(tests, /run: pnpm -s exec tsx src\/autoresearch-crypto-v2-ledger-check\.ts origin\/main/u);
  assert.doesNotMatch(read("autoresearch-crypto.yml"), /v2/u);
  assert.doesNotMatch(read("crypto-paper-picker.yml") + read("autoresearch-crypto-holdout.yml"), /autoresearch-crypto-v2/u);
});

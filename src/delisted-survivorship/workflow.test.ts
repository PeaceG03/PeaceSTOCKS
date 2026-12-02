/**
 * delisted-survivorship-pull.yml policy: workflow_dispatch only, dry_run boolean defaulting to TRUE (a real pull needs an explicit
 * false), main only, scanner-data environment, contents: read (+ actions: read for the active-run pause), its own concurrency group,
 * pinned zstd 1.5.7, zero `${{ }}` inside run: bodies, one guarded command, no chain / dispatch / ledger / other writer.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertDispatchOnly, workflowJobs, workflowTriggers } from "../autoresearch-workflow-policy";

const FILE = "delisted-survivorship-pull.yml";
const yml = readFileSync(new URL(`../../.github/workflows/${FILE}`, import.meta.url), "utf8");
const code = yml.split("\n").filter((l) => !/^\s*#/u.test(l)).join("\n");
const step = (name: string): string => {
  const at = code.indexOf(`- name: ${name}`);
  assert.ok(at >= 0, name);
  const next = code.indexOf("\n      - ", at + 1);
  return code.slice(at, next < 0 ? undefined : next);
};

test("delisted-survivorship-pull.yml: manual only, dry_run defaults to true, main only, scanner-data, contents read, pinned zstd", () => {
  assertDispatchOnly(FILE, yml);
  assert.doesNotMatch(code, /\bschedule:|\bcron:|pull_request|\n {2}push:|workflow_run|repository_dispatch/u);
  const on = workflowTriggers(yml);
  assert.deepEqual([...on.matchAll(/^ {6}([a-z0-9_]+):/gmu)].map((m) => m[1]), ["dry_run", "plan_lookback_years", "window_from", "window_to", "clean_unsealed_orphans", "clean_orphans_only"]);
  assert.match(on, /\n {6}window_from:\n {8}description: [^\n]+\n {8}required: false\n {8}default: "2024-11-25"\n {8}type: string\n/u, "default: the whole dev window start");
  assert.match(on, /\n {6}window_to:\n {8}description: [^\n]+\n {8}required: false\n {8}default: "2025-12-31"\n {8}type: string\n/u, "default: the whole dev window end");
  assert.match(on, /\n {6}plan_lookback_years:\n {8}description: [^\n]+\n {8}required: false\n {8}default: "2"\n {8}type: choice\n {8}options:\n {10}- "2"\n {10}- "5"\n/u, "Basic by default; only 2 or 5");
  assert.match(on, /\n {6}dry_run:\n {8}description: [^\n]+\n {8}required: false\n {8}default: true\n {8}type: boolean\n/u, "safe by default");
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:\n {2}group: delisted-survivorship-pull\n {2}cancel-in-progress: false\n/u);
  const jobs = workflowJobs(yml);
  assert.equal(jobs.length, 1);
  const job = jobs[0]!.text;
  assert.match(job, /^ {4}environment: scanner-data$/mu);
  assert.match(job, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.match(job, /^ {4}timeout-minutes: 330$/mu);
  assert.match(job, /^ {4}permissions:\n {6}contents: read\n {6}actions: read\n {4}env:/mu);
  assert.doesNotMatch(code, /: write\b/u);
  assert.match(code, /key: zstd-1\.5\.7-eb33e51f49a15e02-/u);
  assert.match(code, /eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3 {2}zstd-1\.5\.7\.tar\.gz" \| sha256sum -c -/u);
  assert.match(code, /zstd --version \| grep -F ' v1\.5\.7,'/u);
  assert.doesNotMatch(code, /continue-on-error/u);
});

test("delisted-survivorship-pull.yml: zero ${{ }} in run: bodies; dry run unless DRY_RUN is exactly false; one guarded command", () => {
  for (const line of code.split("\n")) if (/^\s+run: .*\$\{\{/u.test(line)) assert.fail(`expression inside run: ${line}`);
  for (const block of code.split(/\n {8}run: \|\n/u).slice(1)) assert.doesNotMatch(block.split(/\n {6}- /u)[0]!, /\$\{\{/u);
  for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, line);
  const pull = step("Delisted survivorship pull into delisted-survivorship/");
  assert.match(pull, /DRY_RUN: \$\{\{ inputs\.dry_run \}\}/u);
  assert.match(pull, /MASSIVE_API_KEY: \$\{\{ secrets\.MASSIVE_API_KEY \}\}/u);
  assert.match(pull, /GITHUB_TOKEN: \$\{\{ github\.token \}\}/u);
  assert.match(pull, /MODE="dry-run"\n {10}if \[ "\$DRY_RUN" = "false" \]; then MODE="run"; fi\n/u);
  assert.match(pull, /pnpm -s exec tsx src\/delisted-survivorship\/pull\.ts "\$MODE"$/mu);
  assert.equal([...code.matchAll(/pnpm -s exec tsx /gu)].length, 1, "one command: the guarded pull");
  assert.match(pull, /DELISTED_PLAN_LOOKBACK_YEARS: \$\{\{ inputs\.plan_lookback_years \}\}/u);
  assert.match(pull, /WINDOW_FROM: \$\{\{ inputs\.window_from \}\}/u);
  assert.match(pull, /WINDOW_TO: \$\{\{ inputs\.window_to \}\}/u);
  const inputs = workflowTriggers(yml);
  assert.match(inputs, /\n {6}clean_unsealed_orphans:\n {8}description: [^\n]+\n {8}required: false\n {8}default: false\n {8}type: boolean\n/u, "orphan cleanup is opt-in");
  assert.match(inputs, /\n {6}clean_orphans_only:\n {8}description: [^\n]+\n {8}required: false\n {8}default: false\n {8}type: boolean\n/u, "orphans-only is opt-in");
  assert.match(pull, /DELISTED_CLEAN_UNSEALED_ORPHANS: \$\{\{ inputs\.clean_unsealed_orphans \}\}/u);
  assert.match(pull, /DELISTED_CLEAN_ORPHANS_ONLY: \$\{\{ inputs\.clean_orphans_only \}\}/u);
  assert.equal([...code.matchAll(/\$\{\{ inputs\./gu)].length, 6);
  assert.doesNotMatch(code, /gh workflow run|git push|git commit|wrangler|scanner\.yml|ledger|NET_RERUN_DISPATCH_TOKEN|upload-artifact|permanent\/|intraday-holdout-top500|holdout-cli|tenmin-history|gap-refill|--live|--alerts|--publish|\bUNSEAL\b/u, "no chain, no dispatch, no other writer, no holdout");
});

test("protected workflows never call the delisted pull", () => {
  for (const f of ["autoresearch-intraday.yml", "autoresearch-intraday-stress.yml", "autoresearch-intraday-holdout.yml", "intraday-holdout-top500-pull.yml", "bars-only-catchup.yml", "health.yml", "autoresearch-crypto.yml", "scanner.yml"])
    assert.doesNotMatch(readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), "utf8"), /delisted-survivorship/u, f);
});

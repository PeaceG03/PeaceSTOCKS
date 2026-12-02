// Policy for the PR #154 intraday workflow: autoresearch-intraday.yml is manual-only, main-only,
// contents: read, site environment, read-only R2 keys, delay / cost floors guarded before any work,
// a temporary ledger copy, aggregate-only artifact check before a success-only upload, never pushes.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { assertReadOnlyResearchWorkflow } from "./autoresearch-workflow-policy";

const DIR = new URL("../.github/workflows/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
const code = (yml: string) => yml.split("\n").filter((l) => !/^\s*#/u.test(l)).join("\n");
const step = (yml: string, name: string): string => {
  const at = yml.indexOf(`- name: ${name}`);
  assert.ok(at >= 0, `step ${name}`);
  const next = yml.indexOf("\n      - ", at + 1);
  return yml.slice(at, next < 0 ? undefined : next);
};

test("autoresearch-intraday.yml: dispatch-only, contents read, site env, main only, read-only, aggregate artifact", () => {
  const yml = read("autoresearch-intraday.yml");
  assertReadOnlyResearchWorkflow("autoresearch-intraday.yml", yml);
  const c = code(yml);
  assert.match(c, /\nconcurrency:\n {2}group: autoresearch-intraday\n/u);
  for (const [input, def] of [["max_trials", "20"], ["max_seconds", "600"], ["seed", "1"], ["cost_bps", "15"], ["execution_delay_bars", "3"]] as const)
    assert.match(c, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: "${def}"\\n`, "u"), input);
  const validate = step(c, "Validate budget inputs");
  assert.match(validate, /if \[ "\$COST_BPS" -lt 10 \]; then .*exit 1; fi/u);
  assert.match(validate, /if \[ "\$DELAY_BARS" -lt 3 \]; then .*exit 1; fi/u);
  assert.ok(c.indexOf("Validate budget inputs") < c.indexOf("Sync intraday development data"), "inputs validated before any R2 read");
  const sync = step(c, "Sync intraday development data from R2");
  assert.match(sync, /PEACESTOCKS_R2_READ_ACCESS_KEY_ID/u);
  assert.match(sync, /node scripts\/trim-step-env\.cjs PEACESTOCKS_R2_ACCOUNT_ID PEACESTOCKS_R2_BUCKET PEACESTOCKS_R2_READ_ACCESS_KEY_ID PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY -- \\\n\s+pnpm -s exec tsx src\/autoresearch-intraday-cli\.ts sync --out "\$RUNNER_TEMP\/intraday-data"/u);
  assert.doesNotMatch(c, /research-r2-sync|MASSIVE|massive/u, "no Massive, no generic sync");
  const cache = step(c, "Restore intraday columnar cache");
  assert.match(cache, /uses: actions\/cache@v4/u);
  assert.match(cache, /key: autoresearch-intraday-v2-\$\{\{ steps\.intradaykey\.outputs\.manifest_sha256 \}\}-\$\{\{ hashFiles\('src\/\*\*\/\*\.ts', 'pnpm-lock\.yaml'\) \}\}/u);
  assert.match(step(c, "Build intraday columnar cache"), /if: \$\{\{ steps\.intradaycache\.outputs\.cache-hit != 'true' \}\}/u);
  const run = step(c, "Run intraday autoresearch loop");
  assert.match(run, /cp -R autoresearch-intraday-ledger "\$RUNNER_TEMP\/autoresearch-intraday-ledger"/u);
  assert.match(run, /--ledger-dir "\$RUNNER_TEMP\/autoresearch-intraday-ledger"/u);
  assert.match(run, /--cost-bps "\$COST_BPS"/u);
  assert.match(run, /--execution-delay-bars "\$DELAY_BARS"/u);
  assert.doesNotMatch(c, /--ledger-dir (?:research-ledger|autoresearch-ledger)\b/u);
  assert.match(step(c, "Committed intraday ledger is valid"), /tsx src\/autoresearch-intraday-ledger-check\.ts HEAD/u);
  assert.match(step(c, "Verify run ledger"), /autoresearch-intraday-ledger-check\.ts HEAD --ledger-dir "\$RUNNER_TEMP\/autoresearch-intraday-ledger"/u);
  assert.match(step(c, "Aggregate-only artifact check"), /src\/autoresearch-artifact-check\.ts autoresearch-intraday-report\/summary\.json autoresearch-intraday-report\/new-trials\.jsonl/u);
  const upload = step(c, "Upload aggregate intraday autoresearch report");
  assert.match(upload, /path: autoresearch-intraday-report\/\n/u);
  assert.doesNotMatch(upload, /intraday-cache|intraday-data|RUNNER_TEMP/u, "never uploads bars or the cache");
  assert.doesNotMatch(c, /2026-(?:0[89]|1[0-2])-\d\d/u, "no held-out dates");
});

test("tests.yml checks the intraday ledger against origin/main; package.json runs the intraday unit tests", () => {
  const t = code(read("tests.yml"));
  assert.match(t, /run: pnpm -s exec tsx src\/autoresearch-intraday-ledger-check\.ts origin\/main/u);
  assert.match(t, /run: pnpm -s exec tsx src\/research-ledger-check\.ts origin\/main/u);
  assert.match(t, /run: pnpm -s exec tsx src\/autoresearch-ledger-check\.ts origin\/main/u);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts.test!, /src\/autoresearch-intraday\/\*\.test\.ts/u);
});

test("health.yml is still the only scheduled workflow; bars-only-catchup.yml stays manual", () => {
  const files = readdirSync(DIR).filter((f) => /\.ya?ml$/u.test(f));
  assert.ok(files.includes("autoresearch-intraday.yml"));
  const scheduled = files.filter((f) => /^\s+schedule:|^\s+- cron:/mu.test(code(read(f))));
  assert.deepEqual(scheduled, ["health.yml"]);
  assert.doesNotMatch(code(read("bars-only-catchup.yml")), /schedule:|cron:/u);
});

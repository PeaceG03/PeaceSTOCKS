// Policy for the PR #153 workflows: autoresearch.yml (Zone 1 loop), autoresearch-forward.yml (Zone 2
// forward paper-tracking), and bars-only-catchup.yml (daily bars only). All three are manual-only;
// health.yml stays the only scheduled workflow in the repository.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

const DIR = new URL("../.github/workflows/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
/** The `on:` block only (up to the next top-level key). */
function triggers(yml: string): string {
  const from = yml.search(/^on:/mu);
  assert.ok(from >= 0, "on: present");
  const rest = yml.slice(from + 3);
  const next = rest.search(/^[A-Za-z]/mu);
  return yml.slice(from, next < 0 ? undefined : from + 3 + next);
}
/** Workflow text without comment lines (policy applies to what runs, not to prose). */
const code = (yml: string) => yml.split("\n").filter((l) => !/^\s*#/u.test(l)).join("\n");
/** Top-level `jobs:` split into { name, text } by the two-space job keys. */
function jobs(yml: string): Array<{ name: string; text: string }> {
  const body = yml.slice(yml.search(/^jobs:\s*$/mu));
  const out: Array<{ name: string; text: string }> = [];
  for (const line of body.split("\n").slice(1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    if (m) out.push({ name: m[1]!, text: "" });
    else if (out.length) out.at(-1)!.text += `${line}\n`;
  }
  return out;
}
const step = (yml: string, name: string): string => {
  const at = yml.indexOf(`- name: ${name}`);
  assert.ok(at >= 0, `step ${name}`);
  const next = yml.indexOf("\n      - ", at + 1);
  return yml.slice(at, next < 0 ? undefined : next);
};
const NEW = ["autoresearch.yml", "autoresearch-forward.yml", "bars-only-catchup.yml"] as const;

export function assertDispatchOnly(file: string, yml: string): void {
  const on = triggers(yml);
  assert.match(on, /^ {2}workflow_dispatch:/mu, file);
  for (const m of on.matchAll(/^ {2}([a-z_]+):/gmu)) assert.equal(m[1], "workflow_dispatch", `${file}: trigger ${m[1]}`);
  assert.doesNotMatch(code(yml), /\bschedule:|\bcron:/u, file);
}

export function assertReadOnlyResearchWorkflow(file: string, yml: string): void {
  assertDispatchOnly(file, yml);
  const c = code(yml);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u, `${file}: top-level contents: read only`);
  assert.doesNotMatch(c, /: write\b/u, `${file}: no write permission anywhere`);
  const all = jobs(yml);
  assert.equal(all.length, 1, file);
  assert.match(all[0]!.text, /^ {4}environment: site$/mu, `${file}: environment site`);
  assert.match(all[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu, `${file}: main only`);
  assert.match(c, /\nconcurrency:\n {2}group: [a-z-]+\n {2}cancel-in-progress: false\n/u, `${file}: concurrency`);
  assert.doesNotMatch(yml, /holdout-eval|\bunseal\b/iu, `${file}: zero holdout-eval / unseal references`);
  assert.doesNotMatch(c, /PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u, `${file}: read keys only`);
  assert.doesNotMatch(c, /MASSIVE_API_KEY|CLOUDFLARE_API_TOKEN|NET_RERUN_DISPATCH_TOKEN|PEACESTOCKS_SITE_ALLOWED_EMAIL/u, file);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr|wrangler|scanner\.yml/u, `${file}: never pushes, dispatches, alerts, or deploys`);
  assert.doesNotMatch(c, /--heldout-to|holdout-eval|--live|--alerts|--publish/u, file);
  for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, `${file}: ${line}`);
  for (const line of c.split("\n")) if (/^\s+run: .*\$\{\{/u.test(line)) assert.fail(`${file}: expression inside run: ${line}`);
  // Aggregate-only gate runs before the upload, and the upload is success-only.
  const check = c.indexOf("src/autoresearch-artifact-check.ts");
  const upload = c.indexOf("uses: actions/upload-artifact@v4");
  assert.ok(check > 0 && upload > check, `${file}: artifact check before upload`);
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u, file);
  assert.doesNotMatch(c, /continue-on-error: true\n(?:.*\n){0,3}.*autoresearch/u, `${file}: autoresearch steps never continue on error`);
}

test("health.yml is still the ONLY workflow with on.schedule (all three new workflows present)", () => {
  const files = readdirSync(DIR).filter((f) => /\.ya?ml$/u.test(f));
  for (const f of NEW) assert.ok(files.includes(f), f);
  const scheduled = files.filter((f) => /^ {2}schedule:/mu.test(triggers(read(f))) || /^ {4}- cron:/mu.test(triggers(read(f))));
  assert.deepEqual(scheduled, ["health.yml"]);
});

test("autoresearch.yml: dispatch-only, contents read, site env, dev-only cached loop, cost floor, aggregate artifact", () => {
  const yml = read("autoresearch.yml");
  assertReadOnlyResearchWorkflow("autoresearch.yml", yml);
  const on = triggers(yml);
  for (const [input, def] of [["max_trials", "20"], ["max_seconds", "600"], ["seed", "1"], ["cost_bps", "10"]] as const)
    assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: "${def}"\\n`, "u"), input);
  assert.match(yml, /\nconcurrency:\n {2}group: autoresearch\n/u);
  const validate = step(yml, "Validate budget inputs (cost floor 10 bps per side)");
  assert.match(validate, /if \[ "\$COST_BPS" -lt 10 \]; then .*exit 1; fi/u);
  assert.match(validate, /\^\[0-9\]\{1,6\}\$/u);
  const sync = step(yml, "Sync development data from R2");
  assert.match(sync, /src\/research-r2-sync\.ts --out "\$RUNNER_TEMP\/research-data" --from 2025-03-03 --heldout-from 2026-08-27/u);
  assert.match(sync, /trim-step-env\.cjs PEACESTOCKS_R2_ACCOUNT_ID PEACESTOCKS_R2_BUCKET PEACESTOCKS_R2_READ_ACCESS_KEY_ID PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY --/u);
  assert.match(step(yml, "Dev cache key (data manifest)"), /src\/autoresearch-dev-cache-key\.ts --data "\$RUNNER_TEMP\/research-data" --from 2025-03-03 --github-output/u);
  const restore = step(yml, "Restore development feature cache (v3)");
  assert.match(restore, /uses: actions\/cache@v4/u);
  assert.match(restore, /key: autoresearch-devcache-v3-\$\{\{ steps\.devkey\.outputs\.manifest_sha256 \}\}-\$\{\{ hashFiles\('src\/\*\*\/\*\.ts', 'pnpm-lock\.yaml'\) \}\}/u);
  const build = step(yml, "Build development feature cache (v3)");
  assert.match(build, /if: \$\{\{ steps\.devcache\.outputs\.cache-hit != 'true' \}\}/u);
  assert.match(build, /src\/research-dev-cache\.ts/u);
  assert.match(build, /--heldout-from 2026-08-27/u);
  assert.doesNotMatch(build, /PEACESTOCKS_R2_/u);
  const run = step(yml, "Run autoresearch loop (dev-only, budget-capped)");
  assert.match(run, /src\/autoresearch-cli\.ts/u);
  assert.match(run, /--bps "\$COST_BPS"/u);
  assert.match(run, /--manifest-sha256 "\$MANIFEST_SHA256"/u);
  assert.match(run, /--max-trials "\$MAX_TRIALS"/u);
  assert.match(run, /--max-seconds "\$MAX_SECONDS"/u);
  assert.match(run, /--ledger-dir "\$RUNNER_TEMP\/autoresearch-ledger"/u);
  assert.match(run, /cp -R autoresearch-ledger "\$RUNNER_TEMP\/autoresearch-ledger"/u);
  assert.match(run, /--out autoresearch-report\/summary\.json/u);
  assert.doesNotMatch(run, /PEACESTOCKS_R2_|--dev-to|research-ledger\//u);
  const verify = step(yml, "Verify run ledger and extract new trial lines");
  assert.match(verify, /src\/autoresearch-ledger-check\.ts HEAD --ledger-dir "\$RUNNER_TEMP\/autoresearch-ledger"/u);
  assert.match(verify, /autoresearch-report\/new-trials\.jsonl/u);
  assert.match(step(yml, "Aggregate-only artifact check"), /autoresearch-artifact-check\.ts autoresearch-report\/summary\.json autoresearch-report\/new-trials\.jsonl/u);
  assert.match(yml, /name: autoresearch-report\n {10}path: autoresearch-report\//u);
  // Step order: sync -> key -> restore -> build -> run -> verify -> check -> upload.
  const order = ["Sync development data from R2", "Dev cache key", "Restore development feature cache", "Build development feature cache", "Run autoresearch loop", "Verify run ledger", "Aggregate-only artifact check", "Upload aggregate autoresearch report"].map((n) => yml.indexOf(`- name: ${n}`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((i) => i > 0));
});

test("autoresearch-forward.yml: dispatch-only, contents read, site env, committed-before-scoring Champions, aggregate artifact", () => {
  const yml = read("autoresearch-forward.yml");
  assertReadOnlyResearchWorkflow("autoresearch-forward.yml", yml);
  assert.match(yml, /\nconcurrency:\n {2}group: autoresearch-forward\n/u);
  assert.match(yml, /- uses: actions\/checkout@v4\n {8}with:\n {10}fetch-depth: 0\n/u, "full history for git blame commit days");
  const c = code(yml);
  // Every forward CLI call re-derives the Champions with the git commit-day check.
  const calls = [...c.matchAll(/src\/autoresearch-forward-cli\.ts (plan|sync|build-cache|track)\b[\s\S]*?(?=\n {6}- |\n*$)/gu)];
  assert.deepEqual(calls.map((m) => m[1]), ["plan", "sync", "build-cache", "track"]);
  for (const m of calls) assert.match(m[0], /--require-committed/u, m[1]);
  assert.doesNotMatch(c, /--score-from|--before|--min-bars|promote\b/u, "scoring start comes from the ledger only");
  assert.match(step(yml, "Track promoted Champions (aggregate only)"), /--bps 10\b/u);
  assert.doesNotMatch(c, /--bps [0-9](?![0-9])/u);
  for (const name of ["Required read-only R2 secrets present (names only)", "Sync forward data from R2 (post-holdout bars plus feature warm-up)", "Build forward feature cache (scored sessions after the holdout only)"])
    assert.match(step(yml, name), /if: \$\{\{ steps\.plan\.outputs\.promoted_count != '0' \}\}/u, name);
  // Track always runs (0 Champions => NO_PROMOTED_CHAMPIONS report, exit 0).
  assert.doesNotMatch(step(yml, "Track promoted Champions (aggregate only)"), /\n {8}if:/u);
  assert.match(step(yml, "Sync forward data from R2 (post-holdout bars plus feature warm-up)"), /trim-step-env\.cjs PEACESTOCKS_R2_ACCOUNT_ID PEACESTOCKS_R2_BUCKET PEACESTOCKS_R2_READ_ACCESS_KEY_ID PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY --/u);
  assert.doesNotMatch(step(yml, "Track promoted Champions (aggregate only)"), /PEACESTOCKS_R2_/u);
  assert.match(step(yml, "Aggregate-only artifact check"), /autoresearch-artifact-check\.ts autoresearch-forward-report\/forward\.json/u);
  assert.doesNotMatch(c, /research-r2-sync|research-dev-cache\.ts|research-ideas/u, "forward path never reuses the dev sync / dev cache CLIs");
});

test("bars-only-catchup.yml: dispatch-only, SCANNER_MANUAL_ONLY true, SCANNER_AUTO_CHAIN false, no scanner / alert / publish", () => {
  const yml = read("bars-only-catchup.yml");
  assertDispatchOnly("bars-only-catchup.yml", yml);
  const c = code(yml);
  const all = jobs(yml);
  assert.equal(all.length, 1);
  const job = all[0]!.text;
  assert.match(job, /^ {4}environment: scanner-data$/mu);
  assert.match(job, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.match(job, /\n {4}env:\n {6}SCANNER_MANUAL_ONLY: "true"\n {6}SCANNER_AUTO_CHAIN: "false"\n/u);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:\n {2}group: gap-refill\n {2}cancel-in-progress: false\n/u);
  assert.match(job, /\n {4}permissions:\n {6}contents: read\n {6}actions: read\n {4}env:/u);
  assert.doesNotMatch(c, /: write\b/u, "no write permission (cannot dispatch, comment, or open issues)");
  assert.doesNotMatch(c, /scanner\.yml|gh workflow run|workflow_dispatch:.*\n.*ref|gh issue|gh pr|gh api/u, "never dispatches the scanner or any workflow");
  assert.doesNotMatch(c, /refill-backup-and-alert|tenmin|mode=|publish|alert|email|slack|resend|sendgrid|smtp|webhook|site-deploy|wrangler|paper-trading|scan-backstop/iu, "no alert / publish / chain step");
  assert.doesNotMatch(c, /SCANNER_MANUAL_ONLY: "false"|SCANNER_AUTO_CHAIN: "true"|vars\.SCANNER_AUTO_CHAIN/u);
  // Reuses the battle-tested refill (no new ingestion code) in bars-only mode, then verifies coverage.
  const before = step(yml, "Coverage before catch-up (read-only)");
  const refill = step(yml, "Bars-only catch-up (missing sessions only)");
  const verify = step(yml, "Coverage verification (read-only)");
  assert.match(before, /run: pnpm -s exec tsx src\/gap-refill\.ts --check\b/u);
  assert.match(refill, /run: pnpm -s exec tsx src\/gap-refill\.ts --bars-only$/mu);
  assert.match(refill, /if: \$\{\{ !inputs\.check_only \}\}/u);
  assert.match(verify, /run: pnpm -s exec tsx src\/gap-refill\.ts --check$/mu);
  assert.ok(yml.indexOf(before) < yml.indexOf(refill) && yml.indexOf(refill) < yml.indexOf(verify));
  assert.doesNotMatch(verify, /\|\||continue-on-error/u, "coverage verification failure fails the run");
  assert.doesNotMatch(c, /src\/(?!gap-refill\.ts)[a-z0-9-]+\.ts/u, "only src/gap-refill.ts runs");
});

test("gap-refill --bars-only: full refill path with no health check-in (so no health-raised issue)", async () => {
  const { refillCheckin, BARS_ONLY_FLAG } = await import("./gap-refill");
  assert.equal(BARS_ONLY_FLAG, "--bars-only");
  assert.equal(refillCheckin([BARS_ONLY_FLAG], { code: 0 }), undefined);
  assert.equal(refillCheckin([BARS_ONLY_FLAG], { code: 2 }), undefined);
  assert.equal(refillCheckin([BARS_ONLY_FLAG], { fail: "error" }), undefined);
  assert.equal(refillCheckin([BARS_ONLY_FLAG, "--after-scan"], { code: 2 }), undefined);
  // The weekly / after-scan refills still check in.
  assert.deepEqual(refillCheckin([], { code: 0 }), { state: "OK" });
});

test("tests.yml still runs the autoresearch ledger check against main", () => {
  assert.match(read("tests.yml"), /src\/autoresearch-ledger-check\.ts origin\/main/u);
});

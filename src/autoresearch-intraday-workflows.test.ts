// Policy for the PR #154 intraday workflow: autoresearch-intraday.yml is manual-only, main-only,
// contents: read, site environment, read-only R2 keys, delay / cost floors guarded before any work,
// a temporary ledger copy, aggregate-only artifact check before a success-only upload, never pushes.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { assertReadOnlyResearchWorkflow } from "./autoresearch-workflow-policy";
import { INTRADAY_CACHE_VERSION } from "./autoresearch-intraday/constants";

/** The exact files hashed into the cache key (the code that shapes the cached OHLCV bytes). Keep in sync with the workflow. */
const CACHE_KEY_FILES = ['src/append-only-log.ts', 'src/autoresearch/constants.ts', 'src/autoresearch-intraday/columnar.ts', 'src/autoresearch-intraday/constants.ts', 'src/autoresearch-intraday/data.ts', 'src/dust.ts', 'src/et-time.ts', 'src/intraday-reply-dust.ts', 'src/intraday.ts', 'src/massive-provider.ts', 'src/pit-universe.ts', 'src/reply-dust-dictionary.ts', 'src/reply-dust-pin.ts', 'src/reply-dust.ts', 'src/scan-yield.ts', 'src/scanner.ts', 'src/split-adjust.ts', 'src/tenmin-history.ts', 'src/tenmin-range-reply-dust.ts', 'src/us-calendar.ts'];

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
  // (the cache-key line only HASHES src/massive-provider.ts, the Reply Dust bar decoder that shapes the cached bytes; it never calls Massive)
  assert.doesNotMatch(c.replace(/^\s*key: autoresearch-intraday-v.*$/mu, ""), /research-r2-sync|MASSIVE|massive/u, "no Massive, no generic sync");
  const cache = step(c, "Restore intraday columnar cache");
  assert.match(cache, /uses: actions\/cache@v4/u);
  // OHLCV-only cache: keyed by INTRADAY_CACHE_VERSION, the synced data manifest, and exactly the files that determine the cached bytes
  // (NOT every src/**/*.ts, so feature / mutator / search / judge PRs keep a warm cache).
  assert.equal(INTRADAY_CACHE_VERSION, 3, "bump the key prefix together with INTRADAY_CACHE_VERSION");
  const keyLine = cache.split("\n").find((l) => l.trim().startsWith("key:"))!.trim();
  assert.equal(keyLine, `key: autoresearch-intraday-v${INTRADAY_CACHE_VERSION}-\${{ steps.intradaykey.outputs.manifest_sha256 }}-\${{ hashFiles(${CACHE_KEY_FILES.map((f) => `'${f}'`).join(", ")}) }}`);
  assert.doesNotMatch(cache, /restore-keys|src\/\*\*/u, "no restore-keys, no src glob");
  for (const f of CACHE_KEY_FILES) assert.ok(existsSync(new URL(`../${f}`, import.meta.url)), `cache-key file exists: ${f}`);
  // Guard: every runtime relative import of the cache builders (data.ts, columnar.ts, constants.ts) is hashed, unless it provably cannot
  // change the cached bytes (type-only or an outside-the-repo path assertion).
  const NO_BYTES = new Set(["src/contracts.ts", "src/autoresearch/forward-data.ts", "src/autoresearch-intraday/spec.ts"]);
  for (const builder of ["src/autoresearch-intraday/data.ts", "src/autoresearch-intraday/columnar.ts", "src/autoresearch-intraday/constants.ts"]) {
    const src = readFileSync(new URL(`../${builder}`, import.meta.url), "utf8");
    for (const m of src.matchAll(/^import\s+(type\s+)?([^;]*?)\s+from\s+"(\.[^"]+)";/gmu)) {
      if (m[1] || /^\{[^}]*\}$/u.test(m[2]!.trim()) && m[2]!.split(",").every((x) => /^\s*type\s/u.test(x) || !x.trim())) continue;
      const rel = join(dirname(builder), m[3]!).replace(/\\/gu, "/") + ".ts";
      assert.ok(CACHE_KEY_FILES.includes(rel) || NO_BYTES.has(rel), `${builder} imports ${rel}: hash it in the cache key (or list it as no-bytes)`);
    }
  }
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

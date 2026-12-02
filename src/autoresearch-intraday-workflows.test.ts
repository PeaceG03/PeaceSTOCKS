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
const CACHE_KEY_FILES = ['src/append-only-log.ts', 'src/autoresearch-intraday/columnar.ts', 'src/autoresearch-intraday/constants.ts', 'src/autoresearch-intraday/data.ts', 'src/autoresearch/constants.ts', 'src/contracts.ts', 'src/dust.ts', 'src/et-time.ts', 'src/identity.ts', 'src/intraday-reply-dust.ts', 'src/intraday.ts', 'src/massive-provider.ts', 'src/object-store.ts', 'src/pit-universe.ts', 'src/reply-dust-dictionary.ts', 'src/reply-dust-pin.ts', 'src/reply-dust.ts', 'src/scan-yield.ts', 'src/scanner.ts', 'src/split-adjust.ts', 'src/tenmin-grouped-daily.ts', 'src/tenmin-history.ts', 'src/tenmin-range-entries.ts', 'src/tenmin-range-reply-dust.ts', 'src/us-calendar.ts'];

const DIR = new URL("../.github/workflows/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
const code = (yml: string) => yml.split("\n").filter((l) => !/^\s*#/u.test(l)).join("\n");
const step = (yml: string, name: string): string => {
  const at = yml.indexOf(`- name: ${name}`);
  assert.ok(at >= 0, `step ${name}`);
  const next = yml.indexOf("\n      - ", at + 1);
  return yml.slice(at, next < 0 ? undefined : next);
};

/**
 * Transitive RUNTIME import closure of `roots` (repo-relative .ts paths). Counts value imports, `export ... from`, side-effect imports and
 * `await import("./x")`; skips `import type`, `export type`, import lists made only of `{ type X }` specifiers, and type-position
 * `import("./x").T` expressions (erased by the compiler, so they can never run).
 */
function runtimeImportClosure(roots: readonly string[]): string[] {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|\s)\/\/[^\n]*/gu, "$1");
  const STATIC = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([^;]*?)\s*from\s*["'](\.[^"']*)["']/gu;
  const SIDE = /(?:^|\n)\s*import\s*["'](\.[^"']*)["']/gu;
  const DYNAMIC = /await\s+import\(\s*["'](\.[^"']*)["']\s*\)/gu;
  const resolveTs = (from: string, spec: string): string | undefined => {
    const base = join(dirname(from), spec).replace(/\\/gu, "/");
    return [`${base}.ts`, `${base}/index.ts`].find((c) => existsSync(new URL(`../${c}`, import.meta.url)));
  };
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const src = strip(readFileSync(new URL(`../${file}`, import.meta.url), "utf8"));
    const found: string[] = [];
    for (const m of src.matchAll(STATIC)) {
      if (m[1]) continue;
      const names = m[2]!.trim();
      if (names.startsWith("{") && names.endsWith("}")) {
        const parts = names.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean);
        if (parts.length > 0 && parts.every((x) => x.startsWith("type "))) continue;
      }
      found.push(m[3]!);
    }
    for (const m of src.matchAll(SIDE)) found.push(m[1]!);
    for (const m of src.matchAll(DYNAMIC)) found.push(m[1]!);
    for (const spec of found) {
      const r = resolveTs(file, spec);
      if (r && !seen.has(r)) stack.push(r);
    }
  }
  return [...seen].sort();
}

/**
 * Runtime-reachable modules that provably CANNOT change the cached OHLCV / columnar bytes, so they are deliberately not in the cache key.
 * Anything that decodes, validates, derives or reshapes the stored pages MUST be hashed instead (identity.ts, contracts.ts, object-store.ts,
 * tenmin-range-entries.ts and tenmin-grouped-daily.ts were added to the key for exactly that reason). Each entry names why.
 */
const SPEC_ONLY = "only the INTRADAY_FEATURES name list for in-memory per-run derived features; the cached arrays are enumerated in columnar.ts (hashed), never in spec.ts";
const PATH_GUARD = "only assertOutsideRepo (a path guard that throws, never transforms data); the research harness it imports is load-time only and never called by the builder";
const RESEARCH_VIA_GUARD = "research harness / dev-cache tooling reachable only through autoresearch/forward-data.ts module load; the builder never calls any of it";
const SCANNER_ONLY = "reachable only through scanner.ts imports; the builder calls just resolveSpyBenchmarkId (a pure filter in scanner.ts, hashed), never MarketsScanner";
const FETCH_ONLY = "reachable only through the tenmin-history.ts / massive-provider.ts / object-store.ts fetch, storage and ticker-reference machinery; the builder calls just pairRangeForDate (pure date arithmetic, hashed) and the bars decoder";
const STORE_PATH = "store-path.ts: filesystem path safety (resolve/assert/mkdir), throws or returns a path; never alters the bytes read";
const R2_PLUMBING = "R2 / S3 request failure + retry + read-client plumbing; network behaviour only, no decode of stored pages";
const NO_CACHE_BYTES = new Map<string, string>([
  ["src/autoresearch-intraday/spec.ts", SPEC_ONLY],
  ["src/autoresearch/forward-data.ts", PATH_GUARD],
  ["src/store-path.ts", STORE_PATH],
  ["src/research-costs.ts", RESEARCH_VIA_GUARD],
  ["src/research-dev-cache.ts", RESEARCH_VIA_GUARD],
  ["src/research-folds.ts", RESEARCH_VIA_GUARD],
  ["src/research-harness-cli.ts", RESEARCH_VIA_GUARD],
  ["src/research-harness-data.ts", RESEARCH_VIA_GUARD],
  ["src/research-r2-sync.ts", RESEARCH_VIA_GUARD],
  ["src/research-scanner-label.ts", RESEARCH_VIA_GUARD],
  ["src/research-stats.ts", RESEARCH_VIA_GUARD],
  ["src/research-variants.ts", RESEARCH_VIA_GUARD],
  ["src/research-verdict.ts", RESEARCH_VIA_GUARD],
  ["src/holdout-eval.ts", RESEARCH_VIA_GUARD],
  ["src/r2-read-client.ts", R2_PLUMBING],
  ["src/site-read-error.ts", R2_PLUMBING],
  ["src/r2-request-failure.ts", R2_PLUMBING],
  ["src/r2-retry-allowed.ts", R2_PLUMBING],
  ["src/r2-retry-delay.ts", R2_PLUMBING],
  ["src/r2-retry-status.ts", R2_PLUMBING],
  ["src/corporate-action-coverage.ts", SCANNER_ONLY],
  ["src/daily-bars-pack-decode.ts", SCANNER_ONLY],
  ["src/daily-bars-sidecar.ts", SCANNER_ONLY],
  ["src/daily-reply-dust.ts", SCANNER_ONLY],
  ["src/eligibility-floor.ts", SCANNER_ONLY],
  ["src/features.ts", SCANNER_ONLY],
  ["src/prediction-status.ts", SCANNER_ONLY],
  ["src/ranking.ts", SCANNER_ONLY],
  ["src/recipes.ts", SCANNER_ONLY],
  ["src/scan-grouped-reply-dust.ts", SCANNER_ONLY],
  ["src/scan-health.ts", SCANNER_ONLY],
  ["src/session-open.ts", SCANNER_ONLY],
  ["src/universe.ts", SCANNER_ONLY],
  ["src/daily-bar-sessions.ts", FETCH_ONLY],
  ["src/health-checkin-line.ts", FETCH_ONLY],
  ["src/health-checkins.ts", FETCH_ONLY],
  ["src/health-expired.ts", FETCH_ONLY],
  ["src/object-storage.ts", FETCH_ONLY],
  ["src/storage.ts", FETCH_ONLY],
  ["src/ticker-reference-dated.ts", FETCH_ONLY],
  ["src/ticker-reference-index.ts", FETCH_ONLY],
]);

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
  // per-run caps: up to 1000 trials (Auditor's planned 600-1000 trial runs) and 3 hours; the 500 cap is gone
  assert.match(validate, /if \[ "\$MAX_TRIALS" -gt 1000 \] \|\| \[ "\$MAX_SECONDS" -gt 10800 \]; then .*per-run cap.*exit 1; fi/u);
  assert.doesNotMatch(validate, /MAX_TRIALS" -gt 500/u);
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
  // M1 guard: the FULL transitive runtime import closure of the cache builders is either hashed or explicitly allowlisted (with a reason).
  const closure = runtimeImportClosure(["src/autoresearch-intraday/data.ts", "src/autoresearch-intraday/columnar.ts", "src/autoresearch-intraday/constants.ts"]);
  const missing = closure.filter((f) => !CACHE_KEY_FILES.includes(f) && !NO_CACHE_BYTES.has(f));
  assert.deepEqual(missing, [], `runtime-reachable but neither hashed nor allowlisted (hash it in the cache key, or justify it in NO_CACHE_BYTES): ${missing.join(", ")}`);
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

test("M1 closure guard: the walker sees dynamic value imports, the allowlist has no stale or double entries, and the key lists every hashed file once", () => {
  const closure = runtimeImportClosure(["src/autoresearch-intraday/data.ts", "src/autoresearch-intraday/columnar.ts", "src/autoresearch-intraday/constants.ts"]);
  // `await import("./tenmin-range-entries")` (compact-v2 manifest hydrate on the read path) and the identity helpers are cache-affecting and hashed
  for (const f of ["src/tenmin-range-entries.ts", "src/tenmin-grouped-daily.ts", "src/identity.ts", "src/contracts.ts", "src/object-store.ts"]) {
    assert.ok(closure.includes(f), `${f} is runtime-reachable`);
    assert.ok(CACHE_KEY_FILES.includes(f), `${f} is hashed in the cache key`);
    assert.ok(!NO_CACHE_BYTES.has(f), `${f} must not be allowlisted`);
  }
  for (const [f, why] of NO_CACHE_BYTES) {
    assert.ok(closure.includes(f), `stale allowlist entry (not runtime-reachable any more): ${f}`);
    assert.ok(!CACHE_KEY_FILES.includes(f), `${f} is both hashed and allowlisted`);
    assert.ok(why.length > 40, `${f} needs a real justification`);
  }
  assert.equal(new Set(CACHE_KEY_FILES).size, CACHE_KEY_FILES.length, "no duplicate cache-key files");
  assert.deepEqual([...CACHE_KEY_FILES].sort(), [...CACHE_KEY_FILES], "cache-key files stay sorted");
  for (const f of CACHE_KEY_FILES) assert.ok(closure.includes(f) || f.endsWith("/constants.ts") || f.endsWith("/columnar.ts") || f.endsWith("/data.ts"), `${f} is part of the runtime closure`);
});

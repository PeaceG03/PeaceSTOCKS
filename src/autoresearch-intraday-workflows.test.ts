// Policy for the PR #154 intraday workflow: autoresearch-intraday.yml is manual-only, main-only,
// contents: read, site environment, read-only R2 keys, delay / cost floors guarded before any work,
// a temporary ledger copy, aggregate-only artifact check before a success-only upload, never pushes.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { assertDispatchOnly, assertReadOnlyResearchWorkflow, workflowJobs, workflowTriggers } from "./autoresearch-workflow-policy";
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

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
/** Raw-text runtime-import extractor (comments stripped). Exported shape is used by the walker self-tests below. */
function runtimeSpecifiers(source: string): string[] {
  const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|\s)\/\/[^\n]*/gu, "$1");
  const src = strip(source);
  const STATIC = /(?:^|\n)\s*(?:import|export)\s+(type\s+)?([^;]*?)\s*from\s*["'](\.[^"']*)["']/gu;
  const SIDE = /(?:^|\n)\s*import\s*["'](\.[^"']*)["']/gu;
  // Any `import("./x")` expression (awaited or not, e.g. `import("./x").then(...)`), except type-position ones:
  // `typeof import("./x")` and `import("./x").TypeName` (a property access other than then / catch / finally is a type reference).
  const DYNAMIC = /(?<![.\w$])(await\s+)?(typeof\s+)?import\(\s*["'](\.[^"']*)["']\s*\)(\s*\.\s*([A-Za-z_$][\w$]*))?/gu;
  const REQUIRE = /(?<![.\w$])require\(\s*["'](\.[^"']*)["']\s*\)/gu;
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
  for (const m of src.matchAll(DYNAMIC)) {
    if (m[2]) continue;
    if (!m[1] && m[5] && !["then", "catch", "finally"].includes(m[5])) continue;
    found.push(m[3]!);
  }
  for (const m of src.matchAll(REQUIRE)) found.push(m[1]!);
  return found;
}

/**
 * Transitive RUNTIME import closure of `roots` (repo-relative .ts paths under `rootDir`). Counts value imports, `export ... from`,
 * side-effect imports, `import("./x")` expressions (awaited or not) and `require("./x")`; resolves `./x`, `./x.js` and `./x.ts` to a
 * `.ts` file (or `./x/index.ts`); skips `import type`, `export type`, import lists made only of `{ type X }` specifiers, `typeof import("./x")`
 * and type-position `import("./x").T` references (erased by the compiler, so they can never run). A relative runtime specifier that does
 * not resolve to a file FAILS the walk (it must never be silently dropped from the closure).
 */
function runtimeImportClosure(roots: readonly string[], rootDir: string = REPO_ROOT): string[] {
  const resolveTs = (from: string, spec: string): string | undefined => {
    const base = join(dirname(from), spec).replace(/\\/gu, "/");
    const stem = base.replace(/\.(?:js|ts)$/u, "");
    return [`${stem}.ts`, `${stem}/index.ts`].find((c) => existsSync(join(rootDir, c)));
  };
  const seen = new Set<string>();
  const unresolved: string[] = [];
  const stack = [...roots];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of runtimeSpecifiers(readFileSync(join(rootDir, file), "utf8"))) {
      const r = resolveTs(file, spec);
      if (!r) unresolved.push(`${file} -> ${spec}`);
      else if (!seen.has(r)) stack.push(r);
    }
  }
  assert.deepEqual(unresolved, [], `unresolved relative runtime imports in the cache-builder closure: ${unresolved.join(", ")}`);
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
const DAILY_REPLY_DUST_CONST = "daily-reply-dust.ts: reached only through the status-constant import from tenmin-grouped-daily.ts (hashed); the builder never calls a function of it and it never decodes or reshapes the stored 10-minute pages";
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
  ["src/daily-reply-dust.ts", DAILY_REPLY_DUST_CONST],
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

test("M1 walker self-test: non-awaited import(), .js / .ts specifiers, require(), side-effect and export-from are runtime edges; type-only edges are not; unresolved relative specifiers fail", () => {
  const dir = mkdtempSync(join(tmpdir(), "m1-walker-"));
  try {
    const put = (f: string, body: string) => {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), body);
    };
    put("src/root.ts", [
      'import { a } from "./a";',
      'import b from "./b.js";',
      'export * from "./c.ts";',
      'import "./side";',
      'const lazy = import("./lazy");',
      'void import("./thenable").then((m) => m);',
      'const waited = await import("./waited");',
      'const req = require("./req");',
      'import type { T } from "./type-only";',
      'import { type U } from "./type-only-list";',
      'export type { V } from "./type-only-export";',
      'let t: typeof import("./typeof-only");',
      'let r: import("./type-ref").Shape;',
      '// import("./commented"); require("./commented-req");',
      'import { idx } from "./dir";',
    ].join("\n"));
    for (const f of ["a", "b", "c", "side", "lazy", "thenable", "waited", "req", "type-only", "type-only-list", "type-only-export", "typeof-only", "type-ref", "commented", "commented-req", "dir/index"]) put(`src/${f}.ts`, "export const x = 1;\n");
    const closure = runtimeImportClosure(["src/root.ts"], dir);
    assert.deepEqual(closure, ["src/a.ts", "src/b.ts", "src/c.ts", "src/dir/index.ts", "src/lazy.ts", "src/req.ts", "src/root.ts", "src/side.ts", "src/thenable.ts", "src/waited.ts"]);
    put("src/bad.ts", 'import { gone } from "./does-not-exist";\nconst z = import("./also-missing");\n');
    assert.throws(() => runtimeImportClosure(["src/bad.ts"], dir), /unresolved relative runtime imports.*does-not-exist.*also-missing/u);
    // the real cache builders have no unresolved relative runtime specifier (the walk above would have thrown)
    assert.ok(runtimeImportClosure(["src/autoresearch-intraday/data.ts"]).includes("src/autoresearch-intraday/data.ts"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("autoresearch-intraday-stress.yml: dispatch-only, contents read, site env, main only, IDENTICAL warm v3 cache key, floors guarded, aggregate-only report, no ledger", () => {
  const yml = read("autoresearch-intraday-stress.yml");
  assertReadOnlyResearchWorkflow("autoresearch-intraday-stress.yml", yml);
  const c = code(yml);
  assert.doesNotMatch(c, /\bschedule:|\bcron:|pull_request|\n {2}push:/u, "manual only");
  assert.match(c, /\nconcurrency:\n {2}group: autoresearch-intraday-stress\n/u);
  const on = c.slice(c.indexOf("\non:"), c.indexOf("\npermissions:") + 1);
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gmu)].map((m) => m[1]), ["workflow_dispatch"]);
  assert.deepEqual([...on.matchAll(/^ {6}([a-z0-9_]+):/gmu)].map((m) => m[1]), ["specs_b64", "costs", "delays"]);
  for (const [input, def] of [["costs", "15,25,35"], ["delays", "3,6"]] as const) assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: "${def}"\\n`, "u"), input);
  const validate = step(c, "Validate stress inputs");
  assert.match(validate, /if \[ "\$c" -lt 15 \]; then .*exit 1; fi/u);
  assert.match(validate, /if \[ "\$d" -lt 3 \]; then .*exit 1; fi/u);
  assert.match(validate, /if \[ "\$d" -gt 12 \]; then .*exit 1; fi/u);
  assert.ok(c.indexOf("Validate stress inputs") < c.indexOf("Sync intraday development data"), "inputs validated before any R2 read");
  // the cache key is byte-identical to autoresearch-intraday.yml (so the warm 25-file v3 cache is restored) and still the exact CACHE_KEY_FILES
  const keyOf = (text: string) => step(code(text), "Restore intraday columnar cache").split("\n").find((l) => l.trim().startsWith("key:"))!.trim();
  assert.equal(keyOf(yml), keyOf(read("autoresearch-intraday.yml")));
  assert.equal(keyOf(yml), `key: autoresearch-intraday-v${INTRADAY_CACHE_VERSION}-\${{ steps.intradaykey.outputs.manifest_sha256 }}-\${{ hashFiles(${CACHE_KEY_FILES.map((f) => `'${f}'`).join(", ")}) }}`);
  assert.doesNotMatch(step(c, "Restore intraday columnar cache"), /restore-keys|src\/\*\*/u);
  assert.doesNotMatch(c.replace(/^\s*key: autoresearch-intraday-v.*$/mu, ""), /research-r2-sync|MASSIVE|massive/u, "no Massive, no generic sync");
  const sync = step(c, "Sync intraday development data from R2");
  assert.match(sync, /node scripts\/trim-step-env\.cjs PEACESTOCKS_R2_ACCOUNT_ID PEACESTOCKS_R2_BUCKET PEACESTOCKS_R2_READ_ACCESS_KEY_ID PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY -- \\\n\s+pnpm -s exec tsx src\/autoresearch-intraday-cli\.ts sync --out "\$RUNNER_TEMP\/intraday-data"/u);
  const run = step(c, "Run dev-only stress test");
  assert.match(run, /src\/autoresearch-intraday\/stress-cli\.ts/u);
  assert.match(run, /--costs "\$COSTS"/u);
  assert.match(run, /--delays "\$DELAYS"/u);
  assert.match(run, /--manifest-sha256 "\$MANIFEST_SHA256"/u);
  assert.match(run, /--out autoresearch-intraday-stress-report\/stress\.json/u);
  assert.doesNotMatch(c, /ledger|--cost-bps|run-id|PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u, "touches no ledger, no write keys");
  assert.match(step(c, "Aggregate-only artifact check"), /src\/autoresearch-artifact-check\.ts autoresearch-intraday-stress-report\/stress\.json/u);
  const upload = step(c, "Upload aggregate intraday stress report");
  assert.match(upload, /path: autoresearch-intraday-stress-report\/\n/u);
  assert.doesNotMatch(upload, /intraday-cache|intraday-data|RUNNER_TEMP/u, "never uploads bars or the cache");
  assert.doesNotMatch(c, /2026-(?:0[89]|1[0-2])-\d\d/u, "no held-out dates");
  // autoresearch-intraday.yml itself is still dispatch-only and unchanged in shape
  assertReadOnlyResearchWorkflow("autoresearch-intraday.yml", read("autoresearch-intraday.yml"));
});

test("autoresearch-intraday-holdout.yml: ONE-SHOT, dispatch-only, contents read, site env, main only, exact confirm token, holdout+warmup sync only, no dev cache, no ledger, aggregate-only", () => {
  const file = "autoresearch-intraday-holdout.yml";
  const yml = read(file);
  const c = code(yml);
  // dispatch only (assertReadOnlyResearchWorkflow bans the word "unseal", which this workflow necessarily uses, so its structural checks are repeated here)
  assertDispatchOnly(file, yml);
  assert.doesNotMatch(c, /\bschedule:|\bcron:|pull_request|\n {2}push:|workflow_run|repository_dispatch/u, "manual only, no schedule");
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u, "top-level contents: read only");
  assert.doesNotMatch(c, /: write\b/u, "no write permission anywhere");
  const jobs = workflowJobs(yml);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0]!.text, /^ {4}environment: site$/mu);
  assert.match(jobs[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu, "main only");
  assert.match(c, /\nconcurrency:\n {2}group: autoresearch-intraday-holdout\n {2}cancel-in-progress: false\n/u);
  const on = workflowTriggers(yml);
  assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gmu)].map((m) => m[1]), ["workflow_dispatch"]);
  assert.deepEqual([...on.matchAll(/^ {6}([a-z0-9_]+):/gmu)].map((m) => m[1]), ["confirm_unseal"], "exactly one input; the spec / window / costs cannot be overridden");
  assert.match(on, /\n {6}confirm_unseal:\n(?: {8}.*\n)*? {8}default: ""\n/u);
  // exact token validated in bash BEFORE checkout / install / any R2 read; the input only reaches bash through env:
  const validate = step(c, "Validate the exact unseal confirmation token");
  assert.match(validate, /CONFIRM_UNSEAL: \$\{\{ inputs\.confirm_unseal \}\}/u);
  assert.match(validate, /if \[ "\$CONFIRM_UNSEAL" != "UNSEAL-SEQ876-69E1950F" \]; then .*exit 1; fi/u);
  assert.ok(c.indexOf("Validate the exact unseal confirmation token") < c.indexOf("uses: actions/checkout@v4"), "token validated before anything else");
  assert.ok(c.indexOf("Validate the exact unseal confirmation token") < c.indexOf("Sync ONLY the holdout"), "token validated before any R2 read");
  for (const line of c.split("\n")) if (/^\s+run: .*\$\{\{/u.test(line)) assert.fail(`expression inside run: ${line}`);
  for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, line);
  assert.equal([...c.matchAll(/\$\{\{ inputs\./gu)].length, 3, "only the confirm token input is ever read (validate + sync + run env)");
  // read-only keys only, nothing that writes, pushes, dispatches or deploys
  assert.doesNotMatch(c, /PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u, "read keys only");
  assert.doesNotMatch(c, /MASSIVE_API_KEY|CLOUDFLARE_API_TOKEN|NET_RERUN_DISPATCH_TOKEN|PEACESTOCKS_SITE_ALLOWED_EMAIL/u);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr|wrangler|scanner\.yml|--live|--alerts|--publish/u);
  assert.doesNotMatch(c, /ledger|--cost-bps|--run-id|research-r2-sync|MASSIVE|massive/u, "touches no ledger, no generic sync");
  // never the dev cache: no cache restore/save of the intraday columnar, no cache-key, no build-cache
  assert.doesNotMatch(c, /intraday-cache|build-cache|cache-key|autoresearch-intraday-v\d|intradaycache|restore-keys|hashFiles/u, "never touches the dev columnar cache");
  assert.deepEqual([...c.matchAll(/uses: actions\/cache@v4/gu)].length, 1, "only the pinned-zstd tool cache");
  // holdout + warmup sync only, then ONE evaluation through the frozen-candidate CLI (no spec flag, no loop)
  const sync = step(c, "Sync ONLY the holdout and warmup data from R2");
  assert.match(sync, /node scripts\/trim-step-env\.cjs PEACESTOCKS_R2_ACCOUNT_ID PEACESTOCKS_R2_BUCKET PEACESTOCKS_R2_READ_ACCESS_KEY_ID PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY -- \\\n\s+pnpm -s exec tsx src\/autoresearch-intraday\/holdout-cli\.ts sync --data-dir "\$RUNNER_TEMP\/intraday-holdout-data" --confirm-unseal "\$CONFIRM_UNSEAL" --tenmin-source top500$/mu);
  assert.doesNotMatch(c, /autoresearch-intraday-cli\.ts/u, "does not use the dev sync");
  const run = step(c, "Run the ONE-SHOT sealed holdout evaluation");
  assert.equal([...c.matchAll(/holdout-cli\.ts run/gu)].length, 1, "one run step");
  assert.match(run, /holdout-cli\.ts run \\\n\s+--data-dir "\$RUNNER_TEMP\/intraday-holdout-data" \\\n\s+--out autoresearch-intraday-holdout-report\/holdout-seq876\.json \\\n\s+--confirm-unseal "\$CONFIRM_UNSEAL" \\\n\s+--tenmin-source top500$/mu);
  assert.doesNotMatch(run, /--spec|--seed|--cost|--delay|--trial|--candidate|--manifest/u, "no spec / engine override on the command line");
  assert.doesNotMatch(sync + run, /for \w+ in|while |seq /u, "no loop around the sync or the evaluation");
  // aggregate-only + honesty check before the success-only upload of ONLY the report
  const check = step(c, "Aggregate-only + honesty-stamp artifact check");
  assert.match(check, /holdout-cli\.ts check --file autoresearch-intraday-holdout-report\/holdout-seq876\.json/u);
  const upload = step(c, "Upload aggregate holdout report");
  assert.ok(c.indexOf("holdout-cli.ts check") < c.indexOf("uses: actions/upload-artifact@v4"));
  assert.match(upload, /if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4/u);
  assert.match(upload, /name: autoresearch-intraday-holdout-seq876\n/u);
  assert.match(upload, /path: autoresearch-intraday-holdout-report\/\n/u);
  assert.doesNotMatch(upload, /intraday-holdout-data|RUNNER_TEMP/u, "never uploads bars");
  assert.doesNotMatch(c, /continue-on-error: true\n(?:.*\n){0,3}.*holdout-cli/u, "the evaluation never continues on error");
  // the dev workflows are untouched: neither mentions the holdout workflow, its CLI or its token
  for (const dev of ["autoresearch-intraday.yml", "autoresearch-intraday-stress.yml"]) {
    assertReadOnlyResearchWorkflow(dev, read(dev));
    assert.doesNotMatch(read(dev), /UNSEAL-SEQ876|intraday-holdout|holdout-cli/iu, dev);
  }
});

test("intraday-holdout-top500-pull.yml: manual only (dry_run input), main only, scanner-data env, contents read, 330 min, pinned zstd, no ${{ }} in run:, writes only via the guarded pull, no chain / dispatch / ledger", () => {
  const file = "intraday-holdout-top500-pull.yml";
  const yml = read(file);
  const c = code(yml);
  assertDispatchOnly(file, yml);
  assert.doesNotMatch(c, /\bschedule:|\bcron:|pull_request|\n {2}push:|workflow_run|repository_dispatch/u);
  const on = workflowTriggers(yml);
  assert.deepEqual([...on.matchAll(/^ {6}([a-z0-9_]+):/gmu)].map((m) => m[1]), ["dry_run"]);
  assert.match(on, /\n {6}dry_run:\n(?: {8}.*\n)*? {8}type: boolean\n/u);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:\n {2}group: intraday-holdout-top500-pull\n {2}cancel-in-progress: false\n/u);
  const jobs = workflowJobs(yml);
  assert.equal(jobs.length, 1);
  const job = jobs[0]!.text;
  assert.match(job, /^ {4}environment: scanner-data$/mu);
  assert.match(job, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.match(job, /^ {4}timeout-minutes: 330$/mu);
  assert.match(job, /^ {4}permissions:\n {6}contents: read\n {6}actions: read\n {4}env:/mu, "read-only token (actions: read only for the scanner-active pause)");
  assert.doesNotMatch(c, /: write\b/u);
  for (const line of c.split("\n")) if (/^\s+run: .*\$\{\{/u.test(line)) assert.fail(`expression inside run: ${line}`);
  for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, line);
  // run bodies: no expression anywhere inside a multi-line run block
  for (const block of c.split(/\n {8}run: \|\n/u).slice(1)) assert.doesNotMatch(block.split(/\n {6}- /u)[0]!, /\$\{\{/u);
  // pinned zstd: restore, build with the sha256 check, version check; never continue-on-error (writing needs the pinned binary)
  assert.match(c, /key: zstd-1\.5\.7-eb33e51f49a15e02-/u);
  assert.match(c, /eb33e51f49a15e023950cd7825ca74a4a2b43db8354825ac24fc1b7ee09e6fa3 {2}zstd-1\.5\.7\.tar\.gz" \| sha256sum -c -/u);
  assert.match(c, /zstd --version \| grep -F ' v1\.5\.7,'/u);
  assert.doesNotMatch(c, /continue-on-error/u);
  const pullStep = step(c, "Targeted top-500 pull into intraday-holdout-top500/");
  assert.match(pullStep, /DRY_RUN: \$\{\{ inputs\.dry_run \}\}/u);
  assert.match(pullStep, /MASSIVE_API_KEY: \$\{\{ secrets\.MASSIVE_API_KEY \}\}/u);
  assert.match(pullStep, /if \[ "\$DRY_RUN" = "true" \]; then MODE="dry-run"; fi/u);
  assert.match(pullStep, /pnpm -s exec tsx src\/autoresearch-intraday\/holdout-top500-pull\.ts "\$MODE"$/mu);
  assert.equal([...c.matchAll(/pnpm -s exec tsx /gu)].length, 1, "one command: the guarded pull");
  assert.doesNotMatch(c, /gh workflow run|git push|git commit|wrangler|scanner\.yml|ledger|NET_RERUN_DISPATCH_TOKEN|upload-artifact|permanent\/|tenmin-history|gap-refill|--live|--alerts|--publish/u, "no chain, no dispatch, no other writer");
  assert.equal([...c.matchAll(/\$\{\{ inputs\./gu)].length, 1);
});

// Policy for the CRYPTO autoresearch workflow (.github/workflows/autoresearch-crypto.yml) and its CI wiring:
// manual-only, contents: read, no secrets at all, public Coinbase data only, floors validated, cache key without
// restore-keys, ledger checked before and after the run, aggregate-only artifact, and full isolation from the stock tracks.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { CRYPTO_CACHE_VERSION } from "./autoresearch-crypto/config";
import { assertReadOnlyResearchWorkflow, workflowCode, workflowTriggers } from "./autoresearch-workflow-policy";

const DIR = new URL("../.github/workflows/", import.meta.url);
const read = (f: string) => readFileSync(new URL(f, DIR), "utf8");
const step = (yml: string, name: string): string => {
  const at = yml.indexOf(`- name: ${name}`);
  assert.ok(at >= 0, `step ${name}`);
  const next = yml.indexOf("\n      - ", at + 1);
  return yml.slice(at, next < 0 ? undefined : next);
};

test("autoresearch-crypto.yml: dispatch-only, contents read, no secrets, floors, cache key, ledger + aggregate checks", () => {
  const yml = read("autoresearch-crypto.yml");
  assertReadOnlyResearchWorkflow("autoresearch-crypto.yml", yml);
  const c = workflowCode(yml);
  const on = workflowTriggers(yml);
  for (const [input, def] of [["max_trials", "20"], ["max_seconds", "600"], ["seed", "1"], ["cost_bps", "50"], ["execution_delay_bars", "1"]] as const)
    assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: "${def}"\\n`, "u"), input);
  assert.match(yml, /\nconcurrency:\n {2}group: autoresearch-crypto\n/u);
  assert.doesNotMatch(c, /secrets\./u, "no secrets of any kind");
  assert.doesNotMatch(c, /PEACESTOCKS_R2|MASSIVE|CLOUDFLARE|ALPACA|COINBASE_API|CB-ACCESS|api\.coinbase\.com/iu);
  assert.doesNotMatch(c, /trim-step-env|intraday-cli|autoresearch-cli\.ts|bars-only-catchup/u, "no stock-track tooling");
  const validate = step(yml, "Validate budget inputs (cost floor 35 bps per side, delay floor 1 bar)");
  assert.match(validate, /if \[ "\$COST_BPS" -lt 35 \]; then .*exit 1; fi/u);
  assert.match(validate, /if \[ "\$DELAY_BARS" -lt 1 \]; then .*exit 1; fi/u);
  assert.match(validate, /\^\[0-9\]\{1,6\}\$/u);
  const cache = step(yml, "Restore crypto columnar cache");
  assert.match(cache, /uses: actions\/cache@v4/u);
  // OHLCV-only cache: keyed by CRYPTO_CACHE_VERSION and exactly the files that determine the cached bytes
  assert.equal(CRYPTO_CACHE_VERSION, 1, "bump the key prefix together with CRYPTO_CACHE_VERSION");
  const ohlcvFiles = ["config.ts", "coinbase-client.ts", "columnar-cache.ts", "sync-cli.ts"].map((f) => `'src/autoresearch-crypto/${f}'`).join(", ");
  const keyLine = cache.split("\n").find((l) => l.trim().startsWith("key:"))!.trim();
  assert.equal(keyLine, `key: autoresearch-crypto-v${CRYPTO_CACHE_VERSION}-\${{ hashFiles(${ohlcvFiles}) }}`);
  assert.doesNotMatch(c, /restore-keys/u, "no restore-keys (no stale or partial cache)");
  assert.match(step(yml, "Sync Coinbase public candles"), /if: \$\{\{ steps\.cryptocache\.outputs\.cache-hit != 'true' \}\}/u);
  assert.match(step(yml, "Sync Coinbase public candles"), /tsx src\/autoresearch-crypto\/sync-cli\.ts --out "\$RUNNER_TEMP\/crypto-cache"$/u);
  assert.doesNotMatch(step(yml, "Sync Coinbase public candles"), /--to|--from/u, "dev window defaults only");
  const run = step(yml, "Run crypto autoresearch loop");
  assert.match(run, /cp -R autoresearch-crypto-ledger "\$RUNNER_TEMP\/autoresearch-crypto-ledger"/u);
  assert.match(run, /--ledger-dir "\$RUNNER_TEMP\/autoresearch-crypto-ledger"/u);
  assert.match(step(yml, "Committed crypto ledger is valid"), /tsx src\/autoresearch-crypto-ledger-check\.ts HEAD$/mu);
  assert.match(step(yml, "Verify run ledger"), /autoresearch-crypto-ledger-check\.ts HEAD --ledger-dir "\$RUNNER_TEMP\/autoresearch-crypto-ledger"/u);
  const agg = step(yml, "Aggregate-only artifact check");
  assert.match(agg, /src\/autoresearch-artifact-check\.ts autoresearch-crypto-report\/summary\.json autoresearch-crypto-report\/new-trials\.jsonl/u);
  assert.match(agg, /src\/autoresearch-crypto\/artifact-check\.ts autoresearch-crypto-report\/summary\.json autoresearch-crypto-report\/new-trials\.jsonl/u);
  const upload = step(yml, "Upload aggregate crypto autoresearch report");
  assert.match(upload, /path: autoresearch-crypto-report\/\n/u);
  assert.doesNotMatch(upload, /crypto-cache|RUNNER_TEMP/u, "never uploads candles or the cache");
  assert.doesNotMatch(c, /2026-(?:0[89]|1[0-2])-\d\d/u, "no held-out dates");
  assert.doesNotMatch(c, /--ledger-dir (?:research-ledger|autoresearch-ledger|autoresearch-intraday-ledger)\b/u);
});

test("tests.yml checks the crypto ledger against origin/main; package.json runs the crypto unit tests", () => {
  const t = workflowCode(read("tests.yml"));
  assert.match(t, /run: pnpm -s exec tsx src\/autoresearch-crypto-ledger-check\.ts origin\/main/u);
  for (const other of ["research-ledger-check", "autoresearch-ledger-check", "autoresearch-intraday-ledger-check"])
    assert.match(t, new RegExp(`run: pnpm -s exec tsx src\\/${other}\\.ts origin\\/main`, "u"), other);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts.test!, /src\/autoresearch-crypto\/\*\.test\.ts/u);
});

test("health.yml is still the only scheduled workflow; the crypto workflow is manual", () => {
  const files = readdirSync(DIR).filter((f) => /\.ya?ml$/u.test(f));
  assert.ok(files.includes("autoresearch-crypto.yml"));
  const scheduled = files.filter((f) => /^\s+schedule:|^\s+- cron:/mu.test(workflowCode(read(f))));
  assert.deepEqual(scheduled, ["health.yml"]);
});

test("crypto sources never import the stock-track simulators, loaders, or ledgers", () => {
  const dir = new URL("./autoresearch-crypto/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    const text = readFileSync(new URL(f, dir), "utf8");
    for (const m of text.matchAll(/from "(\.\.\/[^"]+)"/gu))
      assert.ok(["../autoresearch/stats", "../autoresearch/ledger", "../autoresearch/mutator", "../append-only-log"].includes(m[1]!), `${f}: ${m[1]}`);
    assert.doesNotMatch(text, /from "[^"]*autoresearch-intraday/u, f);
  }
});

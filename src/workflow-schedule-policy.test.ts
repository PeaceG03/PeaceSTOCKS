import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

function yamlTopBlock(yml: string, key: string): string {
  const start = yml.search(new RegExp(`^${key}:`, "m"));
  assert.ok(start >= 0, `${key} block present`);
  const from = yml.slice(start);
  const next = from.slice(key.length + 1).search(/^\n[A-Za-z]/m);
  return next < 0 ? from : from.slice(0, key.length + 1 + next);
}

const dir = new URL("../.github/workflows/", import.meta.url);
const files = readdirSync(dir).filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));

test("only Health check (not scanner, backfill, fallback, or paper) keeps a schedule: trigger", () => {
  const scheduled: string[] = [];
  for (const name of files) {
    const yml = readFileSync(new URL(name, dir), "utf8");
    const on = yamlTopBlock(yml, "on");
    if (/^  schedule:/m.test(on) || /^    - cron:/m.test(on)) scheduled.push(name);
  }
  assert.deepEqual(scheduled, ["health.yml"]);
  const health = readFileSync(new URL("health.yml", dir), "utf8");
  assert.match(yamlTopBlock(health, "on"), /^  schedule:/m);
  for (const name of [
    "scanner.yml",
    "scan-backstop.yml",
    "tenmin-history-fallback.yml",
    "gap-refill.yml",
    "oct2024-tenmin.yml",
    "paper-trading.yml",
    "research-baseline.yml",
    "research-ideas.yml",
    "tests.yml",
    "autoresearch.yml",
    "autoresearch-forward.yml",
    "bars-only-catchup.yml",
    "autoresearch-intraday.yml",
    "autoresearch-intraday-stress.yml",
    "autoresearch-intraday-holdout.yml",
    "intraday-holdout-top500-pull.yml",
    "intraday-paper-picker.yml",
    "delisted-survivorship-pull.yml",
    "crypto-paper-picker.yml",
    "crypto-paper-arena.yml",
    "crypto-market-scanner.yml",
    "autoresearch-crypto-holdout.yml",
    "autoresearch-crypto.yml",
    "autoresearch-crypto-v2.yml",
    "autoresearch-crypto-back-holdout.yml",
    "eq-dip-rebound-dev.yml",
    "eq-intraday-10m-dev.yml",
    "etf-trend-rot-dev.yml",
    "bakeoff500.yml",
  ]) {
    const on = yamlTopBlock(readFileSync(new URL(name, dir), "utf8"), "on");
    assert.doesNotMatch(on, /^  schedule:/m, name);
    assert.doesNotMatch(on, /^    - cron:/m, name);
  }
});

test("gap-refill.yml has no cron and gates tenmin_history dispatch on SCANNER_AUTO_CHAIN == 'true'", () => {
  const yml = readFileSync(new URL("gap-refill.yml", dir), "utf8");
  const on = yamlTopBlock(yml, "on");
  assert.match(on, /^  workflow_dispatch:/m);
  assert.doesNotMatch(on, /^  schedule:/m);
  assert.doesNotMatch(yml, /^    - cron:/m);
  assert.match(
    yml,
    /if: \$\{\{ !cancelled\(\) && steps\.refill\.outputs\.held == 'true' && vars\.SCANNER_AUTO_CHAIN == 'true' \}\}/u,
  );
  assert.match(yml, /gh workflow run scanner\.yml .* -f mode=tenmin_history/u);
});

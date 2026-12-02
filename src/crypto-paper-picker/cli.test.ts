import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UNIVERSE } from "../autoresearch-crypto/config";
import { parseArgs, runCli } from "./cli";
import { parseHoldoutArgs, runHoldoutCli } from "./holdout-cli";
import { fakeCoinbase } from "./test-fixtures";

const NOW = Date.parse("2026-11-30T12:30:00Z");
const tmp = (): string => mkdtempSync(join(tmpdir(), "cpcli-"));
const REPO = process.cwd();

async function run(args: string[], fake = fakeCoinbase()): Promise<{ lines: string[]; fake: ReturnType<typeof fakeCoinbase> }> {
  const lines: string[] = [];
  await runCli(args, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW, repoRoot: REPO, log: (l) => lines.push(l) });
  return { lines, fake };
}

test("run (dry-run default): stdout is aggregate-only; the private sheet + summary land 0600 in an out-dir outside the repo", async () => {
  const out = join(tmp(), "private");
  const { lines } = await run(["run", "--out-dir", out]);
  const stdout = lines.join("\n");
  assert.match(stdout, /^PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  assert.match(stdout, /candidate=crypto_seq364/u);
  assert.match(stdout, /dryRun=true/u);
  for (const p of UNIVERSE) assert.ok(!stdout.includes(p), `stdout leaks ${p}`);
  assert.doesNotMatch(stdout, /referenceClose|\$\d{2,},\d{3}\.\d\d/u);
  const files = readdirSync(out).sort();
  assert.deepEqual(files, ["pick-sheet-20261130T110000Z.json", "pick-sheet-20261130T110000Z.md", "summary-20261130T110000Z.json"]);
  for (const f of files) assert.equal(statSync(join(out, f)).mode & 0o777, 0o600, f);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  assert.match(readFileSync(join(out, files[1]!), "utf8"), /^# PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  const summaryText = readFileSync(join(out, files[2]!), "utf8");
  for (const p of UNIVERSE) assert.ok(!summaryText.includes(p), p);
  const checked: string[] = [];
  assert.equal(await runCli(["check-summary", "--file", join(out, files[2]!)], { log: (l) => checked.push(l) }), 0);
  assert.match(checked[0]!, /aggregate-only: ok/u);
  writeFileSync(join(out, "bad.json"), summaryText.replace('"proven": false', '"proven": true'));
  await assert.rejects(runCli(["check-summary", "--file", join(out, "bad.json")]), /stamp:proven/u);
});

test("the private out-dir must be OUTSIDE the repo (including via a not-yet-existing path); nothing is fetched first", async () => {
  const fake = fakeCoinbase();
  await assert.rejects(run(["run", "--out-dir", join(REPO, "pick-out")], fake), /inside-repo/u);
  await assert.rejects(run(["run", "--out-dir", REPO], fake), /inside-repo/u);
  assert.equal(fake.calls.length, 0);
  assert.ok(!existsSync(join(REPO, "pick-out")));
});

test("live / broker / key / promotion flags and bad arguments are refused before anything else", async () => {
  for (const flag of ["--live", "--broker", "--api-key", "--place-orders", "--proven", "--live-ready", "--secret", "--promote"]) assert.throws(() => parseArgs(["run", "--out-dir", "x", flag]), /live-or-promotion-flag/u, flag);
  assert.throws(() => parseArgs(["run", "--bogus", "1"]), /unknown-flag/u);
  assert.throws(() => parseArgs(["run", "--out-dir", "a", "--out-dir", "b"]), /duplicate-flag/u);
  assert.throws(() => parseArgs(["sync"]), /usage/u);
  const base = tmp();
  for (const bad of [["--cost-bps", "1e2"], ["--cost-bps", "0x40"], ["--notional-usd", "-5"], ["--notional-usd", "NaN"], ["--as-of", "2026-11-30"], ["--as-of", "2026-11-30T12:00:00Z"], ["--inception", "2026-11-20T23:00:00Z"], ["--candidate", "crypto_seq1"], ["--universe", "v9"], ["--dry-run", "maybe"]])
    await assert.rejects(run(["run", "--out-dir", join(base, "o"), ...bad]), /CRYPTO_PAPER|CRYPTO_COST|CRYPTO_UNIVERSE/u, bad.join(" "));
  await assert.rejects(run(["run", "--out-dir", join(base, "o"), "--dry-run", "false"]), /needs-ledger-dir/u);
});

test("cost floor through the CLI: < 35 refused; 35..49 needs --cost-sensitivity-only and is stamped; default 50", async () => {
  const base = tmp();
  await assert.rejects(run(["run", "--out-dir", join(base, "a"), "--cost-bps", "34", "--cost-sensitivity-only"]), /CRYPTO_COST_FLOOR/u);
  await assert.rejects(run(["run", "--out-dir", join(base, "a"), "--cost-bps", "40"]), /needs-cost-sensitivity-only/u);
  const { lines } = await run(["run", "--out-dir", join(base, "b"), "--cost-bps", "40", "--cost-sensitivity-only"]);
  assert.match(lines.join("\n"), /cost=40bps costSensitivityOnly=true/u);
  assert.match((await run(["run", "--out-dir", join(base, "c")])).lines.join("\n"), /cost=50bps costSensitivityOnly=false/u);
});

test("--dry-run false appends the aggregate entry to the ledger (idempotent); verify passes; dry-run never writes the ledger", async () => {
  const base = tmp();
  const ledger = join(base, "ledger");
  await run(["run", "--out-dir", join(base, "o1"), "--ledger-dir", ledger]);
  assert.ok(!existsSync(join(ledger, "entries.jsonl")), "dry-run does not create the ledger");
  await run(["run", "--out-dir", join(base, "o2"), "--ledger-dir", ledger, "--dry-run", "false"]);
  const once = readFileSync(join(ledger, "entries.jsonl"), "utf8");
  assert.equal(once.trim().split("\n").length, 1);
  await run(["run", "--out-dir", join(base, "o3"), "--ledger-dir", ledger, "--dry-run", "false"]);
  assert.equal(readFileSync(join(ledger, "entries.jsonl"), "utf8"), once, "same (asOf, strategy): idempotent");
  const v: string[] = [];
  await runCli(["verify", "--ledger-dir", ledger], { log: (l) => v.push(l) });
  assert.equal(v[0], "crypto paper ledger verified: entries=1");
  for (const p of UNIVERSE) assert.ok(!once.includes(p));
  // a later as-of replays from the same inception and must reproduce the recorded holdings digest (replay cross-check)
  const later = fakeCoinbase();
  const lines: string[] = [];
  await runCli(["run", "--out-dir", join(base, "o4"), "--ledger-dir", ledger, "--dry-run", "false"], { fetchImpl: later.fetchImpl, sleep: later.sleep, nowMs: NOW + 6 * 3_600_000, repoRoot: REPO, log: (l) => lines.push(l) });
  assert.equal(readFileSync(join(ledger, "entries.jsonl"), "utf8").trim().split("\n").length, 2);
  writeFileSync(join(ledger, "entries.jsonl"), once.replace('"proven":false', '"proven":true'));
  await assert.rejects(runCli(["verify", "--ledger-dir", ledger]), /invalid/u);
});

test("holdout CLI: a wrong token is refused before any fetch or file write; check validates a report; floors enforced", async () => {
  const base = tmp();
  const fake = fakeCoinbase();
  const out = join(base, "r", "holdout-report.json");
  await assert.rejects(runHoldoutCli(["run", "--out", out, "--confirm-unseal", "UNSEAL-CRYPTO-DEADBEEF"], { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: Date.parse("2026-12-02T00:30:00Z") }), /confirm-unseal-mismatch/u);
  await assert.rejects(runHoldoutCli(["run", "--out", out], { fetchImpl: fake.fetchImpl }), /confirm-unseal-mismatch/u);
  assert.equal(fake.calls.length, 0);
  assert.ok(!existsSync(out));
  assert.throws(() => parseHoldoutArgs(["run", "--out", "x", "--live"]), /live-or-promotion-flag/u);
  assert.throws(() => parseHoldoutArgs(["run", "--nope", "1"]), /unknown-flag/u);
  await assert.rejects(runHoldoutCli(["run", "--out", out, "--confirm-unseal", "UNSEAL-CRYPTO-08AD3CE7", "--cost-bps", "20"], { fetchImpl: fake.fetchImpl }), /CRYPTO_PAPER|CRYPTO_COST/u);
  assert.equal(fake.calls.length, 0);
  const lines: string[] = [];
  await runHoldoutCli(["run", "--out", out, "--confirm-unseal", "UNSEAL-CRYPTO-08AD3CE7"], { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: Date.parse("2026-12-02T00:30:00Z"), log: (l) => lines.push(l) });
  const stdout = lines.join("\n");
  for (const p of UNIVERSE) assert.ok(!stdout.includes(p));
  assert.match(stdout, /proven=false/u);
  assert.match(stdout, /window=2026-08-27T00:00:00Z\.\.2026-11-20T23:00:00Z/u);
  const checked: string[] = [];
  await runHoldoutCli(["check", "--file", out], { log: (l) => checked.push(l) });
  assert.match(checked[0]!, /aggregate-only: ok/u);
  writeFileSync(out, readFileSync(out, "utf8").replace('"proven": false', '"proven": true'));
  await assert.rejects(runHoldoutCli(["check", "--file", out]), /holdout-report:stamps/u);
});

test("holdout CLI: --out must be outside the repo (including a symlink into the repo) and must not chmod an existing parent", async () => {
  const TOKEN = "UNSEAL-CRYPTO-08AD3CE7";
  const nowMs = Date.parse("2026-12-02T00:30:00Z");
  const base = tmp();
  const fake = fakeCoinbase();
  const deps = { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs, repoRoot: REPO };
  await assert.rejects(runHoldoutCli(["run", "--out", join(REPO, "holdout-report.json"), "--confirm-unseal", TOKEN], deps), /inside-repo/u);
  assert.equal(fake.calls.length, 0, "inside-repo --out is refused before any fetch");
  assert.ok(!existsSync(join(REPO, "holdout-report.json")));
  const intoRepo = join(base, "into-repo");
  symlinkSync(REPO, intoRepo);
  await assert.rejects(runHoldoutCli(["run", "--out", join(intoRepo, "holdout-report.json"), "--confirm-unseal", TOKEN], deps), /inside-repo/u);
  assert.equal(fake.calls.length, 0, "symlink into the repo is refused before any fetch");
  const parent = join(base, "existing-parent");
  mkdirSync(parent, { mode: 0o755 });
  chmodSync(parent, 0o755);
  assert.equal(statSync(parent).mode & 0o777, 0o755);
  const out = join(parent, "holdout-report.json");
  await runHoldoutCli(["run", "--out", out, "--confirm-unseal", TOKEN], { ...deps, log: () => undefined });
  assert.equal(statSync(parent).mode & 0o777, 0o755, "existing parent directory keeps its mode");
  assert.ok(existsSync(out));
  assert.equal(statSync(out).mode & 0o777, 0o600);
});

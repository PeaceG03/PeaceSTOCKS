// CI ledger check for BOTH crypto ledgers (src/autoresearch-crypto-v2-ledger-check.ts): the committed v1 + v2 ledgers verify, appends are
// accepted, rewrites / truncations of committed lines are refused against a base, and a ledger inside a stock ledger is refused.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { cryptoLedgerProblems } from "./autoresearch-crypto-ledger-check";
import { cryptoV2LedgerProblems } from "./autoresearch-crypto-v2-ledger-check";
import { UNIVERSE_V2 } from "./autoresearch-crypto/universe";
import { initCryptoLedger } from "./autoresearch-crypto/ledger";
import { runCryptoLoop } from "./autoresearch-crypto/runner";
import { syntheticColumnar } from "./autoresearch-crypto/test-fixtures";
import { CRYPTO_V2_LEDGER_PROFILE, CRYPTO_V2_LEDGER_REL } from "./autoresearch-crypto/v2";

const TOP = fileURLToPath(new URL("../", import.meta.url));
const V2 = syntheticColumnar({ pairs: UNIVERSE_V2, bars: 8000, seed: 23 });

test("the committed v1 and v2 crypto ledgers both verify (empty v2 ledger; v1 untouched)", () => {
  assert.deepEqual(cryptoV2LedgerProblems(TOP), []);
  assert.deepEqual(cryptoLedgerProblems(TOP), []);
});

test("v2 ledger check script: appends are accepted, rewrites and truncations of committed lines are refused against a base", () => {
  const repo = mkdtempSync(join(tmpdir(), "crypto-v2-git-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" } });
  git("init", "-q", "-b", "main");
  const dir = join(repo, CRYPTO_V2_LEDGER_REL);
  initCryptoLedger(dir, CRYPTO_V2_LEDGER_PROFILE);
  git("add", "-A");
  git("commit", "-q", "-m", "empty v2 ledger");
  assert.deepEqual(cryptoV2LedgerProblems(repo, "HEAD"), []);
  runCryptoLoop({ data: V2, ledgerDir: dir, seed: 1, maxTrials: 2, maxSeconds: 600, evalConfig: {}, runId: "git-1", universe: UNIVERSE_V2, ledgerProfile: CRYPTO_V2_LEDGER_PROFILE });
  assert.deepEqual(cryptoV2LedgerProblems(repo, "HEAD"), [], "appended lines are append-only against the empty base");
  git("add", "-A");
  git("commit", "-q", "-m", "two trials");
  mkdirSync(join(repo, "tmp"), { recursive: true });
  const copy = join(repo, "tmp", CRYPTO_V2_LEDGER_REL);
  cpSync(dir, copy, { recursive: true });
  writeFileSync(join(copy, "trials.jsonl"), readFileSync(join(copy, "trials.jsonl"), "utf8").split("\n").slice(0, 1).join("\n") + "\n");
  const p = cryptoV2LedgerProblems(repo, "HEAD", copy);
  assert.ok(p.some((x) => /not-append-only-vs-base/u.test(x)), p.join(","));
  // a ledger directory inside a stock ledger is refused
  assert.throws(() => cryptoV2LedgerProblems(repo, "HEAD", join(repo, "autoresearch-ledger", "x")), /other-ledger/u);
  assert.deepEqual(cryptoV2LedgerProblems(repo, "HEAD", join(repo, "nope")), ["ledger-dir:missing"]);
});


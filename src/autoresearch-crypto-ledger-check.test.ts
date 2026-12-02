import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordHash } from "./autoresearch/ledger";
import { cryptoLedgerProblems } from "./autoresearch-crypto-ledger-check";
import { initCryptoLedger } from "./autoresearch-crypto/ledger";
import { runCryptoLoop } from "./autoresearch-crypto/runner";
import { CRYPTO_SEED_TEMPLATES } from "./autoresearch-crypto/seeds";
import { syntheticColumnar } from "./autoresearch-crypto/test-fixtures";

const TOP = join(import.meta.dirname, "..");
const TRIALS = "trials.jsonl";

function ledgerWith(edit?: (lines: Array<Record<string, unknown>>) => void): string {
  const dir = join(mkdtempSync(join(tmpdir(), "crypto-lc-")), "autoresearch-crypto-ledger");
  initCryptoLedger(dir);
  runCryptoLoop({ data: BASE, ledgerDir: dir, seed: 1, maxTrials: CRYPTO_SEED_TEMPLATES.length + 2, maxSeconds: 600, evalConfig: {}, runId: "lc" });
  if (!edit) return dir;
  const copy = join(mkdtempSync(join(tmpdir(), "crypto-lc-t-")), "autoresearch-crypto-ledger");
  cpSync(dir, copy, { recursive: true });
  const lines = readFileSync(join(copy, TRIALS), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  edit(lines);
  let prev = "0".repeat(64);
  for (const l of lines) {
    l.prevHash = prev;
    l.hash = recordHash(l);
    prev = l.hash as string;
  }
  writeFileSync(join(copy, TRIALS), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  writeFileSync(join(copy, `${TRIALS}.head`), `${JSON.stringify({ trialSeq: lines.length - 1, hash: prev })}\n`);
  return copy;
}
const BASE = syntheticColumnar({ bars: 8000, seed: 23 });

test("ledger check CLI logic: genuine seed/seed_restart markers pass; seed past trialSeq 0 and seed_restart at trialSeq 0 are rejected", () => {
  assert.deepEqual(cryptoLedgerProblems(TOP, undefined, ledgerWith()), []);
  const bad = (edit: (l: Array<Record<string, unknown>>) => void, re: RegExp): void => {
    const p = cryptoLedgerProblems(TOP, undefined, ledgerWith(edit));
    assert.ok(p.some((x) => re.test(x)), p.join(" | "));
  };
  bad((l) => (l[3]!.mutationOp = "seed"), /trials:line-3:seed-marker-not-at-trialSeq-0/u);
  bad((l) => (l[0]!.mutationOp = "seed_restart"), /trials:line-0:seed_restart-at-trialSeq-0/u);
  // swapped markers (first row restart, a later row seed) trip both pins
  bad((l) => {
    l[0]!.mutationOp = "seed_restart";
    l[1]!.mutationOp = "seed";
  }, /seed-marker-not-at-trialSeq-0/u);
  bad((l) => {
    l[0]!.mutationOp = "seed_restart";
    l[1]!.mutationOp = "seed";
  }, /seed_restart-at-trialSeq-0/u);
});

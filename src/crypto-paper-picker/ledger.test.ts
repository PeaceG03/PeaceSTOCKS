import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendEntry, checkpointsFor, CRYPTO_PAPER_LEDGER_MANIFEST, ENTRIES_FILE, GENESIS_HASH, initLedger, MANIFEST_FILE, readLedger, verifyLedgerText, type LedgerEntryCore } from "./ledger";
import { CRYPTO_PAPER_STAMPS } from "./stamps";

const H = "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678";
const core = (hourOffset: number, over: Partial<LedgerEntryCore> = {}): LedgerEntryCore => ({
  kind: "crypto-paper-ledger-entry",
  version: 1,
  ...CRYPTO_PAPER_STAMPS,
  asOfBarUtc: new Date(Date.parse("2026-11-22T00:00:00Z") + hourOffset * 3_600_000).toISOString().replace(".000Z", "Z"),
  inceptionBarUtc: "2026-11-21T00:00:00Z",
  candidateId: "crypto_seq364",
  strategyHash: H,
  universeId: "v1",
  universeSize: 12,
  notionalUsd: 10000,
  costBpsPerSide: 50,
  costSensitivityOnly: false,
  executionDelayBars: 1,
  regime: "RISK_ON",
  rebalanceDue: true,
  rebalanceApplied: true,
  actionCounts: { buy: 2, sell: 0, hold: 0, stopExit: 0 },
  heldCountAfter: 2,
  investedWeightAfter: 0.8,
  expectedTurnover: 0.8,
  expectedFeeUsd: 40,
  equityUsd: 10000,
  equityMultiple: 1,
  btcMultiple: 1,
  holdingsSha256: "b".repeat(64),
  pickSheetSha256: "c".repeat(64),
  ...over,
});
const fresh = (): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "cpl-")), "ledger");
  initLedger(dir);
  return dir;
};

test("init writes the fixed manifest and an empty verified ledger; it never overwrites", () => {
  const dir = fresh();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, MANIFEST_FILE), "utf8")), CRYPTO_PAPER_LEDGER_MANIFEST);
  assert.equal(readFileSync(join(dir, ENTRIES_FILE), "utf8"), "");
  assert.deepEqual(readLedger(dir), []);
  assert.throws(() => initLedger(dir), /already-initialized/u);
});

test("append builds a verified hash chain (seq, prevHash, entryHash) and is aggregate-only", () => {
  const dir = fresh();
  const a = appendEntry(dir, core(0));
  const b = appendEntry(dir, core(24));
  assert.equal(a.entry.prevHash, GENESIS_HASH);
  assert.equal(b.entry.prevHash, a.entry.entryHash);
  assert.deepEqual([a.entry.seq, b.entry.seq, b.count], [0, 1, 2]);
  assert.equal(readLedger(dir).length, 2);
  assert.doesNotMatch(readFileSync(join(dir, ENTRIES_FILE), "utf8"), /[A-Z0-9]{2,10}-USD/u);
});

test("idempotent per (asOfBarUtc, strategyHash): identical re-append is a no-op; different content is a conflict; another strategy is a new row", () => {
  const dir = fresh();
  appendEntry(dir, core(0));
  const before = readFileSync(join(dir, ENTRIES_FILE), "utf8");
  const again = appendEntry(dir, core(0));
  assert.equal(again.appended, false);
  assert.equal(readFileSync(join(dir, ENTRIES_FILE), "utf8"), before);
  assert.throws(() => appendEntry(dir, core(0, { equityUsd: 9999 })), /conflict/u);
  assert.equal(appendEntry(dir, core(0, { strategyHash: "d".repeat(64), candidateId: "crypto_seq100" })).appended, true);
});

test("out-of-order as-of, pre-holdout dates, bad cost / delay, and live-flag stamps are refused", () => {
  const dir = fresh();
  appendEntry(dir, core(48));
  assert.throws(() => appendEntry(dir, core(24)), /out-of-order/u);
  const m = (e: LedgerEntryCore) => verifyLedgerText(JSON.stringify(CRYPTO_PAPER_LEDGER_MANIFEST), `${JSON.stringify({ ...e, seq: 0, prevHash: GENESIS_HASH, entryHash: "0" })}\n`).problems.join("|");
  assert.match(m(core(0, { asOfBarUtc: "2026-11-20T23:00:00Z" })), /as-of/u);
  assert.match(m(core(0, { costBpsPerSide: 34 })), /cost/u);
  assert.match(m(core(0, { costBpsPerSide: 40, costSensitivityOnly: false })), /cost/u);
  assert.match(m(core(0, { executionDelayBars: 0 })), /delay/u);
  assert.match(m({ ...core(0), proven: true } as unknown as LedgerEntryCore), /stamp:proven/u);
  assert.match(m({ ...core(0), liveReady: true } as unknown as LedgerEntryCore), /stamp:liveReady/u);
});

test("tamper, broken chain, partial line, stamp edit and manifest edit are detected; the append refuses to extend a bad ledger", () => {
  const dir = fresh();
  appendEntry(dir, core(0));
  appendEntry(dir, core(24));
  appendEntry(dir, core(48));
  const p = join(dir, ENTRIES_FILE);
  const good = readFileSync(p, "utf8");
  const lines = good.trimEnd().split("\n");
  const set = (text: string) => writeFileSync(p, text);
  set(`${lines[0]!.replace('"equityUsd":10000', '"equityUsd":99999')}\n${lines[1]}\n${lines[2]}\n`);
  assert.throws(() => readLedger(dir), /tampered/u);
  set(`${lines[0]}\n${lines[2]}\n`);
  assert.throws(() => readLedger(dir), /broken-chain|seq/u);
  set(`${lines[1]}\n${lines[0]}\n${lines[2]}\n`);
  assert.throws(() => readLedger(dir), /invalid/u);
  set(good.slice(0, -5));
  assert.throws(() => readLedger(dir), /partial-last-line|not-json/u);
  set(good.replace('"proven":false', '"proven":true'));
  assert.throws(() => readLedger(dir), /stamp:proven|tampered/u);
  set(good);
  assert.equal(readLedger(dir).length, 3);
  writeFileSync(join(dir, MANIFEST_FILE), readFileSync(join(dir, MANIFEST_FILE), "utf8").replace('"proven": false', '"proven": true'));
  assert.throws(() => readLedger(dir), /manifest:mismatch/u);
  assert.throws(() => appendEntry(dir, core(72)), /invalid/u);
});

test("a pair symbol, price key, or extra key in an entry is refused; checkpoints filter by strategy, inception and universe", () => {
  const dir = fresh();
  assert.throws(() => appendEntry(dir, core(0, { candidateId: "BTC-USD" })), /pair-symbol/u);
  assert.throws(() => appendEntry(dir, { ...core(0), prices: [1] } as unknown as LedgerEntryCore), /key/u);
  appendEntry(dir, core(0));
  appendEntry(dir, core(24, { universeId: "v2" }));
  const cps = checkpointsFor(readLedger(dir), H, "2026-11-21T00:00:00Z", "v1");
  assert.equal(cps.length, 1);
  assert.deepEqual(checkpointsFor(readLedger(dir), H, "2026-11-22T00:00:00Z", "v1"), []);
});

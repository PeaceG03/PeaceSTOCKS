/**
 * Append-only, hash-chained crypto paper ledger (crypto-paper-ledger/): `manifest.json` (fixed stamps) + `entries.jsonl`
 * (one aggregate line per (asOfBarUtc, strategyHash)). Each entry carries seq, prevHash and entryHash =
 * sha256(stableJson(entry without entryHash)). Fails closed on: a manifest mismatch, a partial last line, a broken chain,
 * a tampered line, a stamp change, a pair symbol / price / per-pair key, an as-of not after the sealed holdout, an
 * out-of-order as-of (entries never go back in time), and a duplicate key. Re-appending an identical entry is an
 * idempotent no-op; a DIFFERENT entry for an existing (asOfBarUtc, strategyHash) is a conflict.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HOLDOUT_END_MS, isStrictUtcTimestamp } from "../autoresearch-crypto/config";
import { assertCryptoAggregateOnly } from "../autoresearch-crypto/ledger";
import { stableJson } from "../append-only-log";
import { writeFileAtomicPrivate } from "../autoresearch-intraday/paper-fs";
import type { PaperSummary } from "./picker";
import { CRYPTO_PAPER_STAMPS, type CryptoPaperStamps } from "./stamps";

export const CRYPTO_PAPER_LEDGER = "CRYPTO_PAPER_LEDGER";
export const LEDGER_ENTRY_KIND = "crypto-paper-ledger-entry";
export const LEDGER_MANIFEST_KIND = "crypto-paper-ledger-manifest";
export const LEDGER_VERSION = 1;
export const GENESIS_HASH = "0".repeat(64);
export const ENTRIES_FILE = "entries.jsonl";
export const MANIFEST_FILE = "manifest.json";

export const CRYPTO_PAPER_LEDGER_MANIFEST = {
  kind: LEDGER_MANIFEST_KIND,
  version: LEDGER_VERSION,
  ...CRYPTO_PAPER_STAMPS,
  track: "crypto",
  genesisHash: GENESIS_HASH,
  entriesFile: ENTRIES_FILE,
  note: "Append-only, hash-chained, aggregate-only paper ledger of exploratory crypto candidates. Not proven; zero live orders; delisted coverage MISSING.",
} as const;

export interface LedgerEntryCore extends CryptoPaperStamps {
  kind: typeof LEDGER_ENTRY_KIND;
  version: typeof LEDGER_VERSION;
  asOfBarUtc: string;
  inceptionBarUtc: string;
  candidateId: string;
  strategyHash: string;
  universeId: string;
  universeSize: number;
  notionalUsd: number;
  costBpsPerSide: number;
  costSensitivityOnly: boolean;
  executionDelayBars: number;
  regime: string;
  rebalanceDue: boolean;
  rebalanceApplied: boolean;
  actionCounts: { buy: number; sell: number; hold: number; stopExit: number };
  heldCountAfter: number;
  investedWeightAfter: number;
  expectedTurnover: number;
  expectedFeeUsd: number;
  equityUsd: number;
  equityMultiple: number;
  btcMultiple: number;
  holdingsSha256: string;
  pickSheetSha256: string;
}
export interface LedgerEntry extends LedgerEntryCore {
  seq: number;
  prevHash: string;
  entryHash: string;
}

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const entryHashOf = (e: Omit<LedgerEntry, "entryHash">): string => sha256(stableJson(e));
const fail = (why: string): never => {
  throw new Error(`${CRYPTO_PAPER_LEDGER}:${why}`);
};

export function entryCoreFromSummary(s: PaperSummary): LedgerEntryCore {
  return {
    kind: LEDGER_ENTRY_KIND,
    version: LEDGER_VERSION,
    ...CRYPTO_PAPER_STAMPS,
    asOfBarUtc: s.asOfBarUtc,
    inceptionBarUtc: s.inceptionBarUtc,
    candidateId: s.candidateId,
    strategyHash: s.strategyHash,
    universeId: s.universeId,
    universeSize: s.universeSize,
    notionalUsd: s.notionalUsd,
    costBpsPerSide: s.costBpsPerSide,
    costSensitivityOnly: s.costSensitivityOnly,
    executionDelayBars: s.executionDelayBars,
    regime: s.regime,
    rebalanceDue: s.rebalanceDue,
    rebalanceApplied: s.rebalanceApplied,
    actionCounts: { ...s.actionCounts },
    heldCountAfter: s.heldCountAfter,
    investedWeightAfter: s.investedWeightAfter,
    expectedTurnover: s.expectedTurnover,
    expectedFeeUsd: s.expectedFeeUsd,
    equityUsd: s.equityUsd,
    equityMultiple: s.equityMultiple,
    btcMultiple: s.btcMultiple,
    holdingsSha256: s.holdingsSha256,
    pickSheetSha256: s.pickSheetSha256,
  };
}

const CORE_KEYS = Object.keys(entryCoreFromSummary({ actionCounts: {} } as unknown as PaperSummary)).sort();

export function verifyLedgerText(manifestText: string, text: string): { entries: LedgerEntry[]; problems: string[] } {
  const problems: string[] = [];
  try {
    if (stableJson(JSON.parse(manifestText)) !== stableJson(CRYPTO_PAPER_LEDGER_MANIFEST)) problems.push("manifest:mismatch");
  } catch {
    problems.push("manifest:not-json");
  }
  if (text.length && !text.endsWith("\n")) problems.push("entries:partial-last-line");
  const entries: LedgerEntry[] = [];
  let prev = GENESIS_HASH;
  let lastAsOf = "";
  const keys = new Set<string>();
  for (const [k, raw] of text.split("\n").filter((l) => l.length > 0).entries()) {
    const at = `entries:line-${k}`;
    let e: LedgerEntry;
    try {
      e = JSON.parse(raw) as LedgerEntry;
    } catch {
      problems.push(`${at}:not-json`);
      break;
    }
    if (!e || typeof e !== "object" || Array.isArray(e)) {
      problems.push(`${at}:not-object`);
      break;
    }
    const { entryHash, seq, prevHash, ...core } = e;
    if (JSON.stringify(Object.keys(core).sort()) !== JSON.stringify(CORE_KEYS)) problems.push(`${at}:keys`);
    if (e.kind !== LEDGER_ENTRY_KIND || e.version !== LEDGER_VERSION) problems.push(`${at}:kind`);
    for (const [s, want] of Object.entries(CRYPTO_PAPER_STAMPS)) if ((e as unknown as Record<string, unknown>)[s] !== want) problems.push(`${at}:stamp:${s}`);
    if (seq !== k) problems.push(`${at}:seq`);
    if (prevHash !== prev) problems.push(`${at}:broken-chain`);
    if (entryHash !== entryHashOf({ ...core, seq, prevHash } as Omit<LedgerEntry, "entryHash">)) problems.push(`${at}:tampered`);
    if (!isStrictUtcTimestamp(e.asOfBarUtc) || !(Date.parse(e.asOfBarUtc) > HOLDOUT_END_MS)) problems.push(`${at}:as-of`);
    else if (e.asOfBarUtc < lastAsOf) problems.push(`${at}:out-of-order`);
    if (!isStrictUtcTimestamp(e.inceptionBarUtc) || !(Date.parse(e.inceptionBarUtc) > HOLDOUT_END_MS) || !(e.inceptionBarUtc < e.asOfBarUtc)) problems.push(`${at}:inception`);
    if (!/^[0-9a-f]{64}$/u.test(String(e.strategyHash)) || !/^[0-9a-f]{64}$/u.test(String(e.holdingsSha256))) problems.push(`${at}:hash-format`);
    if (!(typeof e.costBpsPerSide === "number" && e.costBpsPerSide >= 35) || (e.costBpsPerSide < 50) !== e.costSensitivityOnly) problems.push(`${at}:cost`);
    if (!(Number.isInteger(e.executionDelayBars) && e.executionDelayBars >= 1)) problems.push(`${at}:delay`);
    const key = `${e.asOfBarUtc}|${e.strategyHash}`;
    if (keys.has(key)) problems.push(`${at}:duplicate-key`);
    keys.add(key);
    try {
      assertCryptoAggregateOnly(e, at);
    } catch (err) {
      problems.push((err as Error).message.slice(0, 160));
    }
    if (typeof e.asOfBarUtc === "string" && e.asOfBarUtc > lastAsOf) lastAsOf = e.asOfBarUtc;
    prev = typeof entryHash === "string" ? entryHash : prev;
    entries.push(e);
  }
  return { entries, problems };
}

export function readLedger(dir: string): LedgerEntry[] {
  const m = join(dir, MANIFEST_FILE);
  const p = join(dir, ENTRIES_FILE);
  if (!existsSync(m) || !existsSync(p)) return fail("missing-files");
  const { entries, problems } = verifyLedgerText(readFileSync(m, "utf8"), readFileSync(p, "utf8"));
  if (problems.length) fail(`invalid:${problems.slice(0, 5).join(",")}`);
  return entries;
}

/** Fresh ledger (manifest + empty entries). Refuses to overwrite an existing one. */
export function initLedger(dir: string): void {
  if (existsSync(join(dir, MANIFEST_FILE)) || existsSync(join(dir, ENTRIES_FILE))) fail("already-initialized");
  mkdirSync(dir, { recursive: true });
  writeFileAtomicPrivate(join(dir, MANIFEST_FILE), `${JSON.stringify(CRYPTO_PAPER_LEDGER_MANIFEST, null, 2)}\n`);
  writeFileAtomicPrivate(join(dir, ENTRIES_FILE), "");
}

/** Prior checkpoints the replay must reproduce: same strategy, inception, and universe. */
export function checkpointsFor(entries: readonly LedgerEntry[], strategyHash: string, inceptionBarUtc: string, universeId: string): Array<{ asOfBarUtc: string; holdingsSha256: string }> {
  return entries.filter((e) => e.strategyHash === strategyHash && e.inceptionBarUtc === inceptionBarUtc && e.universeId === universeId).map((e) => ({ asOfBarUtc: e.asOfBarUtc, holdingsSha256: e.holdingsSha256 }));
}

/**
 * Append one entry (verified chain first). Identical re-run -> { appended: false } (idempotent); different content for
 * an existing key -> conflict; an as-of earlier than the last entry -> out-of-order. Atomic rewrite (temp + rename).
 */
export function appendEntry(dir: string, core: LedgerEntryCore): { appended: boolean; entry: LedgerEntry; count: number } {
  const entries = readLedger(dir);
  const same = entries.find((e) => e.asOfBarUtc === core.asOfBarUtc && e.strategyHash === core.strategyHash);
  if (same) {
    const { entryHash: _h, seq: _s, prevHash: _p, ...prior } = same;
    if (stableJson(prior) !== stableJson(core)) fail("conflict:same-as-of-and-strategy-different-content");
    return { appended: false, entry: same, count: entries.length };
  }
  const last = entries.at(-1);
  if (last && core.asOfBarUtc < last.asOfBarUtc) fail("out-of-order");
  const base = { ...core, seq: entries.length, prevHash: last ? last.entryHash : GENESIS_HASH };
  const entry: LedgerEntry = { ...base, entryHash: entryHashOf(base) };
  assertCryptoAggregateOnly(entry, "entry");
  const p = join(dir, ENTRIES_FILE);
  writeFileAtomicPrivate(p, `${readFileSync(p, "utf8")}${JSON.stringify(entry)}\n`);
  readLedger(dir); // re-verify after write
  return { appended: true, entry, count: entries.length + 1 };
}

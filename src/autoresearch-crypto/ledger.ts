/**
 * Append-only Log Keeper for the CRYPTO track: `autoresearch-crypto-ledger/`. Strictly separate from
 * `research-ledger/`, `autoresearch-ledger/`, and `autoresearch-intraday-ledger/` (this code never
 * reads or writes them; a ledger dir inside any of them is refused).
 *
 * manifest.json: static track stamps (venue, floors, dev window, heldOutEvaluated false, ...).
 * trials.jsonl: one JSON object per line, hash-chained (hash = sha256(stableJson(line without hash)),
 * prevHash = previous hash or GENESIS); trials.jsonl.head pins {trialSeq, hash} of the tip.
 * Per-line invariants: trialSeq = 0, 1, 2, ...; cumulativeSearchTrials is a positive integer, strictly
 * increasing by 1, and always >= trialSeq + 1 (equals trialSeq + 1 when no prior-trials floor is applied;
 * a floor may start it higher so DSR / Holm N stays truthful across fresh temp ledgers); decision EXPLORATORY_* only (PROVEN refused anywhere); heldOutEvaluated === false;
 * delistedCoverage "MISSING"; survivorshipDisclosure true; zone "dev"; venue; dev window strict ISO
 * timestamps inside 2024-06-01T00:00:00Z..2026-08-26T23:00:00Z; evalConfig floors (cost >= 35 bps/side,
 * delay >= 1 bar / >= 2 below 1h, untraded-end penalty >= 50 bps); strategyHash = hashCryptoSpec(spec)
 * and unique; aggregate-only (no pair symbols, prices, candles, per-pair PnL, trade lists, series).
 * promoted.jsonl: reserved for a future forward tracker; must stay empty in this batch.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertAutoresearchArtifactAggregateOnly, finiteJson, GENESIS_HASH, recordHash } from "../autoresearch/ledger";
import {
  DELISTED_COVERAGE,
  DEV_FROM,
  DEV_FROM_MS,
  DEV_TO,
  DEV_TO_MS,
  HOLDOUT_END,
  HOLDOUT_START,
  isStrictUtcTimestamp,
  MIN_COST_BPS_PER_SIDE,
  MIN_EXECUTION_DELAY_BARS,
  MIN_UNTRADED_END_PENALTY_BPS,
  minDelayFor,
  SUPPORTED_GRANULARITIES,
  TRACK,
  UNIVERSE_SIZE,
  VENUE,
  QUOTE_CURRENCY,
  type CryptoEvalConfig,
} from "./config";
import { isTrialStatus, type TrialStatus } from "./judge";
import type { CryptoMetrics } from "./simulator";
import { hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { isValidCryptoMutationOp } from "./mutator";

export { GENESIS_HASH };
export const TRIALS_FILE = "trials.jsonl";
export const PROMOTED_FILE = "promoted.jsonl";
export const MANIFEST_FILE = "manifest.json";
export const CRYPTO_LEDGER_REL = "autoresearch-crypto-ledger";
export const CRYPTO_LEDGER_TAMPERED = "CRYPTO_LEDGER_TAMPERED";
export const CRYPTO_LEDGER_LOCATION = "CRYPTO_LEDGER_LOCATION";
export const CRYPTO_AGGREGATE_ONLY = "CRYPTO_AGGREGATE_ONLY";
export const OTHER_LEDGERS = ["research-ledger", "autoresearch-ledger", "autoresearch-intraday-ledger"] as const;

export const CRYPTO_LEDGER_MANIFEST = {
  track: TRACK,
  ledgerVersion: 1,
  venue: VENUE,
  quoteCurrency: QUOTE_CURRENCY,
  universeSize: UNIVERSE_SIZE,
  devWindow: { from: DEV_FROM, to: DEV_TO },
  sealedHoldoutWindow: { from: HOLDOUT_START, to: HOLDOUT_END },
  heldOutEvaluated: false,
  delistedCoverage: DELISTED_COVERAGE,
  survivorshipDisclosure: true,
  minCostBpsPerSide: MIN_COST_BPS_PER_SIDE,
  minExecutionDelayBars: MIN_EXECUTION_DELAY_BARS,
  minUntradedEndPenaltyBps: MIN_UNTRADED_END_PENALTY_BPS,
  statuses: ["EXPLORATORY_KEEP", "EXPLORATORY_REVERT", "EXPLORATORY_REJECT_GATE"],
} as const;

/**
 * A ledger "profile": the directory name, the pinned universe size and the exact manifest a ledger directory must carry.
 * The default (v1) is the committed 12-pair `autoresearch-crypto-ledger/`; the v2 profile (v2.ts) is the separate 26-pair
 * `autoresearch-crypto-v2-ledger/`. Every check below defaults to v1, so v1 behaviour is unchanged.
 */
export interface CryptoLedgerProfile {
  rel: string;
  universeSize: number;
  manifest: unknown;
}
export const CRYPTO_V1_LEDGER_PROFILE: CryptoLedgerProfile = { rel: CRYPTO_LEDGER_REL, universeSize: UNIVERSE_SIZE, manifest: CRYPTO_LEDGER_MANIFEST };

export interface CryptoTrialBody {
  track: typeof TRACK;
  venue: typeof VENUE;
  timestamp: string;
  runId: string;
  parentStrategyHash: string | null;
  mutationOp: string;
  strategyHash: string;
  spec: CryptoStrategySpec;
  evalConfig: CryptoEvalConfig;
  devWindow: { from: string; to: string };
  universeSize: number;
  dataContentSha256: string;
  devMetrics: CryptoMetrics;
  objective: number | null;
  championScoreBefore: number | null;
  decision: TrialStatus;
  gateFailures: string[];
  cumulativeSearchTrials: number;
  rawP: number;
  deflatedSharpe: number;
  holmAdjustedP: number;
  zone: "dev";
  heldOutEvaluated: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
}

export interface CryptoTrialRecord extends CryptoTrialBody {
  trialSeq: number;
  prevHash: string;
  hash: string;
}

const PAIR_TOKEN = /\b[A-Z0-9]{2,10}[-/](?:USD|USDC|USDT|EUR|GBP|BTC|ETH)\b/u;
const CRYPTO_FORBIDDEN_KEY = /^(pairs?|products?|productIds?|product_id|baseCurrency|base_currency|assets?|coins?|candles?|bars|trades|tradeList|fills|orders|pnl|perPair\w*|prices?|ohlcv?|equityCurve|positions)$/iu;

/** Shared autoresearch aggregate-only guard + crypto-specific: no pair symbols, candles, prices, per-pair data. */
export function assertCryptoAggregateOnly(value: unknown, path = "$"): void {
  assertAutoresearchArtifactAggregateOnly(value, path);
  const walk = (v: unknown, p: string): void => {
    if (typeof v === "string") {
      if (PAIR_TOKEN.test(v)) throw new Error(`${CRYPTO_AGGREGATE_ONLY}:pair-symbol:${p}`);
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((x, i) => walk(x, `${p}[${i}]`));
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (CRYPTO_FORBIDDEN_KEY.test(k)) throw new Error(`${CRYPTO_AGGREGATE_ONLY}:key:${p}.${k}`);
        if (PAIR_TOKEN.test(k)) throw new Error(`${CRYPTO_AGGREGATE_ONLY}:pair-symbol-key:${p}.${k}`);
        walk(x, `${p}.${k}`);
      }
    }
  };
  walk(value, path);
}

function splitLines(text: string, file: string, problems: string[]): unknown[] {
  if (text.length && !text.endsWith("\n")) problems.push(`${file}:partial-last-line`);
  const out: unknown[] = [];
  for (const [k, raw] of text.split("\n").filter((l) => l.length > 0).entries()) {
    try {
      out.push(JSON.parse(raw));
    } catch {
      problems.push(`${file}:line-${k}:not-json`);
    }
  }
  return out;
}

const isHex64 = (v: unknown): boolean => typeof v === "string" && /^[0-9a-f]{64}$/u.test(v);

/** Problems with one trial line's own content (no chain position checks). */
export function cryptoTrialLineProblems(r: Partial<CryptoTrialRecord>, at: string, universeSize: number = UNIVERSE_SIZE): string[] {
  const out: string[] = [];
  if (r.track !== TRACK) out.push(`${at}:track`);
  if (r.venue !== VENUE) out.push(`${at}:venue`);
  if (!isStrictUtcTimestamp(r.timestamp)) out.push(`${at}:timestamp-not-strict-iso`);
  if (!isTrialStatus(r.decision)) out.push(`${at}:decision:${String(r.decision)}`);
  if (r.decision === "EXPLORATORY_REJECT_GATE" && !(Array.isArray(r.gateFailures) && r.gateFailures.length)) out.push(`${at}:reject-without-gates`);
  if (r.decision !== "EXPLORATORY_REJECT_GATE" && !(Array.isArray(r.gateFailures) && r.gateFailures.length === 0)) out.push(`${at}:gates-on-non-reject`);
  if (r.decision === "EXPLORATORY_REJECT_GATE" && r.objective !== null) out.push(`${at}:objective-on-reject`);
  if (r.heldOutEvaluated !== false) out.push(`${at}:heldOutEvaluated`);
  if (r.delistedCoverage !== DELISTED_COVERAGE) out.push(`${at}:delistedCoverage`);
  if (r.survivorshipDisclosure !== true) out.push(`${at}:survivorshipDisclosure`);
  if (r.zone !== "dev") out.push(`${at}:zone`);
  if (r.universeSize !== universeSize) out.push(`${at}:universeSize`);
  if (!isHex64(r.dataContentSha256)) out.push(`${at}:dataContentSha256`);
  if (typeof r.runId !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/u.test(r.runId)) out.push(`${at}:runId`);
  const c = r.evalConfig;
  if (!c || typeof c !== "object") out.push(`${at}:evalConfig`);
  else {
    const keys = JSON.stringify(Object.keys(c).sort());
    if (keys !== JSON.stringify(["costBpsPerSide", "executionDelayBars", "granularity", "untradedEndPenaltyBps"])) out.push(`${at}:evalConfig-keys`);
    if (!(SUPPORTED_GRANULARITIES as readonly unknown[]).includes(c.granularity)) out.push(`${at}:granularity`);
    if (!(typeof c.costBpsPerSide === "number" && Number.isFinite(c.costBpsPerSide) && c.costBpsPerSide >= MIN_COST_BPS_PER_SIDE)) out.push(`${at}:cost-below-floor`);
    if (!(Number.isInteger(c.executionDelayBars) && c.executionDelayBars >= minDelayFor(Number(c.granularity)) && c.executionDelayBars >= MIN_EXECUTION_DELAY_BARS)) out.push(`${at}:execution-delay-below-floor`);
    if (!(typeof c.untradedEndPenaltyBps === "number" && c.untradedEndPenaltyBps >= MIN_UNTRADED_END_PENALTY_BPS)) out.push(`${at}:penalty-below-floor`);
  }
  const w = r.devWindow;
  if (!w || !isStrictUtcTimestamp(w.from) || !isStrictUtcTimestamp(w.to)) out.push(`${at}:devWindow-not-strict-iso`);
  else {
    const f = Date.parse(w.from);
    const t = Date.parse(w.to);
    if (!(f >= DEV_FROM_MS && t <= DEV_TO_MS && f < t)) out.push(`${at}:devWindow-outside-dev`);
  }
  try {
    const spec = validateCryptoSpec(r.spec);
    if (hashCryptoSpec(spec) !== r.strategyHash) out.push(`${at}:strategyHash`);
  } catch {
    out.push(`${at}:spec-invalid`);
  }
  if (!Number.isInteger(r.cumulativeSearchTrials) || (r.cumulativeSearchTrials ?? 0) < 1) out.push(`${at}:cumulativeSearchTrials-invalid`);
  if (!isValidCryptoMutationOp(r.mutationOp)) out.push(`${at}:mutationOp-invalid`);
  else if ((r.mutationOp === "seed" || r.mutationOp === "seed_restart") !== (r.parentStrategyHash === null)) out.push(`${at}:parentStrategyHash-vs-mutationOp`);
  if (r.parentStrategyHash !== null && !isHex64(r.parentStrategyHash)) out.push(`${at}:parentStrategyHash-format`);
  try {
    assertCryptoAggregateOnly(r, at);
  } catch (e) {
    out.push(`${at}:aggregate-only:${e instanceof Error ? e.message : "error"}`);
  }
  return out;
}

export function verifyCryptoTrialsText(text: string, universeSize: number = UNIVERSE_SIZE): { records: CryptoTrialRecord[]; problems: string[] } {
  const problems: string[] = [];
  if (/\bPROVEN\b/u.test(text)) problems.push("trials:forbidden-status-PROVEN");
  const rows = splitLines(text, "trials", problems) as CryptoTrialRecord[];
  let prev = GENESIS_HASH;
  const seen = new Set<string>();
  for (const [k, r] of rows.entries()) {
    const at = `trials:line-${k}`;
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      problems.push(`${at}:not-object`);
      continue;
    }
    if (r.trialSeq !== k) problems.push(`${at}:trialSeq`);
    if (r.prevHash !== prev) problems.push(`${at}:prevHash`);
    if (r.hash !== recordHash(r as unknown as Record<string, unknown>)) problems.push(`${at}:hash`);
    if (!Number.isInteger(r.cumulativeSearchTrials) || (r.cumulativeSearchTrials ?? 0) < k + 1) problems.push(`${at}:cumulativeSearchTrials`);
    if (k > 0 && r.cumulativeSearchTrials !== (rows[k - 1]?.cumulativeSearchTrials ?? 0) + 1) problems.push(`${at}:cumulativeSearchTrials-not-monotonic`);
    problems.push(...cryptoTrialLineProblems(r, at, universeSize));
    // seed markers are pinned to their position: the very first trial is the only `seed`; every later template restart is `seed_restart`
    if (r.mutationOp === "seed" && k !== 0) problems.push(`${at}:seed-marker-not-at-trialSeq-0`);
    if (r.mutationOp === "seed_restart" && k === 0) problems.push(`${at}:seed_restart-at-trialSeq-0`);
    // lineage: a mutation's parent is a strategy logged EARLIER in this chain (so never the trial itself)
    if (typeof r.parentStrategyHash === "string" && !seen.has(r.parentStrategyHash)) problems.push(`${at}:parent-not-an-earlier-trial`);
    if (seen.has(r.strategyHash)) problems.push(`${at}:duplicate-strategyHash`);
    seen.add(r.strategyHash);
    prev = typeof r.hash === "string" ? r.hash : prev;
  }
  return { records: rows, problems };
}

export function cryptoManifestProblems(text: string | undefined, manifest: unknown = CRYPTO_LEDGER_MANIFEST): string[] {
  if (text === undefined) return ["manifest:missing"];
  if (/\bPROVEN\b/u.test(text)) return ["manifest:forbidden-status-PROVEN"];
  try {
    const m = JSON.parse(text) as unknown;
    return JSON.stringify(m) === JSON.stringify(manifest) ? [] : ["manifest:mismatch"];
  } catch {
    return ["manifest:not-json"];
  }
}

/** Refuses any ledger directory inside one of the stock ledgers. */
export function assertCryptoLedgerDir(dir: string, repoRoot?: string): void {
  const abs = resolve(dir);
  if (/(^|[\\/])(research-ledger|autoresearch-ledger|autoresearch-intraday-ledger)([\\/]|$)/u.test(abs)) throw new Error(`${CRYPTO_LEDGER_LOCATION}:other-ledger`);
  if (repoRoot) {
    for (const other of OTHER_LEDGERS) {
      const rel = relative(resolve(repoRoot, other), abs);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error(`${CRYPTO_LEDGER_LOCATION}:other-ledger`);
    }
  }
}

/** Every problem of a ledger directory's own content (no git). */
export function cryptoLedgerDirProblems(dir: string, profile: CryptoLedgerProfile = CRYPTO_V1_LEDGER_PROFILE): { records: CryptoTrialRecord[]; problems: string[] } {
  const read = (f: string): string | undefined => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : undefined);
  const problems: string[] = [...cryptoManifestProblems(read(MANIFEST_FILE), profile.manifest)];
  const { records, problems: tp } = verifyCryptoTrialsText(read(TRIALS_FILE) ?? "", profile.universeSize);
  problems.push(...tp);
  const headText = read(`${TRIALS_FILE}.head`);
  if (records.length) {
    if (headText === undefined) problems.push("trials:head-missing");
    else {
      try {
        const head = JSON.parse(headText) as { trialSeq?: number; hash?: string };
        if (head.trialSeq !== records.at(-1)!.trialSeq || head.hash !== records.at(-1)!.hash) problems.push("trials:head-not-tip");
      } catch {
        problems.push("trials:head-unreadable");
      }
    }
  } else if (headText !== undefined) problems.push("trials:head-without-trials");
  const promoted = read(PROMOTED_FILE);
  if (promoted === undefined) problems.push("promoted:missing");
  else if (promoted.length) problems.push("promoted:must-be-empty");
  return { records, problems };
}

export class CryptoLedger {
  readonly trialsPath: string;
  readonly headPath: string;
  constructor(readonly dir: string, readonly profile: CryptoLedgerProfile = CRYPTO_V1_LEDGER_PROFILE) {
    assertCryptoLedgerDir(dir);
    this.trialsPath = join(dir, TRIALS_FILE);
    this.headPath = `${this.trialsPath}.head`;
  }

  read(): CryptoTrialRecord[] {
    const { records, problems } = cryptoLedgerDirProblems(this.dir, this.profile);
    if (problems.length) throw new Error(`${CRYPTO_LEDGER_TAMPERED}:${problems.join(",")}`);
    return records;
  }

  append(body: CryptoTrialBody): CryptoTrialRecord {
    const records = this.read();
    const trialSeq = records.length;
    const lastCum = records.at(-1)?.cumulativeSearchTrials;
    if (!Number.isInteger(body.cumulativeSearchTrials) || body.cumulativeSearchTrials < trialSeq + 1) throw new Error(`${CRYPTO_LEDGER_TAMPERED}:cumulativeSearchTrials`);
    if (lastCum !== undefined && body.cumulativeSearchTrials !== lastCum + 1) throw new Error(`${CRYPTO_LEDGER_TAMPERED}:cumulativeSearchTrials`);
    if (records.some((r) => r.strategyHash === body.strategyHash)) throw new Error(`${CRYPTO_LEDGER_TAMPERED}:duplicate-strategyHash`);
    const unhashed = finiteJson({ trialSeq, prevHash: records.at(-1)?.hash ?? GENESIS_HASH, ...body });
    const rec = { ...unhashed, hash: recordHash(unhashed as unknown as Record<string, unknown>) } as CryptoTrialRecord;
    const own = cryptoTrialLineProblems(rec, "append", this.profile.universeSize);
    if (own.length) throw new Error(`${CRYPTO_LEDGER_TAMPERED}:refusing-append:${own.join(",")}`);
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.trialsPath, `${JSON.stringify(rec)}\n`, { flag: "a" });
    writeFileSync(`${this.headPath}.tmp`, `${JSON.stringify({ trialSeq, hash: rec.hash })}\n`);
    renameSync(`${this.headPath}.tmp`, this.headPath);
    return rec;
  }
}

/** Initialize an empty ledger directory (manifest + empty trials/promoted). Refuses a non-empty one. */
export function initCryptoLedger(dir: string, profile: CryptoLedgerProfile = CRYPTO_V1_LEDGER_PROFILE): void {
  assertCryptoLedgerDir(dir);
  if (existsSync(join(dir, TRIALS_FILE)) && readFileSync(join(dir, TRIALS_FILE), "utf8").length) throw new Error(`${CRYPTO_LEDGER_TAMPERED}:init-non-empty`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, MANIFEST_FILE), `${JSON.stringify(profile.manifest, null, 2)}\n`);
  writeFileSync(join(dir, TRIALS_FILE), "");
  writeFileSync(join(dir, PROMOTED_FILE), "");
}

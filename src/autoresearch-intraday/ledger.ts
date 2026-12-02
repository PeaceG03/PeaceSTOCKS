/**
 * Append-only Log Keeper for the INTRADAY track: `autoresearch-intraday-ledger/`. Strictly separate
 * from the official `research-ledger/` and the daily `autoresearch-ledger/` (this code never reads or
 * writes either; a ledger dir inside them is refused).
 *
 * trials.jsonl: one JSON object per line, hash-chained (hash = sha256(stableJson(line without hash)),
 * prevHash = previous hash or GENESIS). trials.jsonl.head pins {trialSeq, hash} of the tip.
 * Per-line invariants: trialSeq = 0, 1, 2, ...; cumulativeSearchTrials = trialSeq + 1 (monotonic across
 * ALL runs); status EXPLORATORY_* only (PROVEN refused anywhere); heldOutEvaluated === false;
 * delistedCoverage === "MISSING"; survivorshipDisclosure === true; zone "dev"; dev window real dates
 * <= 2026-08-26; strict ISO timestamp; evalConfig floors (delay >= 3 bars, cost >= 10 bps/side,
 * untraded-close penalty >= 50 bps); strategyHash = hash of the validated spec (v1: hashIntradaySpec; v2 multi-day:
 * hashMdSpec, dispatched on spec.version) and unique; aggregate-only. Lineage pins: mutationOp is a seed marker,
 * a known op of the spec's version, or a genuine `compound:<opA>+<opB>` (v2); parentStrategyHash is null iff
 * the op is a seed marker; `seed` only at trialSeq 0 and `seed_restart` only at trialSeq > 0; a parent must be
 * an EARLIER trial of the same spec version.
 *
 * promoted.jsonl (reserved for a future intraday Zone 2 tracker): hash-chained the same way; each line
 * points at an EXPLORATORY_KEEP trial (sourceTrialSeq + sourceTrialHash), strict ISO `promotedAt`
 * whose date is strictly before a strict `firstScoredSessionDate` > 2026-11-20, no duplicate
 * promotions, same stamps, aggregate-only. The CI check additionally binds each line's
 * `git blame --first-parent` commit day strictly before its firstScoredSessionDate (--require-committed).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertAutoresearchArtifactAggregateOnly, finiteJson, GENESIS_HASH, isStrictDate, isStrictTimestamp, recordHash } from "../autoresearch/ledger";
import { DELISTED_COVERAGE, DEV_LAST_DATE, HOLDOUT_END, MIN_COST_BPS_PER_SIDE, MIN_EXECUTION_DELAY_BARS, MIN_UNTRADED_CLOSE_PENALTY_BPS, type IntradayEvalConfig } from "./constants";
import type { IntradayMetrics } from "./evaluator";
import { isTrialStatus, type TrialStatus } from "./judge";
import { isValidMdMutationOp } from "./md-mutator";
import { hashMdSpec, isMdSpec, validateMdSpec, type MdStrategySpec } from "./md-spec";
import { INTRADAY_MUTATION_OPS } from "./mutator";
import { hashIntradaySpec, validateIntradaySpec, type IntradayStrategySpec } from "./spec";

/** A v1 (flat-by-close) or v2 (multi-day) intraday spec. */
export type IntradayAnySpec = IntradayStrategySpec | MdStrategySpec;

/** Validates by version and returns the strategy hash (throws on an invalid spec). */
export function hashIntradayAnySpec(spec: unknown): string {
  return isMdSpec(spec) ? hashMdSpec(validateMdSpec(spec)) : hashIntradaySpec(validateIntradaySpec(spec));
}

/** mutationOp allowed for a spec of this version (seed markers, one op, or a v2 compound). */
export function isValidIntradayMutationOp(op: unknown, spec: unknown): boolean {
  if (isMdSpec(spec)) return isValidMdMutationOp(op);
  return typeof op === "string" && (op === "seed" || op === "seed_restart" || (INTRADAY_MUTATION_OPS as readonly string[]).includes(op));
}

export { GENESIS_HASH };
export const TRIALS_FILE = "trials.jsonl";
export const PROMOTED_FILE = "promoted.jsonl";
export const INTRADAY_LEDGER_REL = "autoresearch-intraday-ledger";
export const INTRADAY_LEDGER_TAMPERED = "INTRADAY_LEDGER_TAMPERED";
export const INTRADAY_LEDGER_LOCATION = "INTRADAY_LEDGER_LOCATION";
export const PROMOTED_STATUS = "FORWARD_PAPER_EXPLORATORY";
export const TRACK = "intraday";

export interface IntradayTrialBody {
  track: typeof TRACK;
  timestamp: string;
  runId: string;
  parentStrategyHash: string | null;
  mutationOp: string;
  strategyHash: string;
  spec: IntradayAnySpec;
  evalConfig: IntradayEvalConfig;
  devWindow: { from: string; to: string };
  devMetrics: IntradayMetrics;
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

export interface IntradayTrialRecord extends IntradayTrialBody {
  trialSeq: number;
  prevHash: string;
  hash: string;
}

export interface IntradayPromotedRecord {
  promotedSeq: number;
  prevHash: string;
  hash: string;
  track: typeof TRACK;
  strategyHash: string;
  spec: IntradayAnySpec;
  sourceTrialSeq: number;
  sourceTrialHash: string;
  promotedAt: string;
  firstScoredSessionDate: string;
  status: typeof PROMOTED_STATUS;
  heldOutEvaluated: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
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

const devDate = (v: unknown): boolean => isStrictDate(v) && v <= DEV_LAST_DATE;

/** Problems with one trial line's own content (no chain position checks). */
export function intradayTrialLineProblems(r: Partial<IntradayTrialRecord>, at: string): string[] {
  const out: string[] = [];
  if (r.track !== TRACK) out.push(`${at}:track`);
  if (!isStrictTimestamp(r.timestamp)) out.push(`${at}:timestamp-not-strict-iso`);
  if (!isTrialStatus(r.decision)) out.push(`${at}:decision:${String(r.decision)}`);
  if (r.decision === "EXPLORATORY_REJECT_GATE" && !(Array.isArray(r.gateFailures) && r.gateFailures.length)) out.push(`${at}:reject-without-gates`);
  if (r.decision !== "EXPLORATORY_REJECT_GATE" && !(Array.isArray(r.gateFailures) && r.gateFailures.length === 0)) out.push(`${at}:gates-on-non-reject`);
  if (r.heldOutEvaluated !== false) out.push(`${at}:heldOutEvaluated`);
  if (r.delistedCoverage !== DELISTED_COVERAGE) out.push(`${at}:delistedCoverage`);
  if (r.survivorshipDisclosure !== true) out.push(`${at}:survivorshipDisclosure`);
  if (r.zone !== "dev") out.push(`${at}:zone`);
  const c = r.evalConfig;
  if (!c || !(Number.isInteger(c.executionDelayBars) && c.executionDelayBars >= MIN_EXECUTION_DELAY_BARS)) out.push(`${at}:execution-delay-floor`);
  if (!c || !(typeof c.costBpsPerSide === "number" && Number.isFinite(c.costBpsPerSide) && c.costBpsPerSide >= MIN_COST_BPS_PER_SIDE)) out.push(`${at}:cost-floor`);
  if (!c || !(typeof c.untradedClosePenaltyBps === "number" && Number.isFinite(c.untradedClosePenaltyBps) && c.untradedClosePenaltyBps >= MIN_UNTRADED_CLOSE_PENALTY_BPS)) out.push(`${at}:penalty-floor`);
  if (!r.devWindow || !devDate(r.devWindow.from) || !devDate(r.devWindow.to) || r.devWindow.from > r.devWindow.to) out.push(`${at}:dev-window`);
  try {
    if (hashIntradayAnySpec(r.spec) !== r.strategyHash) out.push(`${at}:strategyHash`);
  } catch {
    out.push(`${at}:spec-invalid`);
  }
  if (!isValidIntradayMutationOp(r.mutationOp, r.spec)) out.push(`${at}:mutationOp:${String(r.mutationOp)}`);
  const seedMarker = r.mutationOp === "seed" || r.mutationOp === "seed_restart";
  if (seedMarker !== (r.parentStrategyHash === null)) out.push(`${at}:parent-iff-not-seed`);
  try {
    assertAutoresearchArtifactAggregateOnly(r, at);
  } catch (e) {
    out.push(`${at}:aggregate-only:${e instanceof Error ? e.message : "error"}`);
  }
  return out;
}

export function verifyIntradayTrialsText(text: string): { records: IntradayTrialRecord[]; problems: string[] } {
  const problems: string[] = [];
  if (/\bPROVEN\b/u.test(text)) problems.push("trials:forbidden-status-PROVEN");
  const rows = splitLines(text, "trials", problems) as IntradayTrialRecord[];
  let prev = GENESIS_HASH;
  const seen = new Set<string>();
  const versionOf = new Map<string, number>();
  const versionOfSpec = (spec: unknown): number => (isMdSpec(spec) ? 2 : 1);
  for (const [k, r] of rows.entries()) {
    const at = `trials:line-${k}`;
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      problems.push(`${at}:not-object`);
      continue;
    }
    if (r.trialSeq !== k) problems.push(`${at}:trialSeq`);
    if (r.prevHash !== prev) problems.push(`${at}:prevHash`);
    if (r.hash !== recordHash(r as unknown as Record<string, unknown>)) problems.push(`${at}:hash`);
    if (r.cumulativeSearchTrials !== k + 1) problems.push(`${at}:cumulativeSearchTrials`);
    problems.push(...intradayTrialLineProblems(r, at));
    if (r.mutationOp === "seed" && k !== 0) problems.push(`${at}:seed-marker-not-at-trialSeq-0`);
    if (r.mutationOp === "seed_restart" && k === 0) problems.push(`${at}:seed_restart-at-trialSeq-0`);
    if (typeof r.parentStrategyHash === "string") {
      const parentVersion = versionOf.get(r.parentStrategyHash);
      if (parentVersion === undefined) problems.push(`${at}:parent-not-an-earlier-trial`);
      else if (parentVersion !== versionOfSpec(r.spec)) problems.push(`${at}:parent-version-mismatch`);
    }
    if (seen.has(r.strategyHash)) problems.push(`${at}:duplicate-strategyHash`);
    seen.add(r.strategyHash);
    versionOf.set(r.strategyHash, versionOfSpec(r.spec));
    prev = typeof r.hash === "string" ? r.hash : prev;
  }
  return { records: rows, problems };
}

/** Anti-retroactive / post-holdout problems of ONE promoted entry (empty = ok). */
export function intradayPromotedEntryProblems(r: Partial<IntradayPromotedRecord>): string[] {
  const out: string[] = [];
  if (!isStrictTimestamp(r.promotedAt)) out.push("promotedAt-not-strict-iso");
  if (!isStrictDate(r.firstScoredSessionDate)) out.push("firstScoredSessionDate-not-strict-date");
  if (isStrictTimestamp(r.promotedAt) && isStrictDate(r.firstScoredSessionDate)) {
    if (!(r.promotedAt.slice(0, 10) < r.firstScoredSessionDate)) out.push("retroactive:promotedAt>=firstScoredSessionDate");
    if (!(r.firstScoredSessionDate > HOLDOUT_END)) out.push("first-scored-not-after-holdout");
  }
  if (r.track !== TRACK) out.push("track");
  if (r.status !== PROMOTED_STATUS) out.push("status");
  if (r.heldOutEvaluated !== false) out.push("heldOutEvaluated");
  if (r.delistedCoverage !== DELISTED_COVERAGE) out.push("delistedCoverage");
  if (r.survivorshipDisclosure !== true) out.push("survivorshipDisclosure");
  try {
    if (hashIntradayAnySpec(r.spec) !== r.strategyHash) out.push("spec-hash-mismatch");
  } catch {
    out.push("spec-invalid");
  }
  return out;
}

export function verifyIntradayPromotedText(text: string, trials: readonly IntradayTrialRecord[]): string[] {
  const problems: string[] = [];
  if (/\bPROVEN\b/u.test(text)) problems.push("promoted:forbidden-status-PROVEN");
  const rows = splitLines(text, "promoted", problems) as IntradayPromotedRecord[];
  let prev = GENESIS_HASH;
  const promoted = new Set<string>();
  for (const [k, r] of rows.entries()) {
    const at = `promoted:line-${k}`;
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      problems.push(`${at}:not-object`);
      continue;
    }
    try {
      assertAutoresearchArtifactAggregateOnly(r, at);
    } catch (e) {
      problems.push(`${at}:aggregate-only:${e instanceof Error ? e.message : "error"}`);
    }
    if (promoted.has(r.strategyHash)) problems.push(`${at}:duplicate-promotion`);
    promoted.add(r.strategyHash);
    if (r.promotedSeq !== k) problems.push(`${at}:promotedSeq`);
    if (r.prevHash !== prev) problems.push(`${at}:prevHash`);
    if (r.hash !== recordHash(r as unknown as Record<string, unknown>)) problems.push(`${at}:hash`);
    const src = Number.isInteger(r.sourceTrialSeq) ? trials[r.sourceTrialSeq] : undefined;
    if (!src || src.strategyHash !== r.strategyHash || src.decision !== "EXPLORATORY_KEEP") problems.push(`${at}:not-a-kept-trial`);
    else if (src.hash !== r.sourceTrialHash) problems.push(`${at}:sourceTrialHash`);
    for (const p of intradayPromotedEntryProblems(r)) problems.push(`${at}:${p}`);
    prev = typeof r.hash === "string" ? r.hash : prev;
  }
  return problems;
}

/** Refuses any ledger directory inside research-ledger/ or the daily autoresearch-ledger/. */
export function assertIntradayLedgerDir(dir: string, repoRoot?: string): void {
  const abs = resolve(dir);
  if (/(^|[\\/])(research-ledger|autoresearch-ledger)([\\/]|$)/u.test(abs)) throw new Error(`${INTRADAY_LEDGER_LOCATION}:other-ledger`);
  if (repoRoot) {
    for (const other of ["research-ledger", "autoresearch-ledger"]) {
      const rel = relative(resolve(repoRoot, other), abs);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error(`${INTRADAY_LEDGER_LOCATION}:other-ledger`);
    }
  }
}

export class IntradayLedger {
  readonly trialsPath: string;
  readonly headPath: string;
  readonly promotedPath: string;
  constructor(readonly dir: string) {
    assertIntradayLedgerDir(dir);
    this.trialsPath = join(dir, TRIALS_FILE);
    this.headPath = `${this.trialsPath}.head`;
    this.promotedPath = join(dir, PROMOTED_FILE);
  }

  read(): IntradayTrialRecord[] {
    const text = existsSync(this.trialsPath) ? readFileSync(this.trialsPath, "utf8") : "";
    const { records, problems } = verifyIntradayTrialsText(text);
    const head = existsSync(this.headPath) ? (JSON.parse(readFileSync(this.headPath, "utf8")) as { trialSeq: number; hash: string }) : undefined;
    if (records.length && !head) problems.push("trials:head-missing");
    if (head) {
      const tip = records.at(-1);
      if (!tip || head.trialSeq !== tip.trialSeq || head.hash !== tip.hash) problems.push("trials:head-not-tip");
    }
    if (problems.length) throw new Error(`${INTRADAY_LEDGER_TAMPERED}:${problems.join(",")}`);
    return records;
  }

  append(body: IntradayTrialBody): IntradayTrialRecord {
    const records = this.read();
    const trialSeq = records.length;
    if (body.cumulativeSearchTrials !== trialSeq + 1) throw new Error(`${INTRADAY_LEDGER_TAMPERED}:cumulativeSearchTrials`);
    if (records.some((r) => r.strategyHash === body.strategyHash)) throw new Error(`${INTRADAY_LEDGER_TAMPERED}:duplicate-strategyHash`);
    const unhashed = finiteJson({ trialSeq, prevHash: records.at(-1)?.hash ?? GENESIS_HASH, ...body });
    const rec = { ...unhashed, hash: recordHash(unhashed as unknown as Record<string, unknown>) } as IntradayTrialRecord;
    const own = intradayTrialLineProblems(rec, "append");
    if (own.length) throw new Error(`${INTRADAY_LEDGER_TAMPERED}:refusing-append:${own.join(",")}`);
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.trialsPath, `${JSON.stringify(rec)}\n`, { flag: "a" });
    writeFileSync(`${this.headPath}.tmp`, `${JSON.stringify({ trialSeq, hash: rec.hash })}\n`);
    renameSync(`${this.headPath}.tmp`, this.headPath);
    return rec;
  }

  readPromoted(trials: readonly IntradayTrialRecord[] = this.read()): IntradayPromotedRecord[] {
    const text = existsSync(this.promotedPath) ? readFileSync(this.promotedPath, "utf8") : "";
    const problems = verifyIntradayPromotedText(text, trials);
    if (problems.length) throw new Error(`${INTRADAY_LEDGER_TAMPERED}:${problems.join(",")}`);
    return text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as IntradayPromotedRecord);
  }

  /** Freeze an EXPLORATORY_KEEP trial for a future intraday Zone 2 tracker (clock-stamped promotedAt). */
  promote(input: { sourceTrialSeq: number; firstScoredSessionDate: string; now?: () => string }): IntradayPromotedRecord {
    const trials = this.read();
    const existing = this.readPromoted(trials);
    const src = trials[input.sourceTrialSeq];
    if (!src || src.decision !== "EXPLORATORY_KEEP") throw new Error(`${INTRADAY_LEDGER_TAMPERED}:promote:not-a-kept-trial`);
    const unhashed = finiteJson({
      promotedSeq: existing.length,
      prevHash: existing.at(-1)?.hash ?? GENESIS_HASH,
      track: TRACK,
      strategyHash: src.strategyHash,
      spec: src.spec,
      sourceTrialSeq: src.trialSeq,
      sourceTrialHash: src.hash,
      promotedAt: (input.now ?? (() => new Date().toISOString()))(),
      firstScoredSessionDate: input.firstScoredSessionDate,
      status: PROMOTED_STATUS,
      heldOutEvaluated: false,
      delistedCoverage: DELISTED_COVERAGE,
      survivorshipDisclosure: true,
    });
    const rec = { ...unhashed, hash: recordHash(unhashed as unknown as Record<string, unknown>) } as IntradayPromotedRecord;
    const before = existsSync(this.promotedPath) ? readFileSync(this.promotedPath, "utf8") : "";
    const problems = verifyIntradayPromotedText(`${before}${JSON.stringify(rec)}\n`, trials);
    if (problems.length) throw new Error(`${INTRADAY_LEDGER_TAMPERED}:refusing-promote:${problems.join(",")}`);
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.promotedPath, `${JSON.stringify(rec)}\n`, { flag: "a" });
    return rec;
  }
}

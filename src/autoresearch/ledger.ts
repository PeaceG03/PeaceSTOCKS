/**
 * Append-only Log Keeper for the autoresearch loop: `autoresearch-ledger/` (strictly separate from
 * the official `research-ledger/`, which this code never reads or writes).
 *
 * trials.jsonl: one JSON object per line, hash-chained:
 *   hash = sha256(stableJson(line without `hash`)), prevHash = previous line's hash (GENESIS for the first).
 * trials.jsonl.head: {trialSeq, hash} of the tip, rewritten after every append (a truncated tail
 * or a rewritten chain without its head is refused). CI (`src/autoresearch-ledger-check.ts`)
 * additionally requires the base branch's file to be a byte-for-byte prefix of the work tree's.
 * Invariants (verifyTrialsText): trialSeq = 0, 1, 2, ...; cumulativeSearchTrials = trialSeq + 1
 * (monotonic across ALL runs, never reset); status in the EXPLORATORY_* enum (the word PROVEN is
 * refused anywhere); heldOutEvaluated === false; dev window strictly before the holdout;
 * cost >= 10 bps/side; strategyHash = hashStrategySpec(spec) and unique; aggregate-only content.
 *
 * promoted.jsonl (Zone 2, read by src/autoresearch/forward-tracker.ts): hash-chained the same way;
 * each line freezes a Champion: `strategyHash`, its full `spec` (hash must match), the source
 * EXPLORATORY_KEEP trial (`sourceTrialSeq` + `sourceTrialHash`, the trial line's own chain hash),
 * `promotedAt` (ISO timestamp; its UTC date part strictly before `firstScoredSessionDate`), and
 * `firstScoredSessionDate` strictly after the holdout end (true forward days). One line per Champion.
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, resolve, isAbsolute } from "node:path";
import { stableJson } from "../append-only-log";
import { assertAggregateOnly } from "../research-baseline-artifact";
import { HOLDOUT_END, HOLDOUT_START, MIN_COST_BPS_PER_SIDE } from "./constants";
import type { DevMetrics } from "./evaluator";
import { isTrialStatus, type TrialStatus } from "./judge";
import { hashStrategySpec, validateStrategySpec, type StrategySpec } from "./spec";

export const GENESIS_HASH = "0".repeat(64);
export const TRIALS_FILE = "trials.jsonl";
export const PROMOTED_FILE = "promoted.jsonl";
export const AUTORESEARCH_LEDGER_TAMPERED = "AUTORESEARCH_LEDGER_TAMPERED";
export const AUTORESEARCH_AGGREGATE_ONLY = "AUTORESEARCH_AGGREGATE_ONLY";
export const AUTORESEARCH_LEDGER_LOCATION = "AUTORESEARCH_LEDGER_LOCATION";
export const PROMOTED_STATUS = "FORWARD_PAPER_EXPLORATORY";

export interface TrialBody {
  timestamp: string;
  runId: string;
  parentStrategyHash: string | null;
  mutationOp: string;
  strategyHash: string;
  spec: StrategySpec;
  costBpsPerSide: number;
  devWindow: { from: string; to: string };
  devMetrics: DevMetrics;
  objective: number | null;
  championScoreBefore: number | null;
  decision: TrialStatus;
  gateFailures: string[];
  cumulativeSearchTrials: number;
  rawP: number;
  deflatedSharpe: number;
  holmAdjustedP: number;
  heldOutEvaluated: false;
}

export interface TrialRecord extends TrialBody {
  trialSeq: number;
  prevHash: string;
  hash: string;
}

export interface PromotedBody {
  strategyHash: string;
  spec: StrategySpec;
  sourceTrialSeq: number;
  /** The source trial line's own chain `hash` (pins the exact KEEP record, not only its spec). */
  sourceTrialHash: string;
  promotedAt: string;
  firstScoredSessionDate: string;
  status: typeof PROMOTED_STATUS;
  heldOutEvaluated: false;
}

export interface PromotedRecord {
  promotedSeq: number;
  prevHash: string;
  hash: string;
  strategyHash: string;
  spec: StrategySpec;
  sourceTrialSeq: number;
  sourceTrialHash: string;
  promotedAt: string;
  firstScoredSessionDate: string;
  status: typeof PROMOTED_STATUS;
  heldOutEvaluated: false;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
export const recordHash = (rec: Record<string, unknown>): string => {
  const { hash: _drop, ...rest } = rec;
  return sha(stableJson(rest));
};

/** Replace non-finite numbers with null so JSON round-trips (and the hash) are exact. */
export function finiteJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_k, v: unknown) => (typeof v === "number" && !Number.isFinite(v) ? null : v))) as T;
}

/**
 * Aggregate-only guard for autoresearch artifacts and ledger lines: the shared research
 * forbidden-key/text check (no security IDs, tickers, FIGIs, prices, bars, candidates), no
 * `daily` series, no numeric array longer than 64 entries, and never the word PROVEN.
 */
export function assertAutoresearchArtifactAggregateOnly(report: unknown, path = "$"): void {
  assertAggregateOnly(report, path);
  const walk = (v: unknown, p: string): void => {
    if (typeof v === "string") {
      if (/\bPROVEN\b/u.test(v)) throw new Error(`${AUTORESEARCH_AGGREGATE_ONLY}:proven:${p}`);
      return;
    }
    if (Array.isArray(v)) {
      if (v.length > 64) throw new Error(`${AUTORESEARCH_AGGREGATE_ONLY}:long-array:${p}`);
      v.forEach((x, i) => walk(x, `${p}[${i}]`));
      return;
    }
    if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (/^(daily|weights|holdings?List|returns|series)$/iu.test(k)) throw new Error(`${AUTORESEARCH_AGGREGATE_ONLY}:key:${p}.${k}`);
        walk(x, `${p}.${k}`);
      }
    }
  };
  walk(report, path);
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

/** Every problem with a trials.jsonl text (empty array = valid). */
export function verifyTrialsText(text: string): { records: TrialRecord[]; problems: string[] } {
  const problems: string[] = [];
  if (/\bPROVEN\b/u.test(text)) problems.push("trials:forbidden-status-PROVEN");
  const rows = splitLines(text, "trials", problems) as TrialRecord[];
  let prev = GENESIS_HASH;
  const seen = new Set<string>();
  for (const [k, r] of rows.entries()) {
    const at = `trials:line-${k}`;
    if (!r || typeof r !== "object") {
      problems.push(`${at}:not-object`);
      continue;
    }
    if (r.trialSeq !== k) problems.push(`${at}:trialSeq`);
    if (r.prevHash !== prev) problems.push(`${at}:prevHash`);
    if (r.hash !== recordHash(r as unknown as Record<string, unknown>)) problems.push(`${at}:hash`);
    if (r.cumulativeSearchTrials !== k + 1) problems.push(`${at}:cumulativeSearchTrials`);
    if (!isTrialStatus(r.decision)) problems.push(`${at}:decision:${String(r.decision)}`);
    if (r.decision === "EXPLORATORY_REJECT_GATE" && !(Array.isArray(r.gateFailures) && r.gateFailures.length)) problems.push(`${at}:reject-without-gates`);
    if (r.decision !== "EXPLORATORY_REJECT_GATE" && !(Array.isArray(r.gateFailures) && r.gateFailures.length === 0)) problems.push(`${at}:gates-on-non-reject`);
    if (r.heldOutEvaluated !== false) problems.push(`${at}:heldOutEvaluated`);
    if (!(typeof r.costBpsPerSide === "number" && r.costBpsPerSide >= MIN_COST_BPS_PER_SIDE)) problems.push(`${at}:cost-floor`);
    if (!r.devWindow || !(typeof r.devWindow.to === "string" && r.devWindow.to < HOLDOUT_START) || !(typeof r.devWindow.from === "string" && r.devWindow.from < HOLDOUT_START)) problems.push(`${at}:dev-window`);
    try {
      validateStrategySpec(r.spec);
      if (hashStrategySpec(r.spec) !== r.strategyHash) problems.push(`${at}:strategyHash`);
    } catch {
      problems.push(`${at}:spec-invalid`);
    }
    if (seen.has(r.strategyHash)) problems.push(`${at}:duplicate-strategyHash`);
    seen.add(r.strategyHash);
    try {
      assertAutoresearchArtifactAggregateOnly(r, at);
    } catch (e) {
      problems.push(`${at}:aggregate-only:${e instanceof Error ? e.message : "error"}`);
    }
    prev = typeof r.hash === "string" ? r.hash : prev;
  }
  return { records: rows, problems };
}

/** Exact `YYYY-MM-DD` that is a real calendar date (no trailing junk, no 2026-02-30). */
export function isStrictDate(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Exact `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm:ss(.sss)?Z` with a real calendar date and a real time of day. */
export function isStrictTimestamp(v: unknown): v is string {
  if (typeof v !== "string") return false;
  if (isStrictDate(v)) return true;
  const m = /^(\d{4}-\d{2}-\d{2})T([01]\d|2[0-3]):([0-5]\d):([0-5]\d)(\.\d{3})?Z$/u.exec(v);
  return !!m && isStrictDate(m[1]);
}

/**
 * Anti-retroactive / post-holdout problems of ONE promoted entry (empty = ok). Shared by the ledger
 * verifier and the forward tracker (which re-checks every entry before scoring it):
 *  - `promotedAt` is a strict ISO timestamp and its date part is strictly before `firstScoredSessionDate`
 *  - `firstScoredSessionDate` is a strict real date strictly after the sealed holdout end (`> 2026-11-20`)
 *  - `spec` is a valid StrategySpec whose hash equals `strategyHash`
 */
export function promotedEntryProblems(r: Partial<PromotedBody> | undefined): string[] {
  const out: string[] = [];
  if (!r || typeof r !== "object") return ["not-object"];
  if (!isStrictTimestamp(r.promotedAt)) out.push("promotedAt-not-strict-iso");
  if (!isStrictDate(r.firstScoredSessionDate)) out.push("firstScoredSessionDate-not-strict-date");
  if (!isStrictTimestamp(r.promotedAt) || !isStrictDate(r.firstScoredSessionDate)) out.push("dates");
  else {
    const promotedDay = r.promotedAt.slice(0, 10);
    if (!(promotedDay < r.firstScoredSessionDate)) out.push("retroactive:promotedAt>=firstScoredSessionDate");
    if (!(r.firstScoredSessionDate > HOLDOUT_END)) out.push("first-scored-not-after-holdout");
  }
  try {
    if (hashStrategySpec(validateStrategySpec(r.spec)) !== r.strategyHash) out.push("spec-hash-mismatch");
  } catch {
    out.push("spec-invalid");
  }
  return out;
}

/** Every problem with a promoted.jsonl text against the trials it refers to. */
export function verifyPromotedText(text: string, trials: readonly TrialRecord[]): string[] {
  const problems: string[] = [];
  if (/\bPROVEN\b/u.test(text)) problems.push("promoted:forbidden-status-PROVEN");
  const rows = splitLines(text, "promoted", problems) as PromotedRecord[];
  let prev = GENESIS_HASH;
  const promotedHashes = new Set<string>();
  for (const [k, r] of rows.entries()) {
    const at = `promoted:line-${k}`;
    if (!r || typeof r !== "object") {
      problems.push(`${at}:not-object`);
      continue;
    }
    try {
      assertAutoresearchArtifactAggregateOnly(r, at);
    } catch (e) {
      problems.push(`${at}:aggregate-only:${e instanceof Error ? e.message : "error"}`);
    }
    if (promotedHashes.has(r.strategyHash)) problems.push(`${at}:duplicate-promotion`);
    promotedHashes.add(r.strategyHash);
    if (r.promotedSeq !== k) problems.push(`${at}:promotedSeq`);
    if (r.prevHash !== prev) problems.push(`${at}:prevHash`);
    if (r.hash !== recordHash(r as unknown as Record<string, unknown>)) problems.push(`${at}:hash`);
    if (r.status !== PROMOTED_STATUS) problems.push(`${at}:status`);
    if (r.heldOutEvaluated !== false) problems.push(`${at}:heldOutEvaluated`);
    const src = Number.isInteger(r.sourceTrialSeq) ? trials[r.sourceTrialSeq] : undefined;
    if (!src || src.strategyHash !== r.strategyHash || src.decision !== "EXPLORATORY_KEEP") problems.push(`${at}:not-a-kept-trial`);
    else if (src.hash !== r.sourceTrialHash) problems.push(`${at}:sourceTrialHash`);
    for (const p of promotedEntryProblems(r)) problems.push(`${at}:${p}`);
    prev = typeof r.hash === "string" ? r.hash : prev;
  }
  return problems;
}

/** Refuses any ledger directory inside the official research-ledger/. */
export function assertAutoresearchLedgerDir(dir: string, repoRoot?: string): void {
  const abs = resolve(dir);
  if (/(^|[\\/])research-ledger([\\/]|$)/u.test(abs)) throw new Error(`${AUTORESEARCH_LEDGER_LOCATION}:official-research-ledger`);
  if (repoRoot) {
    const rel = relative(resolve(repoRoot, "research-ledger"), abs);
    if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error(`${AUTORESEARCH_LEDGER_LOCATION}:official-research-ledger`);
  }
}

export class AutoresearchLedger {
  readonly trialsPath: string;
  readonly headPath: string;
  constructor(readonly dir: string) {
    assertAutoresearchLedgerDir(dir);
    this.trialsPath = join(dir, TRIALS_FILE);
    this.headPath = `${this.trialsPath}.head`;
  }

  /** Verified records (throws AUTORESEARCH_LEDGER_TAMPERED on any problem). */
  read(): TrialRecord[] {
    const text = existsSync(this.trialsPath) ? readFileSync(this.trialsPath, "utf8") : "";
    const { records, problems } = verifyTrialsText(text);
    const head = existsSync(this.headPath) ? (JSON.parse(readFileSync(this.headPath, "utf8")) as { trialSeq: number; hash: string }) : undefined;
    if (records.length && !head) problems.push("trials:head-missing");
    if (head) {
      const tip = records.at(-1);
      if (!tip || head.trialSeq !== tip.trialSeq || head.hash !== tip.hash) problems.push("trials:head-not-tip");
    }
    if (problems.length) throw new Error(`${AUTORESEARCH_LEDGER_TAMPERED}:${problems.join(",")}`);
    return records;
  }

  append(body: TrialBody): TrialRecord {
    const records = this.read();
    const trialSeq = records.length;
    if (body.cumulativeSearchTrials !== trialSeq + 1) throw new Error(`${AUTORESEARCH_LEDGER_TAMPERED}:cumulativeSearchTrials`);
    if (records.some((r) => r.strategyHash === body.strategyHash)) throw new Error(`${AUTORESEARCH_LEDGER_TAMPERED}:duplicate-strategyHash`);
    const unhashed = finiteJson({ trialSeq, prevHash: records.at(-1)?.hash ?? GENESIS_HASH, ...body });
    const rec = { ...unhashed, hash: recordHash(unhashed as unknown as Record<string, unknown>) } as TrialRecord;
    const { problems } = verifyTrialsText(`${JSON.stringify(rec)}\n`); // shape check of the line itself
    const own = problems.filter((p) => !/trialSeq|prevHash|cumulativeSearchTrials/u.test(p));
    if (own.length) throw new Error(`${AUTORESEARCH_LEDGER_TAMPERED}:refusing-append:${own.join(",")}`);
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.trialsPath, `${JSON.stringify(rec)}\n`, { flag: "a" });
    writeFileSync(`${this.headPath}.tmp`, `${JSON.stringify({ trialSeq, hash: rec.hash })}\n`);
    renameSync(`${this.headPath}.tmp`, this.headPath);
    return rec;
  }

  get promotedPath(): string {
    return join(this.dir, PROMOTED_FILE);
  }

  /** Verified promoted records (throws AUTORESEARCH_LEDGER_TAMPERED on any problem). */
  readPromoted(trials: readonly TrialRecord[] = this.read()): PromotedRecord[] {
    const text = existsSync(this.promotedPath) ? readFileSync(this.promotedPath, "utf8") : "";
    const problems = verifyPromotedText(text, trials);
    if (problems.length) throw new Error(`${AUTORESEARCH_LEDGER_TAMPERED}:${problems.join(",")}`);
    return text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as PromotedRecord);
  }

  /**
   * Freeze an EXPLORATORY_KEEP trial as a Zone 2 Champion. `promotedAt` is stamped from the clock
   * (never caller-supplied), so `firstScoredSessionDate` must be a future day (> today, UTC) and
   * after the holdout. The line only counts once it is committed and merged before that day (the
   * forward CLI's --require-committed check reads the commit date of every line).
   */
  promote(input: { sourceTrialSeq: number; firstScoredSessionDate: string; now?: () => string }): PromotedRecord {
    const trials = this.read();
    const existing = this.readPromoted(trials);
    const src = trials[input.sourceTrialSeq];
    if (!src || src.decision !== "EXPLORATORY_KEEP") throw new Error(`${AUTORESEARCH_LEDGER_TAMPERED}:promote:not-a-kept-trial`);
    const promotedAt = (input.now ?? (() => new Date().toISOString()))();
    const body: PromotedBody = {
      strategyHash: src.strategyHash,
      spec: src.spec,
      sourceTrialSeq: src.trialSeq,
      sourceTrialHash: src.hash,
      promotedAt,
      firstScoredSessionDate: input.firstScoredSessionDate,
      status: PROMOTED_STATUS,
      heldOutEvaluated: false,
    };
    const unhashed = finiteJson({ promotedSeq: existing.length, prevHash: existing.at(-1)?.hash ?? GENESIS_HASH, ...body });
    const rec = { ...unhashed, hash: recordHash(unhashed as unknown as Record<string, unknown>) } as PromotedRecord;
    const before = existsSync(this.promotedPath) ? readFileSync(this.promotedPath, "utf8") : "";
    const problems = verifyPromotedText(`${before}${JSON.stringify(rec)}\n`, trials);
    if (problems.length) throw new Error(`${AUTORESEARCH_LEDGER_TAMPERED}:refusing-promote:${problems.join(",")}`);
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.promotedPath, `${JSON.stringify(rec)}\n`, { flag: "a" });
    return rec;
  }
}

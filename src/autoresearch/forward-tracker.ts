/**
 * Zone 2 prospective forward paper-tracker.
 *
 * Scores FROZEN Champions from `autoresearch-ledger/promoted.jsonl` on genuinely unseen days only.
 * Every rule fails closed (throws) rather than skipping:
 *
 * Anti-retroactive (Auditor rule 4), re-checked here for every entry before it is scored:
 *  - `promotedAt` (UTC ISO timestamp) date part < `firstScoredSessionDate` (strict ISO date order), and
 *    with `committedDays` (git commit day of each promoted line, see src/autoresearch-forward-cli.ts
 *    --require-committed) the line's commit day < `firstScoredSessionDate` as well.
 *  - `firstScoredSessionDate > 2026-11-20` (strictly after the sealed holdout 2026-08-27..2026-11-20).
 *  - Only sessions with `sessionDate >= firstScoredSessionDate` are scored; every session, entry, and
 *    exit must also be `> 2026-11-20` (`assertForwardDate`), so no holdout day is ever scored.
 *    Features are the dev-cache PIT features (bars <= sessionDate). The Champion starts flat on its
 *    first scored session (no state carried in from earlier days).
 *
 * Accounting (same engine as Zone 1: `decideWeights` + `simulateRange`):
 *  - full weight-change turnover cost `sum_i |w_{i,t} - w_{i,t-1}| * bps / 10^4`, `bps >= 10`
 *    (`assertEngineCost`, MIN_COST_BPS_PER_SIDE); the first scored day buys everything and the last
 *    scored day also charges the full exit (conservative mark-to-liquidation).
 *  - cash earns 0%; a missing outcome contributes 0 with NO ex-post renormalization of survivors.
 *  - `w_i >= 0`, `w_i <= maxSingleWeight <= 0.20`, `sum w_i <= 1` asserted for every scored session.
 *  - 5d/10d cadences use the same honest weight drift as Zone 1 (PR #152 B1): between rebalances the
 *    held weights drift by realized returns, and rebalance-day turnover is |w_target - w_drifted|.
 *  - The spec validator (`topK * maxSingleWeight >= 1`) and the Judge's `meanInvestedWeight >= 0.80`
 *    gate (PR #152 M1) apply: a Champion that hides in cash cannot be a CANDIDATE.
 *
 * Multiple testing: `m_promoted` = number of Champions in promoted.jsonl (every one ever frozen
 * counts, never reset); `holmAdjustedP = min(1, rawP * m_promoted)` with
 * `rawP = max(p vs equal-weight universe, p vs SPY)` (one-sided t, uncorrected).
 *
 * Statuses: FORWARD_TRACKING_INSUFFICIENT_DAYS | FORWARD_TRACKING_FAIL | FORWARD_TRACKING_CANDIDATE.
 * A CANDIDATE is still only a paper result; real money requires Auditor sign-off and Peace's direct yes.
 * Reports are aggregate-only (`assertAutoresearchArtifactAggregateOnly`).
 */
import type { DailyResult } from "../research-costs";
import type { DevCacheSession } from "../research-dev-cache";
import { seriesMetrics } from "../research-stats";
import { columnarFromForwardSessions, type ColumnarDevData } from "./columnar";
import { assertEngineCost, assertForwardDate, HOLDOUT_END, HOLDOUT_START } from "./constants";
import { decideWeights, simulateRange, type Decisions } from "./evaluator";
import { GATE_MAX_DRAWDOWN, GATE_MAX_DRAWDOWN_VS_SPY, GATE_MIN_ACTIVE_FRACTION, GATE_MIN_MEAN_HOLDINGS, GATE_MIN_MEAN_INVESTED_WEIGHT, MEAN_INVESTED_WEIGHT_BELOW_MIN } from "./judge";
import { assertAutoresearchArtifactAggregateOnly, AutoresearchLedger, promotedEntryProblems, type PromotedRecord } from "./ledger";
import { MAX_SINGLE_WEIGHT_CAP, validateStrategySpec } from "./spec";
import { holmAdjustedForTrial } from "./stats";

export const FORWARD_STATUSES = ["FORWARD_TRACKING_INSUFFICIENT_DAYS", "FORWARD_TRACKING_FAIL", "FORWARD_TRACKING_CANDIDATE"] as const;
export type ForwardStatus = (typeof FORWARD_STATUSES)[number];
export const isForwardStatus = (v: unknown): v is ForwardStatus => (FORWARD_STATUSES as readonly unknown[]).includes(v);
export const NO_PROMOTED_CHAMPIONS = "NO_PROMOTED_CHAMPIONS";
export const FORWARD_TRACKED = "FORWARD_TRACKED";
/** Minimum scored forward sessions before a pass/fail verdict (one walk-forward test window). */
export const FORWARD_MIN_SESSIONS = 63;
export const FORWARD_ALPHA = 0.05;
export const AUTORESEARCH_FORWARD_RETROACTIVE = "AUTORESEARCH_FORWARD_RETROACTIVE";
export const AUTORESEARCH_FORWARD_WEIGHTS = "AUTORESEARCH_FORWARD_WEIGHTS";

export interface ForwardChampion {
  promotedSeq: number;
  strategyHash: string;
  spec: PromotedRecord["spec"];
  promotedAt: string;
  firstScoredSessionDate: string;
  sourceTrialSeq: number;
  sourceTrialHash: string;
  /** UTC day the promoted line was first committed (git), when the caller checked it. */
  committedDay?: string;
}

/**
 * Fail-closed anti-retroactive + post-holdout check for one Champion (throws
 * AUTORESEARCH_FORWARD_RETROACTIVE:<reasons>). Explicit comparisons are repeated here (not only in
 * the shared ledger verifier) so neither check can be removed without the tracker refusing.
 */
export function assertForwardChampion(c: ForwardChampion): void {
  const problems = promotedEntryProblems(c);
  if (typeof c.promotedAt === "string" && typeof c.firstScoredSessionDate === "string") {
    if (!(c.promotedAt.slice(0, 10) < c.firstScoredSessionDate)) problems.push("promotedAt>=firstScoredSessionDate");
    if (!(c.firstScoredSessionDate > HOLDOUT_END)) problems.push(`firstScoredSessionDate<=${HOLDOUT_END}`);
  }
  if (c.committedDay !== undefined && !(typeof c.committedDay === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(c.committedDay) && c.committedDay < c.firstScoredSessionDate)) {
    problems.push("committed-on-or-after-firstScoredSessionDate");
  }
  if (problems.length) throw new Error(`${AUTORESEARCH_FORWARD_RETROACTIVE}:${[...new Set(problems)].join(",")}`);
}

export function championsFromPromoted(records: readonly PromotedRecord[], committedDays?: readonly (string | null)[]): ForwardChampion[] {
  if (committedDays && committedDays.length !== records.length) throw new Error(`${AUTORESEARCH_FORWARD_RETROACTIVE}:commit-days-length`);
  return records.map((r, k) => {
    const committed = committedDays?.[k];
    if (committedDays && !committed) throw new Error(`${AUTORESEARCH_FORWARD_RETROACTIVE}:line-${k}:not-committed`);
    return {
      promotedSeq: r.promotedSeq,
      strategyHash: r.strategyHash,
      spec: r.spec,
      promotedAt: r.promotedAt,
      firstScoredSessionDate: r.firstScoredSessionDate,
      sourceTrialSeq: r.sourceTrialSeq,
      sourceTrialHash: r.sourceTrialHash,
      ...(committed ? { committedDay: committed } : {}),
    };
  });
}

/** Verified Champions from a ledger directory (trials + promoted chains both verified). */
export function loadForwardChampions(ledgerDir: string, committedDays?: readonly (string | null)[]): ForwardChampion[] {
  const ledger = new AutoresearchLedger(ledgerDir);
  const champions = championsFromPromoted(ledger.readPromoted(), committedDays);
  for (const c of champions) assertForwardChampion(c);
  return champions;
}

export interface ForwardChampionReport {
  promotedSeq: number;
  strategyHash: string;
  promotedAt: string;
  firstScoredSessionDate: string;
  status: ForwardStatus;
  failures: string[];
  sessionsScored: number;
  scoredFrom: string | null;
  scoredTo: string | null;
  meanNet: number;
  meanGross: number;
  meanCost: number;
  meanTurnover: number;
  excessSpyMean: number;
  excessUniverseMean: number;
  excessSpyT: number;
  excessUniverseT: number;
  rawP: number;
  mPromoted: number;
  holmAdjustedP: number;
  sharpeNet: number;
  maxDrawdownNet: number;
  maxDrawdownSpy: number | null;
  activeSessionFraction: number;
  meanHoldingsOnActiveDays: number;
  meanInvestedWeight: number;
  maxSessionExposure: number;
  maxSessionSingleWeight: number;
  heldOutEvaluated: false;
}

/**
 * In-memory forward simulation of one Champion (decisions + daily series). Never written to any
 * artifact; `scoreForwardChampion` reduces it to aggregates. Applies every Zone 2 guard.
 */
export function simulateForwardChampion(
  sessions: readonly DevCacheSession[],
  champion: ForwardChampion,
  costBpsPerSide: number,
): { scored: DevCacheSession[]; data?: ColumnarDevData; decisions?: Decisions; daily: Array<DailyResult & { invested: number }>; maxSessionExposure: number; maxSessionSingleWeight: number } {
  const bps = assertEngineCost(costBpsPerSide);
  assertForwardChampion(champion);
  const spec = validateStrategySpec(champion.spec);
  const first = champion.firstScoredSessionDate;
  assertForwardDate(first, "first-scored");
  const scored = sessions.filter((s) => s.sessionDate >= first);
  for (const s of scored) {
    assertForwardDate(s.sessionDate, "scored-session");
    assertForwardDate(s.entryDate, "scored-entry");
    assertForwardDate(s.exitDate, "scored-exit");
  }
  if (!scored.length) return { scored, daily: [], maxSessionExposure: 0, maxSessionSingleWeight: 0 };
  const data = columnarFromForwardSessions(scored);
  const decisions = decideWeights(data, spec);
  let maxSessionExposure = 0;
  let maxSessionSingleWeight = 0;
  for (let t = 0; t < data.sessionCount; t += 1) {
    let exposure = 0;
    for (let k = decisions.heldOffsets[t]!; k < decisions.heldOffsets[t + 1]!; k += 1) {
      const w = decisions.heldW[k]!;
      if (!(Number.isFinite(w) && w >= 0 && w <= spec.weighting.maxSingleWeight + 1e-12 && w <= MAX_SINGLE_WEIGHT_CAP + 1e-12)) throw new Error(`${AUTORESEARCH_FORWARD_WEIGHTS}:single`);
      exposure += w;
      maxSessionSingleWeight = Math.max(maxSessionSingleWeight, w);
    }
    if (!(exposure <= 1 + 1e-12)) throw new Error(`${AUTORESEARCH_FORWARD_WEIGHTS}:exposure`);
    maxSessionExposure = Math.max(maxSessionExposure, exposure);
  }
  const daily = simulateRange(data, decisions, { start: 0, end: data.sessionCount - 1 }, bps);
  return { scored, data, decisions, daily, maxSessionExposure, maxSessionSingleWeight };
}

/** Score one frozen Champion on forward sessions only. */
export function scoreForwardChampion(
  sessions: readonly DevCacheSession[],
  champion: ForwardChampion,
  options: { costBpsPerSide: number; mPromoted: number },
): ForwardChampionReport {
  const bps = assertEngineCost(options.costBpsPerSide);
  assertForwardChampion(champion);
  if (!(Number.isInteger(options.mPromoted) && options.mPromoted >= 1)) throw new Error("AUTORESEARCH_FORWARD_M_PROMOTED");
  const first = champion.firstScoredSessionDate;
  const base = {
    promotedSeq: champion.promotedSeq,
    strategyHash: champion.strategyHash,
    promotedAt: champion.promotedAt,
    firstScoredSessionDate: first,
    mPromoted: options.mPromoted,
    heldOutEvaluated: false as const,
  };
  const { data, daily, maxSessionExposure, maxSessionSingleWeight } = simulateForwardChampion(sessions, champion, bps);
  if (!data || !daily.length) {
    return {
      ...base, status: "FORWARD_TRACKING_INSUFFICIENT_DAYS", failures: [], sessionsScored: 0, scoredFrom: null, scoredTo: null,
      meanNet: 0, meanGross: 0, meanCost: 0, meanTurnover: 0, excessSpyMean: 0, excessUniverseMean: 0, excessSpyT: 0, excessUniverseT: 0,
      rawP: 1, holmAdjustedP: 1, sharpeNet: 0, maxDrawdownNet: 0, maxDrawdownSpy: null, activeSessionFraction: 0,
      meanHoldingsOnActiveDays: 0, meanInvestedWeight: 0, maxSessionExposure: 0, maxSessionSingleWeight: 0,
    };
  }
  const m = seriesMetrics(daily);
  const active = daily.filter((d) => d.holdings >= 1);
  const activeSessionFraction = active.length / daily.length;
  const meanHoldingsOnActiveDays = active.length ? active.reduce((s, d) => s + d.holdings, 0) / active.length : 0;
  const rawP = Math.max(m.excessUniverse.p, m.excessSpy.p);
  const holmAdjustedP = holmAdjustedForTrial(rawP, options.mPromoted);
  const failures: string[] = [];
  if (!(m.excessSpy.mean > 0)) failures.push("excess-vs-spy-not-positive");
  if (!(m.excessUniverse.mean > 0)) failures.push("excess-vs-universe-not-positive");
  if (!(holmAdjustedP < FORWARD_ALPHA)) failures.push("holm-adjusted-p-not-below-0.05");
  if (!(m.maxDrawdownNet <= GATE_MAX_DRAWDOWN)) failures.push("max-drawdown-above-15pct");
  if (m.maxDrawdownSpy === null || !Number.isFinite(m.maxDrawdownSpy)) failures.push("spy-drawdown-missing");
  else if (!(m.maxDrawdownNet <= GATE_MAX_DRAWDOWN_VS_SPY * m.maxDrawdownSpy)) failures.push("max-drawdown-above-1.25x-spy");
  if (!(activeSessionFraction >= GATE_MIN_ACTIVE_FRACTION)) failures.push("active-sessions-below-80pct");
  if (!(meanHoldingsOnActiveDays >= GATE_MIN_MEAN_HOLDINGS)) failures.push("mean-holdings-below-10");
  const meanInvestedWeight = daily.reduce((s, d) => s + d.invested, 0) / daily.length;
  if (!(meanInvestedWeight >= GATE_MIN_MEAN_INVESTED_WEIGHT)) failures.push(MEAN_INVESTED_WEIGHT_BELOW_MIN);
  const status: ForwardStatus =
    daily.length < FORWARD_MIN_SESSIONS ? "FORWARD_TRACKING_INSUFFICIENT_DAYS" : failures.length ? "FORWARD_TRACKING_FAIL" : "FORWARD_TRACKING_CANDIDATE";
  return {
    ...base,
    status,
    failures: status === "FORWARD_TRACKING_INSUFFICIENT_DAYS" ? [] : failures,
    sessionsScored: daily.length,
    scoredFrom: data.dates[0]!,
    scoredTo: data.dates.at(-1)!,
    meanNet: m.meanNet,
    meanGross: m.meanGross,
    meanCost: m.meanCost,
    meanTurnover: m.meanTurnover,
    excessSpyMean: m.excessSpy.mean,
    excessUniverseMean: m.excessUniverse.mean,
    excessSpyT: m.excessSpy.t,
    excessUniverseT: m.excessUniverse.t,
    rawP,
    holmAdjustedP,
    sharpeNet: m.sharpeNet,
    maxDrawdownNet: m.maxDrawdownNet,
    maxDrawdownSpy: m.maxDrawdownSpy,
    activeSessionFraction,
    meanHoldingsOnActiveDays,
    meanInvestedWeight,
    maxSessionExposure,
    maxSessionSingleWeight,
  };
}

export interface ForwardReport {
  kind: "autoresearch-forward-report";
  zone: "ZONE_2_PROSPECTIVE_FORWARD_PAPER";
  status: typeof NO_PROMOTED_CHAMPIONS | typeof FORWARD_TRACKED;
  promotedCount: number;
  mPromoted: number;
  costBpsPerSide: number;
  minSessionsForVerdict: number;
  alpha: number;
  forwardWindow: { from: string | null; to: string | null; sessions: number };
  heldOut: { from: string; to: string };
  heldOutEvaluated: false;
  statusCounts: Record<ForwardStatus, number>;
  champions: ForwardChampionReport[];
  note: string;
}

const NOTE =
  "Zone 2 prospective paper tracking of frozen Champions on days after the sealed holdout. Aggregate only. A FORWARD_TRACKING_CANDIDATE is a paper result, not a trading signal; real money requires Auditor sign-off and Peace's direct yes.";

/** Full aggregate-only forward report (0 Champions => status NO_PROMOTED_CHAMPIONS, no data needed). */
export function forwardTrackingReport(input: { champions: readonly ForwardChampion[]; sessions?: readonly DevCacheSession[]; costBpsPerSide: number }): ForwardReport {
  const bps = assertEngineCost(input.costBpsPerSide);
  const mPromoted = input.champions.length;
  const statusCounts = Object.fromEntries(FORWARD_STATUSES.map((s) => [s, 0])) as Record<ForwardStatus, number>;
  const sessions = input.sessions ?? [];
  for (const s of sessions) assertForwardDate(s.sessionDate, "forward-window");
  if (mPromoted > 0 && !input.sessions) throw new Error("AUTORESEARCH_FORWARD_DATA:sessions-required");
  const champions = input.champions.map((c) => scoreForwardChampion(sessions, c, { costBpsPerSide: bps, mPromoted }));
  for (const c of champions) {
    if (!isForwardStatus(c.status)) throw new Error("AUTORESEARCH_FORWARD_STATUS");
    statusCounts[c.status] += 1;
  }
  const report: ForwardReport = {
    kind: "autoresearch-forward-report",
    zone: "ZONE_2_PROSPECTIVE_FORWARD_PAPER",
    status: mPromoted === 0 ? NO_PROMOTED_CHAMPIONS : FORWARD_TRACKED,
    promotedCount: mPromoted,
    mPromoted,
    costBpsPerSide: bps,
    minSessionsForVerdict: FORWARD_MIN_SESSIONS,
    alpha: FORWARD_ALPHA,
    forwardWindow: { from: sessions[0]?.sessionDate ?? null, to: sessions.at(-1)?.sessionDate ?? null, sessions: sessions.length },
    heldOut: { from: HOLDOUT_START, to: HOLDOUT_END },
    heldOutEvaluated: false,
    statusCounts,
    champions,
    note: NOTE,
  };
  assertForwardReport(report);
  return report;
}

/** Aggregate-only + sealed-holdout + status-enum check for a forward report (artifact gate). */
export function assertForwardReport(report: ForwardReport): void {
  assertAutoresearchArtifactAggregateOnly(report);
  if (report.heldOutEvaluated !== false) throw new Error("AUTORESEARCH_FORWARD_REPORT:heldOutEvaluated");
  if (report.status !== NO_PROMOTED_CHAMPIONS && report.status !== FORWARD_TRACKED) throw new Error("AUTORESEARCH_FORWARD_REPORT:status");
  if (report.promotedCount === 0 && report.status !== NO_PROMOTED_CHAMPIONS) throw new Error("AUTORESEARCH_FORWARD_REPORT:status");
  if (report.forwardWindow.from !== null) assertForwardDate(report.forwardWindow.from, "report-window");
  for (const c of report.champions) {
    if (!isForwardStatus(c.status)) throw new Error("AUTORESEARCH_FORWARD_REPORT:champion-status");
    if (c.heldOutEvaluated !== false) throw new Error("AUTORESEARCH_FORWARD_REPORT:champion-heldOutEvaluated");
    if (c.scoredFrom !== null) {
      assertForwardDate(c.scoredFrom, "report-scored-from");
      if (c.scoredFrom < c.firstScoredSessionDate) throw new Error(`${AUTORESEARCH_FORWARD_RETROACTIVE}:report-scored-before-first`);
    }
  }
}

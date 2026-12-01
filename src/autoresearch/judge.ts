/**
 * The Judge: hard gates, then keep vs. revert against the current Champion.
 *
 * Statuses are EXPLORATORY only. Nothing found by in-loop search is ever PROVEN: the same ~300
 * development sessions are re-used by every trial, so a KEEP is a hypothesis for prospective
 * (Zone 2) forward paper-tracking, not evidence of an edge.
 *
 * Hard gates (any failure => EXPLORATORY_REJECT_GATE, with every failure listed):
 *  1. costBpsPerSide >= 10
 *  2. maxDrawdownNet <= 0.15 AND maxDrawdownNet <= 1.25 * maxDrawdownSpy (SPY drawdown required)
 *  3. activeSessionFraction >= 0.80 AND meanHoldingsOnActiveDays >= 10 (cannot hide in cash)
 *  4. heldOutEvaluated === false
 *  5. meanInvestedWeight >= 0.80 (a tight vol target cannot pass the drawdown gate by sitting in cash)
 * Objective (only when every gate passes):
 *   score = min(excessSpySharpe, excessUniverseSharpe) + 0.01 * foldsPositive
 * (annualized Sharpe of the pooled daily net-minus-benchmark series; fold count as tie-breaker).
 * KEEP iff score >= championScore + 0.02 (no champion yet: championScore = -Infinity), else REVERT.
 */
import { MIN_COST_BPS_PER_SIDE } from "./constants";
import type { DevMetrics } from "./evaluator";
import { deflatedSharpeRatio, holmAdjustedForTrial } from "./stats";

export const TRIAL_STATUSES = ["EXPLORATORY_KEEP", "EXPLORATORY_REVERT", "EXPLORATORY_REJECT_GATE"] as const;
export type TrialStatus = (typeof TRIAL_STATUSES)[number];
export const isTrialStatus = (v: unknown): v is TrialStatus => (TRIAL_STATUSES as readonly unknown[]).includes(v);

export const GATE_MAX_DRAWDOWN = 0.15;
export const GATE_MAX_DRAWDOWN_VS_SPY = 1.25;
export const GATE_MIN_ACTIVE_FRACTION = 0.8;
export const GATE_MIN_MEAN_HOLDINGS = 10;
export const GATE_MIN_MEAN_INVESTED_WEIGHT = 0.8;
export const MEAN_INVESTED_WEIGHT_BELOW_MIN = "MEAN_INVESTED_WEIGHT_BELOW_MIN";
export const MIN_IMPROVEMENT_EPSILON = 0.02;
export const FOLD_TIEBREAK_WEIGHT = 0.01;

export interface JudgeInput {
  metrics: DevMetrics;
  costBpsPerSide: number;
  heldOutEvaluated: boolean;
  championScore: number | null;
  cumulativeSearchTrials: number;
}

export interface JudgeResult {
  decision: TrialStatus;
  gateFailures: string[];
  objective: number | null;
  deflatedSharpe: number;
  holmAdjustedP: number;
}

export function searchObjective(m: DevMetrics): number {
  return Math.min(m.excessSpySharpe, m.excessUniverseSharpe) + FOLD_TIEBREAK_WEIGHT * m.foldsPositive;
}

export function gateFailures(input: Pick<JudgeInput, "metrics" | "costBpsPerSide" | "heldOutEvaluated">): string[] {
  const m = input.metrics;
  const out: string[] = [];
  if (!(Number.isFinite(input.costBpsPerSide) && input.costBpsPerSide >= MIN_COST_BPS_PER_SIDE)) out.push("cost-below-10bps");
  if (!(m.maxDrawdownNet <= GATE_MAX_DRAWDOWN)) out.push("max-drawdown-above-15pct");
  if (m.maxDrawdownSpy === null || !Number.isFinite(m.maxDrawdownSpy)) out.push("spy-drawdown-missing");
  else if (!(m.maxDrawdownNet <= GATE_MAX_DRAWDOWN_VS_SPY * m.maxDrawdownSpy)) out.push("max-drawdown-above-1.25x-spy");
  if (!(m.activeSessionFraction >= GATE_MIN_ACTIVE_FRACTION)) out.push("active-sessions-below-80pct");
  if (!(m.meanHoldingsOnActiveDays >= GATE_MIN_MEAN_HOLDINGS)) out.push("mean-holdings-below-10");
  if (!(m.meanInvestedWeight >= GATE_MIN_MEAN_INVESTED_WEIGHT)) out.push(MEAN_INVESTED_WEIGHT_BELOW_MIN);
  if (input.heldOutEvaluated !== false) out.push("held-out-evaluated");
  if (!Number.isFinite(searchObjective(m))) out.push("objective-not-finite");
  return out;
}

export function judgeTrial(input: JudgeInput): JudgeResult {
  const m = input.metrics;
  const deflatedSharpe = deflatedSharpeRatio({
    sharpePerSession: m.excessSpySharpePerSession,
    sessions: m.excessSpySessions,
    skew: m.excessSpySkew,
    kurtosis: m.excessSpyKurtosis,
    trials: input.cumulativeSearchTrials,
  });
  const holmAdjustedP = holmAdjustedForTrial(m.rawP, input.cumulativeSearchTrials);
  const failures = gateFailures(input);
  if (failures.length) return { decision: "EXPLORATORY_REJECT_GATE", gateFailures: failures, objective: null, deflatedSharpe, holmAdjustedP };
  const objective = searchObjective(m);
  const champion = input.championScore ?? Number.NEGATIVE_INFINITY;
  const decision: TrialStatus = objective >= champion + MIN_IMPROVEMENT_EPSILON ? "EXPLORATORY_KEEP" : "EXPLORATORY_REVERT";
  return { decision, gateFailures: [], objective, deflatedSharpe, holmAdjustedP };
}

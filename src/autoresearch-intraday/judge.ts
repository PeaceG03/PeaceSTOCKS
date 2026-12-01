/**
 * Automated Judge for the intraday track. Hard gates (any failure => EXPLORATORY_REJECT_GATE):
 *  - engine floors: costBpsPerSide >= 10, executionDelayBars >= 3, untradedClosePenaltyBps >= 50
 *  - meanInvestedWeight >= 0.80 on active trade bars (no hiding in cash)
 *  - activeSessionFraction >= 0.80 (sessions with at least one entry)
 *  - totalTrades >= 100
 *  - untradedCloseExitRate <= 0.05
 *  - maxDrawdownNet <= 0.15 and <= 1.25 x the EW-500 intraday benchmark's max drawdown
 *  - heldOutEvaluated === false, delistedCoverage "MISSING" and survivorshipDisclosure true stamped
 * Otherwise objective = excessEwSharpe (annualized Sharpe of net - EW-500 per session) + 0.01 x foldsPositive;
 * KEEP iff objective >= championScore + 0.02, else REVERT. Statuses are EXPLORATORY_* only (never PROVEN).
 */
import { deflatedSharpeRatio, holmAdjustedForTrial } from "../autoresearch/stats";
import { DELISTED_COVERAGE, MIN_COST_BPS_PER_SIDE, MIN_EXECUTION_DELAY_BARS, MIN_UNTRADED_CLOSE_PENALTY_BPS, type IntradayEvalConfig } from "./constants";
import type { IntradayMetrics } from "./evaluator";

export const TRIAL_STATUSES = ["EXPLORATORY_KEEP", "EXPLORATORY_REVERT", "EXPLORATORY_REJECT_GATE"] as const;
export type TrialStatus = (typeof TRIAL_STATUSES)[number];
export const isTrialStatus = (v: unknown): v is TrialStatus => (TRIAL_STATUSES as readonly unknown[]).includes(v);

export const GATE_MAX_DRAWDOWN = 0.15;
export const GATE_MAX_DRAWDOWN_VS_BENCHMARK = 1.25;
export const GATE_MIN_ACTIVE_FRACTION = 0.8;
export const GATE_MIN_MEAN_INVESTED_WEIGHT = 0.8;
export const GATE_MIN_TOTAL_TRADES = 100;
export const GATE_MAX_UNTRADED_CLOSE_EXIT_RATE = 0.05;
export const MIN_IMPROVEMENT_EPSILON = 0.02;
export const FOLD_TIEBREAK_WEIGHT = 0.01;
export const MEAN_INVESTED_WEIGHT_BELOW_MIN = "MEAN_INVESTED_WEIGHT_BELOW_MIN";
export const UNTRADED_CLOSE_EXIT_RATE_ABOVE_MAX = "UNTRADED_CLOSE_EXIT_RATE_ABOVE_MAX";

export interface IntradayJudgeInput {
  metrics: IntradayMetrics;
  evalConfig: IntradayEvalConfig;
  heldOutEvaluated: boolean;
  delistedCoverage: string;
  survivorshipDisclosure: boolean;
  championScore: number | null;
  cumulativeSearchTrials: number;
}

export interface IntradayJudgeResult {
  decision: TrialStatus;
  gateFailures: string[];
  objective: number | null;
  deflatedSharpe: number;
  holmAdjustedP: number;
}

export function intradayObjective(m: IntradayMetrics): number {
  return m.excessEwSharpe + FOLD_TIEBREAK_WEIGHT * m.foldsPositive;
}

export function intradayGateFailures(input: Omit<IntradayJudgeInput, "championScore" | "cumulativeSearchTrials">): string[] {
  const m = input.metrics;
  const c = input.evalConfig;
  const out: string[] = [];
  if (!(Number.isFinite(c.costBpsPerSide) && c.costBpsPerSide >= MIN_COST_BPS_PER_SIDE)) out.push("cost-below-10bps");
  if (!(Number.isInteger(c.executionDelayBars) && c.executionDelayBars >= MIN_EXECUTION_DELAY_BARS)) out.push("execution-delay-below-3-bars");
  if (!(Number.isFinite(c.untradedClosePenaltyBps) && c.untradedClosePenaltyBps >= MIN_UNTRADED_CLOSE_PENALTY_BPS)) out.push("untraded-close-penalty-below-50bps");
  if (!(m.meanInvestedWeight >= GATE_MIN_MEAN_INVESTED_WEIGHT)) out.push(MEAN_INVESTED_WEIGHT_BELOW_MIN);
  if (!(m.activeSessionFraction >= GATE_MIN_ACTIVE_FRACTION)) out.push("active-sessions-below-80pct");
  if (!(m.totalTrades >= GATE_MIN_TOTAL_TRADES)) out.push("total-trades-below-100");
  if (!(m.untradedCloseExitRate <= GATE_MAX_UNTRADED_CLOSE_EXIT_RATE)) out.push(UNTRADED_CLOSE_EXIT_RATE_ABOVE_MAX);
  if (!(m.maxDrawdownNet <= GATE_MAX_DRAWDOWN)) out.push("max-drawdown-above-15pct");
  if (!Number.isFinite(m.benchmarkMaxDrawdown)) out.push("benchmark-drawdown-missing");
  else if (!(m.maxDrawdownNet <= GATE_MAX_DRAWDOWN_VS_BENCHMARK * m.benchmarkMaxDrawdown)) out.push("max-drawdown-above-1.25x-benchmark");
  if (input.heldOutEvaluated !== false) out.push("held-out-evaluated");
  if (input.delistedCoverage !== DELISTED_COVERAGE) out.push("delisted-coverage-stamp");
  if (input.survivorshipDisclosure !== true) out.push("survivorship-disclosure-stamp");
  if (!Number.isFinite(intradayObjective(m))) out.push("objective-not-finite");
  return out;
}

export function judgeIntradayTrial(input: IntradayJudgeInput): IntradayJudgeResult {
  const m = input.metrics;
  const deflatedSharpe = deflatedSharpeRatio({
    sharpePerSession: m.excessEwSharpePerSession,
    sessions: m.excessEwSessions,
    skew: m.excessEwSkew,
    kurtosis: m.excessEwKurtosis,
    trials: input.cumulativeSearchTrials,
  });
  const holmAdjustedP = holmAdjustedForTrial(m.rawP, input.cumulativeSearchTrials);
  const failures = intradayGateFailures(input);
  if (failures.length) return { decision: "EXPLORATORY_REJECT_GATE", gateFailures: failures, objective: null, deflatedSharpe, holmAdjustedP };
  const objective = intradayObjective(m);
  const champion = input.championScore ?? Number.NEGATIVE_INFINITY;
  return { decision: objective >= champion + MIN_IMPROVEMENT_EPSILON ? "EXPLORATORY_KEEP" : "EXPLORATORY_REVERT", gateFailures: [], objective, deflatedSharpe, holmAdjustedP };
}

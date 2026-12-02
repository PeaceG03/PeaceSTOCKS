/**
 * Automated Judge for the crypto track. Hard gates (any failure => EXPLORATORY_REJECT_GATE):
 *  - engine floors: costBpsPerSide >= 35, executionDelayBars >= 1 (>= 2 below 1h bars), untradedEndPenaltyBps >= 50
 *  - maxDrawdown <= 0.35, and <= 1.0 x the BTC-USD buy-and-hold max drawdown when that is > 0
 *  - totalTrades >= 20; activeBarFraction >= 0.15 and meanInvestedWeight >= 0.25 (no hiding in cash)
 *  - foldsPositive >= 3 of 5 (mean daily excess vs BTC buy-and-hold > 0 per fold)
 *  - deflatedSharpe >= 0.5 and holmAdjustedP <= 0.5 over the cumulative trial count (never reset)
 *  - heldOutEvaluated === false, delistedCoverage "MISSING", survivorshipDisclosure true
 * Otherwise objective = excessBtcSharpe (annualized, daily net - BTC buy-and-hold) + 0.01 x foldsPositive;
 * KEEP iff objective >= championScore + 0.02, else REVERT. Statuses are EXPLORATORY_* only: never PROVEN.
 */
import { deflatedSharpeRatio, holmAdjustedForTrial } from "../autoresearch/stats";
import { DELISTED_COVERAGE, MIN_COST_BPS_PER_SIDE, MIN_UNTRADED_END_PENALTY_BPS, minDelayFor, type CryptoEvalConfig } from "./config";
import type { CryptoMetrics } from "./simulator";

export const TRIAL_STATUSES = ["EXPLORATORY_KEEP", "EXPLORATORY_REVERT", "EXPLORATORY_REJECT_GATE"] as const;
export type TrialStatus = (typeof TRIAL_STATUSES)[number];
export const isTrialStatus = (v: unknown): v is TrialStatus => (TRIAL_STATUSES as readonly unknown[]).includes(v);

export const GATE_MAX_DRAWDOWN = 0.35;
export const GATE_MAX_DRAWDOWN_VS_BTC = 1.0;
export const GATE_MIN_TOTAL_TRADES = 20;
export const GATE_MIN_ACTIVE_BAR_FRACTION = 0.15;
export const GATE_MIN_MEAN_INVESTED_WEIGHT = 0.25;
export const GATE_MIN_FOLDS_POSITIVE = 3;
export const GATE_MIN_DEFLATED_SHARPE = 0.5;
export const GATE_MAX_HOLM_P = 0.5;
export const MIN_IMPROVEMENT_EPSILON = 0.02;
export const FOLD_TIEBREAK_WEIGHT = 0.01;

export interface CryptoJudgeInput {
  metrics: CryptoMetrics;
  evalConfig: CryptoEvalConfig;
  heldOutEvaluated: boolean;
  delistedCoverage: string;
  survivorshipDisclosure: boolean;
  championScore: number | null;
  cumulativeSearchTrials: number;
}

export interface CryptoJudgeResult {
  decision: TrialStatus;
  gateFailures: string[];
  objective: number | null;
  deflatedSharpe: number;
  holmAdjustedP: number;
}

export const cryptoObjective = (m: CryptoMetrics): number => m.excessBtcSharpe + FOLD_TIEBREAK_WEIGHT * m.foldsPositive;

export function cryptoGateFailures(input: Omit<CryptoJudgeInput, "championScore">, stats: { deflatedSharpe: number; holmAdjustedP: number }): string[] {
  const m = input.metrics;
  const c = input.evalConfig;
  const out: string[] = [];
  if (!(Number.isFinite(c.costBpsPerSide) && c.costBpsPerSide >= MIN_COST_BPS_PER_SIDE)) out.push("cost-below-35bps");
  if (!(Number.isInteger(c.executionDelayBars) && c.executionDelayBars >= minDelayFor(c.granularity))) out.push("execution-delay-below-floor");
  if (!(Number.isFinite(c.untradedEndPenaltyBps) && c.untradedEndPenaltyBps >= MIN_UNTRADED_END_PENALTY_BPS)) out.push("untraded-end-penalty-below-50bps");
  if (!(m.maxDrawdown <= GATE_MAX_DRAWDOWN)) out.push("max-drawdown-above-35pct");
  if (!Number.isFinite(m.btcBenchmarkMaxDrawdown)) out.push("btc-benchmark-drawdown-missing");
  else if (m.btcBenchmarkMaxDrawdown > 0 && !(m.maxDrawdown <= GATE_MAX_DRAWDOWN_VS_BTC * m.btcBenchmarkMaxDrawdown)) out.push("max-drawdown-above-btc-benchmark");
  if (!(m.totalTrades >= GATE_MIN_TOTAL_TRADES)) out.push("total-trades-below-20");
  if (!(m.activeBarFraction >= GATE_MIN_ACTIVE_BAR_FRACTION)) out.push("active-bar-fraction-below-15pct");
  if (!(m.meanInvestedWeight >= GATE_MIN_MEAN_INVESTED_WEIGHT)) out.push("mean-invested-weight-below-25pct");
  if (!(m.foldsPositive >= GATE_MIN_FOLDS_POSITIVE)) out.push("folds-positive-below-3");
  if (!(stats.deflatedSharpe >= GATE_MIN_DEFLATED_SHARPE)) out.push("deflated-sharpe-below-0.5");
  if (!(stats.holmAdjustedP <= GATE_MAX_HOLM_P)) out.push("holm-adjusted-p-above-0.5");
  if (input.heldOutEvaluated !== false) out.push("held-out-evaluated");
  if (input.delistedCoverage !== DELISTED_COVERAGE) out.push("delisted-coverage-stamp");
  if (input.survivorshipDisclosure !== true) out.push("survivorship-disclosure-stamp");
  if (!Number.isFinite(cryptoObjective(m))) out.push("objective-not-finite");
  return out;
}

export function judgeCryptoTrial(input: CryptoJudgeInput): CryptoJudgeResult {
  const m = input.metrics;
  const deflatedSharpe = deflatedSharpeRatio({
    sharpePerSession: m.excessBtcSharpePerDay,
    sessions: m.days,
    skew: m.excessBtcSkew,
    kurtosis: m.excessBtcKurtosis,
    trials: input.cumulativeSearchTrials,
  });
  const holmAdjustedP = holmAdjustedForTrial(m.rawP, input.cumulativeSearchTrials);
  const failures = cryptoGateFailures(input, { deflatedSharpe, holmAdjustedP });
  if (failures.length) return { decision: "EXPLORATORY_REJECT_GATE", gateFailures: failures, objective: null, deflatedSharpe, holmAdjustedP };
  const objective = cryptoObjective(m);
  const champion = input.championScore ?? Number.NEGATIVE_INFINITY;
  return { decision: objective >= champion + MIN_IMPROVEMENT_EPSILON ? "EXPLORATORY_KEEP" : "EXPLORATORY_REVERT", gateFailures: [], objective, deflatedSharpe, holmAdjustedP };
}

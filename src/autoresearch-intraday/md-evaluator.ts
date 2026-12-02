/**
 * Multi-day evaluator: walk-forward folds with an embargo, mapped onto the UNCHANGED IntradayMetrics /
 * judge (same gates, same objective, same DSR / Holm inputs).
 *
 * Folds: the dev sessions are cut into INTRADAY_FOLDS contiguous segments; each fold starts at the first
 * session whose bar 0 is >= the segment's first global bar + embargoBars, with
 * embargoBars = MD_MAX_LOOKBACK_BARS + executionDelayBars + 2 (>= maxLookback + delay + 2), and ends at the
 * segment's last session. Each fold is simulated independently from cash and is flat at its last bar, so
 * no position, order or stop crosses a fold boundary.
 *
 * Metric mapping: sessions = evaluated (post-embargo) sessions; net / excess are close-to-close session
 * returns (overnight included) vs the EW close-to-close benchmark; activeSessions = sessions whose mean
 * invested weight > 0.05; meanInvestedWeight = mean over bars from each fold's first fill opportunity;
 * totalTrades = entries; untradedCloseExits counts forced exits on untraded bars and universe drops.
 * excessSpy* = null (the cached SPY series is open -> close and would be a mismatched benchmark).
 */
import { normalCdf } from "../autoresearch/stats";
import { assertIntradayColumnar, type IntradayColumnar } from "./columnar";
import { INTRADAY_FOLDS, INTRADAY_ZONE, MAX_BARS, resolveEvalConfig, SESSIONS_PER_YEAR, type IntradayEvalConfig } from "./constants";
import { maxDrawdown, moments, type IntradayMetrics } from "./evaluator";
import { computeMdFeatures, MD_MAX_LOOKBACK_BARS, type MdFeatureSet } from "./md-features";
import { simulateMdWindow, type MdSessionResult } from "./md-simulator";
import { canonicalizeMdSpec, type MdStrategySpec } from "./md-spec";

export const MD_INSUFFICIENT_DEV_DATA = "INTRADAY_MD_INSUFFICIENT_DEV_DATA";
export const MD_MIN_FOLD_SESSIONS = 3;
export const MD_ACTIVE_SESSION_MIN_INVESTED = 0.05;

export interface MdExtraMetrics {
  holding: "multi_day";
  embargoBars: number;
  maxLookbackBars: number;
  rebalances: number;
  skippedRebalances: number;
  riskOffDecisions: number;
  stopExits: number;
  universeDropExits: number;
  overnightCarries: number;
  annualizedTurnover: number;
  foldExcessEwSharpe: number[];
}

export interface MdMetrics extends IntradayMetrics {
  multiDay: MdExtraMetrics;
}

export interface MdEvaluation {
  metrics: MdMetrics;
  /** In-memory only (never written). */
  sessionResults: MdSessionResult[];
}

export const mdEmbargoBars = (executionDelayBars: number): number => MD_MAX_LOOKBACK_BARS + executionDelayBars + 2;

/** Fold windows [fromSession, toSession] after the embargo. Throws when a fold is too short. */
export function mdFolds(f: MdFeatureSet, sessionCount: number, embargoBars: number, folds = INTRADAY_FOLDS): Array<{ fromSession: number; toSession: number }> {
  const size = Math.floor(sessionCount / folds);
  const out: Array<{ fromSession: number; toSession: number }> = [];
  for (let i = 0; i < folds; i += 1) {
    const start = i * size;
    const end = i === folds - 1 ? sessionCount - 1 : (i + 1) * size - 1;
    let from = start;
    while (from <= end && f.sessStart[from]! < f.sessStart[start]! + embargoBars) from += 1;
    if (end - from + 1 < MD_MIN_FOLD_SESSIONS) throw new Error(`${MD_INSUFFICIENT_DEV_DATA}:fold-${i}`);
    out.push({ fromSession: from, toSession: end });
  }
  return out;
}

const annSharpe = (xs: readonly number[]): number => {
  const { mean, sd } = moments(xs);
  return sd > 0 ? (mean / sd) * Math.sqrt(SESSIONS_PER_YEAR) : 0;
};

export function evaluateMdSpec(data: IntradayColumnar, rawSpec: MdStrategySpec, config: Partial<IntradayEvalConfig>, features?: MdFeatureSet): MdEvaluation {
  const cfg = resolveEvalConfig(config);
  assertIntradayColumnar(data);
  if (data.zone !== "dev") throw new Error(`${INTRADAY_ZONE}:evaluate-dev-only`);
  if (data.maxBars !== MAX_BARS) throw new Error("INTRADAY_CACHE_INVALID:maxBars");
  const spec = canonicalizeMdSpec(rawSpec);
  const f = features ?? computeMdFeatures(data);
  const embargoBars = mdEmbargoBars(cfg.executionDelayBars);
  const windows = mdFolds(f, data.sessionCount, embargoBars);
  const results: MdSessionResult[] = [];
  let investedSum = 0;
  let investedBars = 0;
  const extra: MdExtraMetrics = {
    holding: "multi_day",
    embargoBars,
    maxLookbackBars: f.maxLookbackBars,
    rebalances: 0,
    skippedRebalances: 0,
    riskOffDecisions: 0,
    stopExits: 0,
    universeDropExits: 0,
    overnightCarries: 0,
    annualizedTurnover: 0,
    foldExcessEwSharpe: [],
  };
  const perFold: IntradayMetrics["perFold"] = [];
  windows.forEach((w, index) => {
    const tr = simulateMdWindow(data, f, spec, cfg, w.fromSession, w.toSession);
    results.push(...tr.sessions);
    investedSum += tr.investedSum;
    investedBars += tr.investedBars;
    extra.rebalances += tr.rebalances;
    extra.skippedRebalances += tr.skippedRebalances;
    extra.riskOffDecisions += tr.riskOffDecisions;
    extra.overnightCarries += tr.overnightCarries;
    const net = tr.sessions.map((r) => r.net);
    const ex = tr.sessions.map((r) => r.net - r.ew);
    const meanNet = net.reduce((a, v) => a + v, 0) / net.length;
    const meanEx = ex.reduce((a, v) => a + v, 0) / ex.length;
    perFold.push({ index, from: data.dates[w.fromSession]!, to: data.dates[w.toSession]!, meanNetBps: meanNet * 1e4, excessEwMeanBps: meanEx * 1e4, maxDrawdownNet: maxDrawdown(net), positive: meanEx > 0 });
    extra.foldExcessEwSharpe.push(annSharpe(ex));
  });
  for (const r of results) {
    extra.stopExits += r.stopExits;
    extra.universeDropExits += r.universeDropExits;
  }
  const n = results.length;
  const net = results.map((r) => r.net);
  const ex = results.map((r) => r.net - r.ew);
  const mo = moments(ex);
  const t = mo.sd > 0 ? mo.mean / (mo.sd / Math.sqrt(n)) : 0;
  const turnover = results.reduce((a, r) => a + r.turnover, 0);
  extra.annualizedTurnover = n ? (turnover / n) * SESSIONS_PER_YEAR : 0;
  const activeSessions = results.filter((r) => r.investedMean > MD_ACTIVE_SESSION_MIN_INVESTED).length;
  const totalExits = results.reduce((a, r) => a + r.exits, 0);
  const untraded = results.reduce((a, r) => a + r.untradedCloseExits, 0);
  const metrics: MdMetrics = {
    sessions: n,
    folds: perFold.length,
    foldsPositive: perFold.filter((x) => x.positive).length,
    meanNetBpsPerDay: n ? (net.reduce((a, v) => a + v, 0) / n) * 1e4 : 0,
    meanGrossBpsPerDay: n ? (results.reduce((a, r) => a + r.gross, 0) / n) * 1e4 : 0,
    sharpeNet: annSharpe(net),
    maxDrawdownNet: maxDrawdown(net),
    benchmarkMaxDrawdown: maxDrawdown(results.map((r) => r.ew)),
    excessEwMeanBps: mo.mean * 1e4,
    excessEwSharpe: annSharpe(ex),
    excessEwT: t,
    excessSpyMeanBps: null,
    excessSpySharpe: null,
    rawP: n >= 2 ? 1 - normalCdf(t) : 1,
    meanTurnoverPerSession: n ? turnover / n : 0,
    meanCostBpsPerSession: n ? (results.reduce((a, r) => a + r.cost, 0) / n) * 1e4 : 0,
    meanInvestedWeight: investedBars ? investedSum / investedBars : 0,
    activeSessions,
    activeSessionFraction: n ? activeSessions / n : 0,
    totalTrades: results.reduce((a, r) => a + r.entries, 0),
    totalExits,
    untradedCloseExits: untraded,
    untradedCloseExitRate: totalExits ? untraded / totalExits : 0,
    excessEwSkew: mo.skew,
    excessEwKurtosis: mo.kurtosis,
    excessEwSessions: n,
    excessEwSharpePerSession: mo.sd > 0 ? mo.mean / mo.sd : 0,
    perFold,
    multiDay: extra,
  };
  return { metrics, sessionResults: results };
}

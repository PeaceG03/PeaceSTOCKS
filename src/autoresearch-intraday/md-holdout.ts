/**
 * ONE-SHOT sealed-holdout evaluation of a SINGLE frozen multi-day (spec v2) candidate (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.9).
 *
 * Frozen candidate: dev run `gha-46825599515` trial 876 (family `low_vol_defensive`). Its exact spec and strategy hash are hard-pinned
 * here and re-checked (validateMdSpec + hashMdSpec) at module load and again at the start of every evaluation (fail closed). There is
 * no candidate input, no grid, no tuning and no loop: 1 frozen spec, 1 shot, engine parameters pinned (cost 15 bps/side, delay 3 bars,
 * untraded-close penalty 50 bps; they cannot be lowered or changed).
 *
 * Same real engine, no duplicate simulator: the evaluation is `computeMdFeatures` + `simulateMdWindow` (md-features / md-simulator, the
 * exact dev path) over ONE window [first holdout session, last session <= 2026-11-20] of a cache that also holds ~40 warmup sessions
 * (>= 2026-07-01, strictly after the dev end 2025-12-31). Features are computed once over the whole cache, so every lookback (391 bars)
 * and the regime / breadth inputs are fully warm at 2026-08-27 and use only bars up to each decision bar (causal by construction);
 * the simulator starts the window in cash at the first holdout session (its rebalance schedule counts from that session), and
 * liquidates everything at the open of the last holdout session's last bar. No warmup session is scored.
 *
 * Aggregate-only: scalar metrics, <= 64-element arrays, `YYYY-MM` months; no symbols, security identifiers, prices or trade lists.
 * Honesty stamps: `heldOutEvaluated: true` (it IS the holdout), `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`,
 * `exploratoryOnly: true`, `proven: false`: a single holdout pass on a survivorship-biased universe is not proof; forward paper-tracking
 * has not happened.
 */
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { readFileSync } from "node:fs";
import {
  assertExecutionDelayBars,
  assertIntradayCost,
  assertUntradedClosePenalty,
  DELISTED_COVERAGE,
  HOLDOUT_END,
  HOLDOUT_START,
  INTRADAY_DEV_TO,
  INTRADAY_CACHE_VERSION,
  SESSIONS_PER_YEAR,
  SURVIVORSHIP_DISCLOSURE,
  type IntradayEvalConfig,
} from "./constants";
import { maxDrawdown, moments } from "./evaluator";
import { MD_ACTIVE_SESSION_MIN_INVESTED, mdEmbargoBars } from "./md-evaluator";
import { computeMdFeatures, MD_MAX_LOOKBACK_BARS } from "./md-features";
import { assertHoldoutColumnar, holdoutEngineView, HOLDOUT_WARMUP_START, type HoldoutColumnar } from "./md-holdout-data";
import { simulateMdWindow } from "./md-simulator";
import { canonicalizeMdSpec, hashMdSpec, validateMdSpec, type MdStrategySpec } from "./md-spec";
import { annualizedSharpe, monthlyAnalysis, outlierAnalysis, type MonthlyAnalysis, type OutlierAnalysis } from "./md-stress";

export const HOLDOUT_REFUSED = "INTRADAY_HOLDOUT_REFUSED";
export const HOLDOUT_ZONE = "ZONE_2_SEALED_HOLDOUT" as const;
export const HOLDOUT_REPORT_KIND = "autoresearch-intraday-holdout-report";
export const FROZEN_HOLDOUT_LABEL = "seed1_seq876_low_vol_defensive";
export const FROZEN_HOLDOUT_STRATEGY_HASH = "69e1950f3174b8964645c98bbdae341addd862191e0c3d26c417258ca905ba15";
export const FROZEN_SOURCE_RUN_ID = "gha-46825599515";
export const FROZEN_SOURCE_TRIAL_SEQ = 876;
/** Exact confirmation token (CLI flag value and workflow input). */
export const HOLDOUT_CONFIRM_TOKEN = "UNSEAL-SEQ876-69E1950F";

/** seq 876's EXACT spec (dev run gha-46825599515, mutationOp adjust_rank_hysteresis, family low_vol_defensive). */
export const FROZEN_HOLDOUT_SPEC: MdStrategySpec = Object.freeze({
  version: 2,
  holding: "multi_day",
  signal: {
    terms: [
      { feature: "mom_5d", direction: 1, weight: 0.48 },
      { feature: "atr_pullback_1d", direction: 1, weight: 1 },
      { feature: "vol_compress_1d_10d", direction: -1, weight: 0.63 },
    ],
    requirePositiveSignal: false,
  },
  selection: { topK: 22, rankHysteresis: 5 },
  weighting: { mode: "equal", maxSingleWeight: 0.06 },
  schedule: { decisionBar: 18, rebalanceEverySessions: 10, minHoldSessions: 10, minRebalanceDelta: 0.1 },
  regime: { enabled: false, feature: null, threshold: null, breadthMin: null },
  exits: { stopMode: "trailing", stopPct: 0.15 },
}) as MdStrategySpec;

/** Dev numbers of the frozen trial from its ledger line (for side-by-side reading only; never an input). */
export const FROZEN_DEV_REFERENCE = Object.freeze({ excessEwSharpe: 2.0524783561306554, sharpeNet: 3.178974097025443, sessions: 220 });

/** Engine parameters, hard-pinned (== the dev evaluation). */
export const HOLDOUT_EVAL_CONFIG: Readonly<IntradayEvalConfig> = Object.freeze({ costBpsPerSide: 15, executionDelayBars: 3, untradedClosePenaltyBps: 50 });
export const HOLDOUT_EMBARGO_BARS = mdEmbargoBars(HOLDOUT_EVAL_CONFIG.executionDelayBars);
export const HOLDOUT_MIN_SCORED_SESSIONS = 20;

const fail = (why: string): never => {
  throw new Error(`${HOLDOUT_REFUSED}:${why}`);
};

/** Fail closed unless the pinned spec validates and hashes to the pinned strategy hash. */
export function assertFrozenHoldoutSpec(): MdStrategySpec {
  const spec = validateMdSpec(JSON.parse(JSON.stringify(FROZEN_HOLDOUT_SPEC)));
  if (hashMdSpec(spec) !== FROZEN_HOLDOUT_STRATEGY_HASH || hashMdSpec(FROZEN_HOLDOUT_SPEC) !== FROZEN_HOLDOUT_STRATEGY_HASH) fail("frozen-spec-hash-mismatch");
  assertFrozenConfig();
  return spec;
}

function assertFrozenConfig(): void {
  const c = HOLDOUT_EVAL_CONFIG;
  assertIntradayCost(c.costBpsPerSide);
  assertExecutionDelayBars(c.executionDelayBars);
  assertUntradedClosePenalty(c.untradedClosePenaltyBps);
  if (c.costBpsPerSide !== 15 || c.executionDelayBars !== 3 || c.untradedClosePenaltyBps !== 50 || HOLDOUT_EMBARGO_BARS !== 396) fail("engine-config-drift");
}

assertFrozenHoldoutSpec(); // module load: fail closed

export function assertHoldoutConfirmToken(token: unknown): void {
  if (typeof token !== "string" || token !== HOLDOUT_CONFIRM_TOKEN) fail("confirm-unseal");
}

export interface HoldoutMetrics {
  scoredSessions: number;
  netTotalReturn: number;
  meanNetBpsPerSession: number;
  sharpeNet: number;
  ewBenchmarkTotalReturn: number;
  excessEwTotalReturn: number;
  excessEwMeanBpsPerSession: number;
  excessEwSharpe: number;
  excessEwT: number;
  excessEwSkew: number;
  excessEwKurtosis: number;
  strategyMaxDrawdown: number;
  ewBenchmarkMaxDrawdown: number;
  /** strategy max drawdown / benchmark max drawdown, null when the benchmark never drew down. */
  maxDrawdownRatioToBenchmark: number | null;
  meanInvestedWeight: number;
  activeSessionFraction: number;
  totalTrades: number;
  totalExits: number;
  stopExits: number;
  universeDropExits: number;
  untradedCloseExits: number;
  untradedCloseExitRate: number;
  annualizedTurnover: number;
  meanCostBpsPerSession: number;
  meanGrossBpsPerSession: number;
  overnightCarries: number;
  rebalances: number;
  skippedRebalances: number;
  riskOffDecisions: number;
}

export interface HoldoutReport {
  kind: typeof HOLDOUT_REPORT_KIND;
  zone: typeof HOLDOUT_ZONE;
  engine: "multi-day-v2";
  heldOutEvaluated: true;
  oneShot: true;
  unsealConfirmed: true;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
  exploratoryOnly: true;
  proven: false;
  frozenCandidateLabel: typeof FROZEN_HOLDOUT_LABEL;
  frozenStrategyHash: typeof FROZEN_HOLDOUT_STRATEGY_HASH;
  sourceRunId: typeof FROZEN_SOURCE_RUN_ID;
  sourceTrialSeq: typeof FROZEN_SOURCE_TRIAL_SEQ;
  cacheVersion: number;
  holdoutWindow: { start: string; end: string };
  warmupWindow: { start: string; end: string };
  warmupSessions: number;
  warmupBars: number;
  scoredSessions: number;
  firstScoredSessionDate: string;
  lastScoredSessionDate: string;
  costBpsPerSide: 15;
  executionDelayBars: 3;
  untradedClosePenaltyBps: 50;
  embargoBars: number;
  maxLookbackBars: number;
  devReference: { excessEwSharpe: number; sharpeNet: number; sessions: number };
  metrics: HoldoutMetrics;
  monthly: MonthlyAnalysis;
  outliers: OutlierAnalysis;
  coverage: Record<string, number>;
  note: string;
}

export const HOLDOUT_NOTE =
  "One-shot evaluation of one frozen candidate on the sealed holdout window. Delisted coverage is MISSING and survivorship is disclosed, so a pass is a hypothesis for prospective forward paper-tracking only; it is not proof and no status is upgraded.";

const compound = (xs: readonly number[]): number => xs.reduce((v, r) => v * (1 + r), 1) - 1;

/** Window metrics from the simulator trace (same formulas as md-evaluator's metrics mapping, single window). */
export function holdoutMetrics(trace: ReturnType<typeof simulateMdWindow>): { metrics: HoldoutMetrics; net: number[]; ex: number[] } {
  const rs = trace.sessions;
  const n = rs.length;
  const net = rs.map((r) => r.net);
  const ew = rs.map((r) => r.ew);
  const ex = rs.map((r) => r.net - r.ew);
  const mo = moments(ex);
  const t = mo.sd > 0 ? mo.mean / (mo.sd / Math.sqrt(n)) : 0;
  const sum = (f: (r: (typeof rs)[number]) => number): number => rs.reduce((a, r) => a + f(r), 0);
  const turnover = sum((r) => r.turnover);
  const totalExits = sum((r) => r.exits);
  const untraded = sum((r) => r.untradedCloseExits);
  const netTotal = compound(net);
  const ewTotal = compound(ew);
  const stratDd = maxDrawdown(net);
  const benchDd = maxDrawdown(ew);
  const metrics: HoldoutMetrics = {
    scoredSessions: n,
    netTotalReturn: netTotal,
    meanNetBpsPerSession: n ? (net.reduce((a, v) => a + v, 0) / n) * 1e4 : 0,
    sharpeNet: annualizedSharpe(net),
    ewBenchmarkTotalReturn: ewTotal,
    excessEwTotalReturn: netTotal - ewTotal,
    excessEwMeanBpsPerSession: mo.mean * 1e4,
    excessEwSharpe: annualizedSharpe(ex),
    excessEwT: t,
    excessEwSkew: mo.skew,
    excessEwKurtosis: mo.kurtosis,
    strategyMaxDrawdown: stratDd,
    ewBenchmarkMaxDrawdown: benchDd,
    maxDrawdownRatioToBenchmark: benchDd > 0 ? stratDd / benchDd : null,
    meanInvestedWeight: trace.investedBars ? trace.investedSum / trace.investedBars : 0,
    activeSessionFraction: n ? rs.filter((r) => r.investedMean > MD_ACTIVE_SESSION_MIN_INVESTED).length / n : 0,
    totalTrades: sum((r) => r.entries),
    totalExits,
    stopExits: sum((r) => r.stopExits),
    universeDropExits: sum((r) => r.universeDropExits),
    untradedCloseExits: untraded,
    untradedCloseExitRate: totalExits ? untraded / totalExits : 0,
    annualizedTurnover: n ? (turnover / n) * SESSIONS_PER_YEAR : 0,
    meanCostBpsPerSession: n ? (sum((r) => r.cost) / n) * 1e4 : 0,
    meanGrossBpsPerSession: n ? (sum((r) => r.gross) / n) * 1e4 : 0,
    overnightCarries: trace.overnightCarries,
    rebalances: trace.rebalances,
    skippedRebalances: trace.skippedRebalances,
    riskOffDecisions: trace.riskOffDecisions,
  };
  return { metrics, net, ex };
}

export interface HoldoutLayout {
  warmupSessions: number;
  warmupBars: number;
  firstScored: number;
  lastScored: number;
}

/**
 * Warmup / embargo / scoring-window checks (fail closed):
 *  - the cache starts at or after HOLDOUT_WARMUP_START, which is strictly after the dev end 2025-12-31 (zero overlap with dev);
 *  - no session after 2026-11-20 (nothing later can be scored or even present);
 *  - the bars strictly before 2026-08-27 number >= 391 + delay + 2 (396) so every feature / regime filter is warm on the first scored day;
 *  - scored sessions are exactly those inside [2026-08-27, 2026-11-20], contiguous at the end of the cache.
 */
export function holdoutLayout(data: HoldoutColumnar): HoldoutLayout {
  assertHoldoutColumnar(data);
  const dates = data.dates;
  if (!(HOLDOUT_WARMUP_START > INTRADAY_DEV_TO)) fail("warmup-overlaps-dev");
  if (!(dates[0]! > INTRADAY_DEV_TO)) fail("warmup-overlaps-dev");
  if (!(dates[0]! >= HOLDOUT_WARMUP_START)) fail(`warmup-start-before-${HOLDOUT_WARMUP_START}`);
  if (dates.at(-1)! > HOLDOUT_END) fail("session-after-holdout-end");
  const firstScored = dates.findIndex((d) => d >= HOLDOUT_START);
  if (firstScored <= 0) fail("no-warmup-before-holdout");
  const lastScored = dates.length - 1;
  for (let s = firstScored; s <= lastScored; s += 1) if (!(dates[s]! >= HOLDOUT_START && dates[s]! <= HOLDOUT_END)) fail("scored-session-outside-holdout");
  for (let s = 0; s < firstScored; s += 1) if (!(dates[s]! < HOLDOUT_START)) fail("warmup-session-in-holdout");
  let warmupBars = 0;
  for (let s = 0; s < firstScored; s += 1) warmupBars += data.barCount[s]!;
  if (warmupBars < HOLDOUT_EMBARGO_BARS) fail(`warmup-bars-${warmupBars}<${HOLDOUT_EMBARGO_BARS}`);
  if (lastScored - firstScored + 1 < HOLDOUT_MIN_SCORED_SESSIONS) fail(`scored-sessions<${HOLDOUT_MIN_SCORED_SESSIONS}`);
  return { warmupSessions: firstScored, warmupBars, firstScored, lastScored };
}

/** THE one shot. Needs the exact confirmation token; evaluates only the frozen spec at the pinned engine settings. */
export function runSealedHoldout(data: HoldoutColumnar, options: { confirmToken: string }): HoldoutReport {
  assertHoldoutConfirmToken(options.confirmToken);
  const spec = canonicalizeMdSpec(assertFrozenHoldoutSpec());
  const layout = holdoutLayout(data);
  const eng = holdoutEngineView(data);
  const features = computeMdFeatures(eng);
  // The first scored bar is preceded by >= 396 cached bars, i.e. every 391-bar lookback is fully inside the warmup.
  if (!(features.sessStart[layout.firstScored]! >= HOLDOUT_EMBARGO_BARS)) fail("first-scored-bar-not-warm");
  if (features.maxLookbackBars !== MD_MAX_LOOKBACK_BARS) fail("lookback-drift");
  const trace = simulateMdWindow(eng, features, spec, { ...HOLDOUT_EVAL_CONFIG }, layout.firstScored, layout.lastScored);
  if (trace.sessions.length !== layout.lastScored - layout.firstScored + 1) fail("trace-length");
  const { metrics, net, ex } = holdoutMetrics(trace);
  const scoredDates = data.dates.slice(layout.firstScored, layout.lastScored + 1);
  const report: HoldoutReport = {
    kind: HOLDOUT_REPORT_KIND,
    zone: HOLDOUT_ZONE,
    engine: "multi-day-v2",
    heldOutEvaluated: true,
    oneShot: true,
    unsealConfirmed: true,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    exploratoryOnly: true,
    proven: false,
    frozenCandidateLabel: FROZEN_HOLDOUT_LABEL,
    frozenStrategyHash: FROZEN_HOLDOUT_STRATEGY_HASH,
    sourceRunId: FROZEN_SOURCE_RUN_ID,
    sourceTrialSeq: FROZEN_SOURCE_TRIAL_SEQ,
    cacheVersion: INTRADAY_CACHE_VERSION,
    holdoutWindow: { start: HOLDOUT_START, end: HOLDOUT_END },
    warmupWindow: { start: data.dates[0]!, end: data.dates[layout.firstScored - 1]! },
    warmupSessions: layout.warmupSessions,
    warmupBars: layout.warmupBars,
    scoredSessions: scoredDates.length,
    firstScoredSessionDate: scoredDates[0]!,
    lastScoredSessionDate: scoredDates.at(-1)!,
    costBpsPerSide: 15,
    executionDelayBars: 3,
    untradedClosePenaltyBps: 50,
    embargoBars: HOLDOUT_EMBARGO_BARS,
    maxLookbackBars: features.maxLookbackBars,
    devReference: { ...FROZEN_DEV_REFERENCE },
    metrics,
    monthly: monthlyAnalysis(scoredDates, net, ex),
    outliers: outlierAnalysis(ex),
    coverage: { ...(data.coverage ?? {}) },
    note: HOLDOUT_NOTE,
  };
  assertHoldoutReportHonest(report);
  return report;
}

/** Stamp + aggregate-only check of a holdout report (heldOutEvaluated must be exactly true here; never PROVEN). */
export function assertHoldoutReportHonest(report: unknown): void {
  const r = report as Partial<HoldoutReport> | null;
  if (!r || typeof r !== "object") fail("report-not-object");
  if (
    r!.kind !== HOLDOUT_REPORT_KIND ||
    r!.zone !== HOLDOUT_ZONE ||
    r!.heldOutEvaluated !== true ||
    r!.oneShot !== true ||
    r!.delistedCoverage !== "MISSING" ||
    r!.survivorshipDisclosure !== true ||
    r!.exploratoryOnly !== true ||
    r!.proven !== false
  )
    fail("honesty-stamps");
  if (r!.frozenStrategyHash !== FROZEN_HOLDOUT_STRATEGY_HASH || r!.frozenCandidateLabel !== FROZEN_HOLDOUT_LABEL || r!.sourceRunId !== FROZEN_SOURCE_RUN_ID || r!.sourceTrialSeq !== FROZEN_SOURCE_TRIAL_SEQ) fail("frozen-identity");
  if (r!.costBpsPerSide !== 15 || r!.executionDelayBars !== 3 || r!.untradedClosePenaltyBps !== 50 || r!.embargoBars !== 396) fail("engine-stamps");
  if (r!.holdoutWindow?.start !== HOLDOUT_START || r!.holdoutWindow?.end !== HOLDOUT_END) fail("holdout-window");
  if (!(typeof r!.firstScoredSessionDate === "string" && r!.firstScoredSessionDate >= HOLDOUT_START && typeof r!.lastScoredSessionDate === "string" && r!.lastScoredSessionDate <= HOLDOUT_END)) fail("scored-window");
  if (!(typeof r!.warmupWindow?.start === "string" && r!.warmupWindow.start > INTRADAY_DEV_TO && typeof r!.warmupWindow.end === "string" && r!.warmupWindow.end < HOLDOUT_START)) fail("warmup-window");
  if (!(typeof r!.warmupBars === "number" && r!.warmupBars >= HOLDOUT_EMBARGO_BARS)) fail("warmup-bars");
  assertAutoresearchArtifactAggregateOnly(report);
  assertHoldoutStructureAggregate(report);
}

const HOLDOUT_FORBIDDEN_KEY = /^(tickers?|symbols?|securityIds?|securities|slots?|trades|positions|orders|fills|prices?|entryPrices?|exitPrices?|bars|holdings|names|sessions?List|perSession|dailyReturns?)$/iu;

/** Extra holdout-specific structure check on top of the shared one: no forbidden key names at any depth, arrays <= 64, strings <= 400 chars, finite numbers. */
export function assertHoldoutStructureAggregate(value: unknown, path = "$"): void {
  if (Array.isArray(value)) {
    if (value.length > 64) fail(`array-too-long:${path}`);
    value.forEach((v, i) => assertHoldoutStructureAggregate(v, `${path}[${i}]`));
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (HOLDOUT_FORBIDDEN_KEY.test(k)) fail(`forbidden-key:${path}.${k}`);
      assertHoldoutStructureAggregate(v, `${path}.${k}`);
    }
  } else if (typeof value === "string") {
    if (value.length > 400) fail(`string-too-long:${path}`);
  } else if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`non-finite:${path}`);
  }
}

/** Re-runs the honesty + aggregate-only check on a written report file (also the workflow's artifact check). */
export function assertHoldoutReportFile(path: string): HoldoutReport {
  const doc = JSON.parse(readFileSync(path, "utf8")) as unknown;
  assertHoldoutReportHonest(doc);
  return doc as HoldoutReport;
}

export function formatHoldoutSummary(r: HoldoutReport): string[] {
  const m = r.metrics;
  const f = (x: number, d = 2): string => (Number.isFinite(x) ? x.toFixed(d) : "nan");
  return [
    `holdout ${r.frozenCandidateLabel} ${r.firstScoredSessionDate}..${r.lastScoredSessionDate} scored=${r.scoredSessions} warmupBars=${r.warmupBars}`,
    `net=${f(m.netTotalReturn * 100, 2)}% ewBench=${f(m.ewBenchmarkTotalReturn * 100, 2)}% excess=${f(m.excessEwTotalReturn * 100, 2)}% netSharpe=${f(m.sharpeNet)} excessSharpe=${f(m.excessEwSharpe)} (dev ${f(r.devReference.excessEwSharpe)})`,
    `maxDD=${f(m.strategyMaxDrawdown * 100, 1)}% benchDD=${f(m.ewBenchmarkMaxDrawdown * 100, 1)}% invested=${f(m.meanInvestedWeight)} active=${f(m.activeSessionFraction)} trades=${m.totalTrades} stops=${m.stopExits} turnover=${f(m.annualizedTurnover)}`,
    `months+ ${r.monthly.positiveMonths}/${r.monthly.totalMonths} drop1=${f(r.outliers.dropTop[0]!.excessEwSharpe)} drop3=${f(r.outliers.dropTop[1]!.excessEwSharpe)} drop5=${f(r.outliers.dropTop[2]!.excessEwSharpe)} proven=false heldOutEvaluated=true`,
  ];
}

/**
 * Dev-only outlier-day and robustness stress test for multi-day (spec v2) intraday candidates
 * (docs/AUTORESEARCH_INTRADAY_DESIGN.md section 8.8). A DIAGNOSTIC, never a gate and never holdout validation.
 *
 * Reuses the exact engine path: every number comes from `evaluateMdSpec` (md-evaluator -> md-simulator ->
 * md-features) on the already loaded dev-only columnar cache; there is NO second simulator here. The new
 * code only re-slices the evaluated per-session net / EW-excess series that the evaluator already returns:
 *   - outlier-day sensitivity: drop the top 1 / 3 / 5 excess-return sessions; winsorize the upper tail
 *     (and, for contrast, both tails) at 1% / 2%; single-day extremes and top-N shares of total excess;
 *   - cost x delay grid (floors: cost >= 15 bps/side, delay >= 3 bars; the embargo 391 + delay + 2 is
 *     recomputed by the evaluator for every delay);
 *   - leave-one-fold-out and per-calendar-month stability of the evaluated dev sessions.
 *
 * Conventions (pinned by tests):
 *   - excess session return = net - equal-weight benchmark (close-to-close, overnight included), exactly as the
 *     evaluator's `excessEwSharpe`; Sharpe = mean / sample-sd * sqrt(252) (sd = 0 -> 0).
 *   - top-N share = (sum of the N largest excess returns) / (sum of all excess returns); null when the total
 *     is <= 0 (a share of a non-positive total is meaningless). It can exceed 1 when the remaining sessions lose.
 *   - winsorization uses the nearest-rank percentile on the n evaluated sessions: with U = ceil(n * (100 - pct) / 100),
 *     the upper cap is the U-th smallest value and every larger value is set to it; the symmetric variant also
 *     floors at the (n - U + 1)-th smallest. Upper-only is the headline (tests upside-outlier dependence).
 *   - decision / gateFailures are the UNCHANGED stand-alone judge verdict (no champion comparison: KEEP simply
 *     means "no gate failed"); they are exploratory labels only.
 *
 * Aggregate-only: reports carry only scalar metrics, short arrays (<= 64), labels and calendar months. No
 * market data, no per-session series, no symbols, no security identifiers, no trade lists.
 */
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { assertIntradayColumnar, type IntradayColumnar } from "./columnar";
import {
  assertExecutionDelayBars,
  assertIntradayCost,
  assertIntradayDevDate,
  assertUntradedClosePenalty,
  DEFAULT_UNTRADED_CLOSE_PENALTY_BPS,
  DELISTED_COVERAGE,
  HOLDOUT_END,
  HOLDOUT_START,
  INTRADAY_CACHE_VERSION,
  SESSIONS_PER_YEAR,
  SURVIVORSHIP_DISCLOSURE,
  type IntradayEvalConfig,
} from "./constants";
import { maxDrawdown, moments } from "./evaluator";
import { judgeIntradayTrial, type TrialStatus } from "./judge";
import { evaluateMdSpec, mdEmbargoBars, mdFolds, type MdEvaluation } from "./md-evaluator";
import { computeMdFeatures, type MdFeatureSet } from "./md-features";
import { hashMdSpec, validateMdSpec, type MdStrategySpec } from "./md-spec";

export const STRESS_REFUSED = "INTRADAY_STRESS_REFUSED";
/** Stricter than the engine floors (10 bps / 3 bars): the stress baseline and every grid cell start at 15 bps. */
export const STRESS_COST_FLOOR_BPS = 15;
export const STRESS_DELAY_FLOOR_BARS = 3;
export const STRESS_BASELINE_COST_BPS = 15;
export const STRESS_BASELINE_DELAY_BARS = 3;
export const STRESS_DEFAULT_COSTS: readonly number[] = [15, 25, 35];
export const STRESS_DEFAULT_DELAYS: readonly number[] = [3, 6];
export const STRESS_MAX_GRID_AXIS = 8;
export const STRESS_MAX_CANDIDATES = 32;
export const STRESS_TOP_DROPS: readonly number[] = [1, 3, 5];
export const STRESS_WINSOR_PCTS: readonly number[] = [1, 2];
export const STRESS_REPORT_KIND = "autoresearch-intraday-stress-report";
export const STRESS_NOTE =
  "Dev-only outlier-day / cost-delay / fold / month stability diagnostic on re-used development sessions. It re-slices the same multi-day evaluator output; it is NOT holdout validation, proves nothing, and survivorship is disclosed while delisted coverage is MISSING.";

const fail = (why: string): never => {
  throw new Error(`${STRESS_REFUSED}:${why}`);
};

// ---------------------------------------------------------------------------------------------------------------
// Pure statistics on an already evaluated per-session series
// ---------------------------------------------------------------------------------------------------------------

export const annualizedSharpe = (xs: readonly number[]): number => {
  const { mean, sd } = moments(xs);
  return sd > 0 ? (mean / sd) * Math.sqrt(SESSIONS_PER_YEAR) : 0;
};

export interface SeriesStats {
  sessions: number;
  excessEwSharpe: number;
  excessEwMeanBps: number;
}

export function seriesStats(xs: readonly number[]): SeriesStats {
  const n = xs.length;
  return { sessions: n, excessEwSharpe: annualizedSharpe(xs), excessEwMeanBps: n ? (xs.reduce((a, v) => a + v, 0) / n) * 1e4 : 0 };
}

const sum = (xs: readonly number[]): number => xs.reduce((a, v) => a + v, 0);

/** Indices ordered by value descending (ties: earlier index first). */
const descendingOrder = (xs: readonly number[]): number[] => xs.map((_, i) => i).sort((a, b) => xs[b]! - xs[a]! || a - b);

export interface DropTopStats extends SeriesStats {
  dropped: number;
  droppedExcessBps: number;
  /** droppedSum / totalSum, null when the total excess is <= 0. */
  fractionOfTotalExcessReturn: number | null;
  /** Remaining Sharpe / baseline Sharpe, null when the baseline Sharpe is <= 0. */
  sharpeRetained: number | null;
}

export interface WinsorStats extends SeriesStats {
  pct: number;
  /** The upper cap (and lower floor when symmetric), in bps of daily excess return. */
  upperCapBps: number;
  lowerFloorBps: number | null;
  clippedSessions: number;
  sharpeRetained: number | null;
}

export interface OutlierAnalysis {
  baseline: SeriesStats;
  totalExcessBps: number;
  totalExcessPositive: boolean;
  maxSingleDayExcessBps: number;
  minSingleDayExcessBps: number;
  top1DayShare: number | null;
  top3DaysShare: number | null;
  top5DaysShare: number | null;
  dropTop: DropTopStats[];
  winsorUpper: WinsorStats[];
  winsorSymmetric: WinsorStats[];
}

const retained = (value: number, base: number): number | null => (base > 0 ? value / base : null);

export function dropTopDays(ex: readonly number[], n: number): DropTopStats {
  const base = seriesStats(ex);
  const total = sum(ex);
  const order = descendingOrder(ex);
  const drop = new Set(order.slice(0, n));
  const rest = ex.filter((_, i) => !drop.has(i));
  const droppedSum = sum(ex.filter((_, i) => drop.has(i)));
  const s = seriesStats(rest);
  return { ...s, dropped: Math.min(n, ex.length), droppedExcessBps: droppedSum * 1e4, fractionOfTotalExcessReturn: total > 0 ? droppedSum / total : null, sharpeRetained: retained(s.excessEwSharpe, base.excessEwSharpe) };
}

/** Nearest-rank upper index U-1 for percent `pct` (integer percent), U = ceil(n * (100 - pct) / 100). */
const upperIndex = (n: number, pct: number): number => Math.min(n - 1, Math.max(0, Math.ceil((n * (100 - pct)) / 100) - 1));

export function winsorize(ex: readonly number[], pct: number, symmetric: boolean): WinsorStats {
  if (!(Number.isInteger(pct) && pct >= 1 && pct <= 25)) fail(`winsor-pct:${String(pct)}`);
  const base = seriesStats(ex);
  const n = ex.length;
  if (n === 0) return { ...base, pct, upperCapBps: 0, lowerFloorBps: symmetric ? 0 : null, clippedSessions: 0, sharpeRetained: null };
  const sorted = [...ex].sort((a, b) => a - b);
  const up = upperIndex(n, pct);
  const cap = sorted[up]!;
  const floor = symmetric ? sorted[n - 1 - up]! : Number.NEGATIVE_INFINITY;
  let clipped = 0;
  const out = ex.map((v) => {
    if (v > cap) {
      clipped += 1;
      return cap;
    }
    if (v < floor) {
      clipped += 1;
      return floor;
    }
    return v;
  });
  const s = seriesStats(out);
  return { ...s, pct, upperCapBps: cap * 1e4, lowerFloorBps: symmetric ? floor * 1e4 : null, clippedSessions: clipped, sharpeRetained: retained(s.excessEwSharpe, base.excessEwSharpe) };
}

export function outlierAnalysis(ex: readonly number[]): OutlierAnalysis {
  const total = sum(ex);
  const order = descendingOrder(ex);
  const topShare = (k: number): number | null => (total > 0 && ex.length > 0 ? sum(order.slice(0, k).map((i) => ex[i]!)) / total : null);
  return {
    baseline: seriesStats(ex),
    totalExcessBps: total * 1e4,
    totalExcessPositive: total > 0,
    maxSingleDayExcessBps: ex.length ? Math.max(...ex) * 1e4 : 0,
    minSingleDayExcessBps: ex.length ? Math.min(...ex) * 1e4 : 0,
    top1DayShare: topShare(1),
    top3DaysShare: topShare(3),
    top5DaysShare: topShare(5),
    dropTop: STRESS_TOP_DROPS.map((n) => dropTopDays(ex, n)),
    winsorUpper: STRESS_WINSOR_PCTS.map((p) => winsorize(ex, p, false)),
    winsorSymmetric: STRESS_WINSOR_PCTS.map((p) => winsorize(ex, p, true)),
  };
}

export interface LofoEntry {
  droppedFoldIndex: number;
  sessions: number;
  excessEwSharpe: number;
  excessEwMeanBps: number;
  sharpeNet: number;
  maxDrawdown: number;
}

export interface LofoAnalysis {
  entries: LofoEntry[];
  minLofoExcessEwSharpe: number;
  worstDroppedFoldIndex: number;
  /** min LOFO Sharpe / full Sharpe, null when the full Sharpe is <= 0. */
  minLofoSharpeRetained: number | null;
}

/** Leave-one-fold-out: drop every session of fold k (`foldOf[i]`) and re-score the rest (all inputs per evaluated session). */
export function lofoAnalysis(net: readonly number[], ex: readonly number[], foldOf: readonly number[]): LofoAnalysis {
  if (net.length !== ex.length || net.length !== foldOf.length) fail("lofo-length-mismatch");
  const folds = [...new Set(foldOf)].sort((a, b) => a - b);
  const full = annualizedSharpe(ex);
  const entries: LofoEntry[] = folds.map((k) => {
    const keep = foldOf.map((f) => f !== k);
    const n = net.filter((_, i) => keep[i]);
    const e = ex.filter((_, i) => keep[i]);
    const s = seriesStats(e);
    return { droppedFoldIndex: k, sessions: e.length, excessEwSharpe: s.excessEwSharpe, excessEwMeanBps: s.excessEwMeanBps, sharpeNet: annualizedSharpe(n), maxDrawdown: maxDrawdown(n) };
  });
  let worst = entries[0];
  for (const e of entries) if (!worst || e.excessEwSharpe < worst.excessEwSharpe) worst = e;
  return {
    entries,
    minLofoExcessEwSharpe: worst ? worst.excessEwSharpe : 0,
    worstDroppedFoldIndex: worst ? worst.droppedFoldIndex : -1,
    minLofoSharpeRetained: worst ? retained(worst.excessEwSharpe, full) : null,
  };
}

export interface MonthEntry {
  month: string;
  sessions: number;
  meanNetBps: number;
  meanExcessEwBps: number;
  excessEwSharpe: number;
}

export interface MonthlyAnalysis {
  months: MonthEntry[];
  positiveMonths: number;
  totalMonths: number;
  positiveMonthFraction: number;
}

/** Group evaluated sessions by the `YYYY-MM` prefix of the session date string. A month is positive when its mean excess > 0. */
export function monthlyAnalysis(dates: readonly string[], net: readonly number[], ex: readonly number[]): MonthlyAnalysis {
  if (dates.length !== net.length || dates.length !== ex.length) fail("monthly-length-mismatch");
  const groups = new Map<string, number[]>();
  dates.forEach((d, i) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(d)) fail(`monthly-date:${d}`);
    const m = d.slice(0, 7);
    const g = groups.get(m);
    if (g) g.push(i);
    else groups.set(m, [i]);
  });
  const months: MonthEntry[] = [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([month, idx]) => {
      const e = idx.map((i) => ex[i]!);
      const n = idx.map((i) => net[i]!);
      return { month, sessions: idx.length, meanNetBps: (sum(n) / n.length) * 1e4, meanExcessEwBps: (sum(e) / e.length) * 1e4, excessEwSharpe: annualizedSharpe(e) };
    });
  const positive = months.filter((m) => m.meanExcessEwBps > 0).length;
  return { months, positiveMonths: positive, totalMonths: months.length, positiveMonthFraction: months.length ? positive / months.length : 0 };
}

// ---------------------------------------------------------------------------------------------------------------
// Grid + candidates (validated)
// ---------------------------------------------------------------------------------------------------------------

export interface StressGrid {
  costs: number[];
  delays: number[];
}

/** Validate and sort a cost x delay grid. Refuses cost < 15 bps, delay < 3 bars (or > 12), duplicates, and oversized axes. */
export function resolveStressGrid(costs: readonly number[] = STRESS_DEFAULT_COSTS, delays: readonly number[] = STRESS_DEFAULT_DELAYS): StressGrid {
  const axis = <T extends number>(name: string, xs: readonly T[], check: (x: number) => void): number[] => {
    if (!(xs.length >= 1 && xs.length <= STRESS_MAX_GRID_AXIS)) fail(`${name}-count`);
    for (const x of xs) check(x);
    const out = [...xs].sort((a, b) => a - b);
    if (new Set(out).size !== out.length) fail(`${name}-duplicate`);
    return out;
  };
  return {
    costs: axis("costs", costs, (c) => {
      assertIntradayCost(c);
      if (!(c >= STRESS_COST_FLOOR_BPS)) fail(`cost-below-${STRESS_COST_FLOOR_BPS}bps:${String(c)}`);
      if (c > 500) fail(`cost-above-500bps:${String(c)}`);
    }),
    delays: axis("delays", delays, (d) => {
      assertExecutionDelayBars(d);
      if (!(d >= STRESS_DELAY_FLOOR_BARS)) fail(`delay-below-${STRESS_DELAY_FLOOR_BARS}bars:${String(d)}`);
    }),
  };
}

export interface StressCandidate {
  label: string;
  spec: MdStrategySpec;
}

export interface ValidatedStressCandidate extends StressCandidate {
  strategyHash: string;
}

const LABEL = /^[A-Za-z0-9_.:+-]{1,64}$/u;

/** Every spec is validated (`validateMdSpec`) and hashed (`hashMdSpec`); labels are short plain tokens; duplicates refused. */
export function validateStressCandidates(raw: readonly StressCandidate[]): ValidatedStressCandidate[] {
  if (!(raw.length >= 1 && raw.length <= STRESS_MAX_CANDIDATES)) fail(`candidate-count:${raw.length}`);
  const labels = new Set<string>();
  const hashes = new Set<string>();
  return raw.map((c, i) => {
    if (!c || typeof c.label !== "string" || !LABEL.test(c.label) || /proven/iu.test(c.label)) fail(`label:${i}`);
    if (labels.has(c.label)) fail(`duplicate-label:${c.label}`);
    labels.add(c.label);
    const spec = validateMdSpec(c.spec);
    const strategyHash = hashMdSpec(spec);
    if (hashes.has(strategyHash)) fail(`duplicate-spec:${c.label}`);
    hashes.add(strategyHash);
    return { label: c.label, spec, strategyHash };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------------------------------------------

export interface StressCell {
  costBpsPerSide: number;
  executionDelayBars: number;
  embargoBars: number;
  sessions: number;
  excessEwSharpe: number;
  excessEwMeanBps: number;
  sharpeNet: number;
  meanNetBpsPerDay: number;
  maxDrawdown: number;
  foldsPositive: number;
  annualizedTurnover: number;
  meanCostBpsPerSession: number;
  decision: TrialStatus;
  gateFailures: string[];
}

export interface StressBaseline extends StressCell {
  perFoldExcessEwSharpe: number[];
  excessEwSkew: number;
  excessEwKurtosis: number;
  meanInvestedWeight: number;
  activeSessionFraction: number;
  totalTrades: number;
}

export interface CandidateStress {
  label: string;
  strategyHash: string;
  baseline: StressBaseline;
  outliers: OutlierAnalysis;
  sensitivity: {
    cells: StressCell[];
    worstCellExcessEwSharpe: number;
    worstCell: { costBpsPerSide: number; executionDelayBars: number };
    cellsWithPositiveExcess: number;
  };
  lofo: LofoAnalysis;
  monthly: MonthlyAnalysis;
}

export interface MdStressReport {
  kind: typeof STRESS_REPORT_KIND;
  engine: "multi-day-v2";
  zone: "dev";
  heldOutEvaluated: false;
  delistedCoverage: typeof DELISTED_COVERAGE;
  survivorshipDisclosure: true;
  exploratoryOnly: true;
  proven: false;
  cacheVersion: number;
  costFloorBps: number;
  delayFloorBars: number;
  untradedClosePenaltyBps: number;
  baselineCostBpsPerSide: number;
  baselineExecutionDelayBars: number;
  grid: StressGrid;
  from: string;
  developmentTo: string;
  heldOut: { from: string; to: string };
  devSessions: number;
  evaluatedSessions: number;
  candidateCount: number;
  candidateResults: CandidateStress[];
  note: string;
}

export interface MdStressOptions {
  costs?: readonly number[];
  delays?: readonly number[];
  /** Pre-computed features (they do not depend on cost or delay); computed once from `data` when omitted. */
  features?: MdFeatureSet;
}

const evalConfig = (cost: number, delay: number): IntradayEvalConfig => ({
  costBpsPerSide: cost,
  executionDelayBars: delay,
  untradedClosePenaltyBps: assertUntradedClosePenalty(DEFAULT_UNTRADED_CLOSE_PENALTY_BPS),
});

export function runMdStress(data: IntradayColumnar, rawCandidates: readonly StressCandidate[], options: MdStressOptions = {}): MdStressReport {
  assertIntradayColumnar(data);
  if (data.zone !== "dev") fail("zone-not-dev");
  for (const d of data.dates) assertIntradayDevDate(d, "stress-session");
  const grid = resolveStressGrid(options.costs, options.delays);
  const candidates = validateStressCandidates(rawCandidates);
  const features = options.features ?? computeMdFeatures(data);
  const base = evalConfig(STRESS_BASELINE_COST_BPS, STRESS_BASELINE_DELAY_BARS);

  const cellFrom = (ev: MdEvaluation, cfg: IntradayEvalConfig): StressCell => {
    const m = ev.metrics;
    const verdict = judgeIntradayTrial({
      metrics: m,
      evalConfig: cfg,
      heldOutEvaluated: false,
      delistedCoverage: data.delistedCoverage,
      survivorshipDisclosure: data.survivorshipDisclosure,
      championScore: null,
      cumulativeSearchTrials: 1,
    });
    return {
      costBpsPerSide: cfg.costBpsPerSide,
      executionDelayBars: cfg.executionDelayBars,
      embargoBars: m.multiDay.embargoBars,
      sessions: m.sessions,
      excessEwSharpe: m.excessEwSharpe,
      excessEwMeanBps: m.excessEwMeanBps,
      sharpeNet: m.sharpeNet,
      meanNetBpsPerDay: m.meanNetBpsPerDay,
      maxDrawdown: m.maxDrawdownNet,
      foldsPositive: m.foldsPositive,
      annualizedTurnover: m.multiDay.annualizedTurnover,
      meanCostBpsPerSession: m.meanCostBpsPerSession,
      decision: verdict.decision,
      gateFailures: verdict.gateFailures,
    };
  };

  const out: CandidateStress[] = candidates.map((c) => {
    const cache = new Map<string, { ev: MdEvaluation; cell: StressCell }>();
    const run = (cost: number, delay: number) => {
      const key = `${cost}|${delay}`;
      let hit = cache.get(key);
      if (!hit) {
        const cfg = evalConfig(cost, delay);
        const ev = evaluateMdSpec(data, c.spec, cfg, features);
        hit = { ev, cell: cellFrom(ev, cfg) };
        cache.set(key, hit);
      }
      return hit;
    };
    const b = run(STRESS_BASELINE_COST_BPS, STRESS_BASELINE_DELAY_BARS);
    const m = b.ev.metrics;
    const net = b.ev.sessionResults.map((r) => r.net);
    const ex = b.ev.sessionResults.map((r) => r.net - r.ew);
    // The evaluator concatenates the post-embargo sessions of each fold in order; rebuild their dates / fold index from the same fold windows.
    const windows = mdFolds(features, data.sessionCount, mdEmbargoBars(STRESS_BASELINE_DELAY_BARS));
    const dates: string[] = [];
    const foldOf: number[] = [];
    windows.forEach((w, k) => {
      for (let s = w.fromSession; s <= w.toSession; s += 1) {
        dates.push(data.dates[s]!);
        foldOf.push(k);
      }
    });
    if (dates.length !== net.length) fail("fold-window-session-mismatch");
    const cells = grid.costs.flatMap((cost) => grid.delays.map((delay) => run(cost, delay).cell));
    let worst = cells[0]!;
    for (const cell of cells) if (cell.excessEwSharpe < worst.excessEwSharpe) worst = cell;
    return {
      label: c.label,
      strategyHash: c.strategyHash,
      baseline: {
        ...b.cell,
        perFoldExcessEwSharpe: [...m.multiDay.foldExcessEwSharpe],
        excessEwSkew: m.excessEwSkew,
        excessEwKurtosis: m.excessEwKurtosis,
        meanInvestedWeight: m.meanInvestedWeight,
        activeSessionFraction: m.activeSessionFraction,
        totalTrades: m.totalTrades,
      },
      outliers: outlierAnalysis(ex),
      sensitivity: {
        cells,
        worstCellExcessEwSharpe: worst.excessEwSharpe,
        worstCell: { costBpsPerSide: worst.costBpsPerSide, executionDelayBars: worst.executionDelayBars },
        cellsWithPositiveExcess: cells.filter((x) => x.excessEwMeanBps > 0).length,
      },
      lofo: lofoAnalysis(net, ex, foldOf),
      monthly: monthlyAnalysis(dates, net, ex),
    };
  });

  const report: MdStressReport = {
    kind: STRESS_REPORT_KIND,
    engine: "multi-day-v2",
    zone: "dev",
    heldOutEvaluated: false,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: SURVIVORSHIP_DISCLOSURE,
    exploratoryOnly: true,
    proven: false,
    cacheVersion: INTRADAY_CACHE_VERSION,
    costFloorBps: STRESS_COST_FLOOR_BPS,
    delayFloorBars: STRESS_DELAY_FLOOR_BARS,
    untradedClosePenaltyBps: base.untradedClosePenaltyBps,
    baselineCostBpsPerSide: STRESS_BASELINE_COST_BPS,
    baselineExecutionDelayBars: STRESS_BASELINE_DELAY_BARS,
    grid,
    from: data.dates[0]!,
    developmentTo: data.dates.at(-1)!,
    heldOut: { from: HOLDOUT_START, to: HOLDOUT_END },
    devSessions: data.sessionCount,
    evaluatedSessions: out[0]?.baseline.sessions ?? 0,
    candidateCount: out.length,
    candidateResults: out,
    note: STRESS_NOTE,
  };
  assertStressReportHonest(report);
  return report;
}

/** Honesty stamps + aggregate-only check (no symbols / ids / prices / long or per-session series / the status word). Throws on any violation. */
export function assertStressReportHonest(report: MdStressReport): void {
  if (report.zone !== "dev" || report.heldOutEvaluated !== false || report.delistedCoverage !== "MISSING" || report.survivorshipDisclosure !== true || report.exploratoryOnly !== true || report.proven !== false)
    fail("honesty-stamps");
  if (report.cacheVersion !== INTRADAY_CACHE_VERSION || report.costFloorBps !== STRESS_COST_FLOOR_BPS || report.delayFloorBars !== STRESS_DELAY_FLOOR_BARS) fail("floor-stamps");
  if (!(report.developmentTo < HOLDOUT_START && report.from < HOLDOUT_START)) fail("dev-window");
  assertAutoresearchArtifactAggregateOnly(report);
}

const f = (x: number, d = 2): string => (Number.isFinite(x) ? x.toFixed(d) : "nan");

/** Crisp aggregate summary table (one line per candidate) for stdout / step summaries. */
export function formatStressSummary(report: MdStressReport): string[] {
  const head = "label | exSh | netSh | maxDD | folds+ | drop1 | drop3 | drop5 | wins1% | wins2% | top1d% | worstCell | minLOFO(foldDrop) | months+";
  const lines = [head];
  for (const c of report.candidateResults) {
    const o = c.outliers;
    const share = o.top1DayShare === null ? "n/a" : f(o.top1DayShare * 100, 1);
    lines.push(
      [
        c.label,
        f(c.baseline.excessEwSharpe),
        f(c.baseline.sharpeNet),
        f(c.baseline.maxDrawdown * 100, 1) + "%",
        `${c.baseline.foldsPositive}/${c.baseline.perFoldExcessEwSharpe.length}`,
        ...o.dropTop.map((d) => f(d.excessEwSharpe)),
        ...o.winsorUpper.map((d) => f(d.excessEwSharpe)),
        share,
        `${f(c.sensitivity.worstCellExcessEwSharpe)}@${c.sensitivity.worstCell.costBpsPerSide}/${c.sensitivity.worstCell.executionDelayBars}`,
        `${f(c.lofo.minLofoExcessEwSharpe)}(f${c.lofo.worstDroppedFoldIndex})`,
        `${c.monthly.positiveMonths}/${c.monthly.totalMonths}`,
      ].join(" | "),
    );
  }
  return lines;
}

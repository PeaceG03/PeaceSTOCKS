/**
 * Random-selection control for Lane 1, PAPER / RESEARCH ONLY. Question: does the live `STABILIZING_CANDIDATE` rule pick better than a random choice from
 * the same screened-in (near-30d-low + rebound room + fee hurdle + liquidity / rug screen) pairs on the same date?
 *
 * Strictly causal replay on the daily bars already fetched by discovery (no extra candle calls): on scan day `d` (a 00:00 UTC date) the signal sees
 * completed bars with open < d only (`evaluateDipRebound`, the exact live screen); the hypothetical fill is the OPEN of the first bar at/after `d`
 * (execution delay 1 bar) and the exit is the CLOSE of the bar `H` days later (entry bar index + H). Net return = gross - round-trip fee - spread
 * - slippage floor (`costModel` with the conservative fallback spread; no historical quotes exist).
 *
 * Evaluation is clustered by SCAN DATE: every date contributes one number (stabilizing mean minus the mean of `draws` matched-count random draws), so
 * 20 coins on one date never count as 20 observations. A non-overlapping subset (stride H + 1 days: entry bar index + H is the last held bar) is
 * reported too, because consecutive daily scan dates share most of their holding window.
 *
 * Survivorship: pairs are today's listed liquid pairs. Delisted / failed coins are absent, so every number is an UPPER BOUND ONLY.
 */
import { DAY_MS, refuse, type ScannedPair } from "./discovery";
import { assertCostBps, costModel, evaluateDipRebound, type PickStatus } from "./dip-rebound";

export const CONTROL_KIND = "crypto-market-scanner-control";
export const CONTROL_VERSION = 1;
export const SURVIVORSHIP_BIAS_NOTE = "UPPER_BOUND_ONLY: historical Lane 1 tests on currently listed Coinbase pairs omit delisted/failed coins and therefore represent an upper bound on performance.";
export const MIN_LOOKBACK_BARS = 30;
export const DEFAULT_HORIZONS: readonly number[] = [5, 10, 14];
export const DEFAULT_DRAWS = 200;
export const CONTROL_NOTIONAL_USD = 10_000;

/** FNV-1a 32-bit over a string. */
export function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Student-t 97.5% quantile: exact for df 1..2, a 4-term Cornish-Fisher expansion for df >= 3 (error < 0.1% at df 3, far smaller above). */
export function tCritical95(df: number): number {
  if (!(df >= 1)) return Number.NaN;
  if (df === 1) return 12.7062;
  if (df === 2) return 4.3027;
  const z = 1.959964;
  const z3 = z ** 3;
  const z5 = z ** 5;
  const z7 = z ** 7;
  return z + (z3 + z) / (4 * df) + (5 * z5 + 16 * z3 + 3 * z) / (96 * df ** 2) + (3 * z7 + 19 * z5 + 17 * z3 - 15 * z) / (384 * df ** 3);
}

export interface ClusterStats {
  n: number;
  mean: number | null;
  stdError: number | null;
  tStat: number | null;
  ci95: { low: number; high: number } | null;
}

const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Mean, standard error, t-stat and 95% CI of one-number-per-scan-date observations (df = n - 1). */
export function clusterStats(xs: readonly number[]): ClusterStats {
  const n = xs.length;
  if (n === 0) return { n, mean: null, stdError: null, tStat: null, ci95: null };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  if (n < 2) return { n, mean: r6(mean), stdError: null, tStat: null, ci95: null };
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1));
  const se = sd / Math.sqrt(n);
  const tc = tCritical95(n - 1);
  return { n, mean: r6(mean), stdError: r6(se), tStat: se > 0 ? Math.round((mean / se) * 1e4) / 1e4 : null, ci95: { low: r6(mean - tc * se), high: r6(mean + tc * se) } };
}

const quantile = (sorted: readonly number[], q: number): number => {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
};

interface Obs {
  /** Index of the scan date inside the common day grid (days since epoch). */
  day: number;
  /** All screened-in net returns with their status, sorted by productId. */
  screened: { productId: string; status: PickStatus; net: number }[];
}

/** Net return of a hypothetical entry at the open of bar `i + 1` and exit at the close of bar `i + 1 + H`, or undefined without forward bars. */
function forwardNet(pair: ScannedPair, i: number, horizon: number, costBps: number): number | undefined {
  const entry = pair.bars[i + 1];
  const exit = pair.bars[i + 1 + horizon];
  if (!entry || !exit || entry.t !== pair.bars[i]!.t + DAY_MS || exit.t !== entry.t + horizon * DAY_MS) return undefined; // gap in the daily series: no trade
  const bars30 = pair.bars.slice(Math.max(0, i - 29), i + 1);
  const med = bars30.map((b) => b.c * b.v).sort((a, b) => a - b)[bars30.length >> 1]!;
  const cm = costModel({ costBpsPerSide: costBps, volume24hUsd: med, notionalUsd: CONTROL_NOTIONAL_USD });
  return exit.c / entry.o - 1 - cm.totalRoundTripCostPct;
}

export interface HorizonResult {
  horizonDays: number;
  strideDaysNonOverlapping: number;
  scanDateCount: number;
  nonTrivialDateCount: number;
  stabilizingPickCount: number;
  screenedInPickCount: number;
  meanStabilizingNetReturn: number | null;
  meanRandomControlNetReturn: number | null;
  meanDateExcessReturn: number | null;
  dateStdError: number | null;
  dateTStat: number | null;
  ci95: { low: number; high: number } | null;
  nonOverlapping: { effectiveN: number; nonOverlappingMeanExcess: number | null; nonOverlappingTStat: number | null; nonOverlappingCi95: { low: number; high: number } | null };
  /** Same statistics restricted to dates where random can differ from stabilizing (1 <= k < n). */
  nonTrivialDates: ClusterStats;
  /** Distribution of the `draws` control portfolios: draw j = mean over scan dates of draw j's date mean. */
  randomControlDrawDistribution: { draws: number; mean: number | null; p05: number | null; p25: number | null; p50: number | null; p75: number | null; p95: number | null; shareOfDrawsAtLeastStabilizing: number | null };
}

export interface ControlReport {
  kind: typeof CONTROL_KIND;
  version: typeof CONTROL_VERSION;
  proven: false;
  liveReady: false;
  paperOnly: true;
  zeroLiveOrders: true;
  delistedCoverage: "MISSING";
  survivorshipBiasNote: typeof SURVIVORSHIP_BIAS_NOTE;
  asOfDailyBarUtc: string;
  costBps: number;
  executionDelayBars: 1;
  minVolume24hUsd: number;
  notionalUsdForSlippageFloor: number;
  spreadFloorPct: number;
  seed: number;
  draws: number;
  horizonsDays: number[];
  pairsInUniverse: number;
  firstScanDateUtc: string | null;
  lastScanDateUtc: string | null;
  method: string;
  results: HorizonResult[];
}

export interface ControlInput {
  pairs: readonly ScannedPair[];
  asOfMs: number;
  costBps: number;
  minVolume24hUsd: number;
  seed: number;
  draws: number;
  horizons: readonly number[];
}

export function assertControlParams(draws: unknown, seed: unknown, horizons: readonly unknown[]): void {
  if (!Number.isInteger(draws) || (draws as number) < 1 || (draws as number) > 5000) refuse("draws-range");
  if (!Number.isInteger(seed) || (seed as number) < 0 || (seed as number) > 0xffffffff) refuse("seed-range");
  if (!horizons.length || horizons.length > 6 || horizons.some((h) => !Number.isInteger(h) || (h as number) < 1 || (h as number) > 60) || new Set(horizons).size !== horizons.length) refuse("horizons-range");
}

export function runControl(input: ControlInput): ControlReport {
  const cost = assertCostBps(input.costBps);
  assertControlParams(input.draws, input.seed, input.horizons);
  const { pairs, asOfMs } = input;
  // scan day grid: every day where at least one pair has MIN_LOOKBACK_BARS completed bars behind it
  const dayOf = (ms: number): number => ms / DAY_MS;
  const results: HorizonResult[] = [];
  let firstDay = Number.POSITIVE_INFINITY;
  let lastDay = Number.NEGATIVE_INFINITY;
  const idxByPair = pairs.map((p) => new Map(p.bars.map((b, i) => [dayOf(b.t), i] as const)));
  for (const p of pairs) {
    if (p.bars.length > MIN_LOOKBACK_BARS) {
      firstDay = Math.min(firstDay, dayOf(p.bars[MIN_LOOKBACK_BARS - 1]!.t));
      lastDay = Math.max(lastDay, dayOf(p.bars.at(-1)!.t));
    }
  }
  for (const horizon of input.horizons) {
    const obs: Obs[] = [];
    for (let day = firstDay; day <= lastDay; day += 1) {
      const screened: Obs["screened"] = [];
      pairs.forEach((p, k) => {
        const i = idxByPair[k]!.get(day);
        if (i === undefined || i + 1 < MIN_LOOKBACK_BARS) return;
        const net = forwardNet(p, i, horizon, cost);
        if (net === undefined) return;
        const upto = p.bars.slice(0, i + 1); // causal: bars <= scan day only
        const last = upto.at(-1)!;
        const view: ScannedPair = { ...p, bars: upto, closeUsd: last.c, volume24hUsd: last.c * last.v };
        const e = evaluateDipRebound(view, last.t + DAY_MS, cost, input.minVolume24hUsd, CONTROL_NOTIONAL_USD);
        if (e.ok) screened.push({ productId: p.productId, status: e.pick.status, net });
      });
      if (screened.length) obs.push({ day, screened: screened.sort((a, b) => (a.productId < b.productId ? -1 : 1)) });
    }
    const scanDates = obs.filter((o) => o.screened.some((s) => s.status === "STABILIZING_CANDIDATE"));
    const drawSums = new Array<number>(input.draws).fill(0);
    const excess: number[] = [];
    const stabMeans: number[] = [];
    const randMeans: number[] = [];
    const days: number[] = [];
    const nonTrivial: number[] = [];
    let stabPicks = 0;
    let screenedPicks = 0;
    for (const o of scanDates) {
      const n = o.screened.length;
      const stab = o.screened.filter((s) => s.status === "STABILIZING_CANDIDATE");
      const k = stab.length;
      stabPicks += k;
      screenedPicks += n;
      const stabMean = stab.reduce((s, x) => s + x.net, 0) / k;
      const rng = mulberry32(fnv1a(`${input.seed}|${new Date(o.day * DAY_MS).toISOString()}|${horizon}`));
      let randSum = 0;
      for (let j = 0; j < input.draws; j += 1) {
        const pool = o.screened.map((s) => s.net);
        let m = 0;
        for (let q = 0; q < k; q += 1) {
          const pick = q + Math.floor(rng() * (n - q)); // partial Fisher-Yates: k without replacement
          [pool[q], pool[pick]] = [pool[pick]!, pool[q]!];
          m += pool[q]!;
        }
        drawSums[j]! += m / k;
        randSum += m / k;
      }
      const randMean = randSum / input.draws;
      stabMeans.push(stabMean);
      randMeans.push(randMean);
      excess.push(stabMean - randMean);
      days.push(o.day);
      if (k < n) nonTrivial.push(stabMean - randMean);
    }
    // greedy non-overlapping subset: the next scan date must start after the previous holding window (entry bar + H) has ended
    const stride = horizon + 1;
    const sub: number[] = [];
    let prev = Number.NEGATIVE_INFINITY;
    days.forEach((d, i) => {
      if (d - prev >= stride) {
        sub.push(excess[i]!);
        prev = d;
      }
    });
    const mean = (xs: readonly number[]): number | null => (xs.length ? r6(xs.reduce((s, x) => s + x, 0) / xs.length) : null);
    const all = clusterStats(excess);
    const non = clusterStats(sub);
    const perDraw = drawSums.map((s) => s / Math.max(1, scanDates.length)).sort((a, b) => a - b);
    const stabOverall = stabMeans.length ? stabMeans.reduce((s, x) => s + x, 0) / stabMeans.length : null;
    results.push({
      horizonDays: horizon,
      strideDaysNonOverlapping: stride,
      scanDateCount: scanDates.length,
      nonTrivialDateCount: nonTrivial.length,
      stabilizingPickCount: stabPicks,
      screenedInPickCount: screenedPicks,
      meanStabilizingNetReturn: mean(stabMeans),
      meanRandomControlNetReturn: mean(randMeans),
      meanDateExcessReturn: all.mean,
      dateStdError: all.stdError,
      dateTStat: all.tStat,
      ci95: all.ci95,
      nonOverlapping: { effectiveN: non.n, nonOverlappingMeanExcess: non.mean, nonOverlappingTStat: non.tStat, nonOverlappingCi95: non.ci95 },
      nonTrivialDates: clusterStats(nonTrivial),
      randomControlDrawDistribution: {
        draws: input.draws,
        mean: scanDates.length ? r6(perDraw.reduce((s, x) => s + x, 0) / perDraw.length) : null,
        p05: scanDates.length ? r6(quantile(perDraw, 0.05)) : null,
        p25: scanDates.length ? r6(quantile(perDraw, 0.25)) : null,
        p50: scanDates.length ? r6(quantile(perDraw, 0.5)) : null,
        p75: scanDates.length ? r6(quantile(perDraw, 0.75)) : null,
        p95: scanDates.length ? r6(quantile(perDraw, 0.95)) : null,
        shareOfDrawsAtLeastStabilizing: scanDates.length && stabOverall !== null ? r6(perDraw.filter((x) => x >= stabOverall).length / perDraw.length) : null,
      },
    });
  }
  return {
    kind: CONTROL_KIND,
    version: CONTROL_VERSION,
    proven: false,
    liveReady: false,
    paperOnly: true,
    zeroLiveOrders: true,
    delistedCoverage: "MISSING",
    survivorshipBiasNote: SURVIVORSHIP_BIAS_NOTE,
    asOfDailyBarUtc: new Date(asOfMs).toISOString().replace(".000Z", "Z"),
    costBps: cost,
    executionDelayBars: 1,
    minVolume24hUsd: input.minVolume24hUsd,
    notionalUsdForSlippageFloor: CONTROL_NOTIONAL_USD,
    spreadFloorPct: 0.002,
    seed: input.seed,
    draws: input.draws,
    horizonsDays: [...input.horizons],
    pairsInUniverse: pairs.length,
    firstScanDateUtc: Number.isFinite(firstDay) ? new Date(firstDay * DAY_MS).toISOString().slice(0, 10) : null,
    lastScanDateUtc: Number.isFinite(lastDay) ? new Date(lastDay * DAY_MS).toISOString().slice(0, 10) : null,
    method:
      "Signal = exact live Lane 1 screen on completed daily bars <= scan day; entry = open of the next bar; exit = close H days after entry; net = gross - round-trip fee - fallback spread (20 bps) - size-dependent slippage floor. " +
      "Random control = k picks without replacement from the same screened-in set (STABILIZING union FALLING_KNIFE) on the same date, same H, seeded FNV-1a/mulberry32, averaged over draws. " +
      "Inference is clustered by scan date (one observation per date); the non-overlapping subset uses stride H + 1 days.",
    results,
  };
}

export function assertControlReport(value: unknown): ControlReport {
  const r = value as ControlReport;
  if (!r || r.kind !== CONTROL_KIND || r.version !== CONTROL_VERSION) return refuse("control:kind");
  if (r.proven !== false || r.liveReady !== false || r.paperOnly !== true || r.zeroLiveOrders !== true || r.delistedCoverage !== "MISSING") return refuse("control:stamps");
  if (r.survivorshipBiasNote !== SURVIVORSHIP_BIAS_NOTE) return refuse("control:survivorship-note");
  if (!(r.costBps >= 50) || r.executionDelayBars !== 1 || !Array.isArray(r.results)) return refuse("control:floors");
  for (const h of r.results) if (h.nonOverlapping.effectiveN > h.scanDateCount || h.nonTrivialDateCount > h.scanDateCount) return refuse("control:clustering");
  return r;
}

const p = (x: number | null, d = 2): string => (x === null ? "n/a" : `${(x * 100).toFixed(d)}%`);
const ci = (c: { low: number; high: number } | null): string => (c ? `[${p(c.low)}, ${p(c.high)}]` : "n/a");
const num = (x: number | null): string => (x === null ? "n/a" : x.toFixed(2));

export function renderControlMarkdown(r: ControlReport): string {
  const L: string[] = [
    "# PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS",
    "",
    `## Lane 1 random-selection control, as of ${r.asOfDailyBarUtc}`,
    "",
    `> **${r.survivorshipBiasNote}**`,
    "",
    `- proven: false, liveReady: false, delistedCoverage: MISSING, zero live orders`,
    `- Settings: cost ${r.costBps} bps per side, execution delay 1 bar, min 24h volume $${r.minVolume24hUsd.toLocaleString("en-US")}, seed ${r.seed}, ${r.draws} draws per date, ${r.pairsInUniverse} pairs, scan dates ${r.firstScanDateUtc ?? "n/a"} .. ${r.lastScanDateUtc ?? "n/a"}`,
    `- Method: ${r.method}`,
    "",
    "### Date-clustered results (excess = stabilizing mean minus matched-count random-control mean, one number per scan date)",
    "",
    "| H (days) | Scan dates | Non-trivial dates (1<=k<n) | Stabilizing net | Random control net | Mean date excess | Std error | t-stat | 95% CI | Non-overlap N | Non-overlap excess | Non-overlap t | Non-overlap 95% CI |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |",
    ...r.results.map((h) => `| ${h.horizonDays} | ${h.scanDateCount} | ${h.nonTrivialDateCount} | ${p(h.meanStabilizingNetReturn)} | ${p(h.meanRandomControlNetReturn)} | ${p(h.meanDateExcessReturn)} | ${p(h.dateStdError)} | ${num(h.dateTStat)} | ${ci(h.ci95)} | ${h.nonOverlapping.effectiveN} | ${p(h.nonOverlapping.nonOverlappingMeanExcess)} | ${num(h.nonOverlapping.nonOverlappingTStat)} | ${ci(h.nonOverlapping.nonOverlappingCi95)} |`),
    "",
    "### Non-trivial dates only and random-control draw distribution",
    "",
    "| H (days) | Non-trivial N | Mean excess | t-stat | 95% CI | Control draws mean | p05 | p50 | p95 | Share of draws >= stabilizing |",
    "| ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: |",
    ...r.results.map((h) => `| ${h.horizonDays} | ${h.nonTrivialDates.n} | ${p(h.nonTrivialDates.mean)} | ${num(h.nonTrivialDates.tStat)} | ${ci(h.nonTrivialDates.ci95)} | ${p(h.randomControlDrawDistribution.mean)} | ${p(h.randomControlDrawDistribution.p05)} | ${p(h.randomControlDrawDistribution.p50)} | ${p(h.randomControlDrawDistribution.p95)} | ${h.randomControlDrawDistribution.shareOfDrawsAtLeastStabilizing === null ? "n/a" : p(h.randomControlDrawDistribution.shareOfDrawsAtLeastStabilizing, 1)} |`),
    "",
    "_Daily scan dates overlap in time and share regime / market moves, so the plain date t-stat is optimistic; trust the non-overlapping row more. A CI that includes 0 means no demonstrated edge over picking randomly among the screened-in pairs. Nothing here is proven._",
    "",
  ];
  return `${L.join("\n")}\n`;
}

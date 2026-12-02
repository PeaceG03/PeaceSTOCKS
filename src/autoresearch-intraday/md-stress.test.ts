/**
 * Dev-only stress diagnostic (md-stress.ts + stress-cli.ts): closed-form outlier maths, cost / delay floors and
 * monotonicity, leave-one-fold-out and monthly grouping, and an end-to-end run on a linked synthetic multi-day
 * cache with aggregate-only hygiene assertions. Synthetic anonymous slots only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoresearchIntradayMain } from "../autoresearch-intraday-cli";
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { mulberry32 } from "../autoresearch/mutator";
import { saveIntradayColumnar } from "./columnar";
import { SESSIONS_PER_YEAR } from "./constants";
import { evaluateMdSpec, mdEmbargoBars, mdFolds } from "./md-evaluator";
import { computeMdFeatures } from "./md-features";
import { MD_SEED_TEMPLATES } from "./md-seeds";
import { hashMdSpec } from "./md-spec";
import {
  annualizedSharpe,
  assertStressReportHonest,
  dropTopDays,
  formatStressSummary,
  lofoAnalysis,
  monthlyAnalysis,
  outlierAnalysis,
  resolveStressGrid,
  runMdStress,
  validateStressCandidates,
  winsorize,
  type MdStressReport,
} from "./md-stress";
import { candidatesFromJson, candidatesFromTrialsJsonl, seedCandidates, stressMain } from "./stress-cli";
import { linkedRandomColumnar } from "./test-fixtures";

const ANN = Math.sqrt(SESSIONS_PER_YEAR);
/** Closed-form Sharpe from the three sufficient sums (independent of the module's `moments`). */
const sharpeFromSums = (m: number, T: number, Q: number): number => {
  const sd = Math.sqrt((Q - (T * T) / m) / (m - 1));
  return sd > 0 ? (T / m / sd) * ANN : 0;
};
const close = (a: number, b: number, eps = 1e-9): void => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);
const shuffled = <T>(xs: readonly T[], seed: number): T[] => {
  const rng = mulberry32(seed);
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
};

// ---------------------------------------------------------------------------------------------------------------
// 1. Synthetic outlier-day series with exact closed-form expectations
// ---------------------------------------------------------------------------------------------------------------

const a = 0.001;
const S1 = 0.05;
const S2 = 0.03;
const S3 = 0.02;
// 47 x (+a), 47 x (-a), 3 zeros, 3 spikes: n = 100, base sums to zero.
const SERIES = shuffled([...Array<number>(47).fill(a), ...Array<number>(47).fill(-a), 0, 0, 0, S1, S2, S3], 5);
const Q0 = 94 * a * a;

test("outlier maths: dropping the top 1 / 3 / 5 days collapses excessEwSharpe exactly as the closed form says", () => {
  assert.equal(SERIES.length, 100);
  const o = outlierAnalysis(SERIES);
  const base = sharpeFromSums(100, S1 + S2 + S3, Q0 + S1 * S1 + S2 * S2 + S3 * S3);
  close(o.baseline.excessEwSharpe, base);
  close(annualizedSharpe(SERIES), base);
  assert.ok(base > 2, `spike-dominated baseline looks great (${base})`);
  close(o.baseline.excessEwMeanBps, ((S1 + S2 + S3) / 100) * 1e4);
  // drop 1: removes S1 only
  const [d1, d3, d5] = o.dropTop;
  assert.deepEqual(o.dropTop.map((d) => d.dropped), [1, 3, 5]);
  close(d1!.excessEwSharpe, sharpeFromSums(99, S2 + S3, Q0 + S2 * S2 + S3 * S3));
  close(d1!.excessEwMeanBps, ((S2 + S3) / 99) * 1e4);
  close(d1!.droppedExcessBps, S1 * 1e4);
  // drop 3: removes every spike -> zero mean, exactly zero Sharpe
  close(d3!.excessEwSharpe, 0);
  close(d3!.excessEwMeanBps, 0);
  assert.equal(d3!.sessions, 97);
  close(d3!.fractionOfTotalExcessReturn!, 1);
  close(d3!.sharpeRetained!, 0);
  // drop 5: the 3 spikes + the 2 largest remaining (+a, +a): the rest sums to -2a
  close(d5!.excessEwSharpe, sharpeFromSums(95, -2 * a, Q0 - 2 * a * a));
  assert.ok(d5!.excessEwSharpe < 0 && d5!.excessEwMeanBps < 0);
  close(d5!.fractionOfTotalExcessReturn!, (S1 + S2 + S3 + 2 * a) / (S1 + S2 + S3));
  // shares of total excess
  close(o.top1DayShare!, S1 / (S1 + S2 + S3));
  close(o.top3DaysShare!, 1);
  close(o.top5DaysShare!, (S1 + S2 + S3 + 2 * a) / (S1 + S2 + S3));
  close(o.maxSingleDayExcessBps, S1 * 1e4);
  close(o.minSingleDayExcessBps, -a * 1e4);
  assert.equal(o.totalExcessPositive, true);
  close(o.totalExcessBps, (S1 + S2 + S3) * 1e4);
});

test("outlier maths: upper-tail winsorization at 1% / 2% (nearest rank) matches the closed form; symmetric == upper when the lower tail is flat", () => {
  const o = outlierAnalysis(SERIES);
  const [w1, w2] = o.winsorUpper;
  // n = 100, 1%: cap = 99th smallest... = S2 (second largest); S1 -> S2
  close(w1!.excessEwSharpe, sharpeFromSums(100, 2 * S2 + S3, Q0 + 2 * S2 * S2 + S3 * S3));
  close(w1!.upperCapBps, S2 * 1e4);
  assert.equal(w1!.clippedSessions, 1);
  // 2%: cap = S3; S1, S2 -> S3
  close(w2!.excessEwSharpe, sharpeFromSums(100, 3 * S3, Q0 + 3 * S3 * S3));
  close(w2!.upperCapBps, S3 * 1e4);
  assert.equal(w2!.clippedSessions, 2);
  assert.ok(w2!.excessEwMeanBps < w1!.excessEwMeanBps && w1!.excessEwMeanBps < o.baseline.excessEwMeanBps, "capping spikes lowers the mean");
  assert.equal(w1!.lowerFloorBps, null);
  const [s1w, s2w] = o.winsorSymmetric;
  close(s1w!.excessEwSharpe, w1!.excessEwSharpe);
  close(s2w!.excessEwSharpe, w2!.excessEwSharpe);
  assert.equal(s1w!.lowerFloorBps, -a * 1e4);
});

test("outlier maths: symmetric winsorization also floors the lower tail; upper-only leaves it; bad pct refused; order does not matter", () => {
  // 100 values: 98 zeros, one +0.04 and one -0.04 -> 1%: cap = 0 (99th smallest), floor = 0 (2nd smallest)
  const xs = shuffled([...Array<number>(98).fill(0), 0.04, -0.04], 3);
  const up = winsorize(xs, 1, false);
  const sym = winsorize(xs, 1, true);
  close(up.excessEwSharpe, sharpeFromSums(100, -0.04, 0.0016));
  assert.equal(up.clippedSessions, 1);
  close(sym.excessEwMeanBps, 0);
  assert.equal(sym.clippedSessions, 2);
  const low = [...Array<number>(98).fill(0.001), 0.001, -0.5];
  assert.ok(winsorize(low, 1, true).excessEwMeanBps > winsorize(low, 1, false).excessEwMeanBps, "symmetric lifts the lower outlier, upper-only does not");
  assert.throws(() => winsorize(xs, 0, false), /INTRADAY_STRESS_REFUSED:winsor-pct/u);
  assert.throws(() => winsorize(xs, 1.5, false), /INTRADAY_STRESS_REFUSED:winsor-pct/u);
  const round = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "number" ? Number(x.toPrecision(9)) : x));
  assert.equal(round(outlierAnalysis(SERIES)), round(outlierAnalysis([...SERIES].reverse())));
});

test("outlier maths: non-positive total excess -> null shares / fractions (explicit flag), never a nonsense ratio; tiny series are safe", () => {
  const xs = [...Array<number>(19).fill(-0.01), 0.001];
  const o = outlierAnalysis(xs);
  assert.equal(o.totalExcessPositive, false);
  assert.equal(o.top1DayShare, null);
  assert.equal(o.top3DaysShare, null);
  assert.equal(o.top5DaysShare, null);
  assert.ok(o.dropTop.every((d) => d.fractionOfTotalExcessReturn === null));
  assert.equal(o.dropTop[0]!.sharpeRetained, null, "baseline Sharpe <= 0 -> no retained fraction");
  const tiny = dropTopDays([0.01, 0.02], 5);
  assert.equal(tiny.sessions, 0);
  assert.equal(tiny.excessEwSharpe, 0);
  assert.equal(outlierAnalysis([]).maxSingleDayExcessBps, 0);
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Cost / delay floors and monotonicity
// ---------------------------------------------------------------------------------------------------------------

const DATA = linkedRandomColumnar({ sessions: 80, slots: 30, seed: 21, halfDayEvery: 17, driftScale: 0.0004 });
const FEATURES = computeMdFeatures(DATA);
const SEEDS = seedCandidates();
const pick = (...names: string[]) => SEEDS.filter((c) => names.includes(c.label));

test("grid floors: cost < 15 and delay < 3 (or > 12) are refused; the default grid is 3 x 2; axes are sorted and unique", () => {
  assert.throws(() => resolveStressGrid([14.99]), /INTRADAY_STRESS_REFUSED:cost-below-15bps/u);
  assert.throws(() => resolveStressGrid([10, 15]), /INTRADAY_STRESS_REFUSED:cost-below-15bps/u);
  assert.throws(() => resolveStressGrid([5]), /AUTORESEARCH_COST_FLOOR/u);
  assert.throws(() => resolveStressGrid([15], [2]), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
  assert.throws(() => resolveStressGrid([15], [13]), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
  assert.throws(() => resolveStressGrid([15, 15]), /costs-duplicate/u);
  assert.throws(() => resolveStressGrid([]), /costs-count/u);
  assert.throws(() => resolveStressGrid([Number.NaN]), /AUTORESEARCH_COST_FLOOR/u);
  assert.deepEqual(resolveStressGrid(), { costs: [15, 25, 35], delays: [3, 6] });
  assert.deepEqual(resolveStressGrid([35, 15], [6, 3]), { costs: [15, 35], delays: [3, 6] });
  assert.throws(() => runMdStress(DATA, pick("mom_5d_10d_weekly"), { costs: [10] }), /INTRADAY_STRESS_REFUSED:cost-below-15bps/u);
  assert.throws(() => runMdStress(DATA, pick("mom_5d_10d_weekly"), { delays: [2] }), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
});

test("grid: 6 cells per candidate, embargo 391 + delay + 2 (396 / 399), the (15, 3) cell IS the baseline, higher cost lowers net return on an active strategy", () => {
  const report = runMdStress(DATA, pick("mom_5d_10d_weekly", "voladj_mom_10d"), { features: FEATURES });
  assert.equal(report.candidateResults.length, 2);
  for (const c of report.candidateResults) {
    const cells = c.sensitivity.cells;
    assert.equal(cells.length, 6);
    assert.deepEqual(cells.map((x) => [x.costBpsPerSide, x.executionDelayBars]), [[15, 3], [15, 6], [25, 3], [25, 6], [35, 3], [35, 6]]);
    for (const x of cells) assert.equal(x.embargoBars, mdEmbargoBars(x.executionDelayBars));
    assert.deepEqual([cells[0]!.embargoBars, cells[1]!.embargoBars], [396, 399]);
    const { perFoldExcessEwSharpe, excessEwSkew, excessEwKurtosis, meanInvestedWeight, activeSessionFraction, totalTrades, ...baseCell } = c.baseline;
    assert.deepEqual(baseCell, cells[0]);
    assert.equal(perFoldExcessEwSharpe.length, 5);
    assert.ok(Number.isFinite(excessEwSkew) && Number.isFinite(excessEwKurtosis) && meanInvestedWeight >= 0 && activeSessionFraction >= 0 && totalTrades > 0);
    for (const delay of [3, 6]) {
      const col = cells.filter((x) => x.executionDelayBars === delay);
      assert.ok(col[0]!.meanNetBpsPerDay > col[1]!.meanNetBpsPerDay && col[1]!.meanNetBpsPerDay > col[2]!.meanNetBpsPerDay, `net falls with cost @delay ${delay}`);
      assert.ok(col[0]!.meanCostBpsPerSession < col[1]!.meanCostBpsPerSession && col[1]!.meanCostBpsPerSession < col[2]!.meanCostBpsPerSession, "cost drag rises with cost");
    }
    const worst = cells.reduce((m, x) => (x.excessEwSharpe < m.excessEwSharpe ? x : m));
    assert.equal(c.sensitivity.worstCellExcessEwSharpe, worst.excessEwSharpe);
    assert.equal(c.sensitivity.cellsWithPositiveExcess, cells.filter((x) => x.excessEwMeanBps > 0).length);
  }
});

test("no duplicate simulator logic: every baseline / cell number equals the real evaluator, and md-stress.ts never imports the simulator", () => {
  const [spec] = pick("mom_5d_10d_weekly");
  const report = runMdStress(DATA, [spec!], { features: FEATURES, costs: [15, 25], delays: [3, 6] });
  const c = report.candidateResults[0]!;
  for (const cell of c.sensitivity.cells) {
    const m = evaluateMdSpec(DATA, spec!.spec, { costBpsPerSide: cell.costBpsPerSide, executionDelayBars: cell.executionDelayBars, untradedClosePenaltyBps: 50 }, FEATURES).metrics;
    assert.equal(cell.excessEwSharpe, m.excessEwSharpe);
    assert.equal(cell.excessEwMeanBps, m.excessEwMeanBps);
    assert.equal(cell.sharpeNet, m.sharpeNet);
    assert.equal(cell.maxDrawdown, m.maxDrawdownNet);
    assert.equal(cell.sessions, m.sessions);
  }
  const m0 = evaluateMdSpec(DATA, spec!.spec, {}, FEATURES).metrics;
  assert.equal(c.outliers.baseline.excessEwSharpe, m0.excessEwSharpe, "re-sliced series reproduces the evaluator Sharpe");
  assert.ok(Math.abs(c.outliers.baseline.excessEwMeanBps - m0.excessEwMeanBps) < 1e-9);
  assert.deepEqual(c.baseline.perFoldExcessEwSharpe, m0.multiDay.foldExcessEwSharpe);
  assert.equal(c.baseline.totalTrades, m0.totalTrades);
  assert.equal(c.strategyHash, hashMdSpec(spec!.spec));
  const src = readFileSync(new URL("./md-stress.ts", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from "\.\/md-simulator"|simulateMdWindow|from "\.\/loop"|from "\.\/ledger"/u);
});

test("candidates: every spec is validated and hashed; bad specs, labels, duplicates and engine keys are refused", () => {
  const good = SEEDS[0]!;
  assert.equal(validateStressCandidates([good])[0]!.strategyHash, hashMdSpec(good.spec));
  assert.throws(() => validateStressCandidates([]), /candidate-count/u);
  assert.throws(() => validateStressCandidates([good, good]), /duplicate-label/u);
  assert.throws(() => validateStressCandidates([good, { label: "other", spec: good.spec }]), /duplicate-spec/u);
  assert.throws(() => validateStressCandidates([{ label: "has space", spec: good.spec }]), /label:0/u);
  assert.throws(() => validateStressCandidates([{ label: "PROVEN-x", spec: good.spec }]), /label:0/u);
  assert.throws(() => validateStressCandidates([{ label: "ok", spec: { ...good.spec, costBpsPerSide: 1 } as never }]), /INTRADAY_SPEC_INVALID:md/u);
  assert.throws(() => validateStressCandidates([{ label: "ok", spec: { ...good.spec, version: 1 } as never }]), /INTRADAY_SPEC_INVALID:md/u);
  assert.throws(() => validateStressCandidates(Array.from({ length: 33 }, (_, i) => ({ label: `c${i}`, spec: good.spec }))), /candidate-count:33/u);
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Leave-one-fold-out and monthly stability
// ---------------------------------------------------------------------------------------------------------------

test("LOFO: dropping fold k removes exactly that fold's sessions and re-scores the rest; the lucky fold is identified", () => {
  const rng = mulberry32(9);
  const foldOf = [0, 1, 2, 3, 4].flatMap((k) => Array<number>(6).fill(k));
  const ex = foldOf.map((k) => (k === 2 ? 0.004 : 0.0002) + 0.002 * (rng() - 0.5));
  const net = ex.map((e) => e + 0.0003);
  const l = lofoAnalysis(net, ex, foldOf);
  assert.equal(l.entries.length, 5);
  for (const e of l.entries) {
    const keepEx = ex.filter((_, i) => foldOf[i] !== e.droppedFoldIndex);
    const T = keepEx.reduce((s, v) => s + v, 0);
    const Q = keepEx.reduce((s, v) => s + v * v, 0);
    assert.equal(e.sessions, 24);
    close(e.excessEwSharpe, sharpeFromSums(24, T, Q));
    close(e.excessEwMeanBps, (T / 24) * 1e4);
    close(e.sharpeNet, annualizedSharpe(net.filter((_, i) => foldOf[i] !== e.droppedFoldIndex)));
    assert.ok(e.maxDrawdown >= 0 && e.maxDrawdown < 1);
  }
  assert.equal(l.worstDroppedFoldIndex, 2, "removing the lucky fold hurts most");
  assert.equal(l.minLofoExcessEwSharpe, Math.min(...l.entries.map((e) => e.excessEwSharpe)));
  assert.ok(l.minLofoSharpeRetained! > 0 && l.minLofoSharpeRetained! < 1);
  assert.throws(() => lofoAnalysis([1], [1, 2], [0]), /lofo-length-mismatch/u);
  assert.equal(lofoAnalysis([], [], []).worstDroppedFoldIndex, -1);
});

test("monthly: sessions are grouped by the YYYY-MM prefix of the session date; month boundaries and positive-month counts are exact", () => {
  const dates = ["2025-01-30", "2025-01-31", "2025-02-03", "2025-02-28", "2025-03-03", "2025-03-04", "2024-12-31"];
  const ex = [0.002, 0.004, -0.001, -0.003, 0.001, 0.003, 0.0];
  const net = ex.map((e) => e + 0.001);
  const m = monthlyAnalysis(dates, net, ex);
  assert.deepEqual(m.months.map((x) => [x.month, x.sessions]), [["2024-12", 1], ["2025-01", 2], ["2025-02", 2], ["2025-03", 2]]);
  close(m.months[1]!.meanExcessEwBps, 30);
  close(m.months[1]!.meanNetBps, 40);
  close(m.months[2]!.meanExcessEwBps, -20);
  close(m.months[1]!.excessEwSharpe, sharpeFromSums(2, 0.006, 0.002 ** 2 + 0.004 ** 2));
  assert.equal(m.months[0]!.excessEwSharpe, 0, "a single session has no Sharpe");
  assert.equal(m.totalMonths, 4);
  assert.equal(m.positiveMonths, 2);
  assert.equal(m.positiveMonthFraction, 0.5);
  assert.throws(() => monthlyAnalysis(["2025-1-01"], [0], [0]), /monthly-date/u);
  assert.throws(() => monthlyAnalysis(["2025-01-01"], [0, 1], [0]), /monthly-length-mismatch/u);
});

// ---------------------------------------------------------------------------------------------------------------
// 4. End to end on the linked synthetic multi-day cache + aggregate-only hygiene
// ---------------------------------------------------------------------------------------------------------------

function assertHygiene(report: MdStressReport, raw: string): void {
  assert.equal(report.zone, "dev");
  assert.equal(report.heldOutEvaluated, false);
  assert.equal(report.delistedCoverage, "MISSING");
  assert.equal(report.survivorshipDisclosure, true);
  assert.equal(report.exploratoryOnly, true);
  assert.equal(report.proven, false);
  assert.equal(report.cacheVersion, 3);
  assert.equal(report.costFloorBps, 15);
  assert.equal(report.delayFloorBars, 3);
  assert.equal(report.untradedClosePenaltyBps, 50);
  assert.ok(report.developmentTo < "2026-08-27" && report.heldOut.from === "2026-08-27");
  assert.match(report.note, /NOT holdout validation/u);
  assertAutoresearchArtifactAggregateOnly(JSON.parse(raw));
  assertStressReportHonest(report);
  assert.doesNotMatch(raw, /SYN\d|securityId|ticker|symbol|figi|"ids"|"open"|"close"|"price"|"daily"|"series"|"returns"|"weights"/iu);
  assert.doesNotMatch(raw, /\bPROVEN\b/u);
  assert.doesNotMatch(raw, /"heldOutEvaluated":\s*true/u);
  // every array stays tiny (aggregate-only: <= 64 entries, no per-session series)
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      assert.ok(v.length <= 64);
      v.forEach(walk);
    } else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(report);
  // no date after the dev window leaks anywhere
  for (const m of raw.matchAll(/\d{4}-\d{2}-\d{2}/gu)) assert.ok(m[0] <= "2026-08-26" || m[0] === "2026-08-27" || m[0] === "2026-11-20", m[0]);
}

test("end to end: 12 seeds on the linked synthetic cache -> full aggregate-only report (outliers, grid, LOFO, months), folds/sessions consistent", () => {
  const report = runMdStress(DATA, SEEDS, { features: FEATURES });
  const raw = JSON.stringify(report);
  assertHygiene(report, raw);
  assert.equal(report.candidateCount, 12);
  assert.equal(report.devSessions, 80);
  const windows = mdFolds(FEATURES, DATA.sessionCount, mdEmbargoBars(3));
  const evaluated = windows.reduce((s, w) => s + w.toSession - w.fromSession + 1, 0);
  assert.equal(report.evaluatedSessions, evaluated);
  for (const c of report.candidateResults) {
    assert.equal(c.baseline.sessions, evaluated);
    assert.equal(c.outliers.baseline.sessions, evaluated);
    assert.equal(c.lofo.entries.length, 5);
    windows.forEach((w, k) => assert.equal(c.lofo.entries[k]!.sessions, evaluated - (w.toSession - w.fromSession + 1), `LOFO fold ${k} drops exactly its sessions`));
    assert.equal(c.monthly.months.reduce((s, m) => s + m.sessions, 0), evaluated, "every evaluated session is in exactly one month");
    assert.ok(c.monthly.months.every((m) => /^\d{4}-\d{2}$/u.test(m.month)));
    assert.equal(c.monthly.totalMonths, c.monthly.months.length);
    assert.ok(c.outliers.maxSingleDayExcessBps >= c.outliers.minSingleDayExcessBps);
    assert.equal(c.outliers.dropTop.length, 3);
    assert.equal(c.outliers.winsorUpper.length, 2);
    assert.ok(["EXPLORATORY_KEEP", "EXPLORATORY_REVERT", "EXPLORATORY_REJECT_GATE"].includes(c.baseline.decision));
    assert.equal(c.baseline.decision === "EXPLORATORY_REJECT_GATE", c.baseline.gateFailures.length > 0);
  }
  const lines = formatStressSummary(report);
  assert.equal(lines.length, 13);
  assert.doesNotMatch(lines.join("\n"), /\bPROVEN\b/u);
  // deterministic
  assert.equal(JSON.stringify(runMdStress(DATA, SEEDS, { features: FEATURES })), raw);
});

test("end to end: honesty check refuses tampered stamps and leaked keys", () => {
  const report = runMdStress(DATA, pick("mom_5d_10d_weekly"), { features: FEATURES, costs: [15], delays: [3] });
  assertStressReportHonest(report);
  assert.throws(() => assertStressReportHonest({ ...report, heldOutEvaluated: true as never }), /honesty-stamps/u);
  assert.throws(() => assertStressReportHonest({ ...report, delistedCoverage: "PRESENT" as never }), /honesty-stamps/u);
  assert.throws(() => assertStressReportHonest({ ...report, proven: true as never }), /honesty-stamps/u);
  assert.throws(() => assertStressReportHonest({ ...report, cacheVersion: 2 }), /floor-stamps/u);
  assert.throws(() => assertStressReportHonest({ ...report, note: "status PROVEN" }), /proven/u);
  assert.throws(() => assertStressReportHonest({ ...(report as object), tickers: ["X"] } as never), /AGGREGATE_ONLY_LEAK|AUTORESEARCH/u);
  assert.throws(() => assertStressReportHonest({ ...(report as object), series: [1, 2] } as never), /AUTORESEARCH_AGGREGATE_ONLY|AGGREGATE/u);
});

test("CLI: seeds / JSON array / trials.jsonl + --trial-seqs select candidates; floors and unsafe args refused; report written and re-checked aggregate-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "md-stress-"));
  try {
    const cache = join(dir, "cache");
    saveIntradayColumnar(cache, DATA);
    // 1) a real multi-day run produces a trials.jsonl to select from
    const ld = join(dir, "ld");
    await autoresearchIntradayMain(["run", "--cache", cache, "--ledger-dir", ld, "--out", join(dir, "run.json"), "--max-trials", "14"], { log: () => {} });
    const trials = join(dir, "new-trials.jsonl");
    writeFileSync(trials, readFileSync(join(ld, "trials.jsonl"), "utf8"));
    const lines: string[] = [];
    const out1 = join(dir, "sub", "stress-trials.json");
    const r1 = await stressMain(["--cache", cache, "--specs", trials, "--trial-seqs", "3,12", "--out", out1, "--costs", "15,25", "--delays", "3,6"], { log: (s) => lines.push(s) });
    assert.deepEqual(r1.candidateResults.map((c) => c.label), ["trial-3", "trial-12"]);
    assert.equal(r1.candidateResults[0]!.sensitivity.cells.length, 4);
    const raw1 = readFileSync(out1, "utf8");
    assertHygiene(JSON.parse(raw1) as MdStressReport, raw1);
    assert.ok(lines.length >= 4 && lines.at(-1)!.includes("heldOutEvaluated=false"));
    const ledgerRows = readFileSync(trials, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { trialSeq: number; strategyHash: string });
    assert.equal(r1.candidateResults[1]!.strategyHash, ledgerRows[12]!.strategyHash);
    // 2) JSON array of { label, spec }
    const specsFile = join(dir, "cands.json");
    writeFileSync(specsFile, JSON.stringify(SEEDS.slice(0, 2)));
    const out2 = join(dir, "stress-json.json");
    const r2 = await stressMain(["--cache", cache, "--specs", specsFile, "--out", out2, "--costs", "15", "--delays", "3"], { log: () => {} });
    assert.deepEqual(r2.candidateResults.map((c) => c.label), SEEDS.slice(0, 2).map((c) => c.label));
    assert.equal(r2.candidateResults[0]!.sensitivity.cells.length, 1);
    // { candidates: [...] } wrapper
    assert.equal(candidatesFromJson(JSON.stringify({ candidates: SEEDS.slice(0, 1) })).length, 1);
    // 3) the seeds keyword = the 12-seed benchmark
    const out3 = join(dir, "stress-seeds.json");
    const r3 = await stressMain(["--cache", cache, "--specs", "seeds", "--out", out3, "--costs", "15", "--delays", "3"], { log: () => {} });
    assert.equal(r3.candidateCount, MD_SEED_TEMPLATES.length);
    // refusals
    const base = ["--cache", cache, "--specs", "seeds", "--out", join(dir, "x.json")];
    await assert.rejects(stressMain([...base, "--costs", "10"], { log: () => {} }), /cost-below-15bps/u);
    await assert.rejects(stressMain([...base, "--delays", "2"], { log: () => {} }), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
    await assert.rejects(stressMain([...base, "--costs", "abc"], { log: () => {} }), /INTRADAY_ARG:costs/u);
    await assert.rejects(stressMain([...base, "--trial-seqs", "1"], { log: () => {} }), /trial-seqs-with-seeds/u);
    await assert.rejects(stressMain([...base, "--holdout"], { log: () => {} }), /INTRADAY_ARG:refused/u);
    await assert.rejects(stressMain([...base, "2026-09-01"], { log: () => {} }), /INTRADAY_REFUSED_HOLDOUT/u);
    await assert.rejects(stressMain(["--cache", join(process.cwd(), "cache"), "--specs", "seeds", "--out", join(dir, "y.json")], { log: () => {} }), /./u);
    await assert.rejects(stressMain(["--cache", cache, "--specs", specsFile, "--trial-seqs", "1", "--out", join(dir, "z.json")], { log: () => {} }), /trial-seqs-needs-jsonl/u);
    assert.throws(() => candidatesFromTrialsJsonl(readFileSync(trials, "utf8"), [9999]), /trial-not-found:9999/u);
    // a tampered strategyHash is refused
    const rows = readFileSync(trials, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    rows[2]!.strategyHash = "0".repeat(64);
    assert.throws(() => candidatesFromTrialsJsonl(rows.map((r) => JSON.stringify(r)).join("\n"), [2]), /trial-hash-mismatch:2/u);
    // a missing / non-string / empty strategyHash fails closed (it is never silently skipped)
    for (const missing of [undefined, null, 5, "", {}] as const) {
      const row = { ...rows[2]! } as Record<string, unknown>;
      if (missing === undefined) delete row.strategyHash;
      else row.strategyHash = missing;
      assert.throws(() => candidatesFromTrialsJsonl(JSON.stringify(row), [2]), /trial-hash-missing:2/u, String(missing));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docs + package script: the design doc documents the dev-only stress diagnostic and package.json exposes the CLI", () => {
  const doc = readFileSync(new URL("../../docs/AUTORESEARCH_INTRADAY_DESIGN.md", import.meta.url), "utf8");
  for (const needle of [/md-stress/u, /stress-cli/u, /leave-one-fold-out/iu, /winsor/iu, /autoresearch-intraday-stress/u, /not holdout validation/iu]) assert.match(doc, needle);
  const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
  assert.equal(pkg.scripts["autoresearch:intraday-stress"], "tsx src/autoresearch-intraday/stress-cli.ts");
});

// eq_intraday_10m_v1: frozen spec, NY time, causal signal/exit/stop, costs, skip accounting, controls, statistics, gates, data guards, CLI and workflow policy.
// PAPER / RESEARCH ONLY: synthetic fixtures only; nothing here reads R2 or any sealed window.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertDispatchOnly, workflowCode, workflowJobs } from "../autoresearch-workflow-policy";
import { encodeReplyDust, nodeReplyDustBackend } from "../reply-dust";
import { pairRangeForDate } from "../tenmin-history";
import { US_EQUITY_MARKET_CALENDAR } from "../us-calendar";
import { assertOutDirSafe, checkReport, main, runDev } from "./cli";
import { buildDays, calendarSessions, computeMetrics, controlA, decideStatus, evaluateSymbol, skipRateExceeds, type DailyData, type GateMetrics, type TenMinDay } from "./control";
import { allowListedTenMinStore, assertDevEnd, FileReadStore, loadDaily, loadTenMin, parseResultsBeforeCutoff, rangesForWindow, type ReadStore } from "./data";
import { barNameOf, hhmmOf, nyLocalToUtcMs, nyParts } from "./ny-time";
import { perSideCost, r1Of, rpOf, simulateDay, type Bar, type DayInput, type DayResult } from "./simulator";
import { FROZEN_SPEC, FROZEN_SPEC_HASH, assertFrozenSpec, specHashOf } from "./spec";
import { blockBootstrapCi, fnv1a, mdeEx, mean, mulberry32, neweyWestDifference, neweyWestMean, normalCdf, sampleSd } from "./stats";

const Z = (s: string): number => Date.parse(s);

test("spec: canonical hash is deterministic and pinned; dev window, spent window and holdout are disjoint", () => {
  assert.equal(specHashOf(FROZEN_SPEC), FROZEN_SPEC_HASH);
  assert.equal(assertFrozenSpec(), FROZEN_SPEC_HASH);
  assert.equal(specHashOf(JSON.parse(JSON.stringify(FROZEN_SPEC))), FROZEN_SPEC_HASH);
  assert.notEqual(specHashOf({ ...FROZEN_SPEC, version: 2 }), FROZEN_SPEC_HASH);
  assert.equal(FROZEN_SPEC.proven, false);
  assert.equal(FROZEN_SPEC.liveReady, false);
  assert.equal(FROZEN_SPEC.sealedHoldoutTouched, false);
  assert.equal(FROZEN_SPEC.split.devEndDate, "2026-08-26");
  assert.ok(FROZEN_SPEC.split.sealedHoldoutFrom > FROZEN_SPEC.split.spentEquitiesWindows[0]!.to);
  assert.equal(FROZEN_SPEC.controls.a.seed, 20261203);
  assert.equal(FROZEN_SPEC.controls.a.draws, 10_000);
});

test("America/New_York: EST, EDT, spring-forward, fall-back, early-close days; bars are named by START time", () => {
  assert.equal(nyParts(Z("2025-01-15T14:50:00Z")).offsetMinutes, -300); // EST
  assert.equal(nyLocalToUtcMs("2025-01-15", "09:50"), Z("2025-01-15T14:50:00Z"));
  assert.equal(nyParts(Z("2025-07-15T13:50:00Z")).offsetMinutes, -240); // EDT
  assert.equal(nyLocalToUtcMs("2025-07-15", "09:50"), Z("2025-07-15T13:50:00Z"));
  // spring forward 2025-03-09 02:00 EST -> 03:00 EDT
  assert.deepEqual([nyParts(Z("2025-03-09T06:59:59Z")).minutes, nyParts(Z("2025-03-09T06:59:59Z")).offsetMinutes], [119, -300]);
  assert.deepEqual([nyParts(Z("2025-03-09T07:00:00Z")).minutes, nyParts(Z("2025-03-09T07:00:00Z")).offsetMinutes], [180, -240]);
  assert.equal(nyLocalToUtcMs("2025-03-07", "15:30"), Z("2025-03-07T20:30:00Z")); // Friday before: EST
  assert.equal(nyLocalToUtcMs("2025-03-10", "15:30"), Z("2025-03-10T19:30:00Z")); // Monday after: EDT
  assert.throws(() => nyLocalToUtcMs("2025-03-09", "02:30"), /TIMESTAMP_ERROR:nonexistent/u);
  // fall back 2025-11-02 02:00 EDT -> 01:00 EST
  assert.deepEqual([nyParts(Z("2025-11-02T05:59:59Z")).minutes, nyParts(Z("2025-11-02T05:59:59Z")).offsetMinutes], [119, -240]);
  assert.deepEqual([nyParts(Z("2025-11-02T06:00:00Z")).minutes, nyParts(Z("2025-11-02T06:00:00Z")).offsetMinutes], [60, -300]);
  assert.equal(nyLocalToUtcMs("2025-10-31", "15:50"), Z("2025-10-31T19:50:00Z")); // EDT
  assert.equal(nyLocalToUtcMs("2025-11-03", "15:50"), Z("2025-11-03T20:50:00Z")); // EST
  // early closes (13:00 ET): the calendar marks them half days and a 15:50 bar cannot exist
  for (const d of ["2025-11-28", "2025-07-03", "2024-12-24", "2025-12-24"]) assert.equal(US_EQUITY_MARKET_CALENDAR.getSession(d).kind, "HALF_DAY", d);
  assert.equal(nyLocalToUtcMs("2025-11-28", "12:50"), Z("2025-11-28T17:50:00Z"));
  // bar naming: Massive t is the bar START
  const b = barNameOf(Z("2025-07-15T13:50:00Z"));
  assert.deepEqual([b.date, b.name, b.offGrid], ["2025-07-15", "09:50", false]);
  assert.equal(barNameOf(Z("2025-01-15T20:50:00Z")).name, "15:50"); // last regular bar spans 15:50-16:00
  assert.equal(barNameOf(Z("2025-07-15T13:55:00Z")).offGrid, true);
  assert.equal(barNameOf(Z("2025-07-15T13:50:30Z")).offGrid, true);
  assert.equal(hhmmOf(570), "09:30");
  // a fixed-EST reading of an EDT day would shift every bar by an hour: the 09:30 start is then not 13:30Z
  assert.notEqual(Z("2025-07-15T14:30:00Z"), nyLocalToUtcMs("2025-07-15", "09:30"));
});

const bar = (o: number, c: number, h = Math.max(o, c), l = Math.min(o, c)): Bar => ({ o, h, l, c, v: 1000 });
function dayInput(over: Partial<Record<string, Bar>> = {}, extra: Partial<DayInput> = {}): DayInput {
  const bars = new Map<string, Bar>([
    ["09:50", bar(100, 100.4)],
    ["14:50", bar(100, 100)],
    ["15:20", bar(100, 100.2)],
    ["15:30", bar(100, 100.1, 100.05, 99.95)],
    ["15:40", bar(100.1, 100.3)],
    ["15:50", bar(100.3, 100.5)],
  ]);
  for (const [k, v] of Object.entries(over)) if (v) bars.set(k, v);
  return { date: "2025-07-15", bars, priorClose: 100, exDividend: 0, splitRatio: 1, ...extra };
}

test("signal: r1 subtracts the cash ex-dividend from the prior close, handles splits; rp = 15:20 close / 14:50 close - 1; zero threshold", () => {
  assert.ok(Math.abs(r1Of(dayInput()) - 0.004) < 1e-12);
  assert.ok(Math.abs(r1Of(dayInput({}, { exDividend: 1.5 })) - (100.4 / 98.5 - 1)) < 1e-12);
  assert.ok(Math.abs(r1Of(dayInput({ "09:50": bar(50, 50.2) }, { priorClose: 100, splitRatio: 2 })) - 0.004) < 1e-12, "2-for-1 split: prior close halved");
  assert.ok(Math.abs(r1Of(dayInput({ "09:50": bar(50, 50.2) }, { priorClose: 100, splitRatio: 2, exDividend: 1 })) - (50.2 / 49 - 1)) < 1e-12, "split first, then the dividend");
  assert.ok(Math.abs(rpOf(dayInput()) - 0.002) < 1e-12);
  assert.equal(simulateDay(dayInput()).signal, true);
  // exactly zero is cash (strict > 0)
  const zero = dayInput({ "09:50": bar(100, 100), "15:20": bar(100, 100) });
  assert.equal(simulateDay(zero).signal, false);
  const neg = dayInput({ "09:50": bar(100, 99.9), "15:20": bar(100, 100.05) });
  assert.equal(simulateDay(neg).signal, false);
});

test("execution: enter the 15:30 open, exit the 15:50 close; no overnight; disaster stop at <= 0.99 x entry exits at the NEXT bar's open", () => {
  const ok = simulateDay(dayInput());
  assert.deepEqual([ok.entry, ok.exit, ok.exitKind], [100, 100.5, "CLOSE_1550"]);
  assert.ok(Math.abs(ok.r - 0.005) < 1e-12);
  // 15:30 bar closes exactly at 0.99 x entry -> stop: exit at the 15:40 OPEN (gap), not at 0.99
  const s1 = simulateDay(dayInput({ "15:30": bar(100, 99), "15:40": bar(98.4, 97), "15:50": bar(97, 96) }));
  assert.deepEqual([s1.exitKind, s1.exit], ["STOP_AT_1540_OPEN", 98.4]);
  // a hair above 0.99 is not a stop
  assert.equal(simulateDay(dayInput({ "15:30": bar(100, 99.0001) })).exitKind, "CLOSE_1550");
  // 15:30 fine, 15:40 bar closes <= 0.99 -> exit at the 15:50 OPEN
  const s2 = simulateDay(dayInput({ "15:40": bar(100, 98.9), "15:50": bar(98.5, 99.5) }));
  assert.deepEqual([s2.exitKind, s2.exit], ["STOP_AT_1550_OPEN", 98.5]);
  // the 15:50 bar is the exit bar: a 15:50 close below the stop level is a normal close exit
  const s3 = simulateDay(dayInput({ "15:50": bar(100.3, 97) }));
  assert.deepEqual([s3.exitKind, s3.exit], ["CLOSE_1550", 97]);
  assert.ok(s1.r < -0.015 && s2.r < -0.014, "the overnight gap between bars is paid in full");
});

test("costs: per side max(1 bp, 0.10 x (H-L)/O) of the 15:30 bar; round trip 2x; 2x stress is 4 x per side", () => {
  assert.equal(perSideCost({ o: 100, h: 100.05, l: 99.95 }), 0.0001, "floor 1 bp (range part 0.1 bp)");
  assert.ok(Math.abs(perSideCost({ o: 100, h: 100.3, l: 100.1 }) - 0.0002) < 1e-15, "0.10 x 0.2% = 2 bp");
  assert.equal(perSideCost({ o: 100, h: 100.1, l: 100 }), 0.0001, "(H-L)/O = 0.1% gives exactly 1 bp");
  const d = simulateDay(dayInput({ "15:30": bar(100, 100.1, 100.4, 99.9) }));
  assert.ok(Math.abs(d.perSide - 0.1 * 0.005) < 1e-15);
  assert.equal(d.roundTrip, 2 * d.perSide);
  assert.ok(Math.abs(d.net - (d.r - 2 * d.perSide)) < 1e-15);
  assert.ok(Math.abs(d.net2x - (d.r - 4 * d.perSide)) < 1e-15);
});

// ------------------------------------------------------------------------------------------------------------------------------
// Skip accounting and valid-day construction
// ------------------------------------------------------------------------------------------------------------------------------
function fullDay(): TenMinDay {
  return { bars: dayInput().bars as Map<string, Bar>, offGrid: 0 };
}
function dailyFixture(from: string, to: string, over: (date: string) => { c: number; v: number } | undefined = () => ({ c: 500, v: 80_000_000 })): DailyData {
  const rows = new Map<string, { c: number; v: number }>();
  for (const s of calendarSessions(from, to)) {
    const r = over(s.date);
    if (r) rows.set(s.date, r);
  }
  return { rows, dividends: new Map(), splits: new Map() };
}

test("valid days: early close, missing bars, off-grid timestamps, missing daily data and liquidity are classified; warmup excluded from the denominator", () => {
  const range = { from: "2025-06-02", to: "2025-07-31" };
  const daily = dailyFixture("2025-05-01", "2025-07-31", (d) => (d === "2025-07-09" ? undefined : { c: 500, v: 80_000_000 }));
  const cal = calendarSessions(range.from, range.to);
  const tm = new Map<string, TenMinDay>();
  for (const s of cal) tm.set(s.date, fullDay());
  tm.delete("2025-06-12"); // no data at all
  tm.get("2025-06-13")!.bars.delete("15:20"); // a required bar is missing
  tm.get("2025-06-16")!.offGrid = 1; // timestamp error
  const b = buildDays(daily, tm, range);
  assert.equal(b.skips.EARLY_CLOSE, 1, "2025-07-03 half day");
  assert.equal(b.skips.MISSING_BARS, 2);
  assert.equal(b.skips.TIMESTAMP_ERROR, 1);
  // 2025-07-09 has no daily row: that day (no prior close for 07-10 and no row in the trailing window of the next 20 sessions) is DAILY_MISSING
  assert.ok(b.skips.DAILY_MISSING >= 1);
  assert.equal(b.skipped, b.skips.EARLY_CLOSE + b.skips.MISSING_BARS + b.skips.TIMESTAMP_ERROR + b.skips.DAILY_MISSING);
  assert.equal(b.days.length + b.skipped + b.liquidityIneligible, b.denominator);
  assert.ok(b.days.every((d) => d.date >= (b.firstEligibleDate ?? "")));
  // warmup: the first eligible date is the 21st stored daily session
  const dates = [...daily.rows.keys()].sort();
  assert.equal(b.firstEligibleDate, dates[20]);
  assert.ok(b.warmupSessions >= 0 && b.denominator + b.warmupSessions === cal.length);
  // liquidity below $1B median is ineligible but not a data skip
  const thin = dailyFixture("2025-05-01", "2025-07-31", () => ({ c: 500, v: 1_000_000 }));
  const t = buildDays(thin, tm, range);
  assert.equal(t.days.length, 0);
  assert.ok(t.liquidityIneligible > 0);
  assert.equal(t.skips.DAILY_MISSING, 0);
  // exactly $1B median is eligible
  const edge = buildDays(dailyFixture("2025-05-01", "2025-07-31", () => ({ c: 100, v: 10_000_000 })), tm, range);
  assert.ok(edge.days.length > 0);
});

test("skip-rate fail-closed boundary: <= 5% valid, > 5% INVALID (exact integer arithmetic)", () => {
  assert.equal(skipRateExceeds(5, 100), false);
  assert.equal(skipRateExceeds(6, 100), true);
  assert.equal(skipRateExceeds(0, 100), false);
  assert.equal(skipRateExceeds(0, 0), true, "no eligible sessions fails closed");
  assert.equal(skipRateExceeds(1, 20), false);
  assert.equal(skipRateExceeds(2, 20), true);
  const days: DayResult[] = [];
  const mk = (i: number, signal: boolean): DayResult => ({ date: `d${i}`, r1: 0, rp: 0, signal, entry: 100, exit: 100, exitKind: "CLOSE_1550", r: 0.001, perSide: 0.0001, roundTrip: 0.0002, net: 0.0008, net2x: 0.0006 });
  for (let i = 0; i < 300; i += 1) days.push(mk(i, i % 2 === 0));
  const base = { days, liquidityIneligible: 0, firstEligibleDate: "x", warmupSessions: 0, tenMinSessionsWithAnyBar: 300, skips: { EARLY_CLOSE: 0, MISSING_BARS: 0, TIMESTAMP_ERROR: 0, DAILY_MISSING: 0 } };
  assert.notEqual(evaluateSymbol("SPY", true, { ...base, denominator: 320, skipped: 16 }).status, "INVALID", "16/320 = 5.0%");
  assert.equal(evaluateSymbol("SPY", true, { ...base, denominator: 320, skipped: 17 }).status, "INVALID", "17/320 = 5.3%");
});


test("pipeline: the cash ex-dividend on the day lowers the prior-close base of r1 (applied through buildDays)", () => {
  const range = { from: "2025-06-02", to: "2025-06-30" };
  const plain = dailyFixture("2025-05-01", "2025-06-30");
  const withDiv: DailyData = { ...plain, dividends: new Map([["2025-06-12", 1.5]]) };
  const tm = new Map<string, TenMinDay>();
  for (const s of calendarSessions(range.from, range.to)) tm.set(s.date, fullDay());
  const a = buildDays(plain, tm, range).days.find((d) => d.date === "2025-06-12")!;
  const b = buildDays(withDiv, tm, range).days.find((d) => d.date === "2025-06-12")!;
  assert.ok(Math.abs(a.r1 - (100.4 / 500 - 1)) < 1e-12);
  assert.ok(Math.abs(b.r1 - (100.4 / 498.5 - 1)) < 1e-12);
  assert.ok(b.r1 > a.r1);
});

// ------------------------------------------------------------------------------------------------------------------------------
// Controls and statistics
// ------------------------------------------------------------------------------------------------------------------------------
test("Control A: seed 20261203, 10,000 deterministic draws without replacement; Control B is the all-day mean", () => {
  const net = Array.from({ length: 200 }, (_, i) => (i % 7) / 1e4 - 0.0002);
  const net2 = net.map((x) => x - 0.0002);
  const a = controlA(net, net2, 60, 0);
  assert.equal(a.draws, 10_000);
  assert.equal(a.seed, 20261203);
  assert.deepEqual(a, controlA(net, net2, 60, 0));
  assert.notDeepEqual(controlA(net, net2, 60, 0, 10_000, 1), a);
  assert.ok(Math.abs(a.mean - mean(net)) < 2e-5, "draws centre on the all-day mean");
  assert.ok(a.p95 > a.mean);
  assert.ok(a.p95 > a.p952x, "2x costs lower the distribution");
  const all = controlA(net, net2, 200, 0, 50);
  assert.ok(Math.abs(all.mean - mean(net)) < 1e-12 && Math.abs(all.p95 - all.mean) < 1e-12, "n = all days draws everything without replacement");
  assert.ok(Number.isNaN(controlA(net, net2, 0, 0).mean));
  assert.ok(Number.isNaN(controlA(net, net2, 201, 0).mean));
  assert.ok(a.pValue > 0 && a.pValue <= 1);
  assert.equal(controlA(net, net2, 60, 10).pValue, 1 / 10_001, "no draw reaches an enormous M_s: p = 1/(draws+1)");
});

test("statistics: Newey-West lag 5 mean and difference, block bootstrap (5-day blocks), ex-ante MDE", () => {
  const rnd = mulberry32(3);
  const y: number[] = [0];
  for (let i = 1; i < 500; i += 1) y.push(0.7 * y[i - 1]! + (rnd() - 0.5));
  const s = y.map((_, i) => i % 3 === 0 || rnd() > 0.7);
  const diffMeans = mean(y.filter((_, i) => s[i])) - mean(y.filter((_, i) => !s[i]));
  const d = neweyWestDifference(y, s);
  assert.equal(d.lag, 5);
  assert.ok(Math.abs(d.D - diffMeans) < 1e-12);
  assert.ok(d.se > 0 && Math.abs(d.t - d.D / d.se) < 1e-12);
  assert.ok(Math.abs(d.pOneSided - (1 - normalCdf(d.t))) < 1e-12);
  // iid data: the HAC SE of D is close to the plain two-sample SE
  const z = Array.from({ length: 2000 }, () => rnd() - 0.5);
  const zs = z.map((_, i) => i % 2 === 0);
  const naive = Math.sqrt(sampleSd(z.filter((_, i) => zs[i])) ** 2 / 1000 + sampleSd(z.filter((_, i) => !zs[i])) ** 2 / 1000);
  assert.ok(Math.abs(neweyWestDifference(z, zs).se / naive - 1) < 0.2);
  assert.ok(Number.isNaN(neweyWestDifference([1, 2, 3], [true, false, false]).t));
  const nw = neweyWestMean(y);
  assert.equal(nw.lag, 5);
  assert.ok(nw.se > sampleSd(y) / Math.sqrt(y.length), "positive autocorrelation inflates the HAC SE");
  assert.ok(Math.abs(normalCdf(0) - 0.5) < 1e-6 && normalCdf(1.96) > 0.974 && normalCdf(1.96) < 0.976);
  const idx = y.map((_, i) => i);
  const b1 = blockBootstrapCi(idx, s, (yy) => mean(yy.map((i) => y[i]!)));
  assert.deepEqual(b1, blockBootstrapCi(idx, s, (yy) => mean(yy.map((i) => y[i]!))));
  assert.equal(b1.blockDays, 5);
  assert.ok(b1.ci95[0] < mean(y) + 0.1 && b1.ci95[0] < b1.ci95[1]);
  assert.ok(Number.isNaN(blockBootstrapCi([1, 2, 3], [true, false, true], (yy) => mean(yy)).ci95[0]));
  assert.ok(Math.abs(mdeEx(0.01, 200, 300) - 2.5 * 0.01 * Math.sqrt(1 / 200 + 1 / 300)) < 1e-15);
  assert.ok(Number.isNaN(mdeEx(0.01, 0, 300)));
  assert.equal(fnv1a("a"), 0xe40c292c);
});

const good = (): GateMetrics => ({ skipped: 0, denominator: 400, nSig: 200, Ms: 0.0003, Mall: 0.0001, controlAp95: 0.00025, D: 0.0004, tD: 2.5, Ms2x: 0.0001, DFirstHalf: 0.0002, DSecondHalf: 0.0005, DRemoveTop5Overall: 0.0002, DRemoveTop5Signal: 0.0001 });
test("gate: INVALID > INSUFFICIENT > DEV_PASS / DEV_KILL with exact boundaries and fail-closed NaN", () => {
  assert.equal(decideStatus(good()).status, "DEV_PASS");
  const st = (m: Partial<GateMetrics>): string => decideStatus({ ...good(), ...m }).status;
  assert.equal(st({ skipped: 20, denominator: 400 }), "DEV_PASS", "exactly 5% skipped is valid");
  assert.equal(st({ skipped: 21, denominator: 400 }), "INVALID");
  assert.equal(st({ skipped: 21, denominator: 400, nSig: 10 }), "INVALID", "INVALID outranks INSUFFICIENT");
  assert.equal(st({ nSig: 149 }), "INSUFFICIENT");
  assert.equal(st({ nSig: 150 }), "DEV_PASS");
  assert.equal(st({ Ms: 0.00019 }), "DEV_KILL");
  assert.equal(st({ Ms: 0.0002, Mall: 0.00019, controlAp95: 0.00001 }), "DEV_PASS");
  assert.equal(st({ Ms: 0.0003, Mall: 0.0003 }), "DEV_KILL", "must strictly beat Control B");
  assert.equal(st({ controlAp95: 0.0003 }), "DEV_KILL", "must strictly beat the Control A p95");
  assert.equal(st({ D: 0.00029 }), "DEV_KILL");
  assert.equal(st({ D: 0.0003 }), "DEV_PASS");
  assert.equal(st({ tD: 1.99 }), "DEV_KILL");
  assert.equal(st({ tD: 2.0 }), "DEV_PASS");
  assert.equal(st({ Ms2x: 0 }), "DEV_KILL");
  assert.equal(st({ DFirstHalf: 0 }), "DEV_KILL");
  assert.equal(st({ DSecondHalf: -0.0001 }), "DEV_KILL");
  assert.equal(st({ DRemoveTop5Overall: -0.00001 }), "DEV_KILL");
  assert.equal(st({ DRemoveTop5Signal: 0 }), "DEV_KILL");
  for (const k of ["Ms", "Mall", "controlAp95", "D", "tD", "Ms2x", "DFirstHalf", "DSecondHalf", "DRemoveTop5Overall", "DRemoveTop5Signal"] as const) assert.equal(st({ [k]: Number.NaN }), "DEV_KILL", `${k} NaN`);
});

test("metrics: halves are chronological; remove-top-5 is computed both overall and on signal days", () => {
  const days: DayResult[] = [];
  for (let i = 0; i < 40; i += 1) {
    const signal = i % 2 === 0;
    const r = (signal ? 0.0005 : 0) + (i === 3 ? 0 : 0) + (i === 10 ? 0.05 : 0) + (i === 11 ? 0.04 : 0);
    days.push({ date: `d${String(i).padStart(2, "0")}`, r1: 0, rp: 0, signal, entry: 100, exit: 100, exitKind: "CLOSE_1550", r, perSide: 0.0001, roundTrip: 0.0002, net: r - 0.0002, net2x: r - 0.0004 });
  }
  const m = computeMetrics(days);
  assert.equal(m.nValid, 40);
  assert.equal(m.nSig, 20);
  assert.equal(m.halves.nFirst, 20);
  assert.equal(m.halves.nSecond, 20);
  assert.ok(Math.abs(m.Ms - mean(days.filter((d) => d.signal).map((d) => d.net))) < 1e-15);
  assert.ok(Math.abs(m.D - (mean(days.filter((d) => d.signal).map((d) => d.r)) - mean(days.filter((d) => !d.signal).map((d) => d.r)))) < 1e-15);
  assert.ok(m.D > 0.001 && m.halves.first > m.halves.second, "the two huge days (10: signal, 11: other) sit in the first half");
  assert.ok(m.removeTop5.overall < m.D, "removing the biggest days (incl. the signal day 10) lowers D");
  assert.ok(m.removeTop5.signal < m.D);
  assert.ok(Math.abs(m.mde.value - 2.5 * sampleSd(days.map((d) => d.r)) * Math.sqrt(1 / 20 + 1 / 20)) < 1e-15);
  assert.equal(m.exitKinds.CLOSE_1550, 40);
});

// ------------------------------------------------------------------------------------------------------------------------------
// Data guards and readers
// ------------------------------------------------------------------------------------------------------------------------------
test("sealed-window guard: any date after 2026-08-26 is refused before a file or store key is opened", async () => {
  assert.equal(assertDevEnd("2026-08-26"), "2026-08-26");
  assert.throws(() => assertDevEnd("2026-08-27"), /sealed-holdout-end-date/u);
  assert.throws(() => assertDevEnd("2026-11-23"), /sealed-holdout-end-date/u);
  assert.throws(() => assertDevEnd("2027-01-01"), /sealed-holdout-end-date/u);
  await assert.rejects(() => loadDaily("/definitely/not/here", ["SPY"], { startDate: "2025-01-01", endDate: "2026-08-27" }), /sealed-holdout-end-date/u);
  const calls: string[] = [];
  const spy: ReadStore = { get: async (k) => (calls.push(k), undefined), head: async (k) => (calls.push(k), undefined), list: async (p) => (calls.push(p), []) };
  await assert.rejects(() => loadTenMin(spy, "SPY", new Set(), { startDate: "2025-01-01", endDate: "2026-09-30" }), /sealed-holdout-end-date/u);
  await assert.rejects(() => loadTenMin(spy, "SPY", new Set(), { startDate: "2026-08-27", endDate: "2026-08-26" }), /sealed-holdout-start-date/u);
  assert.deepEqual(calls, [], "no store key touched");
  await assert.rejects(() => main(["run", "--data-dir", "/nonexistent", "--out-dir", join(tmpdir(), "eqi-guard"), "--end-date", "2026-09-30"]), /sealed-holdout-end-date/u);
  await assert.rejects(() => main(["run", "--data-dir", "/nonexistent", "--out-dir", join(tmpdir(), "eqi-guard"), "--start-date", "2026-09-01"]), /sealed-holdout-start-date/u);
  await assert.rejects(() => main(["run", "--data-dir", "/nonexistent", "--out-dir", join(tmpdir(), "eqi-guard"), "--holdout", "yes"]), /unknown-or-incomplete-arg/u);
  // the allow-list wrapper refuses any range folder that starts after the dev end and anything outside the 10-minute prefix
  const wrapped = allowListedTenMinStore(spy);
  assert.throws(() => wrapped.list("permanent/tenmin-reply-dust/2026-09-01_2026-10-31/"), /key-not-allow-listed/u);
  assert.throws(() => wrapped.get("permanent/tenmin-reply-dust/2026-11-01_2026-12-31/manifest.json"), /key-not-allow-listed/u);
  assert.throws(() => wrapped.get("permanent/daily-bars/2026-09.jsonl"), /key-not-allow-listed/u);
  await wrapped.head("permanent/tenmin-reply-dust/2026-07-01_2026-08-31/manifest.json");
  assert.equal(calls.length, 1);
});

test("--out-dir guard runs BEFORE any data is read: repo path, symlink, symlinked parent", async () => {
  const root = mkdtempSync(join(tmpdir(), "eqi-out-"));
  try {
    assert.throws(() => assertOutDirSafe("src/eq-intraday-10m/out"), /out-dir-in-repo/u);
    assert.throws(() => assertOutDirSafe("."), /out-dir-in-repo/u);
    const link = join(root, "link");
    symlinkSync(join(process.cwd(), "docs"), link);
    assert.throws(() => assertOutDirSafe(link), /out-dir-symlink/u);
    assert.throws(() => assertOutDirSafe(join(link, "child")), /out-dir-in-repo/u);
    assert.equal(assertOutDirSafe(join(root, "fresh", "deep")), join(root, "fresh", "deep"));
    // the data dir does not exist: a read would fail with ENOENT, so a guard error proves nothing was read
    await assert.rejects(() => main(["run", "--data-dir", "/nonexistent-data-dir", "--out-dir", "docs/eqi-out"]), /out-dir-in-repo/u);
    await assert.rejects(() => main(["run", "--data-dir", "/nonexistent-data-dir", "--out-dir", link]), /out-dir-symlink/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("results parser never parses a row at or after the cutoff", () => {
  const cutoff = Z("2026-08-27T04:00:00Z");
  const text = `{"ticker":"SPY","results":[{"t":${Z("2026-08-26T19:50:00Z")},"o":1,"h":2,"l":0.5,"c":1.5,"v":10},{"t":${cutoff},"o":NOT VALID JSON},{"t":${cutoff + 600000},"o":BAD}],"status":"OK"}`;
  const r = parseResultsBeforeCutoff(text, cutoff);
  assert.equal(r.rows.length, 1);
  assert.equal(r.droppedAfterCutoff, 2);
  assert.deepEqual(parseResultsBeforeCutoff('{"status":"OK"}', cutoff), { rows: [], droppedAfterCutoff: 0 });
});

const b64 = (v: string): string => Buffer.from(v, "utf8").toString("base64url");
function tenMinRows(date: string, opts: { skip?: string[]; shift?: number } = {}): string[] {
  const rows: string[] = [];
  const names = Array.from({ length: 39 }, (_, i) => hhmmOf(570 + 10 * i));
  names.forEach((name, i) => {
    if (opts.skip?.includes(name)) return;
    const o = 100 + i * 0.01;
    rows.push(JSON.stringify({ v: 1000, vw: o, o, c: o + 0.02, h: o + 0.05, l: o - 0.05, t: nyLocalToUtcMs(date, name) + (opts.shift ?? 0), n: 5 }));
  });
  // extended-hours rows are present in real replies and ignored
  rows.push(JSON.stringify({ v: 5, o: 99, c: 99, h: 99, l: 99, t: nyLocalToUtcMs(date, "04:00"), n: 1 }));
  return rows;
}
function writeMirror(root: string, symbol: string, securityId: string, byRange: Map<string, string[]>, opts: { encode: boolean; fetchTo?: string; sealed?: (r: string) => boolean }): void {
  for (const [range, rows] of byRange) {
    const dir = join(root, "permanent", "tenmin-reply-dust", range);
    mkdirSync(dir, { recursive: true });
    if (opts.sealed?.(range) ?? true) writeFileSync(join(dir, "manifest.json"), "{}");
    const [from, to] = range.split("_") as [string, string];
    const body = new TextEncoder().encode(`{"ticker":"${symbol}","results":[${rows.join(",")}],"status":"OK"}`);
    const bytes = opts.encode ? encodeReplyDust(body, nodeReplyDustBackend) : body;
    writeFileSync(join(dir, `${b64(securityId)}.${b64(symbol)}.${from}_${opts.fetchTo ?? to}.rdust`), bytes);
  }
}

test("10-minute reader: real Reply Dust decode, regular session only, EST and EDT days, unsealed ranges, id mismatch, after-end files", async () => {
  const root = mkdtempSync(join(tmpdir(), "eqi-tm-"));
  try {
    const byRange = new Map<string, string[]>();
    const add = (date: string, rows: string[]): void => {
      const r = pairRangeForDate(date);
      const k = `${r.calendarFrom}_${r.calendarTo}`;
      byRange.set(k, [...(byRange.get(k) ?? []), ...rows]);
    };
    add("2025-03-07", tenMinRows("2025-03-07")); // EST
    add("2025-03-10", tenMinRows("2025-03-10")); // EDT (day after spring forward)
    add("2025-11-03", tenMinRows("2025-11-03")); // EST (day after fall back)
    writeMirror(root, "SPY", "sec_spy_1", byRange, { encode: true });
    writeMirror(root, "SPY", "sec_other", new Map([[[...byRange.keys()][0]!, tenMinRows("2025-03-07")]]), { encode: true });
    const store = new FileReadStore(root);
    const got = await loadTenMin(store, "SPY", new Set(["sec_spy_1"]), { startDate: "2025-01-02", endDate: "2025-12-31" });
    assert.deepEqual([...got.days.keys()].sort(), ["2025-03-07", "2025-03-10", "2025-11-03"]);
    for (const d of got.days.values()) {
      assert.equal(d.bars.size, 39, "regular session only: the 04:00 extended-hours row is ignored");
      assert.ok(d.bars.has("09:50") && d.bars.has("15:50") && !d.bars.has("16:00"));
      assert.equal(d.offGrid, 0);
    }
    assert.equal(got.stats.securityIdMismatchFiles >= 1, true);
    assert.ok(got.stats.rangesSealed >= 1 && got.stats.rangesUnsealed >= 1, "ranges without manifest are unsealed");
    assert.deepEqual([got.stats.firstDate, got.stats.lastDate], ["2025-03-07", "2025-11-03"]);
    // an off-grid timestamp is a timestamp error, not a bar
    const off = mkdtempSync(join(tmpdir(), "eqi-off-"));
    try {
      writeMirror(off, "SPY", "sec_spy_1", new Map([[`${pairRangeForDate("2025-03-10").calendarFrom}_${pairRangeForDate("2025-03-10").calendarTo}`, tenMinRows("2025-03-10", { shift: 5 * 60_000 })]]), { encode: false });
      const g2 = await loadTenMin(new FileReadStore(off), "SPY", new Set(), { startDate: "2025-01-02", endDate: "2025-12-31", decode: (b) => b });
      assert.ok(g2.days.get("2025-03-10")!.offGrid > 0);
      assert.equal(g2.days.get("2025-03-10")!.bars.size, 0);
    } finally {
      rmSync(off, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("10-minute reader: the last range's file is read only up to the dev end; folders and files after it are never touched", async () => {
  const root = mkdtempSync(join(tmpdir(), "eqi-end-"));
  try {
    const rangeKey = "2026-07-01_2026-08-31";
    const inDev = tenMinRows("2026-08-26");
    const sealedRows = [`{"t":${nyLocalToUtcMs("2026-08-27", "09:30")},"o":BROKEN SEALED ROW}`, `{"t":${nyLocalToUtcMs("2026-08-28", "09:30")},"o":BROKEN SEALED ROW}`];
    writeMirror(root, "SPY", "sec_spy_1", new Map([[rangeKey, [...inDev, ...sealedRows]]]), { encode: false, fetchTo: "2026-10-30" });
    // a later folder exists on disk but must never be listed
    mkdirSync(join(root, "permanent", "tenmin-reply-dust", "2026-09-01_2026-10-31"), { recursive: true });
    const touched: string[] = [];
    const inner = new FileReadStore(root);
    const store: ReadStore = { get: (k) => (touched.push(k), inner.get(k)), head: (k) => (touched.push(k), inner.head(k)), list: (p) => (touched.push(p), inner.list(p)) };
    const got = await loadTenMin(store, "SPY", new Set(["sec_spy_1"]), { startDate: "2026-07-01", endDate: "2026-08-26", decode: (b) => b });
    assert.deepEqual([...got.days.keys()], ["2026-08-26"]);
    assert.equal(got.stats.rowsDroppedAfterCutoff, 2);
    assert.ok(touched.every((k) => !k.includes("2026-09-01_") && !k.includes("2026-11")), touched.join(","));
    assert.ok(rangesForWindow("2024-10-07", "2026-08-26").length >= 11);
    assert.equal(rangesForWindow("2024-10-07", "2026-08-26").at(-1)!.calendarFrom, "2026-07-01");
    assert.equal(rangesForWindow("2024-10-07", "2026-08-26")[0]!.calendarFrom, "2024-09-01");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------------------------------------
// End-to-end run on a synthetic local layout: aggregate-only report, check, INVALID without data
// ------------------------------------------------------------------------------------------------------------------------------
function writeDataDir(dir: string, to: string): void {
  mkdirSync(join(dir, "permanent", "daily-bars"), { recursive: true });
  const syms = [
    ["sec_spy_1", "SPY"],
    ["sec_qqq_1", "QQQ"],
    ["sec_iwm_1", "IWM"],
  ] as const;
  writeFileSync(join(dir, "permanent", "security-master.json"), JSON.stringify([...syms.map(([securityId, currentSymbol]) => ({ securityId, currentSymbol, assetType: "ETF", status: "ACTIVE" })), { securityId: "sec_stock", currentSymbol: "SPY", assetType: "STOCK" }]));
  const cal = calendarSessions("2025-01-02", to);
  writeFileSync(join(dir, "permanent", "corporate-actions.jsonl"), `${JSON.stringify({ actionId: "E1", actionType: "DIVIDEND", effectiveDate: cal[40]!.date, securityId: "sec_spy_1", details: { cash_amount: 1.7 } })}\n`);
  const byMonth = new Map<string, string[]>();
  for (const s of cal) {
    for (const [id] of syms) {
      const row = { close: 500, high: 501, low: 499, open: 500, revision: 1, securityId: id, sessionDate: s.date, volume: 80_000_000 };
      const arr = byMonth.get(s.date.slice(0, 7)) ?? [];
      arr.push(JSON.stringify(row));
      byMonth.set(s.date.slice(0, 7), arr);
    }
  }
  for (const [mo, lines] of byMonth) writeFileSync(join(dir, "permanent", "daily-bars", `${mo}.jsonl`), `${lines.join("\n")}\n`);
}
function writeTenMin(root: string, to: string, skipDates: ReadonlySet<string> = new Set()): void {
  for (const [id, sym] of [["sec_spy_1", "SPY"], ["sec_qqq_1", "QQQ"], ["sec_iwm_1", "IWM"]] as const) {
    const byRange = new Map<string, string[]>();
    for (const s of calendarSessions("2025-01-02", to)) {
      if (s.kind !== "NORMAL" || skipDates.has(s.date)) continue;
      const r = pairRangeForDate(s.date);
      const k = `${r.calendarFrom}_${r.calendarTo}`;
      byRange.set(k, [...(byRange.get(k) ?? []), ...tenMinRows(s.date)]);
    }
    // every range in the window is sealed so unsealed ranges do not hide the skip logic under test
    for (const r of rangesForWindow("2024-10-07", to)) if (!byRange.has(`${r.calendarFrom}_${r.calendarTo}`)) byRange.set(`${r.calendarFrom}_${r.calendarTo}`, []);
    writeMirror(root, sym, id, byRange, { encode: false });
  }
}

test("end-to-end: aggregate-only stamped report, status recomputed by check, tampering refused, INVALID when no 10-minute data", async () => {
  const root = mkdtempSync(join(tmpdir(), "eqi-run-"));
  try {
    const to = "2025-09-30";
    writeDataDir(join(root, "data"), to);
    writeTenMin(join(root, "tm"), to);
    const out = join(root, "out");
    const report = await runDev({ dataDir: join(root, "data"), outDir: out, store: new FileReadStore(join(root, "tm")), source: "local-mirror", endDate: to, decode: (b) => b });
    assert.equal(report.proven, false);
    assert.equal(report.liveReady, false);
    assert.equal(report.sealedHoldoutTouched, false);
    assert.equal(report.specHash, FROZEN_SPEC_HASH);
    assert.equal(report.primary.symbol, "SPY");
    assert.equal(report.primary.gating, true);
    assert.deepEqual(report.replications.map((r) => [r.symbol, r.gating]), [["QQQ", false], ["IWM", false]]);
    assert.ok(report.primary.metrics && report.primary.metrics.nValid > 100);
    assert.ok(report.primary.coverage.skips.EARLY_CLOSE >= 1, "half days are skipped and logged");
    assert.equal(report.primary.daily.splitDates, 0);
    assert.equal(report.primary.daily.dividendDates, 1);
    assert.equal(report.primary.daily.securityIdCount, 1, "only the ETF row, not the STOCK with the same ticker");
    assert.equal(report.status, report.primary.status);
    assert.ok(report.primary.metrics!.nSig < 150 || report.primary.status !== "INSUFFICIENT");
    const text = readFileSync(join(out, "eq-intraday-10m-dev.json"), "utf8");
    assert.doesNotMatch(text, /sec_spy|sec_qqq|sec_iwm|"days"/u, "aggregate-only: no ids or per-day rows");
    assert.ok(readFileSync(join(out, "eq-intraday-10m-dev.md"), "utf8").includes(FROZEN_SPEC_HASH));
    assert.deepEqual(checkReport(text), { ok: true });
    await main(["check", "--file", join(out, "eq-intraday-10m-dev.json")]);
    const bad = (m: (x: Record<string, any>) => void, re: RegExp): void => {
      const c = JSON.parse(text) as Record<string, any>;
      m(c);
      assert.throws(() => checkReport(JSON.stringify(c)), re);
    };
    bad((c) => (c.proven = true), /check:stamps/u);
    bad((c) => (c.sealedHoldoutTouched = true), /check:stamps/u);
    bad((c) => (c.specHash = "00"), /check:spec-hash/u);
    bad((c) => (c.window.endDate = "2026-08-27"), /check:end-date-after-dev-end/u);
    bad((c) => (c.leak = { securityId: "x" }), /check:forbidden-key/u);
    bad((c) => (c.note = "sec_aaaaaaaaaaaaaaaaaaaaaaaa"), /check:identifier/u);
    bad((c) => (c.note = "saw 2026-09-01"), /check:date-after-dev-end/u);
    bad((c) => (c.primary.tenMin.lastDate = "2026-09-02"), /check:/u);
    bad((c) => (c.primary.status = c.primary.status === "DEV_PASS" ? "DEV_KILL" : "DEV_PASS"), /check:status/u);
    bad((c) => (c.replications[0].gating = true), /check:gating-flag/u);
    // no 10-minute source at all: INVALID (fail closed)
    const none = await runDev({ dataDir: join(root, "data"), outDir: join(root, "out2"), store: undefined, source: "none", endDate: to });
    assert.equal(none.status, "INVALID");
    assert.equal(none.primary.coverage.tenMinSessionsWithAnyBar, 0);
    assert.deepEqual(checkReport(readFileSync(join(root, "out2", "eq-intraday-10m-dev.json"), "utf8")), { ok: true });
    // more than 5% of sessions missing their 10-minute bars: INVALID; the ex-dividend is applied to r1 on its date
    const skip = new Set(calendarSessions("2025-03-03", "2025-04-30").map((s) => s.date));
    writeTenMin(join(root, "tm2"), to, skip);
    const inv = await runDev({ dataDir: join(root, "data"), outDir: join(root, "out3"), store: new FileReadStore(join(root, "tm2")), source: "local-mirror", endDate: to, decode: (b) => b });
    assert.equal(inv.status, "INVALID");
    assert.ok(inv.primary.coverage.skipRate > 0.05);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------------------------------------
// Workflow policy (static)
// ------------------------------------------------------------------------------------------------------------------------------
const WF = "eq-intraday-10m-dev.yml";
const wfYml = (): string => readFileSync(new URL(`../../.github/workflows/${WF}`, import.meta.url), "utf8");

test(`${WF}: dispatch-only, main-only, environment site, contents read, read-only R2 keys, zero expressions in run:`, () => {
  const yml = wfYml();
  const c = workflowCode(yml);
  assertDispatchOnly(WF, yml);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u);
  assert.doesNotMatch(c, /: write\b/u);
  const jobs = workflowJobs(yml);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0]!.text, /^ {4}environment: site$/mu);
  assert.match(jobs[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.doesNotMatch(c, /PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u, "read keys only");
  assert.match(c, /PEACESTOCKS_R2_READ_ACCESS_KEY_ID/u);
  assert.doesNotMatch(c, /MASSIVE_API_KEY|CLOUDFLARE_API_TOKEN|NET_RERUN|ALPACA|GITHUB_TOKEN/u);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr |wrangler|--live|--broker|--publish|holdout-eval|--unseal/u);
  assert.doesNotMatch(c, /--end-date|--heldout-to/u, "the dev end is the frozen default; no date input");
  assert.match(c, /--heldout-from 2026-08-27/u);
  assert.match(c, /RUNNER_TEMP\/eq-intraday-10m-dev/u);
  assert.ok(c.indexOf("cli.ts check") > 0 && c.indexOf("cli.ts check") < c.indexOf("uses: actions/upload-artifact@v4"), "aggregate-only check before upload");
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /name: eq-intraday-10m-dev\n/u);
  assert.match(c, /GITHUB_STEP_SUMMARY/u);
  let inRun = false;
  let indent = 0;
  for (const line of c.split("\n")) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/u.exec(line);
    if (m) {
      inRun = m[2] === "|";
      indent = m[1]!.length;
      if (m[2] !== "|" && /\$\{\{/u.test(m[2]!)) assert.fail(`expression in run: ${line}`);
      continue;
    }
    if (inRun) {
      if (line.trim() !== "" && line.length - line.trimStart().length <= indent) inRun = false;
      else if (/\$\{\{/u.test(line)) assert.fail(`expression in run body: ${line}`);
    }
  }
  for (const line of yml.split("\n")) if (/\$\{\{/u.test(line)) assert.match(line, /^\s+(?:[A-Za-z0-9_-]+|if): .*\$\{\{ [^}]+ \}\}/u, line);
});

test("no source file imports a protected autoresearch / crypto module or names an unseal / holdout-eval entry point", () => {
  for (const f of ["spec", "ny-time", "data", "simulator", "stats", "control", "cli"]) {
    const src = readFileSync(new URL(`./${f}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from "\.\.\/(autoresearch|autoresearch-intraday|autoresearch-crypto|crypto-paper-picker|crypto-market-scanner)\//u, f);
    assert.doesNotMatch(src, /^import .*(research-r2-sync|holdout-eval|unseal)/imu, f);
  }
});

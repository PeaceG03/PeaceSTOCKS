// etf_trend_rot_v1: frozen spec, sealed-date refusal, URL allow-list, two-source reconciliation, causal monthly signal, costs, FIFO tax stat,
// benchmarks, exact circular-shift null, gates, CLI guards and workflow policy. Synthetic fixtures only: nothing here touches the network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertDispatchOnly, workflowCode, workflowJobs } from "../autoresearch-workflow-policy";
import { assertOutDirSafe, checkReport, main, runDev } from "./cli";
import { MAX_CAGR_DIFF_BPS, calendarDaysBetween, reconcileSymbol, reconstructTotalReturn } from "./reconcile";
import { EW5, SIXTY_FORTY, SPY_ONLY, buildCalendar, buildDecisions, buildPeriods, circularShiftSharpes, decideGates, evaluateAll, gatesOneToThree, signalOn, simulate, weightsFromSignal, type CostCase, type Decision, type GateInput, type PathMetrics, type Period, type Prices } from "./simulator";
import { assertAllowedUrl, buildYahooUrl, etDateOf, fetchAllowed, fetchBothSources, parseChart, period2For, type ChartData, type FetchLike } from "./sources";
import { ASSETS, FROZEN_SPEC, FROZEN_SPEC_HASH, MAX_PERIOD2, RISKY, assertDevDate, assertFrozenSpec, specHashOf, type Asset } from "./spec";
import { annualizedSharpe, cagr, excessSharpe, finalValue, maxDrawdown, mean, percentileNearestRank, sampleSd } from "./stats";

// ---------------------------------------------------------------- fixtures
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function weekdays(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
const START: Record<Asset, string> = { SPY: "2004-01-02", EFA: "2004-01-02", IEF: "2004-01-02", VNQ: "2004-09-29", GLD: "2004-11-18", SHY: "2004-01-02" };
const DIV_ASSETS = new Set<Asset>(["SPY", "EFA", "IEF", "VNQ", "SHY"]);
interface Raw {
  dates: string[];
  close: number[];
  divs: Array<{ date: string; amount: number }>;
}
function rawSeries(asset: Asset, end = "2019-12-31"): Raw {
  const dates = weekdays(START[asset], end);
  const r = rng(ASSETS.indexOf(asset) + 11);
  const drift = asset === "SHY" ? 0.00001 : 0.0003;
  const vol = asset === "SHY" ? 0.0003 : 0.01;
  let p = 50 + ASSETS.indexOf(asset) * 10;
  const close = dates.map(() => (p *= 1 + drift + (r() - 0.5) * 2 * vol));
  const divs = DIV_ASSETS.has(asset) ? dates.filter((_, i) => i % 63 === 62).map((date, k) => ({ date, amount: close[dates.indexOf(date)]! * 0.004 * (1 + (k % 3) * 0.1) })) : [];
  return { dates, close, divs };
}
const chartRows = (raw: Raw, adj: Map<string, number>): ChartData["rows"] => raw.dates.map((date, i) => ({ date, close: raw.close[i]!, adjclose: adj.get(date)! }));
function adjOf(raw: Raw): Map<string, number> {
  return reconstructTotalReturn({ rows: raw.dates.map((date, i) => ({ date, close: raw.close[i]!, adjclose: 1 })), dividends: raw.divs });
}
const ts = (date: string): number => Date.parse(`${date}T14:30:00Z`) / 1000;
function chartJson(raw: Raw, adj: Map<string, number>, extra: { dates: string[]; value: number } | undefined = undefined, closeScale: (i: number) => number = () => 1): string {
  const dates = [...raw.dates, ...(extra?.dates ?? [])];
  const close = [...raw.close.map((c, i) => c * closeScale(i)), ...(extra?.dates ?? []).map(() => extra!.value)];
  const adjc = [...raw.dates.map((d) => adj.get(d)!), ...(extra?.dates ?? []).map(() => extra!.value)];
  const dividends = Object.fromEntries(raw.divs.map((d) => [String(ts(d.date)), { amount: d.amount, date: ts(d.date) }]));
  return JSON.stringify({ chart: { result: [{ meta: { symbol: "X", regularMarketPrice: 999999, regularMarketTime: 1796331600 }, timestamp: dates.map(ts), events: { dividends }, indicators: { quote: [{ close }], adjclose: [{ adjclose: adjc }] } }], error: null } });
}
function fakeFetch(opts: { leakAfterCutoff?: boolean; driftB?: Asset } = {}): { f: FetchLike; calls: string[] } {
  const calls: string[] = [];
  const raws = new Map(ASSETS.map((a) => [a, rawSeries(a)] as const));
  const f: FetchLike = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const sym = u.pathname.split("/").pop() as Asset;
    const raw = raws.get(sym)!;
    const adj = adjOf(raw);
    const leak = opts.leakAfterCutoff ? { dates: ["2020-01-02", "2020-01-03", "2026-11-20"], value: 12345 } : undefined;
    const isB = u.hostname === "query2.finance.yahoo.com";
    const scale = isB && opts.driftB === sym ? (i: number) => Math.exp((0.005 * i) / 252) : () => 1;
    return { status: 200, text: async () => chartJson(raw, adj, leak, scale) };
  };
  return { f, calls };
}
const noSleep = async (): Promise<void> => undefined;

function syntheticPrices(): Prices {
  const out = {} as Prices;
  for (const a of ASSETS) {
    const raw = rawSeries(a);
    const adj = adjOf(raw);
    out[a] = new Map(raw.dates.map((d) => [d, adj.get(d)!] as const));
  }
  return out;
}
const flat = (dates: string[], over: Partial<Record<Asset, Record<string, number>>> = {}): Prices => {
  const out = {} as Prices;
  for (const a of ASSETS) out[a] = new Map(dates.map((d) => [d, over[a]?.[d] ?? 100] as const));
  return out;
};
const per = (start: string, end: string): Period => ({ label: start.slice(0, 7), start, end });

// ---------------------------------------------------------------- spec and sealed-date refusal
test("spec: canonical hash pinned and asserted; stamps; dev end and sealed holdout", () => {
  assert.equal(specHashOf(FROZEN_SPEC), FROZEN_SPEC_HASH);
  assert.equal(assertFrozenSpec(), FROZEN_SPEC_HASH);
  assert.equal(specHashOf(JSON.parse(JSON.stringify(FROZEN_SPEC))), FROZEN_SPEC_HASH);
  assert.notEqual(specHashOf({ ...FROZEN_SPEC, version: 2 }), FROZEN_SPEC_HASH);
  assert.deepEqual([FROZEN_SPEC.proven, FROZEN_SPEC.liveReady, FROZEN_SPEC.sealedHoldoutTouched, FROZEN_SPEC.liveOrders], [false, false, false, 0]);
  assert.equal(FROZEN_SPEC.split.devEndDate, "2019-12-31");
  assert.equal(FROZEN_SPEC.costs.bpsPerSide, 3);
  assert.equal(FROZEN_SPEC.signal.lookbackMonthEnds, 10);
  assert.deepEqual([...RISKY], ["SPY", "EFA", "IEF", "VNQ", "GLD"]);
  assert.equal(MAX_PERIOD2, Date.parse("2019-12-31T23:59:59Z") / 1000);
});

test("sealed holdout: any date after 2019-12-31 is refused before any URL is built, fetch issued or row parsed", async () => {
  assert.equal(assertDevDate("2019-12-31"), "2019-12-31");
  for (const d of ["2020-01-01", "2020-01-02", "2026-11-30", "2027-01-01"]) assert.throws(() => assertDevDate(d), /sealed-holdout-date/u, d);
  assert.throws(() => assertDevDate("2019-13-01"), /bad-date/u);
  assert.throws(() => assertDevDate("20191231"), /bad-date/u);
  assert.equal(period2For("2019-12-31"), 1577836799);
  assert.throws(() => period2For("2020-01-01"), /sealed-holdout-end-date/u);
  assert.throws(() => buildYahooUrl("query1.finance.yahoo.com", "SPY", "2020-01-01"), /sealed-holdout-end-date/u);
  const { f, calls } = fakeFetch();
  await assert.rejects(() => fetchBothSources("2020-01-01", { fetchImpl: f, sleep: noSleep }), /sealed-holdout-end-date/u);
  await assert.rejects(() => fetchAllowed("https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1577923200&interval=1d&events=div,split", { fetchImpl: f }), /sealed-holdout-period2/u);
  await assert.rejects(() => fetchAllowed("https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1796331600&interval=1d&events=div,split", { fetchImpl: f }), /sealed-holdout-period2/u);
  await assert.rejects(() => runDev({ outDir: join(tmpdir(), "etr-never"), endDate: "2020-01-01", fetchOptions: { fetchImpl: f, sleep: noSleep } }), /sealed-holdout-end-date/u);
  await assert.rejects(() => main(["run", "--out-dir", join(tmpdir(), "etr-never"), "--end-date", "2026-11-30"]), /sealed-holdout-end-date/u);
  assert.deepEqual(calls, [], "no request was issued");
});

test("URL allow-list: unknown hosts, schemes, paths, symbols, query shapes are refused before fetch", async () => {
  const ok = "https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split";
  assert.equal(assertAllowedUrl(ok).hostname, "query1.finance.yahoo.com");
  assert.equal(assertAllowedUrl(buildYahooUrl("query2.finance.yahoo.com", "GLD", "2019-12-31", "div")).hostname, "query2.finance.yahoo.com");
  const bad = [
    "http://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://stooq.com/q/d/l/?s=spy.us&d1=20040101&d2=20191231&i=d",
    "https://evil.example.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://query1.finance.yahoo.com.evil.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://user:pw@query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://query1.finance.yahoo.com:8443/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://query1.finance.yahoo.com/v7/finance/download/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://query1.finance.yahoo.com/v8/finance/chart/QQQ?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://query1.finance.yahoo.com/v8/finance/chart/SPY/../QQQ?period1=1072915200&period2=1577836799&interval=1d&events=div,split",
    "https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1m&events=div,split",
    "https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=div,split&range=max",
    "https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&interval=1d&events=div,split",
    "https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=1072915200&period2=1577836799&interval=1d&events=earn",
    "https://query1.finance.yahoo.com/v8/finance/chart/SPY?period1=0&period2=1577836799&interval=1d&events=div,split",
    "not a url",
  ];
  let called = 0;
  const spy: FetchLike = async () => (called += 1, { status: 200, text: async () => "{}" });
  for (const u of bad) await assert.rejects(() => fetchAllowed(u, { fetchImpl: spy }), /ETF_TREND_ROT_REFUSED/u, u);
  assert.equal(called, 0, "refused before fetch was called");
});

test("fetch retries 429 with back-off then fails closed", async () => {
  const url = buildYahooUrl("query1.finance.yahoo.com", "SPY", "2019-12-31");
  let n = 0;
  const waits: number[] = [];
  const f: FetchLike = async () => (n += 1, n < 3 ? { status: 429, text: async () => "" } : { status: 200, text: async () => "ok" });
  assert.equal(await fetchAllowed(url, { fetchImpl: f, sleep: async (ms) => void waits.push(ms) }), "ok");
  assert.deepEqual(waits, [2000, 4000]);
  const dead: FetchLike = async () => ({ status: 429, text: async () => "" });
  await assert.rejects(() => fetchAllowed(url, { fetchImpl: dead, sleep: noSleep, maxAttempts: 3 }), /fetch-failed:429/u);
  const nf: FetchLike = async () => ({ status: 404, text: async () => "" });
  await assert.rejects(() => fetchAllowed(url, { fetchImpl: nf, sleep: noSleep }), /fetch-failed:404/u);
});

test("parseChart drops rows and dividends after 2019-12-31 from their timestamps alone, never reads their values, and ignores meta", () => {
  const d = (s: string): number => ts(s);
  const text = JSON.stringify({
    chart: {
      result: [
        {
          meta: { regularMarketPrice: 777777, regularMarketTime: 1796331600 },
          timestamp: [d("2019-12-30"), d("2019-12-31"), Date.parse("2020-01-01T00:00:00Z") / 1000, d("2020-01-02"), d("2026-11-20")],
          events: { dividends: { a: { amount: 1, date: d("2019-12-31") }, b: { amount: 2, date: d("2020-01-02") } } },
          indicators: { quote: [{ close: [100, 101, "GARBAGE", "GARBAGE", { bad: true }] }], adjclose: [{ adjclose: [50, 51, "GARBAGE", null, "x"] }] },
        },
      ],
    },
  });
  const p = parseChart(text, "SPY");
  assert.deepEqual(p.rows.map((r) => [r.date, r.close, r.adjclose]), [["2019-12-30", 100, 50], ["2019-12-31", 101, 51]]);
  assert.equal(p.droppedAfterCutoff, 3, "2 rows (2020-01-02, 2026-11-20) + 1 dividend");
  assert.equal(p.nullRows, 1, "2020-01-01T00:00Z is still 2019-12-31 in New York; its garbage value is a null row");
  assert.deepEqual(p.dividends, [{ date: "2019-12-31", amount: 1 }]);
  // 2020-01-01T00:00:00Z is 2019-12-31 19:00 ET: the same Eastern date is still the dev window; 2020-01-02 14:30Z is not
  assert.equal(etDateOf(Date.parse("2020-01-01T00:00:00Z") / 1000), "2019-12-31");
  assert.equal(etDateOf(Date.parse("2020-01-02T14:30:00Z") / 1000), "2020-01-02");
  assert.throws(() => parseChart(text, "SPY", "2020-01-02"), /sealed-holdout-end-date/u);
  assert.throws(() => parseChart("{}", "SPY"), /parse:no-result/u);
  const nulls = parseChart(JSON.stringify({ chart: { result: [{ timestamp: [d("2019-12-30"), d("2019-12-31")], indicators: { quote: [{ close: [null, 5] }], adjclose: [{ adjclose: [4, 0] }] } }] } }), "SPY");
  assert.equal(nulls.rows.length, 0);
  assert.equal(nulls.nullRows, 2);
});

// ---------------------------------------------------------------- two-source reconciliation
const cd = (symbol: string, rows: ChartData["rows"], dividends: ChartData["dividends"] = []): ChartData => ({ symbol, rows, dividends, droppedAfterCutoff: 0, nullRows: 0 });

test("reconstructTotalReturn reinvests the dividend at the ex-date close; non-trading ex-dates apply on the next session", () => {
  const rows = [{ date: "2010-01-04", close: 100, adjclose: 0 }, { date: "2010-01-05", close: 100, adjclose: 0 }, { date: "2010-01-06", close: 99, adjclose: 0 }];
  const tr = reconstructTotalReturn({ rows, dividends: [{ date: "2010-01-05", amount: 1 }] });
  assert.equal(tr.get("2010-01-04"), 1);
  assert.ok(Math.abs(tr.get("2010-01-05")! - 1.01) < 1e-12);
  assert.ok(Math.abs(tr.get("2010-01-06")! - 1.01 * 0.99) < 1e-12);
  const weekend = reconstructTotalReturn({ rows, dividends: [{ date: "2010-01-03", amount: 1 }] });
  assert.ok(Math.abs(weekend.get("2010-01-04")! - 1) < 1e-12, "the first row carries no return");
  const late = reconstructTotalReturn({ rows, dividends: [{ date: "2010-01-05", amount: 0.5 }, { date: "2010-01-05", amount: 0.5 }] });
  assert.ok(Math.abs(late.get("2010-01-05")! - 1.01) < 1e-12, "same-day dividends add");
  assert.equal(calendarDaysBetween("2010-01-01", "2011-01-01"), 365);
});

test("reconciliation: PASS at <= 25 bps/yr, fail-closed DATA_DIVERGENCE above it, and on date-set mismatches", () => {
  const rowsA = [{ date: "2010-01-01", close: 100, adjclose: 100 }, { date: "2011-01-01", close: 110, adjclose: 110 }];
  const cagrA = cagr(1.1, 365);
  const withDiff = (bps: number): ChartData => cd("SPY", [{ date: "2010-01-01", close: 100, adjclose: 0 }, { date: "2011-01-01", close: 100 * (1 + cagrA + bps / 1e4) ** (365 / 365.25), adjclose: 0 }]);
  const same = reconcileSymbol("SPY", cd("SPY", rowsA), withDiff(0), "2010-01-01", "2011-01-01");
  assert.ok(same.ok && same.diffBpsPerYear < 1e-6);
  const lo = reconcileSymbol("SPY", cd("SPY", rowsA), withDiff(24.9), "2010-01-01", "2011-01-01");
  assert.ok(Math.abs(lo.diffBpsPerYear - 24.9) < 0.01 && lo.ok);
  const hi = reconcileSymbol("SPY", cd("SPY", rowsA), withDiff(25.1), "2010-01-01", "2011-01-01");
  assert.ok(Math.abs(hi.diffBpsPerYear - 25.1) < 0.01 && !hi.ok);
  assert.equal(MAX_CAGR_DIFF_BPS, 25);
  // dividends close the gap between raw close and adjclose: 1% dividend
  const adj = cd("SPY", [{ date: "2010-01-01", close: 100, adjclose: 100 }, { date: "2011-01-01", close: 100, adjclose: 101 }]);
  const raw = cd("SPY", [{ date: "2010-01-01", close: 100, adjclose: 0 }, { date: "2011-01-01", close: 100, adjclose: 0 }], [{ date: "2011-01-01", amount: 1 }]);
  assert.ok(reconcileSymbol("SPY", adj, raw, "2010-01-01", "2011-01-01").ok);
  assert.ok(!reconcileSymbol("SPY", adj, { ...raw, dividends: [] }, "2010-01-01", "2011-01-01").ok, "missing dividend: 100 bps gap");
  // date-set parity: more than 5 dates in only one source fails closed
  const mk = (n: number): ChartData["rows"] => [{ date: "2010-01-01", close: 100, adjclose: 100 }, ...Array.from({ length: n }, (_, i) => ({ date: `2010-06-${String(i + 1).padStart(2, "0")}`, close: 100, adjclose: 100 })), { date: "2011-01-01", close: 100, adjclose: 100 }];
  assert.ok(reconcileSymbol("SPY", cd("SPY", mk(5)), cd("SPY", mk(0)), "2010-01-01", "2011-01-01").ok);
  assert.ok(!reconcileSymbol("SPY", cd("SPY", mk(6)), cd("SPY", mk(0)), "2010-01-01", "2011-01-01").ok);
  // missing endpoints are NaN and fail closed
  const nan = reconcileSymbol("SPY", cd("SPY", rowsA), cd("SPY", rowsA.slice(0, 1)), "2010-01-01", "2011-01-01");
  assert.ok(Number.isNaN(nan.diffBpsPerYear) && !nan.ok);
});

// ---------------------------------------------------------------- calendar and causal signal
test("signal: ON iff the close is strictly above the mean of exactly 10 month-end closes including today", () => {
  assert.equal(signalOn(Array(10).fill(100)), false, "equal is OFF");
  assert.equal(signalOn([...Array(9).fill(100), 100.0001]), true);
  assert.equal(signalOn([...Array(9).fill(100), 99.9999]), false);
  assert.equal(signalOn([200, ...Array(8).fill(100), 105]), false);
  assert.equal(signalOn([...Array(9).fill(100), 101, 200]), false, "11 closes are not a valid window");
  assert.equal(signalOn(Array(9).fill(100)), false);
});

test("decisions: 10 month-end window, strict >, execution on the first trading day of the next month, first decision month derived from data", () => {
  // two dates per month: the 3rd and the 28th. SPY month-end closes: 200 then nine 100s then 101.
  const months: string[] = [];
  for (let i = 0; i < 17; i += 1) months.push(`${2005 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`);
  const dates = months.flatMap((m) => [`${m}-03`, `${m}-28`]);
  const spyEnd = [200, 100, 100, 100, 100, 100, 100, 100, 100, 100, 101, 100, 100, 100, 100, 100, 100];
  const over: Partial<Record<Asset, Record<string, number>>> = { SPY: Object.fromEntries(months.map((m, i) => [`${m}-28`, spyEnd[i]!])) };
  const prices = flat(dates, over);
  const cal = buildCalendar(prices);
  assert.equal(cal.months.length, 17);
  assert.equal(cal.monthEnd[0], "2005-01-28");
  assert.equal(cal.firstDay[1], "2005-02-03");
  const dec = buildDecisions(prices, cal);
  assert.equal(dec[0]!.month, "2005-10", "the 10th month-end close is the first decision (months 1..10)");
  assert.equal(dec[0]!.decisionDate, "2005-10-28");
  assert.equal(dec[0]!.execDate, "2005-11-03");
  assert.equal(dec[0]!.on[0], false, "window holds the 200: mean 110 > 100");
  assert.equal(dec[1]!.month, "2005-11");
  assert.equal(dec[1]!.on[0], true, "101 > mean(100 x 9, 101) = 100.1; an 11-close window would give OFF");
  assert.equal(dec[2]!.on[0], false, "100 < mean of 100s + 101");
  assert.deepEqual(dec[0]!.on.slice(1), [false, false, false, false], "flat assets are never strictly above their mean");
  assert.equal(dec.at(-1)!.month, "2006-04", "the last month has no execution day, so no decision for it");
  assert.equal(dec.at(-1)!.execDate, "2006-05-03");
});

test("real-shaped calendar: first decision month from the data, last execution 2019-12-02, final mark 2019-12-31, no later date exists", () => {
  const prices = syntheticPrices();
  const cal = buildCalendar(prices);
  assert.equal(cal.dates[0], "2004-11-18", "latest inception (GLD) bounds the common calendar");
  assert.equal(cal.dates.at(-1), "2019-12-31");
  assert.ok(cal.dates.every((d) => d <= "2019-12-31"));
  const dec = buildDecisions(prices, cal);
  assert.equal(dec[0]!.month, "2005-08");
  assert.equal(dec[0]!.execDate, "2005-09-01");
  assert.equal(dec.at(-1)!.month, "2019-11");
  assert.equal(dec.at(-1)!.execDate, "2019-12-02");
  assert.equal(dec.length, 172);
  const periods = buildPeriods(dec, cal);
  assert.equal(periods.at(-1)!.end, "2019-12-31");
  assert.equal(periods[0]!.start, dec[0]!.execDate);
  periods.slice(0, -1).forEach((p, i) => assert.equal(p.end, periods[i + 1]!.start));
  dec.forEach((d) => assert.ok(d.execDate > d.decisionDate && d.execDate.slice(0, 7) > d.decisionDate.slice(0, 7)));
});

test("zero lookahead: changing any price after the decision date never changes that decision or any earlier one", () => {
  const prices = syntheticPrices();
  const cal = buildCalendar(prices);
  const base = buildDecisions(prices, cal);
  const j = 60;
  const cut = base[j]!.decisionDate;
  const r = rng(99);
  const perturbed = {} as Prices;
  for (const a of ASSETS) perturbed[a] = new Map([...prices[a]].map(([d, p]) => [d, d > cut ? p * (0.5 + r()) : p] as const));
  const again = buildDecisions(perturbed, buildCalendar(perturbed));
  assert.deepEqual(again.slice(0, j + 1), base.slice(0, j + 1));
  assert.notDeepEqual(again.slice(j + 1, j + 20).map((d) => d.on), base.slice(j + 1, j + 20).map((d) => d.on), "later decisions do change");
  // the period return for decision j depends only on prices from t_exec(m+1) to t_exec(m+2)
  const per = buildPeriods(base, cal);
  const targets = base.map((d) => weightsFromSignal(d.on));
  const sim = simulate(targets, per, prices, 0);
  const manual = ASSETS.reduce((s, a, i) => s + targets[j]![i]! * (prices[a].get(per[j]!.end)! / prices[a].get(per[j]!.start)! - 1), 0);
  assert.ok(Math.abs(sim.gross[j]! - manual) < 1e-12);
});

test("weights: ON gets 20%, OFF's 20% goes to SHY; no leverage or shorting", () => {
  assert.deepEqual(weightsFromSignal([true, true, true, true, true]), [0.2, 0.2, 0.2, 0.2, 0.2, 0]);
  const w = weightsFromSignal([true, false, true, false, false]);
  assert.deepEqual(w.slice(0, 5), [0.2, 0, 0.2, 0, 0]);
  assert.ok(Math.abs(w[5]! - 0.6) < 1e-12);
  for (const s of [[false, false, false, false, false], [true, false, false, true, true]]) {
    const x = weightsFromSignal(s);
    assert.ok(Math.abs(x.reduce((a, b) => a + b, 0) - 1) < 1e-12 && x.every((v) => v >= 0));
  }
  assert.deepEqual(SPY_ONLY, [1, 0, 0, 0, 0, 0]);
  assert.deepEqual(SIXTY_FORTY, [0.6, 0, 0.4, 0, 0, 0]);
  assert.deepEqual(EW5, [0.2, 0.2, 0.2, 0.2, 0.2, 0]);
});

// ---------------------------------------------------------------- costs, tax, benchmarks
test("costs: 3 bps/side x sum |w_target - w_drifted|; first rebalance from cash; 2x is 6 bps; a full risky-to-SHY switch is 6 bps / 12 bps", () => {
  const dates = ["2010-01-04", "2010-02-01", "2010-03-01", "2010-04-01"];
  const prices = flat(dates);
  const periods = [per(dates[0]!, dates[1]!), per(dates[1]!, dates[2]!), per(dates[2]!, dates[3]!)];
  const allOn = weightsFromSignal([true, true, true, true, true]);
  const allOff = weightsFromSignal([false, false, false, false, false]);
  const r = simulate([allOn, allOn, allOff], periods, prices, 3);
  assert.ok(Math.abs(r.turnover[0]! - 1) < 1e-12 && Math.abs(r.cost[0]! - 0.0003) < 1e-15, "100% in from cash: 3 bps");
  assert.ok(Math.abs(r.net[0]! - -0.0003) < 1e-15);
  assert.equal(r.cost[1], 0, "no change, flat prices, no drift: no cost");
  assert.ok(Math.abs(r.turnover[2]! - 2) < 1e-12 && Math.abs(r.cost[2]! - 0.0006) < 1e-15, "sell 100% risky + buy 100% SHY = 200% traded = 6 bps");
  const r2 = simulate([allOn, allOn, allOff], periods, prices, 6);
  assert.ok(Math.abs(r2.cost[0]! - 0.0006) < 1e-15 && Math.abs(r2.cost[2]! - 0.0012) < 1e-15, "2x costs are 6 bps/side");
  const one = weightsFromSignal([false, true, true, true, true]);
  const partial = simulate([allOn, one], periods.slice(0, 2), prices, 3);
  assert.ok(Math.abs(partial.turnover[1]! - 0.4) < 1e-12 && Math.abs(partial.cost[1]! - 0.00012) < 1e-15, "one ETF flips: 20% out + 20% in = 1.2 bps");
  const zero = simulate([allOn, allOff], periods.slice(0, 2), prices, 0);
  assert.equal(zero.cost[1], 0);
});

test("costs use drifted weights: 60/40 rebalanced after SPY +10% pays on the drift only", () => {
  const dates = ["2010-01-04", "2010-02-01", "2010-03-01"];
  const prices = flat(dates, { SPY: { "2010-02-01": 110, "2010-03-01": 110 } });
  const periods = [per(dates[0]!, dates[1]!), per(dates[1]!, dates[2]!)];
  const r = simulate([SIXTY_FORTY, SIXTY_FORTY], periods, prices, 3);
  const g = 0.6 * 0.1;
  const spyW = (0.6 * 1.1) / (1 + g);
  const iefW = 0.4 / (1 + g);
  const delta = Math.abs(0.6 - spyW) + Math.abs(0.4 - iefW);
  assert.ok(Math.abs(r.turnover[1]! - delta) < 1e-12);
  assert.ok(Math.abs(r.cost[1]! - 0.0003 * delta) < 1e-15);
  assert.ok(Math.abs(r.net[1]! - ((1 - 0.0003 * delta) * 1 - 1)) < 1e-15, "flat second period, only the cost remains");
});

test("benchmarks: SPY buy-and-hold pays only the initial 3 bps and never rebalances; EW5 and 60/40 rebalance on the same dates", () => {
  const dates = ["2010-01-04", "2010-02-01", "2010-03-01", "2010-04-01"];
  const px = { SPY: { "2010-02-01": 105, "2010-03-01": 100, "2010-04-01": 120 }, EFA: { "2010-02-01": 95, "2010-03-01": 100, "2010-04-01": 90 } };
  const prices = flat(dates, px);
  const periods = [per(dates[0]!, dates[1]!), per(dates[1]!, dates[2]!), per(dates[2]!, dates[3]!)];
  const spy = simulate(periods.map(() => SPY_ONLY), periods, prices, 3, true);
  assert.ok(Math.abs(spy.net[0]! - ((1 - 0.0003) * 1.05 - 1)) < 1e-15);
  assert.ok(Math.abs(spy.net[1]! - (100 / 105 - 1)) < 1e-15);
  assert.ok(Math.abs(spy.net[2]! - 0.2) < 1e-15);
  assert.deepEqual(spy.cost.slice(1), [0, 0]);
  const ew = simulate(periods.map(() => EW5), periods, prices, 3);
  assert.ok(Math.abs(ew.gross[0]! - 0.2 * (0.05 - 0.05)) < 1e-15, "SPY +5%, EFA -5%, others flat");
  assert.ok(Math.abs(ew.cost[1]! - 0.0003 * 0.02) < 1e-12, "SPY 21%/EFA 19% drift back to 20%: |0.01| x 2 = 2% traded");
  const six = simulate(periods.map(() => SIXTY_FORTY), periods, prices, 3);
  assert.ok(Math.abs(six.gross[0]! - 0.6 * 0.05) < 1e-15);
});

test("FIFO realized-gain share held < 365 days (informational)", () => {
  const d = ["2010-01-04", "2010-02-01", "2011-03-01", "2011-04-01", "2011-05-02"];
  const prices = flat(d, { SPY: { "2010-02-01": 110, "2011-03-01": 120, "2011-04-01": 132, "2011-05-02": 132 }, SHY: { "2010-02-01": 100, "2011-03-01": 101, "2011-04-01": 101, "2011-05-02": 101 } });
  const periods = [per(d[0]!, d[1]!), per(d[1]!, d[2]!), per(d[2]!, d[3]!), per(d[3]!, d[4]!)];
  const spy = [1, 0, 0, 0, 0, 0];
  const shy = [0, 0, 0, 0, 0, 1];
  const r = simulate([spy, shy, spy, shy], periods, prices, 0);
  // p1 start: sell SPY lot (28 days, +10%) ST gain 0.1; buy SHY with 1.1. p2 start: sell SHY (393 days) LT gain 0.011; buy SPY at 120 with 1.111.
  // p3 start: sell SPY lot (31 days) ST gain 1.111/120 x 12 = 0.1111; buy SHY.
  const st = 0.1 + (1.111 / 120) * 12;
  assert.ok(Math.abs(r.tax.shortTermPositiveGains - st) < 1e-9);
  assert.ok(Math.abs(r.tax.longTermPositiveGains - 0.011) < 1e-9);
  assert.ok(Math.abs(r.tax.shortTermShareOfPositiveGains - st / (st + 0.011)) < 1e-9);
  // FIFO: two lots, the older one (long-term) is consumed first
  const e = ["2010-01-04", "2011-02-01", "2011-03-01"];
  const p2 = flat(e, { SPY: { "2011-02-01": 200, "2011-03-01": 200 } });
  const per2 = [per(e[0]!, e[1]!), per(e[1]!, e[2]!), per("2011-03-01", "2011-03-01")];
  const f = simulate([[0.5, 0, 0, 0, 0, 0.5], [1, 0, 0, 0, 0, 0], [0.5, 0, 0, 0, 0, 0.5]], per2, p2, 0);
  // period 0: buy 0.5 SPY at 100 (lot A, 0.005 units) ; period 1 start (2011-02-01, px 200): value 0.5*2+0.5=1.5, target SPY 1.5 -> buy 0.5 more... no sells
  // period 2 start (2011-03-01): sell 0.75 SPY value: FIFO sells lot A (395 days, LT) first
  assert.ok(f.tax.longTermPositiveGains > 0 && f.tax.shortTermPositiveGains === 0 && f.tax.shortTermShareOfPositiveGains === 0);
  const none = simulate([spy, spy], periods.slice(0, 2), prices, 0);
  assert.ok(Number.isNaN(none.tax.shortTermShareOfPositiveGains), "no realized gains: NaN, not 0");
  const loss = flat(d.slice(0, 3), { SPY: { "2010-02-01": 90, "2011-03-01": 90 } });
  const l = simulate([spy, shy], [per(d[0]!, d[1]!), per(d[1]!, d[2]!)], loss, 0);
  assert.equal(l.tax.shortTermPositiveGains, 0);
  assert.ok(l.tax.netRealizedShortTerm < 0, "losses reduce net realized but are not positive gains");
});

// ---------------------------------------------------------------- statistics
test("statistics: Sharpe (excess over SHY and raw), CAGR, drawdown, nearest-rank percentile", () => {
  const r = [0.02, -0.01, 0.03, 0.0, 0.01, -0.02];
  const m = mean(r);
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / 5);
  assert.ok(Math.abs(sampleSd(r) - sd) < 1e-15);
  assert.ok(Math.abs(annualizedSharpe(r) - (m / sd) * Math.sqrt(12)) < 1e-12);
  const rf = [0.001, 0.001, 0.002, 0.001, 0.0, 0.001];
  const ex = r.map((x, i) => x - rf[i]!);
  assert.ok(Math.abs(excessSharpe(r, rf) - (mean(ex) / sampleSd(ex)) * Math.sqrt(12)) < 1e-12);
  assert.notEqual(excessSharpe(r, rf), annualizedSharpe(r));
  assert.ok(Number.isNaN(annualizedSharpe([0.01, 0.01, 0.01])), "zero variance is NaN");
  assert.ok(Number.isNaN(excessSharpe([0.01], [0.0])));
  assert.ok(Number.isNaN(excessSharpe([0.01, 0.02], [0.0])));
  assert.ok(Math.abs(finalValue([0.1, -0.1]) - 0.99) < 1e-15);
  assert.ok(Math.abs(cagr(2, 365.25) - 1) < 1e-12);
  assert.ok(Math.abs(maxDrawdown([0.5, -0.5, 0.1, -0.2]) - (1 - (1.5 * 0.5 * 1.1 * 0.8) / 1.5)) < 1e-12);
  assert.ok(Math.abs(maxDrawdown([0.1, 0.1]) - 0) < 1e-15);
  assert.ok(Math.abs(maxDrawdown([-0.2]) - 0.2) < 1e-15, "drawdown counts from the starting 1.0");
  const xs = [5, 1, 9, 3, 7, 2, 8, 4, 6, 10];
  assert.equal(percentileNearestRank(xs, 0.9), 9, "sorted[ceil(0.9 x 10) - 1]");
  assert.equal(percentileNearestRank([1, 2, 3], 0.9), 3);
  assert.ok(Number.isNaN(percentileNearestRank([1, Number.NaN, 3], 0.9)));
});

// ---------------------------------------------------------------- exact circular-shift timing null
test("timing null: exact set of all M-1 non-zero circular shifts (independent brute-force check), p-value and p90", () => {
  const M = 6;
  const dates = Array.from({ length: M + 1 }, (_, i) => `2010-${String(i + 1).padStart(2, "0")}-04`);
  const spyRets = [0.05, -0.03, 0.04, 0.02, -0.06, 0.03];
  let p = 100;
  const spyPx: Record<string, number> = { [dates[0]!]: 100 };
  spyRets.forEach((x, i) => (spyPx[dates[i + 1]!] = p *= 1 + x));
  const shyPx: Record<string, number> = Object.fromEntries(dates.map((d, i) => [d, 100 * 1.001 ** i]));
  const prices = flat(dates, { SPY: spyPx, SHY: shyPx });
  const periods = Array.from({ length: M }, (_, i) => per(dates[i]!, dates[i + 1]!));
  const onPattern = [true, false, true, true, false, false];
  const decisions: Decision[] = onPattern.map((o, i) => ({ month: `m${i}`, decisionDate: dates[i]!, execDate: dates[i]!, on: [o, false, false, false, false] }));
  const shy = periods.map(() => 0.001);
  const sharpes = circularShiftSharpes(decisions, periods, prices, 0, shy);
  assert.equal(sharpes.length, M - 1);
  // independent re-derivation: per-period return = 0.2 x on x r_spy + (SHY weight) x 0.001 where SHY gets 0.2 per OFF asset (SPY off + 4 flat OFF)
  const expected: number[] = [];
  for (let s = 1; s < M; s += 1) {
    const net = periods.map((_, j) => {
      const on = onPattern[(j + s) % M]!;
      return (on ? 0.2 * spyRets[j]! + 0.8 * 0.001 : 1.0 * 0.001) + 0;
    });
    const ex = net.map((x) => x - 0.001);
    const mu = ex.reduce((a, b) => a + b, 0) / M;
    const v = ex.reduce((a, b) => a + (b - mu) ** 2, 0) / (M - 1);
    expected.push((mu / Math.sqrt(v)) * Math.sqrt(12));
  }
  sharpes.forEach((x, i) => assert.ok(Math.abs(x - expected[i]!) < 1e-9, `shift ${i + 1}: ${x} vs ${expected[i]}`));
  assert.deepEqual(circularShiftSharpes(decisions, periods, prices, 0, shy), sharpes, "deterministic");
  // the actual (s = 0) path is excluded from the null and its Sharpe is computed the same way
  const actual = excessSharpe(simulate(decisions.map((d) => weightsFromSignal(d.on)), periods, prices, 0).net, shy);
  assert.ok(!sharpes.some((x) => x === actual) || sharpes.filter((x) => x === actual).length < M - 1);
  const p90 = percentileNearestRank(sharpes, 0.9);
  assert.equal(p90, [...sharpes].sort((a, b) => a - b)[Math.ceil(0.9 * (M - 1)) - 1]);
  const pValue = sharpes.filter((x) => x >= actual).length / (M - 1);
  assert.ok(pValue >= 0 && pValue <= 1 && Number.isInteger(pValue * (M - 1)));
  // constant signal: every shift is identical to the actual path, so p = 1
  const constOn = decisions.map((d) => ({ ...d, on: [true, true, true, true, true] }));
  const cs = circularShiftSharpes(constOn, periods, prices, 0, shy);
  assert.ok(cs.every((x) => x === cs[0]));
  const ca = excessSharpe(simulate(constOn.map((d) => weightsFromSignal(d.on)), periods, prices, 0).net, shy);
  assert.equal(cs.filter((x) => x >= ca - 1e-12).length / (M - 1), 1);
  // 2x costs lower every shift's Sharpe
  const s6 = circularShiftSharpes(decisions, periods, prices, 6, shy);
  s6.forEach((x, i) => assert.ok(x < sharpes[i]!));
});

test("evaluateAll: M-1 shifts at both cost levels, 2008 removal drops exactly the 12 periods starting in 2008, costs lower every net metric", () => {
  const prices = syntheticPrices();
  const cal = buildCalendar(prices);
  const ev = evaluateAll(prices, cal);
  assert.equal(ev.decisionsCount, 172);
  assert.equal(ev.cases.x1.nullShifts, 171);
  assert.equal(ev.cases.x2.nullShifts, 171);
  assert.equal(ev.ex2008.periodsRemoved, 12);
  assert.equal(ev.firstDecisionMonth, "2005-08");
  assert.equal(ev.finalMarkDate, "2019-12-31");
  // independent recomputation of the 2008-removed Sharpe
  const dec = buildDecisions(prices, cal);
  const periods = buildPeriods(dec, cal);
  const shy = periods.map((q) => prices.SHY.get(q.end)! / prices.SHY.get(q.start)! - 1);
  const strat = simulate(dec.map((d) => weightsFromSignal(d.on)), periods, prices, 3);
  const sixty = simulate(periods.map(() => SIXTY_FORTY), periods, prices, 3);
  const keep = periods.map((q) => !q.label.startsWith("2008-"));
  assert.ok(Math.abs(ev.ex2008.strat - excessSharpe(strat.net.filter((_, i) => keep[i]), shy.filter((_, i) => keep[i]))) < 1e-12);
  assert.ok(Math.abs(ev.ex2008.sixty - excessSharpe(sixty.net.filter((_, i) => keep[i]), shy.filter((_, i) => keep[i]))) < 1e-12);
  assert.notEqual(ev.ex2008.strat, ev.cases.x1.strat.sharpe);
  assert.ok(ev.cases.x2.strat.cagr < ev.cases.x1.strat.cagr && ev.cases.x2.sixty.cagr < ev.cases.x1.sixty.cagr);
  assert.ok(ev.cases.x1.strat.sharpe !== ev.cases.x1.strat.sharpeRaw);
  assert.ok(ev.cases.x1.nullP >= 1 / 171 || ev.cases.x1.nullP === 0);
  assert.ok(Math.abs(ev.cases.x1.strat.periodCount - 172) < 1e-9);
  assert.ok(Number.isFinite(ev.tax.shortTermShareOfPositiveGains) || Number.isNaN(ev.tax.shortTermShareOfPositiveGains));
  assert.ok(ev.avgMonthlyTurnover > 0 && ev.avgMonthlyTurnover < 2);
});

// ---------------------------------------------------------------- gates
const pm = (o: Partial<PathMetrics> = {}): PathMetrics => ({ cagr: 0.06, totalReturn: 1, sharpe: 0.5, sharpeRaw: 0.8, mdd: 0.2, periodCount: 100, ...o });
const goodCase = (): CostCase => ({ strat: pm({ cagr: 0.07, sharpe: 0.9, mdd: 0.2 }), spy: pm({ mdd: 0.5 }), sixty: pm({ cagr: 0.06, sharpe: 0.6, mdd: 0.4 }), ew: pm({ sharpe: 0.7 }), nullP90: 0.6, nullP: 0.01, nullShifts: 171 });
const goodInput = (): GateInput => ({ x1: goodCase(), x2: goodCase(), ex2008: { strat: 0.8, sixty: 0.5 } });
const withCase = (k: "x1" | "x2", f: (c: CostCase) => void): GateInput => {
  const i = goodInput();
  f(i[k]);
  return i;
};

test("gate: all five gates pass -> DEV_PASS; each gate boundary is exact; NaN fails closed", () => {
  const ok = decideGates(goodInput());
  assert.equal(ok.status, "DEV_PASS");
  assert.deepEqual(ok.gates, { g1: true, g2: true, g3: true, g4: true, g5: true });
  const st = (i: GateInput): string => decideGates(i).status;
  const gates = (i: GateInput) => decideGates(i).gates;
  for (const k of ["x1", "x2"] as const) {
    const g = (n: "g1" | "g2" | "g3") => (i: GateInput) => gates(i)[k === "x1" ? n : "g4"];
    // gate 1: CAGR >= 60/40, Sharpe >= 60/40, Sharpe >= EW5 (inclusive)
    assert.equal(g("g1")(withCase(k, (c) => ((c.strat.cagr = 0.06), (c.nullP90 = -1)))), true, "equal CAGR passes");
    assert.equal(g("g1")(withCase(k, (c) => ((c.strat.cagr = 0.0599), (c.nullP90 = -1)))), false);
    assert.equal(g("g1")(withCase(k, (c) => ((c.strat.sharpe = 0.7), (c.nullP90 = -1)))), true, "equal to EW5 and above 60/40 passes");
    assert.equal(g("g1")(withCase(k, (c) => ((c.strat.sharpe = 0.6999), (c.nullP90 = -1)))), false, "below EW5");
    assert.equal(g("g1")(withCase(k, (c) => ((c.ew.sharpe = 0.1), (c.strat.sharpe = 0.6), (c.nullP90 = -1)))), true, "equal to 60/40 passes");
    assert.equal(g("g1")(withCase(k, (c) => ((c.ew.sharpe = 0.1), (c.strat.sharpe = 0.5999), (c.nullP90 = -1)))), false, "below 60/40");
    // gate 2: |MDD| <= 0.60 |SPY MDD| and <= 0.80 |60/40 MDD| (inclusive)
    assert.equal(g("g2")(withCase(k, (c) => ((c.strat.mdd = 0.3), (c.sixty.mdd = 0.5)))), true, "exactly 0.60 x SPY (0.5)");
    assert.equal(g("g2")(withCase(k, (c) => ((c.strat.mdd = 0.3001), (c.sixty.mdd = 0.5)))), false);
    assert.equal(g("g2")(withCase(k, (c) => ((c.strat.mdd = 0.4), (c.spy.mdd = 0.9), (c.sixty.mdd = 0.5)))), true, "exactly 0.80 x 60/40 (0.5)");
    assert.equal(g("g2")(withCase(k, (c) => ((c.strat.mdd = 0.4001), (c.spy.mdd = 0.9), (c.sixty.mdd = 0.5)))), false);
    // gate 3: strictly above the null p90
    assert.equal(g("g3")(withCase(k, (c) => ((c.strat.sharpe = 0.9), (c.nullP90 = 0.8999)))), true);
    assert.equal(g("g3")(withCase(k, (c) => ((c.strat.sharpe = 0.9), (c.nullP90 = 0.9)))), false, "strict >");
  }
  // gate 4 is its own result: a 2x failure alone kills; a 1x failure alone kills
  assert.equal(st(withCase("x2", (c) => (c.strat.cagr = 0.05))), "DEV_KILL");
  assert.deepEqual(gates(withCase("x2", (c) => (c.strat.cagr = 0.05))), { g1: true, g2: true, g3: true, g4: false, g5: true });
  assert.deepEqual(gates(withCase("x1", (c) => (c.nullP90 = 5))), { g1: true, g2: true, g3: false, g4: true, g5: true });
  // gate 5: 2008-removed Sharpe >= 60/40 (inclusive)
  assert.equal(st({ ...goodInput(), ex2008: { strat: 0.5, sixty: 0.5 } }), "DEV_PASS");
  assert.equal(st({ ...goodInput(), ex2008: { strat: 0.4999, sixty: 0.5 } }), "DEV_KILL");
  assert.deepEqual(gates({ ...goodInput(), ex2008: { strat: 0.4999, sixty: 0.5 } }), { g1: true, g2: true, g3: true, g4: true, g5: false });
  assert.deepEqual(decideGates({ ...goodInput(), ex2008: { strat: 0.1, sixty: 0.5 } }).reasons, ["gate 5 failed"]);
  // fail-closed NaN everywhere
  const nanCases: Array<[string, (i: GateInput) => void]> = [
    ["strat.cagr", (i) => (i.x1.strat.cagr = Number.NaN)],
    ["sixty.cagr", (i) => (i.x1.sixty.cagr = Number.NaN)],
    ["strat.sharpe", (i) => (i.x1.strat.sharpe = Number.NaN)],
    ["sixty.sharpe", (i) => (i.x1.sixty.sharpe = Number.NaN)],
    ["ew.sharpe", (i) => (i.x1.ew.sharpe = Number.NaN)],
    ["strat.mdd", (i) => (i.x1.strat.mdd = Number.NaN)],
    ["spy.mdd", (i) => (i.x1.spy.mdd = Number.NaN)],
    ["sixty.mdd", (i) => (i.x1.sixty.mdd = Number.NaN)],
    ["nullP90", (i) => (i.x1.nullP90 = Number.NaN)],
    ["x2.strat.sharpe", (i) => (i.x2.strat.sharpe = Number.NaN)],
    ["x2.nullP90", (i) => (i.x2.nullP90 = Number.NaN)],
    ["ex2008.strat", (i) => (i.ex2008.strat = Number.NaN)],
    ["ex2008.sixty", (i) => (i.ex2008.sixty = Number.NaN)],
  ];
  for (const [name, mutate] of nanCases) {
    const i = goodInput();
    mutate(i);
    assert.equal(st(i), "DEV_KILL", name);
  }
  assert.deepEqual(gatesOneToThree(goodCase()), { g1: true, g2: true, g3: true });
});

// ---------------------------------------------------------------- CLI guards, end-to-end, check
test("--out-dir guard refuses repo paths and symlinks BEFORE any fetch", async () => {
  const root = mkdtempSync(join(tmpdir(), "etr-out-"));
  try {
    assert.throws(() => assertOutDirSafe("src/etf-trend-rot/out"), /out-dir-in-repo/u);
    assert.throws(() => assertOutDirSafe("."), /out-dir-in-repo/u);
    const link = join(root, "link");
    symlinkSync(join(process.cwd(), "docs"), link);
    assert.throws(() => assertOutDirSafe(link), /out-dir-symlink/u);
    assert.throws(() => assertOutDirSafe(join(link, "child")), /out-dir-in-repo/u);
    assert.equal(assertOutDirSafe(join(root, "fresh", "deep")), join(root, "fresh", "deep"));
    const { f, calls } = fakeFetch();
    await assert.rejects(() => runDev({ outDir: "docs/etr-out", fetchOptions: { fetchImpl: f, sleep: noSleep } }), /out-dir-in-repo/u);
    await assert.rejects(() => runDev({ outDir: link, fetchOptions: { fetchImpl: f, sleep: noSleep } }), /out-dir-symlink/u);
    await assert.rejects(() => runDev({ outDir: join(root, "ok"), rawDir: "docs/etr-raw", fetchOptions: { fetchImpl: f, sleep: noSleep } }), /out-dir-in-repo/u);
    await assert.rejects(() => main(["run", "--out-dir", "docs/etr-out"]), /out-dir-in-repo/u);
    await assert.rejects(() => main(["run", "--out-dir", join(root, "x"), "--bogus", "1"]), /unknown-or-incomplete-arg/u);
    assert.deepEqual(calls, [], "nothing was fetched");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("end-to-end: two sources reconcile, aggregate-only report, check recomputes status, tampering refused, leaks after 2019-12-31 dropped", async () => {
  const root = mkdtempSync(join(tmpdir(), "etr-run-"));
  try {
    const { f, calls } = fakeFetch({ leakAfterCutoff: true });
    const report = await runDev({ outDir: join(root, "out"), rawDir: join(root, "raw"), fetchOptions: { fetchImpl: f, sleep: noSleep, delayMs: 0 } });
    assert.equal(calls.length, 12);
    for (const u of calls) assert.ok(new URL(u).searchParams.get("period2") === "1577836799", u);
    assert.deepEqual([...new Set(calls.map((u) => new URL(u).hostname))].sort(), ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]);
    assert.equal(report.data.reconciliationOk, true);
    assert.ok(report.data.perEtf.every((e) => e.ok && e.diffBpsPerYear < 1e-6));
    assert.equal(report.data.rowsDroppedAfterCutoff, 12 * 3, "3 post-cutoff rows per response were dropped");
    assert.deepEqual([report.proven, report.liveReady, report.sealedHoldoutTouched, report.liveOrders], [false, false, false, 0]);
    assert.equal(report.specHash, FROZEN_SPEC_HASH);
    assert.equal(report.calendar!.firstDecisionMonth, "2005-08");
    assert.equal(report.calendar!.finalMarkDate, "2019-12-31");
    assert.equal(report.data.firstDateByEtf.GLD, "2004-11-18");
    assert.ok(report.status === "DEV_PASS" || report.status === "DEV_KILL");
    assert.equal(report.results!.x1.nullShifts, 171);
    const text = readFileSync(join(root, "out", "etf-trend-rot-dev.json"), "utf8");
    assert.doesNotMatch(text, /12345|999999|2020-0[1-9]-|2026-\d\d-\d\d/u, "no post-cutoff data or meta leaks into the report");
    assert.ok(readFileSync(join(root, "out", "etf-trend-rot-dev.md"), "utf8").includes(FROZEN_SPEC_HASH));
    assert.deepEqual(checkReport(text), { ok: true });
    await main(["check", "--file", join(root, "out", "etf-trend-rot-dev.json")]);
    const bad = (m: (x: Record<string, any>) => void, re: RegExp): void => {
      const c = JSON.parse(text) as Record<string, any>;
      m(c);
      assert.throws(() => checkReport(JSON.stringify(c)), re);
    };
    bad((c) => (c.proven = true), /check:stamps/u);
    bad((c) => (c.sealedHoldoutTouched = true), /check:stamps/u);
    bad((c) => (c.specHash = "00"), /check:spec-hash/u);
    bad((c) => (c.window.endDate = "2020-01-31"), /check:end-date-after-dev-end/u);
    bad((c) => (c.leak = { prices: [1] }), /check:forbidden-key/u);
    bad((c) => (c.results.series = [1]), /check:forbidden-key/u);
    bad((c) => (c.note = "saw 2020-02-03"), /check:date-after-dev-end/u);
    bad((c) => (c.results.big = Array.from({ length: 500 }, () => 1)), /check:array-too-long/u);
    bad((c) => (c.status = c.status === "DEV_PASS" ? "DEV_KILL" : "DEV_PASS"), /check:status-mismatch/u);
    bad((c) => (c.results.gateInput.x1.strat.sharpe = 99), /check:status-mismatch|check:status/u);
    bad((c) => (c.status = "DATA_DIVERGENCE"), /check:divergence-shape/u);
    bad((c) => (c.data.perEtf[0].ok = false), /check:status-without-evaluation/u);
    bad((c) => (c.results = null), /check:status-without-evaluation/u);
    assert.throws(() => assertDispatchOnly("x", "on:\n  schedule:\n"), /./u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("end-to-end: a source divergence above 25 bps/yr fails closed with DATA_DIVERGENCE and no strategy result", async () => {
  const root = mkdtempSync(join(tmpdir(), "etr-div-"));
  try {
    const { f } = fakeFetch({ driftB: "IEF" }); // +50 bps/yr drift on source B only
    const report = await runDev({ outDir: join(root, "out"), fetchOptions: { fetchImpl: f, sleep: noSleep, delayMs: 0 } });
    assert.equal(report.status, "DATA_DIVERGENCE");
    assert.equal(report.results, null);
    assert.equal(report.gates, null);
    const bad = report.data.perEtf.filter((e) => !e.ok).map((e) => e.symbol);
    assert.deepEqual(bad, ["IEF"]);
    assert.ok(report.data.perEtf.find((e) => e.symbol === "IEF")!.diffBpsPerYear > 25);
    assert.ok(report.data.perEtf.filter((e) => e.symbol !== "IEF").every((e) => e.diffBpsPerYear < 1e-6));
    assert.deepEqual(checkReport(readFileSync(join(root, "out", "etf-trend-rot-dev.json"), "utf8")), { ok: true });
  } finally {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(tmpdir(), { recursive: true });
  }
});

// ---------------------------------------------------------------- workflow policy (static)
const WF = "etf-trend-rot-dev.yml";
const wfYml = (): string => readFileSync(new URL(`../../.github/workflows/${WF}`, import.meta.url), "utf8");

test(`${WF}: dispatch-only, main-only, contents read, no secrets, no environment, $RUNNER_TEMP, aggregate-only check before upload, zero expressions in run:`, () => {
  const yml = wfYml();
  const c = workflowCode(yml);
  assertDispatchOnly(WF, yml);
  assert.match(yml, /\npermissions:\n {2}contents: read\nconcurrency:/u);
  assert.doesNotMatch(c, /: write\b/u);
  assert.doesNotMatch(c, /secrets\./u, "needs no secrets at all");
  assert.doesNotMatch(c, /PEACESTOCKS_R2|MASSIVE_API_KEY|CLOUDFLARE|GITHUB_TOKEN|NET_RERUN|ALPACA|apikey/iu);
  const jobs = workflowJobs(yml);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.doesNotMatch(jobs[0]!.text, /^ {4}environment:/mu);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr |wrangler|--live|--broker|--publish|holdout-eval|--unseal/u);
  assert.doesNotMatch(c, /--end-date|--raw-dir/u, "the dev end is the frozen default; no date input");
  assert.match(c, /RUNNER_TEMP\/etf-trend-rot-dev/u);
  assert.ok(c.indexOf("cli.ts check") > 0 && c.indexOf("cli.ts check") < c.indexOf("uses: actions/upload-artifact@v4"));
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /name: etf-trend-rot-dev\n/u);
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

test("no source file imports a protected autoresearch / crypto module, the R2 sync or a holdout entry point", () => {
  for (const f of ["spec", "sources", "reconcile", "simulator", "stats", "cli"]) {
    const src = readFileSync(new URL(`./${f}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from "\.\.\/(autoresearch|autoresearch-intraday|autoresearch-crypto|crypto-paper-picker|crypto-market-scanner|research-r2-sync)/u, f);
    assert.doesNotMatch(src, /^import .*(holdout-eval|unseal)/imu, f);
  }
});

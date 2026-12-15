import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertClockStarted, assertOutDirSafe, checkReportText, main, readClock, runForward } from "./cli";
import { alignStockSeries, assertCoinbaseUrl, assertMassiveUrl, assertNoSplits, fetchCryptoData, fetchStockData, lastCompletedUtcDate, lastSettledEtDate, parseMassiveAggs, parseMassiveDividends, type HttpFetch } from "./data";
import { buildTr, buyAndHold, cryptoRule, holdSessions, mulberry32, nearestRank, randomTiming, simulate, stockRule, warmupOf, type LaneData, type Rule } from "./engine";
import { buildDevReport, decide, forwardLane, laneVerdict, monthlyUsd, stageOf, type ForwardLane } from "./report";
import { CRYPTO_SPEC, CRYPTO_SPEC_HASH, DEV_END_DATE, FORWARD_FINAL_DAYS, FORWARD_MIN_DAYS, PROTOCOL, SPEC_HASHES, STOCK_SPEC, STOCK_SPEC_HASH, specHashOf } from "./spec";

const dir = new URL(".", import.meta.url).pathname;
const ROOT = new URL("../../", import.meta.url).pathname;

/* ------------------------------- helpers ------------------------------- */
function weekdays(start: string, n: number): string[] {
  const out: string[] = [];
  let t = Date.parse(start + "T00:00:00Z");
  while (out.length < n) {
    const dow = new Date(t).getUTCDay();
    if (dow !== 0 && dow !== 6) out.push(new Date(t).toISOString().slice(0, 10));
    t += 86_400_000;
  }
  return out;
}
function days(start: string, n: number): string[] {
  return Array.from({ length: n }, (_, k) => new Date(Date.parse(start + "T00:00:00Z") + k * 86_400_000).toISOString().slice(0, 10));
}
function walk(dates: string[], assets: readonly string[], seed: number, drift = 0.0005): LaneData {
  const rng = mulberry32(seed);
  const d: LaneData = { dates, assets: [...assets], o: {}, c: {}, div: {} };
  for (const a of assets) {
    let p = 100;
    d.o[a] = [];
    d.c[a] = [];
    d.div[a] = [];
    for (let i = 0; i < dates.length; i += 1) {
      const o = p * (1 + (rng() - 0.5) * 0.004);
      p = p * (1 + drift + (rng() - 0.5) * 0.03);
      d.o[a]!.push(o);
      d.c[a]!.push(p);
      d.div[a]!.push(0);
    }
  }
  return d;
}
const tiny = (o: number[], c: number[], div?: number[]): LaneData => ({ dates: weekdays("2025-01-06", o.length), assets: ["A"], o: { A: o }, c: { A: c }, div: { A: div ?? o.map(() => 0) } });

/* ------------------------------- spec ------------------------------- */
test("lane specs are pinned, distinct and carry the shared protocol", () => {
  assert.equal(specHashOf(STOCK_SPEC), STOCK_SPEC_HASH);
  assert.equal(specHashOf(CRYPTO_SPEC), CRYPTO_SPEC_HASH);
  assert.notEqual(STOCK_SPEC_HASH, CRYPTO_SPEC_HASH);
  assert.match(STOCK_SPEC_HASH, /^[0-9a-f]{64}$/u);
  assert.deepEqual(STOCK_SPEC.protocol, PROTOCOL);
  assert.deepEqual(CRYPTO_SPEC.protocol, PROTOCOL);
  assert.equal(STOCK_SPEC.costBpsPerSide, 3);
  assert.ok(CRYPTO_SPEC.costBpsPerSide >= 50, "crypto cost floor 50 bps/side");
  assert.deepEqual(PROTOCOL.costStressMultipliers, [1, 2]);
  assert.equal(PROTOCOL.controls.randomTiming.beatQuantile, 0.9);
  // any edit to a frozen field changes the hash (new hypothesis, new id)
  assert.notEqual(specHashOf({ ...STOCK_SPEC, costBpsPerSide: 4 }), STOCK_SPEC_HASH);
});

test("the lanes are not the already-failed hypotheses", () => {
  const ids = [STOCK_SPEC.id, CRYPTO_SPEC.id].join(" ");
  for (const banned of ["dip", "eq_intraday_10m", "etf_trend_rot", "rebound"]) assert.ok(!ids.includes(banned), banned);
  assert.ok(!JSON.stringify([STOCK_SPEC.rule, CRYPTO_SPEC.rule]).toLowerCase().includes("dip"));
});

test("dev and sealed windows line up with the repo's sealed zone", () => {
  assert.equal(DEV_END_DATE, "2026-08-26");
  assert.equal(STOCK_SPEC.data.sealedHoldoutFrom, "2026-08-27");
  assert.equal(CRYPTO_SPEC.data.sealedHoldoutFrom, "2026-08-27");
});

/* ------------------------------- engine ------------------------------- */
test("TR index credits the ex-date dividend open-to-close and nothing else", () => {
  const d = tiny([10, 10, 10], [10, 10, 10], [0, 1, 0]);
  const tr = buildTr(d);
  assert.ok(Math.abs(tr.Rc.A![0]! - 1) < 1e-12);
  assert.ok(Math.abs(tr.Ro.A![1]! - 1) < 1e-12); // open excludes the dividend
  assert.ok(Math.abs(tr.Rc.A![1]! - 1.1) < 1e-12); // close includes (10+1)/10
  assert.ok(Math.abs(tr.Rc.A![2]! - 1.1) < 1e-12);
});

test("simulate: hand-computed fills, costs, compounding and end liquidation", () => {
  const d = tiny([10, 10, 12, 12, 12], [10, 11, 12, 12, 13]);
  const rule: Rule = (i) => (i === 0 ? "A" : undefined);
  const s = simulate({ d, tr: buildTr(d), rule, costBpsPerSide: 100, startIdx: 0 });
  assert.equal(s.equityClose[0], 500); // nothing filled at the decision close
  assert.ok(Math.abs(s.equityClose[1]! - 495 * 1.1) < 1e-9); // bought at the next OPEN (10) after 1% cost, marked at close 11
  assert.ok(Math.abs(s.finalNetUsd - 495 * 1.3 * 0.99) < 1e-9);
  assert.equal(s.roundTrips.length, 1);
  assert.equal(s.roundTrips[0]!.open, true);
  assert.equal(s.roundTrips[0]!.entryIdx, 1);
});

test("simulate: a round trip sells at the next open and compounds proceeds", () => {
  const d = tiny([10, 10, 20, 20, 30, 30], [10, 12, 20, 20, 30, 30]);
  const rule: Rule = (i) => (i === 0 ? "A" : i === 2 ? null : undefined);
  const s = simulate({ d, tr: buildTr(d), rule, costBpsPerSide: 0, startIdx: 0 });
  // buy open[1]=10 -> sell open[3]=20 : x2
  assert.ok(Math.abs(s.finalNetUsd - 1000) < 1e-9);
  assert.equal(s.roundTrips[0]!.exitIdx, 3);
  assert.equal(s.held, null);
});

test("no look-ahead: changing bars after day k never changes anything up to k", () => {
  const dates = weekdays("2025-01-06", 160);
  const a = walk(dates, STOCK_SPEC.universe, 7);
  const k = 120;
  const b = structuredClone(a);
  for (const t of STOCK_SPEC.universe) for (let i = k + 1; i < dates.length; i += 1) { b.o[t]![i] = 1; b.c[t]![i] = 1; }
  const sa = simulate({ d: a, tr: buildTr(a), rule: stockRule(), costBpsPerSide: 3, startIdx: 63 });
  const sb = simulate({ d: b, tr: buildTr(b), rule: stockRule(), costBpsPerSide: 3, startIdx: 63 });
  for (let i = 63; i <= k; i += 1) assert.equal(sa.equityClose[i - 63], sb.equityClose[i - 63], "equity day " + i);
  const cdates = days("2024-01-01", 300);
  const ca = walk(cdates, CRYPTO_SPEC.universe, 11, 0.003);
  const cb = structuredClone(ca);
  for (const t of CRYPTO_SPEC.universe) for (let i = 201; i < cdates.length; i += 1) { cb.o[t]![i] = 5; cb.c[t]![i] = 5; }
  const xa = simulate({ d: ca, tr: buildTr(ca), rule: cryptoRule(), costBpsPerSide: 60, startIdx: 60 });
  const xb = simulate({ d: cb, tr: buildTr(cb), rule: cryptoRule(), costBpsPerSide: 60, startIdx: 60 });
  for (let i = 60; i <= 200; i += 1) assert.equal(xa.equityClose[i - 60], xb.equityClose[i - 60]);
});

test("stock rule decides only on Fridays, picks the top 63-session score, and goes to cash when it is not positive", () => {
  const dates = weekdays("2025-01-06", 100);
  const d: LaneData = { dates, assets: [...STOCK_SPEC.universe], o: {}, c: {}, div: {} };
  for (const [k, a] of STOCK_SPEC.universe.entries()) {
    d.c[a] = dates.map((_, i) => 100 * (1 + (k === 2 ? 0.004 : 0.001) * i));
    d.o[a] = d.c[a]!.map((x) => x);
    d.div[a] = dates.map(() => 0);
  }
  const rule = stockRule();
  for (let i = 0; i < dates.length; i += 1) {
    const dow = new Date(dates[i] + "T00:00:00Z").getUTCDay();
    const got = rule(i, null, d);
    if (i < 63 || dow !== 5) assert.equal(got, undefined, "day " + i);
    else assert.equal(got, "IWM", "day " + i); // universe index 2
  }
  for (const a of STOCK_SPEC.universe) d.c[a] = dates.map((_, i) => 100 * (1 - 0.002 * i));
  const friday = dates.findIndex((x, i) => i >= 63 && new Date(x + "T00:00:00Z").getUTCDay() === 5);
  assert.equal(rule(friday, "IWM", d), null);
});

test("crypto rule: 55-day breakout entry (higher 55d return wins), 20-day-low exit", () => {
  const n = 120;
  const dates = days("2025-01-01", n);
  const d: LaneData = { dates, assets: [...CRYPTO_SPEC.universe], o: {}, c: {}, div: {} };
  d.c["BTC-USD"] = dates.map((_, i) => (i < 60 ? 100 : 110));
  d.c["ETH-USD"] = dates.map((_, i) => (i < 60 ? 100 : 130));
  for (const a of d.assets) { d.o[a] = d.c[a]!.map((x) => x); d.div[a] = dates.map(() => 0); }
  const rule = cryptoRule();
  assert.equal(rule(59, null, d), undefined);
  assert.equal(rule(60, null, d), "ETH-USD");
  assert.equal(rule(60, "ETH-USD", d), undefined); // held: no exit while above the 20-day low
  d.c["ETH-USD"] = d.c["ETH-USD"]!.map((x, i) => (i === 80 ? 99 : x));
  assert.equal(rule(80, "ETH-USD", d), null);
  assert.equal(rule(55, null, d), undefined);
});

test("buy and hold: equal-weight, same costs, hand-computed", () => {
  const d: LaneData = { dates: weekdays("2025-01-06", 4), assets: ["A", "B"], o: { A: [10, 10, 10, 10], B: [20, 20, 20, 20] }, c: { A: [10, 10, 10, 20], B: [20, 20, 20, 10] }, div: { A: [0, 0, 0, 0], B: [0, 0, 0, 0] } };
  const tr = buildTr(d);
  const bh = buyAndHold({ d, tr, assets: ["A", "B"], costBpsPerSide: 100, startIdx: 0, fillIdx: 1 });
  // each half: 250*0.99 ; A doubles, B halves -> (495/2)*(2+0.5)... 247.5*2 + 247.5*0.5 = 618.75 ; exit cost 1% on each leg
  assert.ok(Math.abs(bh.finalNetUsd - 618.75 * 0.99) < 1e-9);
  assert.equal(bh.equityClose[0], 500);
});

test("nearest-rank quantile and mulberry32 are deterministic", () => {
  assert.equal(nearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
  assert.equal(nearestRank([5], 0.9), 5);
  assert.ok(Number.isNaN(nearestRank([], 0.9)));
  const a = mulberry32(5);
  const b = mulberry32(5);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
});

test("random-timing control keeps the exact round-trip count, hold lengths and costs (flat prices -> exact net)", () => {
  const n = 200;
  const dates = weekdays("2025-01-06", n);
  const d: LaneData = { dates, assets: ["A", "B"], o: { A: dates.map(() => 50), B: dates.map(() => 70) }, c: { A: dates.map(() => 50), B: dates.map(() => 70) }, div: { A: dates.map(() => 0), B: dates.map(() => 0) } };
  const tr = buildTr(d);
  const holds = [10, 25, 40];
  const rc = randomTiming({ d, tr, universe: ["A", "B"], holds, costBpsPerSide: 100, fillIdx: 11, seed: 42, resamples: 300, strategyFinalUsd: 1 });
  const expected = 500 * 0.99 ** 6;
  assert.equal(rc.roundTrips, 3);
  for (const v of rc.finalsUsd) assert.ok(Math.abs(v - expected) < 1e-9);
  const again = randomTiming({ d, tr, universe: ["A", "B"], holds, costBpsPerSide: 100, fillIdx: 11, seed: 42, resamples: 300, strategyFinalUsd: 1 });
  assert.deepEqual(rc.finalsUsd, again.finalsUsd);
  assert.throws(() => randomTiming({ d, tr, universe: ["A"], holds: [150, 100], costBpsPerSide: 0, fillIdx: 11, seed: 1, resamples: 5, strategyFinalUsd: 1 }), /holds-exceed-window/u);
});

test("random-timing control actually varies with real prices, stays in bounds and beats/loses to a rigged strategy as expected", () => {
  const dates = weekdays("2025-01-06", 300);
  const d = walk(dates, STOCK_SPEC.universe, 3);
  const tr = buildTr(d);
  const s = simulate({ d, tr, rule: stockRule(), costBpsPerSide: 3, startIdx: 63 });
  const holds = holdSessions(s.roundTrips, dates.length);
  const rc = randomTiming({ d, tr, universe: STOCK_SPEC.universe, holds, costBpsPerSide: 3, fillIdx: 64, seed: 9, resamples: 400, strategyFinalUsd: s.finalNetUsd });
  assert.ok(rc.p10 < rc.p90);
  assert.ok(rc.pValue >= 0 && rc.pValue <= 1);
  assert.equal(rc.beatsP90, s.finalNetUsd > rc.p90);
  const huge = randomTiming({ d, tr, universe: STOCK_SPEC.universe, holds, costBpsPerSide: 3, fillIdx: 64, seed: 9, resamples: 400, strategyFinalUsd: 1e12 });
  assert.equal(huge.beatsP90, true);
  assert.equal(huge.pValue, 0);
});

test("monthly USD splits the equity path by calendar month", () => {
  const dates = ["2025-01-30", "2025-01-31", "2025-02-03", "2025-02-28", "2025-03-03"];
  const rows = monthlyUsd(dates, 0, [500, 510, 520, 560, 570]);
  assert.deepEqual(rows, [{ month: "2025-01", usd: 10 }, { month: "2025-02", usd: 50 }, { month: "2025-03", usd: 10 }]);
});

/* ------------------------------- data ------------------------------- */
const CUT = "2025-03-31";
test("Massive URL allow-list: hosts, paths, keys, tickers, key-in-URL and sealed cutoff", () => {
  const ok = "https://api.massive.com/v2/aggs/ticker/SPY/range/1/day/2025-01-02/2025-03-31?adjusted=true&sort=asc&limit=50000";
  assert.equal(assertMassiveUrl(ok, CUT), ok);
  assert.throws(() => assertMassiveUrl(ok.replace("api.massive.com", "evil.example"), CUT), /not-allowlisted/u);
  assert.throws(() => assertMassiveUrl(ok + "&apiKey=x", CUT), /carries-key|not-allowlisted/u);
  assert.throws(() => assertMassiveUrl(ok.replace("SPY", "AAPL"), CUT), /not-allowlisted/u);
  assert.throws(() => assertMassiveUrl(ok.replace("2025-03-31", "2025-04-01"), CUT), /past-cutoff/u);
  assert.throws(() => assertMassiveUrl(ok.replace("/day/", "/minute/"), CUT), /not-allowlisted/u);
  assert.throws(() => assertMassiveUrl("https://api.massive.com/v3/reference/tickers?limit=1", CUT), /not-allowlisted/u);
  const dv = "https://api.massive.com/stocks/v1/dividends?ticker=GLD&ex_dividend_date.gte=2025-01-02&ex_dividend_date.lte=2025-03-31&limit=1000";
  assert.equal(assertMassiveUrl(dv, CUT), dv);
  assert.throws(() => assertMassiveUrl(dv.replace("lte=2025-03-31", "lte=2025-04-30"), CUT), /past-cutoff/u);
});

test("aggregates: rows after the cutoff are dropped from the timestamp before their values are read", () => {
  const ms = (date: string) => Date.parse(date + "T05:00:00Z"); // 00:00 ET in winter
  const body = { status: "OK", results: [{ t: ms("2025-03-28"), o: 10, c: 11 }, { t: ms("2025-04-01"), o: "garbage", c: null }] };
  const m = parseMassiveAggs(body, "2025-01-02", CUT);
  assert.deepEqual([...m.keys()], ["2025-03-28"]);
  assert.throws(() => parseMassiveAggs({ status: "OK", results: [{ t: ms("2025-03-28"), o: -1, c: 1 }] }, "2025-01-02", CUT), /aggs-values/u);
  assert.throws(() => parseMassiveAggs({ status: "OK", results: [], next_url: "x" }, "2025-01-02", CUT), /pagination/u);
  assert.throws(() => parseMassiveAggs({ status: "ERROR" }, "2025-01-02", CUT), /aggs-shape/u);
  assert.throws(() => parseMassiveAggs({ status: "OK", results: [{ t: ms("2025-03-28"), o: 1, c: 1 }, { t: ms("2025-03-28"), o: 1, c: 1 }] }, "2025-01-02", CUT), /duplicate/u);
});

test("dividends: split-adjusted amounts, summed per ex-date, post-cutoff rows never read; any split in the window refuses", () => {
  const body = { status: "OK", results: [{ ex_dividend_date: "2025-03-21", split_adjusted_cash_amount: 1.5, cash_amount: 9 }, { ex_dividend_date: "2025-03-21", cash_amount: 0.5 }, { ex_dividend_date: "2025-06-20", cash_amount: "garbage" }] };
  assert.deepEqual([...parseMassiveDividends(body, "2025-01-02", CUT)], [["2025-03-21", 2]]);
  assert.doesNotThrow(() => assertNoSplits({ status: "OK", results: [{ execution_date: "2024-06-10" }] }, "2025-01-02", CUT));
  assert.throws(() => assertNoSplits({ status: "OK", results: [{ execution_date: "2025-02-10" }] }, "2025-01-02", CUT), /split-in-window/u);
});

function fakeMassive(calls: string[], headers: Array<Record<string, string>>, opts: { split?: boolean; missingGld?: boolean } = {}): HttpFetch {
  const ds = weekdays("2025-01-02", 60).filter((x) => x <= CUT);
  return async (url, init) => {
    calls.push(url);
    headers.push(init.headers);
    const u = new URL(url);
    const body = (b: unknown) => ({ status: 200, text: async () => JSON.stringify(b), headers: { get: () => null } });
    const agg = /\/range\/1\/day\//u.test(u.pathname);
    if (agg) {
      const t = u.pathname.split("/")[4]!;
      const list = ds.filter((x) => !(opts.missingGld && t === "GLD" && x === ds[5]));
      const rows = list.map((x, i) => ({ t: Date.parse(x + "T05:00:00Z"), o: 100 + i, c: 101 + i }));
      rows.push({ t: Date.parse("2025-04-02T04:00:00Z"), o: "bad" as unknown as number, c: 0 });
      return body({ status: "OK", results: rows });
    }
    if (u.pathname.endsWith("dividends")) return body({ status: "OK", results: u.searchParams.get("ticker") === "SPY" ? [{ ex_dividend_date: "2025-03-21", split_adjusted_cash_amount: 1.5 }] : [] });
    return body({ status: "OK", results: opts.split && u.searchParams.get("ticker") === "QQQ" ? [{ execution_date: "2025-02-03" }] : [] });
  };
}

test("fetchStockData: bearer header only, no key in any URL, never beyond the cutoff, aligned lane data", async () => {
  const calls: string[] = [];
  const headers: Array<Record<string, string>> = [];
  const d = await fetchStockData({ from: "2025-01-02", cutoff: CUT, apiKey: "SECRET-KEY-123" }, { fetchImpl: fakeMassive(calls, headers), sleep: async () => {}, minIntervalMs: 0 });
  assert.equal(calls.length, STOCK_SPEC.universe.length * 3);
  for (const u of calls) {
    assert.ok(!u.includes("SECRET-KEY-123") && !/apikey/iu.test(u));
    assertMassiveUrl(u, CUT);
  }
  for (const h of headers) assert.equal(h.Authorization, "Bearer SECRET-KEY-123");
  assert.equal(d.assets.length, 6);
  assert.ok(d.dates.every((x) => x <= CUT));
  assert.equal(d.div.SPY![d.dates.indexOf("2025-03-21")], 1.5);
  await assert.rejects(fetchStockData({ from: "2025-01-02", cutoff: CUT, apiKey: "" }, { fetchImpl: fakeMassive([], []) }), /api-key-required/u);
});

test("fetchStockData fails closed on a split in the window and on a calendar mismatch", async () => {
  await assert.rejects(fetchStockData({ from: "2025-01-02", cutoff: CUT, apiKey: "k" }, { fetchImpl: fakeMassive([], [], { split: true }), sleep: async () => {}, minIntervalMs: 0 }), /split-in-window/u);
  await assert.rejects(fetchStockData({ from: "2025-01-02", cutoff: CUT, apiKey: "k" }, { fetchImpl: fakeMassive([], [], { missingGld: true }), sleep: async () => {}, minIntervalMs: 0 }), /calendar-mismatch/u);
});

test("fetchStockData retries 429 then succeeds, and refuses other errors without leaking the URL", async () => {
  let n = 0;
  const inner = fakeMassive([], []);
  const flaky: HttpFetch = async (u, i) => (n++ === 0 ? { status: 429, text: async () => "", headers: { get: () => "1" } } : inner(u, i));
  const slept: number[] = [];
  await fetchStockData({ from: "2025-01-02", cutoff: CUT, apiKey: "k" }, { fetchImpl: flaky, sleep: async (ms) => { slept.push(ms); }, minIntervalMs: 0 });
  assert.ok(slept.length >= 1);
  const bad: HttpFetch = async () => ({ status: 403, text: async () => "no", headers: { get: () => null } });
  await assert.rejects(fetchStockData({ from: "2025-01-02", cutoff: CUT, apiKey: "SECRET-KEY-123" }, { fetchImpl: bad, sleep: async () => {}, minIntervalMs: 0 }), (e: Error) => /massive-http-403/u.test(e.message) && !e.message.includes("SECRET-KEY-123") && !e.message.includes("://"));
});

test("alignStockSeries refuses a missing day", () => {
  const mk = (dates: string[]) => ({ bars: new Map(dates.map((x) => [x, { o: 1, c: 1 }])), div: new Map<string, number>() });
  const series: Record<string, ReturnType<typeof mk>> = {};
  for (const a of STOCK_SPEC.universe) series[a] = mk(["2025-01-02", "2025-01-03"]);
  series.GLD = mk(["2025-01-02"]);
  assert.throws(() => alignStockSeries(series, STOCK_SPEC.universe), /calendar-mismatch/u);
});

test("Coinbase URL allow-list and keyless daily fetch never past the cutoff", async () => {
  const ok = "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=2025-01-01T00:00:00Z&end=2025-01-31T00:00:00Z";
  assert.equal(assertCoinbaseUrl(ok, "2025-02-01"), ok);
  assert.throws(() => assertCoinbaseUrl(ok.replace("BTC-USD", "SOL-USD"), "2025-02-01"), /not-allowlisted/u);
  assert.throws(() => assertCoinbaseUrl(ok.replace("granularity=86400", "granularity=3600"), "2025-02-01"), /not-allowlisted/u);
  assert.throws(() => assertCoinbaseUrl(ok, "2025-01-15"), /past-cutoff/u);
  const urls: string[] = [];
  const f: HttpFetch = async (url, init) => {
    urls.push(url);
    assert.equal(init.redirect, "error");
    assert.ok(!("Authorization" in init.headers));
    const u = new URL(url);
    const s = Date.parse(u.searchParams.get("start")!);
    const e = Date.parse(u.searchParams.get("end")!);
    const rows: number[][] = [];
    for (let t = e; t >= s; t -= 86_400_000) rows.push([t / 1000, 9, 12, 10, 11, 5]);
    return { status: 200, text: async () => JSON.stringify(rows), headers: { get: () => null } };
  };
  const d = await fetchCryptoData({ from: "2024-01-01", cutoff: "2025-01-31" }, { fetchImpl: f, sleep: async () => {}, minIntervalMs: 0 });
  assert.equal(d.dates[0], "2024-01-01");
  assert.equal(d.dates.at(-1), "2025-01-31");
  assert.equal(d.dates.length, 397);
  for (const u of urls) assertCoinbaseUrl(u, "2025-01-31");
  assert.ok(urls.length >= 4); // 2 products x 2 chunks of <= 300 candles
});

test("time helpers: settled ET session and last completed UTC day", () => {
  assert.equal(lastSettledEtDate(Date.parse("2026-12-15T22:15:00Z")), "2026-12-15"); // 5:15 PM MT = 19:15 ET
  assert.equal(lastSettledEtDate(Date.parse("2026-12-15T20:00:00Z")), "2026-12-14"); // 15:00 ET, session not settled
  assert.equal(lastCompletedUtcDate(Date.parse("2026-12-15T22:15:00Z")), "2026-12-14");
});

/* ------------------------------- reports ------------------------------- */
test("dev report: stamps, sealed holdout untouched, refuses data past the dev end, credential-free", () => {
  const dates = days("2016-10-01", 900);
  const d = walk(dates, CRYPTO_SPEC.universe, 5, 0.002);
  const idxStart = dates.indexOf("2017-01-01");
  assert.ok(idxStart >= 55);
  const rep = buildDevReport("CRYPTO", d, "test");
  assert.equal(rep.proven, false);
  assert.equal(rep.liveReady, false);
  assert.equal(rep.paperOnly, true);
  assert.equal(rep.liveOrders, 0);
  assert.equal(rep.sealedHoldoutTouched, false);
  assert.equal(rep.specHash, CRYPTO_SPEC_HASH);
  assert.equal(rep.results.length, 2);
  assert.equal(rep.results[1]!.costBpsPerSide, 2 * CRYPTO_SPEC.costBpsPerSide);
  assert.equal(rep.devGate.informationalOnly, true);
  checkReportText(JSON.stringify(rep));
  const late = walk(days("2026-06-01", 120), CRYPTO_SPEC.universe, 5);
  assert.throws(() => buildDevReport("CRYPTO", late, "test"), /past-dev-end/u);
  assert.throws(() => checkReportText(JSON.stringify({ ...rep, proven: true })), /stamps/u);
  assert.throws(() => checkReportText(JSON.stringify({ ...rep, note: "Authorization: Bearer abc" })), /credential/u);
  assert.throws(() => checkReportText(JSON.stringify({ ...rep, sealedHoldoutTouched: true })), /sealed/u);
});

test("stock dev report runs on a synthetic window and 2x costs never beat 1x costs", () => {
  const d = walk(weekdays("2024-12-20", 330), STOCK_SPEC.universe, 21, 0.0008);
  const rep = buildDevReport("STOCKS", d, "test");
  assert.equal(rep.window.evalSessions, 330 - warmupOf("STOCKS"));
  assert.ok(rep.results[1]!.strategy.finalNetUsd <= rep.results[0]!.strategy.finalNetUsd + 1e-9);
  assert.ok(rep.results[0]!.random !== null || rep.results[0]!.strategy.roundTrips === 0);
});

test("lane verdicts and the locked decision rule", () => {
  assert.equal(stageOf(41), "PENDING");
  assert.equal(stageOf(FORWARD_MIN_DAYS), "INTERIM");
  assert.equal(stageOf(FORWARD_FINAL_DAYS - 1), "INTERIM");
  assert.equal(stageOf(FORWARD_FINAL_DAYS), "FINAL");
  const base = { stage: "FINAL" as const, roundTrips: 5, netUsd2x: 600, buyHoldEw2x: 550, randomP90Usd2x: 580 };
  assert.equal(laneVerdict(base), "QUALIFIES");
  assert.equal(laneVerdict({ ...base, stage: "PENDING" }), "PENDING");
  assert.equal(laneVerdict({ ...base, roundTrips: 2 }), "INSUFFICIENT_ROUND_TRIPS");
  assert.equal(laneVerdict({ ...base, randomP90Usd2x: null }), "INSUFFICIENT_ROUND_TRIPS");
  assert.equal(laneVerdict({ ...base, netUsd2x: 570 }), "FAILS"); // beats B&H, not p90
  assert.equal(laneVerdict({ ...base, netUsd2x: 560, randomP90Usd2x: 500 }), "QUALIFIES");
  assert.equal(laneVerdict({ ...base, buyHoldEw2x: 700 }), "FAILS");
  const lane = (l: "STOCKS" | "CRYPTO", verdict: ForwardLane["verdict"], net: number, stage: ForwardLane["stage"] = "FINAL"): ForwardLane => ({ lane: l, verdict, netUsd2x: net, stage }) as ForwardLane;
  assert.equal(decide([lane("STOCKS", "PENDING", 500, "PENDING"), lane("CRYPTO", "PENDING", 500, "PENDING")]).status, "PENDING");
  assert.equal(decide([lane("STOCKS", "QUALIFIES", 520), lane("CRYPTO", "FAILS", 900)]).winner, "STOCKS");
  assert.equal(decide([lane("STOCKS", "QUALIFIES", 520), lane("CRYPTO", "QUALIFIES", 530)]).winner, "CRYPTO");
  const none = decide([lane("STOCKS", "FAILS", 520), lane("CRYPTO", "INSUFFICIENT_ROUND_TRIPS", 530)]);
  assert.equal(none.winner, "NO_WINNER");
  assert.match(none.text, /no winner/u);
  const interim = decide([lane("STOCKS", "QUALIFIES", 520, "INTERIM"), lane("CRYPTO", "FAILS", 530, "INTERIM")]);
  assert.equal(interim.status, "INTERIM");
  assert.match(interim.text, /non-binding/u);
});

test("forward lane: one report line, $ P&L, MTD vs target, controls, paper-only", () => {
  const dates = days("2025-06-01", 400);
  const d = walk(dates, CRYPTO_SPEC.universe, 17, 0.004);
  const start = dates[300]!;
  const l = forwardLane("CRYPTO", d, start);
  assert.equal(l.forwardDays, 100);
  assert.equal(l.stage, "FINAL");
  assert.equal(l.asOfDate, dates.at(-1));
  assert.match(l.line, /^CRYPTO bk500_crypto_donchian55_v1 \| /u);
  assert.match(l.line, /MTD [+-]\$[0-9.]+ vs \$10-50\/mo target/u);
  assert.match(l.line, /PAPER$/u);
  assert.ok(!l.line.includes("\n"));
  assert.equal(l.specHash, SPEC_HASHES.CRYPTO);
  assert.ok(Math.abs(l.totalPnlUsd - (l.equityUsd - 500)) < 0.011);
  assert.ok(l.netUsd2x <= l.netUsd1x + 0.011);
  assert.throws(() => forwardLane("CRYPTO", d, "2030-01-01"), /has-not-reached/u);
  assert.throws(() => forwardLane("CRYPTO", d, dates[10]!), /insufficient-warmup/u);
  const sd = walk(weekdays("2025-01-06", 200), STOCK_SPEC.universe, 4, 0.001);
  const ls = forwardLane("STOCKS", sd, sd.dates[100]!);
  assert.match(ls.line, /^STOCKS bk500_stock_rs63_v1 \| /u);
});

test("forward lane with no round trips reports controls as n/a, not NaN", () => {
  const dates = days("2025-06-01", 150);
  const d: LaneData = { dates, assets: [...CRYPTO_SPEC.universe], o: {}, c: {}, div: {} };
  for (const a of d.assets) { d.c[a] = dates.map(() => 100); d.o[a] = dates.map(() => 100); d.div[a] = dates.map(() => 0); }
  const l = forwardLane("CRYPTO", d, dates[100]!);
  assert.equal(l.roundTrips, 0);
  assert.equal(l.randomP90Usd1x, null);
  assert.match(l.line, /n\/a/u);
  assert.ok(!/NaN/u.test(l.line));
  assert.equal(l.verdict, "INSUFFICIENT_ROUND_TRIPS");
});

/* ------------------------------- clock + cli ------------------------------- */
test("the forward clock is NOT started in this PR and pins both spec hashes", () => {
  const c = readClock();
  assert.equal(c.startDate, null);
  assert.equal(c.specHashes.STOCKS, STOCK_SPEC_HASH);
  assert.equal(c.specHashes.CRYPTO, CRYPTO_SPEC_HASH);
  assert.throws(() => assertClockStarted(c), /FORWARD_CLOCK_NOT_STARTED/u);
});

test("forward refuses before any fetch while the clock is unstarted or its hashes drift", async () => {
  let fetched = 0;
  const fetchStock = (async () => { fetched += 1; throw new Error("must not fetch"); }) as never;
  const fetchCrypto = (async () => { fetched += 1; throw new Error("must not fetch"); }) as never;
  await assert.rejects(runForward({ nowMs: Date.now(), apiKey: "k", fetchStock, fetchCrypto }), /FORWARD_CLOCK_NOT_STARTED/u);
  const tmp = mkdtempSync(join(tmpdir(), "bk500-"));
  const p = join(tmp, "clock.json");
  writeFileSync(p, JSON.stringify({ schema: "bakeoff500-forward-clock-v1", startDate: "2026-12-21", specHashes: { STOCKS: "0".repeat(64), CRYPTO: CRYPTO_SPEC_HASH }, note: "x" }));
  await assert.rejects(runForward({ nowMs: Date.now(), apiKey: "k", clockPath: p, fetchStock, fetchCrypto }), /hash-mismatch/u);
  writeFileSync(p, JSON.stringify({ schema: "bakeoff500-forward-clock-v1", startDate: "2999-01-01", specHashes: SPEC_HASHES, note: "x" }));
  await assert.rejects(runForward({ nowMs: Date.now(), apiKey: "k", clockPath: p, fetchStock, fetchCrypto }), /in-the-future/u);
  assert.equal(fetched, 0);
  await assert.rejects(main(["forward", "--out-dir", join(tmp, "out")]), /FORWARD_CLOCK_NOT_STARTED/u);
});

test("forward replay with a started clock and fake data returns one line per lane plus the decision line", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "bk500-"));
  const p = join(tmp, "clock.json");
  const now = Date.parse("2026-03-10T23:00:00Z");
  writeFileSync(p, JSON.stringify({ schema: "bakeoff500-forward-clock-v1", startDate: "2026-02-02", specHashes: SPEC_HASHES, note: "x" }));
  const stockDates = weekdays("2025-11-03", 140).filter((x) => x <= lastSettledEtDate(now));
  const cryptoDates = days("2025-11-01", 200).filter((x) => x <= lastCompletedUtcDate(now));
  const rep = await runForward({
    nowMs: now,
    apiKey: "k",
    clockPath: p,
    fetchStock: (async () => walk(stockDates, STOCK_SPEC.universe, 1)) as never,
    fetchCrypto: (async () => walk(cryptoDates, CRYPTO_SPEC.universe, 2, 0.003)) as never,
  });
  assert.equal(rep.lines.length, 3);
  assert.equal(rep.lanes.length, 2);
  assert.equal(rep.proven, false);
  assert.equal(rep.liveReady, false);
  assert.equal(rep.liveOrders, 0);
  checkReportText(JSON.stringify(rep));
});

test("out-dir inside the repo or a symlink is refused", () => {
  assert.throws(() => assertOutDirSafe(join(ROOT, "docs", "x")), /out-dir-in-repo/u);
  assert.throws(() => assertOutDirSafe(ROOT), /out-dir-in-repo/u);
  assert.doesNotThrow(() => assertOutDirSafe(join(tmpdir(), "bk500-ok")));
});

/* ------------------------------- no live path, no schedule ------------------------------- */
test("no broker, order or live-trading code path exists in the module sources", () => {
  const src = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
  assert.ok(!/(alpaca|interactive ?brokers|robinhood|placeOrder|submitOrder|createOrder|brokerage|\/v1\/orders|\/orders\b)/iu.test(src));
  assert.ok(!/(process\.env\.(?!MASSIVE_API_KEY)[A-Z_]*(SECRET|TOKEN|KEY))/u.test(src));
  assert.ok(/proven: false/u.test(src) || /proven: false/u.test(readFileSync(join(dir, "spec.ts"), "utf8")));
});

test("the bake-off workflow is manual-only, main-only, key-in-environment and has no schedule", () => {
  const yml = readFileSync(join(ROOT, ".github", "workflows", "bakeoff500.yml"), "utf8");
  const on = yml.slice(yml.search(/^on:/mu), yml.search(/^permissions:/mu));
  assert.match(on, /workflow_dispatch:/u);
  assert.doesNotMatch(on, /schedule:|cron|push:|pull_request/u);
  assert.match(yml, /if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/u);
  assert.match(yml, /environment: scanner-data/u);
  assert.match(yml, /contents: read/u);
  assert.ok(!/PEACESTOCKS_R2|R2_(ACCESS|SECRET)/u.test(yml), "no R2 access");
});

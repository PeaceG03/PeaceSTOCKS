/** Weekly BTC arena strategies: frozen specs, causal Sunday-decision / Monday-open-fill replay, 60 bps per side, strict daily-candle fetch. */
import assert from "node:assert/strict";
import test from "node:test";
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";
import {
  assertWeeklyBtcUrl,
  DAY_MS,
  fetchWeeklyBtcBars,
  isWeeklyBtcId,
  parseDailyBtcBody,
  realizedVol30,
  simulateWeeklyBtc,
  tieredTrade,
  tieredWeight,
  trendStates,
  voltargetTrade,
  voltargetWeight,
  weeklyBtcNeedsData,
  weeklyBtcSpecHash,
  weeklyBtcUrl,
  weeklyCostBpsPerSide,
  weeklyCostStamp,
  WEEKLY_BTC_DATA_START_MS,
  WEEKLY_BTC_FORWARD_START_MS,
  WEEKLY_BTC_HASHES,
  WEEKLY_BTC_SPECS,
  type DailyBar,
} from "./weekly-btc";

const START = WEEKLY_BTC_DATA_START_MS;
const FWD = 230; // index of the 2026-12-06 (Sunday) bar
const at = (iso: string): number => Date.parse(iso);
/** Bars from the fixed anchor; open = previous close (no gaps) unless `opens` overrides. */
const mkBars = (closes: readonly number[]): DailyBar[] => closes.map((c, i) => ({ t: START + i * DAY_MS, o: i === 0 ? c : closes[i - 1]!, c }));
const asOfAfter = (idx: number): number => START + (idx + 1) * DAY_MS; // completes bar `idx`

test("frozen specs: canonical JSON hashes are pinned, proven false, holdout ineligible, 60 bps floor, clock 2026-12-06", () => {
  assert.equal(WEEKLY_BTC_HASHES.crypto_btc_tiered_weekly, "057881282dc6991b6237a7a0e2f72e13d9c757a0d01627e4e3e807a65c880ce5");
  assert.equal(WEEKLY_BTC_HASHES.crypto_btc_voltarget_weekly, "485fe91420f2efb4793a6a7ed3efb36d39c2f6e569b2dc66db4fe24a7e958105");
  for (const id of ["crypto_btc_tiered_weekly", "crypto_btc_voltarget_weekly"] as const) {
    assert.equal(weeklyBtcSpecHash(id), WEEKLY_BTC_HASHES[id]);
    const sp = WEEKLY_BTC_SPECS[id];
    assert.deepEqual([sp.proven, sp.liveReady, sp.holdoutEligible, sp.delistedCoverage, sp.forwardStartUtc, sp.costs.feeBpsPerSide, sp.costs.slippageBpsPerSide, sp.costs.floorBpsPerSide, sp.instrument, sp.cash, sp.leverage, sp.shorting], [false, false, false, "MISSING", "2026-12-06T00:00:00Z", 50, 10, 60, "BTC-USD", "USD", 1, false]);
    assert.ok(isWeeklyBtcId(id));
  }
  assert.notEqual(WEEKLY_BTC_HASHES.crypto_btc_tiered_weekly, WEEKLY_BTC_HASHES.crypto_btc_voltarget_weekly);
  assert.equal(WEEKLY_BTC_FORWARD_START_MS, at("2026-12-06T00:00:00Z"));
  assert.equal(new Date(WEEKLY_BTC_FORWARD_START_MS).getUTCDay(), 0, "the clock starts on a Sunday");
  assert.equal(isWeeklyBtcId("crypto_btc_trend_cash"), false);
});

test("cost: 60 bps per side floor (50 fee + 10 slippage), never understated; a higher CLI cost becomes cost + 10; below 50 refused", () => {
  assert.deepEqual(weeklyCostStamp(50), { costBpsPerSide: 60, feeBpsPerSide: 50, slippageBpsPerSide: 10 });
  assert.equal(weeklyCostBpsPerSide(55), 65);
  assert.equal(weeklyCostBpsPerSide(100), 110);
  assert.deepEqual(weeklyCostStamp(100), { costBpsPerSide: 110, feeBpsPerSide: 100, slippageBpsPerSide: 10 });
  for (const bad of [49.99, 0, Number.NaN]) assert.throws(() => weeklyCostBpsPerSide(bad), /weekly-btc-cost-below-50/u);
  assert.throws(() => simulateWeeklyBtc({ id: "crypto_btc_tiered_weekly", bars: mkBars(new Array(240).fill(100)), asOfMs: asOfAfter(239), costBpsPerSide: 50 }), /weekly-btc-cost-below-60/u);
});

test("H1 trend: SMA(200) with 5% hysteresis, initialised OFF; ON above the SMA, stays ON inside [0.95 SMA, SMA], OFF below 0.95 SMA", () => {
  const base = new Array<number>(200).fill(100);
  const on = trendStates([...base, 106, 99, 90, 99, 105]);
  assert.equal(on[198], false, "no valid SMA yet");
  assert.equal(on[199], false, "initial OFF: close == SMA is not above it");
  assert.deepEqual(on.slice(200), [true, true, false, false, true]);
  // exact 200-bar mean including close[t]: the 201st bar drops close[0]
  assert.equal(trendStates([...new Array<number>(199).fill(100), 100.0001])[199], true, "100.0001 > SMA 100.0000005");
  assert.equal(trendStates([50, ...new Array<number>(199).fill(100)])[199], true, "the SMA includes close[0] = 50: 99.75 < 100");
});

test("H1 momentum + tiers: 91-day return > 0 is ON, <= 0 OFF; weight 1.0 both / 0.5 one / 0.0 neither", () => {
  const closes = new Array<number>(300).fill(100);
  closes[299] = 101;
  assert.equal(tieredWeight(true, closes, 299), 1);
  assert.equal(tieredWeight(false, closes, 299), 0.5, "momentum alone");
  closes[299] = 100;
  assert.equal(tieredWeight(true, closes, 299), 0.5, "return exactly 0 is OFF; trend alone");
  assert.equal(tieredWeight(false, closes, 299), 0);
  closes[299] = 99;
  assert.equal(tieredWeight(false, closes, 299), 0);
  assert.equal(tieredWeight(false, new Array<number>(91).fill(100), 90), 0, "fewer than 92 closes: momentum OFF");
});

test("H1 cooldown: one weight change per 28 days, EXCEPT a cut to 0.0 which is always allowed", () => {
  const D = DAY_MS;
  const last = at("2026-12-07T00:00:00Z");
  assert.equal(tieredTrade(0.5, 1, last + 7 * D, last), null, "7 days: blocked");
  assert.equal(tieredTrade(0.5, 1, last + 27 * D, last), null, "27 days: blocked");
  assert.equal(tieredTrade(0.5, 1, last + 28 * D, last), 0.5, "28 days: allowed");
  assert.equal(tieredTrade(1, 0.5, last + 7 * D, last), null, "adding exposure is also blocked");
  assert.equal(tieredTrade(0, 1, last + 7 * D, last), 0, "cut to 0 is immediate");
  assert.equal(tieredTrade(0, 0.5, last + D, last), 0);
  assert.equal(tieredTrade(0, 0, last + 7 * D, last), null, "no change");
  assert.equal(tieredTrade(1, 0, last + 7 * D, Number.NEGATIVE_INFINITY), 1, "first trade is never blocked");
});

test("H1 end to end: Sunday decision on completed bars only, fill at the NEXT daily open, 60 bps charged on |weight change|, exact equity", () => {
  const closes = new Array<number>(FWD).fill(100);
  for (let i = FWD; i < FWD + 6; i += 1) closes[i] = 100 * 1.01 ** (i - FWD + 1);
  const bars = mkBars(closes);
  const id = "crypto_btc_tiered_weekly" as const;
  // asOf = end of the Sunday bar (Dec 6): decided, but the Monday fill bar is not complete yet
  const sun = simulateWeeklyBtc({ id, bars, asOfMs: asOfAfter(FWD), costBpsPerSide: 60 });
  assert.deepEqual([sun.dailyReturns.length, sun.tradeCount, sun.weightAfter, sun.pendingTarget, sun.totalFeeFraction], [1, 0, 0, 1, 0]);
  assert.equal(sun.dailyReturns[0], 0, "cash on the clock-start day");
  // one more day: the Monday open fill is recognised
  const mon = simulateWeeklyBtc({ id, bars, asOfMs: asOfAfter(FWD + 1), costBpsPerSide: 60 });
  assert.equal(mon.tradeCount, 1);
  assert.ok(Math.abs(mon.totalFeeFraction - 0.006) < 1e-12, "1.0 weight change x 0.0060 on equity 1");
  const monRet = 0.994 * 1.01 - 1; // fee at the open, then the Monday open -> close move
  assert.ok(Math.abs(mon.dailyReturns[1]! - monRet) < 1e-12, String(mon.dailyReturns[1]));
  assert.ok(Math.abs(mon.equityMultiple - 0.994 * 1.01) < 1e-12);
  assert.deepEqual([mon.dayKeys[0], mon.investedDay[0], mon.investedDay[1], mon.pendingTarget], [WEEKLY_BTC_FORWARD_START_MS / DAY_MS, false, true, null]);
  assert.ok(mon.weightAfter > 0.99 && mon.weightAfter <= 1);
  // causality: bars after asOf (or edits to them) never change anything
  const future = mkBars([...closes.slice(0, FWD + 2), 1, 1, 1, 1]);
  const again = simulateWeeklyBtc({ id, bars: future, asOfMs: asOfAfter(FWD + 1), costBpsPerSide: 60 });
  assert.deepEqual(again, mon);
  // a Sunday decision is based on that Sunday's close: a crash on Monday cannot undo the fill at the Monday OPEN
  const crashMon = mkBars([...closes.slice(0, FWD + 1), closes[FWD]!, 10]);
  crashMon[FWD + 1] = { t: crashMon[FWD + 1]!.t, o: closes[FWD]!, c: 10 };
  const c2 = simulateWeeklyBtc({ id, bars: crashMon, asOfMs: asOfAfter(FWD + 1), costBpsPerSide: 60 });
  assert.equal(c2.tradeCount, 1);
  assert.ok(c2.dailyReturns[1]! < -0.9, "the position was bought at the open and took the crash");
  // higher cost is charged
  const costly = simulateWeeklyBtc({ id, bars, asOfMs: asOfAfter(FWD + 1), costBpsPerSide: 110 });
  assert.ok(Math.abs(costly.totalFeeFraction - 0.011) < 1e-12);
});

test("H1 end to end: 28-day cooldown blocks non-zero changes; an unblocked change after 28 days; a cut to 0 is immediate", () => {
  const id = "crypto_btc_tiered_weekly" as const;
  // momentum ON at the first decision (close[139] = 100 < 120), then OFF from Dec 13 on (close[146..170] = 200), trend stays ON (120 > SMA ~112.5)
  const closes = new Array<number>(300).fill(100);
  for (let i = 146; i <= 170; i += 1) closes[i] = 200;
  for (let i = FWD; i < 300; i += 1) closes[i] = 120;
  const bars = mkBars(closes);
  // Dec 7 buys 1.0; Sundays Dec 13 / 20 / 27 want 0.5 but are inside the cooldown
  const mid = simulateWeeklyBtc({ id, bars, asOfMs: asOfAfter(FWD + 27), costBpsPerSide: 60 }); // through Jan 2
  assert.deepEqual([mid.tradeCount, mid.pendingTarget], [1, null]);
  assert.ok(mid.weightAfter > 0.99);
  // Sunday Jan 3 (fill Jan 4 = exactly 28 days after Dec 7): the 0.5 change is allowed
  const jan4 = simulateWeeklyBtc({ id, bars, asOfMs: asOfAfter(FWD + 29), costBpsPerSide: 60 });
  assert.equal(jan4.tradeCount, 2);
  assert.ok(Math.abs(jan4.weightAfter - 0.5) < 0.01);
  assert.ok(Math.abs(jan4.totalFeeFraction - (0.006 + 0.5 * 0.006 * 0.994)) < 1e-4);
  // a crash below 0.95 x SMA with negative momentum inside the cooldown: cut to 0 on the very next open
  const crash = [...closes];
  for (let i = 244; i < 300; i += 1) crash[i] = 60; // Sunday Dec 20 close 60: trend OFF, momentum OFF -> 0
  const cut = simulateWeeklyBtc({ id, bars: mkBars(crash), asOfMs: asOfAfter(245), costBpsPerSide: 60 });
  assert.equal(cut.tradeCount, 2, "buy Dec 7, cut Dec 21 although only 14 days passed");
  assert.equal(cut.weightAfter, 0);
});

test("H2 volatility: 30-day SAMPLE std (ddof 1) of log returns x sqrt(365); weight = min(1, 0.50 / vol); non-finite or <= 0 vol -> weight 0", () => {
  const a = 0.05;
  const closes = [100];
  for (let k = 0; k < 30; k += 1) closes.push(closes[k]! * Math.exp(k % 2 === 0 ? a : -a)); // 15 up, 15 down: mean 0
  const expected = a * Math.sqrt(30 / 29) * Math.sqrt(365);
  assert.ok(Math.abs(realizedVol30(closes, 30) - expected) < 1e-12, `${realizedVol30(closes, 30)} vs ${expected}`);
  assert.notEqual(Math.abs(realizedVol30(closes, 30) - a * Math.sqrt(365)) < 1e-9, true, "population std (ddof 0) would differ");
  assert.ok(Number.isNaN(realizedVol30(closes.slice(0, 30), 29)), "needs 31 closes");
  assert.equal(realizedVol30(new Array<number>(31).fill(100), 30), 0, "flat prices");
  assert.equal(voltargetWeight(0), 0);
  assert.equal(voltargetWeight(-1), 0);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) assert.equal(voltargetWeight(bad), 0, String(bad));
  assert.equal(voltargetWeight(0.25), 1, "no leverage");
  assert.equal(voltargetWeight(0.5), 1);
  assert.ok(Math.abs(voltargetWeight(0.8) - 0.625) < 1e-15);
  assert.ok(expected > 0.5 && Math.abs(voltargetWeight(expected) - 0.5 / expected) < 1e-15);
});

test("H2 no-trade band: trade only if |target - current| > 0.20; end to end buys at the Monday open with 60 bps", () => {
  assert.equal(voltargetTrade(0.65, 0.5), null);
  assert.equal(voltargetTrade(0.75, 0.5), 0.75);
  assert.equal(voltargetTrade(0.3, 0.5), null);
  assert.equal(voltargetTrade(0.25, 0.5), 0.25);
  assert.equal(voltargetTrade(0.15, 0), null, "a small target from cash stays in cash");
  assert.equal(voltargetTrade(0, 0.15), null);
  assert.equal(voltargetTrade(0, 0.25), 0);
  const id = "crypto_btc_voltarget_weekly" as const;
  // tiny alternating moves: vol ~ 0.05 -> target 1.0
  const calm = new Array<number>(300).fill(100).map((x, i) => x * (i % 2 === 0 ? 1 : 1.0005));
  const r = simulateWeeklyBtc({ id, bars: mkBars(calm), asOfMs: asOfAfter(FWD + 1), costBpsPerSide: 60 });
  assert.equal(r.tradeCount, 1);
  assert.ok(Math.abs(r.totalFeeFraction - 0.006) < 1e-9);
  assert.ok(r.weightAfter > 0.99);
  // wild moves (~ 2 x 60% annualized vol -> target ~0.4... well above band from cash): and flat prices never trade, never NaN
  const flat = simulateWeeklyBtc({ id, bars: mkBars(new Array<number>(300).fill(100)), asOfMs: asOfAfter(FWD + 20), costBpsPerSide: 60 });
  assert.deepEqual([flat.tradeCount, flat.weightAfter, flat.equityMultiple, flat.maxDrawdown], [0, 0, 1, 0]);
  assert.ok(flat.dailyReturns.every((x) => x === 0 && Number.isFinite(x)));
  const wild = new Array<number>(300).fill(100).map((x, i) => x * (i % 2 === 0 ? 1 : 1.3));
  const w = simulateWeeklyBtc({ id, bars: mkBars(wild), asOfMs: asOfAfter(FWD + 20), costBpsPerSide: 60 });
  assert.ok(w.weightAfter >= 0 && w.weightAfter < 0.2, "a vol far above target means a tiny weight");
  assert.equal(w.tradeCount, 0, "target below the 0.20 band from cash: no trade");
});

test("simulation guards: contiguous day-aligned bars only, warm-up and clock bar required, not started -> empty", () => {
  const closes = new Array<number>(300).fill(100);
  const id = "crypto_btc_tiered_weekly" as const;
  const bars = mkBars(closes);
  assert.throws(() => simulateWeeklyBtc({ id, bars: [bars[0]!, bars[2]!], asOfMs: asOfAfter(5), costBpsPerSide: 60 }), /not-contiguous/u);
  assert.throws(() => simulateWeeklyBtc({ id, bars: [{ ...bars[0]!, c: Number.NaN }], asOfMs: asOfAfter(5), costBpsPerSide: 60 }), /weekly-btc-bar:0/u);
  assert.throws(() => simulateWeeklyBtc({ id, bars: bars.slice(100), asOfMs: asOfAfter(FWD + 2), costBpsPerSide: 60 }), /warmup-or-start-missing/u);
  const notStarted = simulateWeeklyBtc({ id, bars, asOfMs: WEEKLY_BTC_FORWARD_START_MS, costBpsPerSide: 60 });
  assert.deepEqual([notStarted.dailyReturns.length, notStarted.equityMultiple, notStarted.tradeCount], [0, 1, 0]);
  assert.equal(weeklyBtcNeedsData(WEEKLY_BTC_FORWARD_START_MS, at("2026-11-21T00:00:00Z")), false);
  assert.equal(weeklyBtcNeedsData(WEEKLY_BTC_FORWARD_START_MS + 3_600_000, at("2026-11-21T00:00:00Z")), true);
});

/* ------------------------------ data fetch ------------------------------ */

const fakeDaily = (opts: { rows?: (start: number, end: number) => unknown[]; status?: (call: number) => number } = {}) => {
  const urls: string[] = [];
  const inits: unknown[] = [];
  const sleeps: number[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    urls.push(url);
    inits.push(init);
    const status = opts.status?.(urls.length) ?? 200;
    const u = new URL(url);
    const s = Date.parse(u.searchParams.get("start")!);
    const e = Date.parse(u.searchParams.get("end")!);
    const rows = opts.rows ? opts.rows(s, e) : Array.from({ length: (e - s) / DAY_MS + 1 }, (_x, i) => [(s + i * DAY_MS) / 1000, 99, 102, 100, 101, 5]).reverse();
    return { status, headers: { get: (n: string) => (n.toLowerCase() === "retry-after" && status === 429 ? "1" : null) }, text: async () => JSON.stringify(rows) };
  };
  return { fetchImpl, urls, inits, sleeps, sleep: async (ms: number) => void sleeps.push(ms) };
};

test("fetch: strict URL allowlist (BTC-USD, granularity 86400, start+end only, https, official host)", () => {
  const ok = weeklyBtcUrl(START, START + 299 * DAY_MS);
  assert.match(ok, /^https:\/\/api\.exchange\.coinbase\.com\/products\/BTC-USD\/candles\?granularity=86400&start=2026-04-20T00%3A00%3A00Z&end=/u);
  assert.doesNotThrow(() => assertWeeklyBtcUrl(ok));
  for (const bad of [
    "http://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=a&end=b",
    "https://api.exchange.coinbase.com/products/ETH-USD/candles?granularity=86400&start=a&end=b",
    "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600&start=a&end=b",
    "https://api.exchange.coinbase.com/products/BTC-USD/ticker",
    "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=a&end=b&x=1",
    "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=a",
    "https://evil.example/products/BTC-USD/candles?granularity=86400&start=a&end=b",
    "https://user:pw@api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=a&end=b",
  ])
    assert.throws(() => assertWeeklyBtcUrl(bad), /url-not-allowlisted/u, bad);
});

test("fetch: nothing before the clock; ONE GET covers warm-up + forward window; keyless, redirect error; gaps / still-open bar / bad rows fail closed", async () => {
  const none = fakeDaily();
  assert.deepEqual(await fetchWeeklyBtcBars(WEEKLY_BTC_FORWARD_START_MS + 12 * 3_600_000, { fetchImpl: none.fetchImpl, sleep: none.sleep }), [], "the first completed forward day is not in yet");
  assert.equal(none.urls.length, 0);
  const f = fakeDaily();
  const asOf = at("2026-12-20T05:00:00Z");
  const bars = await fetchWeeklyBtcBars(asOf, { fetchImpl: f.fetchImpl, sleep: f.sleep });
  assert.equal(f.urls.length, 1, "ONE polite GET");
  assert.equal(bars[0]!.t, WEEKLY_BTC_DATA_START_MS);
  assert.equal(bars.at(-1)!.t, at("2026-12-19T00:00:00Z"), "the last COMPLETED day");
  assert.equal(bars.length, 244);
  const init = f.inits[0] as { headers: Record<string, string>; redirect: string };
  assert.equal(init.redirect, "error");
  assert.deepEqual(Object.keys(init.headers).sort(), ["Accept", "User-Agent"], "no auth header, no key, no cookie");
  // beyond 300 bars the second request is polite (sleeps first)
  const g = fakeDaily();
  await fetchWeeklyBtcBars(at("2027-03-21T00:00:00Z"), { fetchImpl: g.fetchImpl, sleep: g.sleep });
  assert.equal(g.urls.length, 2);
  assert.deepEqual(g.sleeps, [250]);
  // fail closed
  const gap = fakeDaily({ rows: (s, e) => Array.from({ length: (e - s) / DAY_MS + 1 }, (_x, i) => [(s + i * DAY_MS) / 1000, 99, 102, 100, 101, 5]).filter((_r, i) => i !== 40) });
  await assert.rejects(fetchWeeklyBtcBars(asOf, { fetchImpl: gap.fetchImpl, sleep: gap.sleep }), /not-contiguous/u);
  const open = fakeDaily({ rows: (s, e) => [[(e + DAY_MS) / 1000, 99, 102, 100, 101, 5], ...Array.from({ length: (e - s) / DAY_MS + 1 }, (_x, i) => [(s + i * DAY_MS) / 1000, 99, 102, 100, 101, 5])] });
  await assert.rejects(fetchWeeklyBtcBars(asOf, { fetchImpl: open.fetchImpl, sleep: open.sleep }), /out-of-range/u);
  for (const [name, row, why] of [
    ["shape", [1, 2, 3], /shape/u],
    ["not aligned", [(WEEKLY_BTC_DATA_START_MS + 3_600_000) / 1000, 99, 102, 100, 101, 5], /time/u],
    ["nan", [WEEKLY_BTC_DATA_START_MS / 1000, 99, 102, 100, null, 5], /ohlc/u],
    ["order", [WEEKLY_BTC_DATA_START_MS / 1000, 101, 102, 100, 99, 5], /ohlc/u],
  ] as const)
    assert.throws(() => parseDailyBtcBody(JSON.stringify([row]), WEEKLY_BTC_DATA_START_MS, asOf), why, name);
  assert.throws(() => parseDailyBtcBody("not json", 0, 1), /corrupt-body/u);
  assert.throws(() => parseDailyBtcBody("{}", 0, 1), /not-an-array/u);
  // 429 is retried honouring Retry-After; a hard 403 fails closed
  const retry = fakeDaily({ status: (n) => (n === 1 ? 429 : 200) });
  assert.equal((await fetchWeeklyBtcBars(asOf, { fetchImpl: retry.fetchImpl, sleep: retry.sleep })).length, 244);
  assert.deepEqual(retry.sleeps, [1000]);
  const hard = fakeDaily({ status: () => 403 });
  await assert.rejects(fetchWeeklyBtcBars(asOf, { fetchImpl: hard.fetchImpl, sleep: hard.sleep }), /weekly-btc-http-403/u);
});

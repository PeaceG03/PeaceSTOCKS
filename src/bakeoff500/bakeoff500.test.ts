import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { assertCoinbaseUrl, assertMassiveUrl, assertYahooUrl, buildStockHistory, buildYahooUrl, parseCoinbaseBody, parseYahooChart, type YahooChart } from "./data";
import { Book, buildTr, buyHold, evaluatorFor, inTurnOfMonth, newLive, liveStep, normalizeToTr, randomTimingNull, simulate, type Evaluator, type LaneData } from "./engine";
import { assertClockStarted, assertOutDirSafe, checkReportText, holdoutConfirmToken, holdoutVerdict, readClock, runForward, runHoldout, CLOCK_FILE, type ForwardClock } from "./cli";
import { portfolioCapDate, replayCheck, runForwardLane, syntheticRoundTrip, syntheticTrackAPlumbing, verdictOf } from "./live";
import { ALL_VARIANTS, COSTS, CRYPTO_BASKET, MANIFEST_A, MANIFEST_B, MANIFEST_HASHES, PRIOR_TRIAL_COUNT, PROTOCOL_HASH, STAMPS, START_CAPITAL_USD, STOCK_BASKET, WINDOWS, manifestHashOf, variantHash } from "./spec";
import { evalVariant, gateMode, holmFamily, mdeReport, zOf } from "./sweep";

const rng = (seed: number): (() => number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
function synth(assets: readonly string[], n: number, seed: number, opts: { crypto?: boolean; start?: string } = {}): LaneData {
  const r = rng(seed);
  const t0 = Date.parse((opts.start ?? "2010-01-01") + "T00:00:00Z");
  const dates = Array.from({ length: n }, (_, k) => new Date(t0 + k * 86_400_000).toISOString().slice(0, 10));
  const d: LaneData = { dates, assets: [...assets], o: {}, c: {}, div: {} };
  if (opts.crypto) {
    d.h = {};
    d.l = {};
  }
  for (const a of assets) {
    const c: number[] = [];
    let p = 100 + 40000 * (opts.crypto ? 1 : 0);
    for (let k = 0; k < n; k += 1) {
      p *= 1 + 0.0004 + (opts.crypto ? 0.03 : 0.01) * (r() - 0.5) * 2;
      c.push(p);
    }
    d.c[a] = c;
    d.o[a] = c.map((x, i) => (i === 0 ? x : c[i - 1]! * (1 + 0.002 * (r() - 0.5))));
    d.div[a] = c.map(() => 0);
    if (opts.crypto) {
      d.h![a] = c.map((x, i) => Math.max(x, d.o[a]![i]!) * (1 + 0.01 * r()));
      d.l![a] = c.map((x, i) => Math.min(x, d.o[a]![i]!) * (1 - 0.01 * r()));
    }
  }
  return d;
}
const v = (id: string) => ALL_VARIANTS.find((x) => x.id === id)!;

describe("bakeoff500_v2 spec", () => {
  it("pins both manifests and the protocol; variant caps and paper stamps hold", () => {
    assert.equal(manifestHashOf(MANIFEST_A), MANIFEST_HASHES.A);
    assert.equal(manifestHashOf(MANIFEST_B), MANIFEST_HASHES.B);
    assert.match(PROTOCOL_HASH, /^[0-9a-f]{64}$/u);
    assert.ok(MANIFEST_A.variants.filter((x) => x.market === "STOCKS").length <= 12);
    assert.ok(MANIFEST_A.variants.filter((x) => x.market === "CRYPTO").length <= 12);
    assert.ok(MANIFEST_B.variants.length <= 8 * 2);
    assert.equal(new Set(ALL_VARIANTS.map((x) => x.id)).size, ALL_VARIANTS.length);
    assert.deepEqual(STAMPS, { proven: false, liveReady: false, paperOnly: true, liveOrders: 0 });
    assert.equal(PRIOR_TRIAL_COUNT, 470);
    assert.equal(COSTS.cryptoFeeTierConfirmed, false);
  });
  it("Track B variants carry a hypothesis and a prior; no banned earlier families are reused", () => {
    for (const x of MANIFEST_B.variants) {
      assert.ok(x.hypothesis.length > 20 && x.prior.length > 10, x.id);
      assert.doesNotMatch(x.id + " " + x.family + " " + x.kind, /dip|rebound|10m|intraday|rs63|donchian/iu, x.id);
    }
    assert.notEqual(variantHash(ALL_VARIANTS[0]!), variantHash(ALL_VARIANTS[1]!));
  });
  it("windows keep the sealed holdout sealed", () => {
    assert.equal(WINDOWS.STOCKS.holdoutEnd, "2026-08-26");
    assert.ok(WINDOWS.STOCKS.devEnd < WINDOWS.STOCKS.holdoutFrom && WINDOWS.CRYPTO.devEnd < WINDOWS.CRYPTO.holdoutFrom);
  });
});

describe("bakeoff500_v2 engine", () => {
  it("round trip fee and cash arithmetic matches the closed form at several fee levels", () => {
    for (const bps of [3, 50, 90, 180]) assert.deepEqual(syntheticRoundTrip(bps).checks, [], String(bps));
  });
  it("fills at the NEXT open, trades only on target change, total-return dividends compound", () => {
    const d: LaneData = { dates: ["2030-01-01", "2030-01-02", "2030-01-03", "2030-01-04", "2030-01-05"], assets: ["X"], o: { X: [10, 10, 20, 40, 40] }, c: { X: [10, 10, 20, 40, 40] }, div: { X: [0, 0, 0, 0, 0] } };
    const ev: Evaluator = (i) => (i === 1 ? { signals: [1], target: [1] } : { signals: [0] });
    const s = simulate(d, buildTr(d), ev, { costBps: 0, startIdx: 0 });
    assert.equal(s.fills, 1);
    assert.ok(Math.abs(s.finalNetUsd - 1000) < 1e-9, String(s.finalNetUsd)); // decided at the close of day 1, filled at the day-2 open of 20, marked at 40
    const dv: LaneData = { ...d, div: { X: [0, 0, 1, 0, 0] } };
    const trv = buildTr(dv);
    assert.ok(trv.Rc.X![2]! > buildTr(d).Rc.X![2]!);
  });
  it("a limit order fills at the decision-close price in index units and only when price trades through (regression: price units)", () => {
    const d = synth(["BTC-USD"], 40, 7, { crypto: true });
    const tr = buildTr(d);
    const ev: Evaluator = (i) => (i === 5 ? { signals: [1], target: [1] } : { signals: [0] });
    const s = simulate(d, tr, ev, { costBps: 0, mode: "LIMIT", startIdx: 0 });
    assert.ok(s.equity[7]! > 400 && s.equity[7]! < 650, "equity after a limit buy stays near 500, got " + s.equity[7]);
    const noFill: LaneData = { ...d, l: { "BTC-USD": d.l!["BTC-USD"]!.map((_, i) => (i === 6 ? d.c["BTC-USD"]![5]! * 1.01 : d.l!["BTC-USD"]![i]!)) } };
    const s2 = simulate(noFill, buildTr(noFill), ev, { costBps: 0, mode: "LIMIT", startIdx: 0 });
    assert.equal(s2.heldAtEnd[0], 0); // the day-6 low never trades through the limit, so the order is not filled
  });
  it("evaluators cover every kind, use only the past, and the 60-day replay passes on every variant (stocks + crypto)", () => {
    const stocks = synth(STOCK_BASKET, 700, 3);
    const crypto = synth(CRYPTO_BASKET, 700, 4, { crypto: true });
    for (const x of ALL_VARIANTS) {
      const d = x.market === "STOCKS" ? stocks : crypto;
      const res = replayCheck(x, d, d.dates.length - 1, 60);
      assert.ok(res.ok, JSON.stringify(res));
    }
  });
  it("replay detects a look-ahead rule", () => {
    const d = synth(["SPY"], 400, 5);
    const cheat: Evaluator = (i, dd) => ({ signals: [dd.c.SPY![i + 1] ?? Number.NaN], target: [1] });
    const res = replayCheck(v("A_S01_trend_sma200_SPY"), { ...d, assets: ["SPY"] }, 399, 60, 1, cheat);
    assert.equal(res.ok, false);
    assert.ok(res.signalMismatches > 0);
  });
  it("Track A plumbing makes a buy and a sell on synthetic paths for every Track A variant", () => {
    for (const m of ["STOCKS", "CRYPTO"] as const) for (const r of syntheticTrackAPlumbing(ALL_VARIANTS, m)) assert.ok(r.ok, r.id);
  });
  it("turn of month window and halts", () => {
    assert.equal(inTurnOfMonth("2024-03-28"), true); // second-to-last weekday
    assert.equal(inTurnOfMonth("2024-03-15"), false);
    const d = synth(["SPY"], 600, 9);
    const ev: Evaluator = () => ({ signals: [1], target: [1] });
    const free = simulate(d, buildTr(d), ev, { costBps: 3, startIdx: 10 });
    const halted = simulate(d, buildTr(d), ev, { costBps: 3, startIdx: 10, haltDrawdown: 0.02 });
    assert.ok(halted.haltedAtIdx !== null && halted.heldAtEnd[0] === 0);
    assert.ok(free.haltedAtIdx === null);
    const capped = simulate(d, buildTr(d), ev, { costBps: 3, startIdx: 10, haltAtIdx: 100 });
    assert.equal(capped.haltedAtIdx, 100);
    assert.equal(capped.heldAtEnd[0], 0);
  });
  it("controls: buy and hold at 3 bps, exposure scaling, deterministic random-timing null that keeps the trade count", () => {
    const d = synth(STOCK_BASKET, 500, 11);
    const tr = buildTr(d);
    const full = buyHold(d, tr, STOCK_BASKET, 1, 3, 10, 499);
    const half = buyHold(d, tr, STOCK_BASKET, 0.5, 3, 10, 499);
    assert.ok(full.maxDrawdown >= half.maxDrawdown - 1e-12);
    const sim = simulate(d, tr, evaluatorFor(v("A_S04_tsmom_252_SPY")), { costBps: 3, startIdx: 260 });
    const a = randomTimingNull(d, tr, sim.path, 3, 260, 252, 0.3, 42, 100);
    const b = randomTimingNull(d, tr, sim.path, 3, 260, 252, 0.3, 42, 100);
    assert.deepEqual(a, b);
    assert.ok(a.shifts > 0 && a.pValueSharpe >= 0 && a.pValueSharpe <= 1);
  });
  it("normalizeToTr is idempotent on dividends-free data", () => {
    const d = synth(["SPY"], 50, 2);
    const n = normalizeToTr(d);
    const trN = buildTr(n);
    for (let i = 1; i < 50; i += 1) assert.ok(Math.abs(trN.Rc.SPY![i]! / trN.Rc.SPY![i - 1]! - d.c.SPY![i]! / d.c.SPY![i - 1]!) < 1e-12);
  });
  it("Book never spends more cash than it has", () => {
    const d = synth(["A", "B"], 20, 13);
    const tr = buildTr(d);
    const b = new Book(["A", "B"]);
    b.rebalance([0.6, 0.4], 1, d, tr, 90, "MARKET");
    assert.ok(b.cash >= -1e-9 && b.cash < START_CAPITAL_USD);
    b.rebalance([0, 1], 2, d, tr, 90, "MARKET");
    assert.ok(b.cash >= -1e-9);
  });
});

describe("bakeoff500_v2 statistics", () => {
  it("inverse normal", () => {
    assert.ok(Math.abs(zOf(0.95) - 1.6449) < 1e-3 && Math.abs(zOf(0.975) - 1.96) < 1e-3 && Math.abs(zOf(0.5)) < 1e-9);
  });
  it("Holm over new variants plus earlier trials: m includes the prior trials and no p is lowered", () => {
    const rows = holmFamily([{ id: "x", rawP1x: 0.001 }, { id: "y", rawP1x: 0.2 }, { id: "z", rawP1x: 0.00001 }]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.equal(byId.z!.holmSignificant, true);
    assert.equal(byId.x!.holmSignificant, false);
    assert.ok(byId.x!.holmP >= byId.z!.holmP);
    assert.ok(byId.z!.holmP > 0.00001 * 400, "m counts the 470 earlier trials");
  });
  it("MDE: Track B stocks are INSUFFICIENT on synthetic daily vol of a normal index, and the report exists before results", () => {
    const stocks = synth(STOCK_BASKET, 2800, 21);
    const rows = mdeReport(stocks, "STOCKS", 260);
    assert.ok(rows.filter((r) => r.track === "B").every((r) => r.insufficientPower === (r.mdePerTradeBps! > r.roundTripCostBpsAt2x!)));
    assert.ok(rows.filter((r) => r.track === "A").every((r) => r.mdeAnnualPctCorrected! > r.mdeAnnualPctUncorrected!));
  });
  it("the sweep never gates a variant that fails the Sharpe margin, and INSUFFICIENT power is never a pass", () => {
    const d = synth(STOCK_BASKET, 1600, 31);
    const tr = buildTr(d);
    const x = v("A_S01_trend_sma200_SPY");
    const res = evalVariant(x, d, tr, 260, 1599, variantHash(x), true, { resamples: 400, nullShifts: 30 });
    assert.equal(res.gatePass, false);
    assert.equal(res.legs.length, 2);
    assert.equal(res.legs[1]!.gate.sufficientPower, false);
    assert.equal(gateMode(v("B_C01_weekend_BTC")), "LIMIT");
    assert.equal(gateMode(x), "MARKET");
  });
});

describe("bakeoff500_v2 data guards", () => {
  it("Coinbase and Yahoo and Massive URLs are allow-listed and cut off at the dev end", () => {
    assert.throws(() => assertCoinbaseUrl("https://api.exchange.coinbase.com/products/DOGE-USD/candles?granularity=86400&start=2020-01-01T00:00:00Z&end=2020-02-01T00:00:00Z", "2021-12-31"), /not-allowlisted/u);
    assert.throws(() => assertCoinbaseUrl("https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=86400&start=2021-12-01T00:00:00Z&end=2022-02-01T00:00:00Z", "2021-12-31"), /past-cutoff/u);
    assert.ok(buildYahooUrl("query1.finance.yahoo.com", "SPY", "2015-12-31", "div,split").includes("/SPY?"));
    assert.throws(() => assertYahooUrl("https://query1.finance.yahoo.com/v8/finance/chart/AAPL?period1=1&period2=2&interval=1d&events=div", "2015-12-31"), /not-allowlisted/u);
    assert.throws(() => assertYahooUrl("https://evil.example/v8/finance/chart/SPY?period1=1&period2=2&interval=1d&events=div", "2015-12-31"), /not-allowlisted/u);
    assert.throws(() => assertYahooUrl(buildYahooUrl("query1.finance.yahoo.com", "SPY", "2016-06-30", "div"), "2015-12-31"), /past-cutoff/u);
    assert.throws(() => assertMassiveUrl("https://api.massive.com/v2/aggs/ticker/SPY/range/1/day/2024-01-01/2024-02-01?adjusted=true&sort=asc&limit=50000&apiKey=x", "2024-12-31"), /carries-key|not-allowlisted/u);
  });
  it("Coinbase parse rejects malformed rows and keeps high/low", () => {
    const day = 86400;
    const ok = JSON.stringify([[day * 100, 90, 110, 100, 105, 5]]);
    const bars = parseCoinbaseBody(ok, day * 100 * 1000, day * 100 * 1000);
    assert.equal(bars[0]!.h, 110);
    assert.equal(bars[0]!.l, 90);
    assert.throws(() => parseCoinbaseBody(JSON.stringify([[day, 120, 110, 100, 105, 5]]), 0, day * 1000), /ohlc/u);
    assert.throws(() => parseCoinbaseBody("{", 0, 1), /corrupt/u);
  });
  it("Yahoo parse drops rows after the cutoff before reading values; reconcile fails closed on a mismatched second source", () => {
    const ts = [Date.parse("2015-12-30T15:00:00Z") / 1000, Date.parse("2016-01-04T15:00:00Z") / 1000];
    const body = JSON.stringify({ chart: { result: [{ timestamp: ts, indicators: { quote: [{ open: [10, 99], close: [11, 99] }], adjclose: [{ adjclose: [11, 99] }] } }] } });
    const parsed = parseYahooChart(body, "SPY", "2015-12-31");
    assert.equal(parsed.rows.length, 1);
    const mk = (adjScale: number): Record<string, YahooChart> => {
      const out: Record<string, YahooChart> = {};
      for (const s of STOCK_BASKET) {
        const rows = Array.from({ length: 60 }, (_, k) => ({ date: new Date(Date.UTC(2010, 0, 1 + k)).toISOString().slice(0, 10), open: 100 + k, close: 100 + k, adjclose: (100 + k) * adjScale ** k }));
        out[s] = { rows, dividends: [] };
      }
      return out;
    };
    assert.ok(buildStockHistory(mk(1), mk(1), "2010-01-01", "2015-12-31").reconcile.every((r) => r.ok));
    assert.throws(() => buildStockHistory(mk(1.001), mk(1), "2010-01-01", "2015-12-31"), /reconcile-failed/u);
  });
});

describe("bakeoff500_v2 clock, holdout and forward guards", () => {
  it("the committed clock has no start date and names no primaries; forward refuses", async () => {
    const c = readClock(CLOCK_FILE);
    assert.equal(c.startDate, null);
    assert.ok(Object.values(c.primaries).every((x) => x === null));
    assert.equal(c.manifestHashes.A, MANIFEST_HASHES.A);
    assert.equal(c.protocolHash, PROTOCOL_HASH);
    assert.throws(() => assertClockStarted(c), /FORWARD_CLOCK_NOT_STARTED/u);
    await assert.rejects(runForward({ nowMs: Date.now(), apiKey: "x" }), /FORWARD_CLOCK_NOT_STARTED/u);
    assert.throws(() => assertClockStarted({ ...c, startDate: "2027-01-04", manifestHashes: { A: "bad", B: "bad" } } as ForwardClock), /hash-mismatch/u);
  });
  it("holdout refuses without the confirm token or primaries, and is one touch", async () => {
    const dir = mkdtempSync(join(tmpdir(), "b500-"));
    const base = readClock(CLOCK_FILE);
    const empty = join(dir, "empty.json");
    writeFileSync(empty, JSON.stringify(base));
    await assert.rejects(runHoldout({ clockPath: empty, outDir: join(dir, "o1"), confirm: "no" }), /confirm-token-mismatch/u);
    await assert.rejects(runHoldout({ clockPath: empty, outDir: join(dir, "o1"), confirm: holdoutConfirmToken() }), /no-primaries-named/u);
    const named = join(dir, "named.json");
    writeFileSync(named, JSON.stringify({ ...base, primaries: { ...base.primaries, STOCKS_A: "A_S01_trend_sma200_SPY" } }));
    const stub = async (market: "STOCKS" | "CRYPTO"): Promise<{ lane: LaneData; sha: string; source: string }> => ({ lane: synth(market === "STOCKS" ? STOCK_BASKET : CRYPTO_BASKET, 300, 5, { start: "2008-01-01" }), sha: "x", source: "stub" });
    const out = join(dir, "o2");
    await assert.rejects(runHoldout({ clockPath: named, outDir: out, confirm: holdoutConfirmToken(), load: stub as never }), /holdout-start-not-in-data/u);
    await assert.rejects(runHoldout({ clockPath: named, outDir: out, confirm: holdoutConfirmToken(), load: stub as never }), /holdout-already-touched/u);
    const x = v("A_S01_trend_sma200_SPY");
    const d = synth(STOCK_BASKET, 1600, 31);
    const res = evalVariant(x, d, buildTr(d), 260, 1599, variantHash(x), false, { resamples: 200, nullShifts: 20 });
    assert.equal(holdoutVerdict("STOCKS_A", res, 4).threshold, 0.0125);
  });
  it("out dir may not be inside the repo; report text check refuses credentials and wrong stamps", () => {
    assert.throws(() => assertOutDirSafe(join(process.cwd(), "src")), /out-dir-in-repo/u);
    assert.throws(() => checkReportText(JSON.stringify({ ...STAMPS, note: "Bearer abc" })), /credential/u);
    assert.throws(() => checkReportText(JSON.stringify({ ...STAMPS, proven: true })), /stamps/u);
    assert.throws(() => checkReportText(JSON.stringify({ ...STAMPS, sealedHoldoutTouched: true })), /sealed/u);
    checkReportText(JSON.stringify({ ...STAMPS, sealedHoldoutTouched: false }));
  });
  it("forward lane produces the per-lane line with dollars versus each control, halts and the monthly context line", () => {
    const d = synth(STOCK_BASKET, 700, 41);
    const lane = runForwardLane("STOCKS_A", v("A_S05_tsmom_252_EW6"), d, d.dates[640]!, 0.25, null);
    assert.match(lane.line, /vs B&H .*matched B&H/u);
    assert.match(lane.monthlyLine, /context only, not a gate/u);
    assert.equal(lane.days, 60);
    const halted = runForwardLane("STOCKS_A", v("A_S05_tsmom_252_EW6"), d, d.dates[640]!, 0.0001, null);
    assert.equal(halted.halted, true);
    assert.match(halted.line, /HALTED/u);
    assert.equal(portfolioCapDate([{ equityByDate: new Map([["2030-01-01", 500], ["2030-01-02", 420]]) }]), "2030-01-02");
    assert.equal(portfolioCapDate([{ equityByDate: new Map([["2030-01-01", 500], ["2030-01-02", 450]]) }]), null);
  });
  it("verdict rules: plumbing first week, no elimination before 6 weeks, promotion needs 30 trades for Track B", () => {
    assert.equal(verdictOf("B", 3, 1, false, false), "PLUMBING_CHECK");
    assert.equal(verdictOf("B", 20, 5, false, false), "TOO_EARLY");
    assert.equal(verdictOf("B", 45, 5, false, true), "ELIMINATION_CANDIDATE");
    assert.equal(verdictOf("B", 60, 10, true, true), "PASSING_SO_FAR");
    assert.equal(verdictOf("B", 60, 30, true, true), "PROMOTION_CANDIDATE");
    assert.equal(verdictOf("A", 100, 50, true, true, 0.001), "PASSING_SO_FAR");
    assert.equal(verdictOf("A", 190, 3, true, true, 0.001), "PROMOTION_CANDIDATE"); // no trade-count minimum for Track A
    assert.equal(verdictOf("A", 190, 50, true, true, 0.2), "PASSING_SO_FAR"); // needs bootstrap significance
    assert.equal(verdictOf("A", 190, 50, true, true, null), "PASSING_SO_FAR");
    assert.equal(verdictOf("A", 190, 50, true, true, 0.02, 0.025), "PROMOTION_CANDIDATE");
  });
  it("no broker or order code in the bake-off sources", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))) {
      const text = readFileSync(join(dir, f), "utf8");
      assert.doesNotMatch(text, /placeOrder|submitOrder|createOrder|\/orders|alpaca|ccxt|POST/u, f);
      assert.doesNotMatch(text, /method:\s*"(POST|PUT|DELETE)"/u, f);
    }
  });
});

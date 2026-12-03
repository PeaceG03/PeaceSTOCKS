// eq_dip_rebound_v1: frozen spec, point-in-time universe, causal signal/exits/costs, controls, statistics, gate, CLI guards and workflow policy.
// PAPER / RESEARCH ONLY: synthetic fixtures only; nothing here reads R2 or any sealed window.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertDispatchOnly, workflowCode, workflowJobs } from "../autoresearch-workflow-policy";
import { CATALOG_MANIFEST_SCHEMA } from "../delisted-survivorship/coverage";
import { catalogManifestKey, manifestChecksum } from "../delisted-survivorship/store";
import { checkReport, main, runDev, assertOutDirSafe } from "./cli";
import { controlA, controlB, scanMarket, summarize } from "./control";
import { assertDevEnd, loadMarket } from "./data";
import { MISSING_CATALOG, readDelistedCatalog, survivorshipAudit, type DelistedCatalog } from "./delisted";
import { netReturn, perSideBps, simulatePortfolio, simulateTrade, type PortfolioTrade } from "./simulator";
import { FROZEN_SPEC, FROZEN_SPEC_HASH, assertFrozenSpec, specHashOf } from "./spec";
import { blockBootstrap, clustered, decideVerdict, fnv1a, mde, mean, mulberry32, neweyWest, type GateInput } from "./stats";
import { buildSeries, eligibleAt, selectSignals, sma200At, splitDivisor, type Market, type Series, type SeriesRows } from "./universe";

const N = 300;
const sessionsOf = (n: number): string[] => Array.from({ length: n }, (_, i) => `S${String(i).padStart(4, "0")}`);

interface Opts {
  id?: string;
  symbol?: string;
  exchange?: string;
  assetType?: string;
  from?: number;
  to?: number;
  vol?: number;
  splits?: SeriesRows["splits"];
  dividends?: SeriesRows["dividends"];
  terminalPriceMissing?: boolean;
  open?: (i: number, c: number) => number;
}
/** Series with closes from `px(i)` for sessions [from, to]; open = previous close unless overridden. */
function mk(px: (i: number) => number, o: Opts = {}): Series {
  const rows: SeriesRows["rows"] = [];
  for (let i = o.from ?? 0; i <= (o.to ?? N - 1); i += 1) {
    const c = px(i);
    const op = o.open ? o.open(i, c) : i > (o.from ?? 0) ? px(i - 1) : c;
    rows.push({ idx: i, o: op, h: Math.max(op, c) * 1.01, l: Math.min(op, c) * 0.99, c, v: o.vol ?? 2_000_000 });
  }
  return buildSeries({ id: o.id ?? "sec_a", symbol: o.symbol ?? "AAA", exchange: o.exchange ?? "XNYS", assetType: o.assetType ?? "STOCK", rows, ...(o.splits ? { splits: o.splits } : {}), ...(o.dividends ? { dividends: o.dividends } : {}), terminalPriceMissing: o.terminalPriceMissing === true }, N);
}
const market = (series: Series[], spy?: Series): Market => ({ sessions: sessionsOf(N), series, ...(spy ? { spy } : {}) });
const rising = (i: number): number => 50 + i * 0.1;
/** Rising closes with a drop to `factor` x the t-5 close at session t (a straight 5-day slide). */
const dip = (t: number, factor: number) => (i: number): number => (i <= t - 5 ? rising(i) : i >= t ? rising(t - 5) * factor : rising(t - 5) * (1 - ((1 - factor) * (i - (t - 5))) / 5));

test("spec: canonical hash is deterministic, pinned and frozen; sealed holdout and spent windows are disjoint from dev", () => {
  assert.equal(specHashOf(FROZEN_SPEC), FROZEN_SPEC_HASH);
  assert.equal(assertFrozenSpec(), FROZEN_SPEC_HASH);
  assert.equal(specHashOf(JSON.parse(JSON.stringify(FROZEN_SPEC))), FROZEN_SPEC_HASH);
  assert.notEqual(specHashOf({ ...FROZEN_SPEC, version: 2 }), FROZEN_SPEC_HASH);
  assert.equal(FROZEN_SPEC.proven, false);
  assert.equal(FROZEN_SPEC.liveReady, false);
  assert.equal(FROZEN_SPEC.liveOrders, 0);
  const { devEndDate, sealedHoldout, spentEquitiesWindows } = FROZEN_SPEC.split;
  assert.equal(devEndDate, "2026-08-26");
  for (const w of spentEquitiesWindows) assert.ok(sealedHoldout.from > w.to && devEndDate < w.from, "holdout and dev exclude the spent window");
  assert.ok(sealedHoldout.from > devEndDate);
});

test("sealed-holdout guard: any end date after the frozen dev end is refused before a file is opened", async () => {
  assert.equal(assertDevEnd("2026-08-26"), "2026-08-26");
  assert.throws(() => assertDevEnd("2026-08-27"), /sealed-holdout-end-date/u);
  assert.throws(() => assertDevEnd("2026-11-23"), /sealed-holdout-end-date/u);
  await assert.rejects(() => loadMarket("/definitely/not/a/dir", { startDate: "2025-01-01", endDate: "2026-09-01" }), /sealed-holdout-end-date/u);
  await assert.rejects(() => main(["run", "--data-dir", "/nonexistent", "--out-dir", join(tmpdir(), "eqdip-guard"), "--end-date", "2026-09-30"]), /sealed-holdout-end-date/u);
  await assert.rejects(() => main(["run", "--data-dir", "/nonexistent", "--out-dir", join(tmpdir(), "eqdip-guard"), "--holdout", "yes"]), /unknown-or-incomplete-arg/u);
});

test("universe rules: exchange, ETF, price >= $10, 20d median >= $20M, >= 252 prior bars, tiers, delisted included", () => {
  const series = [
    mk(() => 100, { id: "sec_ok", symbol: "OK", vol: 500_000 }), // $50M median: tier 2
    mk(() => 100, { id: "sec_t1", symbol: "T1", vol: 1_000_000 }), // $100M median: tier 1 (inclusive)
    mk(() => 100, { id: "sec_t2", symbol: "T2", vol: 999_999 }), // just below tier 1
    mk(() => 100, { id: "sec_etf", symbol: "ETF", assetType: "ETF" }),
    mk(() => 100, { id: "sec_bats", symbol: "BATS", exchange: "BATS" }),
    mk(() => 9.99, { id: "sec_cheap", symbol: "CHEAP", vol: 50_000_000 }),
    mk(() => 100, { id: "sec_lowdv", symbol: "LOWDV", vol: 199_999 }), // $19.9999M
    mk(() => 100, { id: "sec_edge", symbol: "EDGE", vol: 200_000 }), // exactly $20M
    mk(() => 100, { id: "sec_young", symbol: "YOUNG", from: 50 }), // 249 bars before t=299
    mk(() => 100, { id: "sec_exact", symbol: "EXACT", from: 47 }), // 252 prior bars before t=299
    mk(() => 100, { id: "sec_delisted", symbol: "GONE", to: 280 }), // later delisted
  ];
  const m = market(series);
  const at = (gi: number) => new Map(eligibleAt(m, gi).candidates.map((c) => [c.s.symbol, c]));
  const late = at(299);
  assert.deepEqual([...late.keys()].sort(), ["EDGE", "EXACT", "OK", "T1", "T2"]);
  assert.equal(late.get("T1")!.tier, 1);
  assert.equal(late.get("T2")!.tier, 2);
  assert.equal(late.get("OK")!.tier, 2);
  assert.equal(late.get("EDGE")!.tier, 2);
  // the delisted name is a point-in-time member while it traded (and never after)
  assert.ok(at(270).has("GONE"));
  assert.ok(!at(285).has("GONE"));
  const c = eligibleAt(m, 299).counts;
  assert.ok(c.notAllowedType >= 2 && c.priceBelowMin === 1 && c.liquidityBelowMin === 1 && c.tooFewBars === 1);
});

test("universe is point-in-time: rows after t never change the candidates on t", () => {
  const base = [mk(rising, { id: "sec_a", symbol: "A" }), mk(dip(250, 0.9), { id: "sec_b", symbol: "B" })];
  const perturbed = [mk(rising, { id: "sec_a", symbol: "A" }), mk((i) => (i <= 250 ? dip(250, 0.9)(i) : 3), { id: "sec_b", symbol: "B" })];
  const a = eligibleAt(market(base), 250).candidates.map((c) => [c.s.symbol, c.close, c.ret5, c.sma200, c.medianDollarVolume]);
  const b = eligibleAt(market(perturbed), 250).candidates.map((c) => [c.s.symbol, c.close, c.ret5, c.sma200, c.medianDollarVolume]);
  assert.deepEqual(a, b);
});

test("split adjustment uses only splits effective on or before t", () => {
  const s = mk((i) => (i < 270 ? 100 : 50), { splits: [{ idx: 270, ratio: 2 }], vol: 4_000_000 });
  assert.equal(splitDivisor(s, 265, 269), 1, "a split after t is unknown on t");
  assert.equal(splitDivisor(s, 265, 275), 2);
  const m = market([s]);
  const c = eligibleAt(m, 275).candidates[0]!;
  assert.ok(Math.abs(c.ret5) < 1e-9, "5-day return across the split is flat after adjusting");
  assert.ok(Math.abs(sma200At(s, 275)! - 50) < 1e-9, "SMA(200) is on the post-split share basis");
  assert.equal(eligibleAt(m, 269).candidates[0]!.ret5, 0, "before the split nothing is adjusted");
});

test("signal is causal: <= -8% 5-day return AND close > SMA(200); boundary and SMA gate", () => {
  const t = 260;
  const series = [
    mk(dip(t, 0.9199), { id: "sec_hit", symbol: "HIT" }),
    mk(dip(t, 0.9201), { id: "sec_near", symbol: "NEAR" }),
    mk((i) => (i <= t - 5 ? 100 - (i * 0.3) : (100 - (t - 5) * 0.3) * 0.5 * (1 - (0.5 * (i - t + 5)) / 5)), { id: "sec_down", symbol: "DOWN" }),
  ];
  const sel = selectSignals(eligibleAt(market(series), t).candidates);
  assert.deepEqual(sel.picks.map((p) => p.s.symbol), ["HIT"]);
  // the same bars viewed one day earlier carry no t+1 information
  assert.equal(selectSignals(eligibleAt(market(series), t - 1).candidates).picks.length, 0);
  // the threshold is inclusive at exactly -8% and the SMA gate is strict
  const c0 = eligibleAt(market([mk(rising, { id: "sec_x", symbol: "X" })]), t).candidates[0]!;
  const probe = (ret5: number, close: number) => selectSignals([{ ...c0, ret5, ret1: 0, close, sma200: 100 }]).picks.length;
  assert.equal(probe(-0.08, 101), 1);
  assert.equal(probe(-0.0799, 101), 0);
  assert.equal(probe(-0.2, 100), 0, "close must be strictly above SMA(200)");
  assert.equal(probe(Number.NaN, 101), 0);
});

test("earnings proxy: a -15%+ day-t move is skipped and counted; no earnings calendar is assumed", () => {
  const t = 260;
  const steep = (i: number): number => 50 + i * 0.5;
  const crash = (i: number): number => (i < t ? steep(i) : steep(t - 1) * 0.8);
  const slide = dip(t, 0.9);
  const sel = selectSignals(eligibleAt(market([mk(crash, { id: "sec_c", symbol: "CRASH" }), mk(slide, { id: "sec_s", symbol: "SLIDE" })]), t).candidates);
  assert.deepEqual(sel.picks.map((p) => p.s.symbol), ["SLIDE"]);
  assert.equal(sel.earningsProxySkipped, 1);
  assert.equal(FROZEN_SPEC.universe.earningsCalendarAvailable, false);
});

test("top 20: deepest drop first; ties by higher 20d median dollar volume, then ticker ascending", () => {
  const t = 260;
  const series: Series[] = [];
  for (let i = 0; i < 22; i += 1) {
    const f = 0.9 - i * 0.001; // deeper for larger i
    series.push(mk(dip(t, f), { id: `sec_${i}`, symbol: `D${String(i).padStart(2, "0")}` }));
  }
  const sel = selectSignals(eligibleAt(market(series), t).candidates);
  assert.equal(sel.picks.length, 20);
  assert.equal(sel.qualifying, 22);
  assert.deepEqual(sel.picks.slice(0, 3).map((p) => p.s.symbol), ["D21", "D20", "D19"]);
  assert.ok(!sel.picks.some((p) => p.s.symbol === "D00" || p.s.symbol === "D01"));
  // exact tie on depth: higher dollar volume first, then ticker ascending
  const tie = [
    mk(dip(t, 0.9), { id: "sec_z", symbol: "ZZZ", vol: 3_000_000 }),
    mk(dip(t, 0.9), { id: "sec_b", symbol: "BBB", vol: 2_000_000 }),
    mk(dip(t, 0.9), { id: "sec_a", symbol: "AAA", vol: 2_000_000 }),
  ];
  assert.deepEqual(selectSignals(eligibleAt(market(tie), t).candidates).picks.map((p) => p.s.symbol), ["ZZZ", "AAA", "BBB"]);
});

test("trade: enters at the open of t+1 (day 1) and exits at the close of t+5 (day 5)", () => {
  const t = 260;
  const s = mk((i) => 100 + (i - t), { open: (i, c) => c - 0.5 });
  const tr = simulateTrade(s, t)!;
  assert.equal(tr.entryIdx, t + 1);
  assert.equal(tr.exitIdx, t + 5);
  assert.equal(tr.reason, "TIME");
  assert.equal(tr.entryPx, 101 - 0.5);
  assert.equal(tr.exitValue, 105);
  assert.equal(tr.exitAtOpen, false);
  assert.equal(simulateTrade(mk(() => 100, { to: t }), t), undefined, "no entry bar, no trade");
});

test("disaster stop: close <= 0.92 x entry exits at the NEXT open and pays the gap (never at 0.92)", () => {
  const t = 260;
  // entry open 100; day 2 close 91 (<= 92) -> pending; day 3 opens at 80 (gap) -> exit at 80
  const px: Record<number, [number, number]> = { 261: [100, 99], 262: [98, 91], 263: [80, 70], 264: [70, 60], 265: [60, 50] };
  const s = mk((i) => (i <= t ? 100 : (px[i]?.[1] ?? 50)), { open: (i, c) => (i <= t ? c : (px[i]?.[0] ?? 50)) });
  const tr = simulateTrade(s, t)!;
  assert.equal(tr.reason, "STOP_GAP");
  assert.equal(tr.exitIdx, t + 3);
  assert.equal(tr.exitAtOpen, true);
  assert.equal(tr.exitValue, 80);
  assert.ok(tr.exitValue < 0.92 * tr.entryPx);
  // 92.01 does not trigger; the position runs to the day-5 close
  const calm = mk((i) => (i <= t ? 100 : i === 262 ? 92.01 : 95), { open: (i, c) => (i <= t ? c : c) });
  assert.equal(simulateTrade(calm, t)!.reason, "TIME");
  // a stop on day 4's close exits at day 5's open (not its close)
  const late = mk((i) => (i <= t ? 100 : i === 264 ? 90 : 99), { open: (i, c) => (i === 265 ? 85 : c) });
  const l = simulateTrade(late, t)!;
  assert.deepEqual([l.reason, l.exitIdx, l.exitValue], ["STOP_GAP", t + 5, 85]);
  // day 5 close <= 0.92 is a normal time exit (no next day inside the hold)
  const five = mk((i) => (i <= t ? 100 : i === 265 ? 80 : 99), { open: (_i, c) => c });
  assert.equal(simulateTrade(five, t)!.reason, "TIME");
});

test("delisting during the hold: last traded price; -30% when there is no final price; splits and dividends", () => {
  const t = 260;
  const gone = mk((i) => 100 - (i - t) * 2, { to: t + 3 });
  const g = simulateTrade(gone, t)!;
  assert.deepEqual([g.reason, g.exitIdx, g.exitValue], ["DELISTED", t + 3, 94]);
  const nop = mk((i) => 100, { to: t + 2, terminalPriceMissing: true });
  const n = simulateTrade(nop, t)!;
  assert.equal(n.reason, "DELISTED_NO_PRICE");
  assert.ok(Math.abs(n.exitValue - 70) < 1e-9);
  assert.ok(Math.abs(netReturn(n, 2, 0) - -0.3) < 1e-9);
  const split = mk((i) => (i < t + 3 ? 100 : 50), { splits: [{ idx: t + 3, ratio: 2 }], open: (i, c) => c });
  const sp = simulateTrade(split, t)!;
  assert.ok(Math.abs(sp.exitValue - 100) < 1e-9, "2-for-1 split keeps the position value");
  const div = mk(() => 100, { dividends: [{ idx: t + 1, cash: 9 }, { idx: t + 3, cash: 1 }], open: (_i, c) => c });
  assert.equal(simulateTrade(div, t)!.dividends, 1, "entry-day ex-dividend is not owed to the buyer; day 3 is");
});

test("costs: tier 1 12 bps, tier 2 19.5 bps per side, +0.5 bps sell fee, 2x stress, optional calibration", () => {
  assert.equal(perSideBps(1, "buy"), 12);
  assert.equal(perSideBps(1, "sell"), 12.5);
  assert.equal(perSideBps(2, "buy"), 19.5);
  assert.equal(perSideBps(2, "sell"), 20);
  assert.equal(perSideBps(2, "sell", 2), 40);
  assert.equal(perSideBps(1, "buy", 1, 30), 30, "max(model, first-bar calibrated)");
  assert.equal(perSideBps(1, "buy", 1, 5), 12);
  const flat = { entryIdx: 1, exitIdx: 5, exitAtOpen: false, entryPx: 100, exitValue: 100, dividends: 0, reason: "TIME" as const };
  const r1 = netReturn(flat, 1, 1);
  const r2 = netReturn(flat, 1, 2);
  assert.ok(Math.abs(r1 - ((1 - 0.00125) / 1.0012 - 1)) < 1e-12);
  assert.ok(r2 < r1 && Math.abs(r2 - ((1 - 0.0025) / 1.0024 - 1)) < 1e-12);
  assert.ok(netReturn(flat, 2, 1) < r1);
});

test("cash account: T+1 settlement, no leverage; unsettled-cash and no-cash skips are counted", () => {
  const slot = FROZEN_SPEC.account.slotFraction;
  assert.equal(slot, 0.05);
  const tr = (entryIdx: number, exitIdx: number, exitAtOpen = false, net = 0): PortfolioTrade => ({ scanIdx: entryIdx - 1, entryIdx, exitIdx, exitAtOpen, net, tier: 1 });
  // 20 positions fill the account on day 1, all exit at the close of day 5
  const fill = Array.from({ length: 20 }, () => tr(1, 5));
  // day 5 entry: positions still open (sale happens at the close) -> no cash; day 6 entry: proceeds settled
  let rep = simulatePortfolio([...fill, tr(5, 9), tr(6, 9)], 20);
  assert.equal(rep.entriesTaken, 21);
  assert.equal(rep.entriesSkippedNoCash, 1);
  assert.equal(rep.entriesSkippedUnsettledCash, 0);
  // stop exits at the day-5 open settle on day 6: a day-5 open entry is skipped as UNSETTLED cash
  const stops = Array.from({ length: 20 }, () => tr(1, 5, true));
  rep = simulatePortfolio([...stops, tr(5, 9), tr(6, 9)], 20);
  assert.equal(rep.entriesSkippedUnsettledCash, 1);
  assert.equal(rep.entriesTaken, 21);
  assert.ok(rep.maxCashUtilization <= 1 + 1e-9, "no leverage");
  assert.ok(rep.avgCashUtilization > 0);
  const win = simulatePortfolio([tr(1, 5, false, 0.1)], 10);
  assert.ok(Math.abs(win.finalEquity - (1 + slot * 0.1)) < 1e-12);
});

test("Control A: 1000 deterministic draws without replacement; Control B is the pool mean", () => {
  assert.equal(FROZEN_SPEC.controls.draws, 1000);
  const pool: [number, number][] = Array.from({ length: 50 }, (_, i) => [i / 100, i / 50]);
  const a1 = controlA(pool, 5, "seed");
  const a2 = controlA(pool, 5, "seed");
  assert.deepEqual(a1, a2);
  assert.notDeepEqual(controlA(pool, 5, "other"), a1);
  const b = controlB(pool);
  assert.ok(Math.abs(a1[0] - b[0]) < 0.02, "draws centre on the pool mean");
  assert.ok(Math.abs(a1[1] - b[1]) < 0.04);
  const all = controlA(pool, 50, "x");
  assert.ok(Math.abs(all[0] - b[0]) < 1e-12 && Math.abs(all[1] - b[1]) < 1e-12, "k = pool size draws everything without replacement");
  assert.ok(Math.abs(controlA(pool, 80, "x")[0] - b[0]) < 1e-12, "k is capped at the pool size");
  assert.ok(Number.isNaN(controlA([], 3, "x")[0]));
  assert.equal(fnv1a("a"), 0xe40c292c);
  assert.equal(mulberry32(1)(), mulberry32(1)());
});

test("statistics: clustered t/CI, Newey-West lag 5, deterministic block bootstrap, MDE = 2.8 x SE", () => {
  const x = Array.from({ length: 40 }, (_, i) => (i % 2 ? 0.01 : 0.03));
  const c = clustered(x);
  assert.equal(c.n, 40);
  assert.ok(Math.abs(c.mean - 0.02) < 1e-12 && c.t > 10 && c.ci95[0] < c.mean && c.ci95[1] > c.mean);
  assert.ok(Math.abs(mde(c.se) - 2.8 * c.se) < 1e-15);
  // positively autocorrelated series: NW SE exceeds the naive SE; lag is the frozen 5
  const ar: number[] = [0];
  const rnd = mulberry32(7);
  for (let i = 1; i < 400; i += 1) ar.push(0.8 * ar[i - 1]! + (rnd() - 0.5));
  const nw = neweyWest(ar);
  assert.equal(nw.lag, 5);
  assert.ok(nw.se > clustered(ar).se);
  assert.ok(Number.isNaN(neweyWest([1]).se));
  const b1 = blockBootstrap(ar, "k");
  assert.deepEqual(b1, blockBootstrap(ar, "k"));
  assert.equal(b1.blockSize, 7);
  assert.equal(b1.resamples, 1000);
  assert.ok(b1.ci95[0] < mean(ar) + 1e-9 && b1.ci95[1] > mean(ar) - 1e-9 && b1.ci95[0] < b1.ci95[1]);
});

const goodInput = (): GateInput => ({
  primary: [
    { n: 40, mean: 0.004, se: 0.001, t: 4, ci95: [0.002, 0.006] },
    { n: 40, mean: 0.003, se: 0.001, t: 3, ci95: [0.001, 0.005] },
  ],
  twoX: [0.001, 0.0005],
  positiveYears: [8, 8],
  devYears: 8,
  delistedCoverage: "PARTIAL",
});
test("gate: all four conditions and non-missing delisted coverage are required; NaN fails closed", () => {
  assert.equal(decideVerdict(goodInput()).verdict, "DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT");
  assert.equal(decideVerdict(goodInput()).requiredPositiveYears, 6);
  assert.equal(decideVerdict({ ...goodInput(), devYears: 2, positiveYears: [2, 2] }).requiredPositiveYears, 2);
  assert.equal(decideVerdict({ ...goodInput(), devYears: 3, positiveYears: [3, 3] }).requiredPositiveYears, 3);
  const kill = (m: (g: GateInput) => void): string => {
    const g = goodInput();
    m(g);
    return decideVerdict(g).verdict;
  };
  assert.equal(kill((g) => (g.primary[1].mean = 0.0024)), "DEV_KILL");
  assert.equal(kill((g) => (g.primary[0].mean = 0.0024)), "DEV_KILL");
  assert.equal(kill((g) => (g.primary[0].t = 1.99)), "DEV_KILL");
  assert.equal(kill((g) => (g.primary[1].t = 1.99)), "DEV_KILL");
  assert.equal(kill((g) => (g.positiveYears = [5, 8])), "DEV_KILL");
  assert.equal(kill((g) => (g.positiveYears = [8, 5])), "DEV_KILL");
  assert.equal(kill((g) => (g.twoX = [-0.0001, 0.001])), "DEV_KILL");
  assert.equal(kill((g) => (g.twoX = [0.001, -0.0001])), "DEV_KILL");
  assert.equal(kill((g) => (g.delistedCoverage = "MISSING")), "DEV_KILL");
  assert.equal(kill((g) => (g.delistedCoverage = "anything-else")), "DEV_KILL");
  assert.equal(kill((g) => (g.primary[0].mean = Number.NaN)), "DEV_KILL");
  assert.equal(kill((g) => (g.primary[1].t = Number.POSITIVE_INFINITY)), "DEV_KILL");
  assert.equal(kill((g) => (g.twoX = [Number.NaN, 0.1])), "DEV_KILL");
  assert.equal(kill((g) => (g.devYears = 0)), "DEV_KILL");
  assert.equal(kill((g) => (g.delistedCoverage = "FULL")), "DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT");
});

/** A market with 40 dipping names so the scan has many signal dates, plus SPY. */
function scanFixture(): Market {
  const series: Series[] = [];
  for (let i = 0; i < 30; i += 1) {
    const t = 255 + (i % 10);
    series.push(mk((j) => (j <= t - 5 ? rising(j) : j >= t ? rising(t - 5) * (0.9 + (i % 3) * 0.005) * (1 + (j - t) * 0.004) : dip(t, 0.9)(j)), { id: `sec_${i}`, symbol: `F${String(i).padStart(2, "0")}`, vol: 600_000 + i * 50_000 }));
  }
  for (let i = 0; i < 20; i += 1) series.push(mk((j) => 40 + i + j * 0.05 + Math.sin(j / 3 + i), { id: `sec_flat${i}`, symbol: `G${String(i).padStart(2, "0")}`, vol: 700_000 }));
  return market(series, mk((j) => 300 + j * 0.2, { id: "sec_spy", symbol: "SPY", assetType: "ETF", exchange: "ARCX", vol: 50_000_000 }));
}

test("scan: date-clustered primary sample is every 5th scan date (phase 0); per-date excess vs A and B; SPY split; 2x costs", () => {
  const scan = scanMarket(scanFixture());
  assert.ok(scan.records.length > 20);
  assert.ok(scan.signalsTaken > 0);
  const withSignal = scan.records.filter((r) => r.k > 0);
  assert.ok(withSignal.length >= 5);
  const sum = summarize(scan, "PARTIAL");
  const expected = withSignal.filter((r) => r.scanPos % 5 === 0);
  assert.equal(sum.nonOverlappingDateCount, expected.length);
  assert.equal(sum.allSignalDateCount, withSignal.length);
  assert.ok(Math.abs(sum.primary.vsA.mean - mean(expected.map((r) => r.sig[0] - r.a[0]))) < 1e-15);
  assert.ok(Math.abs(sum.primary.vsB.mean - mean(expected.map((r) => r.sig[0] - r.b[0]))) < 1e-15);
  assert.ok(Math.abs(sum.primary.mdeVsA - 2.8 * sum.primary.vsA.se) < 1e-15 || Number.isNaN(sum.primary.vsA.se));
  assert.equal(sum.devYears, 1, "synthetic sessions all carry year 'S000' -> one pseudo-year");
  assert.ok(sum.secondary.neweyWestVsA.lag === 5 && sum.secondary.bootstrapVsB.blockSize === 7);
  assert.equal(sum.regime.spyAboveSma200.primaryN + sum.regime.spyAtOrBelowSma200.primaryN + sum.regime.unknown.primaryN, sum.nonOverlappingDateCount);
  assert.ok(sum.regime.spyAboveSma200.allN > 0, "SPY rises in the fixture");
  for (const r of withSignal) assert.ok(r.sig[1] <= r.sig[0] + 1e-12, "2x costs never improve a trade");
  assert.deepEqual(scanMarket(scanFixture()).records.map((r) => r.a), scan.records.map((r) => r.a), "deterministic");
});

test("survivorship audit: fail closed on a missing/empty catalog; FULL/PARTIAL/MISSING from exact counts", () => {
  const base = { windowFrom: "2025-10-01", windowTo: "2026-08-26", everEligibleIds: new Set(["sec_1", "sec_2", "sec_3", "sec_4"]), inactiveIds: new Set(["sec_2"]) };
  const L = (securityId: string, delistedAt = "2026-01-05", assetType = "STOCK", exchange = "XNYS") => ({ securityId, assetType, exchange, delistedAt });
  const audit = (catalog: DelistedCatalog, loaded: string[]) => survivorshipAudit({ ...base, catalog, loadedIds: new Set(loaded) });
  assert.equal(audit(MISSING_CATALOG("x"), ["sec_1"]).delistedCoverage, "MISSING");
  assert.equal(audit({ present: true, listings: [] }, ["sec_1"]).delistedCoverage, "MISSING");
  assert.equal(audit({ present: true, listings: [L("sec_1")] }, []).delistedCoverage, "MISSING");
  assert.equal(audit({ present: true, listings: [L("sec_9", "2024-01-01")] }, ["sec_9"]).delistedCoverage, "MISSING", "nothing required in the window");
  const part = audit({ present: true, listings: [L("sec_1"), L("sec_7"), L("sec_8", "2026-01-05", "ETF"), L("sec_6", "2026-01-05", "STOCK", "OTC")] }, ["sec_1"]);
  assert.equal(part.delistedCoverage, "PARTIAL");
  assert.deepEqual([part.delistedRequired, part.delistedWithBars, part.delistedCoverageShare], [2, 1, 0.5]);
  assert.equal(part.delistedEverEligible, 1);
  assert.equal(part.delistedShareOfEverEligible, 0.25);
  assert.equal(part.masterInactiveEverEligible, 1);
  assert.equal(audit({ present: true, listings: [L("sec_1"), L("sec_2")] }, ["sec_1", "sec_2"]).delistedCoverage, "FULL");
});

test("delisted catalog reader: absent, corrupt and valid manifests (read-only get, checksum verified)", async () => {
  const body = { schemaVersion: CATALOG_MANIFEST_SCHEMA, provider: "massive-stocks", pages: [], results: 1, skipped: { active: 0, notUsStocks: 0, type: 0, noDelistedDate: 0 }, listings: [{ securityId: "sec_1", assetType: "STOCK", exchange: "XNYS", delistedAt: "2026-01-05", symbol: "ZZ" }], sealedAt: "2026-01-01T00:00:00Z" };
  const sealed = { ...body, checksum: manifestChecksum(body) };
  const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
  const keys: string[] = [];
  const store = (bytes?: Uint8Array) => ({ get: async (k: string) => (keys.push(k), bytes) });
  assert.equal((await readDelistedCatalog(store(undefined))).present, false);
  assert.equal((await readDelistedCatalog(store(enc({ ...sealed, checksum: "bad" })))).present, false);
  const ok = await readDelistedCatalog(store(enc(sealed)));
  assert.equal(ok.present, true);
  assert.deepEqual(ok.listings, [{ securityId: "sec_1", assetType: "STOCK", exchange: "XNYS", delistedAt: "2026-01-05" }]);
  assert.ok(keys.every((k) => k === catalogManifestKey()));
});

// ------------------------------------------------------------------------------------------------------------------------------
// File-layout run: sealed-window rows are never loaded, report is aggregate-only, outside-repo --out-dir guard.
// ------------------------------------------------------------------------------------------------------------------------------
function weekdays(from: string, n: number): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); out.length < n; t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(d.toISOString().slice(0, 10));
  }
  return out;
}
function writeDataDir(dir: string, tail: string[]): void {
  mkdirSync(join(dir, "permanent", "daily-bars"), { recursive: true });
  const dates = [...weekdays("2025-01-01", 330), ...tail];
  const master = [
    { securityId: "sec_aaa000000000000000000001", currentSymbol: "DIP1", assetType: "STOCK", exchange: "XNYS", status: "ACTIVE" },
    { securityId: "sec_aaa000000000000000000002", currentSymbol: "FLAT", assetType: "STOCK", exchange: "XNAS", status: "INACTIVE" },
    { securityId: "sec_aaa000000000000000000003", currentSymbol: "SPY", assetType: "ETF", exchange: "ARCX", status: "ACTIVE" },
    { securityId: "sec_aaa000000000000000000004", currentSymbol: "OTCX", assetType: "STOCK", exchange: "OTC", status: "ACTIVE" },
  ];
  writeFileSync(join(dir, "permanent", "security-master.json"), JSON.stringify(master));
  writeFileSync(join(dir, "permanent", "corporate-actions.jsonl"), `${JSON.stringify({ actionId: "E1", actionType: "DIVIDEND", effectiveDate: dates[100], securityId: "sec_aaa000000000000000000001", details: { cash_amount: 0.1 } })}\n`);
  const byMonth = new Map<string, string[]>();
  dates.forEach((d, i) => {
    for (const [k, m] of master.entries()) {
      const c = k === 0 ? 50 + i * 0.1 : k === 2 ? 300 + i * 0.2 : 60 + Math.sin(i / 3);
      const row = { close: c, high: c * 1.01, low: c * 0.99, open: c, revision: 1, securityId: m.securityId, sessionDate: d, volume: 2_000_000 };
      const arr = byMonth.get(d.slice(0, 7)) ?? [];
      arr.push(JSON.stringify(row));
      byMonth.set(d.slice(0, 7), arr);
    }
  });
  for (const [mo, lines] of byMonth) writeFileSync(join(dir, "permanent", "daily-bars", `${mo}.jsonl`), `${lines.join("\n")}\n`);
}

test("loader never parses a row after the dev end; dev-window run is aggregate-only, stamped and checkable", async () => {
  const root = mkdtempSync(join(tmpdir(), "eqdip-"));
  try {
    const data = join(root, "data");
    // two sealed-window sessions in the 2026-08 file (and a 2026-09 file) that must never be loaded
    writeDataDir(data, []);
    writeFileSync(join(data, "permanent", "daily-bars", "2026-08.jsonl"), [
      JSON.stringify({ close: 1, high: 1, low: 1, open: 1, revision: 1, securityId: "sec_aaa000000000000000000001", sessionDate: "2026-08-26", volume: 1 }),
      "{this is a holdout row and is not valid JSON but is also never parsed",
      JSON.stringify({ close: 1, high: 1, low: 1, open: 1, revision: 1, securityId: "sec_aaa000000000000000000001", sessionDate: "2026-08-27", volume: 1 }),
    ].join("\n"));
    writeFileSync(join(data, "permanent", "daily-bars", "2026-09.jsonl"), "NOT JSON AT ALL\n");
    const loaded = await loadMarket(data, { startDate: "2024-10-07", endDate: "2026-08-26" });
    assert.equal(loaded.stats.lastSession, "2026-08-26");
    assert.ok(!loaded.market.sessions.some((s) => s > "2026-08-26"));
    assert.ok(!loaded.stats.monthsRead.includes("2026-09"));
    assert.equal(loaded.stats.spyLoaded, true);
    assert.equal(loaded.stats.allowedSecurities, 2, "OTC and ETF excluded; SPY loaded separately");
    assert.equal(loaded.stats.dividendsLoaded, 1);
    const out = join(root, "out");
    const catalog: DelistedCatalog = { present: true, listings: [{ securityId: "sec_aaa000000000000000000002", assetType: "STOCK", exchange: "XNAS", delistedAt: "2026-02-02" }] };
    const report = await runDev({ dataDir: data, outDir: out, catalog });
    assert.equal(report.proven, false);
    assert.equal(report.liveReady, false);
    assert.equal(report.specHash, FROZEN_SPEC_HASH);
    assert.equal(report.window.endDate, "2026-08-26");
    assert.equal(report.survivorship.delistedCoverage, "FULL");
    const text = readFileSync(join(out, "eq-dip-rebound-dev.json"), "utf8");
    assert.doesNotMatch(text, /sec_aaa|DIP1|FLAT|OTCX|"SPY"/u, "aggregate-only: no ids or tickers");
    assert.ok(readFileSync(join(out, "eq-dip-rebound-dev.md"), "utf8").includes(FROZEN_SPEC_HASH));
    assert.deepEqual(checkReport(text), { ok: true });
    await main(["check", "--file", join(out, "eq-dip-rebound-dev.json")]);
    // tampering is refused
    const j = JSON.parse(text) as Record<string, any>;
    const bad = (m: (x: Record<string, any>) => void, re: RegExp): void => {
      const c = JSON.parse(text) as Record<string, any>;
      m(c);
      assert.throws(() => checkReport(JSON.stringify(c)), re);
    };
    bad((c) => (c.proven = true), /check:stamps/u);
    bad((c) => (c.liveReady = true), /check:stamps/u);
    bad((c) => (c.specHash = "00"), /check:spec-hash/u);
    bad((c) => (c.window.endDate = "2026-08-27"), /check:end-date-after-dev-end/u);
    bad((c) => (c.leak = { securityId: "x" }), /check:forbidden-key/u);
    bad((c) => (c.note = "sec_aaa000000000000000000001"), /check:identifier/u);
    bad((c) => (c.verdict = j.verdict === "DEV_KILL" ? "DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT" : "DEV_KILL"), /check:verdict-mismatch/u);
    // missing delisted coverage always kills (fail closed)
    const missing = await runDev({ dataDir: data, outDir: join(root, "out2"), catalog: MISSING_CATALOG("no-catalog-source") });
    assert.equal(missing.survivorship.delistedCoverage, "MISSING");
    assert.equal(missing.verdict, "DEV_KILL");
    assert.ok(missing.summary.verdict.reasons.some((r) => /delisted coverage MISSING/u.test(r)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("--out-dir guard: inside the repo, a symlink, or a symlinked parent into the repo is refused", () => {
  const root = mkdtempSync(join(tmpdir(), "eqdip-out-"));
  try {
    assert.throws(() => assertOutDirSafe("src/eq-dip-rebound/out"), /out-dir-in-repo/u);
    assert.throws(() => assertOutDirSafe("."), /out-dir-in-repo/u);
    const link = join(root, "link");
    symlinkSync(join(process.cwd(), "docs"), link);
    assert.throws(() => assertOutDirSafe(link), /out-dir-symlink/u);
    assert.throws(() => assertOutDirSafe(join(link, "child")), /out-dir-in-repo/u);
    assert.equal(assertOutDirSafe(join(root, "fresh", "deep")), join(root, "fresh", "deep"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------------------------------------------------------------
// Workflow policy (static)
// ------------------------------------------------------------------------------------------------------------------------------
const WF = "eq-dip-rebound-dev.yml";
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
  assert.match(c, /eq-dip-rebound-dev\/\n? ?|eq-dip-rebound-dev/u);
  assert.ok(c.indexOf("cli.ts check") > 0 && c.indexOf("cli.ts check") < c.indexOf("uses: actions/upload-artifact@v4"), "aggregate-only check before upload");
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /name: eq-dip-rebound-dev\n/u);
  assert.match(c, /GITHUB_STEP_SUMMARY/u);
  assert.match(yml, /RUNNER_TEMP\/eq-dip-rebound-dev/u);
  const lines = c.split("\n");
  let inRun = false;
  let indent = 0;
  for (const line of lines) {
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

test("no source file in src/eq-dip-rebound imports a protected autoresearch / crypto module for writing, and none names the sealed window as an input", () => {
  for (const f of ["spec", "universe", "simulator", "control", "stats", "data", "delisted", "cli"]) {
    const src = readFileSync(new URL(`./${f}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from "\.\.\/(autoresearch|autoresearch-intraday|autoresearch-crypto|crypto-paper-picker|crypto-market-scanner)\//u, f);
    assert.doesNotMatch(src, /holdout-eval|unseal/iu, f);
  }
});

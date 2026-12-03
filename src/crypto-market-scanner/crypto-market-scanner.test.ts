// Crypto market scanner: discovery filtering, dip-rebound math / causality / fee hurdle, two-lane CLI output, workflow policy.
// All synthetic, zero network, zero live calls.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertAllowedUrl as assertPickerUrl } from "../autoresearch-crypto/coinbase-client";
import { UNIVERSE_V2 } from "../autoresearch-crypto/universe";
import { fakeCoinbase } from "../crypto-paper-picker/test-fixtures";
import { assertDispatchOnly, workflowCode, workflowJobs, workflowTriggers } from "../autoresearch-workflow-policy";
import { parseScannerArgs, runScannerCli } from "./cli";
import {
  assertAllowedUrl,
  DAY_MS,
  discoverLiquidUsdUniverse,
  isPeggedStableLike,
  latestDailyAsOfMs,
  parseDailyCandles,
  parseProducts,
  parseVolumeSummary,
  STABLECOIN_BLOCKLIST,
  type Bar,
  type ScannedPair,
} from "./discovery";
import { assertCostBps, computeMetrics, evaluateDipRebound, scanDipRebound } from "./dip-rebound";
import { assertScannerReport, type ScannerReport } from "./report";

const REPO = process.cwd();
const NOW = Date.parse("2026-12-03T05:30:00Z");
const ASOF = latestDailyAsOfMs(NOW); // 2026-12-03T00:00:00Z
const MIN_VOL = 1_000_000;
const tmp = (): string => mkdtempSync(join(tmpdir(), "mscan-"));

/* ------------------------------ synthetic daily bars ------------------------------ */

/** `closes[i]` is the close of the i-th of n bars ending with the last completed bar before `asOf` (or `lastOpenOffsetDays` earlier). */
function bars(closes: readonly number[], opts: { asOf?: number; lastGapDays?: number; dollarVol?: number; wick?: number } = {}): Bar[] {
  const asOf = opts.asOf ?? ASOF;
  const n = closes.length;
  const dv = opts.dollarVol ?? 5_000_000;
  return closes.map((c, i) => {
    const o = i === 0 ? c : closes[i - 1]!;
    return { t: asOf - (n - i + (opts.lastGapDays ?? 0)) * DAY_MS, o, h: Math.max(o, c) * (1 + (opts.wick ?? 0.01)), l: Math.min(o, c) * (1 - (opts.wick ?? 0.01)), c, v: dv / c };
  });
}
const flat = (n: number, x: number): number[] => Array.from({ length: n }, () => x);
/** Oscillating range-bound series that ends at the top of its range (far from the 30d low). */
const WAVE = flat(120, 50).map((x, i) => x + ((i + 6) % 7));
const PEG = Array.from({ length: 120 }, (_x, i) => 1 + (i % 2) * 0.001);
/** 70 bars at 100, then a straight drop to 60 over 40 bars, then `tail`: 120 bars in total with the tail of 10. */
const dropThen = (tail: readonly number[]): number[] => [...flat(70, 100), ...Array.from({ length: 40 }, (_x, k) => 100 - (40 * (k + 1)) / 40), ...tail];
const STAB = dropThen([59, 58, 57.5, 57, 57.2, 57.6, 58, 58.5, 59, 60]);
const KNIFE = dropThen([59, 58, 57, 56, 55, 54, 53, 52, 51, 50]);
const RUG = dropThen([50, 45, 40, 35, 30, 28, 26, 24, 22, 20]);
const pairOf = (id: string, b: Bar[], vol24 = 4_000_000): ScannedPair => ({ productId: id, base: id.replace("-USD", ""), bars: b, closeUsd: b.at(-1)!.c, volume24hUsd: vol24, medianDollarVol30d: 5_000_000 });

/* ------------------------------ fake Coinbase (products, volume summary, daily candles; hourly delegated) ------------------------------ */

interface Spec {
  id: string;
  closes?: readonly number[];
  wick?: number;
  lastGapDays?: number;
  dollarVol?: number;
  flags?: Partial<Record<"status" | "trading_disabled" | "cancel_only" | "post_only" | "limit_only" | "auction_mode" | "fx_stablecoin", string | boolean>>;
  quote?: string;
  spot24hUsd?: number | "";
}
const SPECS: Spec[] = [
  { id: "STAB-USD", closes: STAB, spot24hUsd: 4_000_000 },
  { id: "KNIFE-USD", closes: KNIFE, spot24hUsd: 3_000_000 },
  { id: "RUGX-USD", closes: RUG, spot24hUsd: 2_500_000 },
  { id: "FLAT-USD", closes: WAVE, spot24hUsd: 6_000_000 },
  { id: "STALE-USD", closes: STAB, lastGapDays: 4, spot24hUsd: 4_000_000 },
  { id: "THIN-USD", closes: STAB, dollarVol: 100_000, spot24hUsd: 4_000_000 },
  { id: "LOWV-USD", closes: STAB, spot24hUsd: 900_000 },
  { id: "NEWB-USD", closes: STAB.slice(-20), spot24hUsd: 4_000_000 },
  { id: "PEGD-USD", closes: PEG, wick: 0.0004, spot24hUsd: 9_000_000 },
  { id: "USDC-USD", closes: flat(120, 1), spot24hUsd: 90_000_000 },
  { id: "DAI-USD", closes: flat(120, 1), spot24hUsd: 9_000_000 },
  { id: "FXSC-USD", closes: flat(120, 1.1), flags: { fx_stablecoin: true }, spot24hUsd: 9_000_000 },
  { id: "DEAD-USD", closes: STAB, flags: { status: "delisted", trading_disabled: true } },
  { id: "LIMO-USD", closes: STAB, flags: { limit_only: true } },
  { id: "POST-USD", closes: STAB, flags: { post_only: true } },
  { id: "CANC-USD", closes: STAB, flags: { cancel_only: true } },
  { id: "AUCT-USD", closes: STAB, flags: { auction_mode: true } },
  { id: "NOVS-USD", closes: STAB, spot24hUsd: "" },
  { id: "ETH-BTC", quote: "BTC", closes: STAB },
];
const specOf = (id: string): Spec | undefined => SPECS.find((s) => s.id === id);

function fakeMarket(opts: { rate429Once?: boolean; failOn?: string } = {}) {
  const hourly = fakeCoinbase({ pairs: UNIVERSE_V2 });
  const urls: string[] = [];
  let served429 = false;
  const fetchImpl: ReturnType<typeof fakeCoinbase>["fetchImpl"] = async (url, init) => {
    urls.push(url);
    const u = new URL(url);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    if (u.pathname === "/products") {
      return json(
        SPECS.map((s) => {
          const [base, quote] = s.id.split("-") as [string, string];
          return { id: s.id, base_currency: base, quote_currency: s.quote ?? quote, status: "online", trading_disabled: false, cancel_only: false, post_only: false, limit_only: false, auction_mode: false, fx_stablecoin: false, ...(s.flags ?? {}) };
        }),
      );
    }
    if (u.pathname === "/products/volume-summary") {
      return json(
        SPECS.filter((s) => (s.quote ?? "USD") === "USD").map((s) => {
          const last = s.closes?.at(-1) ?? 1;
          const spot = s.spot24hUsd === undefined ? "" : s.spot24hUsd === "" ? "" : String(s.spot24hUsd / last);
          return { id: s.id, base_currency: s.id.split("-")[0], quote_currency: "USD", market_types: ["spot"], spot_volume_24hour: spot, spot_volume_30day: "1", rfq_volume_24hour: "0" };
        }),
      );
    }
    const m = /^\/products\/([A-Z0-9]+-USD)\/candles$/u.exec(u.pathname);
    if (m && u.searchParams.get("granularity") === "86400") {
      if (opts.rate429Once && !served429) {
        served429 = true;
        return json("", 429, { "retry-after": "0" });
      }
      if (opts.failOn === m[1]) return json("", 500);
      const s = specOf(m[1]!)!;
      const all = bars(s.closes!, { ...(s.lastGapDays ? { lastGapDays: s.lastGapDays } : {}), ...(s.dollarVol ? { dollarVol: s.dollarVol } : {}), ...(s.wick ? { wick: s.wick } : {}) });
      // the server also returns the still-open daily bar and a future one: they must never be used
      const open = all.at(-1)!;
      const extra: Bar[] = [{ t: ASOF, o: open.c, h: open.c * 3, l: open.c * 0.1, c: open.c * 0.1, v: 1 }];
      const start = Date.parse(u.searchParams.get("start")!);
      const end = Date.parse(u.searchParams.get("end")!);
      const rows = [...all, ...(s.lastGapDays ? [] : extra)].filter((b) => b.t >= start && b.t <= Math.max(end, ASOF)).reverse();
      return json(rows.map((b) => [b.t / 1000, b.l, b.h, b.o, b.c, b.v]));
    }
    return hourly.fetchImpl(url, init);
  };
  return { fetchImpl, urls, hourly, sleep: hourly.sleep };
}

/* ------------------------------ discovery ------------------------------ */

test("discovery: active USD spot only, stablecoin / peg / stale / thin / short-history / low-volume filtered, exact funnel, completed bars only", async () => {
  const fm = fakeMarket();
  const d = await discoverLiquidUsdUniverse({ nowMs: NOW, fetchImpl: fm.fetchImpl, sleep: fm.sleep, minIntervalMs: 0 });
  assert.equal(d.asOfMs, ASOF);
  assert.deepEqual(d.pairs.map((p) => p.productId), ["FLAT-USD", "KNIFE-USD", "RUGX-USD", "STAB-USD"]);
  const f = d.funnel;
  assert.equal(f.totalProducts, SPECS.length);
  assert.equal(f.usdSpotProducts, SPECS.length - 1, "ETH-BTC is not a USD pair");
  assert.equal(f.onlineUsdSpot, SPECS.length - 1 - 5, "delisted / limit-only / post-only / cancel-only / auction pairs are not tradable spot");
  assert.equal(f.excludedStablecoins, 3, "USDC, DAI (blocklist) and an fx_stablecoin-flagged base");
  assert.equal(f.candleFetchAttempted, f.onlineUsdSpot - 3);
  assert.equal(f.noVolumeSummary, 1);
  assert.equal(f.belowVolume24hFloor, 1);
  assert.equal(f.excludedPeggedStableLike, 1);
  assert.equal(f.rejectedStale, 1);
  assert.equal(f.rejectedInsufficientHistory, 1);
  assert.equal(f.rejectedThinMedianVolume, 1);
  assert.equal(f.passedVolume24hFloor, 4 + 1 + 1 + 1 + 1 + 0, "FLAT, KNIFE, RUGX, STAB + STALE + THIN + NEWB + PEGD");
  assert.equal(f.passedFreshnessAndHistory, 4);
  assert.equal(f.scannedPairs, 4);
  // the in-progress daily bar (open == asOf) served by the fake is dropped: no bar ever reaches asOf
  for (const p of d.pairs) assert.ok(p.bars.every((b) => b.t + DAY_MS <= ASOF), p.productId);
  assert.equal(d.pairs.find((p) => p.productId === "STAB-USD")!.bars.at(-1)!.c, 60);
  // only allowlisted public URLs were requested, daily granularity, end never past the last completed bar
  for (const u of fm.urls.filter((x) => x.includes("granularity=86400"))) {
    assert.doesNotThrow(() => assertAllowedUrl(u));
    assert.ok(Date.parse(new URL(u).searchParams.get("end")!) <= ASOF - DAY_MS, u);
  }
  assert.ok(fm.urls.every((u) => u.startsWith("https://api.exchange.coinbase.com/")));
});

test("discovery: 429 is retried with backoff; a failing product is counted not fatal; hard volume floor; URL allowlist; blocklist is auditable", async () => {
  const slept: number[] = [];
  const fm = fakeMarket({ rate429Once: true, failOn: "FLAT-USD" });
  const d = await discoverLiquidUsdUniverse({ nowMs: NOW, fetchImpl: fm.fetchImpl, sleep: async (ms) => void slept.push(ms), minIntervalMs: 0, maxRetries: 3 });
  assert.equal(d.retries >= 1, true);
  assert.equal(d.funnel.candleFetchFailed, 1);
  assert.ok(!d.pairs.some((p) => p.productId === "FLAT-USD"));
  await assert.rejects(discoverLiquidUsdUniverse({ nowMs: NOW, minVolume24hUsd: 249_999, fetchImpl: fm.fetchImpl }), /min-volume-24h-usd-below-250000/u);
  await assert.doesNotReject(discoverLiquidUsdUniverse({ nowMs: NOW, minVolume24hUsd: 250_000, fetchImpl: fakeMarket().fetchImpl, sleep: async () => undefined, minIntervalMs: 0 }));
  for (const bad of ["http://api.exchange.coinbase.com/products", "https://evil.example/products", "https://api.exchange.coinbase.com/accounts", "https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=3600", "https://api.exchange.coinbase.com/products?x=1", "https://u:p@api.exchange.coinbase.com/products"])
    assert.throws(() => assertAllowedUrl(bad), /url-not-allowlisted/u, bad);
  assert.doesNotThrow(() => assertAllowedUrl("https://api.exchange.coinbase.com/products/volume-summary"));
  for (const b of ["USDT", "USDC", "DAI", "PYUSD", "USDP", "GUSD", "TUSD", "BUSD", "EURC", "EUR", "GBP", "PAX", "FDUSD", "USDS", "USDE", "RLUSD", "USD1", "USDG", "GYEN", "ZUSD", "MIM", "FRAX", "LUSD", "CRVUSD", "GHO", "UST", "AEUR", "XSGD", "AUD", "CAD", "CHF", "JPY"]) assert.ok(STABLECOIN_BLOCKLIST.includes(b), b);
});

test("discovery parsers fail closed: malformed products, volume summary and candle rows", () => {
  assert.throws(() => parseProducts("nope"), /corrupt-body/u);
  assert.throws(() => parseProducts("{}"), /not-an-array/u);
  assert.throws(() => parseProducts(JSON.stringify([{ id: "BTC-USD", base_currency: "ETH", quote_currency: "USD", status: "online" }])), /id/u);
  assert.throws(() => parseProducts(JSON.stringify([{ id: "BTC-USD", base_currency: "BTC", quote_currency: "USD", status: "online", trading_disabled: "no" }])), /trading_disabled/u);
  assert.throws(() => parseVolumeSummary(JSON.stringify([{ id: "BTC-USD", quote_currency: "USD", spot_volume_24hour: "-1" }])), /volume/u);
  const ok = [ASOF / 1000 - 86400, 9, 11, 10, 10.5, 5];
  assert.equal(parseDailyCandles(JSON.stringify([ok]), ASOF - 5 * DAY_MS, ASOF - DAY_MS).bars.length, 1);
  assert.equal(parseDailyCandles(JSON.stringify([ok, [ASOF / 1000, 9, 11, 10, 10.5, 5]]), ASOF - 5 * DAY_MS, ASOF - DAY_MS).droppedInProgress, 1);
  for (const bad of [[...ok, 1], [ASOF / 1000 - 86399, 9, 11, 10, 10.5, 5], [ASOF / 1000 - 86400, 12, 11, 10, 10.5, 5], [ASOF / 1000 - 86400, 9, 11, 10, 10.5, -1], [ASOF / 1000 - 86400, 0, 11, 10, 10.5, 5]]) assert.throws(() => parseDailyCandles(JSON.stringify([bad]), ASOF - 5 * DAY_MS, ASOF - DAY_MS), /candles:/u);
  assert.throws(() => parseDailyCandles(JSON.stringify([ok, [ok[0], 9, 11, 10, 10.6, 5]]), ASOF - 5 * DAY_MS, ASOF - DAY_MS), /conflicting-duplicate/u);
});

test("peg detector: a 30d range < 1.5% around $1.00 is PEGGED_STABLE_LIKE; a flat non-$1 coin or a volatile $1 coin is not", () => {
  assert.equal(isPeggedStableLike(bars(PEG.slice(-40), { wick: 0.0004 }), ASOF), true);
  assert.equal(isPeggedStableLike(bars(PEG.slice(-40), { wick: 0.02 }), ASOF), false, "wide intraday range is not a peg");
  assert.equal(isPeggedStableLike(bars(flat(40, 25)), ASOF), false);
  assert.equal(isPeggedStableLike(bars(Array.from({ length: 40 }, (_x, i) => 1 + (i % 2) * 0.05)), ASOF), false);
  assert.equal(isPeggedStableLike(bars(flat(10, 1)), ASOF), false, "too little history to call a peg");
});

/* ------------------------------ dip-rebound math, causality, classification ------------------------------ */

test("dip-rebound metrics: exact formulas on completed daily bars", () => {
  const b = bars(STAB);
  const m = computeMetrics(b, ASOF)!;
  const w30 = b.filter((x) => x.t >= ASOF - 30 * DAY_MS);
  const low = Math.min(...w30.map((x) => x.l));
  const high = Math.max(...w30.map((x) => x.h));
  const high90 = Math.max(...b.filter((x) => x.t >= ASOF - 90 * DAY_MS).map((x) => x.h));
  assert.equal(w30.length, 30);
  assert.equal(m.closeUsd, 60);
  assert.equal(m.low30d, low);
  assert.equal(m.high30d, high);
  assert.equal(m.high90d, high90);
  assert.equal(m.barsAvailable90d, 90);
  assert.ok(Math.abs(m.posIn30dRange - (60 - low) / (high - low)) < 1e-12);
  assert.ok(Math.abs(m.pctAbove30dLow - (60 - low) / low) < 1e-12);
  assert.ok(Math.abs(m.reboundRoom30d - (high - 60) / 60) < 1e-12);
  assert.ok(Math.abs(m.reboundRoom90d - (high90 - 60) / 60) < 1e-12);
  assert.ok(Math.abs(m.drawdownFrom90dHigh - (60 / high90 - 1)) < 1e-12);
  assert.ok(Math.abs(m.ret1d - (60 / 59 - 1)) < 1e-12 && Math.abs(m.ret3d - (60 / 58 - 1)) < 1e-12 && Math.abs(m.ret7d - (60 / 57.5 - 1)) < 1e-12);
  assert.ok(m.atr14Pct > 0 && Number.isFinite(m.medianDollarVol30d));
  assert.equal(m.medianDollarVol30d, 5_000_000);
});

test("causality: nothing after the as-of day can change a result; an in-progress or future bar is refused outright", () => {
  const full = bars(STAB);
  const k = 100;
  const asOfK = full[k - 1]!.t + DAY_MS;
  const truncated = computeMetrics(full.slice(0, k), asOfK)!;
  const withFuture = computeMetrics(full.slice(0, k), asOfK)!;
  assert.deepEqual(truncated, withFuture);
  assert.throws(() => computeMetrics(full.slice(0, k + 1), asOfK), /causality/u);
  assert.throws(() => computeMetrics([...full, { ...full.at(-1)!, t: ASOF }], ASOF), /causality/u);
  // changing only FUTURE bars leaves the earlier evaluation identical
  const mutated = full.map((x, i) => (i >= k ? { ...x, c: x.c * 5, h: x.h * 5 } : x));
  assert.deepEqual(computeMetrics(mutated.slice(0, k), asOfK), truncated);
});

test("classification: stabilizing vs falling knife vs collapse / rug guardrail; every required field, zones, stop and risk-reward", () => {
  const stab = evaluateDipRebound(pairOf("STAB-USD", bars(STAB)), ASOF, 50, MIN_VOL);
  assert.ok(stab.ok);
  const p = stab.ok ? stab.pick : undefined!;
  assert.equal(p.status, "STABILIZING_CANDIDATE");
  const knife = evaluateDipRebound(pairOf("KNIFE-USD", bars(KNIFE)), ASOF, 50, MIN_VOL);
  assert.ok(knife.ok && knife.pick.status === "WATCHLIST_FALLING_KNIFE");
  assert.deepEqual(evaluateDipRebound(pairOf("RUGX-USD", bars(RUG)), ASOF, 50, MIN_VOL), { ok: false, reason: "COLLAPSE_RUG_RISK" });
  // stabilization is not hidden by a mere green candle when the fresh low is a sharp red bar; a green last bar is stabilizing
  assert.deepEqual(Object.keys(p).sort(), ["atr14Pct", "barsAvailable90d", "closeUsd", "costBpsPerSide", "drawdownFrom90dHigh", "entryZoneUsd", "feeHurdleNote", "guardrailNotes", "high30d", "high90d", "invalidationStopUsd", "liveReady", "low30d", "medianDollarVol30d", "netReboundRoomTo30dHighPct", "netReboundRoomToMidPct", "pctAbove30dLow", "posIn30dRange", "productId", "proven", "reboundRoom30d", "reboundRoom90d", "ret1d", "ret3d", "ret7d", "rewardToMidNetPct", "riskRewardToMidNet", "riskToStopPct", "roundTripFeePct", "status", "targetZoneUsd", "volume24hUsd"].sort());
  assert.deepEqual([p.proven, p.liveReady, p.costBpsPerSide, p.roundTripFeePct], [false, false, 50, 0.01]);
  const m = computeMetrics(bars(STAB), ASOF)!;
  const mid = m.low30d + 0.5 * (m.high30d - m.low30d);
  assert.deepEqual(p.entryZoneUsd, { low: m.low30d, high: 60 });
  assert.equal(p.targetZoneUsd.midRetrace30d, Number(mid.toPrecision(10)));
  assert.equal(p.targetZoneUsd.priorHigh30d, Number(m.high30d.toPrecision(10)));
  assert.equal(p.targetZoneUsd.priorHigh90d, Number(m.high90d.toPrecision(10)));
  const buf = Math.min(0.08, Math.max(0.02, 0.5 * m.atr14Pct));
  assert.equal(p.invalidationStopUsd, Number((m.low30d * (1 - buf)).toPrecision(10)));
  const netMid = (mid - 60) / 60 - 0.01;
  assert.ok(Math.abs(p.netReboundRoomToMidPct - netMid) < 1e-6 && Math.abs(p.rewardToMidNetPct - netMid) < 1e-6);
  assert.ok(Math.abs(p.netReboundRoomTo30dHighPct - (m.reboundRoom30d - 0.01)) < 1e-6);
  assert.ok(Math.abs(p.riskToStopPct - (60 - p.invalidationStopUsd) / 60) < 1e-6);
  assert.ok(Math.abs(p.riskRewardToMidNet - netMid / p.riskToStopPct) < 1e-4);
  assert.ok(p.netReboundRoomToMidPct >= 0.03 && p.netReboundRoomTo30dHighPct >= 0.08);
  assert.match(p.feeHurdleNote, /1\.00%/u);
  assert.ok(p.guardrailNotes.length >= 4 && p.guardrailNotes.some((n) => /liquidity/u.test(n)) && p.guardrailNotes.some((n) => /stabiliz/u.test(n)));
  assert.equal(p.barsAvailable90d, 90);
});

test("filters: not near the 30d low, too little gap, thin dollar volume, short history; and the fee hurdle is enforced", () => {
  assert.deepEqual(evaluateDipRebound(pairOf("A-USD", bars(WAVE)), ASOF, 50, MIN_VOL), { ok: false, reason: "NOT_NEAR_30D_LOW" });
  assert.deepEqual(evaluateDipRebound(pairOf("B-USD", bars(STAB, { dollarVol: 100_000 })), ASOF, 50, MIN_VOL), { ok: false, reason: "THIN_DOLLAR_VOLUME" });
  assert.deepEqual(evaluateDipRebound(pairOf("C-USD", bars(STAB.slice(-14))), ASOF, 50, MIN_VOL), { ok: false, reason: "INSUFFICIENT_HISTORY" });
  // near the low but only ~8% below the prior 30d / 90d highs: no meaningful gap
  const tight = [...flat(90, 100), ...Array.from({ length: 20 }, (_x, k) => 100 - (7 * (k + 1)) / 20), ...flat(10, 93)];
  assert.deepEqual(evaluateDipRebound(pairOf("D-USD", bars(tight)), ASOF, 50, MIN_VOL), { ok: false, reason: "INSUFFICIENT_REBOUND_GAP" });
  // 90d gap is large (a 140 spike 60 days ago) but the 30d range is small: the 50% retrace cannot clear the 1% round trip + 3%
  const old = [...flat(55, 140), ...flat(65, 100).map((x, i) => x + (i % 2) * 4)];
  const mid = evaluateDipRebound(pairOf("E-USD", bars(old.map((x, i) => (i >= 118 ? 100 : x)))), ASOF, 50, MIN_VOL);
  assert.deepEqual(mid, { ok: false, reason: "FEE_HURDLE_MID_RETRACE" });
  // the SAME setup that clears the hurdle at 50 bps fails it at 200 bps per side
  const s = pairOf("STAB-USD", bars(STAB));
  assert.ok(evaluateDipRebound(s, ASOF, 50, MIN_VOL).ok);
  const narrow = [...flat(90, 100), ...Array.from({ length: 20 }, (_x, k) => 100 - (15 * (k + 1)) / 20), ...flat(10, 85)];
  const nb = bars(narrow);
  assert.ok(evaluateDipRebound(pairOf("N-USD", nb), ASOF, 50, MIN_VOL).ok, "clears the hurdle at 50 bps");
  assert.deepEqual(evaluateDipRebound(pairOf("N-USD", nb), ASOF, 500, MIN_VOL), { ok: false, reason: "FEE_HURDLE_MID_RETRACE" });
});

test("cost_bps < 50 is refused everywhere (and > 500); the round-trip fee is 2 x cost", () => {
  for (const bad of [49.99, 35, 0, -1, Number.NaN, "50"]) assert.throws(() => assertCostBps(bad as number), /cost-bps-below-50/u, String(bad));
  assert.throws(() => assertCostBps(501), /cost-bps-above-500/u);
  assert.throws(() => evaluateDipRebound(pairOf("S-USD", bars(STAB)), ASOF, 49, MIN_VOL), /cost-bps-below-50/u);
  assert.throws(() => scanDipRebound([pairOf("S-USD", bars(STAB))], ASOF, 40, MIN_VOL, 5), /cost-bps-below-50/u);
  const r = evaluateDipRebound(pairOf("S-USD", bars(STAB)), ASOF, 100, MIN_VOL);
  assert.ok(r.ok && r.pick.roundTripFeePct === 0.02 && r.pick.costBpsPerSide === 100);
});

test("ranking is deterministic: stabilizing before knife, higher net R:R x liquidity first, ties by productId; maxCandidates caps and is range-checked", () => {
  const pairs = [pairOf("ZZZ-USD", bars(STAB)), pairOf("AAA-USD", bars(STAB)), pairOf("MMM-USD", bars(STAB)), pairOf("KNF-USD", bars(KNIFE)), pairOf("RUG-USD", bars(RUG)), pairOf("FLT-USD", bars(WAVE))];
  const a = scanDipRebound(pairs, ASOF, 50, MIN_VOL, 15);
  const b = scanDipRebound([...pairs].reverse(), ASOF, 50, MIN_VOL, 15);
  assert.deepEqual(a, b, "input order does not matter");
  assert.deepEqual(a.candidates.map((p) => p.productId), ["AAA-USD", "MMM-USD", "ZZZ-USD"]);
  assert.deepEqual(a.fallingKnifeWatchlist.map((p) => p.productId), ["KNF-USD"]);
  assert.equal(a.screenedOutCounts.COLLAPSE_RUG_RISK, 1);
  assert.equal(a.screenedOutCounts.NOT_NEAR_30D_LOW, 1);
  assert.deepEqual(a.totals, { stabilizingCandidates: 3, fallingKnifeWatchlist: 1, evaluated: 6 });
  assert.deepEqual(scanDipRebound(pairs, ASOF, 50, MIN_VOL, 2).candidates.map((p) => p.productId), ["AAA-USD", "MMM-USD"]);
  assert.equal(scanDipRebound(pairs, ASOF, 50, MIN_VOL, 2).totals.stabilizingCandidates, 3);
  for (const bad of [0, 51, 1.5]) assert.throws(() => scanDipRebound(pairs, ASOF, 50, MIN_VOL, bad), /max-candidates-range/u);
});

/* ------------------------------ unified two-lane CLI ------------------------------ */

async function run(args: string[], fm = fakeMarket()): Promise<{ lines: string[]; fm: ReturnType<typeof fakeMarket> }> {
  const lines: string[] = [];
  await runScannerCli(args, { fetchImpl: fm.fetchImpl, sleep: fm.sleep, nowMs: NOW, repoRoot: REPO, log: (l) => lines.push(l), minIntervalMs: 0 });
  return { lines, fm };
}

test("CLI refusals happen before any network call: repo-inside --out-dir, cost < 50, delay != 1, volume floor, ranges, live flags", async () => {
  const fm = fakeMarket();
  const o = join(tmp(), "o");
  await assert.rejects(run(["run", "--out-dir", join(REPO, "scan-out")], fm), /inside-repo/u);
  await assert.rejects(run(["run", "--out-dir", REPO], fm), /inside-repo/u);
  await assert.rejects(run(["run", "--out-dir", o, "--cost-bps", "49"], fm), /cost-bps-below-50/u);
  await assert.rejects(run(["run", "--out-dir", o, "--cost-bps", "501"], fm), /cost-bps-above-500/u);
  await assert.rejects(run(["run", "--out-dir", o, "--execution-delay-bars", "0"], fm), /execution-delay-below-1/u);
  await assert.rejects(run(["run", "--out-dir", o, "--execution-delay-bars", "2"], fm), /pinned-to-1/u);
  await assert.rejects(run(["run", "--out-dir", o, "--min-volume-24h-usd", "249999"], fm), /below-250000/u);
  await assert.rejects(run(["run", "--out-dir", o, "--max-candidates", "0"], fm), /max-candidates-range/u);
  await assert.rejects(run(["run", "--out-dir", o, "--max-candidates", "51"], fm), /max-candidates-range/u);
  await assert.rejects(run(["run", "--out-dir", o, "--notional-usd", "99"], fm), /notional-usd-range/u);
  await assert.rejects(run(["run", "--out-dir", o, "--cost-bps", "1e2"], fm), /not-a-plain-decimal/u);
  for (const flag of ["--live", "--broker", "--api-key", "--place-orders", "--proven", "--live-ready", "--secret", "--promote"]) assert.throws(() => parseScannerArgs(["run", "--out-dir", "x", flag]), /live-or-promotion-flag/u, flag);
  assert.throws(() => parseScannerArgs(["run", "--bogus", "1"]), /unknown-flag/u);
  assert.throws(() => parseScannerArgs(["run", "--out-dir", "a", "--out-dir", "b"]), /duplicate-flag/u);
  assert.throws(() => parseScannerArgs(["sync"]), /usage/u);
  assert.equal(fm.urls.length, 0, "nothing was fetched");
  assert.ok(!existsSync(join(REPO, "scan-out")) && !existsSync(o));
});

test("CLI run: both lanes in one invocation, two 0600 files outside the repo, proven false / liveReady false, funnel, picks, 4-strategy arena, deterministic", async () => {
  const out = join(tmp(), "scan");
  const { lines, fm } = await run(["run", "--out-dir", out, "--max-candidates", "5"]);
  const files = readdirSync(out).sort();
  assert.deepEqual(files, ["scanner-report-20261203T000000Z.json", "scanner-report-20261203T000000Z.md"]);
  for (const f of files) assert.equal(statSync(join(out, f)).mode & 0o777, 0o600, f);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  const json = JSON.parse(readFileSync(join(out, files[0]!), "utf8")) as ScannerReport;
  const md = readFileSync(join(out, files[1]!), "utf8");
  assert.deepEqual([json.proven, json.liveReady, json.delistedCoverage, json.costBps, json.executionDelayBars, json.paperOnly, json.zeroLiveOrders], [false, false, "MISSING", 50, 1, true, true]);
  assert.match(json.exploratoryDisclaimer, /not proven/u);
  assert.equal(json.asOfDailyBarUtc, "2026-12-03T00:00:00Z");
  assert.equal(json.universeFunnel.scannedPairs, 4);
  assert.deepEqual(json.shortTermDipRebound.candidates.map((p) => p.productId), ["STAB-USD"]);
  assert.deepEqual(json.shortTermDipRebound.fallingKnifeWatchlist.map((p) => p.productId), ["KNIFE-USD"]);
  assert.ok(json.shortTermDipRebound.screenedOutCounts.COLLAPSE_RUG_RISK === 1 && json.shortTermDipRebound.screenedOutCounts.NOT_NEAR_30D_LOW === 1);
  assert.deepEqual(json.longTermSwingArena.roster.map((r) => r.candidateId), ["crypto_v2_def_seq308", "crypto_btc_trend_cash", "crypto_btc_core_def_alts", "crypto_dual_mom_majors"]);
  assert.ok(json.longTermSwingArena.roster.every((r) => r.proven === false && r.liveReady === false));
  assert.deepEqual([json.longTermSwingArena.engine.costBpsPerSide, json.longTermSwingArena.engine.executionDelayBars, json.longTermSwingArena.dryRun], [50, 1, true]);
  assert.doesNotThrow(() => assertScannerReport(json));
  assert.match(md, /^# PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  for (const h of ["### Universe discovery funnel", "## Lane 1: short-term dip-rebound", "### Stabilizing candidates (1 found, showing 1)", "### Falling-knife watchlist, WAIT_FOR_STABILIZATION (1 found", "## Lane 2: long-term patient hold / swing arena", "### Screened out"]) assert.ok(md.includes(h), h);
  assert.match(md, /\| STAB-USD \|/u);
  assert.match(md, /\| crypto_btc_trend_cash \|/u);
  assert.match(md, /proven: false, liveReady: false/u);
  assert.doesNotMatch(md, /proven: true|liveReady: true/u);
  assert.match(lines.join("\n"), /^PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  assert.match(lines.join("\n"), /scanned=4/u);
  // arena fetched the v2 hourly window ONCE (same hourly request count as one arena run), daily discovery used only daily URLs
  assert.ok(fm.urls.some((u) => u.includes("granularity=3600")) && fm.urls.some((u) => u.includes("granularity=86400")));
  assert.ok(fm.urls.every((u) => { try { assertAllowedUrl(u); return true; } catch { return /^https:\/\/api\.exchange\.coinbase\.com\/products\/[A-Z0-9]+-USD\/candles\?granularity=3600/u.test(u) && (assertPickerUrl(u), true); } }));
  const checked: string[] = [];
  assert.equal(await runScannerCli(["check", "--dir", out], { log: (l) => checked.push(l) }), 0);
  // deterministic
  const out2 = join(tmp(), "scan");
  await run(["run", "--out-dir", out2, "--max-candidates", "5"]);
  assert.equal(readFileSync(join(out2, files[0]!), "utf8"), readFileSync(join(out, files[0]!), "utf8"));
  assert.equal(readFileSync(join(out2, files[1]!), "utf8"), md);
  // tampering is rejected
  writeFileSync(join(out, files[0]!), readFileSync(join(out, files[0]!), "utf8").replace('"proven": false', '"proven": true'));
  await assert.rejects(runScannerCli(["check", "--dir", out], { log: () => undefined }), /report:stamps/u);
});

test("higher cost shrinks Lane 1 through the fee hurdle in the same run; the arena follows the same cost", async () => {
  const out = join(tmp(), "scan");
  await run(["run", "--out-dir", out, "--cost-bps", "500"]);
  const json = JSON.parse(readFileSync(join(out, "scanner-report-20261203T000000Z.json"), "utf8")) as ScannerReport;
  assert.equal(json.costBps, 500);
  assert.equal(json.longTermSwingArena.engine.costBpsPerSide, 500);
  for (const p of [...json.shortTermDipRebound.candidates, ...json.shortTermDipRebound.fallingKnifeWatchlist]) assert.ok(p.roundTripFeePct === 0.1 && p.netReboundRoomToMidPct >= 0.03);
});

/* ------------------------------ workflow static policy ------------------------------ */

const WF = readFileSync(new URL("../../.github/workflows/crypto-market-scanner.yml", import.meta.url), "utf8");

test("crypto-market-scanner.yml: dispatch-only, main-only, environment site, contents read, zero secrets, zero ${{ }} in run:", () => {
  assertDispatchOnly("crypto-market-scanner.yml", WF);
  const c = workflowCode(WF);
  assert.doesNotMatch(workflowTriggers(WF), /^ {2}(schedule|push|pull_request|pull_request_target|workflow_run|repository_dispatch):|^ +- cron:/mu);
  assert.doesNotMatch(c, /\bschedule:|\bcron:/u);
  assert.match(WF, /\npermissions:\n {2}contents: read\nconcurrency:\n {2}group: crypto-market-scanner\n {2}cancel-in-progress: false\n/u);
  assert.doesNotMatch(c, /: write\b/u);
  const jobs = workflowJobs(WF);
  assert.equal(jobs.length, 1);
  assert.match(jobs[0]!.text, /^ {4}environment: site$/mu);
  assert.match(jobs[0]!.text, /^ {4}if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/mu);
  assert.match(jobs[0]!.text, /^ {4}timeout-minutes: 30$/mu);
  assert.doesNotMatch(c, /secrets\./u);
  assert.doesNotMatch(c, /PEACESTOCKS_R2|MASSIVE|CLOUDFLARE|ALPACA|COINBASE_API|CB-ACCESS|api\.coinbase\.com|GITHUB_TOKEN|NET_RERUN/iu);
  assert.doesNotMatch(c, /git push|git commit|gh workflow run|gh issue|gh pr |wrangler|scanner\.yml|--live|--broker|--publish|restore-keys|actions\/cache@/u);
  let inRun = false;
  let indent = 0;
  for (const line of c.split("\n")) {
    const m = /^(\s*)(?:- )?run:\s*(.*)$/u.exec(line);
    if (m) {
      inRun = m[2] === "|";
      indent = m[1]!.length;
      assert.doesNotMatch(m[2]!, /\$\{\{/u, line);
      continue;
    }
    if (inRun) {
      if (line.trim() !== "" && line.length - line.trimStart().length <= indent) inRun = false;
      else assert.doesNotMatch(line, /\$\{\{/u, `expression in run body: ${line}`);
    }
  }
});

test("crypto-market-scanner.yml: inputs, floors, runner-temp output, step summary, 30-day artifact", () => {
  const on = workflowTriggers(WF);
  for (const [input, def] of [["min_volume_24h_usd", '"1000000"'], ["cost_bps", '"50"'], ["execution_delay_bars", '"1"'], ["max_candidates", '"15"'], ["notional_usd", '"10000"']] as const)
    assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}default: ${def}\\n`, "u"), input);
  const c = workflowCode(WF);
  assert.match(c, /if \[ "\$MIN_VOLUME_24H_USD" -lt 250000 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$COST_BPS" -lt 50 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$COST_BPS" -gt 500 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$DELAY_BARS" -ne 1 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$MAX_CANDIDATES" -lt 1 \] \|\| \[ "\$MAX_CANDIDATES" -gt 50 \]; then .*exit 1; fi/u);
  assert.match(c, /if \[ "\$NOTIONAL_USD" -lt 100 \] \|\| \[ "\$NOTIONAL_USD" -gt 10000000 \]; then .*exit 1; fi/u);
  assert.ok(c.indexOf("Validate inputs") < c.indexOf("actions/checkout@v4"));
  assert.match(c, /cli\.ts run \\\n {12}--out-dir "\$RUNNER_TEMP\/crypto-market-scanner" \\/u);
  for (const f of ["--min-volume-24h-usd \"$MIN_VOLUME_24H_USD\"", "--cost-bps \"$COST_BPS\"", "--execution-delay-bars \"$DELAY_BARS\"", "--max-candidates \"$MAX_CANDIDATES\"", "--notional-usd \"$NOTIONAL_USD\""]) assert.ok(c.includes(f), f);
  assert.match(c, /cat "\$RUNNER_TEMP"\/crypto-market-scanner\/scanner-report-\*\.md >> "\$GITHUB_STEP_SUMMARY"/u);
  assert.match(c, /\n {8}if: \$\{\{ success\(\) \}\}\n {8}uses: actions\/upload-artifact@v4\n/u);
  assert.match(c, /name: crypto-market-scanner\n {10}path: \$\{\{ runner\.temp \}\}\/crypto-market-scanner\/\n {10}if-no-files-found: error\n {10}retention-days: 30/u);
  assert.ok(c.indexOf("cli.ts check --dir") < c.indexOf("GITHUB_STEP_SUMMARY"));
  const sched = readFileSync(new URL("../workflow-schedule-policy.test.ts", import.meta.url), "utf8");
  assert.match(sched, /"crypto-market-scanner\.yml"/u);
});

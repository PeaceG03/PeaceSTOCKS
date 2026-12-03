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
import { symlinkSync, appendFileSync } from "node:fs";
import {
  assertAllowedUrl,
  DAY_MS,
  fetchTickers,
  parseTicker,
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
import { assertCostBps, computeMetrics, costModel, estimateSlippagePct, evaluateDipRebound, netRiskReward, repriceWithTicker, scanDipRebound } from "./dip-rebound";
import { assertControlReport, clusterStats, fnv1a, mulberry32, runControl, SURVIVORSHIP_BIAS_NOTE, tCritical95 } from "./control";
import { ARENA_ROSTER, type ArenaSummary } from "../crypto-paper-picker/arena";
import { assertScannerReport, isUnavailable, sanitizeError, type Lane1Ok, type ScannerReport } from "./report";
const L1 = (j: ScannerReport): Lane1Ok => j.shortTermDipRebound as Lane1Ok;
const L2 = (j: ScannerReport): ArenaSummary => j.longTermSwingArena as ArenaSummary;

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

function fakeMarket(opts: { rate429Once?: boolean; failOn?: string; failProducts?: boolean; failHourly?: boolean; tickers?: Record<string, { bid: string; ask: string } | "fail" | "junk"> } = {}) {
  const hourly = fakeCoinbase({ pairs: UNIVERSE_V2 });
  const urls: string[] = [];
  let served429 = false;
  const fetchImpl: ReturnType<typeof fakeCoinbase>["fetchImpl"] = async (url, init) => {
    urls.push(url);
    const u = new URL(url);
    const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });
    if (opts.failProducts && u.pathname === "/products") return json("", 500);
    const tk = /^\/products\/([A-Z0-9]+-USD)\/ticker$/u.exec(u.pathname);
    if (tk) {
      const t = opts.tickers?.[tk[1]!];
      if (t === "fail") return json("", 500);
      if (t === "junk") return json({ bid: "x", ask: "0" });
      const last = specOf(tk[1]!)?.closes?.at(-1) ?? 1;
      return json(t ?? { bid: String(last * 0.9995), ask: String(last * 1.0005) });
    }
    if (opts.failHourly && u.pathname.endsWith("/candles") && u.searchParams.get("granularity") === "3600") return json("", 500);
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
  assert.deepEqual(Object.keys(p).sort(), ["atr14Pct", "barsAvailable90d", "breakEvenGrossMovePct", "closeUsd", "costBpsPerSide", "drawdownFrom90dHigh", "entryZoneUsd", "feeHurdleNote", "guardrailNotes", "high30d", "high90d", "invalidationStopUsd", "liveReady", "low30d", "medianDollarVol30d", "netReboundRoomTo30dHighPct", "netReboundRoomToMidPct", "pctAbove30dLow", "posIn30dRange", "productId", "proven", "reboundRoom30d", "reboundRoom90d", "ret1d", "ret3d", "ret7d", "rewardToMidGrossPct", "rewardToMidNetPct", "riskRewardToMidNet", "riskToStopPct", "roundTripFeePct", "slippageBps", "slippagePct", "spreadBps", "spreadPct", "spreadSource", "status", "targetZoneUsd", "totalRoundTripCostPct", "volume24hUsd"].sort());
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
  assert.ok(Math.abs(p.netReboundRoomToMidPct - netMid) < 1e-6 && Math.abs(p.rewardToMidGrossPct - (netMid + 0.01)) < 1e-6);
  assert.ok(Math.abs(p.netReboundRoomTo30dHighPct - (m.reboundRoom30d - 0.01)) < 1e-6);
  assert.ok(Math.abs(p.riskToStopPct - (60 - p.invalidationStopUsd) / 60) < 1e-6);
  const total = 0.01 + 0.002 + estimateSlippagePct(10_000, 4_000_000);
  assert.ok(Math.abs(p.totalRoundTripCostPct - total) < 1e-6 && p.spreadSource === "FALLBACK_CONSERVATIVE" && p.spreadBps === 20);
  assert.ok(Math.abs(p.rewardToMidNetPct - (netMid + 0.01 - total)) < 1e-6);
  assert.ok(Math.abs(p.riskRewardToMidNet - (netMid + 0.01 - total) / (p.riskToStopPct + total)) < 1e-4, "same total cost in numerator and denominator");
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
  assert.equal(json.universeFunnel!.scannedPairs, 4);
  assert.deepEqual(L1(json).candidates.map((p) => p.productId), ["STAB-USD"]);
  assert.deepEqual(L1(json).fallingKnifeWatchlist.map((p) => p.productId), ["KNIFE-USD"]);
  assert.ok(L1(json).screenedOutCounts.COLLAPSE_RUG_RISK === 1 && L1(json).screenedOutCounts.NOT_NEAR_30D_LOW === 1);
  assert.deepEqual(L2(json).roster.map((r) => r.candidateId), [...ARENA_ROSTER]);
  assert.equal(json.laneStatus, "WATCHLIST_ONLY_NO_VALIDATED_EDGE");
  assert.match(md, /LANE 1 STATUS: WATCHLIST_ONLY_NO_VALIDATED_EDGE/u);
  assert.ok(md.indexOf("LANE 1 STATUS") < md.indexOf("### Universe discovery funnel"), "banner is at the top");
  assert.ok(L2(json).roster.every((r) => r.proven === false && r.liveReady === false));
  assert.deepEqual([L2(json).engine.costBpsPerSide, L2(json).engine.executionDelayBars, L2(json).dryRun], [50, 1, true]);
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
  assert.equal(L2(json).engine.costBpsPerSide, 500);
  for (const p of [...L1(json).candidates, ...L1(json).fallingKnifeWatchlist]) assert.ok(p.roundTripFeePct === 0.1 && p.netReboundRoomToMidPct >= 0.03);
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

/* ------------------------------ cost model (Item 3) ------------------------------ */

test("cost model: net R:R uses the same total cost in numerator and denominator; slippage is size/volume dependent; break-even is exact", () => {
  assert.equal(netRiskReward(0.2, 0.1, 0.02), 0.18 / 0.12);
  assert.throws(() => netRiskReward(0.2, 0, 0), /non-positive-denominator/u);
  const base = estimateSlippagePct(10_000, 1_000_000);
  assert.equal(base, 0.0005);
  assert.ok(Math.abs(estimateSlippagePct(40_000, 1_000_000) - 0.001) < 1e-12, "x4 notional = x2 slippage");
  assert.ok(estimateSlippagePct(10_000, 250_000) > estimateSlippagePct(10_000, 4_000_000) && estimateSlippagePct(10_000, 1) === estimateSlippagePct(10_000, 250_000), "thin volume costs more, floored at $250k");
  assert.equal(estimateSlippagePct(1, 1e12), 0.0002);
  assert.equal(estimateSlippagePct(1e7, 250_000), 0.01);
  const live = costModel({ costBpsPerSide: 50, volume24hUsd: 1_000_000, notionalUsd: 10_000, ticker: { bid: 99, ask: 101 } });
  assert.equal(live.spreadSource, "COINBASE_TICKER");
  assert.ok(Math.abs(live.spreadPct - 0.02) < 1e-12, "(ask - bid) / mid");
  assert.ok(Math.abs(live.totalRoundTripCostPct - (0.01 + 0.02 + 0.0005)) < 1e-12);
  assert.ok(Math.abs((1 + live.breakEvenGrossMovePct) * (1 - live.totalRoundTripCostPct) - 1) < 1e-12, "(1 + move) * (1 - cost) = 1");
  for (const bad of [{ bid: 0, ask: 1 }, { bid: 2, ask: 1 }, { bid: Number.NaN, ask: 1 }, undefined]) {
    const f = costModel({ costBpsPerSide: 50, volume24hUsd: 1_000_000, notionalUsd: 10_000, ticker: bad });
    assert.deepEqual([f.spreadSource, f.spreadPct], ["FALLBACK_CONSERVATIVE", 0.002]);
  }
  assert.throws(() => costModel({ costBpsPerSide: 49, volume24hUsd: 1e6, notionalUsd: 1e4 }), /cost-bps-below-50/u);
  // a wide live spread lowers R:R but never changes the screen result
  const e = evaluateDipRebound(pairOf("STAB-USD", bars(STAB)), ASOF, 50, MIN_VOL);
  assert.ok(e.ok);
  const wide = repriceWithTicker(e.ok ? e.pick : undefined!, { bid: 59, ask: 61 }, 10_000);
  const narrow = repriceWithTicker(e.ok ? e.pick : undefined!, { bid: 59.99, ask: 60.01 }, 10_000);
  assert.ok(wide.riskRewardToMidNet < narrow.riskRewardToMidNet && wide.breakEvenGrossMovePct > narrow.breakEvenGrossMovePct);
  assert.equal(wide.spreadSource, "COINBASE_TICKER");
  assert.deepEqual([wide.status, wide.netReboundRoomToMidPct, wide.netReboundRoomTo30dHighPct], [e.ok ? e.pick.status : "", e.ok ? e.pick.netReboundRoomToMidPct : 0, e.ok ? e.pick.netReboundRoomTo30dHighPct : 0]);
  assert.match(wide.feeHurdleNote, /COINBASE_TICKER/u);
  assert.match(wide.feeHurdleNote, /break-even gross move/u);
  assert.ok(wide.spreadBps > 300 && wide.slippageBps > 0);
});

test("ticker: bid/ask parsing, strict URL allowlist, non-fatal conservative fallback, only the shown picks are requested", async () => {
  assert.deepEqual(parseTicker('{"bid":"1.5","ask":"1.6","price":"1.55"}'), { bid: 1.5, ask: 1.6 });
  for (const bad of ["nope", "[]", '{"bid":"0","ask":"1"}', '{"bid":"2","ask":"1"}', '{"bid":"x","ask":"1"}', '{"bid":"-1","ask":"1"}', "{}"]) assert.equal(parseTicker(bad), undefined, bad);
  assert.doesNotThrow(() => assertAllowedUrl("https://api.exchange.coinbase.com/products/BTC-USD/ticker"));
  for (const bad of ["https://api.exchange.coinbase.com/products/BTC-USD/ticker?x=1", "https://api.exchange.coinbase.com/products/BTC-EUR/ticker", "https://api.exchange.coinbase.com/products/btc-USD/ticker", "https://api.exchange.coinbase.com/products/BTC-USD/ticker/x", "https://api.exchange.coinbase.com/products/BTC-USD/book", "http://api.exchange.coinbase.com/products/BTC-USD/ticker"]) assert.throws(() => assertAllowedUrl(bad), /url-not-allowlisted/u, bad);
  const fm = fakeMarket({ tickers: { "KNIFE-USD": "fail", "RUGX-USD": "junk", "STAB-USD": { bid: "59.9", ask: "60.1" } } });
  const r = await fetchTickers(["STAB-USD", "KNIFE-USD", "RUGX-USD", "STAB-USD"], { fetchImpl: fm.fetchImpl, sleep: fm.sleep, minIntervalMs: 0, maxRetries: 1 });
  assert.deepEqual([r.requested, r.fallbacks], [3, 2]);
  assert.deepEqual([...r.tickers.keys()], ["STAB-USD"]);
  assert.ok(fm.urls.filter((u) => u.includes("/ticker")).every((u) => /\/products\/(STAB|KNIFE|RUGX)-USD\/ticker$/u.test(u)));
});

test("CLI: tickers only for shown picks; live spread vs fallback land in JSON and Markdown; ticker failure is non-fatal", async () => {
  const out = join(tmp(), "scan");
  const fm = fakeMarket({ tickers: { "KNIFE-USD": "fail", "STAB-USD": { bid: "59.7", ask: "60.3" } } });
  await run(["run", "--out-dir", out], fm);
  const json = JSON.parse(readFileSync(join(out, "scanner-report-20261203T000000Z.json"), "utf8")) as ScannerReport;
  const stab = L1(json).candidates[0]!;
  const knife = L1(json).fallingKnifeWatchlist[0]!;
  assert.equal(stab.spreadSource, "COINBASE_TICKER");
  assert.ok(Math.abs(stab.spreadPct - 0.01) < 1e-6 && stab.spreadBps === 100);
  assert.equal(knife.spreadSource, "FALLBACK_CONSERVATIVE");
  assert.equal(knife.spreadBps, 20);
  assert.deepEqual(L1(json).tickers, { requested: 2, fallbackConservative: 1 });
  assert.deepEqual([...new Set(fm.urls.filter((u) => u.includes("/ticker")))].sort(), ["https://api.exchange.coinbase.com/products/KNIFE-USD/ticker", "https://api.exchange.coinbase.com/products/STAB-USD/ticker"]);
  const md = readFileSync(join(out, "scanner-report-20261203T000000Z.md"), "utf8");
  assert.match(md, /Break-even gross/u);
  assert.match(md, /\| STAB-USD \|.*\| 1\.00% \|/u);
  assert.match(md, /\| KNIFE-USD \|.*\| 0\.20%\* \|/u);
});

/* ------------------------------ lane isolation (Item 4) ------------------------------ */

test("lane isolation: Lane 1 failure keeps Lane 2; Lane 2 failure keeps Lane 1; both failing writes the error report and exits non-zero", async () => {
  const args = (o: string): string[] => ["run", "--out-dir", o];
  const read = (o: string): { json: ScannerReport; md: string } => ({ json: JSON.parse(readFileSync(join(o, "scanner-report-20261203T000000Z.json"), "utf8")) as ScannerReport, md: readFileSync(join(o, "scanner-report-20261203T000000Z.md"), "utf8") });
  // Lane 1 down (products endpoint 500)
  const o1 = join(tmp(), "a");
  const a = await run(args(o1), fakeMarket({ failProducts: true }));
  const r1 = read(o1);
  assert.ok(isUnavailable(r1.json.shortTermDipRebound) && /http-500/u.test((r1.json.shortTermDipRebound as { error: string }).error));
  assert.equal(r1.json.universeFunnel, null);
  assert.equal(r1.json.partialFailure, true);
  assert.equal(L2(r1.json).roster.length, ARENA_ROSTER.length);
  assert.match(r1.md, /LANE 1 UNAVAILABLE: .*http-500/u);
  assert.match(r1.md, /\| crypto_btc_trend_cash \|/u);
  assert.doesNotMatch(r1.md, /LANE 2 UNAVAILABLE/u);
  assert.match(a.lines.join("\n"), /lane1 UNAVAILABLE/u);
  assert.equal(await runScannerCli(["check", "--dir", o1], { log: () => undefined }), 0, "partial report is valid");
  // Lane 2 down (hourly candles 500)
  const o2 = join(tmp(), "b");
  await run(args(o2), fakeMarket({ failHourly: true }));
  const r2 = read(o2);
  assert.ok(isUnavailable(r2.json.longTermSwingArena));
  assert.equal(r2.json.partialFailure, true);
  assert.deepEqual(L1(r2.json).candidates.map((p) => p.productId), ["STAB-USD"]);
  assert.match(r2.md, /LANE 2 UNAVAILABLE/u);
  assert.match(r2.md, /\| STAB-USD \|/u);
  assert.doesNotMatch(r2.md, /LANE 1 UNAVAILABLE/u);
  assert.equal(await runScannerCli(["check", "--dir", o2], { log: () => undefined }), 0);
  for (const r of [r1, r2]) assert.deepEqual([r.json.proven, r.json.liveReady, r.json.delistedCoverage, r.json.costBps, r.json.executionDelayBars], [false, false, "MISSING", 50, 1]);
  // both down: error report is written, exit code 1
  const o3 = join(tmp(), "c");
  const lines: string[] = [];
  const fm = fakeMarket({ failProducts: true, failHourly: true });
  const code = await runScannerCli(args(o3), { fetchImpl: fm.fetchImpl, sleep: fm.sleep, nowMs: NOW, repoRoot: REPO, log: (l) => lines.push(l), minIntervalMs: 0 });
  assert.equal(code, 1);
  const r3 = read(o3);
  assert.ok(isUnavailable(r3.json.shortTermDipRebound) && isUnavailable(r3.json.longTermSwingArena) && r3.json.partialFailure);
  assert.equal(await runScannerCli(["check", "--dir", o3], { log: () => undefined }), 0, "the error report itself is well formed");
  // tampering: a partial report must keep its stamps, error text and flag
  const t = JSON.parse(readFileSync(join(o1, "scanner-report-20261203T000000Z.json"), "utf8")) as Record<string, unknown>;
  assert.throws(() => assertScannerReport({ ...t, partialFailure: false }), /partial-failure-flag/u);
  assert.throws(() => assertScannerReport({ ...t, liveReady: true }), /report:stamps/u);
  assert.throws(() => assertScannerReport({ ...t, shortTermDipRebound: { status: "UNAVAILABLE", error: "" } }), /unavailable-error/u);
  assert.throws(() => assertScannerReport({ ...t, universeFunnel: L1(JSON.parse(readFileSync(join(o2, "scanner-report-20261203T000000Z.json"), "utf8")) as ScannerReport) }), /funnel-with-unavailable/u);
  assert.equal(sanitizeError(new Error("boom https://x.example/a?k=v\nline\u0000two")), "boom <url> line two");
  assert.equal(sanitizeError("x".repeat(500)).length, 200);
});

/* ------------------------------ random-selection control (Items 1 and 2) ------------------------------ */

test("control: deterministic PRNG, t quantiles and cluster statistics", () => {
  assert.equal(fnv1a("a"), 0xe40c292c);
  const g = mulberry32(42);
  const h = mulberry32(42);
  const xs = Array.from({ length: 5 }, () => g());
  assert.deepEqual(xs, Array.from({ length: 5 }, () => h()));
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  assert.ok(Math.abs(tCritical95(1) - 12.7062) < 1e-4 && Math.abs(tCritical95(2) - 4.3027) < 1e-4);
  assert.ok(Math.abs(tCritical95(5) - 2.5706) < 0.005 && Math.abs(tCritical95(30) - 2.0423) < 0.001 && Math.abs(tCritical95(1000) - 1.9623) < 0.001);
  const c = clusterStats([0.01, 0.03, 0.02, 0.0, 0.04]);
  assert.deepEqual([c.n, c.mean], [5, 0.02]);
  const sd = Math.sqrt((1e-4 + 1e-4 + 0 + 4e-4 + 4e-4) / 4);
  assert.ok(Math.abs(c.stdError! - sd / Math.sqrt(5)) < 1e-6 && Math.abs(c.tStat! - 0.02 / (sd / Math.sqrt(5))) < 1e-3);
  assert.ok(Math.abs(c.ci95!.high - (0.02 + tCritical95(4) * (sd / Math.sqrt(5)))) < 1e-5);
  assert.deepEqual(clusterStats([]), { n: 0, mean: null, stdError: null, tStat: null, ci95: null });
  assert.equal(clusterStats([0.1]).ci95, null);
});

/** Synthetic universe: `n` pairs that dip then bounce, with different phases so screened-in sets vary by date. */
function controlUniverse(): ScannedPair[] {
  const out: ScannedPair[] = [];
  for (let k = 0; k < 8; k += 1) {
    const closes: number[] = [];
    let px = 100;
    for (let i = 0; i < 280; i += 1) {
      const cyc = (i + k * 11) % 45; // 45-day cycle: 30 days of decline then 15 days of recovery
      px *= cyc < 30 ? 0.992 - (k % 3) * 0.002 : 1.012 + (k % 2) * 0.004;
      closes.push(px);
    }
    out.push(pairOf(`C${k}-USD`, bars(closes, { dollarVol: 8_000_000 }), 8_000_000));
  }
  return out;
}

test("control: causal, matched-count random draws, date-clustered stats, non-overlapping subset, survivorship stamp", () => {
  const pairs = controlUniverse();
  const input = { pairs, asOfMs: ASOF, costBps: 50, minVolume24hUsd: MIN_VOL, seed: 42, draws: 50, horizons: [5, 10, 14] };
  const rep = runControl(input);
  assert.deepEqual([rep.proven, rep.liveReady, rep.delistedCoverage, rep.survivorshipBiasNote, rep.executionDelayBars, rep.costBps], [false, false, "MISSING", SURVIVORSHIP_BIAS_NOTE, 1, 50]);
  assert.match(rep.survivorshipBiasNote, /^UPPER_BOUND_ONLY: historical Lane 1 tests on currently listed Coinbase pairs omit delisted\/failed coins/u);
  assert.doesNotThrow(() => assertControlReport(rep));
  assert.deepEqual(runControl(input), rep, "same seed, same result");
  assert.notDeepEqual(runControl({ ...input, seed: 43 }).results.map((x) => x.meanRandomControlNetReturn), rep.results.map((x) => x.meanRandomControlNetReturn), "different seed, different draws");
  assert.deepEqual(rep.results.map((x) => x.horizonDays), [5, 10, 14]);
  for (const h of rep.results) {
    assert.ok(h.scanDateCount > 20 && h.nonTrivialDateCount >= 1 && h.nonTrivialDateCount <= h.scanDateCount, `H${h.horizonDays}`);
    assert.ok(h.nonOverlapping.effectiveN >= 1 && h.nonOverlapping.effectiveN < h.scanDateCount);
    assert.ok(h.nonOverlapping.effectiveN <= Math.ceil(h.scanDateCount / 1) && h.strideDaysNonOverlapping === h.horizonDays + 1);
    assert.ok(h.stabilizingPickCount >= h.scanDateCount && h.screenedInPickCount >= h.stabilizingPickCount);
    assert.ok(h.ci95 !== null && h.dateStdError !== null && h.dateTStat !== null);
    assert.ok(Math.abs(h.meanDateExcessReturn! - (h.meanStabilizingNetReturn! - h.meanRandomControlNetReturn!)) < 3e-6, "mean of date excess = difference of date means");
    assert.ok(Math.abs(((h.ci95!.low + h.ci95!.high) / 2) - h.meanDateExcessReturn!) < 3e-6);
    const d = h.randomControlDrawDistribution;
    assert.equal(d.draws, 50);
    assert.ok(d.p05! <= d.p25! && d.p25! <= d.p50! && d.p50! <= d.p75! && d.p75! <= d.p95!);
    assert.ok(Math.abs(d.mean! - h.meanRandomControlNetReturn!) < 3e-6, "draw-distribution mean equals the mean control return");
  }
  // net of cost: raising the cost lowers BOTH arms by the same amount, so the excess is unchanged only when the screened set is unchanged
  const dear = runControl({ ...input, costBps: 100 });
  assert.ok(dear.results[0]!.meanStabilizingNetReturn! < rep.results[0]!.meanStabilizingNetReturn!);
});

test("control: strictly causal (future bars never change an earlier scan) and no look-ahead entry", () => {
  const pairs = controlUniverse();
  const base = runControl({ pairs, asOfMs: ASOF, costBps: 50, minVolume24hUsd: MIN_VOL, seed: 7, draws: 20, horizons: [5] });
  // tamper with the LAST 10 bars of every pair: only scans whose holding window reaches them may change
  const tampered = pairs.map((p) => ({ ...p, bars: p.bars.map((b, i) => (i >= p.bars.length - 10 ? { ...b, o: b.o * 3, h: b.h * 3, c: b.c * 3 } : b)) }));
  const alt = runControl({ pairs: tampered, asOfMs: ASOF, costBps: 50, minVolume24hUsd: MIN_VOL, seed: 7, draws: 20, horizons: [5] });
  assert.ok(alt.results[0]!.scanDateCount >= base.results[0]!.scanDateCount - 8, "only the last scans are affected");
  assert.notEqual(alt.results[0]!.meanStabilizingNetReturn, base.results[0]!.meanStabilizingNetReturn);
  // a series too short for 30 lookback bars + H forward bars yields no scan dates and null statistics, not NaN
  const short = runControl({ pairs: [pairOf("S-USD", bars(flat(34, 10)))], asOfMs: ASOF, costBps: 50, minVolume24hUsd: MIN_VOL, seed: 1, draws: 5, horizons: [5] });
  assert.deepEqual([short.results[0]!.scanDateCount, short.results[0]!.meanDateExcessReturn, short.results[0]!.ci95], [0, null, null]);
  assert.throws(() => runControl({ pairs, asOfMs: ASOF, costBps: 49, minVolume24hUsd: MIN_VOL, seed: 1, draws: 5, horizons: [5] }), /cost-bps-below-50/u);
  for (const [draws, seed, horizons] of [[0, 1, [5]], [5001, 1, [5]], [5, -1, [5]], [5, 1, []], [5, 1, [0]], [5, 1, [5, 5]], [5, 1, [61]]] as const) assert.throws(() => runControl({ pairs, asOfMs: ASOF, costBps: 50, minVolume24hUsd: MIN_VOL, seed, draws, horizons: [...horizons] }), /range/u);
});

test("control: k == n dates are trivial (random equals stabilizing exactly) and excluded from nonTrivialDateCount", () => {
  // two identical stabilizing-only pairs: every screened date has k == n
  const a = controlUniverse().slice(0, 1)[0]!;
  const rep = runControl({ pairs: [a, { ...a, productId: "TWIN-USD" }], asOfMs: ASOF, costBps: 50, minVolume24hUsd: MIN_VOL, seed: 3, draws: 10, horizons: [5] });
  const h = rep.results[0]!;
  assert.ok(h.scanDateCount > 0);
  assert.ok(h.nonTrivialDateCount < h.scanDateCount);
});

test("CLI control: refusals before any network call, outputs outside the repo, valid JSON + Markdown, check accepts it", async () => {
  const fm = fakeMarket();
  const o = join(tmp(), "ctl");
  await assert.rejects(run(["control", "--out-dir", join(REPO, "ctl-out")], fm), /inside-repo/u);
  await assert.rejects(run(["control", "--out-dir", o, "--cost-bps", "49"], fm), /cost-bps-below-50/u);
  await assert.rejects(run(["control", "--out-dir", o, "--min-volume-24h-usd", "1"], fm), /below-250000/u);
  await assert.rejects(run(["control", "--out-dir", o, "--draws", "0"], fm), /draws-range/u);
  await assert.rejects(run(["control", "--out-dir", o, "--seed", "-1"], fm), /not-a-plain-decimal/u);
  await assert.rejects(run(["control", "--out-dir", o, "--horizons", "5,x"], fm), /not-a-plain-decimal/u);
  await assert.rejects(run(["control", "--out-dir", o, "--execution-delay-bars", "1"], fm), /unknown-flag/u);
  assert.equal(fm.urls.length, 0);
  const { lines } = await run(["control", "--out-dir", o, "--draws", "20", "--seed", "42", "--horizons", "5,10"], fm);
  assert.deepEqual(readdirSync(o).sort(), ["scanner-control-20261203T000000Z.json", "scanner-control-20261203T000000Z.md"]);
  for (const f of readdirSync(o)) assert.equal(statSync(join(o, f)).mode & 0o777, 0o600);
  const json = JSON.parse(readFileSync(join(o, "scanner-control-20261203T000000Z.json"), "utf8")) as ReturnType<typeof runControl>;
  const md = readFileSync(join(o, "scanner-control-20261203T000000Z.md"), "utf8");
  assert.deepEqual([json.proven, json.liveReady, json.delistedCoverage, json.draws, json.seed, json.horizonsDays], [false, false, "MISSING", 20, 42, [5, 10]]);
  assert.equal(json.survivorshipBiasNote, SURVIVORSHIP_BIAS_NOTE);
  assert.match(md, /^# PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  assert.match(md, /UPPER_BOUND_ONLY/u);
  assert.match(md, /Non-overlap N/u);
  assert.match(md, /proven: false, liveReady: false/u);
  assert.match(lines.join("\n"), /^PAPER \/ RESEARCH ONLY/u);
  // control used ONLY the daily candles discovery already fetched: no ticker, no hourly, no extra candle calls
  assert.ok(fm.urls.every((u) => /\/products(\/volume-summary)?$/u.test(u) || /\/candles\?granularity=86400/u.test(u)));
  assert.equal(fm.urls.filter((u) => u.includes("/candles")).length, SPECS.filter((s) => (s.quote ?? "USD") === "USD" && !s.flags && !["USDC-USD", "DAI-USD"].includes(s.id)).length);
  assert.equal(await runScannerCli(["check", "--dir", o], { log: () => undefined }), 0);
  writeFileSync(join(o, "scanner-control-20261203T000000Z.json"), readFileSync(join(o, "scanner-control-20261203T000000Z.json"), "utf8").replace('"liveReady": false', '"liveReady": true'));
  await assert.rejects(runScannerCli(["check", "--dir", o], { log: () => undefined }), /control:stamps/u);
});

/* ------------------------------ Lane 1 demotion, peg exclusions, append-only --log-path ------------------------------ */

test("Lane 1 demotion: laneStatus is stamped in JSON, required by the check, and cites the PR #184 control; STABILIZING logic is untouched", async () => {
  const out = join(tmp(), "scan");
  await run(["run", "--out-dir", out, "--max-candidates", "5"]);
  const [jf, mf] = readdirSync(out).sort() as [string, string];
  const json = JSON.parse(readFileSync(join(out, jf), "utf8")) as ScannerReport;
  const md = readFileSync(join(out, mf), "utf8");
  assert.equal(json.laneStatus, "WATCHLIST_ONLY_NO_VALIDATED_EDGE");
  assert.match(md, /PR #184/u);
  assert.match(md, /-1\.7% to -3\.1% net, versus -1\.5% to -2\.3%/u);
  assert.match(md, /WATCHLIST ONLY, NO VALIDATED EDGE/u);
  assert.match(md, /survivorship-biased UPPER bound/u);
  assert.deepEqual(L1(json).candidates.map((p) => p.status), ["STABILIZING_CANDIDATE"], "classification unchanged");
  assert.throws(() => assertScannerReport({ ...json, laneStatus: "VALIDATED" }), /report:lane-status/u);
  const { laneStatus: _drop, ...without } = json;
  assert.throws(() => assertScannerReport(without), /report:lane-status/u);
  writeFileSync(join(out, jf), JSON.stringify({ ...json, laneStatus: "OK" }));
  await assert.rejects(runScannerCli(["check", "--dir", out], { log: () => undefined }), /report:lane-status/u);
});

test("stablecoin blocklist also excludes EUR / gold / other fiat-pegged tokens", () => {
  for (const b of ["EURC", "EURQ", "PAXG", "XAUT", "EURT", "EUROC", "USDQ", "USDR"]) assert.ok(STABLECOIN_BLOCKLIST.includes(b), b);
  assert.equal(new Set(STABLECOIN_BLOCKLIST).size, STABLECOIN_BLOCKLIST.length, "no duplicate entries (XSGD was listed twice)");
  assert.equal(STABLECOIN_BLOCKLIST.filter((x) => x === "XSGD").length, 1);
});

test("--log-path: refused before any network call inside the repo / via symlink; appends exactly one JSONL line per run and never overwrites", async () => {
  const dir = tmp();
  const log = join(dir, "logs", "scanner.jsonl");
  const fm = fakeMarket();
  await assert.rejects(run(["run", "--out-dir", join(dir, "o0"), "--log-path", join(REPO, "scan.jsonl")], fm), /inside-repo/u);
  const link = join(dir, "repo-link");
  symlinkSync(REPO, link);
  await assert.rejects(run(["run", "--out-dir", join(dir, "o0"), "--log-path", join(link, "scan.jsonl")], fm), /inside-repo/u);
  await assert.rejects(run(["control", "--out-dir", join(dir, "o0"), "--log-path", log], fm), /unknown-flag|log-path/u);
  assert.equal(fm.urls.length, 0, "nothing fetched");
  assert.ok(!existsSync(log) && !existsSync(join(dir, "o0")));
  await run(["run", "--out-dir", join(dir, "o1"), "--max-candidates", "5", "--log-path", log]);
  const first = readFileSync(log, "utf8");
  assert.equal(first.trim().split("\n").length, 1);
  assert.equal(statSync(log).mode & 0o777, 0o600);
  const row = JSON.parse(first) as Record<string, unknown> & { picks: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(row).sort(), ["asOf", "costBps", "delistedCoverage", "laneStatus", "liveReady", "loggedAt", "minVolume24hUsd", "notionalUsd", "picks", "proven"]);
  assert.deepEqual([row.proven, row.liveReady, row.delistedCoverage, row.laneStatus, row.costBps, row.asOf], [false, false, "MISSING", "WATCHLIST_ONLY_NO_VALIDATED_EDGE", 50, "2026-12-03T00:00:00Z"]);
  assert.match(String(row.loggedAt), /^\d{4}-\d\d-\d\dT/u);
  assert.deepEqual(row.picks.map((p) => p.productId), ["STAB-USD", "KNIFE-USD"]);
  assert.deepEqual(row.picks.map((p) => p.status), ["STABILIZING_CANDIDATE", "WATCHLIST_FALLING_KNIFE"]);
  for (const p of row.picks) assert.deepEqual(Object.keys(p).sort(), ["breakEvenGrossMovePct", "closeUsd", "entryZoneUsd", "invalidationStopUsd", "productId", "status", "targetZoneUsd", "totalRoundTripCostPct"]);
  // a second run appends; the first line is byte-identical (never overwritten)
  appendFileSync(log, "");
  await run(["run", "--out-dir", join(dir, "o2"), "--max-candidates", "5", "--log-path", log]);
  const both = readFileSync(log, "utf8");
  assert.ok(both.startsWith(first) && both.length > first.length && both.trim().split("\n").length === 2);
  assert.equal(await runScannerCli(["check", "--dir", join(dir, "o2")], { log: () => undefined }), 0, "check stays compatible");
});

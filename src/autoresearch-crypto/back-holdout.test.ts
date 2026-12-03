// v3 pre-2024 deep-history + one-shot sealed back-holdout: window disjointness, warm-up depth, late-listed (NaN) handling with zero lookahead,
// pre-fetch refusals, annual sub-period accuracy, aggregate-only compliance. All synthetic, zero network, zero live calls.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import {
  annualBreakdown,
  assertBackHoldoutCandidates,
  assertBackHoldoutReport,
  assertBackHoldoutRequest,
  BACK_HOLDOUT_CANDIDATES,
  backHoldoutUnsealTokenFor,
  classifyBackHoldout,
  dailyCompound,
  evaluateBackHoldout,
  resolveBackCost,
  type BackHoldoutReport,
} from "./back-holdout";
import { parseBackHoldoutArgs, reportLines, runBackHoldoutCli } from "./back-holdout-cli";
import { fetchCandles, type Candle } from "./coinbase-client";
import { assertDevMs, DEV_FROM_MS, HOLDOUT_START_MS, isoOf, minHistoryBars } from "./config";
import { computeCryptoFeatures, MAX_LOOKBACK_HOURS } from "./features";
import { assertCryptoArtifactFile } from "./artifact-check";
import { assertCryptoAggregateOnly } from "./ledger";
import { simulateCryptoWindow } from "./simulator";
import { DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, type CryptoStrategySpec } from "./spec";
import { fakeFetch, syntheticCandles, wireRows } from "./test-fixtures";
import { UNIVERSE_V2 } from "./universe";
import {
  assertV3Ms,
  CRYPTO_V3_ANNUAL_PERIODS,
  CRYPTO_V3_BTC_MIN_VALID_FRACTION,
  CRYPTO_V3_EVAL_BARS,
  CRYPTO_V3_MIN_CORE_PAIRS,
  CRYPTO_V3_PRE2024_EVAL_END,
  CRYPTO_V3_PRE2024_EVAL_END_MS,
  CRYPTO_V3_PRE2024_EVAL_START,
  CRYPTO_V3_PRE2024_EVAL_START_MS,
  CRYPTO_V3_PRE2024_UNIVERSE,
  CRYPTO_V3_PRE2024_WARMUP_START,
  CRYPTO_V3_PRE2024_WARMUP_START_MS,
  CRYPTO_V3_STAMPS,
  CRYPTO_V3_TOTAL_BARS,
  CRYPTO_V3_WARMUP_BARS,
} from "./v3-config";
import { assertOutsideRepoReal, buildV3Columnar, readV3Cache, syncCryptoV3Cache, v3EvalFromBar, v3SyncLine, writeV3Cache } from "./v3-sync-cli";

const HOUR = 3_600_000;
const PAIR_ANYWHERE = /\b[A-Z0-9]{2,10}[-/](?:USD|USDC|USDT|EUR|GBP|BTC|ETH)\b/u;
const REPO = new URL("../..", import.meta.url).pathname.replace(/\/$/u, "");
const SEQ308 = "crypto_v2_def_seq308";
const SEQ308_HASH = "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8";
const TOKEN = "UNSEAL-CRYPTO-PRE2024-77B6F920";
const tmp = (): string => mkdtempSync(join(tmpdir(), "v3-back-holdout-"));

/* ----------------------------- shared synthetic fixtures (built once) ----------------------------- */

// Late-listed / partial series on the real 26-pair universe: SUI, APT, ARB, OP, NEAR, ICP list long after the warm-up start; POL never lists in the
// window (no candle at all); XRP has a mid-series outage.
const LATE: Record<string, number> = {
  "SUI-USD": CRYPTO_V3_WARMUP_BARS + 24 * 800,
  "APT-USD": CRYPTO_V3_WARMUP_BARS + 24 * 600,
  "ARB-USD": CRYPTO_V3_WARMUP_BARS + 24 * 780,
  "OP-USD": CRYPTO_V3_WARMUP_BARS + 24 * 500,
  "NEAR-USD": CRYPTO_V3_WARMUP_BARS + 24 * 20,
  "ICP-USD": CRYPTO_V3_WARMUP_BARS + 24 * 90,
  "POL-USD": CRYPTO_V3_TOTAL_BARS + 10, // never lists inside the window
};
const OUTAGE = Array.from({ length: 24 * 40 }, (_x, k) => CRYPTO_V3_WARMUP_BARS + 24 * 300 + k);
let FULL: ReturnType<typeof syntheticCandles> | undefined;
const full = (): ReturnType<typeof syntheticCandles> =>
  (FULL ??= syntheticCandles({ pairs: UNIVERSE_V2, bars: CRYPTO_V3_TOTAL_BARS, startMs: CRYPTO_V3_PRE2024_WARMUP_START_MS, seed: 11, listedAt: LATE, missing: { "XRP-USD": OUTAGE } }));

/** Fake Coinbase serving the synthetic candles per URL (start / end inclusive, newest first, empty reply before a listing). */
function serve(by: Record<string, Candle[]>) {
  return fakeFetch((url) => {
    const u = new URL(url);
    const pair = u.pathname.split("/")[2]!;
    const s = Date.parse(u.searchParams.get("start")!);
    const e = Date.parse(u.searchParams.get("end")!);
    const rows = (by[pair] ?? []).filter((c) => c.t >= s && c.t <= e);
    return { status: 200, body: JSON.stringify(wireRows(rows)) };
  });
}

let SYNCED: Promise<{ dir: string; calls: string[]; r: Awaited<ReturnType<typeof syncCryptoV3Cache>> }> | undefined;
const synced = (): Promise<{ dir: string; calls: string[]; r: Awaited<ReturnType<typeof syncCryptoV3Cache>> }> =>
  (SYNCED ??= (async () => {
    const dir = join(tmp(), "cache");
    const f = serve(full().candlesByPair);
    const r = await syncCryptoV3Cache({ out: dir, fetchImpl: f.fetchImpl, sleep: async () => {}, minIntervalMs: 0 });
    return { dir, calls: f.calls, r };
  })());

/* ----------------------------- windows ----------------------------- */

test("v3 windows: warm-up >= 720h (and >= the 1441-bar feature need), eval 29,928 bars, strictly disjoint from dev and the spent holdout", () => {
  assert.equal(CRYPTO_V3_PRE2024_WARMUP_START, "2020-11-01T00:00:00Z");
  assert.equal(CRYPTO_V3_PRE2024_EVAL_START, "2021-01-01T00:00:00Z");
  assert.equal(CRYPTO_V3_PRE2024_EVAL_END, "2024-05-31T23:00:00Z");
  assert.equal(CRYPTO_V3_WARMUP_BARS, 1464);
  assert.ok(CRYPTO_V3_WARMUP_BARS >= 720 && CRYPTO_V3_WARMUP_BARS >= MAX_LOOKBACK_HOURS + 1);
  assert.equal(CRYPTO_V3_EVAL_BARS, 29_928);
  assert.equal(CRYPTO_V3_TOTAL_BARS, 1464 + 29_928);
  assert.equal(CRYPTO_V3_PRE2024_WARMUP_START_MS + CRYPTO_V3_WARMUP_BARS * HOUR, CRYPTO_V3_PRE2024_EVAL_START_MS);
  assert.equal((CRYPTO_V3_PRE2024_EVAL_END_MS - CRYPTO_V3_PRE2024_EVAL_START_MS + HOUR) / 86_400_000, 1247);
  // no overlap: the last eval bar is the hour right before the dev window; the spent forward holdout starts two years later
  assert.equal(CRYPTO_V3_PRE2024_EVAL_END_MS + HOUR, DEV_FROM_MS);
  assert.ok(CRYPTO_V3_PRE2024_EVAL_END_MS < DEV_FROM_MS && CRYPTO_V3_PRE2024_EVAL_END_MS < HOLDOUT_START_MS);
  assert.equal(v3EvalFromBar(), CRYPTO_V3_WARMUP_BARS);
  // the 4 calendar sub-periods tile the eval window exactly
  assert.deepEqual(CRYPTO_V3_ANNUAL_PERIODS.map((p) => p.label), ["2021", "2022", "2023", "2024"]);
  assert.equal(CRYPTO_V3_ANNUAL_PERIODS[0]!.from, CRYPTO_V3_PRE2024_EVAL_START);
  assert.equal(CRYPTO_V3_ANNUAL_PERIODS.at(-1)!.to, CRYPTO_V3_PRE2024_EVAL_END);
  for (let i = 1; i < 4; i += 1) assert.equal(Date.parse(CRYPTO_V3_ANNUAL_PERIODS[i]!.from), Date.parse(CRYPTO_V3_ANNUAL_PERIODS[i - 1]!.to) + HOUR);
});

test("v3 window guard refuses anything outside [2020-11-01, 2024-05-31T23:00] (dev window, spent holdout, before warm-up); the dev firewall is unchanged", () => {
  for (const ms of [DEV_FROM_MS, HOLDOUT_START_MS, CRYPTO_V3_PRE2024_EVAL_END_MS + HOUR, CRYPTO_V3_PRE2024_WARMUP_START_MS - HOUR, CRYPTO_V3_PRE2024_WARMUP_START_MS + 1, Number.NaN])
    assert.throws(() => assertV3Ms(ms, "t"), /CRYPTO_V3:/u, String(ms));
  assert.equal(assertV3Ms(CRYPTO_V3_PRE2024_WARMUP_START_MS, "t"), CRYPTO_V3_PRE2024_WARMUP_START_MS);
  assert.equal(assertV3Ms(CRYPTO_V3_PRE2024_EVAL_END_MS, "t"), CRYPTO_V3_PRE2024_EVAL_END_MS);
  // v1 / v2 dev firewall still refuses every v3 bar (config.ts / coinbase-client.ts untouched)
  assert.throws(() => assertDevMs(CRYPTO_V3_PRE2024_EVAL_START_MS, "x"), /CRYPTO_REFUSED_HOLDOUT/u);
  assert.throws(() => assertDevMs(CRYPTO_V3_PRE2024_EVAL_END_MS, "x"), /CRYPTO_REFUSED_HOLDOUT/u);
  const f = fakeFetch(() => ({ status: 200, body: "[]" }));
  return assert.rejects(fetchCandles({ productId: "BTC-USD", granularity: 3600, startMs: CRYPTO_V3_PRE2024_WARMUP_START_MS, endMs: CRYPTO_V3_PRE2024_WARMUP_START_MS + 299 * HOUR, fetchImpl: f.fetchImpl }), /CRYPTO_REFUSED_HOLDOUT/u).then(() => assert.equal(f.calls.length, 0));
});

test("v3 config: the existing 26-pair v2 universe (read-only), stamps carry delistedCoverage MISSING and survivorshipDisclosure true", () => {
  assert.equal(CRYPTO_V3_PRE2024_UNIVERSE.length, 26);
  assert.deepEqual([...CRYPTO_V3_PRE2024_UNIVERSE], [...UNIVERSE_V2]);
  assert.equal(CRYPTO_V3_STAMPS.delistedCoverage, "MISSING");
  assert.equal(CRYPTO_V3_STAMPS.survivorshipDisclosure, true);
  assert.equal(CRYPTO_V3_STAMPS.proven, false);
  assert.equal(CRYPTO_V3_MIN_CORE_PAIRS, 8);
});

/* ----------------------------- sync: late-listed pairs ----------------------------- */

test("v3 sync: late-listed / partial pairs sync cleanly (NaN before the first candle), POL never lists, BTC complete; aggregate-only log line", async () => {
  const { dir, calls, r } = await synced();
  const c = r.coverage;
  assert.equal(c.universeSize, 26);
  assert.equal(c.pairsWithAnyData, 25, "the pair that never lists inside the window is dropped (counted, not named)");
  assert.equal(c.pairsWithoutData, 1);
  assert.equal(c.pairsListedAfterWarmupStart, 6);
  // eval-start investable: 26 - POL(never) - 6 late-listed after 2021-01-01 (NEAR lists day 20 and ICP day 90 -> not yet 168h old, still late)
  assert.equal(c.pairsActiveAtEvalStart, 25 - 6);
  assert.equal(c.pairsActiveAtEvalEnd, 25, "XRP is back after its outage and every late pair is old enough by 2024-05-31");
  assert.equal(c.barCount, CRYPTO_V3_TOTAL_BARS);
  assert.equal(c.evalBarCount, CRYPTO_V3_EVAL_BARS);
  assert.equal(c.btcMissingBarsInEval, 0);
  assert.ok(c.pairsActiveAtEvalStart >= CRYPTO_V3_MIN_CORE_PAIRS);
  assert.ok(r.emptyChunks > 0, "pre-listing chunks are empty 200 replies, counted, never filled");
  // every request is a public candles GET inside the v3 window; nothing at or after 2024-06-01
  assert.ok(calls.length > 2500);
  for (const url of calls) {
    assert.match(url, /^https:\/\/api\.exchange\.coinbase\.com\/products\/[A-Z0-9]{2,10}-USD\/candles\?/u);
    const u = new URL(url);
    assert.ok(Date.parse(u.searchParams.get("start")!) >= CRYPTO_V3_PRE2024_WARMUP_START_MS);
    assert.ok(Date.parse(u.searchParams.get("end")!) <= CRYPTO_V3_PRE2024_EVAL_END_MS);
  }
  const line = v3SyncLine(r);
  assert.doesNotMatch(line, PAIR_ANYWHERE, "no pair symbols in CI logs");
  assert.match(line, /pairsWithAnyData=25 pairsWithoutData=1 pairsListedAfterWarmupStart=6 pairsActiveAt2021Start=19 pairsActiveAt2024End=25/u);
  const { d } = readV3Cache(dir);
  const i = d.pairs.indexOf("SUI-USD");
  const first = LATE["SUI-USD"]!;
  assert.equal(d.columns[i]!.firstValidBarIndex, first);
  for (let t = 0; t < first; t += 997) {
    assert.equal(d.columns[i]!.validMask[t], 0);
    assert.ok(Number.isNaN(d.columns[i]!.close[t]!) && Number.isNaN(d.columns[i]!.open[t]!), "missing, never zero-filled");
  }
  assert.ok(!d.pairs.includes("POL-USD"));
  const x = d.columns[d.pairs.indexOf("XRP-USD")]!;
  assert.equal(x.validMask[OUTAGE[0]!], 0, "mid-series outage stays missing (no forward fill)");
  assert.equal(x.validMask[OUTAGE.at(-1)! + 1], 1);
  assert.equal(d.columns[d.benchmarkIndex]!.validBars, CRYPTO_V3_TOTAL_BARS);
});

test("v3 cache round-trips bit-for-bit and fails closed on tampering / window / stamp drift", async () => {
  const { dir } = await synced();
  const a = readV3Cache(dir);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Record<string, unknown>;
  assert.equal(manifest.delistedCoverage, "MISSING");
  assert.equal(manifest.survivorshipDisclosure, true);
  assert.equal(manifest.kind, "crypto-v3-pre2024-cache");
  assert.equal(a.d.contentSha256, manifest.contentSha256);
  const built = buildV3Columnar({ candlesByPair: full().candlesByPair, universeSize: 26 });
  assert.equal(built.d.contentSha256, a.d.contentSha256);
  const bad = join(tmp(), "bad");
  const w = writeV3Cache(bad, built);
  assert.equal(w.contentSha256, a.d.contentSha256);
  const bin = readFileSync(join(bad, "columns.bin"));
  bin[bin.length - 5] = bin[bin.length - 5]! ^ 1;
  writeFileSync(join(bad, "columns.bin"), bin);
  assert.throws(() => readV3Cache(bad), /cache-content-hash/u);
  for (const [k, v] of [["evalStart", "2020-12-01T00:00:00Z"], ["delistedCoverage", "COMPLETE"], ["survivorshipDisclosure", false], ["kind", "crypto-cache"]] as const) {
    const dir2 = join(tmp(), "m");
    writeV3Cache(dir2, built);
    writeFileSync(join(dir2, "manifest.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(dir2, "manifest.json"), "utf8")), [k]: v }));
    assert.throws(() => readV3Cache(dir2), /CRYPTO_V3:cache-/u, k);
  }
  assert.throws(() => readV3Cache(join(tmp(), "nothing")), /cache-missing/u);
});

test("v3 sync: refuses an inside-repo --out with zero fetches; fails closed without BTC, with an incomplete BTC, or with < 8 investable core pairs", async () => {
  const f = serve(full().candlesByPair);
  await assert.rejects(syncCryptoV3Cache({ out: join(REPO, "v3-cache-should-not-exist"), fetchImpl: f.fetchImpl, sleep: async () => {}, minIntervalMs: 0 }), /inside-repo/u);
  assert.equal(f.calls.length, 0);
  assert.equal(existsSync(join(REPO, "v3-cache-should-not-exist")), false);
  const by = full().candlesByPair;
  const { "BTC-USD": _btc, ...noBtc } = by;
  assert.throws(() => buildV3Columnar({ candlesByPair: noBtc }), /benchmark-missing/u);
  assert.throws(() => buildV3Columnar({ candlesByPair: { ...by, "BTC-USD": [] } }), /benchmark-no-bars/u);
  const btc = by["BTC-USD"]!;
  const holes = btc.filter((_c, k) => k % 50 !== 7); // 2% missing > 0.5%
  assert.ok(1 - holes.length / btc.length > 1 - CRYPTO_V3_BTC_MIN_VALID_FRACTION);
  assert.throws(() => buildV3Columnar({ candlesByPair: { ...by, "BTC-USD": holes } }), /benchmark-incomplete/u);
  const few = Object.fromEntries(["BTC-USD", "ETH-USD", "SOL-USD", "ADA-USD"].map((p) => [p, by[p]!]));
  assert.throws(() => buildV3Columnar({ candlesByPair: few }), /core-pairs-below-8/u);
  // a candle outside the v3 grid (e.g. the dev window) is refused
  const outside: Candle = { t: DEV_FROM_MS, o: 1, h: 1, l: 1, c: 1, v: 1 };
  assert.throws(() => buildV3Columnar({ candlesByPair: { ...by, "ETH-USD": [...by["ETH-USD"]!, outside] } }), /CRYPTO_V3:/u);
});

test("v3 fetch fails closed on HTTP errors, malformed bodies and conflicting duplicates (no silent fill)", async () => {
  const f500 = fakeFetch(() => ({ status: 500 }));
  await assert.rejects(syncCryptoV3Cache({ out: join(tmp(), "x"), fetchImpl: f500.fetchImpl, sleep: async () => {}, minIntervalMs: 0 }), /http-500/u);
  const f404 = fakeFetch(() => ({ status: 404, body: '{"message":"NotFound"}' }));
  await assert.rejects(syncCryptoV3Cache({ out: join(tmp(), "y"), fetchImpl: f404.fetchImpl, sleep: async () => {}, minIntervalMs: 0 }), /http-404/u);
  const bad = fakeFetch(() => ({ status: 200, body: "not json" }));
  await assert.rejects(syncCryptoV3Cache({ out: join(tmp(), "z"), fetchImpl: bad.fetchImpl, sleep: async () => {}, minIntervalMs: 0 }), /corrupt-body/u);
});

/* ----------------------------- late-listed pairs: zero lookahead, no NaN equity ----------------------------- */

const OPEN_SPEC: CryptoStrategySpec = {
  ...DEFAULT_CRYPTO_SEED_SPEC,
  terms: [{ feature: "mom_168h", weight: 1 }],
  topK: 3,
  weighting: "equal",
  maxSingleWeight: 0.5,
  positiveScoreOnly: false,
  rebalanceEveryBars: 24,
  minRebalanceDelta: 0.05,
  rankHysteresis: 0,
  minHoldBars: 0,
  regimeFilter: { enabled: false, feature: "btc_trend_720h", threshold: 0, breadthThreshold: null },
  stop: { mode: "none", pct: 0.2 },
};

test("late-listed pairs: never held before first candle + minHistoryBars, equity and weights are always finite, causality at the listing boundary", () => {
  const pairs = ["BTC-USD", "ETH-USD", "SOL-USD", "XRP-USD", "ADA-USD", "AVAX-USD", "DOGE-USD", "LINK-USD", "LTC-USD", "SUI-USD", "APT-USD", "OP-USD"];
  const listedAt = { "SUI-USD": CRYPTO_V3_WARMUP_BARS + 24 * 400, "APT-USD": CRYPTO_V3_WARMUP_BARS + 24 * 200, "OP-USD": CRYPTO_V3_WARMUP_BARS + 24 * 600 };
  // the late pairs trend up much harder than anything else, so a lookahead / premature-eligibility bug would buy them on day one
  const drift = { "SUI-USD": 0.0006, "APT-USD": 0.0006, "OP-USD": 0.0006 };
  const fx = syntheticCandles({ pairs, bars: CRYPTO_V3_TOTAL_BARS, startMs: CRYPTO_V3_PRE2024_WARMUP_START_MS, seed: 5, listedAt, drift });
  const { d } = buildV3Columnar({ candlesByPair: fx.candlesByPair, universeSize: pairs.length });
  const f = computeCryptoFeatures(d);
  const w = { fromBar: CRYPTO_V3_WARMUP_BARS, toBar: d.barCount - 1 };
  const tr = simulateCryptoWindow(d, f, OPEN_SPEC, { costBpsPerSide: 50, executionDelayBars: 1 }, w, { keepWeights: true });
  assert.ok(tr.net.every(Number.isFinite) && tr.btc.every(Number.isFinite) && tr.ew.every(Number.isFinite) && tr.invested.every(Number.isFinite), "no NaN in any equity trace");
  assert.equal(tr.net.length, CRYPTO_V3_EVAL_BARS);
  const hist = minHistoryBars(3600);
  let heldLate = 0;
  for (const [p, first] of Object.entries(listedAt)) {
    const k = d.pairs.indexOf(p);
    assert.equal(d.columns[k]!.firstValidBarIndex, first);
    for (let t = w.fromBar; t < first + hist; t += 1) assert.equal(tr.weightsAt!(t)[k], 0, `${p} held at ${t - first} bars after listing`);
    for (let t = first + hist; t <= w.toBar; t += 1) if (tr.weightsAt!(t)[k]! > 0) heldLate += 1;
  }
  assert.ok(heldLate > 0, "the late-listed pairs ARE traded once they have enough valid history (the guard is not simply blocking them)");
  // causality: rewriting every bar of every pair after bar t leaves the features at <= t bit-identical
  const t0 = CRYPTO_V3_WARMUP_BARS + 24 * 450;
  const cut = Object.fromEntries(pairs.map((p) => [p, fx.candlesByPair[p]!.map((c) => (c.t > d.startMs + t0 * HOUR ? { ...c, o: c.o * 3.7, h: c.h * 3.7, l: c.l * 3.7, c: c.c * 3.7 } : c))]));
  const g = computeCryptoFeatures(buildV3Columnar({ candlesByPair: cut, universeSize: pairs.length }).d);
  for (const feat of ["mom_168h", "vol_168h", "trend_sma_720h"] as const) for (let k = 0; k < pairs.length; k += 1) for (let t = 0; t <= t0; t += 211) assert.ok(Object.is(f.values[feat][k]![t], g.values[feat][k]![t]), `${feat} pair ${k} bar ${t}`);
});

/* ----------------------------- annual sub-period accuracy ----------------------------- */

test("annual breakdown: exact bar slices (2021 / 2022 bear / 2023 / 2024 Jan-May), returns, drawdown, invested weight, Sharpe", () => {
  const n = CRYPTO_V3_EVAL_BARS;
  const net = new Float64Array(n);
  const btc = new Float64Array(n);
  const ew = new Float64Array(n);
  const inv = new Float64Array(n);
  const b2022 = 365 * 24;
  const b2023 = 2 * 365 * 24;
  const b2024 = 3 * 365 * 24;
  net[b2022 - 1] = -0.1; // last bar of 2021
  net[b2022] = 0.2; // first bar of 2022
  btc[b2022] = -0.3; // first bar of 2022
  btc[b2023 - 1] = 0.1; // last bar of 2022
  ew[b2023] = 0.05; // first bar of 2023
  net[b2024 - 1] = 0.01;
  net[n - 1] = -0.02; // last bar of the window
  for (let i = 0; i < n; i += 1) inv[i] = i < b2022 ? 0.5 : i < b2023 ? 0.25 : i < b2024 ? 0.75 : 1;
  const rows = annualBreakdown(CRYPTO_V3_PRE2024_EVAL_START_MS, net, btc, ew, inv);
  assert.deepEqual(rows.map((r) => r.period), ["2021", "2022", "2023", "2024"]);
  assert.deepEqual(rows.map((r) => r.barCount), [8760, 8760, 8760, 3648]);
  assert.deepEqual(rows.map((r) => r.dayCount), [365, 365, 365, 152]);
  assert.equal(rows.reduce((a, r) => a + r.barCount, 0), n);
  assert.deepEqual(rows.map((r) => [r.from.slice(0, 10), r.to.slice(0, 13)]), [["2021-01-01", "2021-12-31T23"], ["2022-01-01", "2022-12-31T23"], ["2023-01-01", "2023-12-31T23"], ["2024-01-01", "2024-05-31T23"]]);
  assert.equal(rows[0]!.strategyReturn, -0.1, "the 2021 loss on its last bar belongs to 2021 only");
  assert.equal(rows[1]!.strategyReturn, 0.2, "the 2022 gain on its first bar belongs to 2022 only");
  assert.equal(rows[1]!.btcReturn, r6((0.7) * 1.1 - 1));
  assert.equal(rows[2]!.btcReturn, 0);
  assert.equal(rows[2]!.ewReturn, 0.05);
  assert.equal(rows[0]!.ewReturn, 0);
  assert.equal(rows[2]!.strategyReturn, 0.01);
  assert.equal(rows[3]!.strategyReturn, -0.02);
  assert.deepEqual(rows.map((r) => r.meanInvestedWeight), [0.5, 0.25, 0.75, 1]);
  assert.equal(rows[0]!.strategyMaxDrawdown, 0.1);
  assert.equal(rows[1]!.strategyMaxDrawdown, 0);
  assert.equal(rows[1]!.btcMaxDrawdown, 0.3, "BTC fell 30% on day one of 2022");
  assert.equal(rows[3]!.strategyMaxDrawdown, 0.02);
  assert.ok(rows[1]!.excessBtcSharpe > 0 && rows[0]!.excessBtcSharpe < 0 === (rows[0]!.strategyReturn < rows[0]!.btcReturn));
  // compounding the four years reproduces the whole-window return
  const total = [...net].reduce((a, r) => a * (1 + r), 1) - 1;
  const chained = rows.reduce((a, r) => a * (1 + r.strategyReturn), 1) - 1;
  assert.ok(Math.abs(total - chained) < 1e-5);
  assert.throws(() => annualBreakdown(CRYPTO_V3_PRE2024_EVAL_START_MS, net.subarray(0, 100), btc, ew, inv), /annual-slice/u);
});
const r6 = (x: number): number => Math.round(x * 1e6) / 1e6;

test("dailyCompound groups by UTC calendar day and compounds within the day", () => {
  const r = Array.from({ length: 48 }, (_x, k) => (k === 0 ? 0.1 : k === 23 ? 0.1 : k === 24 ? -0.5 : 0));
  const d = dailyCompound(CRYPTO_V3_PRE2024_EVAL_START_MS, r);
  assert.equal(d.length, 2);
  assert.ok(Math.abs(d[0]! - (1.1 * 1.1 - 1)) < 1e-12);
  assert.ok(Math.abs(d[1]! + 0.5) < 1e-12);
});

test("classifyBackHoldout: SUPPORT only if excessBtcSharpe > 0 AND rawP <= 0.05 AND totalReturnNet > 0 AND maxDrawdown <= 0.35", () => {
  const ok = { excessBtcSharpe: 0.5, rawP: 0.05, totalReturnNet: 0.01, maxDrawdown: 0.35 };
  assert.equal(classifyBackHoldout(ok), "EXPLORATORY_BACK_HOLDOUT_SUPPORT");
  for (const bad of [{ excessBtcSharpe: 0 }, { excessBtcSharpe: -1 }, { rawP: 0.0501 }, { totalReturnNet: 0 }, { totalReturnNet: -0.2 }, { maxDrawdown: 0.3501 }, { rawP: Number.NaN }, { excessBtcSharpe: Number.NaN }])
    assert.equal(classifyBackHoldout({ ...ok, ...bad }), "EXPLORATORY_BACK_HOLDOUT_NO_SUPPORT", JSON.stringify(bad));
});

/* ----------------------------- allowlist + pre-fetch refusals ----------------------------- */

test("allowlist: only crypto_v2_def_seq308 (hash 77b6f920...), exact token UNSEAL-CRYPTO-PRE2024-77B6F920, spec re-hashes at load", () => {
  assert.equal(BACK_HOLDOUT_CANDIDATES.length, 1);
  const c = BACK_HOLDOUT_CANDIDATES[0]!;
  assert.equal(c.id, SEQ308);
  assert.equal(c.strategyHash, SEQ308_HASH);
  assert.equal(hashCryptoSpec(c.spec), SEQ308_HASH);
  assert.equal(c.unsealToken, TOKEN);
  assert.equal(backHoldoutUnsealTokenFor(SEQ308_HASH), TOKEN);
  assert.equal(c.universe, "v2");
  assert.throws(() => assertBackHoldoutCandidates([{ ...c, strategyHash: `${"0".repeat(64)}` }]), /hash-mismatch/u);
  assert.throws(() => assertBackHoldoutCandidates([{ ...c, unsealToken: "UNSEAL-CRYPTO-77B6F920" }]), /token/u);
  assert.throws(() => assertBackHoldoutCandidates([{ ...c, spec: { ...c.spec, topK: 4 } }]), /hash-mismatch/u);
  assert.throws(() => assertBackHoldoutCandidates([c, c]), /duplicate/u);
});

test("assertBackHoldoutRequest refuses unknown candidate, missing / wrong token, cost < 50 (without costSensitivityOnly), cost < 35, delay < 1, inside-repo --out", () => {
  const ok = { candidate: SEQ308, unsealToken: TOKEN };
  const r = assertBackHoldoutRequest(ok);
  assert.equal(r.candidate.id, SEQ308);
  assert.equal(r.engine.costBpsPerSide, 50);
  assert.equal(r.engine.executionDelayBars, 1);
  assert.equal(r.costSensitivityOnly, false);
  for (const [why, req, re] of [
    ["unknown candidate", { ...ok, candidate: "crypto_seq364" }, /unknown-candidate/u],
    ["no candidate", { unsealToken: TOKEN }, /unknown-candidate/u],
    ["missing token", { candidate: SEQ308 }, /unseal-token-mismatch/u],
    ["empty token", { ...ok, unsealToken: "" }, /unseal-token-mismatch/u],
    ["wrong token", { ...ok, unsealToken: "UNSEAL-CRYPTO-PRE2024-AAAAAAAA" }, /unseal-token-mismatch/u],
    ["forward-holdout token", { ...ok, unsealToken: "UNSEAL-CRYPTO-77B6F920" }, /unseal-token-mismatch/u],
    ["lower case token", { ...ok, unsealToken: TOKEN.toLowerCase() }, /unseal-token-mismatch/u],
    ["token + suffix", { ...ok, unsealToken: `${TOKEN} ` }, /unseal-token-mismatch/u],
    ["cost 49", { ...ok, costBps: 49 }, /cost-below-50/u],
    ["cost 34 with flag", { ...ok, costBps: 34, costSensitivityOnly: true }, /CRYPTO_COST_FLOOR|cost-floor/u],
    ["cost 0", { ...ok, costBps: 0 }, /CRYPTO_COST_FLOOR/u],
    ["cost NaN", { ...ok, costBps: Number.NaN }, /CRYPTO_COST_FLOOR/u],
    ["delay 0", { ...ok, executionDelayBars: 0 }, /execution-delay-floor/u],
    ["delay -1", { ...ok, executionDelayBars: -1 }, /execution-delay-floor/u],
    ["delay 1.5", { ...ok, executionDelayBars: 1.5 }, /execution-delay-floor/u],
    ["out inside repo (relative)", { ...ok, out: "report.json" }, /inside-repo/u],
    ["out inside repo (absolute)", { ...ok, out: join(REPO, "docs", "x", "report.json") }, /inside-repo/u],
    ["out is the repo", { ...ok, out: REPO }, /inside-repo/u],
  ] as const)
    assert.throws(() => assertBackHoldoutRequest(req), re, why);
  const sens = assertBackHoldoutRequest({ ...ok, costBps: 35, costSensitivityOnly: true });
  assert.equal(sens.costSensitivityOnly, true);
  assert.equal(sens.engine.costBpsPerSide, 35);
  assert.deepEqual(resolveBackCost(undefined), { costBpsPerSide: 50, costSensitivityOnly: false });
  assert.deepEqual(resolveBackCost(75), { costBpsPerSide: 75, costSensitivityOnly: false });
});

test("assertOutsideRepoReal refuses a symlink that resolves into the repo and accepts a real outside path", () => {
  const root = tmp();
  const link = join(root, "lnk");
  symlinkSync(join(REPO, "docs"), link);
  assert.throws(() => assertOutsideRepoReal(join(link, "new", "r.json"), REPO), /inside-repo/u);
  assert.doesNotThrow(() => assertOutsideRepoReal(join(root, "fresh", "r.json"), REPO));
});

test("CLI: every refusal happens before any fetch, cache read, simulation or file write (zero fetches, nothing created)", async () => {
  const root = tmp();
  const out = join(root, "rep", "back-holdout-report.json");
  const cacheDir = join(root, "cache");
  const base = ["run", "--out", out, "--candidate", SEQ308, "--unseal-token", TOKEN, "--cache-dir", cacheDir];
  const set = (flag: string, v: string): string[] => base.map((x, i) => (base[i - 1] === flag ? v : x));
  const cases: Array<[string, string[], RegExp]> = [
    ["wrong token", set("--unseal-token", "UNSEAL-CRYPTO-PRE2024-DEADBEEF"), /unseal-token-mismatch/u],
    ["no token", ["run", "--out", out, "--candidate", SEQ308, "--cache-dir", cacheDir], /unseal-token-mismatch/u],
    ["unknown candidate", set("--candidate", "crypto_v2_seq390"), /unknown-candidate/u],
    ["cost 49", [...base, "--cost-bps", "49"], /cost-below-50/u],
    ["cost 20", [...base, "--cost-bps", "20", "--cost-sensitivity-only"], /CRYPTO_COST_FLOOR|cost-floor/u],
    ["delay 0", [...base, "--execution-delay-bars", "0"], /execution-delay-floor/u],
    ["--out inside repo", set("--out", join(REPO, "back-holdout-report.json")), /inside-repo/u],
    ["--cache-dir inside repo", set("--cache-dir", join(REPO, "v3cache")), /inside-repo/u],
    ["unknown flag", [...base, "--universe", "v1"], /unknown-flag/u],
    ["live flag", [...base, "--live", "true"], /live-or-promotion-flag/u],
    ["proven flag", [...base, "--proven", "true"], /live-or-promotion-flag/u],
    ["duplicate flag", [...base, "--candidate", SEQ308], /duplicate-flag/u],
    ["bad cost", [...base, "--cost-bps", "50abc"], /not-a-number/u],
    ["unknown command", ["holdout"], /usage/u],
  ];
  const f = fakeFetch(() => ({ status: 200, body: "[]" }));
  for (const [why, args, re] of cases) await assert.rejects(runBackHoldoutCli(args, { fetchImpl: f.fetchImpl, sleep: async () => {}, log: () => {} }), re, why);
  assert.equal(f.calls.length, 0, "no network access for any refused request");
  assert.equal(existsSync(cacheDir), false);
  assert.equal(existsSync(join(root, "rep")), false);
  assert.equal(existsSync(join(REPO, "back-holdout-report.json")), false);
  assert.equal(existsSync(join(REPO, "v3cache")), false);
  assert.deepEqual(parseBackHoldoutArgs(["check", "--file", "x"]).command, "check");
});

/* ----------------------------- end-to-end on the synthetic v3 cache ----------------------------- */

let E2E: Promise<{ report: BackHoldoutReport; text: string; file: string; lines: string[] }> | undefined;
const e2e = (): Promise<{ report: BackHoldoutReport; text: string; file: string; lines: string[] }> =>
  (E2E ??= (async () => {
    const { dir } = await synced();
    const root = tmp();
    const file = join(root, "new-dir", "back-holdout-report.json");
    const lines: string[] = [];
    const f = fakeFetch(() => ({ status: 500 }));
    const code = await runBackHoldoutCli(["run", "--out", file, "--candidate", SEQ308, "--unseal-token", TOKEN, "--cache-dir", dir], { fetchImpl: f.fetchImpl, log: (l) => lines.push(l) });
    assert.equal(code, 0);
    assert.equal(f.calls.length, 0, "a valid cache means the CLI does not touch the network at all");
    const text = readFileSync(file, "utf8");
    return { report: JSON.parse(text) as BackHoldoutReport, text, file, lines };
  })());

test("end-to-end: one-shot report on the fixed window, stamps, floors, 4 annual rows that tile the window", async () => {
  const { report: r, file } = await e2e();
  assert.equal(r.kind, "crypto-back-holdout-report");
  assert.equal(r.oneShot, true);
  assert.equal(r.proven, false);
  assert.equal(r.liveReady, false);
  assert.equal(r.exploratory, true);
  assert.equal(r.spentForTuning, true);
  assert.equal(r.delistedCoverage, "MISSING");
  assert.equal(r.survivorshipDisclosure, true);
  assert.equal(r.candidateId, SEQ308);
  assert.equal(r.strategyHash, SEQ308_HASH);
  assert.deepEqual(r.window, { from: "2021-01-01T00:00:00Z", to: "2024-05-31T23:00:00Z" });
  assert.deepEqual(r.warmup, { from: "2020-11-01T00:00:00Z", hours: 1464 });
  assert.equal(r.barCount, 29_928);
  assert.equal(r.dayCount, 1247);
  assert.deepEqual(r.evalConfig, { granularity: 3600, costBpsPerSide: 50, executionDelayBars: 1, untradedEndPenaltyBps: 50 });
  assert.equal(r.costSensitivityOnly, false);
  assert.equal(r.annual.length, 4);
  assert.equal(r.annual.reduce((a, x) => a + x.barCount, 0), 29_928);
  assert.equal(r.annual.reduce((a, x) => a + x.dayCount, 0), 1247);
  const chained = r.annual.reduce((a, x) => a * (1 + x.strategyReturn), 1) - 1;
  assert.ok(Math.abs(chained - r.metrics.totalReturnNet) < 1e-4, `${chained} vs ${r.metrics.totalReturnNet}`);
  const chainedBtc = r.annual.reduce((a, x) => a * (1 + x.btcReturn), 1) - 1;
  assert.ok(Math.abs(chainedBtc - r.metrics.btcBenchmarkTotalReturn) < 1e-4);
  for (const k of ["totalReturnNet", "btcBenchmarkTotalReturn", "ewBenchmarkTotalReturn", "netSharpe", "excessBtcSharpe", "excessEwSharpe", "maxDrawdown", "meanInvestedWeight", "annualizedTurnover", "totalCostFraction", "rawP", "tradeCount", "stopExitCount", "regimeOffBarFraction"] as const)
    assert.ok(Number.isFinite(r.metrics[k]), k);
  assert.ok(r.metrics.rawP >= 0 && r.metrics.rawP <= 1 && r.metrics.regimeOffBarFraction >= 0 && r.metrics.regimeOffBarFraction <= 1);
  assert.ok(r.metrics.meanInvestedWeight >= 0 && r.metrics.meanInvestedWeight <= 1.0000001);
  assert.equal(r.decision, classifyBackHoldout(r.metrics));
  assert.equal(r.dataCoverage.pairsWithAnyData, 25);
  assert.equal(r.dataCoverage.pairsActiveAtEvalStart, 19);
  assert.equal(r.dataCoverage.pairsActiveAtEvalEnd, 25);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("end-to-end report is 100% aggregate-only: no pair names, prices, series or trade timestamps; passes BOTH aggregate-only checkers and the report gate", async () => {
  const { report, text, file, lines } = await e2e();
  assert.doesNotMatch(text, PAIR_ANYWHERE);
  for (const p of UNIVERSE_V2) assert.ok(!text.includes(p), p);
  for (const l of lines) assert.doesNotMatch(l, PAIR_ANYWHERE, l);
  assert.doesNotThrow(() => assertAutoresearchArtifactAggregateOnly(report));
  assert.doesNotThrow(() => assertCryptoAggregateOnly(report));
  assert.equal(assertCryptoArtifactFile(file), 1);
  assert.doesNotThrow(() => assertBackHoldoutReport(report));
  assert.doesNotMatch(text, /\bPROVEN\b/u);
  assert.doesNotMatch(text, /"heldOutEvaluated":\s*(?!false)/u);
  // no arrays longer than the 4 annual rows; every number is a plain aggregate
  const walk = (v: unknown, p: string): void => {
    if (Array.isArray(v)) {
      assert.ok(v.length <= 4, `${p} array length ${v.length}`);
      v.forEach((x, i) => walk(x, `${p}[${i}]`));
    } else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${p}.${k}`);
  };
  walk(report, "$");
  // the report's only time stamps are the window / warm-up / annual period bounds
  const stamps = [...text.matchAll(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/gu)].map((m) => m[0]);
  const allowed = new Set([CRYPTO_V3_PRE2024_WARMUP_START, CRYPTO_V3_PRE2024_EVAL_START, CRYPTO_V3_PRE2024_EVAL_END, ...CRYPTO_V3_ANNUAL_PERIODS.flatMap((p) => [p.from, p.to])]);
  for (const s of stamps) assert.ok(allowed.has(s), `unexpected timestamp ${s}`);
  // the checkers reject a leaked pair symbol, price series, trade list or PROVEN
  const bad = (extra: Record<string, unknown>) => ({ ...report, ...extra });
  assert.throws(() => assertCryptoAggregateOnly(bad({ note: "held BTC-USD" })));
  assert.throws(() => assertCryptoAggregateOnly(bad({ trades: [1] })));
  assert.throws(() => assertCryptoAggregateOnly(bad({ pairs: ["x"] })));
  assert.throws(() => assertAutoresearchArtifactAggregateOnly(bad({ daily: [0.1] })));
  assert.throws(() => assertBackHoldoutReport(bad({ proven: true })), /report:stamps/u);
  assert.throws(() => assertBackHoldoutReport(bad({ liveReady: true })), /report:stamps/u);
  assert.throws(() => assertBackHoldoutReport(bad({ delistedCoverage: "COMPLETE" })), /report:stamps/u);
  assert.throws(() => assertBackHoldoutReport(bad({ survivorshipDisclosure: false })), /report:stamps/u);
  assert.throws(() => assertBackHoldoutReport(bad({ window: { from: "2021-01-01T00:00:00Z", to: "2024-06-01T00:00:00Z" } })), /report:stamps/u);
  assert.throws(() => assertBackHoldoutReport(bad({ strategyHash: "0".repeat(64) })), /report:candidate/u);
  assert.throws(() => assertBackHoldoutReport(bad({ evalConfig: { ...report.evalConfig, costBpsPerSide: 20 } })), /report:floors/u);
  assert.throws(() => assertBackHoldoutReport(bad({ evalConfig: { ...report.evalConfig, executionDelayBars: 0 } })), /report:floors/u);
  assert.throws(() => assertBackHoldoutReport(bad({ decision: "PROVEN" })));
});

test("end-to-end: the evaluation window is exactly the eval grid (no pre-eval or post-eval bar can enter) and the CLI `check` command accepts the written file", async () => {
  const { file } = await e2e();
  const { dir } = await synced();
  const { d, coverage } = readV3Cache(dir);
  assert.equal(d.startMs + (d.barCount - 1) * HOUR, CRYPTO_V3_PRE2024_EVAL_END_MS, "the grid ends at 2024-05-31T23:00:00Z; the dev window does not exist in it");
  assert.ok(isoOf(d.startMs + d.barCount * HOUR) === "2024-06-01T00:00:00Z");
  const resolved = assertBackHoldoutRequest({ candidate: SEQ308, unsealToken: TOKEN });
  const a = evaluateBackHoldout(d, resolved, coverage);
  const b = JSON.parse(readFileSync(file, "utf8")) as BackHoldoutReport;
  assert.deepEqual(a, b, "re-evaluating the cache reproduces the written report bit-for-bit");
  // a grid that is not exactly the v3 grid is refused
  assert.throws(() => evaluateBackHoldout({ ...d, startMs: d.startMs + HOUR }, resolved, coverage), /CRYPTO_BACK_HOLDOUT:grid/u);
  assert.throws(() => evaluateBackHoldout({ ...d, barCount: d.barCount - 1 }, resolved, coverage), /CRYPTO_BACK_HOLDOUT:grid/u);
  const lines: string[] = [];
  assert.equal(await runBackHoldoutCli(["check", "--file", file], { log: (l) => lines.push(l) }), 0);
  assert.deepEqual(lines, ["crypto back-holdout report aggregate-only: ok"]);
  const tampered = join(tmp(), "t.json");
  writeFileSync(tampered, JSON.stringify({ ...b, proven: true }));
  await assert.rejects(runBackHoldoutCli(["check", "--file", tampered], { log: () => {} }), /report:stamps/u);
  assert.ok(reportLines(b).length >= 8);
  rmSync(tampered, { force: true });
});

test("docs/CRYPTO_PAPER_PICKER.md documents the sealed pre-2024 back-holdout (window, token, zero overlap, late-listed causality, MISSING coverage, one-shot)", () => {
  const doc = readFileSync(new URL("../../docs/CRYPTO_PAPER_PICKER.md", import.meta.url), "utf8");
  for (const needle of [
    "Sealed pre-2024 bear-market back-holdout",
    "2021-01-01T00:00:00Z .. 2024-05-31T23:00:00Z",
    "2020-11-01T00:00:00Z",
    "UNSEAL-CRYPTO-PRE2024-77B6F920",
    "Zero overlap",
    "Late-listed pair causality",
    'delistedCoverage: "MISSING"',
    "One-shot policy",
    "spent for tuning",
    "autoresearch-crypto-v3-pre2024-v1",
    "EXPLORATORY_BACK_HOLDOUT_SUPPORT",
  ])
    assert.ok(doc.includes(needle), needle);
});

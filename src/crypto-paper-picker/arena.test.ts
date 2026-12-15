// Crypto paper arena: 4-strategy roster, BTC-only opt-in (zero drift), single-fetch CLI, rubric, pre-flight refusals, aggregate-only output.
// All synthetic, zero network, zero live calls, zero ledger writes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { assertCryptoArtifactFile } from "../autoresearch-crypto/artifact-check";
import { CRYPTO_V3_PRE2024_WARMUP_START_MS, CRYPTO_V3_TOTAL_BARS } from "../autoresearch-crypto/v3-config";
import { computeCryptoFeatures } from "../autoresearch-crypto/features";
import { assertCryptoAggregateOnly } from "../autoresearch-crypto/ledger";
import { regimeOffSeries, simulateCryptoWindow } from "../autoresearch-crypto/simulator";
import { BTC_ONLY_CORE_WEIGHT, BTC_SLEEVE_MAX, canonicalizeCryptoSpec, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "../autoresearch-crypto/spec";
import { syntheticCandles } from "../autoresearch-crypto/test-fixtures";
import { UNIVERSE_V2 } from "../autoresearch-crypto/universe";
import { buildV3Columnar, writeV3Cache } from "../autoresearch-crypto/v3-sync-cli";
import { NOT_STARTED, SHADOW_COST_BPS, SHADOW_LABEL } from "./arena";
import { blockBootstrapMeans, holmAdjust, overlapReport, quantileSorted, rawTest, type DayRecord, type RawTest } from "./arena-stats";
import { HOLM_FAMILY_SIZE, HOURLY_ROSTER_IDS, assertArenaFloors, assertArenaMarkdownAggregateOnly, assertArenaSummary, ARENA_ROSTER, qualify, renderArenaScoreboard, runArena, STRESS_LABEL, type ArenaSummary } from "./arena";
import { parseArenaArgs, runArenaCli } from "./arena-cli";
import { FIXTURE_INCEPTION_MS, syntheticArenaData } from "./arena-fixtures";
import { CANDIDATE_IDS, FROZEN_CANDIDATES, frozenCandidate, resolveCandidate } from "./candidates";
import { runCli } from "./cli";
import { assertHoldoutRequest } from "./holdout";
import { HOUR_MS, resolveCost, resolveEngine } from "./stamps";
import { fakeCoinbase, syntheticWeeklyBars } from "./test-fixtures";
import { isWeeklyBtcId, WEEKLY_BTC_HASHES } from "./weekly-btc";

const REPO = process.cwd();
const NOW = Date.parse("2026-12-03T12:30:00Z");
const tmp = (): string => mkdtempSync(join(tmpdir(), "arena-"));
const COST = resolveCost(50);
const ENGINE = resolveEngine(COST, 1);
const PAIR_ANYWHERE = /\b[A-Z0-9]{2,10}[-/](?:USD|USDC|USDT|EUR|GBP|BTC|ETH)\b/u;
const OLD_IDS = ["crypto_seq364", "crypto_seq100", "crypto_seq387", "crypto_v2_seq390", "crypto_v2_def_seq308"] as const;
const OLD_HASHES: Record<string, string> = {
  crypto_seq364: "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678",
  crypto_seq100: "bc184b4d8359b5c5ea9496db8fabb04dd4c02596c6e3a8c4ed004d22b536e64f",
  crypto_seq387: "e29c602a0f31ace179d46533ee401b75f5717ff614edec2fb5663ddb8ef90835",
  crypto_v2_seq390: "ae471fa37eea7f5d9a773dad9e17fa51fef4067cfbdcb5f951ee5b7e812415e4",
  crypto_v2_def_seq308: "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8",
};
const NEW_HASHES: Record<string, string> = {
  crypto_btc_trend_cash: "be8dae3d92865c64a41ae0e21eb6f07bee1eef8936a1c31bc5a947c695c5d9d0",
  crypto_btc_core_def_alts: "2c2151f49885b850d51db611a6dce466d097c5a71b83d2a375cae95402bb39a1",
  crypto_dual_mom_majors: "2fb96eae16e78c4ea81cefd09578517b7d11c2576d083557a1e70627b2f342c3",
};
/** Simulation digests of the five pre-existing candidates on the synthetic window, captured on origin/main e7f4823e BEFORE the BTC-only opt-in. */
const OLD_SIM_DIGESTS: Record<string, string> = {
  crypto_seq364: "5b45c510697ce90d",
  crypto_seq100: "6340fb50fc761570",
  crypto_seq387: "ac717665f420bf70",
  crypto_v2_seq390: "10a6c2fb08b995c9",
  crypto_v2_def_seq308: "1dbeacb1cf5a7e86",
};

const fromTo = (d: { startMs: number }, inceptionMs: number, asOfMs: number) => ({ fromBar: (inceptionMs - d.startMs) / HOUR_MS, toBar: (asOfMs - d.startMs) / HOUR_MS });
const simDigest = (id: string, fx = syntheticArenaData()): string => {
  const f = computeCryptoFeatures(fx.data);
  const tr = simulateCryptoWindow(fx.data, f, frozenCandidate(id).spec, ENGINE, fromTo(fx.data, fx.inceptionMs, fx.asOfMs));
  return createHash("sha256").update(JSON.stringify([Array.from(tr.net), Array.from(tr.invested), tr.trades, tr.rebalances, tr.stopExits, tr.costPaid, tr.tradedNotional])).digest("hex").slice(0, 16);
};

let FX: ReturnType<typeof syntheticArenaData> | undefined;
const fx = (): ReturnType<typeof syntheticArenaData> => (FX ??= syntheticArenaData());
const arena = (f = fx()): ArenaSummary => runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, cost: COST, engine: ENGINE, weeklyBtcBars: syntheticWeeklyBars(f.asOfMs) });

/* ------------------------------ roster + candidates ------------------------------ */

test("roster: exactly the five strategies in order; the three new candidates are principled, never dev-tuned, v2, paper-only, never holdout-eligible", () => {
  assert.deepEqual([...ARENA_ROSTER], ["crypto_v2_def_seq308", "crypto_btc_trend_cash", "crypto_btc_core_def_alts", "crypto_dual_mom_majors", "crypto_v2_def_seq308_weekly", "crypto_btc_tiered_weekly", "crypto_btc_voltarget_weekly"]);
  assert.equal(ARENA_ROSTER.length, 7);
  assert.equal(HOLM_FAMILY_SIZE, ARENA_ROSTER.length);
  assert.deepEqual([...CANDIDATE_IDS], [...OLD_IDS, "crypto_btc_trend_cash", "crypto_btc_core_def_alts", "crypto_dual_mom_majors", "crypto_v2_def_seq308_weekly"]);
  assert.equal(FROZEN_CANDIDATES.length, 9);
  for (const [id, hash] of Object.entries(NEW_HASHES)) {
    const c = frozenCandidate(id);
    assert.equal(c.strategyHash, hash);
    assert.equal(hashCryptoSpec(c.spec), hash);
    assert.equal(JSON.stringify(canonicalizeCryptoSpec(c.spec)), JSON.stringify(c.spec), "canonical");
    assert.deepEqual([c.defaultUniverse, c.universe, c.proven, c.delistedCoverage, c.survivorshipDisclosure, c.holdoutEligible, c.exploratory, c.paperOnly], ["v2", "v2", false, "MISSING", true, false, true, true]);
    assert.deepEqual([c.trialSeq, c.sourceRunId, c.devDecision, c.origin], [null, null, "NOT_DEV_TUNED", "PRINCIPLED_PRIOR"]);
    assert.throws(() => assertHoldoutRequest({ candidate: id, confirmUnseal: `UNSEAL-CRYPTO-${hash.slice(0, 8).toUpperCase()}` }), /candidate-not-eligible/u, id);
    assert.equal(resolveCandidate({ candidate: id }).universe, "v2");
  }
});

test("the new specs are exactly the approved parameters", () => {
  const t = frozenCandidate("crypto_btc_trend_cash").spec;
  assert.equal(t.btcCoreWeight, 1);
  assert.equal(t.riskOffBtcWeight, undefined);
  assert.deepEqual(t.regimeFilter, { enabled: true, feature: "btc_dd_720h", threshold: -0.15, breadthThreshold: null, maxBtcDrawdown720h: -0.15, exitOnRegimeOff: true, regimeExitBuffer: 0.05, regimeCooldownBars: 72 });
  assert.deepEqual([t.stop, t.stopCooldownBars, t.rebalanceEveryBars, t.minHoldBars], [{ mode: "trailing", pct: 0.15 }, 72, 336, 240]);
  const c = frozenCandidate("crypto_btc_core_def_alts").spec;
  assert.deepEqual(c.terms, [{ feature: "breakout_336h", weight: 0.75 }, { feature: "vol_168h", weight: -0.5 }]);
  assert.deepEqual([c.btcCoreWeight, c.riskOffBtcWeight, c.topK, c.weighting, c.maxSingleWeight, c.rebalanceEveryBars, c.minHoldBars, c.minRebalanceDelta], [0.5, undefined, 3, "inverse_vol", 0.4, 336, 240, 0.2]);
  assert.deepEqual(c.regimeFilter, { enabled: true, feature: "btc_dd_720h", threshold: -0.12, breadthThreshold: null, maxBtcDrawdown720h: -0.12, exitOnRegimeOff: true, regimeExitBuffer: 0.04, regimeCooldownBars: 48 });
  assert.deepEqual([c.stop, c.stopCooldownBars], [{ mode: "trailing", pct: 0.12 }, 72]);
  const m = frozenCandidate("crypto_dual_mom_majors").spec;
  assert.deepEqual(m.terms, [{ feature: "breakout_720h", weight: 0.5 }, { feature: "downside_vol_168h", weight: -0.5 }, { feature: "rel_btc_720h", weight: 0.5 }]);
  assert.deepEqual([m.btcCoreWeight, m.riskOffBtcWeight, m.topK, m.weighting, m.maxSingleWeight, m.positiveScoreOnly, m.rebalanceEveryBars, m.minHoldBars, m.minRebalanceDelta], [undefined, undefined, 3, "inverse_vol", 0.4, true, 336, 240, 0.2]);
  assert.deepEqual(m.regimeFilter, { enabled: true, feature: "btc_dd_720h", threshold: -0.15, breadthThreshold: 0.4, maxBtcDrawdown720h: -0.15, exitOnRegimeOff: true, regimeExitBuffer: 0.05, regimeCooldownBars: 72 });
  assert.deepEqual([m.stop, m.stopCooldownBars], [{ mode: "trailing", pct: 0.15 }, 72]);
});

test("crypto_v2_def_seq308_weekly: spec is crypto_v2_def_seq308 with ONLY the cadence changed (168 bars), own hash and Dec 3 clock; no biweekly twin (336 bars is the base cadence)", () => {
  const base = frozenCandidate("crypto_v2_def_seq308");
  const w = frozenCandidate("crypto_v2_def_seq308_weekly");
  assert.equal(base.spec.rebalanceEveryBars, 336);
  assert.equal(w.spec.rebalanceEveryBars, 168);
  assert.deepEqual({ ...w.spec, rebalanceEveryBars: 336 }, base.spec, "identical except cadence");
  assert.equal(w.strategyHash, "655c20b4bb60888f2fc5375f31303009a60d6d87715ba1683060add2c5c15fe4");
  assert.equal(hashCryptoSpec(w.spec), w.strategyHash);
  assert.notEqual(w.strategyHash, base.strategyHash);
  assert.deepEqual([w.origin, w.devDecision, w.proven, w.holdoutEligible, w.delistedCoverage, w.forwardStartUtc, w.cadenceVariantOf, w.trialSeq, w.defaultUniverse], ["PRINCIPLED_CADENCE_VARIANT", "NOT_DEV_TUNED", false, false, "MISSING", "2026-12-03T00:00:00Z", "crypto_v2_def_seq308", null, "v2"]);
  assert.equal(new Set(FROZEN_CANDIDATES.map((c) => c.strategyHash)).size, FROZEN_CANDIDATES.length, "every registered hash is unique (a 336-bar copy would collide with the base)");
  assert.throws(() => assertHoldoutRequest({ candidate: w.id, confirmUnseal: `UNSEAL-CRYPTO-${w.strategyHash.slice(0, 8).toUpperCase()}` }), /candidate-not-eligible/u);
  assert.equal(resolveCandidate({ candidate: w.id }).forwardStartUtc, "2026-12-03T00:00:00Z");
  for (const id of [...OLD_IDS, "crypto_btc_trend_cash", "crypto_btc_core_def_alts", "crypto_dual_mom_majors"] as string[]) assert.equal(frozenCandidate(id).forwardStartUtc, undefined, `${id} keeps the default 2026-11-21 clock`);
});

/* ------------------------------ zero drift ------------------------------ */

test("zero drift: all five pre-existing candidates keep their exact hashes, canonical specs (no new keys) and simulation output", () => {
  for (const id of OLD_IDS) {
    const c = frozenCandidate(id);
    assert.equal(c.strategyHash, OLD_HASHES[id]);
    assert.equal(hashCryptoSpec(c.spec), OLD_HASHES[id]);
    assert.equal(JSON.stringify(canonicalizeCryptoSpec(c.spec)), JSON.stringify(c.spec));
    assert.equal(c.spec.btcCoreWeight, undefined);
    assert.notEqual(c.spec.btcCoreWeight, 1, id);
    assert.equal(simDigest(id), OLD_SIM_DIGESTS[id], `${id}: simulation drifted from origin/main`);
  }
  assert.equal(frozenCandidate("crypto_v2_def_seq308").spec.stopCooldownBars, 72);
});

test("spec bounds: btcCoreWeight accepts [0, 0.5] and EXACTLY 1; nothing else; riskOffBtcWeight stays capped at 0.5; hashes of <= 0.5 specs unchanged", () => {
  const base = frozenCandidate("crypto_btc_core_def_alts").spec;
  assert.equal(BTC_SLEEVE_MAX, 0.5);
  assert.equal(BTC_ONLY_CORE_WEIGHT, 1);
  for (const v of [0, 0.25, 0.5, 1]) assert.doesNotThrow(() => validateCryptoSpec({ ...base, btcCoreWeight: v }), String(v));
  for (const v of [-0.01, 0.51, 0.75, 0.99, 1.0001, 1.5, 2, Number.NaN, "1"]) assert.throws(() => validateCryptoSpec({ ...base, btcCoreWeight: v as number }), /btcCoreWeight/u, String(v));
  for (const v of [0.51, 1]) assert.throws(() => validateCryptoSpec({ ...base, regimeFilter: { ...base.regimeFilter, exitOnRegimeOff: false }, riskOffBtcWeight: v }), /riskOffBtcWeight/u, String(v));
  assert.notEqual(hashCryptoSpec({ ...base, btcCoreWeight: 1 }), hashCryptoSpec(base));
});

/* ------------------------------ crypto_btc_trend_cash: BTC when risk-on, cash when risk-off ------------------------------ */

test("crypto_btc_trend_cash: 100% BTC and 0% alts when risk-on, 100% cash when the bear regime trips, never a ranked alt, few trades", () => {
  const { data, inceptionMs, asOfMs } = fx();
  const f = computeCryptoFeatures(data);
  const c = frozenCandidate("crypto_btc_trend_cash");
  const { fromBar, toBar } = fromTo(data, inceptionMs, asOfMs);
  const tr = simulateCryptoWindow(data, f, c.spec, ENGINE, { fromBar, toBar }, { keepWeights: true });
  const b = data.benchmarkIndex;
  const off = regimeOffSeries(f, c.spec.regimeFilter);
  let btcBars = 0;
  let cashBars = 0;
  let sawOffSpan = false;
  for (let t = fromBar; t <= toBar; t += 1) {
    const w = tr.weightsAt!(t);
    const alts = w.reduce((a, x, i) => a + (i === b ? 0 : x), 0);
    assert.equal(alts, 0, `bar ${t}: alts must be exactly 0`);
    assert.ok(w[b]! === 0 || Math.abs(w[b]! - 1) < 1e-9, `bar ${t}: BTC is all-in or flat, got ${w[b]}`);
    if (w[b]! > 0) btcBars += 1;
    else cashBars += 1;
    // once the exit has filled (the bar after the first off bar of a span), the book is cash for as long as the regime stays off
    if (t > fromBar + 2 && off[t] === 1 && off[t - 1] === 1 && off[t - 2] === 1) {
      sawOffSpan = true;
      assert.equal(w[b], 0, `bar ${t}: risk-off must be 100% cash`);
    }
  }
  assert.ok(sawOffSpan && btcBars > 24 * 30 && cashBars > 24 * 5, `btcBars=${btcBars} cashBars=${cashBars}`);
  assert.ok(tr.stopExits >= 1, "the 35% BTC crash trips the 15% trailing stop");
  assert.ok(tr.trades <= 8, `low turnover: ${tr.trades} trades`);
  assert.equal(tr.weightsAt!(fromBar).every((x) => x === 0), true, "fresh USD cash at inception");
});

test("crypto_btc_trend_cash vs buy-and-hold: in a steady uptrend it is invested (return > 0) with a single entry and no rebalance churn", () => {
  const f2 = syntheticArenaData({ btcCrashDay: null, days: 60 });
  const row = arena(f2).roster.find((r) => r.candidateId === "crypto_btc_trend_cash")!;
  assert.equal(row.regime, "RISK_ON");
  assert.equal(row.investedWeightAfter, 1);
  assert.equal(row.cashWeightAfter, 0);
  assert.equal(row.heldCountAfter, 1);
  assert.equal(row.stopExitCount, 0);
  assert.ok(row.forwardReturn > 0);
  assert.ok(row.tradeCount <= 2, `trades ${row.tradeCount}`);
});

/* ------------------------------ arena evaluation ------------------------------ */

test("arena: five rows in roster order with every approved field, honesty stamps, benchmark multiples, deterministic", () => {
  const a = arena();
  const b = arena();
  assert.deepEqual(a, b, "deterministic");
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.deepEqual(a.roster.map((r) => r.candidateId), [...ARENA_ROSTER]);
  assert.equal(a.forwardDaysTracked, 120);
  assert.equal(a.forwardBarsTracked, 2880);
  assert.equal(a.inceptionBarUtc, "2026-11-21T00:00:00Z");
  assert.equal(a.asOfBarUtc, "2027-03-21T00:00:00Z");
  assert.ok(a.btcMultiple > 0 && a.ewMultiple > 0);
  assert.deepEqual([a.proven, a.liveReady, a.delistedCoverage, a.survivorshipDisclosure, a.dryRun, a.zeroLiveOrders, a.paperOnly, a.exploratory], [false, false, "MISSING", true, true, true, true, true]);
  assert.deepEqual([a.engine.costBpsPerSide, a.engine.executionDelayBars, a.engine.costSensitivityOnly], [50, 1, false]);
  const keys = ["candidateId", "strategyHash", "regime", "investedWeightAfter", "cashWeightAfter", "heldCountAfter", "forwardStartUtc", "forwardDaysTracked", "forwardReturn", "excessBtcReturn", "excessEwReturn", "maxDrawdown", "investedDays", "hasUpRegime", "btcMultiple", "btcMaxDrawdown", "btcTrendCashReturn", "excessReturnVsBtcTrendCash", "baseline", "bootstrap", "tradeCount", "rebalanceCount", "stopExitCount", "totalFeeFraction", "qualificationStatus", "proven", "liveReady", "delistedCoverage", "survivorshipDisclosure", "shadow90"];
  for (const r of a.roster) {
    assert.deepEqual(Object.keys(r).sort(), (isWeeklyBtcId(r.candidateId) ? [...keys, "costBpsPerSide", "feeBpsPerSide", "slippageBpsPerSide"] : keys).sort());
    assert.deepEqual([r.proven, r.liveReady, r.delistedCoverage, r.survivorshipDisclosure], [false, false, "MISSING", true]);
    assert.ok(Math.abs(r.investedWeightAfter + r.cashWeightAfter - 1) < 1e-6);
    assert.ok(r.maxDrawdown >= 0 && r.totalFeeFraction >= 0);
  }
  assert.deepEqual(a.roster.map((r) => r.strategyHash), [...ARENA_ROSTER].map((id) => (isWeeklyBtcId(id) ? WEEKLY_BTC_HASHES[id] : frozenCandidate(id).strategyHash)));
  assert.deepEqual(a.roster.map((r) => r.forwardStartUtc), ["2026-11-21T00:00:00Z", "2026-11-21T00:00:00Z", "2026-11-21T00:00:00Z", "2026-11-21T00:00:00Z", "2026-12-03T00:00:00Z", "2026-12-06T00:00:00Z", "2026-12-06T00:00:00Z"], "existing clocks unchanged; the cadence variant starts Dec 3; the weekly BTC strategies Dec 6");
  assert.deepEqual(a.roster.map((r) => r.forwardDaysTracked), [120, 120, 120, 120, 108, 105, 105]);
  assert.equal(a.holmFamilySize, ARENA_ROSTER.length);
  assert.deepEqual(a.benchmarks.usdCashMultiple, 1);
  assert.equal(a.benchmarks.btcBuyAndHoldMultiple, a.btcMultiple);
  const base = a.roster.find((r) => r.candidateId === "crypto_btc_trend_cash")!;
  assert.equal(a.benchmarks.btcTrendCashMultiple, Math.round((1 + base.forwardReturn) * 1e6) / 1e6);
  for (const r of a.roster.filter((x) => !isWeeklyBtcId(x.candidateId))) {
    assert.equal(r.bootstrap.holmFamilySize, ARENA_ROSTER.length);
    assert.ok(r.bootstrap.nDays >= 1 && r.bootstrap.blockDays === 6 && r.bootstrap.resamples === 1000);
    assert.ok(r.investedDays >= 0 && r.investedDays <= Math.ceil(r.forwardDaysTracked) + 1);
    assert.ok(JSON.stringify(r).indexOf("NaN") < 0 && JSON.stringify(r).indexOf("null") < 0, "no NaN / null leaks");
  }
  assert.equal(base.baseline, "BTC_BUY_AND_HOLD_AND_USD_CASH");
  assert.equal(a.roster[0]!.baseline, "crypto_btc_trend_cash");
  assert.equal(a.roster[0]!.btcTrendCashReturn, base.forwardReturn, "same-start baseline is the baseline's own run");
  assert.deepEqual(a.roster.map((r) => r.bootstrap.holmRank).sort(), [1, 2, 3, 4, 5, 6, 7]);
});

test("arena rows equal the standalone paper-picker replay of each strategy (same engine, same numbers)", async () => {
  const f = fx();
  const a = arena(f);
  const { runCryptoPaperPicker } = await import("./picker");
  for (const r of a.roster.filter((x) => !isWeeklyBtcId(x.candidateId))) {
    const run = runCryptoPaperPicker({ data: f.data, candidate: resolveCandidate({ candidate: r.candidateId }), asOfMs: f.asOfMs, inceptionMs: Date.parse(r.forwardStartUtc), cost: COST, engine: ENGINE, dryRun: true });
    assert.equal(r.forwardReturn, Math.round((run.summary.equityMultiple - 1) * 1e6) / 1e6, r.candidateId);
    assert.deepEqual([r.regime, r.heldCountAfter, r.tradeCount, r.rebalanceCount, r.stopExitCount], [run.summary.regime, run.summary.heldCountAfter, run.summary.tradeCount, run.summary.rebalanceCount, run.summary.stopExitCount]);
  }
});

test("locked two-stage rubric: every transition, and nothing is ever proven or live-ready", () => {
  const ok = { forwardDaysTracked: 100, investedDays: 40, hasUpRegime: true, excessReturnVsBtcTrendCash: 0, maxDrawdown: 0.1, btcMaxDrawdown: 0.3, holmLower95: 0.001 };
  assert.equal(qualify({ ...ok, forwardDaysTracked: 89.99 }), "PROVISIONAL_INSUFFICIENT_DAYS");
  assert.equal(qualify({ ...ok, forwardDaysTracked: 11, investedDays: 0, excessReturnVsBtcTrendCash: -5 }), "PROVISIONAL_INSUFFICIENT_DAYS");
  assert.equal(qualify({ ...ok, investedDays: 19 }), "INSUFFICIENT_EXPOSURE_EXTEND");
  assert.equal(qualify({ ...ok, investedDays: 19, forwardDaysTracked: 400 }), "INSUFFICIENT_EXPOSURE_EXTEND", "exposure is checked first at 180+ days too");
  assert.equal(qualify({ ...ok, investedDays: 20 }), "SURVIVED_90D_TRACKING");
  assert.equal(qualify({ ...ok, excessReturnVsBtcTrendCash: -0.1 }), "SURVIVED_90D_TRACKING", "exactly -10% is not yet eliminated");
  assert.equal(qualify({ ...ok, excessReturnVsBtcTrendCash: -0.1001 }), "ELIMINATED_90D");
  assert.equal(qualify({ ...ok, maxDrawdown: 0.3 }), "SURVIVED_90D_TRACKING", "equal to BTC max drawdown survives");
  assert.equal(qualify({ ...ok, maxDrawdown: 0.3001 }), "ELIMINATED_90D");
  assert.equal(qualify({ ...ok, forwardDaysTracked: 179.99, holmLower95: 5 }), "SURVIVED_90D_TRACKING", "no promotion before 180 days");
  assert.equal(qualify({ ...ok, forwardDaysTracked: 180, excessReturnVsBtcTrendCash: -0.2 }), "ELIMINATED_90D");
  assert.equal(qualify({ ...ok, forwardDaysTracked: 180, hasUpRegime: false }), "EXTEND_NEEDS_UP_REGIME");
  assert.equal(qualify({ ...ok, forwardDaysTracked: 180 }), "PAPER_PROMOTION_ELIGIBLE");
  assert.equal(qualify({ ...ok, forwardDaysTracked: 180, holmLower95: 0 }), "FAILED_180D_PROMOTION");
  assert.equal(qualify({ ...ok, forwardDaysTracked: 180, holmLower95: -0.001 }), "FAILED_180D_PROMOTION");
  // arena level: short window -> provisional for everyone; the weekly variant has fewer days than the rest
  const short = arena(syntheticArenaData({ days: 30 }));
  assert.ok(short.roster.every((r) => r.qualificationStatus === "PROVISIONAL_INSUFFICIENT_DAYS"));
  const long = arena(syntheticArenaData({ days: 120, btcCrashDay: 105, slope: 0.0001 }));
  for (const r of long.roster) assert.ok(r.forwardDaysTracked >= 90 && r.qualificationStatus !== "PROVISIONAL_INSUFFICIENT_DAYS" && r.proven === false && r.liveReady === false, r.candidateId);
  const flipped = long.roster[0]!.qualificationStatus === "ELIMINATED_90D" ? "SURVIVED_90D_TRACKING" : "ELIMINATED_90D";
  assert.throws(() => assertArenaSummary({ ...long, roster: long.roster.map((r, i) => (i === 0 ? { ...r, qualificationStatus: flipped } : r)) }), /rubric/u);
  assert.throws(() => assertArenaSummary({ ...long, holmFamilySize: 4 }), /benchmarks-v2/u);
  assert.throws(() => assertArenaSummary({ ...long, roster: long.roster.map((r, i) => (i === 4 ? { ...r, forwardStartUtc: "2026-11-21T00:00:00Z" } : r)) }), /forward-start/u);
  assert.throws(() => assertArenaSummary({ ...long, roster: long.roster.map((r, i) => (i === 0 ? { ...r, bootstrap: { ...r.bootstrap, holmLower95: Number.NaN } } : r)) }), /nan|bootstrap/u);
});

test("arena statistics: deterministic block bootstrap, Holm over ALL registered strategies, degenerate all-cash series, overlap report without NaN", () => {
  const xs = Array.from({ length: 60 }, (_x, i) => 0.002 + 0.01 * Math.sin(i));
  const a = blockBootstrapMeans(xs, "seed|a");
  assert.deepEqual(Array.from(a), Array.from(blockBootstrapMeans(xs, "seed|a")));
  assert.notDeepEqual(Array.from(a), Array.from(blockBootstrapMeans(xs, "seed|b")));
  assert.equal(a.length, 1000);
  assert.ok(a.every((x, i) => i === 0 || a[i - 1]! <= x), "sorted");
  const trueMean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(quantileSorted(a, 0.5) - trueMean) < 0.003);
  // a clearly positive series: tiny p, positive CI and Holm bound
  const pos = rawTest([{ daily: xs.map((x) => x + 0.05), seed: "pos" }]);
  assert.ok(pos.pValue < 0.01 && pos.ci95.lower > 0 && pos.meanDailyExcess > 0.04);
  // degenerate: both strategies in 100% cash for every day -> exactly neutral, zero NaN
  const zero = rawTest([{ daily: new Array<number>(40).fill(0), seed: "zero" }]);
  assert.deepEqual([zero.meanDailyExcess, zero.pValue, zero.ci95.lower, zero.ci95.upper], [0, 1, 0, 0]);
  const hz = holmAdjust([zero]);
  assert.deepEqual(hz[0], { holmRank: 1, holmPValue: 1, holmLower95: 0 });
  const empty = rawTest([{ daily: [], seed: "e" }]);
  assert.deepEqual([empty.nDays, empty.pValue, empty.meanDailyExcess], [0, 1, 0]);
  assert.ok([zero, empty, pos].every((t) => Object.values(t.ci95).every(Number.isFinite)));
  // two-series (beat BOTH baselines): p = max p, lower = min lower
  const both = rawTest([{ daily: xs.map((x) => x + 0.05), seed: "b1" }, { daily: new Array<number>(60).fill(0), seed: "b2" }]);
  assert.equal(both.pValue, 1);
  assert.equal(both.ci95.lower, 0);
  // Holm step-down with m = 6: adjusted p = max over ranks of (m - rank + 1) * p, capped at 1, monotone; alpha_j = 0.05 / (m - rank + 1)
  const mk = (p: number, mean: number): RawTest => ({ nDays: 10, meanDailyExcess: mean, pValue: p, ci95: { lower: 0, upper: 0 }, means: [Float64Array.from([-1, 0, 1, 2, 3, 4, 5, 6, 7, 8])] });
  const six = holmAdjust([mk(0.04, 1), mk(0.001, 1), mk(0.5, 1), mk(0.01, 1), mk(0.2, 1), mk(0.03, 1)]);
  assert.deepEqual(six.map((h) => h.holmRank), [4, 1, 6, 2, 5, 3]);
  assert.deepEqual(six.map((h) => h.holmPValue), [0.12, 0.006, 0.5, 0.05, 0.4, 0.12]);
  assert.ok(six.every((h) => Number.isFinite(h.holmLower95)));
  assert.equal(six[1]!.holmLower95, quantileSorted(Float64Array.from([-1, 0, 1, 2, 3, 4, 5, 6, 7, 8]), 0.05 / 6), "rank 1 uses alpha / m");
  assert.equal(six[2]!.holmLower95, quantileSorted(Float64Array.from([-1, 0, 1, 2, 3, 4, 5, 6, 7, 8]), 0.05), "last rank uses alpha");
  // overlap: zero-variance cash series -> correlation null + note, shared cash 100% + warning, never NaN
  const day = (n: number, ret: number, cash: boolean): [number, number, boolean] => [n, ret, cash];
  const rec = (rows: Array<[number, number, boolean]>): DayRecord => ({ returns: new Map(rows.map(([d, r]) => [d, r])), cash: new Map(rows.map(([d, , c]) => [d, c])) });
  const cashRows = Array.from({ length: 10 }, (_x, i) => day(i, 0, true));
  const movers = Array.from({ length: 10 }, (_x, i) => day(i, 0.01 * (i % 3), false));
  const mixed = Array.from({ length: 10 }, (_x, i) => day(i + 5, 0.01 * ((i + 1) % 4), i % 2 === 0));
  const rep = overlapReport(["a", "b", "c", "d"], [rec(cashRows), rec(cashRows), rec(movers), rec(mixed)]);
  const ab = rep.matchups.find((p) => p.a === "a" && p.b === "b")!;
  assert.deepEqual([ab.overlapDays, ab.sharedCashDayFraction, ab.dailyReturnCorrelation, ab.note], [10, 1, null, "ZERO_VARIANCE"]);
  assert.match(ab.warning!, /NOT independent confirmations/u);
  const ac = rep.matchups.find((p) => p.a === "a" && p.b === "c")!;
  assert.deepEqual([ac.sharedCashDayFraction, ac.dailyReturnCorrelation, ac.note], [0, null, "ZERO_VARIANCE"]);
  const cd = rep.matchups.find((p) => p.a === "c" && p.b === "d")!;
  assert.equal(cd.overlapDays, 5);
  assert.ok(cd.dailyReturnCorrelation !== null && cd.dailyReturnCorrelation >= -1 && cd.dailyReturnCorrelation <= 1 && cd.sharedCashDayFraction === 0);
  assert.equal(rep.matchups.length, 6);
  assert.deepEqual([rep.allCashDays, rep.allCashOverlapDays, rep.allCashDayFraction], [0, 5, 0]);
  assert.equal(rep.warnings.length, 1);
  assert.equal(JSON.stringify(rep).includes("NaN"), false);
  const none = overlapReport(["a", "b"], [rec([day(1, 0, true)]), rec([day(2, 0, true)])]);
  assert.deepEqual([none.matchups[0]!.note, none.matchups[0]!.sharedCashDayFraction, none.allCashDayFraction], ["NO_OVERLAP", null, null]);
});

test("arena overlap + Markdown: banner when strategies share the cash breaker; stays aggregate-only (no pair names, no prices)", () => {
  const f = syntheticArenaData({ days: 120, btcCrashDay: 60, slope: 0.0003 });
  const a = arena(f);
  assert.equal(a.overlapReport.matchups.length, 21);
  assert.equal(a.overlapReport.strategies, 7);
  for (const p of a.overlapReport.matchups) assert.ok(p.overlapDays >= 1 && (p.sharedCashDayFraction === null || p.sharedCashDayFraction <= 1));
  const md = renderArenaScoreboard(a);
  assert.doesNotThrow(() => assertArenaMarkdownAggregateOnly(md));
  assert.match(md, /### Regime \/ position overlap/u);
  assert.match(md, /All-strategies-in-cash day fraction/u);
  assert.match(md, /Any code or parameter edit requires a NEW strategy id and resets its forward clock/u);
  assert.match(md, /\| crypto_v2_def_seq308_weekly \| 655c20b4 \| 2026-12-03 \|/u);
  assert.doesNotMatch(md, /\bnull\b(?! \()|NaN/u);
  // a long calm window with a late crash: strategies that sit out the same bear regime are flagged as NOT independent
  const calm = arena(syntheticArenaData({ days: 120, btcCrashDay: 10, slope: 0.00005 }));
  const warnedPairs = calm.overlapReport.matchups.filter((p) => p.warning).length;
  assert.equal(calm.overlapReport.warnings.length, warnedPairs);
  if (warnedPairs) assert.match(renderArenaScoreboard(calm), /WARNING: .*NOT independent confirmations/u);
});

/* ------------------------------ pre-flight refusals ------------------------------ */

test("floors: cost < 50 bps (even as a sensitivity view), execution delay < 1 (and > 1), and tampered engines are refused", () => {
  assert.doesNotThrow(() => assertArenaFloors(50, 1));
  assert.throws(() => assertArenaFloors(49.99, 1), /arena-cost-below-50/u);
  assert.throws(() => assertArenaFloors(35, 1, true), /arena-cost-below-50/u);
  assert.throws(() => assertArenaFloors(50, 1, true), /arena-cost-below-50/u);
  assert.throws(() => assertArenaFloors(50, 0), /arena-execution-delay-below-1/u);
  assert.throws(() => assertArenaFloors(50, -1), /arena-execution-delay-below-1/u);
  assert.throws(() => assertArenaFloors(50, 1.5), /arena-execution-delay-below-1/u);
  assert.throws(() => assertArenaFloors(50, 2), /must-be-1/u);
  const f = fx();
  const sens = resolveCost(40, true);
  assert.throws(() => runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, cost: sens, engine: resolveEngine(sens, 1) }), /arena-cost-below-50/u);
  assert.throws(() => runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, cost: COST, engine: { ...ENGINE, executionDelayBars: 0 } }), /execution-delay/u);
  assert.throws(() => runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, cost: COST, engine: { ...ENGINE, costBpsPerSide: 60 } }), /engine-cost-mismatch/u);
  assert.throws(() => runArena({ data: f.data, asOfMs: f.inceptionMs, inceptionMs: f.inceptionMs, cost: COST, engine: ENGINE }), /as-of-not-after-inception/u);
  assert.throws(() => runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs - HOUR_MS, cost: COST, engine: ENGINE }), /inception-before-paper-zone/u);
  assert.throws(() => runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, notionalUsd: 5, cost: COST, engine: ENGINE }), /notional-usd/u);
});

async function run(args: string[], fake = fakeCoinbase({ pairs: UNIVERSE_V2 })): Promise<{ lines: string[]; fake: ReturnType<typeof fakeCoinbase> }> {
  const lines: string[] = [];
  await runArenaCli(args, { fetchImpl: fake.fetchImpl, sleep: fake.sleep, nowMs: NOW, repoRoot: REPO, log: (l) => lines.push(l) });
  return { lines, fake };
}

test("CLI pre-flight refusals happen before any network call: cost < 50, delay < 1 or > 1, repo-inside out-dir, v3 cache inside repo, live flags, dry-run false, bad args", async () => {
  const base = tmp();
  const fake = fakeCoinbase({ pairs: UNIVERSE_V2 });
  const o = join(base, "o");
  await assert.rejects(run(["run", "--out-dir", o, "--cost-bps", "49"], fake), /arena-cost-below-50/u);
  await assert.rejects(run(["run", "--out-dir", o, "--cost-bps", "10"], fake), /arena-cost-below-50/u);
  await assert.rejects(run(["run", "--out-dir", o, "--execution-delay-bars", "0"], fake), /arena-execution-delay-below-1/u);
  await assert.rejects(run(["run", "--out-dir", o, "--execution-delay-bars", "2"], fake), /must-be-1/u);
  await assert.rejects(run(["run", "--out-dir", o, "--execution-delay-bars", "1.5"], fake), /arena-execution-delay-below-1/u);
  await assert.rejects(run(["run", "--out-dir", join(REPO, "arena-out")], fake), /inside-repo/u);
  await assert.rejects(run(["run", "--out-dir", REPO], fake), /inside-repo/u);
  await assert.rejects(run(["run", "--out-dir", o, "--v3-cache-dir", join(REPO, "v3-cache")], fake), /inside-repo/u);
  await assert.rejects(run(["run", "--out-dir", o, "--dry-run", "false"], fake), /arena-is-dry-run-only/u);
  await assert.rejects(run(["run", "--out-dir", o, "--cost-bps", "1e2"], fake), /not-a-plain-decimal/u);
  await assert.rejects(run(["run", "--out-dir", o, "--notional-usd", "-5"], fake), /not-a-plain-decimal/u);
  await assert.rejects(run(["run", "--out-dir", o, "--as-of", "2026-11-30"], fake), /CRYPTO_PAPER/u);
  await assert.rejects(run(["run", "--out-dir", o, "--as-of", "2026-12-03T12:00:00Z"], fake), /as-of-incomplete-hour/u);
  await assert.rejects(run(["run", "--out-dir", o, "--inception", "2026-11-20T23:00:00Z"], fake), /inception-before-paper-zone/u);
  await assert.rejects(run(["run", "--out-dir", o, "--v3-cache-dir", join(base, "no-such-cache")], fake), /cache-missing/u);
  for (const flag of ["--live", "--broker", "--api-key", "--place-orders", "--proven", "--live-ready", "--secret", "--promote"]) assert.throws(() => parseArenaArgs(["run", "--out-dir", "x", flag]), /live-or-promotion-flag/u, flag);
  assert.throws(() => parseArenaArgs(["run", "--candidate", "crypto_seq364"]), /unknown-flag/u);
  assert.throws(() => parseArenaArgs(["run", "--out-dir", "a", "--out-dir", "b"]), /duplicate-flag/u);
  assert.throws(() => parseArenaArgs(["sync"]), /arena-usage/u);
  assert.equal(fake.calls.length, 0, "nothing was fetched");
  assert.ok(!existsSync(join(REPO, "arena-out")) && !existsSync(o));
});

/* ------------------------------ CLI end to end ------------------------------ */

const ledgerDigest = (): string => {
  const h = createHash("sha256");
  for (const f of readdirSync(join(REPO, "crypto-paper-ledger")).sort()) h.update(f).update(readFileSync(join(REPO, "crypto-paper-ledger", f)));
  return h.digest("hex");
};

test("CLI run: ONE fetch for all five strategies, two aggregate-only 0600 files outside the repo, committed ledger untouched, stdout leaks nothing", async () => {
  const before = ledgerDigest();
  const out = join(tmp(), "arena");
  const { lines, fake } = await run(["run", "--out-dir", out]);
  const single = fakeCoinbase({ pairs: UNIVERSE_V2 });
  await runCli(["run", "--out-dir", join(tmp(), "one"), "--candidate", "crypto_v2_def_seq308"], { fetchImpl: single.fetchImpl, sleep: single.sleep, nowMs: NOW, repoRoot: REPO, log: () => undefined });
  assert.ok(fake.calls.length > 0);
  assert.equal(fake.calls.length, single.calls.length, "the arena fetches the window exactly once (same requests as ONE single-strategy run)");
  const files = readdirSync(out).sort();
  assert.deepEqual(files, ["arena-scoreboard-20261203T110000Z.md", "arena-summary-20261203T110000Z.json"]);
  for (const f of files) assert.equal(statSync(join(out, f)).mode & 0o777, 0o600, f);
  assert.equal(statSync(out).mode & 0o777, 0o700);
  const stdout = lines.join("\n");
  assert.match(stdout, /^PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  for (const id of ARENA_ROSTER) assert.match(stdout, new RegExp(`${id} hash=`, "u"));
  const jsonText = readFileSync(join(out, files[1]!), "utf8");
  const md = readFileSync(join(out, files[0]!), "utf8");
  for (const text of [stdout, jsonText, md]) {
    assert.doesNotMatch(text, PAIR_ANYWHERE);
    for (const p of UNIVERSE_V2) assert.ok(!text.includes(p), `leaks ${p}`);
    assert.doesNotMatch(text, /referenceClose|estQuantity|stopLevel|"pair"|"picks"/u);
  }
  const summary = JSON.parse(jsonText) as ArenaSummary;
  assert.equal(summary.roster.length, ARENA_ROSTER.length);
  assert.equal(summary.stressReference, undefined);
  assert.equal(ledgerDigest(), before, "committed crypto-paper-ledger untouched");
  assert.equal(existsSync(join(REPO, "crypto-paper-ledger", "arena-summary-20261203T110000Z.json")), false);
  // gates
  const checked: string[] = [];
  assert.equal(await runArenaCli(["check", "--dir", out], { log: (l) => checked.push(l) }), 0);
  assert.match(checked[0]!, /aggregate-only: ok/u);
  assertAutoresearchArtifactAggregateOnly(summary);
  assertCryptoAggregateOnly(summary);
  assert.equal(assertCryptoArtifactFile(join(out, files[1]!)), 1);
  assert.doesNotThrow(() => assertArenaMarkdownAggregateOnly(md));
});

test("CLI check rejects tampered output: proven true, a pair name, a mismatched status, extra files", async () => {
  const out = join(tmp(), "arena");
  await run(["run", "--out-dir", out]);
  const [md, js] = readdirSync(out).sort() as [string, string];
  const goodJson = readFileSync(join(out, js), "utf8");
  const goodMd = readFileSync(join(out, md), "utf8");
  const check = (): Promise<number> => runArenaCli(["check", "--dir", out], { log: () => undefined });
  writeFileSync(join(out, js), goodJson.replace('"proven": false', '"proven": true'));
  await assert.rejects(check(), /stamp:proven/u);
  writeFileSync(join(out, js), goodJson.replace(/"venue": "[^"]+"/u, '"venue": "ETH-USD"'));
  await assert.rejects(check(), /stamp:venue|pair-symbol/u);
  writeFileSync(join(out, js), goodJson.replace(/"qualificationStatus": "[A-Z_]+"/u, '"qualificationStatus": "RUBRIC_MET_PENDING_HUMAN_REVIEW"'));
  await assert.rejects(check(), /rubric|qualification/u);
  writeFileSync(join(out, js), goodJson);
  writeFileSync(join(out, md), `${goodMd}\nETH-USD held\n`);
  await assert.rejects(check(), /pair-symbol/u);
  writeFileSync(join(out, md), goodMd.replace("proven: false, liveReady: false", "proven: true, liveReady: false"));
  await assert.rejects(check(), /status-upgrade|stamps/u);
  writeFileSync(join(out, md), goodMd);
  assert.equal(await check(), 0);
  writeFileSync(join(out, "pick-sheet-20261203T110000Z.json"), "{}");
  await assert.rejects(check(), /unexpected-files/u);
});

test("scoreboard Markdown: side-by-side table of all five strategies, benchmarks, honest rubric, stamps, no stress table without a v3 cache", () => {
  const md = renderArenaScoreboard(arena());
  assert.match(md, /^# PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  for (const id of ARENA_ROSTER) assert.match(md, new RegExp(`\\| ${id} \\|`, "u"));
  assert.match(md, /BTC buy-and-hold \d+\.\d{4}x; USD cash 1\.0000x; crypto_btc_trend_cash baseline \d+\.\d{4}x; equal-weight universe \d+\.\d{4}x/u);
  assert.match(md, /Under 90 forward days every strategy is PROVISIONAL_INSUFFICIENT_DAYS/u);
  assert.match(md, /Stage 1, 90-day ELIMINATION round/u);
  assert.match(md, /Stage 2, 180-day PAPER promotion/u);
  assert.match(md, /explicit human governance approval/u);
  assert.match(md, /proven: false, liveReady: false/u);
  assert.doesNotMatch(md, new RegExp(STRESS_LABEL, "u"));
  assert.doesNotThrow(() => assertArenaMarkdownAggregateOnly(md));
  for (const bad of ["BTC-USD", "SOL/USD", "ticker", "$1,234.00", "liveReady: true", "LIVE_READY"]) assert.throws(() => assertArenaMarkdownAggregateOnly(`${md}\n${bad}\n`), /arena-markdown/u, bad);
});

/* ------------------------------ optional v3 reference-only stress table ------------------------------ */

test("--v3-cache-dir: adds a clearly labelled IN_SAMPLE_OR_SPENT_REFERENCE_ONLY table, never proven, never modifies the cache, stays aggregate-only", async () => {
  const cache = join(tmp(), "v3");
  const built = buildV3Columnar({ candlesByPair: syntheticCandles({ pairs: UNIVERSE_V2, bars: CRYPTO_V3_TOTAL_BARS, startMs: CRYPTO_V3_PRE2024_WARMUP_START_MS, seed: 5 }).candlesByPair });
  writeV3Cache(cache, built);
  const digest = (): string => createHash("sha256").update(readFileSync(join(cache, "manifest.json"))).update(readFileSync(join(cache, "columns.bin"))).digest("hex");
  const before = digest();
  const mtimes = readdirSync(cache).map((f) => statSync(join(cache, f)).mtimeMs);
  const out = join(tmp(), "arena");
  const { lines } = await run(["run", "--out-dir", out, "--v3-cache-dir", cache]);
  assert.equal(digest(), before, "v3 cache unchanged");
  assert.deepEqual(readdirSync(cache).map((f) => statSync(join(cache, f)).mtimeMs), mtimes);
  const summary = JSON.parse(readFileSync(join(out, "arena-summary-20261203T110000Z.json"), "utf8")) as ArenaSummary;
  const s = summary.stressReference!;
  assert.equal(s.label, "IN_SAMPLE_OR_SPENT_REFERENCE_ONLY");
  assert.equal(s.referenceOnly, true);
  assert.deepEqual(s.rows.map((r) => r.candidateId), [...HOURLY_ROSTER_IDS], "the weekly BTC strategies have no 1h stress row");
  assert.deepEqual(s.window, { from: "2021-01-01T00:00:00Z", to: "2024-05-31T23:00:00Z" });
  for (const r of s.rows) assert.deepEqual(r.annual.map((a) => a.period), ["2021", "2022", "2023", "2024"]);
  assert.ok(s.evalConfig.costBpsPerSide >= 50 && s.evalConfig.executionDelayBars >= 1);
  assert.deepEqual([summary.proven, summary.liveReady], [false, false]);
  assert.doesNotMatch(JSON.stringify(summary), /"decision"|SUPPORT|"proven": true/u);
  const md = readFileSync(join(out, "arena-scoreboard-20261203T110000Z.md"), "utf8");
  assert.match(md, /### Historical stress test \(IN_SAMPLE_OR_SPENT_REFERENCE_ONLY\)/u);
  assert.match(md, /already spent for crypto_v2_def_seq308/u);
  assert.doesNotMatch(lines.join("\n") + md, PAIR_ANYWHERE);
  assert.equal(await runArenaCli(["check", "--dir", out], { log: () => undefined }), 0);
  assert.throws(() => assertArenaSummary({ ...summary, stressReference: { ...s, label: "OUT_OF_SAMPLE_PROOF" } }), /stress-label/u);
  // a corrupted cache fails closed (hash check), before any fetch
  const bin = join(cache, "columns.bin");
  chmodSync(bin, 0o600);
  const raw = readFileSync(bin);
  raw[100] = raw[100]! ^ 0xff;
  writeFileSync(bin, raw);
  const fake = fakeCoinbase({ pairs: UNIVERSE_V2 });
  await assert.rejects(run(["run", "--out-dir", join(tmp(), "x"), "--v3-cache-dir", cache], fake), /cache-content-hash/u);
  assert.equal(fake.calls.length, 0);
});

test("the fixture inception is the paper inception (guards the synthetic window)", () => {
  assert.equal(FIXTURE_INCEPTION_MS, Date.parse("2026-11-21T00:00:00Z"));
  mkdirSync(tmp(), { recursive: true });
});

/* ------------------------------ weekly BTC strategies in the arena: mixed clocks, NOT_STARTED_YET, NaN fail-closed ------------------------------ */

const FIVE = ["crypto_v2_def_seq308", "crypto_btc_trend_cash", "crypto_btc_core_def_alts", "crypto_dual_mom_majors", "crypto_v2_def_seq308_weekly"] as const;

test("zero drift: the five existing arena strategies keep ids, hash prefixes, specs, clocks and cost keys; rows equal the pre-change engine output", () => {
  assert.deepEqual([...ARENA_ROSTER].slice(0, 5), [...FIVE]);
  const prefixes = ["77b6f920", "be8dae3d", "2c2151f4", "2fb96eae", "655c20b4"];
  FIVE.forEach((id, i) => {
    const c = frozenCandidate(id);
    assert.ok(c.strategyHash.startsWith(prefixes[i]!), id);
    assert.equal(hashCryptoSpec(c.spec), c.strategyHash);
    assert.equal(c.forwardStartUtc, id === "crypto_v2_def_seq308_weekly" ? "2026-12-03T00:00:00Z" : undefined, `${id} keeps its clock`);
  });
  assert.equal(frozenCandidate("crypto_v2_def_seq308_weekly").spec.rebalanceEveryBars, 168);
  const a = arena();
  for (const id of FIVE) {
    const r = a.roster.find((x) => x.candidateId === id)!;
    assert.deepEqual([r.costBpsPerSide, r.feeBpsPerSide, r.slippageBpsPerSide], [undefined, undefined, undefined], "1h-engine rows carry no weekly cost keys");
    assert.notEqual(r.qualificationStatus, NOT_STARTED);
  }
  assert.deepEqual(a.roster.slice(0, 5).map((r) => r.forwardStartUtc), ["2026-11-21T00:00:00Z", "2026-11-21T00:00:00Z", "2026-11-21T00:00:00Z", "2026-11-21T00:00:00Z", "2026-12-03T00:00:00Z"]);
});

test("weekly BTC rows: registered with frozen hashes, Dec 6 clock, 60 bps (50 fee + 10 slippage), never proven, never holdout-eligible, in the Holm family of 7", () => {
  const a = arena();
  assert.equal(a.holmFamilySize, 7);
  for (const id of ["crypto_btc_tiered_weekly", "crypto_btc_voltarget_weekly"] as const) {
    const r = a.roster.find((x) => x.candidateId === id)!;
    assert.equal(r.strategyHash, WEEKLY_BTC_HASHES[id]);
    assert.deepEqual([r.forwardStartUtc, r.costBpsPerSide, r.feeBpsPerSide, r.slippageBpsPerSide, r.proven, r.liveReady, r.delistedCoverage, r.survivorshipDisclosure, r.baseline], ["2026-12-06T00:00:00Z", 60, 50, 10, false, false, "MISSING", true, "crypto_btc_trend_cash"]);
    assert.equal(r.bootstrap.holmFamilySize, 7);
    assert.equal(r.bootstrap.nDays, 105);
    assert.equal(r.forwardDaysTracked, 105);
    assert.ok(Number.isFinite(r.bootstrap.holmLower95) && r.bootstrap.pValue > 0 && r.qualificationStatus !== NOT_STARTED);
    assert.ok(r.cashWeightAfter + r.investedWeightAfter > 0.999999 && r.cashWeightAfter + r.investedWeightAfter < 1.000001);
    assert.equal((CANDIDATE_IDS as readonly string[]).includes(id), false, "not a 1h-engine candidate: never in crypto-paper-picker.yml");
  }
  assert.equal(a.overlapReport.strategies, 7);
  assert.equal(a.overlapReport.matchups.length, 21);
  assert.equal(a.overlapReport.matchups.filter((p) => p.a === "crypto_btc_trend_cash" || p.b === "crypto_btc_trend_cash").length, 6, "H1 and H2 are compared with the baseline and every other strategy");
  assert.ok(a.overlapReport.matchups.some((p) => (p.a === "crypto_btc_tiered_weekly" || p.b === "crypto_btc_tiered_weekly") && p.overlapDays > 0));
  // a higher CLI cost lifts the weekly cost (cost + 10), the 60 floor never drops
  const f = fx();
  const cost80 = resolveCost(80, false);
  const hi = runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, cost: cost80, engine: resolveEngine(cost80, 1), weeklyBtcBars: syntheticWeeklyBars(f.asOfMs) });
  assert.deepEqual(hi.roster.filter((r) => isWeeklyBtcId(r.candidateId)).map((r) => [r.costBpsPerSide, r.feeBpsPerSide, r.slippageBpsPerSide]), [[90, 80, 10], [90, 80, 10]]);
  assert.throws(() => runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, cost: COST, engine: ENGINE }), /arena-weekly-btc-bars-missing/u);
  // aggregate-only: no pair names or prices anywhere in the JSON or the Markdown, and the CLI gate agrees
  assert.doesNotThrow(() => assertArenaSummary(JSON.parse(JSON.stringify(a))));
  const md = renderArenaScoreboard(a);
  assert.doesNotThrow(() => assertArenaMarkdownAggregateOnly(md));
  assert.match(md, /\| crypto_btc_tiered_weekly \| 05788128 \| 2026-12-06 \|/u);
  assert.match(md, /\| crypto_btc_voltarget_weekly \| 485fe914 \| 2026-12-06 \|/u);
  assert.match(md, /60 bps per side \(50 fee \+ 10 slippage\)/u);
  assert.doesNotMatch(md, /NaN|undefined/u);
});

test("mixed forward clocks: before 2026-12-06 the weekly BTC strategies are NOT_STARTED_YET (no crash, no data needed); the rest run normally; Holm family stays 7", () => {
  const f = syntheticArenaData({ days: 13 }); // as-of 2026-12-04: seq308_weekly (Dec 3) started, the weekly BTC strategies (Dec 6) not
  const a = runArena({ data: f.data, asOfMs: f.asOfMs, inceptionMs: f.inceptionMs, cost: COST, engine: ENGINE }); // no weeklyBtcBars supplied
  assert.equal(a.asOfBarUtc, "2026-12-04T00:00:00Z");
  assert.equal(a.roster.length, 7);
  for (const id of ["crypto_btc_tiered_weekly", "crypto_btc_voltarget_weekly"]) {
    const r = a.roster.find((x) => x.candidateId === id)!;
    assert.deepEqual(
      [r.qualificationStatus, r.regime, r.forwardDaysTracked, r.investedDays, r.forwardReturn, r.maxDrawdown, r.cashWeightAfter, r.investedWeightAfter, r.tradeCount, r.proven, r.liveReady, r.costBpsPerSide, r.heldCountAfter, r.totalFeeFraction],
      ["NOT_STARTED_YET", "NOT_STARTED_YET", 0, 0, 0, 0, 1, 0, 0, false, false, 60, 0, 0],
    );
    assert.deepEqual([r.bootstrap.nDays, r.bootstrap.pValue, r.bootstrap.holmPValue, r.bootstrap.holmLower95, r.bootstrap.meanDailyExcess, r.bootstrap.holmFamilySize], [0, 1, 1, 0, 0, 7]);
    assert.equal(r.strategyHash, WEEKLY_BTC_HASHES[id as "crypto_btc_tiered_weekly"]);
    for (const p of a.overlapReport.matchups.filter((m) => m.a === id || m.b === id)) assert.deepEqual([p.overlapDays, p.sharedCashDayFraction, p.dailyReturnCorrelation, p.note], [0, null, null, "NOT_STARTED_YET"]);
  }
  for (const id of FIVE) assert.notEqual(a.roster.find((x) => x.candidateId === id)!.qualificationStatus, NOT_STARTED, id);
  assert.equal(a.roster.filter((r) => r.qualificationStatus === NOT_STARTED).length, 2);
  assert.equal(a.holmFamilySize, 7);
  assert.equal(a.overlapReport.matchups.length, 21);
  assert.ok(a.overlapReport.allCashDayFraction === null || Number.isFinite(a.overlapReport.allCashDayFraction), "aggregate ignores strategies that have not started");
  assert.equal(JSON.stringify(a).includes("NaN"), false);
  assert.doesNotThrow(() => assertArenaSummary(JSON.parse(JSON.stringify(a))));
  const md = renderArenaScoreboard(a);
  assert.doesNotThrow(() => assertArenaMarkdownAggregateOnly(md));
  assert.match(md, /NOT_STARTED_YET/u);
  // as-of exactly on the clock is still not started; the next completed day starts it
  const on = syntheticArenaData({ days: 15 }); // 2026-12-06T00:00:00Z
  assert.equal(runArena({ data: on.data, asOfMs: on.asOfMs, inceptionMs: on.inceptionMs, cost: COST, engine: ENGINE }).roster.filter((r) => r.qualificationStatus === NOT_STARTED).length, 2);
  const day1 = syntheticArenaData({ days: 16 }); // 2026-12-07: Dec 6 is complete
  const d1 = runArena({ data: day1.data, asOfMs: day1.asOfMs, inceptionMs: day1.inceptionMs, cost: COST, engine: ENGINE, weeklyBtcBars: syntheticWeeklyBars(day1.asOfMs) });
  assert.ok(d1.roster.filter((r) => isWeeklyBtcId(r.candidateId)).every((r) => r.qualificationStatus === "PROVISIONAL_INSUFFICIENT_DAYS" && r.forwardDaysTracked === 1 && r.bootstrap.nDays === 1));
  // tampered NOT_STARTED rows fail closed
  const bad = JSON.parse(JSON.stringify(a)) as ArenaSummary;
  bad.roster[5]!.forwardReturn = 0.1;
  assert.throws(() => assertArenaSummary(bad), /not-started-values/u);
  const bad2 = JSON.parse(JSON.stringify(a)) as ArenaSummary;
  bad2.roster[0]!.qualificationStatus = NOT_STARTED;
  assert.throws(() => assertArenaSummary(bad2), /not-started/u);
});

test("NaN fails closed: rawTest, Holm and qualify() can never turn a non-finite value into a pass", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const t = rawTest([{ daily: [0.01, bad, 0.02, 0.03], seed: "nan" }]);
    assert.deepEqual([t.pValue, t.meanDailyExcess, t.ci95.lower, t.ci95.upper], [1, 0, 0, 0], String(bad));
    assert.deepEqual(holmAdjust([t, rawTest([{ daily: [0.05, 0.06, 0.07], seed: "ok" }])])[0], { holmRank: 2, holmPValue: 1, holmLower95: 0 });
    const both = rawTest([{ daily: [0.01, 0.02, 0.03], seed: "a" }, { daily: [0.01, bad], seed: "b" }]);
    assert.deepEqual([both.pValue, both.ci95.lower], [1, 0], "ANY non-finite constituent neutralises the whole test");
  }
  const ok = { forwardDaysTracked: 200, investedDays: 100, hasUpRegime: true, excessReturnVsBtcTrendCash: 0.05, maxDrawdown: 0.1, btcMaxDrawdown: 0.3, holmLower95: 0.001 };
  assert.equal(qualify(ok), "PAPER_PROMOTION_ELIGIBLE");
  const NaNv = Number.NaN;
  assert.equal(qualify({ ...ok, forwardDaysTracked: NaNv }), "PROVISIONAL_INSUFFICIENT_DAYS");
  assert.equal(qualify({ ...ok, investedDays: NaNv }), "INSUFFICIENT_EXPOSURE_EXTEND");
  assert.equal(qualify({ ...ok, excessReturnVsBtcTrendCash: NaNv }), "ELIMINATED_90D");
  assert.equal(qualify({ ...ok, maxDrawdown: NaNv }), "ELIMINATED_90D");
  assert.equal(qualify({ ...ok, btcMaxDrawdown: NaNv }), "ELIMINATED_90D");
  assert.equal(qualify({ ...ok, holmLower95: NaNv }), "FAILED_180D_PROMOTION");
  assert.equal(qualify({ ...ok, holmLower95: Number.POSITIVE_INFINITY }), "FAILED_180D_PROMOTION", "only a FINITE positive bound promotes");
});

/* ------------------------------ SHADOW 90 bps (informational only) ------------------------------ */

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
/** Digests captured on origin/main 365625c (BEFORE the shadow columns existed) over this synthetic window at 50 bps. */
const MAIN_SUMMARY_DIGEST = "824ce11b01a6b628a630048c77ac3913db335dfa6b5a35843ed8b43151739656";
const MAIN_SCOREBOARD_DIGEST = "e1739b0776b15a1a2a0202f831b02e450bedfff2d1e00998782764725a81b6f1";
const SHADOW_COLUMNS = 6;

/** Drop the shadow columns (header, separator and roster rows) and the shadow note: what is left must be byte-identical to main's scoreboard. */
const stripShadowMarkdown = (md: string): string => {
  const lines = md.split("\n");
  const hi = lines.findIndex((l) => l.startsWith("| Strategy |"));
  let last = hi + 2;
  while (lines[last]?.startsWith("|")) last += 1;
  const out: string[] = [];
  for (const [i, l] of lines.entries()) {
    if (l.includes("SHADOW / informational only")) continue;
    if (i < hi || i >= last) out.push(l);
    else {
      const cells = l.split("|");
      out.push(cells.slice(0, cells.length - SHADOW_COLUMNS - 1).join("|") + "|");
    }
  }
  return out.join("\n");
};

test("shadow90: every existing summary key and scoreboard column is byte-identical to origin/main; shadow data is purely additive", () => {
  const a = arena();
  const stripped = JSON.parse(JSON.stringify(a)) as ArenaSummary;
  for (const r of stripped.roster) delete r.shadow90;
  assert.equal(sha(JSON.stringify(stripped)), MAIN_SUMMARY_DIGEST);
  const md = renderArenaScoreboard(a);
  assert.equal(sha(stripShadowMarkdown(md)), MAIN_SCOREBOARD_DIGEST);
  assert.match(md, /SHADOW90 cost \(bps\/side\) \| SHADOW90 return \| SHADOW90 vs BTC \| SHADOW90 max drawdown \| SHADOW90 trades \| SHADOW90 fees \|/u);
  assert.match(md, /SHADOW \/ informational only/u);
  assert.deepEqual(a.roster.map((r) => r.strategyHash), [...ARENA_ROSTER].map((id) => (isWeeklyBtcId(id) ? WEEKLY_BTC_HASHES[id] : frozenCandidate(id).strategyHash)));
  assert.deepEqual([a.proven, a.liveReady, a.paperOnly, a.zeroLiveOrders, a.dryRun], [false, false, true, true, true]);
});

test("shadow90: re-runs the SAME strategies at 90 bps per side (hourly 90; weekly BTC 90 fee + 10 slippage = 100 all-in), whatever the arena cost is; never above the base when base cost < 90 and the strategy trades", () => {
  const a = arena();
  const at = (bps: number): ArenaSummary => runArena({ data: fx().data, asOfMs: fx().asOfMs, inceptionMs: fx().inceptionMs, cost: resolveCost(bps), engine: resolveEngine(resolveCost(bps), 1), weeklyBtcBars: syntheticWeeklyBars(fx().asOfMs) });
  const hi = at(90);
  const mid = at(70);
  assert.equal(SHADOW_COST_BPS, 90);
  let traded = 0;
  for (const [i, r] of a.roster.entries()) {
    const s = r.shadow90!;
    assert.ok(s, r.candidateId);
    assert.deepEqual([s.label, s.informationalOnly], [SHADOW_LABEL, true]);
    if (isWeeklyBtcId(r.candidateId)) assert.deepEqual([s.costBpsPerSide, s.feeBpsPerSide, s.slippageBpsPerSide], [100, 90, 10]);
    else assert.deepEqual([s.costBpsPerSide, s.feeBpsPerSide, s.slippageBpsPerSide], [90, undefined, undefined]);
    // shadow at arena cost 50 / 70 / 90 === the arena's own base numbers at cost 90 (same strategy, same engine, only the cost differs)
    const ref = hi.roster[i]!;
    for (const run of [hi, mid, a]) {
      const sh = run.roster[i]!.shadow90!;
      assert.deepEqual([sh.forwardReturn, sh.excessBtcReturn, sh.maxDrawdown, sh.tradeCount, sh.totalFeeFraction], [ref.forwardReturn, ref.excessBtcReturn, ref.maxDrawdown, ref.tradeCount, ref.totalFeeFraction], r.candidateId);
    }
    assert.equal(r.strategyHash, ref.strategyHash);
    if (r.tradeCount > 0 && r.totalFeeFraction > 0) {
      traded += 1;
      assert.ok(s.forwardReturn <= r.forwardReturn + 1e-12, r.candidateId + ": shadow return above base");
      assert.ok(s.totalFeeFraction >= r.totalFeeFraction, r.candidateId);
    }
  }
  assert.ok(traded >= 2, "at least two trading rows exercised");
  assert.deepEqual(mid.roster.map((r) => r.shadow90), a.roster.map((r) => r.shadow90));
});

test("shadow90: passes the aggregate-only checks (shared + crypto gate, arena check CLI); validation rejects a tampered shadow and tolerates summaries written before it existed; it feeds no gate", async () => {
  const a = arena();
  const dir = tmp();
  const stamp = "20261203T123000Z";
  const file = join(dir, "arena-summary-" + stamp + ".json");
  writeFileSync(file, JSON.stringify(a, null, 2) + "\n");
  writeFileSync(join(dir, "arena-scoreboard-" + stamp + ".md"), renderArenaScoreboard(a) + "\n");
  assert.equal(await runArenaCli(["check", "--dir", dir], { log: () => undefined }), 0);
  assert.equal(assertCryptoArtifactFile(file), 1);
  assertAutoresearchArtifactAggregateOnly(JSON.parse(readFileSync(file, "utf8")) as unknown);
  assertCryptoAggregateOnly(JSON.parse(readFileSync(file, "utf8")) as unknown);
  const bad = JSON.parse(JSON.stringify(a)) as ArenaSummary;
  bad.roster[0]!.shadow90!.costBpsPerSide = 50;
  assert.throws(() => assertArenaSummary(bad), /shadow-cost/u);
  const bad2 = JSON.parse(JSON.stringify(a)) as ArenaSummary;
  bad2.roster[0]!.shadow90!.informationalOnly = false as unknown as true;
  assert.throws(() => assertArenaSummary(bad2), /shadow-label/u);
  const old = JSON.parse(JSON.stringify(a)) as ArenaSummary;
  for (const r of old.roster) delete r.shadow90;
  assertArenaSummary(old);
  const moved = JSON.parse(JSON.stringify(a)) as ArenaSummary;
  for (const r of moved.roster) r.shadow90!.forwardReturn = -0.5;
  assert.deepEqual(assertArenaSummary(moved).roster.map((r) => r.qualificationStatus), a.roster.map((r) => r.qualificationStatus));
});

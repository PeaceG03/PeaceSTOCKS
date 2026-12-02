import assert from "node:assert/strict";
import test from "node:test";
import { UNIVERSE } from "../autoresearch-crypto/config";
import type { CryptoColumnar } from "../autoresearch-crypto/columnar-cache";
import { computeCryptoFeatures, type CryptoFeatureSet } from "../autoresearch-crypto/features";
import type { CryptoStrategySpec } from "../autoresearch-crypto/spec";
import { resolveCandidate, type ResolvedCandidate } from "./candidates";
import { assertPaperSummary, holdingsDigest, renderPickSheetMarkdown, runCryptoPaperPicker, type PickerRun } from "./picker";
import { buildWindowColumnar } from "./scanner";
import { HOUR_MS, PAPER_HEADER, PAPER_ZONE_FROM_MS, resolveCost, resolveEngine, WARMUP_HOURS } from "./stamps";
import { candlesFor } from "./test-fixtures";

const PAIRS = UNIVERSE.slice(0, 6);
const INCEPTION = PAPER_ZONE_FROM_MS;
const START = INCEPTION - WARMUP_HOURS * HOUR_MS;
const END = INCEPTION + 900 * HOUR_MS;
const data: CryptoColumnar = buildWindowColumnar({ startMs: START, endMs: END, candlesByPair: Object.fromEntries(PAIRS.map((p, k) => [p, candlesFor(p, k, START, END)])) });
const features: CryptoFeatureSet = computeCryptoFeatures(data);
const cost = resolveCost(undefined);
const engine = resolveEngine(cost);

const ROTATE: CryptoStrategySpec = {
  version: 1,
  terms: [{ feature: "mom_24h", weight: 1 }],
  topK: 2,
  weighting: "equal",
  maxSingleWeight: 0.5,
  positiveScoreOnly: false,
  rebalanceEveryBars: 24,
  minRebalanceDelta: 0,
  rankHysteresis: 0,
  minHoldBars: 0,
  regimeFilter: { enabled: false, feature: "btc_trend_168h", threshold: 0, breadthThreshold: null },
  stop: { mode: "none", pct: 0.1 },
};
const cand = (spec: CryptoStrategySpec): ResolvedCandidate => ({ candidateId: "custom_test", strategyHash: "a".repeat(64), spec, universe: "v1", frozen: false });
const run = (spec: CryptoStrategySpec, bar: number, extra: Partial<Parameters<typeof runCryptoPaperPicker>[0]> = {}): PickerRun =>
  runCryptoPaperPicker({ data, features, candidate: cand(spec), asOfMs: INCEPTION + bar * HOUR_MS, inceptionMs: INCEPTION, cost, engine, ...extra });
/** First as-of bar in [from, to] whose sheet satisfies the predicate. */
function scan(spec: CryptoStrategySpec, ok: (r: PickerRun) => boolean, from = 1, to = 700): { bar: number; r: PickerRun } | undefined {
  for (let bar = from; bar <= to; bar += 1) {
    const r = run(spec, bar);
    if (ok(r)) return { bar, r };
  }
  return undefined;
}

test("pick sheet: header, stamps, and a causal as-of at the completed bar (fill is the next bar)", () => {
  const { sheet, summary } = run(ROTATE, 48);
  assert.equal(sheet.header, PAPER_HEADER);
  assert.match(PAPER_HEADER, /PAPER \/ RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS/u);
  assert.equal(sheet.asOfBarUtc, new Date(INCEPTION + 48 * HOUR_MS).toISOString().replace(".000Z", "Z"));
  assert.equal(sheet.fillBarUtc, new Date(INCEPTION + 49 * HOUR_MS).toISOString().replace(".000Z", "Z"));
  for (const x of [sheet, summary] as const) {
    assert.deepEqual([x.paperOnly, x.proven, x.exploratory, x.liveReady, x.zeroLiveOrders, x.delistedCoverage, x.survivorshipDisclosure, x.venue, x.mode], [true, false, true, false, true, "MISSING", true, "COINBASE_EXCHANGE_PUBLIC", "PAPER_SHADOW_ONLY"]);
  }
  const md = renderPickSheetMarkdown(sheet);
  assert.ok(md.startsWith(`# ${PAPER_HEADER}`));
  assert.match(md, /\| Action \| Pair \| Reason \|/u);
  // causal: data after the as-of bar cannot change the sheet
  const early = buildWindowColumnar({ startMs: START, endMs: INCEPTION + 48 * HOUR_MS, candlesByPair: Object.fromEntries(PAIRS.map((p, k) => [p, candlesFor(p, k, START, INCEPTION + 48 * HOUR_MS)])) });
  const again = runCryptoPaperPicker({ data: early, candidate: cand(ROTATE), asOfMs: INCEPTION + 48 * HOUR_MS, inceptionMs: INCEPTION, cost, engine });
  assert.deepEqual(again.sheet, sheet);
  assert.deepEqual(again.summary, summary);
});

test("actions: BUY, SELL, HOLD occur with sensible reasons; target weights are long-only and sum to <= 1", () => {
  const seen = new Set<string>();
  for (let bar = 1; bar <= 400; bar += 1) {
    const { sheet } = run(ROTATE, bar);
    let sum = 0;
    for (const p of sheet.picks) {
      seen.add(`${p.action}:${p.reason}`);
      assert.ok(p.targetWeight >= 0 && p.currentWeight >= 0);
      sum += p.targetWeight;
      if (p.action === "BUY") assert.ok(p.tradeUsd > 0 && p.targetWeight > p.currentWeight);
      if (p.action === "SELL") assert.ok(p.tradeUsd < 0 && p.targetWeight < p.currentWeight);
      if (p.action === "HOLD") assert.ok(Math.abs(p.tradeUsd) < 0.02);
    }
    assert.ok(sum <= 1 + 1e-6, `sum ${sum}`);
  }
  for (const k of ["BUY:TOP_K_ENTRY", "SELL:REBALANCE", "HOLD:NOT_REBALANCE_BAR"]) assert.ok(seen.has(k), `${k} in ${[...seen].join(",")}`);
});

test("STOP_EXIT: a held pair whose completed close breaches the stop is exited with reason STOP_EXIT", () => {
  const spec: CryptoStrategySpec = { ...ROTATE, terms: [{ feature: "mom_24h", weight: -1 }], rebalanceEveryBars: 72, stop: { mode: "fixed", pct: 0.1 } };
  const hit = scan(spec, (r) => r.sheet.picks.some((p) => p.action === "STOP_EXIT"), 1, 800);
  assert.ok(hit, "a STOP_EXIT is produced on the pulse path");
  const p = hit!.r.sheet.picks.find((x) => x.action === "STOP_EXIT")!;
  assert.equal(p.reason, "STOP_EXIT");
  assert.equal(p.targetWeight, 0);
  assert.ok(p.currentWeight > 0 && p.tradeUsd < 0);
  assert.equal(hit!.r.summary.actionCounts.stopExit, 1 + hit!.r.sheet.picks.filter((x) => x.action === "STOP_EXIT").length - 1);
});

test("regime risk-off: RISK_OFF_CASH sells everything to cash with reason REGIME_RISK_OFF", () => {
  const spec: CryptoStrategySpec = { ...ROTATE, regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0.02, breadthThreshold: null } };
  const off = scan(spec, (r) => r.sheet.regime === "RISK_OFF_CASH" && r.sheet.rebalanceApplied && r.sheet.picks.some((p) => p.action === "SELL"));
  assert.ok(off, "found a risk-off exit");
  for (const p of off!.r.sheet.picks) {
    assert.equal(p.targetWeight, 0);
    assert.ok(p.action === "SELL" || p.action === "STOP_EXIT");
    if (p.action === "SELL") assert.equal(p.reason, "REGIME_RISK_OFF");
  }
  assert.equal(off!.r.summary.investedWeightAfter, 0);
  assert.equal(off!.r.summary.cashWeightAfter, 1);
  const on = scan(spec, (r) => r.sheet.regime === "RISK_ON" && r.sheet.rebalanceApplied && r.sheet.picks.some((p) => p.action === "BUY"));
  assert.ok(on);
});

test("BTC core sleeve and partial risk-off weights appear on the sheet (BTC_CORE / RISK_OFF_BTC)", () => {
  const core: CryptoStrategySpec = { ...ROTATE, btcCoreWeight: 0.3 };
  let sawCore = false;
  for (let bar = 24; bar <= 400; bar += 24) {
    const { sheet } = run(core, bar);
    const btc = sheet.picks.find((p) => p.pair === "BTC-USD");
    assert.ok(btc && btc.targetWeight >= 0.3 - 1e-6, `BTC target ${btc?.targetWeight} cur ${btc?.currentWeight} at ${bar} ${btc?.action}`);
    sawCore ||= btc.reason === "BTC_CORE";
  }
  const outside = scan(core, (r) => r.sheet.rebalanceDue && (r.sheet.picks.find((p) => p.pair === "BTC-USD")?.rank ?? 99) > 2 && r.sheet.picks.some((p) => p.pair === "BTC-USD" && p.targetWeight > 0), 25, 600);
  assert.ok(outside, "BTC outside the top-K still carries the core");
  const b = outside!.r.sheet.picks.find((p) => p.pair === "BTC-USD")!;
  assert.ok(Math.abs(b.targetWeight - 0.3) < 1e-6, `core only: ${b.targetWeight}`);
  assert.ok(sawCore || b.reason === "BTC_CORE" || b.reason === "REBALANCE" || b.reason === "TOP_K_ENTRY", b.reason);
  const partial: CryptoStrategySpec = { ...ROTATE, regimeFilter: { enabled: true, feature: "btc_trend_168h", threshold: 0.02, breadthThreshold: null }, riskOffBtcWeight: 0.2 };
  const off = scan(partial, (r) => r.sheet.regime === "RISK_OFF_CASH" && r.sheet.rebalanceApplied);
  assert.ok(off);
  const w = off!.r.sheet.picks.map((p) => [p.pair, p.targetWeight] as const);
  const pos = w.filter(([, x]) => x > 0);
  assert.deepEqual(pos.map(([p]) => p), ["BTC-USD"], JSON.stringify(w));
  assert.ok(Math.abs(pos[0]![1] - 0.2) < 1e-6);
  assert.ok(off!.r.sheet.picks.some((p) => p.pair === "BTC-USD" && p.reason === "RISK_OFF_BTC"));
  assert.ok(Math.abs(off!.r.summary.cashWeightAfter - 0.8) < 1e-6);
});

test("hysteresis and min-hold keep reasons: HYSTERESIS_HOLD / MIN_HOLD_LOCK / BELOW_REBALANCE_BAND", () => {
  const spec: CryptoStrategySpec = { ...ROTATE, rankHysteresis: 3, minHoldBars: 72, minRebalanceDelta: 0.4 };
  const reasons = new Set<string>();
  for (let bar = 24; bar <= 600; bar += 24) for (const p of run(spec, bar).sheet.picks) reasons.add(p.reason);
  assert.ok(reasons.has("MIN_HOLD_LOCK") || reasons.has("HYSTERESIS_HOLD") || reasons.has("BELOW_REBALANCE_BAND"), [...reasons].join(","));
  const band = scan({ ...ROTATE, minRebalanceDelta: 0.4, rankHysteresis: 3 }, (r) => r.sheet.picks.some((p) => p.reason === "BELOW_REBALANCE_BAND"));
  assert.ok(band);
  assert.equal(band!.r.sheet.rebalanceApplied, false);
});

test("cost floor and sensitivity stamping: <35 refused; 35..49 needs the explicit flag and stamps costSensitivityOnly; default 50", () => {
  for (const bad of [0, 34.99, -1, Number.NaN, 501]) assert.throws(() => resolveCost(bad, true), /CRYPTO_COST_FLOOR/u, String(bad));
  assert.throws(() => resolveCost(35), /cost-below-50-needs-cost-sensitivity-only/u);
  assert.throws(() => resolveCost(49.99), /needs-cost-sensitivity-only/u);
  assert.deepEqual(resolveCost(undefined), { costBpsPerSide: 50, costSensitivityOnly: false });
  assert.deepEqual(resolveCost(50), { costBpsPerSide: 50, costSensitivityOnly: false });
  assert.deepEqual(resolveCost(75), { costBpsPerSide: 75, costSensitivityOnly: false });
  assert.deepEqual(resolveCost(35, true), { costBpsPerSide: 35, costSensitivityOnly: true });
  const c35 = resolveCost(35, true);
  const r = run(ROTATE, 100, { cost: c35, engine: resolveEngine(c35) });
  assert.equal(r.summary.costSensitivityOnly, true);
  assert.equal(r.sheet.engine.costSensitivityOnly, true);
  assert.equal(r.summary.costBpsPerSide, 35);
  assert.equal(run(ROTATE, 100).summary.costSensitivityOnly, false);
  assert.throws(() => run(ROTATE, 100, { engine: resolveEngine(c35) }), /engine-cost-mismatch/u);
  assert.throws(() => assertPaperSummary({ ...r.summary, costSensitivityOnly: false }), /summary:cost/u);
});

test("refusals: inception before the paper zone, as-of not after inception, delay != 1, notional out of range, replay divergence", () => {
  assert.throws(() => run(ROTATE, 10, { inceptionMs: INCEPTION - HOUR_MS }), /inception-before-paper-zone/u);
  assert.throws(() => run(ROTATE, 0), /as-of-not-after-inception/u);
  assert.throws(() => run(ROTATE, 10, { engine: resolveEngine(cost, 2) }), /delay-must-be-1/u);
  for (const n of [0, 99, 1e8, Number.NaN]) assert.throws(() => run(ROTATE, 10, { notionalUsd: n }), /notional-usd/u, String(n));
  const ok = run(ROTATE, 60);
  const bad = [{ asOfBarUtc: new Date(INCEPTION + 30 * HOUR_MS).toISOString().replace(".000Z", "Z"), holdingsSha256: "f".repeat(64) }];
  assert.throws(() => run(ROTATE, 60, { checkpoints: bad }), /replay-diverges-from-ledger/u);
  assert.ok(ok.summary.holdingsSha256.length === 64);
});

test("summary is aggregate-only: no pair names, prices or per-pair keys; a leaking summary is refused", () => {
  const { sheet, summary } = run(ROTATE, 200);
  const text = JSON.stringify(summary);
  for (const p of PAIRS) assert.ok(!text.includes(p.split("-")[0]! + "-USD"), p);
  assert.doesNotMatch(text, /referenceClose|stopLevel|estQuantity|"pair"|"picks"/u);
  assert.doesNotThrow(() => assertPaperSummary(summary));
  assert.throws(() => assertPaperSummary({ ...summary, note: "held BTC-USD" }), /pair-symbol/u);
  assert.throws(() => assertPaperSummary({ ...summary, prices: [1] }), /key/u);
  assert.throws(() => assertPaperSummary({ ...summary, proven: true }), /stamp:proven/u);
  assert.throws(() => assertPaperSummary({ ...summary, paperOnly: false }), /stamp:paperOnly/u);
  assert.equal(summary.pickSheetSha256.length, 64);
  assert.ok(sheet.picks.every((p) => (PAIRS as readonly string[]).includes(p.pair)), "the private sheet (only) carries pair names");
});

test("holdings digest pins the replay and hides names; same inputs give the same digest", () => {
  const a = run(ROTATE, 150).summary;
  assert.equal(a.holdingsSha256, run(ROTATE, 150).summary.holdingsSha256);
  assert.equal(holdingsDigest(data, new Array(data.pairs.length).fill(0)), holdingsDigest(data, new Array(data.pairs.length).fill(0)));
  assert.notEqual(run(ROTATE, 150).summary.holdingsSha256, run(ROTATE, 200).summary.holdingsSha256);
  const frozen = resolveCandidate({ candidate: "crypto_seq100" });
  assert.equal(run(frozen.spec, 300, { candidate: frozen }).summary.candidateId, "crypto_seq100");
});

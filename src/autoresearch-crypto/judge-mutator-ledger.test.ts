import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordHash } from "../autoresearch/ledger";
import { resolveCryptoEvalConfig } from "./config";
import { cryptoGateFailures, judgeCryptoTrial, TRIAL_STATUSES } from "./judge";
import { assertCryptoAggregateOnly, assertCryptoLedgerDir, CryptoLedger, cryptoLedgerDirProblems, initCryptoLedger, TRIALS_FILE } from "./ledger";
import { applyCryptoMutation, CRYPTO_MUTATION_OPS, proposeCryptoChild, trialRng } from "./mutator";
import { runCryptoLoop } from "./runner";
import { computeCryptoFeatures } from "./features";
import { simulateCryptoWindow, type CryptoMetrics } from "./simulator";
import { canonicalizeCryptoSpec, DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, validateCryptoSpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";

const CFG = resolveCryptoEvalConfig();
export const GOOD: CryptoMetrics = {
  folds: 5,
  foldsPositive: 4,
  foldExcessBtcSharpe: [1, 0.5, 0.2, 0.8, -0.1],
  days: 800,
  barsEvaluated: 19_000,
  netSharpe: 1.5,
  excessBtcSharpe: 1.2,
  excessEwSharpe: 0.9,
  excessBtcSharpePerDay: 0.2,
  excessBtcSkew: 0,
  excessBtcKurtosis: 3,
  rawP: 1e-6,
  totalReturnNet: 0.8,
  btcBenchmarkTotalReturn: 0.5,
  ewBenchmarkTotalReturn: 0.3,
  maxDrawdown: 0.2,
  btcBenchmarkMaxDrawdown: 0.3,
  ewBenchmarkMaxDrawdown: 0.45,
  totalTrades: 200,
  rebalances: 100,
  skippedRebalances: 50,
  stopExits: 10,
  carriedFills: 0,
  untradedEndPending: 0,
  turnover: 30,
  annualizedTurnover: 13,
  meanCostBps: 50,
  totalCostFraction: 0.15,
  activeBarFraction: 0.6,
  meanInvestedWeight: 0.5,
  embargoBars: 338,
};
const judge = (m: Partial<CryptoMetrics>, extra: Record<string, unknown> = {}) =>
  judgeCryptoTrial({ metrics: { ...GOOD, ...m }, evalConfig: CFG, heldOutEvaluated: false, delistedCoverage: "MISSING", survivorshipDisclosure: true, championScore: null, cumulativeSearchTrials: 10, ...extra });

test("judge: a clean trial is EXPLORATORY_KEEP; never PROVEN; keep needs champion + 0.02", () => {
  assert.equal(judge({}).decision, "EXPLORATORY_KEEP");
  assert.deepEqual([...TRIAL_STATUSES], ["EXPLORATORY_KEEP", "EXPLORATORY_REVERT", "EXPLORATORY_REJECT_GATE"]);
  assert.ok(!(TRIAL_STATUSES as readonly string[]).includes("PROVEN"));
  const obj = judge({}).objective!;
  assert.equal(judge({}, { championScore: obj - 0.019 }).decision, "EXPLORATORY_REVERT");
  assert.equal(judge({}, { championScore: obj - 0.021 }).decision, "EXPLORATORY_KEEP");
});

test("judge gates: DSR / Holm / folds / drawdown / activity / floors / stamps each fail closed", () => {
  const cases: Array<[Partial<CryptoMetrics>, Record<string, unknown>, string]> = [
    [{ maxDrawdown: 0.36, btcBenchmarkMaxDrawdown: 0.5 }, {}, "max-drawdown-above-35pct"],
    [{ maxDrawdown: 0.25, btcBenchmarkMaxDrawdown: 0.2 }, {}, "max-drawdown-above-btc-benchmark"],
    [{ btcBenchmarkMaxDrawdown: Number.NaN }, {}, "btc-benchmark-drawdown-missing"],
    [{ totalTrades: 19 }, {}, "total-trades-below-20"],
    [{ activeBarFraction: 0.149 }, {}, "active-bar-fraction-below-15pct"],
    [{ foldsPositive: 2 }, {}, "folds-positive-below-3"],
    [{ excessBtcSharpePerDay: 0.01 }, {}, "deflated-sharpe-below-0.5"],
    [{ rawP: 0.06 }, {}, "holm-adjusted-p-above-0.5"],
    [{ maxDrawdown: Number.NaN }, {}, "max-drawdown-above-35pct"],
    [{}, { heldOutEvaluated: true }, "held-out-evaluated"],
    [{}, { delistedCoverage: "COMPLETE" }, "delisted-coverage-stamp"],
    [{}, { survivorshipDisclosure: false }, "survivorship-disclosure-stamp"],
    [{}, { evalConfig: { ...CFG, costBpsPerSide: 34 } }, "cost-below-35bps"],
    [{}, { evalConfig: { ...CFG, executionDelayBars: 0 } }, "execution-delay-below-floor"],
    [{}, { evalConfig: { ...CFG, granularity: 900, executionDelayBars: 1 } }, "execution-delay-below-floor"],
    [{}, { evalConfig: { ...CFG, untradedEndPenaltyBps: 10 } }, "untraded-end-penalty-below-50bps"],
  ];
  for (const [m, extra, gate] of cases) {
    const r = judge(m, extra);
    assert.equal(r.decision, "EXPLORATORY_REJECT_GATE", gate);
    assert.ok(r.gateFailures.includes(gate), `${gate}: ${r.gateFailures.join(",")}`);
    assert.equal(r.objective, null);
  }
  assert.equal(judge({ maxDrawdown: 0.1, btcBenchmarkMaxDrawdown: 0 }).decision, "EXPLORATORY_KEEP", "BTC DD gate applies only when > 0");
  // DSR is non-increasing in the cumulative trial count
  assert.ok(judge({}, { cumulativeSearchTrials: 1000 }).deflatedSharpe <= judge({}, { cumulativeSearchTrials: 2 }).deflatedSharpe);
  assert.ok(cryptoGateFailures({ metrics: GOOD, evalConfig: CFG, heldOutEvaluated: false, delistedCoverage: "MISSING", survivorshipDisclosure: true, cumulativeSearchTrials: 1 }, { deflatedSharpe: 1, holmAdjustedP: 0 }).length === 0);
});

test("spec: exact keys (no cost / delay / granularity in a spec), bounds, canonical hash", () => {
  for (const k of ["costBpsPerSide", "executionDelayBars", "granularity", "untradedEndPenaltyBps", "heldOutEvaluated"])
    assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, [k]: 1 }), /CRYPTO_SPEC_INVALID:keys/u, k);
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, rebalanceEveryBars: 6 }), /rebalanceEveryBars/u);
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, topK: 7 }), /topK/u);
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, minRebalanceDelta: 0.41 }), /minRebalanceDelta/u);
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, rebalanceEveryBars: 12 }), /rebalanceEveryBars/u);
  for (const v of [-1, 5, 7, 1.5, Number.NaN]) assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, rankHysteresis: v }), /rankHysteresis/u, String(v));
  for (const v of [-1, 24, 337, 1000]) assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, minHoldBars: v }), /minHoldBars/u, String(v));
  for (const v of [0.1, 0.9, Number.NaN, "0.5"])
    assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { ...DEFAULT_CRYPTO_SEED_SPEC.regimeFilter, breadthThreshold: v } }), /breadthThreshold/u, String(v));
  const { breadthThreshold: _omit, ...legacyRegime } = DEFAULT_CRYPTO_SEED_SPEC.regimeFilter;
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: legacyRegime }), /regimeFilter/u);
  const { rankHysteresis: _h, ...noHysteresis } = DEFAULT_CRYPTO_SEED_SPEC;
  assert.throws(() => validateCryptoSpec(noHysteresis), /keys/u);
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { ...DEFAULT_CRYPTO_SEED_SPEC.regimeFilter, feature: "breadth_720h" } }), /regimeFilter/u);
  validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { ...DEFAULT_CRYPTO_SEED_SPEC.regimeFilter, feature: "btc_trend_1440h", breadthThreshold: 0.5 } });
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, stop: { mode: "intrabar", pct: 0.1 } }), /stop/u);
  const shuffled = { ...DEFAULT_CRYPTO_SEED_SPEC, terms: [...DEFAULT_CRYPTO_SEED_SPEC.terms].reverse() };
  assert.equal(hashCryptoSpec(shuffled), hashCryptoSpec(DEFAULT_CRYPTO_SEED_SPEC));
  assert.match(hashCryptoSpec(DEFAULT_CRYPTO_SEED_SPEC), /^[0-9a-f]{64}$/u);
});

test("mutator: deterministic per (seed, trialSeq), one bounded op, never touches cost or delay", () => {
  const seen = new Set<string>([hashCryptoSpec(DEFAULT_CRYPTO_SEED_SPEC)]);
  const a = proposeCryptoChild(DEFAULT_CRYPTO_SEED_SPEC, trialRng(1, 5), seen);
  const b = proposeCryptoChild(DEFAULT_CRYPTO_SEED_SPEC, trialRng(1, 5), seen);
  assert.deepEqual(a, b);
  assert.notEqual(hashCryptoSpec(a!.spec), hashCryptoSpec(DEFAULT_CRYPTO_SEED_SPEC));
  for (const op of CRYPTO_MUTATION_OPS) {
    for (let s = 0; s < 20; s += 1) {
      const child = applyCryptoMutation(DEFAULT_CRYPTO_SEED_SPEC, op, trialRng(s, 0));
      // the only keys an op may add are the optional BTC sleeve keys, and only through their own op
      const extra = op === "adjust_btc_core" ? ["btcCoreWeight"] : op === "adjust_risk_off_btc" ? ["riskOffBtcWeight"] : [];
      const keys = Object.keys(child).filter((k) => !extra.includes(k)).sort();
      assert.deepEqual(keys, Object.keys(DEFAULT_CRYPTO_SEED_SPEC).sort(), op);
      assert.ok(!/cost|delay|granularity|penalty|heldOut/iu.test(JSON.stringify(child)), op);
      canonicalizeCryptoSpec(child);
    }
  }
});

function loopLedger(maxTrials = 4) {
  const dir = mkdtempSync(join(tmpdir(), "crypto-ledger-"));
  const ledgerDir = join(dir, "autoresearch-crypto-ledger");
  initCryptoLedger(ledgerDir);
  const data = syntheticColumnar({ bars: 8000, seed: 17 });
  let n = 0;
  const summary = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials, maxSeconds: 600, evalConfig: {}, runId: "test-run", now: () => `2026-12-01T00:00:0${n++ % 10}Z` });
  return { ledgerDir, summary, data };
}

test("loop: append-only hash-chained ledger, EXPLORATORY_* only, heldOutEvaluated false, aggregate-only, resumable", () => {
  const { ledgerDir, summary, data } = loopLedger(4);
  assert.equal(summary.trialsThisRun, 4);
  assert.equal(summary.heldOutEvaluated, false);
  assertCryptoAggregateOnly(summary);
  const recs = new CryptoLedger(ledgerDir).read();
  assert.equal(recs.length, 4);
  recs.forEach((r, k) => {
    assert.equal(r.trialSeq, k);
    assert.equal(r.cumulativeSearchTrials, k + 1);
    assert.ok((TRIAL_STATUSES as readonly string[]).includes(r.decision));
    assert.equal(r.heldOutEvaluated, false);
    assert.equal(r.evalConfig.costBpsPerSide, 50);
    assert.equal(r.evalConfig.executionDelayBars, 1);
    assert.equal(r.universeSize, 12);
  });
  assert.equal(recs[0]!.mutationOp, "seed");
  const text = readFileSync(join(ledgerDir, TRIALS_FILE), "utf8");
  assert.doesNotMatch(text, /PROVEN|BTC-USD|ETH-USD|"close"|"open"|"price"/u);
  // resume: continues the chain and the trial count
  const s2 = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 2, maxSeconds: 600, evalConfig: {}, runId: "test-run-2" });
  assert.equal(s2.startTrialSeq, 4);
  assert.equal(s2.cumulativeSearchTrials, 6);
  assert.deepEqual(cryptoLedgerDirProblems(ledgerDir).problems, []);
  // budget cap
  const s3 = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 5, maxSeconds: 1, evalConfig: {}, runId: "r3", clockMs: (() => { let t = 0; return () => (t += 2000); })() });
  assert.equal(s3.stopReason, "max-seconds");
  assert.throws(() => runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: { costBpsPerSide: 20 }, runId: "x" }), /CRYPTO_COST_FLOOR/u);
  assert.throws(() => runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: { executionDelayBars: 0 }, runId: "x" }), /CRYPTO_EXECUTION_DELAY_FLOOR/u);
  const fewer = syntheticColumnar({ pairs: ["BTC-USD", "ETH-USD"], bars: 2400 });
  assert.throws(() => runCryptoLoop({ data: fewer, ledgerDir, seed: 1, maxTrials: 1, maxSeconds: 60, evalConfig: {}, runId: "x" }), /universe-mismatch/u);
});

/** Rewrite line k of the ledger with `edit` applied, optionally re-hashing it (and the head). */
function tamper(ledgerDir: string, k: number, edit: (r: Record<string, unknown>) => void, rehash = true): string[] {
  const copy = mkdtempSync(join(tmpdir(), "crypto-tamper-"));
  const dst = join(copy, "autoresearch-crypto-ledger");
  cpSync(ledgerDir, dst, { recursive: true });
  const lines = readFileSync(join(dst, TRIALS_FILE), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  edit(lines[k]!);
  if (rehash) {
    lines[k]!.hash = recordHash(lines[k]!);
    if (k === lines.length - 1) writeFileSync(join(dst, `${TRIALS_FILE}.head`), `${JSON.stringify({ trialSeq: k, hash: lines[k]!.hash })}\n`);
  }
  writeFileSync(join(dst, TRIALS_FILE), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  return cryptoLedgerDirProblems(dst).problems;
}

test("ledger guardrail mutations: every weakened invariant is detected (fail closed)", () => {
  const { ledgerDir } = loopLedger(3);
  assert.deepEqual(cryptoLedgerDirProblems(ledgerDir).problems, []);
  const last = 2;
  const mutations: Array<[string, (r: Record<string, unknown>) => void, RegExp, boolean?]> = [
    ["heldOutEvaluated true", (r) => (r.heldOutEvaluated = true), /heldOutEvaluated/u],
    ["PROVEN decision", (r) => (r.decision = "PROVEN"), /PROVEN/u],
    ["delistedCoverage", (r) => (r.delistedCoverage = "COMPLETE"), /delistedCoverage/u],
    ["survivorshipDisclosure", (r) => (r.survivorshipDisclosure = false), /survivorshipDisclosure/u],
    ["cost 34 bps", (r) => ((r.evalConfig as Record<string, number>).costBpsPerSide = 34), /cost-below-floor/u],
    ["delay 0", (r) => ((r.evalConfig as Record<string, number>).executionDelayBars = 0), /execution-delay-below-floor/u],
    ["15m with delay 1", (r) => ((r.evalConfig as Record<string, number>).granularity = 900), /execution-delay-below-floor/u],
    ["penalty 10", (r) => ((r.evalConfig as Record<string, number>).untradedEndPenaltyBps = 10), /penalty-below-floor/u],
    ["non-ISO timestamp", (r) => (r.timestamp = "2026-12-01 00:00:00"), /timestamp-not-strict-iso/u],
    ["holdout devWindow", (r) => ((r.devWindow as Record<string, string>).to = "2026-08-27T00:00:00Z"), /devWindow-outside-dev/u],
    ["zone forward", (r) => (r.zone = "holdout"), /zone/u],
    ["pair symbol leak", (r) => (r.runId = "BTC-USD"), /aggregate-only|runId/u],
    ["pair symbol in metric", (r) => ((r.devMetrics as Record<string, unknown>).note = "best ETH-USD"), /pair-symbol/u],
    ["per-pair pnl key", (r) => ((r.devMetrics as Record<string, unknown>).pnl = 1), /aggregate-only/u],
    ["price key", (r) => ((r.devMetrics as Record<string, unknown>).price = 1), /aggregate-only/u],
    ["trade list", (r) => ((r.devMetrics as Record<string, unknown>).trades = [1, 2]), /aggregate-only/u],
    ["daily series", (r) => ((r.devMetrics as Record<string, unknown>).returns = [0.1]), /aggregate-only/u],
    ["spec hash mismatch", (r) => ((r.spec as Record<string, unknown>).topK = 6), /strategyHash/u],
    ["spec with cost", (r) => ((r.spec as Record<string, unknown>).costBpsPerSide = 10), /spec-invalid/u],
    ["reject without gates", (r) => ((r.decision = "EXPLORATORY_REJECT_GATE"), (r.gateFailures = [])), /reject-without-gates/u],
    ["cumulative trials reset", (r) => (r.cumulativeSearchTrials = 1), /cumulativeSearchTrials/u],
    ["tampered without rehash", (r) => (r.objective = 99), /:hash/u, false],
  ];
  for (const [name, edit, re, rehash] of mutations) {
    const problems = tamper(ledgerDir, last, edit, rehash ?? true);
    assert.ok(problems.some((p) => re.test(p)), `${name}: ${problems.join(" | ")}`);
  }
  // middle-line rewrite breaks the chain even when that line is re-hashed
  assert.ok(tamper(ledgerDir, 0, (r) => (r.objective = 1)).some((p) => /prevHash/u.test(p)));
  // truncation / head / manifest / promoted tamper
  const copy = mkdtempSync(join(tmpdir(), "crypto-tamper-"));
  const dst = join(copy, "autoresearch-crypto-ledger");
  cpSync(ledgerDir, dst, { recursive: true });
  const lines = readFileSync(join(dst, TRIALS_FILE), "utf8").split("\n").filter(Boolean);
  writeFileSync(join(dst, TRIALS_FILE), `${lines.slice(0, 2).join("\n")}\n`);
  assert.ok(cryptoLedgerDirProblems(dst).problems.includes("trials:head-not-tip"));
  writeFileSync(join(dst, "promoted.jsonl"), "{}\n");
  assert.ok(cryptoLedgerDirProblems(dst).problems.includes("promoted:must-be-empty"));
  const man = JSON.parse(readFileSync(join(dst, "manifest.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(dst, "manifest.json"), JSON.stringify({ ...man, minCostBpsPerSide: 10 }));
  assert.ok(cryptoLedgerDirProblems(dst).problems.includes("manifest:mismatch"));
  writeFileSync(join(dst, "manifest.json"), JSON.stringify({ ...man, heldOutEvaluated: true }));
  assert.ok(cryptoLedgerDirProblems(dst).problems.includes("manifest:mismatch"));
  // appending through the API refuses a weakened body
  const ledger = new CryptoLedger(ledgerDir);
  const rec = ledger.read()[2]!;
  const { trialSeq: _s, prevHash: _p, hash: _h, ...body } = rec;
  assert.throws(() => ledger.append({ ...body, strategyHash: "x", cumulativeSearchTrials: 4 }), /refusing-append/u);
  assert.throws(() => ledger.append({ ...body, cumulativeSearchTrials: 9 }), /cumulativeSearchTrials/u);
});

test("aggregate-only + ledger location: pair symbols, prices, candles rejected; stock ledgers refused", () => {
  for (const bad of [{ x: "SOL-USD" }, { "BTC-USD": 1 }, { pairs: 3 }, { candles: [] }, { close: 1 }, { volume: 1 }, { ticker: "x" }, { s: "PROVEN" }, { perPairPnl: 1 }, { w: Array(65).fill(0) }])
    assert.throws(() => assertCryptoAggregateOnly(bad), /AGGREGATE/u, JSON.stringify(bad).slice(0, 40));
  assertCryptoAggregateOnly({ universeSize: 12, totalTrades: 3, venue: "COINBASE_EXCHANGE_PUBLIC" });
  for (const d of ["/x/research-ledger", "/x/autoresearch-ledger/sub", "/x/autoresearch-intraday-ledger"]) assert.throws(() => assertCryptoLedgerDir(d), /CRYPTO_LEDGER_LOCATION/u, d);
  assertCryptoLedgerDir("/tmp/autoresearch-crypto-ledger");
  const dir = mkdtempSync(join(tmpdir(), "crypto-init-"));
  initCryptoLedger(dir);
  assert.ok(existsSync(join(dir, "manifest.json")));
  assert.deepEqual(cryptoLedgerDirProblems(dir).problems, []);
});

test("A1: cash-hiding structure is invalid (topK x maxSingleWeight >= 1), the mutator never produces it, and low invested weight is gated", () => {
  const hide = { ...DEFAULT_CRYPTO_SEED_SPEC, topK: 1, maxSingleWeight: 0.2 };
  assert.throws(() => validateCryptoSpec(hide), /topK-x-maxSingleWeight-below-1/u);
  assert.throws(() => validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, topK: 4, maxSingleWeight: 0.24 }), /topK-x-maxSingleWeight-below-1/u);
  validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, topK: 5, maxSingleWeight: 0.2 });
  validateCryptoSpec({ ...DEFAULT_CRYPTO_SEED_SPEC, topK: 1, maxSingleWeight: 1 });
  assert.throws(() => canonicalizeCryptoSpec(hide), /topK-x-maxSingleWeight/u);
  assert.throws(() => hashCryptoSpec(hide), /topK-x-maxSingleWeight/u);
  const sim = syntheticColumnar({ pairs: ["BTC-USD", "ETH-USD", "SOL-USD"], bars: 600 });
  assert.throws(() => simulateCryptoWindow(sim, computeCryptoFeatures(sim), hide, {}, { fromBar: 400, toBar: 599 }), /topK-x-maxSingleWeight/u);
  let parent = DEFAULT_CRYPTO_SEED_SPEC;
  const seen = new Set<string>();
  const opsSeen = new Set<string>();
  for (let s = 0; s < 1500; s += 1) {
    const c = proposeCryptoChild(parent, trialRng(3, s), seen);
    if (!c) continue;
    opsSeen.add(c.mutationOp);
    assert.ok(c.spec.topK * c.spec.maxSingleWeight >= 1 - 1e-12, `${c.mutationOp}: ${c.spec.topK} x ${c.spec.maxSingleWeight}`);
    assert.deepEqual(canonicalizeCryptoSpec(c.spec), c.spec);
    assert.ok(c.spec.minRebalanceDelta >= 0 && c.spec.minRebalanceDelta <= 0.4 + 1e-12, `delta ${c.spec.minRebalanceDelta}`);
    assert.ok([24, 72, 168, 240, 336, 504, 720].includes(c.spec.rebalanceEveryBars), `rebalance ${c.spec.rebalanceEveryBars}`);
    assert.ok([0, 1, 2, 3, 4, 6].includes(c.spec.rankHysteresis) && [0, 72, 168, 336].includes(c.spec.minHoldBars));
    for (const k of ["btcCoreWeight", "riskOffBtcWeight"] as const) {
      const v = c.spec[k];
      assert.ok(v === undefined || (v > 0 && v <= 0.5), `${k} ${v}`);
    }
    const bt = c.spec.regimeFilter.breadthThreshold;
    assert.ok(bt === null || (bt >= 0.2 && bt <= 0.8), `breadth ${bt}`);
    assert.ok(!/cost|delay|granularity|penalty|heldOut/iu.test(JSON.stringify(c.spec)));
    seen.add(hashCryptoSpec(c.spec));
    parent = c.spec;
  }
  for (const op of ["adjust_rank_hysteresis", "adjust_min_hold", "adjust_breadth_filter", "adjust_rebalance_every", "adjust_min_rebalance_delta"]) assert.ok(opsSeen.has(op), op);
  const low = judge({ meanInvestedWeight: 0.24 });
  assert.equal(low.decision, "EXPLORATORY_REJECT_GATE");
  assert.ok(low.gateFailures.includes("mean-invested-weight-below-25pct"));
  assert.equal(judge({ meanInvestedWeight: 0.25 }).decision, "EXPLORATORY_KEEP");
  assert.ok(judge({ meanInvestedWeight: Number.NaN }).gateFailures.includes("mean-invested-weight-below-25pct"));
  const { ledgerDir } = loopLedger(1);
  const bad = tamper(ledgerDir, 0, (r) => Object.assign(r.spec as Record<string, unknown>, { topK: 1, maxSingleWeight: 0.2 }));
  assert.ok(bad.some((p) => /spec-invalid/u.test(p)), bad.join("|"));
});

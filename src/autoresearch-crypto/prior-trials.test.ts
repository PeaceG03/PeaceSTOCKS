// Close the fresh-ledger N=1 DSR/Holm loophole: priorTrials floor, no re-seeding of prior dev winners,
// v2 CLI default / refusal of V2_PRIOR_TRIALS_FLOOR = 1600, and the discarded KEEP of run 47013054606 trialSeq 0.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { writeCryptoCache } from "./columnar-cache";
import { DELISTED_COVERAGE } from "./config";
import { judgeCryptoTrial } from "./judge";
import { assertCryptoAggregateOnly, CryptoLedger, initCryptoLedger } from "./ledger";
import { effectivePriorTrialsOf, nextCumulativeSearchTrials, resolvePriorTrials, runCryptoLoop } from "./runner";
import { CRYPTO_SEED_TEMPLATES, DEFENSIVE_SEED_TEMPLATES } from "./seeds";
import { hashCryptoSpec } from "./spec";
import type { CryptoMetrics } from "./simulator";
import { syntheticColumnar } from "./test-fixtures";
import { UNIVERSE_V2 } from "./universe";
import { parseV2PriorTrials, runV2, V2_PRIOR_TRIALS_FLOOR } from "./v2-cli";
import { CRYPTO_V2_LEDGER_PROFILE } from "./v2";

const H308 = "77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8";
const FROZEN_HASHES = [
  "08ad3ce7fba6e05428c0299882961c4811079f3ed2b72cf252ca4fe0e8fb3678",
  "bc184b4d8359b5c5ea9496db8fabb04dd4c02596c6e3a8c4ed004d22b536e64f",
  "e29c602a0f31ace179d46533ee401b75f5717ff614edec2fb5663ddb8ef90835",
  "ae471fa37eea7f5d9a773dad9e17fa51fef4067cfbdcb5f951ee5b7e812415e4",
  H308,
] as const;
const DOCS = fileURLToPath(new URL("../../docs/CRYPTO_PAPER_PICKER.md", import.meta.url));

const CFG = { granularity: 3600, costBpsPerSide: 50, executionDelayBars: 1, untradedEndPenaltyBps: 50 } as const;

/** Dev-window metrics of run 47007048557 / 47013054606 hash 77b6f920… (the discarded N=1 KEEP). Aggregate only. */
const SEQ308_METRICS: CryptoMetrics = {
  folds: 5,
  foldsPositive: 4,
  foldExcessBtcSharpe: [0, 0, 0, 0, 0],
  days: 521,
  barsEvaluated: 12398,
  netSharpe: 1.913602804138519,
  excessBtcSharpe: 0.933753054474202,
  excessEwSharpe: 0.9977276950724309,
  excessBtcSharpePerDay: 0.048874868650348034,
  excessBtcSkew: -0.01858609319613015,
  excessBtcKurtosis: 8.678089055915974,
  rawP: 0.13229892736235438,
  totalReturnNet: 1.2885819142348875,
  btcBenchmarkTotalReturn: 0.1510098822890431,
  ewBenchmarkTotalReturn: -0.24993447516400047,
  maxDrawdown: 0.16340307123692943,
  btcBenchmarkMaxDrawdown: 0.438833809560617,
  ewBenchmarkMaxDrawdown: 0.5874235712160437,
  totalTrades: 103,
  rebalances: 0,
  skippedRebalances: 0,
  stopExits: 0,
  carriedFills: 0,
  untradedEndPending: 0,
  turnover: 0,
  annualizedTurnover: 24.86910090357098,
  meanCostBps: 50,
  totalCostFraction: 0.17749043247617094,
  activeBarFraction: 0.3973221487336667,
  meanInvestedWeight: 0.32394689467589544,
  embargoBars: 0,
};

const judgeAt = (n: number) =>
  judgeCryptoTrial({
    metrics: SEQ308_METRICS,
    evalConfig: CFG,
    heldOutEvaluated: false,
    delistedCoverage: DELISTED_COVERAGE,
    survivorshipDisclosure: true,
    championScore: null,
    cumulativeSearchTrials: n,
  });

const v1Ledger = (): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "crypto-prior-")), "autoresearch-crypto-ledger");
  initCryptoLedger(dir);
  return dir;
};
const v2Ledger = (): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "crypto-prior-v2-")), CRYPTO_V2_LEDGER_PROFILE.rel);
  initCryptoLedger(dir, CRYPTO_V2_LEDGER_PROFILE);
  return dir;
};

test("no defensive seed reuses seq 308 (77b6f920…) or any registered frozen candidate hash", () => {
  const seedHashes = DEFENSIVE_SEED_TEMPLATES.map((t) => hashCryptoSpec(t.spec));
  assert.equal(new Set(seedHashes).size, 8);
  assert.ok(!seedHashes.includes(H308), "defensive seed catalog still contains seq 308");
  for (const h of FROZEN_HASHES) assert.ok(!seedHashes.includes(h), `a defensive seed reuses frozen hash ${h.slice(0, 8)}`);
  // standard seeds are also not a sneak re-seed of a frozen candidate
  for (const t of CRYPTO_SEED_TEMPLATES) assert.ok(!(FROZEN_HASHES as readonly string[]).includes(hashCryptoSpec(t.spec)), t.name);
  assert.equal(CRYPTO_SEED_TEMPLATES.length, 14);
  assert.equal(CRYPTO_SEED_TEMPLATES.some((t) => t.spec.stopCooldownBars !== undefined || t.spec.regimeFilter.exitOnRegimeOff === true), false);
});

test("resolvePriorTrials: default 0, finite non-negative integers only", () => {
  assert.equal(resolvePriorTrials(undefined), 0);
  assert.equal(resolvePriorTrials(0), 0);
  assert.equal(resolvePriorTrials(1600), 1600);
  for (const bad of [-1, 1.5, Number.NaN, Infinity, -0.1, "1600", null, true]) {
    assert.throws(() => resolvePriorTrials(bad), /CRYPTO_LOOP:prior-trials/u, String(bad));
  }
  assert.equal(effectivePriorTrialsOf(0, 1600), 1600);
  assert.equal(effectivePriorTrialsOf(2000, 1600), 2000);
  assert.equal(effectivePriorTrialsOf(100, 50), 100);
  assert.equal(nextCumulativeSearchTrials(0, 1600, 0), 1601);
  assert.equal(nextCumulativeSearchTrials(2000, 1600, 2000), 2001);
  assert.equal(nextCumulativeSearchTrials(50, 1600, 1650), 1651, "resume continues past the last recorded cumulative");
});

test("priorTrials: 1600 on a fresh ledger makes trial 0 report cumulativeSearchTrials === 1601 and a seq-308-level Sharpe is REJECTED, not KEPT", () => {
  // Judge: the same path that KEPT at N=1 (run 47013054606 trialSeq 0) is rejected at N=1601
  const at1 = judgeAt(1);
  assert.equal(at1.decision, "EXPLORATORY_KEEP");
  assert.ok(at1.deflatedSharpe >= 0.5 && at1.holmAdjustedP <= 0.5);
  assert.deepEqual(at1.gateFailures, []);
  const at1601 = judgeAt(1601);
  assert.equal(at1601.decision, "EXPLORATORY_REJECT_GATE");
  assert.ok(at1601.deflatedSharpe < 0.5, `DSR at N=1601 was ${at1601.deflatedSharpe}`);
  assert.ok(at1601.holmAdjustedP > 0.5, `Holm at N=1601 was ${at1601.holmAdjustedP}`);
  assert.ok(at1601.gateFailures.includes("deflated-sharpe-below-0.5"));
  assert.ok(at1601.gateFailures.includes("holm-adjusted-p-above-0.5"));

  // Runner: fresh ledger + priorTrials 1600 => first trial is judged and logged at N=1601
  const data = syntheticColumnar({ bars: 8000, seed: 17 });
  let n = 0;
  const ledgerDir = v1Ledger();
  const summary = runCryptoLoop({
    data,
    ledgerDir,
    seed: 1,
    maxTrials: 2,
    maxSeconds: 600,
    evalConfig: {},
    runId: "prior-1600",
    priorTrials: 1600,
    now: () => `2026-12-02T00:00:0${n++ % 10}Z`,
  });
  assert.equal(summary.startTrialSeq, 0);
  assert.equal(summary.trialsThisRun, 2);
  assert.equal(summary.priorTrialsFloor, 1600);
  assert.equal(summary.effectivePriorTrials, 1600);
  assert.equal(summary.cumulativeSearchTrials, 1602);
  assertCryptoAggregateOnly(summary, "summary");
  const recs = new CryptoLedger(ledgerDir).read();
  assert.equal(recs.length, 2);
  assert.equal(recs[0]!.trialSeq, 0);
  assert.equal(recs[0]!.cumulativeSearchTrials, 1601);
  assert.equal(recs[1]!.trialSeq, 1);
  assert.equal(recs[1]!.cumulativeSearchTrials, 1602);
  // resume on the same ledger with the same floor continues at 1603 (does not reset or double-count)
  const s2 = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 1, maxSeconds: 600, evalConfig: {}, runId: "prior-1600-resume", priorTrials: 1600 });
  assert.equal(s2.startTrialSeq, 2);
  assert.equal(s2.effectivePriorTrials, 1600);
  assert.equal(s2.cumulativeSearchTrials, 1603);
  assert.equal(new CryptoLedger(ledgerDir).read().at(-1)!.cumulativeSearchTrials, 1603);
});

test("default priorTrials is 0: first trial is still N=1 and the summary stays byte-identical (no floor fields)", () => {
  const data = syntheticColumnar({ bars: 8000, seed: 17 });
  const ledgerDir = v1Ledger();
  const summary = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 1, maxSeconds: 600, evalConfig: {}, runId: "prior-default" });
  assert.equal("priorTrialsFloor" in summary, false);
  assert.equal("effectivePriorTrials" in summary, false);
  assert.equal(summary.cumulativeSearchTrials, 1);
  assert.equal(new CryptoLedger(ledgerDir).read()[0]!.cumulativeSearchTrials, 1);
  // a persisted ledger longer than the requested floor is not double-counted: next N is L+1
  const s2 = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 1, maxSeconds: 600, evalConfig: {}, runId: "prior-max", priorTrials: 0 });
  assert.equal(s2.startTrialSeq, 1);
  assert.equal(s2.cumulativeSearchTrials, 2);
  const s3 = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials: 1, maxSeconds: 600, evalConfig: {}, runId: "prior-below-L", priorTrials: 1 });
  assert.equal(s3.effectivePriorTrials, 2); // max(L=2, 1) = 2
  assert.equal(s3.cumulativeSearchTrials, 3);
});

test("v2-cli: --prior-trials defaults to 1600 and refuses any value below the floor", () => {
  assert.equal(V2_PRIOR_TRIALS_FLOOR, 1600);
  assert.equal(parseV2PriorTrials(undefined), 1600);
  assert.equal(parseV2PriorTrials("1600"), 1600);
  assert.equal(parseV2PriorTrials("2000"), 2000);
  for (const raw of ["0", "1", "1599", "1599.0"]) assert.throws(() => parseV2PriorTrials(raw), /CRYPTO_V2_CLI:prior-trials/u, raw);
  assert.throws(() => parseV2PriorTrials("-1"), /prior-trials-not-an-integer|below-floor/u);
  assert.throws(() => parseV2PriorTrials("abc"), /prior-trials-not-an-integer/u);

  const cache = mkdtempSync(join(tmpdir(), "crypto-v2-cache-prior-"));
  writeCryptoCache(cache, syntheticColumnar({ pairs: UNIVERSE_V2, bars: 8000, seed: 23 }));
  const args = (extra: Record<string, string> = {}): string[] => {
    const a = {
      cache,
      "ledger-dir": v2Ledger(),
      out: join(mkdtempSync(join(tmpdir(), "crypto-v2-out-prior-")), "summary.json"),
      seed: "1",
      "max-trials": "1",
      "max-seconds": "600",
      "cost-bps": "50",
      "execution-delay-bars": "1",
      "run-id": "v2-prior",
      ...extra,
    };
    return Object.entries(a).flatMap(([k, v]) => [`--${k}`, v]);
  };
  assert.throws(() => runV2(args({ "prior-trials": "1599" })), /prior-trials-below-floor/u);
  assert.throws(() => runV2(args({ "prior-trials": "0" })), /prior-trials-below-floor/u);
  const omitted = args();
  runV2(omitted);
  const summary = JSON.parse(readFileSync(omitted[omitted.indexOf("--out") + 1]!, "utf8")) as {
    priorTrialsFloor: number;
    effectivePriorTrials: number;
    cumulativeSearchTrials: number;
    trialsThisRun: number;
  };
  assert.equal(summary.priorTrialsFloor, 1600);
  assert.equal(summary.effectivePriorTrials, 1600);
  assert.equal(summary.trialsThisRun, 1);
  assert.equal(summary.cumulativeSearchTrials, 1601);
  assertCryptoAggregateOnly(summary, "v2-summary");
  const recs = new CryptoLedger(omitted[omitted.indexOf("--ledger-dir") + 1]!, CRYPTO_V2_LEDGER_PROFILE).read();
  assert.equal(recs[0]!.cumulativeSearchTrials, 1601);
  const explicit = args({ "prior-trials": "1600" });
  runV2(explicit);
  assert.equal((JSON.parse(readFileSync(explicit[explicit.indexOf("--out") + 1]!, "utf8")) as { cumulativeSearchTrials: number }).cumulativeSearchTrials, 1601);
});

test("docs record the discarded false KEEP and the 1600-trial v2 floor", () => {
  const docs = readFileSync(DOCS, "utf8");
  assert.match(docs, /unearned and discarded/u);
  assert.match(docs, /47013054606/u);
  assert.match(docs, /V2_PRIOR_TRIALS_FLOOR = 1600/u);
  for (const id of ["46990942110", "47002943887", "47007048557", "47013054606"]) assert.ok(docs.includes(id), id);
  assert.match(docs, /removed from defensive seed 0/u);
  assert.match(docs, /77b6f920/u);
});

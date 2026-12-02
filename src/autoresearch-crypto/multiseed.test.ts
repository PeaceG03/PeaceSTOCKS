import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordHash } from "../autoresearch/ledger";
import { UNIVERSE } from "./config";
import { assertCryptoAggregateOnly, cryptoLedgerDirProblems, initCryptoLedger, type CryptoTrialRecord } from "./ledger";
import {
  applyCryptoMutation,
  CRYPTO_MUTATION_OPS,
  isCryptoOpEligible,
  isValidCryptoMutationOp,
  proposeCompoundChild,
  proposeCryptoChild,
  trialRng,
  type CryptoMutationOp,
} from "./mutator";
import { runCryptoLoop } from "./runner";
import { bestExploratoryOf, clearsActivityFloors, planCryptoTrial, rankExploratory } from "./search";
import { assertDistinctSeedTemplates, CRYPTO_SEED_TEMPLATES } from "./seeds";
import { canonicalizeCryptoSpec, DEFAULT_CRYPTO_SEED_SPEC, hashCryptoSpec, validateCryptoSpec, type CryptoStrategySpec } from "./spec";
import { syntheticColumnar } from "./test-fixtures";

const TRIALS = "trials.jsonl";
const fresh = (): string => {
  const dir = join(mkdtempSync(join(tmpdir(), "crypto-ms-")), "autoresearch-crypto-ledger");
  initCryptoLedger(dir);
  return dir;
};
const FULL = syntheticColumnar({ bars: 19_608, seed: 23 });
const DRIFT_DOWN = Object.fromEntries(UNIVERSE.map((p) => [p, -0.00003]));
const DOWN = syntheticColumnar({ bars: 19_608, seed: 31, drift: DRIFT_DOWN });
/** Smaller (still 5-fold-valid) grid for the tests that only need a long trial sequence, not full size. */
const MID = syntheticColumnar({ bars: 8000, seed: 31, drift: DRIFT_DOWN });
const MID_UP = syntheticColumnar({ bars: 8000, seed: 23 });

test("seed catalog: 11-14 distinct hypotheses, each valid, canonical, mutually distinct; template 0 is the default seed", () => {
  const T = CRYPTO_SEED_TEMPLATES;
  assert.ok(T.length >= 11 && T.length <= 14, `${T.length} templates`);
  assert.equal(hashCryptoSpec(T[0]!.spec), hashCryptoSpec(DEFAULT_CRYPTO_SEED_SPEC));
  assert.equal(new Set(T.map((t) => hashCryptoSpec(t.spec))).size, T.length);
  assert.equal(new Set(T.map((t) => t.name)).size, T.length);
  for (const t of T) {
    validateCryptoSpec(t.spec);
    assert.deepEqual(canonicalizeCryptoSpec(t.spec), t.spec, t.name);
    assert.ok(t.spec.topK * t.spec.maxSingleWeight >= 1 - 1e-12, t.name);
    assert.ok(t.hypothesis.length > 10);
    assert.ok(!/cost|delay|granularity|penalty|heldOut/iu.test(JSON.stringify(t.spec)), t.name);
  }
  assert.doesNotThrow(() => assertDistinctSeedTemplates(T));
  assert.throws(() => assertDistinctSeedTemplates([T[0]!, { ...T[1]!, name: "other", spec: T[0]!.spec }]), /duplicate-template/u);
  assert.throws(() => assertDistinctSeedTemplates([T[0]!, { ...T[1]!, name: T[0]!.name }]), /duplicate-name/u);
  // distinct hypotheses: the catalog spans cadence, stop modes, weighting, breadth gating, topK, and feature families
  const by = <K>(f: (s: CryptoStrategySpec) => K): number => new Set(T.map((t) => f(t.spec))).size;
  assert.ok(by((s) => s.rebalanceEveryBars) >= 4 && by((s) => s.stop.mode) === 3 && by((s) => s.weighting) === 2 && by((s) => s.topK) >= 3);
  assert.ok(T.some((t) => t.spec.regimeFilter.breadthThreshold !== null) && T.some((t) => t.spec.terms.some((x) => x.weight < 0)));
  assert.ok(T.some((t) => t.spec.terms.some((x) => x.feature === "trend_sma_720h")) && T.some((t) => t.spec.terms.some((x) => x.feature === "rsi_rev_24h")));
});

test("M2: adjust_breadth_filter / adjust_regime are ineligible while the regime filter is off; never emitted, never a no-op", () => {
  const off: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, regimeFilter: { ...DEFAULT_CRYPTO_SEED_SPEC.regimeFilter, enabled: false } };
  assert.equal(isCryptoOpEligible(off, "adjust_breadth_filter"), false);
  assert.equal(isCryptoOpEligible(off, "adjust_regime"), false);
  assert.equal(isCryptoOpEligible(DEFAULT_CRYPTO_SEED_SPEC, "adjust_breadth_filter"), true);
  for (const op of ["adjust_breadth_filter", "adjust_regime"] as const) assert.throws(() => applyCryptoMutation(off, op, trialRng(1, 1)), /ineligible-op/u, op);
  const offHash = hashCryptoSpec(off);
  const opsSeen = new Set<string>();
  let parent = off;
  const seen = new Set<string>([offHash]);
  for (let s = 0; s < 1500; s += 1) {
    const rng = trialRng(7, s);
    const c = s % 3 === 0 ? proposeCompoundChild(parent, rng, seen) : proposeCryptoChild(parent, rng, seen);
    if (!c) continue;
    const ops = c.mutationOp.replace("compound:", "").split("+");
    for (const op of ops) opsSeen.add(op);
    // while the filter is off in the PARENT the first op can never be a regime-parameter op
    assert.ok(!["adjust_breadth_filter", "adjust_regime"].includes(ops[0]!) || parent.regimeFilter.enabled, `${c.mutationOp} on a disabled-regime parent`);
    assert.notEqual(hashCryptoSpec(c.spec), hashCryptoSpec(parent), "never a no-op");
    seen.add(hashCryptoSpec(c.spec));
    parent = c.spec;
  }
  assert.ok(opsSeen.has("toggle_regime_filter"), "the filter can still be switched back on");
  // dedicated disabled-regime walk: never toggled, breadth op never appears
  let p = off;
  const seen2 = new Set<string>([offHash]);
  for (let s = 0; s < 400; s += 1) {
    const c = proposeCryptoChild(p, trialRng(11, s), seen2);
    if (!c) continue;
    assert.notEqual(c.mutationOp, "adjust_breadth_filter");
    assert.notEqual(c.mutationOp, "adjust_regime");
    seen2.add(hashCryptoSpec(c.spec));
    if (c.spec.regimeFilter.enabled) continue; // stay on disabled-regime parents
    p = c.spec;
  }
  // the proposer draws only from ELIGIBLE ops: a constant rng that always picks the last op of the list still finds a child
  const last = proposeCryptoChild(off, () => 0.9999999, new Set());
  assert.ok(last, "last eligible op is a real op");
  assert.ok(!["adjust_breadth_filter", "adjust_regime"].includes(last!.mutationOp));
  // proposers never return a child equal to the parent, even with an EMPTY seen set and clamp-prone parents
  const edge: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, minRebalanceDelta: 0.05, rebalanceEveryBars: 24, rankHysteresis: 0, minHoldBars: 0, topK: 6, maxSingleWeight: 0.2 };
  for (let s = 0; s < 300; s += 1) {
    const one = proposeCryptoChild(edge, trialRng(4, s), new Set());
    assert.notEqual(hashCryptoSpec(one!.spec), hashCryptoSpec(edge));
    assert.notEqual(hashCryptoSpec(proposeCompoundChild(edge, trialRng(4, s), new Set())!.spec), hashCryptoSpec(edge));
  }
  // a stop with mode "none" only ever changes its mode (a pct change would be a no-op)
  const none: CryptoStrategySpec = { ...DEFAULT_CRYPTO_SEED_SPEC, stop: { mode: "none", pct: 0.2 } };
  for (let s = 0; s < 50; s += 1) assert.notEqual(applyCryptoMutation(none, "adjust_stop", trialRng(2, s)).stop.mode, "none");
});

test("mutator: every eligible op yields a valid canonical spec on every seed template; compound labels are valid ledger ops", () => {
  const seen = new Set<string>();
  let valid = 0;
  for (const t of CRYPTO_SEED_TEMPLATES)
    for (const op of CRYPTO_MUTATION_OPS) {
      if (!isCryptoOpEligible(t.spec, op)) continue;
      for (let s = 0; s < 10; s += 1) {
        const c = applyCryptoMutation(t.spec, op, trialRng(s, 3));
        const sleeve = op === "adjust_btc_core" ? "btcCoreWeight" : op === "adjust_risk_off_btc" ? "riskOffBtcWeight" : "";
        assert.deepEqual(Object.keys(c).filter((k) => k !== sleeve).sort(), Object.keys(t.spec).filter((k) => k !== sleeve).sort());
        try {
          validateCryptoSpec(c); // a raw op may break a bound (e.g. topK x maxSingleWeight); the proposer then skips it
          canonicalizeCryptoSpec(c);
          valid += 1;
        } catch (e) {
          assert.match(String(e), /CRYPTO_SPEC_INVALID/u);
        }
      }
    }
  assert.ok(valid > 100, `valid raw mutations ${valid}`);
  let parent = DEFAULT_CRYPTO_SEED_SPEC;
  for (let s = 0; s < 1200; s += 1) {
    const c = proposeCompoundChild(parent, trialRng(5, s), seen) ?? proposeCryptoChild(parent, trialRng(5, s), seen);
    if (!c) continue;
    assert.ok(isValidCryptoMutationOp(c.mutationOp), c.mutationOp);
    assert.ok(c.spec.topK * c.spec.maxSingleWeight >= 1 - 1e-12, `${c.mutationOp}: ${c.spec.topK} x ${c.spec.maxSingleWeight}`);
    assert.deepEqual(canonicalizeCryptoSpec(c.spec), c.spec);
    seen.add(hashCryptoSpec(c.spec));
    parent = c.spec;
  }
  for (const ok of ["seed", "seed_restart", "adjust_stop", "compound:adjust_stop+adjust_top_k"]) assert.ok(isValidCryptoMutationOp(ok), ok);
  for (const bad of ["", "seed2", "compound:adjust_stop+adjust_stop", "compound:adjust_stop+nope", "compound:adjust_stop", "compound:adjust_stop+adjust_top_k+adjust_min_hold", "adjust_stop ", 7, null, "PROVEN"]) assert.ok(!isValidCryptoMutationOp(bad), String(bad));
  // compound is a genuine 2-step change: differs from the parent and from the intermediate
  const c = proposeCompoundChild(DEFAULT_CRYPTO_SEED_SPEC, trialRng(1, 1), new Set())!;
  assert.match(c.mutationOp, /^compound:[a-z_]+\+[a-z_]+$/u);
  assert.notEqual(hashCryptoSpec(c.spec), hashCryptoSpec(DEFAULT_CRYPTO_SEED_SPEC));
});

function runLoop(data: typeof FULL, maxTrials: number, ledgerDir = fresh(), runId = "ms") {
  const summary = runCryptoLoop({ data, ledgerDir, seed: 1, maxTrials, maxSeconds: 600, evalConfig: {}, runId });
  return { ledgerDir, summary, ...cryptoLedgerDirProblems(ledgerDir) };
}

test("full-size dry run (12 x 19,608, max_trials 300): all 300 unique trials, valid chain, honest verdicts, seeds first", () => {
  for (const [name, data] of [["default-data", FULL], ["down-data", DOWN]] as const) {
    const { summary, records, problems } = runLoop(data, 300);
    assert.deepEqual(problems, [], name);
    assert.equal(summary.stopReason, "max-trials", name);
    assert.equal(records.length, 300);
    assert.equal(summary.trialsThisRun, 300);
    assert.equal(summary.cumulativeSearchTrials, 300);
    assert.equal(new Set(records.map((r) => r.strategyHash)).size, 300, "300 unique strategies");
    records.forEach((r, k) => {
      assert.equal(r.trialSeq, k);
      assert.equal(r.cumulativeSearchTrials, k + 1, "cumulativeSearchTrials strictly 1..N");
      assert.ok(["EXPLORATORY_KEEP", "EXPLORATORY_REVERT", "EXPLORATORY_REJECT_GATE"].includes(r.decision));
      assert.equal(r.heldOutEvaluated, false);
      assert.equal(r.delistedCoverage, "MISSING");
      assert.equal(r.survivorshipDisclosure, true);
      assertCryptoAggregateOnly(r);
    });
    // the catalog first: `seed` then `seed_restart` with a null parent; afterwards every trial has an earlier parent
    assert.deepEqual(records.slice(0, CRYPTO_SEED_TEMPLATES.length).map((r) => r.mutationOp), ["seed", ...new Array<string>(CRYPTO_SEED_TEMPLATES.length - 1).fill("seed_restart")]);
    assert.deepEqual(records.slice(0, CRYPTO_SEED_TEMPLATES.length).map((r) => r.strategyHash), CRYPTO_SEED_TEMPLATES.map((t) => hashCryptoSpec(t.spec)));
    assert.ok(records.slice(CRYPTO_SEED_TEMPLATES.length).every((r) => r.parentStrategyHash !== null && !["seed", "seed_restart"].includes(r.mutationOp)));
    assert.equal(summary.seedTrials, CRYPTO_SEED_TEMPLATES.length);
    // champion only ever comes from a KEEP (every gate passed); bestExploratory is separate and may be a rejected trial
    const keeps = records.filter((r) => r.decision === "EXPLORATORY_KEEP");
    assert.ok(keeps.every((r) => r.gateFailures.length === 0 && r.objective !== null));
    assert.equal(summary.championTrialSeq, keeps.at(-1)?.trialSeq ?? null);
    assert.equal(summary.championStrategyHash, keeps.at(-1)?.strategyHash ?? null);
    assert.equal(summary.bestExploratoryTrialSeq, bestExploratoryOf(records)!.trialSeq);
    assert.equal(summary.bestExploratoryStrategyHash, bestExploratoryOf(records)!.strategyHash);
    assert.equal(summary.compoundTrials, records.filter((r) => r.mutationOp.startsWith("compound:")).length);
    if (name === "default-data") assert.ok(summary.compoundTrials > 0 && summary.championTrialSeq !== null, "a champion's exhausted neighbourhood continues with 2-step children");
    // DSR / Holm honest: computed at each trial's own cumulative count (never softened), floors untouched
    for (const r of records) assert.ok(r.evalConfig.costBpsPerSide >= 35 && r.evalConfig.executionDelayBars >= 1 && r.evalConfig.untradedEndPenaltyBps >= 50);
    const rejected = records.filter((r) => r.decision === "EXPLORATORY_REJECT_GATE");
    assert.ok(rejected.length > 0 && rejected.every((r) => r.objective === null && r.gateFailures.length > 0));
    if (name === "down-data") {
      assert.equal(summary.championTrialSeq, null, "no trial earned KEEP: no champion");
      assert.equal(summary.decisions.EXPLORATORY_KEEP, 0);
      // without a champion the search climbs from bestExploratory: many distinct parents, parents always logged earlier
      assert.ok(new Set(records.map((r) => r.parentStrategyHash)).size >= 10, "multi-parent progression");
      const bySeq = new Map(records.map((r) => [r.strategyHash, r.trialSeq]));
      for (const r of records) if (r.parentStrategyHash) assert.ok(bySeq.get(r.parentStrategyHash)! < r.trialSeq);
    }
  }
});

test("search progression: parent = champion if one exists, else bestExploratory; compound steps once 1-step neighbours are exhausted", () => {
  const { records } = runLoop(MID, 60);
  const seen = new Set(records.map((r) => r.strategyHash));
  const best = bestExploratoryOf(records)!;
  const plan = planCryptoTrial({ records, seen, seed: 1 });
  assert.ok(plan && plan.parentStrategyHash !== null);
  const seqOf = (h: string | null) => records.find((r) => r.strategyHash === h)?.trialSeq;
  assert.ok(seqOf(plan!.parentStrategyHash) !== undefined);
  // no champion: the parent is bestExploratory, except every 4th trial starts from a runner-up elite
  const ranked = rankExploratory(records);
  const exploit = planCryptoTrial({ records: records.slice(0, 60), seen: new Set(records.slice(0, 60).map((r) => r.strategyHash)), seed: 1 });
  assert.equal(exploit!.parentStrategyHash, bestExploratoryOf(records.slice(0, 60))!.strategyHash);
  const sliced = records.slice(0, 59); // trialSeq 59: 59 % 4 === 3
  const rankedSliced = rankExploratory(sliced);
  const runnerUp = planCryptoTrial({ records: sliced, seen: new Set(sliced.map((r) => r.strategyHash)), seed: 1 });
  assert.ok(rankedSliced.slice(1, 4).some((r) => r.strategyHash === runnerUp!.parentStrategyHash), "runner-up elite parent");
  assert.notEqual(runnerUp!.parentStrategyHash, rankedSliced[0]!.strategyHash);
  // a champion pre-empts bestExploratory as the parent
  const forced = records.map((r) => (r.trialSeq === 2 ? { ...r, decision: "EXPLORATORY_KEEP" as const, gateFailures: [], objective: 1 } : r));
  const withChamp = planCryptoTrial({ records: forced, seen, seed: 1 });
  assert.equal(withChamp!.parentStrategyHash, forced[2]!.strategyHash);
  assert.notEqual(forced[2]!.strategyHash, best.strategyHash);
  // exhaust every 1-step neighbour of the parent: the plan falls to a compound child of the SAME parent
  const parentRec = records.find((r) => r.strategyHash === plan!.parentStrategyHash)!;
  const seenAll = new Set(seen);
  for (const op of CRYPTO_MUTATION_OPS)
    for (let k = 0; k < 600; k += 1) {
      try {
        seenAll.add(hashCryptoSpec(canonicalizeCryptoSpec(validateCryptoSpec(applyCryptoMutation(parentRec.spec, op, trialRng(k, 7))))));
      } catch {
        /* ineligible or invalid raw mutation */
      }
    }
  for (let k = 0; k < 20; k += 1) assert.equal(proposeCryptoChild(parentRec.spec, trialRng(1, k), seenAll), undefined, "1-step neighbourhood exhausted");
  const fall = planCryptoTrial({ records, seen: seenAll, seed: 1 });
  assert.ok(fall, "search continues");
  assert.ok(fall!.mutationOp.startsWith("compound:"), `fell to ${fall!.mutationOp}`);
  assert.equal(fall!.parentStrategyHash, plan!.parentStrategyHash, "the 2-step child is tried on the same parent before another elite");
  assert.ok(!seenAll.has(hashCryptoSpec(fall!.spec)));
  // an unseen template always wins over mutation (seed restart)
  const seenMinusLast = new Set(seen);
  seenMinusLast.delete(hashCryptoSpec(CRYPTO_SEED_TEMPLATES.at(-1)!.spec));
  const restart = planCryptoTrial({ records, seen: seenMinusLast, seed: 1 });
  assert.equal(restart!.mutationOp, "seed_restart");
  assert.equal(restart!.parentStrategyHash, null);
  assert.equal(hashCryptoSpec(restart!.spec), hashCryptoSpec(CRYPTO_SEED_TEMPLATES.at(-1)!.spec));
});

test("bestExploratory ranking: floors-clearing first, then excess Sharpe vs BTC, then earliest; separate from the champion", () => {
  const { records } = runLoop(MID, 30);
  const mk = (seq: number, patch: Partial<CryptoTrialRecord["devMetrics"]>): CryptoTrialRecord => ({ ...records[seq]!, devMetrics: { ...records[seq]!.devMetrics, totalTrades: 50, activeBarFraction: 0.5, meanInvestedWeight: 0.5, ...patch } });
  const hiButIdle = mk(1, { excessBtcSharpe: 5, meanInvestedWeight: 0.1 });
  const loButActive = mk(2, { excessBtcSharpe: -2 });
  const midActive = mk(3, { excessBtcSharpe: -1 });
  const tieA = mk(4, { excessBtcSharpe: -1 });
  const nan = mk(5, { excessBtcSharpe: Number.NaN });
  assert.equal(clearsActivityFloors(hiButIdle), false);
  assert.equal(clearsActivityFloors(mk(6, { totalTrades: 19 })), false);
  assert.equal(clearsActivityFloors(mk(6, { activeBarFraction: 0.149 })), false);
  assert.equal(clearsActivityFloors(mk(6, {})), true);
  const ranked = rankExploratory([hiButIdle, loButActive, tieA, midActive, nan]);
  assert.equal(ranked.length, 5);
  assert.deepEqual(ranked.slice(0, 3).map((r) => r.trialSeq), [3, 4, 2], "floors-clearing by excess Sharpe, ties to the earliest trial");
  assert.equal(ranked[3]!.trialSeq, 5, "NaN Sharpe ranks below every finite one among floors-clearing trials");
  assert.equal(ranked.at(-1)!.trialSeq, 1, "floors-failing trial ranks last even with a higher Sharpe");
  assert.equal(bestExploratoryOf(ranked)!.trialSeq, 3);
  // the ranking never touches the judge: a rejected trial can be bestExploratory but is never a champion
  assert.equal(bestExploratoryOf([hiButIdle])!.decision, hiButIdle.decision);
});

test("resume: 120 + 80 trials plan exactly the same ledger as 200 straight (deterministic, rebuilt from the ledger)", () => {
  const straight = runLoop(MID, 200);
  const dir = fresh();
  runLoop(MID, 120, dir, "a");
  runLoop(MID, 80, dir, "b");
  const resumed = cryptoLedgerDirProblems(dir);
  assert.deepEqual(resumed.problems, []);
  assert.deepEqual(resumed.records.map((r) => [r.strategyHash, r.parentStrategyHash, r.mutationOp]), straight.records.map((r) => [r.strategyHash, r.parentStrategyHash, r.mutationOp]));
});

function tamper(ledgerDir: string, k: number, edit: (r: Record<string, unknown>) => void): string[] {
  return cryptoLedgerDirProblems(tamperedDir(ledgerDir, k, edit)).problems;
}

function tamperedDir(ledgerDir: string, k: number, edit: (r: Record<string, unknown>) => void): string {
  const copy = mkdtempSync(join(tmpdir(), "crypto-ms-tamper-"));
  const dst = join(copy, "autoresearch-crypto-ledger");
  cpSync(ledgerDir, dst, { recursive: true });
  const lines = readFileSync(join(dst, TRIALS), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
  // rewrite line k and re-chain every later line so only the edited field can be at fault
  edit(lines[k]!);
  let prev = k === 0 ? "0".repeat(64) : (lines[k - 1]!.hash as string);
  for (let i = k; i < lines.length; i += 1) {
    lines[i]!.prevHash = prev;
    lines[i]!.hash = recordHash(lines[i]!);
    prev = lines[i]!.hash as string;
  }
  writeFileSync(join(dst, TRIALS), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  writeFileSync(join(dst, `${TRIALS}.head`), `${JSON.stringify({ trialSeq: lines.length - 1, hash: prev })}\n`);
  return dst;
}

test("ledger check: accepts seed / seed_restart / single-op / compound lineage and rejects forged mutationOp or parent", () => {
  const { ledgerDir, records, problems } = runLoop(MID_UP, 140);
  assert.deepEqual(problems, []);
  const first = CRYPTO_SEED_TEMPLATES.length + 1;
  // every accepted op form passes the checker (the compound form is also exercised end to end by the full-size dry run)
  for (const ok of ["compound:adjust_stop+adjust_top_k", "adjust_stop", "seed_restart"]) assert.deepEqual(tamper(ledgerDir, ok === "seed_restart" ? 3 : first, (r) => { if (ok !== "seed_restart") r.mutationOp = ok; }), [], ok);
  const bad = (name: string, k: number, edit: (r: Record<string, unknown>) => void, re: RegExp) => {
    const p = tamper(ledgerDir, k, edit);
    assert.ok(p.some((x) => re.test(x)), `${name}: ${p.join(" | ")}`);
  };
  bad("unknown op", first, (r) => (r.mutationOp = "teleport"), /mutationOp-invalid/u);
  bad("PROVEN as an op", first, (r) => (r.mutationOp = "PROVEN"), /PROVEN|mutationOp-invalid/u);
  bad("compound with equal halves", first, (r) => (r.mutationOp = "compound:adjust_stop+adjust_stop"), /mutationOp-invalid/u);
  bad("three-step compound", first, (r) => (r.mutationOp = "compound:adjust_stop+adjust_top_k+adjust_min_hold"), /mutationOp-invalid/u);
  // seed markers are pinned to their position: `seed` only at trialSeq 0, `seed_restart` only at trialSeq > 0
  bad("seed marker at trialSeq > 0", 3, (r) => (r.mutationOp = "seed"), /trials:line-3:seed-marker-not-at-trialSeq-0/u);
  bad("seed marker on a mutation row", first, (r) => {
    r.mutationOp = "seed";
    r.parentStrategyHash = null;
  }, /seed-marker-not-at-trialSeq-0/u);
  bad("seed_restart at trialSeq 0", 0, (r) => (r.mutationOp = "seed_restart"), /trials:line-0:seed_restart-at-trialSeq-0/u);
  bad("swapped markers", 0, (r) => (r.mutationOp = "seed_restart"), /seed_restart-at-trialSeq-0/u);
  assert.deepEqual(tamper(ledgerDir, 0, () => undefined), [], "the genuine pair (seed at 0, seed_restart at 1..) is accepted");
  assert.equal(records[0]!.mutationOp, "seed");
  assert.ok(records.slice(1, CRYPTO_SEED_TEMPLATES.length).every((r) => r.mutationOp === "seed_restart"));
  bad("seed with a parent", 0, (r) => (r.parentStrategyHash = "a".repeat(64)), /parentStrategyHash-vs-mutationOp/u);
  bad("seed_restart with a parent", 3, (r) => (r.parentStrategyHash = "a".repeat(64)), /parentStrategyHash-vs-mutationOp/u);
  bad("mutation with a null parent", first, (r) => (r.parentStrategyHash = null), /parentStrategyHash-vs-mutationOp/u);
  bad("parent never logged", first, (r) => (r.parentStrategyHash = "b".repeat(64)), /parent-not-an-earlier-trial/u);
  bad("parent logged LATER", first, (r) => (r.parentStrategyHash = (records[first + 3]!.strategyHash)), /parent-not-an-earlier-trial/u);
  bad("parent is itself", first, (r) => (r.parentStrategyHash = r.strategyHash), /parent-not-an-earlier-trial/u);
  bad("malformed parent hash", first, (r) => (r.parentStrategyHash = "xyz"), /parentStrategyHash-format/u);
});

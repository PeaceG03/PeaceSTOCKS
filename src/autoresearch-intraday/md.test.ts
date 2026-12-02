/**
 * Multi-day (spec v2) intraday engine: simulator, causal features, folds / embargo, seeds, mutator fuzz,
 * ledger lineage, anti-lock-in search and the end-to-end CLI. Synthetic anonymous slots only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoresearchIntradayMain } from "../autoresearch-intraday-cli";
import { recordHash, assertAutoresearchArtifactAggregateOnly } from "../autoresearch/ledger";
import { assertIntradayColumnar, cell, saveIntradayColumnar, type IntradayColumnar } from "./columnar";
import { resolveEvalConfig } from "./constants";
import { evaluateMdSpec, mdEmbargoBars, mdFolds, MD_INSUFFICIENT_DEV_DATA } from "./md-evaluator";
import { BARS_10D, buildChains, computeMdFeatures, MD_FEATURE_LOOKBACK_BARS, MD_FEATURES, MD_MAX_LOOKBACK_BARS, MD_REGIME_FEATURES, type MdFeatureSet } from "./md-features";
import { IntradayLedger, intradayTrialLineProblems, verifyIntradayTrialsText, type IntradayTrialRecord } from "./ledger";
import { runIntradayLoop } from "./loop";
import { runIntradayMdLoop } from "./md-loop";
import {
  applyMdMutation,
  attemptMdCompoundChild,
  isGenuineCompound,
  isMdOpEligible,
  isValidMdMutationOp,
  MD_MUTATION_OPS,
  proposeMdChild,
  proposeMdCompoundChild,
  trialRng,
} from "./md-mutator";
import { MD_FAMILY_ELITES, MD_GLOBAL_SLOT_EVERY, mdBestExploratory, mdChampionOf, mdFamilies, mdFamilyMutationCounts, mdRankExploratory, planMdTrial, proposeMdFromPlan, MD_COMPOUND_EVERY, type MdTrialView } from "./md-search";
import { MD_SEED_TEMPLATES } from "./md-seeds";
import { capFill, mdRiskOn, mdTargets, simulateMdWindow } from "./md-simulator";
import {
  canonicalizeMdSpec,
  hashMdSpec,
  MD_BREADTH_MAX,
  MD_BREADTH_MIN,
  MD_DECISION_BARS,
  MD_MIN_HOLD_SESSIONS,
  MD_RANK_HYSTERESIS,
  MD_REBALANCE_EVERY_SESSIONS,
  MD_REGIME_THRESHOLD_BOUNDS,
  MD_STOP_PCT_MAX,
  MD_STOP_PCT_MIN,
  validateMdSpec,
  type MdStrategySpec,
} from "./md-spec";
import { hashIntradaySpec, DEFAULT_INTRADAY_SEED_SPEC, TOP_K_MAX, TOP_K_MIN, MAX_SINGLE_WEIGHT_MIN, MAX_SINGLE_WEIGHT_CAP } from "./spec";
import { cloneColumnar, linkedFlatColumnar, linkedRandomColumnar, setBar, stepPrice, untrade } from "./test-fixtures";

const tmp = (): string => mkdtempSync(join(tmpdir(), "intraday-md-"));
const CFG = resolveEvalConfig({});
const FEE = CFG.costBpsPerSide / 1e4;
const PEN = CFG.untradedClosePenaltyBps / 1e4;
const near = (a: number, b: number, eps = 1e-9, msg = ""): void => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);

function mkSpec(over: {
  terms?: MdStrategySpec["signal"]["terms"];
  positive?: boolean;
  topK?: number;
  hysteresis?: MdStrategySpec["selection"]["rankHysteresis"];
  cap?: number;
  mode?: MdStrategySpec["weighting"]["mode"];
  bar?: MdStrategySpec["schedule"]["decisionBar"];
  every?: MdStrategySpec["schedule"]["rebalanceEverySessions"];
  minHold?: MdStrategySpec["schedule"]["minHoldSessions"];
  delta?: number;
  regime?: MdStrategySpec["regime"];
  exits?: MdStrategySpec["exits"];
} = {}): MdStrategySpec {
  return validateMdSpec({
    version: 2,
    holding: "multi_day",
    signal: { terms: over.terms ?? [{ feature: "mom_1d", direction: 1, weight: 1 }], requirePositiveSignal: over.positive ?? false },
    selection: { topK: over.topK ?? 5, rankHysteresis: over.hysteresis ?? 0 },
    weighting: { mode: over.mode ?? "equal", maxSingleWeight: over.cap ?? 0.2 },
    schedule: { decisionBar: over.bar ?? 3, rebalanceEverySessions: over.every ?? 10, minHoldSessions: over.minHold ?? 0, minRebalanceDelta: over.delta ?? 0 },
    regime: over.regime ?? { enabled: false, feature: null, threshold: null, breadthMin: null },
    exits: over.exits ?? { stopMode: "none", stopPct: null },
  });
}

/** Features with every name eligible and ranked by slot index (higher slot = better) at every bar. */
function fullFeatures(data: IntradayColumnar): MdFeatureSet {
  const f = computeMdFeatures(data);
  for (let s = 0; s < data.sessionCount; s += 1)
    for (let b = 0; b < data.barCount[s]!; b += 1) for (let k = 0; k < data.slots; k += 1) f.values.mom_1d[cell(data.slots, s, b, k)] = k;
  return f;
}
const run = (data: IntradayColumnar, spec: MdStrategySpec, f = fullFeatures(data), to = data.sessionCount - 1) => simulateMdWindow(data, f, spec, CFG, 0, to);

// ---------------------------------------------------------------------------------------------------------------
// Simulator
// ---------------------------------------------------------------------------------------------------------------

test("overnight carry + gap PnL: a position held across sessions earns the gap; weights, fees and benchmark are exact", () => {
  const data = linkedFlatColumnar({ sessions: 3, slots: 5 });
  stepPrice(data, 1, 0, 0, 110); // slot 0 gaps +10% at the open of session 1 and stays there
  stepPrice(data, 2, 0, 0, 110);
  const tr = run(data, mkSpec());
  const h = 0.2 / (1 + FEE); // entry buys scaled to cash incl. fee
  const V0 = 5 * h;
  near(tr.sessions[0]!.net, V0 - 1, 1e-12, "session 0 pays only the entry fee");
  near(tr.sessions[1]!.net, 0.02, 1e-12, "gap PnL: 20% weight x 10% gap, nothing else trades");
  assert.equal(tr.sessions[1]!.entries, 0);
  near(tr.sessions[1]!.ew, 0.02, 1e-12, "benchmark = EW close-to-close incl. overnight");
  assert.equal(tr.sessions[0]!.entries, 5);
  assert.equal(tr.overnightCarries, 10, "5 names carried into session 1 and 5 into session 2");
  // End of window: liquidation at the final bar's open pays one fee on the whole book.
  near(tr.sessions[2]!.net, -FEE, 1e-12);
  assert.equal(tr.sessions[2]!.exits, 5);
  assert.equal(tr.rebalances, 1);
});

test("no lookahead across the night: a late decision fills at t + delay in GLOBAL bars (next session open), not at close(t)", () => {
  const data = linkedFlatColumnar({ sessions: 3, slots: 5, barCounts: [21, 39, 39] });
  for (let k = 0; k < 5; k += 1) stepPrice(data, 1, k, 0, 110); // +10% overnight gap for everyone
  for (let k = 0; k < 5; k += 1) stepPrice(data, 2, k, 0, 110);
  const tr = run(data, mkSpec({ bar: 18 })); // decision at bar 18 of a 21-bar half day: fill bar = 18 + 3 = next session's bar 0
  assert.equal(tr.sessions[0]!.entries, 0, "nothing fills inside the half day");
  near(tr.sessions[0]!.net, 0);
  assert.equal(tr.sessions[1]!.entries, 5, "fills at the next session's first open");
  // bought AT the 110 open: no gap PnL is credited, only the entry fee
  near(tr.sessions[1]!.net, 1 / (1 + FEE) - 1, 1e-12);
  // the same decision one bar earlier would have bought at 100 and earned the gap
  const early = run(linkedFlatColumnar({ sessions: 3, slots: 5, barCounts: [21, 39, 39] }), mkSpec({ bar: 12 }));
  assert.equal(early.sessions[0]!.entries, 5);
});

test("gap-through-stop fills at the next tradable open, never at the stale stop price (and waits out untraded bars)", () => {
  const mk = (untradedFill: boolean) => {
    const data = linkedFlatColumnar({ sessions: 3, slots: 5 });
    // session 1: slot 0 closes at 90 on bar 10 (<= fixed stop 98), then trades at 80; the fill bar is 10 + 3 = 13
    for (let b = 10; b < 39; b += 1) setBar(data, 1, b, 0, b === 10 ? 100 : 80, b === 10 ? 90 : 80);
    stepPrice(data, 2, 0, 0, 80);
    if (untradedFill) {
      untrade(data, 1, 13, 0);
      setBar(data, 1, 14, 0, 70, 70);
      for (let b = 15; b < 39; b += 1) setBar(data, 1, b, 0, 70, 70);
      stepPrice(data, 2, 0, 0, 70);
    }
    return run(data, mkSpec({ exits: { stopMode: "fixed", stopPct: 0.02 } }));
  };
  const h = 0.2 / (1 + FEE);
  const gap = mk(false);
  assert.equal(gap.sessions.reduce((a, r) => a + r.stopExits, 0), 1);
  const V = gap.sessions.reduce((v, r) => v * (1 + r.net), 1);
  // slot 0 sold at the 80 open (not 98, not the 90 close); the other four are liquidated at the window end
  near(V, h * (1 - FEE) * (4 + 0.8), 1e-12, "exit at the next executable open");
  const stale = h * (1 - FEE) * (4 + 0.98);
  assert.ok(Math.abs(V - stale) > 0.1 * h, "not the stale stop level");
  const waited = mk(true);
  const Vw = waited.sessions.reduce((v, r) => v * (1 + r.net), 1);
  near(Vw, h * (1 - FEE) * (4 + 0.7), 1e-12, "an untraded fill bar defers the stop to the next valid open");
});

test("B1: a pending stop is never cancelled or overwritten by a same-bar rebalance (stopped names are not re-bought that session)", () => {
  const data = linkedFlatColumnar({ sessions: 3, slots: 5 });
  // slot 0 is the TOP-ranked name? ranks favour high slot index, so give slot 0 the worst rank and also test the top name
  for (const k of [0, 4]) for (let b = 3; b < 39; b += 1) setBar(data, 1, b, k, b === 3 ? 100 : 90, 90);
  const spec = mkSpec({ every: 1, exits: { stopMode: "fixed", stopPct: 0.02 }, topK: 5 }); // decisions every session at bar 3 = the stop bar
  const tr = run(data, spec);
  assert.equal(tr.sessions[1]!.stopExits, 2, "both stops executed although a rebalance was decided on the very bar they triggered");
  assert.equal(tr.sessions[1]!.entries, 0, "stopped names are blocked from re-entry in the same session");
  assert.ok(tr.rebalances >= 2);
});

test("M1: risk-off / all-cash bypasses minRebalanceDelta; a risk-on change below the threshold is skipped by it", () => {
  const regime = { enabled: true, feature: "mkt_trend_10d", threshold: 0, breadthMin: null } as const;
  const mk = () => {
    const data = linkedFlatColumnar({ sessions: 4, slots: 5 });
    for (let s = 1; s < 4; s += 1) stepPrice(data, s, 0, 0, 50); // the held name halves overnight: its weight drifts to ~0.11
    const f = fullFeatures(data);
    for (let g = 0; g < f.globalBars; g += 1) f.regime.mkt_trend_10d[g] = 0.01; // risk-on
    // only slot 0 is ever selectable (target weight 0.2) so every later change is small
    for (let s = 0; s < 4; s += 1) for (let b = 0; b < 39; b += 1) for (let k = 1; k < 5; k += 1) f.values.mom_1d[cell(5, s, b, k)] = Number.NaN;
    return { data, f };
  };
  const spec = mkSpec({ every: 1, delta: 0.15, regime });
  const on = mk();
  const base = run(on.data, spec, on.f);
  assert.equal(base.rebalances, 1, "only the first decision (0 -> 0.2 >= 0.15) executes");
  assert.equal(base.skippedRebalances, 3, "risk-on: |0.2 - 0.11| < 0.15 is skipped at every later decision");
  assert.equal(base.riskOffDecisions, 0);
  assert.equal(base.sessions[1]!.exits, 0);
  // NaN regime at session 1's decision (fail closed): 0.11 -> 0 is < 0.15 but MUST execute
  const off = mk();
  off.f.regime.mkt_trend_10d[off.f.sessStart[1]! + 3] = Number.NaN;
  const trOff = run(off.data, spec, off.f);
  assert.equal(trOff.riskOffDecisions, 1);
  assert.equal(trOff.sessions[1]!.exits, 1, "risk-off exit executed despite the delta threshold");
  assert.ok(trOff.sessions[1]!.investedMean < base.sessions[1]!.investedMean);
  // nothing selectable at all while risk-on: an all-cash target also bypasses
  const none = mk();
  for (let b = 0; b < 39; b += 1) none.f.values.mom_1d[cell(5, 1, b, 0)] = Number.NaN;
  const trNone = run(none.data, spec, none.f);
  assert.equal(trNone.riskOffDecisions, 0);
  assert.equal(trNone.sessions[1]!.exits, 1, "all-cash target exited");
});

test("rebalanceEverySessions: decisions are taken every N sessions only", () => {
  const data = linkedFlatColumnar({ sessions: 6, slots: 5 });
  assert.equal(run(data, mkSpec({ every: 1 })).rebalances, 6);
  assert.equal(run(data, mkSpec({ every: 2 })).rebalances, 3);
  assert.equal(run(data, mkSpec({ every: 5 })).rebalances, 2);
  assert.equal(run(data, mkSpec({ every: 10 })).rebalances, 1);
});

test("rankHysteresis keeps a held name while it ranks inside topK + hysteresis; minHoldSessions protects fresh entries (risk-off overrides)", () => {
  const data = linkedFlatColumnar({ sessions: 2, slots: 8 });
  const f = fullFeatures(data); // rank 0 = slot 7 ... rank 7 = slot 0
  const state = (held: number[], entry: number) => {
    const weight = new Float64Array(8);
    for (const k of held) weight[k] = 0.2;
    return { weight, entrySession: new Int32Array(8).fill(entry), blocked: () => false };
  };
  const held = [7, 6, 5, 4, 0]; // slot 0 is the 8th-ranked name
  const h5 = mdTargets(data, f, mkSpec({ hysteresis: 5 }), 1, 3, state(held, 0));
  assert.ok(h5.weights.has(0), "held name inside the band (rank 7 < 5 + 5) stays");
  assert.ok(!h5.weights.has(3));
  const h0 = mdTargets(data, f, mkSpec({ hysteresis: 0 }), 1, 3, state(held, 0));
  assert.ok(!h0.weights.has(0), "no hysteresis: the 8th-ranked name is replaced");
  assert.ok(h0.weights.has(3));
  const mh = mdTargets(data, f, mkSpec({ minHold: 3 }), 1, 3, state(held, 0)); // entered at session 0; session 1 - 0 < 3
  assert.ok(mh.weights.has(0), "protected by minHoldSessions");
  const free = mdTargets(data, f, mkSpec({ minHold: 3 }), 1, 3, state(held, -100));
  assert.ok(!free.weights.has(0), "an old holding is not protected");
  const regime = { enabled: true, feature: "mkt_trend_10d", threshold: 0, breadthMin: null } as const;
  const off = mdTargets(data, f, mkSpec({ minHold: 3, regime }), 1, 3, state(held, 0)); // regime NaN -> risk-off
  assert.equal(off.riskOff, true);
  assert.equal(off.weights.size, 0, "risk-off overrides min-hold");
  for (const w of mh.weights.values()) assert.ok(w <= 0.2 + 1e-12);
});

test("universe drop: a held name with no successor exits at its last mark minus cost and the 50 bps penalty (counted, never silent)", () => {
  const data = linkedFlatColumnar({ sessions: 3, slots: 5 });
  data.prevSlot[1 * 5 + 0] = -1; // slot 0 of session 1 is a different name: the held slot-0 name left the universe
  const tr = run(data, mkSpec());
  near(tr.sessions[1]!.net, -0.2 * (FEE + PEN), 1e-12);
  assert.equal(tr.sessions[1]!.universeDropExits, 1);
  assert.equal(tr.sessions[1]!.untradedCloseExits, 1);
  assert.equal(tr.sessions[1]!.exits, 1);
});

test("end of window: everything is liquidated at the last bar's open (untraded final bar pays cost + penalty); no order leaks out", () => {
  const data = linkedFlatColumnar({ sessions: 3, slots: 5 });
  untrade(data, 2, 38, 0);
  const tr = run(data, mkSpec());
  near(tr.sessions[2]!.net, -(0.2 * (FEE + PEN) + 0.8 * FEE), 1e-12);
  assert.equal(tr.sessions[2]!.untradedCloseExits, 1);
  // a decision whose fill bar is not strictly before the window's last bar is never taken
  const short = run(linkedFlatColumnar({ sessions: 1, slots: 5 }), mkSpec({ bar: 18 }));
  assert.equal(short.rebalances, 1, "bar 18 + 3 < 38");
  const none = simulateMdWindow(linkedFlatColumnar({ sessions: 1, slots: 5, barCounts: [21] }), fullFeatures(linkedFlatColumnar({ sessions: 1, slots: 5, barCounts: [21] })), mkSpec({ bar: 18 }), CFG, 0, 0);
  assert.equal(none.rebalances, 0, "bar 18 + 3 = 21 is past the last bar of a half day window");
});

test("capFill: water-filling respects the per-name cap and never exceeds the total", () => {
  const w = capFill([1, 1, 1, 1, 1, 1], 1, 0.2);
  near(w.reduce((a, v) => a + v, 0), 1, 1e-12);
  for (const x of w) assert.ok(x <= 0.2 + 1e-12);
  const c = capFill([10, 1, 1, 1, 1, 1], 1, 0.2);
  near(c[0]!, 0.2, 1e-12);
  assert.ok(c.every((x) => x <= 0.2 + 1e-12));
  assert.deepEqual(capFill([1, 1], 0.1, 0.2), [0.05, 0.05]);
  assert.deepEqual(capFill([0, 0], 1, 0.2), [0, 0]);
});

// ---------------------------------------------------------------------------------------------------------------
// Features, causality, numerical safety, folds + embargo
// ---------------------------------------------------------------------------------------------------------------

const FEATURE_BOUNDS: Partial<Record<(typeof MD_FEATURES)[number], [number, number]>> = {
  vol_adj_mom_10d: [-20, 20],
  atr_pullback_1d: [-20, 20],
  breakout_10d: [-0.5, 0.5],
  vol_compress_1d_10d: [-5, 5],
  dvol_surge_1d_10d: [-5, 5],
};

function everyFiniteOrNaN(f: MdFeatureSet, label: string): void {
  const check = (name: string, a: Float64Array): void => {
    for (let i = 0; i < a.length; i += 1) if (a[i] === Infinity || a[i] === -Infinity) assert.fail(`${label}: ${name}[${i}] is infinite`);
  };
  for (const k of MD_FEATURES) {
    check(k, f.values[k]);
    const bounds = FEATURE_BOUNDS[k];
    if (bounds) for (const v of f.values[k]) if (Number.isFinite(v)) assert.ok(v >= bounds[0] && v <= bounds[1], `${label}: ${k} ${v} outside ${bounds}`);
  }
  for (const k of MD_REGIME_FEATURES) check(k, f.regime[k]);
  check("breadth5d", f.breadth5d);
  check("ewCloseToClose", f.ewCloseToClose);
  for (const v of f.breadth5d) if (Number.isFinite(v)) assert.ok(v >= 0 && v <= 1);
}

test("causality: mutating ANY bar (or link) after T leaves every feature, regime value and breadth at <= T bit-identical", () => {
  const base = linkedRandomColumnar({ sessions: 14, slots: 12, seed: 3, halfDayEvery: 6, untradedRate: 0.03 });
  const N = base.slots;
  const f1 = computeMdFeatures(base);
  assert.ok(f1.globalBars > 391 + 100);
  let compared = 0;
  for (const T of [150, 300, 395, 430, 500]) {
    const mutated = cloneColumnar(base);
    let seed = 12345 + T;
    const rnd = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    for (let s = 0; s < mutated.sessionCount; s += 1) {
      for (let b = 0; b < mutated.barCount[s]!; b += 1) {
        if (f1.sessStart[s]! + b <= T) continue;
        for (let k = 0; k < N; k += 1) {
          const i = cell(N, s, b, k);
          if (rnd() < 0.2) {
            untrade(mutated, s, b, k);
            continue;
          }
          const o = 1 + 500 * rnd();
          const c = o * (0.5 + rnd());
          setBar(mutated, s, b, k, o, c, { high: Math.max(o, c) * 1.2, low: Math.min(o, c) * 0.8, volume: Math.round(1e6 * rnd()) });
          mutated.volZ[i] = 5 * rnd();
        }
      }
      if (f1.sessStart[s]! > T) for (let k = 0; k < N; k += 1) if (rnd() < 0.3) mutated.prevSlot[s * N + k] = -1; // later links too
    }
    const f2 = computeMdFeatures(mutated);
    for (let s = 0; s < base.sessionCount; s += 1)
      for (let b = 0; b < base.barCount[s]!; b += 1) {
        const g = f1.sessStart[s]! + b;
        if (g > T) continue;
        for (const name of MD_FEATURES)
          for (let k = 0; k < N; k += 1) {
            const i = cell(N, s, b, k);
            assert.ok(Object.is(f1.values[name][i], f2.values[name][i]), `${name} changed at g=${g} k=${k} after mutating bars > ${T}`);
            compared += 1;
          }
        for (const name of MD_REGIME_FEATURES) assert.ok(Object.is(f1.regime[name][g], f2.regime[name][g]), `${name} changed at g=${g}`);
        assert.ok(Object.is(f1.breadth5d[g], f2.breadth5d[g]), `breadth changed at g=${g}`);
      }
    // sanity: the mutation really changed something in the future
    assert.ok(f1.values.mom_5d.some((v, i) => !Object.is(v, f2.values.mom_5d[i])), "mutation had no effect (test is vacuous)");
  }
  assert.ok(compared > 100_000);
});

test("numerical safety: flat, zero-volume, gapped and extreme series never produce Inf / -Inf; features stay in documented bounds", () => {
  const flat = linkedFlatColumnar({ sessions: 14, slots: 6 });
  const ff = computeMdFeatures(flat);
  everyFiniteOrNaN(ff, "flat");
  const lastS = flat.sessionCount - 1;
  assert.ok(Number.isNaN(ff.values.vol_10d[cell(6, lastS, 38, 0)]), "zero variance -> NaN, not Inf");
  assert.ok(Number.isNaN(ff.values.vol_adj_mom_10d[cell(6, lastS, 38, 0)]));
  const zeroVol = linkedRandomColumnar({ sessions: 14, slots: 8, seed: 5 });
  for (let i = 0; i < zeroVol.volume.length; i += 1) zeroVol.volume[i] = 0;
  everyFiniteOrNaN(computeMdFeatures(zeroVol), "zero-volume");
  const gapped = linkedRandomColumnar({ sessions: 14, slots: 8, seed: 6, untradedRate: 0.6 });
  everyFiniteOrNaN(computeMdFeatures(gapped), "gapped");
  const extreme = linkedRandomColumnar({ sessions: 14, slots: 8, seed: 7 });
  for (let i = 0; i < extreme.close.length; i += 7) {
    extreme.close[i] = i % 14 === 0 ? 1e-250 : 1e250;
    extreme.high[i] = extreme.close[i]!;
    extreme.low[i] = extreme.close[i]!;
  }
  const fe = computeMdFeatures(extreme);
  everyFiniteOrNaN(fe, "extreme");
  const allBad = linkedRandomColumnar({ sessions: 14, slots: 4, seed: 8 });
  allBad.close.fill(Number.NaN);
  everyFiniteOrNaN(computeMdFeatures(allBad), "all-NaN");
});

test("regime filters fail closed: NaN regime / breadth -> risk-off; short history -> no entries; thresholds are bounded", () => {
  const data = linkedRandomColumnar({ sessions: 14, slots: 12, seed: 9 });
  const f = computeMdFeatures(data);
  const on = (r: MdStrategySpec["regime"]) => mdRiskOn(f, mkSpec({ regime: r }), 100);
  assert.equal(mdRiskOn(f, mkSpec(), 0), true, "filter disabled: always risk-on");
  assert.ok(Number.isNaN(f.regime.mkt_trend_10d[10]), "fewer than 391 bars of history: NaN");
  assert.equal(on({ enabled: true, feature: "mkt_trend_10d", threshold: 0, breadthMin: null }), false, "NaN trend -> risk-off");
  assert.equal(on({ enabled: true, feature: "mkt_dd_10d", threshold: -0.2, breadthMin: null }), false);
  const last = f.globalBars - 1;
  assert.ok(Number.isFinite(f.regime.mkt_trend_5d[last]));
  assert.equal(mdRiskOn(f, mkSpec({ regime: { enabled: true, feature: "mkt_trend_5d", threshold: -0.05, breadthMin: null } }), last), true, "finite and above a very low threshold: risk-on");
  f.breadth5d[last] = Number.NaN;
  assert.equal(mdRiskOn(f, mkSpec({ regime: { enabled: true, feature: "mkt_trend_5d", threshold: -0.05, breadthMin: 0.5 } }), last), false, "NaN breadth -> risk-off");
  f.breadth5d[last] = 0.4;
  assert.equal(mdRiskOn(f, mkSpec({ regime: { enabled: true, feature: "mkt_trend_5d", threshold: -0.05, breadthMin: 0.5 } }), last), false);
  f.breadth5d[last] = 0.6;
  assert.equal(mdRiskOn(f, mkSpec({ regime: { enabled: true, feature: "mkt_trend_5d", threshold: -0.05, breadthMin: 0.5 } }), last), true);
  // end-to-end: a regime filter on a window shorter than its lookback never trades
  const short = linkedFlatColumnar({ sessions: 5, slots: 5 });
  const sf = computeMdFeatures(short);
  for (let s = 0; s < 5; s += 1) for (let b = 0; b < 39; b += 1) for (let k = 0; k < 5; k += 1) sf.values.mom_1d[cell(5, s, b, k)] = k;
  const tr = simulateMdWindow(short, sf, mkSpec({ every: 1, regime: { enabled: true, feature: "mkt_trend_10d", threshold: -0.05, breadthMin: null } }), CFG, 0, 4);
  assert.equal(tr.sessions.reduce((a, r) => a + r.entries, 0), 0);
  assert.equal(tr.riskOffDecisions, 5);
  // bounded thresholds
  for (const [feature, [lo, hi]] of Object.entries(MD_REGIME_THRESHOLD_BOUNDS))
    for (const bad of [lo - 0.001, hi + 0.001, Number.NaN, Infinity])
      assert.throws(() => mkSpec({ regime: { enabled: true, feature: feature as never, threshold: bad, breadthMin: null } }), /INTRADAY_SPEC_INVALID/u);
  for (const bad of [MD_BREADTH_MIN - 0.01, MD_BREADTH_MAX + 0.01, Number.NaN]) assert.throws(() => mkSpec({ regime: { enabled: true, feature: "mkt_trend_5d", threshold: 0, breadthMin: bad } }), /INTRADAY_SPEC_INVALID/u);
});

test("embargo >= maxLookbackBars + executionDelayBars + 2; folds start after it and never read before their own segment", () => {
  const lookbacks = Object.values(MD_FEATURE_LOOKBACK_BARS);
  assert.equal(MD_MAX_LOOKBACK_BARS, Math.max(...lookbacks) + 1);
  assert.equal(MD_MAX_LOOKBACK_BARS, 391);
  assert.equal(BARS_10D, 390);
  for (let d = 3; d <= 12; d += 1) assert.ok(mdEmbargoBars(d) >= 391 + d + 2);
  assert.equal(mdEmbargoBars(3), 396);
  const data = linkedRandomColumnar({ sessions: 80, slots: 12, seed: 4 });
  const f = computeMdFeatures(data);
  const folds = mdFolds(f, 80, mdEmbargoBars(3));
  assert.equal(folds.length, 5);
  const size = 16;
  folds.forEach((w, i) => {
    const segStart = i * size;
    assert.ok(f.sessStart[w.fromSession]! >= f.sessStart[segStart]! + mdEmbargoBars(3), `fold ${i} starts after the embargo`);
    assert.ok(f.sessStart[w.fromSession - 1]! < f.sessStart[segStart]! + mdEmbargoBars(3), `fold ${i}: embargo is minimal`);
    assert.ok(f.sessStart[w.fromSession]! - MD_MAX_LOOKBACK_BARS >= f.sessStart[segStart]!, "the first evaluated bar's lookback stays inside its segment");
    assert.equal(w.toSession, i === 4 ? 79 : (i + 1) * size - 1);
  });
  assert.throws(() => mdFolds(computeMdFeatures(linkedRandomColumnar({ sessions: 30, slots: 6 })), 30, mdEmbargoBars(3)), new RegExp(MD_INSUFFICIENT_DEV_DATA, "u"));
  // a larger delay widens the embargo
  const f12 = mdFolds(f, 80, mdEmbargoBars(12));
  assert.ok(f12.every((w, i) => f.sessStart[w.fromSession]! >= f.sessStart[i * size]! + 405));
});

test("chains: links follow prevSlot one session back; no identity is stored; evaluation maps onto the unchanged IntradayMetrics", () => {
  const data = linkedRandomColumnar({ sessions: 80, slots: 12, seed: 4 });
  const chains = buildChains(data);
  assert.equal(chains.length, 12);
  assert.ok(chains.every((c) => c.sessions.length === 80));
  const broken = cloneColumnar(data);
  broken.prevSlot[40 * 12 + 3] = -1;
  assert.equal(buildChains(broken).length, 13, "a cleared link starts a new chain");
  assertIntradayColumnar(data);
  const bad = cloneColumnar(data);
  bad.prevSlot[5 * 12 + 2] = 99;
  assert.throws(() => assertIntradayColumnar(bad), /INTRADAY_CACHE_INVALID/u);
  const wrongFactor = cloneColumnar(data);
  wrongFactor.prevPriceFactor[5 * 12 + 2] = Number.NaN;
  assert.throws(() => assertIntradayColumnar(wrongFactor), /INTRADAY_CACHE_INVALID/u);
  const a = evaluateMdSpec(data, MD_SEED_TEMPLATES[0]!.spec, {});
  const b = evaluateMdSpec(data, MD_SEED_TEMPLATES[0]!.spec, {});
  assert.deepEqual(a.metrics, b.metrics, "deterministic");
  const m = a.metrics;
  assert.equal(m.folds, 5);
  assert.equal(m.excessSpyMeanBps, null);
  assert.equal(m.excessSpySharpe, null);
  assert.equal(m.multiDay.embargoBars, 396);
  assert.equal(m.multiDay.holding, "multi_day");
  assert.ok(m.sessions < 80 && m.sessions > 20);
  for (const v of [m.meanNetBpsPerDay, m.sharpeNet, m.excessEwSharpe, m.rawP, m.meanInvestedWeight, m.maxDrawdownNet]) assert.ok(Number.isFinite(v));
  assert.ok(m.activeSessionFraction >= 0 && m.activeSessionFraction <= 1);
  assertAutoresearchArtifactAggregateOnly(m);
});

// ---------------------------------------------------------------------------------------------------------------
// Seeds
// ---------------------------------------------------------------------------------------------------------------

test("M2: assertIntradayColumnar rejects a session where two different slots link to the same previous slot (a double-counted carried position)", () => {
  const data = linkedRandomColumnar({ sessions: 80, slots: 12, seed: 4 });
  assertIntradayColumnar(data);
  const N = data.slots;
  // baseline: slots 2 and 3 in session 5 link to distinct previous slots 2 and 3
  assert.equal(data.prevSlot[5 * N + 2], 2);
  assert.equal(data.prevSlot[5 * N + 3], 3);
  // malformed: BOTH slots 2 and 3 now claim previous slot 2 (all slots filled, factor valid: only the duplicate is wrong)
  const dup = cloneColumnar(data);
  dup.prevSlot[5 * N + 3] = 2;
  assert.ok(dup.slotFilled[5 * N + 3] && dup.slotFilled[4 * N + 2] && dup.prevPriceFactor[5 * N + 3]! > 0, "only the duplicate link is malformed");
  assert.throws(() => assertIntradayColumnar(dup), /INTRADAY_CACHE_INVALID:.*prevSlot:duplicate/u);
  // the same prevSlot in DIFFERENT sessions is legitimate (every name links to its own slot each night)
  assert.doesNotThrow(() => assertIntradayColumnar(cloneColumnar(data)));
  // a cleared link (-1) never counts as a claim: two slots without a predecessor are fine
  const cleared = cloneColumnar(data);
  cleared.prevSlot[5 * N + 2] = -1;
  cleared.prevSlot[5 * N + 3] = -1;
  assert.doesNotThrow(() => assertIntradayColumnar(cleared));
  // the check runs on the cache save path too
  const dir = tmp();
  try {
    assert.throws(() => saveIntradayColumnar(join(dir, "cache"), dup), /INTRADAY_CACHE_INVALID|prevSlot/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("seeds: 12 distinct, valid, cap-feasible, multi-day templates (v1 hashes are disjoint)", () => {
  assert.equal(MD_SEED_TEMPLATES.length, 12);
  assert.equal(new Set(MD_SEED_TEMPLATES.map((t) => t.name)).size, 12);
  assert.equal(new Set(MD_SEED_TEMPLATES.map((t) => hashMdSpec(t.spec))).size, 12);
  for (const t of MD_SEED_TEMPLATES) {
    assert.ok(t.hypothesis.length > 20);
    assert.doesNotThrow(() => validateMdSpec(t.spec));
    assert.ok(t.spec.selection.topK * t.spec.weighting.maxSingleWeight >= 1 - 1e-12, `${t.name}: topK * cap`);
    assert.equal(t.spec.holding, "multi_day");
    assert.equal(t.spec.version, 2);
    assert.equal(JSON.stringify(canonicalizeMdSpec(t.spec)), JSON.stringify(canonicalizeMdSpec(JSON.parse(JSON.stringify(t.spec)))));
  }
  assert.ok(!MD_SEED_TEMPLATES.map((t) => hashMdSpec(t.spec)).includes(hashIntradaySpec(DEFAULT_INTRADAY_SEED_SPEC)));
  // the seeds span regimes, stops, weightings and schedules (diversity)
  assert.ok(MD_SEED_TEMPLATES.some((t) => t.spec.regime.enabled) && MD_SEED_TEMPLATES.some((t) => t.spec.exits.stopMode !== "none"));
  assert.ok(MD_SEED_TEMPLATES.some((t) => t.spec.weighting.mode === "inverse_vol") && new Set(MD_SEED_TEMPLATES.map((t) => t.spec.schedule.rebalanceEverySessions)).size >= 4);
  // the spec refuses engine-level knobs, the cap-hiding loophole, and anything outside the bounds
  const s = JSON.parse(JSON.stringify(MD_SEED_TEMPLATES[0]!.spec)) as Record<string, unknown>;
  for (const key of ["executionDelayBars", "costBpsPerSide", "untradedClosePenaltyBps", "untradedEndPenaltyBps"]) assert.throws(() => validateMdSpec({ ...s, [key]: 1 }), /engine-level/u);
  assert.throws(() => mkSpec({ topK: 10, cap: 0.05 }), /topK-times-cap-below-1/u);
  assert.throws(() => validateMdSpec({ ...s, holding: "flat_by_close" }), /holding/u);
  assert.throws(() => validateMdSpec({ ...s, version: 1 }), /version/u);
});

// ---------------------------------------------------------------------------------------------------------------
// Mutator
// ---------------------------------------------------------------------------------------------------------------

const ENUM = {
  bar: MD_DECISION_BARS as readonly number[],
  every: MD_REBALANCE_EVERY_SESSIONS as readonly number[],
  hold: MD_MIN_HOLD_SESSIONS as readonly number[],
  hyst: MD_RANK_HYSTERESIS as readonly number[],
};

function assertChildInvariants(parent: MdStrategySpec, child: MdStrategySpec, op: string): void {
  assert.notEqual(hashMdSpec(child), hashMdSpec(parent), `${op}: child identical to parent`);
  assert.doesNotThrow(() => validateMdSpec(child));
  assert.ok(isValidMdMutationOp(op), op);
  assert.ok(child.selection.topK >= TOP_K_MIN && child.selection.topK <= TOP_K_MAX, "topK floor/cap");
  assert.ok(child.weighting.maxSingleWeight >= MAX_SINGLE_WEIGHT_MIN - 1e-12 && child.weighting.maxSingleWeight <= MAX_SINGLE_WEIGHT_CAP + 1e-12);
  assert.ok(child.selection.topK * child.weighting.maxSingleWeight >= 1 - 1e-12, `${op}: topK * maxSingleWeight < 1`);
  assert.ok(child.signal.terms.length >= 1 && child.signal.terms.length <= 3);
  assert.equal(new Set(child.signal.terms.map((t) => t.feature)).size, child.signal.terms.length);
  for (const t of child.signal.terms) assert.ok(t.weight >= 0.01 && t.weight <= 1 && (t.direction === 1 || t.direction === -1));
  assert.ok(ENUM.bar.includes(child.schedule.decisionBar) && ENUM.every.includes(child.schedule.rebalanceEverySessions) && ENUM.hold.includes(child.schedule.minHoldSessions) && ENUM.hyst.includes(child.selection.rankHysteresis));
  assert.ok(child.schedule.minRebalanceDelta >= 0 && child.schedule.minRebalanceDelta <= 0.4);
  const r = child.regime;
  if (r.enabled) {
    const [lo, hi] = MD_REGIME_THRESHOLD_BOUNDS[r.feature!];
    assert.ok(r.threshold! >= lo && r.threshold! <= hi, `${op}: regime threshold ${r.threshold}`);
    assert.ok(r.breadthMin === null || (r.breadthMin >= MD_BREADTH_MIN && r.breadthMin <= MD_BREADTH_MAX));
  } else assert.deepEqual([r.feature, r.threshold, r.breadthMin], [null, null, null]);
  if (child.exits.stopMode === "none") assert.equal(child.exits.stopPct, null);
  else assert.ok(child.exits.stopPct! >= MD_STOP_PCT_MIN && child.exits.stopPct! <= MD_STOP_PCT_MAX);
}

test("mutator fuzz: 10,000+ proposals (single ops and compounds) never violate identity / cap / floor / threshold rules", () => {
  const pool = MD_SEED_TEMPLATES.map((t) => canonicalizeMdSpec(t.spec));
  const seen = new Set<string>();
  let proposed = 0;
  let compounds = 0;
  let misses = 0;
  const opsSeen = new Set<string>();
  for (let i = 0; i < 12_600; i += 1) {
    const parent = pool[i % pool.length]!;
    const rng = trialRng(1 + (i % 3), i);
    const compound = i % 3 === 0;
    const p = compound ? proposeMdCompoundChild(parent, rng, seen) : proposeMdChild(parent, rng, seen);
    if (!p) {
      misses += 1;
      continue;
    }
    proposed += 1;
    if (compound) {
      compounds += 1;
      const m = /^compound:([a-z_]+)\+([a-z_]+)$/u.exec(p.mutationOp);
      assert.ok(m && m[1] !== m[2], p.mutationOp);
    } else assert.ok((MD_MUTATION_OPS as readonly string[]).includes(p.mutationOp));
    opsSeen.add(p.mutationOp.replace(/^compound:/u, ""));
    assertChildInvariants(parent, p.spec, p.mutationOp);
    if (i % 5 === 0) pool[(i * 7) % pool.length] = p.spec; // evolve the pool so deeper states are fuzzed too
  }
  assert.ok(proposed >= 10_000, `proposed ${proposed}`);
  assert.ok(compounds >= 3_000 && misses < 300, `compounds ${compounds} misses ${misses}`);
  for (const op of MD_MUTATION_OPS) assert.ok([...opsSeen].some((o) => o.includes(op)), `op ${op} was never proposed`);
  console.log(`# md fuzz: proposed=${proposed} compounds=${compounds} misses=${misses}`);
});

test("every op: eligible ops produce valid children; ineligible ops throw instead of silently doing nothing", () => {
  const base = canonicalizeMdSpec(MD_SEED_TEMPLATES[0]!.spec); // no regime, no stop
  assert.equal(isMdOpEligible(base, "adjust_regime"), false);
  assert.equal(isMdOpEligible(base, "adjust_breadth_filter"), false);
  assert.equal(isMdOpEligible(base, "adjust_stop_pct"), false);
  for (const op of ["adjust_regime", "adjust_breadth_filter", "adjust_stop_pct"] as const) assert.throws(() => applyMdMutation(base, op, trialRng(1, 1)), /ineligible-op/u);
  const rich = canonicalizeMdSpec(MD_SEED_TEMPLATES.find((t) => t.name === "vol_compress_breakout")!.spec);
  const withRegime = validateMdSpec({ ...rich, regime: { enabled: true, feature: "mkt_trend_10d", threshold: 0, breadthMin: 0.5 } });
  for (const op of MD_MUTATION_OPS) {
    let ok = 0;
    for (let i = 0; i < 40; i += 1) {
      const parent = i % 2 ? withRegime : base;
      if (!isMdOpEligible(parent, op)) continue;
      try {
        const child = canonicalizeMdSpec(validateMdSpec(applyMdMutation(parent, op, trialRng(7, i))));
        if (hashMdSpec(child) !== hashMdSpec(parent)) ok += 1;
      } catch {
        // an invalid mutation is rejected by validation, never accepted
      }
    }
    assert.ok(ok > 0, `${op} never changed a spec`);
  }
  // adjust_top_k keeps the cap rule satisfiable by raising the cap
  const k25 = validateMdSpec({ ...base, selection: { ...base.selection, topK: 25 }, weighting: { ...base.weighting, maxSingleWeight: 0.04 } });
  for (let i = 0; i < 50; i += 1) {
    const c = applyMdMutation(k25, "adjust_top_k", trialRng(2, i));
    assert.ok(c.selection.topK * c.weighting.maxSingleWeight >= 1 - 1e-12);
  }
});

test("isGenuineCompound rejects mid === parent, child === mid and child === parent; attempts never mislabel a one-step child", () => {
  assert.equal(isGenuineCompound("p", "p", "c"), false, "first step was a no-op");
  assert.equal(isGenuineCompound("p", "m", "m"), false, "second step was a no-op");
  assert.equal(isGenuineCompound("p", "m", "p"), false, "child returned to the parent");
  assert.equal(isGenuineCompound("p", "m", "c"), true);
  const pool = MD_SEED_TEMPLATES.map((t) => canonicalizeMdSpec(t.spec));
  let genuine = 0;
  for (let i = 0; i < 3_000; i += 1) {
    const parent = pool[i % pool.length]!;
    const a = attemptMdCompoundChild(parent, trialRng(5, i));
    if (!a) continue;
    genuine += 1;
    assert.notEqual(hashMdSpec(a.spec), hashMdSpec(parent));
    const m = /^compound:([a-z_]+)\+([a-z_]+)$/u.exec(a.mutationOp)!;
    assert.notEqual(m[1], m[2]);
  }
  assert.ok(genuine > 1_500, `genuine compounds ${genuine}`);
  assert.equal(isValidMdMutationOp("compound:adjust_top_k+adjust_top_k"), false);
  assert.equal(isValidMdMutationOp("compound:adjust_top_k+bogus"), false);
  assert.equal(isValidMdMutationOp("bogus"), false);
  assert.equal(isValidMdMutationOp("seed"), true);
  assert.equal(isValidMdMutationOp("seed_restart"), true);
});

// ---------------------------------------------------------------------------------------------------------------
// Search: seed pinning + anti-lock-in
// ---------------------------------------------------------------------------------------------------------------

function fakeView(trialSeq: number, spec: MdStrategySpec, parent: string | null, op: string, score: number, champion: { best: number }): MdTrialView {
  const keep = score > champion.best;
  if (keep) champion.best = score;
  return {
    trialSeq,
    strategyHash: hashMdSpec(spec),
    parentStrategyHash: parent,
    mutationOp: op,
    decision: keep ? "EXPLORATORY_KEEP" : "EXPLORATORY_REVERT",
    spec,
    devMetrics: { meanInvestedWeight: 0.9, activeSessionFraction: 0.9, excessEwSharpe: score },
  };
}

/** Simulates the planner over `trials` trials with synthetic scores; `dominant` improves every child so a naive search would lock in. */
function simulateSearch(trials: number, dominant: string, naive = false): MdTrialView[] {
  const records: MdTrialView[] = [];
  const seen = new Set<string>();
  const champion = { best: Number.NEGATIVE_INFINITY };
  const score = new Map<string, number>();
  for (let i = 0; i < trials; i += 1) {
    const plan = planMdTrial(records);
    if (plan.kind === "seed") {
      const sc = 0.1 * Math.sin(i + 1);
      const rec = fakeView(i, plan.spec, null, plan.mutationOp, sc, champion);
      score.set(rec.strategyHash, sc);
      records.push(rec);
      seen.add(rec.strategyHash);
      continue;
    }
    const fam = mdFamilies(records);
    const choices: Array<{ proposal: { spec: MdStrategySpec; mutationOp: string }; parentHash: string }> = [];
    if (naive) {
      const lead = (mdChampionOf(records) ?? mdBestExploratory(records))!;
      const p = proposeMdChild(lead.spec as MdStrategySpec, trialRng(1, i), seen) ?? proposeMdCompoundChild(lead.spec as MdStrategySpec, trialRng(1, i), seen);
      if (p) choices.push({ proposal: p, parentHash: lead.strategyHash });
    } else {
      const found = proposeMdFromPlan(plan, trialRng(1, i), seen);
      if (found) choices.push(found);
    }
    let made = false;
    for (const { proposal: p, parentHash } of choices) {
      const c = { strategyHash: parentHash };
      const family = fam.get(c.strategyHash)!;
      const gain = family === dominant ? 0.05 : 0.01 * Math.sin(i * 1.7);
      const sc = (score.get(c.strategyHash) ?? 0) + gain;
      const rec = fakeView(i, p.spec, c.strategyHash, p.mutationOp, sc, champion);
      score.set(rec.strategyHash, sc);
      records.push(rec);
      seen.add(rec.strategyHash);
      made = true;
      break;
    }
    assert.ok(made, `search exhausted at trial ${i}`);
  }
  return records;
}

test("seed pinning: `seed` only at trialSeq 0, `seed_restart` only at trialSeq > 0; every catalog seed is evaluated before any mutation", () => {
  const first = planMdTrial([]);
  assert.equal(first.kind, "seed");
  assert.equal((first as { mutationOp: string }).mutationOp, "seed");
  const records = simulateSearch(13, "none");
  records.slice(0, 12).forEach((r, k) => {
    assert.equal(r.mutationOp, k === 0 ? "seed" : "seed_restart", `trial ${k}`);
    assert.equal(r.parentStrategyHash, null);
  });
  assert.equal(new Set(records.slice(0, 12).map((r) => r.strategyHash)).size, 12);
  assert.ok(!["seed", "seed_restart"].includes(records[12]!.mutationOp));
  assert.notEqual(records[12]!.parentStrategyHash, null);
  // after a v1-only history the first v2 seed is a restart (trialSeq > 0)
  const v1View = { trialSeq: 0, strategyHash: "v1hash", parentStrategyHash: null, mutationOp: "seed", decision: "EXPLORATORY_KEEP", spec: { version: 1 }, devMetrics: { meanInvestedWeight: 1, activeSessionFraction: 1, excessEwSharpe: 9 } } as MdTrialView;
  const plan = planMdTrial([v1View]);
  assert.equal((plan as { mutationOp: string }).mutationOp, "seed_restart");
  assert.equal(mdChampionOf([v1View]), undefined, "a v1 KEEP is never the v2 champion");
  assert.equal(mdBestExploratory([v1View]), undefined);
});

test("anti-lock-in: over 300 simulated trials no family exceeds 40% of mutation trials while 12 families are active (a naive champion-only search locks in)", () => {
  for (const dominant of ["voladj_mom_10d", "short_term_reversal", "dvol_momentum"]) {
    const records = simulateSearch(300, dominant);
    const counts = mdFamilyMutationCounts(records);
    const total = Object.values(counts).reduce((a, v) => a + v, 0);
    assert.equal(total, 300 - 12);
    const max = Math.max(...Object.values(counts));
    assert.ok(max / total <= 0.4, `${dominant}: max family share ${(max / total).toFixed(3)}`);
    assert.ok(Math.min(...Object.values(counts)) >= 8, `${dominant}: every family is explored (${JSON.stringify(counts)})`);
    // the dominant family still receives the global exploitation slots (the best strategy is exploited, not ignored)
    assert.equal(Object.entries(counts).sort((a, b) => b[1] - a[1])[0]![0], dominant);
    const globals = records.slice(12).filter((_, k) => k % MD_GLOBAL_SLOT_EVERY === 0).length;
    assert.equal(globals, Math.ceil(288 / MD_GLOBAL_SLOT_EVERY));
    console.log(`# anti-lock-in ${dominant}: max share ${(max / total).toFixed(3)} min ${Math.min(...Object.values(counts))}`);
  }
  const naive = simulateSearch(300, "voladj_mom_10d", true);
  const nc = mdFamilyMutationCounts(naive);
  const nTotal = Object.values(nc).reduce((a, v) => a + v, 0);
  assert.ok(Math.max(...Object.values(nc)) / nTotal > 0.6, "control: without the rule one family monopolises the budget");
  // fewer active families (a short catalog window) is still bounded by the same rotation: shares are within 1/4 + 3/(4F) + slack
  const early = simulateSearch(12 + 40, "voladj_mom_10d");
  const ec = mdFamilyMutationCounts(early);
  assert.ok(Math.max(...Object.values(ec)) / 40 <= 0.45);
});

test("compound cadence: 200+ simulated trials include genuine two-step compounds (~1/3) while no family exceeds 40%, seeds stay pinned and the champion stays KEEP-only", () => {
  for (const dominant of ["voladj_mom_10d", "short_term_reversal", "dvol_momentum"]) {
    const trials = 400;
    const records = simulateSearch(trials, dominant);
    const mutations = records.slice(12);
    assert.equal(mutations.length, trials - 12);
    const compounds = mutations.filter((r) => r.mutationOp.startsWith("compound:"));
    const share = compounds.length / mutations.length;
    assert.ok(compounds.length > 0, "compoundTrials > 0");
    assert.ok(share >= 0.25 && share <= 0.45, `${dominant}: compound share ${share.toFixed(3)}`);
    // exactly the cadence slots are compound-first: m % MD_COMPOUND_EVERY === MD_COMPOUND_EVERY - 1 (single-op fallback is the only exception)
    const cadenceSlots = mutations.filter((_, m) => m % MD_COMPOUND_EVERY === MD_COMPOUND_EVERY - 1);
    assert.ok(cadenceSlots.filter((r) => r.mutationOp.startsWith("compound:")).length / cadenceSlots.length >= 0.9, "compound-first slots produce compounds");
    // every compound is genuine: distinct ops A != B, a real parent, and a child that differs from it
    const byHash = new Map(records.map((r) => [r.strategyHash, r] as const));
    for (const r of compounds) {
      const [a, b] = r.mutationOp.slice("compound:".length).split("+");
      assert.ok(a && b && a !== b, r.mutationOp);
      assert.ok(isValidMdMutationOp(r.mutationOp));
      assert.notEqual(r.parentStrategyHash, r.strategyHash);
      assert.ok(byHash.has(r.parentStrategyHash!));
    }
    assert.equal(new Set(records.map((r) => r.strategyHash)).size, records.length, "no duplicate strategies");
    // anti-lock-in is preserved with compounds in the mix
    const counts = mdFamilyMutationCounts(records);
    const total = Object.values(counts).reduce((s, v) => s + v, 0);
    const max = Math.max(...Object.values(counts));
    assert.ok(max / total <= 0.4, `${dominant}: max family share ${(max / total).toFixed(3)}`);
    assert.ok(Math.min(...Object.values(counts)) >= 8);
    // seed pinning is untouched
    records.forEach((r, k) => {
      if (k === 0) assert.equal(r.mutationOp, "seed");
      else if (k < 12) assert.equal(r.mutationOp, "seed_restart");
      else assert.ok(r.mutationOp !== "seed" && r.mutationOp !== "seed_restart");
    });
    // champion is the latest KEEP (never a revert); bestExploratory is separate report / parent-selection state
    const keeps = records.filter((r) => r.decision === "EXPLORATORY_KEEP");
    assert.equal(mdChampionOf(records)?.strategyHash, keeps.at(-1)?.strategyHash);
    console.log(`# compound cadence ${dominant}: compounds ${compounds.length}/${mutations.length} (${share.toFixed(3)}), max family share ${(max / total).toFixed(3)}`);
  }
});

test("compound cadence: the plan marks every MD_COMPOUND_EVERY-th mutation slot compound-first; proposeMdFromPlan honours it and falls back to a single op", () => {
  const records = simulateSearch(12 + 9, "none");
  for (let m = 0; m < 9; m += 1) {
    const plan = planMdTrial(records.slice(0, 12 + m));
    assert.equal(plan.kind, "mutate");
    assert.equal((plan as { compoundFirst: boolean }).compoundFirst, m % MD_COMPOUND_EVERY === MD_COMPOUND_EVERY - 1, `slot ${m}`);
  }
  const plan = planMdTrial(records.slice(0, 12 + 2)) as Extract<ReturnType<typeof planMdTrial>, { kind: "mutate" }>;
  assert.equal(plan.compoundFirst, true);
  const seen = new Set(records.map((r) => r.strategyHash));
  const found = proposeMdFromPlan(plan, trialRng(1, 14), seen);
  assert.ok(found && found.proposal.mutationOp.startsWith("compound:"));
  const single = proposeMdFromPlan({ ...plan, compoundFirst: false }, trialRng(1, 14), seen);
  assert.ok(single && !single.proposal.mutationOp.startsWith("compound:"));
  // deterministic: same inputs -> same child
  assert.equal(proposeMdFromPlan(plan, trialRng(1, 14), seen)?.proposal.spec && hashMdSpec(proposeMdFromPlan(plan, trialRng(1, 14), seen)!.proposal.spec), hashMdSpec(found!.proposal.spec));
});

test("anti-lock-in rule: global slot = champion (KEEP-only) else bestExploratory; family slots rotate by fewest trials; elites are bounded", () => {
  const records = simulateSearch(12, "none");
  const plan = planMdTrial(records);
  assert.equal(plan.kind, "mutate");
  if (plan.kind !== "mutate") return;
  assert.equal(plan.slot, "global");
  const champ = mdChampionOf(records) ?? mdBestExploratory(records)!;
  assert.equal(plan.candidates[0]!.strategyHash, champ.strategyHash);
  const grown = simulateSearch(13, "none");
  const p2 = planMdTrial(grown);
  assert.equal((p2 as { slot: string }).slot, "family");
  const counts = mdFamilyMutationCounts(grown);
  const fewest = Math.min(...Object.values(counts));
  const first = (p2 as Extract<typeof p2, { kind: "mutate" }>).candidates[0]!;
  assert.equal(counts[first.family], fewest, "the first family candidate belongs to a least-explored family");
  // bestExploratory ranking: floors-clearing first, then excess Sharpe, then earliest
  const mk = (seq: number, inv: number, sh: number): MdTrialView => ({ ...records[0]!, trialSeq: seq, devMetrics: { meanInvestedWeight: inv, activeSessionFraction: 0.9, excessEwSharpe: sh } });
  const ranked = [mk(0, 0.5, 9), mk(1, 0.9, 1), mk(2, 0.9, 2), mk(3, 0.9, 2)].sort(mdRankExploratory);
  assert.deepEqual(ranked.map((r) => r.trialSeq), [2, 3, 1, 0]);
  assert.ok(MD_FAMILY_ELITES >= 4 && MD_FAMILY_ELITES <= 12);
  assert.ok(mkSpec().selection.topK === 5);
});

// ---------------------------------------------------------------------------------------------------------------
// Ledger + loop + CLI
// ---------------------------------------------------------------------------------------------------------------

let tick = 0;
const fixedNow = (): string => new Date(Date.UTC(2026, 10, 30, 12, 0, tick++ % 60, Math.floor(tick / 60))).toISOString();
const DATA = linkedRandomColumnar({ sessions: 80, slots: 30, seed: 21, halfDayEvery: 17, driftScale: 0.0004 });
const loopOpts = (ledgerDir: string, maxTrials: number, seed = 1) => ({ data: DATA, ledgerDir, seed, maxTrials, maxSeconds: 600, evalConfig: {}, runId: "syn-md", now: fixedNow, clockMs: () => 0 });

function rechain(rows: Array<Record<string, unknown>>): string {
  let prev = "GENESIS";
  const GENESIS = (rows[0] as { prevHash: string }).prevHash;
  prev = GENESIS;
  return (
    rows
      .map((r, k) => {
        const body: Record<string, unknown> = { ...r };
        delete body.hash;
        body.trialSeq = k;
        body.prevHash = prev;
        const hash = recordHash(body);
        prev = hash;
        return JSON.stringify({ ...body, hash });
      })
      .join("\n") + "\n"
  );
}

test("md loop: deterministic + resumable (3 + 3 == 6), seeds first, all 12 seeds then mutations, champion KEEP-only, aggregate-only ledger", () => {
  const dir = tmp();
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    const s6 = runIntradayMdLoop(loopOpts(a, 16));
    runIntradayMdLoop(loopOpts(b, 3));
    const s2 = runIntradayMdLoop(loopOpts(b, 13));
    assert.equal(s2.startTrialSeq, 3);
    assert.equal(s6.cumulativeSearchTrials, 16);
    const ta = readFileSync(join(a, "trials.jsonl"), "utf8");
    const tb = readFileSync(join(b, "trials.jsonl"), "utf8");
    const hashes = (t: string) => t.split("\n").filter(Boolean).map((l) => (JSON.parse(l) as IntradayTrialRecord).strategyHash);
    assert.deepEqual(hashes(ta), hashes(tb));
    const { records, problems } = verifyIntradayTrialsText(ta);
    assert.deepEqual(problems, []);
    assert.equal(records[0]!.mutationOp, "seed");
    assert.deepEqual(records.slice(1, 12).map((r) => r.mutationOp), Array(11).fill("seed_restart"));
    assert.ok(records.slice(12).every((r) => r.parentStrategyHash !== null && !r.mutationOp.startsWith("seed")));
    assert.equal(s6.seedTrials, 1);
    assert.equal(s6.seedRestartTrials, 11);
    assert.equal(s6.engine, "multi-day-v2");
    assert.equal(s6.heldOutEvaluated, false);
    assert.equal(s6.delistedCoverage, "MISSING");
    assert.equal(s6.survivorshipDisclosure, true);
    assert.equal(s6.embargoBars, 396);
    assert.ok(s6.bestExploratoryStrategyHash !== null && s6.bestExploratoryFamily !== null);
    const keeps = records.filter((r) => r.decision === "EXPLORATORY_KEEP");
    assert.equal(s6.championStrategyHash, keeps.at(-1)?.strategyHash ?? null, "champion is KEEP-only");
    assert.doesNotMatch(ta, /PROVEN|SYN\d|securityId/u);
    for (const r of records) {
      assert.equal(r.heldOutEvaluated, false);
      assert.equal(r.zone, "dev");
      assert.ok(r.evalConfig.executionDelayBars >= 3 && r.evalConfig.costBpsPerSide >= 10 && r.evalConfig.untradedClosePenaltyBps >= 50);
    }
    assertAutoresearchArtifactAggregateOnly(s6);
    // tampering with the spec of a stored trial is detected
    const rows = ta.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    (rows[2]!.spec as { selection: { topK: number } }).selection.topK += 1;
    assert.ok(verifyIntradayTrialsText(rechain(rows)).problems.some((p) => p.includes("strategyHash") || p.includes("spec-invalid")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("md loop: genuine compound mutations really run in the loop (compoundTrials > 0, ~1/3 of mutation trials) with a valid, deterministic ledger", () => {
  const dir = tmp();
  try {
    const s = runIntradayMdLoop(loopOpts(join(dir, "c"), 12 + 13));
    assert.equal(s.cumulativeSearchTrials, 25);
    assert.ok(s.compoundTrials > 0, `compoundTrials=${s.compoundTrials}`);
    const mutations = 25 - s.seedTrials - s.seedRestartTrials;
    assert.equal(mutations, 13);
    assert.ok(s.compoundTrialShare > 0.2 && s.compoundTrialShare <= 0.5, `share ${s.compoundTrialShare}`);
    assert.equal(s.compoundTrialShare, s.compoundTrials / mutations);
    const { records, problems } = verifyIntradayTrialsText(readFileSync(join(dir, "c", "trials.jsonl"), "utf8"));
    assert.deepEqual(problems, []);
    const compounds = records.filter((r) => r.mutationOp.startsWith("compound:"));
    assert.equal(compounds.length, s.compoundTrials);
    for (const r of compounds) {
      const [a, b] = r.mutationOp.slice("compound:".length).split("+");
      assert.ok(a && b && a !== b);
      assert.notEqual(r.parentStrategyHash, null);
      assert.notEqual(r.parentStrategyHash, r.strategyHash);
    }
    assert.ok(s.maxFamilyMutationShare <= 0.4);
    assert.equal(s.heldOutEvaluated, false);
    assert.equal(s.delistedCoverage, "MISSING");
    const keeps = records.filter((r) => r.decision === "EXPLORATORY_KEEP");
    assert.equal(s.championStrategyHash, keeps.at(-1)?.strategyHash ?? null, "champion is KEEP-only");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ledger: v1 and v2 specs validate by version; mutationOp and lineage are pinned (seed / seed_restart / parent / version)", () => {
  const dir = tmp();
  try {
    const d = join(dir, "mixed");
    runIntradayLoop({ ...loopOpts(d, 3) }); // v1 trials first: seed + 2 mutations
    runIntradayMdLoop(loopOpts(d, 15)); // then 12 v2 seeds + 3 mutations in the SAME ledger
    const text = readFileSync(join(d, "trials.jsonl"), "utf8");
    const parsed = verifyIntradayTrialsText(text);
    assert.deepEqual(parsed.problems, [], "a mixed v1 + v2 ledger verifies");
    const recs = parsed.records;
    assert.equal(recs.length, 18);
    assert.equal((recs[0]!.spec as { version: number }).version, 1);
    assert.equal((recs[3]!.spec as { version: number }).version, 2);
    assert.equal(recs[3]!.mutationOp, "seed_restart", "the first v2 seed comes after v1 trials: trialSeq > 0");
    const rows = text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const has = (rowsIn: Array<Record<string, unknown>>, needle: string): boolean => verifyIntradayTrialsText(rechain(rowsIn)).problems.some((p) => p.includes(needle));
    const edit = (k: number, patch: Record<string, unknown>): Array<Record<string, unknown>> => rows.map((r, i) => (i === k ? { ...r, ...patch } : r));
    assert.equal(has(rows, "mutationOp"), false);
    assert.ok(has(edit(5, { mutationOp: "seed" }), "line-5:seed-marker-not-at-trialSeq-0"));
    assert.ok(has(edit(0, { mutationOp: "seed_restart" }), "line-0:seed_restart-at-trialSeq-0"));
    assert.ok(has(edit(4, { mutationOp: "adjust_top_k", parentStrategyHash: recs[10]!.strategyHash }), "line-4:parent-not-an-earlier-trial"));
    assert.ok(has(edit(4, { mutationOp: "adjust_top_k", parentStrategyHash: "f".repeat(64) }), "line-4:parent-not-an-earlier-trial"));
    assert.ok(has(edit(4, { parentStrategyHash: recs[3]!.strategyHash }), "line-4:parent-iff-not-seed"), "seed marker with a parent");
    assert.ok(has(edit(15, { parentStrategyHash: null }), "line-15:parent-iff-not-seed"), "mutation without a parent");
    assert.ok(has(edit(15, { mutationOp: "not_an_op" }), "line-15:mutationOp:not_an_op"));
    assert.ok(has(edit(15, { mutationOp: "compound:adjust_top_k+adjust_top_k" }), "line-15:mutationOp"), "A == B compound");
    assert.ok(has(edit(1, { mutationOp: "adjust_rank_hysteresis", parentStrategyHash: recs[0]!.strategyHash }), "line-1:mutationOp:adjust_rank_hysteresis"), "v2-only op on a v1 spec");
    assert.ok(has(edit(15, { parentStrategyHash: recs[1]!.strategyHash }), "line-15:parent-version-mismatch"), "v2 child of a v1 parent");
    // a v2 spec with a v1-only op
    const v1Only = ["adjust_entry_window", "adjust_hold_bars", "adjust_trailing_stop"].find((op) => !(MD_MUTATION_OPS as readonly string[]).includes(op));
    if (v1Only) assert.ok(has(edit(15, { mutationOp: v1Only }), `line-15:mutationOp:${v1Only}`));
    // spec validity by version
    const v1 = recs[0]!;
    assert.deepEqual(intradayTrialLineProblems(v1, "x"), []);
    assert.ok(intradayTrialLineProblems({ ...v1, spec: { ...(v1.spec as object), holding: "multi_day" } as never }, "x").some((p) => p.includes("spec-invalid")));
    const v2 = recs[3]!;
    assert.ok(intradayTrialLineProblems({ ...v2, spec: { ...(v2.spec as object), holding: undefined } as never }, "x").some((p) => p.includes("spec-invalid")));
    assert.ok(intradayTrialLineProblems({ ...v2, strategyHash: v1.strategyHash }, "x").some((p) => p.includes("strategyHash")));
    // the ledger refuses to append an invalid lineage
    const ledger = new IntradayLedger(d);
    const last = ledger.read().at(-1)!;
    const { trialSeq: _t, prevHash: _p, hash: _h, ...body } = last;
    assert.throws(() => ledger.append({ ...body, strategyHash: "0".repeat(64), cumulativeSearchTrials: 19 }), /refusing-append/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: end-to-end multi-day run on ~80 linked sessions (default engine), resumes, refuses a bad engine, v1 stays available", async () => {
  const dir = tmp();
  try {
    const cache = join(dir, "cache");
    saveIntradayColumnar(cache, DATA);
    const base = ["run", "--cache", cache, "--ledger-dir", join(dir, "ld"), "--out", join(dir, "r.json")];
    const report = (await autoresearchIntradayMain([...base, "--max-trials", "14"], { log: () => {} })) as Record<string, unknown>;
    assert.equal(report.kind, "autoresearch-intraday-report");
    assert.equal(report.engine, "multi-day-v2");
    assert.equal(report.trialsThisRun, 14);
    assert.equal(report.cacheVersion, 3);
    assert.equal(report.heldOutEvaluated, false);
    assert.equal(report.delistedCoverage, "MISSING");
    assert.equal(report.survivorshipDisclosure, true);
    assert.equal(report.seedTrials, 1);
    assert.equal(report.seedRestartTrials, 11);
    assert.equal(report.embargoBars, 396);
    assert.equal(typeof report.maxFamilyMutationShare, "number");
    const written = readFileSync(join(dir, "r.json"), "utf8");
    assertAutoresearchArtifactAggregateOnly(JSON.parse(written));
    assert.doesNotMatch(written, /SYN\d|securityId|"ids"|PROVEN/u);
    const resumed = (await autoresearchIntradayMain([...base, "--max-trials", "2"], { log: () => {} })) as Record<string, unknown>;
    assert.equal(resumed.startTrialSeq, 14);
    assert.equal(resumed.cumulativeSearchTrials, 16);
    const { problems } = verifyIntradayTrialsText(readFileSync(join(dir, "ld", "trials.jsonl"), "utf8"));
    assert.deepEqual(problems, []);
    await assert.rejects(autoresearchIntradayMain([...base, "--engine", "bogus"], { log: () => {} }), /INTRADAY_ARG:engine/u);
    await assert.rejects(autoresearchIntradayMain([...base, "--execution-delay-bars", "2"], { log: () => {} }), /INTRADAY_EXECUTION_DELAY_FLOOR/u);
    const flat = (await autoresearchIntradayMain(["run", "--cache", cache, "--ledger-dir", join(dir, "ld1"), "--out", join(dir, "r1.json"), "--max-trials", "2", "--engine", "flat-v1"], { log: () => {} })) as Record<string, unknown>;
    assert.equal(flat.engine, "flat-v1");
    assert.equal(flat.trialsThisRun, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("docs: the design doc discloses dividends, the 391-bar lookback + embargo, excessSpy = null and the 3-bar delay floor", () => {
  const doc = readFileSync(new URL("../../docs/AUTORESEARCH_INTRADAY_DESIGN.md", import.meta.url), "utf8");
  for (const needle of [/dividend/iu, /391/u, /embargo/iu, /excessSpy/u, /anti-lock-in/iu, /prevSlot/u, /split/iu, /delay.{0,40}3/iu, /multi_day/u, /autoresearch-intraday-v3/u]) assert.match(doc, needle);
  assert.doesNotMatch(doc, /status[^\n]{0,20}\bPROVEN\b(?![^\n]*never)/u);
});

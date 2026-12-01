import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AppendOnlyLog } from "./append-only-log";
import type { CanonicalDailyBar } from "./contracts";
import { reconstructFeatures } from "./features";
import { simulateList, type HarnessSession } from "./research-costs";
import { computeDevDataManifest, type DevCacheCandidate, type DevCacheExtraFeatures, type DevCacheSession } from "./research-dev-cache";
import { writeSyntheticStore } from "./research-fixture";
import {
  ideaListsForSessions,
  ideaListsFromDevFeatureCache,
  PREREGISTERED_IDEA_IDS,
  scoreIdea,
} from "./research-idea-scores";
import {
  loadPreregisteredIdeaSpecs,
  loadRound2IdeaSpecs,
  PREREGISTER_UNVERIFIED,
  verifyCommittedPreregistration,
} from "./research-ideas-cli";
import {
  applyRound2Weights,
  assertBoundedLongOnly,
  createRound2WeightState,
  equalSleeveWeights,
  floorVol20d,
  HYST25_EXIT,
  HYST25_ENTER,
  HYST25_REBALANCE_RULE,
  HYST25_SOURCE_ID,
  invvolSleeveWeights,
  isCompletedPortfolioReturn,
  realizedAnnualizedVol,
  ROUND2_IDEA_IDS,
  ROUND2_VOL_TARGET,
  sampleStdev,
  scaleWeights,
  sleeveGrossReturn,
  TRADING_DAYS_PER_YEAR,
  VOL_FLOOR_ANNUALIZED,
  VOL_SAMPLE_DDOF,
  VOL_TARGET_LOOKBACK,
  VOL_TARGET_WARMUP_SCALE,
  volTargetScale,
} from "./research-round2";

const close = (a: number, b: number, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

const emptyExtra: DevCacheExtraFeatures = {
  return1d: null,
  return10d: null,
  overnightGap1d: null,
  intradayReturn1d: null,
  volumeRatio5v20: null,
  volatility60d: null,
  upDays20d: null,
  spyReturn5d: null,
  spyReturn20d: null,
  spyVolatility20d: null,
};

function candidate(
  id: string,
  features: Record<string, number | null>,
  outcome: number | null = 0.01,
): DevCacheCandidate {
  return { securityId: id, features, improvement: null, extra: emptyExtra, outcome };
}

function zFeatures(momentum: number, vol: number | null): Record<string, number | null> {
  return {
    MOMENTUM_60D: momentum,
    RETURN_20D: momentum / 3,
    RELATIVE_STRENGTH_MARKET_20D: momentum / 4,
    VOLATILITY_20D: vol,
    AVG_DOLLAR_VOLUME_20D: 5e6,
  };
}

function session(
  sessionDate: string,
  exitDate: string,
  rows: DevCacheCandidate[],
): DevCacheSession {
  return {
    sessionDate,
    entryDate: sessionDate,
    exitDate,
    universeSize: rows.length,
    universeMean: 0,
    spy: 0,
    candidates: rows,
  };
}

const round2Specs = (): ReturnType<typeof loadRound2IdeaSpecs> => loadRound2IdeaSpecs();

test("Round 2 config pins hyst25 membership, four IDs, and the official sizing constants", () => {
  const specs = loadRound2IdeaSpecs();
  assert.deepEqual(specs.map((s) => s.id), [...ROUND2_IDEA_IDS]);
  const v1 = loadPreregisteredIdeaSpecs().find((s) => s.id === HYST25_SOURCE_ID);
  assert.ok(v1);
  assert.equal(v1.rebalanceRule, HYST25_REBALANCE_RULE);
  assert.equal(v1.topN, 25);
  for (const spec of specs) {
    assert.equal(spec.topN, 25);
    assert.equal(spec.rebalanceRule, HYST25_REBALANCE_RULE);
    assert.equal(spec.rebalanceRule, v1.rebalanceRule);
  }
  assert.equal(HYST25_ENTER, 25);
  assert.equal(HYST25_EXIT, 60);
  assert.equal(VOL_FLOOR_ANNUALIZED, 0.05);
  assert.equal(VOL_TARGET_LOOKBACK, 20);
  assert.equal(VOL_TARGET_WARMUP_SCALE, 1.0);
  assert.equal(VOL_SAMPLE_DDOF, 1);
  assert.equal(TRADING_DAYS_PER_YEAR, 252);
  assert.equal(ROUND2_VOL_TARGET.hyst25_invvol, undefined);
  assert.equal(ROUND2_VOL_TARGET.hyst25_voltarget_10, 0.1);
  assert.equal(ROUND2_VOL_TARGET.hyst25_invvol_voltarget_10, 0.1);
  assert.equal(ROUND2_VOL_TARGET.hyst25_invvol_voltarget_12, 0.12);
});

test("VOLATILITY_20D is annualized sample std of bars <= D and ignores later bars", () => {
  const bar = (sessionDate: string, closePx: number): CanonicalDailyBar =>
    ({
      securityId: "n",
      sessionDate,
      open: closePx,
      high: closePx,
      low: closePx,
      close: closePx,
      volume: 1_000_000,
      observedAt: "t",
      ingestedAt: "t",
      dataQuality: "GOOD",
      corporateActionIds: [],
      flags: [],
      schemaVersion: "x",
      revision: 1,
      provenance: { provider: "p", dataset: "d", retrievalId: "t", ingestionVersion: "v", normalizerVersion: "n" },
    }) as unknown as CanonicalDailyBar;
  const dates = Array.from({ length: 30 }, (_, i) => `2025-06-${String(i + 1).padStart(2, "0")}`);
  const history = dates.map((d, i) => bar(d, 100 + i));
  const D = dates[21]!;
  const atD = reconstructFeatures("n", D, history);
  const withFuture = reconstructFeatures("n", D, [...history, bar("2025-07-01", 10), bar("2025-07-02", 1000)]);
  assert.equal(atD.values.VOLATILITY_20D, withFuture.values.VOLATILITY_20D);
  assert.ok(typeof atD.values.VOLATILITY_20D === "number" && atD.values.VOLATILITY_20D > 0);
  const closes = history.filter((b) => b.sessionDate <= D).map((b) => b.close).slice(-21);
  const rets = closes.slice(1).map((c, i) => c / closes[i]! - 1);
  const mean = rets.reduce((s, v) => s + v, 0) / rets.length;
  const expected = Math.sqrt(rets.reduce((s, v) => s + (v - mean) ** 2, 0) / (rets.length - 1) * 252);
  close(atD.values.VOLATILITY_20D!, expected);
  const later = reconstructFeatures("n", "2025-07-02", [...history, bar("2025-07-01", 10), bar("2025-07-02", 1000)]);
  assert.notEqual(later.values.VOLATILITY_20D, atD.values.VOLATILITY_20D);
});

test("vol floor clamps null, NaN, non-positive and tiny vols so 1/vol stays finite", () => {
  assert.equal(floorVol20d(null), 0.05);
  assert.equal(floorVol20d(undefined), 0.05);
  assert.equal(floorVol20d(Number.NaN), 0.05);
  assert.equal(floorVol20d(Number.POSITIVE_INFINITY), 0.05);
  assert.equal(floorVol20d(0), 0.05);
  assert.equal(floorVol20d(-0.1), 0.05);
  assert.equal(floorVol20d(1e-12), 0.05);
  assert.equal(floorVol20d(0.049), 0.05);
  assert.equal(floorVol20d(0.2), 0.2);
  const w = invvolSleeveWeights([0.2, null, 0, 1e-9]);
  assert.equal(w.length, 4);
  assert.ok(w.every((x) => Number.isFinite(x) && x > 0));
  close(w.reduce((s, x) => s + x, 0), 1);
  // three names at the floor share the same weight; 0.2 gets a smaller weight
  close(w[1]!, w[2]!);
  close(w[2]!, w[3]!);
  assert.ok(w[0]! < w[1]!);
});

test("invvol and equal-weight sleeves are long-only, sum to 1, and 50% cash halves gross with no rf", () => {
  const eq = equalSleeveWeights(4);
  assert.deepEqual(eq, [0.25, 0.25, 0.25, 0.25]);
  assert.deepEqual(equalSleeveWeights(0), []);
  const inv = invvolSleeveWeights([0.1, 0.2]);
  close(inv[0]!, 2 / 3);
  close(inv[1]!, 1 / 3);
  const gross = sleeveGrossReturn([0.5, 0.5], [0.10, 0.10]);
  const half = sleeveGrossReturn(scaleWeights([0.5, 0.5], 0.5), [0.10, 0.10]);
  close(gross, 0.10);
  close(half, 0.05);
  assert.equal(half, gross * 0.5);
  const missing = sleeveGrossReturn([0.5, 0.5], [0.10, null]);
  close(missing, 0.05);
  assert.notEqual(missing, 0.10);
  assertBoundedLongOnly(scaleWeights(inv, 0.6));
  assert.throws(() => assertBoundedLongOnly([0.7, 0.7]), /ROUND2_EXPOSURE/u);
  assert.throws(() => assertBoundedLongOnly([-0.1, 0.5]), /ROUND2_WEIGHT/u);
});

test("vol-target scale is 1.0 below 20 completed returns and uses ddof=1 trailing 20 after that", () => {
  const nineteen = Array.from({ length: 19 }, () => 0.01);
  assert.equal(volTargetScale(nineteen, 0.1), 1.0);
  const daily = 0.02;
  const twenty = Array.from({ length: 20 }, () => daily);
  // sample std of a constant series is 0 => scale 1.0
  assert.equal(volTargetScale(twenty, 0.1), 1.0);
  close(sampleStdev(twenty), 0);
  const varied = Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? 0.02 : -0.01));
  const ann = realizedAnnualizedVol(varied);
  close(ann, sampleStdev(varied) * Math.sqrt(252));
  const scale = volTargetScale(varied, 0.1);
  close(scale, Math.min(1, 0.1 / ann));
  const twentyOne = [0.99, ...varied];
  close(volTargetScale(twentyOne, 0.1), scale);
  assert.ok(sampleStdev(varied) > 0);
  const pop = Math.sqrt(varied.reduce((s, v) => {
    const mean = varied.reduce((a, b) => a + b, 0) / varied.length;
    return s + (v - mean) ** 2;
  }, 0) / varied.length);
  assert.notEqual(sampleStdev(varied), pop);
  assert.equal(isCompletedPortfolioReturn("2025-06-02", "2025-06-02", "2025-06-02"), false);
  assert.equal(isCompletedPortfolioReturn("2025-06-02", "2025-06-04", "2025-06-03"), false);
  assert.equal(isCompletedPortfolioReturn("2025-06-02", "2025-06-04", "2025-06-04"), true);
  assert.equal(isCompletedPortfolioReturn("2025-06-02", "2025-06-04", "2025-06-05"), true);
});

function dates(n: number, start = "2025-03-03"): string[] {
  const t0 = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(t0 + i * 86400000).toISOString().slice(0, 10));
}

test("all four variants keep exact hysteresis_hold_top25 membership and attach PIT vols", () => {
  const days = dates(4);
  const names = Array.from({ length: 40 }, (_, i) =>
    candidate(`n${String(i).padStart(2, "0")}`, zFeatures(1 - i / 40, 0.1 + (i % 5) * 0.05), 0.01 + i / 1000),
  );
  const sessions: DevCacheSession[] = days.map((d, i) => {
    const rows = names.map((row, k) =>
      candidate(row.securityId, zFeatures(1 - k / 40 + (i === 1 && k === 0 ? -0.5 : 0), 0.1 + (k % 5) * 0.05), row.outcome),
    );
    return session(d, days[i + 2] ?? `2025-03-${String(i + 5).padStart(2, "0")}`, rows);
  });
  const hystSpec = loadPreregisteredIdeaSpecs().filter((s) => s.id === HYST25_SOURCE_ID);
  const hyst = ideaListsForSessions(sessions, hystSpec);
  const scored = ideaListsForSessions(sessions, [...hystSpec, ...round2Specs()]);
  for (const [i, row] of scored.entries()) {
    const expected = hyst[i]!.lists[HYST25_SOURCE_ID]!.ids;
    assert.ok(expected.length > 0);
    for (const id of ROUND2_IDEA_IDS) {
      assert.deepEqual(row.lists[id]!.ids, expected);
      assert.deepEqual(row.lists[id]!.returns, hyst[i]!.lists[HYST25_SOURCE_ID]!.returns);
      assert.equal(row.lists[id]!.vols?.length, expected.length);
      assert.ok(row.lists[id]!.weights);
      assertBoundedLongOnly(row.lists[id]!.weights!);
      close(row.lists[id]!.weights!.reduce((s, w) => s + w, 0) <= 1 + 1e-12 ? 1 : 0, 1);
    }
    assert.equal(row.exitDate, sessions[i]!.exitDate);
  }
});

test("lookahead: future returns, future vols, and session D's own outcome do not change D's weights or scale", () => {
  const days = dates(26);
  // Alternating outcomes so trailing sleeve vol is positive once 20 returns have settled.
  const baseRows = (i: number, volShift = 0, outcomeShift = 0): DevCacheCandidate[] =>
    Array.from({ length: 30 }, (_, k) =>
      candidate(
        `n${String(k).padStart(2, "0")}`,
        zFeatures(1 - k / 30, 0.15 + volShift + (k % 3) * 0.05),
        (i % 2 === 0 ? 0.04 : -0.02) + outcomeShift,
      ),
    );
  const make = (tweaks: (i: number, rows: DevCacheCandidate[]) => DevCacheCandidate[]) =>
    days.map((d, i) => session(d, days[i + 2] ?? `2025-04-${String(i).padStart(2, "0")}`, tweaks(i, baseRows(i))));
  const baseline = ideaListsForSessions(make((_, rows) => rows), round2Specs());
  // At index k, completed returns are i <= k-2. k=21 is the first day with 20 completed.
  const decision = 21;
  const exposure = (row: (typeof baseline)[number], id: string) =>
    row.lists[id]!.weights!.reduce((s, w) => s + w, 0);
  assert.ok(exposure(baseline[decision]!, "hyst25_voltarget_10") < 1 - 1e-9, "expected a binding 10% vol-target after 20 completed returns");
  const perturbed = ideaListsForSessions(
    make((i, rows) => {
      if (i === decision) return rows.map((r) => candidate(r.securityId, r.features, (r.outcome ?? 0) + 0.5));
      if (i > decision) return rows.map((r) => candidate(r.securityId, zFeatures((r.features.MOMENTUM_60D as number) + 1, 0.9), 0.8));
      return rows;
    }),
    round2Specs(),
  );
  for (const id of ROUND2_IDEA_IDS) {
    assert.deepEqual(perturbed[decision]!.lists[id]!.ids, baseline[decision]!.lists[id]!.ids);
    assert.deepEqual(perturbed[decision]!.lists[id]!.weights, baseline[decision]!.lists[id]!.weights);
    assert.deepEqual(perturbed[decision]!.lists[id]!.vols, baseline[decision]!.lists[id]!.vols);
  }
  // Session decision-1 exits on D+1 and must not be used. Session decision-2 exits on D and must be used.
  const notYetKnown = ideaListsForSessions(
    make((i, rows) => (i === decision - 1 ? rows.map((r) => candidate(r.securityId, r.features, 0.9)) : rows)),
    round2Specs(),
  );
  const justCompleted = ideaListsForSessions(
    make((i, rows) => (i === decision - 2 ? rows.map((r) => candidate(r.securityId, r.features, 0.9)) : rows)),
    round2Specs(),
  );
  for (const id of ROUND2_IDEA_IDS) {
    assert.deepEqual(notYetKnown[decision]!.lists[id]!.weights, baseline[decision]!.lists[id]!.weights);
  }
  for (const id of ROUND2_IDEA_IDS) {
    if (ROUND2_VOL_TARGET[id] === undefined) {
      assert.deepEqual(justCompleted[decision]!.lists[id]!.weights, baseline[decision]!.lists[id]!.weights);
      continue;
    }
    const a = baseline[decision]!.lists[id]!.weights!;
    const b = justCompleted[decision]!.lists[id]!.weights!;
    assert.ok(a.some((w, j) => Math.abs(w - b[j]!) > 1e-12), `${id} scale must use the return that exits on D`);
  }
});

test("warmup <20 keeps scale=1; the 20th completed return (exitDate <= D) can change scale", () => {
  const days = dates(24);
  const rowsFor = (ret: number): DevCacheCandidate[] =>
    Array.from({ length: 30 }, (_, k) => candidate(`n${String(k).padStart(2, "0")}`, zFeatures(1 - k / 30, 0.2), ret));
  const sessions = days.map((d, i) => session(d, days[i + 2] ?? `2025-04-${String(i).padStart(2, "0")}`, rowsFor(0.03)));
  const scored = ideaListsForSessions(sessions, round2Specs());
  // At index k, completed sessions are those with exitDate <= days[k], i.e. i+2 <= k, i <= k-2.
  // So at k=20, completed count is 19 (i=0..18). Still warmup, scale=1.
  const at19 = scored[20]!.lists.hyst25_voltarget_10!.weights!.reduce((s, w) => s + w, 0);
  close(at19, 1);
  // At k=21, completed count is 20 (i=0..19). Vol of a constant 0.03 series is 0 => scale stays 1.
  close(scored[21]!.lists.hyst25_voltarget_10!.weights!.reduce((s, w) => s + w, 0), 1);
  const mixed = days.map((d, i) =>
    session(d, days[i + 2] ?? `2025-04-${String(i).padStart(2, "0")}`, rowsFor(i % 2 === 0 ? 0.04 : -0.02)),
  );
  const mixedScored = ideaListsForSessions(mixed, round2Specs());
  close(mixedScored[20]!.lists.hyst25_voltarget_10!.weights!.reduce((s, w) => s + w, 0), 1);
  const after = mixedScored[21]!.lists.hyst25_voltarget_10!.weights!.reduce((s, w) => s + w, 0);
  assert.ok(after < 1 - 1e-9, `expected vol-target to scale down after 20 completed returns, got ${after}`);
  const twelve = mixedScored[21]!.lists.hyst25_invvol_voltarget_12!.weights!.reduce((s, w) => s + w, 0);
  const tenInv = mixedScored[21]!.lists.hyst25_invvol_voltarget_10!.weights!.reduce((s, w) => s + w, 0);
  assert.ok(twelve > tenInv);
  close(mixedScored[21]!.lists.hyst25_invvol!.weights!.reduce((s, w) => s + w, 0), 1);
});

test("full weight-change costs: invvol rebalance and vol-target scale change, not just membership", () => {
  const ids = ["a", "b"];
  const s = (
    date: string,
    weights: number[],
    returns: Array<number | null> = [0.01, 0.01],
  ): HarnessSession => ({
    sessionDate: date,
    universeSize: 2,
    universeMean: 0,
    lists: { L: { ids, returns, weights } },
  });
  // Same two names, invvol weights 2/3,1/3 then 1/3,2/3
  const inv = simulateList(
    [s("d0", [2 / 3, 1 / 3]), s("d1", [1 / 3, 2 / 3])],
    { start: 0, end: 1 },
    "L",
    { slippageBpsPerSide: 10 },
  );
  close(inv[0]!.turnover, 1); // buy 1, and not last-only until end
  const expectedRebalance = Math.abs(1 / 3 - 2 / 3) + Math.abs(2 / 3 - 1 / 3);
  close(inv[1]!.turnover, expectedRebalance + 1); // rebalance + close-out
  close(inv[1]!.cost, (expectedRebalance + 1) * 0.001);
  // Same membership, scale 1.0 -> 0.6 (cash-scale trades 0.4 notional = 4 bps, plus close-out of 0.6)
  const scaled = simulateList(
    [s("d0", [0.5, 0.5]), s("d1", [0.3, 0.3])],
    { start: 0, end: 1 },
    "L",
    { slippageBpsPerSide: 10 },
  );
  close(scaled[1]!.turnover, 0.4 + 0.6);
  close(scaled[1]!.cost, 0.001);
  close(scaled[0]!.gross, 0.01);
  close(scaled[1]!.gross, 0.006);
  // 50% cash halves gross and adds no rf; missing outcome does not renormalize
  const cash = simulateList([s("d0", [0.5, 0.5], [0.10, 0.10])], { start: 0, end: 0 }, "L", { slippageBpsPerSide: 0 });
  close(cash[0]!.gross, 0.10);
  const half = simulateList([s("d0", [0.25, 0.25], [0.10, 0.10])], { start: 0, end: 0 }, "L", { slippageBpsPerSide: 0 });
  close(half[0]!.gross, 0.05);
  const missing = simulateList([s("d0", [0.5, 0.5], [0.10, null])], { start: 0, end: 0 }, "L", { slippageBpsPerSide: 0 });
  close(missing[0]!.gross, 0.05);
  assert.equal(missing[0]!.holdings, 2);
});

test("Round 2 applyRound2Weights refuses missing exit dates and requires vols for invvol", () => {
  const state = createRound2WeightState();
  const row: HarnessSession = {
    sessionDate: "2025-06-02",
    universeSize: 1,
    universeMean: 0,
    lists: { hyst25_invvol: { ids: ["a"], returns: [0.01], vols: [0.2] } },
  };
  assert.throws(() => applyRound2Weights(row, state), /ROUND2_EXIT_DATE_REQUIRED/u);
  const noVol: HarnessSession = {
    sessionDate: "2025-06-02",
    exitDate: "2025-06-04",
    universeSize: 1,
    universeMean: 0,
    lists: { hyst25_invvol: { ids: ["a"], returns: [0.01] } },
  };
  assert.throws(() => applyRound2Weights(noVol, createRound2WeightState()), /ROUND2_VOLS_REQUIRED/u);
});

test("streaming Round 2 scoring matches batch ideaListsForSessions, including hysteresis and weights", async () => {
  const root = mkdtempSync(join(tmpdir(), "round2-stream-"));
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    const cachePath = join(root, "features.jsonl");
    const manifest = computeDevDataManifest(root, "2025-04-01", "2025-08-01");
    const days = ["2025-06-02", "2025-06-03", "2025-06-04", "2025-06-05", "2025-06-06"];
    const exits = ["2025-06-04", "2025-06-05", "2025-06-06", "2025-06-09", "2025-06-10"];
    const cand = (id: string, mom: number, vol: number | null, outcome: number | null) =>
      candidate(id, zFeatures(mom, vol), outcome);
    const day = (i: number, rows: DevCacheCandidate[], empty = false): Record<string, unknown> => ({
      kind: "session",
      sessionDate: days[i],
      entryDate: days[Math.min(i + 1, days.length - 1)],
      exitDate: exits[i],
      universeSize: rows.length,
      universeMean: 0,
      spy: 0,
      candidates: empty ? [] : rows,
    });
    const sessions = [
      day(0, [cand("keep", 1, 0.2, 0.02), cand("a", 0.8, 0.1, 0.01), cand("b", 0.7, 0.4, 0.01), cand("c", 0.1, 0.2, 0.01)]),
      day(1, [cand("a", 1, 0.2, 0.01), cand("b", 0.9, 0.25, 0.01), cand("keep", 0.3, 0.2, 0.02), cand("c", 0.1, null, 0.01)]),
      day(2, [cand("keep", 1, 0.2, 0.02), cand("a", 0.8, 0.1, 0.01), cand("b", 0.7, 0.4, 0.01), cand("c", 0.1, 0.2, 0.01)], true),
      day(3, [cand("c", 1, 0.2, 0.03), cand("keep", 0.4, 0.2, null), cand("a", 0.2, 0, 0.01), cand("b", 0.1, 0.2, 0.01)]),
      day(4, [cand("keep", 1, 0.05, 0.02), cand("a", 0.8, 0.4, 0.01), cand("b", 0.7, 0.2, 0.01), cand("c", 0.1, 0.2, 0.01)]),
    ];
    const ideas = [
      { id: HYST25_SOURCE_ID, topN: 25, rebalanceRule: HYST25_REBALANCE_RULE },
      ...round2Specs(),
    ];
    const meta = { kind: "dev-cache-meta", version: 3, from: "2025-04-01", heldOutStart: "2025-08-01", sessionCount: sessions.length, manifest };
    writeFileSync(cachePath, `${JSON.stringify(meta)}\n${sessions.map((s) => JSON.stringify(s)).join("\n")}\n`);
    const { readDevFeatureCache } = await import("./research-dev-cache");
    const batchLoaded = await readDevFeatureCache(cachePath, "2025-08-01", manifest);
    const batch = ideaListsForSessions(batchLoaded.sessions, ideas);
    const streamed = await ideaListsFromDevFeatureCache(cachePath, "2025-08-01", manifest, ideas);
    assert.equal(JSON.stringify(streamed.sessions), JSON.stringify(batch));
    assert.deepEqual(streamed.sessions[2]!.lists, {}, "empty-candidate session does not emit lists or reset hysteresis");
    assert.ok(streamed.sessions[3]!.lists[HYST25_SOURCE_ID]!.ids.includes("keep"));
    for (const id of ROUND2_IDEA_IDS) {
      assert.deepEqual(streamed.sessions[3]!.lists[id]!.ids, streamed.sessions[3]!.lists[HYST25_SOURCE_ID]!.ids);
      const w = streamed.sessions[3]!.lists[id]!.weights!;
      assertBoundedLongOnly(w);
      const keepIdx = streamed.sessions[3]!.lists[id]!.ids.indexOf("keep");
      const missingGross = sleeveGrossReturn(w, streamed.sessions[3]!.lists[id]!.returns);
      const ifRenorm = keepIdx >= 0 && streamed.sessions[3]!.lists[id]!.returns[keepIdx] === null;
      assert.ok(ifRenorm);
      const positive = w.filter((_, j) => streamed.sessions[3]!.lists[id]!.returns[j] !== null).reduce((s, x) => s + x, 0);
      // Missing "keep" outcome must not be redistributed: gross uses only surviving weights.
      const survivingOnly = sleeveGrossReturn(
        w.map((x, j) => (streamed.sessions[3]!.lists[id]!.returns[j] === null ? 0 : x)),
        streamed.sessions[3]!.lists[id]!.returns,
      );
      close(missingGross, survivingOnly);
      assert.ok(positive < 1 + 1e-12);
    }
    // zero-vol name on day 3 is floored, not dropped
    const vols = streamed.sessions[3]!.lists.hyst25_invvol!.vols!;
    const zeroIdx = streamed.sessions[3]!.lists.hyst25_invvol!.ids.indexOf("a");
    assert.equal(vols[zeroIdx], 0);
    assert.ok((streamed.sessions[3]!.lists.hyst25_invvol!.weights![zeroIdx] ?? 0) > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("scoreIdea still refuses unknown Round 2 IDs as ranking ideas (membership is copied, not re-scored)", () => {
  assert.throws(() => scoreIdea("hyst25_invvol", [candidate("a", zFeatures(1, 0.2))]), /UNKNOWN_PREREGISTERED_IDEA/u);
});

test("verifyCommittedPreregistration fails closed when Round 2 holmFamilySize is tampered from 32 to 28", () => {
  const dir = mkdtempSync(join(tmpdir(), "r2-holm-tamper-"));
  try {
    const ledgerDir = join(dir, "ledger");
    mkdirSync(ledgerDir, { recursive: true });
    const sha = (rel: string) => createHash("sha256").update(readFileSync(new URL(`../${rel}`, import.meta.url))).digest("hex");
    const log = new AppendOnlyLog<Record<string, unknown>>(join(ledgerDir, "preregistration.jsonl"));
    log.append({
      type: "PEEK_DISCLOSURE",
      window: { from: "2026-08-27", to: "2026-11-20" },
      peekedWindow: { from: "2026-08-27", to: "2026-11-19" },
      disclosure: "2026-08-27..2026-11-19 peeked; no candidate was designed or tuned around that peek.",
    });
    log.append({
      type: "PREREGISTER",
      version: "research-preregistration-v1",
      configPath: "config/research-preregistration-v1.json",
      configSha256: sha("config/research-preregistration-v1.json"),
      docPath: "docs/RESEARCH_PREREGISTRATION.md",
      docSha256: sha("docs/RESEARCH_PREREGISTRATION.md"),
      baselineVariantsCount: 15,
      candidateIds: [...PREREGISTERED_IDEA_IDS],
      candidateCount: 13,
      holmFamilySize: 28,
      heldOutWindow: { from: "2026-08-27", to: "2026-11-20" },
    });
    log.append({
      type: "PREREGISTER",
      version: "research-preregistration-round2",
      configPath: "config/research-preregistration-round2.json",
      configSha256: sha("config/research-preregistration-round2.json"),
      docPath: "docs/RESEARCH_PREREGISTRATION_ROUND2.md",
      docSha256: sha("docs/RESEARCH_PREREGISTRATION_ROUND2.md"),
      baselineVariantsCount: 28,
      candidateIds: [...ROUND2_IDEA_IDS],
      candidateCount: 4,
      holmFamilySize: 28,
      heldOutWindow: { from: "2026-08-27", to: "2026-11-20" },
    });
    assert.throws(
      () => verifyCommittedPreregistration(ledgerDir, { round: 2 }),
      new RegExp(`${PREREGISTER_UNVERIFIED}:holm-family-size:28`),
    );
    const still1 = verifyCommittedPreregistration(ledgerDir, { round: 1 });
    assert.equal(still1.holmFamilySize, 28);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

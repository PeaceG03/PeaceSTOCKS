import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  applyHysteresis,
  ideaListsForSessions,
  ideaListsFromDevFeatureCache,
  PREREGISTERED_IDEA_IDS,
  rankScores,
  scoreIdea,
} from "./research-idea-scores";
import { assertIdeasReport } from "./research-ideas-artifact";
import {
  ideasMain,
  loadRound2IdeaSpecs,
  loadRound3IdeaSpecs,
  parseIdeasRound,
  PREREGISTER_UNVERIFIED,
  ROUND3_HOLM_FAMILY_SIZE,
  verifyCommittedPreregistration,
} from "./research-ideas-cli";
import { RESEARCH_LEDGER_DIR } from "./research-harness-cli";
import {
  HYST25_ENTER,
  HYST25_EXIT,
  HYST25_REBALANCE_RULE,
  HYST25_SOURCE_ID,
  ROUND2_IDEA_IDS,
  VOL_FLOOR_ANNUALIZED,
} from "./research-round2";
import {
  applyRound3Weights,
  isValidVol,
  lowVolHalfScores,
  lowVolMedian,
  riskAdjustedScores,
  ROUND3_IDEA_IDS,
  ROUND3_SELECTION_BY_ID,
  ROUND3_USES_INVVOL,
  round3SleeveWeights,
  type Round3Row,
} from "./research-round3";
import { MIN_COST_BPS_PER_SIDE } from "./research-verdict";

const close = (a: number, b: number, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const sum = (xs: readonly number[]) => xs.reduce((s, x) => s + x, 0);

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

function candidate(id: string, features: Record<string, number | null>, outcome: number | null = 0.01): DevCacheCandidate {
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

function session(sessionDate: string, exitDate: string, rows: DevCacheCandidate[]): DevCacheSession {
  return { sessionDate, entryDate: sessionDate, exitDate, universeSize: rows.length, universeMean: 0, spy: 0, candidates: rows };
}

function dates(n: number, start = "2025-03-03"): string[] {
  const t0 = Date.parse(`${start}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => new Date(t0 + i * 86400000).toISOString().slice(0, 10));
}

const specs = () => loadRound3IdeaSpecs();
const kid = (k: number) => `n${String(k).padStart(3, "0")}`;

test("Round 3 config pins four IDs, hyst25 enter/exit, Holm m=36, and Round 1/2 files are not Round 3", () => {
  const loaded = specs();
  assert.deepEqual(loaded.map((s) => s.id), [...ROUND3_IDEA_IDS]);
  assert.deepEqual([...ROUND3_IDEA_IDS], [
    "lowvol_q50_comp_hyst25_ew",
    "lowvol_q50_comp_hyst25_invvol",
    "risk_adj_comp_hyst25_ew",
    "risk_adj_comp_hyst25_invvol",
  ]);
  for (const spec of loaded) {
    assert.equal(spec.topN, 25);
    assert.equal(spec.rebalanceRule, HYST25_REBALANCE_RULE);
  }
  assert.equal(HYST25_ENTER, 25);
  assert.equal(HYST25_EXIT, 60);
  assert.equal(VOL_FLOOR_ANNUALIZED, 0.05);
  assert.equal(MIN_COST_BPS_PER_SIDE, 10);
  assert.equal(ROUND3_HOLM_FAMILY_SIZE, 36);
  const cfg = JSON.parse(readFileSync(new URL("../config/research-preregistration-round3.json", import.meta.url), "utf8")) as Record<string, unknown> & {
    candidates: Array<Record<string, unknown>>;
    selectionRules: Record<string, unknown>;
    passBar: Record<string, unknown>;
  };
  assert.equal(cfg.holmFamilySize, 36);
  assert.equal(cfg.baselineVariantsCount, 32);
  assert.equal(cfg.candidateCount, 4);
  assert.equal(cfg.heldOutEvaluated, false);
  assert.equal(cfg.passBar.minCostBpsPerSide, 10);
  assert.equal(cfg.selectionRules.volFloorAnnualized, 0.05);
  assert.equal(cfg.selectionRules.cashReturn, 0);
  assert.ok(cfg.candidates.every((c) => c.status === "NOT_RUN" && c.volTarget === null));
  assert.deepEqual(cfg.candidates.map((c) => c.selection), ["lowvol_q50_comp", "lowvol_q50_comp", "risk_adj_comp", "risk_adj_comp"]);
  assert.deepEqual(cfg.candidates.map((c) => c.sizing), ["equal_weight", "invvol", "equal_weight", "invvol"]);
  for (const id of ROUND3_IDEA_IDS) {
    assert.equal(ROUND3_USES_INVVOL[id], id.endsWith("_invvol"));
    assert.equal(ROUND3_SELECTION_BY_ID[id], id.startsWith("lowvol") ? "lowvol_q50_comp" : "risk_adj_comp");
  }
  // Round 2 specs are unchanged and disjoint.
  assert.equal(loadRound2IdeaSpecs().some((s) => (ROUND3_IDEA_IDS as readonly string[]).includes(s.id)), false);
  assert.equal(PREREGISTERED_IDEA_IDS.some((id) => (ROUND3_IDEA_IDS as readonly string[]).includes(id)), false);
});

test("compositeScore is the signed z-blend (not 0..100): zero-mean, negative values exist, weights sum to 1", () => {
  const rows = Array.from({ length: 50 }, (_, k) => candidate(kid(k), zFeatures(1 - k / 25, 0.1 + (k % 5) * 0.05)));
  const scores = scoreIdea(HYST25_SOURCE_ID, rows).map((r) => r.score);
  assert.equal(scores.length, 50);
  assert.ok(Math.min(...scores) < 0 && Math.max(...scores) > 0, "composite is signed");
  assert.ok(Math.max(...scores) < 5 && Math.min(...scores) > -5, "composite is a small-magnitude z-blend, not 0..100");
  assert.ok(Math.abs(sum(scores) / scores.length) < 1e-9, "winsorized z-scores blend is zero-mean");
});

const row = (id: string, vol: number | null | undefined, composite: number | null | undefined): Round3Row => ({ id, vol, composite });

test("lowVolMedian pins odd/even N and ignores invalid vols; composite-less names still count", () => {
  assert.equal(lowVolMedian([]), null);
  assert.equal(lowVolMedian([row("a", null, 1), row("b", 0, 1), row("c", Number.NaN, 1), row("d", -1, 1), row("e", Number.POSITIVE_INFINITY, 1)]), null);
  assert.equal(lowVolMedian([row("a", 0.3, 1)]), 0.3);
  // odd N=5 -> element at index 2
  assert.equal(lowVolMedian([row("a", 0.5, 1), row("b", 0.1, 1), row("c", 0.3, 1), row("d", 0.2, 1), row("e", 0.4, 1)]), 0.3);
  // even N=4 -> (v[1] + v[2]) / 2
  assert.equal(lowVolMedian([row("a", 0.4, 1), row("b", 0.1, 1), row("c", 0.3, 1), row("d", 0.2, 1)]), (0.2 + 0.3) / 2);
  // invalid entries do not change N; a name without composite counts toward the median
  const base = [row("a", 0.1, 1), row("b", 0.2, 1), row("c", 0.3, 1)];
  assert.equal(lowVolMedian([...base, row("x", null, 1), row("y", 0, 1), row("z", -0.2, 1)]), 0.2);
  assert.equal(lowVolMedian([...base, row("nocomp", 0.9, null)]), (0.2 + 0.3) / 2);
});

test("low-vol half: vol <= median, ties in, missing/zero/NaN/negative vol and missing composite never selected", () => {
  const rows = [
    row("a", 0.1, 3),
    row("b", 0.2, 2),
    row("c", 0.2, 1), // tie at the median (odd N=5 below) is included
    row("d", 0.4, 5),
    row("e", 0.5, 4),
    row("nullvol", null, 9),
    row("zerovol", 0, 9),
    row("negvol", -0.3, 9),
    row("nanvol", Number.NaN, 9),
    row("undefvol", undefined, 9),
    row("infvol", Number.POSITIVE_INFINITY, 9),
    row("nocomp", 0.05, null),
    row("nancomp", 0.05, Number.NaN),
  ];
  // valid vols: a .1, b .2, c .2, d .4, e .5, nocomp .05, nancomp .05 => N=7 sorted [.05,.05,.1,.2,.2,.4,.5], median .2
  assert.equal(lowVolMedian(rows), 0.2);
  const ids = lowVolHalfScores(rows).map((r) => r.id).sort();
  assert.deepEqual(ids, ["a", "b", "c"]);
  assert.equal(lowVolHalfScores(rows).find((r) => r.id === "a")!.score, 3);
  assert.deepEqual(lowVolHalfScores([row("x", null, 1), row("y", 0, 1)]), []);
  // composite-less names count toward the median (here [.1,.2,.3,.4] -> .25) but are never selected
  assert.deepEqual(lowVolHalfScores([row("a", 0.1, 1), row("b", 0.2, 1), row("c", 0.3, null), row("d", 0.4, null)]).map((r) => r.id), ["a", "b"]);
});

test("risk-adjusted score is composite / max(vol, 0.05); missing, zero, tiny-vol and non-positive composite handled", () => {
  const rows = [
    row("hi_score_mid_vol", 0.2, 1.0), // 5
    row("tiny_vol", 0.001, 1.0), // floored to 0.05 -> 20
    row("big_score_hi_vol", 0.5, 2.0), // 4
    row("neg", 0.1, -1.0), // excluded
    row("zero_comp", 0.1, 0), // excluded
    row("nullvol", null, 3),
    row("zerovol", 0, 3),
    row("nanvol", Number.NaN, 3),
    row("negvol", -0.1, 3),
    row("nocomp", 0.1, null),
  ];
  const scores = new Map(riskAdjustedScores(rows).map((r) => [r.id, r.score]));
  assert.deepEqual([...scores.keys()].sort(), ["big_score_hi_vol", "hi_score_mid_vol", "tiny_vol"]);
  close(scores.get("hi_score_mid_vol")!, 5);
  close(scores.get("tiny_vol")!, 20);
  close(scores.get("tiny_vol")!, 1.0 / VOL_FLOOR_ANNUALIZED);
  close(scores.get("big_score_hi_vol")!, 4);
  assert.deepEqual(rankScores(riskAdjustedScores(rows)), ["tiny_vol", "hi_score_mid_vol", "big_score_hi_vol"]);
  // Strictly positive, increasing in composite, decreasing in vol.
  const mono = new Map(riskAdjustedScores([row("lowvol", 0.1, 1), row("hivol", 0.4, 1), row("morecomp", 0.1, 2)]).map((r) => [r.id, r.score]));
  assert.ok(mono.get("lowvol")! > mono.get("hivol")!);
  assert.ok(mono.get("morecomp")! > mono.get("lowvol")!);
  assert.ok([...mono.values()].every((v) => v > 0));
  assert.ok(isValidVol(0.001) && !isValidVol(0) && !isValidVol(null) && !isValidVol(undefined) && !isValidVol(Number.NaN));
});

test("round3SleeveWeights: ew is 1/N, invvol floors a tiny vol to 0.05 and sums to 1, N=0 is empty", () => {
  assert.deepEqual(round3SleeveWeights("lowvol_q50_comp_hyst25_ew", undefined, 4), [0.25, 0.25, 0.25, 0.25]);
  assert.deepEqual(round3SleeveWeights("risk_adj_comp_hyst25_ew", undefined, 0), []);
  assert.deepEqual(round3SleeveWeights("lowvol_q50_comp_hyst25_invvol", [], 0), []);
  const w = round3SleeveWeights("lowvol_q50_comp_hyst25_invvol", [0.001, 0.05, 0.1], 3);
  close(sum(w), 1);
  close(w[0]!, w[1]!, 1e-15); // 0.001 floored to 0.05 == 0.05
  close(w[1]! / w[2]!, 2);
  assert.ok(w.every((x) => x > 0 && x <= 1));
  assert.throws(() => round3SleeveWeights("risk_adj_comp_hyst25_invvol", undefined, 2), /ROUND3_VOLS_REQUIRED/u);
  assert.throws(() => round3SleeveWeights("risk_adj_comp_hyst25_invvol", [0.1], 2), /ROUND3_VOLS_REQUIRED/u);
});

/** 200 names: even k are low-vol (0.1), odd k are high-vol (0.3); momentum descends with k so pool rank = k/2 + 1 for even k. */
function lowHalfRows(mutate?: (k: number, mom: number, vol: number | null) => { mom: number; vol: number | null }): DevCacheCandidate[] {
  return Array.from({ length: 200 }, (_, k) => {
    const base = { mom: 2 - k * 0.01, vol: (k % 2 === 0 ? 0.1 : 0.3) as number | null };
    const next = mutate ? mutate(k, base.mom, base.vol) : base;
    return candidate(kid(k), zFeatures(next.mom, next.vol), 0.01);
  });
}

function poolRanking(rows: DevCacheCandidate[], selection: "lowvol_q50_comp" | "risk_adj_comp"): string[] {
  const composite = new Map(scoreIdea(HYST25_SOURCE_ID, rows).map((r) => [r.id, r.score]));
  const pool = rows.map((c) => ({ id: c.securityId, vol: c.features.VOLATILITY_20D, composite: composite.get(c.securityId) ?? null }));
  return rankScores(selection === "lowvol_q50_comp" ? lowVolHalfScores(pool) : riskAdjustedScores(pool));
}

test("hysteresis exit: kept while in the low-vol half and pool rank <= 60; exits on rank > 60, leaving the half, or missing vol", () => {
  const days = dates(3);
  const day0 = lowHalfRows();
  const rank0 = poolRanking(day0, "lowvol_q50_comp");
  assert.deepEqual(rank0.slice(0, 25), Array.from({ length: 25 }, (_, i) => kid(2 * i)), "pool rank r is name 2(r-1)");
  // Day 1:
  //  - k=48 (pool rank 25) drops to pool rank 60  => stays (rank <= 60)
  //  - k=46 (pool rank 24) drops to pool rank 61+ => exits (rank > 60)
  //  - k=44 turns high-vol (0.3)                  => leaves the low-vol half and exits although momentum is still top-25
  //  - k=40 loses its vol (null)                  => excluded from the pool and exits
  //  - k=197 and k=199 become low-vol (bottom momentum) so exactly 100 of 199 valid vols are 0.1 and the median stays 0.1
  const day1 = lowHalfRows((k, mom, vol) => {
    if (k === 48) return { mom: 0.75, vol };
    if (k === 46) return { mom: 0.7, vol };
    if (k === 44) return { mom, vol: 0.3 };
    if (k === 40) return { mom, vol: null };
    if (k === 197 || k === 199) return { mom, vol: 0.1 };
    return { mom, vol };
  });
  const rank1 = poolRanking(day1, "lowvol_q50_comp");
  assert.equal(rank1.indexOf(kid(48)) + 1, 60);
  assert.ok(rank1.indexOf(kid(46)) + 1 > 60);
  assert.equal(rank1.includes(kid(44)), false);
  assert.equal(rank1.includes(kid(40)), false);
  const scored = ideaListsForSessions([session(days[0]!, days[2]!, day0), session(days[1]!, days[2]!, day1)], specs());
  for (const id of ["lowvol_q50_comp_hyst25_ew", "lowvol_q50_comp_hyst25_invvol"] as const) {
    assert.deepEqual(scored[0]!.lists[id]!.ids, rank0.slice(0, 25));
    const held1 = scored[1]!.lists[id]!.ids;
    assert.ok(held1.includes(kid(48)), "rank 60 is kept");
    assert.equal(held1.includes(kid(46)), false, "rank > 60 exits");
    assert.equal(held1.includes(kid(44)), false, "left the low-vol half");
    assert.equal(held1.includes(kid(40)), false, "missing vol cannot be retained");
    assert.deepEqual(held1, applyHysteresis(rank1, new Set(rank0.slice(0, 25)), 25, 60));
    assert.ok(held1.every((name) => rank1.includes(name)));
    // Every held name has a valid vol at or below the day-1 median (0.1)
    const vols = scored[1]!.lists[id]!.vols!;
    assert.ok(vols.every((v) => v === 0.1));
  }
  assert.deepEqual(scored[1]!.lists.lowvol_q50_comp_hyst25_ew!.ids, scored[1]!.lists.lowvol_q50_comp_hyst25_invvol!.ids);
});

test("all four variants: long-only, 100% invested (sum = 1), ew = 1/N, invvol floors tiny vol, membership shared per selection", () => {
  const days = dates(3);
  const rows = (): DevCacheCandidate[] =>
    Array.from({ length: 120 }, (_, k) =>
      candidate(kid(k), zFeatures(1.5 - k * 0.01, k === 0 ? 0.001 : 0.08 + (k % 7) * 0.04), 0.01 + k / 10000),
    );
  const scored = ideaListsForSessions(days.map((d, i) => session(d, days[i + 2] ?? "2025-04-01", rows())), specs());
  for (const s of scored) {
    for (const id of ROUND3_IDEA_IDS) {
      const picks = s.lists[id]!;
      assert.ok(picks.ids.length > 0 && picks.ids.length <= 60);
      assert.equal(picks.weights!.length, picks.ids.length);
      assert.ok(picks.weights!.every((w) => Number.isFinite(w) && w >= 0));
      close(sum(picks.weights!), 1);
      assert.equal(picks.vols!.length, picks.ids.length);
      assert.ok(picks.vols!.every((v) => typeof v === "number" && v > 0));
      if (!ROUND3_USES_INVVOL[id]) assert.ok(picks.weights!.every((w) => Math.abs(w - 1 / picks.ids.length) < 1e-15));
      else {
        const floored = picks.vols!.map((v) => Math.max(v!, 0.05));
        const inv = floored.map((v) => 1 / v);
        picks.weights!.forEach((w, j) => close(w, inv[j]! / sum(inv)));
      }
    }
    assert.deepEqual(s.lists.lowvol_q50_comp_hyst25_ew!.ids, s.lists.lowvol_q50_comp_hyst25_invvol!.ids);
    assert.deepEqual(s.lists.risk_adj_comp_hyst25_ew!.ids, s.lists.risk_adj_comp_hyst25_invvol!.ids);
  }
  // tiny vol 0.001 (name 0) is selected by the risk-adjusted rule and floored to 0.05 for weights and score
  const ra = scored[0]!.lists.risk_adj_comp_hyst25_invvol!;
  const idx0 = ra.ids.indexOf(kid(0));
  assert.ok(idx0 >= 0 && ra.vols![idx0] === 0.001);
  const floorWeight = ra.weights![idx0]!;
  const other = ra.vols!.findIndex((v) => v === 0.05);
  if (other >= 0) close(floorWeight, ra.weights![other]!);
  // risk-adjusted membership independently matches the pinned formula on day 0
  const expected = poolRanking(rows(), "risk_adj_comp").slice(0, 25);
  assert.deepEqual(scored[0]!.lists.risk_adj_comp_hyst25_ew!.ids, expected);
  const lv = poolRanking(rows(), "lowvol_q50_comp").slice(0, 25);
  assert.deepEqual(scored[0]!.lists.lowvol_q50_comp_hyst25_ew!.ids, lv);
});

test("missing/zero vol names never enter either pool, even with the best composite", () => {
  const days = dates(1);
  const rows = Array.from({ length: 100 }, (_, k) => candidate(kid(k), zFeatures(2 - k * 0.01, k < 3 ? null : 0.1 + (k % 4) * 0.05)));
  rows[0] = candidate(kid(0), zFeatures(5, null)); // best momentum, no vol
  rows[1] = candidate(kid(1), zFeatures(4.9, 0)); // best momentum, zero vol
  rows[2] = candidate(kid(2), zFeatures(4.8, Number.NaN));
  rows[3] = candidate(kid(3), { ...zFeatures(4.7, 0.2), AVG_DOLLAR_VOLUME_20D: null });
  const [scored] = ideaListsForSessions([session(days[0]!, "2025-03-05", rows)], specs());
  for (const id of ROUND3_IDEA_IDS) {
    const ids = scored!.lists[id]!.ids;
    for (const bad of [kid(0), kid(1), kid(2), kid(3)]) assert.equal(ids.includes(bad), false, `${id} must not hold ${bad}`);
    assert.ok(ids.length > 0);
    close(sum(scored!.lists[id]!.weights!), 1);
  }
});

test("N = 0 leaves the sleeve uninvested at 0%; empty-candidate sessions emit no lists and do not reset hysteresis", () => {
  const days = dates(4);
  const good = lowHalfRows();
  const noVol = good.map((c) => candidate(c.securityId, { ...c.features, VOLATILITY_20D: null }, c.outcome));
  const sessions = [
    session(days[0]!, days[2]!, good),
    session(days[1]!, days[3]!, []),
    session(days[2]!, "2025-03-09", noVol),
    session(days[3]!, "2025-03-10", good),
  ];
  const scored = ideaListsForSessions(sessions, specs());
  assert.deepEqual(scored[1]!.lists, {});
  for (const id of ROUND3_IDEA_IDS) {
    assert.equal(scored[2]!.lists[id]!.ids.length, 0);
    assert.deepEqual(scored[2]!.lists[id]!.weights, []);
    const cost = simulateList(scored, { start: 2, end: 2 }, id, { slippageBpsPerSide: 10 });
    assert.equal(cost[0]!.gross, 0);
    assert.equal(cost[0]!.holdings, 0);
    assert.equal(cost[0]!.turnover, 0);
    // after N=0 the hysteresis is empty, so day 3 re-enters exactly the top 25 of the pool
    assert.equal(scored[3]!.lists[id]!.ids.length, 25);
  }
});

test("hysteresis state survives a session with no candidates (not reset)", () => {
  const days = dates(3);
  const good = lowHalfRows();
  const shifted = lowHalfRows((k, mom, vol) => (k === 48 ? { mom: 0.81, vol } : { mom, vol }));
  const withGap = ideaListsForSessions([session(days[0]!, days[2]!, good), session(days[1]!, days[2]!, []), session(days[2]!, "2025-03-09", shifted)], specs());
  const noGap = ideaListsForSessions([session(days[0]!, days[2]!, good), session(days[2]!, "2025-03-09", shifted)], specs());
  assert.deepEqual(withGap[2]!.lists.lowvol_q50_comp_hyst25_ew!.ids, noGap[1]!.lists.lowvol_q50_comp_hyst25_ew!.ids);
  assert.ok(withGap[2]!.lists.lowvol_q50_comp_hyst25_ew!.ids.includes(kid(48)));
});

test("lookahead: future features/outcomes and session D's own outcome do not change D's membership or weights", () => {
  const days = dates(14);
  const base = (i: number): DevCacheCandidate[] =>
    Array.from({ length: 150 }, (_, k) => candidate(kid(k), zFeatures(1.5 - k * 0.01 + ((i * 7 + k) % 5) * 0.003, 0.06 + ((k * 3 + i) % 11) * 0.03), 0.02 - ((k + i) % 4) * 0.01));
  const make = (tweak: (i: number, rows: DevCacheCandidate[]) => DevCacheCandidate[]) =>
    days.map((d, i) => session(d, days[i + 2] ?? `2025-04-${String(i).padStart(2, "0")}`, tweak(i, base(i))));
  const baseline = ideaListsForSessions(make((_, rows) => rows), specs());
  const decision = 6;
  const perturbed = ideaListsForSessions(
    make((i, rows) => {
      if (i === decision) return rows.map((r) => candidate(r.securityId, r.features, (r.outcome ?? 0) + 0.7)); // D's own outcome
      if (i > decision) {
        // D+1 and later: wildly different momentum, vol (including missing) and outcomes
        return rows.map((r, k) => candidate(r.securityId, zFeatures(((k * 37) % 100) / 50 - 1, k % 3 === 0 ? null : 0.9 - k / 400), -0.5));
      }
      return rows;
    }),
    specs(),
  );
  for (let i = 0; i <= decision; i += 1) {
    for (const id of ROUND3_IDEA_IDS) {
      assert.deepEqual(perturbed[i]!.lists[id]!.ids, baseline[i]!.lists[id]!.ids, `${id} ids @${i}`);
      assert.deepEqual(perturbed[i]!.lists[id]!.weights, baseline[i]!.lists[id]!.weights, `${id} weights @${i}`);
      assert.deepEqual(perturbed[i]!.lists[id]!.vols, baseline[i]!.lists[id]!.vols, `${id} vols @${i}`);
    }
  }
  // sanity: the perturbation really does change D+1
  assert.notDeepEqual(perturbed[decision + 1]!.lists.lowvol_q50_comp_hyst25_ew!.ids, baseline[decision + 1]!.lists.lowvol_q50_comp_hyst25_ew!.ids);
  // an earlier session's features DO feed hysteresis state (control): changing D-1's features can change D
  const earlier = ideaListsForSessions(make((i, rows) => (i === decision - 1 ? rows.map((r, k) => candidate(r.securityId, zFeatures(((k * 37) % 100) / 50 - 1, 0.1), r.outcome)) : rows)), specs());
  assert.notDeepEqual(earlier[decision - 1]!.lists.lowvol_q50_comp_hyst25_ew!.ids, baseline[decision - 1]!.lists.lowvol_q50_comp_hyst25_ew!.ids);
});

test("VOLATILITY_20D (and so the median) is annualized sample std of bars <= D and ignores later bars", () => {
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
  const ds = Array.from({ length: 30 }, (_, i) => `2025-06-${String(i + 1).padStart(2, "0")}`);
  const history = ds.map((d, i) => bar(d, 100 + i + (i % 3)));
  const D = ds[21]!;
  const atD = reconstructFeatures("n", D, history);
  const withFuture = reconstructFeatures("n", D, [...history, bar("2025-07-01", 10), bar("2025-07-02", 1000)]);
  assert.equal(atD.values.VOLATILITY_20D, withFuture.values.VOLATILITY_20D);
  const closes = history.filter((b) => b.sessionDate <= D).map((b) => b.close).slice(-21);
  const rets = closes.slice(1).map((c, i) => c / closes[i]! - 1);
  const mean = sum(rets) / rets.length;
  close(atD.values.VOLATILITY_20D!, Math.sqrt((rets.reduce((s, v) => s + (v - mean) ** 2, 0) / (rets.length - 1)) * 252));
  // the cross-sectional median is therefore also unchanged by bars after D
  const cross = (extra: boolean) =>
    ["a", "b", "c"].map((id, j) => row(id, reconstructFeatures(id, D, [...history.map((b) => ({ ...b, close: b.close * (1 + j * 0.01 * (b.sessionDate.length % 3)) })), ...(extra ? [bar("2025-07-01", 5)] : [])]).values.VOLATILITY_20D, 1));
  assert.equal(lowVolMedian(cross(false)), lowVolMedian(cross(true)));
});

test("full weight-change costs: invvol rebalance and hysteresis changes are charged at 10 bps on sum |dw|", () => {
  const days = dates(3);
  // Day 0 and day 1 hold the same names with different vols => invvol weights change but ew weights do not.
  const rowsFor = (volShift: number) =>
    Array.from({ length: 120 }, (_, k) => candidate(kid(k), zFeatures(1.5 - k * 0.01, 0.08 + ((k * 5) % 13) * 0.02 + (k % 2 === 0 ? volShift : 0)), 0.01));
  const scored = ideaListsForSessions([session(days[0]!, days[2]!, rowsFor(0)), session(days[1]!, "2025-03-09", rowsFor(0.01))], specs());
  for (const id of ROUND3_IDEA_IDS) {
    const a = scored[0]!.lists[id]!;
    const b = scored[1]!.lists[id]!;
    const wa = new Map(a.ids.map((n, j) => [n, a.weights![j]!]));
    const wb = new Map(b.ids.map((n, j) => [n, b.weights![j]!]));
    let expected = 0;
    for (const n of new Set([...wa.keys(), ...wb.keys()])) expected += Math.abs((wb.get(n) ?? 0) - (wa.get(n) ?? 0));
    const out = simulateList(scored, { start: 0, end: 1 }, id, { slippageBpsPerSide: 10 });
    close(out[0]!.turnover, 1);
    close(out[0]!.cost, 1 * 0.001);
    close(out[1]!.turnover, expected + 1); // weight-change turnover + close-out of the final book
    close(out[1]!.cost, (expected + 1) * 0.001);
    if (ROUND3_USES_INVVOL[id] && sameNames(a.ids, b.ids)) assert.ok(expected > 1e-6, `${id} invvol rebalance must be charged`);
    if (!ROUND3_USES_INVVOL[id] && sameNames(a.ids, b.ids)) close(expected, 0);
  }
  // Hard-coded: same two names, weights 2/3,1/3 -> 1/3,2/3 costs |1/3|+|1/3| of rebalance turnover.
  const ids = ["a", "b"];
  const s = (date: string, weights: number[], returns: Array<number | null> = [0.01, 0.01]): HarnessSession => ({
    sessionDate: date,
    universeSize: 2,
    universeMean: 0,
    lists: { L: { ids, returns, weights } },
  });
  const inv = simulateList([s("d0", [2 / 3, 1 / 3]), s("d1", [1 / 3, 2 / 3])], { start: 0, end: 1 }, "L", { slippageBpsPerSide: 10 });
  close(inv[1]!.turnover, 2 / 3 + 1);
  close(inv[1]!.cost, (2 / 3 + 1) * 0.001);
});

function sameNames(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x) => b.includes(x));
}

test("missing outcome: decided weights are not renormalized, the name contributes 0, exposure stays 1.0 and turnover counts it", () => {
  const days = dates(1);
  const rows = Array.from({ length: 100 }, (_, k) => candidate(kid(k), zFeatures(2 - k * 0.01, 0.1 + (k % 5) * 0.03), k % 10 === 0 ? null : 0.02));
  const scored = ideaListsForSessions([session(days[0]!, "2025-03-05", rows)], specs());
  for (const id of ROUND3_IDEA_IDS) {
    const picks = scored[0]!.lists[id]!;
    const missingIdx = picks.returns.map((r, j) => (r === null ? j : -1)).filter((j) => j >= 0);
    assert.ok(missingIdx.length > 0, `${id} should hold at least one missing-outcome name`);
    close(sum(picks.weights!), 1);
    const out = simulateList(scored, { start: 0, end: 0 }, id, { slippageBpsPerSide: 10 });
    const expectedGross = picks.weights!.reduce((s, w, j) => s + (picks.returns[j] === null ? 0 : w * (picks.returns[j] as number)), 0);
    close(out[0]!.gross, expectedGross);
    assert.ok(out[0]!.gross < 0.02 - 1e-12, "uninvested/missing weight earns 0%, survivors are not scaled up");
    assert.equal(out[0]!.holdings, picks.ids.length);
    close(out[0]!.turnover, 1 /* buy */ + 1 /* close-out at range end */);
  }
});

test("applyRound3Weights refuses a non-fully-invested list shape and requires vols for invvol", () => {
  const bad: HarnessSession = {
    sessionDate: "d",
    universeSize: 1,
    universeMean: 0,
    lists: { risk_adj_comp_hyst25_invvol: { ids: ["a", "b"], returns: [0.1, 0.1] } },
  };
  assert.throws(() => applyRound3Weights(bad), /ROUND3_VOLS_REQUIRED/u);
  const ok: HarnessSession = {
    sessionDate: "d",
    universeSize: 1,
    universeMean: 0,
    lists: { risk_adj_comp_hyst25_invvol: { ids: ["a", "b"], returns: [0.1, 0.1], vols: [0.1, 0] } },
  };
  applyRound3Weights(ok);
  close(sum(ok.lists.risk_adj_comp_hyst25_invvol!.weights!), 1);
});

test("streaming Round 3 scoring matches batch ideaListsForSessions (hysteresis, weights, missing vol, empty session)", async () => {
  const root = mkdtempSync(join(tmpdir(), "round3-stream-"));
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    const cachePath = join(root, "features.jsonl");
    const manifest = computeDevDataManifest(root, "2025-04-01", "2025-08-01");
    const ds = ["2025-06-02", "2025-06-03", "2025-06-04", "2025-06-05", "2025-06-06"];
    const exits = ["2025-06-04", "2025-06-05", "2025-06-06", "2025-06-09", "2025-06-10"];
    const names = (shift: number, vols: Array<number | null>): DevCacheCandidate[] =>
      Array.from({ length: 80 }, (_, k) => candidate(kid(k), zFeatures(2 - k * 0.02 + shift * ((k * 7) % 5) * 0.01, vols[k % vols.length] ?? null), k % 9 === 0 ? null : 0.01 + (k % 3) / 100));
    const day = (i: number, rows: DevCacheCandidate[], empty = false): Record<string, unknown> => ({
      kind: "session",
      sessionDate: ds[i],
      entryDate: ds[Math.min(i + 1, ds.length - 1)],
      exitDate: exits[i],
      universeSize: rows.length,
      universeMean: 0,
      spy: 0,
      candidates: empty ? [] : rows,
    });
    const sessions = [
      day(0, names(0, [0.1, 0.2, 0.3, 0.15])),
      day(1, names(1, [0.12, 0.25, null, 0.15])),
      day(2, names(0, [0.1]), true),
      day(3, names(2, [0.1, 0, 0.3, 0.001])),
      day(4, names(3, [null, null])),
    ];
    const ideas = [{ id: HYST25_SOURCE_ID, topN: 25, rebalanceRule: HYST25_REBALANCE_RULE }, ...specs()];
    const meta = { kind: "dev-cache-meta", version: 3, from: "2025-04-01", heldOutStart: "2025-08-01", sessionCount: sessions.length, manifest };
    writeFileSync(cachePath, `${JSON.stringify(meta)}\n${sessions.map((s) => JSON.stringify(s)).join("\n")}\n`);
    const { readDevFeatureCache } = await import("./research-dev-cache");
    const batchLoaded = await readDevFeatureCache(cachePath, "2025-08-01", manifest);
    const batch = ideaListsForSessions(batchLoaded.sessions, ideas);
    const streamed = await ideaListsFromDevFeatureCache(cachePath, "2025-08-01", manifest, ideas);
    assert.equal(JSON.stringify(streamed.sessions), JSON.stringify(batch));
    assert.deepEqual(streamed.sessions[2]!.lists, {});
    for (const id of ROUND3_IDEA_IDS) {
      for (const i of [0, 1, 3]) assert.ok(streamed.sessions[i]!.lists[id]!.ids.length > 0);
      close(sum(streamed.sessions[3]!.lists[id]!.weights!), 1);
      assert.equal(streamed.sessions[4]!.lists[id]!.ids.length, 0, "all vols missing => empty pool => uninvested");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const sha = (rel: string): string => createHash("sha256").update(readFileSync(new URL(`../${rel}`, import.meta.url))).digest("hex");

function writeTestLedger(ledgerDir: string, opts: { round3?: boolean; tweak3?: (entry: Record<string, unknown>) => void } = {}): void {
  mkdirSync(ledgerDir, { recursive: true });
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
    holmFamilySize: 32,
    heldOutWindow: { from: "2026-08-27", to: "2026-11-20" },
  });
  if (opts.round3 === false) return;
  const entry: Record<string, unknown> = {
    type: "PREREGISTER",
    version: "research-preregistration-round3",
    configPath: "config/research-preregistration-round3.json",
    configSha256: sha("config/research-preregistration-round3.json"),
    docPath: "docs/RESEARCH_PREREGISTRATION_ROUND3.md",
    docSha256: sha("docs/RESEARCH_PREREGISTRATION_ROUND3.md"),
    baselineVariantsCount: 32,
    candidateIds: [...ROUND3_IDEA_IDS],
    candidateCount: 4,
    holmFamilySize: 36,
    heldOutWindow: { from: "2026-08-27", to: "2026-11-20" },
  };
  opts.tweak3?.(entry);
  log.append(entry);
}

test("verifyCommittedPreregistration resolves Round 3 and fails closed on holmFamilySize 36 -> 32, wrong baseline, wrong IDs, tampered sha", () => {
  const dir = mkdtempSync(join(tmpdir(), "r3-prereg-"));
  try {
    writeTestLedger(join(dir, "ok"));
    const ok = verifyCommittedPreregistration(join(dir, "ok"), { round: 3 });
    assert.equal(ok.round, 3);
    assert.equal(ok.holmFamilySize, 36);
    assert.equal(ok.baselineVariantsCount, 32);
    assert.equal(ok.candidateCount, 4);
    // earlier rounds still resolve against a ledger that also carries Round 3
    assert.equal(verifyCommittedPreregistration(join(dir, "ok"), { round: 2 }).holmFamilySize, 32);
    assert.equal(verifyCommittedPreregistration(join(dir, "ok"), { round: 1 }).holmFamilySize, 28);

    writeTestLedger(join(dir, "tamper"), { tweak3: (e) => { e.holmFamilySize = 32; } });
    assert.throws(() => verifyCommittedPreregistration(join(dir, "tamper"), { round: 3 }), new RegExp(`${PREREGISTER_UNVERIFIED}:holm-family-size:32`));

    writeTestLedger(join(dir, "baseline"), { tweak3: (e) => { e.baselineVariantsCount = 28; } });
    assert.throws(() => verifyCommittedPreregistration(join(dir, "baseline"), { round: 3 }), new RegExp(`${PREREGISTER_UNVERIFIED}:baseline-variants:28`));

    writeTestLedger(join(dir, "ids"), { tweak3: (e) => { e.candidateIds = [...ROUND3_IDEA_IDS].reverse(); } });
    assert.throws(() => verifyCommittedPreregistration(join(dir, "ids"), { round: 3 }), new RegExp(`${PREREGISTER_UNVERIFIED}:candidate-ids`));

    writeTestLedger(join(dir, "sha"), { tweak3: (e) => { e.docSha256 = "ab".repeat(32); } });
    assert.throws(() => verifyCommittedPreregistration(join(dir, "sha"), { round: 3 }), new RegExp(`${PREREGISTER_UNVERIFIED}:doc-sha256`));

    writeTestLedger(join(dir, "none"), { round3: false });
    assert.throws(() => verifyCommittedPreregistration(join(dir, "none"), { round: 3 }), new RegExp(`${PREREGISTER_UNVERIFIED}:baseline-variants:28`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("committed ledger resolves Round 3 PREREGISTER seq 7 with matching config/doc hashes, m=36", () => {
  const verified = verifyCommittedPreregistration(RESEARCH_LEDGER_DIR, { round: 3 });
  assert.equal(verified.holmFamilySize, 36);
  assert.equal(verified.baselineVariantsCount, 32);
  assert.equal(verified.candidateCount, 4);
  assert.equal(verified.preregistrationHead, "00a09477c9f5b03b1739ff60edd7e7f580e6bdbba1b9ddf0d223d537c5812b5b");
  const lines = new AppendOnlyLog<Record<string, unknown>>(join(RESEARCH_LEDGER_DIR, "preregistration.jsonl")).read();
  const last = lines.at(-1)!;
  assert.equal(last.entry.type, "IDEAS_PROVENANCE");
  assert.equal(last.seq, 8);
  const prereg = lines.find((line) => line.entry.type === "PREREGISTER" && line.entry.version === "research-preregistration-round3");
  assert.ok(prereg);
  assert.equal(prereg.seq, 7);
  assert.equal(prereg.prev, "7650e3d551c6f954a671c8c0ff6d6e5acbb04b56bec2abac945a44cfdd6ceff3");
  assert.equal(prereg.hash, verified.preregistrationHead);
  const entry = prereg.entry;
  assert.equal(entry.version, "research-preregistration-round3");
  assert.equal(entry.configSha256, sha("config/research-preregistration-round3.json"));
  assert.equal(entry.docSha256, sha("docs/RESEARCH_PREREGISTRATION_ROUND3.md"));
  assert.deepEqual(entry.candidateIds, [...ROUND3_IDEA_IDS]);
  assert.equal(entry.holmFamilySize, 36);
});

test("CLI: --round 3 / --suite round3 parse, mismatches refuse, report accepts m=36 only for 28/32/36, --bps < 10 refused", async () => {
  assert.equal(parseIdeasRound(["ideas", "--round", "3"]), 3);
  assert.equal(parseIdeasRound(["ideas", "--suite", "round3"]), 3);
  assert.equal(parseIdeasRound(["ideas", "--suite", "3", "--round", "3"]), 3);
  assert.equal(parseIdeasRound(["ideas", "--round", "2"]), 2);
  assert.equal(parseIdeasRound(["ideas", "--round", "1"]), 1);
  assert.equal(parseIdeasRound(["ideas"]), 1);
  assert.throws(() => parseIdeasRound(["ideas", "--round", "3", "--suite", "round2"]), /IDEAS_ROUND_MISMATCH/u);
  assert.throws(() => parseIdeasRound(["ideas", "--round", "4"]), /INVALID_IDEAS_ROUND/u);
  const rep = (familySize: number) => ({ heldOutEvaluated: false, heldOut: { from: "2026-08-27", to: "2026-11-20" }, developmentTo: "2026-08-26", familySize, holmFamilySize: familySize, devCacheVersion: 3, results: [] });
  for (const ok of [28, 32, 36]) assert.doesNotThrow(() => assertIdeasReport(rep(ok)));
  for (const bad of [35, 37, 40]) assert.throws(() => assertIdeasReport(rep(bad)), /IDEAS_FAMILY_SIZE/u);
  const root = mkdtempSync(join(tmpdir(), "r3-bps-"));
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    writeTestLedger(join(root, "ledger"));
    const args = (bps: string) => ["ideas", "--round", "3", "--data", root, "--out", join(root, "out"), "--from", "2025-04-01", "--heldout-from", "2025-08-01", "--heldout-to", "2025-08-29", "--bps", bps];
    await assert.rejects(ideasMain(args("9.99"), { ledgerDir: join(root, "ledger"), scannerLabel: "t" }), /COST|bps|FLOOR/iu);
    await assert.rejects(ideasMain(args("5"), { ledgerDir: join(root, "ledger"), scannerLabel: "t" }), /COST|bps|FLOOR/iu);
    assert.equal(existsSync(join(root, "ledger", "variants.jsonl")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ideas CLI --round 3 evaluates the 4 low-vol variants at Holm m=36, holdout sealed, aggregate-only", async () => {
  const root = mkdtempSync(join(tmpdir(), "ideas-cli-r3-"));
  const ledgerDir = join(root, "ledger");
  const out = join(root, "out");
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    writeTestLedger(ledgerDir);
    await ideasMain(
      ["ideas", "--round", "3", "--data", root, "--out", out, "--from", "2025-04-01", "--heldout-from", "2025-08-01", "--heldout-to", "2025-08-29", "--train", "20", "--test", "20", "--embargo", "1", "--min-bars", "1"],
      { ledgerDir, scannerLabel: "test-scanner" },
    );
    const report = JSON.parse(readFileSync(join(out, "ideas.json"), "utf8")) as {
      heldOutEvaluated: boolean;
      developmentTo: string;
      familySize: number;
      holmFamilySize: number;
      devCacheVersion: number;
      results: Array<{ record: { name: string }; familySize: number }>;
    };
    assert.equal(report.heldOutEvaluated, false);
    assert.ok(report.developmentTo < "2025-08-01");
    const specs = loadRound3IdeaSpecs();
    assert.ok(specs.length > 0, "Round 3 strategy list must be non-empty");
    assert.equal(specs.length, 4);
    assert.deepEqual(specs.map((s) => s.id), [...ROUND3_IDEA_IDS]);
    assert.ok(Array.isArray(report.results) && report.results.length > 0, "Round 3 results list must be non-empty");
    assert.equal(report.results.length, 4);
    assert.equal(report.familySize, 36);
    assert.equal(report.holmFamilySize, 36);
    assert.equal(report.devCacheVersion, 3);
    assert.deepEqual(report.results.map((r) => r.record.name), [...ROUND3_IDEA_IDS]);
    assert.ok(report.results.every((r) => r.familySize === 36));
    assert.doesNotMatch(JSON.stringify(report), /\b(securityId|currentSymbol|ticker|figi|cusip|isin)\b/iu);
    assert.doesNotThrow(() => assertIdeasReport(report));
    const variants = readFileSync(join(ledgerDir, "variants.jsonl"), "utf8").trimEnd().split("\n");
    const heldout = readFileSync(join(ledgerDir, "heldout.jsonl"), "utf8").trimEnd().split("\n");
    assert.equal(variants.length, 4);
    assert.equal(heldout.length, 4);
    assert.ok(heldout.every((line) => line.includes('"type":"REGISTER"') && !/EVALUAT|UNSEAL/u.test(line)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ideas CLI --round 3 refuses a ledger that only has the m=32 PREREGISTER", async () => {
  const root = mkdtempSync(join(tmpdir(), "ideas-cli-r3-miss-"));
  const ledgerDir = join(root, "ledger");
  const out = join(root, "out");
  try {
    writeSyntheticStore(root, { from: "2025-01-01", to: "2025-08-29" });
    writeTestLedger(ledgerDir, { round3: false });
    await assert.rejects(
      ideasMain(["ideas", "--suite", "round3", "--data", root, "--out", out, "--from", "2025-04-01", "--heldout-from", "2025-08-01", "--heldout-to", "2025-08-29"], { ledgerDir, scannerLabel: "t" }),
      new RegExp(`${PREREGISTER_UNVERIFIED}:baseline-variants:28`),
    );
    assert.equal(existsSync(join(out, "ideas.json")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

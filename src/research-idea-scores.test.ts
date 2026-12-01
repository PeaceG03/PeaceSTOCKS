import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { DevCacheCandidate, DevCacheExtraFeatures, DevCacheSession } from "./research-dev-cache";
import {
  applyHysteresis,
  crossSectionalZ,
  featureValue,
  ideaListsForSessions,
  parseHysteresis,
  PREREGISTERED_IDEA_IDS,
  quantile,
  rankScores,
  scoreIdea,
  ZSCORE_BASELINE_WEIGHTS,
} from "./research-idea-scores";
import { loadPreregisteredIdeaSpecs } from "./research-ideas-cli";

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

function candidate(id: string, features: Record<string, number | null>, extra: Partial<DevCacheExtraFeatures> = {}, improvement: number | null = null, outcome: number | null = 0.01): DevCacheCandidate {
  return { securityId: id, features, improvement, extra: { ...emptyExtra, ...extra }, outcome };
}

test("quantile interpolates and crossSectionalZ winsorizes then standardizes", () => {
  assert.equal(quantile([1, 2, 3, 4], 0), 1);
  assert.equal(quantile([1, 2, 3, 4], 1), 4);
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  const z = crossSectionalZ([
    { id: "a", value: 0 },
    { id: "b", value: 1 },
    { id: "c", value: 2 },
    { id: "d", value: 100 },
  ], 0.25);
  // 25%/75% winsorize of [0,1,2,100] clips 0 and 100 toward the inner quartiles, so d is not a raw 100-z.
  assert.ok((z.get("d") ?? 0) < 2.5, `winsorized z for outlier ${z.get("d")}`);
  assert.ok((z.get("d") ?? 0) > (z.get("c") ?? 0));
  const flat = crossSectionalZ([{ id: "a", value: 5 }, { id: "b", value: 5 }]);
  assert.equal(flat.get("a"), 0);
  assert.equal(flat.get("b"), 0);
});

test("z-score baseline prefers high momentum/trend/liquidity and low volatility; missing inputs drop the name", () => {
  const names = [
    candidate("hot", { MOMENTUM_60D: 0.4, RETURN_20D: 0.2, RELATIVE_STRENGTH_MARKET_20D: 0.15, VOLATILITY_20D: 0.1, AVG_DOLLAR_VOLUME_20D: 9e6 }),
    candidate("cold", { MOMENTUM_60D: -0.2, RETURN_20D: -0.1, RELATIVE_STRENGTH_MARKET_20D: -0.1, VOLATILITY_20D: 0.8, AVG_DOLLAR_VOLUME_20D: 1e6 }),
    candidate("mid", { MOMENTUM_60D: 0.05, RETURN_20D: 0.02, RELATIVE_STRENGTH_MARKET_20D: 0, VOLATILITY_20D: 0.3, AVG_DOLLAR_VOLUME_20D: 3e6 }),
    candidate("missing", { MOMENTUM_60D: 0.5, RETURN_20D: null, RELATIVE_STRENGTH_MARKET_20D: 0.2, VOLATILITY_20D: 0.2, AVG_DOLLAR_VOLUME_20D: 5e6 }),
  ];
  const ranked = rankScores(scoreIdea("zscore_baseline_top15", names));
  assert.deepEqual(ranked, ["hot", "mid", "cold"]);
  assert.equal(ranked.includes("missing"), false);
  const weights = Object.values(ZSCORE_BASELINE_WEIGHTS);
  assert.ok(Math.abs(weights.reduce((s, w) => s + w, 0) - 1) < 1e-12);
});

test("short-term 1d reversal keeps only the top half of dollar volume and ranks the most negative return first", () => {
  const names = [
    candidate("cheap_down", { AVG_DOLLAR_VOLUME_20D: 1e6 }, { return1d: -0.08 }),
    candidate("liquid_down", { AVG_DOLLAR_VOLUME_20D: 9e6 }, { return1d: -0.03 }),
    candidate("liquid_up", { AVG_DOLLAR_VOLUME_20D: 8e6 }, { return1d: 0.04 }),
    candidate("liquid_flat", { AVG_DOLLAR_VOLUME_20D: 8e6 }, { return1d: 0 }),
  ];
  const ranked = rankScores(scoreIdea("short_term_rev_1d_top20", names));
  assert.equal(ranked.includes("cheap_down"), false);
  assert.equal(ranked[0], "liquid_down");
  assert.ok(ranked.indexOf("liquid_down") < ranked.indexOf("liquid_flat"));
  assert.ok(ranked.indexOf("liquid_flat") < ranked.indexOf("liquid_up"));
});

test("5d reversal, skip-week momentum, fade, pullback filter, and vol-scaled improvement have pinned ranking", () => {
  const names = [
    candidate("a", { RETURN_5D: 0.1, VOLATILITY_20D: 0.2, MOMENTUM_60D: 0.3, DRAWDOWN_60D: 0 }, { intradayReturn1d: 0.05, volumeRatio5v20: 2 }, 0.08),
    candidate("b", { RETURN_5D: -0.1, VOLATILITY_20D: 0.2, MOMENTUM_60D: -0.05, DRAWDOWN_60D: -0.3 }, { intradayReturn1d: -0.05, volumeRatio5v20: 0.5 }, -0.02),
    candidate("c", { RETURN_5D: 0, VOLATILITY_20D: 0, MOMENTUM_60D: 0.4, DRAWDOWN_60D: -0.05 }, { intradayReturn1d: 0, volumeRatio5v20: 1 }, 0.01),
  ];
  assert.equal(rankScores(scoreIdea("short_term_rev_5d_top20", names))[0], "b");
  const skip = rankScores(scoreIdea("mom60_skip5_top20", names));
  assert.equal(skip[0], "c", "highest 60d momentum with a flat 5d return ranks first");
  assert.deepEqual(new Set(skip), new Set(["a", "b", "c"]));
  assert.equal(rankScores(scoreIdea("pullback_in_uptrend_top20", names)).includes("b"), false, "negative momentum is filtered");
  assert.ok(rankScores(scoreIdea("pullback_in_uptrend_top20", names)).includes("a"));
  const volScaled = rankScores(scoreIdea("vol_scaled_mom60_top20", names));
  assert.equal(volScaled.includes("c"), false, "zero volatility drops the ratio");
  assert.equal(rankScores(scoreIdea("fastest_improving_damped_top20", names))[0], "a");
  const fade = rankScores(scoreIdea("intraday_fade_top20", names));
  assert.ok(fade.includes("b"), "negative intraday move is a fade candidate");
});

test("hysteresis enters at rank <= enter, holds through the buffer, and exits when rank > exit", () => {
  assert.deepEqual(parseHysteresis("rank_hysteresis_enter_15_exit_45"), { enter: 15, exit: 45 });
  assert.equal(parseHysteresis("daily_equal_weight"), undefined);
  assert.throws(() => parseHysteresis("rank_hysteresis_enter_20_exit_10"), /INVALID_HYSTERESIS/u);

  const ranked = Array.from({ length: 50 }, (_, i) => `n${String(i + 1).padStart(2, "0")}`);
  const entered = applyHysteresis(ranked, new Set(), 15, 45);
  assert.deepEqual(entered, ranked.slice(0, 15));
  // n99 enters at rank 1; n01-n14 stay in the top 15; n15 moves to rank 16 (inside the exit buffer).
  const shifted = ["n99", ...ranked.slice(0, 14), "n15", ...ranked.slice(15, 49)];
  assert.equal(shifted.indexOf("n15") + 1, 16);
  const held = applyHysteresis(shifted, new Set(entered), 15, 45);
  assert.ok(held.includes("n15"));
  assert.ok(held.includes("n99"));
  assert.ok(held.includes("n01"));
  const droppedRank = [...ranked.filter((id) => id !== "n10"), "n10"]; // n10 last, rank 50
  const after = applyHysteresis(droppedRank, new Set(entered), 15, 45);
  assert.equal(after.includes("n10"), false);
  assert.ok(after.includes("n15"));
});

test("ideaListsForSessions applies daily top-N and carries hysteresis across sessions without looking ahead", () => {
  const mk = (date: string, rows: DevCacheCandidate[]): DevCacheSession => ({
    sessionDate: date,
    entryDate: date,
    exitDate: date,
    universeSize: rows.length,
    universeMean: 0,
    spy: 0,
    candidates: rows,
  });
  const day = (date: string, momentum: Record<string, number>): DevCacheSession =>
    mk(
      date,
      Object.entries(momentum).map(([id, mom]) =>
        candidate(id, {
          MOMENTUM_60D: mom,
          RETURN_20D: mom,
          RELATIVE_STRENGTH_MARKET_20D: mom,
          VOLATILITY_20D: 0.2,
          AVG_DOLLAR_VOLUME_20D: 5e6,
        }, {}, null, id === "keep" ? 0.02 : 0.01),
      ),
    );
  const sessions = ideaListsForSessions(
    [
      day("2025-03-03", { keep: 1, a: 0.8, b: 0.7, c: 0.1 }),
      day("2025-03-04", { a: 1, b: 0.9, keep: 0.3, c: 0.1 }),
    ],
    [
      { id: "zscore_baseline_top15", topN: 2, rebalanceRule: "daily_equal_weight" },
      { id: "hysteresis_hold_top15", topN: 15, rebalanceRule: "rank_hysteresis_enter_2_exit_3" },
    ],
  );
  assert.deepEqual(sessions[0]!.lists.zscore_baseline_top15!.ids, ["keep", "a"]);
  assert.deepEqual(sessions[1]!.lists.zscore_baseline_top15!.ids, ["a", "b"]);
  assert.ok(sessions[1]!.lists.hysteresis_hold_top15!.ids.includes("keep"), "keep stays while rank <= exit");
  assert.equal(sessions[0]!.lists.zscore_baseline_top15!.returns[0], 0.02);
});

test("every pre-registered idea id has a scorer and matches the frozen v1 config", () => {
  const specs = loadPreregisteredIdeaSpecs();
  assert.equal(specs.length, 13);
  assert.deepEqual(specs.map((s) => s.id), [...PREREGISTERED_IDEA_IDS]);
  const cfg = JSON.parse(readFileSync(new URL("../config/research-preregistration-v1.json", import.meta.url), "utf8")) as { candidates: Array<{ id: string }> };
  assert.deepEqual(cfg.candidates.map((c) => c.id), [...PREREGISTERED_IDEA_IDS]);
  const sample = [
    candidate("x", { MOMENTUM_60D: 0.2, RETURN_20D: 0.1, RELATIVE_STRENGTH_MARKET_20D: 0.05, VOLATILITY_20D: 0.2, AVG_DOLLAR_VOLUME_20D: 6e6, RETURN_5D: -0.02, DRAWDOWN_60D: -0.05 }, { return1d: -0.01, intradayReturn1d: -0.01, volumeRatio5v20: 1.2, upDays20d: 0.6 }, 0.03),
    candidate("y", { MOMENTUM_60D: 0.05, RETURN_20D: 0, RELATIVE_STRENGTH_MARKET_20D: 0, VOLATILITY_20D: 0.3, AVG_DOLLAR_VOLUME_20D: 4e6, RETURN_5D: 0.02, DRAWDOWN_60D: -0.1 }, { return1d: 0.02, intradayReturn1d: 0.02, volumeRatio5v20: 0.8, upDays20d: 0.4 }, 0),
  ];
  for (const id of PREREGISTERED_IDEA_IDS) {
    const scores = scoreIdea(id, sample);
    assert.ok(scores.length >= 1, id);
    assert.ok(scores.every((row) => Number.isFinite(row.score)), id);
  }
  assert.throws(() => scoreIdea("not_a_real_idea", sample), /UNKNOWN_PREREGISTERED_IDEA/u);
  assert.equal(featureValue(sample[0]!, "return1d"), -0.01);
  assert.equal(featureValue(sample[0]!, "improvement"), 0.03);
});

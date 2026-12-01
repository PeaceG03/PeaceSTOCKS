/**
 * Round 3 low-volatility stock-selection family (2 x 2).
 *
 * Strictly long-only, 100% invested (when any name is eligible), no cash scaling, no vol-target, no
 * leverage, no regime / down-market tilt. Every input is the session-D point-in-time value from the
 * development cache (`VOLATILITY_20D` and the `hysteresis_hold_top25` composite blend, both computed only
 * from bars with `sessionDate <= D`). Nothing from D+1 / D+2 is read when choosing or weighting D.
 *
 * "compositeScore" is the existing `hysteresis_hold_top25` score from `scoreIdea` in
 * `research-idea-scores.ts`: a weighted blend (weights sum to 1.0) of winsorized (1% / 99%) cross-sectional
 * z-scores (MOMENTUM_60D 0.25, RETURN_20D 0.20, RELATIVE_STRENGTH_MARKET_20D 0.20, VOLATILITY_20D inverted
 * 0.20, AVG_DOLLAR_VOLUME_20D 0.15). It is SIGNED and unbounded (about zero-mean, roughly -3..+3), NOT 0..100.
 * Higher is better. Names missing any of the five inputs have no composite.
 *
 * Pinned rules:
 * - Valid vol: `VOLATILITY_20D` is a finite number `> 0` (annualized, ddof=1, `sqrt(252)`). null / undefined /
 *   NaN / +-Infinity / `<= 0` is INVALID and such a name is excluded from both selection pools, so missing
 *   vol can never masquerade as low vol. (Round 2's "floor then keep" rule applies only to weights.)
 * - Median (`lowVolMedian`): over ALL session-D candidates with valid vol (with or without a composite).
 *   Sort ascending; odd N: element at 0-based index (N-1)/2; even N: (v[N/2-1] + v[N/2]) / 2. N = 0: no
 *   median, so the low-vol pool is empty.
 * - `lowvol_q50_comp_*` pool: valid vol, finite composite, and `vol <= median` (ties at the median are in).
 *   Ranked by composite descending, ties by `securityId.localeCompare` (same as `rankScores`).
 * - `risk_adj_comp_*` pool: valid vol, finite composite, and `composite > 0`. Score is
 *   `composite / max(vol, VOL_FLOOR_ANNUALIZED)`, so it is strictly positive, increasing in composite and
 *   decreasing in vol. A non-positive composite is excluded because dividing a negative score by a smaller
 *   vol would make it more negative (it would reward higher vol), which breaks the intent of the ratio.
 * - Hysteresis (`rank_hysteresis_enter_25_exit_60`) is applied on the 1-based rank within that day's pool:
 *   a name enters at rank <= 25 and a previously held name stays while it is still in the pool AND its rank
 *   <= 60. A held name that is absent from the pool at D (left the low-vol half, composite or vol now invalid,
 *   no longer positive composite for risk-adjusted) or has rank > 60 exits cleanly at D. Held state is
 *   per selection pool and is not reset by a session with no candidates.
 * - Weights: equal `1 / N`, or inverse-20d-vol `(1 / max(vol, 0.05)) / sum`, over the held names; they sum to
 *   1.0 when N > 0. N = 0 leaves the sleeve uninvested at 0%. A held name with a missing outcome keeps its
 *   decided weight, contributes 0, and survivors are NOT renormalized. Costs use the full weight-change
 *   turnover `sum_i |w_{i,t} - w_{i,t-1}|` at >= 10 bps/side (`simulateList`).
 */
import { equalSleeveWeights, invvolSleeveWeights, assertBoundedLongOnly, VOL_FLOOR_ANNUALIZED } from "./research-round2";
import type { HarnessSession } from "./research-costs";

export const ROUND3_IDEA_IDS = [
  "lowvol_q50_comp_hyst25_ew",
  "lowvol_q50_comp_hyst25_invvol",
  "risk_adj_comp_hyst25_ew",
  "risk_adj_comp_hyst25_invvol",
] as const;

export type Round3IdeaId = (typeof ROUND3_IDEA_IDS)[number];

export type Round3Selection = "lowvol_q50_comp" | "risk_adj_comp";

/** Held-state / pool key shared by the ew and invvol variants of the same selection. */
export const ROUND3_SELECTION_BY_ID: Record<Round3IdeaId, Round3Selection> = {
  lowvol_q50_comp_hyst25_ew: "lowvol_q50_comp",
  lowvol_q50_comp_hyst25_invvol: "lowvol_q50_comp",
  risk_adj_comp_hyst25_ew: "risk_adj_comp",
  risk_adj_comp_hyst25_invvol: "risk_adj_comp",
};

export const ROUND3_USES_INVVOL: Record<Round3IdeaId, boolean> = {
  lowvol_q50_comp_hyst25_ew: false,
  lowvol_q50_comp_hyst25_invvol: true,
  risk_adj_comp_hyst25_ew: false,
  risk_adj_comp_hyst25_invvol: true,
};

/** Keys used in the shared `held` map (distinct from every idea ID). */
export const ROUND3_HELD_KEY: Record<Round3Selection, string> = {
  lowvol_q50_comp: "round3_pool_lowvol_q50_comp",
  risk_adj_comp: "round3_pool_risk_adj_comp",
};

export const ROUND3_LOWVOL_QUANTILE = 0.5;

export const isRound3IdeaId = (id: string): id is Round3IdeaId => (ROUND3_IDEA_IDS as readonly string[]).includes(id);

export interface Round3Row {
  id: string;
  /** `VOLATILITY_20D` at session D (annualized), or missing. */
  vol: number | null | undefined;
  /** `hysteresis_hold_top25` composite at session D, or missing. */
  composite: number | null | undefined;
}

export const isValidVol = (vol: number | null | undefined): vol is number =>
  typeof vol === "number" && Number.isFinite(vol) && vol > 0;

const isFiniteScore = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * Cross-sectional median of valid session-D vols (rows without a valid vol are ignored; a row without a
 * composite still counts). Odd N: middle element. Even N: mean of the two middle elements. N = 0: null.
 */
export function lowVolMedian(rows: readonly Round3Row[]): number | null {
  const vols = rows.filter((row) => isValidVol(row.vol)).map((row) => row.vol as number).sort((a, b) => a - b);
  const n = vols.length;
  if (n === 0) return null;
  if (n % 2 === 1) return vols[(n - 1) / 2]!;
  return (vols[n / 2 - 1]! + vols[n / 2]!) / 2;
}

/** Low-vol-half pool: valid vol, finite composite, vol <= median. Score is the composite. */
export function lowVolHalfScores(rows: readonly Round3Row[]): Array<{ id: string; score: number }> {
  const median = lowVolMedian(rows);
  if (median === null) return [];
  const out: Array<{ id: string; score: number }> = [];
  for (const row of rows) {
    if (!isValidVol(row.vol) || !isFiniteScore(row.composite)) continue;
    if (row.vol <= median) out.push({ id: row.id, score: row.composite });
  }
  return out;
}

/** Risk-adjusted pool: valid vol, finite composite > 0. Score is composite / max(vol, 0.05). */
export function riskAdjustedScores(rows: readonly Round3Row[]): Array<{ id: string; score: number }> {
  const out: Array<{ id: string; score: number }> = [];
  for (const row of rows) {
    if (!isValidVol(row.vol) || !isFiniteScore(row.composite) || !(row.composite > 0)) continue;
    const score = row.composite / Math.max(row.vol, VOL_FLOOR_ANNUALIZED);
    if (Number.isFinite(score)) out.push({ id: row.id, score });
  }
  return out;
}

export function round3PoolScores(selection: Round3Selection, rows: readonly Round3Row[]): Array<{ id: string; score: number }> {
  return selection === "lowvol_q50_comp" ? lowVolHalfScores(rows) : riskAdjustedScores(rows);
}

/** Sleeve weights for a held list: sums to 1.0 when any name is held, else empty. Long-only, no cash. */
export function round3SleeveWeights(id: Round3IdeaId, vols: readonly (number | null | undefined)[] | undefined, n: number): number[] {
  if (ROUND3_USES_INVVOL[id]) {
    if (vols === undefined || vols.length !== n) throw new Error(`ROUND3_VOLS_REQUIRED:${id}`);
    return invvolSleeveWeights(vols);
  }
  return equalSleeveWeights(n);
}

/** Attach decided Round 3 weights. Weights are known at D; outcomes are never consulted. */
export function applyRound3Weights(session: HarnessSession): void {
  for (const id of ROUND3_IDEA_IDS) {
    const picks = session.lists[id];
    if (!picks) continue;
    const weights = round3SleeveWeights(id, picks.vols, picks.ids.length);
    if (weights.length !== picks.ids.length) throw new Error(`ROUND3_SLEEVE_LENGTH:${id}`);
    assertBoundedLongOnly(weights);
    if (weights.length > 0) {
      const sum = weights.reduce((s, w) => s + w, 0);
      if (Math.abs(sum - 1) > 1e-12) throw new Error(`ROUND3_NOT_FULLY_INVESTED:${id}`);
    }
    picks.weights = weights;
  }
}

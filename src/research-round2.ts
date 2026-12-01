/**
 * Round 2 sizing / vol-target family on top of `hysteresis_hold_top25`.
 *
 * Ranking and membership are exactly `hysteresis_hold_top25` (enter rank <= 25,
 * hold while rank <= 60). These four variants only change how held names are
 * sized. Strictly long-only, no leverage, no regime / down-market tilt.
 *
 * Point-in-time rules (pinned):
 * - Stock 20d vol is `VOLATILITY_20D` from the development cache: annualized
 *   sample standard deviation (ddof=1) of 20 close-to-close daily returns from
 *   the last 21 closes with `sessionDate <= D` (D's close included), times
 *   `sqrt(252)`. Bars after D are never used (`reconstructFeatures`).
 * - Portfolio returns are open(D+1) -> open(D+2). A session S return is known
 *   on decision date D only when `S.exitDate > S.sessionDate` (a real two-open
 *   horizon, not a trailing placeholder) and `S.exitDate <= D`. Returns that
 *   exit on D+1 or D+2 are never used to size D.
 * - Vol-target lookback is the trailing 20 such completed *unscaled sleeve*
 *   gross returns (before cash scale and before costs). Warm-up (`< 20`
 *   completed returns): `scale = 1.0`. Annualization: sample std (ddof=1) *
 *   `sqrt(252)`. `scale = min(1, target / realizedAnn)`; zero realized vol
 *   keeps `scale = 1.0`. Remainder is cash that earns 0%.
 * - Inverse-vol weights floor `VOLATILITY_20D` at `VOL_FLOOR_ANNUALIZED` (0.05).
 *   Null, NaN, and `<= 0` vols also receive the floor so `1/vol` stays finite.
 *   Held names stay in the hysteresis set; they are not dropped for missing vol.
 * - Missing outcomes do not renormalize surviving weights. Weights are decided
 *   at D (`w_i >= 0`, `sum w_i <= 1`). A missing outcome contributes 0 to gross
 *   (same as 0% cash) and still counts in turnover.
 */
import type { HarnessSession } from "./research-costs";

export const ROUND2_IDEA_IDS = [
  "hyst25_invvol",
  "hyst25_voltarget_10",
  "hyst25_invvol_voltarget_10",
  "hyst25_invvol_voltarget_12",
] as const;

export type Round2IdeaId = (typeof ROUND2_IDEA_IDS)[number];

export const HYST25_SOURCE_ID = "hysteresis_hold_top25";
export const HYST25_ENTER = 25;
export const HYST25_EXIT = 60;
export const HYST25_REBALANCE_RULE = "rank_hysteresis_enter_25_exit_60";
export const VOLATILITY_FEATURE = "VOLATILITY_20D";
export const VOL_FLOOR_ANNUALIZED = 0.05;
export const VOL_TARGET_LOOKBACK = 20;
export const VOL_TARGET_WARMUP_SCALE = 1.0;
export const TRADING_DAYS_PER_YEAR = 252;
export const VOL_SAMPLE_DDOF = 1;

export const ROUND2_USES_INVVOL: Record<Round2IdeaId, boolean> = {
  hyst25_invvol: true,
  hyst25_voltarget_10: false,
  hyst25_invvol_voltarget_10: true,
  hyst25_invvol_voltarget_12: true,
};

export const ROUND2_VOL_TARGET: Record<Round2IdeaId, number | undefined> = {
  hyst25_invvol: undefined,
  hyst25_voltarget_10: 0.1,
  hyst25_invvol_voltarget_10: 0.1,
  hyst25_invvol_voltarget_12: 0.12,
};

export const isRound2IdeaId = (id: string): id is Round2IdeaId =>
  (ROUND2_IDEA_IDS as readonly string[]).includes(id);

export function floorVol20d(vol: number | null | undefined): number {
  if (typeof vol !== "number" || !Number.isFinite(vol) || vol <= 0) return VOL_FLOOR_ANNUALIZED;
  return Math.max(vol, VOL_FLOOR_ANNUALIZED);
}

/** Equal-weight sleeve across `n` held names (100% invested when n >= 1). */
export function equalSleeveWeights(n: number): number[] {
  if (!(Number.isInteger(n) && n >= 0)) throw new Error("ROUND2_SLEEVE_N");
  if (n === 0) return [];
  return Array.from({ length: n }, () => 1 / n);
}

/** Inverse-20d-vol sleeve; floored vols; normalized to sum 1 when any name is held. */
export function invvolSleeveWeights(vols: readonly (number | null | undefined)[]): number[] {
  if (!vols.length) return [];
  const inv = vols.map((vol) => 1 / floorVol20d(vol));
  const sum = inv.reduce((s, v) => s + v, 0);
  if (!(sum > 0) || !Number.isFinite(sum)) throw new Error("ROUND2_INVVOL_SUM");
  return inv.map((v) => v / sum);
}

/** Sample standard deviation (ddof=1). Empty / single-value windows are 0. */
export function sampleStdev(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const ss = values.reduce((s, v) => s + (v - mean) ** 2, 0);
  return Math.sqrt(ss / (values.length - VOL_SAMPLE_DDOF));
}

export function realizedAnnualizedVol(returns: readonly number[]): number {
  return sampleStdev(returns) * Math.sqrt(TRADING_DAYS_PER_YEAR);
}

/**
 * Cash scale for a vol-target variant. `completedReturns` must already be
 * strictly known at D (exitDate <= D). Uses the trailing 20; `< 20` => 1.0.
 */
export function volTargetScale(completedReturns: readonly number[], target: number): number {
  if (!(Number.isFinite(target) && target > 0)) throw new Error("ROUND2_VOL_TARGET");
  if (completedReturns.length < VOL_TARGET_LOOKBACK) return VOL_TARGET_WARMUP_SCALE;
  const window = completedReturns.slice(-VOL_TARGET_LOOKBACK);
  const ann = realizedAnnualizedVol(window);
  if (!(ann > 0) || !Number.isFinite(ann)) return 1.0;
  return Math.min(1, target / ann);
}

/** Genuine open(D+1)->open(D+2) return whose exit is already known at `asOfDate`. */
export function isCompletedPortfolioReturn(sessionDate: string, exitDate: string, asOfDate: string): boolean {
  return exitDate > sessionDate && exitDate <= asOfDate;
}

/** Gross sleeve return: missing outcomes contribute 0; no ex-post renormalization. */
export function sleeveGrossReturn(weights: readonly number[], returns: readonly (number | null | undefined)[]): number {
  if (weights.length !== returns.length) throw new Error("ROUND2_SLEEVE_LENGTH");
  let gross = 0;
  for (let i = 0; i < weights.length; i += 1) {
    const w = weights[i]!;
    const r = returns[i];
    if (!(Number.isFinite(w) && w >= 0)) throw new Error("ROUND2_WEIGHT");
    if (r !== null && r !== undefined && Number.isFinite(r)) gross += w * r;
  }
  return gross;
}

export function scaleWeights(weights: readonly number[], scale: number): number[] {
  if (!(Number.isFinite(scale) && scale >= 0 && scale <= 1)) throw new Error("ROUND2_SCALE");
  return weights.map((w) => w * scale);
}

export function assertBoundedLongOnly(weights: readonly number[]): void {
  let sum = 0;
  for (const w of weights) {
    if (!(Number.isFinite(w) && w >= 0)) throw new Error("ROUND2_WEIGHT");
    sum += w;
  }
  if (sum > 1 + 1e-12) throw new Error("ROUND2_EXPOSURE");
}

interface CompletedSleeve {
  sessionDate: string;
  exitDate: string;
  unscaledGross: number;
}

export interface Round2WeightState {
  completed: Map<Round2IdeaId, CompletedSleeve[]>;
}

export function createRound2WeightState(): Round2WeightState {
  return { completed: new Map(ROUND2_IDEA_IDS.map((id) => [id, []])) };
}

function completedKnownAt(rows: readonly CompletedSleeve[], asOfDate: string): number[] {
  return rows.filter((row) => isCompletedPortfolioReturn(row.sessionDate, row.exitDate, asOfDate)).map((row) => row.unscaledGross);
}

/**
 * Attach decided Round 2 weights to a compact session whose lists already carry
 * `hysteresis_hold_top25` membership, per-name `VOLATILITY_20D` (or null), and
 * outcomes. Updates trailing unscaled sleeve returns for later sessions.
 */
export function applyRound2Weights(session: HarnessSession, state: Round2WeightState): void {
  const asOf = session.sessionDate;
  for (const id of ROUND2_IDEA_IDS) {
    const picks = session.lists[id];
    if (!picks) continue;
    if (!session.exitDate) throw new Error("ROUND2_EXIT_DATE_REQUIRED");
    const usesInvvol = ROUND2_USES_INVVOL[id];
    const target = ROUND2_VOL_TARGET[id];
    if (usesInvvol && (picks.vols === undefined || picks.vols.length !== picks.ids.length)) {
      throw new Error(`ROUND2_VOLS_REQUIRED:${id}`);
    }
    const sleeve = usesInvvol ? invvolSleeveWeights(picks.vols!) : equalSleeveWeights(picks.ids.length);
    if (sleeve.length !== picks.ids.length) throw new Error(`ROUND2_SLEEVE_LENGTH:${id}`);
    const history = state.completed.get(id)!;
    const scale = target === undefined ? 1.0 : volTargetScale(completedKnownAt(history, asOf), target);
    const weights = scaleWeights(sleeve, scale);
    assertBoundedLongOnly(weights);
    picks.weights = weights;
    history.push({
      sessionDate: session.sessionDate,
      exitDate: session.exitDate,
      unscaledGross: sleeveGrossReturn(sleeve, picks.returns),
    });
  }
}

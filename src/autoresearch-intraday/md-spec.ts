/**
 * Multi-day intraday strategy spec (version 2). The v1 spec (spec.ts) is unchanged and still validates,
 * hashes and evaluates exactly as before (flat by the close). A v2 spec carries the EXPLICIT field
 * `holding: "multi_day"`: positions may be held across sessions (overnight) and are only forced flat at
 * the end of each evaluation window (fold). Strategy authors cannot touch engine settings (delay, cost,
 * penalty): those keys are refused like in v1.
 *
 * Low-turnover levers: `schedule.rebalanceEverySessions` (decide every N sessions), `selection.rankHysteresis`
 * (held names stay while ranked < topK + hysteresis), `schedule.minHoldSessions` (held names are protected for
 * N sessions unless the regime filter is risk-off), `schedule.minRebalanceDelta` (skip a rebalance whose L1
 * weight change is below the threshold; a risk-off / all-cash target always bypasses it).
 *
 * Canonical form: terms sorted by MD_FEATURES order; disabled regime / no stop are pinned to nulls so a
 * toggle can never hide a duplicate behind an unused field.
 */
import { configHash, stableJson } from "../append-only-log";
import { MD_FEATURES, MD_REGIME_FEATURES, type MdFeature, type MdRegimeFeature } from "./md-features";
import { CAP_EPSILON, INTRADAY_SPEC_INVALID, MAX_SINGLE_WEIGHT_CAP, MAX_SINGLE_WEIGHT_MIN, MAX_TERMS, TERM_WEIGHT_MAX, TERM_WEIGHT_MIN, TOP_K_MAX, TOP_K_MIN } from "./spec";

export const MD_SPEC_VERSION = 2;
export const MD_HOLDING = "multi_day" as const;
export const MD_WEIGHTING_MODES = ["equal", "inverse_vol"] as const;
export const MD_DECISION_BARS = [3, 6, 12, 18] as const;
export const MD_REBALANCE_EVERY_SESSIONS = [1, 2, 3, 5, 10] as const;
export const MD_MIN_HOLD_SESSIONS = [0, 1, 2, 3, 5, 10] as const;
export const MD_RANK_HYSTERESIS = [0, 2, 5, 10] as const;
export const MD_MIN_REBALANCE_DELTA_MAX = 0.4;
export const MD_STOP_MODES = ["none", "fixed", "trailing"] as const;
export const MD_STOP_PCT_MIN = 0.02;
export const MD_STOP_PCT_MAX = 0.2;
/** Bounded regime thresholds: risk-on iff value >= threshold (NaN -> risk-off). */
export const MD_REGIME_THRESHOLD_BOUNDS: Record<MdRegimeFeature, [number, number]> = {
  mkt_trend_5d: [-0.05, 0.05],
  mkt_trend_10d: [-0.05, 0.05],
  mkt_dd_10d: [-0.2, -0.01],
};
export const MD_BREADTH_MIN = 0.2;
export const MD_BREADTH_MAX = 0.8;

export interface MdSignalTerm {
  feature: MdFeature;
  direction: 1 | -1;
  weight: number;
}

export interface MdStrategySpec {
  version: 2;
  holding: typeof MD_HOLDING;
  signal: { terms: MdSignalTerm[]; requirePositiveSignal: boolean };
  selection: { topK: number; rankHysteresis: (typeof MD_RANK_HYSTERESIS)[number] };
  weighting: { mode: (typeof MD_WEIGHTING_MODES)[number]; maxSingleWeight: number };
  schedule: {
    decisionBar: (typeof MD_DECISION_BARS)[number];
    rebalanceEverySessions: (typeof MD_REBALANCE_EVERY_SESSIONS)[number];
    minHoldSessions: (typeof MD_MIN_HOLD_SESSIONS)[number];
    minRebalanceDelta: number;
  };
  regime: { enabled: boolean; feature: MdRegimeFeature | null; threshold: number | null; breadthMin: number | null };
  exits: { stopMode: (typeof MD_STOP_MODES)[number]; stopPct: number | null };
}

const ENGINE_KEYS = ["executionDelayBars", "costBpsPerSide", "untradedClosePenaltyBps", "untradedEndPenaltyBps", "bps", "slippageBpsPerSide", "delay", "fillDelayBars"];
const fail = (why: string): never => {
  throw new Error(`${INTRADAY_SPEC_INVALID}:md:${why}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const finiteIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const intIn = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
const oneOf = (v: unknown, xs: readonly unknown[]): boolean => xs.includes(v);
function onlyKeys(v: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(v)) {
    if (ENGINE_KEYS.includes(key)) fail(`${where}.${key}:engine-level`);
    if (!allowed.includes(key)) fail(`${where}.${key}:unknown-key`);
  }
  for (const key of allowed) if (!(key in v)) fail(`${where}.${key}:missing`);
}

export const isMdSpec = (raw: unknown): boolean => isObj(raw) && raw.version === MD_SPEC_VERSION;

/** Strict validation (bounds, cap rule, pinned nulls). Throws INTRADAY_SPEC_INVALID:md:<reason>. */
export function validateMdSpec(raw: unknown): MdStrategySpec {
  if (!isObj(raw)) fail("not-object");
  const spec = raw as Record<string, unknown>;
  onlyKeys(spec, ["version", "holding", "signal", "selection", "weighting", "schedule", "regime", "exits"], "spec");
  if (spec.version !== MD_SPEC_VERSION) fail("version");
  if (spec.holding !== MD_HOLDING) fail("holding");

  if (!isObj(spec.signal)) fail("signal");
  const sig = spec.signal as Record<string, unknown>;
  onlyKeys(sig, ["terms", "requirePositiveSignal"], "signal");
  if (typeof sig.requirePositiveSignal !== "boolean") fail("signal.requirePositiveSignal");
  if (!Array.isArray(sig.terms) || sig.terms.length < 1 || sig.terms.length > MAX_TERMS) fail("signal.terms.count");
  const seen = new Set<string>();
  for (const [i, term] of (sig.terms as unknown[]).entries()) {
    if (!isObj(term)) fail(`signal.terms[${i}]`);
    const t = term as Record<string, unknown>;
    onlyKeys(t, ["feature", "direction", "weight"], `signal.terms[${i}]`);
    if (!oneOf(t.feature, MD_FEATURES)) fail(`signal.terms[${i}].feature:not-causal:${String(t.feature)}`);
    if (seen.has(t.feature as string)) fail(`signal.terms[${i}].feature:duplicate`);
    seen.add(t.feature as string);
    if (t.direction !== 1 && t.direction !== -1) fail(`signal.terms[${i}].direction`);
    if (!finiteIn(t.weight, TERM_WEIGHT_MIN, TERM_WEIGHT_MAX)) fail(`signal.terms[${i}].weight`);
  }

  if (!isObj(spec.selection)) fail("selection");
  const sel = spec.selection as Record<string, unknown>;
  onlyKeys(sel, ["topK", "rankHysteresis"], "selection");
  if (!intIn(sel.topK, TOP_K_MIN, TOP_K_MAX)) fail("selection.topK");
  if (!oneOf(sel.rankHysteresis, MD_RANK_HYSTERESIS)) fail("selection.rankHysteresis");

  if (!isObj(spec.weighting)) fail("weighting");
  const w = spec.weighting as Record<string, unknown>;
  onlyKeys(w, ["mode", "maxSingleWeight"], "weighting");
  if (!oneOf(w.mode, MD_WEIGHTING_MODES)) fail("weighting.mode");
  if (!finiteIn(w.maxSingleWeight, MAX_SINGLE_WEIGHT_MIN, MAX_SINGLE_WEIGHT_CAP)) fail("weighting.maxSingleWeight");
  // Cash-hiding loophole: topK names at the cap must be able to fill 100% of the book.
  if ((sel.topK as number) * (w.maxSingleWeight as number) < 1 - CAP_EPSILON) fail("weighting.maxSingleWeight:topK-times-cap-below-1");

  if (!isObj(spec.schedule)) fail("schedule");
  const sc = spec.schedule as Record<string, unknown>;
  onlyKeys(sc, ["decisionBar", "rebalanceEverySessions", "minHoldSessions", "minRebalanceDelta"], "schedule");
  if (!oneOf(sc.decisionBar, MD_DECISION_BARS)) fail("schedule.decisionBar");
  if (!oneOf(sc.rebalanceEverySessions, MD_REBALANCE_EVERY_SESSIONS)) fail("schedule.rebalanceEverySessions");
  if (!oneOf(sc.minHoldSessions, MD_MIN_HOLD_SESSIONS)) fail("schedule.minHoldSessions");
  if (!finiteIn(sc.minRebalanceDelta, 0, MD_MIN_REBALANCE_DELTA_MAX)) fail("schedule.minRebalanceDelta");

  if (!isObj(spec.regime)) fail("regime");
  const rg = spec.regime as Record<string, unknown>;
  onlyKeys(rg, ["enabled", "feature", "threshold", "breadthMin"], "regime");
  if (typeof rg.enabled !== "boolean") fail("regime.enabled");
  if (!rg.enabled) {
    if (rg.feature !== null || rg.threshold !== null || rg.breadthMin !== null) fail("regime.disabled-not-null");
  } else {
    if (!oneOf(rg.feature, MD_REGIME_FEATURES)) fail("regime.feature");
    const [lo, hi] = MD_REGIME_THRESHOLD_BOUNDS[rg.feature as MdRegimeFeature];
    if (!finiteIn(rg.threshold, lo, hi)) fail("regime.threshold");
    if (rg.breadthMin !== null && !finiteIn(rg.breadthMin, MD_BREADTH_MIN, MD_BREADTH_MAX)) fail("regime.breadthMin");
  }

  if (!isObj(spec.exits)) fail("exits");
  const ex = spec.exits as Record<string, unknown>;
  onlyKeys(ex, ["stopMode", "stopPct"], "exits");
  if (!oneOf(ex.stopMode, MD_STOP_MODES)) fail("exits.stopMode");
  if (ex.stopMode === "none") {
    if (ex.stopPct !== null) fail("exits.stopPct:none-not-null");
  } else if (!finiteIn(ex.stopPct, MD_STOP_PCT_MIN, MD_STOP_PCT_MAX)) fail("exits.stopPct");
  return raw as unknown as MdStrategySpec;
}

export function cloneMdSpec(spec: MdStrategySpec): MdStrategySpec {
  return JSON.parse(JSON.stringify(spec)) as MdStrategySpec;
}

export function canonicalizeMdSpec(spec: MdStrategySpec): MdStrategySpec {
  const out = cloneMdSpec(validateMdSpec(spec));
  const rank = (f: string): number => (MD_FEATURES as readonly string[]).indexOf(f);
  out.signal.terms.sort((a, b) => rank(a.feature) - rank(b.feature));
  return out;
}

/** sha256 of key-sorted JSON of the canonical spec; the track tag keeps v2 hashes disjoint from v1. */
export function hashMdSpec(spec: MdStrategySpec): string {
  return configHash({ track: "intraday-md-v2", spec: canonicalizeMdSpec(spec) });
}

export const canonicalMdSpecJson = (spec: MdStrategySpec): string => stableJson(canonicalizeMdSpec(spec));

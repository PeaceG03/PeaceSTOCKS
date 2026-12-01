/**
 * `IntradayStrategySpec`: the only thing the intraday autoresearch loop may mutate.
 *
 * Plain JSON over strictly point-in-time 10-minute features computed at the COMPLETED close of bar t
 * (same-session bars <= t, plus cross-session statistics from sessions <= D-1 only). The validator is
 * strict (unknown keys anywhere are refused), so there is no place for a date, a cost, a delay, a
 * penalty, leverage, shorting, or an overnight hold. Hard bounds (fail closed):
 *  - `executionDelayBars`, `costBpsPerSide`, `untradedClosePenaltyBps` are NOT spec fields (engine
 *    `IntradayEvalConfig` only; floors 3 bars / 10 bps / 50 bps).
 *  - `selection.topK` integer in [5, 25].
 *  - `weighting.maxSingleWeight` in [0.04, 0.20] AND `topK * maxSingleWeight >= 1 - 1e-12` (the cap can
 *    never force the book into cash); weights long-only, sum <= 1.
 *  - `signal.terms`: 1..3 distinct INTRADAY_FEATURES, direction +1/-1, weight in [0.01, 1], transform z|rank.
 *  - `schedule.entryMinInterval <= entryMaxInterval <= 34` (decision bars; the earliest fill
 *    open(entryMax + 3) = bar 37 still leaves a holding bar before the forced 15:50 ET exit),
 *    `rebalanceEveryBars` in {3, 6, 12}, optional `holdBars` integer in [3, 36].
 *  - `exits.trailingStopPct` optional in [0.005, 0.05] (evaluated on completed closes only).
 */
import { configHash, stableJson } from "../append-only-log";
import { MAX_BARS, MIN_EXECUTION_DELAY_BARS } from "./constants";

export const INTRADAY_FEATURES = [
  "ret_since_open",
  "close_vs_vwap",
  "mom_3bar",
  "mom_6bar",
  "vol_z_interval_20d",
  "intraday_range_ratio",
  "rel_strength_ew500",
] as const;
export type IntradayFeature = (typeof INTRADAY_FEATURES)[number];

export const INTRADAY_SPEC_VERSION = 1;
export const TOP_K_MIN = 5;
export const TOP_K_MAX = 25;
export const MAX_SINGLE_WEIGHT_MIN = 0.04;
export const MAX_SINGLE_WEIGHT_CAP = 0.2;
export const MAX_TERMS = 3;
export const TERM_WEIGHT_MIN = 0.01;
export const TERM_WEIGHT_MAX = 1;
/** Last decision bar: open(34 + 3) = bar 37 fill, one holding bar, forced exit at bar 38 (15:50 ET). */
export const ENTRY_INTERVAL_MAX = MAX_BARS - 2 - MIN_EXECUTION_DELAY_BARS;
export const REBALANCE_EVERY_BARS = [3, 6, 12] as const;
export const HOLD_BARS_MIN = 3;
export const HOLD_BARS_MAX = 36;
export const TRAILING_STOP_MIN = 0.005;
export const TRAILING_STOP_MAX = 0.05;
export const WEIGHTING_MODES = ["equal", "rank"] as const;
export const TERM_TRANSFORMS = ["z", "rank"] as const;
export const CAP_EPSILON = 1e-12;

export interface IntradaySignalTerm {
  feature: IntradayFeature;
  direction: 1 | -1;
  weight: number;
  transform: (typeof TERM_TRANSFORMS)[number];
}

export interface IntradayStrategySpec {
  version: 1;
  signal: { terms: IntradaySignalTerm[]; requirePositiveSignal: boolean };
  selection: { topK: number };
  weighting: { mode: (typeof WEIGHTING_MODES)[number]; maxSingleWeight: number };
  schedule: { entryMinInterval: number; entryMaxInterval: number; rebalanceEveryBars: (typeof REBALANCE_EVERY_BARS)[number]; holdBars?: number };
  exits: { trailingStopPct?: number };
}

export const INTRADAY_SPEC_INVALID = "INTRADAY_SPEC_INVALID";
const ENGINE_KEYS = ["executionDelayBars", "costBpsPerSide", "untradedClosePenaltyBps", "bps", "slippageBpsPerSide", "delay", "fillDelayBars"];

const fail = (why: string): never => {
  throw new Error(`${INTRADAY_SPEC_INVALID}:${why}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const finiteIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
const intIn = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
function onlyKeys(v: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(v)) {
    if (ENGINE_KEYS.includes(key)) fail(`${where}.${key}:engine-level`);
    if (!allowed.includes(key)) fail(`${where}.${key}:unknown-key`);
  }
}

/** Validates strictly and returns the same object typed. Throws INTRADAY_SPEC_INVALID:<reason>. */
export function validateIntradaySpec(raw: unknown): IntradayStrategySpec {
  if (!isObj(raw)) fail("not-object");
  const spec = raw as Record<string, unknown>;
  onlyKeys(spec, ["version", "signal", "selection", "weighting", "schedule", "exits"], "spec");
  if (spec.version !== INTRADAY_SPEC_VERSION) fail("version");

  if (!isObj(spec.signal)) fail("signal");
  const sig = spec.signal as Record<string, unknown>;
  onlyKeys(sig, ["terms", "requirePositiveSignal"], "signal");
  if (typeof sig.requirePositiveSignal !== "boolean") fail("signal.requirePositiveSignal");
  if (!Array.isArray(sig.terms) || sig.terms.length < 1 || sig.terms.length > MAX_TERMS) fail("signal.terms.count");
  const seen = new Set<string>();
  for (const [i, term] of (sig.terms as unknown[]).entries()) {
    if (!isObj(term)) fail(`signal.terms[${i}]`);
    const t = term as Record<string, unknown>;
    onlyKeys(t, ["feature", "direction", "weight", "transform"], `signal.terms[${i}]`);
    if (!(INTRADAY_FEATURES as readonly unknown[]).includes(t.feature)) fail(`signal.terms[${i}].feature:not-pit:${String(t.feature)}`);
    if (seen.has(t.feature as string)) fail(`signal.terms[${i}].feature:duplicate`);
    seen.add(t.feature as string);
    if (t.direction !== 1 && t.direction !== -1) fail(`signal.terms[${i}].direction`);
    if (!finiteIn(t.weight, TERM_WEIGHT_MIN, TERM_WEIGHT_MAX)) fail(`signal.terms[${i}].weight`);
    if (!(TERM_TRANSFORMS as readonly unknown[]).includes(t.transform)) fail(`signal.terms[${i}].transform`);
  }

  if (!isObj(spec.selection)) fail("selection");
  const sel = spec.selection as Record<string, unknown>;
  onlyKeys(sel, ["topK"], "selection");
  if (!intIn(sel.topK, TOP_K_MIN, TOP_K_MAX)) fail("selection.topK");

  if (!isObj(spec.weighting)) fail("weighting");
  const w = spec.weighting as Record<string, unknown>;
  onlyKeys(w, ["mode", "maxSingleWeight"], "weighting");
  if (!(WEIGHTING_MODES as readonly unknown[]).includes(w.mode)) fail("weighting.mode");
  if (!finiteIn(w.maxSingleWeight, MAX_SINGLE_WEIGHT_MIN, MAX_SINGLE_WEIGHT_CAP)) fail("weighting.maxSingleWeight");
  // Cash-hiding loophole: topK names at the cap must be able to fill 100% of the book.
  if ((sel.topK as number) * (w.maxSingleWeight as number) < 1 - CAP_EPSILON) fail("weighting.maxSingleWeight:topK-times-cap-below-1");

  if (!isObj(spec.schedule)) fail("schedule");
  const sc = spec.schedule as Record<string, unknown>;
  onlyKeys(sc, ["entryMinInterval", "entryMaxInterval", "rebalanceEveryBars", "holdBars"], "schedule");
  if (!intIn(sc.entryMinInterval, 0, ENTRY_INTERVAL_MAX)) fail("schedule.entryMinInterval");
  if (!intIn(sc.entryMaxInterval, sc.entryMinInterval as number, ENTRY_INTERVAL_MAX)) fail("schedule.entryMaxInterval");
  if (!(REBALANCE_EVERY_BARS as readonly unknown[]).includes(sc.rebalanceEveryBars)) fail("schedule.rebalanceEveryBars");
  if (sc.holdBars !== undefined && !intIn(sc.holdBars, HOLD_BARS_MIN, HOLD_BARS_MAX)) fail("schedule.holdBars");

  if (!isObj(spec.exits)) fail("exits");
  const ex = spec.exits as Record<string, unknown>;
  onlyKeys(ex, ["trailingStopPct"], "exits");
  if (ex.trailingStopPct !== undefined && !finiteIn(ex.trailingStopPct, TRAILING_STOP_MIN, TRAILING_STOP_MAX)) fail("exits.trailingStopPct");
  return raw as IntradayStrategySpec;
}

export function cloneIntradaySpec(spec: IntradayStrategySpec): IntradayStrategySpec {
  return JSON.parse(JSON.stringify(spec)) as IntradayStrategySpec;
}

/**
 * Canonical form: `signal.terms` sorted by the fixed INTRADAY_FEATURES order (features are distinct,
 * so the order is total). The evaluator sums terms in this order, so reordered identical specs hash
 * AND score identically (floating-point summation order included).
 */
export function canonicalizeIntradaySpec(spec: IntradayStrategySpec): IntradayStrategySpec {
  const out = cloneIntradaySpec(validateIntradaySpec(spec));
  const rank = (f: string): number => (INTRADAY_FEATURES as readonly string[]).indexOf(f);
  out.signal.terms.sort((a, b) => rank(a.feature) - rank(b.feature));
  return out;
}

/** sha256 of key-sorted JSON of the canonical spec (term order does not matter). */
export function hashIntradaySpec(spec: IntradayStrategySpec): string {
  return configHash({ track: "intraday-v1", spec: canonicalizeIntradaySpec(spec) });
}

export const canonicalIntradaySpecJson = (spec: IntradayStrategySpec): string => stableJson(canonicalizeIntradaySpec(spec));

/** Default seed: intraday momentum + relative strength, 20 names, entries 10:30-14:00 ET every hour. */
export const DEFAULT_INTRADAY_SEED_SPEC: IntradayStrategySpec = validateIntradaySpec({
  version: 1,
  signal: {
    terms: [
      { feature: "ret_since_open", direction: 1, weight: 0.5, transform: "z" },
      { feature: "rel_strength_ew500", direction: 1, weight: 0.5, transform: "z" },
    ],
    requirePositiveSignal: false,
  },
  selection: { topK: 20 },
  weighting: { mode: "equal", maxSingleWeight: 0.1 },
  schedule: { entryMinInterval: 6, entryMaxInterval: 27, rebalanceEveryBars: 6 },
  exits: {},
});

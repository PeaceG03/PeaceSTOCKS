/**
 * `StrategySpec`: the only thing the autoresearch loop may mutate.
 *
 * A spec is plain JSON over pre-verified, strictly point-in-time (`<= D`) DevCacheMeta v3 features.
 * The validator is strict (unknown keys anywhere are refused), so there is no place to put a date,
 * a calendar rule, a SPY / market regime switch, a down-market gate, leverage, shorting, or a cost.
 * Hard bounds (fail closed; see docs/AUTORESEARCH_DESIGN.md):
 *  - `costBpsPerSide` is NOT a spec field. It is an engine parameter with floor 10 bps/side.
 *  - `volFloorAnnualized >= 0.05` (VOL_FLOOR_ANNUALIZED) and `<= 0.50`.
 *  - `selection.topK` integer in [10, 60]; `selection.exitRank` integer in [topK, 120].
 *  - `weighting.maxSingleWeight` in [0.02, 0.20] AND `topK * maxSingleWeight >= 1` (the cap can never
 *    force the sleeve into cash); weights are long-only and sum <= 1.0.
 *  - `weighting.volTargetAnnualized` optional, in [0.05, 0.40] (cash earns 0%, never levers up).
 *  - `eligibility.maxVolQuantile` optional, in [0.30, 1.0].
 *  - `signal.terms`: 1..6 distinct allowed features, `direction` +1 / -1, finite weight in [0.01, 1].
 *  - `rebalanceCadence` in {1, 5, 10} sessions (fixed session-index schedule t % k === 0).
 */
import { configHash, stableJson } from "../append-only-log";
import { VOL_FLOOR_ANNUALIZED } from "./constants";

/**
 * Strictly PIT per-security features stored in DevCacheMeta v3 (`src/research-dev-cache.ts`):
 * `features` from `reconstructFeatures` (bars with sessionDate <= D), `improvement` from
 * `improvementValue` on split-adjusted closes <= D, and the security-level `extra` fields.
 * The market-level extras (`spyReturn5d`, `spyReturn20d`, `spyVolatility20d`) are deliberately
 * NOT allowed: they are identical for every name on a session, so they can only act as a
 * market regime switch.
 */
export const PIT_FEATURES = [
  // Canonical order: the first five are the hysteresis_hold_top25 composite in its exact summation order.
  "MOMENTUM_60D",
  "RETURN_20D",
  "RELATIVE_STRENGTH_MARKET_20D",
  "VOLATILITY_20D",
  "AVG_DOLLAR_VOLUME_20D",
  "RETURN_5D",
  "DRAWDOWN_60D",
  "improvement",
  "return1d",
  "return10d",
  "overnightGap1d",
  "intradayReturn1d",
  "volumeRatio5v20",
  "volatility60d",
  "upDays20d",
] as const;
export type PitFeature = (typeof PIT_FEATURES)[number];
export const FORBIDDEN_MARKET_FEATURES = ["spyReturn5d", "spyReturn20d", "spyVolatility20d"] as const;
/** Feature used for vol eligibility, inverse-vol weights, and the risk-adjusted denominator. */
export const VOL_FEATURE: PitFeature = "VOLATILITY_20D";

export const SPEC_VERSION = 1;
export const TOP_K_MIN = 10;
export const TOP_K_MAX = 60;
export const EXIT_RANK_MAX = 120;
export const MAX_SINGLE_WEIGHT_CAP = 0.2;
export const MAX_SINGLE_WEIGHT_MIN = 0.02;
export const MAX_TERMS = 6;
export const TERM_WEIGHT_MIN = 0.01;
export const TERM_WEIGHT_MAX = 1;
export const VOL_QUANTILE_MIN = 0.3;
export const VOL_QUANTILE_MAX = 1;
export const VOL_TARGET_MIN = 0.05;
export const VOL_TARGET_MAX = 0.4;
export const VOL_FLOOR_MAX = 0.5;
export const REBALANCE_CADENCES = [1, 5, 10] as const;
export const WEIGHTING_MODES = ["equal", "invvol", "rank"] as const;
export const SIGNAL_KINDS = ["blend", "risk_adjusted"] as const;
export const TERM_TRANSFORMS = ["z", "rank"] as const;

export type RebalanceCadence = (typeof REBALANCE_CADENCES)[number];
export type WeightingMode = (typeof WEIGHTING_MODES)[number];
export type SignalKind = (typeof SIGNAL_KINDS)[number];
export type TermTransform = (typeof TERM_TRANSFORMS)[number];

export interface SignalTerm {
  feature: PitFeature;
  /** +1: higher raw value is better; -1: lower is better (applied to the raw value before the transform). */
  direction: 1 | -1;
  weight: number;
  /** "z": winsorized (1%/99%) cross-sectional z-score; "rank": cross-sectional percentile rank in [0, 1]. */
  transform: TermTransform;
}

export interface StrategySpec {
  version: 1;
  signal: {
    /** "blend": sum_k weight_k * x_k. "risk_adjusted": blend / max(VOLATILITY_20D, volFloorAnnualized). */
    kind: SignalKind;
    terms: SignalTerm[];
    /** Keep only names whose blend is > 0 (required for ratio signals so the sign cannot invert). */
    requirePositiveSignal: boolean;
  };
  eligibility: {
    /** Keep names with valid VOLATILITY_20D <= this cross-sectional quantile on session D. */
    maxVolQuantile?: number;
  };
  selection: { topK: number; exitRank: number };
  rebalanceCadence: RebalanceCadence;
  weighting: { mode: WeightingMode; maxSingleWeight: number; volTargetAnnualized?: number };
  volFloorAnnualized: number;
}

export const SPEC_INVALID = "SPEC_INVALID";

const fail = (why: string): never => {
  throw new Error(`${SPEC_INVALID}:${why}`);
};
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const finiteIn = (v: unknown, lo: number, hi: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi;
function onlyKeys(v: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(v)) {
    if (key === "costBpsPerSide" || key === "bps" || key === "slippageBpsPerSide") fail(`${where}.${key}:cost-is-engine-level`);
    if (!allowed.includes(key)) fail(`${where}.${key}:unknown-key`);
  }
}

/** Validates (strictly) and returns the same object typed. Throws SPEC_INVALID:<reason>. */
export function validateStrategySpec(raw: unknown): StrategySpec {
  if (!isObj(raw)) fail("not-object");
  const spec = raw as Record<string, unknown>;
  onlyKeys(spec, ["version", "signal", "eligibility", "selection", "rebalanceCadence", "weighting", "volFloorAnnualized"], "spec");
  if (spec.version !== SPEC_VERSION) fail("version");

  const signal = spec.signal;
  if (!isObj(signal)) fail("signal");
  const sig = signal as Record<string, unknown>;
  onlyKeys(sig, ["kind", "terms", "requirePositiveSignal"], "signal");
  if (!(SIGNAL_KINDS as readonly unknown[]).includes(sig.kind)) fail("signal.kind");
  if (typeof sig.requirePositiveSignal !== "boolean") fail("signal.requirePositiveSignal");
  if (sig.kind === "risk_adjusted" && sig.requirePositiveSignal !== true) fail("signal.risk_adjusted-requires-positive");
  if (!Array.isArray(sig.terms) || sig.terms.length < 1 || sig.terms.length > MAX_TERMS) fail("signal.terms.count");
  const seen = new Set<string>();
  for (const [i, term] of (sig.terms as unknown[]).entries()) {
    if (!isObj(term)) fail(`signal.terms[${i}]`);
    const t = term as Record<string, unknown>;
    onlyKeys(t, ["feature", "direction", "weight", "transform"], `signal.terms[${i}]`);
    if (typeof t.feature !== "string") fail(`signal.terms[${i}].feature`);
    if ((FORBIDDEN_MARKET_FEATURES as readonly string[]).includes(t.feature as string)) fail(`signal.terms[${i}].feature:market-level`);
    if (!(PIT_FEATURES as readonly string[]).includes(t.feature as string)) fail(`signal.terms[${i}].feature:not-pit:${String(t.feature)}`);
    if (seen.has(t.feature as string)) fail(`signal.terms[${i}].feature:duplicate`);
    seen.add(t.feature as string);
    if (t.direction !== 1 && t.direction !== -1) fail(`signal.terms[${i}].direction`);
    if (!finiteIn(t.weight, TERM_WEIGHT_MIN, TERM_WEIGHT_MAX)) fail(`signal.terms[${i}].weight`);
    if (!(TERM_TRANSFORMS as readonly unknown[]).includes(t.transform)) fail(`signal.terms[${i}].transform`);
  }

  const elig = spec.eligibility;
  if (!isObj(elig)) fail("eligibility");
  onlyKeys(elig as Record<string, unknown>, ["maxVolQuantile"], "eligibility");
  const q = (elig as Record<string, unknown>).maxVolQuantile;
  if (q !== undefined && !finiteIn(q, VOL_QUANTILE_MIN, VOL_QUANTILE_MAX)) fail("eligibility.maxVolQuantile");

  const sel = spec.selection;
  if (!isObj(sel)) fail("selection");
  const s = sel as Record<string, unknown>;
  onlyKeys(s, ["topK", "exitRank"], "selection");
  if (!(Number.isInteger(s.topK) && (s.topK as number) >= TOP_K_MIN && (s.topK as number) <= TOP_K_MAX)) fail("selection.topK");
  if (!(Number.isInteger(s.exitRank) && (s.exitRank as number) >= (s.topK as number) && (s.exitRank as number) <= EXIT_RANK_MAX)) fail("selection.exitRank");

  if (!(REBALANCE_CADENCES as readonly unknown[]).includes(spec.rebalanceCadence)) fail("rebalanceCadence");

  const wt = spec.weighting;
  if (!isObj(wt)) fail("weighting");
  const w = wt as Record<string, unknown>;
  onlyKeys(w, ["mode", "maxSingleWeight", "volTargetAnnualized"], "weighting");
  if (!(WEIGHTING_MODES as readonly unknown[]).includes(w.mode)) fail("weighting.mode");
  if (!finiteIn(w.maxSingleWeight, MAX_SINGLE_WEIGHT_MIN, MAX_SINGLE_WEIGHT_CAP)) fail("weighting.maxSingleWeight");
  if (w.volTargetAnnualized !== undefined && !finiteIn(w.volTargetAnnualized, VOL_TARGET_MIN, VOL_TARGET_MAX)) fail("weighting.volTargetAnnualized");

  if (!finiteIn(spec.volFloorAnnualized, VOL_FLOOR_ANNUALIZED, VOL_FLOOR_MAX)) fail("volFloorAnnualized");
  // Cash-hiding loophole: topK names at the cap must be able to fill 100% (e.g. topK 10 x 0.02 = 20% is refused).
  if ((s.topK as number) * (w.maxSingleWeight as number) < 1 - 1e-12) fail("weighting.maxSingleWeight:topK-times-cap-below-1");
  return raw as StrategySpec;
}

/**
 * Canonical form: `signal.terms` sorted by the fixed PIT_FEATURES order (features are distinct, so this
 * is total). The evaluator sums terms in this order, so reordered identical specs hash AND score
 * identically (floating-point summation order included).
 */
export function canonicalizeSpec(spec: StrategySpec): StrategySpec {
  const out = cloneSpec(validateStrategySpec(spec));
  const rank = (f: string): number => (PIT_FEATURES as readonly string[]).indexOf(f);
  out.signal.terms.sort((a, b) => rank(a.feature) - rank(b.feature));
  return out;
}

/** Deterministic canonical hash: sha256 of key-sorted JSON of the canonical spec (term order does not matter). */
export function hashStrategySpec(spec: StrategySpec): string {
  return configHash(canonicalizeSpec(spec));
}

export const canonicalSpecJson = (spec: StrategySpec): string => stableJson(canonicalizeSpec(spec));

export function cloneSpec(spec: StrategySpec): StrategySpec {
  return JSON.parse(JSON.stringify(spec)) as StrategySpec;
}

/** The `hysteresis_hold_top25` composite (research-idea-scores ZSCORE_BASELINE_WEIGHTS), in its exact term order. */
export const HYST25_COMPOSITE_TERMS: SignalTerm[] = [
  { feature: "MOMENTUM_60D", direction: 1, weight: 0.25, transform: "z" },
  { feature: "RETURN_20D", direction: 1, weight: 0.2, transform: "z" },
  { feature: "RELATIVE_STRENGTH_MARKET_20D", direction: 1, weight: 0.2, transform: "z" },
  { feature: "VOLATILITY_20D", direction: -1, weight: 0.2, transform: "z" },
  { feature: "AVG_DOLLAR_VOLUME_20D", direction: 1, weight: 0.15, transform: "z" },
];

const baseSpec = (over: { weighting: StrategySpec["weighting"]; signal?: Partial<StrategySpec["signal"]>; eligibility?: StrategySpec["eligibility"] }): StrategySpec =>
  validateStrategySpec({
    version: 1,
    signal: { kind: "blend", terms: HYST25_COMPOSITE_TERMS.map((t) => ({ ...t })), requirePositiveSignal: false, ...over.signal },
    eligibility: over.eligibility ?? {},
    selection: { topK: 25, exitRank: 60 },
    rebalanceCadence: 1,
    weighting: over.weighting,
    volFloorAnnualized: VOL_FLOOR_ANNUALIZED,
  });

/** Official ideas expressed as StrategySpecs (used for exact parity against the streaming evaluator). */
export const LEGACY_SPECS = {
  hysteresis_hold_top25: baseSpec({ weighting: { mode: "equal", maxSingleWeight: 0.2 } }),
  hyst25_invvol: baseSpec({ weighting: { mode: "invvol", maxSingleWeight: 0.2 } }),
  hyst25_voltarget_10: baseSpec({ weighting: { mode: "equal", maxSingleWeight: 0.2, volTargetAnnualized: 0.1 } }),
  hyst25_invvol_voltarget_10: baseSpec({ weighting: { mode: "invvol", maxSingleWeight: 0.2, volTargetAnnualized: 0.1 } }),
  lowvol_q50_comp_hyst25_ew: baseSpec({ weighting: { mode: "equal", maxSingleWeight: 0.2 }, eligibility: { maxVolQuantile: 0.5 } }),
  lowvol_q50_comp_hyst25_invvol: baseSpec({ weighting: { mode: "invvol", maxSingleWeight: 0.2 }, eligibility: { maxVolQuantile: 0.5 } }),
  risk_adj_comp_hyst25_ew: baseSpec({ weighting: { mode: "equal", maxSingleWeight: 0.2 }, signal: { kind: "risk_adjusted", requirePositiveSignal: true } }),
} as const;

/** Default loop seed: Round 3 `lowvol_q50_comp_hyst25_ew` (100% invested, passes the drawdown gates on dev). */
export const DEFAULT_SEED_SPEC: StrategySpec = LEGACY_SPECS.lowvol_q50_comp_hyst25_ew;

/**
 * Opt-in "defensive" search profile (bear-market-safe research). The default profile is "standard" everywhere, so every existing
 * run, test and ledger is unchanged. In "defensive" EVERY seed and EVERY mutated candidate must pass `assertDefensiveSpec`:
 *
 *   - 100% cash in bear regimes: riskOffBtcWeight === 0 and btcCoreWeight === 0 (no always-on BTC sleeve);
 *   - a real stop: stop.mode is "fixed" or "trailing" (never "none") with stop.pct in [0.08, 0.20];
 *   - an enabled regime filter on btc_trend_168h / btc_trend_720h / btc_dd_720h, with the bear circuit breaker
 *     maxBtcDrawdown720h in [-0.20, -0.10] (a btc_dd_720h filter whose own threshold is in that band also qualifies),
 *     and exitOnRegimeOff === true (a risk-off bar exits at the next open without waiting for the rebalance cadence);
 *   - no volatility chasing: any term on vol_168h or downside_vol_168h must have a NEGATIVE weight.
 *
 * The profile may additionally explore the opt-in anti-whipsaw controls (regimeExitBuffer, regimeCooldownBars, stopCooldownBars) and the wider
 * stop / cadence / minHold / turnover-band grids above; none of them can weaken the invariants, which are the only thing `assertDefensiveSpec` pins.
 *
 * Nothing here relaxes a judge gate: the objective (excess Sharpe vs BTC), DSR >= 0.5, Holm p <= 0.5, the 50 bps/side default cost
 * floor, the execution delay and the survivorship disclosures are all engine-level and untouched. Research / paper only.
 */
import type { CryptoStrategySpec } from "./spec";

export const SEARCH_PROFILES = ["standard", "defensive"] as const;
export type SearchProfile = (typeof SEARCH_PROFILES)[number];
export const DEFAULT_SEARCH_PROFILE: SearchProfile = "standard";
export const CRYPTO_DEFENSIVE = "CRYPTO_DEFENSIVE";

export const DEFENSIVE_STOP_PCT_MIN = 0.08;
export const DEFENSIVE_STOP_PCT_MAX = 0.2;
export const DEFENSIVE_MAX_DD_MIN = -0.2;
export const DEFENSIVE_MAX_DD_MAX = -0.1;
export const DEFENSIVE_MAX_DD_STEPS = [-0.1, -0.12, -0.15, -0.18, -0.2] as const;
/** Wider (fee-drag-reducing) defensive grids: slower cadence, longer holds, fatter turnover band, whipsaw controls. Stops stay mandatory and inside [0.08, 0.20]. */
export const DEFENSIVE_STOP_PCT_STEPS = [0.08, 0.1, 0.12, 0.15, 0.18, 0.2] as const;
export const DEFENSIVE_REBALANCE_VALUES = [168, 240, 336] as const;
export const DEFENSIVE_MIN_HOLD_VALUES = [72, 120, 168, 240] as const;
export const DEFENSIVE_MIN_REBALANCE_DELTA_STEPS = [0.1, 0.15, 0.2, 0.25] as const;
export const DEFENSIVE_REGIME_EXIT_BUFFER_STEPS = [0, 0.02, 0.04, 0.06] as const;
export const DEFENSIVE_COOLDOWN_BARS_STEPS = [0, 24, 48, 72, 120, 168] as const;
/** Defensive exploration of the cross-sectional breadth gate (`regimeFilter.breadthThreshold`, breadth_720h; null = no breadth gate) and of concentration. */
export const DEFENSIVE_BREADTH_THRESHOLD_VALUES: readonly (number | null)[] = [null, 0.3, 0.4, 0.5, 0.6];
export const DEFENSIVE_TOP_K_MIN = 2;
export const DEFENSIVE_TOP_K_MAX = 5;
export const DEFENSIVE_REGIME_FEATURES = ["btc_trend_168h", "btc_trend_720h", "btc_dd_720h"] as const;
/** Features that measure raw risk: a defensive term on them must carry a negative weight (prefer LOW volatility). */
export const NEGATIVE_ONLY_FEATURES = ["vol_168h", "downside_vol_168h"] as const;

const TOL = 1e-9;
const within = (x: number | null | undefined, lo: number, hi: number): boolean => typeof x === "number" && Number.isFinite(x) && x >= lo - TOL && x <= hi + TOL;

export const isSearchProfile = (x: unknown): x is SearchProfile => typeof x === "string" && (SEARCH_PROFILES as readonly string[]).includes(x);

/** Every defensive-profile violation of `spec` (empty = compliant). Pure. */
export function defensiveSpecProblems(spec: CryptoStrategySpec): string[] {
  const out: string[] = [];
  if ((spec.riskOffBtcWeight ?? 0) !== 0) out.push("riskOffBtcWeight-must-be-0");
  if ((spec.btcCoreWeight ?? 0) !== 0) out.push("btcCoreWeight-must-be-0");
  if (spec.stop.mode !== "fixed" && spec.stop.mode !== "trailing") out.push("stop-mode-must-be-fixed-or-trailing");
  if (!within(spec.stop.pct, DEFENSIVE_STOP_PCT_MIN, DEFENSIVE_STOP_PCT_MAX)) out.push("stop-pct-outside-0.08-0.20");
  const r = spec.regimeFilter;
  if (r.enabled !== true) out.push("regimeFilter-must-be-enabled");
  if (!(DEFENSIVE_REGIME_FEATURES as readonly string[]).includes(r.feature)) out.push("regimeFilter-feature-not-defensive");
  const breaker = within(r.maxBtcDrawdown720h, DEFENSIVE_MAX_DD_MIN, DEFENSIVE_MAX_DD_MAX);
  const ddFilter = r.feature === "btc_dd_720h" && within(r.threshold, DEFENSIVE_MAX_DD_MIN, DEFENSIVE_MAX_DD_MAX);
  if (!breaker && !ddFilter) out.push("maxBtcDrawdown720h-missing-or-outside-0.10-0.20");
  if (r.exitOnRegimeOff !== true) out.push("exitOnRegimeOff-must-be-true");
  for (const t of spec.terms) if ((NEGATIVE_ONLY_FEATURES as readonly string[]).includes(t.feature) && !(t.weight < 0)) out.push(`positive-weight-on-${t.feature}`);
  return out;
}

export function assertDefensiveSpec(spec: CryptoStrategySpec): void {
  const problems = defensiveSpecProblems(spec);
  if (problems.length) throw new Error(`${CRYPTO_DEFENSIVE}:${problems.join(",")}`);
}

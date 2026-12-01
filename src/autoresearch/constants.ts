/**
 * Engine-level constants for the autoresearch loop. These live OUTSIDE `StrategySpec` so no
 * mutation can move them: the cost floor, the volatility floor, the holdout firewall, and the
 * dev-cache version. Every value here is checked by `spec.ts`, `columnar.ts`, `evaluator.ts`,
 * `judge.ts`, and `src/autoresearch-cli.ts` (fail closed).
 */
export const MIN_COST_BPS_PER_SIDE = 10;
export const VOL_FLOOR_ANNUALIZED = 0.05;
/** Zone 3: the single sealed holdout. The loop refuses any session, entry, or exit date >= this. */
export const HOLDOUT_START = "2026-08-27";
export const HOLDOUT_END = "2026-11-20";
/** Zone 1: last development session date the loop may ever read. */
export const DEV_LAST_DATE = "2026-08-26";
export const DEV_CACHE_VERSION = 3;
export const TRADING_DAYS_PER_YEAR = 252;

export const AUTORESEARCH_REFUSED_HOLDOUT = "AUTORESEARCH_REFUSED_HOLDOUT";
export const AUTORESEARCH_COST_FLOOR = "AUTORESEARCH_COST_FLOOR";
export const AUTORESEARCH_DEV_CACHE = "AUTORESEARCH_DEV_CACHE";
export const AUTORESEARCH_FORWARD_REFUSED_HOLDOUT = "AUTORESEARCH_FORWARD_REFUSED_HOLDOUT";

/** Data zones: Zone 1 in-loop dev search (strictly before the holdout) or Zone 2 forward days (strictly after it). */
export type DataZone = "dev" | "forward";

/** Throws unless `date` is strictly before the sealed holdout. */
export function assertDevDate(date: string, role: string): void {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error(`${AUTORESEARCH_REFUSED_HOLDOUT}:${role}:invalid-date`);
  if (date >= HOLDOUT_START) throw new Error(`${AUTORESEARCH_REFUSED_HOLDOUT}:${role}:${date}>=${HOLDOUT_START}`);
}

/** Engine cost floor: refuses anything below 10 bps/side (and non-finite values). */
export function assertEngineCost(bps: number): number {
  if (!(typeof bps === "number" && Number.isFinite(bps) && bps >= MIN_COST_BPS_PER_SIDE)) {
    throw new Error(`${AUTORESEARCH_COST_FLOOR}:${String(bps)}<${MIN_COST_BPS_PER_SIDE}`);
  }
  return bps;
}

/**
 * Zone 2: throws unless `date` is a valid ISO date strictly AFTER the sealed holdout end
 * (`> 2026-11-20`). A forward session, entry, or exit can therefore never be a holdout day.
 */
export function assertForwardDate(date: string, role: string): void {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) throw new Error(`${AUTORESEARCH_FORWARD_REFUSED_HOLDOUT}:${role}:invalid-date`);
  if (!(date > HOLDOUT_END)) throw new Error(`${AUTORESEARCH_FORWARD_REFUSED_HOLDOUT}:${role}:${date}<=${HOLDOUT_END}`);
}

/** The date guard for a data zone (dev: `< 2026-08-27`; forward: `> 2026-11-20`). Neither admits a holdout day. */
export function zoneDateGuard(zone: DataZone): (date: string, role: string) => void {
  if (zone === "dev") return assertDevDate;
  if (zone === "forward") return assertForwardDate;
  throw new Error(`AUTORESEARCH_ZONE:${String(zone)}`);
}

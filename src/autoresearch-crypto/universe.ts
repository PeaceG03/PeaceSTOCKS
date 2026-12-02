/**
 * Crypto universes by id. `v1` is the original curated 12-pair universe (config.ts `UNIVERSE`) that the committed
 * crypto ledger (manifest `universeSize` 12) and every recorded trial were researched on; it stays the dev-loop default.
 * `v2` widens it to 26 liquid Coinbase `-USD` spot pairs (all `online`, not trading-disabled, on the public products list
 * when added). It is opt-in and EXPLORATORY: the dev loop / ledger stay on v1 (a v2 dev ledger is a follow-up), and the
 * paper picker / holdout only use v2 when asked explicitly.
 *
 * Survivorship: both lists contain pairs that are listed today only (delistedCoverage "MISSING"). Listing dates are
 * honoured point-in-time per pair through `firstValidBarIndex` + `MIN_HISTORY_HOURS` and the term-feature warm-up: a pair
 * listed mid-window is never eligible before then, and missing bars are never forward-filled.
 *
 * Kept outside config.ts on purpose: config.ts is part of the dev columnar cache key, and v2 does not change v1 bytes.
 */
import { BENCHMARK_PAIR, PAIR_PATTERN, UNIVERSE } from "./config";

export const UNIVERSE_V2 = [
  ...UNIVERSE,
  "DOT-USD",
  "XLM-USD",
  "HBAR-USD",
  "SHIB-USD",
  "SUI-USD",
  "NEAR-USD",
  "APT-USD",
  "ARB-USD",
  "OP-USD",
  "ATOM-USD",
  "FIL-USD",
  "ETC-USD",
  "ICP-USD",
  "POL-USD",
] as const;

export const UNIVERSE_IDS = ["v1", "v2"] as const;
export type UniverseId = (typeof UNIVERSE_IDS)[number];

export function resolveUniverse(id: unknown): readonly string[] {
  if (id === "v1") return UNIVERSE;
  if (id === "v2") return UNIVERSE_V2;
  throw new Error(`CRYPTO_UNIVERSE:unknown:${String(id).slice(0, 16)}`);
}

/** Fails closed on a malformed, duplicated, or benchmark-less universe (checked at module load). */
export function assertUniverse(pairs: readonly string[]): void {
  if (!pairs.includes(BENCHMARK_PAIR)) throw new Error("CRYPTO_UNIVERSE:no-benchmark");
  if (new Set(pairs).size !== pairs.length) throw new Error("CRYPTO_UNIVERSE:duplicate");
  for (const p of pairs) if (!PAIR_PATTERN.test(p)) throw new Error("CRYPTO_UNIVERSE:pattern");
}
assertUniverse(UNIVERSE);
assertUniverse(UNIVERSE_V2);

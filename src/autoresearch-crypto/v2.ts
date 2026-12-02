/**
 * The OPT-IN v2 crypto research track: 26 liquid Coinbase `-USD` pairs (universe.ts `UNIVERSE_V2`), a separate ledger
 * `autoresearch-crypto-v2-ledger/`, a separate GitHub Actions cache. Same loop, judge and gates as v1 (objective
 * `excessBtcSharpe`; deflated Sharpe >= 0.5; Holm p <= 0.5; 50 bps per side default and >= 35 floor; delay >= 1 bar;
 * untraded-end penalty >= 50 bps), same dev window `2024-06-01..2026-08-26`; the sealed holdout `2026-08-27..2026-11-20`
 * is never fetched, cached or evaluated here. Delisted coverage MISSING, survivorship disclosed.
 *
 * Point-in-time listing: a pair listed mid-window has `firstValidBarIndex` > 0 and is never eligible before
 * `firstValidBarIndex + MIN_HISTORY_HOURS (168h)` or before its term features are finite (longest lookback); missing
 * bars are never forward-filled (validMask 0, NaN). v1 files (config.ts, coinbase-client.ts, columnar-cache.ts,
 * sync-cli.ts, autoresearch-crypto-ledger/) are untouched: v2 reuses their exported functions.
 */
import { CRYPTO_LEDGER_MANIFEST, type CryptoLedgerProfile } from "./ledger";
import { DEFAULT_COST_BPS_PER_SIDE, MIN_COST_BPS_PER_SIDE, MIN_EXECUTION_DELAY_BARS } from "./config";
import { GATE_MAX_HOLM_P, GATE_MIN_DEFLATED_SHARPE } from "./judge";
import { UNIVERSE_V2 } from "./universe";

export const CRYPTO_V2_LEDGER_REL = "autoresearch-crypto-v2-ledger";
export const CRYPTO_V2_UNIVERSE_SIZE = UNIVERSE_V2.length;
/** Prefix of the v2 dev cache key (never shares a key with `autoresearch-crypto-v1-...`). */
export const CRYPTO_V2_CACHE_KEY_PREFIX = "autoresearch-crypto-v2-v1";

export const CRYPTO_V2_LEDGER_MANIFEST = {
  ...CRYPTO_LEDGER_MANIFEST,
  universeSize: CRYPTO_V2_UNIVERSE_SIZE,
  universeVersion: "v2",
  primaryObjective: "excessBtcSharpe",
  costBpsPerSide: DEFAULT_COST_BPS_PER_SIDE,
  executionDelayBars: MIN_EXECUTION_DELAY_BARS,
  minDeflatedSharpe: GATE_MIN_DEFLATED_SHARPE,
  maxHolmAdjustedP: GATE_MAX_HOLM_P,
  pointInTimeEligibility: "firstValidBarIndex+MIN_HISTORY_HOURS+term-lookback; no forward-fill",
} as const;

if (CRYPTO_V2_LEDGER_MANIFEST.minCostBpsPerSide !== MIN_COST_BPS_PER_SIDE || CRYPTO_V2_LEDGER_MANIFEST.costBpsPerSide !== 50) throw new Error("CRYPTO_V2:cost-defaults");

export const CRYPTO_V2_LEDGER_PROFILE: CryptoLedgerProfile = { rel: CRYPTO_V2_LEDGER_REL, universeSize: CRYPTO_V2_UNIVERSE_SIZE, manifest: CRYPTO_V2_LEDGER_MANIFEST };

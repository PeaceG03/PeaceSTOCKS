# autoresearch-crypto-v2-ledger/

Append-only, hash-chained trial log for the **opt-in v2 crypto** dev search: the same research loop, judge and gates as the v1
crypto track (docs/AUTORESEARCH_CRYPTO.md) on a wider **26-pair** liquid Coinbase `-USD` universe
(`src/autoresearch-crypto/universe.ts` `UNIVERSE_V2`; the first 12 pairs are the v1 universe). Strictly separate from
`autoresearch-crypto-ledger/` (v1, 12 pairs, untouched), `research-ledger/`, `autoresearch-ledger/` and
`autoresearch-intraday-ledger/`; this track never reads or writes any of them.

- `manifest.json`: static stamps: `universeSize: 26`, `universeVersion: "v2"`, venue, dev window `2024-06-01..2026-08-26`, sealed
  holdout window `2026-08-27..2026-11-20` (never fetched, cached or evaluated), `heldOutEvaluated: false`,
  `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`, `costBpsPerSide: 50` (default; floor 35 via `minCostBpsPerSide`),
  `executionDelayBars: 1`, `minDeflatedSharpe: 0.5`, `maxHolmAdjustedP: 0.5`, `primaryObjective: "excessBtcSharpe"`.
  Must equal the engine's `CRYPTO_V2_LEDGER_MANIFEST` (`src/autoresearch-crypto/v2.ts`) exactly.
- `trials.jsonl`: one aggregate-only trial per line (`EXPLORATORY_KEEP` / `EXPLORATORY_REVERT` / `EXPLORATORY_REJECT_GATE`, never
  PROVEN), `universeSize: 26`, `cumulativeSearchTrials = trialSeq + 1` (never reset), no pair symbols, prices, candles, per-pair
  PnL, or trade lists. Empty at creation.
- `trials.jsonl.head`: `{trialSeq, hash}` of the tip (created with the first trial line).
- `promoted.jsonl`: reserved for a future forward tracker; must stay empty.

Point-in-time listing: a pair listed mid-window is never eligible before `firstValidBarIndex + 168h` (plus its term lookbacks);
there is no backfill and no forward-fill of missing bars. Delisted pairs are MISSING; every result carries survivorship bias and
is exploratory, never proven.

Verified on every push by `src/autoresearch-crypto-v2-ledger-check.ts origin/main` (tests.yml; checks the v1 and v2 ledgers).
The `autoresearch-crypto-v2.yml` workflow (manual dispatch only) writes only to a `$RUNNER_TEMP` copy and uploads new lines as an
artifact; committing them is a separate reviewed PR.

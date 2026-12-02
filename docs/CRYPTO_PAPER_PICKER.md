# Crypto paper picker and one-shot sealed holdout

**PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS.**

This adds, for the crypto track only, (1) a paper picker that turns a frozen exploratory candidate into a BUY / SELL / HOLD /
STOP_EXIT pick sheet from live **public** Coinbase Exchange 1h candles, and (2) a one-shot evaluator of the sealed crypto holdout.
Nothing here places, routes or simulates a live order, reads an API key, touches R2 or Massive, or upgrades a status.
Delisted coverage is `MISSING` and survivorship is disclosed everywhere (`delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`).

## Candidates (frozen)

| id | trialSeq | dev run | strategy hash | default universe | unseal token |
|---|---|---|---|---|---|
| `crypto_seq364` (default) | 364 | 46812960974 | `08ad3ce7…3678` | v1 (12 pairs) | `UNSEAL-CRYPTO-08AD3CE7` |
| `crypto_seq100` | 100 | 46801470339 | `bc184b4d…e64f` | v1 (12 pairs) | `UNSEAL-CRYPTO-BC184B4D` |
| `crypto_seq387` | 387 | 46986859000 | `e29c602a…0835` | v1 (12 pairs) | `UNSEAL-CRYPTO-E29C602A` |
| `crypto_v2_seq390` | 390 | 46990942110 | `ae471fa3…15e4` | v2 (26 pairs) | `UNSEAL-CRYPTO-AE471FA3` |

Specs are copied verbatim from the dev-ledger artifacts and re-verified with `hashCryptoSpec` at module load. All were
`EXPLORATORY_REJECT_GATE` in dev (they did not clear the DSR / Holm gates). They are tracked as exploratory hypotheses
(`paperOnly`, `proven: false`, `PAPER_SHADOW_ONLY`). A custom spec is allowed only with `--spec-file` **and** `--expected-strategy-hash`.

`crypto_seq387` (240h rebalance, top-3 equal weight, positive scores only, `riskOffBtcWeight: 0.5`: while the BTC regime filter is risk-off it holds a 50% BTC sleeve
instead of going to cash) was the best exploratory trial of the fresh dev search (dev excess-BTC Sharpe about 0.98, but deflated Sharpe 0.03 and Holm p 1, so it
failed the gates). It is stamped `exploratory: true`, `proven: false`, `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`, `defaultUniverse: "v1"`
(the 12-pair dev universe it was found on); the opt-in `--universe v2` (26 pairs) is still allowed. Its unseal token is derived from the hash by `unsealTokenFor`.
It is selectable in `crypto-paper-picker.yml` and `autoresearch-crypto-holdout.yml`; the holdout stays one-shot, never dispatched without Auditor approval.

`crypto_v2_seq390` is the best exploratory trial of the first 26-pair v2 dev search (run 46990942110; trialSeq 390; hash `ae471fa37eea7f5d9a773dad9e17fa51fef4067cfbdcb5f951ee5b7e812415e4`).
It uses a slow 240h cadence, top-3 equal weight, positive scores only, rank hysteresis 6, a 336h min-hold, and `riskOffBtcWeight: 0.5`.
Dev excess-BTC Sharpe was about 1.55, but deflated Sharpe was about 0.12 and Holm p was 1, so it failed the gates (`EXPLORATORY_REJECT_GATE`).
It is stamped `exploratory: true`, `proven: false`, `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`, and `defaultUniverse: "v2"`.
The paper picker and the one-shot holdout both resolve it to the 26-pair v2 universe unless `--universe` overrides. Its unseal token is `UNSEAL-CRYPTO-AE471FA3`
(from `unsealTokenFor`). It is selectable in both workflows; the holdout stays one-shot and must not be dispatched without Auditor approval. Default cost is 50 bps/side and `execution_delay_bars` is 1.

## Honest gates (unchanged)

`excessBtcSharpe` stays the objective, DSR >= 0.5 and Holm p <= 0.5 stay the gates, and **50 bps per side is the default
everywhere**. Cost below 35 is refused. A cost in [35, 50) is accepted only with the explicit `--cost-sensitivity-only` flag
(`cost_sensitivity_only` workflow input) and is then stamped `costSensitivityOnly: true` on the sheet, summary, ledger entry and
holdout report; it is never a default and never a headline result. Fills are delayed >= 1 bar, the untraded-end penalty is >= 50 bps.

## Paper picker (`src/crypto-paper-picker/`)

* **Scanner** (`scanner.ts`): `GET https://api.exchange.coinbase.com/products/<PAIR>-USD/candles` only (strict URL allowlist, `redirect: "error"`,
  `Accept` + `User-Agent` headers only, polite rate limit, 429 / 5xx retries honouring `Retry-After`). It fetches a trailing window up to the latest
  **completed** UTC hour; a row for the in-progress hour is dropped, never used. Candles are strictly validated (shared client parser); anything malformed, a
  missing / stale BTC bar at the as-of bar, or too few valid pairs **fails closed**. Optional `--cache-dir` (outside the repo, 0700 / 0600; reused rows are
  re-validated). No R2, no dev cache.
* **Engine** (`picker.ts`): the unchanged production simulator replays from fresh USD cash at the paper inception (default `2026-11-21T00:00:00Z`, the first
  bar after the sealed holdout) to the as-of bar through a passive observer; the sheet applies exactly the engine's step-5 decision at the as-of bar
  (`targetWeightsAt`, stops, regime, `minHoldBars`, `rankHysteresis`, `minRebalanceDelta`, risk-off bypass). Orders are paper fills at `open(asOf + 1)`.
  Reasons: `TOP_K_ENTRY`, `REBALANCE`, `STOP_EXIT`, `REGIME_RISK_OFF`, `HYSTERESIS_HOLD`, `MIN_HOLD_LOCK`, `BELOW_REBALANCE_BAND`, plus `NOT_REBALANCE_BAR`,
  `IN_TARGET`, `BTC_CORE`, `RISK_OFF_BTC`, `CARRIED_ORDER`.
  Paper warm-up for a post-holdout as-of date (for example 2026-12-02) reads candles from inside the sealed holdout window (`2026-08-27..2026-11-20`) strictly as feature input only; paper evaluation starts at `2026-11-21` or later and never reports holdout-period performance.
* **Outputs**: the **private** `pick-sheet-<asOf>.md/.json` (pair names, reference closes, estimated quantity, stop level) and an **aggregate** `summary-<asOf>.json`
  (no pair names or prices). The private folder must be outside the repo (real-path check, 0700, files 0600). Stdout prints only the aggregate summary.
* **Ledger** (`ledger.ts`, template `crypto-paper-ledger/`): append-only `entries.jsonl` + fixed `manifest.json`. `entryHash = sha256(stableJson(entry))`, chained by
  `prevHash`. Idempotent per `(asOfBarUtc, strategyHash)`; a different entry for an existing key is a conflict; out-of-order as-of, tampering, a broken chain, a
  partial last line, stamp edits and pair symbols / price keys are refused. Each entry stores a SHA-256 of the paper holdings; later runs replay the engine and
  fail closed if they do not reproduce a recorded digest.

```
pnpm -s exec tsx src/crypto-paper-picker/cli.ts run --out-dir /tmp/crypto-paper-private [--candidate crypto_seq100] [--notional-usd 10000] [--cost-bps 50]
pnpm -s exec tsx src/crypto-paper-picker/cli.ts verify --ledger-dir crypto-paper-ledger
pnpm -s exec tsx src/crypto-paper-picker/cli.ts check-summary --file summary-....json
```

Workflow `crypto-paper-picker.yml`: `workflow_dispatch` only, `contents: read`, `environment: site`, main only, no secrets. `dry_run=true` (default) never writes a
ledger. `dry_run=false` appends to a **temporary copy** of `crypto-paper-ledger/` and uploads the verified aggregate ledger; it never pushes and never orders. The private
pick sheet stays in `$RUNNER_TEMP` and is never uploaded (a step fails the run if a pick sheet reaches the upload folder). To see the actual picks, run the CLI locally.

## One-shot sealed holdout (`holdout.ts`, `holdout-cli.ts`)

Window `2026-08-27T00:00:00Z .. 2026-11-20T23:00:00Z` with a 1442h warm-up, fetched directly from public Coinbase (no R2, no dev cache). The run is **refused before any
fetch** unless `confirm_unseal` equals `UNSEAL-CRYPTO-<first 8 hex of the strategy hash, upper case>`. The report (`holdout-report.json`) is aggregate-only, passes both
`src/autoresearch-artifact-check.ts` and `src/autoresearch-crypto/artifact-check.ts`, and is stamped `oneShot`, `exploratory`, `proven: false`, `delistedCoverage: "MISSING"`,
`survivorshipDisclosure: true`. Because the shared gates require any `heldOutEvaluated` key to be `false`, the report uses `sealedWindowEvaluated: true` instead.
A positive result is a hypothesis for continued paper tracking only. Workflow `autoresearch-crypto-holdout.yml` is `workflow_dispatch` only and has no secrets.
**Do not dispatch it before the Auditor approves**: the sealed window is evaluated once per candidate.

## `src/autoresearch-crypto/` changes in this PR

* Optional spec keys `btcCoreWeight` (risk-on BTC core sleeve) and `riskOffBtcWeight` (partial risk-off), each in [0, 0.5]. Omitted or 0 canonicalizes to the old form, so
  the seq364 / seq100 hashes are unchanged and the simulator is bit-identical (compared against `origin/main` on 36 runs).
* Slower cadence (`rebalanceEveryBars` 240; 336 already existed) and wider `rankHysteresis` (4, 6); mutator ops `adjust_btc_core`, `adjust_risk_off_btc`; two slow BTC-core seed templates.
* `universe.ts`: opt-in `UNIVERSE_V2` (26 liquid `-USD` pairs, all online on the public products list when added). Point-in-time eligibility is unchanged and tested: a pair
  listed mid-window is never eligible before `firstValidBarIndex` + `MIN_HISTORY_HOURS` (168h) and the longest term lookback, and missing bars are never forward-filled.
* **Limitation (resolved by the v2 dev search below):** `UNIVERSE` (12 pairs) and `CRYPTO_CACHE_VERSION` are unchanged because the committed crypto ledger manifest pins
  `universeSize` 12 and the ledgers are protected; v2 is selectable (`--universe v2`) for the picker / holdout and is exploratory.

## v2 dev search (26 pairs, separate ledger and cache)

The opt-in 26-pair universe now has its own dev search, with **zero change to v1**: `src/autoresearch-crypto/config.ts`, `coinbase-client.ts`, `columnar-cache.ts`, `sync-cli.ts`,
`autoresearch-crypto.yml` and `autoresearch-crypto-ledger/` are byte-identical.

* `autoresearch-crypto-v2-ledger/`: `manifest.json` (`universeSize: 26`, `universeVersion: "v2"`, dev window 2024-06-01..2026-08-26, sealed holdout 2026-08-27..2026-11-20,
  `costBpsPerSide: 50`, `executionDelayBars: 1`, DSR >= 0.5, Holm p <= 0.5, objective `excessBtcSharpe`), an empty `trials.jsonl` and an empty `promoted.jsonl`.
* `src/autoresearch-crypto/v2.ts` (manifest + ledger profile), `v2-sync-cli.ts` (public Coinbase candles for the 26 pairs, dev window only), `v2-cli.ts run` (same loop, judge and
  gates; `universe`/`ledgerProfile` are optional `runCryptoLoop` options that default to v1) and `src/autoresearch-crypto-v2-ledger-check.ts` (verifies **both** the v1 and the v2 ledger,
  append-only against the base; also run in `tests.yml`).
* `.github/workflows/autoresearch-crypto-v2.yml`: `workflow_dispatch` only, no schedule, `permissions: contents: read`, `environment: site`, main-ref guard, no secrets, no `${{ }}`
  inside `run:`, its own cache key (`autoresearch-crypto-v2-v1-...`, keyed on `universe.ts`, `v2-sync-cli.ts` and the shared fetch/parse files), a `$RUNNER_TEMP` copy of the v2 ledger
  (never pushes), aggregate-only artifact checks. **Not dispatched in this PR.**
* Point-in-time: a pair listed mid-window is never eligible before `firstValidBarIndex + 168h` (and its term lookbacks); bars are never forward-filled. Results are exploratory only
  (delisted coverage MISSING, survivorship disclosed), never proven.
* `autoresearch-crypto.yml` is untouched.

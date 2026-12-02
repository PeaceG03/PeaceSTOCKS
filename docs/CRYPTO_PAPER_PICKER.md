# Crypto paper picker and one-shot sealed holdout

**PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS.**

This adds, for the crypto track only, (1) a paper picker that turns a frozen exploratory candidate into a BUY / SELL / HOLD /
STOP_EXIT pick sheet from live **public** Coinbase Exchange 1h candles, and (2) a one-shot evaluator of the sealed crypto holdout.
Nothing here places, routes or simulates a live order, reads an API key, touches R2 or Massive, or upgrades a status.
Delisted coverage is `MISSING` and survivorship is disclosed everywhere (`delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`).

## Candidates (frozen)

| id | trialSeq | dev run | strategy hash | unseal token |
|---|---|---|---|---|
| `crypto_seq364` (default) | 364 | 46812960974 | `08ad3ce7…3678` | `UNSEAL-CRYPTO-08AD3CE7` |
| `crypto_seq100` | 100 | 46801470339 | `bc184b4d…e64f` | `UNSEAL-CRYPTO-BC184B4D` |

Specs are copied verbatim from the dev-ledger artifacts and re-verified with `hashCryptoSpec` at module load. Both were
`EXPLORATORY_REJECT_GATE` in dev (they did not clear the DSR / Holm gates). They are tracked as exploratory hypotheses
(`paperOnly`, `proven: false`, `PAPER_SHADOW_ONLY`). A custom spec is allowed only with `--spec-file` **and** `--expected-strategy-hash`.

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
* **Limitation:** `UNIVERSE` (12 pairs) and `CRYPTO_CACHE_VERSION` are unchanged because the committed crypto ledger manifest pins `universeSize` 12 and the ledgers are protected.
  Dev research on v2 needs a v2 ledger follow-up; here v2 is selectable (`--universe v2`) for the picker / holdout only and is exploratory.
* `autoresearch-crypto.yml` is untouched.

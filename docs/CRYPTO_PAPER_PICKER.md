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
| `crypto_v2_def_seq308` | 308 | 47007048557 | `77b6f920…57a8` | v2 (26 pairs) | none (not eligible for the spent holdout) |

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

`crypto_v2_def_seq308` is the best exploratory trial of the first `profile=defensive` 26-pair v2 dev search run **after** the anti-whipsaw controls (run 47007048557; trialSeq 308; hash
`77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8`). Spec, verbatim from the artifact: terms `breakout_336h` +0.75, `rel_btc_168h` -0.5, `vol_168h` -0.5; top-3 equal weight (cap 0.4);
336h cadence, `minRebalanceDelta` 0.2, `minHoldBars` 240, `rankHysteresis` 0; regime = `btc_dd_720h` >= -0.12 AND the -0.10 BTC drawdown breaker, `exitOnRegimeOff`, `regimeExitBuffer` 0.04,
`regimeCooldownBars` 48; 10% trailing stop with `stopCooldownBars` 72; **no BTC sleeve (risk-off is 100% cash)**. Dev window (2024-06-01..2026-08-26, 50 bps/side, delay 1): total return **+128.86%** net (BTC +15.10%,
equal-weight -24.99%), **netSharpe 1.914**, **excessBtcSharpe +0.934**, excessEwSharpe +0.998, **maxDD 16.34%**, **4/5 folds** positive, mean invested weight 32.4%, annualized turnover 24.9, total cost fraction 17.7%,
rawP 0.132, **deflated Sharpe 0.037 and Holm p 1, so it FAILED the DSR / Holm gates** (`EXPLORATORY_REJECT_GATE`; 0 KEEP across the 400 trials; 18 trials tie on this exact dev path, this is the first by trialSeq).
It is a research hypothesis only: `exploratory: true`, `proven: false`, `paperOnly`, `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`, `defaultUniverse: "v2"`. It is tracked **strictly forward on
paper (as-of / inception >= 2026-11-21 only)** and is **not eligible for the sealed 2026-08-27..2026-11-20 holdout** (that window is spent): `holdoutEligible: false` makes the holdout refuse it before any fetch,
and it is not listed in `autoresearch-crypto-holdout.yml`. It is selectable in `crypto-paper-picker.yml` only. Default cost is 50 bps/side and `execution_delay_bars` is 1. The same run cut the median total cost
fraction of the 400 defensive trials from 31.97% (run 47002943887) to 16.23% and the median annualized turnover from 44.8 to 22.7.

### Discarded false KEEP on run 47013054606 (unearned N=1 DSR / Holm)

A later `profile=defensive` v2 dev search (run **47013054606**) re-seeded this exact spec as defensive seed 0 on a **fresh temp copy** of the empty committed
v2 ledger (`existingLedgerCount = 0`). TrialSeq 0 was therefore judged at `cumulativeSearchTrials = 1`. Path metrics were bit-identical to run 47007048557 seq 308
(+128.86% net, netSharpe 1.914, excessBtcSharpe +0.934, maxDD 16.34%, 4/5 folds), but at N=1 the deflated Sharpe was 0.867 and Holm p was 0.132, so the trial was
logged `EXPLORATORY_KEEP` and written as `championStrategyHash = 77b6f920…57a8`. **This KEEP is unearned and discarded.** The same path at trialSeq 308 of 400
(run 47007048557) had already failed DSR (0.037) and Holm (p = 1), and 28 later tied-path mutants in run 47013054606 also failed those gates once N was larger.
No status is upgraded; the candidate remains exploratory / paper-forward only (`proven: false`, `heldOutEvaluated: false`, `delistedCoverage: "MISSING"`). The spent
`2026-08-27..2026-11-20` holdout was not opened.

Remediation: `seq 308` was **removed from defensive seed 0** (no defensive seed may re-use a prior dev winner or any registered candidate hash), and the v2 CLI / workflow
now enforce **`V2_PRIOR_TRIALS_FLOOR = 1600`** (the four completed 400-trial v2 dev runs: `46990942110`, `47002943887`, `47007048557`, `47013054606`). On a fresh temp
ledger, `cumulativeSearchTrials` starts at 1601, never 1. `--prior-trials` below 1600 is refused. Judge thresholds themselves are unchanged (DSR >= 0.5, Holm p <= 0.5).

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

## Spent holdout window and the defensive search profile

**The `2026-08-27..2026-11-20` crypto holdout window is now SPENT.** The one-shot sealed holdout for `crypto_v2_seq390` (strategy hash `ae471fa3…15e4`, 26-pair v2 universe,
50 bps/side, 1-bar delay) ran as workflow run **46996231285** and returned `EXPLORATORY_HOLDOUT_NO_SUPPORT`: total return **-31.58%** versus BTC buy-and-hold **-25.95%**,
`excessBtcSharpe` **-1.161** (net Sharpe -3.64, max drawdown 34.8%, 20 trades, excess-vs-BTC PSR 0.28, 2 of 4 months positive). It is an aggregate-only result; the candidate is
not promoted and stays exploratory (`proven: false`, delisted coverage MISSING, survivorship disclosed).

Consequences, none of which relax any gate:

* The sealed window can never be used again as an out-of-sample test. Any strategy tuned after reading that result (including everything in the defensive profile below) has seen it.
* A new defensive strategy must therefore prove itself **only** on (1) the dev window (`2024-06-01..2026-08-26`, through the normal budget-capped, gate-judged search; DSR >= 0.5,
  Holm p <= 0.5, objective `excessBtcSharpe`, 50 bps/side default cost, delay >= 1 bar) and (2) **strictly forward live paper tracking from `2026-11-21` onward**
  (`>= 2026-11-21`, the paper inception; candles inside the spent window are used only as feature warm-up, never as performance).
* No new holdout is created or "re-sealed" here; a fresh sealed window would need its own pre-registration and Auditor approval.

### Opt-in defensive profile (`--profile defensive`, default `standard`)

Added without changing any hash, ledger, cache key or default behaviour (all four frozen candidates keep their exact hashes; a simulator run with the new fields omitted or false is
bit-identical to before):

* **Dual bear-regime circuit breaker.** `regimeFilter.maxBtcDrawdown720h` (optional, `[-0.30, -0.02]`): AND-gate on top of the trend / breadth gate. Whenever `btc_dd_720h` is below it
  (or missing) the regime is strictly RISK_OFF even if `btc_trend_168h` bounces. Omitted from the canonical spec when null.
* **Immediate regime-off exit.** `regimeFilter.exitOnRegimeOff` (optional boolean): a risk-off bar queues the risk-off target (cash) at once. It still honours the exact execution delay
  (fill at the open of `t+1`) and the 50 bps/side fee, and, like a stop exit, overrides `rebalanceEveryBars`, `minHoldBars` and the turnover band. An identical in-flight order is never
  re-delayed. Omitted from the canonical spec when false. The paper picker reflects both: `regime`, `drawdownBreaker` and `regimeExit` on the private sheet and the
  `REGIME_RISK_OFF_EXIT` action reason (the aggregate summary schema is unchanged).
* **Two causal defensive features** (bars `<= t` only, NaN during warm-up, never forward-filled): `downside_vol_168h` (7-day realized downside semideviation of hourly returns,
  negative returns only) and `drawdown_336h` (`close[t] / max(close[t-335..t]) - 1`, `<= 0`). The standard profile never proposes them, so its RNG stream is unchanged.
* **Defensive search profile.** `SearchProfile = "standard" | "defensive"` (`defensive.ts`). In `defensive`, `assertDefensiveSpec` runs on every seed and every generated candidate:
  `riskOffBtcWeight === 0` (100% cash in bear regimes) and `btcCoreWeight === 0`; stop mode `fixed` / `trailing` with `pct` in `[0.08, 0.20]`; regime filter enabled on
  `btc_trend_168h` / `btc_trend_720h` (or `btc_dd_720h`) with `maxBtcDrawdown720h` in `[-0.20, -0.10]` and `exitOnRegimeOff: true`; any `vol_168h` / `downside_vol_168h` term has a
  **negative** weight. Eight defensive seed templates live in `seeds.ts` (`DEFENSIVE_SEED_TEMPLATES`). `v2-cli.ts run --profile <standard|defensive>` and a `profile` choice input in
  `autoresearch-crypto-v2.yml` (default `standard`; passed through `env:`, zero secrets, still `workflow_dispatch` only) select it. **Not dispatched in this PR.**

### Whipsaw and fee-drag controls (opt-in, strictly causal, zero-drift defaults)

The first defensive 26-pair v2 dev search (run 47002943887, 400 trials, 0 keep / 0 revert / 400 reject) paid a **median fee drag of 31.97%** of equity across all 400 trials
(`totalCostFraction`), so the defensive profile now has anti-whipsaw controls. Every one is optional; omitted / `0` / `null` is canonically dropped, so every existing spec hash
(all four frozen candidates included) and every simulator output is bit-identical to before:

* `regimeFilter.regimeExitBuffer` (Schmitt trigger, `[0, 0.1]`): risk-OFF stays instant (`indicator < threshold`, or `btc_dd_720h < maxBtcDrawdown720h`, or the breadth gate); coming back
  risk-ON from a risk-off prior bar needs `indicator >= threshold + buffer` and, with the breaker set, `btc_dd_720h >= maxBtcDrawdown720h + buffer`.
* `regimeFilter.regimeCooldownBars` (integer, `[0, 720]`): after an ON -> OFF flip at bar `t` the regime stays OFF for bars `t .. t + N - 1` (a re-flip inside the cooldown does not extend it).
  Both regime controls fold forward from the start of the feature grid (state starts OFF), so bar `t` reads only bars `<= t`; the picker and the simulator share the same series.
* `stopCooldownBars` (integer, `[0, 720]`, needs a stop): a pair stopped out at bar `t` is not re-bought on any rebalance signal at bars `t .. t + N - 1`; other pairs trade normally.
* The defensive profile may explore `regimeExitBuffer` {0, .02, .04, .06}, `regimeCooldownBars` / `stopCooldownBars` {0, 24, 48, 72, 120, 168}, stops {.08, .10, .12, .15, .18, .20} (still mandatory,
  never `none`), cadence {168, 240, 336}, `minHoldBars` {72, 120, 168, 240} and `minRebalanceDelta` {.10, .15, .20, .25} via the new defensive-only ops `adjust_regime_exit_buffer`,
  `adjust_regime_cooldown`, `adjust_stop_cooldown`. The standard profile never proposes or mutates them (its RNG stream is unchanged). All `assertDefensiveSpec` invariants are unchanged.
* `exitOnRegimeOff: true` together with `riskOffBtcWeight > 0` is now refused at validation (a partial BTC sleeve would churn on every risk-off bar).
* With `exitOnRegimeOff`, orders still in flight that the risk-off target no longer wants (a stale pending buy of an all-cash book at `executionDelayBars >= 2`) are cancelled; stop exits are never
  cancelled. At the default delay of 1 nothing but stop exits can be pending on that bar, so behaviour there is unchanged.

No gate, cost floor or delay floor changed (`judge.ts` is untouched). Nothing here re-opens the spent `2026-08-27..2026-11-20` holdout.

### Defensive-profile features, breadth / concentration exploration and the re-entry guard (PR #179)

* Four new strictly causal, defensive-profile-only features (valid in any spec; the standard profile never proposes them, so its feature pool, seeds and RNG streams are unchanged): `rel_btc_336h` and
  `rel_btc_720h` (`mom_h(pair) - mom_h(BTC)`, the same simple-return convention as `rel_btc_24h` / `rel_btc_168h`), `breakout_720h` (the `breakout_336h` formula over 720 bars) and
  `downside_adj_mom_336h` (`mom_336h / (downside_vol_168h x sqrt(336))`, the `vol_adj_mom_*` scaling and `> 0` guard, NaN otherwise). Every window is <= 720h, inside the 1,440h embargo.
* The defensive profile explores the breadth gate (`regimeFilter.breadthThreshold`, on `breadth_720h`) in {off, 0.3, 0.4, 0.5, 0.6} and `topK` in {2, 3, 4, 5} (the per-name cap is lifted just enough that the book stays investable).
  All `assertDefensiveSpec` invariants are unchanged. The 8 defensive seeds are diverse breakout / relative-strength / downside-adjusted / residual-momentum / residual-trend books (seed 0 is a principled residual+trend book, **not** a re-seeded copy of seq 308) (topK 2..5, equal and inverse-vol,
  240h and 336h cadence, 10-18% fixed / trailing stops, buffers, cooldowns, one breadth-gated seed).
* Spec guard: `maxBtcDrawdown720h + regimeExitBuffer > 0` is refused (`btc_dd_720h` is never above 0, so the risk-on bar could never be reached again); the boundary `== 0` is allowed. The same refusal applies when the
  regime feature itself is `btc_dd_720h` and `threshold + regimeExitBuffer > 0`.

## Sealed pre-2024 bear-market back-holdout (v3, opt-in, one-shot)

A second, **fully uncontaminated** out-of-sample window for frozen crypto candidates: `2021-01-01T00:00:00Z .. 2024-05-31T23:00:00Z` (3.42 years, 1,247 days, 29,928 hourly bars) after a 1,464h feature
warm-up that starts `2020-11-01T00:00:00Z` (all 720h / 1,440h features are 100% warmed up at the first evaluated bar). It includes the **whole 2022 bear market**.

* **Zero overlap.** The last evaluated bar is the hour right before the dev window starts (`2024-06-01T00:00:00Z`), and the spent forward holdout (`2026-08-27..2026-11-20`) is two years later. Nothing in v3 reads,
  fetches or evaluates either of them (`v3-config.ts` fails closed at module load if the arithmetic ever drifts). The v1 / v2 dev firewall (`assertDevMs`) is unchanged and still refuses every v3 bar.
* **Where it lives.** `src/autoresearch-crypto/v3-config.ts` (window constants, the existing 26-pair v2 universe read-only, stamps), `v3-sync-cli.ts` (read-only public Coinbase sync + the dedicated v3 cache
  format), `back-holdout.ts` / `back-holdout-cli.ts` (the one-shot evaluation) and `.github/workflows/autoresearch-crypto-back-holdout.yml` (dispatch-only, never scheduled, zero secrets, 30-minute timeout, report only
  under `$RUNNER_TEMP`). The six v1 / v2 cache-key files (`config.ts`, `coinbase-client.ts`, `columnar-cache.ts`, `sync-cli.ts`, `universe.ts`, `v2-sync-cli.ts`) and `judge.ts` are not modified: v3 only imports their pure
  helpers, so the v1 and v2 dev cache keys stay byte-identical. The v3 cache key is its own: `autoresearch-crypto-v3-pre2024-v1-<hash of v3-config.ts, v3-sync-cli.ts, universe.ts, coinbase-client.ts, columnar-cache.ts>`.
* **Late-listed pair causality.** Several of the 26 pairs (e.g. SUI, APT, ARB, OP, NEAR, ICP, POL) listed on Coinbase after `2020-11-01`. A chunk before a pair's first candle is an empty reply: those bars are stored as
  missing (`NaN`, `validMask` 0), never zero-filled, forward-filled or back-filled, so the pair is **uninvestable until `minHistoryBars` (168) valid bars exist** and no feature can read the future. A pair with no candle
  at all in the window is dropped from the cache (counted, not named). The sync still fails closed unless BTC-USD (benchmark / regime anchor) is >= 99.5% complete and >= 8 pairs are investable at `2021-01-01`.
  Aggregate coverage counts only are logged and reported (`pairsWithAnyData`, `pairsWithoutData`, `pairsListedAfterWarmupStart`, `pairsActiveAtEvalStart` = `pairsActiveAt2021Start`, `pairsActiveAtEvalEnd` =
  `pairsActiveAt2024End`, `btcMissingBarsInEval`); never pair names.
* **Allowlist and token.** `BACK_HOLDOUT_CANDIDATES` is initially only `crypto_v2_def_seq308` (`77b6f9203681d45d2d1c70560277ea61977e740211446d4cd6af3ebd1f7057a8`), which requires the exact token
  `UNSEAL-CRYPTO-PRE2024-77B6F920` (distinct from the forward-holdout token form). `assertBackHoldoutRequest` refuses an unknown candidate, a missing / wrong token, `costBps < 50` (35..49 only as the explicit
  `costSensitivityOnly` view, never below 35), `executionDelayBars < 1`, and any `--out` / `--cache-dir` that resolves inside the repo (`assertOutsideRepoReal`, symlinks resolved) **before** any fetch, cache read or
  simulation. The workflow repeats the candidate / token / floor checks in its first step, before checkout, cache restore and sync, so a bad token does zero fetches.
* **What it runs.** The unchanged production engine `simulateCryptoWindow` over `[2021-01-01T00:00:00Z, 2024-05-31T23:00:00Z]` with fresh USD cash at the first evaluated bar (50 bps per side by default, delay 1 bar,
  50 bps untraded-end penalty). No pre-eval return and no bar after `2024-05-31T23:00:00Z` can enter the score.
* **What it reports (aggregate-only).** Full window: `totalReturnNet`, `btcBenchmarkTotalReturn`, `ewBenchmarkTotalReturn`, `netSharpe`, `excessBtcSharpe`, `excessEwSharpe`, `maxDrawdown`, `meanInvestedWeight`,
  `annualizedTurnover`, `totalCostFraction`, `rawP`, `tradeCount`, `stopExitCount`, `regimeOffBarFraction`; and an **annual breakdown** (`2021`, `2022` = the bear market, `2023`, `2024` = Jan-May) with strategy / BTC /
  equal-weight return, strategy and BTC max drawdown, `excessBtcSharpe` and `meanInvestedWeight` per calendar year. No pair names, prices, series or individual trade timestamps; the report passes both aggregate-only
  checkers (`src/autoresearch-artifact-check.ts`, `src/autoresearch-crypto/artifact-check.ts`) and its own `back-holdout-cli.ts check`.
* **Honest verdict.** `EXPLORATORY_BACK_HOLDOUT_SUPPORT` only if `excessBtcSharpe > 0` AND `rawP <= 0.05` AND `totalReturnNet > 0` AND `maxDrawdown <= 0.35`; otherwise
  `EXPLORATORY_BACK_HOLDOUT_NO_SUPPORT`. Always `proven: false`, `liveReady: false`, `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`.
* **One-shot policy.** Once this window has been opened for a candidate (`spentForTuning: true` in the report) `2021-01-01..2024-05-31` is **spent for tuning**: it may never be used to select, tune, re-seed or
  mutate anything. Another candidate may only be added to the allowlist by a reviewed PR, and a positive result is a hypothesis for continued paper tracking only. The daily `crypto_v2_def_seq308` paper tracker is untouched.

## Built-in 7-strategy roster and the forward paper arena (PAPER / RESEARCH ONLY)

PeaceSTOCKS holds several strategy families and stress-tests and forward-tracks all of them with the same unchanged engine. Nothing here is proven,
nothing is live-ready, there are zero live orders, and delisted coverage stays MISSING (the 26-pair universe is survivorship-biased).

### Roster (`ARENA_ROSTER`)

| Candidate | Hash | Idea | Risk-on book | Bear regime |
| --- | --- | --- | --- | --- |
| `crypto_v2_def_seq308` | `77b6f920…57a8` (unchanged) | dev-search winner (breakout, low vol, defensive profile) | top-3 equal-weight sleeve | 100% cash |
| `crypto_btc_trend_cash` | `be8dae3d…d9d0` | simple BTC trend + cash-safe | 100% BTC (`btcCoreWeight` 1), no alts | 100% cash (`btc_dd_720h` -0.15, breaker -0.15, exit buffer 0.05, cooldown 72, 15% trailing stop) |
| `crypto_btc_core_def_alts` | `2c2151f4…39a1` | BTC core + defensive low-vol / breakout alts | 50% BTC + 50% in 3 alts (`breakout_336h` +0.75, `vol_168h` -0.5, inverse-vol, cap 0.4) | 100% cash (`btc_dd_720h` -0.12, breaker -0.12, exit buffer 0.04, cooldown 48, 12% trailing stop) |
| `crypto_dual_mom_majors` | `2fb96eae…42c3` | slow dual momentum (absolute + relative to BTC), downside-vol aware | positive-score top-3 (`breakout_720h` +0.5, `rel_btc_720h` +0.5, `downside_vol_168h` -0.5, inverse-vol, cap 0.4) | 100% cash (`btc_dd_720h` -0.15, breaker -0.15, breadth gate 0.4, 15% trailing stop) |

The three new candidates (plus the weekly cadence variant below) are fixed a-priori (`origin: "PRINCIPLED_PRIOR"`, `devDecision: "NOT_DEV_TUNED"`, `trialSeq`/`sourceRunId` null): no dev search ever scored or selected them,
all rebalance every 336 bars with `minHoldBars` 240 and `minRebalanceDelta` 0.2 (low turnover), `defaultUniverse: "v2"`, `proven: false`, `delistedCoverage: "MISSING"` and
`holdoutEligible: false` (the 2026-08-27..2026-11-20 holdout is spent; `crypto-paper-picker.yml` can still run each one individually via its `candidate` choice).

**Opt-in `btcCoreWeight` 1.** `spec.ts` accepts `btcCoreWeight` in [0, 0.5] **or exactly 1** (`BTC_ONLY_CORE_WEIGHT`); everything in (0.5, 1) and above 1 is still refused and `riskOffBtcWeight` stays capped at 0.5. With a
core of exactly 1 the simulator's `targetWeightsAt` returns 100% benchmark pair (or flat cash while BTC is stopped or the regime is off) and never ranks alts. The branch is unreachable for every
pre-existing spec, so all five pre-existing candidates keep their exact hash, canonical form and simulation output (pinned in `arena.test.ts` against digests captured on origin/main `e7f4823e`).

### Arena (`arena.ts`, `arena-cli.ts`, `.github/workflows/crypto-paper-arena.yml`)

`arena-cli.ts run --out-dir <outside-repo dir>` fetches the public Coinbase 26-pair v2 forward window (paper inception 2026-11-21 plus warm-up, up to the latest completed hour) **once**, then replays all four
roster strategies side-by-side through `runCryptoPaperPicker` (dry run: no ledger, no orders, no committed ledger mutation) and `simulateCryptoWindow`. Pre-flight refusals (before any network call):
cost < 50 bps per side (no sensitivity view), execution delay < 1 (the paper replay pins it to 1), `--out-dir` / `--v3-cache-dir` inside the repo, any live / broker / key / promotion flag, `--dry-run false`.

Output (only under `--out-dir`, 0700 dir / 0600 files, aggregate-only: no pair names, no prices, no private pick sheet):

* `arena-summary-<asOf>.json`: `asOfBarUtc`, `inceptionBarUtc`, `forwardDaysTracked`, `btcMultiple`, `ewMultiple` and one row per strategy (`candidateId`, `strategyHash`, `regime`, `investedWeightAfter`, `cashWeightAfter`,
  `heldCountAfter`, `forwardReturn`, `excessBtcReturn`, `excessEwReturn`, `maxDrawdown`, `tradeCount`, `rebalanceCount`, `stopExitCount`, `totalFeeFraction`, `qualificationStatus`, `proven: false`,
  `liveReady: false`, `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`).
* `arena-scoreboard-<asOf>.md`: the same numbers as a side-by-side table plus the rubric below.
* `arena-cli.ts check --dir <dir>` re-runs the aggregate-only gates on both files (the workflow also runs the shared and crypto artifact checkers on the JSON).

**SHADOW 90 bps column (informational only).** Every roster row also carries `shadow90` in the JSON summary and six extra right-hand columns in the Markdown scoreboard (`SHADOW90 cost (bps/side)`, `return`, `vs BTC`, `max drawdown`, `trades`, `fees`), clearly labelled `SHADOW_INFORMATIONAL_ONLY` (`informationalOnly: true`). It re-runs the SAME unchanged strategy / engine / frozen spec (same hash, same clock, same data) at a higher cost and shows what the strategy would have returned if every fill paid a market-order (taker) fee instead of the arena's cost floor.

* **Why 90.** Coinbase US Intro-tier pricing is believed to be 0.50% maker / 0.90% taker, so a market order costs about 90 bps per side. **NOT CONFIRMED:** Peace still has to confirm the actual tier on the Coinbase fee page; until then 90 is an assumption, not a fact.
* **Cost rule (exact).** The shadow always uses 90 as its `cost_bps` input, whatever `--cost-bps` the arena itself runs at (the arena floor is 50).
  * 1h-engine rows (`crypto_v2_def_seq308`, `crypto_btc_trend_cash`, `crypto_btc_core_def_alts`, `crypto_dual_mom_majors`, `crypto_v2_def_seq308_weekly`): **90 bps per side**, charged exactly like the base cost.
  * Weekly BTC rows (`crypto_btc_tiered_weekly`, `crypto_btc_voltarget_weekly`): derived exactly like their base rows (fee = cost_bps, plus the fixed 10 bps slippage), so **90 fee + 10 slippage = 100 bps per side all-in** (`costBpsPerSide: 100`, `feeBpsPerSide: 90`, `slippageBpsPerSide: 10`).
* **Fields.** `shadow90: { label, informationalOnly, costBpsPerSide, [feeBpsPerSide, slippageBpsPerSide], forwardReturn, excessBtcReturn, maxDrawdown, tradeCount, totalFeeFraction }`. `excessBtcReturn` is versus BTC buy-and-hold over the same window (the base row's definition). `NOT_STARTED_YET` rows carry zeros.
* **Never a gate.** The shadow numbers are computed in a separate re-run and are never read by qualification, the Holm family, the bootstrap, the overlap report, the baseline or any status; every pre-existing summary key and scoreboard column is byte-identical to before (the tests pin digests captured on `origin/main`). Summaries written before this column existed still validate (`shadow90` is optional on read; when present its label and cost rule are checked). The aggregate-only checks (`arena-cli check`, the shared and the crypto artifact checkers) accept the new keys unchanged: no code in them needed to change.
* Rows stay `proven: false`, `liveReady: false`; zero live orders; paper only.

**Pre-registered evaluation gate (locked; arena version 2).** Rows are scored from each strategy's own forward clock (`forwardStartUtc`): the four original strategies keep `2026-11-21T00:00:00Z`, the cadence variant starts `2026-12-03T00:00:00Z`.
Benchmarks: BTC buy-and-hold, USD cash (1.0x) and the `crypto_btc_trend_cash` baseline (re-run from each distinct start). Each row reports forward equity, max drawdown, `investedDays` (UTC days with any invested weight > 0), `hasUpRegime` (a positive BTC 30-day
window inside its forward window) and the aligned daily net-return excess versus `crypto_btc_trend_cash`; `crypto_btc_trend_cash` itself is tested against BOTH BTC buy-and-hold and USD cash (the weaker result counts).
Inference is a deterministic circular block bootstrap of the daily excess (block 6 days, 1000 resamples, mulberry32 seeded from the strategy id and window) giving a one-sided raw p and raw 95% CI, then a Holm step-down over the
whole registered roster (`holmFamilySize = ARENA_ROSTER.length`, `alpha_j = 0.05 / (m - rank + 1)`); `holmLower95` is the Holm-adjusted lower confidence bound. An all-zero (all-cash) series reports `meanDailyExcess 0`, `holmLower95 0`, `pValue 1`, `holmPValue 1` (never NaN).

* **Stage 1, 90-day ELIMINATION round (not a promotion).** < 90 forward days: `PROVISIONAL_INSUFFICIENT_DAYS`. >= 90 days with < 20 invested days: `INSUFFICIENT_EXPOSURE_EXTEND`. Otherwise `ELIMINATED_90D` if excess vs `crypto_btc_trend_cash` < -10% or max drawdown > BTC buy-and-hold max drawdown, else `SURVIVED_90D_TRACKING` (until 180 days).
* **Stage 2, 180-day PAPER promotion.** The exposure and elimination checks first; then no positive BTC 30-day window: `EXTEND_NEEDS_UP_REGIME`; `holmLower95 > 0`: `PAPER_PROMOTION_ELIGIBLE`; otherwise `FAILED_180D_PROMOTION`.
* `PAPER_PROMOTION_ELIGIBLE` is never proof: every row stays `proven: false`, `liveReady: false` and live consideration needs explicit human governance approval.
* **Edit rule:** any code or parameter edit requires a NEW strategy id and resets its forward clock.

**Overlap reporting.** `overlapReport` (JSON + Markdown) gives, per strategy pair over their shared days, `sharedCashDayFraction` and `dailyReturnCorrelation` (`null` with `note: "ZERO_VARIANCE"` when either series is constant, never NaN), plus the aggregate `allCashDayFraction`.
At `sharedCashDayFraction >= 0.90` a warning banner states: strategies sharing the same bear-regime cash breaker are NOT independent confirmations.

**Cadence variant.** `crypto_v2_def_seq308_weekly` is `crypto_v2_def_seq308` with ONLY `rebalanceEveryBars` 336 -> 168 (hash `655c20b4…5fe4`), `origin: "PRINCIPLED_CADENCE_VARIANT"`, `devDecision: "NOT_DEV_TUNED"`, `holdoutEligible: false`, forward clock 2026-12-03, `proven: false`.
It is runnable from `crypto-paper-picker.yml`. A `_biweekly` (336 bars) twin is deliberately NOT registered: 336 bars is the base seq308 cadence, so it would be the same spec and hash, not a new strategy; a genuinely slower variant needs an honestly named new id.
The existing strategies are untouched (same ids, params, hashes, clocks).

**Weekly BTC strategies (`weekly-btc.ts`, arena only).** Two self-contained, BTC-USD + USD cash only, no-leverage, zero-AI strategies registered as arena roster entries 6 and 7 (they are NOT 1h-engine candidates, so they are not in `crypto-paper-picker.yml`; `spec.ts` and all of `src/autoresearch-crypto/` are untouched). Frozen canonical specs, hashes re-verified at module load (any drift fails closed):

| Strategy | Hash | Rule |
| --- | --- | --- |
| `crypto_btc_tiered_weekly` (H1) | `057881282dc6991b6237a7a0e2f72e13d9c757a0d01627e4e3e807a65c880ce5` | stateful SMA(200) trend (initialised OFF; ON when close > SMA, OFF when close < 0.95 x SMA) + 13-week (91-day) return > 0; BTC weight 1.0 when both ON, 0.5 when one, 0.0 when neither; at most one weight change per 28 calendar days (measured at the fill bar), except a cut to 0.0 which is always allowed |
| `crypto_btc_voltarget_weekly` (H2) | `485fe91420f2efb4793a6a7ed3efb36d39c2f6e569b2dc66db4fe24a7e958105` | 30-day SAMPLE (`ddof` 1) std of daily log returns x sqrt(365); weight = min(1, 0.50 / vol); vol non-finite or <= 0 -> weight 0; trade only if abs(target - current drifted weight) > 0.20 |

Timing is 100% causal: a decision is taken only on a completed Sunday 00:00 UTC daily bar using daily bars up to it, and fills at the next daily open (the gap from the previous close is marked with the carried weight). The Monday fill is recognised once the Monday bar has completed. Costs: **60 bps per side** (50 bps fee + 10 bps slippage, stamped `costBpsPerSide` 60 / `feeBpsPerSide` 50 / `slippageBpsPerSide` 10 on each row), never lower; a CLI `cost_bps` above 50 becomes `cost_bps + 10`. Charged on the absolute weight change at every executed change.
Data is ONE polite public GET of completed daily BTC-USD candles (`granularity=86400`, strict URL allowlist, `redirect: "error"`, no key) anchored at a fixed start (clock minus 230 days) so a run is reproducible; a second GET is only needed once the window exceeds 300 daily bars (from mid-February 2027). Both have `forwardStartUtc` `2026-12-06T00:00:00Z` (the first completed Sunday after merge), `origin: "PRINCIPLED_PRIOR"`, `devDecision: "NOT_DEV_TUNED"`, `proven: false`, `liveReady: false`, `holdoutEligible: false`, `delistedCoverage: "MISSING"`.

**`NOT_STARTED_YET` and mixed clocks.** When the as-of bar is at or before a strategy's `forwardStartUtc` the arena no longer refuses: that strategy is emitted as `qualificationStatus: "NOT_STARTED_YET"`, `regime: "NOT_STARTED_YET"` with zero days, zero invested days, zero return and drawdown, 100% cash and zero trades, while still counting in the Holm family (`m = ARENA_ROSTER.length = 7`) and in the overlap matrix (`overlapDays` 0, `sharedCashDayFraction` null, `dailyReturnCorrelation` null, `note: "NOT_STARTED_YET"`; the all-cash aggregate ignores strategies that have not started). The arena only refuses if EVERY strategy is not started. No weekly daily data is fetched before the clock starts. Fail-closed numerics: `rawTest` neutralises any non-finite input (`pValue` 1, bounds 0) and `qualify()` uses negated comparisons so NaN can never pass a threshold.

**Optional stress table.** `--v3-cache-dir <dir>` (outside the repo, read-only, hash-verified, never modified) adds a historical stress table of the roster on the warm v3 pre-2024 cache, labelled
`IN_SAMPLE_OR_SPENT_REFERENCE_ONLY`: what-if history on a survivorship-biased universe, not out-of-sample evidence (the window is already spent for `crypto_v2_def_seq308`), no verdict and no status upgrade.
The workflow does not pass it (the cache is not on the runner); run it locally.

**Workflow.** `crypto-paper-arena.yml` is `workflow_dispatch`-only (no schedule), `permissions: contents: read`, `environment: site`, main-only, zero secrets and zero `${{ }}` inside `run:` bodies.
Inputs: `cost_bps` (default `50`, refused < 50), `execution_delay_bars` (default `1`, refused < 1 or > 1), `notional_usd` (default `10000`). It runs `arena-cli.ts` into `$RUNNER_TEMP/crypto-paper-arena`, runs the
aggregate-only checks, appends the Markdown scoreboard to `$GITHUB_STEP_SUMMARY` and uploads the two aggregate files.

# Autoresearch: standalone research-and-prediction loop (design, PR 1 of 2)

A Karpathy-style loop for PeaceSTOCKS predictions: **one bounded change per trial, fast local
evaluation, an automated Judge that keeps or reverts, and an append-only Log Keeper that records
every trial**. It runs on its own (local CLI or GitHub Actions), offline, deterministic, resumable,
and budget-capped. PR #152 (this PR) ships the spec, engine, Judge, ledger, CLI, CI check and tests.
PR #153 ships the workflow, the Zone 2 forward paper-tracker and bars-only catch-up (see Roadmap).

Nothing in this loop is ever "proven". In-loop search re-uses the same ~300 development sessions on
every trial, so a KEEP is only a hypothesis to be tracked prospectively on genuinely unseen days.

## 1. Four-zone firewall

| Zone | Purpose | Data | Rules |
| --- | --- | --- | --- |
| **Zone 1** in-loop dev search | mutate -> evaluate -> judge -> log | DevCacheMeta v3, every session, entry and exit `<= 2026-08-26` | any number of trials, every one counted forever (`cumulativeSearchTrials`) |
| **Zone 2** prospective forward paper-tracking | score a *frozen* Champion on days that did not exist when it was frozen | sessions after `2026-11-20` as daily bars accumulate | anti-retroactive: `promotedAt < firstScoredSessionDate` (UTC date of `promotedAt`), Champion must be an `EXPLORATORY_KEEP` trial; aggregate-only; no live alerts |
| **Zone 3** sealed holdout | the single official holdout | `2026-08-27 .. 2026-11-20` | walled off: the loop never calls `holdout-eval-cli`, refuses any date `>= 2026-08-27`, and every record carries `heldOutEvaluated: false` |
| **Zone 4** real money | - | - | requires Auditor sign-off **and** Peace's direct yes; nothing in PR #152/#153 can reach it |

Enforcement points: `assertDevDate` (`src/autoresearch/constants.ts`) in the columnar builder, the
streaming loader (checked before `--dev-to` truncation, so truncation cannot hide a holdout row),
`decideWeights`, the loop, and the CLI (`--dev-to`, any date-like argument, `--heldout-*`, `unseal`,
`holdout-eval` refused). The loop never imports the official `research-ledger/` code paths that write.

## 2. `StrategySpec` DSL (`src/autoresearch/spec.ts`)

Plain JSON, validated strictly: **unknown keys at any level are refused**, so there is no place for a
date, calendar rule, SPY/market regime switch, down-market gate, leverage, shorting, or cost.

```jsonc
{
  "version": 1,
  "signal": {
    "kind": "blend" | "risk_adjusted",       // risk_adjusted = blend / max(VOLATILITY_20D, volFloor)
    "terms": [ { "feature": "<PIT feature>", "direction": 1 | -1, "weight": 0.01..1, "transform": "z" | "rank" } ], // 1..6, distinct
    "requirePositiveSignal": boolean          // must be true for risk_adjusted (no sign inversion)
  },
  "eligibility": { "maxVolQuantile"?: 0.30..1.0 },   // valid VOLATILITY_20D <= cross-sectional quantile on D
  "selection": { "topK": 10..60, "exitRank": topK..120 },   // hysteresis: enter rank <= topK, hold while rank <= exitRank
  "rebalanceCadence": 1 | 5 | 10,
  "weighting": { "mode": "equal" | "invvol" | "rank", "maxSingleWeight": 0.02..0.20, "volTargetAnnualized"?: 0.05..0.40 },
  "volFloorAnnualized": 0.05..0.50
}
```

**PIT features** (exact DevCacheMeta v3 keys from `src/research-dev-cache.ts`): `RETURN_5D`,
`RETURN_20D`, `MOMENTUM_60D`, `VOLATILITY_20D`, `DRAWDOWN_60D`, `AVG_DOLLAR_VOLUME_20D`,
`RELATIVE_STRENGTH_MARKET_20D` (`reconstructFeatures`, bars `<= D`), `improvement`
(`improvementValue` on split-adjusted closes `<= D`), and the security-level extras `return1d`,
`return10d`, `overnightGap1d`, `intradayReturn1d`, `volumeRatio5v20`, `volatility60d`, `upDays20d`.
The market-level extras `spyReturn5d`, `spyReturn20d`, `spyVolatility20d` are refused: they are the
same for every name on a session, so they could only act as a regime switch.

**Hard, un-mutable bounds** (validator fails closed; the mutator validates every child):
- `costBpsPerSide` is *not* a spec field (refused as `cost-is-engine-level`). It is an engine
  parameter with floor `MIN_COST_BPS_PER_SIDE = 10`; `assertEngineCost` refuses `< 10` in the
  evaluator, `simulateRange`, the loop and the CLI (`--bps 5`, `--bps 9.99` refused before loading data).
- `volFloorAnnualized >= VOL_FLOOR_ANNUALIZED = 0.05`.
- `topK >= 10`, `exitRank >= topK`; `maxSingleWeight <= 0.20`, enforced by iterative
  cap-and-redistribute (`capWeights`); excess that cannot be placed stays in 0% cash. Always
  `w_i >= 0` and `sum w_i <= 1` (asserted per session).
- **`topK * maxSingleWeight >= 1 - 1e-12`** (cash-hiding loophole): a cap that cannot be filled by `topK`
  names is refused at validation (`topK: 10, maxSingleWeight: 0.02` is invalid), so the cap alone can
  never force the sleeve into cash. The mutator validates every child, so it cannot propose such a pair.
  The Judge adds a second, independent gate (`meanInvestedWeight >= 0.80`, section 4).
- Term weights finite in `[0.01, 1]` (direction carries the sign, so negative/NaN weights are refused).

**Hash**: `hashStrategySpec(spec) = sha256(stableJson(canonicalizeSpec(spec)))`. `canonicalizeSpec` sorts
`signal.terms` by the fixed `PIT_FEATURES` order (features are distinct, so the order is total; the
first five entries are the `hysteresis_hold_top25` composite in its exact summation order). The evaluator
also sums terms in canonical order, so reordered identical specs get the same hash **and** bit-identical
scores (`hash(terms [A, B]) === hash(terms [B, A])`, unit-tested). The mutator canonicalizes children.

## 3. Columnar `Float64Array` evaluator and exact parity

`src/autoresearch/columnar.ts` streams `features.jsonl` line by line (`createReadStream` +
`readline`, never `readFileSync`) into `sessionOffsets`, `securityIdx: Int32Array`,
`featureColumns: Map<string, Float64Array>`, `outcomes: Float64Array` (NaN = missing),
`spyReturns`, `universeReturns`, `dates`, `exitDates`. It requires `version === 3` and
`meta.heldOutStart <= 2026-08-27`, and optionally pins the manifest SHA. Security IDs live only in
memory to build indexes and the tie-break ordinal (same as `rankScores`: `localeCompare`).

`src/autoresearch/evaluator.ts` evaluates a spec over the 5 rolling walk-forward folds (`63/63/2`,
`walkForwardFolds`, identical to `research-ideas`), with:
1. Per term, a per-row transformed column cached across trials: winsorized (1%/99%) cross-sectional
   z (population sd; zero sd => 0), bit-identical to `crossSectionalZ`; or a percentile rank.
2. Score = `sum_k weight_k * x_k` in canonical term order (`PIT_FEATURES` order); any missing term excludes the name.
   `risk_adjusted`: requires valid vol `> 0`, `blend > 0`, score `= blend / max(vol, volFloor)`.
3. Eligibility: missing/NaN/non-finite features are **always excluded** (never coerced to 0 or to
   a low vol). `maxVolQuantile`: quantile over all session-D names with valid vol, `v[lo]*(1-f) + v[hi]*f`
   (at 0.5 this equals the Round 3 median bit-for-bit).
4. Rank by score desc, ties by ID; hysteresis enter `<= topK`, hold while `<= exitRank`.
5. Weights: `equal` `1/N`; `invvol` `(1/max(vol, volFloor)) / sum`; `rank` `(N-k)/(N(N+1)/2)`; then the cap.
6. Optional vol target (Round 2 rule): trailing 20 settled *unscaled sleeve* gross returns with
   `exitDate > sessionDate && exitDate <= D`; `< 20` => scale 1.0; `scale = min(1, target / (sd_ddof1 * sqrt(252)))`;
   zero/NaN realized vol => 1.0. Cash earns 0%.
7. Costs: `turnover_t = sum_i |w_{i,t} - w_{i,t-1}|` (the first session of each fold buys everything,
   the last also sells everything, as `simulateList`), `cost_t = turnover_t * costBpsPerSide / 10^4`,
   `net_t = gross_t - cost_t`, `gross_t = sum_i w_{i,t} r_{i,t}`; a missing outcome contributes 0 with
   **no ex-post renormalization of survivors**.

**Rebalance cadence, settlement lag and drifted-weight accounting (pinned).** Session `t` is decided
before the open of `t+1`, and its return runs `open(t+1) -> open(t+2)`. So when `t` is *decided*, the
return of session `t-1` (`open(t) -> open(t+1)`) is not yet known, and neither is `t`'s own. Decisions
(membership, target weights, vol-target scale) therefore never read it; the vol-target history only
uses returns with `exitDate <= D`. Rebalances happen on a fixed session-index schedule (`t % cadence === 0`).

- **`rebalanceCadence === 1`** keeps the existing daily-harness convention (`simulateList`):
  `turnover_t = sum_i |w_t - w_{t-1}|` against the previous *target*, drift inside a session ignored.
  This is what gives exact parity (`maxAbsDiff = 0`) with the streaming evaluator.
- **`rebalanceCadence` 5 or 10** never gets free daily rebalancing. Between rebalances (`t % k !== 0`)
  there is no decision and no trade, but the portfolio is not frozen at its target weights: it holds
  what it owns, and that drifts honestly with realized returns. After session `t`, with `r_i` the
  realized outcome (**missing / NaN = 0**, no survivor renormalization, a return below -1 floored at -1
  for the drift only), cash earning 0, and
  - `V = 1 + sum_j w_j r_j` (if `V <= 0` the portfolio is wiped to 0),
  - `w_i' = max(0, w_i (1 + r_i)) / V` (so `sum_i w_i' <= 1`; cash drifts to `c / V`),
  the next session starts from `w'`. Gross on a non-rebalance session is `sum_i w'_i r_i`; turnover and
  cost are exactly 0. This drift is accounting for what is already owned (returns realized by the time
  the session's holding period starts), not an input to any decision.
- **On a rebalance session** of a multi-day cadence, `turnover = sum_i |w_target_i - w_drifted_i|`
  (union of names), charged at `costBpsPerSide >= 10`. It is strictly `> 0` even when membership and
  target weights are unchanged, because winners grew and losers shrank. As in the daily harness, each
  walk-forward fold's first session buys its whole book and its last also sells it; a session with no
  holdings resets the book, so the next one is charged as a fresh buy.
- Tests: weights visibly drift (`w_i (1 + r_i) / V`) with 0 turnover on non-rebalance days at 5d and
  10d; rebalance-day turnover equals the exact `sum |target - drifted|`; cash drifts as `c / V`; a
  missing outcome drifts with `r = 0`; wipe-out; and the lookahead perturbation test at 1d/5d/10d
  (future features and the unsettled outcomes of `D-1`, `D` never change membership or target weights
  decided at `D`; drifted holdings of sessions `<= D-1` are likewise unchanged).

**Metrics** (pooled over the 5 test windows and per fold): net/gross, excess vs SPY and vs the
equal-weight universe (mean, t, one-sided p), `rawP = max(pUniverse, pSpy)`, net Sharpe, excess
Sharpes, max DD and SPY max DD, mean turnover and cost, `foldsPositive`, `activeSessionFraction`
(sessions with >= 1 holding), `meanHoldingsOnActiveDays`, `meanInvestedWeight`, and the skew /
kurtosis / per-session Sharpe of net-minus-SPY. All aggregate-only.

**Exact parity** (`evaluator-parity.test.ts`): `hysteresis_hold_top25`, Round 2 `hyst25_invvol`,
`hyst25_voltarget_10`, `hyst25_invvol_voltarget_10`, Round 3 `lowvol_q50_comp_hyst25_ew`,
`lowvol_q50_comp_hyst25_invvol` and `risk_adj_comp_hyst25_ew` expressed as specs match the streaming
harness (`ideaListsForSessions` + `simulateList` + `seriesMetrics`) on synthetic 5-fold datasets with
`maxAbsDiff < 1e-12` over every per-fold and pooled metric and every daily field (observed: 0).
The one deliberate difference: Round 1's legacy equal weight renormalizes over names that turned out
to have an outcome (an ex-post fact); the DSL never does, so Round 1 parity uses outcome-complete data
and a separate test pins the difference.

## 4. Loop mechanics

- **Mutator** (`mutator.ts`): `mulberry32` seeded per trial by `sha256("${seed}:${trialSeq}")`, so a
  resumed run proposes exactly what an uninterrupted one would. Exactly one bounded atomic mutation:
  `adjust_feature_weight`, `add_or_drop_feature`, `adjust_top_k`, `adjust_exit_rank`,
  `adjust_rebalance_cadence`, `adjust_weighting_mode`, `adjust_vol_quantile`, `adjust_vol_target`.
  Every child is validated; any `strategyHash` already in the ledger is skipped (64 attempts, then
  `mutation-space-exhausted`).
- **Parent**: the current Champion (latest `EXPLORATORY_KEEP`), else the seed spec (default: Round 3
  `lowvol_q50_comp_hyst25_ew`), which is itself trial 0 (`mutationOp: "seed"`).
- **Judge** (`judge.ts`). Hard gates, any failure => `EXPLORATORY_REJECT_GATE` with `gateFailures[]`:
  1. `costBpsPerSide >= 10`
  2. `maxDrawdownNet <= 0.15` AND `maxDrawdownNet <= 1.25 * maxDrawdownSpy`
  3. `activeSessionFraction >= 0.80` AND `meanHoldingsOnActiveDays >= 10` (cannot hide in cash)
  4. `heldOutEvaluated === false`
  5. `meanInvestedWeight >= 0.80` (failure reason `MEAN_INVESTED_WEIGHT_BELOW_MIN`): a tight vol target
     cannot pass the drawdown gate by sitting in 80% cash while staying "active" with 10+ names
  Objective (all gates pass): `score = min(excessSpySharpe, excessUniverseSharpe) + 0.01 * foldsPositive`
  (annualized Sharpe of the pooled daily net-minus-benchmark series). `EXPLORATORY_KEEP` iff
  `score >= championScore + 0.02` (no Champion: `-Infinity`), else `EXPLORATORY_REVERT`.
- **Log Keeper** (`ledger.ts`): `autoresearch-ledger/trials.jsonl`, hash-chained
  (`hash = sha256(stableJson(line without hash))`, `prevHash` = previous hash, genesis = 64 zeros) with
  a `trials.jsonl.head` tip file. Fields: `trialSeq`, `prevHash`, `hash`, `timestamp`, `runId`,
  `parentStrategyHash`, `mutationOp`, `strategyHash`, `spec`, `costBpsPerSide`, `devWindow`,
  aggregate-only `devMetrics`, `objective`, `championScoreBefore`, `decision`, `gateFailures`,
  `cumulativeSearchTrials`, `rawP`, `deflatedSharpe`, `holmAdjustedP`, `heldOutEvaluated: false`.
- **Runner** (`loop.ts`, `src/autoresearch-cli.ts`): `--dev-cache --ledger-dir --out [--seed --max-trials
  --max-seconds --bps --run-id --dev-to --manifest-sha256]`. Resumes from `trials.jsonl` (Champion,
  `seenHashes`, `cumulativeSearchTrials` rebuilt), checks the time budget before every trial, writes
  an aggregate-only, dev-sealed report (`assertAutoresearchArtifactAggregateOnly` + `assertDevSealed`).

## 5. Anti-overfitting accounting

- `cumulativeSearchTrials = trialSeq + 1`: monotonic across **all** runs, never reset (the ledger
  checker refuses any line where it is not), and it counts rejected trials too.
- **Holm diagnostic** per trial: `holmAdjustedP = min(1, rawP * cumulativeSearchTrials)` (with one
  new hypothesis per trial and every earlier one counted, this is the Holm/Bonferroni bound for it).
- **Deflated Sharpe Ratio** (Bailey & Lopez de Prado 2014), on the per-session Sharpe `SR` of
  net-minus-SPY over `T` sessions, `N = cumulativeSearchTrials`, `g = 0.5772156649015329`:
  - `SR0 = sqrt(1/(T-1)) * ((1-g) * PhiInv(1 - 1/N) + g * PhiInv(1 - 1/(N e)))` for `N >= 2`, `0` for `N = 1`
  - `DSR = Phi((SR - SR0) * sqrt(T-1) / sqrt(1 - skew*SR + ((kurt-1)/4) * SR^2))` (`kurt` non-excess)
  - `T < 3` or a non-positive radicand => `0`. DSR falls as `N` grows (unit-tested).
- Statuses are only `EXPLORATORY_KEEP | EXPLORATORY_REVERT | EXPLORATORY_REJECT_GATE`; the word
  `PROVEN` is refused anywhere in the ledger.
- The loop's results never feed the official Holm family in `research-ledger/` and never touch Zone 3.

## 6. CI

`tests.yml` runs `pnpm test` (now including `src/autoresearch/*.test.ts`), the typechecks, the official
`research-ledger-check.ts origin/main`, and `tsx src/autoresearch-ledger-check.ts origin/main`, which
verifies the chain, head, monotonic counters, statuses, `heldOutEvaluated`, cost floor, dev window,
`strategyHash`, aggregate-only content, the promotion rule, and that `origin/main`'s
`trials.jsonl` / `promoted.jsonl` are byte-for-byte prefixes of the branch's files.

## 7. Roadmap: PR #153

- `.github/workflows/autoresearch.yml`: standalone, read-only data, budget-capped run of
  `src/autoresearch-cli.ts`, uploads the aggregate-only report, commits nothing without review.
- `promoted.jsonl` verifier (already enforced in CI by this PR): `promotedAt` must be strict ISO-8601
  (`YYYY-MM-DDTHH:mm:ss(.sss)?Z` or an exact `YYYY-MM-DD`, real calendar dates, no trailing junk);
  `firstScoredSessionDate` an exact real `YYYY-MM-DD`; every entry passes the aggregate-only assertion;
  a `strategyHash` can be promoted at most once.
- Zone 2 forward paper-tracker: freezes a Champion into `promoted.jsonl` **before** its first scored
  session (`promotedAt < firstScoredSessionDate`, after `2026-11-20`) and scores it on new days only.
- Bars-only daily catch-up workflow: collects daily bars from Nov 25 onward; no scanner alerts, no
  trading, no broker.
- Both workflows are `workflow_dispatch`-only until Peace explicitly approves any schedule.

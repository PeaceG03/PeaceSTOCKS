# Intraday autoresearch track (design, PR #154)

A second, separate Zone 1 search track next to the daily loop (`docs/AUTORESEARCH_DESIGN.md`). It searches
same-day strategies on the sealed **10-minute** Reply Dust development ranges with an honest delayed-fill
execution model. It is exploratory: a KEEP is a hypothesis for prospective forward paper-tracking only,
never evidence of an edge, and never `PROVEN`.

> **Update (multi-day engine, spec v2).** The default `run` engine is now `multi-day-v2` (section 8):
> positions may be held across sessions (overnight) with low-turnover levers, a 12-seed catalog and an
> anti-lock-in search. The v1 flat-by-close engine described in sections 2-4 is unchanged and still
> available as `--engine flat-v1`. The judge, its thresholds and the ledger rules are unchanged.

Code: `src/autoresearch-intraday/` (constants, spec, columnar, evaluator, judge, mutator, ledger, loop, data),
`src/autoresearch-intraday-cli.ts`, `src/autoresearch-intraday-ledger-check.ts`, ledger
`autoresearch-intraday-ledger/`, workflow `.github/workflows/autoresearch-intraday.yml`.

## 1. Zones and data

- **Development only.** Sessions `2024-11-25 .. 2025-12-31` from the sealed two-month ranges
  `2024-11-01_2024-12-31 .. 2025-11-01_2025-12-31` (`permanent/tenmin-reply-dust/<from>_<to>/`). Every
  date the code touches is refused unless it is a real date `<= 2026-08-26`; the sealed holdout
  `2026-08-27 .. 2026-11-20` is never read. No `holdout-eval`, no `unseal`, no Massive, no live data.
- **Read-only two-phase PIT sync** (`cli sync [--concurrency 16]`, default 16, cap 24):
  1. master, corporate-action (split) records and daily-bar months from `window.from - 45 days` through
     the window's end month (never a 2026 month) - seconds;
  2. from those local files, the exact PIT top-500 universe of every session (the same
     `loadIntradayDaily` / `applyTickerDateCollisionExclusions` / `selectPitTopLiquid` the cache build uses,
     trailing sessions strictly `<= D-1`) decides which Reply Dust pages are needed. A name's pages in a
     range are needed only if it is in the top-500 of some session D in that range **or** of a later D whose
     20 prior sessions (the vol-z history) fall in that range (`pitRangeNeeds`); the SPY benchmark id is
     added when the master has it. The exact page keys come from each sealed range manifest (no R2 LIST of
     the ~60k page objects);
  3. only those pages (plus each range's manifest / entries object) download with bounded concurrency.

  `buildIntradayColumnar` decodes exactly the same (range, name) pairs, so the columnar cache is
  byte-identical to one built from a full-universe sync (a test builds both, plus a `fullUnion` reference
  build, and compares every array and the SHA-256 of the cache folder). `allowedSyncKey` is unchanged in
  scope (any 2026 daily month, any non-dev range, any `..` path is refused), the cache key
  (`cache-key`) hashes the daily months, master, splits and range manifests only, so it is deterministic and
  independent of download order. Sync logs aggregate counts only (`pitUnionSecurities`,
  `tenminObjectsMatched`, `tenminObjectsSkipped`, `concurrency`). Every page is verified (byte length,
  file sha256, reply sha256) and decoded with `massiveTenMinuteBarsFromReply` into canonical bar states at
  cache build.
- **Compact v2 decode and fail-closed build.** Production range manifests are compact v2, whose hydrated
  `fetch.sessionDates` / `file.sessionDates` are `[]`; the decoder therefore never uses manifest session
  dates (the first live run built a cache with `barsDecoded=0` that way). It decodes every page of a fetch
  whose `[fetchFrom, fetchTo]` touches a wanted session and takes the session days from the decoded results
  (all page checksums and lengths still verified). `buildIntradayColumnar` throws `no-bars-decoded` /
  `no-valid-bars` instead of producing an empty cache, and the cache version is 2 (`autoresearch-intraday-v2-`
  key), so the empty v1 cache is never restored.
- **Point-in-time universe.** Session D's top-500 ranks trailing 20-session daily dollar volume over
  sessions strictly before D (`selectPitTopLiquid` throws on any trailing date >= D). There is no
  "ACTIVE today" filter (that would be survivorship from the master's current state); both sides of a
  ticker-date collision on D are excluded. Delisted coverage is `MISSING` and survivorship is disclosed
  on every cache, report, and ledger line.
- **Columnar cache** (`Float64Array`, `sessions x 39 x 500`): anonymous slots (no identifiers), bar
  states (`valid` only for `VALID_TRADED`), and `vol_z_interval_20d` precomputed from the 20 prior
  sessions' same-interval volumes, **split-adjusted** onto D's share basis (`prior / factor`, factor =
  `split_from / split_to`, splits with `prior < effectiveDate <= D`). The cache lives in `$RUNNER_TEMP`,
  is restored with `actions/cache` keyed on the data-manifest sha256 and `hashFiles('src/**/*.ts',
  'pnpm-lock.yaml')`, and is never uploaded.

## 2. Strategy DSL (`IntradayStrategySpec`)

Signal: 1..3 terms over seven same-session completed-bar features (`ret_since_open`, `close_vs_vwap`,
`mom_3bar`, `mom_6bar`, `vol_z_interval_20d`, `intraday_range_ratio`, `rel_strength_ew500`), each with
direction, weight and `z` / `rank` transform; optional `requirePositiveSignal`. Selection `topK` 5..25;
weighting `equal` / `rank` with `maxSingleWeight` 0.04..0.20 and **`topK * maxSingleWeight >= 1 - 1e-12`**
(no hidden cash). Schedule: decision bars `entryMinInterval .. entryMaxInterval (<= 34)` every
`rebalanceEveryBars` in {3, 6, 12}; optional `holdBars` 3..36; optional `trailingStopPct` 0.5%..5%.
Execution parameters (`executionDelayBars`, `costBpsPerSide`, `untradedClosePenaltyBps`) are engine-level
and refused inside a spec. Specs are canonicalized (terms sorted) before hashing.

## 3. Execution model (no lookahead)

- Bar b covers `09:30 + 10b .. 09:40 + 10b` ET. A decision uses only the **completed close of bar t**
  (features of bars <= t of the same session; cross-session statistics from sessions <= D-1) and fills at
  **`open(t + executionDelayBars)`**, `executionDelayBars >= 3` (default 3): `open(t + 3)` is 20 minutes
  after `close(t)`, which covers the feed's 15-minute delay. Never at `close(t)`.
- **Trailing stops** are evaluated on completed closes only (an intrabar high/low spike never triggers
  or fills) and fill no earlier than `open(t + 3)`; time exits (`holdBars`) likewise.
- **Untraded bars** (`NO_TRADE`, `HALTED`, `PROVIDER_MISSING`): no entry or exit fills. Due exits carry to
  the next `VALID_TRADED` bar of the session. A position still untraded at the final bar is valued at its
  last traded close minus **50 bps** (floor) and counted; `untradedCloseExitRate > 5%` is a gate failure.
- **Flat by the close:** everything is exited at the open of the final RTH bar (bar 38, 15:50 ET on
  39-bar days; bar 20, 12:50 ET on 21-bar half days). Zero overnight holds.
- **Drifted weights:** between trades `V' = V (1 + sum w_k r_k)`, `w_k' = w_k (1 + r_k) / (1 + g)`, so
  interior holds have zero turnover and a rebalance pays `costBpsPerSide` (>= 10, default 15) on the exact
  `sum |target - drifted|`.
- **Benchmark:** equal-weight top-500, every slot from `open(3)` (the earliest fill of a bar-0 decision)
  to the final bar's open, gross. SPY open->close is a secondary benchmark label only.

## 4. Judge and accounting

Objective `excessEwSharpe + 0.01 x foldsPositive` over 5 contiguous folds; KEEP needs `>= champion +
0.02`. Gates: cost >= 10 bps, delay >= 3 bars, penalty >= 50 bps, **mean invested weight >= 0.80** on active
trade bars (first scheduled fill until the forced exit, or the time-exit fill with `holdBars`), active
sessions >= 80%, trades >= 100, untraded-close exit rate <= 5%, max drawdown <= 15% and <= 1.25 x the
benchmark's, held-out never evaluated, coverage stamps present. Every trial records cumulative search
trials, raw p, deflated Sharpe and Holm-adjusted p.

## 5. Ledger and CI

`autoresearch-intraday-ledger/` is a hash-chained, append-only JSONL (`trials.jsonl`, `promoted.jsonl`),
separate from `research-ledger/` and `autoresearch-ledger/` (the code refuses those directories).
`tests.yml` runs `tsx src/autoresearch-intraday-ledger-check.ts origin/main` (chain, statuses, stamps,
floors, aggregate-only lines, append-only vs main; `--require-committed` dates promoted lines with
`git blame --first-parent` and refuses shallow clones).

`autoresearch-intraday.yml` is `workflow_dispatch` only, runs only on `main`, `contents: read`,
`environment: site`, concurrency `autoresearch-intraday`. Inputs: `max_trials` 20, `max_seconds` 600,
`seed` 1, `cost_bps` 15 (refused `< 10`); `max_trials` is capped at 1000 and `max_seconds` at 10800, `execution_delay_bars` 3 (refused `< 3`). It syncs read-only,
builds or restores the cache, runs on a `$RUNNER_TEMP` copy of the ledger, verifies that copy, checks the
summary and new trial lines are aggregate-only, and uploads them only on success. It never pushes.
`health.yml` remains the only scheduled workflow; `bars-only-catchup.yml` is unchanged.

## 6. Cadence note (Peace): 15-minute delayed feed, live watching every 15 or 30 minutes

The Massive feed is **15 minutes delayed**, and live watching is planned on a **15- or 30-minute
cadence**. The search runs on the stored 10-minute bars without re-downloading anything:
`rebalanceEveryBars` 3 / 6 / 12 models a **30 / 60 / 120-minute** decision cadence.

Exact alignment for future live / forward tracking:

- 10-minute bar boundaries fall at `:00 :10 :20 :30 :40 :50`; 15-minute boundaries at `:00 :15 :30 :45`.
  They coincide only every **30 minutes** (`:00` and `:30`, from 09:30 ET). Bar index t closes at
  `09:40 + 10t`, so bars with `t = 2, 5, 8, ...` (`t mod 3 = 2`) close on a `:00` / `:30` boundary.
- A **30-minute** live cadence maps exactly onto 10-minute bars: decide on a bar that closes at `:00` or
  `:30` (`entryMinInterval mod 3 = 2`, `rebalanceEveryBars` 3), see it at `+15` minutes through the
  delayed feed, and fill at `open(t + 3)` = `+20` minutes. Model fills are therefore never earlier than
  what the delayed feed allows.
- A **15-minute** live cadence has no exact 10-minute equivalent (every other check point, `:15` / `:45`,
  falls inside a 10-minute bar). The closest conservative model is `rebalanceEveryBars` 3 (30 minutes)
  with the same 3-bar delay; anything finer would need 5-minute or 15-minute bars, which this track does
  not store.
- `open(t + 2)` (10 minutes after the decision bar's close) would precede the 15-minute delay, which is
  why `executionDelayBars < 3` is refused everywhere (CLI, evaluator, judge gate, ledger verifier, and the
  workflow's bash guard).

## 7. Limits

Delisted names are missing from the 10-minute ranges (coverage `MISSING`), so results carry survivorship
bias toward names that still trade. Fills are modeled at bar opens with a flat cost; no queue, spread or
impact model beyond `costBpsPerSide`. In-loop development sessions are reused across trials; the deflated
Sharpe and Holm accounting discount, but do not remove, that search bias.

## 8. Multi-day engine (spec v2, `holding: "multi_day"`)

**Why.** A same-day strategy pays 15 bps per side on a ~20-60 bp edge, every day. Holding names for days and
rebalancing weekly cuts turnover by an order of magnitude. The v2 engine mirrors the crypto engine's
architecture (holdings / cash, pending orders, B1 stop preservation, M1 risk-off bypass, hysteresis, min-hold,
rebalance gating, multi-seed anti-lock-in search) on stock sessions. The explicit spec field
`holding: "multi_day"` (and `version: 2`) separates it from v1; v1 specs keep validating, hashing and evaluating
exactly as before. v1 and v2 trials may share one ledger (validation and hashing dispatch on `spec.version`).

### 8.1 Cache v3: anonymous cross-session links (+ split factors)

Slots stay anonymous per session (k-th point-in-time liquidity rank). Cache v3 (`INTRADAY_CACHE_VERSION = 3`)
adds two arrays and still stores **no security IDs or tickers**:

- `prevSlot[s * slots + k]`: the slot of the *same name* in session `s - 1`, or `-1` (not in the previous
  universe, first session, or a broken split record). Built from the builder's `slotOf` map.
- `prevPriceFactor[s * slots + k]`: product of split factors effective in `(date[s-1], date[s]]`
  (`volumeSplitDivisor`, the same split semantics as the volume z-score: a 2-for-1 is `0.5`; multiply the old
  price by it). A missing / `NaN` / `<= 0` factor breaks the link (counted in the aggregate
  `brokenSplitLinks`), so a position is exited instead of being carried with a mis-scaled price.
- **Dividends are NOT adjusted.** Bars are split-adjusted only; an ex-dividend drop reads as a small loss on a
  carried position (disclosed, conservative for long books; it also biases benchmark returns equally for linked
  names). Delisted coverage stays `MISSING` and survivorship is disclosed.

### 8.2 Execution (no lookahead, across the night)

Global bar timeline: session `s` bar `b` is global bar `sessStart[s] + b`; the overnight is just the step from a
session's last bar to the next session's bar 0. Per bar: session-boundary remap along `prevSlot` -> gap mark to
the open -> fills at `open(g)` (pending stops first, then sells, then buys scaled to cash; every fill pays
`costBpsPerSide` on its notional) -> intrabar mark to the close -> stops on the **completed** close -> decision.

- A decision at bar `t` fills at `t + executionDelayBars` counted in **global** bars, so a late decision on a
  half day fills at the *next session's* first open. The delay **floor stays 3 bars** (default 3; max 12);
  it is not lowered for multi-day.
- **Gap-through-stop:** a stop triggered on a completed close is scheduled for `g + delay` and filled at the
  next *executable* open (carried over untraded bars), never at the stale stop price.
- **B1:** a pending stop lives in its own set and is never cancelled or overwritten by a rebalance (`pend = next`
  skips names with a pending stop); a stopped name is blocked from re-entry in that session.
- **Universe drop:** a held name with no successor in the next session exits at its last mark minus cost and
  the 50 bps penalty (counted in `untradedCloseExits` / `universeDropExits`).
- **End of window (fold):** everything is sold at the last bar's open (untraded: cost + 50 bps penalty);
  no position, order or stop leaks into the next fold. A decision whose fill bar is not strictly before the
  window's last bar is never taken.
- Returns are close-to-close per session (overnight included). The benchmark is the equal-weight
  close-to-close return of linked names (also overnight-inclusive, gross), so overnight drift is not credited
  as alpha.

### 8.3 Low-turnover levers (all bounded, all in the spec)

`schedule.rebalanceEverySessions` {1,2,3,5,10}; `selection.rankHysteresis` {0,2,5,10} (held names stay while
ranked `< topK + hysteresis`); `schedule.minHoldSessions` {0,1,2,3,5,10} (fresh entries are protected - a
risk-off regime overrides the protection); `schedule.minRebalanceDelta` [0, 0.4] (skip a rebalance whose L1
weight change is below the threshold). **M1:** a risk-off or all-cash target always bypasses
`minRebalanceDelta`. `weighting`: `equal` or `inverse_vol`, `maxSingleWeight` in [0.04, 0.20] with the cap rule
`topK * maxSingleWeight >= 1 - 1e-12` (no cash hiding). `decisionBar` {3,6,12,18}. Stops: none / fixed /
trailing, 2-20%, on completed closes.

### 8.4 Features, 391-bar lookback and embargo

Cross-session features follow each name's chain on the global bar timeline with **bar-indexed rolling windows**
(each value at global bar `g` reads only bars `g - h .. g`): `mom_1d/5d/10d`, `vol_10d`, `vol_adj_mom_10d`,
`resid_mom_5d/10d` (OLS beta vs the equal-weight market, clamped [-3, 3]), `atr_pullback_1d`, `breakout_10d`,
`vol_compress_1d_10d`, `dvol_surge_1d_10d`; regime: `mkt_trend_5d/10d`, `mkt_dd_10d`, `breadth_5d`. Windows need
>= 80% valid bars; variances are clamped at 0 and `sd <= 1e-12` is `NaN`, never `Inf`; ratios are clamped.
**`NaN` means ineligible for ranking and risk-off for regime filters (fail closed).** The maximum lookback is
**391 bars** (390-bar return window). Folds are 5 contiguous segments; each fold starts at the first session
at least `embargoBars = 391 + executionDelayBars + 2` bars after its segment start (396 at delay 3) and is
simulated independently from cash. Causality is pinned by a test: mutating any bar (or link) after `T` leaves
every feature, regime value and breadth at `<= T` bit-identical.

### 8.5 Seeds and the anti-lock-in search

`md-seeds.ts` ships **12 seed templates** (momentum, volatility-adjusted momentum, residual momentum,
short-term reversal, ATR pullback, breakout + dollar volume, volatility-compression breakout, breadth-gated
trend, low-vol defensive, pullback mean-reversion with a stop, residual reversal, dollar-volume momentum). Each
is a mutation **family**. All seeds are evaluated first (catalog order): `seed` at `trialSeq 0`,
`seed_restart` at `trialSeq > 0` (the ledger check enforces both, plus `parentStrategyHash` is `null` iff the op
is a seed marker, and a parent must be an earlier trial of the same spec version).

**Anti-lock-in rule (`md-search.ts`).** Family = root seed template (follow parents to the root). Mutation
trial `m` (0-based count of v2 mutation trials): if `m % 4 === 0` it is a **global slot** - parent =
the champion (latest `EXPLORATORY_KEEP`; KEEP-only) or, when none, `bestExploratory`; otherwise a **family
slot** - families ordered by fewest mutation trials (ties: catalog order), each offering its leader and up to 7
more elites. Candidates are tried in order. **Compound cadence (`MD_COMPOUND_EVERY = 3`):** every third
mutation slot (`m % 3 === 2`, about 1/3 of the mutation budget) tries a **genuine two-step compound** first
(`compound:<opA>+<opB>`, `A != B`, `mid != parent`, `child != mid`, `child != parent`, canonicalized, no-op
guarded; `isGenuineCompound`) and a single op as the fallback; every other slot tries a single op first and a
compound as the fallback. The cadence is a pure function of the ledger (resumable), independent of the global /
family slot kind, and does not change parent or family choice, so the balance bound is unchanged. The first live
run had `compoundTrials = 0` because a single op always produced a child first; the cadence fixes that (the
tests assert ~33% compounds over 400 simulated trials and over a real 25-trial loop). Effect: 3 of 4 mutation trials
rotate over the least-explored family, so no family exceeds about `1/4 + 3/(4F)` of the budget (~31% with 12
families) while the best strategy is still exploited. The unit test simulates 300 trials with a strongly
improving family and asserts every family stays <= 40% (a champion-only control exceeds 60%); the compound
test repeats this over 400 trials with compounds in the mix (max family share ~0.21-0.25).
`bestExploratory` = floors-clearing (invested >= 0.80, active >= 0.80) first, then `excessEwSharpe`, then
earliest; it is for parent selection and reporting only. **The champion stays `EXPLORATORY_KEEP`-only** and
statuses stay `EXPLORATORY_*` (never `PROVEN`).

### 8.6 Metrics mapping, the judge and what is deliberately unchanged

The multi-day evaluator fills the unchanged `IntradayMetrics`, so every judge threshold is unchanged (mean
invested >= 0.80, active sessions >= 0.80, trades >= 100, untraded-close exit rate <= 5%, drawdown <= 15% and
<= 1.25 x the benchmark's, KEEP margin 0.02; DSR and Holm inputs unchanged). Extra aggregate fields live under
`devMetrics.multiDay` (rebalances, skipped rebalances, risk-off decisions, stop exits, universe-drop exits,
overnight carries, annualised turnover, embargo bars, max lookback).

- `activeSessions` = sessions whose mean invested weight is > 5%; `meanInvestedWeight` is measured from each
  fold's first fill opportunity; `totalTrades` = entries.
- **`excessSpy* = null`** for multi-day: the cached SPY series is open -> close and would be a mismatched
  benchmark for a close-to-close strategy. The equal-weight linked-name benchmark is the only one used.
- Held-out stays unevaluated (`heldOutEvaluated: false`), delisted coverage `MISSING`, survivorship disclosed,
  every artifact and ledger line aggregate-only (no tickers, prices, per-symbol PnL or trade lists).

### 8.7 Cache key (`autoresearch-intraday-v3-...`)

The `actions/cache` key is `autoresearch-intraday-v3-<synced data manifest sha256>-<hashFiles(exact builder files)>`
(no `restore-keys`). The manifest sha already covers the data and `INTRADAY_CACHE_VERSION`; the hashed files are
only the code that shapes the cached OHLCV bytes: `constants.ts`, `columnar.ts`, `data.ts` and every
runtime module that decodes, validates, derives or reshapes the stored pages (25 files, including `identity.ts`,
`contracts.ts` schema versions, `object-store.ts` metadata decoding, `tenmin-range-entries.ts` compact-manifest
hydration and `tenmin-grouped-daily.ts` status constants). **Closure guard (M1):** a test walks the FULL
transitive runtime import closure (value imports, `export ... from`, side-effect imports and `await import()`;
`import type` / `{ type X }` / type-position `import("...").T` are skipped) from `data.ts`, `columnar.ts` and
`constants.ts`, and fails on any reachable file that is neither hashed nor in an explicit allowlist with a
written reason (scanner-only, fetch/storage-only, R2 retry plumbing, research tooling, path guards). The previous
guard only looked at direct imports and missed five cache-affecting files. The previous key hashed every
`src/**/*.ts`, so any feature / mutator / search / judge PR (and the crypto PRs) went cold; with the narrowed key
those PRs hit the warm cache. Editing any hashed file (as the link-integrity check in `columnar.ts` does) changes
the digest: the first dispatch afterwards rebuilds the v3 cache once (~14 minutes), then runs are warm again. Bump the
`v3` prefix together with `INTRADAY_CACHE_VERSION`. The first dispatch after this change builds the v3 cache
(~14 minutes); later runs reuse it.

### 8.8 Dev-only stress-test diagnostic (`md-stress.ts`, `stress-cli.ts`, `autoresearch-intraday-stress.yml`)

A read-only **diagnostic** (never a gate, never a judge input, not holdout validation) that asks how much of a
candidate's dev `excessEwSharpe` survives outlier days, higher costs / longer delays, a missing fold or a
missing month. It re-slices the output of the SAME `evaluateMdSpec` path (md-evaluator -> md-simulator ->
md-features) on the already loaded dev-only cache: there is no second simulator, and the cache-key files, the
ledgers, the judge and `src/autoresearch/` are untouched (the v3 cache stays warm). Every candidate spec is
validated (`validateMdSpec`) and hashed (`hashMdSpec`); labels are short plain tokens.

- **Baseline** (`cost = 15`, `delay = 3`, `untradedClosePenaltyBps = 50`): `excessEwSharpe`, `excessEwMeanBps`,
  `sharpeNet`, `meanNetBpsPerDay`, `maxDrawdown`, `foldsPositive`, per-fold Sharpe, skew, kurtosis, invested
  weight, active-session fraction, trades, annualised turnover, and the stand-alone judge `decision` /
  `gateFailures` (no champion comparison: `EXPLORATORY_KEEP` here only means "no gate failed").
- **Outlier days** (on the evaluated post-embargo dev sessions' excess = net - EW benchmark): drop the top 1 / 3 / 5
  sessions (recomputed Sharpe and mean, dropped excess, `fractionOfTotalExcessReturn`, retained fraction);
  winsorize the **upper tail** at 1% / 2% (nearest-rank percentile; headline, it tests upside-outlier dependence)
  and, for contrast, both tails; `maxSingleDayExcessBps`, `minSingleDayExcessBps`, `top1DayShare`,
  `top3DaysShare`, `top5DaysShare`. Shares and fractions are `null` when total excess is <= 0.
- **Cost x delay grid** (default `15 / 25 / 35` bps x `3 / 6` bars = 6 cells, each a full real evaluation; the
  embargo `391 + delay + 2` is recomputed per delay, so delay 6 uses 399 bars): `excessEwSharpe`,
  `excessEwMeanBps`, `sharpeNet`, `meanNetBpsPerDay`, `maxDrawdown`, `foldsPositive`, `annualizedTurnover`,
  `meanCostBpsPerSession`, `decision`, `gateFailures`. The diagnostic refuses `cost < 15` and `delay < 3` (or > 12).
- **Leave-one-fold-out**: drop all evaluated sessions of fold k, re-score the other four folds
  (`excessEwSharpe`, `excessEwMeanBps`, `sharpeNet`, `maxDrawdown`), plus `minLofoExcessEwSharpe` and
  `worstDroppedFoldIndex` (the fold that carries the Sharpe). **Monthly stability**: sessions grouped by the
  `YYYY-MM` prefix of the session date: per month `sessions`, `meanNetBps`, `meanExcessEwBps`, `excessEwSharpe`, and
  `positiveMonths` / `totalMonths` / `positiveMonthFraction`.
- **Honesty stamps** on every report: `zone: "dev"`, `heldOutEvaluated: false`, `delistedCoverage: "MISSING"`,
  `survivorshipDisclosure: true`, `exploratoryOnly: true`, `proven: false`, `cacheVersion: 3`, `costFloorBps: 15`,
  `delayFloorBars: 3`, and a note that this is a dev-only diagnostic and not holdout validation. The report is
  aggregate-only (no symbols, security identifiers, prices, trade lists or per-session series; arrays <= 64) and
  is checked with `assertAutoresearchArtifactAggregateOnly` / `assertDevSealed` and re-checked from the written file.

Run it locally with `pnpm autoresearch:intraday-stress --cache <dir> --specs <file> --out <report.json>` where
`--specs` is a JSON array of `{label, spec}`, or a `new-trials.jsonl` plus `--trial-seqs 876,566` (each spec is
re-hashed against its `strategyHash`), or the keyword `seeds` (the 12 benchmark seeds); `--costs` / `--delays`
override the grid. In CI, `autoresearch-intraday-stress.yml` is `workflow_dispatch` only (`contents: read`, `site`
environment, main only, no schedule, no `restore-keys`), uses the exact same 25-file `hashFiles` v3 cache key as
`autoresearch-intraday.yml` (a warm cache restores in seconds), takes `specs_b64` (base64 JSON; empty = the 12 seeds),
`costs` and `delays`, never touches a ledger and uploads only the aggregate-only `autoresearch-intraday-stress-report`
artifact after the aggregate-only check.

### 8.9 One-shot sealed holdout of ONE frozen candidate (`md-holdout.ts`, `md-holdout-data.ts`, `holdout-cli.ts`, `autoresearch-intraday-holdout.yml`)

A single, manual, **one-shot** evaluation of exactly one frozen multi-day candidate on the sealed holdout window
**2026-08-27 .. 2026-11-20**: dev run `46825599515` trial **seq 876**, family `low_vol_defensive`, strategy hash
`69e1950f3174b8964645c98bbdae341addd862191e0c3d26c417258ca905ba15`. Peace approved this single evaluation only. It is a
hypothesis check for prospective forward paper-tracking: it is **not proof**, no status is upgraded, and nothing is ever
`PROVEN` (`proven: false`).

- **Frozen, fail closed.** The exact `MdStrategySpec` of seq 876 (`mom_5d` +0.48, `atr_pullback_1d` +1, `vol_compress_1d_10d`
  -0.63; `topK 22`, `rankHysteresis 5`; equal weight cap 0.06; decision bar 18, rebalance every 10 sessions, min hold 10,
  min delta 0.1; regime off; trailing stop 15%) and `FROZEN_HOLDOUT_STRATEGY_HASH` are hard-pinned in `md-holdout.ts`. At
  module load and again at the start of every evaluation `validateMdSpec` must pass and `hashMdSpec` must equal the pinned
  hash, otherwise the run is refused. There is no spec input of any kind: the CLI refuses `--specs`, `--seed`, costs,
  delays, trial lists, grids and every other flag it does not list, and the workflow has exactly one input
  (`confirm_unseal`). 1 frozen spec, 1 shot, no loop, no tuning.
- **Confirmation token.** `--confirm-unseal UNSEAL-SEQ876-69E1950F` (workflow input `confirm_unseal`, validated in bash
  against the exact string before checkout or any R2 read, passed to steps only through `env:`). Anything else is refused
  before any file or network access. One-shot is enforced by the single frozen spec plus the token and the operational
  rule that the workflow is dispatched once; the repository cannot write a ledger or a lock (all four ledgers stay at zero
  diff), so a second dispatch is prevented by process, not by code.
- **Same real engine, no duplicate simulator.** The evaluation calls the real `computeMdFeatures` (`md-features.ts`) and
  `simulateMdWindow` (`md-simulator.ts`) with the dev settings hard-pinned: `costBpsPerSide = 15`, `executionDelayBars = 3`,
  `untradedClosePenaltyBps = 50`; they cannot be lowered. The dev cache files (`data.ts`, `columnar.ts`, `constants.ts` and
  the rest of the 25-file cache key) are **zero diff**: their dev firewall (`assertIntradayDevDate` refuses anything after
  2026-08-26) stays intact. `md-holdout-data.ts` builds the holdout columnar from the same exported helpers
  (`selectPitTopLiquid`, `pitRangeNeeds`, `decodeRangeSecurity`, `volumeZ`, `volumeSplitDivisor`, ...) with the date guard
  injected (`assertHoldoutEraDate`: strictly after 2025-12-31 and not after 2026-11-20); a test pins that the
  guard-injected builder is byte-identical to `buildIntradayColumnar` on a dev window. The holdout cache is stamped
  `zone: "holdout"`, built in memory from a read-only sync into `$RUNNER_TEMP`, never saved to or read from the dev cache, and
  reaches the unchanged engine only through one adapter after the full structural check.
- **Warmup, embargo, no lookahead.** The cache holds warmup sessions from **2026-07-01** (strictly after the dev end
  2025-12-31, so zero dev overlap; the daily lookback starts 2026-05-17) and the holdout sessions. At least **396 =
  391 + 3 + 2** warmup bars must precede 2026-08-27 (the maximum 391-bar lookback plus the delay and a safety margin), so
  every feature, filter and the benchmark is warm on the first scored day. Features use only bars up to each decision bar;
  a test rewrites every bar after a cut session and proves the evaluated window before it is bit-identical, and another
  proves that warmup sessions outside the lookback cannot change any scored metric. Scored sessions are strictly inside
  2026-08-27 .. 2026-11-20 (a later session in the cache is refused), no warmup PnL is scored, positions start flat in cash
  at the first holdout session and are liquidated at the open of the last bar of the last holdout session. The judge gates
  are not re-applied: a ~60-session window cannot meaningfully carry the dev `totalTrades >= 100` gate, so the report
  lists the metrics and nothing else (`judge.ts` unchanged).
- **Aggregate-only report** (`autoresearch-intraday-holdout-seq876` artifact, `holdout-seq876.json`). Stamps:
  `heldOutEvaluated: true` (it is the holdout), `oneShot: true`, `delistedCoverage: "MISSING"`,
  `survivorshipDisclosure: true`, `exploratoryOnly: true`, `proven: false`, `costBpsPerSide: 15`, `executionDelayBars: 3`,
  `untradedClosePenaltyBps: 50`, `embargoBars: 396`, the frozen hash, the holdout and warmup windows, scored-session
  count and first / last dates, plus the dev reference numbers for side-by-side reading. Metrics: net and EW-benchmark
  total return, excess `excessEwSharpe` / mean bps / t / skew / kurtosis, `sharpeNet`, max drawdown (strategy,
  benchmark, ratio), invested weight, active-session fraction, trades, stop / universe / untraded-close exits, annualised
  turnover, mean cost and gross bps, overnight carries and rebalance counts. Sections: **monthly** (`YYYY-MM`) and
  **outlier sensitivity** (drop the top 1 / 3 / 5 days, upper-tail winsorization at 1% / 2%, top-1 / 3 / 5 day shares,
  `null` when total excess is <= 0), reusing the `md-stress.ts` helpers. No symbols, security identifiers, prices or
  trade lists; arrays <= 64. The shared `assertAutoresearchArtifactAggregateOnly` plus a holdout structure check
  (`assertHoldoutReportHonest`) run on the report and again on the file actually written (and in a workflow step before
  the success-only upload). `autoresearch-artifact-check.ts` cannot be used because it correctly rejects
  `heldOutEvaluated !== false`.
- **Run it.** Locally, `pnpm autoresearch:intraday-holdout sync --data-dir <dir-outside-repo> --confirm-unseal
  UNSEAL-SEQ876-69E1950F` then `run --data-dir <dir> --out <report.json> --confirm-unseal ...` (and `check --file`).
  In CI `autoresearch-intraday-holdout.yml` is `workflow_dispatch` only (no schedule), `contents: read`, `site`
  environment, main only; it syncs only the warmup + holdout objects read-only (the allow-list refuses every other key,
  including later daily months), builds the holdout columnar in memory, runs the CLI once, checks, and uploads only the
  report. It was NOT dispatched by the PR that added it. Honest limitations: delisted coverage is MISSING and the universe
  is survivorship-biased, the window is only ~60 sessions (one regime), and one holdout pass on one candidate is a single
  draw: a good number would still only justify forward paper-tracking, never a PROVEN status.

### 8.10 Targeted PIT top-500 10-minute pull for the sealed holdout (`holdout-top500-pull.ts`, `intraday-holdout-top500-pull.yml`)

The full-market Reply Dust chain had not sealed the holdout ranges, so the one-shot holdout (8.9) gets its 10-minute bars from a
**targeted** pull that fetches only the names the holdout cache needs, into a **separate, non-polluting R2 prefix**.

- **What.** For each holdout range `2026-07-01_2026-08-31`, `2026-09-01_2026-10-31` and `2026-11-01_2026-12-31`, the union of the
  point-in-time top-500 universes of every warmup + holdout session (2026-07-01 .. 2026-11-20), including the vol-z prior sessions,
  plus the SPY benchmark id. The sets come from `holdoutRangeNeeds` (`loadHoldoutDaily` + `holdoutUniverses` + `pitRangeNeeds`) on the
  stored May..Nov 2026 daily bars, security master and corporate actions: the same function `syncHoldoutData` uses, so the pull asks
  for exactly the names the holdout reads, and every universe ranks only daily sessions strictly before its date (zero lookahead).
- **How (no new endpoint, nothing dropped).** The chain's own planner `universeForTenMinRange` (ticker spans from the master) restricted
  to those ids, then `writeTenMinRangeReplyDust` with `MassiveMarketProvider.getTenMinuteRangeReplies`: the existing
  `/v2/aggs/ticker/{t}/range/10/minute/{from}/{to}` endpoint (`adjusted=false`), every page's exact reply bytes (extended hours, `vw`,
  `n`, exact volumes, `request_id`), Reply Dust pages with the pinned zstd 1.5.7 level 19 and the pinned dictionary, and a sealed
  manifest. The Massive request window is `[max(range start, 2026-07-01), min(range end, 2026-11-20)]`, so the open Nov..Dec range asks
  for `2026-11-01..2026-11-20` only and never for a future bar (a request past 2026-11-20 is refused in code).
- **Where.** Only `intraday-holdout-top500/ranges/<from>_<to>/manifest.json` and `.../<relativePath>` (plus the compact entries object).
  The Reply Dust helpers speak canonical keys; `holdoutSourceStore` re-roots exactly the three holdout range folders, and
  `top500WriteGuard` refuses every PUT whose physical key is not under `intraday-holdout-top500/` (or contains `..`, `//`, a leading
  `/`), every overwrite, and every PUT in a dry run. Nothing is written to `permanent/`, `tenmin-history/` or any full-market prefix.
- **Resumable, idempotent.** A sealed range is skipped; otherwise every stored page is listed and verified and a verified fetch is never
  re-requested (the writer's resume-by-verify); each security is persisted before the next request. A budget stop is a clean stop
  and a re-dispatch resumes.
- **Pacing / runtime.** 12.5 s between Massive requests (4.8 / min, the chain's spacing), a pause while a scanner run is active or in a
  scan guard window (shared Massive key; a failed check stops cleanly), a time budget of 5 h 15 min inside the 330-minute job. About
  500..650 names (+ SPY) x 3 ranges, one page each (a two-month 10-minute reply is far below the 50,000-row page limit), is roughly
  1,600..2,000 requests, about 5.5..7 hours: expect two dispatches (the second resumes and seals).
- **Reading it.** `holdout-cli.ts sync|run --tenmin-source top500` (the holdout workflow passes it) reads the same three ranges from the
  top-500 prefix through the same manifest reader, decoder, `buildHoldoutColumnar`, `assertIntradayColumnar` and zero-lookahead
  checks; `--tenmin-source full` (the default) keeps reading the full-market ranges. A test pins that pull -> top-500 prefix -> sync ->
  columnar -> `runSealedHoldout` is bit-identical to the full-market source. An absent range manifest now reports
  `INTRADAY_DATA:range-manifest-missing:<from>_<to>` (the sync mirror returns `undefined` for an absent manifest instead of
  `missing-object`); any absent page or entries object still fails closed.
- **Workflow.** `intraday-holdout-top500-pull.yml`: `workflow_dispatch` only (optional `dry_run` = plan only, no Massive request, no
  PUT), main only, `scanner-data` environment (Massive key + R2 write keys), `contents: read` (+ `actions: read` for the scanner-active
  pause), concurrency `intraday-holdout-top500-pull`, `timeout-minutes: 330`, pinned zstd, inputs only through `env:`, aggregate-only
  logs (no tickers, security ids, prices or URLs). No schedule, no chain, no dispatch, no ledger. It was NOT dispatched by the PR that
  added it.

### 8.11 Daily paper trade picker + paper ledger, PAPER / SHADOW ONLY (`paper-md.ts`, `paper-md-data.ts`, `paper-picker-cli.ts`)

A local, read-only daily planner for ONE validated strategy (default: frozen seq 876, hash `69e1950f…ba15`; any other MdSpec JSON
only together with its expected hash, fail closed on an invalid spec or a mismatch). It is NOT a promotion and NOT a live system.

- **Zero forked simulator.** The plan and the ledger are read off the unchanged `computeMdFeatures` + `simulateMdWindow` with the
  pinned 15 bps / 3-bar delay / 50 bps config through an optional, passive observer (`MdWindowObserver`: copies of the state at
  every decision bar and session end; absent observer = the same code path, and a test pins identical traces with and without it).
  `mdTargets` additionally returns its composite scores (informational; the fill logic does not read them).
- **Strictly causal.** For target session D the columnar is cut to sessions ≤ D before features are computed (`truncateColumnar`);
  a test perturbs every bar after D's decision bar and every later session and requires an identical pick sheet, ledger and summary.
- **Paper zone.** Every simulated (cached) session is strictly after the sealed holdout end 2026-11-20 (`assertPaperDate`). Lookback
  inputs only (20 trailing daily sessions for the PIT universe, 20 prior sessions of 10-minute volume for vol z) may precede it; no
  return of a dev or holdout session is ever simulated or scored. Inception needs ≥ 396 warmup bars of paper sessions before it
  (≈ 11 full sessions), so the first possible inception is roughly mid-December 2026; until then the CLI refuses
  (`insufficient-warmup`). Open (unsealed) current-month data is supported since 8.12.
- **Plan for D** (decision bar 18): per name `BUY` / `SELL` / `HOLD` / `STOP_EXIT` (a stop scheduled on a completed close and not yet
  filled), ticker (security master `currentSymbol` via `universes[s].ids[k]`) and `securityId`, current → target weight, notional and
  whole shares at the decision-bar close (the engine trades fractional value), score and rank, stop price / pct (trailing: peak ×
  (1 − pct); new buys: indicative, re-anchored at the fill), 3-bar delay (fill bar 21), expected cost bps, plus rule summaries.
- **Ledger.** Completed sessions [inception, D) only (final; a test pins that more data never revises a row): equity, cash,
  invested weight, open-name count, gross / net / EW / excess return, cumulative and max drawdown, turnover, cost, entries / exits,
  stop-outs, untraded-close exits and rate. JSONL, hash-chained (`seq`, `prevHash`, `rowHash`); appends fail closed on a tampered,
  deleted, duplicated, backdated or revised row, or a changed strategy / inception / capital.
- **Honesty and privacy.** Every pick sheet, summary and ledger row carries `mode: PAPER_SHADOW_ONLY`, `paperOnly: true`,
  `proven: false`, `liveReady: false`, `sealedHoldoutCleared: false`, `delistedCoverage: MISSING`, `survivorshipDisclosure: true`;
  any live / broker / execute / proven / live-ready / holdout-cleared flag or option is refused first. The pick sheet (JSON + Markdown,
  mode 0600) is private and written only to `--out-dir` outside the repo; the summary and the ledger are aggregate-only (shared +
  holdout structure checks, plus a no-ticker / no-id scan) and stdout prints aggregate lines only.
- **Workflow.** Since 8.12 only the manual `intraday-paper-picker.yml` runs it; there is no broker or write path in these modules.

```
pnpm autoresearch:intraday-paper-picker run --date <D> --inception <D0> --data-dir <synced root outside repo> --out-dir <private dir outside repo> [--capital 100000] [--spec-file s.json --expected-strategy-hash <sha256>] [--ledger <file>]
pnpm autoresearch:intraday-paper-picker check-ledger --ledger <file>
```

### 8.12 Paper picker hardening + daily usability (`paper-fs.ts`, `paper-md-data.ts`, `intraday-paper-picker.yml`)

- **M1 real-path outside-repo check** (`assertOutsideRepoReal`): realpath of the deepest existing ancestor of the target and of the
  repo root, the missing segments joined back, then `relative(repoReal, targetReal)` must be `..` or start with `../`. A symlink
  into the repo (`lnk/newa/newb`), a child literally named `..privateX`, and a dangling symlink on the path are refused. Used for
  `--data-dir`, `--out-dir`, `--ledger` and the sync destination. The shared `assertOutsideRepo` (protected `src/autoresearch/`) is unchanged.
- **M2 permissions**: `--out-dir` (and a newly created ledger folder) is created 0700 and explicitly `chmod 0700` (beats umask 022);
  pick sheets (JSON + Markdown), summary and ledger all end 0600.
- **M3 atomic writes**: every file goes to `<path>.tmp.<pid>.<random>` (exclusive create 0600, fsync, chmod 0600) and is renamed
  into place; the ledger is written last. A crash leaves the previous ledger byte-identical (never a `partial-last-line`).
- **Strict `--capital`**: `^\d+(?:\.\d+)?$`, finite, > 0, ≤ 1e9 (no hex, exponent, sign, NaN, Infinity, empty).
- **Session contiguity** (read-only `us-calendar.ts`): the first ledger row is the inception session, each later row the next NYSE
  session (`nextTradingSession`); a skipped trading day is refused on append and flagged by the verifier. The dataset must be
  contiguous NYSE sessions too.
- **`REBALANCE`**: a held name whose paper share count changes; `HOLD` is a held name with unchanged shares.
- **Open current-month data**: per day, (1) `--tenmin-source top500` and day ≤ 2026-11-20 → the sealed targeted pull under
  `intraday-holdout-top500/` (lookback only); (2) the sealed full-market range when its manifest exists; (3) otherwise the open
  range's per-session `tenmin-daily` objects through the checksummed daily index, every page verified like a sealed range. A paper
  session is used only when COMPLETED (sealed range, or daily index with the done-day stamp); the dataset ends at the last
  completed session ≤ D of the unbroken prefix, and `run --date D` plans that session. Nothing after it is read (pinned by a
  prefix test). Multi-day history-chain fetches of a not-yet-sealed range that no daily index references are NOT read (no
  verifiable locator before the seal).
- **Markdown sheet**: `PAPER / SHADOW ONLY — NOT PROVEN` header, session, strategy hash, capital, equity, stamps, assumptions
  (3-bar delay, 15 bps, 50 bps), one action table grouped BUY / REBALANCE / SELL / STOP_EXIT / HOLD (ticker, weight and shares now →
  target, reference and stop price, score, cost) and the ledger summary (equity, cumulative vs EW, excess, max drawdown, stop-outs, costs).
- **Workflow** `intraday-paper-picker.yml`: `workflow_dispatch` only (health.yml stays the only scheduled workflow), main only,
  `contents: read`, environment `site`, read-only R2 keys, inputs only via `env:` (zero `${{ }}` in `run:` bodies). It syncs only the
  paper inputs (`sync`), runs the picker with the private out-dir in `$RUNNER_TEMP` (never uploaded or printed), then copies only the
  summary + ledger to the artifact folder, re-checks them (`check-summary`, `check-ledger`, `autoresearch-artifact-check.ts`) and
  uploads them. The runner ledger is ephemeral (recomputed from inception each run).

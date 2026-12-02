# Intraday autoresearch track (design, PR #154)

A second, separate Zone 1 search track next to the daily loop (`docs/AUTORESEARCH_DESIGN.md`). It searches
same-day strategies on the sealed **10-minute** Reply Dust development ranges with an honest delayed-fill
execution model. It is exploratory: a KEEP is a hypothesis for prospective forward paper-tracking only,
never evidence of an edge, and never `PROVEN`.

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
`seed` 1, `cost_bps` 15 (refused `< 10`), `execution_delay_bars` 3 (refused `< 3`). It syncs read-only,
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

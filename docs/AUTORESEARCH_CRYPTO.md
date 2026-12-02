# Crypto autoresearch track (Coinbase, read-only)

A standalone research track for liquid **Coinbase USD spot pairs**, completely separate from the stock tracks
(`src/autoresearch/`, `src/autoresearch-intraday/`), their ledgers, and their workflows. It is research only:
public market data, simulated spot long-only + USD cash portfolios, **no API keys, no orders, no live trading**.
Every verdict is `EXPLORATORY_*`; nothing here is ever `PROVEN`, and the sealed holdout is never evaluated.

Code: `src/autoresearch-crypto/` · Ledger: `autoresearch-crypto-ledger/` · Checker: `src/autoresearch-crypto-ledger-check.ts`
· Workflow: `.github/workflows/autoresearch-crypto.yml` (manual only).

## Data: Coinbase Exchange public candles

- Endpoint: `GET https://api.exchange.coinbase.com/products/{product_id}/candles?granularity={g}&start={iso}&end={iso}`
  (public, unauthenticated). The client refuses any URL outside the `https://api.exchange.coinbase.com/products/<PAIR>-USD/candles`
  allowlist and never sends auth headers.
- Granularity `3600` (1h, default); `900` (15m) is supported by config and client validation.
- Requests are chunked to <= 300 candles (both ends inclusive), rate limited politely (150 ms between requests), and
  429 / 5xx responses are retried with exponential backoff honouring `Retry-After`. Other HTTP errors, non-JSON or
  non-array bodies, malformed candles (non-finite or non-positive OHLC, `low > min(open, close)`, `high < max(open, close)`,
  negative volume, misaligned or out-of-range times) and conflicting duplicates fail closed. A range that decodes
  zero candles fails with `CRYPTO_DATA:no-bars-decoded`; an empty chunk (gap) is counted and never zero-filled.
- Rows are sorted ascending and de-duplicated, then placed on a uniform UTC grid in a columnar cache
  (`Float64Array` open/high/low/close/volume, `Uint8Array validMask`, `CRYPTO_CACHE_VERSION = 1`) with a SHA-256 content
  hash in `manifest.json`. A pair with zero valid bars fails with `CRYPTO_DATA:no-valid-bars` before anything is written.
- Full dev sync at 1h: 19,608 bars x 12 pairs = 66 requests per pair, 792 requests (a few minutes cold).

## Universe, survivorship, listing dates

`BTC-USD, ETH-USD, SOL-USD, XRP-USD, ADA-USD, AVAX-USD, DOGE-USD, LINK-USD, LTC-USD, BCH-USD, UNI-USD, AAVE-USD`
(12 pairs, benchmark `BTC-USD`). This is a curated list of pairs that are listed **today**: delisted pairs are not covered
(`delistedCoverage: "MISSING"`, `survivorshipDisclosure: true` on every cache, report, and ledger line), so results are
biased toward survivors. Each pair keeps its own `firstValidBarIndex`; a pair is eligible at bar `t` only with a valid bar
at `t` and at least 168 hours (7 days) of grid history since its first real candle. Early history is never backfilled
or zero-filled.

## Dev window and the sealed holdout

- Dev: `2024-06-01T00:00:00Z .. 2026-08-26T23:00:00Z` (bar-open times, inclusive).
- Sealed holdout: `2026-08-27T00:00:00Z .. 2026-11-20T23:00:00Z`, matching the stock tracks' sealed `2026-08-27..2026-11-20`.
  The sync CLI, cache builder, cache reader, loop, and ledger checker refuse any time after the dev window.
  `heldOutEvaluated: false` is enforced unconditionally; there is no holdout evaluation entry point.

## Fees and execution (un-mutable floors)

| Parameter | Floor | Default | Notes |
|---|---|---|---|
| `costBpsPerSide` | 35 | 50 | 35 = 25 bps maker tier + 10 bps spread/slippage; 50 = 40 bps Advanced Trade tier + 10 bps |
| `executionDelayBars` | 1 (2 below 1h) | 1 | signal on completed close(t) -> fill at open(t + delay) |
| `untradedEndPenaltyBps` | 50 | 50 | on any order still unfilled at the window end |

These live in `config.ts`, outside the strategy spec: a spec carrying any of them is invalid, the mutator cannot reach them,
the CLI and workflow refuse values below the floors, and the judge and ledger checker reject them again.

## Simulator: multi-period holds, intraday entries and exits

- Spot long-only + USD cash: `sum(w_i) + cashWeight = 1`, `w_i >= 0`, `cashWeight >= 0`; no leverage, no shorting.
  Holdings drift honestly between rebalances (`w_i(t) = w_i(t-1)(1 + r_i(t)) / (1 + R_p(t))`). There is **no forced daily
  flat-by-close**; positions are held across days until the next rebalance or a stop.
- Rebalance cadence `rebalanceEveryBars` in `{24, 72, 168, 336, 504, 720}`; a `minRebalanceDelta` turnover band
  (`0..0.40`; the mutator steps through `{0.05, 0.10, 0.15, 0.20, 0.30, 0.40}`) skips rebalances whose
  `sum |w_target - w_drifted|` would not justify the fee; an optional regime filter (`btc_trend_{168,336,720,1440}h`
  vs a threshold in `[-0.1, 0.1]`, or the BTC drawdown `btc_dd_720h` vs a negative threshold in `[-0.30, -0.02]`, plus an optional `breadthThreshold` on `breadth_720h` in `[0.2, 0.8]` or `null`) moves the target to
  defensive cash (a NaN regime or breadth value is risk-off, fail closed).
- Low-turnover mechanics, applied only on routine rebalances:
  - `rankHysteresis` in `{0, 1, 2, 3}`: a held pair stays selected while its rank is `<= topK + rankHysteresis`
    (still subject to `positiveScoreOnly`); free slots go to the best-ranked pairs.
  - `minHoldBars` in `{0, 72, 168, 336}`: a routine rebalance never rotates out a pair whose entry fill is fewer than
    `minHoldBars` bars old (entry bar tracked per position; reset on a full exit).
  - **Overrides:** a stop exit (in-flight `stopPending`) and a regime risk-off exit always win over both
    `minHoldBars` and `rankHysteresis`; a stopped pair is never retained or re-entered while its exit is pending.
- Default seed (low-turnover baseline): `vol_adj_mom_720h` x 1 + `mom_1440h` x 0.5, `topK` 3, inverse-vol,
  `maxSingleWeight` 0.5, positive scores only, rebalance every 336 bars (14d), `minRebalanceDelta` 0.20,
  `rankHysteresis` 2, `minHoldBars` 168, regime `btc_trend_720h >= 0` (no breadth gate), trailing stop 20%. On a
  full-size synthetic dry run (12 pairs x 19,608 1h bars, 5 folds) it turns over ~14x/yr vs ~169x/yr for the v1 seed
  (the live v1 run measured ~173x/yr).
- Orders computed on completed bar `t` fill at `open(t + executionDelayBars)`; every traded USD pays `costBpsPerSide` on
  the actual notional (sells first, buys scaled so cash never goes negative).
- Fixed or trailing stops are checked only on completed closes (never high/low) and executed at `open(t + delay)`
  with full cost. A pending stop exit can never be cancelled or overwritten by a rebalance (and the stopped pair is not re-entered while it is in flight); `stopExits` counts executed stop exits. A pair with an invalid bar cannot trade; its order carries to its next valid bar.
- Benchmarks on the exact same grid and window: BTC-USD buy-and-hold and the equal-weight buy-and-hold of the pairs
  eligible at the window start (each pays one entry side of cost).
- Features (`features.ts`) are strictly causal (`<= t`, valid bars only): momentum 12/24/72/168/336/720/1440h, realized
  volatility 24/168h, volume z-score (24h vs 168h), RSI-24h mean reversion, BTC-relative strength 24/168h,
  volatility-adjusted momentum 336/720h (`mom_h / (sd(1-bar log returns over h) x sqrt(h))`), 30d SMA trend
  (`close / SMA_720h - 1`), BTC trend regime 168/336/720/1440h, and universe breadth `breadth_720h` (fraction of pairs
  with a finite 30d return at `t` whose 30d return is positive; NaN below 2 such pairs). Max lookback 1440h.
- **Features v2** (all strictly causal, valid bars only, every window <= 1,440h so the fold embargo stays 1,442 bars on 1h and
  scales cleanly on 15m; no OHLCV-cache input changes, so the warm cache is reused):
  - `resid_mom_168h`, `resid_mom_720h`: `mom_h(pair) - beta x mom_h(BTC)`, where beta is the OLS slope of the pair's 1-bar log
    returns on BTC's over the trailing h bars (bars where both returns exist, >= 80% overlap), clamped to `[-3, 3]`; a flat
    BTC window (zero variance) gives beta 0. BTC itself scores ~0.
  - `vol_compress_24h_336h`: `ln(vol_336h / vol_24h)` capped at 5 (higher = recent volatility tighter than the last 14 days;
    the 24h window sits inside the 336h one, so the floor is about -1.32). A zero or missing volatility is NaN.
  - `breakout_336h`: where `close(t)` sits inside the trailing 336h `[min low, max high]`, centred to `[-0.5, +0.5]` (NaN when the range is 0).
  - `atr_pullback_72h`: `(SMA_72h(close) - close(t)) / ATR_72h`, clamped to `[-20, 20]` (positive = below its 3-day mean);
    the true range uses the previous close only when that bar is valid.
  - `dvol_surge_24h_168h`: `ln((D24 + 1) / (D168_per_24h + 1))` with D = `close x volume` in USD (24h total vs the 168h mean
    scaled to 24h), floored at -5 (at most `ln 7`).
  - Regime `btc_dd_720h`: BTC `close(t) / max(close over the trailing 720h) - 1` in `[-1, 0]`; risk-on when it is `>=` the
    (negative) threshold, so a deep BTC drawdown moves the strategy to cash. A missing value (BTC gap, < 720h of history)
    is risk-off, fail closed, like every other regime feature. The mutator steps its threshold through `{-0.25, -0.15, -0.10,
    -0.05}` and resets it to `-0.15` / `0` when `adjust_regime` switches between the drawdown and the trend scales.

`topK x maxSingleWeight >= 1` is required by the spec validator (no permanent structural cash cap); defensive cash comes only from the signal and regime filter. `fetchCandles` itself refuses times outside the dev window and sends every request with `redirect: "error"`.

## Search schedule: multi-seed restarts and multi-step exploration

- `seeds.ts` holds 12 validated, canonical, mutually distinct low-turnover seed templates (template 0 is the default seed:
  30d vol-adjusted + 60d momentum, inverse-vol, 30d BTC regime, 20% trailing stop; the others cover concentrated 30d/60d
  trend with no stop, breadth-gated defensive trend, 7d vol-adjusted momentum, slow 4-name equal-weight trend, pullback /
  mean reversion under the 60d BTC regime, relative strength vs BTC, and low-volatility quality; v2 adds `residual_mom_vs_btc` (30d + 7d BTC-beta-neutral momentum under
  the 30d BTC trend), `atr_pullback_uptrend` (3d ATR pullback + 24h RSI reversion while BTC is >= 2% above its 60d mean),
  `breakout_dvol_trend` (14d range breakout + dollar-volume surge, risk-off below a 15% BTC drawdown) and `vol_compress_breakout`
  (24h/14d volatility compression + 30d vol-adjusted momentum, same drawdown regime)). The loop evaluates every
  never-logged template first (`seed`, then `seed_restart`; `parentStrategyHash` null).
- `champion` is set only by an `EXPLORATORY_KEEP`, i.e. a trial that passed **every** judge gate and beat the prior champion;
  nothing in the schedule weakens a gate. Separately, `bestExploratory` tracks the best trial so far (gate-passing or not),
  ranked by excess Sharpe vs BTC with trials that clear the trade-count / activity / invested-weight floors first (ties go to the
  earliest trial). It only steers where to search; it is never a champion and never reaches the judge.
- After the seeds, a child is mutated from the champion if one exists, otherwise from `bestExploratory` (every 4th trial without a
  champion starts from one of the next 3 elites). When every 1-step neighbour of a parent was already logged, a 2-step child
  (`mutationOp` = `compound:<opA>+<opB>`, two distinct eligible ops applied in sequence, both steps valid and each a real change: a
  bound-clamped first step that leaves the parent unchanged, `mid === parent`, is rejected so a 1-step `<opB>` child is never labelled a compound) is tried, then the next
  elite parent. The ledger checker accepts `seed`, `seed_restart`, one op name, or `compound:<opA>+<opB>`, requires
  `parentStrategyHash` to be null exactly for seed markers, pins `seed` to `trialSeq` 0 and `seed_restart` to `trialSeq > 0` (a swapped or misplaced marker is rejected), and otherwise requires the hash of an **earlier** trial in the chain, and keeps
  `cumulativeSearchTrials` strictly `1..N` so DSR and Holm are computed at each trial's true trial count. Planning is rebuilt from
  the ledger, so a resumed run plans exactly what an uninterrupted one would have.
- The summary adds `bestExploratory*`, `seedTrials`, and `compoundTrials` (aggregate-only).
- **M1:** a regime risk-off (or all-zero) target bypasses `minRebalanceDelta`, so an exit to cash is never blocked by the
  turnover band when little is invested (e.g. ~0.36 after stops with a 0.40 band). Stop exits (`stopPending`, B1) are unchanged.
- **M2:** ops that could not change the strategy are ineligible and never burn a trial: `adjust_breadth_filter` and `adjust_regime`
  need `regimeFilter.enabled`, and a stop with mode `none` only changes mode. `applyCryptoMutation` refuses an ineligible op, and
  the proposers never return a child equal to its parent.

## Evaluation and judge

5 chronological folds; each fold starts flat in cash after a purge/embargo of `maxLookbackBars + executionDelayBars`
(1441 + 1 = 1442 bars at 1h; on the 19,608-bar 1h dev grid each fold still trades ~2,479 bars). Daily (UTC) series are compounded from the bar returns. Objective = annualized Sharpe of daily
(net - BTC buy-and-hold) + 0.01 x foldsPositive; KEEP requires the champion's score + 0.02.

Hard gates (any failure -> `EXPLORATORY_REJECT_GATE`): cost / delay / penalty floors; `maxDrawdown <= 0.35` and
`<= 1.0 x` BTC buy-and-hold max drawdown (when that is > 0); `totalTrades >= 20`; `activeBarFraction >= 0.15`; `meanInvestedWeight >= 0.25`;
`foldsPositive >= 3` of 5; deflated Sharpe (Bailey & Lopez de Prado, over the cumulative trial count) `>= 0.5`;
Holm-adjusted p `<= 0.5`; stamps (`heldOutEvaluated` false, `delistedCoverage` MISSING, `survivorshipDisclosure` true).
`meanCostBps`, `turnover`, `annualizedTurnover`, `totalCostFraction`, and invested-weight statistics are reported.

## Ledger and aggregate-only hygiene

`autoresearch-crypto-ledger/` is append-only and hash-chained (see its README). The checker verifies the manifest, chain,
head, monotonic `trialSeq` / `cumulativeSearchTrials`, `EXPLORATORY_*` only, stamps, floors, strict ISO-8601 timestamps
inside the dev window, spec hashes, an empty `promoted.jsonl`, and append-only against the base branch. Ledger lines,
summaries, and artifacts must be aggregate-only: no pair symbols, prices, candles, per-pair PnL, trade lists, or series.

## Running it

- Local (no network needed): `pnpm test` (all crypto tests use deterministic synthetic data and mocked `fetch`).
- Workflow: Actions -> "Crypto autoresearch loop" -> Run workflow on `main` (inputs `max_trials` 20, `max_seconds` 600,
  `seed` 1, `cost_bps` 50, `execution_delay_bars` 1). It needs no secrets: it restores the cache keyed
  `autoresearch-crypto-v1-${hashFiles(config.ts, coinbase-client.ts, columnar-cache.ts, sync-cli.ts)}` (no `restore-keys`) or syncs the public candles, runs
  the bounded loop on a temp ledger copy, verifies it, checks the report is aggregate-only, and uploads
  `summary.json` + `new-trials.jsonl`. Nothing is pushed.

## Cache hygiene

The cache is raw OHLCV + `validMask` only (layout unchanged since v1, so `CRYPTO_CACHE_VERSION` stays `1`). Its workflow key
is `autoresearch-crypto-v${CRYPTO_CACHE_VERSION}-` + `hashFiles` of exactly the four files that decide the cached bytes:
`config.ts` (universe, dev window, grid, version), `coinbase-client.ts` (fetch + parse), `columnar-cache.ts` (layout,
manifest, SHA-256), and `sync-cli.ts`. Feature, spec, simulator, judge, and mutator changes therefore reuse the cache
instead of re-fetching ~800 public requests. This stays fail-closed: any change to those four files is a new key (no
`restore-keys`, so no stale or partial fallback), and `readCryptoCache` re-verifies the version, SHA-256, dev window, and
stamps on every read and refuses a mismatch. A layout change must bump `CRYPTO_CACHE_VERSION` (the workflow test pins
the key prefix to it).

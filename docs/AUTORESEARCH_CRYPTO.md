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
- Rebalance cadence `rebalanceEveryBars` in `{12, 24, 48, 72, 168}`; a `minRebalanceDelta` turnover band skips rebalances
  whose `sum |w_target - w_drifted|` would not justify the fee; an optional BTC trend regime filter
  (`btc_trend_168h` / `btc_trend_336h` vs a threshold) moves the target to defensive cash.
- Orders computed on completed bar `t` fill at `open(t + executionDelayBars)`; every traded USD pays `costBpsPerSide` on
  the actual notional (sells first, buys scaled so cash never goes negative).
- Fixed or trailing stops are checked only on completed closes (never high/low) and executed at `open(t + delay)`
  with full cost. A pending stop exit can never be cancelled or overwritten by a rebalance (and the stopped pair is not re-entered while it is in flight); `stopExits` counts executed stop exits. A pair with an invalid bar cannot trade; its order carries to its next valid bar.
- Benchmarks on the exact same grid and window: BTC-USD buy-and-hold and the equal-weight buy-and-hold of the pairs
  eligible at the window start (each pays one entry side of cost).
- Features (`features.ts`) are strictly causal (`<= t`, valid bars only): momentum 12/24/72/168/336h, realized volatility
  24/168h, volume z-score (24h vs 168h), RSI-24h mean reversion, BTC-relative strength 24/168h, BTC trend regime 168/336h.

`topK x maxSingleWeight >= 1` is required by the spec validator (no permanent structural cash cap); defensive cash comes only from the signal and regime filter. `fetchCandles` itself refuses times outside the dev window and sends every request with `redirect: "error"`.

## Evaluation and judge

5 chronological folds; each fold starts flat in cash after a purge/embargo of `maxLookbackBars + executionDelayBars`
(338 bars at 1h). Daily (UTC) series are compounded from the bar returns. Objective = annualized Sharpe of daily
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
  `autoresearch-crypto-v1-${hashFiles('src/autoresearch-crypto/**')}` (no `restore-keys`) or syncs the public candles, runs
  the bounded loop on a temp ledger copy, verifies it, checks the report is aggregate-only, and uploads
  `summary.json` + `new-trials.jsonl`. Nothing is pushed.

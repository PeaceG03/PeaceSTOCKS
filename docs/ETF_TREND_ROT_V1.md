# etf_trend_rot_v1: frozen monthly ETF trend rotation (Faber 5 risky ETFs + SHY)

PAPER / RESEARCH ONLY. `proven: false`, `liveReady: false`, zero live orders, `sealedHoldoutTouched: false`. This document and
`src/etf-trend-rot/spec.ts` freeze the hypothesis before the dev run. Zero parameter sweeps: a DEV_KILL is final and a changed rule is a new
hypothesis with a new id.

- **specHash** (canonical-JSON SHA-256 of `FROZEN_SPEC`, pinned and asserted at module load): `4f5b4fa08c1b0fd3f9107cd8eb4806bbee5d4934039468740337e69ebd878e73`
- Dev window ends **2019-12-31**. The sealed holdout (2020-01 .. 2026-11) is never fetched (every URL has `period2 <= 1577836799`, i.e. 2019-12-31
  23:59:59 UTC), never parsed (a row whose New York date is after 2019-12-31 is dropped from its timestamp alone, before its values are read) and
  any requested end date after 2019-12-31 is refused before a URL is built or a file touched. The response `meta` block (which carries a current quote)
  is never read.

## Universe

Risky: SPY, EFA, IEF, VNQ, GLD (20% each when ON). Cash: SHY (each OFF ETF's 20%). No leverage, no shorting.

Inception dates seen in the data: SPY, EFA, IEF, SHY 2004-01-02 (start of the requested range), **VNQ 2004-09-29**, **GLD 2004-11-18**. The common calendar
(dates present in both sources for all six ETFs) starts 2004-11-18. Month-end closes exist for 2004-11 (GLD's partial first month) through 2005-08, so the
10th month-end close, the **first decision month, is 2005-08** (not 2005-10), executed at the **2005-09-01** close. The evaluated window is therefore
**2005-09-01 .. 2019-12-31** (172 monthly periods, the last one partial).

## Data: two-source check (fail closed)

| | Source | Field |
|---|---|---|
| A | Yahoo Finance v8 chart, `query1.finance.yahoo.com`, `events=div,split` | `adjclose` (split + dividend adjusted total-return close). Drives the simulation. |
| B | Yahoo Finance v8 chart, `query2.finance.yahoo.com`, `events=div` | raw split-adjusted `close` + dividend events; a total-return index is rebuilt by reinvesting each cash dividend at the ex-date close |

**Honest limit: the two sources are the same vendor with different fields**, so the check verifies the adjustment arithmetic, date parity and gaps, not
the vendor's underlying prices. A vendor-independent source was tested on the box and none works without an API key or a bot-check bypass:
Stooq is behind a JavaScript proof-of-work page that a scripted request cannot pass (bypassing it was not attempted), the Nasdaq API serves ETF history only for
about the last 10 years and has no ETF dividends, and Alpha Vantage, Financial Modeling Prep, EODHD and Tiingo require a key.

Reconciliation per ETF over first execution date .. 2019-12-31: CAGR of A versus CAGR of B must differ by at most **25 bps/yr** and the two date sets by
at most 5 days, else `status: DATA_DIVERGENCE` (no strategy result is produced). Strict URL allow-list in code: https only, hosts
`query1.finance.yahoo.com` / `query2.finance.yahoo.com`, path `/v8/finance/chart/<one of the six tickers>`, exactly the query keys
`period1, period2, interval=1d, events`, `period2 <= 1577836799`; anything else is refused before `fetch` is called. 429 / 5xx are retried with linear back-off.

## Rules (all frozen)

1. On the last trading day `t_end(m)` of each month, for each risky ETF: ON iff `adjClose(t_end(m)) > mean` of the 10 month-end closes `t_end(m-9)..t_end(m)`
   (including today). Strict `>`.
2. Weights: 20% per ON ETF; each OFF ETF's 20% goes to SHY.
3. Execution at the **close of the first trading day of month m+1** (one trading day after the decision), held to the next execution. The last execution is
   2019-12-02 (decision 2019-11-29); the final period is marked at the 2019-12-31 close. The 2019-12 decision would execute in 2020-01 and is never built.
4. Costs: `cost = 3 bps x sum_i |w_target_i - w_drifted_i|` of portfolio value (a full risky-to-SHY switch trades 200% notional, 6 bps); the first
   rebalance is from cash (3 bps). Stress: 6 bps per side everywhere (strategy, benchmarks, null). Commission $0.
5. Benchmarks on the same execution dates and costs: SPY buy and hold (initial 3 bps, no rebalancing); 60/40 SPY/IEF monthly rebalanced; 5-ETF equal weight
   (no trend rule) monthly rebalanced.
6. Timing null: the exact set of all `M-1` non-zero circular shifts of the M x 5 ON/OFF decision matrix (signal row of period j replaced by row `(j+s) mod M`),
   same costs, at 1x and 2x. p90 is nearest-rank `sorted[ceil(0.9 n) - 1]`; the p-value is `count(shiftSharpe >= actualSharpe) / (M-1)`.
7. Sharpe: **primary** `mean(r - r_SHY) / sd(r - r_SHY) x sqrt(12)` (per-period excess over SHY on the same period, sample sd); the raw
   `mean(r) / sd(r) x sqrt(12)` is also reported. Max drawdown is on the period-end equity curve starting at 1.0. CAGR uses `(final)^(365.25/calendar days)`.
8. Informational tax statistic (not gating): FIFO lots per ETF; share of positive realized gains held < 365 calendar days.

## Dev gate (all five required for DEV_PASS)

1. Net CAGR >= 60/40 CAGR AND net Sharpe >= 60/40 Sharpe AND net Sharpe >= 5-ETF EW Sharpe.
2. Net max drawdown <= 0.60 x SPY max drawdown AND <= 0.80 x 60/40 max drawdown.
3. Net Sharpe > the 90th percentile of the circular-shift null (strict).
4. Gates 1-3 again at 2x costs (benchmarks and null at 2x too).
5. Net Sharpe >= 60/40 Sharpe after removing every period that starts in calendar 2008 from both series (12 periods).

Anything else is `DEV_KILL`. Any NaN metric fails its gate.

## Dev result (real data, run once, `/workspace/etf-trend-rot-dev-out/run1`)

**DEV_KILL.** Reconciliation passed for all six ETFs (largest CAGR gap 0.75 bps/yr, identical date sets).

| 3 bps/side | CAGR | Sharpe (excess SHY) | Sharpe raw | max DD |
|---|---|---|---|---|
| strategy | 6.13% | 0.628 | 0.931 | 11.69% |
| SPY buy and hold | 9.18% | 0.485 | 0.624 | 52.89% |
| 60/40 | 7.80% | 0.622 | 0.866 | 30.28% |
| 5-ETF EW | 7.89% | 0.507 | 0.681 | 34.77% |

At 6 bps/side the strategy is 6.03% CAGR, Sharpe 0.613. Timing null (171 shifts): p90 0.655, p-value 0.1111 (2x: p90 0.642, p 0.1111). Sharpe with 2008
removed: strategy 0.810 vs 60/40 0.969. Share of realized positive gains held < 365 days: 19.05%.
Gates: 1 FAIL (CAGR 6.13% < 7.80%), 2 pass, 3 FAIL (0.628 <= 0.655), 4 FAIL, 5 FAIL.

## Caveats

- Same-vendor two-source check (above). A vendor-independent confirmation remains open.
- Period-end (execution-date) returns, not daily returns, drive Sharpe and drawdown.
- A partial final period, a partial first data month for GLD, and a first decision month of 2005-08 rather than 2005-10 follow from the data-derived rule.
- A pass would not be proof; it would only license a separately pre-registered one-shot out-of-sample step.

## Running

```
pnpm -s exec tsx src/etf-trend-rot/cli.ts run --out-dir <outside-the-repo> [--raw-dir <outside-the-repo>]
pnpm -s exec tsx src/etf-trend-rot/cli.ts check --file <out>/etf-trend-rot-dev.json
```

`--out-dir` / `--raw-dir` refuse repo paths and symlinks pointing into the repo before any fetch. `.github/workflows/etf-trend-rot-dev.yml` is
`workflow_dispatch`-only, main-only, `contents: read`, needs no secrets, and uploads only the aggregate report.

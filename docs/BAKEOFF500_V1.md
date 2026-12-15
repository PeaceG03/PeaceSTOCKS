# bakeoff500_v1: $500 compounding PAPER bake-off, stocks/ETFs vs crypto

PAPER / RESEARCH ONLY. `proven: false`, `liveReady: false`, zero live orders, no broker or order code path (`src/bakeoff500/*` has none; a test greps for it).
Real money needs Peace's separate, explicit yes. Peace's goal (Dec 15, 2026): short-term trading on a $500 budget aiming for $10-50 a month with all
profit reinvested; he chose to test BOTH stocks/ETFs and crypto on paper and pick the winner.

Fees are the main risk (three earlier short-term tests failed after fees: crypto Lane 1 dip-rebound, `eq_dip_rebound_v1`, `eq_intraday_10m_v1`). None of
those rules or parameters is reused or tuned here, and neither is `etf_trend_rot_v1`. Each lane is ONE pre-registered rule, checked on a fixed cadence and
trading only on a signal.

## Frozen specs (`src/bakeoff500/spec.ts`, pinned at module load, canonical-JSON SHA-256 of lane spec + shared protocol)

| lane | id | specHash |
|---|---|---|
| stocks/ETFs | `bk500_stock_rs63_v1` | `c849aed0fd95357a092852fa93611119754aa00d24073616c3ad1bfe75028d5e` |
| crypto | `bk500_crypto_donchian55_v1` | `3b8377562a76fd8ff0c89fb8605812dcac4afcd5f3ab00138ab6c57ed3027522` |

Any change (rule, cost, control, decision rule) is a NEW id with a new hash and a new forward clock. Zero parameter sweeps: the dev run was done once.

**Stock lane.** Universe SPY, QQQ, IWM, EFA, TLT, GLD. Every Friday completed close (a holiday Friday skips that week): score each ETF as
`close[t]/close[t-63 sessions]-1` on split-adjusted closes; hold the single highest score if it is > 0, else cash. All-in, one position, fill at the next
session's open. Cost 3 bps per side (spread + slippage, commission $0), stress 6 bps. Data: only the allowed Massive endpoints (daily bars,
dividends, splits) via the scanner-data `MASSIVE_API_KEY` (Authorization header, never in a URL or log); any split in the fetched window refuses the run.

**Crypto lane.** BTC-USD and ETH-USD daily candles (public Coinbase Exchange, keyless). Every completed UTC close: when flat, enter the asset whose close
broke above the highest close of the prior 55 days (both: the higher 55-day return, ties BTC); when held, exit to cash when the close drops below the
lowest close of the prior 20 days. All-in, one position, fill at the next daily open. Cost 60 bps per side (50 bps fee + 10 bps slippage; the arena floor is 50
and the weekly BTC arena rows already use 60), stress 120 bps.

**Shared protocol (inside both hashes).** $500 start, fractional units, every dollar of proceeds reinvested net of costs, cash earns 0, total-return index
(dividends reinvested, credited open-to-close on the ex-date; a simplification that is symmetric across strategy and controls), end of window liquidated at
the last completed close net of the exit cost.

### Controls (per lane)

1. **Buy and hold** of the same universe: static equal weight, bought at the strategy's first fill, same costs, end liquidated. A single-asset reference
   (SPY / BTC-USD) is also reported.
2. **Matched random timing:** the strategy's exact round-trip count and hold lengths (in strategy order), placed at random positions of the free sessions
   on uniformly random assets of the lane universe, same costs and end liquidation, 2000 seeded resamples (`mulberry32(parseInt(specHash[0..8],16))`).
   The strategy must beat its 90th percentile (nearest rank). Both controls are re-run at 2x costs.

### Locked decision rule

Forward days are calendar days from the clock start date, inclusive. Fewer than 42: PENDING. 42 to 55: INTERIM (shown, non-binding). 56 or more: FINAL, evaluated
once. A lane QUALIFIES only with at least 3 round trips AND net $ at 2x costs above its buy-and-hold at 2x costs AND above its random-timing p90 at 2x costs.
Exactly one qualifies: it wins. Both: the higher net $ at 2x costs wins. Neither: **no winner, said plainly.** The dev result below is informational and never blocks the
forward clock.

## Sealed holdout

Both lanes use dev end **2026-08-26**; the holdout **2026-08-27 onwards** (the same sealed zone the other equity and crypto tests respect) is never fetched
by the dev run: every request URL ends at or before the dev end (an allow-list check refuses a later end before a URL is built), rows dated after it are dropped from
their date alone before their values are read, `buildDevReport` refuses data past it, and reports carry `sealedHoldoutTouched: false`. Holdout performance is never computed.
The forward run reads earlier bars only as rule warm-up (as the arena does) and scores only days from the clock start.

## Forward paper clock and the daily report

`config/bakeoff500-forward-clock.json` has `startDate: null` and pins both spec hashes. **The clock is NOT started in this PR.** `cli.ts forward` refuses
(`FORWARD_CLOCK_NOT_STARTED`) until a separate human-reviewed commit, made after Auditor passes this PR, sets a start date, and refuses if the pinned hashes
differ from the code. Nothing is scheduled: the workflow `bakeoff500.yml` is `workflow_dispatch`-only, main-only, `contents: read`, environment
`scanner-data`, aggregate-only output, no R2, no ledger write.

`pnpm exec tsx src/bakeoff500/cli.ts forward --out-dir <outside-the-repo>` replays each lane deterministically from the start date (no stored state) and prints
ONE line per lane for the existing 5:15 PM daily paper report, plus one line for the decision rule:

```
STOCKS bk500_stock_rs63_v1 | 2026-12-21 | day +$1.20 | equity $503.40 (+$3.40 since start) | MTD +$3.40 vs $10-50/mo target (below) | vs buy&hold +$0.90 (2x +$0.85) | vs random p90 -$2.10 (2x -$2.30) | RT 2 | next: HOLD SPY | fwd day 12/56 PENDING | PAPER
```

The 5:15 PM routine itself lives outside this repository; it only needs to run that command (or dispatch `bakeoff500.yml` with `forward`) and paste the lines.

## Dev result (real data, run once; `src/bakeoff500/cli.ts dev`)

Both reports are aggregate-only and were written outside the repo; `dataSha256` is the hash of the exact aligned bars used (Massive's history window slides daily,
so the stock dev bars were cached and hashed; re-running on a later date may lose the earliest sessions).

**Stocks, `bk500_stock_rs63_v1`: DEV_KILL (informational).** Data 2024-12-20..2026-08-26 (Massive plan history is only about two years), eval from 2025-03-26
(357 sessions, 63 sessions of warm-up). dataSha256 `cb776dc6ffe78e302b6e6f76a14fe23df6739c369c4498ea811b7e8b9694f42b`.

| cost/side | final $ | P&L $ | max DD | round trips | win % | avg hold | mean / median $ per month | buy&hold EW $ | SPY B&H $ | random p50 / p90 $ |
|---|---|---|---|---|---|---|---|---|---|---|
| 3 bps | 704.60 | +204.60 | 19.21% | 8 | 87.5 | 44 sessions | 11.38 / 13.14 | 683.16 | 684.42 | 673.09 / 797.27 |
| 6 bps | 701.22 | +201.22 | 19.21% | 8 | 87.5 | 44 sessions | 11.20 / 13.12 | 682.75 | 684.01 | 669.86 / 793.46 |

It beat buy and hold net of 1x and 2x costs but NOT the random-timing p90 (the random control is invested about 99% of the time in a uniformly random ETF, and
the 2025-26 window rewarded some ETFs, notably GLD, enormously, so asset luck sets that p90). 10 of 18 partial months made at least $10; July 2026 lost $43 and March 2026
lost $81. One regime, 8 round trips: very low statistical power.

**Crypto, `bk500_crypto_donchian55_v1`: DEV_PASS (informational).** Data 2016-10-01..2026-08-26, eval from 2017-01-01 (3525 days).
dataSha256 `2e3a6ecf1f97fb34d7888e8f0348da663e1d4f424a8a84655525d084d328cac7`.

| cost/side | final $ | max DD | round trips | win % | avg hold | buy&hold EW $ | BTC B&H $ | random p50 / p90 $ |
|---|---|---|---|---|---|---|---|---|
| 60 bps | 206,570.88 | 62.58% | 37 | 54.05 | 40 days | 95,174.95 | 39,317.15 | 4,901.35 / 36,959.89 |
| 120 bps | 131,974.66 | 63.91% | 37 | 54.05 | 40 days | 94,029.42 | 38,843.93 | 3,131.39 / 23,613.05 |

Read it honestly: the compounded dollar figure is dominated by 2017 (47.6x of the 413x). Year multiples: 2017 47.59x, 2018 0.75x, 2019 1.70x, 2020 3.41x, 2021 1.07x,
2022 0.80x, 2023 1.60x, 2024 1.64x, **2025 0.98x, 2026 (to Aug) 0.92x**. It makes a typical month of exactly $0 (median), 42 of 116 months were positive, and it has a
63% drawdown. BTC and ETH are two survivors (survivorship-biased, delisted coverage MISSING). It does not look like a steady $10-50 a month; it is a rare large-win
trend lane. Realistically, $10-50 a month on $500 is 2-10% a month, far above what any robust short-term rule delivers after fees.

## Reproduce

```
pnpm -s exec tsx src/bakeoff500/cli.ts spec
pnpm -s exec tsx src/bakeoff500/cli.ts dev --lane both --out-dir <outside-the-repo> [--cache-dir <outside-the-repo>]   # stocks need MASSIVE_API_KEY
pnpm -s exec tsx src/bakeoff500/cli.ts check --file <out>/bakeoff500-dev-crypto.json
pnpm -s exec tsx src/bakeoff500/cli.ts forward --out-dir <outside-the-repo>    # refuses until the clock file has a start date
```

An independent re-implementation of both rules in Python on the cached bars reproduced the final values (stocks 704.5957, crypto 206570.8845).

# bakeoff500_v2: $500 compounding PAPER bake-off, stocks/ETFs vs crypto, two tracks

**PAPER / RESEARCH ONLY. Zero live orders, no broker or order code path, proven:false, liveReady:false. The forward clock has NOT started.** Spec of record: BUI-38 Revision 3 (Peace, 2026-12-15 3:32 PM MT). This replaces bakeoff500_v1 (one rule per lane) completely.

## What this answers

Whether a small ($500, fractional units, fully compounded, long-only, cash earns 0) account can beat plain buy and hold in stocks/ETFs or in crypto, after realistic costs, with a result that survives the multiple-testing burden of everything PeaceSTOCKS has already tried. Dollar target context ($10-50 a month) is reported but is **not** a gate.

## Tracks and manifests (frozen, hashed, locked before any result)

- **Track A (slow)**: trend, time-series momentum, volatility targeting, slow rotation. 12 variants for stocks/ETFs (SPY, QQQ, IWM, EFA, TLT, GLD), 12 for crypto (BTC-USD, ETH-USD). Stocks weekly (Friday close) or every 4th Friday; crypto weekly or slower (Sunday close UTC).
- **Track B (short-term research)**: holds under a week, may find nothing. Five stock variants (turn of month x3, Monday-to-Thursday short momentum, trend-gated Monday-to-Thursday) and two crypto probes (weekend, 3-day momentum). Each carries a written hypothesis and prior. No dip-rebound, no 10-minute intraday, none of Lane 1 / eq_dip_rebound_v1 / eq_intraday_10m_v1 / etf_trend_rot_v1 (all four are counted as earlier trials).
- Manifest A hash `b01297cf3200949fc95f262553d90b84d3f4ec959df23a85fe7ebd21978f2089`, manifest B hash `a8988831df68ef4aceed36dbc2320ca8c3990c5284d4c64f36bc26785cbce8a9`, protocol hash `6c1f63c222de841199297851af0568664f01477eadb7e7498b8d213b6387ee62`. The module refuses to load if a manifest and its pinned hash disagree; any change is a new strategy id and a new manifest. `cli spec` prints every per-variant hash.

## Data

- Stocks/ETFs research history (2004-11-18 onward): free Yahoo v8 daily bars, total-return adjusted (adjclose; open scaled by adjclose/close), reconciled per symbol against a second Yahoo request (query2 raw close + dividends) within 25 bps CAGR and 5 calendar-date differences (all six symbols reconcile within 1 bp/yr). **Same-vendor caveat**: both reconcile sources are Yahoo; there is no independent vendor for pre-2024 history because Massive's plan window is about two years. Forward stock data uses the allowed Massive endpoints only (daily bars, dividends, splits) through `$MASSIVE_API_KEY` in a header.
- Crypto: public Coinbase Exchange daily candles (open, high, low, close), BTC-USD and ETH-USD, from 2016-06-01.
- Windows: stocks dev 2004-11-18..2015-12-31 (first 260 sessions are indicator warm-up), holdout 2016-01-01..2026-08-26; crypto dev 2016-06-01..2021-12-31 (270 warm-up days), holdout 2022-01-01..2026-08-26. Everything from 2026-08-27 stays sealed. Every fetch carries a cutoff and rows after it are dropped from their timestamp alone.

## Costs

Stocks/ETFs 3 bps per side, $0 commission, fractional units. Crypto: Coinbase Intro-tier assumption 90 bps taker (market) / 50 bps maker (limit). **The crypto fee tier is held by Peace and is NOT CONFIRMED.** Crypto limit orders use a through-fill model: a resting limit at the decision close fills only if the next day trades through it (buy: low below, sell: high above), at the limit price, one day valid; an unfilled order is retried by the next daily target. Track A crypto is gated at 90 bps market; Track B crypto must clear 2x costs under the limit model. Every result is shown at 1x and 2x costs, and the gate is at 2x.

## Controls and statistics

- Buy and hold of the variant's own universe (equal weight), exposure-matched buy and hold (same basket at the strategy's mean exposure, rest cash), and a random-timing null by circular shifts of the strategy's own daily target path (up to 500 shifts, keeps exposure, trade count and holding times exactly); must beat the null's 90th-percentile Sharpe.
- Significance: one-sided circular block bootstrap (block 6 days, 20,000 resamples) of the mean daily net excess return versus the exposure-matched control at 1x costs. Holm correction over all 31 new variants **plus every earlier PeaceSTOCKS trial as a p = 1 placeholder (documented lower bound 470; see PRIOR_TRIALS in spec.ts)**. The report also states the expected number of raw chance passes (31 x 0.05 = 1.55).
- **Power first**: the minimum detectable effect is computed from dev-window prices only and printed before any result. Track A: minimum detectable annualized excess, uncorrected and Holm-corrected. Track B: minimum detectable edge per trade against the 2x round-trip cost; larger means INSUFFICIENT POWER (reported, not eligible).
- Dev gate at 2x costs (all required): Sharpe at least buy-and-hold plus a margin (0.05 stocks, 0.20 crypto), max drawdown below buy and hold, Sharpe above the random-timing p90, positive mean excess versus the exposure-matched control, raw bootstrap p below 0.05 at 1x, sufficient power. One primary per market per track (lowest raw p among gate passers), **named before the holdout**.
- Holdout: confirmatory, **one touch per primary**, no change afterwards. Pass = the gate criteria at 2x on the holdout with bootstrap p below 0.05 divided by the number of primaries touched. The command is guarded by a confirm token, requires named primaries in the committed clock file, and writes a one-touch marker. **It has not been run.**

## Paper plumbing

- One execution path: backtest, forward run and replay all advance the same `liveStep` and `Book`.
- 60-session replay: the last 60 sessions run as a batch backtest and day by day on data truncated to each completed close; signal values, target weights, trade versus no-trade days and equity must match exactly (all 31 variants pass; a look-ahead rule is caught in the tests).
- Synthetic round trip: forced buy then sell at 3, 90 and 180 bps with a closed-form fee and cash check; every Track A variant also makes a buy and a sell on a synthetic rise-then-fall path.
- Halts: each strategy halts at 1.25 x its own dev max drawdown at 2x costs (rounded up to 1%, between 10% and 40%); all lanes stop at a 15% total paper loss; a fee-drag flag when fees exceed half of gross gains after at least 10 fills. Halted strategies stay on the scoreboard and keep being tracked.

## Decision rule and reporting

- Win = better Sharpe **and** smaller max drawdown than buy and hold, plus beating random timing, at 2x costs. Elimination only after 6-8 weeks of forward data. Promotion: Track B needs at least 30 trades and at least 8 weeks; Track A at least 6 months forward plus daily-net-return block-bootstrap significance versus the controls (Holm across primaries); there is no 30-trade minimum for Track A (ruled Dec 15, 3:33 PM MT, delegated to Auditor) and the trade count is reported. Default if nothing wins: buy and hold, or not viable at this account size.
- After-tax column uses an illustrative 24% ordinary rate (an assumption, not Peace's personal rate).
- `cli forward` prints one line per lane for the daily 5:15 PM paper report with dollars versus buy and hold, matched buy and hold and the random-timing median, plus a month-to-date context line with the expected-range note. It refuses while the clock's startDate is null or primaries are unnamed.
- The live-pilot document is **design only**: docs/BAKEOFF500_LIVE_PILOT_DESIGN.md. Nothing live is built and no order or broker code exists.

## Dev result (selection window)

**ZERO_SURVIVORS.** No variant cleared the dev gate at 2x costs, no variant reached raw bootstrap p below 0.05 even before correction (lowest raw p 0.285), and no primary is named. At 2x costs 26 of 31 variants had lower drawdown than buy and hold, only 6 matched the Sharpe margin, only 1 beat its random-timing p90, and 0 passed the bootstrap. All five Track B stock variants are INSUFFICIENT POWER, and the two crypto Track B probes lost most of their capital at 2x limit-order costs. Honest reading: on 2005-2015 stocks and 2016-2021 crypto, these rules mostly cut drawdown but did not beat buy and hold per unit of risk after costs, and a $500 account cannot detect anything small. The default is therefore buy and hold or not viable at this account size, and the forward clock has nothing to follow. Full tables: docs/BAKEOFF500_V2_DEV_RESULTS.md.

## Disclosures

- Prior looks (counted as trials): bakeoff500_v1's first dev looks (stock rs63, crypto donchian55) used overlapping dev windows; the Arena roster, research harness variants and the crypto autoresearch search are counted from documentation, so 470 is a lower bound.
- The 2008 crash and the 2017-2021 crypto run dominate their dev windows; results are regime dependent.
- Cash earns 0 (no T-bill yield), which flatters nothing but slightly penalizes cash-heavy rules.
- The Arena 90 bps shadow column (a separate PR) changes no strategy; it only shows what the existing arena would look like at Coinbase Intro-tier taker cost.

## How to run

```
pnpm exec tsx src/bakeoff500/cli.ts spec
pnpm exec tsx src/bakeoff500/cli.ts mde    --out-dir /tmp/bakeoff500 --cache-dir /tmp/bakeoff500/cache
pnpm exec tsx src/bakeoff500/cli.ts dev    --out-dir /tmp/bakeoff500 --cache-dir /tmp/bakeoff500/cache
pnpm exec tsx src/bakeoff500/cli.ts replay --out-dir /tmp/bakeoff500 --cache-dir /tmp/bakeoff500/cache
```

The workflow `.github/workflows/bakeoff500.yml` is manual and main-only (no schedule). Out dirs inside the repo are refused.

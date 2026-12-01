# Phase 2 Round 2 Pre-Registered Sizing / Vol-Target Family (`research-preregistration-round2`)

Machine-readable specification: `config/research-preregistration-round2.json` (4 candidates, **all `NOT_RUN`**).
Immutable ledger anchor: a new `PREREGISTER` line appended to `research-ledger/preregistration.jsonl` (chained onto tip `ed8adae2a16cf29d0bccd0e3842e5df7f305929570b1cd05e29cb84868d9fc55`), enforced by `src/research-ledger-check.ts`.

Round 1 (`config/research-preregistration-v1.json` and `docs/RESEARCH_PREREGISTRATION.md`) is unchanged and remains reproducible via `tsx src/research-ideas-cli.ts ideas --round 1`. This document only adds the Round 2 family.

## Ground Rules & Contamination Guard

- **Development window:** `2025-03-03..2026-08-26` (5 rolling folds, 63 train / 63 test / 2 embargo, 307 pooled test sessions).
- **Held-out window:** `2026-08-27..2026-11-20` (61 sessions; 60 scorable exits up to `2026-11-23`). The holdout stays **100% SEALED** (`heldOutEvaluated: false`). Round 2 must not read bars `>= 2026-08-27`, must not call `holdout-eval` or `unseal`, and may only `REGISTER` on the reserved window.
- **Contamination disclosure:** `2026-08-27..2026-11-20` was previously evaluated in `#124`, and `2026-08-27..2026-11-19` was peeked in the `#127` paper-trading replay (`-0.558%/day` gross on `TOP_15_OVERALL`, `-13.7%` universe). None of these 4 candidates was designed or tuned around that peek (no down-market / regime-switch tilts; membership is the already-preregistered `hysteresis_hold_top25` list). Auditor will verify anti-peek compliance before any single `HeldOutSeal.evaluateOnce` run.
- **Side-by-side only:** `DEFAULT_SCANNER_CONFIG`, `TOP_15_OVERALL`, and `config/paper-rules-v5.json` remain untouched for the live paper trial.
- **Cumulative Holm family:** `m = 32` = 28 already-registered hypotheses (15 post-backfill baseline variants + 13 Round 1 ideas) + these 4 new sizing variants. The pass bar in `src/research-verdict.ts` is unchanged: 100% positive folds (`5/5`) vs **both** equal-weight universe and SPY after `>= 10 bps`/side costs, Holm-adjusted `p < 0.05` across the cumulative family, pooled net max drawdown `<= 15%` and `<= 1.25x` SPY drawdown, plus one-time held-out pass, short operational live-paper confirmation, and tiny initial live capital (`<= $100`).

## Membership (identical for all 4 variants)

All four variants keep **`hysteresis_hold_top25`'s exact ranking and membership**:

- Score: winsorized (1%/99%) cross-sectional z-score blend with the existing 5-factor weights (`MOMENTUM_60D` 0.25, `RETURN_20D` 0.20, `RELATIVE_STRENGTH_MARKET_20D` 0.20, `VOLATILITY_20D` 0.20 inverted, `AVG_DOLLAR_VOLUME_20D` 0.15).
- Hysteresis: enter at rank `<= 25`, hold while rank `<= 60`, drop when rank `> 60` (`rank_hysteresis_enter_25_exit_60`).
- Strictly long-only, no leverage, no regime or down-market tilt. Only the **sizing** of the already-held names changes.

## The 4 Variants

1. **`hyst25_invvol`:** inverse-20d-vol weights across the held top-25 (100% invested when any held name exists).
2. **`hyst25_voltarget_10`:** equal-weight across the held top-25, then a trailing 20d realized *unscaled sleeve* vol-target at **10%** annualized (`scale = min(1, 0.10 / realizedAnnualizedVol)`), remainder in 0% cash.
3. **`hyst25_invvol_voltarget_10`:** inverse-20d-vol sleeve, then the same **10%** vol-target cash scale.
4. **`hyst25_invvol_voltarget_12`:** inverse-20d-vol sleeve, then a **12%** annualized vol-target cash scale.

## Auditor Rule 1 — Strictly point-in-time vol

### Stock 20d vol (`invvol`)

The feature is the existing development-cache field **`VOLATILITY_20D`**, computed by `reconstructFeatures` in `src/features.ts`:

- **Units:** annualized volatility (e.g. `0.20` = 20%).
- **Sample:** last 21 closes with `sessionDate <= D` (D's close included) give 20 close-to-close daily returns. Bars after D are filtered out before the calculation.
- **Estimator:** sample standard deviation with **`ddof = 1`** (divide by `n - 1` = 19), then times **`sqrt(252)`**.
- Inverse-vol weights use only this already-computed `<= D` feature. They never read D+1 or D+2 bars.

### Portfolio 20d vol (`voltarget`)

Research portfolio returns are **open(D+1) -> open(D+2)** (`DevCacheSession.entryDate` / `exitDate`, same horizon as the paper ledger). The return of session **S** is known on decision date **D** only when:

- `S.exitDate > S.sessionDate` (a genuine two-open horizon, not a trailing no-exit placeholder), and
- `S.exitDate <= D`.

A return that exits on **D+1** or **D+2** is **not** used to size session D. In session index terms this is a **2-session lag**: at session index `k`, only sessions `i` with exit on or before `sessions[k].sessionDate` count (typically `i <= k - 2`).

The vol-target is computed from the trailing **20** such completed **unscaled sleeve** gross returns (the 100%-invested equal-weight or inverse-vol book, **before** cash scale and **before** costs). Using the unscaled sleeve avoids a feedback loop from prior scales.

### Warm-up and annualization

- If fewer than **20** completed point-in-time sleeve returns exist, **`scale = 1.0`** (fully invested sleeve; not a tuned fractional scale).
- Once 20 or more exist, use the **trailing 20** only (not an expanding window).
- Realized annualized vol = sample standard deviation of those 20 daily sleeve returns (**`ddof = 1`**, divide by 19) times **`sqrt(252)`**.
- `scale = min(1, target / realizedAnnualizedVol)`. If realized vol is 0, `scale = 1.0`. The uninvested residual is cash.

## Auditor Rule 2 — Full weight-change turnover costs

Costs match the existing harness formula in `src/research-costs.ts`:

- `turnover_t = sum_i |w_{i,t} - w_{i,t-1}|` (one-way traded notional; both buys and sells; `w_{i,-1} = 0` on the first session of a range; the last session of a fold also sells everything).
- `cost_t = turnover_t * 10 bps / 10_000`.
- So 100% turnover (`turnover = 1`) costs 10 bps per side; a full exit-and-rebuy (`turnover = 2`) costs 20 bps.

This charge applies to **every** weight change, not just membership adds/drops:

- Daily **inverse-vol rebalances** among a fixed held set (`sum |w_t - w_{t-1}| * 10 bps`).
- Daily **vol-target cash-scale** changes (e.g. scaling all holdings from 1.0 to 0.6 trades 0.4 notional = 4 bps).

## Auditor Rule 3 — Cash earns 0%

Uninvested weight `1 - sum_i w_{i,t}` earns **exactly 0%**. There is no invented risk-free rate. Gross return is `sum_i w_{i,t} * r_{i,t}` over names with a finite outcome. Holding 50% cash therefore halves the sleeve gross return and adds nothing else.

## Auditor Rule 4 — Vol floor and missing outcomes

- **Vol floor:** `VOL_FLOOR_ANNUALIZED = 0.05` (5%), in the same annualized units as `VOLATILITY_20D`. Any `NaN`, `null`, non-finite, or `<= 0` vol, and any positive vol below the floor, is clamped to `0.05` before `1/vol`. Names are **not** dropped from the hysteresis held set for missing or tiny vol, so `1/vol` never becomes `Infinity` / `NaN`.
- **Missing outcomes:** weights `w_{i,t}` are decided at session D from membership and (when used) point-in-time vols and already-completed sleeve returns, with `w_{i,t} >= 0` and `sum_i w_{i,t} <= 1`. If a held name later has a missing outcome, **do not** renormalize the survivors using that future knowledge. The missing name contributes **0** to gross (same as cash) and its decided weight still participates in turnover. Total exposure stays `<= 1 + 1e-12`.

## How to run

```
pnpm -s exec tsx src/research-ideas-cli.ts ideas --round 2 ...
```

`--suite round2` is accepted as an alias. `--round 1` reproduces the original 13-idea evaluation at Holm `m = 28`. The development feature cache is still streamed (`createReadStream` + `readline`) and is never committed. The `research-ideas.yml` workflow runs Round 2 on `main` only, after verifying the committed Round 2 `PREREGISTER` (`baselineVariantsCount: 28`, 4 new idea IDs, `holmFamilySize: 32`, config and doc SHA-256).

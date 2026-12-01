# Phase 2 Round 3 Pre-Registered Low-Volatility Selection Family (`research-preregistration-round3`)

Machine-readable specification: `config/research-preregistration-round3.json` (4 candidates, **all `NOT_RUN`**).
Immutable ledger anchor: a new `PREREGISTER` line (seq 7) appended to `research-ledger/preregistration.jsonl`, chained onto tip `7650e3d551c6f954a671c8c0ff6d6e5acbb04b56bec2abac945a44cfdd6ceff3`, enforced by `src/research-ledger-check.ts`.

Round 1 (`config/research-preregistration-v1.json`, `docs/RESEARCH_PREREGISTRATION.md`) and Round 2 (`config/research-preregistration-round2.json`, `docs/RESEARCH_PREREGISTRATION_ROUND2.md`) are unchanged and remain reproducible via `tsx src/research-ideas-cli.ts ideas --round 1` and `--round 2`. This document only adds the Round 3 family.

## Ground Rules & Contamination Guard

- **Development window:** `2025-03-03..2026-08-26` (5 rolling folds, 63 train / 63 test / 2 embargo, 307 pooled test sessions).
- **Held-out window:** `2026-08-27..2026-11-20`. The holdout stays **100% SEALED** (`heldOutEvaluated: false`). Round 3 must not read bars `>= 2026-08-27`, must not call `holdout-eval` or `unseal`, and may only `REGISTER` on the reserved window.
- **Contamination disclosure:** `2026-08-27..2026-11-20` was previously evaluated in `#124`, and `2026-08-27..2026-11-19` was peeked in the `#127` paper-trading replay (`-0.558%/day` gross on `TOP_15_OVERALL`, `-13.7%` universe). None of these 4 candidates was designed or tuned around that peek: they are fully-invested, long-only, low-volatility selection rules with no down-market or regime-switch tilt, chosen from the Round 2 finding that cash scaling lost to a fully-invested benchmark in strong bull folds. Auditor will verify anti-peek compliance before any single `HeldOutSeal.evaluateOnce` run.
- **Side-by-side only:** `DEFAULT_SCANNER_CONFIG`, `TOP_15_OVERALL`, and `config/paper-rules-v5.json` remain untouched for the live paper trial.
- **Cumulative Holm family:** `m = 36` = 32 already-registered hypotheses (15 post-backfill baseline variants + 13 Round 1 ideas + 4 Round 2 sizing variants) + these 4 new selection variants. The pass bar in `src/research-verdict.ts` is unchanged: 100% positive folds (`5/5`) vs **both** equal-weight universe and SPY after `>= 10 bps`/side costs, Holm-adjusted `p < 0.05` across the cumulative family, pooled net max drawdown `<= 15%` and `<= 1.25x` SPY drawdown, plus one-time held-out pass, short operational live-paper confirmation, and tiny initial live capital (`<= $100`).

## Constraints common to all 4 variants

- Strictly **long-only**, **100% invested** whenever at least one name is eligible, **no cash scaling, no vol-target, no leverage**, no regime / down-market tilt.
- Membership uses the same hysteresis as `hysteresis_hold_top25`: enter at rank `<= 25`, hold while rank `<= 60` (`rank_hysteresis_enter_25_exit_60`).
- Every input is the **session-D point-in-time** value (see Rule 1).

## `compositeScore` (the existing score, pinned)

`compositeScore` is the existing `hysteresis_hold_top25` score from `scoreIdea` in `src/research-idea-scores.ts`: a weighted sum of winsorized (1% / 99%) cross-sectional z-scores with weights summing to 1.0 (`MOMENTUM_60D` 0.25, `RETURN_20D` 0.20, `RELATIVE_STRENGTH_MARKET_20D` 0.20, `VOLATILITY_20D` inverted 0.20, `AVG_DOLLAR_VOLUME_20D` 0.15).

- **Sign / range:** it is **signed and unbounded**, roughly zero-mean (about `-3..+3`); it is **not** `0..100`. Higher is better. Names missing any of the five inputs have no composite and are never selected.
- Because it already contains an inverted `VOLATILITY_20D` term, Round 3 tests a **stronger** low-volatility tilt on top of an existing mild one.

## The 4 Variants (2 x 2: selection x weighting)

| id | selection pool | ranking score | weights |
| --- | --- | --- | --- |
| `lowvol_q50_comp_hyst25_ew` | low-vol half | `compositeScore` desc | `1 / N` |
| `lowvol_q50_comp_hyst25_invvol` | low-vol half | `compositeScore` desc | inverse-20d-vol |
| `risk_adj_comp_hyst25_ew` | risk-adjusted pool | `compositeScore / max(vol, 0.05)` desc | `1 / N` |
| `risk_adj_comp_hyst25_invvol` | risk-adjusted pool | `compositeScore / max(vol, 0.05)` desc | inverse-20d-vol |

The `_ew` and `_invvol` variants of one selection hold **identical names**; they differ only in weights.

### Valid vol (missing vol can never masquerade as low vol)

`VOLATILITY_20D` is **valid** only if it is a finite number `> 0`. `null`, `undefined`, `NaN`, `+-Infinity`, `0`, and negative values are **invalid**, and a name with invalid vol is **excluded from both selection pools** (so a missing vol can never rank as the lowest vol). Round 2's floor-then-keep rule applies only to weighting a name that is already validly selected; since validity is required to enter a pool and to remain in it, every held name has a valid vol.

### Pool 1: low-vol half (`lowvol_q50_comp_*`)

1. Median population: **all** session-D candidates with valid `VOLATILITY_20D` (whether or not they have a composite).
2. **Median formula (pinned):** sort the `N` valid vols ascending. Odd `N`: the element at 0-based index `(N-1)/2`. Even `N`: `(v[N/2-1] + v[N/2]) / 2`. `N = 0`: no median, so the pool is empty.
3. Pool: valid vol **and** finite composite **and** `vol <= median` (ties at the median are in).
4. Rank by `compositeScore` descending; ties by `securityId` ascending (`localeCompare`, identical to `rankScores`).

### Pool 2: risk-adjusted composite (`risk_adj_comp_*`)

1. Pool: valid vol **and** finite composite **and** `compositeScore > 0`.
2. Score: `compositeScore / max(VOLATILITY_20D, 0.05)` (the same `VOL_FLOOR_ANNUALIZED = 0.05` as Round 2). Strictly positive, increasing in composite, decreasing in vol.
3. Rank by that score descending; ties by `securityId` ascending.
4. **Why the `compositeScore > 0` gate:** the composite is signed. For a non-positive composite, dividing by a smaller vol makes the number more negative, which would reward *higher* volatility and invert the intent of a risk-adjusted score. Excluding non-positive composites keeps the ratio monotone in the intended direction. In a large universe the top-60 by this ratio are expected to be positive composites already, so the gate should matter mainly in degenerate small universes; it is pinned so the rule is well defined everywhere.

### Hysteresis exit rule (pinned)

Rank is the 1-based rank within **that day's pool ranking**. A name enters when its rank is `<= 25`. A previously held name is kept only if it is **in today's pool** **and** its rank is `<= 60`. A held name exits cleanly at D if it left the pool (no longer in the low-vol half, composite or vol became invalid, or non-positive composite for the risk-adjusted pool) **or** its rank is `> 60`. Held state is tracked per pool (the `_ew` and `_invvol` variants share one), and a session with no candidates neither emits lists nor resets held state.

### Weights (pinned)

- **Equal weight:** `w_i = 1 / N` across held names.
- **Inverse vol:** `w_i = (1 / max(vol_i, 0.05)) / sum_j (1 / max(vol_j, 0.05))`. A tiny vol such as `0.001` is floored to `0.05` before inversion.
- `w_i >= 0` and `sum_i w_i = 1.0` whenever `N > 0` (100% invested, no cash scale). If `N = 0` the sleeve is uninvested and earns exactly `0%`.

## Rule 1 — Strictly point-in-time features (`<= D`)

`compositeScore`, `VOLATILITY_20D`, and the cross-sectional median of `VOLATILITY_20D` are all computed from session D's values only. `VOLATILITY_20D` comes from `reconstructFeatures` in `src/features.ts`: annualized sample standard deviation (`ddof = 1`) of the 20 close-to-close returns from the last 21 closes with `sessionDate <= D` (D's close included), times `sqrt(252)`; bars after D are filtered out first. Choosing and weighting session D never reads D+1 or D+2 bars, returns, or features, and never reads D's own outcome. A future-perturbation test changes later sessions' features and outcomes (and D's own outcome) and proves D's membership and weights are unchanged.

## Rule 2 — Full weight-change turnover costs

Costs match `src/research-costs.ts`: `turnover_t = sum_i |w_{i,t} - w_{i,t-1}|` (`w_{i,-1} = 0` on the first session of a range; the last session of a fold also sells everything) and `cost_t = turnover_t * 10 bps / 10_000`. This applies to **every** weight change, including daily inverse-vol rebalances among a fixed held set and hysteresis adds/drops. `MIN_COST_BPS_PER_SIDE = 10` is enforced; `--bps` below 10 is refused before data load.

## Rule 3 — 100% invested, cash earns 0%

When `N > 0`, `sum_i w_{i,t} = 1.0`. When `N = 0`, or when a held name later has a missing outcome, the uninvested / missing weight earns exactly `0%` (no invented risk-free rate). A missing outcome is **not** renormalized away: the name keeps its decided weight, contributes `0` to gross, and still counts in turnover.

## Rule 4 — Vol floor and missing-vol handling

`VOL_FLOOR_ANNUALIZED = 0.05` in the same annualized units as `VOLATILITY_20D`. Missing / null / `NaN` / `<= 0` vol excludes a name from selection (see above); a valid vol below `0.05` is floored for the risk-adjusted score and for inverse-vol weights. `1/vol` is therefore always finite and bounded.

## How to run

```
pnpm -s exec tsx src/research-ideas-cli.ts ideas --round 3 ...
```

`--suite round3` is accepted as an alias. `--round 1` and `--round 2` still reproduce the earlier evaluations (Holm `m = 28` and `m = 32`). The development feature cache is still streamed (`createReadStream` + `readline`) and is never committed. The `research-ideas.yml` workflow runs Round 3 on `main` only, after verifying the committed Round 3 `PREREGISTER` (`baselineVariantsCount: 32`, 4 new idea IDs, `holmFamilySize: 36`, config and doc SHA-256).

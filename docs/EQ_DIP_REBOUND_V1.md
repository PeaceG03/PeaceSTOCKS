# eq_dip_rebound_v1: frozen US-equities dip-rebound hypothesis (paper / research only)

`proven: false` · `liveReady: false` · zero live orders. This is Claude's pre-registered hypothesis, frozen in
`src/eq-dip-rebound/spec.ts` and tested on the development window only. It never reads, loads or evaluates the sealed
holdout. A `DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT` would only earn a later, separately approved, one-shot holdout run.

**Frozen spec SHA-256 (`specHash`):** `aaee32d71fc78794978b1811175c0f09aef48913ddd9795ccf020e301c4a4b28`
(canonical `stableJson` of `FROZEN_SPEC`, pinned as `FROZEN_SPEC_HASH` and verified at module load; computed before the first dev run).

## 1. Step 0: what the data actually is

| Question | Finding (source) |
| --- | --- |
| Daily-bar layout | R2 `permanent/daily-bars/<YYYY-MM>.jsonl` (plain JSON lines, one row per security-session; sidecar manifests per month), `permanent/corporate-actions.jsonl`, `permanent/security-master.json` (`docs/STORAGE.md`, `src/research-r2-sync.ts`). |
| Columns | `securityId, sessionDate, open, high, low, close, volume, revision, dataQuality, flags, provenance`. |
| Adjusted? | **Unadjusted** (`flags: [MASSIVE_GROUPED_DAILY, UNADJUSTED]`). Splits, reverse splits and dividends (cash amount, ex-date) are in `corporate-actions.jsonl` (`SPLIT` / `REVERSE_SPLIT` with `split_from/split_to`, `DIVIDEND` with `cash_amount`). |
| Ticker metadata | Security master: `assetType` is `STOCK` or `ETF` only, `exchange` is a MIC (`XNAS`, `XNYS`, `XASE`, `ARCX`, `BATS`, ...), `status` ACTIVE/INACTIVE. ADRs, warrants and funds-as-stocks are **not** labelled and cannot be excluded. |
| Earnings calendar | **None** in R2. The frozen proxy applies (skip signals with a day-`t` 1-day return below -15%, count logged). |
| Delisted dataset | R2 `delisted-survivorship/` (Reply Dust zstd-19 + pinned dictionary): sealed catalog manifest, per-listing daily and actions manifests; pull window 2024-11-25..2025-12-31 only (`docs/DELISTED_SURVIVORSHIP.md`). The reader here uses the catalog manifest only. |
| Daily-bar coverage | First stored session **2024-10-07** (the Net landing check pins `firstSession 2024-10-07`); `docs/CURRENT_STATUS.md` records the gaps 2025-09-22..09-30 and 2025-10-29..2026-08-20, which the 2026-10-12/13 refill (`corporate actions` ranges 2025-09-22..2026-08-20, 211 sessions) closed. The local eval snapshot loaded for the dev run has **473 sessions 2024-10-07..2026-08-26 with 0 calendar gaps over 4 days**. |
| Massive plan | Basic (about 2 years of history): nothing earlier than 2024-10 exists to backfill. |
| Local data / R2 access | A local eval snapshot (`/workspace/peacestocks-eval-data/raw`, daily bars 2024-10..2026-11, master, corporate actions) exists on the box. The delisted catalog is **not** local and the PeaceSTOCKS R2 bucket name and read keys are not in the box environment, so R2 is effectively GitHub-Actions-only (`environment: site`). |

Consequence: Claude's target split (dev 2015-01-01..2022-12-31, holdout 2023-01-01..2026-06-30) is **impossible** (no bars before
2024-10-07). With the frozen "at least 252 prior completed bars" rule, the first scan date is 2025-10-09, so the usable dev window is
about ten months (216 scan dates) of one regime, and only two calendar years (2025 and 2026) enter the year rule.

### Spent equities holdout windows (every one found)

| Window | Where it was used or looked at |
| --- | --- |
| `2026-08-27..2026-11-20` | Sealed holdout of the equities autoresearch, intraday and research tracks. Evaluated in the earlier held-out eval (#124); `2026-08-27..2026-11-19` peeked in the #127 paper-trading replay (`research-ledger/preregistration.jsonl` PEEK_DISCLOSURE); the one-shot intraday holdout of trial seq 876 targeted it (`docs/AUTORESEARCH_INTRADAY_DESIGN.md` 8.9). Ledger `heldout.jsonl` has 36 REGISTER records and no EVALUATE / UNSEAL for it, but the window is not pristine. |

Both `autoresearch-ledger` and `autoresearch-intraday-ledger` are empty on `main`; nothing else spends an equities window.

## 2. Dev vs sealed holdout (chosen split)

| Window | Dates | Status |
| --- | --- | --- |
| Dev | `2024-10-07..2026-08-26` (scan dates start 2025-10-09; last scan date 2026-08-19 so every exit is inside dev) | the only data this spec may read |
| Spent, excluded from both | `2026-08-27..2026-11-20` | never reused |
| Sealed holdout | `2026-11-23..2027-06-30` | forward window that did not exist when the spec was frozen; never read. Disclosure: the daily scanner already stores sessions after 2026-11-20, and other strategies' forward paper tracking looks at them, but this hypothesis was never evaluated there. |

Hard guards: `assertDevEnd` refuses any end date after `2026-08-26` before a file is opened; the loader opens no month after the end
month and drops any row dated after the end date from a substring check before JSON parsing; the report check refuses any
`endDate` or `lastScanDate` after `2026-08-26`.

## 3. Frozen spec

- **Universe** (rebuilt on each signal date `t` from data as of `t`): `STOCK` on XNAS / XNYS / XASE; unadjusted close >= $10; 20-day
  median of `close * volume` >= $20M; >= 252 prior bars (also requires a contiguous SMA(200) window). Tier 1 >= $100M, Tier 2
  $20M..$100M. Names that later delisted are members while they traded.
- **Signal at the close of `t`:** split-adjusted `close[t]/close[t-5] - 1 <= -8%` AND `close[t] > SMA(200)` (adjusted by splits
  effective on or before `t` only). Earnings proxy: skip when day-`t` return < -15% (logged as `earningsProxySkippedCount`).
- **Selection:** at most 20, deepest 5-day drop first, then higher 20-day median dollar volume, then ticker ascending. Equal weight.
- **Entry / exit:** buy at the open of `t+1` (day 1); sell at the close of `t+5` (day 5). Disaster stop: a close <= 0.92 x entry on
  days 1..4 exits at the **next** day's open and pays the full gap. Delisting during the hold exits at the last traded close; with no
  final price the position takes -30% (acquisitions cannot be distinguished). Splits adjust shares; cash dividends dated after the
  entry day are credited at the ex-date.
- **Costs:** $0 commission. Per side `1.5 x (slippage + 5 bps open auction)`: Tier 1 `1.5 x (3 + 5) = 12 bps`, Tier 2 `1.5 x (8 + 5) =
  19.5 bps`; the sell side adds 0.5 bps. Always reported at **1x and 2x**. The optional 10-minute first-bar calibration
  (`max(model, calibrated)`) is implemented in `perSideBps` but this daily-only run does not apply it.
- **Cash account:** no leverage, T+1 (sale proceeds on day `d` buy on `d+1`; a stop exit at the open of `d` is spendable `d+1`), each
  position 1/20 of equity. Cash utilization and entries skipped for unsettled / no cash are reported next to the per-trade returns.

## 4. Controls, statistics, MDE and gate

- **Control A (matched random):** on every scan date with `k` picks, 1,000 deterministic draws (FNV-1a + mulberry32) of `k` stocks
  without replacement from **all** eligible stocks on `t`, same entry, exit, stop and tiered costs.
- **Control B:** equal-weight net 5-day return of all eligible stocks on `t`, same mechanics.
- **Primary sample:** non-overlapping, every 5th scan date (phase 0) with at least one pick; date-level net excess vs A and vs B,
  SE = sd/sqrt(n), clustered t, 95% CI (z = 1.96). Reported with `nonOverlappingDateCount`.
- **Secondary:** all-date Newey-West (Bartlett, lag 5) SE and t; deterministic moving-block bootstrap (block 7, 1,000 resamples) 95% CI.
- **MDE:** `2.8 x SE` of the primary excess (80% power, two-sided), stamped next to the result.
- **Per calendar year** net excess vs A and B on the primary sample; positive years counted. Exploratory (not a gate) SPY > SMA(200) vs <= SMA(200) split on `t`.
- **Pre-registered dev gate (all required, with `Number.isFinite` fail-closed guards):**
  1. primary net excess vs **both** A and B >= **+0.0025** per trade;
  2. clustered t >= **2.0** vs both;
  3. positive net excess in >= `ceil(0.75 x devYears)` calendar years (6 of 8 for eight years; here devYears = 2 so **both** years) vs both;
  4. net excess >= 0 at **2x** costs vs both.

  `verdict = DEV_PASS_ELIGIBLE_FOR_ONE_SHOT_HOLDOUT` only if all four pass **and** `delistedCoverage !== "MISSING"`; otherwise
  `DEV_KILL` with no re-tuning.
- **Survivorship audit (fail-closed):** the read-only delisted catalog manifest supplies the delisted listings; required = STOCK
  listings on the allowed exchanges delisted inside the scan window; covered = those with bars in the daily-bar store. `FULL` (all
  covered), `PARTIAL`, `MISSING` (no or empty catalog, nothing required, or nothing covered). The report also stamps the exact count
  and share of delisted names that were ever eligible and the master-INACTIVE share.

## 5. Local dev run (frozen spec, run once, no re-tuning)

Run on the local eval snapshot (daily bars, master and corporate actions; **no delisted catalog available locally, so
`delistedCoverage` is `MISSING` and the verdict is forced to `DEV_KILL`**; the gate numbers below fail on their own regardless).

- 473 sessions, 2,097,021 stock rows kept, 5,250 securities with bars, 823 splits, 13,605 dividends, 0 invalid rows, 0 calendar gaps.
- 216 scan dates (first 2025-10-09, last 2026-08-19); average eligible 1,557 (Tier 1 789, Tier 2 767); 1,923 ever eligible.
- 11,122 qualifying signals, 4,027 taken, 190 earnings-proxy skips. Exits: 3,118 time, 909 stop-gap (22.6%), 0 delistings in a hold.
- Primary (44 non-overlapping dates, 1x costs): signal -0.465% per trade vs Control A +0.116% and Control B +0.126%.
  - Excess vs A **-0.581%** (SE 0.606%, t -0.96, CI -1.769%..0.606%, MDE 1.696%); vs B **-0.591%** (SE 0.607%, t -0.97, MDE 1.698%).
  - 2x costs: -0.578% vs A, -0.587% vs B. Newey-West t -1.35 for both; block-bootstrap CI vs A -1.259%..0.199%.
  - Years: 2025 +0.335% / +0.334% (12 dates), 2026 -0.925% / -0.937% (32 dates): 1 of 2 positive.
  - SPY regime: above SMA200 n=41, -0.356% vs A; at or below n=3, -3.663% vs A.
- Cash account (1/20 slots, T+1): 921 entries taken, 1,406 skipped for unsettled cash, 1,700 for no cash, average utilization 35.0%, total return -41.0%.
- Gates: excess >= +0.0025 FAIL, t >= 2.0 FAIL, positive years 1/2 (need 2) FAIL, 2x >= 0 FAIL, delisted coverage MISSING (fail closed).
  **Verdict: `DEV_KILL`.** The dev sample is about ten months of one regime with an MDE (about 1.7%) roughly seven times the +0.25% gate,
  so a kill here says "no evidence in this window", not "disproven"; no re-tuning is allowed under this spec id.

The authoritative run (with the R2 delisted catalog) is the dispatch-only `eq-dip-rebound-dev.yml` on `main`.

## 6. Reproduce

```
pnpm -s exec tsx src/eq-dip-rebound/cli.ts run --data-dir <research-r2-sync dir> --out-dir <dir outside the repo>
pnpm -s exec tsx src/eq-dip-rebound/cli.ts check --file <out-dir>/eq-dip-rebound-dev.json
```

`.github/workflows/eq-dip-rebound-dev.yml` is `workflow_dispatch`-only, main-only, `environment: site`, `contents: read`, read-only R2
keys, zero `${{ }}` in `run:`; it syncs dev months (`--heldout-from 2026-08-27`), runs the CLI into `$RUNNER_TEMP/eq-dip-rebound-dev/`,
checks the aggregate-only report, appends the Markdown to `$GITHUB_STEP_SUMMARY` and uploads artifact `eq-dip-rebound-dev`.
`health.yml` stays the only scheduled workflow.

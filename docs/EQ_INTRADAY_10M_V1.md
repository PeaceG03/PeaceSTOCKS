# eq_intraday_10m_v1: frozen intraday 10-minute ETF momentum hypothesis

PAPER / RESEARCH ONLY. `proven: false`, `liveReady: false`, zero live orders, `sealedHoldoutTouched: false`. This document and
`src/eq-intraday-10m/spec.ts` freeze the hypothesis before any dev run. Zero parameter sweep: a DEV_KILL is final and a changed rule is a new
hypothesis with a new id.

- **specHash** (canonical-JSON SHA-256 of `FROZEN_SPEC`, pinned and asserted when the module loads): `82337fe7ff437c435535e1a8542f4c06d58802dd5ac4f39e851925193faf8aca`
- Dev window: **2024-10-07 .. 2026-08-26** only. Any date after 2026-08-26 is refused (`EQ_INTRADAY_REFUSED:sealed-holdout-*`) before a file or
  store key is opened. The spent window 2026-08-27..2026-11-20 and the sealed holdout from 2026-11-23 are never read.

## Step 0: data coverage findings

| Source | Where | Coverage seen from the box |
|---|---|---|
| SPY / QQQ / IWM 10-minute bars | **R2 only**: `permanent/tenmin-reply-dust/<calFrom>_<calTo>/` (Reply Dust, zstd 19 + dictionary, pinned zstd 1.5.7) | **No local copy anywhere** on the box (no 10-minute file under `/workspace/peacestocks-*`, `/workspace/r2-usage`, or the eval data mirror). Documented floor: first stored 10-minute session about 2024-10-11 (the October 2024 one-off range `2024-09-01_2024-10-31`), so the requested start 2024-10-07 is not fully coverable and the 20-session daily warmup pushes the first eligible session to about 2024-11-05. Actual per-ticker spans for 2026 ranges could not be verified without R2 access and surface as the skip rate (fail-closed INVALID above 5%). |
| Daily bars (unadjusted) | `permanent/daily-bars/YYYY-MM.jsonl` (local mirror has 2024-10 onward) | Used for prior regular close, trailing 20-session dollar volume and the session list. |
| Dividends / splits | `permanent/corporate-actions.jsonl` (DIVIDEND `cash_amount`, ex-date = `effectiveDate`; SPLIT / REVERSE_SPLIT `split_from` / `split_to`) | Read through the same synced mirror; only ETF master rows (`assetType: ETF`) for the ticker are used. |

File layout for 10-minute data: `<b64url(securityId)>.<b64url(symbol)>.<fetchFrom>_<fetchTo>[.pN].rdust` plus `manifest.json` per range. Pair
ranges are anchored at 2024-11-01 (`pairRangeForDate` in `src/tenmin-history.ts`). Replies include extended-hours bars (ignored) and omit
no-trade bars. Because the data is R2-only, the dev evaluation runs through `.github/workflows/eq-intraday-10m-dev.yml` (one-off dispatch after
merge, read-only R2, aggregate-only artifact). Without a 10-minute source the CLI emits an INVALID report (fail closed).

## Bar convention

Massive aggregate `t` is the bar START (Unix ms). Bars are named by their America/New_York start time on the 09:30-anchored 10-minute grid: the
**09:50** bar spans 09:50-10:00, **15:50** is the last regular bar (15:50-16:00). A normal day has 39 bars, a half day 21. Required bars:
09:50, 14:50, 15:20, 15:30, 15:40, 15:50. Time conversion is strict, DST-aware America/New_York; a nonexistent or off-grid timestamp is a logged
TIMESTAMP_ERROR skip, never a guess.

## Universe and session hygiene

- Primary **SPY** only (gating). **QQQ** and **IWM** are replications reported separately and never gate; the report status equals SPY's.
- A day is eligible when the trailing 20 strictly-prior completed sessions have a median daily dollar volume >= $1B. Ineligible days are
  counted as liquidity-ineligible, not as skips.
- Skipped and logged: early-close days (EARLY_CLOSE), missing required bars (MISSING_BARS), DST / timestamp errors (TIMESTAMP_ERROR), and
  missing daily inputs (DAILY_MISSING).
- **Fail closed**: skip rate = skipped / denominator; `status: INVALID` when it exceeds 5% (integer test `skipped*20 > denominator`, so exactly 5% is
  valid). Denominator = calendar trading sessions (NORMAL or HALF_DAY) from the first session that has 20 prior stored daily sessions through the dev end.

## Signal, entry, exit, stop (all ET)

- `r1 = close(09:50) / (priorRegularClose - exDividendOnDate) - 1`; the prior close is first brought to the day's share basis for splits.
- `rp = close(15:20) / close(14:50) - 1`. Long if `r1 + rp > 0` (strict), else cash.
- Enter at the **15:30 open**, exit at the **15:50 close**, no overnight hold.
- Disaster stop: a completed 15:30 or 15:40 bar closing at or below 0.99 x entry exits at the **next bar's open** (15:40 open or 15:50 open). The
  15:50 bar is the normal exit bar.

## Costs

Per side = max(1 bp, 0.10 x (H-L)/O) of the 15:30 entry bar; round trip = 2 x per side. Every net metric and gate is repeated at 2x total costs
(4 x per side). `r` = gross return, `net = r - roundTrip`, `net2x = r - 2 x roundTrip`.

## Statistics and controls

- One observation per day. `M_s` = mean net on signal days. `D` = mean gross r on signal days minus mean gross r on non-signal days.
- Newey-West (Bartlett, lag 5): one-sided t for D (slope on a signal dummy); NW t also reported for `M_s`. Deterministic 5-day moving-block
  bootstrap CI (2000 resamples, fixed seed key).
- **Control A**: 10,000 deterministic draws (mulberry32, seed 20261203) of n_sig days without replacement from all valid days; same window, stop
  and costs; reports mean, p95 and a p-value (also at 2x costs).
- **Control B**: always long every valid day, same window, net of costs (1x and 2x).
- Ex-ante MDE `2.5 x sigma_r x sqrt(1/n_sig + 1/n_other)` is stamped in the JSON and Markdown.

## Dev gate

1. `skipRate > 0.05` -> **INVALID**; else `n_sig < 150` -> **INSUFFICIENT**.
2. Else **DEV_PASS** only if ALL hold:
   1. `M_s >= +0.0002` and `M_s > Control B` (net);
   2. `M_s > Control A p95`;
   3. `D >= +0.0003` and one-sided NW(5) `t(D) >= 2.0`;
   4. `M_s` at 2x costs `> 0`;
   5. `D > 0` in BOTH chronological halves of valid days (split at floor(n/2));
   6. `D > 0` after removing the top 5 r days overall AND after removing the top 5 signal-day r (both are computed; the stricter reading gates).
3. Else **DEV_KILL** (no re-tuning). Any NaN metric fails its gate.

## Caveats

- The live feed is 15 minutes delayed; this is a historical dev test only and implies nothing about tradability.
- The final 10-minute pair range (`2026-07-01_2026-08-31`) spills past the dev end: rows at or after midnight ET after 2026-08-26 are skipped
  without being parsed, and range folders starting after 2026-08-26 are never listed (key allow-list).
- A passing dev window is not proof; it only licenses a separately pre-registered, one-shot out-of-sample step.

## Running

```
pnpm -s exec tsx src/eq-intraday-10m/cli.ts run --data-dir <research-data> --out-dir <outside-the-repo>
pnpm -s exec tsx src/eq-intraday-10m/cli.ts check --file <out>/eq-intraday-10m-dev.json
```

`--out-dir` refuses repo paths and symlinks pointing into the repo before any data is read. The workflow `eq-intraday-10m-dev.yml` is
`workflow_dispatch`-only, main-only, `environment: site`, `contents: read`, and uploads only the aggregate report.

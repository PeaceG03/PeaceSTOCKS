# Crypto market scanner (paper / research only)

> **PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS.**
> Every output carries `proven: false`, `liveReady: false`, `delistedCoverage: "MISSING"` and a survivorship
> disclosure. Nothing here is a trade recommendation, a promotion, or an input to any gate. Delisted coins are
> absent from the data, so every statistic is survivorship-biased in the optimistic direction.

> **LANE 1 STATUS: `WATCHLIST_ONLY_NO_VALIDATED_EDGE`.** The PR #184 random-selection control (date-clustered, 42 liquid pairs,
> horizons 5/10/14 days) found `STABILIZING_CANDIDATE` picks returning **-1.7% to -3.1% net** versus **-1.5% to -2.3%** for random
> picks from the same screened-in set: no edge over random, and that control is a survivorship-biased upper bound
> (`delistedCoverage: "MISSING"`). The stamp is in the JSON (`laneStatus`, required by `check`) and the top of the Markdown. The
> screening logic is unchanged; Lane 1 is a watchlist only, never a trade signal.

One manually dispatched run produces **one unified report** (`scanner-report-<asOf>.json` + `.md`) with two lanes:

| Lane | What it does |
| --- | --- |
| 1. Short-term dip-rebound | Scans the **full liquid Coinbase USD spot universe** (discovered live, not a fixed list) for coins near their 30-day low with enough room to rebound after fees. |
| 2. Long-term swing arena | Runs the existing crypto paper arena (all registered roster strategies, locked two-stage evaluation gate, dry run, read-only) on the fixed v2 26-pair universe at the same `costBps` / `executionDelayBars` / `notionalUsd`. |

## Running it

```
pnpm -s exec tsx src/crypto-market-scanner/cli.ts run \
  --out-dir /tmp/scanner-out \
  [--min-volume-24h-usd 1000000] [--cost-bps 50] [--execution-delay-bars 1] \
  [--max-candidates 15] [--notional-usd 10000] [--log-path /tmp/scanner-log/scanner.jsonl]
pnpm -s exec tsx src/crypto-market-scanner/cli.ts check --dir /tmp/scanner-out
```

GitHub: `.github/workflows/crypto-market-scanner.yml` is `workflow_dispatch` only (never scheduled), runs only on
`main`, uses `environment: site`, `permissions: contents: read`, no secrets, validates inputs before checkout, writes to
`$RUNNER_TEMP/crypto-market-scanner/`, appends the Markdown report to the step summary and uploads the artifact
`crypto-market-scanner` (30-day retention).

`--log-path <file>` (optional, `run` only) appends exactly one JSON line per run (never overwrites; parent directory created) with
`loggedAt`, `asOf`, `laneStatus`, `costBps`, `minVolume24hUsd`, `notionalUsd`, `proven: false`, `liveReady: false`,
`delistedCoverage: "MISSING"` and the shown picks (`productId`, `status`, `closeUsd`, `entryZoneUsd`, `targetZoneUsd`,
`invalidationStopUsd`, `totalRoundTripCostPct`, `breakEvenGrossMovePct`), so picks can be evaluated forward later. It gets the
same strict outside-repo + symlink guard as `--out-dir`, checked before any network call.

Guardrails (all refused **before any network call**): `--out-dir` must be outside the repository (real-path checked);
`min-volume-24h-usd >= 250000`; `cost-bps` in 50..500; `execution-delay-bars` pinned to 1; `max-candidates` 1..50;
`notional-usd` 100..10,000,000; any live / broker / key / promotion flag is rejected.

## Discovery (`discovery.ts`)

Public, keyless Coinbase Exchange endpoints only, behind a strict URL allowlist: `/products`,
`/products/volume-summary`, `/products/<ID>-USD/candles?granularity=86400`.

1. `/products` → keep `quote_currency == "USD"`, `status == "online"`, and none of `trading_disabled`, `cancel_only`,
   `post_only`, `limit_only`, `auction_mode` (tradable spot only).
2. Drop stablecoins / fiat pegs: an explicit blocklist (USDT, USDC, DAI, PYUSD, USDP, GUSD, TUSD, BUSD, EURC, EUR, GBP,
   PAX, FDUSD, USDS, USDE, RLUSD, USD1, USDG, GYEN, ZUSD, MIM, FRAX, LUSD, CRVUSD, GHO, UST, AEUR, XSGD, AUD, CAD, CHF,
   JPY, …) and anything the exchange flags `fx_stablecoin`.
3. Fetch strictly **completed** daily candles (the in-progress UTC day is dropped; `end` is never past the last
   completed bar), politely: bounded concurrency, a global request gate, `429`/`5xx` retry with `Retry-After` and
   exponential backoff.
4. `volume24hUsd = spot_volume_24hour × last completed daily close`. `volume-summary` reports base units only (no
   price), so USD volume has to be computed from the last completed close; that is why candles are fetched for every
   non-stablecoin online pair before the volume floor is applied. Keep pairs with `volume24hUsd >= minVolume24hUsd`
   (default $1,000,000, hard floor $250,000).
5. Causal peg detector (`PEGGED_STABLE_LIKE`): a trailing-30d range < 1.5% centred within ±2% of $1.00 is dropped.
6. Reject stale pairs (last completed bar older than 48h), pairs with < 25 completed daily bars in 30 days, and pairs
   whose 30d median daily dollar volume is < 0.25 × `minVolume24hUsd`.

The report prints the exact funnel: `totalProducts → usdSpotProducts → onlineUsdSpot → excludedStablecoins →
passedVolume24hFloor → excludedPeggedStableLike → passedFreshnessAndHistory → scannedPairs` (plus candle failures,
stale / short-history / thin-volume rejects). A run aborts if more than 25% of candle fetches fail.

## Lane 1: dip-rebound (`dip-rebound.ts`)

All metrics are computed from completed daily bars only; an in-progress or future bar throws
`causality:in-progress-or-future-bar`. A pair qualifies when

- `posIn30dRange <= 0.25` and `pctAbove30dLow <= 0.15` (near the 30d low), and
- `reboundRoom30d >= 0.12` **or** `reboundRoom90d >= 0.20`, and
- **fee hurdle** (`costBps >= 50` enforced; `roundTripFeePct = 2 × costBps / 10000`):
  `netReboundRoomToMidPct >= 0.03` where the target is the 50% retrace `low30d + 0.5 × (high30d − low30d)`, and
  `netReboundRoomTo30dHighPct >= 0.08`, and
- median 30d dollar volume above the floor, and
- not a **collapse / rug-risk** profile (`drawdownFrom90dHigh <= −0.80` and `ret7d <= −0.35` and a fresh 30d low today).

Qualifying pairs are `STABILIZING_CANDIDATE` (the latest bar is not a fresh red 30d low and shows a bounce signal) or
`WATCHLIST_FALLING_KNIFE` (`WAIT_FOR_STABILIZATION`). Each pick lists the entry zone (`low30d … close`), target zones
(50% retrace, prior 30d high, prior 90d high), the invalidation stop `low30d × (1 − clamp(0.5 × atr14Pct, 0.02, 0.08))`,
risk to stop, net reward and net risk/reward to the mid target, round-trip fees, and guardrail notes. Ranking prefers
stabilizing, then `riskRewardToMidNet × log10(medianDollarVol30d)`, ties by `productId`. The pick list is capped at
`max-candidates`; totals and screened-out counts are always complete.

## Cost model (Lane 1 R:R and break-even)

The screen itself is fee-only (`netReboundRoom*` use the round-trip fee, `2 x costBps / 10000`) so it stays comparable and testable.
Every shown pick additionally carries a full cost model:

- `spreadPct = (ask - bid) / mid` from the public `GET /products/<ID>-USD/ticker` (`spreadSource: COINBASE_TICKER`), requested
  **only for the shown candidates / watchlist rows** (polite, retried, strict allowlist `/products/<ID>-USD/ticker`). If the call fails or
  `0 < bid <= ask` does not hold, the conservative `0.0020` (20 bps) is used (`FALLBACK_CONSERVATIVE`). Never fatal.
- `slippagePct = clamp(0.0005 * sqrt(notionalUsd / 10000) * sqrt(1e6 / max(volume24hUsd, 250000)), 0.0002, 0.01)`, round trip (both sides
  combined). An estimate, not a quote: bigger orders and thinner volume cost more.
- `totalRoundTripCostPct = roundTripFeePct + spreadPct + slippagePct`;
  `breakEvenGrossMovePct = total / (1 - total)`, so `(1 + move) * (1 - total) = 1`.
- `riskRewardToMidNet = (rewardToMidGross - total) / (stopDistance + total)` (same total in numerator and denominator).
  Ranking among the shown rows uses this value after the live spread is applied.

## Random-selection control (`cli.ts control`)

```
pnpm -s exec tsx src/crypto-market-scanner/cli.ts control --out-dir /tmp/scanner-control \
  --cost-bps 50 --min-volume-24h-usd 1000000 --draws 200 --seed 42 [--horizons 5,10,14]
```

Writes `scanner-control-<asOf>.json` / `.md`. It reuses the daily history discovery already fetched (300 completed bars per pair from
the single candle request, no extra candle calls) and replays the **exact live screen** (`evaluateDipRebound`) on every historical scan
date with >= 30 bars behind it. Signal sees bars `<= scan day` only; entry is the open of the next bar (execution delay 1), exit is the
close `H` days after entry; net return = gross - round-trip fee - 20 bps spread floor - slippage estimate (notional $10,000).
On each date the `k` `STABILIZING_CANDIDATE` picks are compared with `draws` random picks of the same count from the **same screened-in
set** (stabilizing + falling-knife, `n` pairs) and the same `H` (default 5, 10, 14), drawn without replacement with a deterministic
FNV-1a / mulberry32 seed.

Inference is **clustered by scan date**: each date contributes one number (stabilizing mean minus mean of the draws), so coins that
share a date are never treated as independent. Reported per `H`: `scanDateCount` (k >= 1), `nonTrivialDateCount` (1 <= k < n),
mean stabilizing / random-control net returns, `meanDateExcessReturn`, standard error, t-stat, 95% CI (Student t, df = dates - 1), a
non-overlapping subset (greedy, stride `H + 1` days so holding windows never overlap) with `effectiveN`, its own excess / t / CI, the
non-trivial-dates-only statistics, and the draw distribution (mean, p05..p95, share of control portfolios at least as good as the
stabilizing rule). The stamp `survivorshipBiasNote: UPPER_BOUND_ONLY` is always present: only today's listed pairs are replayed.

## Lane isolation

Lane 1 (discovery, dip-rebound, tickers) and Lane 2 (arena) run in independent `try/catch` blocks. If one fails the other still
renders; the failed lane is stamped `{ status: "UNAVAILABLE", error: "<sanitized, <= 200 chars>" }` in the JSON, a banner appears in the
Markdown and the report has `partialFailure: true` (exit 0). If both fail the error report is still written and the CLI exits 1.
`cli.ts check` accepts valid partial reports and still enforces `proven: false`, `liveReady: false` and every invariant.

## Lane 2: long-term swing arena

Reuses `runArena` (read-only, dry run) on the v2 hourly window fetched once through the existing scanner. The nested
object stays aggregate-only and is re-validated with `assertArenaSummary`. See `docs/CRYPTO_PAPER_PICKER.md`
for the arena itself; strategies are untouched.

## What this is not

Passing the screen means "cheap relative to its own recent range with room to move after fees". It does not mean the
coin will rebound; many dip-buys keep falling. The scanner names public products (it is not aggregate-only) and
produces **research observations, not signals**. Small caps near the volume floor can gap and be illiquid; the fee
floor of 50 bps per side is deliberately conservative. No result is proven, and none can promote itself.

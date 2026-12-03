# Crypto market scanner (paper / research only)

> **PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS.**
> Every output carries `proven: false`, `liveReady: false`, `delistedCoverage: "MISSING"` and a survivorship
> disclosure. Nothing here is a trade recommendation, a promotion, or an input to any gate. Delisted coins are
> absent from the data, so every statistic is survivorship-biased in the optimistic direction.

One manually dispatched run produces **one unified report** (`scanner-report-<asOf>.json` + `.md`) with two lanes:

| Lane | What it does |
| --- | --- |
| 1. Short-term dip-rebound | Scans the **full liquid Coinbase USD spot universe** (discovered live, not a fixed list) for coins near their 30-day low with enough room to rebound after fees. |
| 2. Long-term swing arena | Runs the existing crypto paper arena (4 strategies, dry run, read-only) on the fixed v2 26-pair universe at the same `costBps` / `executionDelayBars` / `notionalUsd`. |

## Running it

```
pnpm -s exec tsx src/crypto-market-scanner/cli.ts run \
  --out-dir /tmp/scanner-out \
  [--min-volume-24h-usd 1000000] [--cost-bps 50] [--execution-delay-bars 1] \
  [--max-candidates 15] [--notional-usd 10000]
pnpm -s exec tsx src/crypto-market-scanner/cli.ts check --dir /tmp/scanner-out
```

GitHub: `.github/workflows/crypto-market-scanner.yml` is `workflow_dispatch` only (never scheduled), runs only on
`main`, uses `environment: site`, `permissions: contents: read`, no secrets, validates inputs before checkout, writes to
`$RUNNER_TEMP/crypto-market-scanner/`, appends the Markdown report to the step summary and uploads the artifact
`crypto-market-scanner` (30-day retention).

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

## Lane 2: long-term swing arena

Reuses `runArena` (read-only, dry run) on the v2 hourly window fetched once through the existing scanner. The nested
object stays aggregate-only and is re-validated with `assertArenaSummary`. See `docs/CRYPTO_PAPER_PICKER.md`
for the arena itself; strategies are untouched.

## What this is not

Passing the screen means "cheap relative to its own recent range with room to move after fees". It does not mean the
coin will rebound; many dip-buys keep falling. The scanner names public products (it is not aggregate-only) and
produces **research observations, not signals**. Small caps near the volume floor can gap and be illiquid; the fee
floor of 50 bps per side is deliberately conservative. No result is proven, and none can promote itself.

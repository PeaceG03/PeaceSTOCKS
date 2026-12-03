/**
 * Two weekly BTC-only paper strategies for the arena (PAPER / RESEARCH ONLY, zero live orders, proven false, delisted coverage MISSING):
 *   H1 `crypto_btc_tiered_weekly`    : SMA(200) trend with 5% hysteresis + 13-week momentum -> BTC weight 1.0 / 0.5 / 0.0, 4-week cooldown except a cut to 0.
 *   H2 `crypto_btc_voltarget_weekly` : 30-day sample realized-vol target (50% annualized), weight min(1, 0.50 / vol), 0.20 no-trade band.
 * BTC-USD and USD cash only, no leverage, no shorting, no AI. 100% causal: a decision uses ONLY completed daily bars <= the Sunday 00:00 UTC
 * decision bar and fills at the NEXT daily open (the Monday open). The Monday execution is recognised once the Monday bar has completed.
 * Costs: 60 bps per side floor (50 bps fee + 10 bps slippage), charged on |target - current weight| at every executed weight change; a larger
 * CLI cost_bps becomes cost_bps + 10. Self-contained: it does not touch the 1h engine, `spec.ts` or any dev-search code.
 *
 * Data: ONE polite public GET of completed daily BTC-USD candles anchored at a FIXED start (forward clock minus 230 days) so a run is
 * reproducible; it takes a second GET only once the window exceeds 300 daily bars (Coinbase's per-request cap).
 */
import { createHash } from "node:crypto";
import { retryAfterMs, type FetchLike } from "../autoresearch-crypto/coinbase-client";
import { stableJson } from "../append-only-log";
import { maxDrawdownOf } from "../autoresearch-crypto/simulator";
import { refuse } from "./stamps";

export const WEEKLY_BTC_IDS = ["crypto_btc_tiered_weekly", "crypto_btc_voltarget_weekly"] as const;
export type WeeklyBtcId = (typeof WEEKLY_BTC_IDS)[number];
export const isWeeklyBtcId = (id: string): id is WeeklyBtcId => (WEEKLY_BTC_IDS as readonly string[]).includes(id);

export const DAY_MS = 86_400_000;
export const WEEKLY_BTC_FORWARD_START_UTC = "2026-12-06T00:00:00Z";
export const WEEKLY_BTC_FORWARD_START_MS = Date.parse(WEEKLY_BTC_FORWARD_START_UTC);
export const WEEKLY_BTC_FEE_BPS = 50;
export const WEEKLY_BTC_SLIPPAGE_BPS = 10;
export const WEEKLY_BTC_COST_FLOOR_BPS = 60;
/** SMA(200) needs 200 bars; 30 more days let the hysteresis settle before the forward clock starts. */
export const WEEKLY_BTC_WARMUP_DAYS = 230;
export const WEEKLY_BTC_DATA_START_MS = WEEKLY_BTC_FORWARD_START_MS - WEEKLY_BTC_WARMUP_DAYS * DAY_MS;
export const MAX_DAILY_CANDLES_PER_REQUEST = 300;
export const TIERED_COOLDOWN_DAYS = 28;
export const VOLTARGET_NO_TRADE_BAND = 0.2;
export const VOLTARGET_ANNUAL_VOL = 0.5;

/** The cost actually charged: never below 60 bps per side; above the 50 bps CLI default it is the CLI cost plus 10 bps of slippage. */
export const weeklyCostBpsPerSide = (cliCostBps: number): number => {
  if (!Number.isFinite(cliCostBps) || cliCostBps < 50) return refuse("weekly-btc-cost-below-50");
  return Math.max(WEEKLY_BTC_COST_FLOOR_BPS, cliCostBps + WEEKLY_BTC_SLIPPAGE_BPS);
};
export const weeklyCostStamp = (cliCostBps: number): { costBpsPerSide: number; feeBpsPerSide: number; slippageBpsPerSide: number } => {
  const costBpsPerSide = weeklyCostBpsPerSide(cliCostBps);
  return { costBpsPerSide, feeBpsPerSide: costBpsPerSide - WEEKLY_BTC_SLIPPAGE_BPS, slippageBpsPerSide: WEEKLY_BTC_SLIPPAGE_BPS };
};

/* ------------------------------ frozen specs ------------------------------ */

const COMMON = {
  version: 1,
  instrument: "BTC-USD",
  cash: "USD",
  leverage: 1,
  shorting: false,
  decision: { cadence: "WEEKLY", bar: "SUNDAY_00:00_UTC_DAILY", usesOnly: "COMPLETED_DAILY_BARS_UP_TO_DECISION_BAR", execution: "NEXT_DAILY_OPEN" },
  costs: { feeBpsPerSide: WEEKLY_BTC_FEE_BPS, slippageBpsPerSide: WEEKLY_BTC_SLIPPAGE_BPS, floorBpsPerSide: WEEKLY_BTC_COST_FLOOR_BPS, chargedOn: "ABS_WEIGHT_CHANGE" },
  forwardStartUtc: WEEKLY_BTC_FORWARD_START_UTC,
  origin: "PRINCIPLED_PRIOR",
  devDecision: "NOT_DEV_TUNED",
  proven: false,
  liveReady: false,
  holdoutEligible: false,
  delistedCoverage: "MISSING",
} as const;

export const WEEKLY_BTC_SPECS = {
  crypto_btc_tiered_weekly: {
    id: "crypto_btc_tiered_weekly",
    ...COMMON,
    trend: { type: "SMA_HYSTERESIS", smaBars: 200, on: "CLOSE_ABOVE_SMA", off: "CLOSE_BELOW_0.95_SMA", initial: "OFF" },
    momentum: { type: "RETURN", lookbackDays: 91, on: "RETURN_GT_0" },
    weights: { bothOn: 1, oneOn: 0.5, noneOn: 0 },
    cooldown: { minCalendarDaysBetweenChanges: TIERED_COOLDOWN_DAYS, cutToZeroExempt: true },
  },
  crypto_btc_voltarget_weekly: {
    id: "crypto_btc_voltarget_weekly",
    ...COMMON,
    volatility: { type: "SAMPLE_STD_LOG_RETURNS", windowDays: 30, ddof: 1, annualizationDays: 365, nonFiniteOrNonPositive: "WEIGHT_0" },
    target: { annualVol: VOLTARGET_ANNUAL_VOL, weight: "MIN(1, TARGET_VOL / REALIZED_VOL)" },
    noTradeBand: { absWeightDelta: VOLTARGET_NO_TRADE_BAND },
  },
} as const;

export const weeklyBtcSpecHash = (id: WeeklyBtcId): string => createHash("sha256").update(stableJson(WEEKLY_BTC_SPECS[id])).digest("hex");

/** Pinned at module load: any drift in a frozen spec fails closed (a spec edit needs a NEW strategy id and resets its clock). */
export const WEEKLY_BTC_HASHES: Record<WeeklyBtcId, string> = {
  crypto_btc_tiered_weekly: "057881282dc6991b6237a7a0e2f72e13d9c757a0d01627e4e3e807a65c880ce5",
  crypto_btc_voltarget_weekly: "485fe91420f2efb4793a6a7ed3efb36d39c2f6e569b2dc66db4fe24a7e958105",
};
for (const id of WEEKLY_BTC_IDS) if (weeklyBtcSpecHash(id) !== WEEKLY_BTC_HASHES[id]) throw new Error(`CRYPTO_PAPER:weekly-btc-spec-drift:${id}`);

/* ------------------------------ simulation ------------------------------ */

export interface DailyBar {
  /** Bar open time, epoch ms (00:00 UTC). */
  t: number;
  o: number;
  c: number;
}

export interface WeeklyBtcResult {
  id: WeeklyBtcId;
  forwardStartMs: number;
  /** Net daily returns of the strategy for every COMPLETED forward UTC day (start day first). */
  dailyReturns: number[];
  /** BTC buy-and-hold over the same days (first day open -> close). */
  btcDaily: number[];
  /** UTC day number (ms / 86400000) of each forward day. */
  dayKeys: number[];
  /** True on days the strategy held any BTC. */
  investedDay: boolean[];
  weightAfter: number;
  /** A decision taken on the latest Sunday bar that has not been executed yet (its fill bar is not complete). */
  pendingTarget: number | null;
  tradeCount: number;
  rebalanceCount: number;
  totalFeeFraction: number;
  equityMultiple: number;
  maxDrawdown: number;
}

export function assertDailyBars(bars: readonly DailyBar[]): void {
  for (const [i, b] of bars.entries()) {
    if (!(Number.isInteger(b.t) && b.t % DAY_MS === 0 && Number.isFinite(b.o) && b.o > 0 && Number.isFinite(b.c) && b.c > 0)) refuse(`weekly-btc-bar:${i}`);
    if (i > 0 && b.t - bars[i - 1]!.t !== DAY_MS) refuse("weekly-btc-bars-not-contiguous");
  }
}

const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;

/** 30-day SAMPLE (ddof 1) std of daily log returns, annualized by sqrt(365). Needs 31 closes ending at index i. */
export function realizedVol30(closes: readonly number[], i: number): number {
  if (i < 30) return Number.NaN;
  const r: number[] = [];
  for (let k = i - 29; k <= i; k += 1) r.push(Math.log(closes[k]! / closes[k - 1]!));
  const m = mean(r);
  const v = r.reduce((a, x) => a + (x - m) ** 2, 0) / 29;
  return Math.sqrt(v) * Math.sqrt(365);
}

export const voltargetWeight = (vol: number): number => (!Number.isFinite(vol) || vol <= 0 ? 0 : Math.min(1, VOLTARGET_ANNUAL_VOL / vol));

/** Stateful SMA(200) hysteresis over all closes (initialised OFF, state advances only on bars with a valid SMA). */
export function trendStates(closes: readonly number[]): boolean[] {
  const on: boolean[] = [];
  let state = false;
  let sum = 0;
  for (let i = 0; i < closes.length; i += 1) {
    sum += closes[i]!;
    if (i >= 200) sum -= closes[i - 200]!;
    if (i >= 199) {
      const sma = sum / 200;
      if (closes[i]! > sma) state = true;
      else if (closes[i]! < 0.95 * sma) state = false;
    }
    on.push(state);
  }
  return on;
}

export const tieredWeight = (trendOn: boolean, closes: readonly number[], i: number): number => {
  const momOn = i >= 91 && closes[i]! / closes[i - 91]! - 1 > 0;
  return trendOn && momOn ? 1 : trendOn || momOn ? 0.5 : 0;
};

/** H1 execution rule: a weight change only if >= 28 calendar days passed since the last executed trade (measured at the fill bar), except a cut to 0 which is always allowed. */
export function tieredTrade(target: number, current: number, fillT: number, lastTradeT: number): number | null {
  if (!(Math.abs(target - current) > 1e-12)) return null;
  const cooled = fillT - lastTradeT >= TIERED_COOLDOWN_DAYS * DAY_MS;
  const cut = target === 0 && current > 1e-12;
  return cooled || cut ? target : null;
}

/** H2 execution rule: trade ONLY if |target - current| > 0.20 (current = the actual drifted BTC weight at the decision close). */
export function voltargetTrade(target: number, current: number): number | null {
  return Math.abs(target - current) > VOLTARGET_NO_TRADE_BAND ? target : null;
}

/** Replays one weekly BTC strategy from `forwardStartMs` over COMPLETED daily bars (bar.t + 1 day <= asOf). Pure and deterministic. */
export function simulateWeeklyBtc(input: { id: WeeklyBtcId; bars: readonly DailyBar[]; asOfMs: number; costBpsPerSide: number; forwardStartMs?: number }): WeeklyBtcResult {
  const { id } = input;
  if (!(input.costBpsPerSide >= WEEKLY_BTC_COST_FLOOR_BPS)) refuse("weekly-btc-cost-below-60");
  const startMs = input.forwardStartMs ?? WEEKLY_BTC_FORWARD_START_MS;
  if (startMs % DAY_MS !== 0) refuse("weekly-btc-start-not-day-aligned");
  assertDailyBars(input.bars);
  const bars = input.bars.filter((b) => b.t + DAY_MS <= input.asOfMs);
  const closes = bars.map((b) => b.c);
  const trend = id === "crypto_btc_tiered_weekly" ? trendStates(closes) : [];
  const cost = input.costBpsPerSide / 10_000;
  const first = bars.findIndex((b) => b.t >= startMs);
  const out: WeeklyBtcResult = { id, forwardStartMs: startMs, dailyReturns: [], btcDaily: [], dayKeys: [], investedDay: [], weightAfter: 0, pendingTarget: null, tradeCount: 0, rebalanceCount: 0, totalFeeFraction: 0, equityMultiple: 1, maxDrawdown: 0 };
  if (first < 0) return out;
  if (first < 201 || bars[first]!.t !== startMs) refuse("weekly-btc-warmup-or-start-missing");
  let equity = 1;
  let w = 0;
  let pending: number | null = null;
  let lastTradeT = Number.NEGATIVE_INFINITY;
  for (let i = first; i < bars.length; i += 1) {
    const b = bars[i]!;
    const startEq = equity;
    const heldBefore = w > 1e-12;
    // overnight gap (previous close -> this open) with the weight carried over
    const gap = b.o / bars[i - 1]!.c - 1;
    equity *= 1 + w * gap;
    w = (w * (1 + gap)) / (1 + w * gap);
    if (pending !== null) {
      const delta = Math.abs(pending - w);
      if (delta > 1e-12) {
        const fee = delta * cost * equity;
        equity -= fee;
        out.totalFeeFraction += fee;
        out.tradeCount += 1;
        if (w > 1e-12 && pending > 1e-12) out.rebalanceCount += 1;
        lastTradeT = b.t;
        w = pending;
      }
      pending = null;
    }
    const heldDuring = heldBefore || w > 1e-12;
    const intra = b.c / b.o - 1;
    equity *= 1 + w * intra;
    w = (w * (1 + intra)) / (1 + w * intra);
    out.dailyReturns.push(equity / startEq - 1);
    out.btcDaily.push(i === first ? b.c / b.o - 1 : b.c / bars[i - 1]!.c - 1);
    out.dayKeys.push(b.t / DAY_MS);
    out.investedDay.push(heldDuring);
    // Sunday decision: only bars <= i, fill at the next daily open
    if (new Date(b.t).getUTCDay() === 0) {
      let target: number;
      if (id === "crypto_btc_tiered_weekly") {
        target = tieredWeight(trend[i]!, closes, i);
        pending = tieredTrade(target, w, b.t + DAY_MS, lastTradeT);
      } else {
        target = voltargetWeight(realizedVol30(closes, i));
        pending = voltargetTrade(target, w);
      }
    }
  }
  out.weightAfter = w > 1e-12 ? w : 0;
  out.pendingTarget = pending;
  out.equityMultiple = equity;
  out.maxDrawdown = maxDrawdownOf(out.dailyReturns);
  return out;
}

/* ------------------------------ data: ONE polite public GET of completed daily candles ------------------------------ */

const API_ORIGIN = "https://api.exchange.coinbase.com";
export const WEEKLY_BTC_USER_AGENT = "peacestocks-crypto-weekly-btc/1 (read-only, public daily candles)";

/** Strict allowlist: https, host api.exchange.coinbase.com, exactly /products/BTC-USD/candles, granularity 86400, start + end only. */
export function assertWeeklyBtcUrl(url: string): string {
  const u = new URL(url);
  const keys = [...u.searchParams.keys()].sort().join(",");
  if (u.protocol !== "https:" || u.host !== "api.exchange.coinbase.com" || u.username || u.password || u.hash || u.pathname !== "/products/BTC-USD/candles" || keys !== "end,granularity,start" || u.searchParams.get("granularity") !== "86400") return refuse("weekly-btc-url-not-allowlisted");
  return url;
}
export const weeklyBtcUrl = (startMs: number, endMs: number): string => assertWeeklyBtcUrl(`${API_ORIGIN}/products/BTC-USD/candles?${new URLSearchParams({ granularity: "86400", start: new Date(startMs).toISOString().replace(".000Z", "Z"), end: new Date(endMs).toISOString().replace(".000Z", "Z") }).toString()}`);

/** Strict parse of one daily body; rows outside [startMs, lastOpenMs] fail closed (a still-open bar is never accepted). */
export function parseDailyBtcBody(body: string, startMs: number, lastOpenMs: number): DailyBar[] {
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    return refuse("weekly-btc-candles:corrupt-body");
  }
  if (!Array.isArray(rows)) return refuse("weekly-btc-candles:not-an-array");
  const byT = new Map<number, DailyBar>();
  const pos = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
  for (const [k, row] of (rows as unknown[]).entries()) {
    if (!Array.isArray(row) || row.length !== 6) return refuse(`weekly-btc-candles:row-${k}:shape`);
    const [time, low, high, open, close, volume] = row as unknown[];
    if (!(typeof time === "number" && Number.isInteger(time) && (time * 1000) % DAY_MS === 0)) return refuse(`weekly-btc-candles:row-${k}:time`);
    const t = time * 1000;
    if (t < startMs || t > lastOpenMs) return refuse(`weekly-btc-candles:row-${k}:out-of-range`);
    if (!pos(open) || !pos(high) || !pos(low) || !pos(close) || !(low <= Math.min(open, close) && high >= Math.max(open, close))) return refuse(`weekly-btc-candles:row-${k}:ohlc`);
    if (!(typeof volume === "number" && Number.isFinite(volume) && volume >= 0)) return refuse(`weekly-btc-candles:row-${k}:volume`);
    const prev = byT.get(t);
    if (prev && (prev.o !== open || prev.c !== close)) return refuse("weekly-btc-candles:conflicting-duplicate");
    byT.set(t, { t, o: open, c: close });
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

/** Whether any weekly BTC strategy is past its forward clock at `asOfMs` (otherwise no daily data is needed or fetched). */
export const weeklyBtcNeedsData = (asOfMs: number, inceptionMs: number): boolean => asOfMs > Math.max(WEEKLY_BTC_FORWARD_START_MS, inceptionMs);

export interface WeeklyBtcFetchOptions {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
}

/**
 * Completed daily BTC-USD bars from the fixed anchor to the last COMPLETED day before `asOfMs`. One GET covers 300 days; contiguity is verified.
 * Public, keyless, `redirect: "error"`, 429 / 5xx retried honouring Retry-After.
 */
export async function fetchWeeklyBtcBars(asOfMs: number, opts: WeeklyBtcFetchOptions = {}): Promise<DailyBar[]> {
  const lastOpenMs = Math.floor(asOfMs / DAY_MS) * DAY_MS - DAY_MS;
  if (lastOpenMs < WEEKLY_BTC_FORWARD_START_MS) return [];
  const fetchImpl = opts.fetchImpl ?? ((url: string, init?: Parameters<FetchLike>[1]) => fetch(url, init) as unknown as ReturnType<FetchLike>);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxRetries = opts.maxRetries ?? 5;
  const all: DailyBar[] = [];
  for (let s = WEEKLY_BTC_DATA_START_MS, n = 0; s <= lastOpenMs; s += MAX_DAILY_CANDLES_PER_REQUEST * DAY_MS, n += 1) {
    const e = Math.min(lastOpenMs, s + (MAX_DAILY_CANDLES_PER_REQUEST - 1) * DAY_MS);
    if (n > 0) await sleep(250);
    const url = weeklyBtcUrl(s, e);
    let body: string | undefined;
    for (let attempt = 0; attempt <= maxRetries && body === undefined; attempt += 1) {
      const res = await fetchImpl(url, { headers: { "User-Agent": WEEKLY_BTC_USER_AGENT, Accept: "application/json" }, redirect: "error" });
      if (res.status === 200) body = await res.text();
      else if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) await sleep(retryAfterMs(res.headers.get("retry-after"), 30_000) ?? Math.min(30_000, 500 * 2 ** attempt));
      else return refuse(`weekly-btc-http-${res.status}`);
    }
    all.push(...parseDailyBtcBody(body!, s, e));
  }
  const bars = all.sort((a, b) => a.t - b.t);
  if (!bars.length || bars[0]!.t !== WEEKLY_BTC_DATA_START_MS || bars.at(-1)!.t !== lastOpenMs) return refuse("weekly-btc-data-incomplete");
  assertDailyBars(bars);
  return bars;
}

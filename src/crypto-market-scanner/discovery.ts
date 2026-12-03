/**
 * Dynamic Coinbase liquid USD spot universe discovery, PAPER / RESEARCH ONLY. Read-only PUBLIC Coinbase Exchange REST (no API key, no auth header,
 * no cookies, no secrets): `GET /products`, `GET /products/volume-summary`, `GET /products/<ID>-USD/candles?granularity=86400`, and (live Lane 1 picks only) `GET /products/<ID>-USD/ticker`. Strict URL allowlist,
 * `redirect: "error"`, polite concurrency behind a global request gate, 429 / 5xx retries that honour Retry-After.
 *
 * Causality: only COMPLETED daily bars are ever used. `asOfMs` is the latest 00:00 UTC (the close of the last completed daily bar); the in-progress
 * daily candle (open time >= asOfMs) is requested nowhere and dropped if a server returns it.
 *
 * Live schema (verified against api.exchange.coinbase.com): /products rows carry `id`, `base_currency`, `quote_currency`, `status`, `trading_disabled`,
 * `cancel_only`, `post_only`, `limit_only`, `auction_mode`, `fx_stablecoin`; /products/volume-summary rows carry `id`, `quote_currency`, and
 * `spot_volume_24hour` as a string in BASE units ("" when the pair has no spot market) and NO price, so the 24h USD volume is
 * `spot_volume_24hour x last completed daily close`. Candle rows are `[timeSec, low, high, open, close, volume]`.
 */
import type { FetchLike } from "../autoresearch-crypto/coinbase-client";

export const SCANNER = "CRYPTO_MARKET_SCANNER";
export const refuse = (why: string): never => {
  throw new Error(`${SCANNER}:${why}`);
};

export const API_ORIGIN = "https://api.exchange.coinbase.com";
export const USER_AGENT = "peacestocks-crypto-market-scanner/1 (read-only, public market data)";
export const DAY_MS = 86_400_000;
export const DEFAULT_MIN_VOLUME_24H_USD = 1_000_000;
export const MIN_VOLUME_24H_USD_FLOOR = 250_000;
/** One daily-candle request returns at most 300 bars: 300 days of history feeds Lane 1 and the historical control with NO extra calls. */
export const HISTORY_DAYS = 300;
export const MIN_BARS_30D = 25;
export const MAX_STALE_HOURS = 48;
export const PEG_RANGE_MAX = 0.015;
export const PEG_BAND = 0.02;

/** Explicit, auditable base-currency blocklist: stablecoins, fiat-pegged and USD-pegged assets. */
export const STABLECOIN_BLOCKLIST: readonly string[] = [
  "USDT", "USDC", "DAI", "PYUSD", "USDP", "GUSD", "TUSD", "BUSD", "EURC", "EUR", "GBP", "PAX", "FDUSD", "USDS", "USDE", "RLUSD", "USD1", "USDG", "GYEN", "ZUSD",
  "MIM", "FRAX", "LUSD", "CRVUSD", "GHO", "UST", "USTC", "AEUR", "XSGD", "AUD", "CAD", "CHF", "JPY", "USDD", "SUSD", "EURT", "EUROC", "BIDR", "BRL", "TRY", "MXN", "USDX",
  "USDB", "USDY", "USDM", "USDTB", "USDF", "USDO", "AUSD", "BUIDL", "USYC", "XUSD", "XAUT", "PAXG",
  // EUR / gold / other fiat-pegged and dollar-pegged tokens (a peg is not a dip to buy)
  "EURQ", "USDQ", "USDR", "EURR", "EURS", "EURI", "EURE", "EURCV", "AGEUR", "XEUR", "GBPT", "GBPC", "CNHT", "XCHF", "XAU", "KAU", "KAG", "DGLD", "XAUM", "USDU", "USDH", "USDL", "USDA", "USDC.E", "USDT0", "EURA", "TGBP", "ZCHF", "BRZ", "XSGD", "NZDS", "AUDD", "AUDF",
];
const BLOCKED = new Set(STABLECOIN_BLOCKLIST);

export interface Product {
  id: string;
  base: string;
  status: string;
  tradingDisabled: boolean;
  cancelOnly: boolean;
  postOnly: boolean;
  limitOnly: boolean;
  auctionMode: boolean;
  fxStablecoin: boolean;
}

export interface Bar {
  /** Bar open time, epoch milliseconds (00:00 UTC). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

const PRODUCT_ID = /^[A-Z0-9]{1,20}-USD$/u;

export function parseProducts(body: string): { all: number; usd: Product[] } {
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    return refuse("products:corrupt-body");
  }
  if (!Array.isArray(rows)) return refuse("products:not-an-array");
  const usd: Product[] = [];
  for (const [k, r] of (rows as unknown[]).entries()) {
    const x = r as Record<string, unknown>;
    if (!x || typeof x !== "object" || typeof x.id !== "string" || typeof x.base_currency !== "string" || typeof x.quote_currency !== "string" || typeof x.status !== "string") return refuse(`products:row-${k}:shape`);
    if (x.quote_currency !== "USD") continue;
    if (!PRODUCT_ID.test(x.id) || x.id !== `${x.base_currency}-USD`) return refuse(`products:row-${k}:id`);
    const flag = (name: string): boolean => (x[name] === true ? true : x[name] === false || x[name] === undefined ? false : refuse(`products:row-${k}:${name}`));
    usd.push({ id: x.id, base: x.base_currency, status: x.status, tradingDisabled: flag("trading_disabled"), cancelOnly: flag("cancel_only"), postOnly: flag("post_only"), limitOnly: flag("limit_only"), auctionMode: flag("auction_mode"), fxStablecoin: flag("fx_stablecoin") });
  }
  return { all: (rows as unknown[]).length, usd };
}

/** Active, fully tradable spot market: online, not disabled / cancel-only / post-only / limit-only / auction. */
export const isActiveSpot = (p: Product): boolean => p.status === "online" && !p.tradingDisabled && !p.cancelOnly && !p.postOnly && !p.limitOnly && !p.auctionMode;
export const isStablecoinBase = (p: Product): boolean => BLOCKED.has(p.base) || p.fxStablecoin;

/** `id -> spot_volume_24hour` in BASE units; rows with an empty / missing spot volume are absent from the map. */
export function parseVolumeSummary(body: string): Map<string, number> {
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    return refuse("volume-summary:corrupt-body");
  }
  if (!Array.isArray(rows)) return refuse("volume-summary:not-an-array");
  const out = new Map<string, number>();
  for (const [k, r] of (rows as unknown[]).entries()) {
    const x = r as Record<string, unknown>;
    if (!x || typeof x !== "object" || typeof x.id !== "string") return refuse(`volume-summary:row-${k}:shape`);
    if (x.quote_currency !== "USD") continue;
    const raw = x.spot_volume_24hour;
    if (raw === "" || raw === undefined || raw === null) continue;
    const n = typeof raw === "string" ? Number(raw) : raw;
    if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return refuse(`volume-summary:row-${k}:volume`);
    out.set(x.id, n);
  }
  return out;
}

/** Strict daily candle parser: `[timeSec, low, high, open, close, volume]`, aligned to 00:00 UTC, completed bars only (open <= lastCompletedOpenMs). */
export function parseDailyCandles(body: string, startMs: number, lastCompletedOpenMs: number): { bars: Bar[]; droppedInProgress: number } {
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    return refuse("candles:corrupt-body");
  }
  if (!Array.isArray(rows)) return refuse("candles:not-an-array");
  const byT = new Map<number, Bar>();
  let dropped = 0;
  for (const [k, row] of (rows as unknown[]).entries()) {
    if (!Array.isArray(row) || row.length !== 6) return refuse(`candles:row-${k}:shape`);
    const [time, low, high, open, close, volume] = row as unknown[];
    if (!(typeof time === "number" && Number.isInteger(time))) return refuse(`candles:row-${k}:time`);
    const t = time * 1000;
    if (t % DAY_MS !== 0) return refuse(`candles:row-${k}:not-aligned`);
    if (t > lastCompletedOpenMs) {
      dropped += 1; // the still-open (or future) daily bar is never used
      continue;
    }
    if (t < startMs) return refuse(`candles:row-${k}:out-of-range`);
    const pos = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
    if (!pos(open) || !pos(high) || !pos(low) || !pos(close)) return refuse(`candles:row-${k}:ohlc`);
    if (!(low <= Math.min(open, close) && high >= Math.max(open, close))) return refuse(`candles:row-${k}:ohlc-order`);
    if (!(typeof volume === "number" && Number.isFinite(volume) && volume >= 0)) return refuse(`candles:row-${k}:volume`);
    const bar: Bar = { t, o: open, h: high, l: low, c: close, v: volume };
    const prev = byT.get(t);
    if (prev && (prev.o !== bar.o || prev.h !== bar.h || prev.l !== bar.l || prev.c !== bar.c || prev.v !== bar.v)) return refuse("candles:conflicting-duplicate");
    byT.set(t, bar);
  }
  return { bars: [...byT.values()].sort((a, b) => a.t - b.t), droppedInProgress: dropped };
}

export const medianOf = (xs: readonly number[]): number => {
  if (!xs.length) return Number.NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export const dollarVolume = (b: Bar): number => b.v * b.c;

/** Bars inside the trailing `days` completed days: open time in [asOfMs - days * DAY_MS, asOfMs). */
export const lastDays = (bars: readonly Bar[], asOfMs: number, days: number): Bar[] => bars.filter((b) => b.t >= asOfMs - days * DAY_MS && b.t < asOfMs);

/** Causal peg detector: the whole trailing-30d range is < 1.5% and sits around $1.00 (+-2%). */
export function isPeggedStableLike(bars: readonly Bar[], asOfMs: number): boolean {
  const w = lastDays(bars, asOfMs, 30);
  if (w.length < MIN_BARS_30D) return false;
  const hi = Math.max(...w.map((b) => b.h));
  const lo = Math.min(...w.map((b) => b.l));
  const med = medianOf(w.map((b) => b.c));
  return (hi - lo) / med < PEG_RANGE_MAX && Math.abs(med - 1) <= PEG_BAND;
}

export interface UniverseFunnel {
  totalProducts: number;
  usdSpotProducts: number;
  onlineUsdSpot: number;
  excludedStablecoins: number;
  candleFetchAttempted: number;
  candleFetchFailed: number;
  noVolumeSummary: number;
  belowVolume24hFloor: number;
  passedVolume24hFloor: number;
  excludedPeggedStableLike: number;
  rejectedStale: number;
  rejectedInsufficientHistory: number;
  rejectedThinMedianVolume: number;
  passedFreshnessAndHistory: number;
  scannedPairs: number;
}

export interface ScannedPair {
  productId: string;
  base: string;
  bars: Bar[];
  closeUsd: number;
  volume24hUsd: number;
  medianDollarVol30d: number;
}

export interface DiscoveryOptions {
  nowMs: number;
  minVolume24hUsd?: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  concurrency?: number;
  minIntervalMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
}

export interface DiscoveryResult {
  asOfMs: number;
  minVolume24hUsd: number;
  funnel: UniverseFunnel;
  pairs: ScannedPair[];
  requests: number;
  retries: number;
}

export const latestDailyAsOfMs = (nowMs: number): number => Math.floor(nowMs / DAY_MS) * DAY_MS;

export function assertMinVolume(x: unknown): number {
  if (typeof x !== "number" || !Number.isFinite(x) || x < MIN_VOLUME_24H_USD_FLOOR) return refuse(`min-volume-24h-usd-below-${MIN_VOLUME_24H_USD_FLOOR}`);
  if (x > 1e12) return refuse("min-volume-24h-usd-too-large");
  return x;
}

export function assertAllowedUrl(url: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.host !== "api.exchange.coinbase.com" || u.username || u.password || u.hash) return refuse("url-not-allowlisted");
  const ok =
    u.pathname === "/products" || u.pathname === "/products/volume-summary" || /^\/products\/[A-Z0-9]{1,20}-USD\/ticker$/u.test(u.pathname)
      ? u.search === ""
      : /^\/products\/[A-Z0-9]{1,20}-USD\/candles$/u.test(u.pathname) && u.searchParams.get("granularity") === "86400";
  if (!ok) return refuse("url-not-allowlisted");
  return url;
}

const retryAfter = (header: string | null, maxMs: number): number | undefined => {
  if (header === null) return undefined;
  const s = Number(header.trim());
  return Number.isFinite(s) && s >= 0 ? Math.min(maxMs, Math.round(s * 1000)) : undefined;
};

type HttpOpts = Pick<DiscoveryOptions, "fetchImpl" | "sleep" | "minIntervalMs" | "maxRetries" | "backoffBaseMs" | "maxBackoffMs">;

/** Polite public GET: allowlisted URL, `redirect: "error"`, global request gate, 429 / 5xx retry honouring Retry-After. */
function createHttp(opts: HttpOpts) {
  const fetchImpl = opts.fetchImpl ?? ((url: string, init?: Parameters<FetchLike>[1]) => fetch(url, init) as unknown as ReturnType<FetchLike>);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const minInterval = opts.minIntervalMs ?? 120;
  const maxRetries = opts.maxRetries ?? 6;
  const backoffBase = opts.backoffBaseMs ?? 500;
  const maxBackoff = opts.maxBackoffMs ?? 30_000;
  const stats = { requests: 0, retries: 0 };
  let nextSlot = 0;
  const gate = async (): Promise<void> => {
    const now = Date.now();
    const at = Math.max(now, nextSlot);
    nextSlot = at + minInterval;
    if (at > now && minInterval > 0) await sleep(at - now);
  };
  const get = async (url: string): Promise<{ status: number; body: string }> => {
    assertAllowedUrl(url);
    for (let attempt = 0; ; attempt += 1) {
      await gate();
      stats.requests += 1;
      const res = await fetchImpl(url, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, redirect: "error" });
      if (res.status === 200) return { status: 200, body: await res.text() };
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        stats.retries += 1;
        await sleep(retryAfter(res.headers.get("retry-after"), maxBackoff) ?? Math.min(maxBackoff, backoffBase * 2 ** attempt));
        continue;
      }
      if (res.status === 404) return { status: 404, body: "" };
      return refuse(`http-${res.status}`);
    }
  };
  return { get, stats };
}

export interface Ticker {
  bid: number;
  ask: number;
}

/** Valid only when `0 < bid <= ask` (string or number); anything else is undefined (callers fall back to the conservative spread). */
export function parseTicker(body: string): Ticker | undefined {
  let x: unknown;
  try {
    x = JSON.parse(body);
  } catch {
    return undefined;
  }
  const r = x as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return undefined;
  const num = (v: unknown): number => (typeof v === "string" && /^\d+(?:\.\d+)?$/u.test(v) ? Number(v) : typeof v === "number" ? v : Number.NaN);
  const bid = num(r.bid);
  const ask = num(r.ask);
  return Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && bid <= ask ? { bid, ask } : undefined;
}

export interface TickerResult {
  tickers: Map<string, Ticker>;
  requested: number;
  /** Products without a valid live bid/ask (failed call, bad body): they get the conservative fallback spread. */
  fallbacks: number;
  requests: number;
  retries: number;
}

/** Live ticker for the given (already screened) products ONLY. Never fatal: any failure per product means a conservative fallback. */
export async function fetchTickers(productIds: readonly string[], opts: HttpOpts & { concurrency?: number }): Promise<TickerResult> {
  const http = createHttp(opts);
  const ids = [...new Set(productIds)].sort();
  const tickers = new Map<string, Ticker>();
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const id = ids[cursor++];
      if (id === undefined) return;
      try {
        const r = await http.get(`${API_ORIGIN}/products/${id}/ticker`);
        const t = r.status === 200 ? parseTicker(r.body) : undefined;
        if (t) tickers.set(id, t);
      } catch {
        // non-fatal by design: conservative fallback
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, Math.min(8, opts.concurrency ?? 4)), Math.max(1, ids.length)) }, () => worker()));
  return { tickers, requested: ids.length, fallbacks: ids.length - tickers.size, requests: http.stats.requests, retries: http.stats.retries };
}

export async function discoverLiquidUsdUniverse(opts: DiscoveryOptions): Promise<DiscoveryResult> {
  const minVolume = assertMinVolume(opts.minVolume24hUsd ?? DEFAULT_MIN_VOLUME_24H_USD);
  const asOfMs = latestDailyAsOfMs(opts.nowMs);
  const lastOpen = asOfMs - DAY_MS;
  const concurrency = Math.max(1, Math.min(8, opts.concurrency ?? 4));
  const { get, stats } = createHttp(opts);
  const productsRes = await get(`${API_ORIGIN}/products`);
  const { all, usd } = parseProducts(productsRes.body);
  const volumeRes = await get(`${API_ORIGIN}/products/volume-summary`);
  const spotVolume = parseVolumeSummary(volumeRes.body);
  const online = usd.filter(isActiveSpot);
  const stable = online.filter(isStablecoinBase);
  const candidates = online.filter((p) => !isStablecoinBase(p)).sort((a, b) => (a.id < b.id ? -1 : 1));
  const funnel: UniverseFunnel = {
    totalProducts: all,
    usdSpotProducts: usd.length,
    onlineUsdSpot: online.length,
    excludedStablecoins: stable.length,
    candleFetchAttempted: candidates.length,
    candleFetchFailed: 0,
    noVolumeSummary: 0,
    belowVolume24hFloor: 0,
    passedVolume24hFloor: 0,
    excludedPeggedStableLike: 0,
    rejectedStale: 0,
    rejectedInsufficientHistory: 0,
    rejectedThinMedianVolume: 0,
    passedFreshnessAndHistory: 0,
    scannedPairs: 0,
  };
  // candles for every non-stable online pair (the volume summary carries no price, so 24h USD volume needs the last close)
  const startMs = asOfMs - HISTORY_DAYS * DAY_MS;
  const results = new Array<{ bars: Bar[] } | null>(candidates.length).fill(null);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = cursor++;
      if (i >= candidates.length) return;
      const p = candidates[i]!;
      const q = new URLSearchParams({ granularity: "86400", start: new Date(startMs).toISOString(), end: new Date(lastOpen).toISOString() });
      try {
        const r = await get(`${API_ORIGIN}/products/${p.id}/candles?${q.toString()}`);
        results[i] = r.status === 200 ? { bars: parseDailyCandles(r.body, startMs, lastOpen).bars } : null;
      } catch (e) {
        if (!/CRYPTO_MARKET_SCANNER:(http-|candles:)/u.test((e as Error).message)) throw e;
        results[i] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, candidates.length)) }, () => worker()));
  const pairs: ScannedPair[] = [];
  candidates.forEach((p, i) => {
    const r = results[i];
    if (!r || r.bars.length === 0) {
      funnel.candleFetchFailed += 1;
      return;
    }
    const bars = r.bars;
    const last = bars.at(-1)!;
    const base = spotVolume.get(p.id);
    if (base === undefined) {
      funnel.noVolumeSummary += 1;
      return;
    }
    const volume24hUsd = base * last.c;
    if (!(volume24hUsd >= minVolume)) {
      funnel.belowVolume24hFloor += 1;
      return;
    }
    funnel.passedVolume24hFloor += 1;
    if (isPeggedStableLike(bars, asOfMs)) {
      funnel.excludedPeggedStableLike += 1;
      return;
    }
    const staleHours = (asOfMs - (last.t + DAY_MS)) / 3_600_000;
    if (staleHours > MAX_STALE_HOURS) {
      funnel.rejectedStale += 1;
      return;
    }
    const w30 = lastDays(bars, asOfMs, 30);
    if (w30.length < MIN_BARS_30D) {
      funnel.rejectedInsufficientHistory += 1;
      return;
    }
    const med = medianOf(w30.map(dollarVolume));
    if (!(med >= 0.25 * minVolume)) {
      funnel.rejectedThinMedianVolume += 1;
      return;
    }
    funnel.passedFreshnessAndHistory += 1;
    pairs.push({ productId: p.id, base: p.base, bars, closeUsd: last.c, volume24hUsd, medianDollarVol30d: med });
  });
  funnel.scannedPairs = pairs.length;
  if (candidates.length >= 20 && funnel.candleFetchFailed > candidates.length * 0.25) return refuse("too-many-candle-fetch-failures");
  return { asOfMs, minVolume24hUsd: minVolume, funnel, pairs, requests: stats.requests, retries: stats.retries };
}

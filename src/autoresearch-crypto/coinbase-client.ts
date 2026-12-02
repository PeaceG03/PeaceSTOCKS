/**
 * Read-only public REST client for Coinbase Exchange candles (docs/AUTORESEARCH_CRYPTO.md):
 *   GET https://api.exchange.coinbase.com/products/{product_id}/candles?granularity={g}&start={iso}&end={iso}
 * No API key, no authenticated headers, no order endpoints. Every URL must start with the strict
 * allowlist prefix `https://api.exchange.coinbase.com/products/` and end in `/candles?...`.
 *
 * Coinbase returns rows `[time, low, high, open, close, volume]`, newest first, at most 300 per call,
 * with `start` and `end` both inclusive. This client chunks a range into <= 300-candle windows, waits
 * `minIntervalMs` between requests (polite rate limit), retries 429 / 5xx with exponential backoff
 * honouring `Retry-After`, validates every candle strictly, sorts ascending, de-duplicates, and fails
 * closed on HTTP errors, non-JSON / non-array bodies, malformed or out-of-range candles, conflicting
 * duplicates, and a range that decodes zero candles. An individual empty chunk (gap or pre-listing
 * window) is allowed and counted; it is never zero-filled.
 */
import { API_URL_ALLOWLIST_PREFIX, assertDevMs, assertGranularity, CRYPTO_DATA, isoOf, MAX_CANDLES_PER_REQUEST, PAIR_PATTERN } from "./config";

export const COINBASE_CLIENT = "COINBASE_CLIENT";

export interface Candle {
  /** Bar open time, epoch milliseconds (UTC, aligned to the granularity). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export type FetchLike = (url: string, init?: { headers?: Record<string, string>; redirect?: "error" }) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export interface FetchCandlesOptions {
  productId: string;
  granularity: number;
  startMs: number;
  endMs: number;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  maxRetries?: number;
  backoffBaseMs?: number;
  maxBackoffMs?: number;
}

export interface FetchCandlesResult {
  candles: Candle[];
  requests: number;
  retries: number;
  emptyChunks: number;
}

export function assertProductId(productId: string): string {
  if (typeof productId !== "string" || !PAIR_PATTERN.test(productId)) throw new Error(`${COINBASE_CLIENT}:product:${String(productId)}`);
  return productId;
}

/** Throws unless the URL is a public Coinbase Exchange candles URL under the allowlist prefix. */
export function assertAllowedUrl(url: string): string {
  if (typeof url !== "string" || !url.startsWith(API_URL_ALLOWLIST_PREFIX)) throw new Error(`${COINBASE_CLIENT}:url-not-allowlisted`);
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.host !== "api.exchange.coinbase.com" || parsed.username || parsed.password || parsed.hash)
    throw new Error(`${COINBASE_CLIENT}:url-not-allowlisted`);
  if (!/^\/products\/[A-Z0-9]{2,10}-USD\/candles$/u.test(parsed.pathname)) throw new Error(`${COINBASE_CLIENT}:url-not-allowlisted`);
  return url;
}

export function candlesUrl(productId: string, granularity: number, startMs: number, endMs: number): string {
  assertProductId(productId);
  assertGranularity(granularity);
  const q = new URLSearchParams({ granularity: String(granularity), start: isoOf(startMs), end: isoOf(endMs) });
  return assertAllowedUrl(`${API_URL_ALLOWLIST_PREFIX}${productId}/candles?${q.toString()}`);
}

/** Inclusive [startMs, endMs] split into windows of at most 300 candles each. */
export function planChunks(startMs: number, endMs: number, granularity: number): Array<[number, number]> {
  const g = assertGranularity(granularity) * 1000;
  if (!(Number.isInteger(startMs) && Number.isInteger(endMs) && endMs >= startMs)) throw new Error(`${COINBASE_CLIENT}:range`);
  if (startMs % g !== 0 || endMs % g !== 0) throw new Error(`${COINBASE_CLIENT}:range-not-aligned`);
  const out: Array<[number, number]> = [];
  for (let s = startMs; s <= endMs; s += MAX_CANDLES_PER_REQUEST * g) out.push([s, Math.min(endMs, s + (MAX_CANDLES_PER_REQUEST - 1) * g)]);
  return out;
}

const finitePos = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

/** Strict decode of one Coinbase candles body. Throws on anything malformed (fail closed). */
export function parseCandlesBody(body: string, granularity: number, startMs: number, endMs: number): Candle[] {
  const g = assertGranularity(granularity) * 1000;
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    throw new Error(`${CRYPTO_DATA}:corrupt-body`);
  }
  if (!Array.isArray(rows)) throw new Error(`${CRYPTO_DATA}:not-an-array`);
  const out: Candle[] = [];
  for (const [k, row] of rows.entries()) {
    if (!Array.isArray(row) || row.length !== 6) throw new Error(`${CRYPTO_DATA}:row-${k}:shape`);
    const [time, low, high, open, close, volume] = row as unknown[];
    if (!(typeof time === "number" && Number.isInteger(time))) throw new Error(`${CRYPTO_DATA}:row-${k}:time`);
    const t = time * 1000;
    if (t % g !== 0) throw new Error(`${CRYPTO_DATA}:row-${k}:not-aligned`);
    if (t < startMs || t > endMs) throw new Error(`${CRYPTO_DATA}:row-${k}:out-of-range`);
    if (!finitePos(open) || !finitePos(high) || !finitePos(low) || !finitePos(close)) throw new Error(`${CRYPTO_DATA}:row-${k}:ohlc`);
    if (!(low <= Math.min(open, close) && high >= Math.max(open, close) && low <= high)) throw new Error(`${CRYPTO_DATA}:row-${k}:ohlc-order`);
    if (!(typeof volume === "number" && Number.isFinite(volume) && volume >= 0)) throw new Error(`${CRYPTO_DATA}:row-${k}:volume`);
    out.push({ t, o: open, h: high, l: low, c: close, v: volume });
  }
  return out;
}

/** Ascending by time; identical duplicates collapse, conflicting duplicates fail closed. */
export function sortDedupe(candles: readonly Candle[]): Candle[] {
  const sorted = [...candles].sort((a, b) => a.t - b.t);
  const out: Candle[] = [];
  for (const c of sorted) {
    const last = out.at(-1);
    if (last && last.t === c.t) {
      if (last.o !== c.o || last.h !== c.h || last.l !== c.l || last.c !== c.c || last.v !== c.v) throw new Error(`${CRYPTO_DATA}:conflicting-duplicate`);
      continue;
    }
    out.push(c);
  }
  return out;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function retryAfterMs(header: string | null, maxBackoffMs: number): number | undefined {
  if (header === null) return undefined;
  const s = Number(header.trim());
  if (Number.isFinite(s) && s >= 0) return Math.min(maxBackoffMs, Math.round(s * 1000));
  const d = Date.parse(header);
  if (Number.isFinite(d)) return Math.min(maxBackoffMs, Math.max(0, d - Date.now()));
  return undefined;
}

/** Fetch every candle of one product in [startMs, endMs] (inclusive), read-only. */
export async function fetchCandles(options: FetchCandlesOptions): Promise<FetchCandlesResult> {
  const { productId, granularity, startMs, endMs } = options;
  assertProductId(productId);
  // Dev-window / sealed-holdout firewall enforced here too (not only in the sync CLI and cache builder).
  assertDevMs(startMs, "fetch-start");
  assertDevMs(endMs, "fetch-end");
  const fetchImpl: FetchLike = options.fetchImpl ?? ((url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>);
  const sleep = options.sleep ?? defaultSleep;
  const minIntervalMs = options.minIntervalMs ?? 150;
  const maxRetries = options.maxRetries ?? 6;
  const base = options.backoffBaseMs ?? 500;
  const maxBackoffMs = options.maxBackoffMs ?? 60_000;
  let requests = 0;
  let retries = 0;
  let emptyChunks = 0;
  const all: Candle[] = [];
  for (const [s, e] of planChunks(startMs, endMs, granularity)) {
    const url = candlesUrl(productId, granularity, s, e);
    let attempt = 0;
    for (;;) {
      if (requests > 0) await sleep(minIntervalMs);
      requests += 1;
      const res = await fetchImpl(url, { headers: { Accept: "application/json", "User-Agent": "peacestocks-crypto-research/1 (read-only)" }, redirect: "error" });
      if (res.status === 200) {
        const rows = parseCandlesBody(await res.text(), granularity, s, e);
        if (rows.length === 0) emptyChunks += 1;
        all.push(...rows);
        break;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        const wait = retryAfterMs(res.headers.get("retry-after"), maxBackoffMs) ?? Math.min(maxBackoffMs, base * 2 ** attempt);
        attempt += 1;
        retries += 1;
        await sleep(wait);
        continue;
      }
      throw new Error(`${COINBASE_CLIENT}:http-${res.status}`);
    }
  }
  const candles = sortDedupe(all);
  if (candles.length === 0) throw new Error(`${CRYPTO_DATA}:no-bars-decoded`);
  return { candles, requests, retries, emptyChunks };
}

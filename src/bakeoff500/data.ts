/**
 * bakeoff500_v2 data access (PAPER / RESEARCH ONLY, read-only GETs, no order or broker path).
 *  - Stocks/ETFs: ONLY the allowed Massive endpoints: daily bars (/v2/aggs/ticker/{T}/range/1/day), dividends and splits (/stocks/v1/*). The key travels in
 *    an Authorization header, never in a URL, a log line or an error message. Calls are spaced (the plan is rate limited) and 429 / 5xx are retried.
 *  - Stocks/ETFs long history (dev + holdout research, Revision 3): free Yahoo v8 chart daily bars from 2004 with a second-source reconcile (query1 adjclose vs query2 raw close + dividends); the same-vendor caveat is documented in docs/BAKEOFF500_V2.md.
 *  - Crypto: PUBLIC keyless Coinbase Exchange daily candles (open/high/low/close) for BTC-USD and ETH-USD only.
 * Sealed holdout: every fetch takes a `cutoff` date (the dev run passes the dev end). A request that would end after it is refused BEFORE a URL is
 * built, and any returned row dated after it is dropped from its timestamp alone before its values are read.
 */
import { createHash } from "node:crypto";
import { stableJson } from "../append-only-log";
import { retryAfterMs } from "../autoresearch-crypto/coinbase-client";
import { reconcileSymbol, type EtfReconcile } from "../etf-trend-rot/reconcile";
import type { ChartData } from "../etf-trend-rot/sources";
import { assertLaneData, type LaneData } from "./engine";
import { CRYPTO_BASKET, STOCK_BASKET, refuse } from "./spec";

export interface HttpResponse {
  status: number;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}
export type HttpFetch = (url: string, init: { headers: Record<string, string>; redirect: "error" }) => Promise<HttpResponse>;
export interface FetchOptions {
  fetchImpl?: HttpFetch;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  maxRetries?: number;
}
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const DAY_MS = 86_400_000;
export const assertDate = (s: string, role: string): string => (DATE_RE.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) ? s : refuse("bad-date:" + role));
const defaultFetch: HttpFetch = (url, init) => fetch(url, init) as unknown as Promise<HttpResponse>;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
export const addDays = (date: string, n: number): string => new Date(Date.parse(date + "T00:00:00Z") + n * DAY_MS).toISOString().slice(0, 10);

const ET_FMT = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
/** New York calendar date of an epoch-ms instant (Massive daily bars are stamped at 00:00 ET). */
export const etDateOf = (ms: number): string => ET_FMT.format(new Date(ms));

/** Last New York session date whose 17:00 ET has passed at `nowMs` (a bar is only used once the session is over and settled). */
export const lastSettledEtDate = (nowMs: number): string => etDateOf(nowMs - 17 * 3_600_000);
export const lastCompletedUtcDate = (nowMs: number): string => new Date(Math.floor(nowMs / DAY_MS) * DAY_MS - DAY_MS).toISOString().slice(0, 10);

/* ------------------------------ Massive (stocks/ETFs) ------------------------------ */
const MASSIVE_HOST = "api.massive.com";
export const MASSIVE_MIN_INTERVAL_MS = 13_000;

export function assertMassiveUrl(url: string, cutoff: string): string {
  const u = new URL(url);
  if (u.protocol !== "https:" || u.host !== MASSIVE_HOST || u.username || u.password || u.hash) return refuse("massive-url-not-allowlisted");
  if (u.searchParams.has("apiKey")) return refuse("massive-url-carries-key");
  const universe = STOCK_BASKET as readonly string[];
  const agg = /^\/v2\/aggs\/ticker\/([A-Z]+)\/range\/1\/day\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/u.exec(u.pathname);
  const keys = [...u.searchParams.keys()].sort().join(",");
  if (agg) {
    if (!universe.includes(agg[1]!) || keys !== "adjusted,limit,sort" || u.searchParams.get("adjusted") !== "true") return refuse("massive-url-not-allowlisted");
    if (agg[3]! > cutoff || agg[2]! > agg[3]!) return refuse("massive-url-past-cutoff");
    return url;
  }
  if (u.pathname === "/stocks/v1/dividends" || u.pathname === "/stocks/v1/splits") {
    const dateKey = u.pathname.endsWith("dividends") ? "ex_dividend_date" : "execution_date";
    const want = [dateKey + ".gte", dateKey + ".lte", "limit", "ticker"].sort().join(",");
    if (keys !== want || !universe.includes(u.searchParams.get("ticker") ?? "")) return refuse("massive-url-not-allowlisted");
    if ((u.searchParams.get(dateKey + ".lte") ?? "9999") > cutoff) return refuse("massive-url-past-cutoff");
    return url;
  }
  return refuse("massive-url-not-allowlisted");
}

async function getJson(url: string, headers: Record<string, string>, opts: FetchOptions, state: { last: number }, errPrefix: string): Promise<unknown> {
  const f = opts.fetchImpl ?? defaultFetch;
  const sleep = opts.sleep ?? defaultSleep;
  const maxRetries = opts.maxRetries ?? 6;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const wait = (opts.minIntervalMs ?? 0) - (Date.now() - state.last);
    if (wait > 0) await sleep(wait);
    state.last = Date.now();
    const res = await f(url, { headers, redirect: "error" });
    if (res.status === 200) {
      try {
        return JSON.parse(await res.text()) as unknown;
      } catch {
        return refuse(errPrefix + "-corrupt-body");
      }
    }
    if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
      await sleep(retryAfterMs(res.headers.get("retry-after"), 60_000) ?? Math.min(60_000, 15_000 * (attempt + 1)));
      continue;
    }
    return refuse(errPrefix + "-http-" + res.status);
  }
  return refuse(errPrefix + "-retries-exhausted");
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

export interface RawStockSeries {
  bars: Map<string, { o: number; c: number }>;
  div: Map<string, number>;
}

/** Parse one daily-aggregates reply: rows dated after the cutoff are dropped from the timestamp alone, before o/c are read. */
export function parseMassiveAggs(body: unknown, from: string, cutoff: string): Map<string, { o: number; c: number }> {
  if (!isObj(body) || body.status !== "OK" || !Array.isArray(body.results)) return refuse("massive-aggs-shape");
  if (typeof body.next_url === "string") return refuse("massive-aggs-pagination-unsupported");
  const out = new Map<string, { o: number; c: number }>();
  for (const row of body.results as unknown[]) {
    if (!isObj(row) || typeof row.t !== "number" || !Number.isFinite(row.t)) return refuse("massive-aggs-row");
    const date = etDateOf(row.t);
    if (date > cutoff || date < from) continue;
    const o = row.o, c = row.c;
    if (typeof o !== "number" || typeof c !== "number" || !(o > 0) || !(c > 0) || !Number.isFinite(o) || !Number.isFinite(c)) return refuse("massive-aggs-values");
    if (out.has(date)) return refuse("massive-aggs-duplicate-date");
    out.set(date, { o, c });
  }
  return out;
}

export function parseMassiveDividends(body: unknown, from: string, cutoff: string): Map<string, number> {
  if (!isObj(body) || body.status !== "OK" || !Array.isArray(body.results)) return refuse("massive-dividends-shape");
  if (typeof body.next_url === "string") return refuse("massive-dividends-pagination-unsupported");
  const out = new Map<string, number>();
  for (const row of body.results as unknown[]) {
    if (!isObj(row) || typeof row.ex_dividend_date !== "string" || !DATE_RE.test(row.ex_dividend_date)) return refuse("massive-dividends-row");
    const ex = row.ex_dividend_date;
    if (ex > cutoff || ex < from) continue;
    const amt = row.split_adjusted_cash_amount ?? row.cash_amount;
    if (typeof amt !== "number" || !Number.isFinite(amt) || amt < 0) return refuse("massive-dividends-amount");
    out.set(ex, (out.get(ex) ?? 0) + amt);
  }
  return out;
}

export function assertNoSplits(body: unknown, from: string, cutoff: string): void {
  if (!isObj(body) || body.status !== "OK" || !Array.isArray(body.results)) return refuse("massive-splits-shape");
  if (typeof body.next_url === "string") return refuse("massive-splits-pagination-unsupported");
  for (const row of body.results as unknown[]) {
    if (!isObj(row) || typeof row.execution_date !== "string") return refuse("massive-splits-row");
    if (row.execution_date >= from && row.execution_date <= cutoff) return refuse("massive-split-in-window-needs-review");
  }
}

export function alignStockSeries(series: Record<string, RawStockSeries>, universe: readonly string[]): LaneData {
  const dateSet = new Set<string>();
  for (const a of universe) for (const d of series[a]!.bars.keys()) dateSet.add(d);
  const dates = [...dateSet].sort();
  const lane: LaneData = { dates, assets: [...universe], o: {}, c: {}, div: {} };
  for (const a of universe) {
    lane.o[a] = [];
    lane.c[a] = [];
    lane.div[a] = [];
    for (const d of dates) {
      const b = series[a]!.bars.get(d);
      if (!b) return refuse("massive-calendar-mismatch:" + a + ":" + d);
      lane.o[a]!.push(b.o);
      lane.c[a]!.push(b.c);
      lane.div[a]!.push(series[a]!.div.get(d) ?? 0);
    }
  }
  assertLaneData(lane);
  return lane;
}

export async function fetchStockData(input: { from: string; cutoff: string; apiKey: string }, opts: FetchOptions = {}): Promise<LaneData> {
  const from = assertDate(input.from, "from");
  const cutoff = assertDate(input.cutoff, "cutoff");
  if (!input.apiKey) return refuse("massive-api-key-required");
  if (from > cutoff) return refuse("from-after-cutoff");
  const headers = { Authorization: "Bearer " + input.apiKey, Accept: "application/json" };
  const state = { last: 0 };
  const o2 = { minIntervalMs: MASSIVE_MIN_INTERVAL_MS, ...opts };
  const series: Record<string, RawStockSeries> = {};
  for (const t of STOCK_BASKET) {
    const aggUrl = assertMassiveUrl("https://" + MASSIVE_HOST + "/v2/aggs/ticker/" + t + "/range/1/day/" + from + "/" + cutoff + "?" + new URLSearchParams({ adjusted: "true", sort: "asc", limit: "50000" }).toString(), cutoff);
    const bars = parseMassiveAggs(await getJson(aggUrl, headers, o2, state, "massive"), from, cutoff);
    const dUrl = assertMassiveUrl("https://" + MASSIVE_HOST + "/stocks/v1/dividends?" + new URLSearchParams({ ticker: t, "ex_dividend_date.gte": from, "ex_dividend_date.lte": cutoff, limit: "1000" }).toString(), cutoff);
    const div = parseMassiveDividends(await getJson(dUrl, headers, o2, state, "massive"), from, cutoff);
    const sUrl = assertMassiveUrl("https://" + MASSIVE_HOST + "/stocks/v1/splits?" + new URLSearchParams({ ticker: t, "execution_date.gte": from, "execution_date.lte": cutoff, limit: "1000" }).toString(), cutoff);
    assertNoSplits(await getJson(sUrl, headers, o2, state, "massive"), from, cutoff);
    series[t] = { bars, div };
  }
  return alignStockSeries(series, STOCK_BASKET);
}

/* ------------------------------ Coinbase (crypto) ------------------------------ */
export const COINBASE_USER_AGENT = "peacestocks-bakeoff500/1 (read-only, public daily candles)";
const MAX_CANDLES = 300;

export function assertCoinbaseUrl(url: string, cutoff: string): string {
  const u = new URL(url);
  const m = /^\/products\/([A-Z]+-USD)\/candles$/u.exec(u.pathname);
  const keys = [...u.searchParams.keys()].sort().join(",");
  if (u.protocol !== "https:" || u.host !== "api.exchange.coinbase.com" || u.username || u.password || u.hash || !m || keys !== "end,granularity,start" || u.searchParams.get("granularity") !== "86400") return refuse("coinbase-url-not-allowlisted");
  if (!(CRYPTO_BASKET as readonly string[]).includes(m[1]!)) return refuse("coinbase-url-not-allowlisted");
  if (Date.parse(u.searchParams.get("end") ?? "") > Date.parse(cutoff + "T00:00:00Z")) return refuse("coinbase-url-past-cutoff");
  return url;
}

export interface CryptoBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}
/** Coinbase candle rows are [time, low, high, open, close, volume]; validated, deduplicated, bounded to [startMs, lastOpenMs]. */
export function parseCoinbaseBody(body: string, startMs: number, lastOpenMs: number): CryptoBar[] {
  let rows: unknown;
  try {
    rows = JSON.parse(body);
  } catch {
    return refuse("coinbase-corrupt-body");
  }
  if (!Array.isArray(rows)) return refuse("coinbase-not-an-array");
  const byT = new Map<number, CryptoBar>();
  const pos = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
  for (const [k, row] of (rows as unknown[]).entries()) {
    if (!Array.isArray(row) || row.length !== 6) return refuse("coinbase-row-" + k + "-shape");
    const [time, low, high, open, close] = row as unknown[];
    if (!(typeof time === "number" && Number.isInteger(time) && (time * 1000) % DAY_MS === 0)) return refuse("coinbase-row-" + k + "-time");
    const t = time * 1000;
    if (t < startMs || t > lastOpenMs) return refuse("coinbase-row-" + k + "-out-of-range");
    if (!pos(open) || !pos(high) || !pos(low) || !pos(close) || !(low <= Math.min(open, close) && high >= Math.max(open, close))) return refuse("coinbase-row-" + k + "-ohlc");
    const prev = byT.get(t);
    if (prev && (prev.o !== open || prev.c !== close)) return refuse("coinbase-conflicting-duplicate");
    byT.set(t, { t, o: open, h: high, l: low, c: close });
  }
  return [...byT.values()].sort((x, y) => x.t - y.t);
}

export function alignCryptoSeries(per: Record<string, CryptoBar[]>): LaneData {
  const universe = CRYPTO_BASKET;
  const first = per[universe[0]!]!;
  if (!first.length) return refuse("coinbase-no-data");
  const lane: LaneData = { dates: first.map((b) => new Date(b.t).toISOString().slice(0, 10)), assets: [...universe], o: {}, c: {}, h: {}, l: {}, div: {} };
  for (const a of universe) {
    const bars = per[a]!;
    if (bars.length !== first.length) return refuse("coinbase-calendar-mismatch:" + a);
    bars.forEach((b, i) => {
      if (b.t !== first[i]!.t) refuse("coinbase-calendar-mismatch:" + a);
      if (i > 0 && b.t - bars[i - 1]!.t !== DAY_MS) refuse("coinbase-bars-not-contiguous:" + a);
    });
    lane.o[a] = bars.map((b) => b.o);
    lane.c[a] = bars.map((b) => b.c);
    lane.h![a] = bars.map((b) => b.h);
    lane.l![a] = bars.map((b) => b.l);
    lane.div[a] = bars.map(() => 0);
  }
  assertLaneData(lane);
  return lane;
}

export async function fetchCryptoData(input: { from: string; cutoff: string }, opts: FetchOptions = {}): Promise<LaneData> {
  const from = assertDate(input.from, "from");
  const cutoff = assertDate(input.cutoff, "cutoff");
  if (from > cutoff) return refuse("from-after-cutoff");
  const startMs = Date.parse(from + "T00:00:00Z");
  const lastOpenMs = Date.parse(cutoff + "T00:00:00Z");
  const headers = { "User-Agent": COINBASE_USER_AGENT, Accept: "application/json" };
  const state = { last: 0 };
  const o2 = { minIntervalMs: 250, ...opts };
  const per: Record<string, CryptoBar[]> = {};
  for (const p of CRYPTO_BASKET) {
    const all: CryptoBar[] = [];
    for (let s = startMs; s <= lastOpenMs; s += MAX_CANDLES * DAY_MS) {
      const e = Math.min(lastOpenMs, s + (MAX_CANDLES - 1) * DAY_MS);
      const url = assertCoinbaseUrl("https://api.exchange.coinbase.com/products/" + p + "/candles?" + new URLSearchParams({ granularity: "86400", start: new Date(s).toISOString().replace(".000Z", "Z"), end: new Date(e).toISOString().replace(".000Z", "Z") }).toString(), cutoff);
      const f = o2.fetchImpl ?? defaultFetch;
      const sleep = o2.sleep ?? defaultSleep;
      let body: string | undefined;
      for (let attempt = 0; attempt <= 6 && body === undefined; attempt += 1) {
        const wait = 250 - (Date.now() - state.last);
        if (wait > 0) await sleep(wait);
        state.last = Date.now();
        const res = await f(url, { headers, redirect: "error" });
        if (res.status === 200) body = await res.text();
        else if ((res.status === 429 || res.status >= 500) && attempt < 6) await sleep(retryAfterMs(res.headers.get("retry-after"), 30_000) ?? Math.min(30_000, 500 * 2 ** attempt));
        else return refuse("coinbase-http-" + res.status);
      }
      for (const b of parseCoinbaseBody(body!, s, e)) all.push(b);
    }
    per[p] = all.sort((x, y) => x.t - y.t);
    if (!per[p]!.length || per[p]![0]!.t !== startMs || per[p]!.at(-1)!.t !== lastOpenMs) return refuse("coinbase-data-incomplete:" + p);
  }
  return alignCryptoSeries(per);
}

/* ------------------------------ Yahoo (stocks, long history) ------------------------------ */
export const YAHOO_HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"] as const;
const YAHOO_PERIOD1 = 1_072_915_200;
const ET_FMT_YF = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });

export function buildYahooUrl(host: string, symbol: string, cutoff: string, events: "div,split" | "div"): string {
  assertDate(cutoff, "cutoff");
  const url = "https://" + host + "/v8/finance/chart/" + symbol + "?period1=" + YAHOO_PERIOD1 + "&period2=" + Math.floor(Date.parse(cutoff + "T23:59:59Z") / 1000) + "&interval=1d&events=" + events;
  return assertYahooUrl(url, cutoff);
}
export function assertYahooUrl(url: string, cutoff: string): string {
  const u = new URL(url);
  const m = /^\/v8\/finance\/chart\/([A-Z]{2,5})$/u.exec(u.pathname);
  const keys = [...u.searchParams.keys()].sort().join(",");
  if (u.protocol !== "https:" || !(YAHOO_HOSTS as readonly string[]).includes(u.hostname) || u.port || u.username || u.password || u.hash || !m || !(STOCK_BASKET as readonly string[]).includes(m[1]!)) return refuse("yahoo-url-not-allowlisted");
  if (keys !== "events,interval,period1,period2" || u.searchParams.get("interval") !== "1d" || !["div,split", "div"].includes(u.searchParams.get("events") ?? "")) return refuse("yahoo-url-not-allowlisted");
  if (Number(u.searchParams.get("period2")) > Math.floor(Date.parse(cutoff + "T23:59:59Z") / 1000)) return refuse("yahoo-url-past-cutoff");
  return url;
}

export interface YahooRow {
  date: string;
  open: number;
  close: number;
  adjclose: number;
}
export interface YahooChart {
  rows: YahooRow[];
  dividends: Array<{ date: string; amount: number }>;
}
/** Reads only timestamp, quote open/close, adjclose and dividend events; rows whose Eastern date is after the cutoff are dropped from the timestamp alone. */
export function parseYahooChart(text: string, symbol: string, cutoff: string): YahooChart {
  const root = JSON.parse(text) as { chart?: { result?: Array<Record<string, any>> | null } };
  const res = root.chart?.result?.[0];
  if (!res) return refuse("yahoo-no-result:" + symbol);
  const ts = res.timestamp as number[] | undefined;
  const q = res.indicators?.quote?.[0];
  const adj = res.indicators?.adjclose?.[0]?.adjclose as Array<number | null> | undefined;
  const open = q?.open as Array<number | null> | undefined;
  const close = q?.close as Array<number | null> | undefined;
  if (!Array.isArray(ts) || !Array.isArray(open) || !Array.isArray(close) || !Array.isArray(adj) || open.length !== ts.length || close.length !== ts.length || adj.length !== ts.length) return refuse("yahoo-array-lengths:" + symbol);
  const rows: YahooRow[] = [];
  const seen = new Set<string>();
  const ok = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;
  for (let i = 0; i < ts.length; i += 1) {
    const date = ET_FMT_YF.format(new Date(ts[i]! * 1000));
    if (date > cutoff || seen.has(date)) continue;
    const o = open[i], c = close[i], a = adj[i];
    if (!ok(o) || !ok(c) || !ok(a)) continue;
    seen.add(date);
    rows.push({ date, open: o, close: c, adjclose: a });
  }
  const dividends: Array<{ date: string; amount: number }> = [];
  const evs = res.events?.dividends as Record<string, { amount?: number; date?: number }> | undefined;
  if (evs && typeof evs === "object") {
    for (const ev of Object.values(evs)) {
      if (typeof ev?.date !== "number") continue;
      const date = ET_FMT_YF.format(new Date(ev.date * 1000));
      if (date <= cutoff && typeof ev.amount === "number" && ev.amount > 0 && Number.isFinite(ev.amount)) dividends.push({ date, amount: ev.amount });
    }
  }
  rows.sort((x, y) => (x.date < y.date ? -1 : 1));
  dividends.sort((x, y) => (x.date < y.date ? -1 : 1));
  return { rows, dividends };
}

export interface StockHistory {
  lane: LaneData;
  reconcile: EtfReconcile[];
  datesDropped: number;
}
const toChartData = (symbol: string, c: YahooChart): ChartData => ({ symbol, rows: c.rows.map((r) => ({ date: r.date, close: r.close, adjclose: r.adjclose })), dividends: c.dividends, droppedAfterCutoff: 0, nullRows: 0 });

/** Builds the total-return-adjusted lane from source A (query1 adjclose; open scaled by adjclose/close) and reconciles it with source B (query2 raw close + dividends). Fails closed. */
export function buildStockHistory(a: Record<string, YahooChart>, b: Record<string, YahooChart>, from: string, cutoff: string): StockHistory {
  const assets = [...STOCK_BASKET];
  let common: Set<string> | null = null;
  const union = new Set<string>();
  for (const s of assets) {
    const ds = new Set(a[s]!.rows.map((r) => r.date).filter((d) => d >= from && d <= cutoff));
    for (const d of ds) union.add(d);
    const prevCommon: Set<string> | null = common as Set<string> | null;
    common = prevCommon ? new Set([...prevCommon].filter((d) => ds.has(d))) : ds;
  }
  const dates = [...(common as unknown as Set<string>)].sort();
  const datesDropped = union.size - dates.length;
  if (datesDropped > 5) return refuse("yahoo-calendar-mismatch:" + datesDropped);
  if (!dates.length) return refuse("yahoo-no-data");
  const lane: LaneData = { dates, assets, o: {}, c: {}, div: {} };
  const reconcile: EtfReconcile[] = [];
  for (const s of assets) {
    const byDate = new Map(a[s]!.rows.map((r) => [r.date, r] as const));
    lane.o[s] = dates.map((d) => (byDate.get(d)!.open * byDate.get(d)!.adjclose) / byDate.get(d)!.close);
    lane.c[s] = dates.map((d) => byDate.get(d)!.adjclose);
    lane.div[s] = dates.map(() => 0);
    const rec = reconcileSymbol(s, toChartData(s, a[s]!), toChartData(s, b[s]!), dates[0]!, dates[dates.length - 1]!);
    reconcile.push(rec);
  }
  if (reconcile.some((r) => !r.ok)) return refuse("yahoo-reconcile-failed:" + reconcile.filter((r) => !r.ok).map((r) => r.symbol).join(","));
  assertLaneData(lane);
  return { lane, reconcile, datesDropped };
}

export async function fetchStockHistory(input: { from: string; cutoff: string }, opts: FetchOptions = {}): Promise<StockHistory> {
  const from = assertDate(input.from, "from");
  const cutoff = assertDate(input.cutoff, "cutoff");
  if (from > cutoff) return refuse("from-after-cutoff");
  const f = opts.fetchImpl ?? defaultFetch;
  const sleep = opts.sleep ?? defaultSleep;
  const A: Record<string, YahooChart> = {};
  const B: Record<string, YahooChart> = {};
  const get = async (url: string): Promise<string> => {
    for (let attempt = 0; ; attempt += 1) {
      const res = await f(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; peacestocks-research/1.0)", accept: "application/json" }, redirect: "error" });
      if (res.status === 200) return res.text();
      if ((res.status === 429 || res.status >= 500) && attempt < 6) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      return refuse("yahoo-http-" + res.status);
    }
  };
  for (const s of STOCK_BASKET) {
    A[s] = parseYahooChart(await get(buildYahooUrl("query1.finance.yahoo.com", s, cutoff, "div,split")), s, cutoff);
    await sleep(opts.minIntervalMs ?? 1500);
    B[s] = parseYahooChart(await get(buildYahooUrl("query2.finance.yahoo.com", s, cutoff, "div")), s, cutoff);
    await sleep(opts.minIntervalMs ?? 1500);
  }
  return buildStockHistory(A, B, from, cutoff);
}

export const dataSha256 = (d: LaneData): string => createHash("sha256").update(stableJson({ dates: d.dates, assets: d.assets, o: d.o, c: d.c, h: d.h ?? null, l: d.l ?? null, div: d.div })).digest("hex");

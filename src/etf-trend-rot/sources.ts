// Strict-allowlist public HTTPS fetch + sealed-date-safe parsing of Yahoo Finance v8 chart responses (no API key).
import { ASSETS, DEV_END_DATE, MAX_PERIOD2, PERIOD1, assertDevDate, refuse } from "./spec";

export const YAHOO_HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"] as const;
export type YahooHost = (typeof YAHOO_HOSTS)[number];
export type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<{ status: number; text: () => Promise<string> }>;

/** Unix seconds of the end date's last second (UTC). period2 can never name a day after the dev end. */
export function period2For(endDate: string): number {
  assertDevDate(endDate, "end-date");
  return Math.floor(Date.parse(`${endDate}T23:59:59Z`) / 1000);
}

export function buildYahooUrl(host: string, symbol: string, endDate: string, events: "div,split" | "div" = "div,split"): string {
  assertDevDate(endDate, "end-date");
  const url = `https://${host}/v8/finance/chart/${symbol}?period1=${PERIOD1}&period2=${period2For(endDate)}&interval=1d&events=${events}`;
  assertAllowedUrl(url);
  return url;
}

/** Throws before any network call unless the URL is https, an allow-listed host, an allow-listed symbol path, exact query keys and period2 within the dev window. */
export function assertAllowedUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return refuse("url-unparseable");
  }
  if (u.protocol !== "https:" || u.port !== "" || u.username !== "" || u.password !== "" || u.hash !== "") refuse(`url-not-allowlisted:scheme:${u.host}`);
  if (!(YAHOO_HOSTS as readonly string[]).includes(u.hostname)) refuse(`url-not-allowlisted:host:${u.hostname}`);
  const m = /^\/v8\/finance\/chart\/([A-Z]{2,5})$/u.exec(u.pathname);
  if (!m || !(ASSETS as readonly string[]).includes(m[1]!)) refuse(`url-not-allowlisted:path:${u.pathname}`);
  const keys = [...u.searchParams.keys()].sort().join(",");
  if (keys !== "events,interval,period1,period2") refuse(`url-not-allowlisted:query:${keys}`);
  const p1 = Number(u.searchParams.get("period1"));
  const p2 = Number(u.searchParams.get("period2"));
  if (!Number.isInteger(p1) || !Number.isInteger(p2) || p1 < PERIOD1 || p2 <= p1) refuse("url-not-allowlisted:period1");
  if (p2 > MAX_PERIOD2) refuse(`sealed-holdout-period2:${p2}`);
  if (u.searchParams.get("interval") !== "1d") refuse("url-not-allowlisted:interval");
  if (!["div,split", "div"].includes(u.searchParams.get("events") ?? "")) refuse("url-not-allowlisted:events");
  return u;
}

const ET = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" });
export const etDateOf = (unixSeconds: number): string => ET.format(new Date(unixSeconds * 1000));

export interface ChartRow {
  date: string;
  close: number;
  adjclose: number;
}
export interface ChartData {
  symbol: string;
  rows: ChartRow[];
  dividends: Array<{ date: string; amount: number }>;
  droppedAfterCutoff: number;
  nullRows: number;
}

/**
 * Parses only `timestamp`, `indicators.quote[0].close`, `indicators.adjclose[0].adjclose` and `events.dividends`. A row whose Eastern date is after the
 * end date is dropped from its timestamp alone, BEFORE its close / adjclose is read. Response `meta` (which may carry current quotes) is never read.
 */
export function parseChart(text: string, symbol: string, endDate: string = DEV_END_DATE): ChartData {
  assertDevDate(endDate, "end-date");
  const root = JSON.parse(text) as { chart?: { result?: Array<Record<string, any>> | null } };
  const res = root.chart?.result?.[0];
  if (!res) return refuse(`parse:no-result:${symbol}`);
  const ts = res.timestamp as number[] | undefined;
  if (!Array.isArray(ts)) return refuse(`parse:no-timestamps:${symbol}`);
  const close = res.indicators?.quote?.[0]?.close as Array<number | null> | undefined;
  const adj = res.indicators?.adjclose?.[0]?.adjclose as Array<number | null> | undefined;
  if (!Array.isArray(close) || !Array.isArray(adj) || close.length !== ts.length || adj.length !== ts.length) return refuse(`parse:array-lengths:${symbol}`);
  const rows: ChartRow[] = [];
  let dropped = 0;
  let nulls = 0;
  const seen = new Set<string>();
  for (let i = 0; i < ts.length; i += 1) {
    const date = etDateOf(ts[i]!);
    if (date > endDate) {
      dropped += 1;
      continue;
    }
    const c = close[i];
    const a = adj[i];
    if (typeof c !== "number" || typeof a !== "number" || !(c > 0) || !(a > 0) || !Number.isFinite(c) || !Number.isFinite(a)) {
      nulls += 1;
      continue;
    }
    if (seen.has(date)) {
      nulls += 1;
      continue;
    }
    seen.add(date);
    rows.push({ date, close: c, adjclose: a });
  }
  const dividends: Array<{ date: string; amount: number }> = [];
  const evs = res.events?.dividends as Record<string, { amount?: number; date?: number }> | undefined;
  if (evs && typeof evs === "object") {
    for (const ev of Object.values(evs)) {
      if (typeof ev?.date !== "number") continue;
      const date = etDateOf(ev.date);
      if (date > endDate) {
        dropped += 1;
        continue;
      }
      if (typeof ev.amount === "number" && ev.amount > 0 && Number.isFinite(ev.amount)) dividends.push({ date, amount: ev.amount });
    }
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  dividends.sort((a, b) => (a.date < b.date ? -1 : 1));
  return { symbol, rows, dividends, droppedAfterCutoff: dropped, nullRows: nulls };
}

export interface FetchOptions {
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  delayMs?: number;
}

const defaultFetch: FetchLike = (url, init) => fetch(url, init) as unknown as ReturnType<FetchLike>;
const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The allow-list check happens before `fetch` is ever called. Retries 429 / 5xx with linear back-off. */
export async function fetchAllowed(url: string, opts: FetchOptions = {}): Promise<string> {
  assertAllowedUrl(url);
  const f = opts.fetchImpl ?? defaultFetch;
  const sleep = opts.sleep ?? defaultSleep;
  const max = opts.maxAttempts ?? 6;
  for (let attempt = 1; ; attempt += 1) {
    const res = await f(url, { headers: { "user-agent": "Mozilla/5.0 (compatible; peacestocks-research/1.0)", accept: "application/json" } });
    if (res.status === 200) return res.text();
    if ((res.status === 429 || res.status >= 500) && attempt < max) {
      await sleep(2000 * attempt);
      continue;
    }
    return refuse(`fetch-failed:${res.status}`);
  }
}

export interface FetchedSources {
  a: Map<string, ChartData>;
  b: Map<string, ChartData>;
  rawA: Map<string, string>;
  rawB: Map<string, string>;
}

/** Source A: query1 `div,split` adjclose. Source B: query2 `div` raw close + dividends. One request per symbol per source, paced. */
export async function fetchBothSources(endDate: string, opts: FetchOptions = {}): Promise<FetchedSources> {
  assertDevDate(endDate, "end-date");
  const sleep = opts.sleep ?? defaultSleep;
  const out: FetchedSources = { a: new Map(), b: new Map(), rawA: new Map(), rawB: new Map() };
  for (const sym of ASSETS) {
    const ta = await fetchAllowed(buildYahooUrl("query1.finance.yahoo.com", sym, endDate, "div,split"), opts);
    out.rawA.set(sym, ta);
    out.a.set(sym, parseChart(ta, sym, endDate));
    await sleep(opts.delayMs ?? 1500);
    const tb = await fetchAllowed(buildYahooUrl("query2.finance.yahoo.com", sym, endDate, "div"), opts);
    out.rawB.set(sym, tb);
    out.b.set(sym, parseChart(tb, sym, endDate));
    await sleep(opts.delayMs ?? 1500);
  }
  return out;
}

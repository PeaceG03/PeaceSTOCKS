/**
 * Test-only fake Massive for the delisted survivorship pull: synthetic anonymous listings (SYNDL*), exact JSON replies with every
 * Dust field (extended-hours bars, vw, n, large exact volumes, request_id, delisted_utc), served for the allowed endpoints only.
 */
import { intradaySessionSpec } from "../intraday";

const enc = new TextEncoder();
export const FAKE_BASE = "https://api.massive.com";

const days = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (intradaySessionSpec(d).expectedIntervals > 0) out.push(d);
  }
  return out;
};

export interface FakeTicker {
  ticker: string;
  type: string;
  share_class_figi?: string;
  composite_figi?: string;
  list_date?: string;
  delisted_utc?: string;
  active?: boolean;
}

/** Page 1: A (figi, short life), B (ticker-only), C (ETF into 2026), D (delisted before the window), E (warrant), F (listed after). Page 2: G. */
export const FAKE_TICKERS: FakeTicker[][] = [
  [
    { ticker: "SYNDLA", type: "CS", share_class_figi: "SYNFIGI000A", list_date: "2024-12-02", delisted_utc: "2025-01-10T05:00:00Z" },
    { ticker: "SYNDLB", type: "CS", delisted_utc: "2025-03-07T05:00:00Z" },
    { ticker: "SYNDLC", type: "ETF", composite_figi: "SYNCFIGI00C", list_date: "2025-11-20", delisted_utc: "2026-01-15T05:00:00Z" },
    { ticker: "SYNDLD", type: "CS", share_class_figi: "SYNFIGI000D", list_date: "2010-01-04", delisted_utc: "2024-06-03T05:00:00Z" },
    { ticker: "SYNDLE", type: "WARRANT", list_date: "2024-12-02", delisted_utc: "2025-02-03T05:00:00Z" },
    { ticker: "SYNDLF", type: "CS", share_class_figi: "SYNFIGI000F", list_date: "2026-02-02", delisted_utc: "2026-05-01T04:00:00Z" },
  ],
  [{ ticker: "SYNDLG", type: "CS", share_class_figi: "SYNFIGI000G", list_date: "2025-05-01", delisted_utc: "2025-05-30T04:00:00Z" }],
];

const tickerFor = (sym: string): FakeTicker | undefined => FAKE_TICKERS.flat().find((t) => t.ticker === sym);

export interface FakeMassive {
  fetchImpl: typeof fetch;
  requests: Array<{ path: string; search: string; at: number }>;
  /** Make the n-th request (1-based) fail with this status (once). */
  failAt: Map<number, number>;
  /** Symbols whose daily request always answers this status. */
  dailyStatus: Map<string, number>;
}

export function fakeMassive(clock: () => number = () => 0): FakeMassive {
  const fm: FakeMassive = { requests: [], failAt: new Map(), dailyStatus: new Map(), fetchImpl: undefined as never };
  fm.fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.searchParams.get("apiKey") !== "fixture-key-not-real") return new Response("{}", { status: 401 });
    url.searchParams.delete("apiKey");
    fm.requests.push({ path: url.pathname, search: url.search, at: clock() });
    const forced = fm.failAt.get(fm.requests.length);
    if (forced) {
      fm.failAt.delete(fm.requests.length);
      return new Response('{"status":"ERROR"}', { status: forced });
    }
    const json = (o: unknown) => new Response(enc.encode(JSON.stringify(o)), { status: 200 });
    if (url.pathname === "/v3/reference/tickers") {
      const page = url.searchParams.get("cursor") === "SYNCURSOR2" ? 1 : 0;
      const results = FAKE_TICKERS[page]!.map((t) => ({ ...t, market: "stocks", locale: "us", primary_exchange: "XNAS", active: false, currency_name: "usd", last_updated_utc: "2026-01-01T00:00:00Z" }));
      return json({ results, status: "OK", request_id: `SYNREQ-T${page}`, count: results.length, ...(page === 0 ? { next_url: `${FAKE_BASE}/v3/reference/tickers?cursor=SYNCURSOR2` } : {}) });
    }
    const daily = /^\/v2\/aggs\/ticker\/([^/]+)\/range\/1\/day\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/u.exec(url.pathname);
    if (daily) {
      const sym = decodeURIComponent(daily[1]!);
      const st = fm.dailyStatus.get(sym);
      if (st) return new Response('{"status":"ERROR"}', { status: st });
      const t = tickerFor(sym);
      const lo = t?.list_date && t.list_date > daily[2]! ? t.list_date : daily[2]!;
      const results = days(lo, daily[3]!).map((d, i) => ({ v: 123456789012 + i, vw: 10.12345 + i / 1000, o: 10, c: 10.5, h: 11, l: 9.5, t: Date.parse(`${d}T05:00:00Z`), n: 4321 + i }));
      return json({ ticker: sym, queryCount: results.length, resultsCount: results.length, adjusted: false, results, status: "OK", request_id: `SYNREQ-D-${sym}`, count: results.length });
    }
    const ten = /^\/v2\/aggs\/ticker\/([^/]+)\/range\/10\/minute\/(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/u.exec(url.pathname);
    if (ten) {
      const sym = decodeURIComponent(ten[1]!);
      const results: unknown[] = [];
      for (const d of days(ten[2]!, ten[3]!)) {
        const open = Date.parse(`${d}T14:30:00Z`);
        // one pre-market (extended hours) bar + three regular bars
        for (const off of [-90, 0, 10, 20]) results.push({ v: 1000 + off + 100, vw: 10.01, o: 10, c: 10.02, h: 10.05, l: 9.99, t: open + off * 60_000, n: 7 });
      }
      return json({ ticker: sym, adjusted: false, results, status: "OK", request_id: `SYNREQ-M-${sym}`, count: results.length });
    }
    if (url.pathname === "/stocks/v1/splits" || url.pathname === "/stocks/v1/dividends") {
      const sym = url.searchParams.get("ticker") ?? "";
      const results = url.pathname.endsWith("splits") && sym === "SYNDLB" ? [{ ticker: sym, execution_date: "2025-01-15", split_from: 10, split_to: 1, adjustment_type: "reverse_split", id: "SYNSPLIT1" }] : [];
      return json({ results, status: "OK", request_id: `SYNREQ-A-${sym}` });
    }
    return new Response('{"status":"NOT_FOUND"}', { status: 404 });
  }) as typeof fetch;
  return fm;
}

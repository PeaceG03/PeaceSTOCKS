/**
 * Massive client for the delisted survivorship pull: ONLY the allowed endpoints, one shared 12.5 s pacer, exact reply bytes.
 *
 * Allowed (anything else is refused BEFORE a request is made, including a provider-supplied next_url):
 *   GET /v3/reference/tickers                         first page: market=stocks, locale=us, active=false (+ order/sort/limit);
 *                                                      later pages: Massive's next_url cursor only
 *   GET /v2/aggs/ticker/{T}/range/1/day/{a}/{b}       daily bars (adjusted=false)
 *   GET /v2/aggs/ticker/{T}/range/10/minute/{a}/{b}   10-minute bars (adjusted=false)
 *   GET /stocks/v1/splits                             splits (ticker=)
 *   GET /stocks/v1/dividends                          dividends (ticker=)
 * Every reply body is kept byte-for-byte (extended hours, vw, n, exact volumes, request_id, delisted_utc ... nothing is dropped);
 * recorded request strings never carry the apiKey; errors carry a class + HTTP status only (no ticker, no URL, no body).
 * A 403 is classified from its body (read here, never kept): `MASSIVE_HTTP_403:CREDENTIAL_REJECTED` (fatal, like 401),
 * `MASSIVE_HTTP_403:PLAN_WINDOW` (the plan's history window) or `MASSIVE_HTTP_403:NOT_AUTHORIZED` (anything else, e.g. a per-ticker
 * entitlement), followed by `:requestId=<[A-Za-z0-9._-]{1,64} | none>`.
 * The 10-minute range method returns the same `TenMinuteRangeReply` pages as `MassiveMarketProvider.getTenMinuteRangeReplies`
 * (same path, same params, same 8-page cap), so the shared range writer stores them unchanged.
 */
import type { TenMinuteRangeReply } from "../contracts";

export const DELISTED_SPACING_MS = 12_500;
export const DELISTED_PAGE_CAP = 8;
export const DELISTED_CATALOG_PAGE_CAP = 400;
export const DELISTED_TICKER_PAGE_LIMIT = 1000;
const DEFAULT_BASE_URL = "https://api.massive.com";

export const MASSIVE_403_CLASSES = ["CREDENTIAL_REJECTED", "PLAN_WINDOW", "NOT_AUTHORIZED"] as const;
export type Massive403Class = (typeof MASSIVE_403_CLASSES)[number];
const CREDENTIAL_403 = /(?:invalid|unknown|disabled|revoked|expired|missing|bad)[\s_-]*(?:api[\s_-]*)?key|api[\s_-]*key[\s_-]*(?:is[\s_-]*)?(?:invalid|unknown|disabled|revoked|expired|not[\s_-]*(?:valid|found|recogni[sz]ed))|credential|authenticat/iu;
const PLAN_WINDOW_403 = /timeframe|plan|upgrade|entitle|historical|2 years|not_authorized.*timeframe/iu;

/** Pure: classify a Massive 403 body (credential rejection first, then plan window, else per-request authorization). */
export function classifyMassive403(body: string): Massive403Class {
  if (CREDENTIAL_403.test(body)) return "CREDENTIAL_REJECTED";
  if (PLAN_WINDOW_403.test(body)) return "PLAN_WINDOW";
  return "NOT_AUTHORIZED";
}

/** `[A-Za-z0-9._-]{1,64}` or "none": never anything else from a provider reply. */
export function sanitizeRequestId(v: unknown): string {
  return typeof v === "string" && /^[A-Za-z0-9._-]{1,64}$/u.test(v) ? v : "none";
}

/** Request id from the x-request-id / request-id header, else the JSON body's request_id (sanitized). */
export function massiveRequestIdOf(headers: Headers, body: string): string {
  for (const h of ["x-request-id", "request-id"]) {
    const v = headers.get(h);
    if (v !== null) return sanitizeRequestId(v);
  }
  try {
    const j = JSON.parse(body) as { request_id?: unknown };
    return sanitizeRequestId(j && typeof j === "object" ? j.request_id : undefined);
  } catch {
    return "none";
  }
}

/** Parses `MASSIVE_HTTP_403:<CLASS>:requestId=<id>` (undefined for anything else). */
export function massive403Of(e: unknown): { cls: Massive403Class; requestId: string } | undefined {
  const m = /^MASSIVE_HTTP_403:(CREDENTIAL_REJECTED|PLAN_WINDOW|NOT_AUTHORIZED):requestId=([A-Za-z0-9._-]{1,64})$/u.exec(String((e as Error)?.message ?? e));
  return m ? { cls: m[1] as Massive403Class, requestId: m[2]! } : undefined;
}

/** The request string a page is recorded under: path + query, apiKey never included (same canonicalisation as `getPage`). */
export function delistedRequestString(pathOrUrl: string, params: Record<string, string> | undefined, baseUrl: URL = new URL(DEFAULT_BASE_URL)): string {
  const url = new URL(pathOrUrl, baseUrl);
  if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  url.searchParams.delete("apiKey");
  return `${url.pathname}${url.search}`;
}

export type DelistedEndpoint = "tickers-inactive" | "daily-aggs" | "tenmin-aggs" | "splits" | "dividends";

const DATE_OR_MS = "(?:\\d{4}-\\d{2}-\\d{2}|\\d{10,14})";
const TICKER_SEG = "[A-Za-z0-9.%_-]{1,40}";
const DAILY = new RegExp(`^/v2/aggs/ticker/${TICKER_SEG}/range/1/day/${DATE_OR_MS}/${DATE_OR_MS}$`, "u");
const TENMIN = new RegExp(`^/v2/aggs/ticker/${TICKER_SEG}/range/10/minute/${DATE_OR_MS}/${DATE_OR_MS}$`, "u");
const refuse = (why: string): never => {
  throw new Error(`DELISTED_MASSIVE_ENDPOINT_REFUSED:${why}`);
};

/** Classifies a request URL against the allowlist (path + query), or throws DELISTED_MASSIVE_ENDPOINT_REFUSED. */
export function classifyDelistedRequest(url: URL, baseUrl: URL = new URL(DEFAULT_BASE_URL)): DelistedEndpoint {
  if (url.origin !== baseUrl.origin || url.protocol !== "https:") return refuse("origin");
  const all = [...url.searchParams.keys()];
  if (new Set(all).size !== all.length) return refuse("duplicate-query-key");
  const keys = all.filter((k) => k !== "apiKey");
  const only = (allowed: readonly string[]): boolean => keys.every((k) => allowed.includes(k));
  const p = url.pathname;
  if (p === "/v3/reference/tickers") {
    if (keys.length === 1 && keys[0] === "cursor") return "tickers-inactive";
    if (url.searchParams.get("active") !== "false" || url.searchParams.get("market") !== "stocks" || url.searchParams.get("locale") !== "us") return refuse("tickers-params");
    if (!only(["market", "locale", "active", "order", "sort", "limit"])) return refuse("tickers-params");
    return "tickers-inactive";
  }
  const aggs = (kind: "daily-aggs" | "tenmin-aggs"): DelistedEndpoint => {
    if (keys.length === 1 && keys[0] === "cursor") return kind;
    if (url.searchParams.get("adjusted") !== "false" || !only(["adjusted", "sort", "limit"])) return refuse("aggs-params");
    return kind;
  };
  if (DAILY.test(p)) return aggs("daily-aggs");
  if (TENMIN.test(p)) return aggs("tenmin-aggs");
  if (p === "/stocks/v1/splits" || p === "/stocks/v1/dividends") {
    const kind = p.endsWith("splits") ? "splits" : "dividends";
    if (keys.length === 1 && keys[0] === "cursor") return kind;
    if (!url.searchParams.get("ticker") || !only(["ticker", "limit", "order", "sort"])) return refuse("actions-params");
    return kind;
  }
  return refuse("path");
}

/** Massive's next_url -> allowlisted path + query without apiKey (undefined when absent or a self-loop). */
export function sanitizeNextUrl(candidate: unknown, current: string, baseUrl: URL = new URL(DEFAULT_BASE_URL)): string | undefined {
  if (typeof candidate !== "string" || !candidate) return undefined;
  const next = new URL(candidate, baseUrl);
  if (next.origin !== baseUrl.origin || next.protocol !== "https:") throw new Error("MASSIVE_UNTRUSTED_NEXT_URL");
  next.searchParams.delete("apiKey");
  classifyDelistedRequest(next, baseUrl);
  const s = `${next.pathname}${next.search}`;
  return s === current ? undefined : s;
}

/** next_url of a stored reply body (resume): the same sanitizer as a live reply. */
export function nextFromStoredBody(body: Uint8Array, current: string, baseUrl?: URL): string | undefined {
  const record = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
  return sanitizeNextUrl(record?.next_url, current, baseUrl);
}

export interface DelistedReply {
  body: Uint8Array;
  /** Path + query, no apiKey. */
  request: string;
  fetchedAt: string;
  /** Massive's next_url as path + query (no apiKey), already allowlisted; undefined on the last page. */
  nextUrl?: string;
  endpoint: DelistedEndpoint;
}

export interface DelistedMassiveOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  minRequestIntervalMs?: number;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => string;
  retryBackoffMs?: number;
  /** Called right before every HTTP request (the pull uses it for the pause / budget check). */
  beforeRequest?: () => Promise<void>;
}

export class DelistedMassiveClient {
  private readonly apiKey: string;
  readonly baseUrl: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly spacing: number;
  private readonly clock: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => string;
  private readonly backoffMs: number;
  private lastAt = Number.NEGATIVE_INFINITY;
  beforeRequest: (() => Promise<void>) | undefined;
  /** HTTP requests sent (each retry counts). */
  requests = 0;

  constructor(o: DelistedMassiveOptions = {}) {
    this.apiKey = o.apiKey ?? process.env.MASSIVE_API_KEY ?? "";
    this.baseUrl = new URL(o.baseUrl ?? DEFAULT_BASE_URL);
    if (this.baseUrl.protocol !== "https:") throw new Error("MASSIVE_HTTPS_REQUIRED");
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.spacing = o.minRequestIntervalMs ?? DELISTED_SPACING_MS;
    if (!(this.spacing >= 0)) throw new Error("MASSIVE_INVALID_RATE_LIMIT");
    this.clock = o.clock ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.now = o.now ?? (() => new Date().toISOString());
    this.backoffMs = o.retryBackoffMs ?? 2_000;
    this.beforeRequest = o.beforeRequest;
  }

  private build(pathOrUrl: string, params?: Record<string, string>): URL {
    const url = new URL(pathOrUrl, this.baseUrl);
    if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.delete("apiKey");
    return url;
  }

  /** One allowlisted GET with pacing + bounded retries (429 / 5xx / network). */
  async getPage(pathOrUrl: string, params?: Record<string, string>): Promise<DelistedReply> {
    if (!this.apiKey) throw new Error("MASSIVE_API_KEY_REQUIRED");
    const clean = this.build(pathOrUrl, params);
    const endpoint = classifyDelistedRequest(clean, this.baseUrl);
    const request = `${clean.pathname}${clean.search}`;
    for (let attempt = 1; ; attempt += 1) {
      if (this.beforeRequest) await this.beforeRequest();
      const wait = this.lastAt + this.spacing - this.clock();
      if (wait > 0) await this.sleep(wait);
      this.lastAt = this.clock();
      const url = new URL(clean);
      url.searchParams.set("apiKey", this.apiKey);
      this.requests += 1;
      let res: Response;
      try {
        res = await this.fetchImpl(url, { headers: { accept: "application/json" }, redirect: "error" });
      } catch {
        if (attempt < 3) {
          await this.sleep(this.backoffMs * attempt);
          continue;
        }
        throw new Error("MASSIVE_NETWORK");
      }
      if (res.ok) {
        const body = new Uint8Array(await res.arrayBuffer());
        let record: Record<string, unknown>;
        try {
          record = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
        } catch {
          throw new Error("MASSIVE_INVALID_RESPONSE");
        }
        if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error("MASSIVE_INVALID_RESPONSE");
        const nextUrl = this.sanitizeNext(record.next_url, request);
        return { body, request, fetchedAt: this.now(), endpoint, ...(nextUrl ? { nextUrl } : {}) };
      }
      const errBody = (await res.text().catch(() => "")).slice(0, 8192);
      if (res.status === 403) throw new Error(`MASSIVE_HTTP_403:${classifyMassive403(errBody)}:requestId=${massiveRequestIdOf(res.headers, errBody)}`);
      if ((res.status === 429 || res.status >= 500) && attempt < 3) {
        await this.sleep(this.backoffMs * attempt);
        continue;
      }
      if (res.status === 401) throw new Error("MASSIVE_CREDENTIAL_REJECTED");
      throw new Error(`MASSIVE_HTTP_${res.status}`);
    }
  }

  private sanitizeNext(candidate: unknown, current: string): string | undefined {
    return sanitizeNextUrl(candidate, current, this.baseUrl);
  }

  /** First page of the inactive (delisted) ticker list. */
  static tickersFirst(): { path: string; params: Record<string, string> } {
    return { path: "/v3/reference/tickers", params: { market: "stocks", locale: "us", active: "false", order: "asc", sort: "ticker", limit: String(DELISTED_TICKER_PAGE_LIMIT) } };
  }
  static dailyFirst(symbol: string, from: string, to: string): { path: string; params: Record<string, string> } {
    return { path: `/v2/aggs/ticker/${encodeURIComponent(symbol)}/range/1/day/${from}/${to}`, params: { adjusted: "false", sort: "asc", limit: "50000" } };
  }
  static actionsFirst(kind: "splits" | "dividends", symbol: string): { path: string; params: Record<string, string> } {
    return { path: `/stocks/v1/${kind}`, params: { ticker: symbol, limit: "5000", order: "asc" } };
  }

  /** Same pages as MassiveMarketProvider.getTenMinuteRangeReplies (same path / params / cap), through this pacer + allowlist. */
  async getTenMinuteRangeReplies(security: { securityId: string; symbol: string }, from: string, to: string): Promise<TenMinuteRangeReply[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(from) || !/^\d{4}-\d{2}-\d{2}$/u.test(to)) throw new Error("INVALID_RANGE");
    const pages: TenMinuteRangeReply[] = [];
    let next: string | undefined = `/v2/aggs/ticker/${encodeURIComponent(security.symbol)}/range/10/minute/${from}/${to}`;
    let first = true;
    while (next) {
      if (pages.length >= DELISTED_PAGE_CAP) throw new Error("MASSIVE_RANGE_PAGE_CAP");
      const r = await this.getPage(next, first ? { adjusted: "false", sort: "asc", limit: "50000" } : undefined);
      pages.push({ page: pages.length + 1, request: r.request, fetchedAt: r.fetchedAt, body: r.body, rangeFrom: from, rangeTo: to, securityId: security.securityId, symbol: security.symbol });
      next = r.nextUrl;
      first = false;
    }
    return pages;
  }
}

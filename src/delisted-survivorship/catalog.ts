/**
 * Delisted catalog: listings derived from the exact /v3/reference/tickers?active=false pages (the pages themselves are stored
 * byte-for-byte; this is only the index the pull and the coverage evaluator plan from).
 *
 * securityId follows the existing security master (`securityId("massive-stocks", share_class_figi ?? composite_figi ?? ticker,
 * STOCK|ETF)`), so delisted names join the active master. A LISTING is one (securityId, ticker, delisted_utc) row: a reused ticker
 * of an old company and a later one stay separate listings. Massive's ticker list gives no delisting reason; it is recorded as
 * NOT_PROVIDED (the raw record, every field, stays in the stored page).
 */
import { securityId as makeSecurityId, sha256 } from "../identity";

export const DELISTED_REASON_NOT_PROVIDED = "NOT_PROVIDED_BY_TICKER_LIST" as const;

export interface DelistedListing {
  listingId: string;
  securityId: string;
  providerSecurityId: string;
  identity: "SHARE_CLASS_FIGI" | "COMPOSITE_FIGI" | "TICKER_ONLY";
  symbol: string;
  assetType: "STOCK" | "ETF";
  exchange: string;
  listDate?: string;
  /** YYYY-MM-DD (UTC date of delisted_utc). */
  delistedAt: string;
  /** Exact delisted_utc string from Massive. */
  delistedUtc: string;
  delistingReason: string;
  page: number;
  index: number;
}

export interface CatalogPageParse {
  listings: DelistedListing[];
  results: number;
  skipped: { active: number; notUsStocks: number; type: number; noDelistedDate: number };
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const isDate = (v: string | undefined): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/u.test(v);

export function listingIdOf(securityId: string, symbol: string, delistedUtc: string): string {
  return `lst_${sha256(`${securityId}\u0000${symbol}\u0000${delistedUtc}`).slice(0, 24)}`;
}

/** Pure parse of one stored ticker page (CS / ETF, US stocks, inactive with a delisting date). */
export function parseCatalogPage(body: Uint8Array, page: number): CatalogPageParse {
  const reply = JSON.parse(new TextDecoder().decode(body)) as { results?: unknown };
  const results = Array.isArray(reply.results) ? reply.results : [];
  const out: CatalogPageParse = { listings: [], results: results.length, skipped: { active: 0, notUsStocks: 0, type: 0, noDelistedDate: 0 } };
  results.forEach((raw, index) => {
    const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    if (r.active !== false) return void (out.skipped.active += 1);
    const market = text(r.market)?.toLowerCase();
    const locale = text(r.locale)?.toLowerCase();
    if ((market && market !== "stocks") || (locale && locale !== "us")) return void (out.skipped.notUsStocks += 1);
    const type = text(r.type)?.toUpperCase();
    if (type !== "CS" && type !== "ETF") return void (out.skipped.type += 1);
    const symbol = text(r.ticker);
    const delistedUtc = text(r.delisted_utc);
    const delistedAt = delistedUtc?.slice(0, 10);
    if (!symbol || !delistedUtc || !isDate(delistedAt)) return void (out.skipped.noDelistedDate += 1);
    const scf = text(r.share_class_figi);
    const cf = text(r.composite_figi);
    const providerSecurityId = scf ?? cf ?? symbol;
    const assetType = type === "ETF" ? "ETF" : "STOCK";
    const securityId = makeSecurityId("massive-stocks", providerSecurityId, assetType);
    const listDate = text(r.list_date);
    out.listings.push({
      listingId: listingIdOf(securityId, symbol, delistedUtc),
      securityId,
      providerSecurityId,
      identity: scf ? "SHARE_CLASS_FIGI" : cf ? "COMPOSITE_FIGI" : "TICKER_ONLY",
      symbol,
      assetType,
      exchange: text(r.primary_exchange) ?? "UNKNOWN",
      ...(isDate(listDate) ? { listDate } : {}),
      delistedAt,
      delistedUtc,
      delistingReason: text(r.delisting_reason) ?? DELISTED_REASON_NOT_PROVIDED,
      page,
      index,
    });
  });
  return out;
}

/** Deterministic, de-duplicated listing set (exact duplicate listingIds across pages collapse to the first). */
export function mergeCatalogListings(pages: readonly CatalogPageParse[]): DelistedListing[] {
  const seen = new Map<string, DelistedListing>();
  for (const p of pages) for (const l of p.listings) if (!seen.has(l.listingId)) seen.set(l.listingId, l);
  return [...seen.values()].sort((a, b) => (a.listingId < b.listingId ? -1 : a.listingId > b.listingId ? 1 : 0));
}

/** Listings that were listed at some point inside [from, to] (delisted on/after `from`, listed on/before `to`). */
export function listingsInWindow(listings: readonly DelistedListing[], from: string, to: string): DelistedListing[] {
  return listings.filter((l) => l.delistedAt >= from && (l.listDate ?? "0000-00-00") <= to);
}

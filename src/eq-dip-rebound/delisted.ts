/** Delisted-survivorship catalog reader (read-only) and the fail-closed survivorship audit for eq_dip_rebound_v1. */
import { CATALOG_MANIFEST_SCHEMA, type CatalogManifest } from "../delisted-survivorship/coverage";
import { catalogManifestKey, readDelistedManifest } from "../delisted-survivorship/store";
import { FROZEN_SPEC } from "./spec";

export type DelistedCoverage = "FULL" | "PARTIAL" | "MISSING";

export interface DelistedEntry {
  securityId: string;
  assetType: string;
  exchange: string;
  delistedAt: string;
}
export interface DelistedCatalog {
  present: boolean;
  reason?: string;
  listings: DelistedEntry[];
}

export const MISSING_CATALOG = (reason: string): DelistedCatalog => ({ present: false, reason, listings: [] });

/** Reads the sealed catalog manifest through a read-only store (get only). Any failure is MISSING (fail closed). */
export async function readDelistedCatalog(store: { get(key: string): Promise<Uint8Array | undefined> }): Promise<DelistedCatalog> {
  try {
    const m = await readDelistedManifest<CatalogManifest>(store, catalogManifestKey(), CATALOG_MANIFEST_SCHEMA);
    if (!m) return MISSING_CATALOG("catalog-manifest-absent");
    return { present: true, listings: m.listings.map((l) => ({ securityId: l.securityId, assetType: l.assetType, exchange: l.exchange, delistedAt: l.delistedAt })) };
  } catch (e) {
    return MISSING_CATALOG(`catalog-read-failed:${e instanceof Error ? e.message.slice(0, 60) : "error"}`);
  }
}

export interface SurvivorshipAudit {
  delistedCoverage: DelistedCoverage;
  reason: string;
  catalogPresent: boolean;
  catalogListings: number;
  windowFrom: string | undefined;
  windowTo: string;
  delistedRequired: number;
  delistedWithBars: number;
  delistedCoverageShare: number;
  delistedEverEligible: number;
  everEligibleTotal: number;
  delistedShareOfEverEligible: number;
  masterInactiveEverEligible: number;
  masterInactiveShareOfEverEligible: number;
}

export function survivorshipAudit(input: {
  catalog: DelistedCatalog;
  windowFrom: string | undefined;
  windowTo: string;
  /** Security ids with at least one bar loaded in the dev window. */
  loadedIds: ReadonlySet<string>;
  everEligibleIds: ReadonlySet<string>;
  inactiveIds: ReadonlySet<string>;
}): SurvivorshipAudit {
  const { catalog, windowFrom, windowTo } = input;
  const exchanges = FROZEN_SPEC.universe.exchanges as readonly string[];
  const required = windowFrom ? catalog.listings.filter((l) => l.assetType === "STOCK" && exchanges.includes(l.exchange) && l.delistedAt >= windowFrom && l.delistedAt <= windowTo) : [];
  const requiredIds = new Set(required.map((l) => l.securityId));
  const withBars = [...requiredIds].filter((id) => input.loadedIds.has(id)).length;
  const allDelisted = new Set(catalog.listings.map((l) => l.securityId));
  const delistedEligible = [...input.everEligibleIds].filter((id) => allDelisted.has(id)).length;
  const inactiveEligible = [...input.everEligibleIds].filter((id) => input.inactiveIds.has(id)).length;
  let status: DelistedCoverage;
  let reason: string;
  if (!catalog.present) {
    status = "MISSING";
    reason = catalog.reason ?? "catalog-missing";
  } else if (catalog.listings.length === 0) {
    status = "MISSING";
    reason = "catalog-empty";
  } else if (requiredIds.size === 0 || withBars === 0) {
    status = "MISSING";
    reason = requiredIds.size === 0 ? "no-required-delisted-listings-in-window" : "no-delisted-bars-loaded";
  } else if (withBars === requiredIds.size) {
    status = "FULL";
    reason = "every required delisted listing has bars";
  } else {
    status = "PARTIAL";
    reason = "some required delisted listings have no bars";
  }
  const total = input.everEligibleIds.size;
  return {
    delistedCoverage: status,
    reason,
    catalogPresent: catalog.present,
    catalogListings: catalog.listings.length,
    windowFrom,
    windowTo,
    delistedRequired: requiredIds.size,
    delistedWithBars: withBars,
    delistedCoverageShare: requiredIds.size ? withBars / requiredIds.size : 0,
    delistedEverEligible: delistedEligible,
    everEligibleTotal: total,
    delistedShareOfEverEligible: total ? delistedEligible / total : 0,
    masterInactiveEverEligible: inactiveEligible,
    masterInactiveShareOfEverEligible: total ? inactiveEligible / total : 0,
  };
}

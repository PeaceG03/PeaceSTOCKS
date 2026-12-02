/**
 * Honest `delistedCoverage` evaluator for a date window [from, to] over the `delisted-survivorship/` manifest state.
 *
 *   MISSING          no sealed delisted catalog, or 0% of the window's required units covered
 *   PARTIAL          anything in between: a listing without sealed daily bars / corporate actions, a required 10-minute range that is
 *                    absent / unsealed / has gaps > 0, or a listing that traded inside a range but is absent from its sealed manifest
 *   VERIFIED_WINDOW  100%: sealed catalog, every required listing's daily bars (covering its in-window span) and corporate actions
 *                    sealed, and every required 10-minute range sealed with gaps === 0 and containing every listing that traded in it
 *                    (a range in which no required listing traded needs no manifest: vacuously covered)
 *
 * Every report stamps `proven: false` and `survivorshipDisclosure: true`: survivorship coverage alone never makes a strategy PROVEN.
 * Reports are aggregate-only (counts and reason codes; no tickers, no security ids, no listing ids, no prices).
 */
import type { ReplyDustStore } from "../intraday-reply-dust";
import { readTenMinRangeManifest } from "../tenmin-range-reply-dust";
import { listingsInWindow, type DelistedListing } from "./catalog";
import { actionsManifestKey, catalogManifestKey, dailyManifestKey, delistedTenMinStore, readDelistedManifest, type DelistedPageRef } from "./store";

export const DELISTED_COVERAGE_STATUSES = ["MISSING", "PARTIAL", "VERIFIED_WINDOW"] as const;
export type DelistedCoverageStatus = (typeof DELISTED_COVERAGE_STATUSES)[number];
export const DELISTED_COVERAGE_REPORT_SCHEMA = "delisted-coverage-report-v1" as const;
export const CATALOG_MANIFEST_SCHEMA = "delisted-survivorship-catalog-manifest-v1" as const;
export const DAILY_MANIFEST_SCHEMA = "delisted-survivorship-daily-manifest-v1" as const;
export const ACTIONS_MANIFEST_SCHEMA = "delisted-survivorship-actions-manifest-v1" as const;

export interface CatalogManifest {
  schemaVersion: typeof CATALOG_MANIFEST_SCHEMA;
  provider: "massive-stocks";
  pages: DelistedPageRef[];
  results: number;
  skipped: { active: number; notUsStocks: number; type: number; noDelistedDate: number };
  listings: DelistedListing[];
  sealedAt: string;
  checksum: string;
}

export interface DailyManifest {
  schemaVersion: typeof DAILY_MANIFEST_SCHEMA;
  listingId: string;
  securityId: string;
  symbol: string;
  fetchFrom: string;
  fetchTo: string;
  pages: DelistedPageRef[];
  barCount: number;
  /** ET session dates of the stored daily bars (sorted). */
  sessionDates: string[];
  gaps: number;
  sealedAt: string;
  checksum: string;
}

export interface ActionsManifest {
  schemaVersion: typeof ACTIONS_MANIFEST_SCHEMA;
  listingId: string;
  securityId: string;
  symbol: string;
  splits: { pages: DelistedPageRef[]; count: number };
  dividends: { pages: DelistedPageRef[]; count: number };
  gaps: number;
  sealedAt: string;
  checksum: string;
}

export interface DelistedCoverageState {
  catalog?: { sealed: boolean; listings: readonly DelistedListing[] };
  daily: ReadonlyMap<string, { sealed: boolean; gaps: number; fetchFrom: string; fetchTo: string; sessionDates: readonly string[] }>;
  actions: ReadonlyMap<string, { sealed: boolean; gaps: number }>;
  tenmin: ReadonlyArray<{ calendarFrom: string; calendarTo: string; sealed: boolean; gaps: number; securityIds: ReadonlySet<string> }>;
}

export interface DelistedCoverageReport {
  schemaVersion: typeof DELISTED_COVERAGE_REPORT_SCHEMA;
  window: { from: string; to: string };
  status: DelistedCoverageStatus;
  delistedCoverage: DelistedCoverageStatus;
  proven: false;
  survivorshipDisclosure: true;
  coverageRatio: number;
  counts: {
    catalogListings: number;
    requiredListings: number;
    dailySealed: number;
    dailyGaps: number;
    actionsSealed: number;
    actionsGaps: number;
    tenminRangesRequired: number;
    tenminRangesSealed: number;
    tenminGaps: number;
    tenminMembershipsRequired: number;
    tenminMembershipsPresent: number;
  };
  reasons: string[];
}

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(v);
const max = (a: string, b: string): string => (a > b ? a : b);
const min = (a: string, b: string): string => (a < b ? a : b);

/** Pure evaluator. `tenMinRanges` are the calendar ranges the window needs (the evaluator only counts those overlapping it). */
export function evaluateDelistedCoverage(window: { from: string; to: string }, state: DelistedCoverageState, tenMinRanges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): DelistedCoverageReport {
  if (!isDate(window.from) || !isDate(window.to) || window.from > window.to) throw new Error("DELISTED_COVERAGE:window");
  const counts: DelistedCoverageReport["counts"] = {
    catalogListings: state.catalog?.listings.length ?? 0,
    requiredListings: 0,
    dailySealed: 0,
    dailyGaps: 0,
    actionsSealed: 0,
    actionsGaps: 0,
    tenminRangesRequired: 0,
    tenminRangesSealed: 0,
    tenminGaps: 0,
    tenminMembershipsRequired: 0,
    tenminMembershipsPresent: 0,
  };
  const reasons = new Set<string>();
  const report = (status: DelistedCoverageStatus, ratio: number): DelistedCoverageReport => ({
    schemaVersion: DELISTED_COVERAGE_REPORT_SCHEMA,
    window: { from: window.from, to: window.to },
    status,
    delistedCoverage: status,
    proven: false,
    survivorshipDisclosure: true,
    coverageRatio: ratio,
    counts,
    reasons: [...reasons].sort(),
  });
  if (!state.catalog) {
    reasons.add("catalog-missing");
    return report("MISSING", 0);
  }
  if (!state.catalog.sealed) {
    reasons.add("catalog-unsealed");
    return report("MISSING", 0);
  }
  const required = listingsInWindow(state.catalog.listings, window.from, window.to);
  counts.requiredListings = required.length;
  let total = 1; // the sealed catalog itself
  let covered = 1;
  for (const l of required) {
    const need = { from: max(window.from, l.listDate ?? window.from), to: min(window.to, l.delistedAt) };
    total += 2;
    const d = state.daily.get(l.listingId);
    if (d?.sealed) counts.dailySealed += 1;
    if (d) counts.dailyGaps += d.gaps;
    if (!d) reasons.add("daily-missing");
    else if (!d.sealed) reasons.add("daily-unsealed");
    else if (d.gaps !== 0) reasons.add("daily-gaps");
    else if (!(d.fetchFrom <= need.from && d.fetchTo >= need.to)) reasons.add("daily-span-short");
    else covered += 1;
    const a = state.actions.get(l.listingId);
    if (a?.sealed) counts.actionsSealed += 1;
    if (a) counts.actionsGaps += a.gaps;
    if (!a) reasons.add("actions-missing");
    else if (!a.sealed) reasons.add("actions-unsealed");
    else if (a.gaps !== 0) reasons.add("actions-gaps");
    else covered += 1;
  }
  // a range can be vacuous only when every required listing's daily sessions are known (sealed, gap-free)
  const allDailyKnown = required.every((l) => {
    const d = state.daily.get(l.listingId);
    return !!d && d.sealed && d.gaps === 0;
  });
  const ranges = tenMinRanges.filter((r) => r.calendarFrom <= window.to && r.calendarTo >= window.from);
  counts.tenminRangesRequired = ranges.length;
  for (const r of ranges) {
    total += 1;
    const lo = max(r.calendarFrom, window.from);
    const hi = min(r.calendarTo, window.to);
    const m = state.tenmin.find((t) => t.calendarFrom === r.calendarFrom && t.calendarTo === r.calendarTo);
    const traded = required.filter((l) => (state.daily.get(l.listingId)?.sessionDates ?? []).some((s) => s >= lo && s <= hi));
    counts.tenminMembershipsRequired += traded.length;
    total += traded.length;
    if (!m) {
      // no required listing traded inside this range: nothing to fetch, vacuously covered (the pull writes no manifest for it)
      if (traded.length === 0 && allDailyKnown) covered += 1;
      else reasons.add("tenmin-range-missing");
      continue;
    }
    if (m.sealed) counts.tenminRangesSealed += 1;
    counts.tenminGaps += m.gaps;
    if (!m.sealed) reasons.add("tenmin-range-unsealed");
    else if (m.gaps !== 0) reasons.add("tenmin-gaps");
    else covered += 1;
    for (const l of traded) {
      if (m.sealed && m.securityIds.has(l.securityId)) {
        counts.tenminMembershipsPresent += 1;
        covered += 1;
      } else reasons.add("tenmin-membership-missing");
    }
  }
  const ratio = total === 0 ? 0 : covered / total;
  if (covered === total && reasons.size === 0) return report("VERIFIED_WINDOW", 1);
  // only the catalog itself covered -> nothing of the window is covered
  if (covered <= 1 && total > 1) return report("MISSING", ratio);
  return report("PARTIAL", ratio);
}

/** Reads the coverage state from R2 (GET / LIST only; verifies every manifest checksum). */
export async function loadDelistedCoverageState(reader: ReplyDustStore, window: { from: string; to: string }, tenMinRanges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): Promise<DelistedCoverageState> {
  const catalog = await readDelistedManifest<CatalogManifest>(reader, catalogManifestKey(), CATALOG_MANIFEST_SCHEMA);
  const daily = new Map<string, { sealed: boolean; gaps: number; fetchFrom: string; fetchTo: string; sessionDates: readonly string[] }>();
  const actions = new Map<string, { sealed: boolean; gaps: number }>();
  const tenmin: Array<{ calendarFrom: string; calendarTo: string; sealed: boolean; gaps: number; securityIds: ReadonlySet<string> }> = [];
  if (!catalog) return { daily, actions, tenmin };
  for (const l of listingsInWindow(catalog.listings, window.from, window.to)) {
    const d = await readDelistedManifest<DailyManifest>(reader, dailyManifestKey(l.listingId), DAILY_MANIFEST_SCHEMA);
    if (d) daily.set(l.listingId, { sealed: true, gaps: d.gaps, fetchFrom: d.fetchFrom, fetchTo: d.fetchTo, sessionDates: d.sessionDates });
    const a = await readDelistedManifest<ActionsManifest>(reader, actionsManifestKey(l.listingId), ACTIONS_MANIFEST_SCHEMA);
    if (a) actions.set(l.listingId, { sealed: true, gaps: a.gaps });
  }
  const store = delistedTenMinStore(reader, tenMinRanges);
  for (const r of tenMinRanges) {
    const m = await readTenMinRangeManifest(store, r.calendarFrom, r.calendarTo, { allowEmpty: true });
    if (m) tenmin.push({ calendarFrom: r.calendarFrom, calendarTo: r.calendarTo, sealed: true, gaps: m.gaps.length, securityIds: new Set(m.securities.map((s) => s.securityId)) });
  }
  return { catalog: { sealed: true, listings: catalog.listings }, daily, actions, tenmin };
}

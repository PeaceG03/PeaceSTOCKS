/**
 * Honest `delistedCoverage` evaluator for a date window [from, to] over the `delisted-survivorship/` manifest state.
 *
 *   MISSING          no sealed delisted catalog, or 0% of the window's required units covered
 *   PARTIAL          (also) a sealed catalog with 0 listings or 0 required listings ("catalog-empty": never VERIFIED_WINDOW), a daily
 *                    manifest with 0 bars / 0 sessions ("daily-empty" / "daily-no-sessions"), and any integrity defect: a manifest whose
 *                    listingId / securityId does not match its R2 key, or (async verification pass, run before VERIFIED_WINDOW is
 *                    granted) a referenced page that is missing or whose sha256 / key / bar count does not match its record
 *   PARTIAL          anything in between: a listing without sealed daily bars / corporate actions, a required 10-minute range that is
 *                    absent / unsealed / has gaps > 0, or a listing that traded inside a range but is absent from its sealed manifest
 *   VERIFIED_WINDOW  100%: sealed catalog, every required listing's daily bars (covering its in-window span) and corporate actions
 *                    sealed, and every required 10-minute range sealed with gaps === 0 and containing every listing that traded in it
 *                    (a range in which no required listing traded needs no manifest: vacuously covered)
 *
 * Plan window (Massive Basic keeps a rolling ~2-year history): a required listing whose whole daily span ends before the plan floor
 * is PARTIAL `daily-outside-plan-window` (never fetched, never covered); a daily manifest whose start was clamped to the plan floor
 * (`clampedFromPlanFloor`) is PARTIAL `daily-plan-window-clamped` whenever the clamp cut into the evaluated span or its daily lookback.
 *
 * Every report stamps `proven: false` and `survivorshipDisclosure: true`: survivorship coverage alone never makes a strategy PROVEN.
 * Reports are aggregate-only (counts and reason codes; no tickers, no security ids, no listing ids, no prices).
 */
import type { ReplyDustStore } from "../intraday-reply-dust";
import { sha256 as sha256Hex } from "../identity";
import { decodeReplyDust } from "../reply-dust";
import { easternSessionDate, readTenMinRangeManifest, tenMinRangePrefix } from "../tenmin-range-reply-dust";
import { DAILY_LOOKBACK_DAYS } from "../autoresearch-intraday/data";
import { listingIdOf, listingsInWindow, type DelistedListing } from "./catalog";
import { DELISTED_PREFIX, actionPageKey, actionsManifestKey, catalogManifestKey, catalogPageKey, dailyManifestKey, dailyPageKey, delistedTenMinStore, readDelistedManifest, readDelistedPage, type DelistedPageRef } from "./store";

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
  /** Set when fetchFrom was raised to the Massive plan floor (the ideal start was before it). */
  clampedFromPlanFloor?: true;
  /** The start actually requested (= fetchFrom) and the ideal start before the clamp. */
  requestedFrom?: string;
  idealFrom?: string;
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
  daily: ReadonlyMap<string, DailyState>;
  actions: ReadonlyMap<string, { sealed: boolean; gaps: number }>;
  tenmin: ReadonlyArray<{ calendarFrom: string; calendarTo: string; sealed: boolean; gaps: number; securityIds: ReadonlySet<string> }>;
  /** Integrity defects found while loading / verifying (reason codes). Any entry blocks VERIFIED_WINDOW and forces PARTIAL. */
  integrity?: readonly string[];
  /** Massive plan floor the state was pulled under: a required listing without a daily manifest whose span ends before it is
   *  `daily-outside-plan-window` instead of `daily-missing`. */
  planFloor?: string;
}

export interface DailyState {
  sealed: boolean;
  gaps: number;
  fetchFrom: string;
  fetchTo: string;
  sessionDates: readonly string[];
  /** Bars stored in the sealed daily pages (a 0-bar manifest can never verify a window). */
  barCount: number;
  clampedFromPlanFloor?: boolean;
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
    dailyOutsidePlanWindow: number;
    dailyPlanWindowClamped: number;
  };
  reasons: string[];
}

const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(v);
const max = (a: string, b: string): string => (a > b ? a : b);
const min = (a: string, b: string): string => (a < b ? a : b);
const shiftDays = (s: string, n: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Existing daily / actions manifest keys from two prefix LISTs (paginated by the client): GET only what exists. */
export async function delistedManifestIndex(reader: Pick<ReplyDustStore, "list">): Promise<{ daily: ReadonlySet<string>; actions: ReadonlySet<string> }> {
  const manifests = (keys: string[]) => new Set(keys.filter((k) => k.endsWith("/manifest.json")));
  return { daily: manifests(await reader.list(`${DELISTED_PREFIX}/daily/`)), actions: manifests(await reader.list(`${DELISTED_PREFIX}/actions/`)) };
}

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
    dailyOutsidePlanWindow: 0,
    dailyPlanWindowClamped: 0,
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
  const integrity = state.integrity ?? [];
  for (const r of integrity) reasons.add(r);
  if (state.catalog.listings.length === 0 || required.length === 0) {
    reasons.add("catalog-empty");
    return report("PARTIAL", 0);
  }
  let total = 1; // the sealed catalog itself
  let covered = 1;
  for (const l of required) {
    const need = { from: max(window.from, l.listDate ?? window.from), to: min(window.to, l.delistedAt) };
    total += 2;
    const d = state.daily.get(l.listingId);
    if (d?.sealed) counts.dailySealed += 1;
    if (d) counts.dailyGaps += d.gaps;
    if (!d) {
      if (state.planFloor !== undefined && need.to < state.planFloor) {
        counts.dailyOutsidePlanWindow += 1;
        reasons.add("daily-outside-plan-window");
      } else reasons.add("daily-missing");
    }
    else if (!d.sealed) reasons.add("daily-unsealed");
    else if (d.gaps !== 0) reasons.add("daily-gaps");
    else if (!(d.barCount > 0)) reasons.add("daily-empty");
    else if (d.sessionDates.length === 0) reasons.add("daily-no-sessions");
    else if (d.clampedFromPlanFloor === true && d.fetchFrom > shiftDays(need.from, -DAILY_LOOKBACK_DAYS)) {
      counts.dailyPlanWindowClamped += 1;
      reasons.add("daily-plan-window-clamped");
    }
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
  // an integrity defect is PARTIAL by definition (the catalog is sealed); only the catalog itself covered -> MISSING
  if (integrity.length) return report("PARTIAL", ratio);
  if (covered <= 1 && total > 1) return report("MISSING", ratio);
  return report("PARTIAL", ratio);
}

/** Reads the coverage state from R2 (GET / LIST only; verifies every manifest checksum and that each manifest matches its key). */
export async function loadDelistedCoverageState(reader: ReplyDustStore, window: { from: string; to: string }, tenMinRanges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>, opts: { planFloor?: string; index?: { daily: ReadonlySet<string>; actions: ReadonlySet<string> } } = {}): Promise<DelistedCoverageState> {
  const catalog = await readDelistedManifest<CatalogManifest>(reader, catalogManifestKey(), CATALOG_MANIFEST_SCHEMA);
  const daily = new Map<string, DailyState>();
  const actions = new Map<string, { sealed: boolean; gaps: number }>();
  const tenmin: Array<{ calendarFrom: string; calendarTo: string; sealed: boolean; gaps: number; securityIds: ReadonlySet<string> }> = [];
  const integrity = new Set<string>();
  const pf = opts.planFloor !== undefined ? { planFloor: opts.planFloor } : {};
  if (!catalog) return { daily, actions, tenmin, ...pf };
  const index = opts.index ?? (await delistedManifestIndex(reader));
  const seen = new Set<string>();
  for (const l of catalog.listings) {
    if (l.listingId !== listingIdOf(l.securityId, l.symbol, l.delistedUtc)) integrity.add("catalog-listing-id-mismatch");
    if (seen.has(l.listingId)) integrity.add("catalog-listing-duplicate");
    seen.add(l.listingId);
  }
  for (const l of listingsInWindow(catalog.listings, window.from, window.to)) {
    const dk = dailyManifestKey(l.listingId);
    const d = index.daily.has(dk) ? await readDelistedManifest<DailyManifest>(reader, dk, DAILY_MANIFEST_SCHEMA) : undefined;
    if (d && d.listingId !== l.listingId) integrity.add("daily-listing-id-mismatch");
    else if (d && d.securityId !== l.securityId) integrity.add("daily-security-id-mismatch");
    else if (d) daily.set(l.listingId, { sealed: true, gaps: d.gaps, fetchFrom: d.fetchFrom, fetchTo: d.fetchTo, sessionDates: d.sessionDates, barCount: d.barCount, ...(d.clampedFromPlanFloor === true ? { clampedFromPlanFloor: true } : {}) });
    const ak = actionsManifestKey(l.listingId);
    if (!index.actions.has(ak)) continue;
    const a = await readDelistedManifest<ActionsManifest>(reader, ak, ACTIONS_MANIFEST_SCHEMA);
    if (a && a.listingId !== l.listingId) integrity.add("actions-listing-id-mismatch");
    else if (a && a.securityId !== l.securityId) integrity.add("actions-security-id-mismatch");
    else if (a) actions.set(l.listingId, { sealed: true, gaps: a.gaps });
  }
  const store = delistedTenMinStore(reader, tenMinRanges);
  for (const r of tenMinRanges) {
    const m = await readTenMinRangeManifest(store, r.calendarFrom, r.calendarTo, { allowEmpty: true });
    if (m) tenmin.push({ calendarFrom: r.calendarFrom, calendarTo: r.calendarTo, sealed: true, gaps: m.gaps.length, securityIds: new Set(m.securities.map((s) => s.securityId)) });
  }
  return { catalog: { sealed: true, listings: catalog.listings }, daily, actions, tenmin, ...pf, ...(integrity.size ? { integrity: [...integrity].sort() } : {}) };
}

const resultsOf = (body: Uint8Array): Array<Record<string, unknown>> => {
  const r = JSON.parse(new TextDecoder().decode(body)) as { results?: unknown };
  return Array.isArray(r.results) ? r.results.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
};

/** Verifies each referenced Reply Dust page: right key, present, decodes, sha256 equals the recorded one. Returns exact reason codes. */
async function checkPages(reader: ReplyDustStore, refs: readonly DelistedPageRef[], kind: string, keyFor: (page: number) => string, bad: Set<string>): Promise<Uint8Array[]> {
  const bodies: Uint8Array[] = [];
  if (refs.length === 0) bad.add(`${kind}-page-missing`);
  for (const [i, ref] of refs.entries()) {
    if (ref.page !== i + 1 || ref.key !== keyFor(i + 1)) {
      bad.add(`${kind}-page-key-mismatch`);
      continue;
    }
    let got: Awaited<ReturnType<typeof readDelistedPage>>;
    try {
      got = await readDelistedPage(reader, ref.key, ref.page);
    } catch {
      bad.add(`${kind}-page-sha-mismatch`);
      continue;
    }
    if (!got) bad.add(`${kind}-page-missing`);
    else if (got.ref.sha256 !== ref.sha256 || got.body.length !== ref.bytes) bad.add(`${kind}-page-sha-mismatch`);
    else bodies.push(got.body);
  }
  return bodies;
}

/**
 * Read-only verification pass (GET / HEAD only): every page referenced by the catalog, each required listing's daily and corporate
 * action manifests and every sealed 10-minute range manifest exists and matches its recorded sha256; recorded bar counts / sessions
 * match the stored daily pages. Returns reason codes (empty = verified).
 */
export async function verifyDelistedPages(reader: ReplyDustStore, window: { from: string; to: string }, tenMinRanges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): Promise<string[]> {
  const bad = new Set<string>();
  const catalog = await readDelistedManifest<CatalogManifest>(reader, catalogManifestKey(), CATALOG_MANIFEST_SCHEMA);
  if (!catalog) return ["catalog-missing"];
  await checkPages(reader, catalog.pages, "catalog", catalogPageKey, bad);
  for (const l of listingsInWindow(catalog.listings, window.from, window.to)) {
    const d = await readDelistedManifest<DailyManifest>(reader, dailyManifestKey(l.listingId), DAILY_MANIFEST_SCHEMA);
    if (d) {
      const bodies = await checkPages(reader, d.pages, "daily", (p) => dailyPageKey(l.listingId, p), bad);
      if (bodies.length === d.pages.length) {
        const dates = new Set<string>();
        let bars = 0;
        for (const b of bodies)
          for (const r of resultsOf(b)) {
            bars += 1;
            if (typeof r.t === "number") dates.add(easternSessionDate(r.t));
          }
        const sessions = [...dates].filter((x) => x >= d.fetchFrom && x <= d.fetchTo).sort();
        if (bars !== d.barCount) bad.add("daily-barcount-mismatch");
        if (sessions.join(",") !== [...d.sessionDates].join(",")) bad.add("daily-sessions-mismatch");
      }
    }
    const a = await readDelistedManifest<ActionsManifest>(reader, actionsManifestKey(l.listingId), ACTIONS_MANIFEST_SCHEMA);
    if (a) {
      for (const kind of ["splits", "dividends"] as const) {
        const bodies = await checkPages(reader, a[kind].pages, "actions", (p) => actionPageKey(l.listingId, kind, p), bad);
        if (bodies.length === a[kind].pages.length && bodies.reduce((n, b) => n + resultsOf(b).length, 0) !== a[kind].count) bad.add("actions-count-mismatch");
      }
    }
  }
  const store = delistedTenMinStore(reader, tenMinRanges);
  for (const r of tenMinRanges) {
    const m = await readTenMinRangeManifest(store, r.calendarFrom, r.calendarTo, { allowEmpty: true });
    if (!m) continue;
    for (const sec of m.securities)
      for (const f of sec.fetches)
        for (const file of f.files) {
          const bytes = await store.get(`${tenMinRangePrefix(m.rangeFrom, m.rangeTo)}/${file.relativePath}`);
          if (!bytes) {
            bad.add("tenmin-page-missing");
            continue;
          }
          try {
            // compact-hydrated entries may omit fileSha256 / replySha256 (""): verify whatever is recorded, and always decode the file
            const reply = decodeReplyDust(bytes);
            if ((file.fileSha256 && sha256Hex(bytes) !== file.fileSha256) || (file.replySha256 && sha256Hex(reply) !== file.replySha256)) bad.add("tenmin-page-sha-mismatch");
          } catch {
            bad.add("tenmin-page-sha-mismatch");
          }
        }
  }
  return [...bad].sort();
}

/** Evaluator + the page verification pass: VERIFIED_WINDOW is only granted after every referenced page verified. */
export async function evaluateDelistedCoverageVerified(reader: ReplyDustStore, window: { from: string; to: string }, state: DelistedCoverageState, tenMinRanges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): Promise<DelistedCoverageReport> {
  const r = evaluateDelistedCoverage(window, state, tenMinRanges);
  if (r.status !== "VERIFIED_WINDOW") return r;
  const bad = await verifyDelistedPages(reader, window, tenMinRanges);
  if (!bad.length) return r;
  return evaluateDelistedCoverage(window, { ...state, integrity: [...(state.integrity ?? []), ...bad] }, tenMinRanges);
}

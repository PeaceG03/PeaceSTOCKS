/** Honest delistedCoverage state machine: MISSING -> PARTIAL (any gap / unsealed / absent unit) -> VERIFIED_WINDOW only at 100%. */
import assert from "node:assert/strict";
import test from "node:test";
import { DELISTED_REASON_NOT_PROVIDED, listingIdOf, mergeCatalogListings, parseCatalogPage, type DelistedListing } from "./catalog";
import { evaluateDelistedCoverage, type DelistedCoverageState } from "./coverage";

const W = { from: "2025-01-01", to: "2025-04-30" };
const RANGES = [
  { calendarFrom: "2025-01-01", calendarTo: "2025-02-28" },
  { calendarFrom: "2025-03-01", calendarTo: "2025-04-30" },
];
const L = (n: number, listDate: string | undefined, delistedAt: string): DelistedListing => ({
  listingId: listingIdOf(`sec_${String(n).repeat(24).slice(0, 24)}`, `SYN${n}`, `${delistedAt}T05:00:00Z`),
  securityId: `sec_${String(n).repeat(24).slice(0, 24)}`,
  providerSecurityId: `F${n}`,
  identity: "SHARE_CLASS_FIGI",
  symbol: `SYN${n}`,
  assetType: "STOCK",
  exchange: "XNAS",
  ...(listDate ? { listDate } : {}),
  delistedAt,
  delistedUtc: `${delistedAt}T05:00:00Z`,
  delistingReason: DELISTED_REASON_NOT_PROVIDED,
  page: 1,
  index: n,
});
const A = L(1, undefined, "2025-02-10"); // trades only in range 1
const B = L(2, "2025-03-03", "2025-06-30"); // trades only in range 2
const OLD = L(3, undefined, "2024-12-20"); // not required (delisted before the window)

type Daily = { sealed: boolean; gaps: number; fetchFrom: string; fetchTo: string; sessionDates: string[]; barCount: number };
type Ten = { calendarFrom: string; calendarTo: string; sealed: boolean; gaps: number; securityIds: Set<string> };
interface Parts {
  daily: Map<string, Daily>;
  actions: Map<string, { sealed: boolean; gaps: number }>;
  tenmin: Ten[];
}
function full(): { state: DelistedCoverageState; m: Parts } {
  const m: Parts = {
    daily: new Map([
      [A.listingId, { sealed: true, gaps: 0, fetchFrom: "2024-11-15", fetchTo: "2025-02-10", sessionDates: ["2024-12-31", "2025-01-02", "2025-02-10"], barCount: 3 }],
      [B.listingId, { sealed: true, gaps: 0, fetchFrom: "2025-03-03", fetchTo: "2025-04-30", sessionDates: ["2025-03-03", "2025-04-30"], barCount: 2 }],
    ]),
    actions: new Map([
      [A.listingId, { sealed: true, gaps: 0 }],
      [B.listingId, { sealed: true, gaps: 0 }],
    ]),
    tenmin: [
      { ...RANGES[0]!, sealed: true, gaps: 0, securityIds: new Set([A.securityId]) },
      { ...RANGES[1]!, sealed: true, gaps: 0, securityIds: new Set([B.securityId]) },
    ],
  };
  return { state: { catalog: { sealed: true, listings: [A, B, OLD] }, ...m }, m };
}

test("MISSING: no catalog, an unsealed catalog, or a sealed catalog with 0% of the window covered", () => {
  const empty = { daily: new Map(), actions: new Map(), tenmin: [] };
  for (const [state, reason] of [
    [empty, "catalog-missing"],
    [{ ...empty, catalog: { sealed: false, listings: [A] } }, "catalog-unsealed"],
  ] as const) {
    const r = evaluateDelistedCoverage(W, state, RANGES);
    assert.equal(r.status, "MISSING");
    assert.equal(r.delistedCoverage, "MISSING");
    assert.deepEqual(r.reasons, [reason]);
    assert.equal(r.proven, false);
    assert.equal(r.survivorshipDisclosure, true);
  }
  const none = evaluateDelistedCoverage(W, { ...empty, catalog: { sealed: true, listings: [A, B] } }, RANGES);
  assert.equal(none.status, "MISSING");
  assert.equal(none.counts.requiredListings, 2);
});

test("VERIFIED_WINDOW only at 100% (sealed, gaps === 0, every membership); always proven: false; aggregate-only", () => {
  const r = evaluateDelistedCoverage(W, full().state, RANGES);
  assert.equal(r.status, "VERIFIED_WINDOW", JSON.stringify(r));
  assert.equal(r.coverageRatio, 1);
  assert.equal(r.proven, false);
  assert.equal(r.survivorshipDisclosure, true);
  assert.equal(r.counts.requiredListings, 2, "the listing delisted before the window is not required");
  assert.equal(r.counts.tenminMembershipsRequired, 2);
  assert.doesNotMatch(JSON.stringify(r), /sec_|lst_|SYN\d/u);
  // no required listing traded in a range -> that range needs no manifest (vacuous), still VERIFIED
  const vac = full();
  const vacState = { ...vac.state, tenmin: vac.m.tenmin.slice(0, 1), catalog: { sealed: true, listings: [A, OLD] } };
  assert.equal(evaluateDelistedCoverage(W, vacState, RANGES).status, "VERIFIED_WINDOW");
});

test("PARTIAL on any single defect", () => {
  const cases: Array<[string, (m: Parts) => void]> = [
    ["daily-missing", (m) => void m.daily.delete(B.listingId)],
    ["daily-unsealed", (m) => void (m.daily.get(B.listingId)!.sealed = false)],
    ["daily-gaps", (m) => void (m.daily.get(A.listingId)!.gaps = 1)],
    ["daily-span-short", (m) => void (m.daily.get(A.listingId)!.fetchTo = "2025-02-07")],
    ["actions-missing", (m) => void m.actions.delete(A.listingId)],
    ["actions-gaps", (m) => void (m.actions.get(A.listingId)!.gaps = 2)],
    ["tenmin-range-missing", (m) => void m.tenmin.splice(1, 1)],
    ["tenmin-range-unsealed", (m) => void (m.tenmin[0]!.sealed = false)],
    ["tenmin-gaps", (m) => void (m.tenmin[1]!.gaps = 1)],
    ["tenmin-membership-missing", (m) => void (m.tenmin[0]!.securityIds = new Set())],
  ];
  for (const [reason, mutate] of cases) {
    const { state, m } = full();
    mutate(m);
    const r = evaluateDelistedCoverage(W, state, RANGES);
    assert.equal(r.status, "PARTIAL", reason);
    assert.ok(r.reasons.includes(reason), `${reason}: ${r.reasons.join(",")}`);
    assert.ok(r.coverageRatio > 0 && r.coverageRatio < 1, reason);
    assert.equal(r.proven, false);
  }
  assert.throws(() => evaluateDelistedCoverage({ from: "2025-05-01", to: "2025-01-01" }, full().state, RANGES), /window/u);
});

test("catalog parse: inactive CS / ETF with a delisting date only; FIGI identity; reused tickers stay separate listings; raw reason kept", () => {
  const page = new TextEncoder().encode(
    JSON.stringify({
      results: [
        { ticker: "SYNX", type: "CS", active: false, market: "stocks", locale: "us", share_class_figi: "F1", delisted_utc: "2025-02-10T05:00:00Z", list_date: "2001-01-02" },
        { ticker: "SYNX", type: "CS", active: false, market: "stocks", locale: "us", delisted_utc: "2023-02-10T05:00:00Z" },
        { ticker: "SYNY", type: "ETF", active: false, market: "stocks", locale: "us", composite_figi: "C2", delisted_utc: "2025-03-10T05:00:00Z", delisting_reason: "merger" },
        { ticker: "SYNW", type: "WARRANT", active: false, market: "stocks", locale: "us", delisted_utc: "2025-03-10T05:00:00Z" },
        { ticker: "SYNA", type: "CS", active: true, market: "stocks", locale: "us" },
        { ticker: "SYNO", type: "CS", active: false, market: "otc", locale: "us", delisted_utc: "2025-03-10T05:00:00Z" },
        { ticker: "SYNN", type: "CS", active: false, market: "stocks", locale: "us" },
      ],
    }),
  );
  const p = parseCatalogPage(page, 1);
  assert.equal(p.results, 7);
  assert.deepEqual(p.skipped, { active: 1, notUsStocks: 1, type: 1, noDelistedDate: 1 });
  assert.deepEqual(p.listings.map((l) => [l.symbol, l.identity, l.assetType, l.delistedAt, l.delistingReason]), [
    ["SYNX", "SHARE_CLASS_FIGI", "STOCK", "2025-02-10", DELISTED_REASON_NOT_PROVIDED],
    ["SYNX", "TICKER_ONLY", "STOCK", "2023-02-10", DELISTED_REASON_NOT_PROVIDED],
    ["SYNY", "COMPOSITE_FIGI", "ETF", "2025-03-10", "merger"],
  ]);
  assert.notEqual(p.listings[0]!.listingId, p.listings[1]!.listingId);
  assert.equal(mergeCatalogListings([p, p]).length, 3, "exact duplicates collapse");
});

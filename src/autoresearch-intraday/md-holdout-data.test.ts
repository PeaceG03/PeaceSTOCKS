/**
 * Holdout data layer (md-holdout-data.ts): era date guard, sync allow-list, ranges, byte parity of the guard-injected builder with the
 * dev `buildIntradayColumnar`, and a synthetic holdout build that never contains a session after 2026-11-20. Synthetic anonymous data only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { CanonicalTenMinuteBar, SecurityMasterRecord } from "../contracts";
import { intradaySessionSpec } from "../intraday";
import { allocateIntradayColumnar, assertIntradayColumnar } from "./columnar";
import { assertIntradayDevDate, HOLDOUT_END, HOLDOUT_START } from "./constants";
import { buildIntradayColumnar, intradayUniverses, type BarsSource, type IntradayDaily, type LiquidityRow } from "./data";
import {
  allowedHoldoutSyncKey,
  assertHoldoutColumnar,
  assertHoldoutEraDate,
  buildColumnarWithGuard,
  buildHoldoutColumnar,
  HOLDOUT_DAILY_FROM,
  HOLDOUT_WARMUP_START,
  holdoutEngineView,
  holdoutRanges,
  holdoutUniverses,
  surrogateDevDates,
} from "./md-holdout-data";

const isSession = (d: string): boolean => {
  try {
    const n = intradaySessionSpec(d).expectedIntervals;
    return n === 39 || n === 21;
  } catch {
    return false;
  }
};
const days = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (isSession(d)) out.push(d);
  }
  return out;
};
const ids = Array.from({ length: 30 }, (_, k) => `SYN${String(k + 1).padStart(4, "0")}`);
const master = (id: string, sym: string, extra: Partial<SecurityMasterRecord> = {}): SecurityMasterRecord =>
  ({ securityId: id, currentSymbol: sym, historicalSymbols: [], assetType: "CS", country: "US", exchange: "SYN", firstSeenAt: "2020-01-01T00:00:00.000Z", status: "ACTIVE", tradable: true, providerIdentities: [], eligibility: "ELIGIBLE", barCount: 0, lastUniverseSeenAt: "2026-01-01T00:00:00.000Z", ...extra }) as unknown as SecurityMasterRecord;
const MASTER = [...ids.map((id, k) => master(id, `SYM${k}`)), master("SYNSPY", "SPY", { assetType: "ETF" } as Partial<SecurityMasterRecord>)];
const row = (id: string, d: string, dv: number): LiquidityRow => ({ securityId: id, sessionDate: d, open: 100, close: 100, volume: dv / 100, revision: 0 });
function dailyOf(sessions: string[]): IntradayDaily {
  const bySession = new Map<string, LiquidityRow[]>();
  for (const d of sessions) bySession.set(d, [...ids.map((id, k) => row(id, d, 1e9 / (k + 1))), { ...row("SYNSPY", d, 1e3), open: 100, close: 101 }]);
  return { sessions, bySession, master: MASTER, splits: new Map(), collisionKeys: new Set(), spyId: "SYNSPY", collidingTickerDates: 0, excludedBars: 0 };
}
const bar = (id: string, d: string, b: number, price: number, volume: number): CanonicalTenMinuteBar =>
  ({ securityId: id, sessionDate: d, intervalIndex: b, state: "VALID_TRADED", open: price, high: price, low: price, close: price, vwap: price, volume }) as unknown as CanonicalTenMinuteBar;
function source(): BarsSource {
  return async (_ri, union, wanted) => {
    const out = new Map<string, Map<string, CanonicalTenMinuteBar[]>>();
    for (const id of union) {
      const m = new Map<string, CanonicalTenMinuteBar[]>();
      for (const d of wanted) m.set(d, Array.from({ length: intradaySessionSpec(d).expectedIntervals }, (_, b) => bar(id, d, b, 50 + b, 1000 + (b % 3))));
      out.set(id, m);
    }
    return out;
  };
}

test("era date guard: strictly after the dev end 2025-12-31, not after 2026-11-20, real dates only", () => {
  assert.equal(assertHoldoutEraDate("2026-01-02", "t"), "2026-01-02");
  assert.equal(assertHoldoutEraDate(HOLDOUT_END, "t"), HOLDOUT_END);
  for (const bad of ["2025-12-31", "2025-06-02", "2026-11-21", "2027-01-04", "2026-02-30", "garbage", ""]) assert.throws(() => assertHoldoutEraDate(bad, "t"), /INTRADAY_HOLDOUT_DATA/u, bad);
  assert.ok(HOLDOUT_WARMUP_START > "2025-12-31" && HOLDOUT_WARMUP_START < HOLDOUT_START);
  assert.ok(HOLDOUT_DAILY_FROM > "2025-12-31", "even the daily lookback never reaches into dev");
});

test("ranges and sync allow-list: only master, splits, daily months [lookback..2026-11] and the holdout ranges' objects", () => {
  const rs = holdoutRanges();
  assert.ok(rs.length >= 2 && rs.length <= 4);
  assert.ok(rs[0]!.calendarFrom <= HOLDOUT_WARMUP_START && rs[0]!.calendarTo >= HOLDOUT_WARMUP_START);
  assert.ok(rs.at(-1)!.calendarFrom <= HOLDOUT_END);
  for (let i = 1; i < rs.length; i += 1) assert.ok(rs[i]!.calendarFrom > rs[i - 1]!.calendarTo);
  assert.equal(allowedHoldoutSyncKey("permanent/daily-bars/2026-08.jsonl"), true);
  assert.equal(allowedHoldoutSyncKey("permanent/daily-bars/2026-11.jsonl"), true);
  assert.equal(allowedHoldoutSyncKey("permanent/daily-bars/2026-12.jsonl"), false, "nothing after the holdout end month");
  assert.equal(allowedHoldoutSyncKey("permanent/daily-bars/2026-03.jsonl"), false, "nothing before the lookback month");
  assert.equal(allowedHoldoutSyncKey("permanent/daily-bars/2025-06.jsonl"), false, "no dev months");
  for (const bad of ["permanent/../secrets", "/etc/passwd", "ledger/anything", "permanent/other.jsonl"]) assert.equal(allowedHoldoutSyncKey(bad), false, bad);
});

test("builder parity: the guard-injected builder is BYTE-IDENTICAL to the dev buildIntradayColumnar on a dev window", async () => {
  const W = { from: "2025-02-03", to: "2025-02-28" };
  const RANGE = { calendarFrom: "2025-01-01", calendarTo: "2025-02-28" };
  const daily = dailyOf(days("2024-11-20", "2025-02-28"));
  const a = await buildIntradayColumnar({ daily, bars: source(), window: W, n: 10, ranges: [RANGE] });
  const b = await buildColumnarWithGuard({ daily, bars: source(), universes: intradayUniverses(daily, W, 10), ranges: [RANGE], windowTo: W.to, guard: assertIntradayDevDate, n: 10, allocate: allocateIntradayColumnar });
  assert.deepEqual(b, a, "same columnar, so the only change vs dev is the injected date guard");
  assertIntradayColumnar(b);
});

test("holdout build: only sessions in [2026-07-01, 2026-11-20], later daily sessions are dropped, stamps are holdout, engine view is structurally valid", async () => {
  const all = days("2026-05-01", "2026-12-15");
  assert.ok(all.some((d) => d > HOLDOUT_END), "fixture has post-window sessions that must never be cached");
  const daily = dailyOf(all);
  const unis = holdoutUniverses(daily, 10);
  assert.ok(unis.every((u) => u.sessionDate >= HOLDOUT_WARMUP_START && u.sessionDate <= HOLDOUT_END));
  const h = await buildHoldoutColumnar({ daily, bars: source(), n: 10 });
  assert.equal(h.zone, "holdout");
  assert.equal(h.heldOutEvaluated, true);
  assert.equal(h.dates[0], HOLDOUT_WARMUP_START);
  assert.ok(h.dates.at(-1)! <= HOLDOUT_END && h.dates.at(-1)! >= "2026-11-19");
  assert.ok(h.dates.every((d, i) => d > "2025-12-31" && (i === 0 || d > h.dates[i - 1]!)));
  assert.equal(h.dates.length, days(HOLDOUT_WARMUP_START, HOLDOUT_END).length);
  const eng = holdoutEngineView(h);
  assert.equal(eng.zone, "dev");
  assert.equal(eng.sessionCount, h.sessionCount);
  assert.ok(eng.close === h.close, "the engine reads the very same price arrays");
  assertIntradayColumnar(eng);
  assert.equal(surrogateDevDates(3).length, 3);
  assert.throws(() => surrogateDevDates(601), /INTRADAY_HOLDOUT_DATA/u);
});

test("holdout columnar checks refuse dev-era dates, post-window dates, wrong stamps and non-increasing order", async () => {
  const daily = dailyOf(days("2026-05-01", "2026-12-15"));
  const h = await buildHoldoutColumnar({ daily, bars: source(), n: 10 });
  const withDate = (i: number, d: string) => ({ ...h, dates: h.dates.map((x, j) => (j === i ? d : x)) });
  assert.throws(() => assertHoldoutColumnar(withDate(0, "2025-12-31")), /INTRADAY_HOLDOUT_DATA/u);
  assert.throws(() => assertHoldoutColumnar(withDate(h.sessionCount - 1, "2026-11-23")), /INTRADAY_HOLDOUT_DATA/u);
  assert.throws(() => assertHoldoutColumnar({ ...h, dates: [...h.dates].reverse() }), /INTRADAY_HOLDOUT_DATA/u);
  assert.throws(() => assertHoldoutColumnar({ ...h, zone: "dev" } as never), /INTRADAY_HOLDOUT_DATA/u);
  assert.throws(() => assertHoldoutColumnar({ ...h, heldOutEvaluated: false } as never), /INTRADAY_HOLDOUT_DATA/u);
});

test("sync + load end to end on a synthetic remote: read-only, only holdout/warmup objects, nothing after 2026-11-20, same columnar as the in-memory build", async () => {
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { holdoutRemoteFixture, FIXTURE_SESSIONS } = await import("./md-holdout-fixture");
  const { syncHoldoutData, loadHoldoutColumnar } = await import("./md-holdout-data");
  const root = mkdtempSync(join(tmpdir(), "holdout-sync-"));
  try {
    const store = await holdoutRemoteFixture();
    const gets: string[] = [];
    const reader = { get: async (k: string) => (gets.push(k), store.get(k)), list: (p: string) => store.list(p) };
    const counts = await syncHoldoutData({ reader, dest: join(root, "data"), n: 10 });
    assert.ok(counts.rangePages! > 0 && counts.ranges === holdoutRanges().length);
    assert.ok(gets.every((k) => allowedHoldoutSyncKey(k)), gets.filter((k) => !allowedHoldoutSyncKey(k)).join(","));
    assert.ok(!gets.some((k) => /holdout|unseal|2025-06/u.test(k) || k.startsWith("permanent/daily-bars/2026-12")), "no dev month, no post-holdout daily month");
    const h = await loadHoldoutColumnar(join(root, "data"), 10);
    assert.deepEqual(h.dates, FIXTURE_SESSIONS);
    assert.ok(h.dates.every((d) => d > "2025-12-31" && d <= HOLDOUT_END));
    assertHoldoutColumnar(h);
    await assert.rejects(syncHoldoutData({ reader, dest: join(process.cwd(), "inside-repo"), n: 10, repoRoot: process.cwd() }), /inside-repo/u);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

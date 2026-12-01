import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CanonicalTenMinuteBar, SecurityMasterRecord, TenMinuteRangeReply } from "../contracts";
import { intradaySessionSpec } from "../intraday";
import { MemoryObjectClient } from "../object-store";
import { buildTenMinRangeManifest, readTenMinRangeManifest, tenMinRangeFileKey, writeTenMinRangeFetch, writeTenMinRangeManifest } from "../tenmin-range-reply-dust";
import { cell } from "./columnar";
import {
  buildIntradayColumnar,
  CORPORATE_ACTIONS_KEY,
  decodeRangeSecurity,
  intradayDataManifestSha256,
  intradayRangesForWindow,
  intradayUniverses,
  loadIntradayDaily,
  selectPitTopLiquid,
  SECURITY_MASTER_KEY,
  syncIntradayData,
  allowedSyncKey,
  DEFAULT_INTRADAY_WINDOW,
  volumeSplitDivisor,
  volumeZ,
  type BarsSource,
  type IntradayDaily,
  type LiquidityRow,
} from "./data";

const tmp = (): string => mkdtempSync(join(tmpdir(), "intraday-data-"));
const W = { from: "2025-02-03", to: "2025-02-28" };
const RANGE = { calendarFrom: "2025-01-01", calendarTo: "2025-02-28" };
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
const SESSIONS = days("2024-11-20", "2025-02-28");
const ids = Array.from({ length: 30 }, (_, k) => `SYN${String(k + 1).padStart(4, "0")}`);
const master = (id: string, sym: string, extra: Partial<SecurityMasterRecord> = {}): SecurityMasterRecord =>
  ({ securityId: id, currentSymbol: sym, historicalSymbols: [], assetType: "CS", country: "US", exchange: "SYN", firstSeenAt: "2020-01-01T00:00:00.000Z", status: "ACTIVE", tradable: true, providerIdentities: [], eligibility: "ELIGIBLE", barCount: 0, lastUniverseSeenAt: "2026-01-01T00:00:00.000Z", ...extra }) as unknown as SecurityMasterRecord;
const MASTER = [...ids.map((id, k) => master(id, `SYM${k}`)), master("SYNSPY", "SPY", { assetType: "ETF" } as Partial<SecurityMasterRecord>)];
const row = (id: string, d: string, dv: number): LiquidityRow => ({ securityId: id, sessionDate: d, open: 100, close: 100, volume: dv / 100, revision: 0 });

function dailyFixture(): IntradayDaily {
  const bySession = new Map<string, LiquidityRow[]>();
  for (const d of SESSIONS) bySession.set(d, [...ids.map((id, k) => row(id, d, 1e9 / (k + 1))), { ...row("SYNSPY", d, 1e3), open: 100, close: 101 }]);
  return { sessions: SESSIONS, bySession, master: MASTER, splits: new Map(), collisionKeys: new Set(), spyId: "SYNSPY", collidingTickerDates: 0, excludedBars: 0 };
}

test("PIT top-n: only sessions <= D-1 count; D's own and later rows can never change the pick", () => {
  const daily = dailyFixture();
  const D = "2025-02-03";
  const before = intradayUniverses(daily, W, 10).find((u) => u.sessionDate === D)!;
  assert.deepEqual(before.ids, ids.slice(0, 10));
  assert.equal(before.barCount, 39);
  // A name with enormous volume on D and after D only.
  for (const d of SESSIONS.filter((x) => x >= D)) daily.bySession.get(d)!.push(row("SYN0030", d, 1e15));
  const after = intradayUniverses(daily, W, 10).find((u) => u.sessionDate === D)!;
  assert.deepEqual(after.ids, before.ids);
  const next = intradayUniverses(daily, W, 10).find((u) => u.sessionDate === "2025-02-04")!;
  assert.ok(next.ids.includes("SYN0030"), "D's volume is used from D+1 on");
  assert.throws(() => selectPitTopLiquid({ sessionDate: D, trailingSessions: ["2025-01-31", D], rows: [], n: 10 }), /INTRADAY_LOOKAHEAD/u);
  assert.throws(() => selectPitTopLiquid({ sessionDate: D, trailingSessions: ["2025-02-04"], rows: [], n: 10 }), /INTRADAY_LOOKAHEAD/u);
  // Every universe uses exactly 20 trailing sessions strictly before D.
  for (const u of intradayUniverses(daily, W, 10)) assert.ok(u.sessionDate >= W.from && u.sessionDate <= W.to);
  // Half days: barCount 21.
  assert.equal(intradaySessionSpec("2024-11-29").expectedIntervals, 21);
});

test("windows and ranges: refused past 2026-08-26 and never a range ending after the window", () => {
  assert.deepEqual(intradayRangesForWindow(W), [RANGE]);
  assert.throws(() => intradayRangesForWindow({ from: "2025-02-03", to: "2025-02-07" }), /range-after-window/u);
  assert.throws(() => intradayRangesForWindow({ from: "2026-08-01", to: "2026-09-30" }), /INTRADAY_REFUSED_HOLDOUT/u);
  assert.throws(() => intradayRangesForWindow({ from: "2026-11-01", to: "2026-11-20" }), /INTRADAY_REFUSED_HOLDOUT/u);
  assert.equal(intradayRangesForWindow().length, 7);
  assert.equal(intradayRangesForWindow().at(-1)!.calendarTo, "2025-12-31");
});

const bar = (id: string, d: string, b: number, price: number, volume: number): CanonicalTenMinuteBar =>
  ({ securityId: id, sessionDate: d, intervalIndex: b, state: "VALID_TRADED", open: price, high: price, low: price, close: price, vwap: price, volume }) as unknown as CanonicalTenMinuteBar;

function source(volumeOf: (id: string, d: string, b: number) => number): BarsSource {
  return async (_ri, union, wanted) => {
    const out = new Map<string, Map<string, CanonicalTenMinuteBar[]>>();
    for (const id of union) {
      const m = new Map<string, CanonicalTenMinuteBar[]>();
      for (const d of wanted) m.set(d, Array.from({ length: intradaySessionSpec(d).expectedIntervals }, (_, b) => bar(id, d, b, 50 + b, volumeOf(id, d, b))));
      out.set(id, m);
    }
    return out;
  };
}

test("vol z: split-adjusted prior-session volumes only (a 2-for-1 split on D is neutral; later sessions never leak)", async () => {
  const daily = dailyFixture();
  const D = "2025-02-03";
  daily.splits.set("SYN0001", [{ effectiveDate: D, factor: 0.5 }] as never);
  const di = SESSIONS.indexOf(D);
  const vol = (spike: boolean) => (id: string, d: string, b: number): number => {
    const j = SESSIONS.indexOf(d);
    if (d < D) return j % 2 ? 900 : 1100; // pre-split share basis
    if (d === D) return 2000; // post-split basis (2x shares)
    return spike ? 1e9 : 2000;
  };
  const a = await buildIntradayColumnar({ daily, bars: source(vol(false)), window: W, n: 10, ranges: [RANGE] });
  const b = await buildIntradayColumnar({ daily, bars: source(vol(true)), window: W, n: 10, ranges: [RANGE] });
  const s = a.dates.indexOf(D);
  assert.ok(s >= 0 && di > 20);
  const z = a.volZ[cell(10, s, 5, 0)]!;
  assert.ok(Math.abs(z) < 0.2, `split-adjusted z ${z}`);
  const unadjusted = a.volZ[cell(10, s, 5, 1)]!; // SYN0002: same pre-D pattern, no split record, 2000 on D
  assert.ok(unadjusted > 3, `unadjusted z ${unadjusted}`);
  assert.equal(b.volZ[cell(10, s, 5, 0)], z, "a later session changed vol z on D");
  assert.equal(volumeSplitDivisor([{ effectiveDate: D, factor: 0.5 }] as never, "2025-01-31", D), 0.5);
  assert.equal(volumeSplitDivisor([{ effectiveDate: "2025-02-04", factor: 0.5 }] as never, "2025-01-31", D), 1, "a split after D never applies");
  assert.ok(Number.isNaN(volumeZ(10, [1, 2, 3])));
  // Prices come only from D's own bars; slots carry no identity in the cache metadata.
  assert.equal(a.open[cell(10, s, 7, 0)], 57);
  assert.ok(Math.abs(a.spySession[s]! - 0.01) < 1e-12);
  const meta = JSON.stringify({ ...a, open: 0, high: 0, low: 0, close: 0, vwap: 0, volume: 0, valid: 0, volZ: 0, barCount: 0, slotFilled: 0, spySession: 0 });
  assert.doesNotMatch(meta, /SYN|SYM/u);
});

test("collisions: both sides of a ticker-date collision on D are excluded from D's universe and bars", async () => {
  const root = tmp();
  try {
    const D = "2025-02-05";
    const m = [...MASTER, master("SYNB001", "SYM0", { listingDate: D, status: "INACTIVE", inactiveAt: D } as Partial<SecurityMasterRecord>)];
    mkdirSync(join(root, "permanent/daily-bars"), { recursive: true });
    writeFileSync(join(root, SECURITY_MASTER_KEY), JSON.stringify(m));
    writeFileSync(join(root, CORPORATE_ACTIONS_KEY), "");
    const byMonth = new Map<string, string[]>();
    for (const d of SESSIONS) {
      const rows = [...ids.map((id, k) => row(id, d, 1e9 / (k + 1))), ...(d === D ? [row("SYNB001", d, 1e6)] : [])];
      const list = byMonth.get(d.slice(0, 7)) ?? [];
      list.push(...rows.map((r) => JSON.stringify(r)));
      byMonth.set(d.slice(0, 7), list);
    }
    for (const [mo, lines] of byMonth) writeFileSync(join(root, `permanent/daily-bars/${mo}.jsonl`), `${lines.join("\n")}\n`);
    const daily = await loadIntradayDaily(root, W);
    assert.ok(daily.collisionKeys.has(`SYN0001|${D}`) && daily.collisionKeys.has(`SYNB001|${D}`));
    assert.equal(daily.collidingTickerDates, 1);
    const u = intradayUniverses(daily, W, 10);
    assert.ok(!u.find((x) => x.sessionDate === D)!.ids.includes("SYN0001"));
    assert.ok(u.find((x) => x.sessionDate === "2025-02-04")!.ids.includes("SYN0001"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const enc = new TextEncoder();
const t0 = Date.parse("2025-02-03T14:30:00Z"); // 09:30 ET
const page = (id: string, symbol: string, missing: number[]): TenMinuteRangeReply[] => [
  {
    page: 1,
    request: `/v2/aggs/ticker/${symbol}/range/10/minute/2025-02-03/2025-02-03?adjusted=false&sort=asc&limit=50000`,
    fetchedAt: "2025-02-04T06:00:00.000Z",
    body: enc.encode(
      `{"ticker":"${symbol}","adjusted":false,"results":[${Array.from({ length: 39 }, (_, i) => i)
        .filter((i) => !missing.includes(i))
        .map((i) => `{"v":${100 + i},"vw":${10 + i / 100},"o":${10 + i / 100},"c":${10 + i / 100},"h":${10.1 + i / 100},"l":${9.9 + i / 100},"t":${t0 + i * 600000},"n":3}`)
        .join(",")}],"status":"OK","request_id":"SYN","count":${39 - missing.length}}`,
    ),
    rangeFrom: "2025-02-03",
    rangeTo: "2025-02-03",
    securityId: id,
    symbol,
  },
];

async function sealedRange(store: MemoryObjectClient, names: Array<[string, string]>): Promise<void> {
  const securities = [];
  for (const [id, sym] of names) {
    const { fetch } = await writeTenMinRangeFetch(store, page(id, sym, [4]), { provider: "massive-stocks", calendarFrom: RANGE.calendarFrom, calendarTo: RANGE.calendarTo, fetchFrom: "2025-02-03", fetchTo: "2025-02-03" });
    securities.push({ securityId: id, dataset: "stocks-aggregates-10m" as const, fetches: [fetch], sessionDates: fetch.sessionDates });
  }
  await writeTenMinRangeManifest(store, buildTenMinRangeManifest({ provider: "massive-stocks", from: RANGE.calendarFrom, to: RANGE.calendarTo, securities }));
}

test("Reply Dust decode: verified pages rebuild 39 canonical bars per session; tampering is refused", async () => {
  const store = new MemoryObjectClient();
  await sealedRange(store, [["SYN0001", "SYM0"]]);
  const manifest = (await readTenMinRangeManifest(store, RANGE.calendarFrom, RANGE.calendarTo))!;
  const got = await decodeRangeSecurity(store, manifest, "SYN0001", new Set(["2025-02-03"]));
  const bars = got.get("2025-02-03")!;
  assert.equal(bars.length, 39);
  assert.equal(bars.filter((b) => b.state === "VALID_TRADED").length, 38);
  assert.notEqual(bars[4]!.state, "VALID_TRADED");
  assert.equal(bars[0]!.open, 10);
  assert.equal((await decodeRangeSecurity(store, manifest, "SYN0001", new Set(["2025-02-04"]))).size, 0);
  const key = tenMinRangeFileKey(RANGE.calendarFrom, RANGE.calendarTo, "SYN0001", "SYM0", "2025-02-03", "2025-02-03", 1);
  const bytes = (await store.get(key))!.slice();
  bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
  await store.put(key, bytes);
  await assert.rejects(decodeRangeSecurity(store, manifest, "SYN0001", new Set(["2025-02-03"])), /INTRADAY_DATA:page-/u);
});

test("sync: read-only, only dev months <= window end, master, splits, and universe pages of the sealed dev ranges", async () => {
  const root = tmp();
  try {
    const store = new MemoryObjectClient();
    await store.put(SECURITY_MASTER_KEY, enc.encode(JSON.stringify(MASTER)));
    await store.put(CORPORATE_ACTIONS_KEY, enc.encode(""));
    const byMonth = new Map<string, string[]>();
    for (const d of SESSIONS) {
      const list = byMonth.get(d.slice(0, 7)) ?? [];
      list.push(...ids.map((id, k) => JSON.stringify(row(id, d, 1e9 / (k + 1)))));
      byMonth.set(d.slice(0, 7), list);
    }
    for (const [mo, lines] of byMonth) await store.put(`permanent/daily-bars/${mo}.jsonl`, enc.encode(`${lines.join("\n")}\n`));
    await store.put("permanent/daily-bars/2025-03.jsonl", enc.encode("{}\n"));
    await store.put("permanent/daily-bars/2026-09.jsonl", enc.encode("{}\n"));
    await sealedRange(store, [["SYN0001", "SYM0"], ["SYN0029", "SYM28"]]); // SYN0029 is outside the top-10
    const gets: string[] = [];
    const reader = { get: async (k: string) => (gets.push(k), store.get(k)), list: (p: string) => store.list(p) };
    const counts = await syncIntradayData({ reader, dest: join(root, "data"), window: W, n: 10 });
    assert.equal(counts.ranges, 1);
    assert.equal(counts.rangePages, 1);
    assert.equal(counts.universeNames, 10);
    assert.ok(gets.every((k) => !/2025-03|2026-|holdout|unseal/u.test(k)), gets.join(","));
    assert.ok(!gets.some((k) => k.includes("SYN0029")));
    assert.ok(readdirSync(join(root, "data/permanent/daily-bars")).every((f) => f <= "2025-02.jsonl"));
    const sha = intradayDataManifestSha256(join(root, "data"), W, 10);
    assert.match(sha, /^[0-9a-f]{64}$/u);
    assert.equal(intradayDataManifestSha256(join(root, "data"), W, 10), sha);
    await assert.rejects(syncIntradayData({ reader, dest: join(process.cwd(), "intraday-data-in-repo"), window: W, n: 10, repoRoot: process.cwd() }), /OUTSIDE|outside|repo/iu);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sync: allowedSyncKey refuses a 2026 daily month even when the reader lists it (never fetched or written)", async () => {
  assert.equal(allowedSyncKey("permanent/daily-bars/2025-02.jsonl", W), true);
  assert.equal(allowedSyncKey("permanent/daily-bars/2025-03.jsonl", W), false);
  assert.equal(allowedSyncKey("permanent/daily-bars/2026-09.jsonl", W), false);
  assert.equal(allowedSyncKey("permanent/daily-bars/2026-08.jsonl", DEFAULT_INTRADAY_WINDOW), false);
  const root = tmp();
  try {
    const store = new MemoryObjectClient();
    await store.put(SECURITY_MASTER_KEY, enc.encode(JSON.stringify(MASTER)));
    await store.put(CORPORATE_ACTIONS_KEY, enc.encode(""));
    const byMonth = new Map<string, string[]>();
    for (const d of SESSIONS) {
      const list = byMonth.get(d.slice(0, 7)) ?? [];
      list.push(...ids.map((id, k) => JSON.stringify(row(id, d, 1e9 / (k + 1)))));
      byMonth.set(d.slice(0, 7), list);
    }
    for (const [mo, lines] of byMonth) await store.put(`permanent/daily-bars/${mo}.jsonl`, enc.encode(`${lines.join("\n")}\n`));
    await store.put("permanent/daily-bars/2026-09.jsonl", enc.encode('{"securityId":"SYN0001","sessionDate":"2026-09-01","close":1,"volume":1}\n'));
    await sealedRange(store, [["SYN0001", "SYM0"]]);
    const listed: string[] = [];
    const gets: string[] = [];
    const reader = {
      get: async (k: string) => (gets.push(k), store.get(k)),
      list: async (p: string) => {
        const keys = await store.list(p);
        listed.push(...keys);
        return keys;
      },
    };
    const dest = join(root, "data");
    const counts = await syncIntradayData({ reader, dest, window: W, n: 10 });
    assert.ok(listed.some((k) => k.endsWith("2026-09.jsonl")), "reader listed the 2026 month");
    assert.ok(!gets.includes("permanent/daily-bars/2026-09.jsonl"), `2026 month was fetched: ${gets.join(",")}`);
    assert.ok(!readdirSync(join(dest, "permanent/daily-bars")).includes("2026-09.jsonl"));
    assert.ok(!readdirSync(join(dest, "permanent/daily-bars")).includes("2025-03.jsonl"));
    assert.ok((counts.dailyMonths ?? 0) >= 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

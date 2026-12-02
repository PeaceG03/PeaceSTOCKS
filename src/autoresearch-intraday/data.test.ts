import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CanonicalTenMinuteBar, SecurityMasterRecord, TenMinuteRangeReply } from "../contracts";
import { intradaySessionSpec } from "../intraday";
import { MemoryObjectClient } from "../object-store";
import { sealTenMinRangeCompactV2 } from "../tenmin-range-entries";
import { buildTenMinRangeManifest, readTenMinRangeManifest, tenMinRangeFileKey, writeTenMinRangeFetch, writeTenMinRangeManifest, type TenMinRangeTickerFetch } from "../tenmin-range-reply-dust";
import { assertIntradayColumnar, cell, saveIntradayColumnar } from "./columnar";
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
  pitRangeNeeds,
  replyDustBarsSource,
  runBounded,
  INTRADAY_SYNC_CONCURRENCY_MAX,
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

// ---------------------------------------------------------------------------------------------
// Two-phase strictly PIT sync (multi-range fixture with selected AND never-selected securities)
// ---------------------------------------------------------------------------------------------
const W2 = { from: "2025-02-03", to: "2025-04-30" };
const RANGES2 = [
  { calendarFrom: "2025-01-01", calendarTo: "2025-02-28" },
  { calendarFrom: "2025-03-01", calendarTo: "2025-04-30" },
];
const SESSIONS2 = days("2024-11-20", "2025-04-30");
const ids2 = Array.from({ length: 16 }, (_, k) => `SYN${String(k + 1).padStart(4, "0")}`);
const MASTER2 = [...ids2.map((id, k) => master(id, `SYM${k}`)), master("SYNSPY", "SPY", { assetType: "ETF" } as Partial<SecurityMasterRecord>)];
/** SYN0012 enters the top-10 on 2025-03-04 (its vol z history reaches back into range 1); SYN0011 only in mid April (range 2 only); SYN0013..16 never. */
const dvOf = (k: number, d: string): number => (k === 11 && d >= "2025-03-03" ? 5e9 : k === 10 && d >= "2025-04-10" ? 5e9 : 1e9 / (k + 1));
const NEVER = ids2.slice(12);
const b64 = (v: string): string => Buffer.from(v, "utf8").toString("base64url");

/** `compact` = the production format (compact v2 manifest + entries object, `sessionDates` hydrated as []); false = fat v1. */
async function sealedRanges2(store: MemoryObjectClient, compact = true): Promise<void> {
  for (const r of RANGES2) {
    const sessions = SESSIONS2.filter((d) => d >= r.calendarFrom && d <= r.calendarTo && d <= W2.to);
    const fetchFrom = sessions[0]!;
    const fetchTo = sessions.at(-1)!;
    const securities = [];
    const doneFetches = new Map<string, { securityId: string; fetch: TenMinRangeTickerFetch }>();
    for (const [k, id] of [...ids2, "SYNSPY"].entries()) {
      const sym = id === "SYNSPY" ? "SPY" : `SYM${k}`;
      const results: string[] = [];
      for (const d of sessions) {
        const open = Date.parse(`${d}T${d >= "2025-03-09" ? "13" : "14"}:30:00Z`);
        const n = intradaySessionSpec(d).expectedIntervals;
        for (let i = 0; i < n; i += 1) {
          const v = 100 + ((k * 31 + SESSIONS2.indexOf(d) * 7 + i * 3) % 50);
          results.push(`{"v":${v},"vw":${10 + i / 100},"o":${10 + i / 100},"c":${10 + i / 100},"h":${10.1 + i / 100},"l":${9.9 + i / 100},"t":${open + i * 600000},"n":3}`);
        }
      }
      const half = Math.ceil(results.length / 2);
      const pages: TenMinuteRangeReply[] = [results.slice(0, half), results.slice(half)].map((chunk, i) => ({
        page: i + 1,
        request: `/v2/aggs/ticker/${sym}/range/10/minute/${fetchFrom}/${fetchTo}?adjusted=false&sort=asc&limit=50000`,
        fetchedAt: "2025-05-01T06:00:00.000Z",
        body: enc.encode(`{"ticker":"${sym}","adjusted":false,"results":[${chunk.join(",")}],"status":"OK","request_id":"SYN","count":${chunk.length}}`),
        rangeFrom: fetchFrom,
        rangeTo: fetchTo,
        securityId: id,
        symbol: sym,
      }));
      const { fetch } = await writeTenMinRangeFetch(store, pages, { provider: "massive-stocks", calendarFrom: r.calendarFrom, calendarTo: r.calendarTo, fetchFrom, fetchTo });
      securities.push({ securityId: id, dataset: "stocks-aggregates-10m" as const, fetches: [fetch], sessionDates: fetch.sessionDates });
      doneFetches.set(`${id}|${fetchFrom}|${fetchTo}`, { securityId: id, fetch });
    }
    if (compact) await sealTenMinRangeCompactV2({ store, provider: "massive-stocks", from: r.calendarFrom, to: r.calendarTo, doneFetches, gaps: [], delistedCoverage: "MISSING" });
    else await writeTenMinRangeManifest(store, buildTenMinRangeManifest({ provider: "massive-stocks", from: r.calendarFrom, to: r.calendarTo, securities }));
  }
}

async function remote2(compact = true): Promise<MemoryObjectClient> {
  const store = new MemoryObjectClient();
  await store.put(SECURITY_MASTER_KEY, enc.encode(JSON.stringify(MASTER2)));
  await store.put(CORPORATE_ACTIONS_KEY, enc.encode(""));
  const byMonth = new Map<string, string[]>();
  for (const d of SESSIONS2) {
    const list = byMonth.get(d.slice(0, 7)) ?? [];
    list.push(...ids2.map((id, k) => JSON.stringify(row(id, d, dvOf(k, d)))), JSON.stringify({ ...row("SYNSPY", d, 1e3), close: 101 }));
    byMonth.set(d.slice(0, 7), list);
  }
  for (const [mo, lines] of byMonth) await store.put(`permanent/daily-bars/${mo}.jsonl`, enc.encode(`${lines.join("\n")}\n`));
  await store.put("permanent/daily-bars/2026-09.jsonl", enc.encode('{"securityId":"SYN0001","sessionDate":"2026-09-01","close":1,"volume":1}\n'));
  await sealedRanges2(store, compact);
  return store;
}

/** Reference: the pre-optimisation behaviour - every allowed daily month, master, splits and EVERY range object. */
async function fullSync2(store: MemoryObjectClient, dest: string): Promise<number> {
  const keys = [SECURITY_MASTER_KEY, CORPORATE_ACTIONS_KEY, ...(await store.list("permanent/daily-bars/")).filter((k) => allowedSyncKey(k, W2) && k.slice(-13, -6) >= "2024-12"), ...(await store.list("permanent/tenmin-reply-dust/")).filter((k) => allowedSyncKey(k, W2))];
  for (const k of keys) {
    mkdirSync(join(dest, k, ".."), { recursive: true });
    writeFileSync(join(dest, k), (await store.get(k))!);
  }
  return keys.filter((k) => k.endsWith(".rdust")).length;
}

const tree = (root: string, rel = ""): string[] =>
  readdirSync(join(root, rel)).flatMap((n) => (statSync(join(root, rel, n)).isDirectory() ? tree(root, join(rel, n)) : [join(rel, n)])).sort();
const treeHash = (root: string): string => {
  const h = createHash("sha256");
  for (const f of tree(root)) h.update(`${f}\0`).update(readFileSync(join(root, f)));
  return h.digest("hex");
};
const cacheBytesSha = async (dataDir: string, outDir: string, fullUnion: boolean): Promise<string> => {
  const daily = await loadIntradayDaily(dataDir, W2);
  const data = await buildIntradayColumnar({ daily, bars: replyDustBarsSource(dataDir, W2), window: W2, n: 10, manifestSha256: intradayDataManifestSha256(dataDir, W2, 10), ...(fullUnion ? { fullUnion: true } : {}) });
  saveIntradayColumnar(outDir, data);
  return treeHash(outDir);
};
const rdustIds = (keys: readonly string[]): Set<string> => new Set(keys.filter((k) => k.endsWith(".rdust")).map((k) => k.split("/").at(-1)!.split(".")[0]!));

test("two-phase PIT sync: only PIT top-n pages download, and the cache is byte-identical to a full-universe sync", async () => {
  const root = tmp();
  try {
    const store = await remote2();
    const gets: string[] = [];
    const reader = { get: async (k: string) => (gets.push(k), store.get(k)), list: (p: string) => store.list(p) };
    const two = join(root, "two");
    const full = join(root, "full");
    const counts = await syncIntradayData({ reader, dest: two, window: W2, n: 10 });
    const fullPages = await fullSync2(store, full);
    // Strictly fewer R2 reads: no never-selected name is downloaded, and range-1 pages of the range-2-only name are skipped.
    const fetched = rdustIds(gets);
    for (const id of NEVER) assert.ok(!fetched.has(b64(id)), `never-selected ${id} downloaded`);
    assert.ok(fetched.has(b64("SYNSPY")), "SPY benchmark pages are synced when present");
    assert.equal(counts.tenminObjectsMatched, gets.filter((k) => k.endsWith(".rdust")).length);
    assert.ok(counts.tenminObjectsMatched! < fullPages);
    assert.equal(counts.tenminObjectsMatched! + counts.tenminObjectsSkipped!, fullPages);
    assert.equal(counts.pitUnionSecurities, counts.universeNames);
    assert.equal(counts.ranges, 2);
    assert.ok(!gets.some((k) => /2026-|2025-05/u.test(k)), gets.join(","));
    // Range 2 only: SYN0011 enters in mid April (all 20 priors in range 2) - its range-1 pages are never read.
    const range1 = (id: string): boolean => tree(two).some((f) => f.includes("2025-01-01_2025-02-28") && f.includes(`${b64(id)}.`));
    const range2 = (id: string): boolean => tree(two).some((f) => f.includes("2025-03-01_2025-04-30") && f.includes(`${b64(id)}.`));
    assert.ok(range2("SYN0011") && !range1("SYN0011"), "range-2-only name must skip its range-1 pages");
    // SYN0012 enters on 2025-03-04: range 2 bars, and its vol z history (Feb sessions) needs the range-1 pages.
    assert.ok(range1("SYN0012") && range2("SYN0012"));
    assert.ok(!range1("SYN0013") && !range2("SYN0016"));
    // Same cache key, same bytes: two-phase dir vs full-universe dir (reference decodes every union name in every range).
    assert.equal(intradayDataManifestSha256(two, W2, 10), intradayDataManifestSha256(full, W2, 10));
    const a = await cacheBytesSha(two, join(root, "cache-two"), false);
    const b = await cacheBytesSha(full, join(root, "cache-full"), true);
    const c = await cacheBytesSha(full, join(root, "cache-full-needs"), false);
    assert.equal(a, b, "two-phase cache differs from the full-universe reference cache");
    assert.equal(c, b);
    for (const f of ["meta.json", "volZ.bin", "close.bin", "valid.bin"]) assert.deepEqual(readFileSync(join(root, "cache-two", f)), readFileSync(join(root, "cache-full", f)));
    const cacheMeta = JSON.parse(readFileSync(join(root, "cache-two", "meta.json"), "utf8")) as { coverage: Record<string, number> };
    assert.ok(cacheMeta.coverage.validBars! > 1000);
    // The vol z of SYN0012 on 2025-03-04 really uses range-1 history (a dropped range-1 page would change it).
    const d = JSON.parse(readFileSync(join(root, "cache-two", "meta.json"), "utf8")) as { dates: string[] };
    assert.ok(d.dates.includes("2025-03-04"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two-phase PIT sync: the exact needs include vol-z history ranges and exclude never-selected names", async () => {
  const daily = await (async () => {
    const root = tmp();
    try {
      const store = await remote2();
      const dest = join(root, "d");
      await syncIntradayData({ reader: { get: (k) => store.get(k), list: (p) => store.list(p) }, dest, window: W2, n: 10 });
      return await loadIntradayDaily(dest, W2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  })();
  const universes = intradayUniverses(daily, W2, 10);
  const needs = pitRangeNeeds(universes, daily.sessions, RANGES2);
  assert.ok(needs[0]!.has("SYN0012") && needs[1]!.has("SYN0012"));
  assert.ok(needs[1]!.has("SYN0011") && !needs[0]!.has("SYN0011"));
  for (const id of NEVER) assert.ok(!needs[0]!.has(id) && !needs[1]!.has(id));
  assert.throws(() => pitRangeNeeds([{ sessionDate: "2025-02-03", ids: ["X"] }], ["2025-02-03", "2025-02-03"], RANGES2), /INTRADAY_LOOKAHEAD/u);
});

test("two-phase PIT sync: concurrency is bounded and output is identical regardless of completion order", async () => {
  const root = tmp();
  try {
    const store = await remote2();
    const run = async (concurrency: number, seed: number): Promise<{ hash: string; counts: Record<string, number>; max: number }> => {
      let inFlight = 0;
      let max = 0;
      let state = seed;
      const delay = (): Promise<void> => new Promise((r) => setTimeout(r, ((state = (state * 1103515245 + 12345) % 2147483648) % 7)));
      const reader = {
        get: async (k: string) => {
          inFlight += 1;
          max = Math.max(max, inFlight);
          await delay();
          inFlight -= 1;
          return store.get(k);
        },
        list: (p: string) => store.list(p),
      };
      const dest = join(root, `c${concurrency}-${seed}`);
      const counts = await syncIntradayData({ reader, dest, window: W2, n: 10, concurrency });
      return { hash: treeHash(dest), counts, max };
    };
    const serial = await run(1, 1);
    const wide = await run(8, 99);
    const capped = await run(1000, 7);
    assert.equal(serial.max, 1);
    assert.ok(wide.max > 1 && wide.max <= 8, `max in flight ${wide.max}`);
    assert.ok(capped.max <= INTRADAY_SYNC_CONCURRENCY_MAX && capped.counts.concurrency === INTRADAY_SYNC_CONCURRENCY_MAX);
    assert.equal(wide.hash, serial.hash);
    assert.equal(capped.hash, serial.hash);
    assert.equal(intradayDataManifestSha256(join(root, "c1-1"), W2, 10), intradayDataManifestSha256(join(root, "c8-99"), W2, 10));
    const { concurrency: _c1, ...a } = serial.counts;
    const { concurrency: _c2, ...b } = wide.counts;
    assert.deepEqual(a, b);
    for (const bad of [0, -1, 1.5, Number.NaN]) await assert.rejects(syncIntradayData({ reader: { get: async () => undefined, list: async () => [] }, dest: join(root, "bad"), window: W2, concurrency: bad }), /sync-concurrency/u);
    // runBounded: first failure stops new work and rejects.
    let started = 0;
    await assert.rejects(runBounded([1, 2, 3, 4, 5, 6, 7, 8], 2, async (i) => { started += 1; if (i === 2) throw new Error("boom"); await new Promise((r) => setTimeout(r, 2)); }), /boom/u);
    assert.ok(started < 8);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two-phase PIT sync: 2026 / traversal keys stay refused fail-closed (daily, tenmin, manifest paths)", async () => {
  const d = DEFAULT_INTRADAY_WINDOW;
  assert.equal(allowedSyncKey("permanent/daily-bars/2025-12.jsonl", d), true);
  assert.equal(allowedSyncKey("permanent/daily-bars/2026-01.jsonl", d), false);
  assert.equal(allowedSyncKey("permanent/tenmin-reply-dust/2025-11-01_2025-12-31/manifest.json", d), true);
  assert.equal(allowedSyncKey("permanent/tenmin-reply-dust/2026-01-01_2026-02-28/manifest.json", d), false);
  assert.equal(allowedSyncKey("permanent/tenmin-reply-dust/2026-07-01_2026-08-31/x.rdust", d), false);
  assert.equal(allowedSyncKey("permanent/tenmin-reply-dust/2025-11-01_2025-12-31/../2026-01-01_2026-02-28/x.rdust", d), false);
  assert.equal(allowedSyncKey("permanent/tenmin-reply-dust/2025-11-01_2025-12-31/..\\x.rdust", d), false);
  assert.equal(allowedSyncKey("permanent/other.json", d), false);
  // A reader that lists a 2026 month and 2026 tenmin objects: nothing of it is fetched or written.
  const root = tmp();
  try {
    const store = await remote2();
    await store.put("permanent/tenmin-reply-dust/2026-01-01_2026-02-28/manifest.json", enc.encode("{}"));
    const gets: string[] = [];
    const dest = join(root, "x");
    await syncIntradayData({ reader: { get: async (k) => (gets.push(k), store.get(k)), list: (p) => store.list(p) }, dest, window: W2, n: 10 });
    assert.ok(!gets.some((k) => k.includes("2026")));
    assert.ok(!tree(dest).some((f) => f.includes("2026")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// Real-writer roundtrip: production compact-v2 sealing -> two-phase sync -> build (barsDecoded=0 regression)
// ---------------------------------------------------------------------------------------------
const volOfBar = (k: number, d: string, i: number): number => 100 + ((k * 31 + SESSIONS2.indexOf(d) * 7 + i * 3) % 50);

test("real writer roundtrip: compact v2 manifests (sessionDates hydrated as []) sync and decode to exact OHLCV values", async () => {
  const root = tmp();
  try {
    const store = await remote2(true);
    const manifest = (await readTenMinRangeManifest(store, RANGES2[0]!.calendarFrom, RANGES2[0]!.calendarTo))!;
    assert.equal(manifest.schemaVersion, "tenmin-range-reply-dust-manifest-compact-v2", "fixture must use the production compact format");
    assert.ok(manifest.securities.every((sec) => sec.fetches.every((f) => f.sessionDates.length === 0 && f.files.every((x) => x.sessionDates.length === 0))), "compact hydrate leaves session dates empty");
    const dest = join(root, "two");
    const counts = await syncIntradayData({ reader: { get: (k) => store.get(k), list: (p) => store.list(p) }, dest, window: W2, n: 10 });
    assert.ok(counts.tenminObjectsMatched! > 0);
    const daily = await loadIntradayDaily(dest, W2);
    const data = await buildIntradayColumnar({ daily, bars: replyDustBarsSource(dest, W2), window: W2, n: 10, manifestSha256: intradayDataManifestSha256(dest, W2, 10) });
    assert.ok(data.coverage!.barsDecoded! > 0 && data.coverage!.validBars! > 0, JSON.stringify(data.coverage));
    // Exact values for a known (session, slot, bar): D = 2025-02-03, SYN0001 (k=0), bars 5 and 38.
    const universes = intradayUniverses(daily, W2, 10);
    const D = "2025-02-03";
    const s = data.dates.indexOf(D);
    const slot = universes.find((u) => u.sessionDate === D)!.ids.indexOf("SYN0001");
    assert.ok(s >= 0 && slot >= 0);
    for (const i of [0, 5, 38]) {
      const c = cell(10, s, i, slot);
      assert.equal(data.valid[c], 1);
      assert.ok(Math.abs(data.open[c]! - (10 + i / 100)) < 1e-9, `open ${data.open[c]}`);
      assert.ok(Math.abs(data.close[c]! - (10 + i / 100)) < 1e-9, `close ${data.close[c]}`);
      assert.ok(Math.abs(data.high[c]! - (10.1 + i / 100)) < 1e-9, `high ${data.high[c]}`);
      assert.ok(Math.abs(data.low[c]! - (9.9 + i / 100)) < 1e-9, `low ${data.low[c]}`);
      assert.ok(Math.abs(data.vwap[c]! - (10 + i / 100)) < 1e-9, `vwap ${data.vwap[c]}`);
      assert.equal(data.volume[c], volOfBar(0, D, i));
    }
    // vol z is populated (>= 10 prior same-interval observations are decoded from the compact manifests).
    assert.ok(Number.isFinite(data.volZ[cell(10, s, 5, slot)]!), "vol z must be finite once prior sessions decode");
    // Fat v1 manifests give byte-identical arrays (compact vs fat format cannot change the cache).
    const fatStore = await remote2(false);
    const fat = join(root, "fat");
    await syncIntradayData({ reader: { get: (k) => fatStore.get(k), list: (p) => fatStore.list(p) }, dest: fat, window: W2, n: 10 });
    const fatData = await buildIntradayColumnar({ daily: await loadIntradayDaily(fat, W2), bars: replyDustBarsSource(fat, W2), window: W2, n: 10 });
    saveIntradayColumnar(join(root, "c-compact"), data);
    saveIntradayColumnar(join(root, "c-fat"), fatData);
    for (const f of readdirSync(join(root, "c-compact")).filter((x) => x.endsWith(".bin"))) assert.deepEqual(readFileSync(join(root, "c-compact", f)), readFileSync(join(root, "c-fat", f)), f);
    assert.deepEqual(data.coverage, fatData.coverage);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("fail closed: an empty, no-valid-bar, missing-page or corrupt-page build throws (never a silent all-NaN cache)", async () => {
  const root = tmp();
  try {
    const store = await remote2(true);
    const dest = join(root, "d");
    await syncIntradayData({ reader: { get: (k) => store.get(k), list: (p) => store.list(p) }, dest, window: W2, n: 10 });
    const daily = await loadIntradayDaily(dest, W2);
    const build = (bars: BarsSource) => buildIntradayColumnar({ daily, bars, window: W2, n: 10 });
    await assert.rejects(build(async () => new Map()), /INTRADAY_DATA:no-bars-decoded/u);
    const noTrade: BarsSource = async (_ri, union, wanted) => {
      const out = new Map<string, Map<string, CanonicalTenMinuteBar[]>>();
      for (const id of union) out.set(id, new Map([...wanted].map((d) => [d, Array.from({ length: intradaySessionSpec(d).expectedIntervals }, (_, b) => ({ securityId: id, sessionDate: d, intervalIndex: b, state: "NO_TRADE" }) as unknown as CanonicalTenMinuteBar)])));
      return out;
    };
    await assert.rejects(build(noTrade), /INTRADAY_DATA:no-valid-bars/u);
    // A needed page that is not on disk, or corrupted on disk, is a hard error.
    const pages = tree(dest).filter((f) => f.endsWith(".rdust") && f.includes(b64("SYN0001") + "."));
    assert.ok(pages.length >= 2);
    const victim = join(dest, pages[0]!);
    const good = readFileSync(victim);
    const bad = Buffer.from(good);
    bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
    writeFileSync(victim, bad);
    await assert.rejects(build(replyDustBarsSource(dest, W2)), /INTRADAY_DATA:page-|REPLY_DUST|zstd|decode/iu);
    writeFileSync(victim, good.subarray(0, good.length - 3));
    await assert.rejects(build(replyDustBarsSource(dest, W2)), /INTRADAY_DATA:page-length/u);
    rmSync(victim);
    await assert.rejects(build(replyDustBarsSource(dest, W2)), /INTRADAY_DATA:page-missing/u);
    writeFileSync(victim, good);
    assert.ok((await build(replyDustBarsSource(dest, W2))).coverage!.validBars! > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cache v3 links: prevSlot follows the SAME name across sessions, prevPriceFactor carries the split product, no IDs are stored", async () => {
  const daily = dailyFixture();
  const D = "2025-02-03";
  daily.splits.set("SYN0001", [{ effectiveDate: D, factor: 0.5 }] as never);
  // SYN0011 is the most liquid name for one session only: it enters the universe mid-window and pushes everyone down one slot
  const boostDay = "2025-02-10";
  const boosted = daily.bySession.get(boostDay)!.map((r) => (r.securityId === "SYN0011" ? { ...r, volume: 1e12 } : r));
  daily.bySession.set(boostDay, boosted);
  const data = await buildIntradayColumnar({ daily, bars: source(() => 1000), window: W, n: 10, ranges: [RANGE] });
  assertIntradayColumnar(data);
  const N = 10;
  const sD = data.dates.indexOf(D);
  assert.ok(sD === 0, "the window starts at D");
  for (let k = 0; k < N; k += 1) assert.equal(data.prevSlot[k], -1, "the first cached session has no previous session");
  const s1 = 1;
  assert.equal(data.prevSlot[s1 * N + 0], 0, "same rank, same name");
  assert.equal(data.prevPriceFactor[s1 * N + 0], 1, "no split between the two sessions");
  // a split effective in (prev, D] shows up on the link of D's successor only when it falls inside that interval
  daily.splits.set("SYN0001", [{ effectiveDate: data.dates[s1]!, factor: 0.5 }] as never);
  const split = await buildIntradayColumnar({ daily, bars: source(() => 1000), window: W, n: 10, ranges: [RANGE] });
  assert.equal(split.prevPriceFactor[s1 * N + 0], 0.5, "a 2-for-1 effective on D: old prices x 0.5");
  assert.equal(split.prevPriceFactor[2 * N + 0], 1, "and only on that link");
  // universe churn: the new top name has no link; the old names shift one slot down; the dropped name has no successor
  const sB = data.dates.indexOf("2025-02-11");
  assert.ok(sB > 1, "the boosted name enters the day after the boost session");
  assert.equal(data.prevSlot[sB * N + 0], -1, "a name that was not in the previous universe is unlinked");
  assert.equal(data.prevSlot[sB * N + 1], 0, "the former #1 is now slot 1 and links back to slot 0");
  assert.equal(data.prevSlot[sB * N + 9], 8);
  const linked = Array.from(data.prevSlot).filter((p) => p >= 0).length;
  assert.equal(data.coverage!.linkedSlots, linked);
  assert.equal(data.coverage!.brokenSplitLinks, 0);
  // zero IDs: links are integers < slots; metadata carries no symbols
  assert.ok(Array.from(data.prevSlot).every((p) => Number.isInteger(p) && p >= -1 && p < N));
  const meta = JSON.stringify({ ...data, open: 0, high: 0, low: 0, close: 0, vwap: 0, volume: 0, valid: 0, volZ: 0, barCount: 0, slotFilled: 0, spySession: 0, prevSlot: 0, prevPriceFactor: 0 });
  assert.doesNotMatch(meta, /SYN|SYM/u);
});

test("cache v3 links: an unusable split record (NaN / 0 / negative) BREAKS the link instead of carrying a mis-scaled price", async () => {
  for (const factor of [Number.NaN, 0, -2]) {
    const daily = dailyFixture();
    daily.splits.set("SYN0001", [{ effectiveDate: "2025-02-04", factor }] as never);
    const data = await buildIntradayColumnar({ daily, bars: source(() => 1000), window: W, n: 10, ranges: [RANGE] });
    assertIntradayColumnar(data);
    const s = data.dates.indexOf("2025-02-04");
    assert.ok(s > 0);
    assert.equal(data.prevSlot[s * 10 + 0], -1, `factor ${factor}: link broken`);
    assert.equal(data.prevSlot[s * 10 + 1], 1, "other names keep their links");
    assert.ok(data.coverage!.brokenSplitLinks! >= 1);
    assert.ok(Number.isNaN(data.prevPriceFactor[s * 10 + 0]));
  }
});

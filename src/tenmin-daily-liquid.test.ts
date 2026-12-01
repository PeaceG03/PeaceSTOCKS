import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CanonicalTenMinuteBar, SecurityMasterRecord, TenMinuteRangeReply } from "./contracts";
import { MemoryObjectClient } from "./object-store";
import {
  TENMIN_DAILY_CLOSE_ORIGIN,
  type LiquidityBar,
  dailyBarsLoader,
  parseTenMinDailyLiquidN,
  parseTenMinDailyMaxRequests,
  readTenMinDailyIndex,
  readTenMinSecurityDay,
  runTenMinDailyFromEnv,
  tenMinDailyRedispatchHold,
  runTenMinDailyLiquid,
  selectTenMinDailyLiquidNames,
  tenMinDailyCatchupSessions,
  tenMinDailyHistoryHold,
  tenMinDailyIndexKey,
  tenMinDailyYieldReason,
  tradingSessionsBefore,
} from "./tenmin-daily-liquid";
import {
  assertNoOverlappingTenMinRangeStoredFetches,
  loadTenMinRangeEntries,
  parseTenMinRangeCompactManifest,
  rebuildTenMinRangeEntriesFromStore,
} from "./tenmin-range-entries";
import {
  readTenMinRangeManifest,
  tenMinRangeFileKey,
  tenMinRangeManifestKey,
  writeTenMinRangeReplyDust,
} from "./tenmin-range-reply-dust";

const PROVIDER = "massive-stocks";
const RANGE_FROM = "2026-09-01";
const RANGE_TO = "2026-10-31";
const pinnedZstd = () => "*** Zstandard CLI (64-bit) v1.5.7, by Yann Collet ***";
const ISO = () => "2026-10-10T06:30:00.000Z";

function security(symbol: string, status: SecurityMasterRecord["status"] = "ACTIVE"): SecurityMasterRecord {
  return {
    securityId: `sec_${symbol.toLowerCase()}`,
    currentSymbol: symbol,
    historicalSymbols: [],
    assetType: "STOCK",
    country: "US",
    exchange: "XNYS",
    firstSeenAt: "2024-01-01",
    status,
    tradable: true,
    providerIdentities: [],
    eligibility: "LEVEL_2",
    barCount: 100,
    lastUniverseSeenAt: "2026-10-09",
  };
}

const SECURITIES = ["AAA", "BBB", "CCC", "DDD"].map((s) => security(s));
/** Dollar volume per day: AAA > BBB > CCC > DDD. */
const DV: Record<string, number> = { AAA: 4000, BBB: 3000, CCC: 2000, DDD: 1000 };

function barsFor(sessions: readonly string[], dv: Record<string, number> = DV): LiquidityBar[] {
  return sessions.flatMap((sessionDate) =>
    Object.entries(dv).map(([symbol, value]) => ({
      securityId: `sec_${symbol.toLowerCase()}`,
      sessionDate,
      close: 10,
      volume: value / 10,
      revision: 0,
    })),
  );
}

/** One 10-minute Massive bar JSON for a UTC ISO time. */
const aggBar = (iso: string, price: number) =>
  `{"v":100,"vw":${price},"o":${price},"c":${price + 0.01},"h":${price + 0.02},"l":${price - 0.01},"t":${Date.parse(iso)},"n":3}`;
/** The first `count` regular-hours ten-minute bars on session D (EDT: from 13:30Z). Synthetic prices. */
const barsOnDay = (symbol: string, d: string, count: number) => {
  const base = symbol.charCodeAt(0);
  const open = Date.parse(`${d}T13:30:00Z`);
  return Array.from({ length: count }, (_, i) => aggBar(new Date(open + i * 600_000).toISOString(), base + i / 100));
};
/** All 39 regular-hours bars on a normal session D (the done-day rule needs every one). */
const dayBars = (symbol: string, d: string) => barsOnDay(symbol, d, 39);

function replyPages(symbol: string, securityId: string, from: string, to: string, bars: string[], fetchedAt = "2026-10-10T06:31:00.000Z"): TenMinuteRangeReply[] {
  const body = `{"ticker":"${symbol}","adjusted":false,"results":[${bars.join(",")}],"status":"OK","request_id":"SYN-${symbol}-${from}-${to}","count":${bars.length}}`;
  return [
    {
      page: 1,
      request: `/v2/aggs/ticker/${symbol}/range/10/minute/${from}/${to}?adjusted=false&sort=asc&limit=50000`,
      fetchedAt,
      body: new TextEncoder().encode(body),
      rangeFrom: from,
      rangeTo: to,
      securityId,
      symbol,
    },
  ];
}

/** Fake Massive for the daily step: records (symbol, from, to) per call. */
function dailyFetcher(calls: string[]) {
  return async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
    calls.push(`${sec.symbol}:${from}:${to}`);
    assert.equal(from, to, "daily step fetches exactly one session");
    return replyPages(sec.symbol, sec.securityId, from, to, dayBars(sec.symbol, from));
  };
}

function baseRun(store: MemoryObjectClient, calls: string[], overrides: Partial<Parameters<typeof runTenMinDailyLiquid>[0]> = {}) {
  return runTenMinDailyLiquid({
    store,
    securities: SECURITIES,
    provider: PROVIDER,
    n: 3,
    maxRequests: 100,
    lastCompletedSession: "2026-10-09",
    catchupSessions: 2,
    loadBars: async (sessions) => barsFor(sessions),
    nowIso: ISO,
    zstdVersionProbe: pinnedZstd,
    fetchPages: dailyFetcher(calls),
    ...overrides,
  });
}

test("TENMIN_DAILY_LIQUID_N and TENMIN_DAILY_MAX_REQUESTS: defaults, cap, strict parse", () => {
  assert.equal(parseTenMinDailyLiquidN(undefined), 500);
  assert.equal(parseTenMinDailyLiquidN("  "), 500);
  assert.equal(parseTenMinDailyLiquidN("1000"), 1000);
  assert.equal(parseTenMinDailyLiquidN("1"), 1);
  for (const bad of ["0", "1001", "abc", "5.5", "-3", "1e3"])
    assert.throws(() => parseTenMinDailyLiquidN(bad), /TENMIN_DAILY_LIQUID_N_INVALID/u);
  assert.equal(parseTenMinDailyMaxRequests(""), 720);
  assert.throws(() => parseTenMinDailyMaxRequests("2001"), /TENMIN_DAILY_MAX_REQUESTS_INVALID/u);
});

test("kill switch: anything but exactly 'true' does nothing; config is validated before any store or request", async () => {
  for (const value of [undefined, "", "TRUE", "1", "yes"]) {
    const summary = await runTenMinDailyFromEnv({ TENMIN_DAILY_ENABLED: value } as NodeJS.ProcessEnv);
    assert.equal(summary.status, "DISABLED");
  }
  await assert.rejects(
    runTenMinDailyFromEnv({ TENMIN_DAILY_ENABLED: "true", TENMIN_DAILY_LIQUID_N: "5000" } as NodeJS.ProcessEnv),
    /TENMIN_DAILY_LIQUID_N_INVALID/u,
  );
});

test("redispatch paused: TENMIN_AUTO_REDISPATCH false or unset skips with a reason and 0 requests (TENMIN_DAILY_ENABLED=true)", async () => {
  const realFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    throw new Error("no network in this test");
  }) as typeof fetch;
  try {
    const base = {
      TENMIN_DAILY_ENABLED: "true",
      MASSIVE_API_KEY: "dummy",
      // If the step went past the hold it would need R2 and fail here: the skip returns before it.
      PEACESTOCKS_REQUIRE_OBJECT_STORE: "1",
      GITHUB_ACTIONS: "true",
      GITHUB_TOKEN: "t",
      GITHUB_REPOSITORY: "PeaceG03/PeaceSTOCKS",
      GITHUB_WORKFLOW_REF: "PeaceG03/PeaceSTOCKS/.github/workflows/scanner.yml@refs/heads/main",
    };
    for (const value of [undefined, "false", "", "TRUE", "1"]) {
      const env = { ...base, ...(value === undefined ? {} : { TENMIN_AUTO_REDISPATCH: value }) } as NodeJS.ProcessEnv;
      const summary = await runTenMinDailyFromEnv(env);
      assert.equal(summary.status, "SKIPPED");
      assert.equal(summary.massiveRequests, 0);
      assert.equal(summary.reason, tenMinDailyRedispatchHold(env));
      assert.match(String(summary.reason), /^SKIP_REDISPATCH_PAUSED:TENMIN_AUTO_REDISPATCH=/u);
    }
    assert.equal(tenMinDailyRedispatchHold({} as NodeJS.ProcessEnv), "SKIP_REDISPATCH_PAUSED:TENMIN_AUTO_REDISPATCH=unset");
    assert.equal(tenMinDailyRedispatchHold({ TENMIN_AUTO_REDISPATCH: "false" } as NodeJS.ProcessEnv), 'SKIP_REDISPATCH_PAUSED:TENMIN_AUTO_REDISPATCH="false"');
    assert.equal(tenMinDailyRedispatchHold({ TENMIN_AUTO_REDISPATCH: "true" } as NodeJS.ProcessEnv), undefined);
    // "true" but the gap-refill hold lookup fails (no network): fail closed, held, 0 Massive requests.
    const held = await runTenMinDailyFromEnv({ ...base, TENMIN_AUTO_REDISPATCH: "true" } as NodeJS.ProcessEnv);
    assert.equal(held.status, "SKIPPED");
    assert.match(String(held.reason), /held:gap-refill/u);
    requests = 0;
    // Control: with "true" and no hold lookup (no token) the step goes on (missing R2 store, or a guard window).
    try {
      const { GITHUB_TOKEN: _t, ...noToken } = base;
      const ran = await runTenMinDailyFromEnv({ ...noToken, TENMIN_AUTO_REDISPATCH: "true" } as NodeJS.ProcessEnv);
      assert.equal(ran.status, "WAIT_GUARD_WINDOW");
    } catch (error) {
      assert.match(String(error), /OBJECT_STORE_REQUIRED/u);
    }
    assert.equal(requests, 0);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("sessions: trailing window is strictly before D and skips weekends/holidays; catch-up is oldest first", () => {
  assert.deepEqual(tradingSessionsBefore("2026-10-13", 2), ["2026-10-09", "2026-10-12"]);
  // 2026-11-26 is Thanksgiving (closed).
  assert.deepEqual(tradingSessionsBefore("2026-11-27", 2), ["2026-11-24", "2026-11-25"]);
  assert.deepEqual(tenMinDailyCatchupSessions("2026-10-09", 3), ["2026-10-07", "2026-10-08", "2026-10-09"]);
  assert.equal(tradingSessionsBefore("2026-10-13", 20).length, 20);
  assert.ok(tradingSessionsBefore("2026-10-13", 20).every((s) => s < "2026-10-13"));
});

test("selection: top N by trailing dollar volume, no lookahead, latest revision, ACTIVE only, ties by securityId", () => {
  const D = "2026-10-09";
  const trailing = tradingSessionsBefore(D, 3);
  const base = barsFor(trailing);
  const picked = selectTenMinDailyLiquidNames({ sessionDate: D, trailingSessions: trailing, bars: base, securities: SECURITIES, n: 2 });
  assert.deepEqual(picked.map((p) => [p.rank, p.symbol]), [[1, "AAA"], [2, "BBB"]]);
  assert.equal(picked[0]!.dollarVolume, 12000);
  assert.equal(picked[0]!.sessions, 3);

  // A huge DDD bar on D itself and after D must not change anything.
  const future: LiquidityBar[] = [
    { securityId: "sec_ddd", sessionDate: D, close: 1e6, volume: 1e6, revision: 0 },
    { securityId: "sec_ddd", sessionDate: "2026-10-12", close: 1e6, volume: 1e6, revision: 0 },
  ];
  assert.deepEqual(
    selectTenMinDailyLiquidNames({ sessionDate: D, trailingSessions: trailing, bars: [...base, ...future], securities: SECURITIES, n: 2 }),
    picked,
  );
  assert.throws(
    () => selectTenMinDailyLiquidNames({ sessionDate: D, trailingSessions: [...trailing, D], bars: base, securities: SECURITIES, n: 2 }),
    /TENMIN_DAILY_LOOKAHEAD/u,
  );

  // Latest revision wins: a revised CCC bar (revision 1) on one trailing day lifts CCC to the top.
  const revised: LiquidityBar[] = [...base, { securityId: "sec_ccc", sessionDate: trailing[0]!, close: 10, volume: 100_000, revision: 1 }];
  assert.equal(selectTenMinDailyLiquidNames({ sessionDate: D, trailingSessions: trailing, bars: revised, securities: SECURITIES, n: 1 })[0]!.symbol, "CCC");

  // Inactive names never selected; ties broken by securityId.
  const tie = barsFor(trailing, { AAA: 500, BBB: 500 });
  const withInactive = [security("AAA", "DELISTED"), security("BBB"), security("CCC")];
  assert.deepEqual(
    selectTenMinDailyLiquidNames({ sessionDate: D, trailingSessions: trailing, bars: tie, securities: withInactive, n: 5 }).map((p) => p.symbol),
    ["BBB"],
  );
  assert.deepEqual(
    selectTenMinDailyLiquidNames({ sessionDate: D, trailingSessions: trailing, bars: tie, securities: SECURITIES, n: 5 }).map((p) => p.symbol),
    ["AAA", "BBB"],
  );
});

test("daily-bars loader reads each month once and keeps only the wanted sessions", async () => {
  const store = new MemoryObjectClient();
  const row = (sid: string, d: string, close: number, volume: number, revision = 0) =>
    JSON.stringify({ securityId: sid, sessionDate: d, close, volume, revision, open: 1, high: 1, low: 1 });
  await store.put("permanent/daily-bars/2026-09.jsonl", new TextEncoder().encode([row("a", "2026-09-30", 2, 3), row("a", "2026-09-29", 9, 9)].join("\n") + "\n"));
  await store.put("permanent/daily-bars/2026-10.jsonl", new TextEncoder().encode([row("a", "2026-10-01", 4, 5, 1), "not json"].join("\n") + "\n"));
  let gets = 0;
  const counting = { get: async (key: string) => ((gets += 1), store.get(key)) };
  const load = dailyBarsLoader(counting);
  const rows = await load(["2026-09-30", "2026-10-01"]);
  assert.deepEqual(rows, [
    { securityId: "a", sessionDate: "2026-09-30", close: 2, volume: 3, revision: 0 },
    { securityId: "a", sessionDate: "2026-10-01", close: 4, volume: 5, revision: 1 },
  ]);
  await load(["2026-10-01"]);
  assert.equal(gets, 2);
});

test("run: oldest session first, rank order, one request per name, same range format + rd-origin, budget then catch-up, then idempotent", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  const first = await baseRun(store, calls, { maxRequests: 4 });
  assert.deepEqual(calls, ["AAA:2026-10-08:2026-10-08", "BBB:2026-10-08:2026-10-08", "CCC:2026-10-08:2026-10-08", "AAA:2026-10-09:2026-10-09"]);
  assert.equal(first.massiveRequests, 4);
  assert.equal(first.budgetStop, true);
  assert.equal(first.estimatedKeyMinutes, Math.round(((4 * 12.5) / 60) * 10) / 10);
  assert.deepEqual(first.sessions.map((s) => [s.sessionDate, s.status, s.stored]), [["2026-10-08", "COMPLETE", 3], ["2026-10-09", "PARTIAL", 1]]);

  const key = tenMinRangeFileKey(RANGE_FROM, RANGE_TO, "sec_aaa", "AAA", "2026-10-08", "2026-10-08", 1);
  const head = await store.head(key);
  assert.ok(head, "stored under the chain's range folder and file name");
  assert.equal(head!.metadata["rd-origin"], TENMIN_DAILY_CLOSE_ORIGIN);
  assert.equal(head!.metadata["rd-range-from"], RANGE_FROM);
  assert.equal(head!.metadata["rd-fetch-from"], "2026-10-08");
  assert.equal(head!.metadata["rd-fetch-to"], "2026-10-08");
  const index = await readTenMinDailyIndex(store, "2026-10-09");
  assert.equal(tenMinDailyIndexKey("2026-10-09"), `permanent/tenmin-reply-dust/${RANGE_FROM}_${RANGE_TO}/daily/2026-10-09.json`);
  assert.deepEqual(index!.selected.map((s) => s.symbol), ["AAA", "BBB", "CCC"]);
  assert.deepEqual(index!.rule.trailingSessions, tradingSessionsBefore("2026-10-09", 20));

  calls.length = 0;
  const second = await baseRun(store, calls, { maxRequests: 4 });
  assert.deepEqual(calls, ["BBB:2026-10-09:2026-10-09", "CCC:2026-10-09:2026-10-09"]);
  assert.equal(second.budgetStop, undefined);
  assert.ok(second.sessions.every((s) => s.status === "COMPLETE"));

  const bytesBefore = await store.get(key);
  calls.length = 0;
  const third = await baseRun(store, calls);
  assert.deepEqual(calls, []);
  assert.equal(third.massiveRequests, 0);
  assert.deepEqual(await store.get(key), bytesBefore, "never rewritten");
});

test("selection is frozen per session: a resumed run fetches the names chosen first even if later bars change the ranking", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  await baseRun(store, calls, { maxRequests: 1, catchupSessions: 1, n: 2 });
  assert.deepEqual(calls, ["AAA:2026-10-09:2026-10-09"]);
  calls.length = 0;
  const flipped = { AAA: 1, BBB: 1, CCC: 1, DDD: 1e9 };
  const run = await baseRun(store, calls, { catchupSessions: 1, n: 2, loadBars: async (s) => barsFor(s, flipped) });
  assert.deepEqual(calls, ["BBB:2026-10-09:2026-10-09"]);
  assert.equal(run.sessions[0]!.status, "COMPLETE");
});

test("idempotent: an object already stored is verified and adopted (no request); an unverifiable one is reported and never overwritten", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  // AAA's 10-09 object exists (e.g. index lost); BBB's 10-09 key holds junk.
  await baseRun(store, calls, { catchupSessions: 1, n: 1 });
  await store.put(tenMinDailyIndexKey("2026-10-09"), new TextEncoder().encode("{}"));
  const fresh = new MemoryObjectClient();
  for (const k of await store.list("permanent/tenmin-reply-dust/")) {
    if (k.endsWith(".json")) continue;
    await fresh.put(k, (await store.get(k))!, (await store.head(k))!.metadata);
  }
  const junkKey = tenMinRangeFileKey(RANGE_FROM, RANGE_TO, "sec_bbb", "BBB", "2026-10-09", "2026-10-09", 1);
  await fresh.put(junkKey, new Uint8Array([1, 2, 3]), { "rd-page-count": "1" });
  calls.length = 0;
  const run = await baseRun(fresh, calls, { catchupSessions: 1, n: 3 });
  assert.deepEqual(calls, ["CCC:2026-10-09:2026-10-09"]);
  assert.equal(run.sessions[0]!.adoptedThisRun, 1);
  assert.equal(run.sessions[0]!.gaps, 1);
  assert.deepEqual(await fresh.get(junkKey), new Uint8Array([1, 2, 3]));
  const index = await readTenMinDailyIndex(fresh, "2026-10-09");
  assert.deepEqual(index!.gaps.map((g) => [g.symbol, g.reason]), [["BBB", "TENMIN_DAILY_OBJECT_UNVERIFIED"]]);
  assert.equal(index!.stored.find((s) => s.securityId === "sec_aaa")?.adopted, true);
});

test("a corrupt index fails the run instead of re-selecting", async () => {
  const store = new MemoryObjectClient();
  await baseRun(store, [], { catchupSessions: 1, n: 1 });
  const key = tenMinDailyIndexKey("2026-10-09");
  const text = new TextDecoder().decode((await store.get(key))!).replace('"AAA"', '"ZZZ"');
  await store.put(key, new TextEncoder().encode(text));
  await assert.rejects(baseRun(store, [], { catchupSessions: 1 }), /TENMIN_DAILY_INDEX_CHECKSUM_MISMATCH/u);
});

test("sealed range: the chain owns those sessions, the daily step skips them with zero requests", async () => {
  const store = new MemoryObjectClient();
  await store.put(tenMinRangeManifestKey(RANGE_FROM, RANGE_TO), new TextEncoder().encode("{}"));
  const calls: string[] = [];
  const run = await baseRun(store, calls);
  assert.deepEqual(calls, []);
  assert.deepEqual(run.sessions.map((s) => s.status), ["SKIPPED_RANGE_SEALED", "SKIPPED_RANGE_SEALED"]);
});

test("yield: stops between names (never mid-name), keeps what was stored, resumes later", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  let checks = 0;
  const run = await baseRun(store, calls, {
    catchupSessions: 1,
    shouldYield: async () => (++checks > 1 ? "SCAN_GUARD_WINDOW:test" : undefined),
  });
  assert.equal(run.yielded, "SCAN_GUARD_WINDOW:test");
  assert.deepEqual(calls, ["AAA:2026-10-09:2026-10-09"]);
  assert.equal((await readTenMinDailyIndex(store, "2026-10-09"))!.stored.length, 1);
  calls.length = 0;
  await baseRun(store, calls, { catchupSessions: 1 });
  assert.deepEqual(calls, ["BBB:2026-10-09:2026-10-09", "CCC:2026-10-09:2026-10-09"]);
});

test("outage: 5 network/5xx failures in a row stop the run; a 404-style failure is a retried gap", async () => {
  const store = new MemoryObjectClient();
  let n = 0;
  const outage = await baseRun(store, [], {
    n: 3,
    catchupSessions: 2,
    fetchPages: async () => {
      n += 1;
      throw new Error("MASSIVE_HTTP_503");
    },
  });
  assert.equal(n, 5);
  assert.match(outage.outageStop ?? "", /^MASSIVE_OUTAGE:MASSIVE_HTTP_503/u);
  const calls: string[] = [];
  const fetcher = dailyFetcher(calls);
  const gapRun = await baseRun(new MemoryObjectClient(), calls, {
    catchupSessions: 1,
    fetchPages: async (sec, from, to) => {
      if (sec.symbol === "BBB") throw new Error("MASSIVE_HTTP_404");
      return fetcher(sec, from, to);
    },
  });
  assert.equal(gapRun.sessions[0]!.gaps, 1);
  // Done-day rule: a gap is not a saved stock, so the day is not done and catch-up re-runs it.
  assert.equal(gapRun.sessions[0]!.status, "PARTIAL");
});

test("yield reason: guard windows, deadline, waiting scheduled scan only (history, restarter and the daily run itself do not preempt)", async () => {
  const live = { SCANNER_MANUAL_ONLY: "false" } as NodeJS.ProcessEnv;
  assert.match((await tenMinDailyYieldReason({ now: () => new Date("2026-10-13T05:20:00Z"), env: live })) ?? "", /^SCAN_GUARD_WINDOW/u);
  assert.match((await tenMinDailyYieldReason({ now: () => new Date("2026-10-13T09:15:00Z"), env: live })) ?? "", /^SCAN_GUARD_WINDOW/u);
  assert.equal(await tenMinDailyYieldReason({ now: () => new Date("2026-10-13T06:15:00Z"), env: live }), undefined);
  // Default manual-only (unset / true) does not yield on the clock; schedules are off.
  for (const env of [{}, { SCANNER_MANUAL_ONLY: "true" }, { SCANNER_MANUAL_ONLY: "TRUE" }] as NodeJS.ProcessEnv[]) {
    assert.equal(await tenMinDailyYieldReason({ now: () => new Date("2026-10-13T05:20:00Z"), env }), undefined);
    assert.equal(await tenMinDailyYieldReason({ now: () => new Date("2026-10-13T09:15:00Z"), env }), undefined);
  }
  assert.match(
    (await tenMinDailyYieldReason({ now: () => new Date("2026-10-13T07:00:00Z"), env: {}, deadlineMs: Date.parse("2026-10-13T07:00:00Z") })) ?? "",
    /^TIME_BUDGET/u,
  );
  const env = {
    GITHUB_TOKEN: "t",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/scanner.yml@refs/heads/main",
    GITHUB_RUN_ID: "1",
  } as NodeJS.ProcessEnv;
  const runs = (list: object[]) => async () => new Response(JSON.stringify({ workflow_runs: list }), { status: 200 });
  const at = () => new Date("2026-10-13T07:00:00Z");
  const others = [
    { id: 1, status: "in_progress", event: "schedule", display_title: "Scanner tenmin daily" },
    { id: 2, status: "queued", event: "workflow_dispatch", display_title: "Scanner" },
    { id: 3, status: "in_progress", event: "schedule", display_title: "Scanner restarter" },
    { id: 4, status: "completed", event: "schedule", display_title: "Scanner" },
  ];
  assert.equal(await tenMinDailyYieldReason({ now: at, env, fetchImpl: runs(others) as typeof fetch }), undefined);
  assert.equal(
    await tenMinDailyYieldReason({
      now: at,
      env,
      fetchImpl: runs([...others, { id: 5, status: "pending", event: "schedule", display_title: "Scanner" }]) as typeof fetch,
    }),
    "SCAN_RUN_WAITING:5:pending",
  );
  assert.match(
    (await tenMinDailyYieldReason({ now: at, env, fetchImpl: (async () => new Response("", { status: 500 })) as typeof fetch })) ?? "",
    /^SCAN_CHECK_FAILED/u,
  );
});

function ohlcv(bars: readonly CanonicalTenMinuteBar[]) {
  return bars.map((b) => [b.intervalIndex, b.state, b.open, b.high, b.low, b.close, b.volume, b.vwap, b.sourceTimestamp]);
}

test("history chain reuse: chain fetches its full span once, daily objects are superseded (kept), one consistent series, no gap/overlap", async () => {
  const root = await mkdtemp(join(tmpdir(), "tenmin-daily-chain-"));
  try {
    const store = new MemoryObjectClient();
    const dailyCalls: string[] = [];
    // Daily step stores 10-08 and 10-09 for the top 2 (AAA, BBB).
    await baseRun(store, dailyCalls, { n: 2 });
    assert.equal(dailyCalls.length, 4);

    // Before the range seals, readers get the daily objects.
    const before = await readTenMinSecurityDay(store, "sec_aaa", "2026-10-08");
    assert.equal(before.source, "daily");
    assert.ok(before.bars.some((b) => b.state !== "NO_TRADE" && b.close !== undefined));
    assert.deepEqual(await readTenMinSecurityDay(store, "sec_ccc", "2026-10-08"), { source: "none", bars: [] });

    const dailyKeys = (await store.list(`permanent/tenmin-reply-dust/${RANGE_FROM}_${RANGE_TO}/`)).filter((k) => k.endsWith(".rdust"));
    const dailyBytes = new Map(await Promise.all(dailyKeys.map(async (k) => [k, await store.get(k)] as const)));

    // The chain later works the closed range. AAA: full span (its first..last stored session).
    // BBB: its only planned span is exactly 10-09 (e.g. listed that day) = the daily identity.
    const chainCalls: string[] = [];
    const fullAaa = ["2026-09-01", "2026-10-08", "2026-10-09", "2026-10-30"].flatMap((d) => dayBars("AAA", d));
    const result = await writeTenMinRangeReplyDust({
      store,
      root,
      provider: PROVIDER,
      from: RANGE_FROM,
      to: RANGE_TO,
      fetches: [
        { securityId: "sec_aaa", symbol: "AAA", fetchFrom: "2026-09-01", fetchTo: "2026-10-30" },
        { securityId: "sec_bbb", symbol: "BBB", fetchFrom: "2026-10-09", fetchTo: "2026-10-09" },
      ],
      zstdVersionProbe: pinnedZstd,
      now: ISO,
      fetchPages: async (sec, from, to) => {
        chainCalls.push(`${sec.symbol}:${from}:${to}`);
        return replyPages(sec.symbol, sec.securityId, from, to, fullAaa, "2026-11-02T03:00:00.000Z");
      },
    });
    assert.deepEqual(chainCalls, ["AAA:2026-09-01:2026-10-30"], "one request for AAA; BBB reused the daily object");
    assert.equal(result.sealed, true);
    assert.equal(result.massiveRequests, 1);
    assert.equal(result.fetchesResumed, 1);

    const manifest = await readTenMinRangeManifest(store, RANGE_FROM, RANGE_TO);
    const spans = manifest!.securities.map((s) => [s.securityId, s.fetches.map((f) => `${f.fetchFrom}_${f.fetchTo}`)]);
    assert.deepEqual(spans, [
      ["sec_aaa", ["2026-09-01_2026-10-30"]],
      ["sec_bbb", ["2026-10-09_2026-10-09"]],
    ]);

    // After the seal every read comes from the range manifest; values equal the daily ones (same
    // replies), and every session is served once (readRangeSecurityDay refuses overlaps).
    for (const d of ["2026-10-08", "2026-10-09"]) {
      const daily = await (async () => {
        const copy = new MemoryObjectClient();
        for (const k of await store.list("permanent/tenmin-reply-dust/")) {
          if (k.endsWith("manifest.json") || k.includes("/entries-")) continue;
          await copy.put(k, (await store.get(k))!, (await store.head(k))!.metadata);
        }
        return readTenMinSecurityDay(copy, "sec_aaa", d);
      })();
      const after = await readTenMinSecurityDay(store, "sec_aaa", d);
      assert.equal(daily.source, "daily");
      assert.equal(after.source, "range");
      assert.deepEqual(ohlcv(after.bars), ohlcv(daily.bars));
    }
    assert.equal((await readTenMinSecurityDay(store, "sec_bbb", "2026-10-09")).source, "range");
    assert.ok((await readTenMinSecurityDay(store, "sec_aaa", "2026-10-30")).bars.some((b) => b.close !== undefined));

    // Daily objects are never deleted or rewritten.
    for (const [k, bytes] of dailyBytes) assert.deepEqual(await store.get(k), bytes);

    // The entries rebuild (read-only fallback) never keeps a daily-close object: AAA's are
    // superseded by the chain fetch, but BBB's (one reused by the chain, one not covered) cannot be
    // resolved from a listing, so the rebuild fails closed.
    await assert.rejects(
      rebuildTenMinRangeEntriesFromStore(store, RANGE_FROM, RANGE_TO),
      /^Error: TENMIN_DAILY_IN_RANGE_UNRESOLVED:2026-09-01_2026-10-31:2:/u,
    );

    // After the seal the daily step leaves the range alone.
    dailyCalls.length = 0;
    const later = await baseRun(store, dailyCalls, { n: 2 });
    assert.deepEqual(dailyCalls, []);
    assert.ok(later.sessions.every((s) => s.status === "SKIPPED_RANGE_SEALED"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("history yields to a working daily run but not to a switched-off daily tick", async () => {
  const { scanYieldReason, TENMIN_DAILY_OFF_RUN_NAME } = await import("./scan-yield");
  const env = {
    GITHUB_TOKEN: "t",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_WORKFLOW_REF: "o/r/.github/workflows/scanner.yml@refs/heads/main",
    GITHUB_RUN_ID: "1",
  } as NodeJS.ProcessEnv;
  const runs = (list: object[]) => (async () => new Response(JSON.stringify({ workflow_runs: list }), { status: 200 })) as typeof fetch;
  const now = () => new Date("2026-10-13T07:00:00Z");
  assert.equal(
    await scanYieldReason({ now, env, fetchImpl: runs([{ id: 2, status: "in_progress", event: "schedule", display_title: TENMIN_DAILY_OFF_RUN_NAME }]) }),
    undefined,
  );
  assert.equal(
    await scanYieldReason({ now, env, fetchImpl: runs([{ id: 3, status: "pending", event: "schedule", display_title: "Scanner tenmin daily" }]) }),
    "SCAN_RUN_WAITING:3:schedule:pending",
  );
});

test("workflow: tenmin_daily job is kill-switched, in the R2 writer group, reads the queue, and runs the daily step", async () => {
  const { readFileSync } = await import("node:fs");
  const yml = readFileSync(new URL("../.github/workflows/scanner.yml", import.meta.url), "utf8");
  const job = yml.slice(yml.indexOf("\n  tenmin_daily:\n"), yml.indexOf("\n  # Hourly ten-minute history restarter"));
  assert.ok(job.includes("if: ${{ vars.TENMIN_DAILY_ENABLED == 'true' && ((github.event_name == 'schedule' && (github.event.schedule == '20 6 * * 2-6' || github.event.schedule == '20 10 * * 2-6')) || (github.event_name == 'workflow_dispatch' && github.event.inputs.mode == 'tenmin_daily')) }}"));
  for (const line of [
    "actions: read",
    "contents: read",
    "timeout-minutes: 170",
    'PEACESTOCKS_REQUIRE_OBJECT_STORE: "1"',
    "TENMIN_DAILY_LIQUID_N: ${{ vars.TENMIN_DAILY_LIQUID_N }}",
    "TENMIN_DAILY_MAX_REQUESTS: ${{ vars.TENMIN_DAILY_MAX_REQUESTS }}",
    "run: pnpm exec tsx src/tenmin-daily-liquid.ts",
    "~/.local/zstd-1.5.7/bin/zstd --version",
  ])
    assert.ok(job.includes(line), line);
  assert.ok(!job.includes("concurrency:"), "uses the workflow-level writer group (no job-level override)");
  assert.ok(!job.includes("actions: write"), "never dispatches anything");
  assert.ok(yml.includes("          - tenmin_daily\n"), "manual mode option");
  // 155 min default budget from 06:20Z ends before the 09:15Z guard window.
  const { TENMIN_DAILY_DEFAULT_BUDGET_MS } = await import("./tenmin-daily-liquid");
  assert.ok(Date.parse("2026-10-13T06:20:00Z") + TENMIN_DAILY_DEFAULT_BUDGET_MS < Date.parse("2026-10-13T09:15:00Z"));
  assert.ok(TENMIN_DAILY_DEFAULT_BUDGET_MS < 170 * 60_000, "budget ends before the job timeout");
});

async function sealedRangeWithDaily(plan: Array<{ securityId: string; symbol: string; fetchFrom: string; fetchTo: string }>, root: string) {
  const store = new MemoryObjectClient();
  await baseRun(store, [], { n: 2 }); // daily files: AAA + BBB on 10-08 and 10-09
  const chainBars = (symbol: string) =>
    ["2026-09-01", "2026-10-08", "2026-10-09", "2026-10-30"].flatMap((d) => dayBars(symbol, d).map((b) => b.replace('"v":100', '"v":777')));
  await writeTenMinRangeReplyDust({
    store,
    root,
    provider: PROVIDER,
    from: RANGE_FROM,
    to: RANGE_TO,
    fetches: plan,
    zstdVersionProbe: pinnedZstd,
    now: ISO,
    fetchPages: async (sec, from, to) => replyPages(sec.symbol, sec.securityId, from, to, chainBars(sec.symbol), "2026-11-02T03:00:00.000Z"),
  });
  // Make the range index unreadable: corrupt the entries object the compact manifest points at.
  const compact = parseTenMinRangeCompactManifest((await store.get(tenMinRangeManifestKey(RANGE_FROM, RANGE_TO)))!);
  await store.put(compact.entriesKey, new Uint8Array([0, 1, 2, 3]));
  return store;
}

test("unreadable range index + overlapping daily file: rebuild takes the range data, readers fail closed, never the daily file", async () => {
  const root = await mkdtemp(join(tmpdir(), "tenmin-daily-fallback-"));
  try {
    const plan = ["AAA", "BBB"].map((symbol) => ({
      securityId: `sec_${symbol.toLowerCase()}`,
      symbol,
      fetchFrom: "2026-09-01",
      fetchTo: "2026-10-30",
    }));
    const store = await sealedRangeWithDaily(plan, root);
    // Fallback rebuild: only the chain fetches; all four daily files are superseded.
    const loaded = await loadTenMinRangeEntries(store, RANGE_FROM, RANGE_TO);
    assert.equal(loaded.usedFallback, true);
    assert.deepEqual(
      [...new Set(loaded.records.map((r) => `${r.securityId}:${r.fetchFrom}_${r.fetchTo}`))],
      ["sec_aaa:2026-09-01_2026-10-30", "sec_bbb:2026-09-01_2026-10-30"],
    );
    assert.ok(loaded.warnings.includes("TENMIN_DAILY_SUPERSEDED:4"));
    assert.doesNotThrow(() => assertNoOverlappingTenMinRangeStoredFetches(loaded.records));
    // Every key the fallback hands out is a chain object, never a daily-close one.
    for (const key of loaded.keys) assert.equal((await store.head(key))!.metadata["rd-origin"], undefined, key);
    // Readers never serve the daily file for a covered session: the sealed range is unreadable, so they fail closed.
    for (const d of ["2026-10-08", "2026-10-09"])
      await assert.rejects(readTenMinSecurityDay(store, "sec_aaa", d), /TENMIN_MANIFEST_V2_ENTRIES_UNREADABLE/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unreadable range index + a daily file no chain fetch covers: rebuild fails closed (no mixed result)", async () => {
  const root = await mkdtemp(join(tmpdir(), "tenmin-daily-fallback2-"));
  try {
    // BBB's chain span stops before 10-08, so its two daily files are not covered.
    const store = await sealedRangeWithDaily(
      [
        { securityId: "sec_aaa", symbol: "AAA", fetchFrom: "2026-09-01", fetchTo: "2026-10-30" },
        { securityId: "sec_bbb", symbol: "BBB", fetchFrom: "2026-09-01", fetchTo: "2026-10-07" },
      ],
      root,
    );
    await assert.rejects(loadTenMinRangeEntries(store, RANGE_FROM, RANGE_TO), /TENMIN_DAILY_IN_RANGE_UNRESOLVED:2026-09-01_2026-10-31:2:sec_bbb:BBB:2026-10-08/u);
    await assert.rejects(readTenMinSecurityDay(store, "sec_bbb", "2026-10-08"), /TENMIN_DAILY_IN_RANGE_UNRESOLVED/u);
    await assert.rejects(readTenMinSecurityDay(store, "sec_aaa", "2026-10-08"), /TENMIN_DAILY_IN_RANGE_UNRESOLVED/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readable range index: the reader returns the range data for a session the daily step also stored", async () => {
  const root = await mkdtemp(join(tmpdir(), "tenmin-daily-fallback3-"));
  try {
    const store = new MemoryObjectClient();
    await baseRun(store, [], { n: 1, catchupSessions: 1 });
    const daily = await readTenMinSecurityDay(store, "sec_aaa", "2026-10-09");
    await writeTenMinRangeReplyDust({
      store,
      root,
      provider: PROVIDER,
      from: RANGE_FROM,
      to: RANGE_TO,
      fetches: [{ securityId: "sec_aaa", symbol: "AAA", fetchFrom: "2026-09-01", fetchTo: "2026-10-30" }],
      zstdVersionProbe: pinnedZstd,
      now: ISO,
      fetchPages: async (sec, from, to) =>
        replyPages(sec.symbol, sec.securityId, from, to, dayBars("AAA", "2026-10-09").map((b) => b.replace('"v":100', '"v":777'))),
    });
    const after = await readTenMinSecurityDay(store, "sec_aaa", "2026-10-09");
    assert.equal(after.source, "range");
    assert.ok(after.bars.some((b) => b.volume === 777), "range data");
    assert.ok(!after.bars.some((b) => b.volume === 100), "never the daily file's values");
    assert.ok(daily.bars.some((b) => b.volume === 100));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("liquidRequiresObjectStore: only unset/\"\"/0/1; a typo throws instead of turning the requirement off", async () => {
  const { liquidRequiresObjectStore } = await import("./tenmin-daily-liquid");
  assert.equal(liquidRequiresObjectStore(undefined), false);
  assert.equal(liquidRequiresObjectStore("0"), false);
  assert.equal(liquidRequiresObjectStore("1"), true);
  for (const bad of ["true", "yes", "2"])
    assert.throws(() => liquidRequiresObjectStore(bad), /PEACESTOCKS_REQUIRE_OBJECT_STORE_INVALID/u, bad);
});

test("done-day: a stock short of 39 bars keeps the day open; catch-up re-runs it until its bars are saved", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  let bbbBars = 30;
  const fetchPages = async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
    calls.push(`${sec.symbol}:${from}:${to}`);
    return replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, sec.symbol === "BBB" ? bbbBars : 39));
  };
  const first = await baseRun(store, calls, { catchupSessions: 1, fetchPages });
  assert.equal(first.sessions[0]!.status, "PARTIAL", "BBB has 30 of 39 bars");
  assert.equal(first.sessions[0]!.shortNames, 1);
  assert.equal(first.sessions[0]!.expectedBars, 39);
  let index = await readTenMinDailyIndex(store, "2026-10-09");
  assert.equal(index!.done, undefined);
  assert.equal(index!.notDoneRuns, 1);
  assert.equal(index!.stored.find((e) => e.securityId === "sec_bbb")?.bars, 30);

  // Re-run: only the short stock is fetched again; a reply with no more bars is not written.
  calls.length = 0;
  const bbbKey = tenMinRangeFileKey(RANGE_FROM, RANGE_TO, "sec_bbb", "BBB", "2026-10-09", "2026-10-09", 1);
  const shortBytes = await store.get(bbbKey);
  const second = await baseRun(store, calls, { catchupSessions: 1, fetchPages });
  assert.deepEqual(calls, ["BBB:2026-10-09:2026-10-09"]);
  assert.equal(second.sessions[0]!.status, "PARTIAL");
  assert.deepEqual(await store.get(bbbKey), shortBytes, "same-size reply does not replace the stored one");
  assert.equal((await readTenMinDailyIndex(store, "2026-10-09"))!.notDoneRuns, 2);

  // The provider now has every bar: the day is done.
  bbbBars = 39;
  calls.length = 0;
  const third = await baseRun(store, calls, { catchupSessions: 1, fetchPages });
  assert.deepEqual(calls, ["BBB:2026-10-09:2026-10-09"]);
  assert.equal(third.sessions[0]!.status, "COMPLETE");
  assert.equal(third.sessions[0]!.refetchedThisRun, 1);
  index = await readTenMinDailyIndex(store, "2026-10-09");
  assert.equal(index!.done?.expectedBars, 39);
  assert.equal(index!.stored.find((e) => e.securityId === "sec_bbb")?.bars, 39);

  // Done days are not re-run.
  calls.length = 0;
  const fourth = await baseRun(store, calls, { catchupSessions: 1, fetchPages });
  assert.deepEqual(calls, []);
  assert.equal(fourth.sessions[0]!.status, "COMPLETE");
});

test("done-day: all ten-minute bars without the daily bars saved is not done; it finishes once the daily bars land", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  // Ranking bars exist for earlier sessions, but the session's own daily bars are not saved yet.
  const noDailyForD = async (sessions: readonly string[]) => barsFor(sessions.filter((s) => s !== "2026-10-09"));
  const first = await baseRun(store, calls, { catchupSessions: 1, loadBars: noDailyForD });
  assert.equal(first.sessions[0]!.status, "WAITING_DAILY_BARS");
  assert.equal(first.sessions[0]!.missingDailyBars, 3);
  assert.equal((await readTenMinDailyIndex(store, "2026-10-09"))!.done, undefined);
  calls.length = 0;
  const second = await baseRun(store, calls, { catchupSessions: 1 });
  assert.deepEqual(calls, [], "no Massive request: only the daily bars were missing");
  assert.equal(second.sessions[0]!.status, "COMPLETE");
  assert.ok((await readTenMinDailyIndex(store, "2026-10-09"))!.done);
});

test("done-day: a half day is done at 21 bars", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  // 2026-11-27 is the NYSE half day after Thanksgiving (EST: open 14:30Z).
  const fetchPages = async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
    calls.push(`${sec.symbol}:${from}`);
    const open = Date.parse(`${from}T14:30:00Z`);
    const bars = Array.from({ length: 21 }, (_, i) => aggBar(new Date(open + i * 600_000).toISOString(), 50 + i / 100));
    return replyPages(sec.symbol, sec.securityId, from, to, bars);
  };
  const run = await baseRun(store, calls, { lastCompletedSession: "2026-11-27", catchupSessions: 1, fetchPages });
  assert.equal(run.sessions[0]!.sessionDate, "2026-11-27");
  assert.equal(run.sessions[0]!.expectedBars, 21);
  assert.equal(run.sessions[0]!.status, "COMPLETE");
});

test("history hold: a failed day holds the chain until that day itself is stored or STUCK_SHORT, not when a later day is done", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  let shortBars = 12;
  const short = async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
    calls.push(`${sec.symbol}:${from}`);
    return replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, from === "2026-10-08" ? shortBars : 39));
  };
  assert.equal(await tenMinDailyHistoryHold(store, { lastCompletedSession: "2026-10-08", catchupSessions: 2 }), undefined, "nothing tried yet");
  await baseRun(store, calls, { lastCompletedSession: "2026-10-08", catchupSessions: 1, fetchPages: short });
  assert.equal(await tenMinDailyHistoryHold(store, { lastCompletedSession: "2026-10-08", catchupSessions: 2 }), "2026-10-08");
  // 10-09 is a later session and gets done: the chain stays held on 10-08.
  await baseRun(store, calls, { lastCompletedSession: "2026-10-09", catchupSessions: 2, fetchPages: short });
  assert.equal((await readTenMinDailyIndex(store, "2026-10-08"))!.done, undefined);
  assert.ok((await readTenMinDailyIndex(store, "2026-10-09"))!.done);
  assert.equal(await tenMinDailyHistoryHold(store, { lastCompletedSession: "2026-10-09", catchupSessions: 2 }), "2026-10-08");
  // 10-08 itself gets every bar: unblocked.
  shortBars = 39;
  const run = await baseRun(store, calls, { lastCompletedSession: "2026-10-09", catchupSessions: 2, fetchPages: short });
  assert.equal(run.sessions.find((s) => s.sessionDate === "2026-10-08")!.status, "COMPLETE");
  assert.equal(await tenMinDailyHistoryHold(store, { lastCompletedSession: "2026-10-09", catchupSessions: 2 }), undefined);
  // Outside the window it never blocks.
  assert.equal(await tenMinDailyHistoryHold(new MemoryObjectClient(), { lastCompletedSession: "2026-10-09", catchupSessions: 2 }), undefined);
});

test("history hold: a day that leaves the window not done is recorded STUCK_SHORT (no longer retried, never full)", async () => {
  const store = new MemoryObjectClient();
  const short = async (sec: { securityId: string; symbol: string }, from: string, to: string) =>
    replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, from === "2026-10-08" ? 12 : 39));
  await baseRun(store, [], { lastCompletedSession: "2026-10-08", catchupSessions: 1, fetchPages: short });
  // Next run's window is only 10-09: 10-08 left it after 1 failed pass.
  const next = await baseRun(store, [], { lastCompletedSession: "2026-10-09", catchupSessions: 1, fetchPages: short });
  assert.deepEqual(next.warnings.filter((w) => w.startsWith("TENMIN_DAILY_STUCK_SHORT")), ["TENMIN_DAILY_STUCK_SHORT_LEFT_WINDOW:2026-10-08:36/117"]);
  const index = (await readTenMinDailyIndex(store, "2026-10-08"))!;
  assert.equal(index.done, undefined);
  assert.deepEqual([index.stuckShort?.status, index.stuckShort?.reason, index.stuckShort?.passes, index.stuckShort?.dayBars], ["STUCK_SHORT", "LEFT_WINDOW", 1, "36/117"]);
});

/** Rewrite a stored index into main's pre-rule shape (no done, no counts, entries without bars). */
async function toPreRule(store: MemoryObjectClient, sessionDate: string): Promise<void> {
  const { sha256Hex } = await import("./intraday-reply-dust");
  const index = (await readTenMinDailyIndex(store, sessionDate))!;
  const { checksum: _c, done: _d, notDoneRuns: _n, shortNames: _s, missingDailyBars: _m, dayBars: _b, shortStocks: _ss, dailyBars: _db, stuckShort: _st, doneRule: _r, ...body } = index;
  const legacy = { ...body, stored: body.stored.map(({ securityId, fetch }) => ({ securityId, fetch })) };
  const enc = new TextEncoder();
  await store.put(tenMinDailyIndexKey(sessionDate), enc.encode(JSON.stringify({ ...legacy, checksum: sha256Hex(enc.encode(JSON.stringify(legacy))) })));
}

test("B1: a pre-rule full index is never stamped STUCK_SHORT when it leaves the window", async () => {
  const store = new MemoryObjectClient();
  await baseRun(store, [], { lastCompletedSession: "2026-10-08", catchupSessions: 1 });
  await toPreRule(store, "2026-10-08");
  assert.equal((await readTenMinDailyIndex(store, "2026-10-08"))!.done, undefined, "main's shape: no done field");
  const next = await baseRun(store, [], { lastCompletedSession: "2026-10-09", catchupSessions: 1 });
  assert.deepEqual(next.warnings.filter((w) => w.startsWith("TENMIN_DAILY_STUCK_SHORT")), []);
  assert.equal((await readTenMinDailyIndex(store, "2026-10-08"))!.stuckShort, undefined, "never stamped 0/N");
});

test("B1: every tracked unfinished day older than the window is stamped LEFT_WINDOW, not only the 10 before it", async () => {
  const store = new MemoryObjectClient();
  const short = async (sec: { securityId: string; symbol: string }, from: string, to: string) =>
    replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, from === "2026-10-08" ? 12 : 39));
  await baseRun(store, [], { lastCompletedSession: "2026-10-08", catchupSessions: 1, fetchPages: short });
  // The daily step was off for weeks: the next run is 25 sessions later.
  const next = await baseRun(store, [], { lastCompletedSession: "2026-11-12", catchupSessions: 1, fetchPages: short });
  assert.deepEqual(next.warnings.filter((w) => w.startsWith("TENMIN_DAILY_STUCK_SHORT")), ["TENMIN_DAILY_STUCK_SHORT_LEFT_WINDOW:2026-10-08:36/117"]);
  assert.equal((await readTenMinDailyIndex(store, "2026-10-08"))!.stuckShort?.reason, "LEFT_WINDOW");
});

test("NO_SELECTION: a day with no stock to select writes a marker, and the seal guard does not wait on it", async () => {
  const { tenMinRangeSealRefusal } = await import("./tenmin-daily-liquid");
  const store = new MemoryObjectClient();
  const opts = { lastCompletedSession: "2026-10-09", catchupSessions: 1 };
  assert.equal(await tenMinRangeSealRefusal(store, "2026-09-01", "2026-10-31", opts), "TENMIN_SEAL_REFUSED_DAY_RETRYING:2026-10-09:not-tried");
  const run = await baseRun(store, [], { ...opts, loadBars: async () => [] });
  assert.equal(run.sessions[0]!.status, "NO_SELECTION");
  assert.equal(await readTenMinDailyIndex(store, "2026-10-09"), undefined, "no index: the selection is not frozen empty");
  assert.equal(await tenMinRangeSealRefusal(store, "2026-09-01", "2026-10-31", opts), undefined, "nothing of the daily step's own to wait for");
  // A later run that can select names writes the index, which then decides.
  await baseRun(store, [], { ...opts, fetchPages: async (sec, from, to) => replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, 12)) });
  assert.match((await tenMinRangeSealRefusal(store, "2026-09-01", "2026-10-31", opts))!, /^TENMIN_SEAL_REFUSED_DAY_RETRYING:2026-10-09:\d+\/117$/u);
});

test("counts: every day and stock status shows bars stored vs. needed (38/39; 20/21 on a half day)", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  const short = async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
    calls.push(`${sec.symbol}:${from}`);
    return replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, sec.symbol === "BBB" ? 38 : 39));
  };
  const run = await baseRun(store, calls, { catchupSessions: 1, fetchPages: short });
  const day = run.sessions[0]!;
  assert.equal(day.bars, "116/117", "3 stocks x 39 bars, BBB has 38");
  assert.equal(day.dailyBars, "3/3");
  assert.deepEqual(day.shortStockBars, { "38/39": 1 });
  const index = (await readTenMinDailyIndex(store, "2026-10-09"))!;
  assert.equal(index.dayBars, "116/117");
  assert.deepEqual(index.shortStocks, [{ securityId: "sec_bbb", bars: "38/39" }]);
  assert.equal(index.dailyBars, "3/3");
  // The run log line (stdout summary) carries the counts but no stock names.
  assert.ok(!JSON.stringify(run.sessions).includes("sec_bbb"));

  // Half day (2026-11-27): one stock at 20 of 21 bars.
  const half = new MemoryObjectClient();
  const halfPages = async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
    const open = Date.parse(`${from}T14:30:00Z`);
    const count = sec.symbol === "CCC" ? 20 : 21;
    return replyPages(sec.symbol, sec.securityId, from, to, Array.from({ length: count }, (_, i) => aggBar(new Date(open + i * 600_000).toISOString(), 50)));
  };
  const halfRun = await baseRun(half, [], { lastCompletedSession: "2026-11-27", catchupSessions: 1, fetchPages: halfPages });
  assert.equal(halfRun.sessions[0]!.bars, "62/63");
  assert.deepEqual(halfRun.sessions[0]!.shortStockBars, { "20/21": 1 });
  assert.deepEqual((await readTenMinDailyIndex(half, "2026-11-27"))!.shortStocks, [{ securityId: "sec_ccc", bars: "20/21" }]);

  // A done day shows its full count, also when skipped on the next run.
  const done = new MemoryObjectClient();
  await baseRun(done, [], { catchupSessions: 1 });
  const again = await baseRun(done, [], { catchupSessions: 1 });
  assert.equal(again.sessions[0]!.status, "COMPLETE");
  assert.equal(again.sessions[0]!.bars, "117/117");
});

test("STUCK_SHORT: after 6 failed full passes a short day is STUCK_SHORT with its count; it keeps retrying (last), never done, and stops blocking", async () => {
  const store = new MemoryObjectClient();
  const calls: string[] = [];
  let bbbBars = 38;
  const pages = async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
    calls.push(`${sec.symbol}:${from}`);
    const count = from === "2026-10-08" && sec.symbol === "BBB" ? bbbBars : 39;
    return replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, count));
  };
  const hold = () => tenMinDailyHistoryHold(store, { lastCompletedSession: "2026-10-08", catchupSessions: 1 });
  for (let pass = 1; pass <= 5; pass += 1) {
    const run = await baseRun(store, calls, { lastCompletedSession: "2026-10-08", catchupSessions: 1, fetchPages: pages });
    assert.equal(run.sessions[0]!.status, "PARTIAL", `pass ${pass}: still retrying`);
    assert.equal(await hold(), "2026-10-08", `pass ${pass}: a retrying day holds the chain`);
  }
  const sixth = await baseRun(store, calls, { lastCompletedSession: "2026-10-08", catchupSessions: 1, fetchPages: pages });
  assert.equal(sixth.sessions[0]!.status, "STUCK_SHORT");
  assert.equal(sixth.sessions[0]!.bars, "116/117");
  let index = (await readTenMinDailyIndex(store, "2026-10-08"))!;
  assert.equal(index.done, undefined, "never treated as a full 39-bar day");
  assert.deepEqual(
    { ...index.stuckShort, at: "t" },
    { status: "STUCK_SHORT", reason: "FAILED_PASSES", at: "t", passes: 6, dayBars: "116/117", dailyBars: "3/3", shortNames: 1, missingDailyBars: 0 },
  );
  assert.equal(await hold(), undefined, "STUCK_SHORT no longer blocks");

  // Still retried, after every other day in the window (10-09 is fetched first).
  calls.length = 0;
  const later = await baseRun(store, calls, { lastCompletedSession: "2026-10-09", catchupSessions: 2, fetchPages: pages });
  assert.deepEqual(later.sessions.map((s) => s.sessionDate), ["2026-10-09", "2026-10-08"]);
  assert.equal(calls.at(-1), "BBB:2026-10-08");
  assert.equal(later.sessions[1]!.status, "STUCK_SHORT");
  assert.equal((await readTenMinDailyIndex(store, "2026-10-08"))!.stuckShort?.passes, 6, "count kept from the pass that marked it");

  // If every bar does arrive later, the day is done for real.
  bbbBars = 39;
  const fixed = await baseRun(store, [], { lastCompletedSession: "2026-10-09", catchupSessions: 2, fetchPages: pages });
  assert.equal(fixed.sessions.find((s) => s.sessionDate === "2026-10-08")!.status, "COMPLETE");
  index = (await readTenMinDailyIndex(store, "2026-10-08"))!;
  assert.ok(index.done);
  assert.equal(index.stuckShort, undefined);
});

test("B3: a tracked unfinished day and a STUCK_SHORT day under a sealed range: no fetch, no write under the range, counts kept; the unfinished day is stamped STUCK_SHORT (SEALED_OVER)", async () => {
  const root = await mkdtemp(join(tmpdir(), "peacestocks-seal-old-"));
  try {
    const store = new MemoryObjectClient();
    const calls: string[] = [];
    let bbbBars = 30;
    const pages = async (sec: { securityId: string; symbol: string }, from: string, to: string) => {
      calls.push(`${sec.symbol}:${from}`);
      return replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, sec.symbol === "BBB" ? bbbBars : 39));
    };
    // 10-08 short 6 times -> STUCK_SHORT; 10-09 short once (still retrying).
    for (let i = 0; i < 6; i += 1) await baseRun(store, calls, { lastCompletedSession: "2026-10-08", catchupSessions: 1, fetchPages: pages });
    await baseRun(store, calls, { catchupSessions: 1, fetchPages: pages });
    assert.equal((await readTenMinDailyIndex(store, "2026-10-08"))!.stuckShort?.status, "STUCK_SHORT");
    assert.equal((await readTenMinDailyIndex(store, "2026-10-09"))!.notDoneRuns, 1);
    // A range sealed over both days (as an older seal without the guard could).
    await writeTenMinRangeReplyDust({
      store,
      root,
      provider: PROVIDER,
      from: RANGE_FROM,
      to: RANGE_TO,
      fetches: [{ securityId: "sec_ddd", symbol: "DDD", fetchFrom: RANGE_FROM, fetchTo: RANGE_TO }],
      zstdVersionProbe: pinnedZstd,
      now: ISO,
      fetchPages: async (sec, from, to) => replyPages(sec.symbol, sec.securityId, from, to, dayBars(sec.symbol, "2026-09-01")),
    });
    assert.ok(await readTenMinRangeManifest(store, RANGE_FROM, RANGE_TO));
    const snapshot = async () => new Map(await Promise.all((await store.list("permanent/")).map(async (k) => [k, await store.get(k)] as const)));
    const before = await snapshot();
    const puts: string[] = [];
    const watched = Object.assign(Object.create(store) as MemoryObjectClient, {
      put: async (...args: Parameters<MemoryObjectClient["put"]>) => {
        puts.push(args[0]);
        return store.put(...args);
      },
    });
    calls.length = 0;
    bbbBars = 39;
    const run = await baseRun(watched, calls, { catchupSessions: 2, fetchPages: pages });
    assert.deepEqual(calls, [], "no fetch under a sealed range");
    const index09 = await readTenMinDailyIndex(store, "2026-10-09");
    // The only write is 10-09's own daily index (the SEALED_OVER stamp, the daily step's bookkeeping);
    // no reply object, entries file or manifest of the sealed range is touched, and its read still passes.
    assert.deepEqual(puts, [tenMinDailyIndexKey("2026-10-09")]);
    assert.ok(await readTenMinRangeManifest(store, RANGE_FROM, RANGE_TO));
    const after = await snapshot();
    for (const [k, v] of before) if (k !== puts[0]) assert.deepEqual(after.get(k), v, `unchanged: ${k}`);
    assert.deepEqual(run.sessions.map((x) => [x.sessionDate, x.status, x.bars]), [
      ["2026-10-09", "STUCK_SHORT", "108/117"],
      ["2026-10-08", "STUCK_SHORT", "108/117"],
    ]);
    assert.deepEqual(run.warnings.filter((w) => w.startsWith("TENMIN_DAILY_SKIPPED_RANGE_SEALED") || w.startsWith("TENMIN_DAILY_STUCK_SHORT_SEALED_OVER")).sort(), [
      "TENMIN_DAILY_SKIPPED_RANGE_SEALED:2026-10-08:STUCK_SHORT:108/117",
      "TENMIN_DAILY_SKIPPED_RANGE_SEALED:2026-10-09:STUCK_SHORT:108/117",
      "TENMIN_DAILY_STUCK_SHORT_SEALED_OVER:2026-10-09:108/117",
    ]);
    assert.equal(index09!.done, undefined, "still not done (never treated as full)");
    assert.deepEqual({ ...index09!.stuckShort, at: "t" }, { status: "STUCK_SHORT", reason: "SEALED_OVER", at: "t", passes: 1, dayBars: "108/117", dailyBars: "3/3", shortNames: 1, missingDailyBars: 0 });
    // 10-08 keeps its own STUCK_SHORT record (FAILED_PASSES) unchanged.
    assert.equal((await readTenMinDailyIndex(store, "2026-10-08"))!.stuckShort?.reason, "FAILED_PASSES");
    // STUCK_SHORT releases the chain; a second run writes nothing at all.
    assert.equal(await tenMinDailyHistoryHold(store, { lastCompletedSession: "2026-10-09", catchupSessions: 1 }), undefined);
    puts.length = 0;
    await baseRun(watched, calls, { catchupSessions: 2, fetchPages: pages });
    assert.deepEqual(puts, []);
    assert.deepEqual(calls, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("B3: the reused one-day object under a sealed range is never overwritten; the sealed read still passes", async () => {
  const root = await mkdtemp(join(tmpdir(), "peacestocks-seal-reuse-"));
  try {
    const store = new MemoryObjectClient();
    let bbbBars = 30;
    const pages = async (sec: { securityId: string; symbol: string }, from: string, to: string) =>
      replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, sec.symbol === "BBB" ? bbbBars : 39));
    // Daily step stores 10-09 for AAA (full) and BBB (short: tracked, not done).
    await baseRun(store, [], { n: 2, catchupSessions: 1, fetchPages: pages });
    // The chain seals the range and reuses BBB's one-day object 10-09_10-09.
    const chainCalls: string[] = [];
    const result = await writeTenMinRangeReplyDust({
      store,
      root,
      provider: PROVIDER,
      from: RANGE_FROM,
      to: RANGE_TO,
      fetches: [{ securityId: "sec_bbb", symbol: "BBB", fetchFrom: "2026-10-09", fetchTo: "2026-10-09" }],
      zstdVersionProbe: pinnedZstd,
      now: ISO,
      fetchPages: async (sec, from, to) => {
        chainCalls.push(`${sec.symbol}:${from}:${to}`);
        return replyPages(sec.symbol, sec.securityId, from, to, barsOnDay(sec.symbol, from, 30));
      },
    });
    assert.equal(result.sealed, true);
    assert.deepEqual(chainCalls, [], "BBB reused the daily object");
    const sealedRead = await readTenMinSecurityDay(store, "sec_bbb", "2026-10-09");
    assert.equal(sealedRead.source, "range");
    const key = tenMinRangeFileKey(RANGE_FROM, RANGE_TO, "sec_bbb", "BBB", "2026-10-09", "2026-10-09", 1);
    const bytes = await store.get(key);
    // The daily step now could get every BBB bar: it must not re-fetch into the sealed range.
    bbbBars = 39;
    await baseRun(store, [], { n: 2, catchupSessions: 1, fetchPages: pages });
    assert.deepEqual(await store.get(key), bytes, "the reused object is byte-identical");
    const after = await readTenMinSecurityDay(store, "sec_bbb", "2026-10-09");
    assert.equal(after.source, "range");
    assert.deepEqual(ohlcv(after.bars), ohlcv(sealedRead.bars));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

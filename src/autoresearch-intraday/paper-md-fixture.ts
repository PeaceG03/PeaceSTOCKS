/**
 * Synthetic remote for the paper data-layer tests (not production code): master, splits, daily bars 2026-09-01..2026-12-31,
 * a SEALED full-market Sep-Oct range, an OPEN (unsealed) Nov-Dec range served only by per-session tenmin-daily objects + the
 * checksummed daily index (done-day stamp on every day except NOT_DONE_DAY), and a sealed targeted top-500 pull
 * (`intraday-holdout-top500/`) for the lookback days <= 2026-11-20.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SecurityMasterRecord, TenMinuteRangeReply } from "../contracts";
import { intradaySessionSpec } from "../intraday";
import { sha256Hex } from "../intraday-reply-dust";
import { MemoryObjectClient } from "../object-store";
import { TENMIN_DAILY_INDEX_SCHEMA, tenMinDailyIndexKey } from "../tenmin-daily-liquid";
import { pairRangeForDate } from "../tenmin-history";
import { sealTenMinRangeCompactV2 } from "../tenmin-range-entries";
import { writeTenMinRangeFetch, type TenMinRangeTickerFetch } from "../tenmin-range-reply-dust";
import { HOLDOUT_END } from "./constants";
import { CORPORATE_ACTIONS_KEY, SECURITY_MASTER_KEY } from "./data";
import { holdoutSourceStore } from "./md-holdout-data";
import { isTradingSession } from "./paper-md";

const enc = new TextEncoder();
export const PAPER_FIXTURE_IDS = Array.from({ length: 8 }, (_, k) => `PFX${String(k + 1).padStart(4, "0")}`);
export const paperFixtureSymbol = (id: string): string => (id === "PFXSPY" ? "SPY" : `PSYM${PAPER_FIXTURE_IDS.indexOf(id)}`);
const ALL_IDS = [...PAPER_FIXTURE_IDS, "PFXSPY"];
export const NOT_DONE_DAY = "2026-12-23";
export const PAPER_FIXTURE_N = 8;
export const PAPER_FIXTURE_INCEPTION = "2026-12-09";

const sessionsBetween = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (isTradingSession(d)) out.push(d);
  }
  return out;
};
export const PAPER_FIXTURE_SESSIONS = sessionsBetween("2026-09-01", "2026-12-31");

function pages(id: string, fetchFrom: string, fetchTo: string, salt = 0): TenMinuteRangeReply[] {
  const k = ALL_IDS.indexOf(id);
  const sym = paperFixtureSymbol(id);
  const days = PAPER_FIXTURE_SESSIONS.filter((d) => d >= fetchFrom && d <= fetchTo);
  const results: string[] = [];
  for (const d of days) {
    const si = PAPER_FIXTURE_SESSIONS.indexOf(d);
    const open = Date.parse(`${d}T${d < "2026-11-01" ? "13" : "14"}:30:00Z`);
    const n = intradaySessionSpec(d).expectedIntervals;
    let p = 30 + k * 4 + Math.sin(si * 0.7 + k) * 2 + si * 0.01 * (k % 5 - 2);
    for (let i = 0; i < n; i += 1) {
      p *= 1 + Math.sin(k * 1.7 + si * 0.37 + i * 0.91 + salt) * 0.002;
      results.push(`{"v":${200 + ((k * 31 + i * 7 + si) % 90)},"vw":${p},"o":${p},"c":${p * (1 + 0.0004 * Math.cos(i + k))},"h":${p * 1.001},"l":${p * 0.999},"t":${open + i * 600000},"n":3}`);
    }
  }
  const half = Math.ceil(results.length / 2);
  return [results.slice(0, half), results.slice(half)].map((chunk, i) => ({
    page: i + 1,
    request: `/v2/aggs/ticker/${sym}/range/10/minute/${fetchFrom}/${fetchTo}?adjusted=false&sort=asc&limit=50000`,
    fetchedAt: "2026-12-30T06:00:00.000Z",
    body: enc.encode(`{"ticker":"${sym}","adjusted":false,"results":[${chunk.join(",")}],"status":"OK","request_id":"PFX","count":${chunk.length}}`),
    rangeFrom: fetchFrom,
    rangeTo: fetchTo,
    securityId: id,
    symbol: sym,
  }));
}

async function sealRange(store: Parameters<typeof writeTenMinRangeFetch>[0], from: string, to: string, days: readonly string[]): Promise<void> {
  const { calendarFrom, calendarTo } = pairRangeForDate(from);
  const done = new Map<string, { securityId: string; fetch: TenMinRangeTickerFetch }>();
  for (const id of ALL_IDS) {
    const { fetch } = await writeTenMinRangeFetch(store, pages(id, days[0]!, days.at(-1)!), { provider: "massive-stocks", calendarFrom, calendarTo, fetchFrom: days[0]!, fetchTo: days.at(-1)! });
    done.set(`${id}|${days[0]}|${days.at(-1)}`, { securityId: id, fetch });
  }
  await sealTenMinRangeCompactV2({ store, provider: "massive-stocks", from: calendarFrom, to: calendarTo, doneFetches: done, gaps: [], delistedCoverage: "MISSING" });
  void to;
}

export async function paperRemoteFixture(): Promise<MemoryObjectClient> {
  const store = new MemoryObjectClient();
  const master = ALL_IDS.map((id) => ({ securityId: id, currentSymbol: paperFixtureSymbol(id), historicalSymbols: [], assetType: id === "PFXSPY" ? "ETF" : "CS", country: "US", exchange: "SYN", firstSeenAt: "2020-01-01T00:00:00.000Z", status: "ACTIVE", tradable: true, providerIdentities: [], eligibility: "ELIGIBLE" }) as unknown as SecurityMasterRecord);
  await store.put(SECURITY_MASTER_KEY, enc.encode(JSON.stringify(master)));
  await store.put(CORPORATE_ACTIONS_KEY, enc.encode(""));
  const byMonth = new Map<string, string[]>();
  for (const d of PAPER_FIXTURE_SESSIONS) {
    const list = byMonth.get(d.slice(0, 7)) ?? [];
    list.push(...PAPER_FIXTURE_IDS.map((id, k) => JSON.stringify({ securityId: id, sessionDate: d, open: 50, close: 50, volume: 1e7 / (k + 1), revision: 0 })), JSON.stringify({ securityId: "PFXSPY", sessionDate: d, open: 100, close: 100.5, volume: 10, revision: 0 }));
    byMonth.set(d.slice(0, 7), list);
  }
  for (const [mo, lines] of byMonth) await store.put(`permanent/daily-bars/${mo}.jsonl`, enc.encode(`${lines.join("\n")}\n`));
  await store.put("permanent/daily-bars/2026-05.jsonl", enc.encode("{}\n")); // outside the paper window: never synced
  // Sealed full-market Sep-Oct range.
  await sealRange(store, "2026-09-01", "2026-10-31", PAPER_FIXTURE_SESSIONS.filter((d) => d <= "2026-10-31"));
  // Open Nov-Dec range: per-session tenmin-daily objects + the checksummed daily index, no manifest.
  for (const d of PAPER_FIXTURE_SESSIONS.filter((x) => x >= "2026-11-01")) {
    const { calendarFrom, calendarTo } = pairRangeForDate(d);
    const stored = [];
    for (const id of ALL_IDS) {
      const { fetch } = await writeTenMinRangeFetch(store, pages(id, d, d), { provider: "massive-stocks", calendarFrom, calendarTo, fetchFrom: d, fetchTo: d });
      stored.push({ securityId: id, fetch, bars: intradaySessionSpec(d).expectedIntervals });
    }
    const body = {
      schemaVersion: TENMIN_DAILY_INDEX_SCHEMA,
      sessionDate: d,
      rangeFrom: calendarFrom,
      rangeTo: calendarTo,
      provider: "massive-stocks",
      rule: { n: 500, lookbackSessions: 20, method: "fixture", trailingSessions: [] },
      selectedAt: `${d}T22:00:00.000Z`,
      selected: [],
      stored,
      gaps: [],
      ...(d === NOT_DONE_DAY ? {} : { done: { at: `${d}T23:00:00.000Z`, expectedBars: intradaySessionSpec(d).expectedIntervals } }),
      doneRule: "done-day-v1",
      updatedAt: `${d}T23:00:00.000Z`,
    };
    const index = { ...body, checksum: sha256Hex(enc.encode(JSON.stringify(body))) };
    await store.put(tenMinDailyIndexKey(d), enc.encode(`${JSON.stringify(index, null, 2)}\n`));
  }
  // Targeted top-500 pull (sealed, its own prefix) for the lookback days <= the holdout end.
  const top = holdoutSourceStore(store, "top500");
  await sealRange(top, "2026-09-01", "2026-10-31", PAPER_FIXTURE_SESSIONS.filter((d) => d <= "2026-10-31"));
  await sealRange(top, "2026-11-01", "2026-12-31", PAPER_FIXTURE_SESSIONS.filter((d) => d >= "2026-11-01" && d <= HOLDOUT_END));
  return store;
}

/** Writes every object of the remote to a local mirror folder (same keys). */
export async function mirrorToDisk(store: MemoryObjectClient, root: string): Promise<void> {
  for (const key of await store.list("")) {
    const p = join(root, key);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, (await store.get(key))!);
  }
}

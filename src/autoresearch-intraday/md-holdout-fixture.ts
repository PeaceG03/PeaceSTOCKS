/** Synthetic anonymous remote (in-memory R2) for the holdout sync / load / CLI tests. Not production code. */
import type { SecurityMasterRecord, TenMinuteRangeReply } from "../contracts";
import { intradaySessionSpec } from "../intraday";
import { MemoryObjectClient } from "../object-store";
import { sealTenMinRangeCompactV2 } from "../tenmin-range-entries";
import { writeTenMinRangeFetch, type TenMinRangeTickerFetch } from "../tenmin-range-reply-dust";
import { CORPORATE_ACTIONS_KEY, SECURITY_MASTER_KEY } from "./data";
import { HOLDOUT_WARMUP_START, holdoutRanges } from "./md-holdout-data";
import { HOLDOUT_END } from "./constants";

const enc = new TextEncoder();
export const FIXTURE_IDS = Array.from({ length: 16 }, (_, k) => `SYN${String(k + 1).padStart(4, "0")}`);
const master = (id: string, sym: string, extra: Partial<SecurityMasterRecord> = {}): SecurityMasterRecord =>
  ({ securityId: id, currentSymbol: sym, historicalSymbols: [], assetType: "CS", country: "US", exchange: "SYN", firstSeenAt: "2020-01-01T00:00:00.000Z", status: "ACTIVE", tradable: true, providerIdentities: [], eligibility: "ELIGIBLE", barCount: 0, lastUniverseSeenAt: "2026-01-01T00:00:00.000Z", ...extra }) as unknown as SecurityMasterRecord;
const MASTER = [...FIXTURE_IDS.map((id, k) => master(id, `SYM${k}`)), master("SYNSPY", "SPY", { assetType: "ETF" } as Partial<SecurityMasterRecord>)];

const isSession = (d: string): boolean => {
  try {
    const n = intradaySessionSpec(d).expectedIntervals;
    return n === 39 || n === 21;
  } catch {
    return false;
  }
};
export const sessionsBetween = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (isSession(d)) out.push(d);
  }
  return out;
};

/** Daily sessions from 2026-05-01 through 2026-12-15 (so the post-holdout tail and the daily lookback exist); 10-minute pages only inside [warmup start, 2026-11-20]. */
export const FIXTURE_DAILY_SESSIONS = sessionsBetween("2026-05-01", "2026-12-15");
export const FIXTURE_SESSIONS = FIXTURE_DAILY_SESSIONS.filter((d) => d >= HOLDOUT_WARMUP_START && d <= HOLDOUT_END);

/** The fixture's ticker for an anonymous id (SYNSPY -> SPY, SYNnnnn -> SYM<k>). */
export const fixtureSymbol = (id: string): string => (id === "SYNSPY" ? "SPY" : `SYM${FIXTURE_IDS.indexOf(id)}`);

/**
 * Deterministic synthetic Massive 10-minute range reply pages for one id over [fetchFrom, fetchTo] (2 pages). Used both to seed the
 * full-market fixture and as the fake Massive of the targeted top-500 pull, so both paths store byte-identical replies.
 */
export function fixtureReplyPages(id: string, fetchFrom: string, fetchTo: string): TenMinuteRangeReply[] {
  const k = id === "SYNSPY" ? FIXTURE_IDS.length : FIXTURE_IDS.indexOf(id);
  if (k < 0) throw new Error("FIXTURE_UNKNOWN_ID");
  const sym = fixtureSymbol(id);
  const sessions = FIXTURE_SESSIONS.filter((d) => d >= fetchFrom && d <= fetchTo);
  const results: string[] = [];
  for (const d of sessions) {
    const open = Date.parse(`${d}T${d < "2026-11-01" ? "13" : "14"}:30:00Z`);
    const n = intradaySessionSpec(d).expectedIntervals;
    let p = 20 + k * 3 + (sessions.indexOf(d) % 7) * 0.2;
    for (let i = 0; i < n; i += 1) {
      p *= 1 + (((k * 31 + sessions.indexOf(d) * 7 + i * 3) % 11) - 5) * 0.0004;
      results.push(`{"v":${100 + ((k * 31 + i * 3) % 50)},"vw":${p},"o":${p},"c":${p * 1.0003},"h":${p * 1.001},"l":${p * 0.999},"t":${open + i * 600000},"n":3}`);
    }
  }
  const half = Math.ceil(results.length / 2);
  return [results.slice(0, half), results.slice(half)].map((chunk, i) => ({
    page: i + 1,
    request: `/v2/aggs/ticker/${sym}/range/10/minute/${fetchFrom}/${fetchTo}?adjusted=false&sort=asc&limit=50000`,
    fetchedAt: "2026-12-01T06:00:00.000Z",
    body: enc.encode(`{"ticker":"${sym}","adjusted":false,"results":[${chunk.join(",")}],"status":"OK","request_id":"SYN","count":${chunk.length}}`),
    rangeFrom: fetchFrom,
    rangeTo: fetchTo,
    securityId: id,
    symbol: sym,
  }));
}

/** Full-market-style remote: master, splits, daily bars (2026-05..2026-12) and sealed full-market Reply Dust holdout ranges. */
export async function holdoutRemoteFixture(): Promise<MemoryObjectClient> {
  const store = new MemoryObjectClient();
  await store.put(SECURITY_MASTER_KEY, enc.encode(JSON.stringify(MASTER)));
  await store.put(CORPORATE_ACTIONS_KEY, enc.encode(""));
  const byMonth = new Map<string, string[]>();
  for (const d of FIXTURE_DAILY_SESSIONS) {
    const list = byMonth.get(d.slice(0, 7)) ?? [];
    list.push(...FIXTURE_IDS.map((id, k) => JSON.stringify({ securityId: id, sessionDate: d, open: 100, close: 100, volume: 1e7 / (k + 1), revision: 0 })), JSON.stringify({ securityId: "SYNSPY", sessionDate: d, open: 100, close: 101, volume: 10, revision: 0 }));
    byMonth.set(d.slice(0, 7), list);
  }
  for (const [mo, lines] of byMonth) await store.put(`permanent/daily-bars/${mo}.jsonl`, enc.encode(`${lines.join("\n")}\n`));
  // months outside the allowed set must never be read by the sync (sentinels)
  await store.put("permanent/daily-bars/2025-06.jsonl", enc.encode("{}\n"));
  for (const r of holdoutRanges()) {
    const sessions = FIXTURE_SESSIONS.filter((d) => d >= r.calendarFrom && d <= r.calendarTo);
    if (!sessions.length) continue;
    const fetchFrom = sessions[0]!;
    const fetchTo = sessions.at(-1)!;
    const doneFetches = new Map<string, { securityId: string; fetch: TenMinRangeTickerFetch }>();
    for (const id of [...FIXTURE_IDS, "SYNSPY"]) {
      const pages = fixtureReplyPages(id, fetchFrom, fetchTo);
      const { fetch } = await writeTenMinRangeFetch(store, pages, { provider: "massive-stocks", calendarFrom: r.calendarFrom, calendarTo: r.calendarTo, fetchFrom, fetchTo });
      doneFetches.set(`${id}|${fetchFrom}|${fetchTo}`, { securityId: id, fetch });
    }
    await sealTenMinRangeCompactV2({ store, provider: "massive-stocks", from: r.calendarFrom, to: r.calendarTo, doneFetches, gaps: [], delistedCoverage: "MISSING" });
  }
  return store;
}

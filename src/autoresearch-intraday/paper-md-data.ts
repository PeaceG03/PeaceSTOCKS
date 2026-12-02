/**
 * Paper-zone data layer for the daily paper picker (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.11). Read-only over a LOCAL synced
 * data root (outside the repo); it never writes anything and never contacts R2.
 *
 * Same building blocks as the holdout layer (`loadDailyWindow`, `windowUniverses`, `buildColumnarWithGuard`, the Reply Dust
 * range decoder), with a paper guard:
 *   - every CACHED session (what the engine simulates) is a paper-zone date: strictly after the sealed holdout end
 *     (2026-11-20) and <= the target date D;
 *   - lookback inputs (the 20 trailing daily sessions for the PIT universe and the 20 prior sessions' 10-minute volume for
 *     vol z) may precede the paper zone, but never precede the dev end and never follow D: they are feature inputs only and no
 *     return of a pre-paper session is ever simulated or scored;
 *   - nothing after D is ever loaded (daily rows, ranges and bars are cut at D).
 */
import type { CanonicalTenMinuteBar } from "../contracts";
import { pairRangeForDate } from "../tenmin-history";
import { readTenMinRangeManifest } from "../tenmin-range-reply-dust";
import { allocateIntradayColumnar } from "./columnar";
import { INTRADAY_DEV_TO, UNIVERSE_SIZE, isRealDate } from "./constants";
import { DAILY_LOOKBACK_DAYS, INTRADAY_DATA, LocalReplyDustStore, decodeRangeSecurity, type BarsSource } from "./data";
import { buildColumnarWithGuard, loadDailyWindow, surrogateDevDates, windowUniverses } from "./md-holdout-data";
import { assertPaperDate, PAPER_REFUSED, PAPER_ZONE_FROM, type PaperDataset } from "./paper-md";

const shiftDays = (s: string, n: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const refuse = (why: string): never => {
  throw new Error(`${PAPER_REFUSED}:data:${why}`);
};

/** First daily-bar date loaded (lookback of the first paper universes). */
export const PAPER_DAILY_FROM = shiftDays(PAPER_ZONE_FROM, -DAILY_LOOKBACK_DAYS);

/** Two-month Reply Dust ranges touching [PAPER_DAILY_FROM, D] (lookback volume history + paper sessions). */
export function paperRanges(date: string): Array<{ calendarFrom: string; calendarTo: string }> {
  assertPaperDate(date, "target-date");
  const out: Array<{ calendarFrom: string; calendarTo: string }> = [];
  let cur = pairRangeForDate(PAPER_DAILY_FROM);
  while (cur.calendarFrom <= date) {
    out.push(cur);
    cur = pairRangeForDate(shiftDays(cur.calendarTo, 1));
  }
  return out;
}

/** Guard injected into the shared builder: cached sessions are paper-zone; lookback inputs are (dev end, D]. */
export function paperGuard(date: string): (d: string, role: string) => void {
  return (d, role) => {
    if (role === "cache-session" || role === "universe-session") {
      assertPaperDate(d, role);
      if (d > date) refuse(`${role}:after-target-date`);
      return;
    }
    if (!isRealDate(d) || !(d > INTRADAY_DEV_TO) || d > date) refuse(`${role}:${d}`);
  };
}

function rangeBarsSource(root: string, ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): BarsSource {
  const store = new LocalReplyDustStore(root);
  return async (ri, ids, wanted) => {
    const r = ranges[ri]!;
    const manifest = await readTenMinRangeManifest(store, r.calendarFrom, r.calendarTo);
    if (!manifest) throw new Error(`${INTRADAY_DATA}:range-manifest-missing:${r.calendarFrom}_${r.calendarTo}`);
    const out = new Map<string, Map<string, CanonicalTenMinuteBar[]>>();
    for (const id of [...ids].sort(byCodeUnit)) {
      const got = await decodeRangeSecurity(store, manifest, id, wanted);
      if (got.size) out.set(id, got);
    }
    return out;
  };
}

/** Loads the paper dataset for target date D from a local synced root (sessions [PAPER_ZONE_FROM, D] only). */
export async function loadPaperDataset(root: string, date: string, n = UNIVERSE_SIZE, bars?: BarsSource): Promise<PaperDataset> {
  assertPaperDate(date, "target-date");
  const daily = await loadDailyWindow(root, PAPER_DAILY_FROM, date);
  const universes = windowUniverses(daily, PAPER_ZONE_FROM, date, paperGuard(date), n);
  if (!universes.length) return refuse("no-paper-sessions");
  const ranges = paperRanges(date);
  const engine = await buildColumnarWithGuard({
    daily,
    bars: bars ?? rangeBarsSource(root, ranges),
    universes,
    ranges,
    windowTo: date,
    guard: paperGuard(date),
    allocate: (dates, slots) => {
      for (const d of dates) paperGuard(date)(d, "cache-session");
      return allocateIntradayColumnar(surrogateDevDates(dates.length), slots); // engine view: the engine never reads dates
    },
    n,
  });
  const symbols = new Map(daily.master.map((m) => [m.securityId, m.currentSymbol] as const));
  return { dates: universes.map((u) => u.sessionDate), engine, slotIds: universes.map((u) => [...u.ids]), symbols };
}

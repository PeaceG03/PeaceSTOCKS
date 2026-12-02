/**
 * Delisted PIT universe merger + terminal delisting accounting (survivorship-bias-free universe), as a NEW module: it does not
 * touch `src/pit-universe.ts` or any dev cache-key file, and it reuses the production ranking `selectPitTopLiquid` (no forked math).
 *
 * As-of session D, a security is LISTED when some listing of it has `listedFrom <= D` (or no listing date) and is still listed on D
 * (`delistedAt >= D`, or no delisting date for active names). Among listed securities the top-n by trailing dollar volume over the
 * `lookback` daily sessions STRICTLY BEFORE D is chosen (`selectPitTopLiquid` refuses any trailing session >= D). Rows on D or later,
 * and the exact delisting date beyond D, can never change the pick (zero lookahead; tested by perturbation).
 *
 * Terminal session: D is the terminal session of a delisted security when D is the last session on or before its delisting date.
 * `terminalIds` is ACCOUNTING information for the simulator (force-liquidate at the terminal session), never a ranking input. The
 * liquidation applies a configurable haircut (default 30%, the conventional performance-delisting return), so a delisted name never
 * silently vanishes at 0% loss; a missing last price is a total loss.
 */
import { LIQUIDITY_LOOKBACK_SESSIONS } from "../autoresearch-intraday/constants";
import { selectPitTopLiquid, type LiquidityRow } from "../autoresearch-intraday/data";

export interface PitListing {
  securityId: string;
  listedFrom?: string;
  /** Absent for an active (never delisted) name. */
  delistedAt?: string;
}

export const DELISTED_PIT = "DELISTED_PIT";
const fail = (why: string): never => {
  throw new Error(`${DELISTED_PIT}:${why}`);
};
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(v);

export function listedAsOf(l: PitListing, D: string): boolean {
  if (!isDate(D)) return fail("session-date");
  if (l.listedFrom !== undefined && !isDate(l.listedFrom)) return fail("listed-from");
  if (l.delistedAt !== undefined && !isDate(l.delistedAt)) return fail("delisted-at");
  return (l.listedFrom === undefined || l.listedFrom <= D) && (l.delistedAt === undefined || l.delistedAt >= D);
}

/** The last session in `sessions` (sorted) on or before `delistedAt`, or undefined. */
export function terminalSessionOf(sessions: readonly string[], delistedAt: string): string | undefined {
  let last: string | undefined;
  for (const s of sessions) {
    if (s > delistedAt) break;
    last = s;
  }
  return last;
}

export interface MergedPitUniverse {
  sessionDate: string;
  ids: string[];
  /** Picked ids that come from a delisted listing. */
  delistedIncluded: number;
  /** Picked ids whose delisting terminal session is D (force-liquidate at D). */
  terminalIds: string[];
  /** Listed-as-of-D securities considered (active + delisted). */
  eligible: number;
  insufficientHistory: boolean;
}

export function mergedPitUniverse(input: {
  sessionDate: string;
  /** All daily sessions (sorted, unique). */
  sessions: readonly string[];
  active: readonly PitListing[];
  delisted: readonly PitListing[];
  rowsBySession: ReadonlyMap<string, readonly LiquidityRow[]>;
  n: number;
  lookback?: number;
  exclude?: ReadonlySet<string>;
}): MergedPitUniverse {
  const D = input.sessionDate;
  if (!isDate(D)) return fail("session-date");
  for (let i = 1; i < input.sessions.length; i += 1) if (!(input.sessions[i - 1]! < input.sessions[i]!)) fail("sessions-order");
  const lookback = input.lookback ?? LIQUIDITY_LOOKBACK_SESSIONS;
  if (!Number.isSafeInteger(lookback) || lookback < 1) return fail("lookback");
  const listed = new Set<string>();
  const delistedIds = new Set<string>();
  for (const l of input.active) if (listedAsOf(l, D)) listed.add(l.securityId);
  for (const l of input.delisted) {
    if (l.delistedAt === undefined) return fail("delisted-without-date");
    delistedIds.add(l.securityId);
    if (listedAsOf(l, D)) listed.add(l.securityId);
  }
  const before = input.sessions.filter((s) => s < D);
  const trailing = before.slice(Math.max(0, before.length - lookback));
  const base = { sessionDate: D, eligible: listed.size };
  if (trailing.length < lookback) return { ...base, ids: [], delistedIncluded: 0, terminalIds: [], insufficientHistory: true };
  const rows: LiquidityRow[] = [];
  for (const s of trailing) for (const r of input.rowsBySession.get(s) ?? []) if (listed.has(r.securityId)) rows.push(r);
  const ids = selectPitTopLiquid({ sessionDate: D, trailingSessions: trailing, rows, n: input.n, ...(input.exclude ? { exclude: input.exclude } : {}) });
  const terminal = new Set<string>();
  for (const l of input.delisted) if (listedAsOf(l, D) && terminalSessionOf(input.sessions, l.delistedAt!) === D) terminal.add(l.securityId);
  // a security still listed through another, later listing is not terminal on D
  for (const l of [...input.active, ...input.delisted]) if (terminal.has(l.securityId) && listedAsOf(l, D) && (l.delistedAt === undefined || terminalSessionOf(input.sessions, l.delistedAt) !== D)) terminal.delete(l.securityId);
  return { ...base, ids, delistedIncluded: ids.filter((id) => delistedIds.has(id)).length, terminalIds: ids.filter((id) => terminal.has(id)), insufficientHistory: false };
}

// ---------------------------------------------------------------------------------------------------------------
// Terminal delisting liquidation
// ---------------------------------------------------------------------------------------------------------------

/** Default haircut on the last traded price at a delisting (30%). */
export const DEFAULT_DELISTING_HAIRCUT_BPS = 3_000;

export function assertDelistingHaircutBps(bps: unknown, opts: { allowZeroHaircut?: boolean } = {}): number {
  if (typeof bps !== "number" || !Number.isFinite(bps) || bps < 0 || bps > 10_000) return fail("haircut-bps");
  if (bps === 0 && opts.allowZeroHaircut !== true) return fail("zero-haircut-needs-explicit-ack");
  return bps;
}

/** Exit price of a position forced out at its terminal delisting session. A missing / non-positive last price is a total loss. */
export function delistingExitPrice(lastTradedPrice: number | undefined, haircutBps: number = DEFAULT_DELISTING_HAIRCUT_BPS, opts: { allowZeroHaircut?: boolean } = {}): number {
  const h = assertDelistingHaircutBps(haircutBps, opts);
  if (lastTradedPrice === undefined || !Number.isFinite(lastTradedPrice) || lastTradedPrice <= 0) return 0;
  return lastTradedPrice * (1 - h / 10_000);
}

export interface TerminalSettlement {
  liquidated: number;
  proceeds: number;
  /** Value lost to the haircut / total losses vs the last traded prices (>= 0). */
  haircutLoss: number;
  totalLosses: number;
  remaining: Array<{ securityId: string; units: number; lastTradedPrice?: number }>;
}

/**
 * Settles every open position whose security is terminal on this session (or has vanished: no price and no listing) at the
 * haircut exit price. Never drops a position without booking its exit.
 */
export function settleTerminalPositions(
  positions: ReadonlyArray<{ securityId: string; units: number; lastTradedPrice?: number }>,
  terminalIds: ReadonlySet<string>,
  haircutBps: number = DEFAULT_DELISTING_HAIRCUT_BPS,
  opts: { allowZeroHaircut?: boolean } = {},
): TerminalSettlement {
  assertDelistingHaircutBps(haircutBps, opts);
  const out: TerminalSettlement = { liquidated: 0, proceeds: 0, haircutLoss: 0, totalLosses: 0, remaining: [] };
  for (const p of positions) {
    if (!Number.isFinite(p.units)) fail("units");
    if (!terminalIds.has(p.securityId)) {
      out.remaining.push(p);
      continue;
    }
    const exit = delistingExitPrice(p.lastTradedPrice, haircutBps, opts);
    const last = p.lastTradedPrice !== undefined && Number.isFinite(p.lastTradedPrice) && p.lastTradedPrice > 0 ? p.lastTradedPrice : 0;
    out.liquidated += 1;
    out.proceeds += p.units * exit;
    out.haircutLoss += p.units * (last - exit);
    if (exit === 0) out.totalLosses += 1;
  }
  return out;
}

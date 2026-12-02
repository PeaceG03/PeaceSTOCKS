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
 *
 * Held names (`held`): a position the strategy still holds is settled when its security is terminal on D EVEN IF it dropped out of the
 * top-n that day (`heldTerminalIds`), and when it is OVERDUE (its terminal session is before D and nothing settled it:
 * `heldOverdueIds`). An overdue name with no bar on or after its terminal session is VANISHED (`heldVanishedIds`): it is booked as a
 * total loss by default (configurable recovery), never carried at its last price and never dropped silently.
 *
 * Holdout guard: this module refuses any session date >= 2026-08-27 (HOLDOUT_START). Using it on the sealed holdout window would need a
 * later, explicitly approved change to this guard.
 */
import { HOLDOUT_START, LIQUIDITY_LOOKBACK_SESSIONS } from "../autoresearch-intraday/constants";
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
  /** HELD ids whose delisting terminal session is D, whether or not they are in the top-n. */
  heldTerminalIds: string[];
  /** HELD ids whose terminal session is before D (never settled): settle now. */
  heldOverdueIds: string[];
  /** Subset of heldOverdueIds with no bar on or after the terminal session: total loss unless a recovery is configured. */
  heldVanishedIds: string[];
  /** Listed-as-of-D securities considered (active + delisted). */
  eligible: number;
  insufficientHistory: boolean;
}

/** Throws unless D is a real date strictly before the sealed holdout window. */
export function assertPreHoldoutSession(D: string): string {
  if (!isDate(D)) return fail("session-date");
  if (D >= HOLDOUT_START) return fail(`holdout-session:${D}>=${HOLDOUT_START}`);
  return D;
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
  /** Securities the strategy currently holds (accounting only; never a ranking input). */
  held?: readonly string[];
}): MergedPitUniverse {
  const D = assertPreHoldoutSession(input.sessionDate);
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
  // terminal on D: any delisted listing still listed on D whose terminal session is D; not terminal if another listing stays listed
  const terminalAll = new Set<string>();
  for (const l of input.delisted) if (listedAsOf(l, D) && terminalSessionOf(input.sessions, l.delistedAt!) === D) terminalAll.add(l.securityId);
  for (const l of [...input.active, ...input.delisted]) if (terminalAll.has(l.securityId) && listedAsOf(l, D) && (l.delistedAt === undefined || terminalSessionOf(input.sessions, l.delistedAt) !== D)) terminalAll.delete(l.securityId);
  // overdue: every listing of the security is delisted with a terminal session before D
  const lastTerminal = new Map<string, string>();
  for (const l of input.delisted) {
    const t = terminalSessionOf(input.sessions, l.delistedAt!);
    if (t !== undefined && t < D && (lastTerminal.get(l.securityId) ?? "") < t) lastTerminal.set(l.securityId, t);
  }
  const heldSet = new Set(input.held ?? []);
  const heldTerminalIds = [...heldSet].filter((id) => terminalAll.has(id)).sort();
  const heldOverdue = [...heldSet].filter((id) => lastTerminal.has(id) && !listed.has(id) && !terminalAll.has(id)).sort();
  const heldVanishedIds = heldOverdue.filter((id) => {
    const t = lastTerminal.get(id)!;
    return !input.sessions.some((s) => s >= t && s <= D && (input.rowsBySession.get(s) ?? []).some((r) => r.securityId === id));
  });
  const heldOut = { heldTerminalIds, heldOverdueIds: heldOverdue, heldVanishedIds };
  const before = input.sessions.filter((s) => s < D);
  const trailing = before.slice(Math.max(0, before.length - lookback));
  const base = { sessionDate: D, eligible: listed.size, ...heldOut };
  if (trailing.length < lookback) return { ...base, ids: [], delistedIncluded: 0, terminalIds: [], insufficientHistory: true };
  const rows: LiquidityRow[] = [];
  for (const s of trailing) for (const r of input.rowsBySession.get(s) ?? []) if (listed.has(r.securityId)) rows.push(r);
  const ids = selectPitTopLiquid({ sessionDate: D, trailingSessions: trailing, rows, n: input.n, ...(input.exclude ? { exclude: input.exclude } : {}) });
  return { ...base, ids, delistedIncluded: ids.filter((id) => delistedIds.has(id)).length, terminalIds: ids.filter((id) => terminalAll.has(id)), insufficientHistory: false };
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

/** Default recovery of a VANISHED name (no bar on or after its terminal session): 0 bps = explicit total loss. */
export const DEFAULT_VANISHED_RECOVERY_BPS = 0;

export interface TerminalSettlement {
  liquidated: number;
  /** Subset of `liquidated` booked as vanished (total loss unless a recovery is configured). */
  vanished: number;
  proceeds: number;
  /** Value lost to the haircut / total losses vs the last traded prices (>= 0). */
  haircutLoss: number;
  totalLosses: number;
  remaining: Array<{ securityId: string; units: number; lastTradedPrice?: number }>;
}

/**
 * Settles every open position whose security is in `terminalIds` (use heldTerminalIds + heldOverdueIds from the merger) at the
 * haircut exit price; names in `opts.vanishedIds` (heldVanishedIds) are booked at lastTradedPrice * vanishedRecoveryBps (default 0 =
 * total loss). Never drops a position without booking its exit.
 */
export function settleTerminalPositions(
  positions: ReadonlyArray<{ securityId: string; units: number; lastTradedPrice?: number }>,
  terminalIds: ReadonlySet<string>,
  haircutBps: number = DEFAULT_DELISTING_HAIRCUT_BPS,
  opts: { allowZeroHaircut?: boolean; vanishedIds?: ReadonlySet<string>; vanishedRecoveryBps?: number } = {},
): TerminalSettlement {
  assertDelistingHaircutBps(haircutBps, opts);
  const recovery = opts.vanishedRecoveryBps ?? DEFAULT_VANISHED_RECOVERY_BPS;
  if (typeof recovery !== "number" || !Number.isFinite(recovery) || recovery < 0 || recovery > 10_000) return fail("vanished-recovery-bps");
  const out: TerminalSettlement = { liquidated: 0, vanished: 0, proceeds: 0, haircutLoss: 0, totalLosses: 0, remaining: [] };
  for (const p of positions) {
    if (!Number.isFinite(p.units)) fail("units");
    if (!terminalIds.has(p.securityId) && opts.vanishedIds?.has(p.securityId) !== true) {
      out.remaining.push(p);
      continue;
    }
    const isVanished = opts.vanishedIds?.has(p.securityId) === true;
    const known = p.lastTradedPrice !== undefined && Number.isFinite(p.lastTradedPrice) && p.lastTradedPrice > 0;
    const exit = isVanished ? (known ? p.lastTradedPrice! * (recovery / 10_000) : 0) : delistingExitPrice(p.lastTradedPrice, haircutBps, opts);
    if (isVanished) out.vanished += 1;
    const last = p.lastTradedPrice !== undefined && Number.isFinite(p.lastTradedPrice) && p.lastTradedPrice > 0 ? p.lastTradedPrice : 0;
    out.liquidated += 1;
    out.proceeds += p.units * exit;
    out.haircutLoss += p.units * (last - exit);
    if (exit === 0) out.totalLosses += 1;
  }
  return out;
}

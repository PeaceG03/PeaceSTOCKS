/** Delisted PIT universe merger: as-of-D inclusion, zero lookahead (perturbation), terminal sessions, delisting haircut. */
import assert from "node:assert/strict";
import test from "node:test";
import type { LiquidityRow } from "../autoresearch-intraday/data";
import { DEFAULT_VANISHED_RECOVERY_BPS, assertPreHoldoutSession, assertDelistingHaircutBps, DEFAULT_DELISTING_HAIRCUT_BPS, delistingExitPrice, listedAsOf, mergedPitUniverse, settleTerminalPositions, terminalSessionOf, type PitListing } from "./pit-merger";

// 30 weekday sessions in Jan-Feb 2025 (synthetic calendar; the merger takes the session list as given)
const SESSIONS: string[] = [];
for (let t = Date.parse("2025-01-01T00:00:00Z"); SESSIONS.length < 30; t += 86_400_000) {
  const d = new Date(t);
  if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) SESSIONS.push(d.toISOString().slice(0, 10));
}
const D = SESSIONS[25]!;
const ids = ["secA", "secB", "secC", "secD", "secE", "secF"];
const active: PitListing[] = [{ securityId: "secA" }, { securityId: "secB", listedFrom: "2020-01-02" }, { securityId: "secF", listedFrom: SESSIONS[26]! }];
const delisted: PitListing[] = [
  { securityId: "secC", listedFrom: "2019-01-02", delistedAt: SESSIONS[28]! }, // still listed on D
  { securityId: "secD", listedFrom: "2019-01-02", delistedAt: D }, // terminal on D
  { securityId: "secE", listedFrom: "2019-01-02", delistedAt: SESSIONS[20]! }, // gone before D
];
function rows(mult: (id: string, s: string) => number = () => 1): Map<string, LiquidityRow[]> {
  const m = new Map<string, LiquidityRow[]>();
  for (const s of SESSIONS) m.set(s, ids.map((id, k) => ({ securityId: id, sessionDate: s, open: 10, close: 10, volume: (1000 - k * 100) * mult(id, s), revision: 0 })));
  return m;
}

test("as-of-D inclusion: listed-from <= D and delisted-at >= D; not-yet-listed and already-delisted names excluded", () => {
  const u = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 10 });
  assert.equal(u.insufficientHistory, false);
  assert.deepEqual(u.ids, ["secA", "secB", "secC", "secD"]);
  assert.equal(u.delistedIncluded, 2);
  assert.deepEqual(u.terminalIds, ["secD"]);
  assert.equal(u.eligible, 4);
  assert.equal(listedAsOf({ securityId: "x", listedFrom: D }, D), true);
  assert.equal(listedAsOf({ securityId: "x", delistedAt: D }, D), true);
  assert.equal(listedAsOf({ securityId: "x", delistedAt: SESSIONS[24]! }, D), false);
  assert.equal(listedAsOf({ securityId: "x", listedFrom: SESSIONS[26]! }, D), false);
  // without the delisted listings the universe is survivorship-biased (only names alive today)
  const biased = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted: [], rowsBySession: rows(), n: 10 });
  assert.deepEqual(biased.ids, ["secA", "secB"]);
  // n caps the pick; ranking is by trailing dollar volume (ties by id)
  assert.deepEqual(mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 3 }).ids, ["secA", "secB", "secC"]);
  // the first 20 sessions have no full 20-session trailing window
  assert.equal(mergedPitUniverse({ sessionDate: SESSIONS[10]!, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 10 }).insufficientHistory, true);
});

test("zero lookahead: rows on/after D and the exact later delisting date never change the universe", () => {
  const base = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 3 });
  // explode the volume of the smallest names on D and every later session
  const future = rows((id, s) => (s >= D && (id === "secD" || id === "secC") ? 1e6 : 1));
  assert.deepEqual(mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: future, n: 3 }).ids, base.ids);
  // move secC's delisting date anywhere >= D
  for (const later of [D, SESSIONS[27]!, SESSIONS[29]!, "2030-01-02"]) {
    const moved = delisted.map((l) => (l.securityId === "secC" ? { ...l, delistedAt: later } : l));
    assert.deepEqual(mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted: moved, rowsBySession: rows(), n: 3 }).ids, base.ids, later);
  }
  // a past-session change DOES change it (the test can fail)
  const past = rows((id, s) => (s < D && id === "secD" ? 100 : 1));
  assert.deepEqual(mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: past, n: 3 }).ids, ["secD", "secA", "secB"]);
  // unsorted sessions / bad dates fail closed
  assert.throws(() => mergedPitUniverse({ sessionDate: D, sessions: [...SESSIONS].reverse(), active, delisted, rowsBySession: rows(), n: 3 }), /sessions-order/u);
  assert.throws(() => mergedPitUniverse({ sessionDate: "2025-1-2", sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 3 }), /session-date/u);
  assert.throws(() => mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted: [{ securityId: "x" }], rowsBySession: rows(), n: 3 }), /delisted-without-date/u);
});

test("terminal sessions: last session on/before the delisting date (weekend delisting -> Friday); a relisted security is not terminal", () => {
  const fri = SESSIONS.find((s) => new Date(`${s}T00:00:00Z`).getUTCDay() === 5 && s > SESSIONS[21]!)!;
  const sat = new Date(Date.parse(`${fri}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  assert.equal(terminalSessionOf(SESSIONS, sat), fri);
  assert.equal(terminalSessionOf(SESSIONS, "2024-12-31"), undefined);
  const weekend: PitListing[] = [{ securityId: "secC", listedFrom: "2019-01-02", delistedAt: sat }];
  assert.deepEqual(mergedPitUniverse({ sessionDate: fri, sessions: SESSIONS, active: [], delisted: weekend, rowsBySession: rows(), n: 5 }).terminalIds, ["secC"]);
  const relisted = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active: [...active, { securityId: "secD", listedFrom: SESSIONS[1]! }], delisted, rowsBySession: rows(), n: 10 });
  assert.ok(relisted.ids.includes("secD"));
  assert.deepEqual(relisted.terminalIds, []);
});

test("delisting liquidation: default 30% haircut, a missing price is a total loss, zero haircut needs an explicit ack, nothing vanishes", () => {
  assert.equal(DEFAULT_DELISTING_HAIRCUT_BPS, 3000);
  assert.equal(delistingExitPrice(10), 7);
  assert.equal(delistingExitPrice(10, 10_000), 0);
  assert.equal(delistingExitPrice(undefined), 0);
  assert.equal(delistingExitPrice(0), 0);
  assert.equal(delistingExitPrice(Number.NaN), 0);
  assert.throws(() => delistingExitPrice(10, 0), /zero-haircut-needs-explicit-ack/u);
  assert.equal(delistingExitPrice(10, 0, { allowZeroHaircut: true }), 10);
  for (const bad of [-1, 10_001, Number.NaN, Number.POSITIVE_INFINITY, "300" as unknown as number]) assert.throws(() => assertDelistingHaircutBps(bad), /haircut-bps/u);
  const s = settleTerminalPositions(
    [
      { securityId: "secD", units: 100, lastTradedPrice: 10 },
      { securityId: "secX", units: 5 },
      { securityId: "secA", units: 3, lastTradedPrice: 20 },
    ],
    new Set(["secD", "secX"]),
  );
  assert.equal(s.liquidated, 2);
  assert.equal(s.proceeds, 700);
  assert.equal(s.haircutLoss, 300);
  assert.equal(s.totalLosses, 1);
  assert.deepEqual(s.remaining, [{ securityId: "secA", units: 3, lastTradedPrice: 20 }]);
  assert.equal(s.liquidated + s.remaining.length, 3, "every position is either settled or kept");
});

// ---------------------------------------------------------------------------------------------------------------
// R6: holdout guard, held-name terminal exits, vanished-name settlement
// ---------------------------------------------------------------------------------------------------------------

test("R6 holdout guard: the merger refuses every session date >= 2026-08-27 and accepts the last dev date", () => {
  for (const d of ["2026-08-27", "2026-08-28", "2026-11-20", "2027-01-04"]) {
    assert.throws(() => assertPreHoldoutSession(d), /holdout-session/u, d);
    assert.throws(() => mergedPitUniverse({ sessionDate: d, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 3 }), /holdout-session/u, d);
  }
  assert.equal(assertPreHoldoutSession("2026-08-26"), "2026-08-26");
  assert.throws(() => assertPreHoldoutSession("2026-8-26"), /session-date/u);
});

test("R6 held names: terminal exit is flagged for a HELD name that dropped out of the top-N on its terminal day (not only picked ids)", () => {
  // n = 2: secD (terminal on D) ranks 4th and is NOT picked
  const u = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 2, held: ["secD", "secA", "secX"] });
  assert.deepEqual(u.ids, ["secA", "secB"]);
  assert.deepEqual(u.terminalIds, [], "not picked -> not in the picked terminal list");
  assert.deepEqual(u.heldTerminalIds, ["secD"], "but a held terminal name is always flagged");
  assert.deepEqual(u.heldOverdueIds, []);
  // not held -> not flagged; held list never changes the ranking
  const none = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 2 });
  assert.deepEqual(none.heldTerminalIds, []);
  assert.deepEqual(none.ids, u.ids);
  // flagged even when there is not enough history to rank at all
  const early = mergedPitUniverse({ sessionDate: SESSIONS[10]!, sessions: SESSIONS, active: [], delisted: [{ securityId: "secD", listedFrom: "2019-01-02", delistedAt: SESSIONS[10]! }], rowsBySession: rows(), n: 2, held: ["secD"] });
  assert.equal(early.insufficientHistory, true);
  assert.deepEqual(early.heldTerminalIds, ["secD"]);
  // the settlement books it at the haircut price (not dropped, not carried)
  const s = settleTerminalPositions([{ securityId: "secD", units: 10, lastTradedPrice: 10 }, { securityId: "secA", units: 1, lastTradedPrice: 10 }], new Set(u.heldTerminalIds));
  assert.equal(s.proceeds, 70);
  assert.deepEqual(s.remaining.map((p) => p.securityId), ["secA"]);
});

test("R6 vanished names: an overdue held name with no bar on/after its terminal session is a total loss (configurable); one that traded through is a normal haircut", () => {
  const noE = rows();
  for (const s of SESSIONS) if (s >= SESSIONS[20]!) noE.set(s, noE.get(s)!.filter((r) => r.securityId !== "secE"));
  const vanished = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: noE, n: 10, held: ["secE", "secA"] });
  assert.deepEqual(vanished.heldOverdueIds, ["secE"]);
  assert.deepEqual(vanished.heldVanishedIds, ["secE"]);
  assert.ok(!vanished.ids.includes("secE"));
  const pos = [{ securityId: "secE", units: 100, lastTradedPrice: 10 }, { securityId: "secA", units: 2, lastTradedPrice: 10 }];
  const settle = new Set([...vanished.heldTerminalIds, ...vanished.heldOverdueIds]);
  const total = settleTerminalPositions(pos, settle, DEFAULT_DELISTING_HAIRCUT_BPS, { vanishedIds: new Set(vanished.heldVanishedIds) });
  assert.equal(DEFAULT_VANISHED_RECOVERY_BPS, 0);
  assert.equal(total.liquidated, 1);
  assert.equal(total.vanished, 1);
  assert.equal(total.proceeds, 0);
  assert.equal(total.haircutLoss, 1000);
  assert.deepEqual(total.remaining.map((p) => p.securityId), ["secA"]);
  // configurable recovery; vanishedIds alone is enough to settle (never silently kept)
  const partial = settleTerminalPositions(pos, new Set(), DEFAULT_DELISTING_HAIRCUT_BPS, { vanishedIds: new Set(["secE"]), vanishedRecoveryBps: 1000 });
  assert.equal(partial.proceeds, 100);
  assert.equal(partial.liquidated, 1);
  assert.throws(() => settleTerminalPositions(pos, new Set(), 3000, { vanishedRecoveryBps: 10_001 }), /vanished-recovery-bps/u);
  // a name that DID trade on its terminal session (rows() has every id every session) is overdue but not vanished -> haircut
  const traded = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 10, held: ["secE"] });
  assert.deepEqual(traded.heldOverdueIds, ["secE"]);
  assert.deepEqual(traded.heldVanishedIds, []);
  assert.equal(settleTerminalPositions(pos.slice(0, 1), new Set(traded.heldOverdueIds)).proceeds, 700);
  // a relisted security (still listed on D through another listing) is neither terminal nor overdue
  const relisted = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active: [...active, { securityId: "secE", listedFrom: SESSIONS[22]! }], delisted, rowsBySession: rows(), n: 10, held: ["secE"] });
  assert.deepEqual([relisted.heldOverdueIds, relisted.heldTerminalIds, relisted.heldVanishedIds], [[], [], []]);
  // a held name delisted AFTER D is untouched
  const later = mergedPitUniverse({ sessionDate: D, sessions: SESSIONS, active, delisted, rowsBySession: rows(), n: 10, held: ["secC"] });
  assert.deepEqual([later.heldOverdueIds, later.heldTerminalIds], [[], []]);
});

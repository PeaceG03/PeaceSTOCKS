import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { autoresearchForwardMain, promotedCommitDays } from "../autoresearch-forward-cli";
import type { DevCacheCandidate, DevCacheSession } from "../research-dev-cache";
import { writeSyntheticStore } from "../research-fixture";
import { columnarFromForwardSessions, columnarFromSessions } from "./columnar";
import { assertForwardDate, HOLDOUT_END, MIN_COST_BPS_PER_SIDE } from "./constants";
import { decideWeights, evaluateSpec } from "./evaluator";
import { runAutoresearchLoop } from "./loop";
import { syntheticSessions, passingMetrics } from "./fixture";
import { buildForwardFeatureCache, forwardScoreableSessions, readForwardFeatureCache, syncForwardDataFromR2 } from "./forward-data";
import {
  assertForwardChampion,
  assertForwardReport,
  championsFromPromoted,
  FORWARD_MIN_SESSIONS,
  FORWARD_STATUSES,
  forwardTrackingReport,
  loadForwardChampions,
  NO_PROMOTED_CHAMPIONS,
  scoreForwardChampion,
  simulateForwardChampion,
  type ForwardChampion,
} from "./forward-tracker";
import { AutoresearchLedger, PROMOTED_STATUS, type TrialBody } from "./ledger";
import { DEFAULT_SEED_SPEC, hashStrategySpec, LEGACY_SPECS, type StrategySpec } from "./spec";

const tmp = () => mkdtempSync(join(tmpdir(), "ar-forward-"));
const settled = (s: DevCacheSession[]) => s.filter((x) => x.sessionDate < x.entryDate);

/** Synthetic forward sessions starting the first trading day after the holdout. */
function forwardSessions(n: number, seed = 11, start = "2026-11-23"): DevCacheSession[] {
  return settled(syntheticSessions({ sessions: n + 2, securities: 60, start, seed, emptySessionIndexes: [] }));
}

function champion(over: Partial<ForwardChampion> = {}, spec: StrategySpec = DEFAULT_SEED_SPEC): ForwardChampion {
  return {
    promotedSeq: 0,
    strategyHash: hashStrategySpec(spec),
    spec,
    promotedAt: "2026-11-21T15:00:00.000Z",
    firstScoredSessionDate: "2026-11-23",
    sourceTrialSeq: 0,
    sourceTrialHash: "a".repeat(64),
    ...over,
  };
}

const ALL_HOLDOUT_DAYS = (() => {
  const out: string[] = [];
  for (let t = Date.parse("2026-08-27T00:00:00Z"); t <= Date.parse("2026-11-20T00:00:00Z"); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
})();

test("anti-retroactive: promotedAt >= firstScoredSessionDate is refused (same day and later)", () => {
  assert.doesNotThrow(() => assertForwardChampion(champion()));
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-11-23T00:00:00.000Z" })), /AUTORESEARCH_FORWARD_RETROACTIVE:.*retroactive/u);
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-11-23T23:59:59Z" })), /promotedAt>=firstScoredSessionDate/u);
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-12-05T10:00:00Z" })), /promotedAt>=firstScoredSessionDate/u);
  // Day before is the latest allowed promotion (strict ISO date order).
  assert.doesNotThrow(() => assertForwardChampion(champion({ promotedAt: "2026-11-22T23:59:59.999Z" })));
  // A Champion committed (git) on/after its first scored day is retroactive too, whatever promotedAt says.
  assert.throws(() => assertForwardChampion(champion({ committedDay: "2026-11-23" })), /committed-on-or-after-firstScoredSessionDate/u);
  assert.throws(() => assertForwardChampion(champion({ committedDay: "2026-12-01" })), /committed-on-or-after/u);
  assert.throws(() => assertForwardChampion(champion({ committedDay: "garbage" })), /committed-on-or-after/u);
  assert.doesNotThrow(() => assertForwardChampion(champion({ committedDay: "2026-11-22" })));
  // Malformed dates fail closed.
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-11-21T10:00:00" })), /promotedAt-not-strict-iso/u);
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-11-21garbage" })), /promotedAt-not-strict-iso/u);
  assert.doesNotThrow(() => assertForwardChampion(champion({ promotedAt: "2026-11-21" })));
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-11-23" })), /promotedAt>=firstScoredSessionDate/u);
  assert.throws(() => assertForwardChampion(champion({ firstScoredSessionDate: "2026-11-31" })), /dates/u);
  // The frozen spec must hash to strategyHash.
  assert.throws(() => assertForwardChampion(champion({ strategyHash: "b".repeat(64) })), /spec-hash-mismatch/u);
});

test("post-holdout: firstScoredSessionDate <= 2026-11-20 is refused, every holdout day included", () => {
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-11-01T00:00:00Z", firstScoredSessionDate: HOLDOUT_END })), /first-scored-not-after-holdout/u);
  for (const day of ALL_HOLDOUT_DAYS) {
    assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-08-01T00:00:00Z", firstScoredSessionDate: day })), /AUTORESEARCH_FORWARD_RETROACTIVE/u, day);
    assert.throws(() => assertForwardDate(day, "t"), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u, day);
  }
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-01-01T00:00:00Z", firstScoredSessionDate: "2026-03-02" })), /first-scored-not-after-holdout/u);
  assert.doesNotThrow(() => assertForwardDate("2026-11-21", "t"));
});

test("holdout days are never scored: forward columns, forward cache sessions, and the tracker refuse them", () => {
  const holdoutSession = syntheticSessions({ sessions: 4, securities: 20, start: "2026-11-17", emptySessionIndexes: [] })[0]!;
  assert.ok(holdoutSession.sessionDate <= HOLDOUT_END);
  assert.throws(() => columnarFromForwardSessions([holdoutSession]), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
  // A post-holdout session whose exit is (impossibly) inside the holdout is refused too.
  const s = forwardSessions(3)[0]!;
  assert.throws(() => columnarFromForwardSessions([{ ...s, exitDate: "2026-11-20" }]), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT:exit/u);
  assert.throws(() => forwardScoreableSessions([{ ...s, entryDate: "2026-11-19" }], "2026-11-23"), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
  assert.throws(() => forwardScoreableSessions([s], HOLDOUT_END), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT:score-from/u);
  // The tracker drops everything before firstScoredSessionDate, so mixed input scores only forward days.
  const mixed = [...syntheticSessions({ sessions: 30, securities: 60, start: "2026-10-01", emptySessionIndexes: [] }).slice(0, 28), ...forwardSessions(10)];
  const r = scoreForwardChampion(mixed, champion(), { costBpsPerSide: 10, mPromoted: 1 });
  assert.equal(r.sessionsScored, 10);
  assert.ok(r.scoredFrom! >= r.firstScoredSessionDate && r.scoredFrom! > HOLDOUT_END);
  // A session on/after firstScored that is a holdout date cannot exist (first > holdout end), and a
  // forward-zone column refuses holdout dates inside decideWeights as well.
  const data = columnarFromForwardSessions(forwardSessions(5));
  data.dates[2] = "2026-11-20";
  assert.throws(() => decideWeights(data, DEFAULT_SEED_SPEC), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
  // Zone separation: the dev evaluator refuses forward data, and dev columns refuse forward dates.
  assert.throws(() => evaluateSpec(columnarFromForwardSessions(forwardSessions(5)), DEFAULT_SEED_SPEC, { costBpsPerSide: 10 }), /AUTORESEARCH_ZONE/u);
  assert.throws(() => columnarFromSessions(forwardSessions(3)), /AUTORESEARCH_REFUSED_HOLDOUT/u);
  // The search loop refuses forward-zone columns by zone (not only through its date guards).
  const dir = mkdtempSync(join(tmpdir(), "pr153-loop-zone-"));
  try {
    assert.throws(
      () => runAutoresearchLoop({ data: columnarFromForwardSessions(forwardSessions(5)), ledgerDir: dir, seed: 1, maxTrials: 1, maxSeconds: 60, costBpsPerSide: 10, runId: "z" }),
      /AUTORESEARCH_ZONE:loop-dev-only/u,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cost floor holds on the simulate path too, and same-day / holdout-boundary Champions are refused", () => {
  const sessions = forwardSessions(8);
  for (const bad of [0, 9.99, -1, Number.NaN]) assert.throws(() => simulateForwardChampion(sessions, champion(), bad), /AUTORESEARCH_COST_FLOOR/u, String(bad));
  assert.throws(() => assertForwardChampion(champion({ promotedAt: "2026-11-23T01:00:00Z", firstScoredSessionDate: "2026-11-23" })), /promotedAt>=firstScoredSessionDate/u);
  assert.throws(() => assertForwardChampion(champion({ firstScoredSessionDate: HOLDOUT_END })), /firstScoredSessionDate<=/u);
  assert.throws(() => assertForwardChampion(champion({ committedDay: "2026-11-23" })), /committed-on-or-after/u);
  assert.doesNotThrow(() => assertForwardChampion(champion({ committedDay: "2026-11-22" })));
});

test("only sessions >= firstScoredSessionDate are scored; the Champion starts flat on its first scored day", () => {
  const sessions = forwardSessions(30);
  const c = champion({ promotedAt: "2026-11-30T12:00:00Z", firstScoredSessionDate: sessions[10]!.sessionDate });
  const sim = simulateForwardChampion(sessions, c, 10);
  assert.equal(sim.daily.length, 20);
  assert.equal(sim.daily[0]!.sessionDate, sessions[10]!.sessionDate);
  // Flat start: the first scored day's turnover is exactly the bought weight.
  assert.ok(Math.abs(sim.daily[0]!.turnover - sim.daily[0]!.invested) < 1e-12);
  // Identical to scoring only the tail: no state from earlier forward days leaks in.
  const tail = simulateForwardChampion(sessions.slice(10), c, 10);
  assert.deepEqual(tail.daily, sim.daily);
});

test("cost floor: < 10 bps/side refused; full weight-change turnover charged at bps/10^4 every session", () => {
  const sessions = forwardSessions(25);
  for (const bad of [9.99, 5, 0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => scoreForwardChampion(sessions, champion(), { costBpsPerSide: bad, mPromoted: 1 }), /AUTORESEARCH_COST_FLOOR/u, String(bad));
    assert.throws(() => forwardTrackingReport({ champions: [], costBpsPerSide: bad }), /AUTORESEARCH_COST_FLOOR/u, String(bad));
  }
  assert.equal(MIN_COST_BPS_PER_SIDE, 10);
  const spec: StrategySpec = { ...DEFAULT_SEED_SPEC, rebalanceCadence: 1, weighting: { mode: "invvol", maxSingleWeight: 0.2 } };
  const sim = simulateForwardChampion(sessions, champion({}, spec), 10);
  const sim20 = simulateForwardChampion(sessions, champion({}, spec), 20);
  const { decisions, data } = sim;
  assert.ok(decisions && data);
  let prev = new Map<number, number>();
  for (const [t, d] of sim.daily.entries()) {
    const now = new Map<number, number>();
    for (let k = decisions.heldOffsets[t]!; k < decisions.heldOffsets[t + 1]!; k += 1) if (decisions.heldW[k]! > 0) now.set(decisions.heldSec[k]!, decisions.heldW[k]!);
    let turnover = 0;
    for (const [s, w] of now) turnover += Math.abs(w - (prev.get(s) ?? 0));
    for (const [s, w] of prev) if (!now.has(s)) turnover += w;
    if (t === sim.daily.length - 1) for (const w of now.values()) turnover += w; // conservative full exit at the end
    assert.ok(Math.abs(d.turnover - turnover) < 1e-12, `turnover t=${t}`);
    assert.ok(Math.abs(d.cost - (d.turnover * 10) / 10_000) < 1e-15, `cost t=${t}`);
    assert.ok(Math.abs(d.net - (d.gross - d.cost)) < 1e-15);
    assert.ok(Math.abs(sim20.daily[t]!.cost - 2 * d.cost) < 1e-15);
    prev = now;
  }
  assert.ok(sim.daily.some((d, t) => t > 0 && t < sim.daily.length - 1 && d.turnover > 0), "invvol rebalances are charged");
});

/** Hand-built sessions: 12 names, scored by MOMENTUM_60D only (rank = id order), equal weight. */
function handSessions(n: number, outcome: (t: number, i: number) => number | null, spy = (_t: number) => 0): DevCacheSession[] {
  const dates = syntheticSessions({ sessions: n + 2, securities: 1, start: "2026-11-23", emptySessionIndexes: [] }).map((s) => s.sessionDate);
  return Array.from({ length: n }, (_, t) => {
    const candidates: DevCacheCandidate[] = Array.from({ length: 12 }, (_, i) => ({
      securityId: `H${String(i).padStart(2, "0")}`,
      features: { MOMENTUM_60D: 12 - i, VOLATILITY_20D: 0.2 + 0.01 * i },
      improvement: null,
      extra: {} as DevCacheCandidate["extra"],
      outcome: outcome(t, i),
    }));
    const outs = candidates.map((c) => c.outcome).filter((v): v is number => v !== null);
    return { sessionDate: dates[t]!, entryDate: dates[t + 1]!, exitDate: dates[t + 2]!, universeSize: outs.length, universeMean: outs.reduce((a, b) => a + b, 0) / outs.length, spy: spy(t), candidates };
  });
}
const MOM_SPEC: StrategySpec = {
  version: 1,
  signal: { kind: "blend", terms: [{ feature: "MOMENTUM_60D", direction: 1, weight: 1, transform: "z" }], requirePositiveSignal: false },
  eligibility: {},
  selection: { topK: 10, exitRank: 10 },
  rebalanceCadence: 1,
  weighting: { mode: "equal", maxSingleWeight: 0.2 },
  volFloorAnnualized: 0.05,
};

test("missing outcome contributes 0 with NO survivor renormalization; cash earns 0%; weights bounded", () => {
  // Top 10 names (i = 0..9) each return +1%; name 3 has a missing outcome on session 1.
  const sessions = handSessions(4, (t, i) => (t === 1 && i === 3 ? null : 0.01));
  const sim = simulateForwardChampion(sessions, champion({}, MOM_SPEC), 10);
  assert.ok(Math.abs(sim.daily[0]!.gross - 0.01) < 1e-15);
  assert.ok(Math.abs(sim.daily[1]!.gross - 0.009) < 1e-15, "9 survivors x 0.1 x 1% (not renormalized to 1%)");
  assert.equal(sim.daily[1]!.holdings, 10);
  assert.ok(sim.maxSessionSingleWeight <= 0.2 && sim.maxSessionExposure <= 1 + 1e-12);
  // Cash (vol target scales the sleeve below 1 after 20 settled sessions) earns exactly 0%.
  const volSessions = handSessions(40, (t, i) => (i < 10 ? (t % 2 ? 0.03 : -0.028) : 0));
  const vt: StrategySpec = { ...MOM_SPEC, weighting: { mode: "equal", maxSingleWeight: 0.2, volTargetAnnualized: 0.05 } };
  const vsim = simulateForwardChampion(volSessions, champion({}, vt), 10);
  const scaled = vsim.daily.filter((d) => d.invested < 1 - 1e-9);
  assert.ok(scaled.length > 0, "vol target moved part of the book to cash");
  for (const [t, d] of vsim.daily.entries()) {
    const r = t % 2 ? 0.03 : -0.028;
    assert.ok(Math.abs(d.gross - d.invested * r) < 1e-12, `gross = invested x r (cash 0%) t=${t}`);
  }
});

test("m_promoted Holm adjustment: holmAdjustedP = min(1, rawP * m_promoted) for every Champion", () => {
  const sessions = forwardSessions(70, 5);
  const specs = [DEFAULT_SEED_SPEC, LEGACY_SPECS.hysteresis_hold_top25, LEGACY_SPECS.lowvol_q50_comp_hyst25_invvol];
  const champions = specs.map((s, k) => champion({ promotedSeq: k }, s));
  const report = forwardTrackingReport({ champions, sessions, costBpsPerSide: 10 });
  assert.equal(report.mPromoted, 3);
  assert.equal(report.promotedCount, 3);
  for (const c of report.champions) {
    assert.equal(c.mPromoted, 3);
    assert.equal(c.holmAdjustedP, Math.min(1, c.rawP * 3));
    const single = scoreForwardChampion(sessions, champions[c.promotedSeq]!, { costBpsPerSide: 10, mPromoted: 1 });
    assert.equal(single.rawP, c.rawP);
    assert.ok(c.holmAdjustedP >= single.holmAdjustedP);
  }
  assert.throws(() => scoreForwardChampion(sessions, champions[0]!, { costBpsPerSide: 10, mPromoted: 0 }), /M_PROMOTED/u);
});

test("statuses: INSUFFICIENT below 63 sessions, CANDIDATE / FAIL after; never PROVEN", () => {
  assert.deepEqual([...FORWARD_STATUSES], ["FORWARD_TRACKING_INSUFFICIENT_DAYS", "FORWARD_TRACKING_FAIL", "FORWARD_TRACKING_CANDIDATE"]);
  assert.ok(!FORWARD_STATUSES.some((s) => /PROVEN/u.test(s)));
  // Strong deterministic edge: top-10 names beat SPY and the universe every day by a steady margin.
  const good = (n: number) => handSessions(n, (t, i) => (i < 10 ? 0.004 + 0.001 * Math.sin(t + i) : -0.01), (t) => 0.0005 * Math.sin(t));
  const short = scoreForwardChampion(good(FORWARD_MIN_SESSIONS - 1), champion({}, MOM_SPEC), { costBpsPerSide: 10, mPromoted: 1 });
  assert.equal(short.status, "FORWARD_TRACKING_INSUFFICIENT_DAYS");
  assert.equal(short.sessionsScored, FORWARD_MIN_SESSIONS - 1);
  const long = scoreForwardChampion(good(FORWARD_MIN_SESSIONS), champion({}, MOM_SPEC), { costBpsPerSide: 10, mPromoted: 1 });
  assert.equal(long.status, "FORWARD_TRACKING_CANDIDATE", long.failures.join());
  // Reversed edge fails.
  const bad = handSessions(FORWARD_MIN_SESSIONS, (t, i) => (i < 10 ? -0.004 + 0.001 * Math.sin(t + i) : 0.01), (t) => 0.0005 * Math.sin(t));
  const failed = scoreForwardChampion(bad, champion({}, MOM_SPEC), { costBpsPerSide: 10, mPromoted: 1 });
  assert.equal(failed.status, "FORWARD_TRACKING_FAIL");
  assert.ok(failed.failures.includes("excess-vs-spy-not-positive"));
  // A huge promoted family pushes Holm above alpha: CANDIDATE becomes FAIL.
  assert.ok(long.rawP > 0 && long.holmAdjustedP === long.rawP);
  const bigFamily = Math.ceil(0.05 / long.rawP) + 1;
  const family = scoreForwardChampion(good(FORWARD_MIN_SESSIONS), champion({}, MOM_SPEC), { costBpsPerSide: 10, mPromoted: bigFamily });
  assert.equal(family.status, "FORWARD_TRACKING_FAIL");
  assert.ok(family.failures.includes("holm-adjusted-p-not-below-0.05"));
  // No scored sessions at all.
  const none = scoreForwardChampion([], champion(), { costBpsPerSide: 10, mPromoted: 1 });
  assert.equal(none.status, "FORWARD_TRACKING_INSUFFICIENT_DAYS");
  const rep = forwardTrackingReport({ champions: [champion({}, MOM_SPEC)], sessions: good(FORWARD_MIN_SESSIONS), costBpsPerSide: 10 });
  assert.doesNotMatch(JSON.stringify(rep), /PROVEN/u);
  assert.throws(() => assertForwardReport({ ...rep, champions: [{ ...rep.champions[0]!, status: "PROVEN" as never }] }), /champion-status|proven/iu);
  assert.throws(() => assertForwardReport({ ...rep, status: "PROVEN" as never }), /status|proven/iu);
  assert.throws(() => assertForwardReport({ ...rep, champions: [{ ...rep.champions[0]!, status: "FORWARD_TRACKING_PASSED" as never }] }), /champion-status/u);
  assert.throws(() => assertForwardReport({ ...rep, status: "FORWARD_TRACKING_PASSED" as never }), /AUTORESEARCH_FORWARD_REPORT:status/u);
  assert.throws(() => assertForwardReport({ ...rep, promotedCount: 0 }), /AUTORESEARCH_FORWARD_REPORT:status/u);
});

test("zero promoted Champions: clean NO_PROMOTED_CHAMPIONS report without data (library and CLI)", async () => {
  const r = forwardTrackingReport({ champions: [], costBpsPerSide: 10 });
  assert.equal(r.status, NO_PROMOTED_CHAMPIONS);
  assert.equal(r.promotedCount, 0);
  assert.equal(r.champions.length, 0);
  assert.equal(r.heldOutEvaluated, false);
  const dir = tmp();
  try {
    const ld = join(dir, "autoresearch-ledger");
    mkdirSync(ld);
    writeFileSync(join(ld, "trials.jsonl"), "");
    writeFileSync(join(ld, "promoted.jsonl"), "");
    const out = join(dir, "out", "forward.json");
    const rep = await autoresearchForwardMain(["track", "--ledger-dir", ld, "--out", out], { repoTop: dir });
    assert.equal((rep as { status: string }).status, NO_PROMOTED_CHAMPIONS);
    const written = JSON.parse(readFileSync(out, "utf8")) as { promotedCount: number; status: string };
    assert.deepEqual({ promotedCount: written.promotedCount, status: written.status }, { promotedCount: 0, status: "NO_PROMOTED_CHAMPIONS" });
    const plan = await autoresearchForwardMain(["plan", "--ledger-dir", ld], { repoTop: dir });
    assert.deepEqual(plan, { promotedCount: 0, scoreFrom: "" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("aggregate-only: forward report has no IDs / tickers / prices / series, and leaks are refused", () => {
  const sessions = forwardSessions(20);
  const rep = forwardTrackingReport({ champions: [champion()], sessions, costBpsPerSide: 10 });
  const text = JSON.stringify(rep);
  assert.doesNotMatch(text, /SYN\d{4}|securityId|ticker|"daily"|"weights"/u);
  assert.throws(() => assertForwardReport({ ...rep, champions: [{ ...rep.champions[0]!, securityId: "SYN0001" } as never] }), /AGGREGATE_ONLY_LEAK/u);
  assert.throws(() => assertForwardReport({ ...rep, daily: [1, 2] } as never), /AUTORESEARCH_AGGREGATE_ONLY/u);
  assert.throws(() => assertForwardReport({ ...rep, heldOutEvaluated: true as never }), /heldOutEvaluated/u);
  assert.throws(() => assertForwardReport({ ...rep, champions: [{ ...rep.champions[0]!, scoredFrom: "2026-11-20" }] }), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
  assert.throws(
    () => assertForwardReport({ ...rep, champions: [{ ...rep.champions[0]!, scoredFrom: "2026-11-21", firstScoredSessionDate: "2026-11-24" }] }),
    /report-scored-before-first/u,
  );
});

test("lookahead perturbation: shocking future features and unsettled outcomes never changes weights <= D", () => {
  const base = forwardSessions(40, 21);
  for (const cadence of [1, 5, 10] as const) {
    const spec: StrategySpec = { ...LEGACY_SPECS.hyst25_invvol_voltarget_10, rebalanceCadence: cadence };
    const c = champion({}, spec);
    const ref = simulateForwardChampion(base, c, 10);
    for (const D of [5, 21, 30]) {
      const shocked = base.map((s, t) => {
        if (t < D - 1) return s;
        return {
          ...s,
          candidates: s.candidates.map((x) => ({
            ...x,
            // D-1 and D outcomes are not known at D; later sessions' features are the future.
            outcome: x.outcome === null ? null : x.outcome * -7 + 0.05,
            features: t > D ? Object.fromEntries(Object.entries(x.features).map(([k, v]) => [k, v === null ? null : -3 * (v as number) + 1])) : x.features,
          })),
        };
      });
      const got = simulateForwardChampion(shocked, c, 10);
      const a = ref.decisions!;
      const b = got.decisions!;
      for (let t = 0; t <= D; t += 1) {
        // Drifted holdings on a non-rebalance session use returns already realized at its start (r_{t-1});
        // the shock touches outcomes of sessions >= D-1, so only t <= D-1 is guaranteed unchanged there.
        if (t === D && D % cadence !== 0) continue;
        assert.deepEqual(Array.from(b.heldSec.slice(b.heldOffsets[t], b.heldOffsets[t + 1])), Array.from(a.heldSec.slice(a.heldOffsets[t], a.heldOffsets[t + 1])), `cadence ${cadence} D ${D} t ${t}`);
        assert.deepEqual(Array.from(b.heldW.slice(b.heldOffsets[t], b.heldOffsets[t + 1])), Array.from(a.heldW.slice(a.heldOffsets[t], a.heldOffsets[t + 1])), `cadence ${cadence} D ${D} t ${t}`);
      }
    }
  }
});

test("forward cache: PIT features (bars <= D), sessions only after the holdout and >= scoreFrom, pending tail not emitted", async () => {
  const dir = tmp();
  try {
    const store = join(dir, "data");
    writeSyntheticStore(store, { from: "2025-10-01", to: "2026-12-18", names: 30, seed: 9 });
    const poisoned = join(dir, "poisoned");
    writeSyntheticStore(poisoned, { from: "2025-10-01", to: "2026-12-18", names: 30, seed: 9, poisonFrom: "2026-12-10" });
    const out = join(dir, "cache", "features.jsonl");
    await assert.rejects(buildForwardFeatureCache({ dataRoot: store, outFile: out, scoreFrom: HOLDOUT_END, minBars: 1, repoRoot: join(dir, "repo") }), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
    await assert.rejects(buildForwardFeatureCache({ dataRoot: store, outFile: join(dir, "repo", "x.jsonl"), scoreFrom: "2026-11-23", minBars: 1, repoRoot: join(dir, "repo") }), /inside-repo/u);
    const meta = await buildForwardFeatureCache({ dataRoot: store, outFile: out, scoreFrom: "2026-11-23", before: "2026-12-19", minBars: 1, repoRoot: join(dir, "repo") });
    assert.equal(meta.pendingSessions, 2);
    const { sessions } = await readForwardFeatureCache(out);
    assert.equal(sessions.length, meta.sessionCount);
    assert.ok(sessions.length >= 15);
    assert.ok(sessions.every((s) => s.sessionDate >= "2026-11-23" && s.sessionDate > HOLDOUT_END && s.exitDate > s.entryDate && s.entryDate > s.sessionDate));
    assert.ok(sessions.some((s) => s.candidates.length > 10));
    // PIT: poisoning bars from 2026-12-10 cannot change any feature of a session D < 2026-12-10.
    const pout = join(dir, "cache", "poisoned.jsonl");
    await buildForwardFeatureCache({ dataRoot: poisoned, outFile: pout, scoreFrom: "2026-11-23", before: "2026-12-19", minBars: 1, repoRoot: join(dir, "repo") });
    const p = await readForwardFeatureCache(pout);
    for (const s of sessions.filter((x) => x.sessionDate < "2026-12-10")) {
      const q = p.sessions.find((x) => x.sessionDate === s.sessionDate)!;
      assert.deepEqual(q.candidates.map((c) => [c.securityId, c.features, c.improvement]), s.candidates.map((c) => [c.securityId, c.features, c.improvement]), s.sessionDate);
    }
    // Tampered cache: a holdout session line is refused on read.
    const lines = readFileSync(out, "utf8").split("\n").filter(Boolean);
    const bad = JSON.parse(lines[1]!) as DevCacheSession;
    writeFileSync(join(dir, "tampered.jsonl"), `${lines[0]}\n${JSON.stringify({ ...bad, sessionDate: "2026-11-20" })}\n`);
    await assert.rejects(readForwardFeatureCache(join(dir, "tampered.jsonl")), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT|AUTORESEARCH_FORWARD_DATA/u);
    writeFileSync(join(dir, "badmeta.jsonl"), `${JSON.stringify({ ...JSON.parse(lines[0]!), kind: "dev-cache-meta" })}\n`);
    await assert.rejects(readForwardFeatureCache(join(dir, "badmeta.jsonl")), /AUTORESEARCH_FORWARD_DATA:meta/u);
    writeFileSync(join(dir, "badfrom.jsonl"), `${JSON.stringify({ ...JSON.parse(lines[0]!), scoreFrom: "2026-11-02" })}\n`);
    await assert.rejects(readForwardFeatureCache(join(dir, "badfrom.jsonl")), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("forward sync: read-only reader, warm-up months from scoreFrom - 370 days, never into the repo", async () => {
  const dir = tmp();
  try {
    const months = ["2025-10", "2025-11", "2026-06", "2026-09", "2026-11", "2026-12"].map((m) => `permanent/daily-bars/${m}.jsonl`);
    const calls: string[] = [];
    const reader = {
      async get(key: string) { calls.push(`get:${key}`); return new TextEncoder().encode("{}\n"); },
      async list(prefix: string) { calls.push(`list:${prefix}`); return [...months, "permanent/daily-bars/README.md"]; },
    };
    await assert.rejects(syncForwardDataFromR2({ reader, dest: join(dir, "d"), scoreFrom: "2026-11-20", repoRoot: join(dir, "repo") }), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
    await assert.rejects(syncForwardDataFromR2({ reader, dest: join(dir, "repo", "d"), scoreFrom: "2026-11-23", repoRoot: join(dir, "repo") }), /inside-repo/u);
    const r = await syncForwardDataFromR2({ reader, dest: join(dir, "d"), scoreFrom: "2026-11-23", repoRoot: join(dir, "repo") });
    assert.equal(r.loadFrom, "2025-11-18");
    assert.equal(r.dailyBarMonths, 5);
    assert.equal(r.skippedBeforeLoadMonth, 1);
    assert.equal(r.skippedOtherKeys, 1);
    assert.ok(calls.every((c) => c.startsWith("get:") || c.startsWith("list:")));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- ledger + git integration ----
const body = (i: number, over: Partial<TrialBody> = {}): TrialBody => {
  const spec: StrategySpec = { ...DEFAULT_SEED_SPEC, selection: { topK: 10 + i, exitRank: 60 } };
  return {
    timestamp: "2026-11-01T00:00:00.000Z", runId: "t", parentStrategyHash: null, mutationOp: i ? "adjust_top_k" : "seed",
    strategyHash: hashStrategySpec(spec), spec, costBpsPerSide: 10, devWindow: { from: "2025-03-03", to: "2026-08-26" },
    devMetrics: passingMetrics(), objective: 0.5, championScoreBefore: null, decision: "EXPLORATORY_KEEP", gateFailures: [],
    cumulativeSearchTrials: i + 1, rawP: 0.2, deflatedSharpe: 0.3, holmAdjustedP: 0.2 * (i + 1), heldOutEvaluated: false, ...over,
  };
};
const gitEnv = (dir: string, date?: string) => ({ PATH: process.env.PATH ?? "", HOME: dir, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", ...(date ? { GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date } : {}) });
const git = (dir: string, date: string | undefined, ...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv(dir, date) });

test("ledger + git: Champions load only from verified chains; --require-committed refuses late or uncommitted lines", async () => {
  const dir = tmp();
  try {
    git(dir, undefined, "init", "-q", "-b", "main");
    const ld = join(dir, "autoresearch-ledger");
    mkdirSync(ld);
    writeFileSync(join(ld, "promoted.jsonl"), "");
    const l = new AutoresearchLedger(ld);
    l.append(body(0));
    l.append(body(1));
    l.promote({ sourceTrialSeq: 0, firstScoredSessionDate: "2026-11-25", now: () => "2026-11-21T10:00:00.000Z" });
    git(dir, "2026-11-21T11:00:00Z", "add", "-A");
    git(dir, "2026-11-21T11:00:00Z", "commit", "-qm", "promote 0");
    // Second Champion promoted on time but only committed on its first scored day: retroactive.
    l.promote({ sourceTrialSeq: 1, firstScoredSessionDate: "2026-11-24", now: () => "2026-11-22T10:00:00.000Z" });
    assert.deepEqual(promotedCommitDays(dir, join(ld, "promoted.jsonl")), ["2026-11-21", null]);
    await assert.rejects(autoresearchForwardMain(["plan", "--ledger-dir", ld, "--require-committed"], { repoTop: dir }), /not-committed/u);
    git(dir, "2026-11-24T14:00:00Z", "add", "-A");
    git(dir, "2026-11-24T14:00:00Z", "commit", "-qm", "promote 1 late");
    assert.deepEqual(promotedCommitDays(dir, join(ld, "promoted.jsonl")), ["2026-11-21", "2026-11-24"]);
    await assert.rejects(autoresearchForwardMain(["plan", "--ledger-dir", ld, "--require-committed"], { repoTop: dir }), /committed-on-or-after-firstScoredSessionDate/u);
    // Without the git check both load (promotedAt is before firstScored for both).
    const champs = loadForwardChampions(ld);
    assert.equal(champs.length, 2);
    const plan = await autoresearchForwardMain(["plan", "--ledger-dir", ld], { repoTop: dir });
    assert.deepEqual(plan, { promotedCount: 2, scoreFrom: "2026-11-24" });
    // championsFromPromoted: commit-day list must line up with records.
    assert.throws(() => championsFromPromoted(l.readPromoted(), ["2026-11-21"]), /commit-days-length/u);
    // Tampering with a promoted line (retroactive firstScored) breaks the chain and is refused.
    const text = readFileSync(join(ld, "promoted.jsonl"), "utf8").replace('"firstScoredSessionDate":"2026-11-25"', '"firstScoredSessionDate":"2026-11-21"');
    writeFileSync(join(ld, "promoted.jsonl"), text);
    assert.throws(() => loadForwardChampions(ld), /AUTORESEARCH_LEDGER_TAMPERED/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("forward CLI refuses: --bps < 10, dates <= 2026-11-20, holdout / unseal / live / free-form score-from, research-ledger/", async () => {
  const dir = tmp();
  try {
    const ld = join(dir, "autoresearch-ledger");
    mkdirSync(ld);
    const out = join(dir, "o.json");
    await assert.rejects(autoresearchForwardMain(["track", "--ledger-dir", ld, "--out", out, "--bps", "9.99"], { repoTop: dir }), /AUTORESEARCH_COST_FLOOR/u);
    await assert.rejects(autoresearchForwardMain(["track", "--ledger-dir", ld, "--out", out, "--bps", "5"], { repoTop: dir }), /AUTORESEARCH_COST_FLOOR/u);
    await assert.rejects(autoresearchForwardMain(["build-cache", "--ledger-dir", ld, "--data", dir, "--out", out, "--before", "2026-11-20"], { repoTop: dir }), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
    await assert.rejects(autoresearchForwardMain(["promote", "--ledger-dir", ld, "--source-trial-seq", "0", "--first-scored-session-date", "2026-10-01"], { repoTop: dir }), /AUTORESEARCH_FORWARD_REFUSED_HOLDOUT/u);
    for (const bad of [["unseal"], ["--heldout-from", "x"], ["--live"], ["--alerts"], ["--publish"], ["--score-from", "2026-12-01"], ["--x", "holdout-eval-cli"]]) {
      await assert.rejects(autoresearchForwardMain(["track", "--ledger-dir", ld, "--out", out, ...bad], { repoTop: dir }), /AUTORESEARCH_FORWARD_ARG:refused/u, bad.join(" "));
    }
    await assert.rejects(autoresearchForwardMain(["track", "--ledger-dir", join(dir, "research-ledger"), "--out", out], { repoTop: dir }), /official-research-ledger/u);
    await assert.rejects(autoresearchForwardMain(["bogus", "--ledger-dir", ld], { repoTop: dir }), /unknown-command/u);
    await assert.rejects(autoresearchForwardMain(["sync", "--ledger-dir", ld, "--out", join(dir, "d")], { repoTop: dir }), /no-promoted-champions/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("end to end: promote -> build forward cache -> track (aggregate-only, Holm m=1, scored from firstScored)", async () => {
  const dir = tmp();
  try {
    const ld = join(dir, "autoresearch-ledger");
    mkdirSync(ld);
    const l = new AutoresearchLedger(ld);
    // The synthetic store has no SPY, so use a spec without the market-relative term.
    l.append(body(0, { spec: MOM_SPEC, strategyHash: hashStrategySpec(MOM_SPEC) }));
    await autoresearchForwardMain(["promote", "--ledger-dir", ld, "--source-trial-seq", "0", "--first-scored-session-date", "2026-11-30"], { repoTop: dir, now: () => "2026-11-27T09:00:00.000Z" });
    assert.equal(l.readPromoted()[0]!.status, PROMOTED_STATUS);
    const store = join(dir, "data");
    writeSyntheticStore(store, { from: "2025-10-01", to: "2026-12-18", names: 30, seed: 4 });
    const cache = join(dir, "cache", "f.jsonl");
    await assert.rejects(autoresearchForwardMain(["build-cache", "--ledger-dir", ld, "--data", store, "--out", cache, "--min-bars", "0"], { repoTop: join(dir, "repo") }), /min-bars/u);
    await autoresearchForwardMain(["build-cache", "--ledger-dir", ld, "--data", store, "--out", cache, "--before", "2026-12-19", "--min-bars", "1"], { repoTop: join(dir, "repo") });
    const out = join(dir, "forward.json");
    const rep = (await autoresearchForwardMain(["track", "--ledger-dir", ld, "--cache", cache, "--out", out], { repoTop: join(dir, "repo") })) as ReturnType<typeof forwardTrackingReport>;
    assert.equal(rep.promotedCount, 1);
    assert.equal(rep.champions[0]!.mPromoted, 1);
    assert.equal(rep.champions[0]!.scoredFrom, "2026-11-30");
    assert.equal(rep.champions[0]!.status, "FORWARD_TRACKING_INSUFFICIENT_DAYS");
    assert.equal(rep.champions[0]!.sessionsScored, 13);
    assert.ok(rep.champions[0]!.meanHoldingsOnActiveDays >= 10);
    assert.ok(rep.champions[0]!.maxSessionSingleWeight <= 0.2 && rep.champions[0]!.maxSessionExposure <= 1 + 1e-12);
    assert.doesNotMatch(readFileSync(out, "utf8"), /fx\d{3}|securityId|PROVEN/u);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("PR #152 B1 carry-over: 5d/10d weights drift honestly (no free daily rebalancing), cadence 1 unchanged", () => {
  // Same 10 names every session, very different returns: pure drift, no membership change.
  const sessions = handSessions(31, (_t, i) => (i < 10 ? (i % 2 ? 0.03 : -0.02) : 0));
  const run = (cadence: 1 | 5 | 10) => simulateForwardChampion(sessions, champion({}, { ...MOM_SPEC, rebalanceCadence: cadence }), 10).daily;
  const d1 = run(1);
  const d5 = run(5);
  assert.ok(d1.slice(1, -1).every((d) => d.turnover < 1e-12), "cadence 1 holds equal weights: no turnover");
  for (let t = 1; t < d5.length - 1; t += 1) {
    if (t % 5 === 0) assert.ok(d5[t]!.turnover > 1e-4, `rebalance session ${t} trades back from drifted weights`);
    else assert.ok(d5[t]!.turnover < 1e-12 && d5[t]!.cost < 1e-15, `session ${t} has no voluntary trades`);
  }
  assert.ok(d5[5]!.turnover > 0 && Math.abs(d5[5]!.cost - (d5[5]!.turnover * 10) / 10_000) < 1e-15);
  const d10 = run(10);
  assert.ok(d10[10]!.turnover > 1e-4 && d10[5]!.turnover < 1e-12);
});

test("PR #152 M1 carry-over: topK x maxSingleWeight >= 1 validated, meanInvestedWeight >= 0.80 gates CANDIDATE", () => {
  const thin: StrategySpec = { ...MOM_SPEC, weighting: { mode: "equal", maxSingleWeight: 0.05 } };
  assert.throws(() => assertForwardChampion(champion({ strategyHash: "0".repeat(64), spec: thin })), /spec-invalid|spec-hash-mismatch/u);
  assert.throws(() => simulateForwardChampion(handSessions(5, () => 0.01), champion({ spec: thin }), 10), /AUTORESEARCH_FORWARD_RETROACTIVE/u);
  // A winning book that sits mostly in cash (vol target 5% scales it down) never becomes a CANDIDATE.
  const vt: StrategySpec = { ...MOM_SPEC, weighting: { mode: "equal", maxSingleWeight: 0.2, volTargetAnnualized: 0.05 } };
  const rich = handSessions(FORWARD_MIN_SESSIONS + 10, (t, i) => (i < 10 ? 0.004 + 0.02 * Math.sin(t * 1.7) : -0.01), (t) => 0.0005 * Math.sin(t));
  const r = scoreForwardChampion(rich, champion({}, vt), { costBpsPerSide: 10, mPromoted: 1 });
  assert.ok(r.meanInvestedWeight < 0.8, String(r.meanInvestedWeight));
  assert.equal(r.status, "FORWARD_TRACKING_FAIL");
  assert.ok(r.failures.includes("MEAN_INVESTED_WEIGHT_BELOW_MIN"));
});

function seededNoFfPromotion(firstScored: string): { dir: string; ld: string } {
  const dir = tmp();
  git(dir, undefined, "init", "-q", "-b", "main");
  git(dir, "2026-11-30T12:00:00Z", "commit", "--allow-empty", "-qm", "init");
  git(dir, undefined, "checkout", "-q", "-b", "feature");
  const ld = join(dir, "autoresearch-ledger");
  mkdirSync(ld);
  writeFileSync(join(ld, "promoted.jsonl"), "");
  const l = new AutoresearchLedger(ld);
  l.append(body(0));
  l.promote({ sourceTrialSeq: 0, firstScoredSessionDate: firstScored, now: () => "2026-12-01T21:00:00Z" });
  git(dir, "2026-12-01T21:00:00Z", "add", "-A");
  git(dir, "2026-12-01T21:00:00Z", "commit", "-qm", "promote 0");
  git(dir, undefined, "checkout", "-q", "main");
  git(dir, "2026-12-10T12:00:00Z", "merge", "--no-ff", "-qm", "merge promotion", "feature");
  return { dir, ld };
}

test("git blame --first-parent: a --no-ff merge dates the line by the merge commit on main, not the branch commit", async () => {
  const early = seededNoFfPromotion("2026-12-03");
  try {
    assert.deepEqual(promotedCommitDays(early.dir, join(early.ld, "promoted.jsonl")), ["2026-12-10"]);
    await assert.rejects(
      autoresearchForwardMain(["plan", "--ledger-dir", early.ld, "--require-committed"], { repoTop: early.dir }),
      /committed-on-or-after-firstScoredSessionDate/u,
    );
  } finally { rmSync(early.dir, { recursive: true, force: true }); }

  const late = seededNoFfPromotion("2026-12-11");
  try {
    assert.deepEqual(promotedCommitDays(late.dir, join(late.ld, "promoted.jsonl")), ["2026-12-10"]);
    const plan = await autoresearchForwardMain(["plan", "--ledger-dir", late.ld, "--require-committed"], { repoTop: late.dir }) as { promotedCount: number };
    assert.equal(plan.promotedCount, 1);
  } finally { rmSync(late.dir, { recursive: true, force: true }); }
});

test("promotedCommitDays refuses a shallow repository before blame", () => {
  const src = tmp();
  try {
    git(src, undefined, "init", "-q", "-b", "main");
    const ld = join(src, "autoresearch-ledger");
    mkdirSync(ld);
    writeFileSync(join(ld, "promoted.jsonl"), "{}\n");
    git(src, "2026-12-01T21:00:00Z", "add", "-A");
    git(src, "2026-12-01T21:00:00Z", "commit", "-qm", "init");
    const parent = tmp();
    const dest = join(parent, "clone");
    try {
      execFileSync("git", ["-c", "protocol.file.allow=always", "clone", "-q", "--depth", "1", `file://${src}`, dest], { encoding: "utf8", env: gitEnv(parent) });
      assert.throws(
        () => promotedCommitDays(dest, join(dest, "autoresearch-ledger", "promoted.jsonl")),
        /AUTORESEARCH_FORWARD_ARG:shallow-repository/u,
      );
    } finally { rmSync(parent, { recursive: true, force: true }); }
  } finally { rmSync(src, { recursive: true, force: true }); }
});


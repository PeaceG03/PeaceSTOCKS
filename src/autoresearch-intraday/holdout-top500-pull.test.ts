/**
 * Targeted PIT top-500 holdout pull (holdout-top500-pull.ts) + the `top500` source of md-holdout-data.ts: PIT selection parity / zero
 * lookahead, the hard write-prefix guard, a full Reply Dust round trip that is bit-identical to the full-market source through
 * `runSealedHoldout`, resume / idempotency, and the exact range-manifest-missing diagnostic. Synthetic anonymous data only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryObjectClient } from "../object-store";
import { HOLDOUT_END } from "./constants";
import { assertIntradayColumnar } from "./columnar";
import { HOLDOUT_CONFIRM_TOKEN, runSealedHoldout } from "./md-holdout";
import {
  allowedHoldoutSyncKey,
  HOLDOUT_TOP500_PREFIX,
  holdoutEngineView,
  holdoutLogicalKey,
  holdoutPhysicalKey,
  holdoutRangeNeeds,
  holdoutRanges,
  holdoutSourceStore,
  loadHoldoutColumnar,
  loadHoldoutDaily,
  syncHoldoutData,
  syncHoldoutDailyInputs,
} from "./md-holdout-data";
import { FIXTURE_SESSIONS, fixtureReplyPages, holdoutRemoteFixture } from "./md-holdout-fixture";
import { parseTop500BudgetMs, planTop500Pull, runTop500Pull, top500Store, top500WriteGuard, TOP500_SPACING_MS } from "./holdout-top500-pull";
import { holdoutMain } from "./holdout-cli";

const N = 10;
const enc = new TextEncoder();
const tmp = (): string => mkdtempSync(join(tmpdir(), "top500-"));
const quiet = (): void => {};

async function dailyOf(store: MemoryObjectClient) {
  const dir = tmp();
  await syncHoldoutDailyInputs({ reader: store, dest: dir });
  return { daily: await loadHoldoutDaily(dir), dir };
}

/** A pull over the fixture remote with a fake Massive (byte-identical replies), counting requests. */
async function pull(store: MemoryObjectClient, opts: { budgetMs?: number; dry?: boolean } = {}) {
  const calls: Array<{ from: string; to: string }> = [];
  let ticks = 0;
  const workDir = tmp();
  try {
    const res = await runTop500Pull({
      reader: store,
      r2: store,
      fetchPages: async (sec, from, to) => {
        calls.push({ from, to });
        ticks += 1;
        return fixtureReplyPages(sec.securityId, from, to);
      },
      workDir,
      n: N,
      clock: () => ticks * 1000,
      ...(opts.budgetMs !== undefined ? { budgetMs: opts.budgetMs } : {}),
      ...(opts.dry ? { dry: true } : {}),
      log: quiet,
    });
    return { ...res, calls };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

const snapshot = async (store: MemoryObjectClient, prefix: string): Promise<Map<string, string>> => {
  const out = new Map<string, string>();
  for (const k of (await store.list(prefix)).sort()) out.set(k, Buffer.from((await store.get(k))!).toString("base64"));
  return out;
};

// ---------------------------------------------------------------------------------------------------------------

test("PIT top-500 selection: the pull plans exactly holdoutRangeNeeds (incl. SPY) per range, windows end at 2026-11-20, zero lookahead", async () => {
  const store = await holdoutRemoteFixture();
  const { daily, dir } = await dailyOf(store);
  try {
    const { needs, ranges } = holdoutRangeNeeds(daily, N);
    const { plans } = planTop500Pull(daily, N);
    assert.deepEqual(plans.map((p) => `${p.calendarFrom}_${p.calendarTo}`), ["2026-07-01_2026-08-31", "2026-09-01_2026-10-31", "2026-11-01_2026-12-31"]);
    assert.deepEqual(ranges, holdoutRanges());
    plans.forEach((p, ri) => {
      assert.deepEqual([...new Set(p.fetches.map((f) => f.securityId))].sort(), needs[ri], `range ${ri} ids == shared PIT needs`);
      assert.ok(needs[ri]!.includes(daily.spyId!), "SPY benchmark included");
      assert.ok(needs[ri]!.length <= N + 1 + 16);
      for (const f of p.fetches) assert.ok(f.fetchFrom >= "2026-07-01" && f.fetchTo <= HOLDOUT_END && f.fetchFrom >= p.calendarFrom && f.fetchTo <= p.calendarTo);
    });
    assert.deepEqual([plans[2]!.fetchFrom, plans[2]!.fetchTo], ["2026-11-01", "2026-11-20"], "open Nov..Dec range asks only up to the holdout end");
    assert.equal(plans[0]!.fetchFrom, "2026-07-01");
    // zero lookahead: a name that becomes hugely liquid ONLY on 2026-11-20 (the last day) enters no universe and no plan
    const before = JSON.stringify(holdoutRangeNeeds(daily, N).needs);
    daily.bySession.get(HOLDOUT_END)!.push({ securityId: "SYN0016", sessionDate: HOLDOUT_END, open: 1, close: 1, volume: 1e15, revision: 0 });
    for (const row of daily.bySession.get(HOLDOUT_END)!) if (row.securityId === "SYN0016") row.volume = 1e15;
    assert.equal(JSON.stringify(holdoutRangeNeeds(daily, N).needs), before, "the last day's volume changes no universe");
    // ... while the same spike one session earlier does enter the last day's universe (the ranking really is causal, D-1 and before)
    const prev = FIXTURE_SESSIONS.at(-2)!;
    for (const row of daily.bySession.get(prev)!) if (row.securityId === "SYN0016") row.volume = 1e15;
    assert.ok(holdoutRangeNeeds(daily, N).needs[2]!.includes("SYN0016"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hard write-prefix guard: every PUT outside intraday-holdout-top500/ (or any overwrite, or any dry-run PUT) is refused", async () => {
  const r2 = new MemoryObjectClient();
  const g = top500WriteGuard(r2);
  const body = enc.encode("x");
  for (const bad of ["permanent/tenmin-reply-dust/2026-07-01_2026-08-31/manifest.json", "tenmin-history/2026-11/x", "permanent/daily-bars/2026-11.jsonl", "intraday-holdout-top500", "intraday-holdout-top500x/a", "intraday-holdout-top500/../permanent/x", "/intraday-holdout-top500/a", "intraday-holdout-top500//a", "autoresearch-ledger/x"])
    await assert.rejects(g.put(bad, body), /INTRADAY_HOLDOUT_TOP500_PULL:put-outside-prefix/u, bad);
  await g.put("intraday-holdout-top500/ranges/2026-07-01_2026-08-31/a.rdust", body);
  await assert.rejects(g.put("intraday-holdout-top500/ranges/2026-07-01_2026-08-31/a.rdust", body), /would-overwrite/u);
  await assert.rejects(top500WriteGuard(r2, { dry: true }).put("intraday-holdout-top500/ranges/x", body), /dry-run-put/u);
  assert.deepEqual(await r2.list(""), ["intraday-holdout-top500/ranges/2026-07-01_2026-08-31/a.rdust"]);
  // canonical-key store: only the three holdout range folders map (to the top-500 prefix); everything else is refused before any PUT
  const s = top500Store(r2);
  await s.put("permanent/tenmin-reply-dust/2026-09-01_2026-10-31/b.rdust", body);
  assert.ok(await r2.get("intraday-holdout-top500/ranges/2026-09-01_2026-10-31/b.rdust"));
  assert.equal(await r2.get("permanent/tenmin-reply-dust/2026-09-01_2026-10-31/b.rdust"), undefined, "never the full-market prefix");
  for (const bad of ["permanent/tenmin-reply-dust/2024-09-01_2024-10-31/b.rdust", "permanent/tenmin-reply-dust/2026-05-01_2026-06-30/b.rdust", "permanent/daily-bars/2026-11.jsonl", "tenmin-history/x", "permanent/tenmin-reply-dust/2026-09-01_2026-10-31/"])
    await assert.rejects(s.put(bad, body), /top500-key-outside-holdout-ranges/u, bad);
  assert.deepEqual(await s.list("permanent/tenmin-reply-dust/2026-09-01_2026-10-31/"), ["permanent/tenmin-reply-dust/2026-09-01_2026-10-31/b.rdust"]);
  assert.equal(holdoutLogicalKey(holdoutPhysicalKey("permanent/tenmin-reply-dust/2026-11-01_2026-12-31/m", "top500"), "top500"), "permanent/tenmin-reply-dust/2026-11-01_2026-12-31/m");
  assert.equal(holdoutSourceStore(r2, "full"), r2, "full-market source untouched");
  assert.equal(allowedHoldoutSyncKey(`${HOLDOUT_TOP500_PREFIX}/ranges/2026-07-01_2026-08-31/x`, "top500"), true);
  assert.equal(allowedHoldoutSyncKey("permanent/tenmin-reply-dust/2026-07-01_2026-08-31/x", "top500"), false);
  assert.equal(allowedHoldoutSyncKey(`${HOLDOUT_TOP500_PREFIX}/ranges/2026-07-01_2026-08-31/x`, "full"), false);
  assert.equal(allowedHoldoutSyncKey(`${HOLDOUT_TOP500_PREFIX}/ranges/2026-05-01_2026-06-30/x`, "top500"), false);
  assert.throws(() => allowedHoldoutSyncKey("x", "other" as never), /tenmin-source/u);
  assert.equal(TOP500_SPACING_MS, 12_500);
  assert.equal(parseTop500BudgetMs(undefined), 5 * 3_600_000 + 15 * 60_000);
  for (const bad of ["0", "-1", "abc", String(321 * 60_000)]) assert.throws(() => parseTop500BudgetMs(bad), /budget-ms/u, bad);
});

test("full Dust round trip: pull -> intraday-holdout-top500/ -> syncHoldoutData -> buildHoldoutColumnar -> runSealedHoldout is bit-identical to the full-market source; nothing outside the prefix is written", async () => {
  const store = await holdoutRemoteFixture();
  const permanentBefore = await snapshot(store, "permanent/");
  const r = await pull(store);
  assert.equal(r.result, "sealed");
  assert.ok(r.calls.length > 0 && r.calls.every((c) => c.to <= HOLDOUT_END && c.from >= "2026-07-01"), "never a request for a bar after 2026-11-20");
  assert.deepEqual(await snapshot(store, "permanent/"), permanentBefore, "permanent/ (full-market ranges, daily bars, master) byte-identical");
  const all = await store.list("");
  assert.ok(all.filter((k) => !k.startsWith("permanent/")).every((k) => k.startsWith(`${HOLDOUT_TOP500_PREFIX}/ranges/`)), "every new object is under the top-500 prefix");
  for (const rg of holdoutRanges()) assert.ok(await store.get(`${HOLDOUT_TOP500_PREFIX}/ranges/${rg.calendarFrom}_${rg.calendarTo}/manifest.json`), "sealed manifest per range");
  const a = tmp();
  const b = tmp();
  try {
    const top = await syncHoldoutData({ reader: store, dest: join(a, "d"), n: N, source: "top500" });
    const full = await syncHoldoutData({ reader: store, dest: join(b, "d"), n: N, source: "full" });
    assert.equal(top.tenminObjectsMatched, full.tenminObjectsMatched, "same pages needed");
    assert.equal(top.tenminObjectsSkipped, 0, "the targeted pull holds only needed names");
    const ht = await loadHoldoutColumnar(join(a, "d"), N, "top500");
    const hf = await loadHoldoutColumnar(join(b, "d"), N, "full");
    assert.deepEqual(ht, hf, "identical holdout columnar");
    assertIntradayColumnar(holdoutEngineView(ht));
    assert.equal(JSON.stringify(runSealedHoldout(ht, { confirmToken: HOLDOUT_CONFIRM_TOKEN })), JSON.stringify(runSealedHoldout(hf, { confirmToken: HOLDOUT_CONFIRM_TOKEN })), "bit-identical sealed report");
    // the CLI reads the top-500 source when asked
    await holdoutMain(["sync", "--data-dir", join(a, "cli"), "--confirm-unseal", HOLDOUT_CONFIRM_TOKEN, "--tenmin-source", "top500"], { reader: store, log: quiet });
    await assert.rejects(holdoutMain(["sync", "--data-dir", join(a, "cli2"), "--confirm-unseal", HOLDOUT_CONFIRM_TOKEN, "--tenmin-source", "partial"], { reader: store, log: quiet }), /tenmin-source/u);
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test("resumable + idempotent: a budget stop keeps stored pages, the re-run fetches only what is missing, a third run makes zero requests", async () => {
  const store = await holdoutRemoteFixture();
  const dry = await pull(store, { dry: true });
  assert.equal(dry.result, "dry");
  assert.equal(dry.calls.length, 0, "dry run: no Massive request");
  assert.equal((await store.list(`${HOLDOUT_TOP500_PREFIX}/`)).length, 0, "dry run: no PUT");
  const planned = dry.ranges.reduce((a, x) => a + Number(x.planned), 0);
  const first = await pull(store, { budgetMs: 5_000 });
  assert.equal(first.result, "budget");
  assert.ok(first.calls.length >= 4 && first.calls.length < planned, `${first.calls.length} of ${planned}`);
  const stored = (await store.list(`${HOLDOUT_TOP500_PREFIX}/`)).length;
  assert.ok(stored > 0);
  const second = await pull(store);
  assert.equal(second.result, "sealed");
  assert.equal(first.calls.length + second.calls.length, planned, "every fetch requested exactly once across the two runs");
  const third = await pull(store);
  assert.equal(third.result, "sealed");
  assert.equal(third.calls.length, 0, "sealed ranges are skipped");
  assert.ok(third.ranges.every((x) => x.alreadySealed === 1));
});

test("range-manifest-missing: an absent manifest names the exact range; an absent page still fails closed", async () => {
  const store = await holdoutRemoteFixture();
  assert.equal((await pull(store)).result, "sealed");
  const dir = tmp();
  try {
    const noNov = { get: (k: string) => (k === `${HOLDOUT_TOP500_PREFIX}/ranges/2026-11-01_2026-12-31/manifest.json` ? Promise.resolve(undefined) : store.get(k)), list: (p: string) => store.list(p) };
    await assert.rejects(syncHoldoutData({ reader: noNov, dest: join(dir, "a"), n: N, source: "top500" }), (e: Error) => e.message === "INTRADAY_DATA:range-manifest-missing:2026-11-01_2026-12-31");
    const noNovFull = { get: (k: string) => (k === "permanent/tenmin-reply-dust/2026-11-01_2026-12-31/manifest.json" ? Promise.resolve(undefined) : store.get(k)), list: (p: string) => store.list(p) };
    await assert.rejects(syncHoldoutData({ reader: noNovFull, dest: join(dir, "b"), n: N, source: "full" }), (e: Error) => e.message === "INTRADAY_DATA:range-manifest-missing:2026-11-01_2026-12-31");
    const pages = (await store.list(`${HOLDOUT_TOP500_PREFIX}/ranges/2026-09-01_2026-10-31/`)).filter((k) => k.endsWith(".rdust"));
    const noPage = { get: (k: string) => (k === pages[0] ? Promise.resolve(undefined) : store.get(k)), list: (p: string) => store.list(p) };
    await assert.rejects(syncHoldoutData({ reader: noPage, dest: join(dir, "c"), n: N, source: "top500" }), /INTRADAY_HOLDOUT_DATA:missing-object/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * clean_unsealed_orphans / clean_orphans_only: the strict delete guard, the dry-run scan, the default fail-closed
 * STORED_PAGE_REQUEST_MISMATCH, the real cleanup that unblocks a 4-month pull, the TOCTOU re-check, orphans-only (0 Massive requests),
 * the strict CLI parsing and the workflow wiring. Offline, synthetic data only.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryObjectClient } from "../object-store";
import { fakeMassive, FAKE_BASE } from "./fixture.test-helper";
import { DelistedMassiveClient } from "./massive-delisted";
import { CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS, cleanDelistedOrphans, parseDelistedBoolEnv, scanDelistedOrphans } from "./orphans";
import { runDelistedPull, STORED_PAGE_REQUEST_MISMATCH, type DelistedPullReport, type DelistedOrphansOnlyReport } from "./pull";
import { delistedDeleteGuard, delistedOrphanPageInfo, delistedWriteGuard, readDelistedPage, writeDelistedPage } from "./store";

const enc = new TextEncoder();
const SCOPE = { from: "2025-09-01", to: "2025-12-31" };
const P = "delisted-survivorship";
const A = "lst_aaaaaaaaaaaaaaaaaaaaaaaa";
const B = "lst_bbbbbbbbbbbbbbbbbbbbbbbb";
const C = "lst_cccccccccccccccccccccccc";
const D = "lst_dddddddddddddddddddddddd";

/** MemoryObjectClient that records every delete / put / list prefix. */
class SpyStore extends MemoryObjectClient {
  deletes: string[] = [];
  puts: string[] = [];
  lists: string[] = [];
  override async delete(k: string): Promise<void> {
    this.deletes.push(k);
    return super.delete(k);
  }
  override async put(k: string, b: Uint8Array, m?: Record<string, string>): Promise<void> {
    this.puts.push(k);
    return super.put(k, b, m);
  }
  override async list(p: string): Promise<string[]> {
    this.lists.push(p);
    return super.list(p);
  }
}
const seed = async (s: MemoryObjectClient, keys: string[]) => {
  for (const k of keys) await s.put(k, enc.encode("x"));
};
const all = async (s: MemoryObjectClient) => s.list("");

async function pull(store: MemoryObjectClient, o: { dry?: boolean; clean?: boolean; only?: boolean; years?: 2 | 5; zstdProbe?: () => never } = {}): Promise<{ rep: DelistedPullReport; logs: string[]; requests: Array<{ path: string; search: string }> }> {
  let t = 1_000_000;
  const clock = () => t;
  const sleep = async (ms: number) => void (t += ms);
  const fm = fakeMassive(clock);
  const now = "2026-12-02T09:00:00.000Z";
  const client = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl: fm.fetchImpl, clock, sleep, now: () => now, retryBackoffMs: 0 });
  const logs: string[] = [];
  const workDir = mkdtempSync(join(tmpdir(), "delisted-orph-"));
  try {
    const rep = await runDelistedPull({ r2: store, client, workDir, clock, sleep, now: () => now, log: (s) => logs.push(s), planLookbackYears: o.years ?? 2, window: SCOPE, ...(o.dry ? { dry: true } : {}), ...(o.clean !== undefined ? { cleanUnsealedOrphans: o.clean } : {}) });
    return { rep, logs, requests: fm.requests };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
async function onlyRun(store: MemoryObjectClient, o: { dry?: boolean; clean?: boolean; only?: boolean }): Promise<{ rep: DelistedOrphansOnlyReport; logs: string[]; fetches: number; client: DelistedMassiveClient }> {
  let fetches = 0;
  const client = new DelistedMassiveClient({ apiKey: "fixture-key-not-real", baseUrl: FAKE_BASE, fetchImpl: (async () => ((fetches += 1), new Response("{}"))) as unknown as typeof fetch });
  const logs: string[] = [];
  const rep = await runDelistedPull({
    r2: store,
    client,
    workDir: tmpdir(),
    ...(o.dry ? { dry: true } : {}),
    ...(o.clean !== undefined ? { cleanUnsealedOrphans: o.clean } : {}),
    cleanOrphansOnly: true,
    zstdVersionProbe: () => {
      throw new Error("zstd probed");
    },
    log: (s) => logs.push(s),
  });
  return { rep, logs, fetches, client };
}
const noNames = (logs: string[]) => assert.doesNotMatch(logs.join("\n"), /SYN|lst_|massive\.com|fixture-key|delisted-survivorship|\.rdust|\/v2\//u);

test("delistedDeleteGuard: refuses a delete in a dry run, when clean_unsealed_orphans is not exactly true, and for every non-orphan-page key", async () => {
  const good = [`${P}/daily/${A}/page-001.rdust`, `${P}/actions/${A}/splits/page-001.rdust`, `${P}/actions/${A}/dividends/page-002.rdust`];
  const bad: unknown[] = [
    `other/daily/${A}/page-001.rdust`,
    `permanent/tenmin-reply-dust/2025-09-01_2025-10-31/x.rdust`,
    `${P}/daily/${A}/manifest.json`,
    `${P}/actions/${A}/manifest.json`,
    `${P}/catalog/v1/manifest.json`,
    `${P}/catalog/v1/pages/page-00001.rdust`,
    `${P}/tenmin/ranges/2025-09-01_2025-10-31/manifest.json`,
    `${P}/tenmin/ranges/2025-09-01_2025-10-31/abc.rdust`,
    `${P}/daily/${A}/../catalog/v1/pages/page-00001.rdust`,
    `${P}/daily/${A}/..`,
    `${P}//daily/${A}/page-001.rdust`,
    `${P}/daily//${A}/page-001.rdust`,
    `${P}\\daily\\${A}\\page-001.rdust`,
    `${P}/daily/${A}\\page-001.rdust`,
    `/${P}/daily/${A}/page-001.rdust`,
    `${P}/daily/%2e%2e/catalog/v1/pages/page-00001.rdust`,
    `${P}/daily/%2E%2E/catalog/v1/pages/page-00001.rdust`,
    `${P}/daily/%2e%2E/${A}/page-001.rdust`,
    `${P}/daily/${A}/page-001%2erdust`,
    `${P}/daily/${A}/page-001.rdust.bak`,
    `${P}/daily/${A}/page-1.rdust`,
    `${P}/daily/lst_short/page-001.rdust`,
    `${P}/daily/${A}/sub/page-001.rdust`,
    `${P}/daily/${A}/splits/page-001.rdust`,
    `${P}/actions/${A}/other/page-001.rdust`,
    `${P}/actions/${A}/page-001.rdust`,
    `${P}/daily/${A}/`,
    `${P}/`,
    P,
    "",
    42,
    null,
    undefined,
  ];
  for (const k of bad) assert.throws(() => delistedOrphanPageInfo(k), /^Error: R2_DELETE_GUARD_DELISTED:/u, String(k));
  for (const k of good) assert.equal(delistedOrphanPageInfo(k).manifestKey.endsWith("/manifest.json"), true, k);
  assert.deepEqual(delistedOrphanPageInfo(good[1]!), { dir: `${P}/actions/${A}`, manifestKey: `${P}/actions/${A}/manifest.json` });

  const store = new SpyStore();
  await seed(store, [...good, ...(bad.filter((k): k is string => typeof k === "string" && k.length > 0))]);
  const before = await all(store);
  for (const [enabled, dry, why] of [
    [true, true, "dry-run-delete"],
    [false, false, "not-enabled"],
    [false, true, "dry-run-delete"],
    ["true" as unknown as boolean, false, "not-enabled"],
    [1 as unknown as boolean, false, "not-enabled"],
    [true, undefined as unknown as boolean, "dry-run-delete"],
  ] as const)
    await assert.rejects(delistedDeleteGuard(store, { enabled, dry }).deleteOrphanPage(good[0]!), new RegExp(`R2_DELETE_GUARD_DELISTED:${why}$`, "u"), `${String(enabled)}/${String(dry)}`);
  const g = delistedDeleteGuard(store, { enabled: true, dry: false });
  for (const k of bad) await assert.rejects(g.deleteOrphanPage(k as string), /^Error: R2_DELETE_GUARD_DELISTED:/u, String(k));
  await assert.rejects(g.put(`${P}/daily/${A}/page-009.rdust`, enc.encode("x")), /R2_DELETE_GUARD_DELISTED:put-refused/u);
  assert.deepEqual(store.deletes, [], "nothing was deleted by any refusal");
  assert.deepEqual(await all(store), before);
  // the allowed keys: deleted only when enabled && !dry && the manifest is absent (the seeded manifests above make those dirs sealed)
  for (const k of good) assert.equal(await g.deleteOrphanPage(k), "sealed");
  assert.deepEqual(store.deletes, [], "a sealed directory is never touched");
  const fresh = new SpyStore();
  await seed(fresh, good);
  const fg = delistedDeleteGuard(fresh, { enabled: true, dry: false });
  for (const k of good) assert.equal(await fg.deleteOrphanPage(k), "deleted");
  assert.deepEqual(fresh.deletes, good);
  assert.deepEqual(await all(fresh), []);
  // a missing delete capability is refused (a client without delete)
  await assert.rejects(delistedDeleteGuard({ get: async () => undefined, head: async () => undefined, list: async () => [], put: async () => undefined }, { enabled: true, dry: false }).deleteOrphanPage(good[0]!), /R2_DELETE_GUARD_DELISTED:no-delete/u);
  // the write guard still never deletes and the delete guard is the only deleter
  assert.equal("delete" in delistedWriteGuard(store), false);
});

test("scan: unsealed daily / actions dirs only; sealed dirs, manifests, catalog/, tenmin/ and foreign keys are never candidates; LISTs only daily/ and actions/", async () => {
  const store = new SpyStore();
  await seed(store, [
    `${P}/daily/${A}/page-001.rdust`,
    `${P}/daily/${A}/page-002.rdust`,
    `${P}/actions/${B}/splits/page-001.rdust`,
    `${P}/actions/${B}/dividends/page-001.rdust`,
    `${P}/daily/${C}/page-001.rdust`,
    `${P}/daily/${C}/manifest.json`,
    `${P}/actions/${C}/splits/page-001.rdust`,
    `${P}/actions/${C}/manifest.json`,
    `${P}/catalog/v1/pages/page-00001.rdust`,
    `${P}/tenmin/ranges/2025-09-01_2025-10-31/x.rdust`,
    `${P}/daily/${D}/notes.txt`,
  ]);
  store.lists = [];
  const scan = await scanDelistedOrphans(store);
  assert.deepEqual([...scan.dirs.keys()].sort(), [`${P}/actions/${B}`, `${P}/daily/${A}`]);
  assert.equal(scan.objects, 4);
  assert.deepEqual(store.lists, [`${P}/daily/`, `${P}/actions/`]);
});

test("dry_run=true + clean_unsealed_orphans=true: logs `orphans: dirs=N objects=M`, 0 deletes, 0 puts, the orphan page stays", async () => {
  const store = new SpyStore();
  const keys = [`${P}/daily/${A}/page-001.rdust`, `${P}/daily/${A}/page-002.rdust`, `${P}/actions/${B}/splits/page-001.rdust`];
  await seed(store, keys);
  store.puts = [];
  const logs: string[] = [];
  const r = await cleanDelistedOrphans({ r2: store, enabled: true, dry: true, log: (s) => logs.push(s) });
  assert.deepEqual(logs, ["orphans: dirs=2 objects=3"]);
  assert.deepEqual({ dirs: r.dirs, objects: r.objects, cleanedDirs: r.cleanedDirs, deletedObjects: r.deletedObjects }, { dirs: 2, objects: 3, cleanedDirs: 0, deletedObjects: 0 });
  assert.equal(store.deletes.length, 0);
  assert.equal(store.puts.length, 0);
  for (const k of keys) assert.ok(await store.head(k), "orphan page still present");

  // through the whole pull: a dry run (even with the flag on) never deletes and never requests
  const full = new SpyStore();
  await seed(full, keys);
  const { rep, logs: pl, requests } = await pull(full, { dry: true, clean: true });
  assert.equal(rep.result, "dry");
  assert.equal(requests.length, 0);
  assert.equal(rep.puts, 0);
  assert.equal(full.deletes.length, 0);
  assert.ok(pl.includes("orphans: dirs=2 objects=3"), pl.join("\n"));
  assert.equal(rep.orphans?.deletedObjects, 0);
  for (const k of keys) assert.ok(await full.head(k));
  noNames(pl);
});

/** Seed a store with a complete scoped pull, then recreate the incident: SYNDLC's daily manifest is gone and page 1 carries another request span. */
async function incident(): Promise<{ store: SpyStore; orphanKeys: string[]; keep: string[]; before: string[] }> {
  const store = new SpyStore();
  const first = await pull(store, { clean: false });
  assert.equal(first.rep.coverage.status, "VERIFIED_WINDOW");
  const dailyManifest = (await store.list(`${P}/daily/`)).find((k) => k.endsWith("/manifest.json"))!;
  const dir = dailyManifest.slice(0, -"manifest.json".length);
  const pageKey = `${dir}page-001.rdust`;
  const stored = (await readDelistedPage(store, pageKey, 1))!;
  await store.delete(dailyManifest);
  await store.delete(pageKey);
  const other = stored.ref.request.replace(/\/day\/\d{4}-\d{2}-\d{2}\//u, "/day/2024-12-04/");
  assert.notEqual(other, stored.ref.request);
  await writeDelistedPage(delistedWriteGuard(store), pageKey, 1, { body: stored.body, request: other, fetchedAt: stored.ref.fetchedAt });
  // synthetic orphans (no manifest) and synthetic things that must never be touched
  const orphanKeys = [pageKey, `${P}/daily/${A}/page-001.rdust`, `${P}/daily/${A}/page-002.rdust`, `${P}/actions/${B}/splits/page-001.rdust`, `${P}/actions/${B}/dividends/page-001.rdust`];
  const keep = [`${P}/daily/${C}/page-001.rdust`, `${P}/daily/${C}/manifest.json`, `${P}/actions/${C}/splits/page-001.rdust`, `${P}/actions/${C}/manifest.json`, `${P}/tenmin/ranges/2024-11-01_2024-12-31/stray.rdust`];
  await seed(store, [...orphanKeys.slice(1), ...keep]);
  store.deletes = [];
  store.puts = [];
  return { store, orphanKeys, keep, before: await all(store) };
}

test("clean_unsealed_orphans=false (default): 0 deletes and an unsealed orphan with a different request span still fails closed with STORED_PAGE_REQUEST_MISMATCH", async () => {
  for (const clean of [undefined, false]) {
    const { store, before } = await incident();
    const { rep, logs } = await pull(store, clean === undefined ? {} : { clean });
    assert.equal(rep.result, "fatal");
    assert.equal(rep.stopReason, STORED_PAGE_REQUEST_MISMATCH);
    assert.equal(store.deletes.length, 0);
    assert.equal(rep.orphans, undefined);
    assert.ok(!logs.some((l) => l.startsWith("orphans:")), "no orphan scan at all by default");
    assert.deepEqual(await all(store), before, "nothing deleted, nothing sealed under the other span");
    noNames(logs);
  }
});

test("clean_unsealed_orphans=true + dry_run=false: deletes ONLY the unsealed orphan pages, never sealed dirs / manifests / catalog / tenmin, logs aggregate counts, and unblocks the 4-month pull", async () => {
  const { store, orphanKeys, keep, before } = await incident();
  const { rep, logs } = await pull(store, { clean: true });
  assert.deepEqual([...store.deletes].sort(), [...orphanKeys].sort());
  assert.ok(logs.includes("orphans: cleanedDirs=3 deletedObjects=5"), logs.join("\n"));
  assert.deepEqual({ cleanedDirs: rep.orphans?.cleanedDirs, deletedObjects: rep.orphans?.deletedObjects, skippedSealedDirs: rep.orphans?.skippedSealedDirs }, { cleanedDirs: 3, deletedObjects: 5, skippedSealedDirs: 0 });
  for (const k of keep) assert.ok(await store.head(k), `kept ${k.split("/")[1]}`);
  const after = await all(store);
  assert.ok(before.filter((k) => !orphanKeys.includes(k)).every((k) => after.includes(k)), "every other pre-existing object is still there");
  assert.ok(after.some((k) => k.startsWith(`${P}/catalog/v1/`) && k.endsWith("/manifest.json")), "catalog intact");
  assert.ok(after.some((k) => k.endsWith("/manifest.json") && k.startsWith(`${P}/tenmin/ranges/2025-11-01_2025-12-31/`)), "sealed range intact");
  // unblocked: the daily page of that listing was re-fetched under the right request and sealed again
  assert.notEqual(rep.result, "fatal");
  assert.equal(rep.stopReason, undefined);
  assert.equal(rep.result, "complete");
  assert.equal(rep.coverage.status, "VERIFIED_WINDOW");
  assert.deepEqual(rep.coverage.window, SCOPE);
  assert.ok(logs.some((l) => l.startsWith("coverage 2025-09-01..2025-12-31: delistedCoverage=VERIFIED_WINDOW")));
  assert.ok(logs.indexOf("orphans: cleanedDirs=3 deletedObjects=5") < logs.findIndex((l) => l.startsWith("catalog:")), "cleanup runs before the catalog phase");
  noNames(logs);
});

test("TOCTOU: a manifest that appears after the scan (HEAD non-null right before the DELETE) leaves the whole directory untouched; mid-directory sealing stops further deletes", async () => {
  const keys = [`${P}/daily/${A}/page-001.rdust`, `${P}/daily/${A}/page-002.rdust`, `${P}/daily/${A}/page-003.rdust`, `${P}/actions/${B}/splits/page-001.rdust`];
  class Race extends SpyStore {
    manifestHeads: string[] = [];
    sealAfter = 0; // number of manifest HEADs answered "absent" before the manifest "appears"
    override async head(k: string) {
      if (k.endsWith("/manifest.json")) {
        this.manifestHeads.push(k);
        if (this.manifestHeads.length > this.sealAfter) return { size: 1, metadata: {} };
      }
      return super.head(k);
    }
  }
  // sealed before the first delete: nothing deleted anywhere
  const a = new Race();
  await seed(a, keys);
  a.sealAfter = 0;
  const logsA: string[] = [];
  const ra = await cleanDelistedOrphans({ r2: a, enabled: true, dry: false, log: (s) => logsA.push(s) });
  assert.equal(a.deletes.length, 0);
  assert.equal(ra.deletedObjects, 0);
  assert.equal(ra.cleanedDirs, 0);
  assert.equal(ra.skippedSealedDirs, 2);
  assert.deepEqual((await a.list(`${P}/`)).sort(), [...keys].sort());
  assert.ok(logsA.includes("orphans: cleanedDirs=0 deletedObjects=0"));
  noNames(logsA);
  // the manifest is HEADed before EVERY delete (2nd HEAD sees it): exactly one page deleted, the rest of that dir stays
  const b = new Race();
  await seed(b, keys);
  b.sealAfter = 1;
  const rb = await cleanDelistedOrphans({ r2: b, enabled: true, dry: false, log: () => {} });
  assert.equal(b.deletes.length, 1);
  assert.equal(rb.deletedObjects, 1);
  assert.deepEqual(b.deletes, [keys[3]!], "dirs are processed in sorted order (actions/ before daily/)");
  assert.ok(b.manifestHeads.length >= 2);
});

test("clean_orphans_only: dry_run=true scans and logs `orphans: dirs=N objects=M`, 0 deletes, 0 Massive requests, no zstd probe, clean exit result", async () => {
  const store = new SpyStore();
  const keys = [`${P}/daily/${A}/page-001.rdust`, `${P}/actions/${B}/splits/page-001.rdust`, `${P}/actions/${B}/dividends/page-001.rdust`];
  await seed(store, [...keys, `${P}/daily/${C}/page-001.rdust`, `${P}/daily/${C}/manifest.json`]);
  store.puts = [];
  const before = await all(store);
  for (const clean of [true]) {
    const { rep, logs, fetches, client } = await onlyRun(store, { dry: true, clean });
    assert.equal(rep.result, "clean_orphans_only");
    assert.equal(rep.requests, 0);
    assert.equal(client.requests, 0);
    assert.equal(fetches, 0);
    assert.equal(rep.puts, 0);
    assert.deepEqual({ dirs: rep.orphans.dirs, objects: rep.orphans.objects, deletedObjects: rep.orphans.deletedObjects }, { dirs: 2, objects: 3, deletedObjects: 0 });
    assert.ok(logs.includes("orphans: dirs=2 objects=3"));
    assert.ok(logs.some((l) => /^RESULT clean_orphans_only requests=0 puts=0 deletedObjects=0 dry=true /u.test(l)), logs.join("\n"));
    assert.ok(!logs.some((l) => l.startsWith("catalog:") || l.startsWith("daily:")), "no pull phase ran");
    noNames(logs);
  }
  assert.equal(store.deletes.length, 0);
  assert.equal(store.puts.length, 0);
  assert.deepEqual(await all(store), before);
  // the orphan-only dry run is refused too without clean_unsealed_orphans
  await assert.rejects(onlyRun(store, { dry: true, clean: false }), new RegExp(`^Error: ${CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS}$`, "u"));
  assert.equal(store.deletes.length, 0);
});

test("clean_orphans_only + clean_unsealed_orphans + dry_run=false: deletes only the unsealed orphan pages with 0 Massive fetches, 0 puts, no zstd, no catalog / daily / actions / tenmin phase", async () => {
  const store = new SpyStore();
  const orphans = [`${P}/daily/${A}/page-001.rdust`, `${P}/daily/${A}/page-002.rdust`, `${P}/actions/${B}/splits/page-001.rdust`, `${P}/actions/${B}/dividends/page-001.rdust`];
  const keep = [`${P}/daily/${C}/page-001.rdust`, `${P}/daily/${C}/manifest.json`, `${P}/actions/${C}/splits/page-001.rdust`, `${P}/actions/${C}/manifest.json`, `${P}/catalog/v1/pages/page-00001.rdust`, `${P}/catalog/v1/manifest.json`, `${P}/tenmin/ranges/2025-09-01_2025-10-31/stray.rdust`];
  await seed(store, [...orphans, ...keep]);
  store.puts = [];
  const { rep, logs, fetches, client } = await onlyRun(store, { clean: true });
  assert.equal(rep.result, "clean_orphans_only");
  assert.equal(fetches, 0, "ZERO Massive fetches");
  assert.equal(client.requests, 0);
  assert.equal(rep.requests, 0);
  assert.equal(rep.puts, 0);
  assert.equal(store.puts.length, 0);
  assert.deepEqual([...store.deletes].sort(), [...orphans].sort());
  assert.deepEqual((await all(store)).sort(), [...keep].sort());
  assert.ok(logs.includes("orphans: cleanedDirs=2 deletedObjects=4"), logs.join("\n"));
  assert.ok(logs.some((l) => /^RESULT clean_orphans_only requests=0 puts=0 deletedObjects=4 dry=false /u.test(l)), logs.join("\n"));
  assert.ok(!logs.some((l) => /^(catalog|daily|actions|tenmin|window|plan|coverage):/u.test(l)), "no pull phase, no coverage claim");
  noNames(logs);
  // any Massive request would be refused outright while orphans-only runs
  assert.equal(client.beforeRequest, undefined);
});

test("clean_orphans_only=true + clean_unsealed_orphans=false: fails closed with CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS, 0 deletes, 0 requests (real and dry, orphans-only entry and plain entry)", async () => {
  const store = new SpyStore();
  await seed(store, [`${P}/daily/${A}/page-001.rdust`]);
  const before = await all(store);
  const re = new RegExp(`^Error: ${CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS}$`, "u");
  for (const dry of [false, true])
    for (const clean of [false, undefined]) {
      await assert.rejects(onlyRun(store, { dry, ...(clean === undefined ? {} : { clean }) }), re, `dry=${dry} clean=${String(clean)}`);
    }
  let fetches = 0;
  const client = new DelistedMassiveClient({ apiKey: "k", baseUrl: FAKE_BASE, fetchImpl: (async () => ((fetches += 1), new Response("{}"))) as unknown as typeof fetch });
  await assert.rejects(runDelistedPull({ r2: store, client, workDir: tmpdir(), cleanOrphansOnly: true, zstdVersionProbe: () => { throw new Error("zstd probed"); } }), re);
  assert.equal(fetches, 0);
  assert.equal(store.deletes.length, 0);
  assert.deepEqual(await all(store), before);
});

test("strict boolean parsing: only \"true\" / \"false\" / blank; anything else is refused", () => {
  assert.equal(parseDelistedBoolEnv("clean-unsealed-orphans", undefined), false);
  assert.equal(parseDelistedBoolEnv("clean-unsealed-orphans", ""), false);
  assert.equal(parseDelistedBoolEnv("clean-unsealed-orphans", "false"), false);
  assert.equal(parseDelistedBoolEnv("clean-unsealed-orphans", "true"), true);
  for (const v of ["TRUE", "True", "1", "0", "yes", "no", " true", "true ", "false\n", "null", "on"]) {
    assert.throws(() => parseDelistedBoolEnv("clean-unsealed-orphans", v), /^Error: DELISTED_SURVIVORSHIP_PULL:clean-unsealed-orphans-invalid$/u, JSON.stringify(v));
    assert.throws(() => parseDelistedBoolEnv("clean-orphans-only", v), /^Error: DELISTED_SURVIVORSHIP_PULL:clean-orphans-only-invalid$/u, JSON.stringify(v));
  }
});

test("CLI: invalid / inconsistent orphan options exit 1 before any R2 or Massive access; the default (unset) is false", async () => {
  const { spawnSync } = await import("node:child_process");
  const run = (args: string[], env: Record<string, string> = {}) => spawnSync(process.execPath, ["--import", "tsx", "src/delisted-survivorship/pull.ts", ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env } });
  for (const env of [{ DELISTED_CLEAN_UNSEALED_ORPHANS: "yes" }, { DELISTED_CLEAN_UNSEALED_ORPHANS: "TRUE" }, { DELISTED_CLEAN_ORPHANS_ONLY: "1" }, { DELISTED_CLEAN_UNSEALED_ORPHANS: "true", DELISTED_CLEAN_ORPHANS_ONLY: "maybe" }]) {
    const r = run(["dry-run"], env);
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.match(r.stdout, /RESULT fatal: DELISTED_SURVIVORSHIP_PULL$/mu);
  }
  for (const env of [{ DELISTED_CLEAN_ORPHANS_ONLY: "true" }, { DELISTED_CLEAN_ORPHANS_ONLY: "true", DELISTED_CLEAN_UNSEALED_ORPHANS: "false" }, { DELISTED_CLEAN_ORPHANS_ONLY: "true", DELISTED_CLEAN_UNSEALED_ORPHANS: "" }]) {
    for (const mode of ["dry-run", "run"]) {
      const r = run([mode], { ...env, GITHUB_ACTIONS: "true" });
      assert.equal(r.status, 1, `${mode} ${JSON.stringify(env)}`);
      assert.match(r.stdout, /RESULT fatal: CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS$/mu);
    }
  }
  // blank values = false: parsing passes and the run goes on to R2 config (absent here: fails there, not in the orphan options)
  const blank = run(["dry-run"], { DELISTED_CLEAN_UNSEALED_ORPHANS: "", DELISTED_CLEAN_ORPHANS_ONLY: "" });
  assert.doesNotMatch(blank.stdout, /clean-(unsealed-orphans|orphans-only)-invalid|CLEAN_ORPHANS_ONLY_REQUIRES/u);
});

test("workflow: clean_unsealed_orphans and clean_orphans_only default false, are passed via env:, and no run: body has ${{ }}", () => {
  const yml = readFileSync(new URL("../../.github/workflows/delisted-survivorship-pull.yml", import.meta.url), "utf8");
  assert.match(yml, /\n {6}clean_unsealed_orphans:\n {8}description: "[^"\n]+"\n {8}required: false\n {8}default: false\n {8}type: boolean\n/u);
  assert.match(yml, /\n {6}clean_orphans_only:\n {8}description: "[^"\n]+"\n {8}required: false\n {8}default: false\n {8}type: boolean\n/u);
  assert.match(yml, /\n {10}DELISTED_CLEAN_UNSEALED_ORPHANS: \$\{\{ inputs\.clean_unsealed_orphans \}\}\n/u);
  assert.match(yml, /\n {10}DELISTED_CLEAN_ORPHANS_ONLY: \$\{\{ inputs\.clean_orphans_only \}\}\n/u);
  const code = yml.split("\n").filter((l) => !/^\s*#/u.test(l)).join("\n");
  for (const block of code.split(/\n {8}run: \|\n/u).slice(1)) assert.doesNotMatch(block.split(/\n {6}- /u)[0]!, /\$\{\{/u);
});

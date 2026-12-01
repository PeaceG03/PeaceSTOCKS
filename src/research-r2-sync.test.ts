import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_HELDOUT_START,
  RESEARCH_SYNC_MISSING,
  RESEARCH_SYNC_NO_DAILY_BARS,
  RESEARCH_SYNC_OUT_IN_REPO,
  RESEARCH_SYNC_REFUSED_HELDOUT,
  syncResearchDataFromR2,
} from "./research-r2-sync";

const enc = (s: string) => new TextEncoder().encode(s);

function memoryReader(objects: Record<string, string>): {
  get: (key: string) => Promise<Uint8Array | undefined>;
  list: (prefix: string) => Promise<string[]>;
  putCalls: number;
  deleteCalls: number;
  gotKeys: string[];
  listedPrefixes: string[];
} {
  const store = new Map(Object.entries(objects).map(([k, v]) => [k, enc(v)]));
  const gotKeys: string[] = [];
  const listedPrefixes: string[] = [];
  return {
    gotKeys,
    listedPrefixes,
    putCalls: 0,
    deleteCalls: 0,
    async get(key: string) {
      gotKeys.push(key);
      return store.get(key);
    },
    async list(prefix: string) {
      listedPrefixes.push(prefix);
      return [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
    },
  };
}

const MASTER = "permanent/security-master.json";
const ACTIONS = "permanent/corporate-actions.jsonl";
const bars = (month: string) => `permanent/daily-bars/${month}.jsonl`;

function baseObjects(): Record<string, string> {
  return {
    [MASTER]: "[]",
    [ACTIONS]: "",
    [bars("2024-02")]: "{\"sessionDate\":\"2024-02-15\"}\n",
    [bars("2025-03")]: "{\"sessionDate\":\"2025-03-03\"}\n",
    [bars("2026-08")]: "{\"sessionDate\":\"2026-08-26\"}\n{\"sessionDate\":\"2026-08-27\"}\n",
    [bars("2026-09")]: "{\"sessionDate\":\"2026-09-01\"}\n",
    [bars("2026-10")]: "{\"sessionDate\":\"2026-10-15\"}\n",
    "permanent/daily-bars/README.txt": "not-a-month",
  };
}

test("syncResearchDataFromR2 writes only in-window objects and skips post-held-out months", async () => {
  const dest = mkdtempSync(join(tmpdir(), "research-sync-"));
  try {
    const reader = memoryReader(baseObjects());
    const result = await syncResearchDataFromR2({
      reader,
      dest,
      from: "2025-03-03",
      heldOutFrom: "2026-08-27",
    });
    assert.equal(result.heldOutFrom, "2026-08-27");
    assert.equal(result.from, "2025-03-03");
    assert.equal(result.loadFrom, "2024-02-27");
    assert.equal(result.lastMonthInclusive, "2026-08");
    assert.equal(result.dailyBarMonths, 3);
    assert.equal(result.skippedAfterHeldOutMonth, 2);
    assert.ok(result.objectsWritten >= 5);
    assert.ok(result.bytesWritten > 0);
    assert.deepEqual(reader.listedPrefixes, ["permanent/daily-bars/"]);
    assert.equal(reader.putCalls, 0);
    assert.equal(reader.deleteCalls, 0);
    assert.ok(!reader.gotKeys.includes(bars("2026-09")));
    assert.ok(!reader.gotKeys.includes(bars("2026-10")));
    assert.ok(!reader.gotKeys.includes("permanent/daily-bars/README.txt"));
    assert.ok(existsSync(join(dest, MASTER)));
    assert.ok(existsSync(join(dest, ACTIONS)));
    assert.ok(existsSync(join(dest, bars("2024-02"))));
    assert.ok(existsSync(join(dest, bars("2025-03"))));
    assert.ok(existsSync(join(dest, bars("2026-08"))));
    assert.equal(existsSync(join(dest, bars("2026-09"))), false);
    assert.equal(existsSync(join(dest, bars("2026-10"))), false);
    assert.equal(existsSync(join(dest, "permanent/daily-bars/README.txt")), false);
    assert.equal(readFileSync(join(dest, bars("2026-08")), "utf8"), baseObjects()[bars("2026-08")]);
    const months = readdirSync(join(dest, "permanent/daily-bars"));
    assert.deepEqual(months.sort(), ["2024-02.jsonl", "2025-03.jsonl", "2026-08.jsonl"]);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test("syncResearchDataFromR2 refuses a held-out start after the sealed window and dest inside the repo", async () => {
  const dest = mkdtempSync(join(tmpdir(), "research-sync-"));
  const reader = memoryReader(baseObjects());
  try {
    await assert.rejects(
      syncResearchDataFromR2({ reader, dest, from: "2025-03-03", heldOutFrom: "2026-08-28" }),
      new RegExp(RESEARCH_SYNC_REFUSED_HELDOUT),
    );
    await assert.rejects(
      syncResearchDataFromR2({ reader, dest, from: "2025-03-03", heldOutFrom: "2026-11-20" }),
      new RegExp(RESEARCH_SYNC_REFUSED_HELDOUT),
    );
    const repoDest = fileURLToPath(new URL("../research-sync-out", import.meta.url));
    await assert.rejects(
      syncResearchDataFromR2({ reader, dest: repoDest, from: "2025-03-03", heldOutFrom: DEFAULT_HELDOUT_START }),
      new RegExp(RESEARCH_SYNC_OUT_IN_REPO),
    );
    assert.equal(existsSync(join(dest, MASTER)), false);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test("syncResearchDataFromR2 fails closed when the master, actions, or in-window bars are missing", async () => {
  const dest = mkdtempSync(join(tmpdir(), "research-sync-"));
  try {
    await assert.rejects(
      syncResearchDataFromR2({
        reader: memoryReader({ [ACTIONS]: "", [bars("2025-03")]: "{}\n" }),
        dest,
        from: "2025-03-03",
        heldOutFrom: "2026-08-27",
      }),
      new RegExp(RESEARCH_SYNC_MISSING),
    );
    await assert.rejects(
      syncResearchDataFromR2({
        reader: memoryReader({ [MASTER]: "[]", [bars("2025-03")]: "{}\n" }),
        dest,
        from: "2025-03-03",
        heldOutFrom: "2026-08-27",
      }),
      new RegExp(RESEARCH_SYNC_MISSING),
    );
    await assert.rejects(
      syncResearchDataFromR2({
        reader: memoryReader({ [MASTER]: "[]", [ACTIONS]: "", [bars("2026-09")]: "{}\n" }),
        dest,
        from: "2025-03-03",
        heldOutFrom: "2026-08-27",
      }),
      new RegExp(RESEARCH_SYNC_NO_DAILY_BARS),
    );
    assert.equal(existsSync(join(dest, MASTER)), false);
  } finally {
    rmSync(dest, { recursive: true, force: true });
  }
});

test("research-r2-sync.ts is read-only: ReadOnlyR2Client with READ keys, no writes, no Massive, no holdout eval", () => {
  const src = readFileSync(new URL("./research-r2-sync.ts", import.meta.url), "utf8");
  assert.match(src, /ReadOnlyR2Client/u);
  assert.match(src, /PEACESTOCKS_R2_READ_ACCESS_KEY_ID/u);
  assert.match(src, /PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY/u);
  assert.match(src, /PEACESTOCKS_R2_ACCOUNT_ID/u);
  assert.match(src, /PEACESTOCKS_R2_BUCKET/u);
  assert.doesNotMatch(src, /PEACESTOCKS_R2_(ACCESS_KEY_ID|SECRET_ACCESS_KEY)\b/u);
  assert.doesNotMatch(src, /MASSIVE_|CLOUDFLARE_|holdout-eval/u);
  assert.doesNotMatch(src, /\.put\s*\(|\.delete\s*\(/u);
});

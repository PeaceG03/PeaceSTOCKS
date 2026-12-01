import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  ACTIVE_ONLY_DATA_WARNING,
  POST_BACKFILL_DATA_WARNING,
  loadResearchData,
  researchDataWarning,
} from "./research-harness-cli";

test("researchDataWarning: ACTIVE-only text iff no inactive bars; post-backfill note otherwise", () => {
  assert.equal(researchDataWarning(0), ACTIVE_ONLY_DATA_WARNING);
  assert.equal(researchDataWarning(1), POST_BACKFILL_DATA_WARNING);
  assert.equal(researchDataWarning(40), POST_BACKFILL_DATA_WARNING);
  assert.throws(() => researchDataWarning(-1), /INVALID_INACTIVE_BAR_COUNT/u);
  assert.throws(() => researchDataWarning(1.5), /INVALID_INACTIVE_BAR_COUNT/u);
  assert.doesNotMatch(ACTIVE_ONLY_DATA_WARNING, /\bticker\b/iu);
  assert.doesNotMatch(POST_BACKFILL_DATA_WARNING, /\bticker\b/iu);
  assert.match(POST_BACKFILL_DATA_WARNING, /inactive/iu);
  assert.match(POST_BACKFILL_DATA_WARNING, /delisted-history backfill/u);
  assert.match(ACTIVE_ONLY_DATA_WARNING, /ACTIVE-only backfill/u);
});

function writeTinyStore(root: string, status: "ACTIVE" | "INACTIVE"): void {
  mkdirSync(join(root, "permanent/daily-bars"), { recursive: true });
  const bars = [
    { securityId: "s1", sessionDate: "2026-08-25", open: 10, close: 10, volume: 1000, revision: 1 },
    { securityId: "s1", sessionDate: "2026-08-26", open: 10, close: 11, volume: 1000, revision: 1 },
  ];
  writeFileSync(join(root, "permanent/daily-bars", "2026-08.jsonl"), `${bars.map((b) => JSON.stringify(b)).join("\n")}\n`);
  writeFileSync(
    join(root, "permanent/security-master.json"),
    JSON.stringify([
      {
        securityId: "s1",
        currentSymbol: "SYM1",
        assetType: "STOCK",
        status,
        eligibility: "LEVEL_3",
        providerIdentities: [],
      },
    ]),
  );
  writeFileSync(join(root, "permanent/corporate-actions.jsonl"), "");
}

test("loadResearchData counts inactive bars and the warning follows the count", async () => {
  const activeRoot = mkdtempSync(join(tmpdir(), "warn-active-"));
  const inactiveRoot = mkdtempSync(join(tmpdir(), "warn-inactive-"));
  try {
    writeTinyStore(activeRoot, "ACTIVE");
    writeTinyStore(inactiveRoot, "INACTIVE");
    const active = await loadResearchData(activeRoot, "2026-08-25", "2026-08-27", 1);
    const inactive = await loadResearchData(inactiveRoot, "2026-08-25", "2026-08-27", 1);
    assert.equal(active.inactiveBarCount, 0);
    assert.equal(researchDataWarning(active.inactiveBarCount), ACTIVE_ONLY_DATA_WARNING);
    assert.equal(inactive.inactiveBarCount, 2);
    assert.equal(researchDataWarning(inactive.inactiveBarCount), POST_BACKFILL_DATA_WARNING);
  } finally {
    rmSync(activeRoot, { recursive: true, force: true });
    rmSync(inactiveRoot, { recursive: true, force: true });
  }
});

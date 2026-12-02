/**
 * CI check for BOTH crypto ledgers: the committed 12-pair v1 `autoresearch-crypto-ledger/` (unchanged rules) and the opt-in
 * 26-pair v2 `autoresearch-crypto-v2-ledger/` (manifest universeSize 26 / universeVersion "v2", same hash chain, EXPLORATORY_*
 * statuses only, heldOutEvaluated false, delistedCoverage "MISSING", survivorshipDisclosure true, cost >= 35 bps/side,
 * delay >= 1 bar, aggregate-only lines, empty promoted.jsonl, append-only against the base branch). Read-only git, no network.
 *   tsx src/autoresearch-crypto-v2-ledger-check.ts origin/main                           (tests.yml: both ledgers)
 *   tsx src/autoresearch-crypto-v2-ledger-check.ts HEAD --ledger-dir "$RUNNER_TEMP/autoresearch-crypto-v2-ledger"   (v2 only, a temp copy)
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cryptoCheckBase, cryptoLedgerProblems } from "./autoresearch-crypto-ledger-check";
import { assertCryptoLedgerDir, cryptoLedgerDirProblems, MANIFEST_FILE, PROMOTED_FILE, TRIALS_FILE } from "./autoresearch-crypto/ledger";
import { CRYPTO_V2_LEDGER_PROFILE, CRYPTO_V2_LEDGER_REL } from "./autoresearch-crypto/v2";

const gitOr = (top: string, args: string[]): string | undefined => {
  try {
    return execFileSync("git", ["-C", top, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};

/** Every problem of the v2 ledger directory; with a base, also append-only against it (a file absent at the base is new). */
export function cryptoV2LedgerProblems(top: string, base?: string, ledgerDir?: string): string[] {
  const dir = ledgerDir === undefined ? join(top, CRYPTO_V2_LEDGER_REL) : resolve(ledgerDir);
  assertCryptoLedgerDir(dir, top);
  if (!existsSync(dir)) return ["ledger-dir:missing"];
  const { problems } = cryptoLedgerDirProblems(dir, CRYPTO_V2_LEDGER_PROFILE);
  if (base) {
    for (const f of [MANIFEST_FILE, TRIALS_FILE, PROMOTED_FILE]) {
      const committed = gitOr(top, ["show", `${base}:${CRYPTO_V2_LEDGER_REL}/${f}`]);
      if (committed === undefined) continue;
      if (!existsSync(join(dir, f))) problems.push(`${f}:missing`);
      else {
        const now = readFileSync(join(dir, f), "utf8");
        if (f === MANIFEST_FILE ? now !== committed : !now.startsWith(committed)) problems.push(`${f}:not-append-only-vs-base`);
      }
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--ledger-dir");
  const ledgerDir = at >= 0 ? argv[at + 1] : undefined;
  if (at >= 0 && (!ledgerDir || ledgerDir.startsWith("--"))) throw new Error("MISSING_ARG:ledger-dir");
  const positional = argv.filter((_a, k) => !(at >= 0 && (k === at || k === at + 1)));
  const baseRef = positional[0] ?? "origin/main";
  const top = execFileSync("git", ["-C", process.cwd(), "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const base = cryptoCheckBase(top, baseRef);
  // With --ledger-dir only the v2 ledger (a temp copy) is checked; without it, both committed ledgers are.
  const v1 = ledgerDir === undefined ? cryptoLedgerProblems(top, base).map((p) => `v1:${p}`) : [];
  const v2 = cryptoV2LedgerProblems(top, base, ledgerDir).map((p) => `v2:${p}`);
  const problems = [...v1, ...v2];
  if (problems.length) {
    for (const p of problems) console.log(`CRYPTO_LEDGER_INVALID:${p}`);
    console.log(`::error title=Crypto autoresearch ledger invalid::crypto ledger(s) failed verification against ${baseRef} (merge base ${base.slice(0, 12)})`);
    process.exitCode = 1;
  } else console.log(`autoresearch crypto ledgers (${ledgerDir === undefined ? "v1 + v2" : "v2"}): valid and append-only against ${baseRef} (merge base ${base.slice(0, 12)})`);
}

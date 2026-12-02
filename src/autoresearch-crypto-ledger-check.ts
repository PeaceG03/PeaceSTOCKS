/**
 * CI check for autoresearch-crypto-ledger/: manifest stamps, hash chain, monotonic trialSeq and
 * cumulativeSearchTrials, EXPLORATORY_* statuses only (never PROVEN), heldOutEvaluated false,
 * `seed` only at trialSeq 0 and `seed_restart` only at trialSeq > 0,
 * delistedCoverage "MISSING", survivorshipDisclosure true, cost >= 35 bps/side, delay >= 1 bar
 * (>= 2 below 1h), untraded-end penalty >= 50 bps, strict ISO-8601 timestamps inside the dev window,
 * aggregate-only lines (no pair symbols / prices / per-pair PnL), empty promoted.jsonl, and append-only
 * against the base branch. Read-only git (argv arrays), no network.
 *   tsx src/autoresearch-crypto-ledger-check.ts origin/main                         (tests.yml)
 *   tsx src/autoresearch-crypto-ledger-check.ts HEAD --ledger-dir "$RUNNER_TEMP/autoresearch-crypto-ledger"
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertCryptoLedgerDir, CRYPTO_LEDGER_REL, cryptoLedgerDirProblems, MANIFEST_FILE, PROMOTED_FILE, TRIALS_FILE } from "./autoresearch-crypto/ledger";

export const CRYPTO_BASE_REF_MISSING = "CRYPTO_BASE_REF_MISSING";

const gitOr = (top: string, args: string[]): string | undefined => {
  try {
    return execFileSync("git", ["-C", top, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};

export function cryptoCheckBase(top: string, baseRef: string): string {
  const sha = gitOr(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`])?.trim();
  if (!sha) throw new Error(`${CRYPTO_BASE_REF_MISSING}:${baseRef}`);
  const base = gitOr(top, ["merge-base", "HEAD", sha])?.trim();
  if (!base) throw new Error(`${CRYPTO_BASE_REF_MISSING}:no-merge-base:${baseRef}`);
  return base;
}

export function cryptoLedgerProblems(top: string, base?: string, ledgerDir?: string): string[] {
  const dir = ledgerDir === undefined ? join(top, CRYPTO_LEDGER_REL) : resolve(ledgerDir);
  assertCryptoLedgerDir(dir, top);
  if (!existsSync(dir)) return ["ledger-dir:missing"];
  const { problems } = cryptoLedgerDirProblems(dir);
  if (base) {
    for (const f of [MANIFEST_FILE, TRIALS_FILE, PROMOTED_FILE]) {
      const committed = gitOr(top, ["show", `${base}:${CRYPTO_LEDGER_REL}/${f}`]);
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
  const problems = cryptoLedgerProblems(top, base, ledgerDir);
  if (problems.length) {
    for (const p of problems) console.log(`CRYPTO_LEDGER_INVALID:${p}`);
    console.log(`::error title=Crypto autoresearch ledger invalid::autoresearch-crypto-ledger/ failed verification against ${baseRef} (merge base ${base.slice(0, 12)})`);
    process.exitCode = 1;
  } else console.log(`autoresearch crypto ledger: valid and append-only against ${baseRef} (merge base ${base.slice(0, 12)})`);
}

/**
 * CI check for autoresearch-ledger/: hash chain, monotonic trialSeq and cumulativeSearchTrials,
 * strict EXPLORATORY_* statuses (never PROVEN), heldOutEvaluated === false, aggregate-only lines,
 * the promoted.jsonl anti-retroactive rule, and append-only against the base branch (the base's
 * file must be a byte-for-byte prefix of the work tree's). Read-only git with an argv array.
 * Usage (tests.yml): tsx src/autoresearch-ledger-check.ts origin/main
 * Usage (autoresearch.yml): tsx src/autoresearch-ledger-check.ts HEAD --ledger-dir "$RUNNER_TEMP/autoresearch-ledger"
 *   (verifies a run's working copy of the ledger, and that the committed files are byte prefixes of it).
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertAutoresearchLedgerDir, PROMOTED_FILE, TRIALS_FILE, verifyPromotedText, verifyTrialsText } from "./autoresearch/ledger";

export const AUTORESEARCH_LEDGER_REL = "autoresearch-ledger";
export const AUTORESEARCH_BASE_REF_MISSING = "AUTORESEARCH_BASE_REF_MISSING";

const gitOr = (top: string, args: string[]): string | undefined => {
  try {
    return execFileSync("git", ["-C", top, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};

export function autoresearchCheckBase(top: string, baseRef: string): string {
  const sha = gitOr(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`])?.trim();
  if (!sha) throw new Error(`${AUTORESEARCH_BASE_REF_MISSING}:${baseRef}`);
  const base = gitOr(top, ["merge-base", "HEAD", sha])?.trim();
  if (!base) throw new Error(`${AUTORESEARCH_BASE_REF_MISSING}:no-merge-base:${baseRef}`);
  return base;
}

/** Problems with the work tree's autoresearch ledger (empty = valid and append-only vs base). */
export function autoresearchLedgerProblems(top: string, base?: string, ledgerDir?: string): string[] {
  const dir = ledgerDir === undefined ? join(top, AUTORESEARCH_LEDGER_REL) : resolve(ledgerDir);
  assertAutoresearchLedgerDir(dir, top);
  const problems: string[] = [];
  const read = (f: string): string => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  const trialsText = read(TRIALS_FILE);
  const { records, problems: tp } = verifyTrialsText(trialsText);
  problems.push(...tp);
  const headFile = join(dir, `${TRIALS_FILE}.head`);
  if (records.length) {
    if (!existsSync(headFile)) problems.push("trials:head-missing");
    else {
      try {
        const head = JSON.parse(readFileSync(headFile, "utf8")) as { trialSeq?: number; hash?: string };
        const tip = records.at(-1)!;
        if (head.trialSeq !== tip.trialSeq || head.hash !== tip.hash) problems.push("trials:head-not-tip");
      } catch {
        problems.push("trials:head-unreadable");
      }
    }
  }
  problems.push(...verifyPromotedText(read(PROMOTED_FILE), records));
  if (base) {
    for (const f of [TRIALS_FILE, PROMOTED_FILE]) {
      const committed = gitOr(top, ["show", `${base}:${AUTORESEARCH_LEDGER_REL}/${f}`]);
      if (committed === undefined) continue; // not on the base yet
      if (!existsSync(join(dir, f))) problems.push(`${f}:missing`);
      else if (!read(f).startsWith(committed)) problems.push(`${f}:not-append-only-vs-base`);
    }
  }
  return problems;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--ledger-dir");
  const ledgerDir = at >= 0 ? argv[at + 1] : undefined;
  if (at >= 0 && (!ledgerDir || ledgerDir.startsWith("--"))) throw new Error("MISSING_ARG:ledger-dir");
  const positional = argv.filter((_, k) => at < 0 || (k !== at && k !== at + 1));
  const baseRef = positional[0] ?? "origin/main";
  const top = execFileSync("git", ["-C", process.cwd(), "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const base = autoresearchCheckBase(top, baseRef);
  const problems = autoresearchLedgerProblems(top, base, ledgerDir);
  if (problems.length) {
    for (const p of problems) console.log(`AUTORESEARCH_LEDGER_INVALID:${p}`);
    console.log(`::error title=Autoresearch ledger invalid::autoresearch-ledger/ failed verification against ${baseRef} (merge base ${base.slice(0, 12)})`);
    process.exitCode = 1;
  } else console.log(`autoresearch ledger: valid and append-only against ${baseRef} (merge base ${base.slice(0, 12)})`);
}

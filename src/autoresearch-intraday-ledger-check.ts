/**
 * CI check for autoresearch-intraday-ledger/: hash chain, monotonic trialSeq and cumulativeSearchTrials,
 * EXPLORATORY_* statuses only (never PROVEN), heldOutEvaluated false, delistedCoverage "MISSING",
 * survivorshipDisclosure true, execution / cost / penalty floors, strict ISO dates, aggregate-only lines,
 * no duplicate promotions, and append-only against the base branch. Read-only git (argv arrays).
 *   tsx src/autoresearch-intraday-ledger-check.ts origin/main                         (tests.yml)
 *   tsx src/autoresearch-intraday-ledger-check.ts HEAD --ledger-dir "$RUNNER_TEMP/autoresearch-intraday-ledger"
 *   ... --require-committed: every promoted line must be committed, dated by `git blame --first-parent`
 *   (the merge / squash that landed it), strictly before its firstScoredSessionDate; shallow repos refused.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promotedCommitDays } from "./autoresearch-forward-cli";
import { assertIntradayLedgerDir, INTRADAY_LEDGER_REL, PROMOTED_FILE, TRIALS_FILE, verifyIntradayPromotedText, verifyIntradayTrialsText } from "./autoresearch-intraday/ledger";

export const INTRADAY_BASE_REF_MISSING = "INTRADAY_BASE_REF_MISSING";

const gitOr = (top: string, args: string[]): string | undefined => {
  try {
    return execFileSync("git", ["-C", top, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return undefined;
  }
};

export function intradayCheckBase(top: string, baseRef: string): string {
  const sha = gitOr(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${baseRef}^{commit}`])?.trim();
  if (!sha) throw new Error(`${INTRADAY_BASE_REF_MISSING}:${baseRef}`);
  const base = gitOr(top, ["merge-base", "HEAD", sha])?.trim();
  if (!base) throw new Error(`${INTRADAY_BASE_REF_MISSING}:no-merge-base:${baseRef}`);
  return base;
}

export function intradayLedgerProblems(top: string, base?: string, ledgerDir?: string, options: { requireCommitted?: boolean } = {}): string[] {
  const dir = ledgerDir === undefined ? join(top, INTRADAY_LEDGER_REL) : resolve(ledgerDir);
  assertIntradayLedgerDir(dir, top);
  const problems: string[] = [];
  const read = (f: string): string => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : "");
  const { records, problems: tp } = verifyIntradayTrialsText(read(TRIALS_FILE));
  problems.push(...tp);
  const headFile = join(dir, `${TRIALS_FILE}.head`);
  if (records.length) {
    if (!existsSync(headFile)) problems.push("trials:head-missing");
    else {
      try {
        const head = JSON.parse(readFileSync(headFile, "utf8")) as { trialSeq?: number; hash?: string };
        if (head.trialSeq !== records.at(-1)!.trialSeq || head.hash !== records.at(-1)!.hash) problems.push("trials:head-not-tip");
      } catch {
        problems.push("trials:head-unreadable");
      }
    }
  }
  const promotedText = read(PROMOTED_FILE);
  problems.push(...verifyIntradayPromotedText(promotedText, records));
  if (options.requireCommitted) {
    const lines = promotedText.split("\n").filter((l) => l.length > 0);
    const days = promotedCommitDays(top, join(dir, PROMOTED_FILE));
    lines.forEach((line, k) => {
      let first = "";
      try {
        first = String((JSON.parse(line) as { firstScoredSessionDate?: unknown }).firstScoredSessionDate ?? "");
      } catch {
        first = "";
      }
      const day = days[k];
      if (!day) problems.push(`promoted:line-${k}:uncommitted`);
      else if (!(day < first)) problems.push(`promoted:line-${k}:committed-on-or-after-firstScoredSessionDate`);
    });
  }
  if (base) {
    for (const f of [TRIALS_FILE, PROMOTED_FILE]) {
      const committed = gitOr(top, ["show", `${base}:${INTRADAY_LEDGER_REL}/${f}`]);
      if (committed === undefined) continue;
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
  const positional = argv.filter((a, k) => !(at >= 0 && (k === at || k === at + 1)) && a !== "--require-committed");
  const baseRef = positional[0] ?? "origin/main";
  const top = execFileSync("git", ["-C", process.cwd(), "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  const base = intradayCheckBase(top, baseRef);
  const problems = intradayLedgerProblems(top, base, ledgerDir, { requireCommitted: argv.includes("--require-committed") });
  if (problems.length) {
    for (const p of problems) console.log(`INTRADAY_LEDGER_INVALID:${p}`);
    console.log(`::error title=Intraday autoresearch ledger invalid::autoresearch-intraday-ledger/ failed verification against ${baseRef} (merge base ${base.slice(0, 12)})`);
    process.exitCode = 1;
  } else console.log(`autoresearch intraday ledger: valid and append-only against ${baseRef} (merge base ${base.slice(0, 12)})`);
}

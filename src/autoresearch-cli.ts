/**
 * Standalone autoresearch CLI (Zone 1 in-loop dev search only). Offline: no provider, object store,
 * broker, network, or credentials. Reads a DevCacheMeta v3 features.jsonl (streamed), runs a
 * budget-capped deterministic loop, appends to an autoresearch ledger, writes an aggregate-only report.
 *
 * tsx src/autoresearch-cli.ts --dev-cache <features.jsonl> --ledger-dir <dir> --out <report.json>
 *   [--seed 1] [--max-trials 50] [--max-seconds 600] [--bps 10] [--run-id local]
 *   [--dev-to 2026-08-26] [--manifest-sha256 <sha>]
 * Refuses --bps < 10, any date >= 2026-08-27, holdout/unseal arguments, and research-ledger/.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadColumnarDevCache } from "./autoresearch/columnar";
import { assertDevDate, assertEngineCost, DEV_LAST_DATE, HOLDOUT_END, HOLDOUT_START } from "./autoresearch/constants";
import { assertAutoresearchArtifactAggregateOnly, assertAutoresearchLedgerDir } from "./autoresearch/ledger";
import { runAutoresearchLoop, type LoopSummary } from "./autoresearch/loop";
import { assertDevSealed } from "./research-baseline-artifact";

const REPO_TOP = fileURLToPath(new URL("..", import.meta.url));

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}
const intArg = (args: string[], key: string, fallback: string): number => {
  const raw = arg(args, key, fallback);
  const n = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(n)) throw new Error(`AUTORESEARCH_ARG_INVALID:${key}`);
  return n;
};

export interface AutoresearchReport extends LoopSummary {
  kind: "autoresearch-report";
  zone: "ZONE_1_IN_LOOP_DEV_SEARCH";
  from: string;
  developmentTo: string;
  heldOut: { from: string; to: string };
  devCacheVersion: 3;
  costBpsPerSide: number;
  seed: number;
  note: string;
}

export async function autoresearchMain(args: string[]): Promise<AutoresearchReport> {
  for (const bad of ["unseal", "--holdout", "--heldout-eval", "--evaluate-holdout", "--heldout-from", "--heldout-to", "--live", "--alerts"])
    if (args.includes(bad)) throw new Error(`AUTORESEARCH_DEV_ONLY:${bad}`);
  if (args.some((a) => /holdout-eval/u.test(a))) throw new Error("AUTORESEARCH_DEV_ONLY:holdout-eval");
  for (const a of args) if (/^\d{4}-\d{2}-\d{2}$/u.test(a)) assertDevDate(a, "arg");
  const bps = assertEngineCost(Number(arg(args, "bps", "10")));
  const devTo = arg(args, "dev-to", DEV_LAST_DATE);
  assertDevDate(devTo, "dev-to");
  const ledgerDir = arg(args, "ledger-dir");
  assertAutoresearchLedgerDir(ledgerDir, REPO_TOP);
  const out = arg(args, "out");
  const seed = intArg(args, "seed", "1");
  const maxTrials = intArg(args, "max-trials", "50");
  const maxSeconds = intArg(args, "max-seconds", "600");
  const runId = arg(args, "run-id", `local-seed-${seed}`);
  const manifest = args.includes("--manifest-sha256") ? arg(args, "manifest-sha256") : undefined;
  const data = await loadColumnarDevCache(arg(args, "dev-cache"), { devTo, ...(manifest ? { expectedManifestSha256: manifest } : {}) });
  if (data.sessionCount < 3) throw new Error("AUTORESEARCH_INSUFFICIENT_DEV_DATA");
  const summary = runAutoresearchLoop({ data, ledgerDir: resolve(ledgerDir), seed, maxTrials, maxSeconds, costBpsPerSide: bps, runId });
  const report: AutoresearchReport = {
    kind: "autoresearch-report",
    zone: "ZONE_1_IN_LOOP_DEV_SEARCH",
    ...summary,
    from: summary.devWindow.from,
    developmentTo: summary.devWindow.to,
    heldOut: { from: HOLDOUT_START, to: HOLDOUT_END },
    devCacheVersion: 3,
    costBpsPerSide: bps,
    seed,
    note: "Exploratory in-loop search on re-used development sessions. A KEEP is a hypothesis for prospective forward paper-tracking only, not evidence of an edge.",
  };
  assertAutoresearchArtifactAggregateOnly(report);
  assertDevSealed(report);
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`autoresearch: trials=${summary.trialsThisRun} cumulative=${summary.cumulativeSearchTrials} keep=${summary.decisions.EXPLORATORY_KEEP} revert=${summary.decisions.EXPLORATORY_REVERT} reject=${summary.decisions.EXPLORATORY_REJECT_GATE} stop=${summary.stopReason} heldOutEvaluated=false`);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await autoresearchMain(process.argv.slice(2));

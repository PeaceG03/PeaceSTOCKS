/**
 * One-shot sealed-holdout CLI (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.9). Evaluates the SINGLE frozen candidate in md-holdout.ts; there is no
 * way to pass, override or select a spec, a seed, a cost, a delay, a grid or a trial budget.
 *
 *   sync  --data-dir <dir> --confirm-unseal UNSEAL-SEQ876-69E1950F [--tenmin-source full|top500]   read-only R2 GET/LIST of exactly the holdout + warmup inputs
 *   run   --data-dir <dir> --out <report.json> --confirm-unseal UNSEAL-SEQ876-69E1950F [--tenmin-source full|top500]
 *   check --file <report.json>                                              re-runs the honesty + aggregate-only check on a written report
 *
 * Every flag is allow-listed per command; any other flag, a repeated flag, a stray positional or a missing / wrong confirmation token is
 * refused before any file is read. The data folder must be outside the repo.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertOutsideRepo } from "../autoresearch/forward-data";
import { ReadOnlyR2Client } from "../r2-read-client";
import { INTRADAY_SYNC_CONCURRENCY_DEFAULT, type IntradaySyncReader } from "./data";
import { assertHoldoutConfirmToken, assertHoldoutReportFile, formatHoldoutSummary, runSealedHoldout, type HoldoutReport } from "./md-holdout";
import { assertHoldoutTenMinSource, loadHoldoutColumnar, syncHoldoutData, type HoldoutColumnar, type HoldoutTenMinSource } from "./md-holdout-data";

export const HOLDOUT_ARG = "INTRADAY_HOLDOUT_ARG";
const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));

const ALLOWED: Record<string, readonly string[]> = {
  sync: ["data-dir", "confirm-unseal", "tenmin-source"],
  run: ["data-dir", "out", "confirm-unseal", "tenmin-source"],
  check: ["file"],
};
/** Optional flags (everything else listed above is required). `--tenmin-source full|top500` picks the 10-minute source, default full. */
const OPTIONAL = new Set(["tenmin-source"]);

/** Strict flag parser: only the command's allow-listed `--flag value` pairs, no repeats, no positionals. */
export function parseHoldoutArgs(args: readonly string[]): { command: string; flags: Map<string, string> } {
  const command = args[0];
  if (!command || !(command in ALLOWED)) throw new Error(`${HOLDOUT_ARG}:command:${String(command)}`);
  const allowed = ALLOWED[command]!;
  const flags = new Map<string, string>();
  for (let i = 1; i < args.length; i += 2) {
    const k = args[i]!;
    if (!k.startsWith("--")) throw new Error(`${HOLDOUT_ARG}:refused:positional:${k}`);
    const name = k.slice(2);
    if (!allowed.includes(name)) throw new Error(`${HOLDOUT_ARG}:refused:${k}`);
    if (flags.has(name)) throw new Error(`${HOLDOUT_ARG}:refused:repeated:${k}`);
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${name}`);
    flags.set(name, v);
  }
  for (const name of allowed) if (!OPTIONAL.has(name) && !flags.has(name)) throw new Error(`MISSING_ARG:${name}`);
  if (flags.has("tenmin-source")) assertHoldoutTenMinSource(flags.get("tenmin-source"));
  return { command, flags };
}

export interface HoldoutCliDeps {
  reader?: IntradaySyncReader;
  env?: NodeJS.ProcessEnv;
  log?: (s: string) => void;
  /** Test seam: replaces the synced-data loader (production: `loadHoldoutColumnar(dataDir, undefined, source)`). */
  loadData?: (dataDir: string, source: HoldoutTenMinSource) => Promise<HoldoutColumnar>;
}

export async function holdoutMain(args: string[], deps: HoldoutCliDeps = {}): Promise<unknown> {
  const { command, flags } = parseHoldoutArgs(args);
  const log = deps.log ?? ((s: string) => console.log(s));
  if (command === "check") {
    const r = assertHoldoutReportFile(flags.get("file")!);
    log(`holdout report check: honesty stamps + aggregate-only OK (heldOutEvaluated=true proven=false delistedCoverage=MISSING)`);
    return r;
  }
  assertHoldoutConfirmToken(flags.get("confirm-unseal")); // before any file or network access
  const dataDir = flags.get("data-dir")!;
  const source = assertHoldoutTenMinSource(flags.get("tenmin-source") ?? "full");
  assertOutsideRepo(dataDir, REPO_TOP);
  if (command === "sync") {
    const env = deps.env ?? process.env;
    const reader =
      deps.reader ??
      new ReadOnlyR2Client({ accountId: env.PEACESTOCKS_R2_ACCOUNT_ID, bucket: env.PEACESTOCKS_R2_BUCKET, accessKeyId: env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID, secretAccessKey: env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY });
    const counts = await syncHoldoutData({ reader, dest: dataDir, concurrency: INTRADAY_SYNC_CONCURRENCY_DEFAULT, repoRoot: REPO_TOP, log, source });
    log(`holdout sync: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ")}; aggregate only`);
    return counts;
  }
  const out = flags.get("out")!;
  const data = await (deps.loadData ?? ((dir: string, src: HoldoutTenMinSource) => loadHoldoutColumnar(dir, undefined, src)))(dataDir, source);
  const report: HoldoutReport = runSealedHoldout(data, { confirmToken: flags.get("confirm-unseal")! });
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  assertHoldoutReportFile(out); // aggregate-only + honesty re-check of the file actually written
  for (const line of formatHoldoutSummary(report)) log(line);
  log("autoresearch-intraday-holdout: one frozen candidate, one shot, aggregate only");
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await holdoutMain(process.argv.slice(2));

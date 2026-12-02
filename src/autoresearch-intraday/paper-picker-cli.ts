/**
 * Daily paper trade picker CLI, PAPER / SHADOW MODE ONLY (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.11). Local and read-only over
 * a synced data root; there is no broker, no order routing and no network access in this command.
 *
 *   run          --date <D> --inception <D0> --data-dir <dir> --out-dir <dir> [--capital 100000] [--spec-file <spec.json> --expected-strategy-hash <sha256>] [--ledger <file>]
 *   check-ledger --ledger <file>
 *
 * `run` writes, ONLY under --out-dir (outside the repo): the PRIVATE pick sheet `pick-sheet-<D>.json` + `.md` (tickers, prices,
 * share counts), the aggregate `summary-<D>.json`, and appends the completed sessions to the hash-chained paper ledger.
 * Stdout carries aggregate lines only (zero tickers, ids or prices). Any live / broker / proven flag is refused first.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertOutsideRepo } from "../autoresearch/forward-data";
import {
  appendPaperLedger,
  assertPaperAggregateOnly,
  assertPaperOnlyOptions,
  formatPaperPickSheetMarkdown,
  formatPaperSummaryLines,
  runPaperPicker,
  verifyPaperLedgerText,
  type PaperDataset,
  type PaperRun,
} from "./paper-md";
import { loadPaperDataset } from "./paper-md-data";

export const PAPER_ARG = "INTRADAY_PAPER_ARG";
const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));

const ALLOWED: Record<string, readonly string[]> = {
  run: ["date", "inception", "data-dir", "out-dir", "capital", "spec-file", "expected-strategy-hash", "ledger"],
  "check-ledger": ["ledger"],
};
const OPTIONAL = new Set(["capital", "spec-file", "expected-strategy-hash", "ledger"]);

export function parsePaperArgs(args: readonly string[]): { command: string; flags: Map<string, string> } {
  // Live / promotion flags are refused before anything else, whatever the command or the flag's position.
  const raw: Record<string, unknown> = {};
  for (const a of args) if (a.startsWith("--")) raw[a.slice(2).split("=")[0]!] = true;
  assertPaperOnlyOptions(raw);
  const command = args[0];
  if (!command || !(command in ALLOWED)) throw new Error(`${PAPER_ARG}:command:${String(command)}`);
  const allowed = ALLOWED[command]!;
  const flags = new Map<string, string>();
  for (let i = 1; i < args.length; i += 2) {
    const k = args[i]!;
    if (!k.startsWith("--")) throw new Error(`${PAPER_ARG}:refused:positional:${k}`);
    const name = k.slice(2);
    if (!allowed.includes(name)) throw new Error(`${PAPER_ARG}:refused:${k}`);
    if (flags.has(name)) throw new Error(`${PAPER_ARG}:refused:repeated:${k}`);
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${name}`);
    flags.set(name, v);
  }
  for (const name of allowed) if (!OPTIONAL.has(name) && !flags.has(name)) throw new Error(`MISSING_ARG:${name}`);
  if (flags.has("spec-file") !== flags.has("expected-strategy-hash")) throw new Error(`${PAPER_ARG}:spec-file-and-expected-strategy-hash-go-together`);
  return { command, flags };
}

export interface PaperCliDeps {
  log?: (s: string) => void;
  /** Test seam: replaces the synced-data loader (production: `loadPaperDataset(dataDir, date)`). */
  loadData?: (dataDir: string, date: string) => Promise<PaperDataset>;
}

export async function paperMain(args: string[], deps: PaperCliDeps = {}): Promise<PaperRun | { rows: number }> {
  const { command, flags } = parsePaperArgs(args);
  const log = deps.log ?? ((s: string) => console.log(s));
  if (command === "check-ledger") {
    const file = flags.get("ledger")!;
    assertOutsideRepo(file, REPO_TOP);
    const { rows, problems } = verifyPaperLedgerText(readFileSync(file, "utf8"));
    if (problems.length) throw new Error(`INTRADAY_PAPER_REFUSED:ledger-invalid:${problems.slice(0, 3).join(",")}`);
    for (const r of rows) assertPaperAggregateOnly(r);
    log(`paper-ledger check: rows=${rows.length} chain=OK stamps=OK aggregate-only=OK`);
    return { rows: rows.length };
  }
  const dataDir = flags.get("data-dir")!;
  const outDir = resolve(flags.get("out-dir")!);
  const ledger = resolve(flags.get("ledger") ?? join(outDir, "paper-ledger.jsonl"));
  for (const p of [dataDir, outDir, ledger]) assertOutsideRepo(p, REPO_TOP); // private outputs never land in git
  const date = flags.get("date")!;
  const capital = flags.has("capital") ? Number(flags.get("capital")) : undefined;
  const spec = flags.has("spec-file") ? (JSON.parse(readFileSync(flags.get("spec-file")!, "utf8")) as unknown) : undefined;
  const dataset = await (deps.loadData ?? ((dir: string, d: string) => loadPaperDataset(dir, d)))(dataDir, date);
  const run = runPaperPicker({
    dataset,
    date,
    inceptionDate: flags.get("inception")!,
    ...(capital === undefined ? {} : { capital }),
    ...(spec === undefined ? {} : { spec, expectedStrategyHash: flags.get("expected-strategy-hash")! }),
  });
  const existing = existsSync(ledger) ? readFileSync(ledger, "utf8") : "";
  const appended = appendPaperLedger(existing, run.ledgerRows); // fails closed before anything is written
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `pick-sheet-${date}.json`), `${JSON.stringify(run.sheet, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(outDir, `pick-sheet-${date}.md`), formatPaperPickSheetMarkdown(run.sheet, run.ledgerRows), { mode: 0o600 });
  assertPaperAggregateOnly(run.summary, dataset.symbols.values());
  writeFileSync(join(outDir, `summary-${date}.json`), `${JSON.stringify(run.summary, null, 2)}\n`);
  writeFileSync(ledger, appended.text);
  for (const line of formatPaperSummaryLines(run.summary)) log(line);
  log(`paper-ledger: appended=${appended.appended} rows=${appended.rows.length}; private pick sheet written locally (not logged)`);
  return run;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await paperMain(process.argv.slice(2));

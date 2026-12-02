/**
 * Daily paper trade picker CLI, PAPER / SHADOW MODE ONLY (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.11 / 8.12). There is no broker
 * and no order routing anywhere in this command.
 *
 *   sync          --date <D> --data-dir <dir> [--tenmin-source full|top500]                      read-only R2 GET / LIST of exactly the paper inputs
 *   run           --date <D> --inception <D0> --data-dir <dir> --out-dir <dir> [--capital 100000] [--spec-file <spec.json> --expected-strategy-hash <sha256>] [--ledger <file>] [--tenmin-source full|top500]
 *   check-ledger  --ledger <file>
 *   check-summary --file <summary.json>
 *
 * `run` plans the last COMPLETED session <= D (open current-month bars included) and writes, ONLY under --out-dir (outside the
 * repo, real path; folder 0700): the PRIVATE pick sheet `pick-sheet-<session>.json` + `.md` (tickers, prices, shares), the
 * aggregate `summary-<session>.json`, and appends the completed sessions to the hash-chained paper ledger. Every file is written
 * atomically (temp sibling 0600 + rename) and ends 0600. Stdout carries aggregate lines only. Live / broker / proven flags are
 * refused before anything else.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ReadOnlyR2Client } from "../r2-read-client";
import type { IntradaySyncReader } from "./data";
import {
  appendPaperLedger,
  assertPaperAggregateOnly,
  assertPaperOnlyOptions,
  formatPaperPickSheetMarkdown,
  formatPaperSummaryLines,
  PAPER_REFUSED,
  runPaperPicker,
  verifyPaperLedgerText,
  type PaperDataset,
  type PaperRun,
} from "./paper-md";
import { assertPaperTenMinSource, loadPaperDataset, syncPaperData, type PaperTenMinSource } from "./paper-md-data";
import { assertOutsideRepoReal, ensurePrivateDir, writeFileAtomicPrivate, type AtomicWriteHooks } from "./paper-fs";

export const PAPER_ARG = "INTRADAY_PAPER_ARG";
const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));

const ALLOWED: Record<string, readonly string[]> = {
  sync: ["date", "data-dir", "tenmin-source"],
  run: ["date", "inception", "data-dir", "out-dir", "capital", "spec-file", "expected-strategy-hash", "ledger", "tenmin-source"],
  "check-ledger": ["ledger"],
  "check-summary": ["file"],
};
const OPTIONAL = new Set(["capital", "spec-file", "expected-strategy-hash", "ledger", "tenmin-source"]);
export const PAPER_CAPITAL_MAX = 1e9;

/** Strict `--capital`: plain positive decimal only (no hex, exponent, sign, NaN, Infinity, empty), finite, > 0, <= 1e9. */
export function parsePaperCapital(text: unknown): number {
  if (typeof text !== "string" || !/^\d+(?:\.\d+)?$/u.test(text)) throw new Error(`${PAPER_ARG}:capital:not-a-plain-decimal`);
  const v = Number(text);
  if (!(Number.isFinite(v) && v > 0 && v <= PAPER_CAPITAL_MAX)) throw new Error(`${PAPER_ARG}:capital:out-of-range`);
  return v;
}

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
  if (flags.has("capital")) parsePaperCapital(flags.get("capital"));
  if (flags.has("tenmin-source")) assertPaperTenMinSource(flags.get("tenmin-source"));
  return { command, flags };
}

export interface PaperCliDeps {
  log?: (s: string) => void;
  reader?: IntradaySyncReader;
  env?: NodeJS.ProcessEnv;
  /** Test seam: replaces the synced-data loader (production: `loadPaperDataset(dataDir, date, { source })`). */
  loadData?: (dataDir: string, date: string, source: PaperTenMinSource) => Promise<PaperDataset & { meta?: { sessionDate: string } }>;
  /** Test seam for the atomic writer (crash simulation). */
  writeHooks?: AtomicWriteHooks;
  /** Repo root for the outside-repo checks (tests only). */
  repoRoot?: string;
}

export async function paperMain(args: string[], deps: PaperCliDeps = {}): Promise<PaperRun | Record<string, number>> {
  const { command, flags } = parsePaperArgs(args);
  const log = deps.log ?? ((s: string) => console.log(s));
  const repo = deps.repoRoot ?? REPO_TOP;
  if (command === "check-ledger") {
    const file = flags.get("ledger")!;
    const { rows, problems } = verifyPaperLedgerText(readFileSync(file, "utf8"));
    if (problems.length) throw new Error(`${PAPER_REFUSED}:ledger-invalid:${problems.slice(0, 3).join(",")}`);
    for (const r of rows) assertPaperAggregateOnly(r);
    log(`paper-ledger check: rows=${rows.length} chain=OK contiguity=OK stamps=OK aggregate-only=OK`);
    return { rows: rows.length };
  }
  if (command === "check-summary") {
    const doc = JSON.parse(readFileSync(flags.get("file")!, "utf8")) as unknown;
    assertPaperAggregateOnly(doc);
    log("paper-summary check: stamps=OK aggregate-only=OK");
    return { ok: 1 };
  }
  const dataDir = flags.get("data-dir")!;
  assertOutsideRepoReal(dataDir, repo);
  const source = assertPaperTenMinSource(flags.get("tenmin-source") ?? "full");
  const date = flags.get("date")!;
  if (command === "sync") {
    const env = deps.env ?? process.env;
    const reader =
      deps.reader ??
      new ReadOnlyR2Client({ accountId: env.PEACESTOCKS_R2_ACCOUNT_ID, bucket: env.PEACESTOCKS_R2_BUCKET, accessKeyId: env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID, secretAccessKey: env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY });
    return syncPaperData({ reader, dest: dataDir, date, repoRoot: repo, source, log });
  }
  const outDir = resolve(flags.get("out-dir")!);
  const ledger = resolve(flags.get("ledger") ?? join(outDir, "paper-ledger.jsonl"));
  for (const p of [outDir, ledger]) assertOutsideRepoReal(p, repo); // private outputs never land in git (symlinks resolved)
  const capital = flags.has("capital") ? parsePaperCapital(flags.get("capital")) : undefined;
  const spec = flags.has("spec-file") ? (JSON.parse(readFileSync(flags.get("spec-file")!, "utf8")) as unknown) : undefined;
  const dataset = await (deps.loadData ?? ((dir: string, d: string, src: PaperTenMinSource) => loadPaperDataset(dir, d, { source: src })))(dataDir, date, source);
  const session = dataset.meta?.sessionDate ?? date;
  const run = runPaperPicker({
    dataset,
    date: session,
    inceptionDate: flags.get("inception")!,
    ...(capital === undefined ? {} : { capital }),
    ...(spec === undefined ? {} : { spec, expectedStrategyHash: flags.get("expected-strategy-hash")! }),
  });
  // Everything is computed and checked before the first byte is written.
  const existing = existsSync(ledger) ? readFileSync(ledger, "utf8") : "";
  const appended = appendPaperLedger(existing, run.ledgerRows);
  assertPaperAggregateOnly(run.summary, [...dataset.symbols.keys(), ...dataset.symbols.values()]);
  const markdown = formatPaperPickSheetMarkdown(run.sheet, run.ledgerRows);
  ensurePrivateDir(outDir);
  if (!existsSync(dirname(ledger))) ensurePrivateDir(dirname(ledger)); // never chmod a pre-existing shared folder
  const hooks = deps.writeHooks ?? {};
  writeFileAtomicPrivate(join(outDir, `pick-sheet-${session}.json`), `${JSON.stringify(run.sheet, null, 2)}\n`, hooks);
  writeFileAtomicPrivate(join(outDir, `pick-sheet-${session}.md`), markdown, hooks);
  writeFileAtomicPrivate(join(outDir, `summary-${session}.json`), `${JSON.stringify(run.summary, null, 2)}\n`, hooks);
  writeFileAtomicPrivate(ledger, appended.text, hooks); // last: the ledger only moves forward once every report exists
  for (const line of formatPaperSummaryLines(run.summary)) log(line);
  log(`paper-ledger: appended=${appended.appended} rows=${appended.rows.length}; asOf=${date} session=${session}; private pick sheet written locally (not logged)`);
  return run;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await paperMain(process.argv.slice(2));

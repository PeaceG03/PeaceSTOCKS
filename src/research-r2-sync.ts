/**
 * Read-only sync of the local research data layout from live R2.
 *
 * Copies security-master, corporate-actions, and daily-bar months needed for a development
 * baseline (from 370 days before --from through the --heldout-from month) into a destination
 * outside the repository. Uses ReadOnlyR2Client only (GET/HEAD, PEACESTOCKS_R2_READ_* keys).
 * Never writes to R2, never uses write keys, never calls Massive, and never downloads months
 * after the sealed held-out start month. Logs aggregate counts only.
 *
 * The research CLI itself stays offline and still excludes sessionDate >= heldOutFrom when
 * building the development set (including any held-out rows that sit in the final month file).
 */
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dateArg } from "./research-harness-cli";
import { ReadOnlyR2Client } from "./r2-read-client";

export const DEFAULT_FROM = "2025-03-03";
export const DEFAULT_HELDOUT_START = "2026-08-27";
export const RESEARCH_SYNC_REFUSED_HELDOUT = "RESEARCH_SYNC_REFUSED_HELDOUT";
export const RESEARCH_SYNC_OUT_IN_REPO = "RESEARCH_SYNC_OUT_IN_REPO";
export const RESEARCH_SYNC_MISSING = "RESEARCH_SYNC_MISSING";
export const RESEARCH_SYNC_NO_DAILY_BARS = "RESEARCH_SYNC_NO_DAILY_BARS";
export const RESEARCH_SYNC_BAD_KEY = "RESEARCH_SYNC_BAD_KEY";

export const SECURITY_MASTER_KEY = "permanent/security-master.json";
export const CORPORATE_ACTIONS_KEY = "permanent/corporate-actions.jsonl";
export const DAILY_BARS_PREFIX = "permanent/daily-bars/";
const DAILY_BAR_KEY = /^permanent\/daily-bars\/(\d{4}-\d{2})\.jsonl$/u;
const ALLOWED_KEY = /^(permanent\/security-master\.json|permanent\/corporate-actions\.jsonl|permanent\/daily-bars\/\d{4}-\d{2}\.jsonl)$/u;
const REPO_TOP = fileURLToPath(new URL("..", import.meta.url));
const LOOKBACK_DAYS = 370;

export interface ResearchSyncReader {
  get(key: string): Promise<Uint8Array | undefined>;
  list(prefix: string): Promise<string[]>;
}

export interface ResearchSyncResult {
  from: string;
  heldOutFrom: string;
  loadFrom: string;
  lastMonthInclusive: string;
  objectsWritten: number;
  bytesWritten: number;
  dailyBarMonths: number;
  skippedAfterHeldOutMonth: number;
  skippedBeforeLoadMonth: number;
  skippedOtherKeys: number;
}

const shiftDays = (s: string, n: number) => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function resolveForPathCheck(target: string): string {
  const abs = resolve(target);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  if (parent !== abs && existsSync(parent)) return join(realpathSync(parent), abs.slice(parent.length + 1));
  return abs;
}

function assertDestOutsideRepo(dest: string, repoRoot: string): void {
  const repoReal = resolveForPathCheck(repoRoot);
  const destReal = resolveForPathCheck(dest);
  const rel = relative(repoReal, destReal);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
    throw new Error(`${RESEARCH_SYNC_OUT_IN_REPO}:${dest}`);
  }
}

function writeAllowed(dest: string, key: string, body: Uint8Array): void {
  if (!ALLOWED_KEY.test(key)) throw new Error(`${RESEARCH_SYNC_BAD_KEY}:${key}`);
  const path = join(dest, key);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

export async function syncResearchDataFromR2(options: {
  reader: ResearchSyncReader;
  dest: string;
  from?: string;
  heldOutFrom?: string;
  repoRoot?: string;
}): Promise<ResearchSyncResult> {
  const from = dateArg(options.from ?? DEFAULT_FROM);
  const heldOutFrom = dateArg(options.heldOutFrom ?? DEFAULT_HELDOUT_START);
  if (heldOutFrom > DEFAULT_HELDOUT_START) {
    throw new Error(`${RESEARCH_SYNC_REFUSED_HELDOUT}:heldout-after-${DEFAULT_HELDOUT_START}:${heldOutFrom}`);
  }
  if (!(from < heldOutFrom)) throw new Error("INVALID_RESEARCH_RANGE");
  assertDestOutsideRepo(options.dest, options.repoRoot ?? REPO_TOP);

  const loadFrom = shiftDays(from, -LOOKBACK_DAYS);
  const loadFromMonth = loadFrom.slice(0, 7);
  const lastMonthInclusive = heldOutFrom.slice(0, 7);

  const master = await options.reader.get(SECURITY_MASTER_KEY);
  if (!master) throw new Error(`${RESEARCH_SYNC_MISSING}:${SECURITY_MASTER_KEY}`);
  const actions = await options.reader.get(CORPORATE_ACTIONS_KEY);
  if (!actions) throw new Error(`${RESEARCH_SYNC_MISSING}:${CORPORATE_ACTIONS_KEY}`);

  const listed = await options.reader.list(DAILY_BARS_PREFIX);
  const inWindow: string[] = [];
  let skippedAfterHeldOutMonth = 0;
  let skippedBeforeLoadMonth = 0;
  let skippedOtherKeys = 0;
  for (const key of listed) {
    const match = DAILY_BAR_KEY.exec(key);
    if (!match) {
      skippedOtherKeys += 1;
      continue;
    }
    const month = match[1]!;
    if (month > lastMonthInclusive) {
      skippedAfterHeldOutMonth += 1;
      continue;
    }
    if (month < loadFromMonth) {
      skippedBeforeLoadMonth += 1;
      continue;
    }
    inWindow.push(key);
  }
  if (inWindow.length === 0) throw new Error(RESEARCH_SYNC_NO_DAILY_BARS);

  mkdirSync(options.dest, { recursive: true });
  let objectsWritten = 0;
  let bytesWritten = 0;
  const write = (key: string, body: Uint8Array) => {
    writeAllowed(options.dest, key, body);
    objectsWritten += 1;
    bytesWritten += body.byteLength;
  };
  write(SECURITY_MASTER_KEY, master);
  write(CORPORATE_ACTIONS_KEY, actions);
  for (const key of inWindow) {
    const body = await options.reader.get(key);
    if (!body) throw new Error(`${RESEARCH_SYNC_MISSING}:${key}`);
    write(key, body);
  }

  const result: ResearchSyncResult = {
    from,
    heldOutFrom,
    loadFrom,
    lastMonthInclusive,
    objectsWritten,
    bytesWritten,
    dailyBarMonths: inWindow.length,
    skippedAfterHeldOutMonth,
    skippedBeforeLoadMonth,
    skippedOtherKeys,
  };
  console.log(
    `research r2 sync: objects=${result.objectsWritten} bytes=${result.bytesWritten} dailyBarMonths=${result.dailyBarMonths} skippedAfterHeldOutMonth=${result.skippedAfterHeldOutMonth} skippedBeforeLoadMonth=${result.skippedBeforeLoadMonth} skippedOtherKeys=${result.skippedOtherKeys} loadFrom=${result.loadFrom} lastMonth=${result.lastMonthInclusive} heldOutFrom=${result.heldOutFrom}; aggregate only`,
  );
  return result;
}

function arg(args: string[], key: string, fallback?: string): string {
  const i = args.indexOf(`--${key}`);
  const v = i < 0 ? fallback : args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${key}`);
  return v;
}

export async function researchR2SyncMain(
  args: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  deps: { reader?: ResearchSyncReader; repoRoot?: string } = {},
): Promise<ResearchSyncResult> {
  const dest = arg(args, "out");
  const from = args.includes("--from") ? arg(args, "from") : DEFAULT_FROM;
  const heldOutFrom = args.includes("--heldout-from") ? arg(args, "heldout-from") : DEFAULT_HELDOUT_START;
  const reader =
    deps.reader ??
    new ReadOnlyR2Client({
      accountId: env.PEACESTOCKS_R2_ACCOUNT_ID,
      bucket: env.PEACESTOCKS_R2_BUCKET,
      accessKeyId: env.PEACESTOCKS_R2_READ_ACCESS_KEY_ID,
      secretAccessKey: env.PEACESTOCKS_R2_READ_SECRET_ACCESS_KEY,
    });
  return syncResearchDataFromR2({
    reader,
    dest,
    from,
    heldOutFrom,
    ...(deps.repoRoot ? { repoRoot: deps.repoRoot } : {}),
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await researchR2SyncMain();
}

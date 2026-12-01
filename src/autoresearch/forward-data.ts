/**
 * Zone 2 forward data: read-only R2 sync and a forward point-in-time feature cache.
 *
 * Scoring is ONLY on sessions strictly after the sealed holdout (`sessionDate > 2026-11-20`) and on
 * or after the earliest Champion's `firstScoredSessionDate` (`--score-from`). Features for a
 * session D use bars `<= D` only (`extractDevCacheSession`, the exact dev-cache code path); the
 * 370-day lookback that feeds those features (eligibility year, 60-day momentum, 20-day vol, ...)
 * necessarily includes older bars, holdout-period bars among them, as warm-up input. No holdout
 * session is ever emitted, scored, or evaluated: every emitted session, entry, and exit date must
 * pass `assertForwardDate` (> 2026-11-20), on write AND on read.
 *
 * Offline except `syncForwardDataFromR2`, which uses the injected read-only reader (GET/LIST only).
 * The cache stores security IDs (needed in memory for ranking) and must live outside the repo; it
 * is never uploaded. Reports derived from it are aggregate-only.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { computeDevDataManifest, extractDevCacheSession, type DevCacheManifest, type DevCacheSession } from "../research-dev-cache";
import { dateArg, loadResearchData } from "../research-harness-cli";
import { splitDatesById } from "../research-harness-data";
import { CORPORATE_ACTIONS_KEY, DAILY_BARS_PREFIX, SECURITY_MASTER_KEY, type ResearchSyncReader } from "../research-r2-sync";
import { assertForwardDate, DEV_CACHE_VERSION } from "./constants";

export const FORWARD_CACHE_KIND = "forward-cache-meta";
export const AUTORESEARCH_FORWARD_DATA = "AUTORESEARCH_FORWARD_DATA";
export const FORWARD_LOOKBACK_DAYS = 370;
const REPO_TOP = fileURLToPath(new URL("../..", import.meta.url));
const DAILY_BAR_KEY = /^permanent\/daily-bars\/(\d{4}-\d{2})\.jsonl$/u;
const ALLOWED_KEY = /^(permanent\/security-master\.json|permanent\/corporate-actions\.jsonl|permanent\/daily-bars\/\d{4}-\d{2}\.jsonl)$/u;

export const shiftDays = (s: string, n: number): string => new Date(Date.parse(`${s}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export interface ForwardCacheMeta {
  kind: typeof FORWARD_CACHE_KIND;
  version: 3;
  zone: "ZONE_2_FORWARD";
  /** First session date that may be scored (> 2026-11-20). */
  scoreFrom: string;
  /** Exclusive upper bound on every loaded bar date. */
  before: string;
  sessionCount: number;
  /** Sessions on/after scoreFrom whose open(D+1) -> open(D+2) outcome is not settled yet (not emitted). */
  pendingSessions: number;
  manifest: DevCacheManifest;
}

function resolveForPathCheck(target: string): string {
  const abs = resolve(target);
  if (existsSync(abs)) return realpathSync(abs);
  const parent = dirname(abs);
  if (parent !== abs && existsSync(parent)) return join(realpathSync(parent), abs.slice(parent.length + 1));
  return abs;
}

export function assertOutsideRepo(target: string, repoRoot: string = REPO_TOP): void {
  const rel = relative(resolveForPathCheck(repoRoot), resolveForPathCheck(target));
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:inside-repo`);
}

export interface ForwardSyncResult {
  scoreFrom: string;
  loadFrom: string;
  dailyBarMonths: number;
  objectsWritten: number;
  bytesWritten: number;
  skippedBeforeLoadMonth: number;
  skippedOtherKeys: number;
}

/**
 * Read-only sync for forward tracking: security master, corporate actions, and every daily-bar
 * month from `scoreFrom - 370 days` (feature warm-up) through the latest stored month. Reader is
 * GET/LIST only (ReadOnlyR2Client in the CLI); never writes to R2. Logs aggregate counts only.
 */
export async function syncForwardDataFromR2(options: { reader: ResearchSyncReader; dest: string; scoreFrom: string; repoRoot?: string }): Promise<ForwardSyncResult> {
  const scoreFrom = dateArg(options.scoreFrom);
  assertForwardDate(scoreFrom, "score-from");
  assertOutsideRepo(options.dest, options.repoRoot);
  const loadFrom = shiftDays(scoreFrom, -FORWARD_LOOKBACK_DAYS);
  const loadFromMonth = loadFrom.slice(0, 7);
  const master = await options.reader.get(SECURITY_MASTER_KEY);
  if (!master) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:missing:${SECURITY_MASTER_KEY}`);
  const actions = await options.reader.get(CORPORATE_ACTIONS_KEY);
  if (!actions) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:missing:${CORPORATE_ACTIONS_KEY}`);
  const keys: string[] = [];
  let skippedBeforeLoadMonth = 0;
  let skippedOtherKeys = 0;
  for (const key of await options.reader.list(DAILY_BARS_PREFIX)) {
    const m = DAILY_BAR_KEY.exec(key);
    if (!m) skippedOtherKeys += 1;
    else if (m[1]! < loadFromMonth) skippedBeforeLoadMonth += 1;
    else keys.push(key);
  }
  if (!keys.length) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:no-daily-bars`);
  let objectsWritten = 0;
  let bytesWritten = 0;
  const write = (key: string, body: Uint8Array): void => {
    if (!ALLOWED_KEY.test(key)) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:bad-key`);
    const path = join(options.dest, key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    objectsWritten += 1;
    bytesWritten += body.byteLength;
  };
  write(SECURITY_MASTER_KEY, master);
  write(CORPORATE_ACTIONS_KEY, actions);
  for (const key of keys.sort()) {
    const body = await options.reader.get(key);
    if (!body) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:missing-month`);
    write(key, body);
  }
  const result = { scoreFrom, loadFrom, dailyBarMonths: keys.length, objectsWritten, bytesWritten, skippedBeforeLoadMonth, skippedOtherKeys };
  console.log(`forward r2 sync: objects=${objectsWritten} bytes=${bytesWritten} dailyBarMonths=${keys.length} skippedBeforeLoadMonth=${skippedBeforeLoadMonth} skippedOtherKeys=${skippedOtherKeys} loadFrom=${loadFrom} scoreFrom=${scoreFrom}; aggregate only`);
  return result;
}

/** Keep only sessions that are scoreable forward days (session, entry, exit all > 2026-11-20 and session >= scoreFrom). */
export function forwardScoreableSessions(sessions: readonly DevCacheSession[], scoreFrom: string): DevCacheSession[] {
  assertForwardDate(scoreFrom, "score-from");
  const out: DevCacheSession[] = [];
  for (const s of sessions) {
    // Firewall first: a holdout-dated row is refused even though the scoreFrom filter would skip it.
    assertForwardDate(s.sessionDate, "forward-session");
    if (s.sessionDate < scoreFrom) continue;
    assertForwardDate(s.entryDate, "forward-entry");
    assertForwardDate(s.exitDate, "forward-exit");
    if (!(s.sessionDate < s.entryDate && s.entryDate < s.exitDate)) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:unsettled-session`);
    out.push(s);
  }
  return out;
}

/**
 * Build the forward cache: sessions D with `scoreFrom <= D` (> 2026-11-20), bars `< before`.
 * Sessions whose D+2 exit bar is not stored yet are counted as pending and not emitted.
 */
export async function buildForwardFeatureCache(options: {
  dataRoot: string;
  outFile: string;
  scoreFrom: string;
  before?: string;
  minBars?: number;
  repoRoot?: string;
  today?: string;
}): Promise<ForwardCacheMeta> {
  const scoreFrom = dateArg(options.scoreFrom);
  assertForwardDate(scoreFrom, "score-from");
  const before = dateArg(options.before ?? shiftDays(options.today ?? new Date().toISOString().slice(0, 10), 1));
  if (!(before > scoreFrom)) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:before<=score-from`);
  assertOutsideRepo(options.outFile, options.repoRoot);
  const minBars = options.minBars ?? 1000;
  const manifest = computeDevDataManifest(options.dataRoot, scoreFrom, before);
  const { history, master, actions } = await loadResearchData(options.dataRoot, scoreFrom, before, minBars);
  const splitDates = splitDatesById(actions);
  const sessions: DevCacheSession[] = [];
  let pendingSessions = 0;
  for (const [i, d] of history.sessions.entries()) {
    if (d < scoreFrom) continue; // warm-up / holdout-period sessions are never emitted
    assertForwardDate(d, "forward-session");
    const got = extractDevCacheSession(master, history, i, before, { splitActions: actions }, splitDates);
    if (!got) {
      pendingSessions += 1;
      continue;
    }
    sessions.push(...forwardScoreableSessions([got], scoreFrom));
  }
  const meta: ForwardCacheMeta = { kind: FORWARD_CACHE_KIND, version: DEV_CACHE_VERSION, zone: "ZONE_2_FORWARD", scoreFrom, before, sessionCount: sessions.length, pendingSessions, manifest };
  mkdirSync(dirname(resolve(options.outFile)), { recursive: true });
  const out = createWriteStream(options.outFile, { encoding: "utf8" });
  const done = new Promise<void>((ok, fail) => {
    out.on("finish", ok);
    out.on("error", fail);
  });
  out.write(`${JSON.stringify(meta)}\n`);
  for (const s of sessions) out.write(`${JSON.stringify({ kind: "session", ...s })}\n`);
  out.end();
  await done;
  console.log(`forward-cache built: sessions=${sessions.length} pending=${pendingSessions} scoreFrom=${scoreFrom}; aggregate only`);
  return meta;
}

/** Stream a forward cache back (re-checks the Zone 2 firewall on every session). */
export async function readForwardFeatureCache(path: string): Promise<{ meta: ForwardCacheMeta; sessions: DevCacheSession[] }> {
  const input = createReadStream(path, { encoding: "utf8" });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let meta: ForwardCacheMeta | undefined;
  const sessions: DevCacheSession[] = [];
  try {
    for await (const raw of rl) {
      if (!raw) continue;
      if (!meta) {
        const m = JSON.parse(raw) as ForwardCacheMeta;
        if (m.kind !== FORWARD_CACHE_KIND || m.version !== DEV_CACHE_VERSION || m.zone !== "ZONE_2_FORWARD") throw new Error(`${AUTORESEARCH_FORWARD_DATA}:meta`);
        assertForwardDate(m.scoreFrom, "meta-score-from");
        meta = m;
        continue;
      }
      const row = JSON.parse(raw) as { kind?: string } & DevCacheSession;
      if (row.kind !== "session") continue;
      const { kind: _kind, ...session } = row;
      sessions.push(...forwardScoreableSessions([session as DevCacheSession], meta.scoreFrom));
    }
  } finally {
    rl.close();
    input.destroy();
  }
  if (!meta) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:empty`);
  for (let k = 1; k < sessions.length; k += 1) if (!(sessions[k]!.sessionDate > sessions[k - 1]!.sessionDate)) throw new Error(`${AUTORESEARCH_FORWARD_DATA}:sessions-not-ascending`);
  return { meta, sessions };
}

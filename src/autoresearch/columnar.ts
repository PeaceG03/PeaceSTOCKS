/**
 * Compact columnar (`Float64Array`) view of a DevCacheMeta v3 development cache.
 *
 * - `features.jsonl` is streamed one line at a time (`createReadStream` + `readline`), never read
 *   as a single string (a post-backfill cache exceeds V8's max string length).
 * - Requires `version === 3`, `meta.heldOutStart <= 2026-08-27`, and refuses every session, entry,
 *   or exit date `>= 2026-08-27` (hard holdout firewall, independent of the cache's own meta).
 * - Missing / null / NaN / +-Infinity features and outcomes are stored as `NaN` and are always
 *   excluded downstream (never coerced to 0 or to a low vol).
 * - Security IDs are used only in memory to build integer indexes and a deterministic tie-break
 *   ordinal (same order as `rankScores`: `securityId.localeCompare`). They are never exported.
 */
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import type { DevCacheCandidate, DevCacheMeta, DevCacheSession } from "../research-dev-cache";
import { assertDevDate, AUTORESEARCH_DEV_CACHE, AUTORESEARCH_REFUSED_HOLDOUT, DEV_CACHE_VERSION, HOLDOUT_START, zoneDateGuard, type DataZone } from "./constants";
import { PIT_FEATURES } from "./spec";

export interface ColumnarDevData {
  devCacheVersion: 3;
  /**
   * "dev": Zone 1 (every date < 2026-08-27; the only zone `evaluateSpec` / the loop accept).
   * "forward": Zone 2 (every date > 2026-11-20; built only by the forward paper-tracker).
   */
  zone: DataZone;
  heldOutStart: string;
  sessionCount: number;
  dates: string[];
  exitDates: string[];
  /** Rows of session t are [sessionOffsets[t], sessionOffsets[t + 1]). */
  sessionOffsets: Int32Array;
  securityIdx: Int32Array;
  securityCount: number;
  /** Tie-break ordinal per security index (ascending = `localeCompare` order of the ID). */
  securityOrdinal: Int32Array;
  featureColumns: Map<string, Float64Array>;
  /** open(D+1) -> open(D+2) outcome per row, NaN when missing. */
  outcomes: Float64Array;
  /** SPY outcome per session, NaN when missing. */
  spyReturns: Float64Array;
  /** Equal-weight universe mean outcome per session (0 when no universe, as in the cache). */
  universeReturns: Float64Array;
  universeSizes: Int32Array;
  manifestSha256?: string;
}

const finiteOrNaN = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : Number.NaN);

function candidateFeature(c: DevCacheCandidate, name: string): number {
  if (name === "improvement") return finiteOrNaN(c.improvement);
  if (c.extra && Object.hasOwn(c.extra, name)) return finiteOrNaN(c.extra[name as keyof typeof c.extra]);
  return finiteOrNaN(c.features?.[name]);
}

class GrowF64 {
  buf = new Float64Array(1024);
  n = 0;
  push(v: number): void {
    if (this.n === this.buf.length) {
      const next = new Float64Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.n++] = v;
  }
  done(): Float64Array {
    return this.buf.slice(0, this.n);
  }
}
class GrowI32 {
  buf = new Int32Array(1024);
  n = 0;
  push(v: number): void {
    if (this.n === this.buf.length) {
      const next = new Int32Array(this.buf.length * 2);
      next.set(this.buf);
      this.buf = next;
    }
    this.buf[this.n++] = v;
  }
  done(): Int32Array {
    return this.buf.slice(0, this.n);
  }
}

/** Incremental builder (one session at a time, candidates discarded after each call). */
export class ColumnarBuilder {
  private readonly ids = new Map<string, number>();
  private readonly dates: string[] = [];
  private readonly exitDates: string[] = [];
  private readonly offsets = new GrowI32();
  private readonly sec = new GrowI32();
  private readonly outcomes = new GrowF64();
  private readonly cols = new Map<string, GrowF64>(PIT_FEATURES.map((f) => [f, new GrowF64()]));
  private readonly spy = new GrowF64();
  private readonly universe = new GrowF64();
  private readonly universeSizes = new GrowI32();

  private readonly guard: (date: string, role: string) => void;

  constructor(
    private readonly heldOutStart: string = HOLDOUT_START,
    private readonly zone: DataZone = "dev",
  ) {
    if (heldOutStart > HOLDOUT_START) throw new Error(`${AUTORESEARCH_REFUSED_HOLDOUT}:heldout-after-${HOLDOUT_START}:${heldOutStart}`);
    this.guard = zoneDateGuard(zone);
    this.offsets.push(0);
  }

  add(session: DevCacheSession): void {
    this.guard(session.sessionDate, "session");
    this.guard(session.entryDate, "entry");
    this.guard(session.exitDate, "exit");
    if (this.zone === "dev") {
      for (const d of [session.sessionDate, session.entryDate, session.exitDate]) {
        if (d >= this.heldOutStart) throw new Error(`${AUTORESEARCH_REFUSED_HOLDOUT}:${d}>=${this.heldOutStart}`);
      }
    }
    const last = this.dates.at(-1);
    if (last !== undefined && !(session.sessionDate > last)) throw new Error(`${AUTORESEARCH_DEV_CACHE}:sessions-not-ascending`);
    this.dates.push(session.sessionDate);
    this.exitDates.push(session.exitDate);
    for (const c of session.candidates) {
      let idx = this.ids.get(c.securityId);
      if (idx === undefined) this.ids.set(c.securityId, (idx = this.ids.size));
      this.sec.push(idx);
      this.outcomes.push(finiteOrNaN(c.outcome));
      for (const [name, col] of this.cols) col.push(candidateFeature(c, name));
    }
    this.offsets.push(this.sec.n);
    this.spy.push(finiteOrNaN(session.spy));
    this.universe.push(Number.isFinite(session.universeMean) ? session.universeMean : 0);
    this.universeSizes.push(session.universeSize | 0);
  }

  finish(manifestSha256?: string): ColumnarDevData {
    const sorted = [...this.ids.keys()].sort((a, b) => a.localeCompare(b));
    const ordinal = new Int32Array(this.ids.size);
    for (const [k, id] of sorted.entries()) ordinal[this.ids.get(id)!] = k;
    const featureColumns = new Map<string, Float64Array>();
    for (const [name, col] of this.cols) featureColumns.set(name, col.done());
    return {
      devCacheVersion: DEV_CACHE_VERSION,
      zone: this.zone,
      heldOutStart: this.heldOutStart,
      sessionCount: this.dates.length,
      dates: [...this.dates],
      exitDates: [...this.exitDates],
      sessionOffsets: this.offsets.done(),
      securityIdx: this.sec.done(),
      securityCount: this.ids.size,
      securityOrdinal: ordinal,
      featureColumns,
      outcomes: this.outcomes.done(),
      spyReturns: this.spy.done(),
      universeReturns: this.universe.done(),
      universeSizes: this.universeSizes.done(),
      ...(manifestSha256 ? { manifestSha256 } : {}),
    };
  }
}

/** Build from in-memory sessions (tests and small fixtures). */
export function columnarFromSessions(sessions: readonly DevCacheSession[], heldOutStart: string = HOLDOUT_START): ColumnarDevData {
  const b = new ColumnarBuilder(heldOutStart);
  for (const s of sessions) b.add(s);
  return b.finish();
}

/** Zone 2 only: build forward columns (every session, entry, and exit must be > 2026-11-20). */
export function columnarFromForwardSessions(sessions: readonly DevCacheSession[]): ColumnarDevData {
  const b = new ColumnarBuilder(HOLDOUT_START, "forward");
  for (const s of sessions) b.add(s);
  return b.finish();
}

/**
 * Stream a DevCacheMeta v3 `features.jsonl` into columns. `expectedManifestSha256`, when given,
 * must equal the cache's manifest (stale caches are refused). `devTo` truncates to sessions <= devTo.
 */
export async function loadColumnarDevCache(
  cachePath: string,
  options: { expectedManifestSha256?: string; devTo?: string } = {},
): Promise<ColumnarDevData> {
  if (options.devTo !== undefined) assertDevDate(options.devTo, "dev-to");
  const input = createReadStream(cachePath, { encoding: "utf8" });
  const rl = createInterface({ input, crlfDelay: Infinity });
  let meta: DevCacheMeta | undefined;
  let builder: ColumnarBuilder | undefined;
  try {
    for await (const raw of rl) {
      if (!raw) continue;
      if (!meta) {
        const parsed = JSON.parse(raw) as DevCacheMeta;
        if (parsed.kind !== "dev-cache-meta" || parsed.version !== DEV_CACHE_VERSION) throw new Error(`${AUTORESEARCH_DEV_CACHE}:version:${String(parsed.version)}`);
        if (typeof parsed.heldOutStart !== "string" || parsed.heldOutStart > HOLDOUT_START) {
          throw new Error(`${AUTORESEARCH_REFUSED_HOLDOUT}:meta:${String(parsed.heldOutStart)}`);
        }
        const sha = parsed.manifest?.manifestSha256;
        if (options.expectedManifestSha256 !== undefined && sha !== options.expectedManifestSha256) {
          throw new Error(`${AUTORESEARCH_DEV_CACHE}:manifest-mismatch`);
        }
        meta = parsed;
        builder = new ColumnarBuilder(parsed.heldOutStart);
        continue;
      }
      const row = JSON.parse(raw) as { kind?: string } & DevCacheSession;
      if (row.kind !== "session") continue;
      // Firewall first: a holdout date is refused even when it would be truncated by devTo.
      assertDevDate(row.sessionDate, "cached-session");
      assertDevDate(row.entryDate, "cached-entry");
      assertDevDate(row.exitDate, "cached-exit");
      if (options.devTo !== undefined && row.sessionDate > options.devTo) continue;
      builder!.add(row);
    }
  } finally {
    rl.close();
    input.destroy();
  }
  if (!meta || !builder) throw new Error(`${AUTORESEARCH_DEV_CACHE}:empty`);
  return builder.finish(meta.manifest?.manifestSha256);
}

/**
 * Data readers for eq_intraday_10m_v1.
 *
 * Sealed-window guard: `assertDevEnd` refuses any end date after 2026-08-26 before a file or store key is touched. Daily months after the end
 * month are never opened; daily and corporate-action lines dated after the end are dropped from a substring check before JSON parsing; 10-minute
 * Reply Dust folders whose calendar start is after the end are never listed, and result rows with a start timestamp at or after midnight ET of the
 * day after the end are dropped from a `"t":` substring check without being parsed.
 */
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { decodeReplyDust, type ReplyDustBackend, nodeReplyDustBackend } from "../reply-dust";
import { pairRangeForDate } from "../tenmin-history";
import type { Bar } from "./simulator";
import type { DailyData, TenMinDay } from "./control";
import { barNameOf, nyLocalToUtcMs } from "./ny-time";
import { FROZEN_SPEC, refuse } from "./spec";

const DATE = /^\d{4}-\d{2}-\d{2}$/u;
export const TENMIN_PREFIX = "permanent/tenmin-reply-dust";

export const assertDevEnd = (endDate: string): string => {
  if (!DATE.test(endDate)) return refuse(`bad-date:${endDate}`);
  if (endDate > FROZEN_SPEC.split.devEndDate) return refuse(`sealed-holdout-end-date:${endDate}>${FROZEN_SPEC.split.devEndDate}`);
  return endDate;
};
export const assertDevStart = (startDate: string): string => {
  if (!DATE.test(startDate)) return refuse(`bad-date:${startDate}`);
  if (startDate < FROZEN_SPEC.split.devStartDate) return refuse(`before-dev-start:${startDate}`);
  if (startDate > FROZEN_SPEC.split.devEndDate) return refuse(`sealed-holdout-start-date:${startDate}`);
  return startDate;
};

const addDays = (d: string, n: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const between = (line: string, key: string): string | undefined => {
  const at = line.indexOf(key);
  if (at < 0) return undefined;
  const from = at + key.length;
  const to = line.indexOf('"', from);
  return to < 0 ? undefined : line.slice(from, to);
};
const months = (from: string, to: string): string[] => {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const ty = Number(to.slice(0, 4));
  const tm = Number(to.slice(5, 7));
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m === 13) {
      m = 1;
      y += 1;
    }
  }
  return out;
};

// ------------------------------------------------------------------------------------------------------------------------------
// Daily bars, dividends and splits (local layout written by src/research-r2-sync.ts)
// ------------------------------------------------------------------------------------------------------------------------------
interface MasterEntry {
  securityId: string;
  currentSymbol: string;
  assetType: string;
  status?: string;
  historicalSymbols?: Array<{ symbol: string }>;
}

export interface DailyLoad {
  bySymbol: Map<string, DailyData>;
  securityIds: Map<string, string[]>;
  stats: { monthsRead: string[]; rows: number; splits: number; dividends: number };
}

export async function loadDaily(dataDir: string, symbols: readonly string[], opts: { startDate: string; endDate: string }): Promise<DailyLoad> {
  const startDate = assertDevStart(opts.startDate);
  const endDate = assertDevEnd(opts.endDate);
  const perm = join(dataDir, "permanent");
  const master = JSON.parse(await readFile(join(perm, "security-master.json"), "utf8")) as MasterEntry[];
  const idToSymbol = new Map<string, string>();
  const securityIds = new Map<string, string[]>();
  for (const sym of symbols) {
    const ids = master.filter((e) => e.assetType === "ETF" && (e.currentSymbol === sym || e.historicalSymbols?.some((h) => h.symbol === sym))).map((e) => e.securityId);
    securityIds.set(sym, ids);
    for (const id of ids) idToSymbol.set(id, sym);
  }
  const bySymbol = new Map<string, DailyData>(symbols.map((s) => [s, { rows: new Map(), dividends: new Map(), splits: new Map() }] as const));
  const stats = { monthsRead: [] as string[], rows: 0, splits: 0, dividends: 0 };
  for (const mo of months(startDate, endDate)) {
    const file = join(perm, "daily-bars", `${mo}.jsonl`);
    if (!existsSync(file)) continue;
    stats.monthsRead.push(mo);
    const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) {
      const id = between(line, '"securityId":"');
      const sym = id === undefined ? undefined : idToSymbol.get(id);
      if (!sym) continue;
      const date = between(line, '"sessionDate":"');
      if (date === undefined || date < startDate || date > endDate) continue;
      const row = JSON.parse(line) as { close?: unknown; volume?: unknown };
      const c = Number(row.close);
      const v = Number(row.volume);
      if (!(c > 0) || !(v >= 0) || !Number.isFinite(c) || !Number.isFinite(v)) continue;
      bySymbol.get(sym)!.rows.set(date, { c, v });
      stats.rows += 1;
    }
  }
  const caFile = join(perm, "corporate-actions.jsonl");
  if (existsSync(caFile)) {
    const rl = createInterface({ input: createReadStream(caFile, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) {
      const id = between(line, '"securityId":"');
      const sym = id === undefined ? undefined : idToSymbol.get(id);
      if (!sym) continue;
      const eff = between(line, '"effectiveDate":"');
      if (eff === undefined || eff < startDate || eff > endDate) continue;
      const row = JSON.parse(line) as { actionType?: string; details?: Record<string, unknown> };
      const det = row.details ?? {};
      const d = bySymbol.get(sym)!;
      if (row.actionType === "DIVIDEND") {
        const cash = Number(det.cash_amount);
        if (cash > 0 && Number.isFinite(cash)) {
          d.dividends.set(eff, (d.dividends.get(eff) ?? 0) + cash);
          stats.dividends += 1;
        }
      } else if (row.actionType === "SPLIT" || row.actionType === "REVERSE_SPLIT") {
        const from = Number(det.split_from);
        const to = Number(det.split_to);
        if (from > 0 && to > 0 && from !== to) {
          d.splits.set(eff, (d.splits.get(eff) ?? 1) * (to / from));
          stats.splits += 1;
        }
      }
    }
  }
  return { bySymbol, securityIds, stats };
}

// ------------------------------------------------------------------------------------------------------------------------------
// 10-minute Reply Dust (permanent/tenmin-reply-dust/<calFrom>_<calTo>/<b64 securityId>.<b64 symbol>.<from>_<to>[.pN].rdust)
// ------------------------------------------------------------------------------------------------------------------------------
export interface ReadStore {
  get(key: string): Promise<Uint8Array | undefined>;
  head(key: string): Promise<unknown | undefined>;
  list(prefix: string): Promise<string[]>;
}

/** Read-only view of a local mirror of the R2 key layout (for the box and tests). */
export class FileReadStore implements ReadStore {
  constructor(private readonly root: string) {}
  async get(key: string): Promise<Uint8Array | undefined> {
    const p = join(this.root, key);
    return existsSync(p) && statSync(p).isFile() ? new Uint8Array(readFileSync(p)) : undefined;
  }
  async head(key: string): Promise<unknown | undefined> {
    return (await this.get(key)) ? {} : undefined;
  }
  async list(prefix: string): Promise<string[]> {
    const dir = join(this.root, prefix.endsWith("/") ? prefix : prefix.slice(0, prefix.lastIndexOf("/")));
    if (!existsSync(dir)) return [];
    const base = prefix.endsWith("/") ? prefix : prefix.slice(0, prefix.lastIndexOf("/") + 1);
    return readdirSync(dir).filter((n) => statSync(join(dir, n)).isFile()).map((n) => `${base}${n}`);
  }
}

/** Wraps a store so only the 10-minute Reply Dust prefix and ranges starting on or before the dev end can be read. */
export function allowListedTenMinStore(inner: ReadStore, devEnd: string = FROZEN_SPEC.split.devEndDate): ReadStore {
  const ok = (key: string): boolean => {
    const m = /^permanent\/tenmin-reply-dust\/(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})\//u.exec(key);
    return !!m && m[1]! <= devEnd;
  };
  const guard = (key: string): void => {
    if (!ok(key)) refuse(`key-not-allow-listed:${key.slice(0, 60)}`);
  };
  return {
    get: (key) => (guard(key), inner.get(key)),
    head: (key) => (guard(key), inner.head(key)),
    list: (prefix) => (guard(prefix.endsWith("/") ? prefix : `${prefix}/`), inner.list(prefix)),
  };
}

export const rangesForWindow = (from: string, to: string): Array<{ calendarFrom: string; calendarTo: string }> => {
  const out: Array<{ calendarFrom: string; calendarTo: string }> = [];
  for (let d = from; d <= to; ) {
    const r = pairRangeForDate(d);
    if (!out.some((x) => x.calendarFrom === r.calendarFrom)) out.push(r);
    d = addDays(r.calendarTo, 1);
  }
  return out;
};

const FILE_NAME = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})(?:\.p(\d+))?\.rdust$/u;
const unb64 = (v: string): string => Buffer.from(v, "base64url").toString("utf8");

/** Rows of `"results":[ {...}, ... ]` whose `"t"` is before `cutoffMs` are parsed; later rows are skipped from a substring check without parsing. */
export function parseResultsBeforeCutoff(text: string, cutoffMs: number): { rows: Array<Record<string, unknown>>; droppedAfterCutoff: number } {
  const rows: Array<Record<string, unknown>> = [];
  let dropped = 0;
  const at = text.indexOf('"results"');
  if (at < 0) return { rows, droppedAfterCutoff: 0 };
  let i = text.indexOf("[", at);
  if (i < 0) return { rows, droppedAfterCutoff: 0 };
  i += 1;
  for (;;) {
    const open = text.indexOf("{", i);
    const close = text.indexOf("]", i);
    if (open < 0 || (close >= 0 && close < open)) break;
    const end = text.indexOf("}", open);
    if (end < 0) break;
    const obj = text.slice(open, end + 1);
    const tm = /"t":(\d+)/u.exec(obj);
    if (tm && Number(tm[1]) >= cutoffMs) dropped += 1;
    else {
      try {
        rows.push(JSON.parse(obj) as Record<string, unknown>);
      } catch {
        // an unparsable row is simply absent (the day then fails the required-bars check)
      }
    }
    i = end + 1;
  }
  return { rows, droppedAfterCutoff: dropped };
}

export interface TenMinLoad {
  days: Map<string, TenMinDay>;
  stats: { rangesSeen: number; rangesSealed: number; rangesUnsealed: number; filesRead: number; filesSkippedAfterEnd: number; securityIdMismatchFiles: number; rowsDroppedAfterCutoff: number; firstDate: string | undefined; lastDate: string | undefined; sessions: number };
}

export async function loadTenMin(store: ReadStore, symbol: string, expectedSecurityIds: ReadonlySet<string>, opts: { startDate: string; endDate: string; backend?: ReplyDustBackend; decode?: (b: Uint8Array) => Uint8Array }): Promise<TenMinLoad> {
  const startDate = assertDevStart(opts.startDate);
  const endDate = assertDevEnd(opts.endDate);
  const guarded = allowListedTenMinStore(store, endDate);
  const decode = opts.decode ?? ((b: Uint8Array) => decodeReplyDust(b, opts.backend ?? nodeReplyDustBackend));
  const cutoffMs = nyLocalToUtcMs(addDays(endDate, 1), "00:00");
  const days = new Map<string, TenMinDay>();
  const stats: TenMinLoad["stats"] = { rangesSeen: 0, rangesSealed: 0, rangesUnsealed: 0, filesRead: 0, filesSkippedAfterEnd: 0, securityIdMismatchFiles: 0, rowsDroppedAfterCutoff: 0, firstDate: undefined, lastDate: undefined, sessions: 0 };
  const seen = new Set<string>();
  for (const range of rangesForWindow(startDate, endDate)) {
    stats.rangesSeen += 1;
    const prefix = `${TENMIN_PREFIX}/${range.calendarFrom}_${range.calendarTo}/`;
    if (!(await guarded.head(`${prefix}manifest.json`))) {
      stats.rangesUnsealed += 1;
      continue;
    }
    stats.rangesSealed += 1;
    const keys = (await guarded.list(prefix)).sort();
    for (const key of keys) {
      const name = key.slice(prefix.length);
      const m = FILE_NAME.exec(name);
      if (!m || unb64(m[2]!) !== symbol) continue;
      if (m[3]! > endDate) {
        stats.filesSkippedAfterEnd += 1;
        continue;
      }
      if (expectedSecurityIds.size > 0 && !expectedSecurityIds.has(unb64(m[1]!))) {
        stats.securityIdMismatchFiles += 1;
        continue;
      }
      const bytes = await guarded.get(key);
      if (!bytes) continue;
      stats.filesRead += 1;
      const text = new TextDecoder().decode(decode(bytes));
      const parsed = parseResultsBeforeCutoff(text, cutoffMs);
      stats.rowsDroppedAfterCutoff += parsed.droppedAfterCutoff;
      for (const row of parsed.rows) {
        const t = Number(row.t);
        const o = Number(row.o);
        const h = Number(row.h);
        const l = Number(row.l);
        const c = Number(row.c);
        const v = Number(row.v);
        if (![t, o, h, l, c, v].every(Number.isFinite) || !(o > 0) || !(h > 0) || !(l > 0) || !(c > 0) || v < 0) continue;
        const b = barNameOf(t);
        if (b.date < startDate || b.date > endDate) continue;
        if (b.minutes < 570 || b.minutes >= 960) continue; // regular session only (extended hours ignored)
        let day = days.get(b.date);
        if (!day) {
          day = { bars: new Map<string, Bar>(), offGrid: 0 };
          days.set(b.date, day);
        }
        if (b.offGrid) {
          day.offGrid += 1;
          continue;
        }
        const id = `${b.date}|${b.name}`;
        if (seen.has(id)) continue;
        seen.add(id);
        day.bars.set(b.name, { o, h, l, c, v });
      }
    }
  }
  const dates = [...days.keys()].sort();
  stats.firstDate = dates[0];
  stats.lastDate = dates[dates.length - 1];
  stats.sessions = dates.length;
  return { days, stats };
}

/**
 * Local-layout reader (the layout `src/research-r2-sync.ts` writes: permanent/security-master.json, permanent/corporate-actions.jsonl,
 * permanent/daily-bars/YYYY-MM.jsonl). Sealed-holdout guard: never opens a month after the end-date month, and rows dated after the end
 * date are dropped from a cheap `"sessionDate"` substring check BEFORE any JSON parse, so their content is never read.
 */
import { createReadStream, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { FROZEN_SPEC, refuse } from "./spec";
import { buildSeries, isAllowedListing, type Market, type Series, type SeriesRows } from "./universe";

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

export const assertDevEnd = (endDate: string): string => {
  if (!DATE.test(endDate)) return refuse(`bad-date:${endDate}`);
  if (endDate > FROZEN_SPEC.split.devEndDate) return refuse(`sealed-holdout-end-date:${endDate}>${FROZEN_SPEC.split.devEndDate}`);
  return endDate;
};
export const assertDevStart = (startDate: string): string => {
  if (!DATE.test(startDate)) return refuse(`bad-date:${startDate}`);
  if (startDate < FROZEN_SPEC.split.devStartDate) return refuse(`before-dev-start:${startDate}`);
  return startDate;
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

const between = (line: string, key: string): string | undefined => {
  const at = line.indexOf(key);
  if (at < 0) return undefined;
  const from = at + key.length;
  const to = line.indexOf('"', from);
  return to < 0 ? undefined : line.slice(from, to);
};

interface MasterEntry {
  securityId: string;
  currentSymbol: string;
  assetType: string;
  exchange: string;
  status: string;
}

export interface LoadStats {
  startDate: string;
  endDate: string;
  monthsRead: string[];
  masterSecurities: number;
  allowedSecurities: number;
  securitiesWithBars: number;
  rowsKept: number;
  invalidRowsDropped: number;
  duplicateRowsCollapsed: number;
  sessions: number;
  firstSession: string | undefined;
  lastSession: string | undefined;
  calendarGapsOver4Days: number;
  splitsLoaded: number;
  dividendsLoaded: number;
  spyLoaded: boolean;
  terminalPriceMissingSecurities: number;
}

export interface LoadedMarket {
  market: Market;
  stats: LoadStats;
  /** Master status per loaded security (aggregate use only). */
  inactiveIds: Set<string>;
  loadedIds: Set<string>;
}

interface Acc {
  d: string[];
  o: number[];
  h: number[];
  l: number[];
  c: number[];
  v: number[];
  rev: number[];
  lastDate: string;
  lastValid: boolean;
}

export async function loadMarket(dataDir: string, opts: { startDate: string; endDate: string }): Promise<LoadedMarket> {
  const startDate = assertDevStart(opts.startDate);
  const endDate = assertDevEnd(opts.endDate);
  const perm = join(dataDir, "permanent");
  const master = JSON.parse(await readFile(join(perm, "security-master.json"), "utf8")) as MasterEntry[];
  const meta = new Map<string, MasterEntry>();
  let spyId: string | undefined;
  for (const e of master) {
    if (isAllowedListing(e)) meta.set(e.securityId, e);
    else if (e.currentSymbol === "SPY" && e.assetType === "ETF" && spyId === undefined) {
      spyId = e.securityId;
      meta.set(e.securityId, e);
    }
  }
  const acc = new Map<string, Acc>();
  let rowsKept = 0;
  let invalid = 0;
  const monthsRead: string[] = [];
  for (const mo of months(startDate, endDate)) {
    const file = join(perm, "daily-bars", `${mo}.jsonl`);
    if (!existsSync(file)) continue;
    monthsRead.push(mo);
    const rl = createInterface({ input: createReadStream(file, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const id = between(line, '"securityId":"');
      if (id === undefined || !meta.has(id)) continue;
      const date = between(line, '"sessionDate":"');
      if (date === undefined || date < startDate || date > endDate) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        invalid += 1;
        continue;
      }
      const o = Number(row.open);
      const h = Number(row.high);
      const l = Number(row.low);
      const c = Number(row.close);
      const v = Number(row.volume);
      const valid = [o, h, l, c, v].every(Number.isFinite) && o > 0 && h > 0 && l > 0 && c > 0 && v >= 0 && h >= l;
      let a = acc.get(id);
      if (!a) {
        a = { d: [], o: [], h: [], l: [], c: [], v: [], rev: [], lastDate: "", lastValid: true };
        acc.set(id, a);
      }
      if (date >= a.lastDate) {
        a.lastDate = date;
        a.lastValid = valid;
      }
      if (!valid) {
        invalid += 1;
        continue;
      }
      a.d.push(date);
      a.o.push(o);
      a.h.push(h);
      a.l.push(l);
      a.c.push(c);
      a.v.push(v);
      a.rev.push(Number(row.revision) || 0);
      rowsKept += 1;
    }
  }
  const sessionSet = new Set<string>();
  for (const a of acc.values()) for (const d of a.d) sessionSet.add(d);
  const sessions = [...sessionSet].sort();
  const sessionIdx = new Map(sessions.map((d, i) => [d, i] as const));
  let gaps = 0;
  for (let i = 1; i < sessions.length; i += 1) if ((Date.parse(sessions[i]!) - Date.parse(sessions[i - 1]!)) / 86_400_000 > 4) gaps += 1;
  const firstOnOrAfter = (date: string): number => {
    let lo = 0;
    let hi = sessions.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sessions[mid]! < date) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Corporate actions (splits / reverse splits / dividends), effective dates inside the dev window only.
  const splits = new Map<string, Array<{ idx: number; ratio: number }>>();
  const divs = new Map<string, Array<{ idx: number; cash: number }>>();
  let nSplits = 0;
  let nDivs = 0;
  const caFile = join(perm, "corporate-actions.jsonl");
  if (existsSync(caFile)) {
    const rl = createInterface({ input: createReadStream(caFile, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line) continue;
      const id = between(line, '"securityId":"');
      if (id === undefined || !acc.has(id)) continue;
      const eff = between(line, '"effectiveDate":"');
      if (eff === undefined || eff < startDate || eff > endDate) continue;
      let row: { actionType?: string; details?: Record<string, unknown> };
      try {
        row = JSON.parse(line) as typeof row;
      } catch {
        continue;
      }
      const idx = firstOnOrAfter(eff);
      if (idx >= sessions.length) continue;
      const det = row.details ?? {};
      if (row.actionType === "SPLIT" || row.actionType === "REVERSE_SPLIT") {
        const from = Number(det.split_from);
        const to = Number(det.split_to);
        if (from > 0 && to > 0 && from !== to) {
          const arr = splits.get(id) ?? [];
          arr.push({ idx, ratio: to / from });
          splits.set(id, arr);
          nSplits += 1;
        }
      } else if (row.actionType === "DIVIDEND") {
        const cash = Number(det.cash_amount);
        if (cash > 0 && Number.isFinite(cash)) {
          const arr = divs.get(id) ?? [];
          arr.push({ idx, cash });
          divs.set(id, arr);
          nDivs += 1;
        }
      }
    }
  }
  const series: Series[] = [];
  let spy: Series | undefined;
  let dup = 0;
  let terminalMissing = 0;
  const inactiveIds = new Set<string>();
  const loadedIds = new Set<string>();
  for (const [id, a] of acc) {
    const e = meta.get(id)!;
    const order = a.d.map((_, i) => i).sort((p, q) => (a.d[p]! < a.d[q]! ? -1 : a.d[p]! > a.d[q]! ? 1 : a.rev[p]! - a.rev[q]!));
    const rows: SeriesRows["rows"] = [];
    for (const i of order) {
      const idx = sessionIdx.get(a.d[i]!)!;
      const prev = rows[rows.length - 1];
      const row = { idx, o: a.o[i]!, h: a.h[i]!, l: a.l[i]!, c: a.c[i]!, v: a.v[i]! };
      if (prev && prev.idx === idx) {
        rows[rows.length - 1] = row;
        dup += 1;
      } else rows.push(row);
    }
    if (!a.lastValid) terminalMissing += 1;
    const s = buildSeries({ id, symbol: e.currentSymbol, exchange: e.exchange, assetType: e.assetType, rows, splits: splits.get(id) ?? [], dividends: divs.get(id) ?? [], terminalPriceMissing: !a.lastValid }, sessions.length);
    if (id === spyId) spy = s;
    else {
      series.push(s);
      loadedIds.add(id);
      if (e.status === "INACTIVE") inactiveIds.add(id);
    }
  }
  const market: Market = { sessions, series, ...(spy ? { spy } : {}) };
  return {
    market,
    inactiveIds,
    loadedIds,
    stats: {
      startDate,
      endDate,
      monthsRead,
      masterSecurities: master.length,
      allowedSecurities: [...meta.values()].filter(isAllowedListing).length,
      securitiesWithBars: acc.size,
      rowsKept,
      invalidRowsDropped: invalid,
      duplicateRowsCollapsed: dup,
      sessions: sessions.length,
      firstSession: sessions[0],
      lastSession: sessions[sessions.length - 1],
      calendarGapsOver4Days: gaps,
      splitsLoaded: nSplits,
      dividendsLoaded: nDivs,
      spyLoaded: spy !== undefined,
      terminalPriceMissingSecurities: terminalMissing,
    },
  };
}

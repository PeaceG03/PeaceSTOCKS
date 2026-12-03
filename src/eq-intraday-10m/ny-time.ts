/** Strict, DST-aware America/New_York conversion (no fixed offsets). Bars are named by their START time. */
import { refuse } from "./spec";

const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });

export interface NyParts {
  date: string;
  /** Minutes since local midnight. */
  minutes: number;
  seconds: number;
  /** UTC offset in minutes (-300 EST, -240 EDT). */
  offsetMinutes: number;
}

export function nyParts(ms: number): NyParts {
  if (!Number.isFinite(ms)) return refuse("TIMESTAMP_ERROR:non-finite");
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(new Date(ms))) if (part.type !== "literal") p[part.type] = Number(part.value);
  const y = p.year!;
  const mo = p.month!;
  const d = p.day!;
  const asUtc = Date.UTC(y, mo - 1, d, p.hour!, p.minute!, p.second!);
  return {
    date: `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`,
    minutes: p.hour! * 60 + p.minute!,
    seconds: p.second!,
    offsetMinutes: Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000),
  };
}

export const minutesOf = (hhmm: string): number => {
  const m = /^(\d{2}):(\d{2})$/u.exec(hhmm);
  if (!m) return refuse(`bad-time:${hhmm}`);
  return Number(m[1]) * 60 + Number(m[2]);
};
export const hhmmOf = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** UTC ms of local New York `date` at `hhmm` (the START of the bar of that name). Throws on a nonexistent local time. */
export function nyLocalToUtcMs(date: string, hhmm: string): number {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!dm) return refuse(`bad-date:${date}`);
  const guess = Date.UTC(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), 0, minutesOf(hhmm));
  for (const offset of [-300, -240]) {
    const ms = guess - offset * 60000;
    const p = nyParts(ms);
    if (p.date === date && p.minutes === minutesOf(hhmm) && p.offsetMinutes === offset) return ms;
  }
  return refuse(`TIMESTAMP_ERROR:nonexistent-local-time:${date}T${hhmm}`);
}

/** Bar name ("HH:MM" start, ET) of a Massive aggregate timestamp, or undefined when it is off the 10-minute grid anchored at 09:30. */
export function barNameOf(ms: number): { date: string; name: string; offGrid: boolean; minutes: number } {
  const p = nyParts(ms);
  const offGrid = p.seconds !== 0 || (p.minutes - 570) % 10 !== 0;
  return { date: p.date, name: hhmmOf(p.minutes), offGrid, minutes: p.minutes };
}

/**
 * Opt-in cleanup of UNSEALED orphan pages (docs/DELISTED_SURVIVORSHIP.md, `clean_unsealed_orphans` / `clean_orphans_only`).
 *
 * A cancelled run can leave daily / actions pages in a directory that never got its sealed manifest. If a later run would request
 * something else (a different plan floor or window), `pagedResumable` refuses those pages with STORED_PAGE_REQUEST_MISMATCH (fail
 * closed, the default and the only behaviour unless this cleanup is explicitly enabled). The cleanup removes ONLY those pages:
 *   - only `daily/<listingId>/page-NNN.rdust` and `actions/<listingId>/<splits|dividends>/page-NNN.rdust`
 *   - only in a directory whose manifest.json is absent (listed at scan time AND `head(manifest)` absent immediately before each DELETE)
 *   - never a manifest, never `catalog/`, never `tenmin/`, never a sealed directory, never anything in a dry run
 * Logs are aggregate-only (counts): no listing ids, tickers, keys or URLs.
 */
import { delistedDeleteGuard, DELISTED_PREFIX, delistedOrphanPageInfo, type DelistedDeleteGuard, type RawStore } from "./store";

export const CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS = "CLEAN_ORPHANS_ONLY_REQUIRES_CLEAN_UNSEALED_ORPHANS";

export interface DelistedOrphanScan {
  /** Unsealed directories (listing level: a listing's daily dir and its actions dir count separately) -> their orphan page keys. */
  dirs: Map<string, { manifestKey: string; pages: string[] }>;
  objects: number;
}

export interface DelistedOrphanReport {
  dry: boolean;
  dirs: number;
  objects: number;
  cleanedDirs: number;
  deletedObjects: number;
  /** Directories found sealed (manifest appeared) right before a DELETE: left untouched. */
  skippedSealedDirs: number;
}

/** "true" / "false" / blank (undefined) -> boolean; anything else is refused (fail closed). */
export function parseDelistedBoolEnv(name: "clean-unsealed-orphans" | "clean-orphans-only", input: string | undefined): boolean {
  if (input === undefined || input === "") return false;
  if (input === "true") return true;
  if (input === "false") return false;
  throw new Error(`DELISTED_SURVIVORSHIP_PULL:${name}-invalid`);
}

/** Two prefix LISTs (daily/, actions/); a directory is an orphan when it has page keys and no manifest.json. Reads only. */
export async function scanDelistedOrphans(store: Pick<DelistedDeleteGuard, "list">): Promise<DelistedOrphanScan> {
  const keys = [...(await store.list(`${DELISTED_PREFIX}/daily/`)), ...(await store.list(`${DELISTED_PREFIX}/actions/`))];
  const have = new Set(keys);
  const dirs = new Map<string, { manifestKey: string; pages: string[] }>();
  for (const k of keys.sort()) {
    let info: { dir: string; manifestKey: string };
    try {
      info = delistedOrphanPageInfo(k);
    } catch {
      continue; // a manifest or any other key: never a candidate
    }
    if (have.has(info.manifestKey)) continue;
    const d = dirs.get(info.dir) ?? { manifestKey: info.manifestKey, pages: [] };
    d.pages.push(k);
    dirs.set(info.dir, d);
  }
  return { dirs, objects: [...dirs.values()].reduce((a, d) => a + d.pages.length, 0) };
}

/**
 * Scan; then (only when `enabled` and not `dry`) delete the orphan pages one by one through the delete guard. A dry run, or a
 * disabled cleanup, performs ZERO deletes (the guard would refuse them anyway).
 */
export async function cleanDelistedOrphans(o: { r2: RawStore; enabled: boolean; dry: boolean; log: (s: string) => void }): Promise<DelistedOrphanReport> {
  const guard = delistedDeleteGuard(o.r2, { enabled: o.enabled, dry: o.dry });
  const scan = await scanDelistedOrphans(guard);
  const rep: DelistedOrphanReport = { dry: o.dry, dirs: scan.dirs.size, objects: scan.objects, cleanedDirs: 0, deletedObjects: 0, skippedSealedDirs: 0 };
  if (o.dry || !o.enabled) {
    o.log(`orphans: dirs=${rep.dirs} objects=${rep.objects}`);
    return rep;
  }
  for (const [, d] of [...scan.dirs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    let inDir = 0;
    for (const page of d.pages) {
      if ((await guard.deleteOrphanPage(page)) === "sealed") {
        rep.skippedSealedDirs += 1;
        break; // the directory got sealed after the scan: stop, delete nothing more in it
      }
      inDir += 1;
    }
    if (inDir > 0) rep.cleanedDirs += 1;
    rep.deletedObjects += inDir;
  }
  o.log(`orphans: cleanedDirs=${rep.cleanedDirs} deletedObjects=${rep.deletedObjects}`);
  if (rep.skippedSealedDirs > 0) o.log(`orphans: skippedSealedDirs=${rep.skippedSealedDirs}`);
  return rep;
}

/**
 * Delisted-stock survivorship coverage: R2 layout, the hard write guard and the immutable Reply Dust page store
 * (docs/DELISTED_SURVIVORSHIP.md).
 *
 * Every delisted survivorship artifact lives ONLY under `delisted-survivorship/`:
 *   delisted-survivorship/catalog/v1/pages/page-00001.rdust      exact /v3/reference/tickers?active=false pages (Reply Dust)
 *   delisted-survivorship/catalog/v1/manifest.json               sealed catalog (written last)
 *   delisted-survivorship/daily/<listingId>/page-001.rdust       exact per-listing daily aggregate pages
 *   delisted-survivorship/daily/<listingId>/manifest.json        sealed per-listing daily manifest (written last)
 *   delisted-survivorship/actions/<listingId>/<splits|dividends>/page-001.rdust
 *   delisted-survivorship/actions/<listingId>/manifest.json
 *   delisted-survivorship/tenmin/ranges/<from>_<to>/...          10-minute range pages + sealed range manifest (the existing writer)
 *
 * `delistedWriteGuard` wraps the PHYSICAL R2 client: a PUT outside the prefix (or with `..`, `//`, `\`, a leading `/`, or any
 * character outside [A-Za-z0-9._/-]) is refused, an overwrite of any existing object is refused, and a dry run refuses every PUT.
 * `delistedDeleteGuard` is the ONLY path to an R2 DELETE (opt-in `clean_unsealed_orphans`): it deletes a stored daily / actions page
 * of a directory WITHOUT a sealed manifest, nothing else (see below).
 * Guard errors start with `R2_` so every writer (including the shared 10-minute range writer) treats them as run-aborting, never
 * as a per-security gap.
 */
import { sha256 as sha256Hex, stableJson } from "../identity";
import type { ReplyDustStore } from "../intraday-reply-dust";
import { decodeReplyDust, encodeReplyDust, REPLY_DUST_FALLBACK_VERSION, type ReplyDustBackend } from "../reply-dust";
import { TENMIN_RANGE_REPLY_DUST_PREFIX } from "../tenmin-range-reply-dust";

export const DELISTED_PREFIX = "delisted-survivorship";
export const DELISTED_GUARD = "R2_WRITE_GUARD_DELISTED";
export const DELISTED = "DELISTED_SURVIVORSHIP";
export const DELISTED_PAGE_SCHEMA = "delisted-survivorship-page-v1";

const fail = (why: string): never => {
  throw new Error(`${DELISTED}:${why}`);
};
const guardFail = (why: string): never => {
  throw new Error(`${DELISTED_GUARD}:${why}`);
};

/** Raw R2-like client (R2ObjectClient / MemoryObjectClient). */
export interface RawStore {
  get(k: string): Promise<Uint8Array | undefined>;
  head(k: string): Promise<unknown>;
  list(p: string): Promise<string[]>;
  put(k: string, b: Uint8Array, m?: Record<string, string>): Promise<unknown>;
  /** Present on R2ObjectClient / MemoryObjectClient. ONLY `delistedDeleteGuard` ever calls it (opt-in orphan cleanup). */
  delete?(k: string): Promise<void>;
}

/** True when `key` is a well-formed physical key strictly inside `delisted-survivorship/`. */
export function isDelistedKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (!key.startsWith(`${DELISTED_PREFIX}/`) || key.length <= DELISTED_PREFIX.length + 1) return false;
  if (key.includes("..") || key.includes("//") || key.includes("\\") || key.endsWith("/")) return false;
  return /^[A-Za-z0-9._/-]+$/u.test(key);
}

/** Hard write guard on the physical client. Reads pass through; every PUT is checked; dry runs refuse every PUT. */
export function delistedWriteGuard(r2: RawStore, opts: { dry?: boolean; onPut?: () => void } = {}): ReplyDustStore {
  return {
    get: (k) => r2.get(k),
    head: (k) => r2.head(k) as never,
    list: (p) => r2.list(p),
    async put(k, b, m) {
      if (opts.dry) return guardFail("dry-run-put");
      if (!isDelistedKey(k)) return guardFail("put-outside-prefix");
      if (await r2.head(k)) return guardFail("would-overwrite");
      opts.onPut?.();
      await r2.put(k, b, m as Record<string, string> | undefined);
    },
  };
}

export const DELISTED_DELETE_GUARD = "R2_DELETE_GUARD_DELISTED";
const deleteFail = (why: string): never => {
  throw new Error(`${DELISTED_DELETE_GUARD}:${why}`);
};
const ORPHAN_PAGE_KEY =
  /^delisted-survivorship\/(?:(daily)\/(lst_[0-9a-f]{24})|(actions)\/(lst_[0-9a-f]{24})\/(?:splits|dividends))\/page-\d{3,}\.rdust$/u;

/**
 * The ONLY keys an orphan cleanup may ever delete: a per-listing daily page (`daily/<listingId>/page-NNN.rdust`) or an actions page
 * (`actions/<listingId>/<splits|dividends>/page-NNN.rdust`), with the key of the sealed manifest that would make the directory sealed
 * (`daily/<listingId>/manifest.json`, `actions/<listingId>/manifest.json`). Everything else (a manifest, `catalog/`, `tenmin/`, any
 * other key, any malformed or traversal-looking key) is refused with an `R2_DELETE_GUARD_DELISTED:*` error. 10-minute range pages are
 * never deleted: they are not read through the per-request page check and an unsealed range resumes from its stored pages.
 */
export function delistedOrphanPageInfo(key: unknown): { dir: string; manifestKey: string } {
  if (typeof key !== "string") return deleteFail("key-type");
  if (key.startsWith("/")) return deleteFail("leading-slash");
  if (key.includes("\\")) return deleteFail("backslash");
  if (key.includes("..")) return deleteFail("traversal");
  if (key.includes("//")) return deleteFail("double-slash");
  if (key.includes("%")) return deleteFail("percent-encoding");
  if (!isDelistedKey(key)) return deleteFail("outside-prefix");
  if (key.endsWith("/manifest.json")) return deleteFail("manifest");
  if (key.startsWith(`${DELISTED_PREFIX}/catalog/`)) return deleteFail("catalog");
  const m = ORPHAN_PAGE_KEY.exec(key);
  if (!m) return deleteFail("not-a-page");
  const kind = m[1] ?? m[3]!;
  const listing = m[2] ?? m[4]!;
  const dir = `${DELISTED_PREFIX}/${kind}/${listing}`;
  return { dir, manifestKey: `${dir}/manifest.json` };
}

export interface DelistedDeleteGuard extends ReplyDustStore {
  /**
   * Deletes one orphan page, or returns "sealed" (and deletes nothing) when the directory's manifest exists. The manifest is HEADed
   * immediately before the DELETE, so a directory sealed after the scan (TOCTOU) is never touched.
   */
  deleteOrphanPage(key: string): Promise<"deleted" | "sealed">;
}

/**
 * Delete guard on the physical client. Reads pass through; `put` is always refused; `deleteOrphanPage` works ONLY when
 * `enabled === true` (clean_unsealed_orphans) AND `dry` is false, only for keys `delistedOrphanPageInfo` accepts, and only while
 * `head(manifestKey)` is absent right before the DELETE.
 */
export function delistedDeleteGuard(r2: RawStore, opts: { enabled: boolean; dry: boolean; onDelete?: () => void }): DelistedDeleteGuard {
  return {
    get: (k) => r2.get(k),
    head: (k) => r2.head(k) as never,
    list: (p) => r2.list(p),
    put: async () => deleteFail("put-refused"),
    async deleteOrphanPage(key) {
      if (opts.dry !== false) return deleteFail("dry-run-delete");
      if (opts.enabled !== true) return deleteFail("not-enabled");
      const { manifestKey } = delistedOrphanPageInfo(key);
      if (typeof r2.delete !== "function") return deleteFail("no-delete");
      if ((await r2.head(manifestKey)) != null) return "sealed";
      await r2.delete(key);
      opts.onDelete?.();
      return "deleted";
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------------------------------------------

export const LISTING_ID = /^lst_[0-9a-f]{24}$/u;
const pad = (n: number, w: number): string => {
  if (!Number.isSafeInteger(n) || n < 1) return fail("page-number");
  return String(n).padStart(w, "0");
};
const requireListing = (id: string): string => (LISTING_ID.test(id) ? id : fail("listing-id"));

export const CATALOG_ROOT = `${DELISTED_PREFIX}/catalog/v1`;
export const catalogPageKey = (page: number): string => `${CATALOG_ROOT}/pages/page-${pad(page, 5)}.rdust`;
export const catalogManifestKey = (): string => `${CATALOG_ROOT}/manifest.json`;
export const dailyPageKey = (listingId: string, page: number): string => `${DELISTED_PREFIX}/daily/${requireListing(listingId)}/page-${pad(page, 3)}.rdust`;
export const dailyManifestKey = (listingId: string): string => `${DELISTED_PREFIX}/daily/${requireListing(listingId)}/manifest.json`;
export type ActionKind = "splits" | "dividends";
export const actionPageKey = (listingId: string, kind: ActionKind, page: number): string => {
  if (kind !== "splits" && kind !== "dividends") return fail("action-kind");
  return `${DELISTED_PREFIX}/actions/${requireListing(listingId)}/${kind}/page-${pad(page, 3)}.rdust`;
};
export const actionsManifestKey = (listingId: string): string => `${DELISTED_PREFIX}/actions/${requireListing(listingId)}/manifest.json`;
export const DELISTED_TENMIN_ROOT = `${DELISTED_PREFIX}/tenmin/ranges`;

/**
 * Canonical 10-minute range key (`permanent/tenmin-reply-dust/<from>_<to>/...`, what the shared range writer speaks) -> physical
 * key under `delisted-survivorship/tenmin/ranges/<from>_<to>/...`, for the allowed ranges only. Anything else is refused.
 */
export function delistedTenMinPhysicalKey(key: string, ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): string {
  for (const r of ranges) {
    const logical = `${TENMIN_RANGE_REPLY_DUST_PREFIX}/${r.calendarFrom}_${r.calendarTo}/`;
    if (key.startsWith(logical) && key.length > logical.length && !key.includes("..")) return `${DELISTED_TENMIN_ROOT}/${r.calendarFrom}_${r.calendarTo}/${key.slice(logical.length)}`;
  }
  return guardFail("tenmin-key-outside-ranges");
}

export function delistedTenMinLogicalKey(physical: string, ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): string {
  for (const r of ranges) {
    const p = `${DELISTED_TENMIN_ROOT}/${r.calendarFrom}_${r.calendarTo}/`;
    if (physical.startsWith(p)) return `${TENMIN_RANGE_REPLY_DUST_PREFIX}/${r.calendarFrom}_${r.calendarTo}/${physical.slice(p.length)}`;
  }
  return guardFail("tenmin-listing-outside-prefix");
}

/** Canonical-key store for the shared 10-minute range writer / reader, re-rooted under the delisted prefix. */
export function delistedTenMinStore(inner: ReplyDustStore, ranges: ReadonlyArray<{ calendarFrom: string; calendarTo: string }>): ReplyDustStore {
  return {
    get: async (key) => inner.get(delistedTenMinPhysicalKey(key, ranges)),
    head: async (key) => inner.head(delistedTenMinPhysicalKey(key, ranges)),
    put: async (key, body, metadata) => inner.put(delistedTenMinPhysicalKey(key, ranges), body, metadata),
    list: async (prefix) => {
      const physicalPrefix = delistedTenMinPhysicalKey(prefix.endsWith("/") ? `${prefix}x` : `${prefix}/x`, ranges).slice(0, -1);
      return (await inner.list(physicalPrefix)).map((k) => delistedTenMinLogicalKey(k, ranges));
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Immutable Reply Dust pages + checksummed JSON manifests
// ---------------------------------------------------------------------------------------------------------------

export interface DelistedPageRef {
  page: number;
  key: string;
  /** Path + query without apiKey. */
  request: string;
  fetchedAt: string;
  /** sha256 of the exact reply bytes. */
  sha256: string;
  bytes: number;
  /** true when Reply Dust stored the raw zstd-19 fallback frame (no dictionary). */
  fallback: boolean;
}

/** Writes one exact reply as Reply Dust (zstd 19 + the pinned dictionary, verified round trip) behind the guard. */
export async function writeDelistedPage(store: ReplyDustStore, key: string, page: number, reply: { body: Uint8Array; request: string; fetchedAt: string }, backend?: ReplyDustBackend): Promise<DelistedPageRef> {
  if (!isDelistedKey(key)) return guardFail("put-outside-prefix");
  if (/apikey=/iu.test(reply.request)) return fail("request-has-api-key");
  const encoded = backend ? encodeReplyDust(reply.body, backend) : encodeReplyDust(reply.body);
  const sha256 = sha256Hex(reply.body);
  await store.put(key, encoded, { "ds-schema": DELISTED_PAGE_SCHEMA, "ds-reply-sha256": sha256, "ds-reply-length": String(reply.body.length), "ds-request": reply.request, "ds-fetched-at": reply.fetchedAt });
  const back = await store.get(key);
  if (!back || sha256Hex(backend ? decodeReplyDust(back, backend) : decodeReplyDust(back)) !== sha256) return fail("page-readback");
  return { page, key, request: reply.request, fetchedAt: reply.fetchedAt, sha256, bytes: reply.body.length, fallback: encoded[0] === REPLY_DUST_FALLBACK_VERSION };
}

/** Reads + verifies one stored page (decode, sha256 against its metadata). Undefined when absent. */
export async function readDelistedPage(store: ReplyDustStore, key: string, page: number, backend?: ReplyDustBackend): Promise<{ body: Uint8Array; ref: DelistedPageRef } | undefined> {
  const raw = await store.get(key);
  if (!raw) return undefined;
  const head = (await store.head(key)) as { metadata?: Record<string, string> } | undefined;
  const meta = head?.metadata ?? {};
  const body = backend ? decodeReplyDust(raw, backend) : decodeReplyDust(raw);
  const sha256 = sha256Hex(body);
  if (meta["ds-schema"] !== DELISTED_PAGE_SCHEMA || meta["ds-reply-sha256"] !== sha256 || meta["ds-reply-length"] !== String(body.length)) return fail("page-verify");
  return { body, ref: { page, key, request: meta["ds-request"] ?? "", fetchedAt: meta["ds-fetched-at"] ?? "", sha256, bytes: body.length, fallback: raw[0] === REPLY_DUST_FALLBACK_VERSION } };
}

export const manifestChecksum = (body: unknown): string => sha256Hex(stableJson(body));

/** Writes a sealed, checksummed manifest (immutable; the guard refuses a second write). */
export async function writeDelistedManifest<T extends Record<string, unknown>>(store: ReplyDustStore, key: string, body: T): Promise<T & { checksum: string }> {
  const sealed = { ...body, checksum: manifestChecksum(body) };
  await store.put(key, new TextEncoder().encode(`${JSON.stringify(sealed)}\n`), { "ds-manifest-checksum": sealed.checksum });
  return sealed;
}

/** Reads + verifies a manifest (schema + checksum). Undefined when absent; throws on a corrupt one. */
export async function readDelistedManifest<T extends { schemaVersion: string; checksum: string }>(store: { get(k: string): Promise<Uint8Array | undefined> }, key: string, schemaVersion: string): Promise<T | undefined> {
  const bytes = await store.get(key);
  if (!bytes) return undefined;
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as T;
  const { checksum, ...body } = parsed;
  if (parsed.schemaVersion !== schemaVersion || manifestChecksum(body) !== checksum) return fail("manifest-checksum");
  return parsed;
}

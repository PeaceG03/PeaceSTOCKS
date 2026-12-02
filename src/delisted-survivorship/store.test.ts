/**
 * delisted-survivorship/ write guard + immutable Reply Dust pages: escape keys, canonical permanent/ keys and other prefixes are
 * refused, overwrites are refused, dry runs refuse every PUT, guard errors abort (R2_*), and a full Dust round trip keeps every
 * byte (extended hours, vw, n, exact volumes, request_id, delisted_utc). Synthetic data only.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fakeR2 } from "../fake-r2.test-helper";
import { MemoryObjectClient } from "../object-store";
import { decodeReplyDust, REPLY_DUST_VERSION } from "../reply-dust";
import { delistedErrorKind } from "./pull";
import {
  actionPageKey,
  catalogPageKey,
  dailyManifestKey,
  dailyPageKey,
  DELISTED_GUARD,
  delistedTenMinPhysicalKey,
  delistedTenMinStore,
  delistedWriteGuard,
  isDelistedKey,
  readDelistedManifest,
  readDelistedPage,
  writeDelistedManifest,
  writeDelistedPage,
} from "./store";

const enc = new TextEncoder();
const L = `lst_${"a".repeat(24)}`;

test("write guard: refuses escape keys, other prefixes and canonical permanent/ keys; allows only delisted-survivorship/", async () => {
  const r2 = new MemoryObjectClient();
  const g = delistedWriteGuard(r2);
  const bad = [
    "",
    "/delisted-survivorship/x",
    "delisted-survivorship",
    "delisted-survivorship/",
    "delisted-survivorship/../permanent/security-master.json",
    "delisted-survivorship/a/../../permanent/x",
    "delisted-survivorship//x",
    "delisted-survivorship/a//b",
    "delisted-survivorship\\x",
    "delisted-survivorship/a\\b",
    "delisted-survivorship/x/",
    "delisted-survivorship/x y",
    "delisted-survivorship/x\n",
    "delisted-survivorship/x?y",
    "delisted-survivorship/%2e%2e/x",
    "delisted-survivorshipX/x",
    "Delisted-survivorship/x",
    "./delisted-survivorship/x",
    "permanent/security-master.json",
    "permanent/corporate-actions.jsonl",
    "permanent/daily-bars/2025-01.jsonl",
    "permanent/tenmin-reply-dust/2025-01-01_2025-02-28/manifest.json",
    "permanent/intraday-reply-dust/2025-01-02/manifest.json",
    "permanent/daily-reply-dust/2025-01-02/grouped-daily.rdust",
    "permanent/ticker-reference-dated/2025-01-02/page-1",
    "intraday-holdout-top500/ranges/2026-07-01_2026-08-31/manifest.json",
  ];
  for (const k of bad) {
    assert.equal(isDelistedKey(k), false, JSON.stringify(k));
    await assert.rejects(g.put(k, enc.encode("x")), new RegExp(`^Error: ${DELISTED_GUARD}:put-outside-prefix`, "u"), JSON.stringify(k));
  }
  await assert.rejects(g.put(42 as unknown as string, enc.encode("x")), /put-outside-prefix/u);
  assert.equal((await r2.list("")).length, 0, "nothing written");
  await g.put("delisted-survivorship/catalog/v1/x.json", enc.encode("1"));
  await assert.rejects(g.put("delisted-survivorship/catalog/v1/x.json", enc.encode("2")), new RegExp(`${DELISTED_GUARD}:would-overwrite`, "u"));
  assert.equal(new TextDecoder().decode((await r2.get("delisted-survivorship/catalog/v1/x.json"))!), "1", "immutable");
  const dry = delistedWriteGuard(r2, { dry: true });
  await assert.rejects(dry.put("delisted-survivorship/catalog/v1/y.json", enc.encode("1")), new RegExp(`${DELISTED_GUARD}:dry-run-put`, "u"));
  assert.equal(await r2.get("delisted-survivorship/catalog/v1/y.json"), undefined);
  // guard errors are run-aborting (never a per-security gap), also inside the shared 10-minute writer (R2_ prefix)
  assert.equal(delistedErrorKind(new Error(`${DELISTED_GUARD}:would-overwrite`)), "abort");
  assert.ok(`${DELISTED_GUARD}:x`.startsWith("R2_"));
});

test("key builders: only well-formed listing ids / page numbers; 10-minute re-rooting accepts only the allowed ranges", async () => {
  assert.equal(catalogPageKey(1), "delisted-survivorship/catalog/v1/pages/page-00001.rdust");
  assert.equal(dailyPageKey(L, 2), `delisted-survivorship/daily/${L}/page-002.rdust`);
  assert.equal(actionPageKey(L, "dividends", 1), `delisted-survivorship/actions/${L}/dividends/page-001.rdust`);
  for (const bad of ["../x", "lst_", `lst_${"g".repeat(24)}`, `${L}/..`, "sec_aaaaaaaaaaaaaaaaaaaaaaaa"]) assert.throws(() => dailyManifestKey(bad), /listing-id/u);
  assert.throws(() => catalogPageKey(0), /page-number/u);
  assert.throws(() => actionPageKey(L, "x" as never, 1), /action-kind/u);
  const ranges = [{ calendarFrom: "2025-01-01", calendarTo: "2025-02-28" }];
  assert.equal(delistedTenMinPhysicalKey("permanent/tenmin-reply-dust/2025-01-01_2025-02-28/manifest.json", ranges), "delisted-survivorship/tenmin/ranges/2025-01-01_2025-02-28/manifest.json");
  for (const k of ["permanent/tenmin-reply-dust/2025-03-01_2025-04-30/manifest.json", "permanent/tenmin-reply-dust/2025-01-01_2025-02-28/../x", "permanent/security-master.json", "permanent/tenmin-reply-dust/2025-01-01_2025-02-28/"])
    assert.throws(() => delistedTenMinPhysicalKey(k, ranges), /R2_WRITE_GUARD_DELISTED:tenmin-key-outside-ranges/u, k);
  const r2 = new MemoryObjectClient();
  const s = delistedTenMinStore(delistedWriteGuard(r2), ranges);
  await s.put("permanent/tenmin-reply-dust/2025-01-01_2025-02-28/a.rdust", enc.encode("x"));
  assert.deepEqual(await r2.list(""), ["delisted-survivorship/tenmin/ranges/2025-01-01_2025-02-28/a.rdust"]);
  assert.deepEqual(await s.list("permanent/tenmin-reply-dust/2025-01-01_2025-02-28/"), ["permanent/tenmin-reply-dust/2025-01-01_2025-02-28/a.rdust"]);
});

test("Dust round trip: exact reply bytes (every field) through zstd-19 + pinned dictionary; tampering is detected", async () => {
  const r2 = new MemoryObjectClient();
  const g = delistedWriteGuard(r2);
  const body = enc.encode(
    `{"ticker":"SYNDLX","queryCount":2,"resultsCount":2,"adjusted":false,"results":[{"v":123456789012,"vw":10.123456789,"o":10,"c":10.5,"h":11,"l":9.5,"t":1735797600000,"n":4321},{"v":0.5,"vw":9.9,"o":9.8,"c":9.9,"h":10,"l":9.7,"t":1735824000000,"n":1,"otc":true}],"status":"OK","request_id":"6a7e466379af0a71039d60cc78e72282","count":2,"delisted_utc":"2025-01-10T05:00:00Z"}`,
  );
  const key = dailyPageKey(L, 1);
  const ref = await writeDelistedPage(g, key, 1, { body, request: "/v2/aggs/ticker/SYNDLX/range/1/day/2025-01-01/2025-01-10?adjusted=false&sort=asc&limit=50000", fetchedAt: "2026-12-02T09:00:00.000Z" });
  const stored = (await r2.get(key))!;
  assert.notDeepEqual(stored, body, "stored compressed, not raw");
  assert.equal(stored[0], REPLY_DUST_VERSION, "dictionary frame (not the raw fallback)");
  assert.equal(ref.fallback, false);
  assert.deepEqual(decodeReplyDust(stored), body, "byte-identical");
  const back = await readDelistedPage(g, key, 1);
  assert.deepEqual(back!.body, body);
  assert.equal(back!.ref.sha256, ref.sha256);
  assert.equal(back!.ref.request, ref.request);
  const parsed = JSON.parse(new TextDecoder().decode(back!.body));
  assert.equal(parsed.results[0].v, 123456789012);
  assert.equal(parsed.results[0].vw, 10.123456789);
  assert.equal(parsed.results[1].otc, true);
  assert.equal(parsed.request_id, "6a7e466379af0a71039d60cc78e72282");
  // a request carrying an api key is refused before any PUT
  await assert.rejects(writeDelistedPage(g, dailyPageKey(L, 2), 2, { body, request: "/x?apiKey=secret", fetchedAt: "t" }), /request-has-api-key/u);
  // tamper: flip a payload byte -> decode / verify fails
  const tampered = new MemoryObjectClient();
  const t = new Uint8Array(stored);
  t[t.length - 3] = t[t.length - 3]! ^ 0xff;
  await tampered.put(key, t, (await r2.head(key))!.metadata);
  await assert.rejects(readDelistedPage(tampered, key, 1));
  // manifests: checksum verified, immutable
  const m = await writeDelistedManifest(g, dailyManifestKey(L), { schemaVersion: "s1", a: 1 });
  assert.deepEqual(await readDelistedManifest(g, dailyManifestKey(L), "s1"), m);
  await assert.rejects(writeDelistedManifest(g, dailyManifestKey(L), { schemaVersion: "s1", a: 2 }), /would-overwrite/u);
  const bad = new MemoryObjectClient();
  await bad.put(dailyManifestKey(L), enc.encode(JSON.stringify({ ...m, a: 3 })));
  await assert.rejects(readDelistedManifest(bad, dailyManifestKey(L), "s1"), /manifest-checksum/u);
  await assert.rejects(readDelistedManifest(g, dailyManifestKey(L), "other"), /manifest-checksum/u);
});

test("Dust pages through an R2-like client (RFC 2047 encoded metadata on HEAD) verify and keep the exact request", async () => {
  const { client } = fakeR2();
  const g = delistedWriteGuard(client);
  const body = enc.encode(`{"results":[{"ticker":"SYNDLX","active":false,"delisted_utc":"2025-01-10T05:00:00Z"}],"status":"OK","request_id":"r1","next_url":"https://api.massive.com/v3/reference/tickers?cursor=abc=="}`);
  const request = "/v3/reference/tickers?market=stocks&locale=us&active=false&order=asc&sort=ticker&limit=1000";
  await writeDelistedPage(g, catalogPageKey(1), 1, { body, request, fetchedAt: "2026-12-02T09:00:00.000Z" });
  const back = await readDelistedPage(g, catalogPageKey(1), 1);
  assert.deepEqual(back!.body, body);
  assert.equal(back!.ref.request, request);
  await assert.rejects(g.put(catalogPageKey(1), body), /would-overwrite/u);
});

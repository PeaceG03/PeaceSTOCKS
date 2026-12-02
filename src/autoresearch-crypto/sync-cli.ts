/**
 * Read-only sync of the dev-window Coinbase Exchange public candles into the columnar cache.
 *   tsx src/autoresearch-crypto/sync-cli.ts --out <cacheDir> [--granularity 3600] [--from ISO] [--to ISO] [--min-interval-ms 150]
 * Public GET requests only (no API key); refuses any time after 2026-08-26T23:00:00Z (sealed holdout).
 * Prints aggregate counts only (no pair symbols, no prices).
 */
import { pathToFileURL } from "node:url";
import { intFlag, parseFlags, strFlag } from "./cli-args";
import { buildCryptoColumnar, writeCryptoCache } from "./columnar-cache";
import { fetchCandles, type Candle, type FetchLike } from "./coinbase-client";
import { assertDevTimestamp, assertGranularity, DEFAULT_GRANULARITY, DEV_FROM, DEV_TO, UNIVERSE } from "./config";

export interface SyncResult {
  pairsSynced: number;
  barCount: number;
  validBarsTotal: number;
  requests: number;
  retries: number;
  emptyChunks: number;
  contentSha256: string;
}

export async function syncCryptoCache(input: { out: string; granularity?: number; from?: string; to?: string; fetchImpl?: FetchLike; sleep?: (ms: number) => Promise<void>; minIntervalMs?: number }): Promise<SyncResult> {
  const granularity = assertGranularity(input.granularity ?? DEFAULT_GRANULARITY);
  const startMs = Date.parse(assertDevTimestamp(input.from ?? DEV_FROM, "sync-from"));
  const endMs = Date.parse(assertDevTimestamp(input.to ?? DEV_TO, "sync-to"));
  const candlesByPair: Record<string, Candle[]> = {};
  let requests = 0;
  let retries = 0;
  let emptyChunks = 0;
  for (const productId of UNIVERSE) {
    const r = await fetchCandles({
      productId,
      granularity,
      startMs,
      endMs,
      ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
      ...(input.sleep ? { sleep: input.sleep } : {}),
      ...(input.minIntervalMs !== undefined ? { minIntervalMs: input.minIntervalMs } : {}),
    });
    candlesByPair[productId] = r.candles;
    requests += r.requests;
    retries += r.retries;
    emptyChunks += r.emptyChunks;
  }
  const columnar = buildCryptoColumnar({ granularity, startMs, endMs, candlesByPair });
  writeCryptoCache(input.out, columnar);
  return {
    pairsSynced: columnar.pairs.length,
    barCount: columnar.barCount,
    validBarsTotal: columnar.columns.reduce((n, c) => n + c.validBars, 0),
    requests,
    retries,
    emptyChunks,
    contentSha256: columnar.contentSha256,
  };
}

async function main(): Promise<void> {
  const flags = parseFlags(process.argv.slice(2), ["out", "granularity", "from", "to", "min-interval-ms"]);
  const r = await syncCryptoCache({
    out: strFlag(flags, "out"),
    granularity: intFlag(flags, "granularity", DEFAULT_GRANULARITY),
    ...(flags.has("from") ? { from: flags.get("from")! } : {}),
    ...(flags.has("to") ? { to: flags.get("to")! } : {}),
    minIntervalMs: intFlag(flags, "min-interval-ms", 150),
  });
  console.log(`crypto sync: pairs=${r.pairsSynced} bars=${r.barCount} validBars=${r.validBarsTotal} requests=${r.requests} retries=${r.retries} emptyChunks=${r.emptyChunks} contentSha256=${r.contentSha256}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  });
}

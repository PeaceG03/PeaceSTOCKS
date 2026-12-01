/**
 * Prints the DevCacheMeta v3 data manifest SHA-256 for the autoresearch dev cache key (offline; reads
 * the synced files only). The held-out start is pinned to 2026-08-27 (not an argument), so the key
 * always describes development-only months.
 *   tsx src/autoresearch-dev-cache-key.ts --data <dir> [--from 2025-03-03] [--github-output]
 */
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertDevDate, DEV_CACHE_VERSION, HOLDOUT_START } from "./autoresearch/constants";
import { computeDevDataManifest } from "./research-dev-cache";
import { dateArg } from "./research-harness-cli";

export function devCacheKey(dataRoot: string, from: string): { manifestSha256: string; devCacheVersion: number } {
  assertDevDate(dateArg(from), "from");
  return { manifestSha256: computeDevDataManifest(dataRoot, from, HOLDOUT_START).manifestSha256, devCacheVersion: DEV_CACHE_VERSION };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const get = (k: string, fallback?: string): string => {
    const i = args.indexOf(`--${k}`);
    const v = i < 0 ? fallback : args[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`MISSING_ARG:${k}`);
    return v;
  };
  const key = devCacheKey(get("data"), get("from", "2025-03-03"));
  if (args.includes("--github-output") && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `manifest_sha256=${key.manifestSha256}\ndev_cache_version=${key.devCacheVersion}\n`);
  console.log(`autoresearch dev cache key: v${key.devCacheVersion} manifest=${key.manifestSha256.slice(0, 12)}`);
}

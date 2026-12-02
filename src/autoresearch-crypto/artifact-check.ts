/**
 * Crypto aggregate-only gate for workflow artifacts (run before upload-artifact, after the shared
 * src/autoresearch-artifact-check.ts):  tsx src/autoresearch-crypto/artifact-check.ts <file.json|file.jsonl> ...
 * Every JSON document / JSONL line must pass `assertCryptoAggregateOnly` (no pair symbols, prices,
 * candles, per-pair PnL, trade lists, PROVEN) and carry heldOutEvaluated false wherever present.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertCryptoAggregateOnly } from "./ledger";

export function assertCryptoArtifactFile(path: string): number {
  const text = readFileSync(path, "utf8");
  const docs: unknown[] = path.endsWith(".jsonl") ? text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as unknown) : [JSON.parse(text) as unknown];
  for (const [k, doc] of docs.entries()) {
    assertCryptoAggregateOnly(doc, `${path.split("/").at(-1)}#${k}`);
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object")
        for (const [key, x] of Object.entries(v)) {
          if (key === "heldOutEvaluated" && x !== false) throw new Error("CRYPTO_ARTIFACT:heldOutEvaluated");
          walk(x);
        }
    };
    walk(doc);
  }
  return docs.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error("MISSING_ARG:files");
  for (const f of files) console.log(`crypto artifact aggregate-only: ${f.split("/").at(-1)} documents=${assertCryptoArtifactFile(f)}`);
}

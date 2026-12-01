/**
 * Aggregate-only gate for autoresearch workflow artifacts (run before upload-artifact).
 *   tsx src/autoresearch-artifact-check.ts <file.json|file.jsonl> ...
 * Every JSON document / JSONL line must pass `assertAutoresearchArtifactAggregateOnly` (no tickers,
 * security IDs, FIGIs, prices, per-session series, or the word PROVEN) and carry no
 * `heldOutEvaluated` other than false. Prints counts only.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { assertAutoresearchArtifactAggregateOnly } from "./autoresearch/ledger";

export function assertArtifactFileAggregateOnly(path: string): number {
  const text = readFileSync(path, "utf8");
  const docs: unknown[] = path.endsWith(".jsonl") ? text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as unknown) : [JSON.parse(text) as unknown];
  for (const [k, doc] of docs.entries()) {
    assertAutoresearchArtifactAggregateOnly(doc, `${path.split("/").at(-1)}#${k}`);
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        for (const [key, x] of Object.entries(v)) {
          if (key === "heldOutEvaluated" && x !== false) throw new Error("AUTORESEARCH_ARTIFACT:heldOutEvaluated");
          walk(x);
        }
      }
    };
    walk(doc);
  }
  return docs.length;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2);
  if (!files.length) throw new Error("MISSING_ARG:files");
  for (const f of files) console.log(`autoresearch artifact aggregate-only: ${f.split("/").at(-1)} documents=${assertArtifactFileAggregateOnly(f)}`);
}

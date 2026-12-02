/**
 * Create missing directories along `dir` at mode 0700. Never chmod or otherwise change an already-existing
 * directory: a 0755 parent such as `/tmp` must keep its mode. Used by the paper / holdout CLIs for their
 * private output paths (the dedicated out-dir, or missing ancestors of `--out`).
 */
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";

export function ensureNewPrivateDir(dir: string): void {
  const missing: string[] = [];
  let cur = resolve(dir);
  for (;;) {
    if (existsSync(cur)) break;
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const d of missing.reverse()) {
    mkdirSync(d, { mode: 0o700 });
    chmodSync(d, 0o700); // only a directory we just created
  }
}

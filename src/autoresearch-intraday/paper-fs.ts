/**
 * Filesystem hardening for the PRIVATE paper outputs (docs/AUTORESEARCH_INTRADAY_DESIGN.md 8.12):
 *
 *  - `assertOutsideRepoReal` (M1): realpath of the deepest EXISTING ancestor of the target and of the repo root, the remaining
 *    (not yet existing) segments joined back, then `relative(repoReal, targetReal)` must climb out of the repo ("..", "../...").
 *    A symlink into the repo (`lnk/newa/newb` with `lnk -> <repo>/x`) and a sibling whose name merely starts with dots
 *    (`<repo>/..privateX/o`) are both refused; so is a dangling symlink anywhere on the path (it could later point into the repo).
 *    The shared `assertOutsideRepo` (src/autoresearch/, protected) is unchanged; the paper CLI uses this stricter check.
 *  - `ensurePrivateDir` (M2): mkdir 0700 and an explicit chmod 0700 (umask 022 would otherwise leave 0755).
 *  - `writeFileAtomicPrivate` (M2 + M3): write a sibling temp file `<path>.tmp.<pid>.<random>` (0600, exclusive create, fsync),
 *    chmod 0600, then `renameSync` into place. A crash before the rename leaves the old file intact (never a partial last line).
 */
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

export const PAPER_FS = "INTRADAY_PAPER_FS";
const refuse = (why: string): never => {
  throw new Error(`${PAPER_FS}:${why}`);
};

/** Real path of `p`: realpath of its deepest existing ancestor + the remaining segments. A dangling symlink on the way is refused. */
export function realResolve(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      let isLink = false;
      try {
        isLink = lstatSync(cur).isSymbolicLink();
      } catch {
        /* does not exist: keep climbing */
      }
      if (isLink) return refuse("dangling-symlink");
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/** M1: refuse any target that resolves (through symlinks) to the repo root or anything inside it. */
export function assertOutsideRepoReal(target: string, repoRoot: string): void {
  const repoReal = realResolve(repoRoot);
  const targetReal = realResolve(target);
  const rel = relative(repoReal, targetReal);
  if (rel === "" || (rel !== ".." && !rel.startsWith("../"))) refuse("inside-repo");
}

/** M2: create (recursively) and force mode 0700 on the private output folder. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export interface AtomicWriteHooks {
  /** Test seam: runs after the temp file is fully written and before the rename (throw to simulate a crash). */
  beforeRename?: (tmp: string) => void;
}

/** M2 + M3: atomic private write (temp sibling 0600 -> fsync -> chmod 0600 -> rename). */
export function writeFileAtomicPrivate(path: string, data: string | Uint8Array, hooks: AtomicWriteHooks = {}): void {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "wx", 0o600);
    let off = 0;
    while (off < bytes.length) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    chmodSync(tmp, 0o600);
    hooks.beforeRename?.(tmp);
    renameSync(tmp, path);
    chmodSync(path, 0o600);
  } catch (e) {
    if (fd !== undefined) closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
}

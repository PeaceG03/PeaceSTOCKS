/** Tiny strict flag parser shared by the crypto CLIs (no positional args, no unknown flags). */
export function parseFlags(argv: readonly string[], allowed: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (let k = 0; k < argv.length; k += 2) {
    const flag = argv[k]!;
    const value = argv[k + 1];
    if (!flag.startsWith("--") || !allowed.includes(flag.slice(2))) throw new Error(`CRYPTO_CLI:unknown-flag:${flag}`);
    if (value === undefined || value.startsWith("--")) throw new Error(`CRYPTO_CLI:missing-value:${flag}`);
    if (out.has(flag.slice(2))) throw new Error(`CRYPTO_CLI:duplicate-flag:${flag}`);
    out.set(flag.slice(2), value);
  }
  return out;
}

export function intFlag(flags: Map<string, string>, name: string, fallback?: number): number {
  const v = flags.get(name);
  if (v === undefined) {
    if (fallback === undefined) throw new Error(`CRYPTO_CLI:missing:--${name}`);
    return fallback;
  }
  if (!/^\d{1,9}$/u.test(v)) throw new Error(`CRYPTO_CLI:not-an-integer:--${name}`);
  return Number(v);
}

export function strFlag(flags: Map<string, string>, name: string): string {
  const v = flags.get(name);
  if (v === undefined) throw new Error(`CRYPTO_CLI:missing:--${name}`);
  return v;
}

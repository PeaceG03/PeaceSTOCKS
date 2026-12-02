# crypto-paper-ledger

Template for the append-only, hash-chained, aggregate-only PAPER ledger of the crypto paper picker
(`src/crypto-paper-picker/`, `docs/CRYPTO_PAPER_PICKER.md`). **PAPER / RESEARCH ONLY — NOT PROVEN — ZERO LIVE ORDERS.**

- `manifest.json`: fixed stamps (`proven: false`, `delistedCoverage: "MISSING"`, `survivorshipDisclosure: true`, ...). Any edit fails verification.
- `entries.jsonl`: empty in the repo. One aggregate line per `(asOfBarUtc, strategyHash)` with `seq`, `prevHash`, `entryHash`.
  No pair names, prices or per-pair rows are ever stored; only a SHA-256 of the holdings digest.

The workflow `crypto-paper-picker.yml` copies this folder to a temporary directory; nothing is ever pushed back.
Verify locally: `pnpm -s exec tsx src/crypto-paper-picker/cli.ts verify --ledger-dir crypto-paper-ledger`.

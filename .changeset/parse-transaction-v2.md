---
'@solana/mosaic-sdk': patch
---

Parse transaction v2 (SIMD-0759) messages and report each signer's signature scheme

On a Kit that decodes transaction v2, `parseConfirmedTransaction` crashed on a version-2 transaction with `Cannot read properties of undefined (reading 'map')`, and the SDK failed to type-check. A v2 message reuses the v1 layout (`instructionHeaders` and `instructionPayloads`), but the parser picked the layout by `version !== 1`. It now picks it by shape, which compiles on Kits with and without v2. On Kit 8.5, which can't decode v2, every parse function still throws Kit's `SolanaError` (`SOLANA_ERROR__TRANSACTION__VERSION_NUMBER_NOT_SUPPORTED`).

Parsed transactions gain `signers`: every required signer in message order with its signature scheme (`'ed25519'`, `'ml-dsa-44'` or `'unknown'`) and whether it has signed. For a typed signer, the value in `signatures` is the whole typed signature (3,734 bytes for ML-DSA-44), not a 64-byte Ed25519 signature.

Fetch transactions with `maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION` from `@solana/kit`, so the RPC returns every version your Kit can decode; the docs and examples now say so.

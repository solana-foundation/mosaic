// A confirmed transaction v2 (SIMD-0759) captured from edgenet, the only cluster
// that runs v2 so far. It cannot be regenerated: edgenet is recreated from a fresh
// genesis every 14 days (this cluster, genesis AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC
// on Agave 5.0.0-alpha.2, expires around 2027-01-06), so this file is the only copy.
//
// Captured 2026-12-28 by the HOO-3263 post-quantum PoC on @solana/kit
// 8.7.0-experimental-20261222145545 with getTransaction(id, { encoding: 'base64',
// maxSupportedTransactionVersion: 2 }). Step 4a: mint 100 tokens (6 decimals) of a
// Token-2022 stablecoin to a holder, with an ML-DSA-44 typed signer as both the mint
// authority and the fee payer. Outer instructions: CreateAssociatedTokenIdempotent,
// then MintTo. Edgenet returns innerInstructions: null for every transaction version.

export const V2_CONFIRMED_FIXTURE = {
    /** Transaction ID: the hex message hash (v2 has no first-signature ID). */
    id: '64726660dcb8f83bbfbe03b8925c4c0d2f633b396d0c628b951e68b049369229',
    slot: 2183230n,
    /** The ML-DSA-44 typed-signer address (a PDA): fee payer, mint authority, only signer. */
    typedSigner: '26UbrWXhJVNGxocVPYhzT5V7qiMF4AH4BuDio3XTeN1x',
    /** The Token-2022 mint (S1 in the PoC). */
    mint: '5riXAP25WNs4nuvk5sFDrR93U8jE9n3fDbXD3H2Ji6Ec',
    /** The holder's wallet; the ATA is created for it. */
    owner: 'BrakVqv3Vd4R7dCYWfZTdJqTydoN6t8Rm6gqCYfchwif',
    mintedAmount: 100_000_000n,
    /** Base64 wire transaction (4,035 bytes): message, then one 3,734-byte typed signature. */
    base64:
        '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',
    meta: {
        innerInstructions: null,
        loadedAddresses: { readonly: [] as string[], writable: [] as string[] },
        err: null,
    },
} as const;

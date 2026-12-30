import {
    appendTransactionMessageInstructions,
    createTransactionMessage,
    getSignersFromTransactionMessage,
    isTransactionSigner,
    pipe,
    setTransactionMessageConfig,
    setTransactionMessageFeePayer,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { getWallets } from '@wallet-standard/core';
import type { FullTransaction } from '@/lib/solana/types';

/**
 * Resource limits for a version-2 message. Unlike legacy and v0, a v1/v2
 * message carries them in its header and an unset one means zero, so a v2
 * message without `loadedAccountsDataSizeLimit` fails on chain. The values
 * match the HOO-3263 PoC, which ran every Token-2022 admin action under them
 * (Token-2022 transactions load about 612 KB, about 719 KB with an ATA).
 */
const V2_RESOURCE_LIMITS = {
    computeUnitLimit: 400_000,
    loadedAccountsDataSizeLimit: 16 * 1024 * 1024,
} as const;

/**
 * Whether the Wallet Standard wallet holding `address` can only sign
 * transaction v2: it advertises `2` on `solana:signTransaction` and neither
 * `0` nor `'legacy'`. That is an account whose key is not Ed25519, such as a
 * SIMD-0759 ML-DSA-44 typed signer, which can never sign a v0 slot.
 *
 * A wallet that adds `2` next to `0` keeps getting v0: v2 is only live on
 * edgenet today, so offering it is not a reason to send it to devnet.
 *
 * Reads the registry directly, like `useWalletStandardSupportsTransactionV1`
 * in the confidential feature: `supportedTransactionVersions` is the only
 * honest answer, and `@solana/wallet-standard-features` still types it as
 * `('legacy' | 0 | 1)[]`, hence the `unknown[]` read.
 */
export function walletRequiresTransactionV2(address: string): boolean {
    if (typeof window === 'undefined') return false;
    return getWallets()
        .get()
        .some(wallet => {
            if (!wallet.accounts.some(account => account.address === address)) return false;
            const feature = wallet.features['solana:signTransaction'] as
                | { supportedTransactionVersions?: readonly unknown[] }
                | undefined;
            const versions = feature?.supportedTransactionVersions ?? [];
            return versions.includes(2) && !versions.includes(0) && !versions.includes('legacy');
        });
}

/**
 * Returns `message` ready for its signers: unchanged, unless one of them is
 * held by a wallet that can only sign v2 (`walletRequiresTransactionV2`). Then
 * it is rebuilt as a version-2 message with the same fee payer, blockhash
 * lifetime, instructions and signer objects, plus the resource limits v2 needs.
 *
 * The SDK builders all produce v0 messages, so this is the one place the app
 * picks the version, between building and signing.
 */
export function prepareForSigning(message: FullTransaction): FullTransaction {
    if (message.version === 2) return message;
    const signers = getSignersFromTransactionMessage(message);
    if (!signers.some(signer => walletRequiresTransactionV2(signer.address))) return message;

    const { feePayer, instructions, lifetimeConstraint } = message;
    return pipe(
        createTransactionMessage({ version: 2 }),
        m =>
            isTransactionSigner(feePayer)
                ? setTransactionMessageFeePayerSigner(feePayer, m)
                : setTransactionMessageFeePayer(feePayer.address, m),
        m => setTransactionMessageLifetimeUsingBlockhash(lifetimeConstraint, m),
        m => setTransactionMessageConfig(V2_RESOURCE_LIMITS, m),
        m => appendTransactionMessageInstructions(instructions, m),
    ) as FullTransaction;
}

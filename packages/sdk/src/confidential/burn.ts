import {
    type Address,
    type InstructionPlan,
    type Rpc,
    type SolanaRpcApi,
    type TransactionSigner,
    nonDivisibleSequentialInstructionPlan,
    singleInstructionPlan,
} from '@solana/kit';
import { fetchMint, fetchToken, getApplyConfidentialPendingBurnInstruction } from '@solana-program/token-2022';
import {
    getConfidentialBurnWithInstructionOffsetProofsInstructionPlan,
    getPermissionedConfidentialBurnWithInstructionOffsetProofsInstructionPlan,
} from '@solana-program/token-2022/confidential';
import { addressOf, resolveSigners, toSigner } from '../signers.js';
import { getPermissionedBurnAuthorityFromMint } from '../transaction-util.js';
import {
    assertTokenAccountOwner,
    getConfidentialTransferAccountElgamalPubkey,
    isConfidentialMintBurn,
    isConfidentialTransferAccount,
    isConfidentialTransferMint,
} from './extensions.js';
import { assertConfidentialKeysMatchAccount, type ConfidentialKeys } from './keys.js';
import { assertConfidentialSupplyKeysForMint, buildUpdateDecryptableSupplyPlan } from './supply.js';
import { type TokenAmount, assertConfidentialMintBurnAmount, tokenAmountToRaw } from './util.js';

/**
 * Confidentially **burns** tokens from an account's available confidential
 * balance, decreasing the mint's encrypted total supply (recorded in the mint's
 * `pending_burn` accumulator until {@link createApplyConfidentialPendingBurnInstructionPlan}
 * is run). The burn amount stays encrypted on-chain.
 *
 * Wraps the official `getConfidentialBurnWithInstructionOffsetProofsInstructionPlan`
 * (standard variant) or, for mints carrying the `PermissionedBurn` extension,
 * `getPermissionedConfidentialBurnWithInstructionOffsetProofsInstructionPlan`.
 * Both generate the three required proofs (equality, grouped-ciphertext
 * validity, U128 range) and verify them as `zk-elgamal-proof` instructions in
 * the same transaction as the burn. The plan is one non-divisible transaction,
 * `[burn, verifyEquality, verifyValidity, verifyRange]`: it lands or fails as a
 * unit, creates no context-state accounts, and leaves nothing to clean up.
 *
 * **Requires transaction version 1**, exactly as
 * {@link createConfidentialMintInstructionPlan} does: plan with `version: 1` and
 * set resource limits with `estimateAndSetConfidentialResourceLimits` before
 * signing.
 *
 * The burn is always authored by the **account owner** (`authority`, who holds
 * the account keys). On a `PermissionedBurn` mint the token-2022 program rejects
 * the standard variant, so the mint's configured **permissioned burn authority**
 * must additionally co-sign — pass it as `permissionedBurnAuthority` (a bare
 * address becomes a no-op signer for raw-tx flows). The mint's supply pubkey +
 * auditor are read from the mint by the upstream helper.
 *
 * Reads the mint (for decimals + `PermissionedBurn` detection) and the source
 * account, and adds the Mosaic value-adds: decimal `TokenAmount` handling and a
 * both-extensions-required + account-configured fail-fast.
 */
export async function createConfidentialBurnInstructionPlan(input: {
    /** Reads the mint and the source account. */
    rpc: Rpc<SolanaRpcApi>;
    /** The token mint (must carry `ConfidentialMintBurn`). */
    mint: Address;
    /** The source confidential token account to burn from. */
    tokenAccount: Address;
    /** The account owner. A bare address becomes a no-op signer. */
    authority: Address | TransactionSigner;
    /** Amount to burn — decimal string (e.g. `"1.5"`) or raw `bigint`. */
    amount: TokenAmount;
    /** The account owner's ElGamal keypair + AES key. */
    keys: ConfidentialKeys;
    /** Override the auditor pubkey; defaults to the mint's configured auditor. */
    auditorElgamalPubkey?: Address;
    /**
     * The mint's permissioned burn authority. Required only when the mint
     * carries the `PermissionedBurn` extension with a set authority; ignored
     * otherwise. A bare address becomes a no-op signer.
     */
    permissionedBurnAuthority?: Address | TransactionSigner;
}): Promise<InstructionPlan> {
    const [mintDecoded, tokenDecoded] = await Promise.all([
        fetchMint(input.rpc, input.mint),
        fetchToken(input.rpc, input.tokenAccount),
    ]);

    const amount = tokenAmountToRaw(input.amount, mintDecoded.data.decimals);
    assertConfidentialMintBurnAmount(amount, 'burn');

    // Fail fast with actionable messages rather than letting the upstream helper
    // throw deep in the stack. The mint must be confidential-mint/burn configured,
    // and (since the burned balance is confidential) also confidential-transfer
    // configured; the account must be confidential-transfer configured.
    if (!isConfidentialMintBurn(mintDecoded)) {
        throw new Error(
            `Mint ${input.mint} is not configured for confidential mint/burn ` +
                `(missing the ConfidentialMintBurn extension).`,
        );
    }
    if (!isConfidentialTransferMint(mintDecoded)) {
        throw new Error(
            `Mint ${input.mint} has ConfidentialMintBurn but not ConfidentialTransferMint; ` +
                `both are required for confidential burn.`,
        );
    }
    // The program would reject an account of another mint, but only after the
    // caller has generated three proofs and paid for a simulation; say so here.
    if (tokenDecoded.data.mint !== input.mint) {
        throw new Error(
            `Token account ${input.tokenAccount} belongs to mint ${tokenDecoded.data.mint}, ` + `not ${input.mint}.`,
        );
    }
    // Token-2022 accepts only the account owner as a confidential burn's
    // authority; a delegate would fail on-chain after three proofs.
    assertTokenAccountOwner(tokenDecoded, addressOf(input.authority), `token account ${input.tokenAccount}`);
    if (!isConfidentialTransferAccount(tokenDecoded)) {
        throw new Error(
            `Token account ${input.tokenAccount} is not configured for confidential transfers ` +
                `(missing the ConfidentialTransferAccount extension). Configure it first with ` +
                `createConfigureConfidentialAccountInstructionPlan.`,
        );
    }
    const registeredElgamalPubkey = getConfidentialTransferAccountElgamalPubkey(tokenDecoded);
    if (registeredElgamalPubkey !== null) {
        assertConfidentialKeysMatchAccount(input.keys, registeredElgamalPubkey, `token account ${input.tokenAccount}`);
    }

    const authoritySigner = toSigner(input.authority);

    const commonArgs = {
        token: input.tokenAccount,
        mint: input.mint,
        mintAccount: mintDecoded.data,
        sourceTokenAccount: tokenDecoded.data,
        authority: authoritySigner,
        amount,
        sourceElgamalKeypair: input.keys.elgamal,
        aesKey: input.keys.aes,
        auditorElgamalPubkey: input.auditorElgamalPubkey,
    };

    // On a PermissionedBurn mint the token-2022 program rejects the standard
    // burn variant (TokenError::InvalidInstruction) and requires the
    // permissioned variant, with the mint's burn authority as an extra signer.
    const permissionedBurnAuthority = getPermissionedBurnAuthorityFromMint(mintDecoded);
    if (permissionedBurnAuthority !== null) {
        if (input.permissionedBurnAuthority === undefined) {
            throw new Error(
                `Mint ${input.mint} has a permissioned burn authority (${permissionedBurnAuthority}); ` +
                    `confidential burn requires the permissioned variant. Pass permissionedBurnAuthority ` +
                    `(the burn-authority signer, or its address for a raw transaction).`,
            );
        }
        const providedAuthority = toSigner(input.permissionedBurnAuthority);
        if (providedAuthority.address !== permissionedBurnAuthority) {
            throw new Error(
                `Mint ${input.mint}'s configured permissioned burn authority is ${permissionedBurnAuthority}, ` +
                    `but permissionedBurnAuthority ${providedAuthority.address} was provided. Pass the ` +
                    `authority currently configured on the mint (it may have been rotated).`,
            );
        }
        // Self-burn: when the account owner is also the mint's configured burn
        // authority, both slots hold the same address. Kit refuses to sign a
        // transaction that pairs a real signer with a no-op signer for one address
        // ("Multiple distinct signers were identified for address ..."), and a
        // no-op signer alone leaves the signature empty. resolveSigners gives both
        // slots one object, the real signer whichever slot it came in.
        const [authority, burnAuthority] = resolveSigners(input.authority, input.permissionedBurnAuthority);
        return getPermissionedConfidentialBurnWithInstructionOffsetProofsInstructionPlan({
            ...commonArgs,
            authority,
            permissionedBurnAuthority: burnAuthority,
        });
    }

    return getConfidentialBurnWithInstructionOffsetProofsInstructionPlan(commonArgs);
}

/**
 * Applies the mint's accumulated **pending burn** into its confidential supply,
 * finalizing prior confidential burns on the supply side. Signed by the mint
 * authority. No proof is required.
 *
 * `ApplyPendingBurn` advances the ElGamal `confidentialSupply` but cannot
 * re-encrypt the AES `decryptableSupply` cache, so the cache falls behind by the
 * applied burn. Upstream's proof builders reconcile that drift on their own
 * (cache minus applied burns), but only while the burns applied since the cache
 * was last written fit in 32 bits.
 *
 * Pass {@link resyncSupply} to refresh the cache in the same ordered plan, which
 * keeps that difference at zero:
 *
 * ```ts
 * const applyBurn = await createApplyConfidentialPendingBurnInstructionPlan({
 *     rpc,
 *     mint,
 *     authority: mintAuthority,
 *     resyncSupply: { supplyKeys, rawSupply: supplyAfterBurn },
 * });
 * await step(applyBurn);
 * ```
 *
 * Omitting it returns the bare `ApplyPendingBurn` as a `singleInstructionPlan`.
 * The cache then stays stale until
 * {@link createUpdateConfidentialMintBurnDecryptableSupplyInstructionPlan} runs,
 * which is fine for small burns but stops mints and supply reads once the
 * unrefreshed burns exceed 32 bits.
 *
 * `rawSupply` is asserted, not verified, and the refresh cannot be bound to the
 * supply it was computed from: run supply-changing operations for one mint one
 * at a time (see the warning on
 * {@link createUpdateConfidentialMintBurnDecryptableSupplyInstructionPlan}).
 */
export async function createApplyConfidentialPendingBurnInstructionPlan(input: {
    rpc: Rpc<SolanaRpcApi>;
    /** The token mint (must carry `ConfidentialMintBurn`). */
    mint: Address;
    /** The mint authority. A bare address becomes a no-op signer. */
    authority: Address | TransactionSigner;
    /**
     * Refresh the AES `decryptableSupply` cache in the same plan, immediately
     * after the `ApplyPendingBurn`, so it matches the ElGamal supply again.
     * Omit it to leave the refresh for later
     * ({@link createUpdateConfidentialMintBurnDecryptableSupplyInstructionPlan}).
     */
    resyncSupply?: {
        /**
         * The mint's supply keys, from the **supply authority** wallet (the AES key
         * encrypts the decryptable supply). Not a signer, so it need not be the
         * same wallet as `authority`.
         */
        supplyKeys: ConfidentialKeys;
        /**
         * The true total supply **after** this apply, in raw base units. Asserted,
         * not verified — see the warning on
         * {@link createUpdateConfidentialMintBurnDecryptableSupplyInstructionPlan}.
         */
        rawSupply: bigint;
    };
}): Promise<InstructionPlan> {
    // Validates the mint carries `ConfidentialMintBurn` and — when resyncing —
    // that the supply keys are the mint's registered ones, so a resync cannot
    // silently re-encrypt under the wrong key and break every later confidential
    // mint. Same guard the standalone supply builder applies.
    await assertConfidentialSupplyKeysForMint(input.rpc, input.mint, input.resyncSupply?.supplyKeys);

    // Normalized once: both instructions land in one transaction, and Kit rejects
    // two distinct signers for the same address, so a bare address must not
    // become two separate no-op signers.
    const authority = toSigner(input.authority);
    const applyPlan = singleInstructionPlan(
        getApplyConfidentialPendingBurnInstruction({
            mint: input.mint,
            authority,
        }),
    );
    if (input.resyncSupply === undefined) {
        return applyPlan;
    }
    // Non-divisibly sequential: a planner must not split these across
    // transactions. `ApplyPendingBurn` never writes `decryptableSupply`, so the
    // ordering isn't about one overwriting the other — it's that the refresh's
    // `rawSupply` must reflect the supply *after* this apply. Landing only the
    // apply would leave the cache stale; landing only the refresh would write a
    // value below the true supply, which breaks reconciliation outright.
    return nonDivisibleSequentialInstructionPlan([
        applyPlan,
        buildUpdateDecryptableSupplyPlan({
            mint: input.mint,
            authority,
            supplyKeys: input.resyncSupply.supplyKeys,
            rawSupply: input.resyncSupply.rawSupply,
        }),
    ]);
}

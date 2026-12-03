import type { Address, Rpc, SolanaRpcApi, TransactionSigner } from '@solana/kit';
import type { FullTransaction } from '../transaction-util.js';
import {
    getBurnCheckedInstruction,
    getPermissionedBurnCheckedInstruction,
    TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022';
import {
    resolveTokenAccount,
    confidentialMintBurnConversionError,
    decimalAmountToRaw,
    getMintDetails,
    mintHasConfidentialMintBurnExtension,
} from '../transaction-util.js';
import { getPermissionedBurnAuthority } from './permissioned-burn.js';
import { addressOf, resolveSigners } from '../signers.js';
import { buildFullTransaction } from '../build-transaction.js';

/**
 * Creates a transaction to burn tokens from the owner's token account.
 * This is a self-burn operation where the token owner burns their own tokens.
 *
 * If the mint has the permissioned burn extension, the configured burn authority
 * must co-sign and the permissioned burn instruction is used instead. The authority
 * defaults to the one configured on the mint (as a noop signer) when not provided.
 *
 * @param rpc - The Solana RPC client instance
 * @param mint - The mint address
 * @param owner - The token owner's wallet address
 * @param decimalAmount - The decimal amount to burn (e.g., 1.5)
 * @param feePayer - The fee payer signer
 * @param permissionedBurnAuthority - Burn authority signer for permissioned burn mints
 * @returns A promise that resolves to a FullTransaction object for burning tokens
 */
export const createBurnTransaction = async (
    rpc: Rpc<SolanaRpcApi>,
    mint: Address,
    owner: Address | TransactionSigner<string>,
    decimalAmount: number,
    feePayer: Address | TransactionSigner<string>,
    permissionedBurnAuthority?: Address | TransactionSigner<string>,
): Promise<FullTransaction> => {
    const ownerAddress = addressOf(owner);

    // Get mint info to determine decimals (and detect ConfidentialMintBurn below,
    // from the same fetch — no second mint read).
    const { decimals, extensions } = await getMintDetails(rpc, mint);

    // A ConfidentialMintBurn mint keeps its supply encrypted, so Token-2022 rejects
    // plaintext Burn (IllegalMintBurnConversion). Fail fast with an actionable
    // message rather than building a transaction the chain would reject.
    if (await mintHasConfidentialMintBurnExtension(rpc, mint, extensions)) {
        throw confidentialMintBurnConversionError(mint, 'plaintext burning', 'createConfidentialBurnInstructionPlan');
    }

    // Convert decimal amount to raw amount
    const rawAmount = decimalAmountToRaw(decimalAmount, decimals);

    // Resolve owner's token account
    const { tokenAccount, isInitialized, balance } = await resolveTokenAccount(rpc, ownerAddress, mint);

    if (!isInitialized) {
        throw new Error('Token account does not exist for this mint');
    }

    if (balance < rawAmount) {
        throw new Error('Insufficient token balance for burn');
    }

    // Regular burns are rejected on permissioned burn mints: the configured burn
    // authority must co-sign a permissioned burn instruction instead.
    const configuredBurnAuthority = await getPermissionedBurnAuthority(rpc, mint);

    // One signer object per key across the fee payer, the owner and the burn authority: Kit
    // refuses to sign a message that pairs a real signer with a no-op signer for the same address,
    // e.g. a self-burn whose fee payer is given as the owner's address.
    const [feePayerSigner, ownerSigner, permissionedBurnAuthoritySigner] = resolveSigners(
        feePayer,
        owner,
        permissionedBurnAuthority ?? configuredBurnAuthority ?? ownerAddress,
    );

    const burnInstruction = configuredBurnAuthority
        ? getPermissionedBurnCheckedInstruction(
              {
                  account: tokenAccount,
                  mint,
                  permissionedBurnAuthority: permissionedBurnAuthoritySigner,
                  authority: ownerSigner,
                  amount: rawAmount,
                  decimals,
              },
              {
                  programAddress: TOKEN_2022_PROGRAM_ADDRESS,
              },
          )
        : getBurnCheckedInstruction(
              {
                  account: tokenAccount,
                  mint,
                  authority: ownerSigner,
                  amount: rawAmount,
                  decimals,
              },
              {
                  programAddress: TOKEN_2022_PROGRAM_ADDRESS,
              },
          );

    return buildFullTransaction(rpc, feePayerSigner, [burnInstruction]);
};

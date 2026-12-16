/**
 * Transfer hook extra account resolution for Mosaic's transfer builders.
 *
 * When a Token-2022 mint's TransferHook extension names a program, every transfer CPIs into that
 * program's `Execute` instruction. Token-2022 only finds the accounts for that CPI among the
 * transfer instruction's own trailing accounts, so the client must append: every extra account the
 * hook declares in its validation account (the `["extra-account-metas", mint]` PDA), then the hook
 * program, then the validation account.
 *
 * The resolution itself is `resolveExtraAccountMetasForExecute` from `@solana-program/token-2022`.
 * This module adds two things on top of it:
 * - every account is read at an explicit commitment (`confirmed` by default) instead of the RPC
 *   node's default, so a validation account initialised moments ago is found;
 * - a missing validation account is an error rather than an empty list, because Token-2022
 *   rejects every transfer of a hooked mint until that account is initialised.
 */
import type { AccountMeta, Address, Commitment, GetAccountInfoApi, Instruction, Rpc } from '@solana/kit';
import { fetchEncodedAccount } from '@solana/kit';
import { findExtraAccountMetaListPda, resolveExtraAccountMetasForExecute } from '@solana-program/token-2022';

export type ResolveTransferHookAccountsInput = {
    rpc: Rpc<GetAccountInfoApi>;
    transferHookProgramAddress: Address;
    source: Address;
    mint: Address;
    destination: Address;
    /** The transfer authority (owner or delegate) that signs the transfer. */
    owner: Address;
    amount: number | bigint;
    /** Commitment for reading the validation account and any account-data seeds. Defaults to `confirmed`. */
    commitment?: Commitment;
};

/**
 * An RPC whose `getAccountInfo` uses `commitment` unless the caller passes one. kit RPCs are
 * proxies, so this builds a fresh object rather than spreading `rpc`.
 */
function withDefaultCommitment(rpc: Rpc<GetAccountInfoApi>, commitment: Commitment): Rpc<GetAccountInfoApi> {
    return {
        getAccountInfo: (address, config) => rpc.getAccountInfo(address, { commitment, ...config }),
    } as Rpc<GetAccountInfoApi>;
}

/**
 * Resolves the accounts to append to a `TransferChecked` instruction of a mint whose transfer
 * hook is `transferHookProgramAddress`: the declared extras (resolved and de-escalated), then the
 * hook program, then the validation account.
 *
 * Throws if the validation account does not exist. Token-2022 reads it on every hooked transfer
 * and rejects the transfer until the hook's extra account metas are initialised; token-2022's own
 * resolver returns `[]` in that case, which only fails later, on-chain.
 */
export async function resolveTransferHookAccounts(input: ResolveTransferHookAccountsInput): Promise<AccountMeta[]> {
    const { transferHookProgramAddress: programAddress, mint } = input;
    const rpc = withDefaultCommitment(input.rpc, input.commitment ?? 'confirmed');
    const [validationAccount] = await findExtraAccountMetaListPda({ mint }, { programAddress });

    const validationState = await fetchEncodedAccount(rpc, validationAccount);
    if (!validationState.exists) {
        throw new Error(
            `Mint ${mint} has transfer hook program ${programAddress}, but its extra account metas ` +
                `account ${validationAccount} is not initialized. Transfers of this mint fail until the hook ` +
                `program initializes it.`,
        );
    }

    return await resolveExtraAccountMetasForExecute({
        rpc,
        transferHookProgramAddress: programAddress,
        source: input.source,
        mint,
        destination: input.destination,
        owner: input.owner,
        amount: input.amount,
        validateStatePubkey: validationAccount,
    });
}

/**
 * Reads the active transfer hook program id from a mint's `jsonParsed` extensions, as returned by
 * `getMintDetails`. Returns `null` when the mint has no TransferHook extension or it is inactive.
 */
export function getTransferHookProgramId(
    extensions: ReadonlyArray<{ extension: string; state?: Record<string, unknown> }>,
): Address | null {
    const hook = extensions.find(ext => ext.extension === 'transferHook');
    const programId = hook?.state?.programId;
    return typeof programId === 'string' && programId.length > 0 ? (programId as Address) : null;
}

/**
 * Appends the transfer hook accounts to a `TransferChecked` instruction when the mint's hook is
 * active. With `transferHookProgramAddress` null the instruction is returned unchanged and no RPC
 * call is made.
 */
export async function withTransferHookAccounts<TInstruction extends Instruction>(
    instruction: TInstruction,
    input: Omit<ResolveTransferHookAccountsInput, 'transferHookProgramAddress'> & {
        transferHookProgramAddress: Address | null;
    },
): Promise<TInstruction> {
    const { transferHookProgramAddress } = input;
    if (!transferHookProgramAddress) return instruction;
    const hookAccounts = await resolveTransferHookAccounts({ ...input, transferHookProgramAddress });
    return { ...instruction, accounts: [...(instruction.accounts ?? []), ...hookAccounts] };
}

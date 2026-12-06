import {
    type Address,
    type GetMultipleAccountsApi,
    type Rpc,
    type SolanaRpcApi,
    type TransactionSigner,
    pipe,
    createTransactionMessage,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
    appendTransactionMessageInstructions,
} from '@solana/kit';
import type { FullTransaction } from '../transaction-util.js';
import {
    findExtraAccountMetaListPda,
    getUpdateTransferHookInstruction,
    TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022';

export interface UpdateTransferHookOptions {
    mint: Address;
    /** Current transfer hook authority; must sign the transaction. */
    authority: TransactionSigner;
    /** New hook program id, or null to clear the mint back to an inactive (no-hook) state. */
    programId: Address | null;
    feePayer: TransactionSigner;
}

/**
 * Creates a transaction that updates a mint's TransferHook program id.
 * Pass `programId: null` to detach the current hook program, leaving the extension
 * present on the mint but inert.
 */
export const createUpdateTransferHookTransaction = async (
    rpc: Rpc<SolanaRpcApi>,
    options: UpdateTransferHookOptions,
): Promise<FullTransaction> => {
    const { mint, authority, programId, feePayer } = options;

    const instruction = getUpdateTransferHookInstruction(
        {
            mint,
            authority,
            programId,
        },
        { programAddress: TOKEN_2022_PROGRAM_ADDRESS },
    );

    const { value: latestBlockhash } = await rpc.getLatestBlockhash().send();

    return pipe(
        createTransactionMessage({ version: 0 }),
        m => setTransactionMessageFeePayerSigner(feePayer, m),
        m => setTransactionMessageLifetimeUsingBlockhash(latestBlockhash, m),
        m => appendTransactionMessageInstructions([instruction], m),
    ) as FullTransaction;
};

export interface TransferHookProgramCheck {
    programId: Address;
    /**
     * - `executable`: an executable program account exists at `programId`.
     * - `not-executable`: an account exists but is not a program (a wallet, a data account).
     * - `missing`: no account exists at `programId`.
     */
    program: 'executable' | 'not-executable' | 'missing';
    /** The hook program's `extra-account-metas` validation account for this mint. */
    validationAccount: {
        /** `findExtraAccountMetaListPda({ mint }, { programAddress: programId })`. */
        address: Address;
        /**
         * - `initialized`: the account exists and is owned by the hook program.
         * - `missing`: no account exists; transfers fail until the hook program initialises it.
         * - `wrong-owner`: an account exists but the hook program does not own it.
         */
        status: 'initialized' | 'missing' | 'wrong-owner';
    };
}

/**
 * Checks, read-only, whether `programId` can serve as `mint`'s transfer hook: whether a program
 * is deployed there, and whether that program has initialised the `extra-account-metas`
 * validation account for this mint. Token-2022 calls the hook on every transfer, so attaching
 * an address that fails either check makes every transfer of the mint fail.
 *
 * It only reports; callers decide what to block. A missing program is a legitimate state when
 * the hook's program address is known before it is deployed. Uses one `getMultipleAccounts`
 * call and fetches no account data.
 */
export const checkTransferHookProgram = async (
    rpc: Rpc<GetMultipleAccountsApi>,
    input: { mint: Address; programId: Address },
): Promise<TransferHookProgramCheck> => {
    const { mint, programId } = input;
    const [validationAddress] = await findExtraAccountMetaListPda({ mint }, { programAddress: programId });

    const { value } = await rpc
        .getMultipleAccounts([programId, validationAddress], {
            encoding: 'base64',
            dataSlice: { offset: 0, length: 0 },
        })
        .send();
    const [programAccount, validationAccount] = value;

    return {
        programId,
        program: !programAccount ? 'missing' : programAccount.executable ? 'executable' : 'not-executable',
        validationAccount: {
            address: validationAddress,
            status: !validationAccount
                ? 'missing'
                : validationAccount.owner === programId
                  ? 'initialized'
                  : 'wrong-owner',
        },
    };
};

import { type Address, type TransactionModifyingSigner, isAddress } from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import {
    checkTransferHookProgram as checkTransferHookProgramSdk,
    createUpdateTransferHookTransaction,
    type TransferHookProgramCheck,
} from '@solana/mosaic-sdk';
import { createRpcClient } from '@/lib/solana/rpc';
import { executeTokenAction } from './token-action';

export type { TransferHookProgramCheck };

export interface UpdateTransferHookOptions {
    mint: string;
    /** New hook program id, or null to detach the current program (extension stays, becomes inactive). */
    programId: string | null;
    rpcUrl?: string;
}

export interface UpdateTransferHookResult {
    success: boolean;
    error?: string;
    transactionSignature?: string;
    programId?: string | null;
}

function validateUpdateTransferHookOptions(options: UpdateTransferHookOptions): void {
    if (!options.mint) {
        throw new Error('Mint address is required');
    }
    if (!isAddress(options.mint)) {
        throw new Error('Invalid mint address format');
    }
    if (options.programId !== null) {
        const programIdError = getTransferHookProgramIdError(options.programId);
        if (programIdError) throw new Error(programIdError);
    }
}

/** Returns why `programId` can't be attached as a hook program on its face, or null if it can. */
export function getTransferHookProgramIdError(programId: string): string | null {
    if (!isAddress(programId)) {
        return 'Enter a valid Solana address';
    }
    // Token-2022 stores the all-zero address as "no hook", so "attaching" it detaches the program.
    if (programId === SYSTEM_PROGRAM_ADDRESS) {
        return 'That address means "no hook program". Use Clear to detach the current program instead';
    }
    return null;
}

/**
 * Checks, without sending anything, whether `programId` is a deployed program and has initialised
 * the extra-account-metas validation account for `mint`. Run it before attaching a hook program:
 * a hook that fails either check makes every transfer of the mint fail.
 */
export const checkTransferHookProgram = (options: {
    mint: string;
    programId: string;
    rpcUrl?: string;
}): Promise<TransferHookProgramCheck> =>
    checkTransferHookProgramSdk(createRpcClient(options.rpcUrl), {
        mint: options.mint as Address,
        programId: options.programId as Address,
    });

/**
 * Updates a mint's transfer hook program id. Pass `programId: null` to detach the
 * current program, leaving the extension present on the mint but inactive.
 */
export const updateTransferHookProgram = (
    options: UpdateTransferHookOptions,
    signer: TransactionModifyingSigner,
): Promise<UpdateTransferHookResult> =>
    executeTokenAction<UpdateTransferHookOptions, UpdateTransferHookResult>({
        options,
        signer,
        validate: validateUpdateTransferHookOptions,
        buildTransaction: async ({ rpc, signer, options }) =>
            createUpdateTransferHookTransaction(rpc, {
                mint: options.mint as Address,
                authority: signer,
                programId: options.programId as Address | null,
                feePayer: signer,
            }),
        buildSuccessResult: (_, options) => ({
            programId: options.programId,
        }),
    });

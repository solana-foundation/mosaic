import { Command } from 'commander';
import chalk from 'chalk';
import {
    createNoopSigner,
    isAddress,
    sendAndConfirmTransactionFactory,
    type Address,
    type Rpc,
    type SolanaRpcApi,
} from '@solana/kit';
import { createUpdateTransferHookTransaction, inspectToken, type TransferHookInfo } from '@solana/mosaic-sdk';
import { createRpcClient, createRpcSubscriptions } from '../../utils/rpc.js';
import { resolveSigner } from '../../utils/solana.js';
import { createSpinner, getGlobalOpts, sendOrOutputTransaction } from '../../utils/cli.js';
import { formatTransferHookSummaryLines } from '../../utils/inspect-format.js';

/** Throws a readable error unless `value` is a base58 address. */
export function parseAddress(value: string, name: string): Address {
    if (!isAddress(value)) {
        throw new Error(`Invalid ${name}: ${value} is not a valid Solana address`);
    }
    return value;
}

/** Reads the mint's TransferHook config, failing when the mint doesn't have the extension. */
export async function getTransferHook(rpc: Rpc<SolanaRpcApi>, mint: Address): Promise<TransferHookInfo> {
    const { transferHook } = await inspectToken(rpc, mint);
    if (!transferHook) {
        throw new Error(`Mint ${mint} has no TransferHook extension`);
    }
    return transferHook;
}

export function printTransferHook(transferHook: TransferHookInfo): void {
    for (const [label, value] of formatTransferHookSummaryLines({ transferHook })) {
        console.log(`   ${chalk.bold(`${label}:`)} ${value}`);
    }
}

/**
 * Shared action for `set` and `clear`: checks the mint's hook can be updated by the signer, then
 * sends (or, with --raw-tx, prints) an UpdateTransferHook transaction. `programId: null` clears
 * the hook back to inactive.
 */
export async function updateTransferHook(
    command: Command,
    mintArg: string,
    programIdArg: string | null,
): Promise<void> {
    const parentOpts = getGlobalOpts(command);
    const rawTx: string | undefined = parentOpts.rawTx;
    const clearing = programIdArg === null;
    const spinner = createSpinner('Checking transfer hook...', rawTx);

    try {
        const mint = parseAddress(mintArg, 'mint');
        const programId = clearing ? null : parseAddress(programIdArg, 'program id');

        const rpc = createRpcClient(parentOpts.rpcUrl);
        const rpcSubscriptions = createRpcSubscriptions(parentOpts.rpcUrl);
        const sendAndConfirmTransaction = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions });

        const current = await getTransferHook(rpc, mint);
        if (current.authority === null) {
            throw new Error('The transfer hook authority has been revoked, so the program id is fixed');
        }
        if (current.programId === programId) {
            spinner.warn(clearing ? 'Transfer hook is already inactive' : 'Transfer hook already uses this program');
            console.log(chalk.yellow('⚠️  No change needed.'));
            process.exit(0);
        }

        const { signer: authority, address: authorityAddress } = await resolveSigner(
            rawTx,
            parentOpts.keypair,
            parentOpts.authority,
        );
        // With --raw-tx the transaction is signed elsewhere, so only check the signer when signing here
        if (!rawTx && authorityAddress !== current.authority) {
            throw new Error(
                `The signer ${authorityAddress} is not the transfer hook authority (${current.authority}); pass its keypair with --keypair`,
            );
        }
        const feePayer = rawTx && parentOpts.feePayer ? createNoopSigner(parentOpts.feePayer as Address) : authority;

        spinner.text = clearing ? 'Clearing transfer hook...' : 'Setting transfer hook...';
        const transaction = await createUpdateTransferHookTransaction(rpc, {
            mint,
            authority,
            programId,
            feePayer,
        });

        const { raw, signature } = await sendOrOutputTransaction(
            transaction,
            rawTx,
            spinner,
            sendAndConfirmTransaction,
        );
        if (raw) return;

        spinner.succeed(clearing ? 'Transfer hook cleared' : 'Transfer hook set');
        console.log(chalk.cyan('📋 Details:'));
        console.log(`   ${chalk.bold('Mint Address:')} ${mint}`);
        printTransferHook({ programId, authority: authorityAddress });
        if (signature) {
            console.log(`   ${chalk.bold('Transaction:')} ${signature}`);
        }
        if (!clearing) {
            // Token-2022 doesn't check the program id; a wrong one makes every transfer of the mint fail
            console.log(
                chalk.yellow(
                    '\n⚠️  Every transfer of this mint now calls this program. Token-2022 does not check that it is a deployed transfer hook program.',
                ),
            );
        }
    } catch (error) {
        spinner.fail(clearing ? 'Failed to clear transfer hook' : 'Failed to set transfer hook');
        console.error(chalk.red('❌ Error:'), error instanceof Error ? error.message : 'Unknown error');
        process.exit(1);
    }
}

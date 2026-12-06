import { Command } from 'commander';
import { updateTransferHook } from './util.js';

interface SetOptions {
    mintAddress: string;
    programId: string;
}

export const setCommand = new Command('set')
    .description('Point the mint transfer hook at a program (signed by the transfer hook authority)')
    .requiredOption('-m, --mint-address <mint-address>', 'The mint address of the token')
    .requiredOption('-p, --program-id <program-id>', 'The transfer hook program id')
    .showHelpAfterError()
    .action(async (options: SetOptions, command: Command) => {
        await updateTransferHook(command, options.mintAddress, options.programId);
    });

import { Command } from 'commander';
import { updateTransferHook } from './util.js';

interface ClearOptions {
    mintAddress: string;
}

export const clearCommand = new Command('clear')
    .description('Detach the hook program, leaving the transfer hook inactive (signed by the transfer hook authority)')
    .requiredOption('-m, --mint-address <mint-address>', 'The mint address of the token')
    .showHelpAfterError()
    .action(async (options: ClearOptions, command: Command) => {
        await updateTransferHook(command, options.mintAddress, null);
    });

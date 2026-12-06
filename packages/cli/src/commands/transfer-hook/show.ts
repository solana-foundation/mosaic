import { Command } from 'commander';
import chalk from 'chalk';
import { createRpcClient } from '../../utils/rpc.js';
import { createSpinner, getGlobalOpts } from '../../utils/cli.js';
import { getTransferHook, parseAddress, printTransferHook } from './util.js';

export const showCommand = new Command('show')
    .description('Show the mint transfer hook program id (or inactive) and authority')
    .requiredOption('-m, --mint-address <mint-address>', 'The mint address of the token')
    .showHelpAfterError()
    .action(async (options: { mintAddress: string }, command: Command) => {
        const parentOpts = getGlobalOpts(command);
        const spinner = createSpinner('Fetching transfer hook...');

        try {
            const mint = parseAddress(options.mintAddress, 'mint');
            const transferHook = await getTransferHook(createRpcClient(parentOpts.rpcUrl), mint);

            spinner.stop();
            console.log(chalk.cyan('\n🪝 Transfer Hook'));
            console.log(`   ${chalk.bold('Mint Address:')} ${mint}`);
            printTransferHook(transferHook);
        } catch (error) {
            spinner.fail('Failed to read transfer hook');
            console.error(chalk.red('❌ Error:'), error instanceof Error ? error.message : 'Unknown error');
            process.exit(1);
        }
    });

import { Command } from 'commander';
import { setCommand } from './set.js';
import { clearCommand } from './clear.js';
import { showCommand } from './show.js';

export const transferHookCommand = new Command('transfer-hook')
    .description('Manage a mint transfer hook (set, clear, show)')
    .addCommand(setCommand)
    .addCommand(clearCommand)
    .addCommand(showCommand);

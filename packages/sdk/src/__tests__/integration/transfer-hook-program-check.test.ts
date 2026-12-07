import setupTestSuite from './setup.js';
import type { Client } from './setup.js';
import { generateKeyPairSigner, type Address, type TransactionSigner } from '@solana/kit';
import { TOKEN_2022_PROGRAM_ADDRESS, findExtraAccountMetaListPda } from '@solana-program/token-2022';
import { DEFAULT_TIMEOUT } from './helpers.js';
import { checkTransferHookProgram } from '../../management/index.js';

/**
 * On-chain coverage for `checkTransferHookProgram` (HOO-1963): reads real accounts from the
 * validator rather than mocked `getMultipleAccounts` responses.
 *
 * The `initialized` validation-account case needs a real transfer hook program loaded into the
 * validator; that fixture arrives with HOO-1959, so it is covered by the unit tests until then.
 */
describe('checkTransferHookProgram integration tests', () => {
    let client: Client;
    let payer: TransactionSigner<string>;
    let mint: Address;

    beforeAll(async () => {
        const testSuite = await setupTestSuite();
        client = testSuite.client;
        payer = testSuite.payer;
        // The check only derives the validation PDA from the mint; it never reads the mint.
        mint = (await generateKeyPairSigner()).address;
    });

    it(
        'reports an address with no account as missing',
        async () => {
            const programId = (await generateKeyPairSigner()).address;

            const check = await checkTransferHookProgram(client.rpc, { mint, programId });

            const [validationAddress] = await findExtraAccountMetaListPda({ mint }, { programAddress: programId });
            expect(check).toEqual({
                programId,
                program: 'missing',
                validationAccount: { address: validationAddress, status: 'missing' },
            });
        },
        DEFAULT_TIMEOUT,
    );

    it(
        'reports a funded wallet as not-executable',
        async () => {
            const check = await checkTransferHookProgram(client.rpc, { mint, programId: payer.address });

            expect(check.program).toBe('not-executable');
        },
        DEFAULT_TIMEOUT,
    );

    it(
        'reports a deployed program without a validation account for the mint',
        async () => {
            const check = await checkTransferHookProgram(client.rpc, { mint, programId: TOKEN_2022_PROGRAM_ADDRESS });

            expect(check.program).toBe('executable');
            expect(check.validationAccount.status).toBe('missing');
        },
        DEFAULT_TIMEOUT,
    );
});

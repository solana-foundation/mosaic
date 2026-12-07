import setupTestSuite from './setup.js';
import type { Client } from './setup.js';
import type { Address, KeyPairSigner, TransactionSigner } from '@solana/kit';
import { generateKeyPairSigner } from '@solana/kit';
import { AuthorityType } from '@solana-program/token-2022';
import { assertTxFailure, sendAndConfirmTransaction, DEFAULT_TIMEOUT, DEFAULT_COMMITMENT } from './helpers.js';
import { createCustomTokenInitTransaction } from '../../templates/index.js';
import { createUpdateTransferHookTransaction } from '../../management/index.js';
import { getRemoveAuthorityTransaction, getUpdateAuthorityTransaction } from '../../administration/index.js';
import { getTokenDashboardData, inspectToken } from '../../inspection/index.js';

/**
 * Sets, clears and re-authorises a mint's transfer hook on a validator and reads every change
 * back from the mint, so the SDK's TransferHook decode is checked against real Token-2022
 * state rather than only against the instructions it builds (HOO-1962, HOO-1684).
 *
 * The hook program id is never called here (no transfer is sent), so any address will do.
 * Token-2022 doesn't check that it is an executable program, which is why attaching a wrong
 * one bricks transfers of the mint (HOO-1963).
 */
describe('Transfer hook configuration integration tests', () => {
    let client: Client;
    let mintAuthority: TransactionSigner<string>;
    let payer: TransactionSigner<string>;
    let mint: KeyPairSigner<string>;
    let hookProgramId: Address;

    beforeAll(async () => {
        const testSuite = await setupTestSuite();
        client = testSuite.client;
        mintAuthority = testSuite.mintAuthority;
        payer = testSuite.payer;
    }, DEFAULT_TIMEOUT);

    beforeEach(async () => {
        mint = await generateKeyPairSigner();
        hookProgramId = (await generateKeyPairSigner()).address;
    });

    const createHookedMint = async (transferHookProgramId?: Address) => {
        const tx = await createCustomTokenInitTransaction(
            client.rpc,
            'Hook Token',
            'HOOK',
            6,
            'https://example.com/hook.json',
            mintAuthority,
            mint,
            payer,
            { enableTransferHook: true, transferHookProgramId },
        );
        await sendAndConfirmTransaction(client, tx, DEFAULT_COMMITMENT);
    };

    const setHookProgram = async (programId: Address | null, authority: TransactionSigner<string> = mintAuthority) =>
        createUpdateTransferHookTransaction(client.rpc, {
            mint: mint.address,
            authority,
            programId,
            feePayer: payer,
        });

    const readTransferHook = async () =>
        (await inspectToken(client.rpc, mint.address, DEFAULT_COMMITMENT)).transferHook;

    it(
        'a hook reserved at creation reads back inactive',
        async () => {
            await createHookedMint();

            expect(await readTransferHook()).toEqual({ programId: null, authority: mintAuthority.address });
            const dashboard = await getTokenDashboardData(client.rpc, mint.address, DEFAULT_COMMITMENT);
            expect(dashboard.extensions).toContain('TransferHook');
            expect(dashboard.transferHookProgramId).toBeUndefined();
            expect(dashboard.transferHookAuthority).toBe(mintAuthority.address);
        },
        DEFAULT_TIMEOUT,
    );

    it(
        'a hook program id set at creation reads back',
        async () => {
            await createHookedMint(hookProgramId);

            expect(await readTransferHook()).toEqual({ programId: hookProgramId, authority: mintAuthority.address });
        },
        DEFAULT_TIMEOUT,
    );

    it(
        'setting and then clearing the program id reads back each change',
        async () => {
            await createHookedMint();

            await sendAndConfirmTransaction(client, await setHookProgram(hookProgramId), DEFAULT_COMMITMENT);
            expect(await readTransferHook()).toEqual({ programId: hookProgramId, authority: mintAuthority.address });
            const dashboard = await getTokenDashboardData(client.rpc, mint.address, DEFAULT_COMMITMENT);
            expect(dashboard.transferHookProgramId).toBe(hookProgramId);

            await sendAndConfirmTransaction(client, await setHookProgram(null), DEFAULT_COMMITMENT);
            expect(await readTransferHook()).toEqual({ programId: null, authority: mintAuthority.address });
        },
        DEFAULT_TIMEOUT,
    );

    it(
        'a moved hook authority reads back, and only the new authority can change the program id',
        async () => {
            await createHookedMint();
            const newAuthority = await generateKeyPairSigner();

            const moveTx = await getUpdateAuthorityTransaction({
                rpc: client.rpc,
                payer,
                mint: mint.address,
                role: AuthorityType.TransferHookProgramId,
                currentAuthority: mintAuthority,
                newAuthority: newAuthority.address,
            });
            await sendAndConfirmTransaction(client, moveTx, DEFAULT_COMMITMENT);
            expect(await readTransferHook()).toEqual({ programId: null, authority: newAuthority.address });

            await assertTxFailure(client, await setHookProgram(hookProgramId, mintAuthority));
            await sendAndConfirmTransaction(
                client,
                await setHookProgram(hookProgramId, newAuthority),
                DEFAULT_COMMITMENT,
            );
            expect(await readTransferHook()).toEqual({ programId: hookProgramId, authority: newAuthority.address });
        },
        DEFAULT_TIMEOUT,
    );

    it(
        'a revoked hook authority reads back as null and fixes the program id',
        async () => {
            await createHookedMint(hookProgramId);

            const revokeTx = await getRemoveAuthorityTransaction({
                rpc: client.rpc,
                payer,
                mint: mint.address,
                role: AuthorityType.TransferHookProgramId,
                currentAuthority: mintAuthority,
            });
            await sendAndConfirmTransaction(client, revokeTx, DEFAULT_COMMITMENT);
            expect(await readTransferHook()).toEqual({ programId: hookProgramId, authority: null });
            const dashboard = await getTokenDashboardData(client.rpc, mint.address, DEFAULT_COMMITMENT);
            expect(dashboard.transferHookAuthority).toBeUndefined();

            await assertTxFailure(client, await setHookProgram(null, mintAuthority));
            expect(await readTransferHook()).toEqual({ programId: hookProgramId, authority: null });
        },
        DEFAULT_TIMEOUT,
    );
});

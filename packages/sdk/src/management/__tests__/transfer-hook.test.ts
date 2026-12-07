import type { Address, Rpc, SolanaRpcApi, Instruction, GetMultipleAccountsApi } from '@solana/kit';
import { none } from '@solana/kit';
import { createMockSigner, createMockRpc } from '../../__tests__/test-utils.js';
import {
    TOKEN_2022_PROGRAM_ADDRESS,
    findExtraAccountMetaListPda,
    getUpdateTransferHookInstruction,
} from '@solana-program/token-2022';
import { checkTransferHookProgram, createUpdateTransferHookTransaction } from '../transfer-hook.js';

const matchesIx = (a: Instruction, b: Instruction) =>
    a.programAddress === b.programAddress && Buffer.compare(Buffer.from(a.data ?? []), Buffer.from(b.data ?? [])) === 0;

describe('createUpdateTransferHookTransaction', () => {
    let rpc: Rpc<SolanaRpcApi>;
    const feePayer = createMockSigner();
    const authority = createMockSigner();
    const mint = createMockSigner().address;

    beforeEach(() => {
        jest.clearAllMocks();
        rpc = createMockRpc();
    });

    test('sets a new hook program id', async () => {
        const programId = createMockSigner().address;
        const tx = await createUpdateTransferHookTransaction(rpc, { mint, authority, programId, feePayer });

        const expected = getUpdateTransferHookInstruction(
            { mint, authority: authority.address, programId },
            { programAddress: TOKEN_2022_PROGRAM_ADDRESS },
        );
        expect(tx.instructions.some(i => matchesIx(i, expected))).toBe(true);
    });

    test('clears the hook program id when programId is null', async () => {
        const tx = await createUpdateTransferHookTransaction(rpc, { mint, authority, programId: null, feePayer });

        const expected = getUpdateTransferHookInstruction(
            { mint, authority: authority.address, programId: none() },
            { programAddress: TOKEN_2022_PROGRAM_ADDRESS },
        );
        expect(tx.instructions.some(i => matchesIx(i, expected))).toBe(true);
    });
});

describe('checkTransferHookProgram', () => {
    type MockAccount = { executable: boolean; owner: Address } | null;
    // createMockSigner() returns one fixed address, so these need distinct literals.
    const mint = 'HA3KcFsXNjRJsRZq1P1Y8qPAeSZnZsFyauCDEsSSGqTj' as Address;
    const programId = 'sAPDrViGV3C6PaT4xD7uRDDvB4xCURfZzDkGEd8Yv4v' as Address;
    const otherProgram = TOKEN_2022_PROGRAM_ADDRESS;

    /** Mocks getMultipleAccounts, answering from `accounts` (absent = no account). */
    const mockRpc = (accounts: Record<string, MockAccount>) => {
        const getMultipleAccounts = jest.fn((addresses: Address[], _config?: unknown) => ({
            send: () =>
                Promise.resolve({
                    value: addresses.map(address => {
                        const account = accounts[address];
                        return account ? { ...account, data: ['', 'base64'], lamports: 1n, space: 0n } : null;
                    }),
                }),
        }));
        return { rpc: { getMultipleAccounts } as unknown as Rpc<GetMultipleAccountsApi>, getMultipleAccounts };
    };

    let validationAddress: Address;
    beforeAll(async () => {
        [validationAddress] = await findExtraAccountMetaListPda({ mint }, { programAddress: programId });
    });

    test('reports a missing program and validation account, in one call without account data', async () => {
        const { rpc, getMultipleAccounts } = mockRpc({});

        const check = await checkTransferHookProgram(rpc, { mint, programId });

        expect(check).toEqual({
            programId,
            program: 'missing',
            validationAccount: { address: validationAddress, status: 'missing' },
        });
        expect(getMultipleAccounts).toHaveBeenCalledTimes(1);
        expect(getMultipleAccounts).toHaveBeenCalledWith(
            [programId, validationAddress],
            expect.objectContaining({ dataSlice: { offset: 0, length: 0 } }),
        );
    });

    test('reports an existing account that is not a program as not-executable', async () => {
        const { rpc } = mockRpc({ [programId]: { executable: false, owner: otherProgram } });

        const check = await checkTransferHookProgram(rpc, { mint, programId });

        expect(check.program).toBe('not-executable');
    });

    test('reports an executable program without a validation account for this mint', async () => {
        const { rpc } = mockRpc({ [programId]: { executable: true, owner: otherProgram } });

        const check = await checkTransferHookProgram(rpc, { mint, programId });

        expect(check.program).toBe('executable');
        expect(check.validationAccount.status).toBe('missing');
    });

    test('reports a validation account the hook program does not own as wrong-owner', async () => {
        const { rpc } = mockRpc({
            [programId]: { executable: true, owner: otherProgram },
            [validationAddress]: { executable: false, owner: otherProgram },
        });

        const check = await checkTransferHookProgram(rpc, { mint, programId });

        expect(check.validationAccount.status).toBe('wrong-owner');
    });

    test('reports a validation account owned by the hook program as initialized', async () => {
        const { rpc } = mockRpc({
            [programId]: { executable: true, owner: otherProgram },
            [validationAddress]: { executable: false, owner: programId },
        });

        const check = await checkTransferHookProgram(rpc, { mint, programId });

        expect(check).toEqual({
            programId,
            program: 'executable',
            validationAccount: { address: validationAddress, status: 'initialized' },
        });
    });
});

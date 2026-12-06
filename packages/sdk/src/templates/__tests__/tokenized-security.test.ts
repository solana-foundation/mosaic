import type { Rpc, SolanaRpcApi, Instruction } from '@solana/kit';
import { isNone, isSome } from '@solana/kit';
import { createMockSigner, createMockRpc } from '../../__tests__/test-utils.js';
import {
    TOKEN_2022_PROGRAM_ADDRESS,
    Token2022Instruction,
    identifyToken2022Instruction,
    getInitializeTransferHookInstructionDataDecoder,
} from '@solana-program/token-2022';
import { createTokenizedSecurityInitTransaction } from '../tokenized-security.js';

const findIx = (instructions: readonly Instruction[], kind: Token2022Instruction) =>
    instructions.find(
        i =>
            i.programAddress === TOKEN_2022_PROGRAM_ADDRESS &&
            identifyToken2022Instruction(i.data ?? new Uint8Array()) === kind,
    );

describe('createTokenizedSecurityInitTransaction - Transfer Hook', () => {
    let rpc: Rpc<SolanaRpcApi>;
    const feePayer = createMockSigner();
    const mint = createMockSigner();
    const mintAuthority = createMockSigner();

    const build = (options?: Parameters<typeof createTokenizedSecurityInitTransaction>[9]) =>
        createTokenizedSecurityInitTransaction(
            rpc,
            'Security',
            'SEC',
            6,
            'uri',
            mintAuthority,
            mint,
            feePayer,
            undefined,
            options,
        );

    beforeEach(() => {
        jest.clearAllMocks();
        rpc = createMockRpc();
    });

    test('adds no transfer hook by default', async () => {
        const tx = await build();
        expect(findIx(tx.instructions, Token2022Instruction.InitializeTransferHook)).toBeUndefined();
    });

    test('ignores hook settings unless enableTransferHook is set, leaving the mint unchanged', async () => {
        const plain = await build();
        const withStrayHookOptions = await build({
            transferHookAuthority: createMockSigner().address,
            transferHookProgramId: createMockSigner().address,
        });
        expect(withStrayHookOptions.instructions).toEqual(plain.instructions);
    });

    test('initializes the transfer hook inactive (no program id) when transferHookProgramId is omitted', async () => {
        // A bare Address authority that is not a signer: initializing inactive must not need its signature.
        const hookAuthority = createMockSigner().address;
        const tx = await build({ enableTransferHook: true, transferHookAuthority: hookAuthority });

        const initIx = findIx(tx.instructions, Token2022Instruction.InitializeTransferHook);
        expect(initIx).toBeDefined();
        const data = getInitializeTransferHookInstructionDataDecoder().decode(initIx!.data!);
        expect(isSome(data.authority) && data.authority.value).toBe(hookAuthority);
        expect(isNone(data.programId)).toBe(true);
        expect(findIx(tx.instructions, Token2022Instruction.UpdateTransferHook)).toBeUndefined();
    });

    test('initializes the transfer hook with the given program id, authority defaulting to the mint authority', async () => {
        const hookProgramId = createMockSigner().address;
        const tx = await build({ enableTransferHook: true, transferHookProgramId: hookProgramId });

        const initIx = findIx(tx.instructions, Token2022Instruction.InitializeTransferHook);
        expect(initIx).toBeDefined();
        const data = getInitializeTransferHookInstructionDataDecoder().decode(initIx!.data!);
        expect(isSome(data.authority) && data.authority.value).toBe(mintAuthority.address);
        expect(isSome(data.programId) && data.programId.value).toBe(hookProgramId);
        expect(findIx(tx.instructions, Token2022Instruction.UpdateTransferHook)).toBeUndefined();
    });
});

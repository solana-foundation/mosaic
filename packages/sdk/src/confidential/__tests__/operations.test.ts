import type {
    Address,
    Rpc,
    SimulateTransactionApi,
    TransactionMessage,
    TransactionMessageWithFeePayer,
} from '@solana/kit';
import {
    appendTransactionMessageInstruction,
    blockhash,
    createTransactionMessage,
    flattenTransactionPlan,
    generateKeyPairSigner,
    getAddressEncoder,
    getLinearMessagePackerInstructionPlan,
    getTransactionMessageComputeUnitLimit,
    getTransactionMessageSize,
    getTransactionMessageSizeLimit,
    parallelInstructionPlan,
    pipe,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { createMockRpc, createMockSigner, seedMintDetails, MOCK_EPOCH } from '../../__tests__/test-utils.js';
import type { ConfidentialKeys } from '../keys.js';

// --- Mocks --------------------------------------------------------------------
// Keep the real instruction encoders (pure codecs) but stub the upstream
// instruction-plan helpers and the RPC fetch/decode helpers so the wrappers can
// be asserted without WASM proofs or a live cluster.
const mockConfigurePlan = { kind: 'configurePlan' } as const;
const mockWithdrawPlan = { kind: 'withdrawPlan' } as const;
const mockTransferPlan = { kind: 'transferPlan' } as const;
const mockApplyIx = { tag: 'applyIx' } as const;
// Shaped like a real (divisible) instruction plan, so wrapping it is observable.
const mockEmptyPlan = { kind: 'sequential', divisible: true, planType: 'instructionPlan', plans: [] } as const;
// Record-backed variants stage the batched range proof in an SPL Record account
// rather than inline; distinct identities so dispatch can be asserted.
const mockWithdrawWithRecordPlan = { kind: 'withdrawWithRecordPlan' } as const;
const mockTransferWithRecordPlan = { kind: 'transferWithRecordPlan' } as const;
// The fee-aware transfer has no separate `…WithRecord` twin upstream — it takes
// the record fields inline — so one identity covers both dispatch paths.
const mockTransferWithFeePlan = { kind: 'transferWithFeePlan' } as const;

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' as Address;
const SOURCE_TOKEN = 'sAPDrViGV3C6PaT4xD7uRDDvB4xCURfZzDkGEd8Yv4v' as Address;
const DEST_TOKEN = 'HA3KcFsXNjRJsRZq1P1Y8qPAeSZnZsFyauCDEsSSGqTj' as Address;
const AUTHORITY = 'FA4EafWTpd3WEpB5hzsMjPwWnFBzjN25nKHsStgxBpiT' as Address;
const AUDITOR = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' as Address;
const OTHER_MINT = '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo' as Address;
const DEST_OWNER = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM' as Address;

// Matches `fakeKeys.elgamal.pubkey()` below, so builders' new
// `assertConfidentialKeysMatchAccount` check passes for the source account.
const SOURCE_ELGAMAL_PUBKEY = 'DsT1111111111111111111111111111111111111111' as Address;
const mockSourceToken = {
    data: {
        kind: 'sourceTokenData',
        mint: MINT,
        owner: AUTHORITY,
        extensions: {
            __option: 'Some',
            value: [{ __kind: 'ConfidentialTransferAccount', elgamalPubkey: SOURCE_ELGAMAL_PUBKEY }],
        },
    },
};
const mockDestToken = {
    data: {
        kind: 'destTokenData',
        mint: MINT,
        owner: DEST_OWNER,
        // Destination must carry the ConfidentialTransferAccount extension or the
        // transfer builder fails fast.
        extensions: { __option: 'Some', value: [{ __kind: 'ConfidentialTransferAccount' }] },
    },
};
const mockTokenByAddr: Record<string, unknown> = {};
let mockMintExtensions: { __option: 'None' } | { __option: 'Some'; value: unknown[] } = { __option: 'None' };

jest.mock('@solana-program/token-2022', () => ({
    ...jest.requireActual('@solana-program/token-2022'),
    fetchToken: jest.fn(async (_rpc: unknown, addr: string) => mockTokenByAddr[addr]),
    fetchMint: jest.fn(async () => ({ data: { decimals: 6, extensions: mockMintExtensions } })),
}));

// The InstructionPlan/derive helpers live on the `/confidential` subpath (moved
// off the root barrel in token-2022 0.11+); stub them there.
jest.mock('@solana-program/token-2022/confidential', () => ({
    getCreateConfidentialTransferAccountInstructionPlan: jest.fn(async () => mockConfigurePlan),
    getConfidentialWithdrawInstructionPlan: jest.fn(async () => mockWithdrawPlan),
    getConfidentialTransferInstructionPlan: jest.fn(async () => mockTransferPlan),
    getApplyConfidentialPendingBalanceInstructionFromToken: jest.fn(() => mockApplyIx),
    getEmptyConfidentialTransferAccountInstructionPlan: jest.fn(async () => mockEmptyPlan),
    getConfidentialWithdrawWithRecordInstructionPlan: jest.fn(async () => mockWithdrawWithRecordPlan),
    getConfidentialTransferWithRecordInstructionPlan: jest.fn(async () => mockTransferWithRecordPlan),
    getConfidentialTransferWithFeeInstructionPlan: jest.fn(async () => mockTransferWithFeePlan),
}));

import {
    fetchMint,
    getConfidentialDepositInstructionDataDecoder,
    TOKEN_2022_PROGRAM_ADDRESS,
} from '@solana-program/token-2022';
import {
    getApplyConfidentialPendingBalanceInstructionFromToken,
    getConfidentialTransferInstructionPlan,
    getConfidentialWithdrawInstructionPlan,
    getConfidentialTransferWithRecordInstructionPlan,
    getConfidentialTransferWithFeeInstructionPlan,
    getConfidentialWithdrawWithRecordInstructionPlan,
    getCreateConfidentialTransferAccountInstructionPlan,
    getEmptyConfidentialTransferAccountInstructionPlan,
} from '@solana-program/token-2022/confidential';
import {
    createApplyConfidentialPendingBalanceInstructionPlan,
    createApproveConfidentialAccountInstructionPlan,
    createConfidentialDepositInstructionPlan,
    createConfidentialTransferInstructionPlan,
    FEE_SCHEDULE_CHANGE_GUARD_SLOTS,
    createConfidentialWithdrawInstructionPlan,
    createConfigureConfidentialAccountInstructionPlan,
    createEmptyConfidentialAccountInstructionPlan,
    createEnableConfidentialCreditsInstructionPlan,
    createDisableConfidentialCreditsInstructionPlan,
    createEnableNonConfidentialCreditsInstructionPlan,
    createDisableNonConfidentialCreditsInstructionPlan,
    createConfidentialTransactionPlanner,
    estimateAndSetConfidentialResourceLimits,
    planConfidentialInstructions,
} from '../index.js';

// A structural stand-in for ConfidentialKeys (the helpers are mocked, so the
// real WASM objects are never used — apply just needs `elgamal.secret()`).
// `secret()` returns a single memoized object so tests can assert its WASM
// `free()` was called (cleared each test via `jest.clearAllMocks()`).
const fakeElgamalSecret = { free: jest.fn() };
const fakeElgamalPubkeyBytes = new Uint8Array(getAddressEncoder().encode(SOURCE_ELGAMAL_PUBKEY));
const fakeKeys = {
    elgamal: {
        secret: () => fakeElgamalSecret,
        pubkey: () => ({ toBytes: () => fakeElgamalPubkeyBytes, free: jest.fn() }),
    },
    aes: { tag: 'aes' },
} as unknown as ConfidentialKeys;

describe('confidential operation builders', () => {
    let rpc: ReturnType<typeof createMockRpc>;
    const payer = createMockSigner('Payer1111111111111111111111111111111111111');

    beforeEach(() => {
        jest.clearAllMocks();
        // Default to a valid confidential-transfer mint with no auditor; tests
        // that exercise the auditor path override this.
        mockMintExtensions = {
            __option: 'Some',
            value: [{ __kind: 'ConfidentialTransferMint', auditorElgamalPubkey: { __option: 'None' } }],
        };
        mockTokenByAddr[SOURCE_TOKEN] = mockSourceToken;
        mockTokenByAddr[DEST_TOKEN] = mockDestToken;
        rpc = createMockRpc();
        seedMintDetails(rpc, { address: MINT, decimals: 6 });
    });

    describe('credits', () => {
        it('returns a single-instruction plan targeting the token account + authority', () => {
            const plan: any = createEnableConfidentialCreditsInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
            });
            expect(plan.kind).toBe('single');
            expect(plan.instruction.programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS);
            const accounts = plan.instruction.accounts.map((a: any) => a.address);
            expect(accounts).toContain(SOURCE_TOKEN);
            expect(accounts).toContain(AUTHORITY);
        });

        it('disable-non-confidential-credits also yields a single plan', () => {
            const plan: any = createDisableNonConfidentialCreditsInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
            });
            expect(plan.kind).toBe('single');
        });

        it('disable-confidential-credits targets the token account + authority', () => {
            const plan: any = createDisableConfidentialCreditsInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
            });
            expect(plan.kind).toBe('single');
            expect(plan.instruction.programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS);
            const accounts = plan.instruction.accounts.map((a: any) => a.address);
            expect(accounts).toContain(SOURCE_TOKEN);
            expect(accounts).toContain(AUTHORITY);
        });

        it('enable-non-confidential-credits targets the token account + authority', () => {
            const plan: any = createEnableNonConfidentialCreditsInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
            });
            expect(plan.kind).toBe('single');
            expect(plan.instruction.programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS);
            const accounts = plan.instruction.accounts.map((a: any) => a.address);
            expect(accounts).toContain(SOURCE_TOKEN);
            expect(accounts).toContain(AUTHORITY);
        });

        it('each of the four toggles encodes a distinct discriminator', () => {
            const args = { tokenAccount: SOURCE_TOKEN, authority: AUTHORITY };
            const discriminators = [
                createEnableConfidentialCreditsInstructionPlan(args),
                createDisableConfidentialCreditsInstructionPlan(args),
                createEnableNonConfidentialCreditsInstructionPlan(args),
                createDisableNonConfidentialCreditsInstructionPlan(args),
            ].map((p: any) => Array.from(p.instruction.data as Uint8Array).join(','));
            expect(new Set(discriminators).size).toBe(4);
        });
    });

    describe('deposit', () => {
        it('converts a decimal amount to raw using the mint decimals', async () => {
            const plan: any = await createConfidentialDepositInstructionPlan({
                rpc,
                mint: MINT,
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
                amount: '1.5',
            });
            expect(plan.kind).toBe('single');
            const data = getConfidentialDepositInstructionDataDecoder().decode(plan.instruction.data);
            expect(data.amount).toBe(1_500_000n); // 1.5 * 10^6
            expect(data.decimals).toBe(6);
        });

        it('treats a bigint amount as already-raw', async () => {
            const plan: any = await createConfidentialDepositInstructionPlan({
                rpc,
                mint: MINT,
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
                amount: 42n,
            });
            const data = getConfidentialDepositInstructionDataDecoder().decode(plan.instruction.data);
            expect(data.amount).toBe(42n);
        });

        it('rejects a token account of a different mint', async () => {
            mockTokenByAddr[SOURCE_TOKEN] = { data: { ...mockSourceToken.data, mint: OTHER_MINT } };
            await expect(
                createConfidentialDepositInstructionPlan({
                    rpc,
                    mint: MINT,
                    tokenAccount: SOURCE_TOKEN,
                    authority: AUTHORITY,
                    amount: '1',
                }),
            ).rejects.toThrow(
                `The token account ${SOURCE_TOKEN} holds mint ${OTHER_MINT}, not the requested mint ${MINT}.`,
            );
        });

        it('rejects an authority that does not own the token account', async () => {
            await expect(
                createConfidentialDepositInstructionPlan({
                    rpc,
                    mint: MINT,
                    tokenAccount: SOURCE_TOKEN,
                    authority: DEST_OWNER,
                    amount: '1',
                }),
            ).rejects.toThrow(
                `The token account ${SOURCE_TOKEN} is owned by ${AUTHORITY}, not the authority ${DEST_OWNER}.`,
            );
        });

        it('accepts the owner given as a signer', async () => {
            const plan: any = await createConfidentialDepositInstructionPlan({
                rpc,
                mint: MINT,
                tokenAccount: SOURCE_TOKEN,
                authority: createMockSigner(AUTHORITY),
                amount: 1n,
            });
            expect(plan.kind).toBe('single');
        });
    });

    describe('configure-account', () => {
        it('forwards the ElGamal/AES keys to the upstream helper and returns its plan', async () => {
            const plan = await createConfigureConfidentialAccountInstructionPlan({
                rpc: rpc as never,
                payer,
                owner: AUTHORITY,
                mint: MINT,
                keys: fakeKeys,
            });
            expect(plan).toBe(mockConfigurePlan);
            expect(getCreateConfidentialTransferAccountInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({
                    mint: MINT,
                    owner: AUTHORITY,
                    payer,
                    elgamalKeypair: fakeKeys.elgamal,
                    aesKey: fakeKeys.aes,
                }),
            );
        });

        it('does not reallocate for ConfidentialTransferFeeAmount on a mint without TransferFeeConfig', async () => {
            await createConfigureConfidentialAccountInstructionPlan({
                rpc: rpc as never,
                payer,
                owner: AUTHORITY,
                mint: MINT,
                keys: fakeKeys,
            });
            expect(getCreateConfidentialTransferAccountInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ includeConfidentialTransferFeeAmount: false }),
            );
        });

        it('reallocates for ConfidentialTransferFeeAmount on a TransferFeeConfig mint', async () => {
            // ConfigureAccount initializes that extension for any TransferFeeConfig
            // mint, so the account needs room for it or configure fails on-chain.
            mockMintExtensions = {
                __option: 'Some',
                value: [
                    { __kind: 'ConfidentialTransferMint', auditorElgamalPubkey: { __option: 'None' } },
                    { __kind: 'TransferFeeConfig' },
                    { __kind: 'ConfidentialTransferFee' },
                ],
            };
            await createConfigureConfidentialAccountInstructionPlan({
                rpc: rpc as never,
                payer,
                owner: AUTHORITY,
                mint: MINT,
                keys: fakeKeys,
            });
            expect(getCreateConfidentialTransferAccountInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ includeConfidentialTransferFeeAmount: true }),
            );
        });

        it('skips the mint read when includeConfidentialTransferFeeAmount is supplied', async () => {
            await createConfigureConfidentialAccountInstructionPlan({
                rpc: rpc as never,
                payer,
                owner: AUTHORITY,
                mint: MINT,
                keys: fakeKeys,
                includeConfidentialTransferFeeAmount: true,
            });
            expect(fetchMint).not.toHaveBeenCalled();
            expect(getCreateConfidentialTransferAccountInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ includeConfidentialTransferFeeAmount: true }),
            );
        });

        it('approve returns a single plan signed by the authority', () => {
            const plan: any = createApproveConfidentialAccountInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                mint: MINT,
                authority: payer,
            });
            expect(plan.kind).toBe('single');
            expect(plan.instruction.programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS);
        });
    });

    describe('apply-pending-balance', () => {
        it('decodes the token account and passes the ElGamal secret + AES key', async () => {
            const plan: any = await createApplyConfidentialPendingBalanceInstructionPlan({
                rpc: rpc as never,
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
                keys: fakeKeys,
            });
            expect(plan.kind).toBe('single');
            expect(plan.instruction).toBe(mockApplyIx);
            expect(getApplyConfidentialPendingBalanceInstructionFromToken).toHaveBeenCalledWith(
                expect.objectContaining({
                    token: SOURCE_TOKEN,
                    tokenAccount: mockSourceToken.data,
                    aesKey: fakeKeys.aes,
                }),
            );
            // The `finally` block frees the ElGamal secret's WASM memory.
            expect(fakeElgamalSecret.free).toHaveBeenCalled();
        });
    });

    describe('withdraw', () => {
        it('passes the decoded token account, decimals, and the raw amount', async () => {
            const plan = await createConfidentialWithdrawInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
                amount: '2',
                keys: fakeKeys,
            });
            expect(plan).toBe(mockWithdrawPlan);
            expect(getConfidentialWithdrawInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({
                    amount: 2_000_000n,
                    decimals: 6,
                    tokenAccount: mockSourceToken.data,
                }),
            );
        });

        // The upstream plan pays rent for proof accounts before the withdraw
        // instruction runs, so an account the program would reject must be caught
        // before the plan is built, not after its first transactions land.
        const withdrawArgs = {
            mint: MINT,
            tokenAccount: SOURCE_TOKEN,
            authority: AUTHORITY,
            amount: '2',
        };

        it('rejects a token account of a different mint before planning', async () => {
            mockTokenByAddr[SOURCE_TOKEN] = { data: { ...mockSourceToken.data, mint: OTHER_MINT } };
            await expect(
                createConfidentialWithdrawInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...withdrawArgs,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(
                `The token account ${SOURCE_TOKEN} holds mint ${OTHER_MINT}, not the requested mint ${MINT}.`,
            );
            expect(getConfidentialWithdrawInstructionPlan).not.toHaveBeenCalled();
            expect(getConfidentialWithdrawWithRecordInstructionPlan).not.toHaveBeenCalled();
        });

        it('rejects an authority that does not own the token account before planning', async () => {
            await expect(
                createConfidentialWithdrawInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...withdrawArgs,
                    authority: DEST_OWNER,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(
                `The token account ${SOURCE_TOKEN} is owned by ${AUTHORITY}, not the authority ${DEST_OWNER}.`,
            );
            expect(getConfidentialWithdrawInstructionPlan).not.toHaveBeenCalled();
        });

        it('accepts the owner given as a signer', async () => {
            const plan = await createConfidentialWithdrawInstructionPlan({
                rpc: rpc as never,
                payer,
                ...withdrawArgs,
                authority: createMockSigner(AUTHORITY),
                keys: fakeKeys,
            });
            expect(plan).toBe(mockWithdrawPlan);
        });
    });

    // Token-2022's process_deposit and process_withdraw both reject a mint
    // carrying ConfidentialMintBurn with IllegalMintBurnConversion: such a mint's
    // supply exists only as an encrypted value, so there is no plaintext side to
    // convert to or from. Both builders must fail fast instead of emitting a
    // transaction the chain is guaranteed to reject.
    describe('plaintext conversions on a ConfidentialMintBurn mint', () => {
        beforeEach(() => {
            seedMintDetails(rpc, {
                address: MINT,
                decimals: 6,
                extensions: [{ extension: 'confidentialTransferMint' }, { extension: 'confidentialMintBurn' }],
            });
        });

        it('deposit fails fast and builds no instruction', async () => {
            await expect(
                createConfidentialDepositInstructionPlan({
                    rpc,
                    mint: MINT,
                    tokenAccount: SOURCE_TOKEN,
                    authority: AUTHORITY,
                    amount: '1',
                }),
            ).rejects.toThrow(/ConfidentialMintBurn extension enabled; confidential deposit is not supported/);
        });

        it('withdraw fails fast without calling the upstream helper', async () => {
            await expect(
                createConfidentialWithdrawInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    mint: MINT,
                    tokenAccount: SOURCE_TOKEN,
                    authority: AUTHORITY,
                    amount: '1',
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(/ConfidentialMintBurn extension enabled; confidential withdrawal is not supported/);
            expect(getConfidentialWithdrawInstructionPlan).not.toHaveBeenCalled();
        });

        it('points the caller at the confidential mint/burn path', async () => {
            await expect(
                createConfidentialDepositInstructionPlan({
                    rpc,
                    mint: MINT,
                    tokenAccount: SOURCE_TOKEN,
                    authority: AUTHORITY,
                    amount: '1',
                }),
            ).rejects.toThrow(/createConfidentialMintInstructionPlan \/ createConfidentialBurnInstructionPlan/);
        });

        // The account checks run before the mint-burn guard, so a wrong account
        // or authority is reported as such even on a ConfidentialMintBurn mint.
        it('reports a wrong-mint account before the mint-burn guard', async () => {
            mockTokenByAddr[SOURCE_TOKEN] = { data: { ...mockSourceToken.data, mint: OTHER_MINT } };
            const common = { mint: MINT, tokenAccount: SOURCE_TOKEN, authority: AUTHORITY, amount: '1' };
            await expect(createConfidentialDepositInstructionPlan({ rpc, ...common })).rejects.toThrow(
                /holds mint .* not the requested mint/,
            );
            await expect(
                createConfidentialWithdrawInstructionPlan({ rpc: rpc as never, payer, ...common, keys: fakeKeys }),
            ).rejects.toThrow(/holds mint .* not the requested mint/);
        });

        it('reports a non-owner authority before the mint-burn guard', async () => {
            const common = { mint: MINT, tokenAccount: SOURCE_TOKEN, authority: DEST_OWNER, amount: '1' };
            await expect(createConfidentialDepositInstructionPlan({ rpc, ...common })).rejects.toThrow(
                /is owned by .* not the authority/,
            );
            await expect(
                createConfidentialWithdrawInstructionPlan({ rpc: rpc as never, payer, ...common, keys: fakeKeys }),
            ).rejects.toThrow(/is owned by .* not the authority/);
            expect(getConfidentialWithdrawInstructionPlan).not.toHaveBeenCalled();
        });

        it('still allows a confidential transfer (not a plaintext conversion)', async () => {
            const plan = await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                sourceToken: SOURCE_TOKEN,
                destinationToken: DEST_TOKEN,
                authority: AUTHORITY,
                amount: '1',
                keys: fakeKeys,
            });
            expect(plan).toBe(mockTransferPlan);
        });
    });

    describe('transfer', () => {
        it('passes source/destination accounts, raw amount, and the resolved auditor', async () => {
            const plan = await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                sourceToken: SOURCE_TOKEN,
                destinationToken: DEST_TOKEN,
                authority: AUTHORITY,
                amount: '3',
                keys: fakeKeys,
            });
            expect(plan).toBe(mockTransferPlan);
            expect(getConfidentialTransferInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({
                    amount: 3_000_000n,
                    mintAccount: { decimals: 6, extensions: mockMintExtensions },
                    sourceTokenAccount: mockSourceToken.data,
                    destinationTokenAccount: mockDestToken.data,
                    auditorElgamalPubkey: undefined,
                }),
            );
        });

        it('forwards the decoded mint so the helper resolves the auditor', async () => {
            // Auditor resolution lives in the upstream helper (token-2022 #1269);
            // mosaic just forwards the decoded mint as `mintAccount` and leaves
            // `auditorElgamalPubkey` undefined so the helper reads it from there.
            mockMintExtensions = {
                __option: 'Some',
                value: [
                    { __kind: 'ConfidentialTransferMint', auditorElgamalPubkey: { __option: 'Some', value: AUDITOR } },
                ],
            };
            await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                sourceToken: SOURCE_TOKEN,
                destinationToken: DEST_TOKEN,
                authority: AUTHORITY,
                amount: '3',
                keys: fakeKeys,
            });
            expect(getConfidentialTransferInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({
                    mintAccount: { decimals: 6, extensions: mockMintExtensions },
                    auditorElgamalPubkey: undefined,
                }),
            );
        });

        it('honors an explicit auditor override', async () => {
            await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                sourceToken: SOURCE_TOKEN,
                destinationToken: DEST_TOKEN,
                authority: AUTHORITY,
                amount: '3',
                keys: fakeKeys,
                auditorElgamalPubkey: AUDITOR,
            });
            expect(getConfidentialTransferInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ auditorElgamalPubkey: AUDITOR }),
            );
        });

        it('fails fast when the destination is not configured for confidential transfers', async () => {
            // A plain ATA with no ConfidentialTransferAccount extension.
            mockTokenByAddr[DEST_TOKEN] = { data: { kind: 'plainAta', extensions: { __option: 'None' } } };
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    mint: MINT,
                    sourceToken: SOURCE_TOKEN,
                    destinationToken: DEST_TOKEN,
                    authority: AUTHORITY,
                    amount: '3',
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(/not configured for confidential transfers/);
            expect(getConfidentialTransferInstructionPlan).not.toHaveBeenCalled();
        });

        // As with withdraw, the plan's first transactions pay proof-account rent
        // that a later on-chain rejection would strand, so these fail at planning.
        const transferArgs = {
            mint: MINT,
            sourceToken: SOURCE_TOKEN,
            destinationToken: DEST_TOKEN,
            authority: AUTHORITY,
            amount: '3',
        };

        it('rejects a source account of a different mint before planning', async () => {
            mockTokenByAddr[SOURCE_TOKEN] = { data: { ...mockSourceToken.data, mint: OTHER_MINT } };
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...transferArgs,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(
                `The source token account ${SOURCE_TOKEN} holds mint ${OTHER_MINT}, not the requested mint ${MINT}.`,
            );
            expect(getConfidentialTransferInstructionPlan).not.toHaveBeenCalled();
        });

        it('rejects a destination account of a different mint before planning', async () => {
            mockTokenByAddr[DEST_TOKEN] = { data: { ...mockDestToken.data, mint: OTHER_MINT } };
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...transferArgs,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(
                `The destination token account ${DEST_TOKEN} holds mint ${OTHER_MINT}, not the requested mint ${MINT}.`,
            );
            expect(getConfidentialTransferInstructionPlan).not.toHaveBeenCalled();
        });

        it('rejects an authority that does not own the source account before planning', async () => {
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...transferArgs,
                    authority: DEST_OWNER,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(
                `The source token account ${SOURCE_TOKEN} is owned by ${AUTHORITY}, not the authority ${DEST_OWNER}.`,
            );
            expect(getConfidentialTransferInstructionPlan).not.toHaveBeenCalled();
        });

        it('rejects a mismatched account on a fee-bearing mint before the fee-aware helper', async () => {
            mockMintExtensions = {
                __option: 'Some',
                value: [
                    { __kind: 'ConfidentialTransferMint', auditorElgamalPubkey: { __option: 'None' } },
                    {
                        __kind: 'TransferFeeConfig',
                        olderTransferFee: { epoch: 0n, transferFeeBasisPoints: 50, maximumFee: 1_000n },
                        newerTransferFee: { epoch: 0n, transferFeeBasisPoints: 50, maximumFee: 1_000n },
                    },
                    { __kind: 'ConfidentialTransferFee' },
                ],
            };
            mockTokenByAddr[DEST_TOKEN] = { data: { ...mockDestToken.data, mint: OTHER_MINT } };
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...transferArgs,
                    currentEpoch: MOCK_EPOCH,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(/holds mint/);
            expect(getConfidentialTransferWithFeeInstructionPlan).not.toHaveBeenCalled();
        });

        it('does not require the authority to own the destination account', async () => {
            // The default destination is owned by DEST_OWNER, not the authority.
            const plan = await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                ...transferArgs,
                authority: createMockSigner(AUTHORITY),
                keys: fakeKeys,
            });
            expect(plan).toBe(mockTransferPlan);
        });
    });

    describe('transfer on a fee-bearing mint', () => {
        const transferArgs = {
            mint: MINT,
            sourceToken: SOURCE_TOKEN,
            destinationToken: DEST_TOKEN,
            authority: AUTHORITY,
            amount: '3',
        };

        const fee = (epoch: bigint, transferFeeBasisPoints: number) => ({
            epoch,
            transferFeeBasisPoints,
            maximumFee: 1_000n,
        });

        /**
         * A confidential mint with a fee config, which Token-2022 only allows together
         * with `ConfidentialTransferFee`. By default the newer schedule is already in force.
         */
        function seedFeeMint(newerTransferFee = fee(0n, 50)) {
            mockMintExtensions = {
                __option: 'Some',
                value: [
                    { __kind: 'ConfidentialTransferMint', auditorElgamalPubkey: { __option: 'None' } },
                    { __kind: 'TransferFeeConfig', olderTransferFee: fee(0n, 50), newerTransferFee },
                    { __kind: 'ConfidentialTransferFee' },
                ],
            };
        }

        /** Makes the mock RPC report `slotsLeft` slots remaining in {@link MOCK_EPOCH}. */
        function seedSlotsLeftInEpoch(slotsLeft: bigint) {
            jest.spyOn(rpc as unknown as { getEpochInfo: () => unknown }, 'getEpochInfo').mockReturnValue({
                send: () =>
                    Promise.resolve({ epoch: MOCK_EPOCH, slotIndex: 432_000n - slotsLeft, slotsInEpoch: 432_000n }),
            });
        }

        it('routes to the fee-aware helper instead of the standard one', async () => {
            seedFeeMint();
            const plan = await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                ...transferArgs,
                keys: fakeKeys,
            });
            expect(plan).toBe(mockTransferWithFeePlan);
            expect(getConfidentialTransferWithFeeInstructionPlan).toHaveBeenCalledTimes(1);
            expect(getConfidentialTransferInstructionPlan).not.toHaveBeenCalled();
            expect(getConfidentialTransferWithRecordInstructionPlan).not.toHaveBeenCalled();
        });

        it('reads the current epoch from the RPC when it is not supplied', async () => {
            seedFeeMint();
            await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                ...transferArgs,
                keys: fakeKeys,
            });
            expect(getConfidentialTransferWithFeeInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ currentEpoch: MOCK_EPOCH }),
            );
        });

        it('never reads the epoch for a mint without TransferFeeConfig', async () => {
            const getEpochInfo = jest.spyOn(rpc as unknown as { getEpochInfo: () => unknown }, 'getEpochInfo');
            await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                ...transferArgs,
                keys: fakeKeys,
            });
            expect(getEpochInfo).not.toHaveBeenCalled();
        });

        it('prefers an explicitly supplied epoch over the RPC', async () => {
            seedFeeMint();
            await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                ...transferArgs,
                keys: fakeKeys,
                currentEpoch: 7n,
            });
            expect(getConfidentialTransferWithFeeInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ currentEpoch: 7n }),
            );
        });

        it('forwards the decoded mint, which the fee-aware helper requires', async () => {
            seedFeeMint();
            await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                ...transferArgs,
                keys: fakeKeys,
            });
            const args = (getConfidentialTransferWithFeeInstructionPlan as jest.Mock).mock.calls[0][0];
            expect(args.mintAccount).toEqual(expect.objectContaining({ decimals: 6 }));
        });

        it('folds recordBackedProof into the same call rather than a WithRecord twin', async () => {
            seedFeeMint();
            const recordAuthority = createMockSigner('Rec11111111111111111111111111111111111111');
            const plan = await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                ...transferArgs,
                keys: fakeKeys,
                recordBackedProof: { recordAuthority },
            });
            expect(plan).toBe(mockTransferWithFeePlan);
            expect(getConfidentialTransferWithRecordInstructionPlan).not.toHaveBeenCalled();
            expect(getConfidentialTransferWithFeeInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ recordAuthority }),
            );
        });

        it('refuses to plan right before an epoch boundary where the fee changes', async () => {
            seedFeeMint(fee(MOCK_EPOCH + 1n, 75));
            seedSlotsLeftInEpoch(FEE_SCHEDULE_CHANGE_GUARD_SLOTS);
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...transferArgs,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(/transfer fee changes at epoch 43/);
            expect(getConfidentialTransferWithFeeInstructionPlan).not.toHaveBeenCalled();
        });

        it('plans normally when the fee change is further away than the guard', async () => {
            seedFeeMint(fee(MOCK_EPOCH + 1n, 75));
            seedSlotsLeftInEpoch(FEE_SCHEDULE_CHANGE_GUARD_SLOTS + 1n);
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...transferArgs,
                    keys: fakeKeys,
                }),
            ).resolves.toBe(mockTransferWithFeePlan);
        });

        it('plans normally at a boundary where the scheduled fee is unchanged', async () => {
            seedFeeMint(fee(MOCK_EPOCH + 1n, 50));
            seedSlotsLeftInEpoch(1n);
            await expect(
                createConfidentialTransferInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    ...transferArgs,
                    keys: fakeKeys,
                }),
            ).resolves.toBe(mockTransferWithFeePlan);
        });
    });

    describe('empty-account', () => {
        // Since token-2022 0.18.0 this delegates to the upstream plan helper
        // instead of hand-wiring a sibling ZeroCiphertext proof, so the assertion
        // is on the arguments handed over rather than on the emitted instructions.
        it('delegates to the upstream empty-account plan with the decoded account and ElGamal keypair', async () => {
            const plan = await createEmptyConfidentialAccountInstructionPlan({
                rpc: rpc as never,
                payer,
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
                keys: fakeKeys,
            });
            // Upstream's plan is divisible; wrapping it keeps the planner from splitting
            // the proof setup away from the empty instruction when composed after another plan.
            expect(plan).toEqual({
                kind: 'sequential',
                divisible: false,
                planType: 'instructionPlan',
                plans: [mockEmptyPlan],
            });
            expect(getEmptyConfidentialTransferAccountInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({
                    payer,
                    token: SOURCE_TOKEN,
                    tokenAccount: mockSourceToken.data,
                    elgamalKeypair: fakeKeys.elgamal,
                }),
            );
            // The authority is normalized to a signer (a bare address becomes a noop signer).
            const call = (getEmptyConfidentialTransferAccountInstructionPlan as jest.Mock).mock.calls[0][0];
            expect(call.authority.address).toBe(AUTHORITY);
        });

        it('fails fast when the account is not configured for confidential transfers', async () => {
            mockTokenByAddr[SOURCE_TOKEN] = { data: { kind: 'plainAta', extensions: { __option: 'None' } } };
            await expect(
                createEmptyConfidentialAccountInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    tokenAccount: SOURCE_TOKEN,
                    authority: AUTHORITY,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow(/not configured for confidential transfers/);
            expect(getEmptyConfidentialTransferAccountInstructionPlan).not.toHaveBeenCalled();
        });

        it('rejects keys that are not the ones the account was configured with', async () => {
            mockTokenByAddr[SOURCE_TOKEN] = {
                data: {
                    kind: 'sourceTokenData',
                    extensions: {
                        __option: 'Some',
                        value: [
                            {
                                __kind: 'ConfidentialTransferAccount',
                                elgamalPubkey: 'Dsu111111111111111111111111111111111111111' as Address,
                            },
                        ],
                    },
                },
            };
            await expect(
                createEmptyConfidentialAccountInstructionPlan({
                    rpc: rpc as never,
                    payer,
                    tokenAccount: SOURCE_TOKEN,
                    authority: AUTHORITY,
                    keys: fakeKeys,
                }),
            ).rejects.toThrow();
            expect(getEmptyConfidentialTransferAccountInstructionPlan).not.toHaveBeenCalled();
        });
    });

    // Same opt-in as mint/burn: needed whenever an executor sets compute-unit
    // limits, since the inline range proof leaves no room for that instruction.
    describe('recordBackedProof', () => {
        it('routes withdraw to the record-backed variant only when asked', async () => {
            const inline = await createConfidentialWithdrawInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
                amount: '1',
                keys: fakeKeys,
            });
            expect(inline).toBe(mockWithdrawPlan);
            expect(getConfidentialWithdrawWithRecordInstructionPlan).not.toHaveBeenCalled();

            const withRecord = await createConfidentialWithdrawInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                tokenAccount: SOURCE_TOKEN,
                authority: AUTHORITY,
                amount: '1',
                keys: fakeKeys,
                recordBackedProof: { recordRentReceiver: AUTHORITY },
            });
            expect(withRecord).toBe(mockWithdrawWithRecordPlan);
            expect(getConfidentialWithdrawWithRecordInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ recordRentReceiver: AUTHORITY, token: SOURCE_TOKEN }),
            );
        });

        it('routes transfer to the record-backed variant only when asked', async () => {
            const inline = await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                sourceToken: SOURCE_TOKEN,
                destinationToken: DEST_TOKEN,
                authority: AUTHORITY,
                amount: '1',
                keys: fakeKeys,
            });
            expect(inline).toBe(mockTransferPlan);
            expect(getConfidentialTransferWithRecordInstructionPlan).not.toHaveBeenCalled();

            const withRecord = await createConfidentialTransferInstructionPlan({
                rpc: rpc as never,
                payer,
                mint: MINT,
                sourceToken: SOURCE_TOKEN,
                destinationToken: DEST_TOKEN,
                authority: AUTHORITY,
                amount: '1',
                keys: fakeKeys,
                recordBackedProof: {},
            });
            expect(withRecord).toBe(mockTransferWithRecordPlan);
            expect(getConfidentialTransferWithRecordInstructionPlan).toHaveBeenCalledWith(
                expect.objectContaining({ sourceToken: SOURCE_TOKEN, destinationToken: DEST_TOKEN }),
            );
        });
    });

    describe('planConfidentialInstructions', () => {
        it('packs a single-instruction plan into one fee-payer-bound version-0 transaction', async () => {
            // The planner compiles the message to size it, so use real addresses.
            const feePayer = await generateKeyPairSigner();
            const owner = await generateKeyPairSigner();
            const instructionPlan = createEnableConfidentialCreditsInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                authority: owner,
            });
            const txPlan: any = await planConfidentialInstructions({ instructionPlan, feePayer });
            expect(txPlan.kind).toBe('single');
            expect(txPlan.message.feePayer.address).toBe(feePayer.address);
            // Default stays version 0, with no resource limits written — the
            // runtime's 200k-CU-per-instruction fallback still applies there.
            expect(txPlan.message.version).toBe(0);
            expect(txPlan.message.config).toBeUndefined();
        });

        it('packs version-1 messages with provisory resource limits when asked', async () => {
            const feePayer = await generateKeyPairSigner();
            const owner = await generateKeyPairSigner();
            const instructionPlan = createEnableConfidentialCreditsInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                authority: owner,
            });
            const txPlan: any = await planConfidentialInstructions({ instructionPlan, feePayer, version: 1 });
            expect(txPlan.kind).toBe('single');
            expect(txPlan.message.version).toBe(1);
            // Version 1 defaults both limits to zero on chain, so the fields must
            // be present (at kit's provisory value) for the send path to replace.
            expect(txPlan.message.config).toEqual({ computeUnitLimit: 0, loadedAccountsDataSizeLimit: 0 });
        });

        it('reserves a compute-unit-limit instruction at version 0 when asked', async () => {
            const feePayer = await generateKeyPairSigner();
            const owner = await generateKeyPairSigner();
            const instructionPlan = createEnableConfidentialCreditsInstructionPlan({
                tokenAccount: SOURCE_TOKEN,
                authority: owner,
            });
            const plain: any = await planConfidentialInstructions({ instructionPlan, feePayer });
            const reserved: any = await planConfidentialInstructions({
                instructionPlan,
                feePayer,
                reserveComputeUnitLimit: true,
            });
            expect(reserved.message.version).toBe(0);
            expect(reserved.message.instructions).toHaveLength(plain.message.instructions.length + 1);
        });

        it('fits more instructions per transaction at version 1 than at version 0', async () => {
            // Synthetic oversized instructions rather than real confidential ones:
            // the upstream plan helpers are mocked here, and what is under test is
            // the packing budget (1232 vs 4096 bytes), not the proof shapes.
            const feePayer = await generateKeyPairSigner();
            const program = (await generateKeyPairSigner()).address;
            const bigInstruction = (fill: number) => ({
                programAddress: program,
                data: new Uint8Array(500).fill(fill),
            });
            const instructionPlan = parallelInstructionPlan([1, 2, 3, 4].map(bigInstruction));

            const v0 = await createConfidentialTransactionPlanner(feePayer)(instructionPlan);
            const v1 = await createConfidentialTransactionPlanner(feePayer, { version: 1 })(instructionPlan);

            expect(flattenTransactionPlan(v0)).toHaveLength(2);
            expect(flattenTransactionPlan(v1)).toHaveLength(1);
        });

        it.each([
            ['version 1', { version: 1 as const }],
            ['version 0 with reserveComputeUnitLimit', { reserveComputeUnitLimit: true }],
        ])('reserves the limits before a message packer fills a fresh message (%s)', async (_name, options) => {
            // A message packer (e.g. an SPL Record write) fills each new message to
            // capacity. Limits added after packing would push every one of them over.
            const feePayer = await generateKeyPairSigner();
            const program = (await generateKeyPairSigner()).address;
            const instructionPlan = getLinearMessagePackerInstructionPlan({
                totalLength: 6000,
                getInstruction: (_offset, length) => ({ programAddress: program, data: new Uint8Array(length) }),
            });

            const plan = await createConfidentialTransactionPlanner(feePayer, options)(instructionPlan);

            const messages = flattenTransactionPlan(plan).map(p => p.message);
            expect(messages.length).toBeGreaterThan(1);
            for (const message of messages) {
                expect(getTransactionMessageComputeUnitLimit(message)).toBe(0);
                expect(getTransactionMessageSize(message)).toBeLessThanOrEqual(getTransactionMessageSizeLimit(message));
            }
        });
    });

    describe('estimateAndSetConfidentialResourceLimits', () => {
        const LIFETIME = {
            blockhash: blockhash('11111111111111111111111111111111'),
            lastValidBlockHeight: 100n,
        };

        /** Minimal `simulateTransaction`-only RPC returning a fixed simulation result. */
        function mockSimulationRpc(value: Record<string, unknown>): Rpc<SimulateTransactionApi> {
            return {
                simulateTransaction: jest.fn(() => ({ send: jest.fn(async () => ({ value })) })),
            } as unknown as Rpc<SimulateTransactionApi>;
        }

        async function planOne(
            version: 0 | 1,
            reserveComputeUnitLimit = false,
        ): Promise<TransactionMessage & TransactionMessageWithFeePayer> {
            const feePayer = await generateKeyPairSigner();
            const owner = await generateKeyPairSigner();
            const txPlan: any = await planConfidentialInstructions({
                instructionPlan: createEnableConfidentialCreditsInstructionPlan({
                    tokenAccount: SOURCE_TOKEN,
                    authority: owner,
                }),
                feePayer,
                version,
                reserveComputeUnitLimit,
            });
            return txPlan.message;
        }

        it('rejects a planned message that has no lifetime yet', async () => {
            // Planned messages are deliberately lifetime-free; simulating one
            // would fail deep inside kit's compile step instead.
            await expect(
                estimateAndSetConfidentialResourceLimits({
                    rpc: mockSimulationRpc({ err: null, unitsConsumed: 1n }),
                    transactionMessage: await planOne(1),
                }),
            ).rejects.toThrow(/without a lifetime/);
        });

        it('replaces version-1 provisory limits with the simulated values plus 10% headroom', async () => {
            const message = setTransactionMessageLifetimeUsingBlockhash(LIFETIME, await planOne(1));
            const updated: any = await estimateAndSetConfidentialResourceLimits({
                rpc: mockSimulationRpc({ err: null, unitsConsumed: 123_456n, loadedAccountsDataSize: 65_536 }),
                transactionMessage: message,
            });
            // 123_456 + ceil(12_345.6) and 65_536 + ceil(6_553.6).
            expect(updated.config).toEqual({ computeUnitLimit: 135_802, loadedAccountsDataSizeLimit: 72_090 });
        });

        it('caps the headroom at the runtime compute-unit maximum', async () => {
            const message = setTransactionMessageLifetimeUsingBlockhash(LIFETIME, await planOne(1));
            const updated: any = await estimateAndSetConfidentialResourceLimits({
                rpc: mockSimulationRpc({ err: null, unitsConsumed: 1_350_000n, loadedAccountsDataSize: 65_536 }),
                transactionMessage: message,
            });
            expect(updated.config.computeUnitLimit).toBe(1_400_000);
        });

        it('throws for version 1 when the RPC omits the loaded-accounts data size', async () => {
            // Version 1 cannot be sent without this limit, so a silent fallback
            // would only surface as MaxLoadedAccountsDataSizeExceeded on chain.
            const message = setTransactionMessageLifetimeUsingBlockhash(LIFETIME, await planOne(1));
            await expect(
                estimateAndSetConfidentialResourceLimits({
                    rpc: mockSimulationRpc({ err: null, unitsConsumed: 123_456n }),
                    transactionMessage: message,
                }),
            ).rejects.toThrow();
        });

        it('sets only a compute-unit-limit instruction on version-0 messages', async () => {
            const message = setTransactionMessageLifetimeUsingBlockhash(LIFETIME, await planOne(0));
            const updated: any = await estimateAndSetConfidentialResourceLimits({
                rpc: mockSimulationRpc({ err: null, unitsConsumed: 99_000n }),
                transactionMessage: message,
            });
            expect(updated.config).toBeUndefined();
            // Unreserved, the ComputeBudget instruction is added here and grows the message.
            expect(updated.instructions.length).toBe(message.instructions.length + 1);
        });

        it('only rewrites the instruction the version-0 planner reserved', async () => {
            const message = setTransactionMessageLifetimeUsingBlockhash(LIFETIME, await planOne(0, true));
            const updated: any = await estimateAndSetConfidentialResourceLimits({
                rpc: mockSimulationRpc({ err: null, unitsConsumed: 99_000n }),
                transactionMessage: message,
            });
            expect(updated.instructions.length).toBe(message.instructions.length);
            expect(getTransactionMessageSize(updated)).toBe(getTransactionMessageSize(message));
        });

        it('throws a targeted error when the added limit overflows a full version-0 message', async () => {
            const feePayer = await generateKeyPairSigner();
            const program = (await generateKeyPairSigner()).address;
            const withData = (length: number) =>
                pipe(
                    createTransactionMessage({ version: 0 }),
                    m => setTransactionMessageFeePayerSigner(feePayer, m),
                    m => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
                    m =>
                        appendTransactionMessageInstruction(
                            { programAddress: program, data: new Uint8Array(length) },
                            m,
                        ),
                );
            // 5 bytes under the limit: fits as planned, but not with a ComputeBudget instruction.
            const sample = withData(200);
            const length = getTransactionMessageSizeLimit(sample) - getTransactionMessageSize(sample) + 200 - 5;
            const rpc = mockSimulationRpc({ err: null, unitsConsumed: 99_000n });
            await expect(
                estimateAndSetConfidentialResourceLimits({ rpc, transactionMessage: withData(length) }),
            ).rejects.toThrow(/reserveComputeUnitLimit/);
            // Checked before simulating: a real RPC rejects the oversized message
            // itself, which would surface only as an opaque estimation failure.
            expect(rpc.simulateTransaction).not.toHaveBeenCalled();
        });
    });
});

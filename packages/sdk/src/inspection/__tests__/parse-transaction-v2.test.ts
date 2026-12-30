import {
    AccountRole,
    appendTransactionMessageInstructions,
    compileTransaction,
    createNoopSigner,
    createTransactionMessage,
    getAddressDecoder,
    getBase58Decoder,
    getBase64Encoder,
    getCompiledTransactionMessageDecoder,
    getTransactionDecoder,
    isSolanaError,
    MAX_SUPPORTED_TRANSACTION_VERSION,
    pipe,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
    SOLANA_ERROR__TRANSACTION__VERSION_NUMBER_NOT_SUPPORTED,
    type Address,
    type Blockhash,
    type GetMultipleAccountsApi,
    type Rpc,
    type SolanaRpcApi,
} from '@solana/kit';
import {
    AssociatedTokenInstruction,
    findAssociatedTokenPda,
    getMintToInstruction,
    getTransferCheckedInstruction,
    TOKEN_2022_PROGRAM_ADDRESS,
    Token2022Instruction,
} from '@solana-program/token-2022';
import { getCreateAccountInstruction, SYSTEM_PROGRAM_ADDRESS, SystemInstruction } from '@solana-program/system';
import {
    getCompiledInstructions,
    getSignerScheme,
    parseConfirmedTransaction,
    parseTokenTransaction,
    parseTokenTransactionWithLookups,
} from '../parse-transaction.js';
import { V2_CONFIRMED_FIXTURE as fx } from './__fixtures__/v2-confirmed-transaction.js';

// Transaction v2 (SIMD-0759) reuses the v1 message layout and adds typed
// signatures (ML-DSA-44 and others). Only a Kit built with v2 support decodes
// it; Kit 8.5 rejects version 2 inside its own decoders. These suites follow
// the installed Kit, so the real-v2 cases turn on by themselves once Mosaic's
// Kit decodes v2, and until then the suite pins the clean rejection.
const KIT_DECODES_V2 = MAX_SUPPORTED_TRANSACTION_VERSION >= 2;
const describeWithV2 = KIT_DECODES_V2 ? describe : describe.skip;
const describeWithoutV2 = KIT_DECODES_V2 ? describe.skip : describe;

const TYPED_SIGNER = fx.typedSigner as Address;
const MINT = fx.mint as Address;
const OWNER = fx.owner as Address;

const confirmedInput = () => ({
    transaction: [fx.base64, 'base64'] as const,
    meta: {
        innerInstructions: fx.meta.innerInstructions,
        loadedAddresses: fx.meta.loadedAddresses,
        err: fx.meta.err,
    },
});

// The fixture loads no lookup tables, so resolving them must not touch the RPC.
const rpcThatMustNotBeCalled = new Proxy(
    {},
    {
        get(_target, property) {
            throw new Error(`unexpected RPC access: ${String(property)}`);
        },
    },
) as Rpc<GetMultipleAccountsApi & SolanaRpcApi>;

const catchError = async (fn: () => unknown): Promise<unknown> => {
    try {
        await fn();
    } catch (error) {
        return error;
    }
    throw new Error('expected an error');
};

describeWithoutV2('transaction v2 on a Kit that cannot decode it', () => {
    it("throws Kit's unsupported-version error, not a TypeError, from every entry point", async () => {
        const errors = [
            await catchError(() => parseConfirmedTransaction(confirmedInput())),
            await catchError(() => parseTokenTransaction({ format: 'base64', data: fx.base64 })),
            await catchError(() =>
                parseTokenTransactionWithLookups({ format: 'base64', data: fx.base64 }, rpcThatMustNotBeCalled),
            ),
        ];
        for (const error of errors) {
            expect(isSolanaError(error, SOLANA_ERROR__TRANSACTION__VERSION_NUMBER_NOT_SUPPORTED)).toBe(true);
        }
    });
});

describeWithV2('transaction v2 (SIMD-0759)', () => {
    it('parses a confirmed getTransaction response', async () => {
        const result = parseConfirmedTransaction(confirmedInput());

        expect(result.version).toBe(2);
        expect(result.feePayer).toBe(TYPED_SIGNER);
        expect(result.error).toBeUndefined();
        expect(result.flatInnerInstructions).toEqual([]);
        expect(result.instructions).toHaveLength(2);
        const [ataCreate, mintTo] = result.instructions;

        expect(ataCreate.programLabel).toBe('associated-token');
        expect(ataCreate.category).toBe('account-init');
        expect(ataCreate.stackHeight).toBe(1);
        if (ataCreate.programLabel === 'associated-token') {
            expect(ataCreate.associatedToken.instructionType).toBe(
                AssociatedTokenInstruction.CreateAssociatedTokenIdempotent,
            );
        }

        expect(mintTo.category).toBe('supply');
        expect(mintTo.stackHeight).toBe(1);
        if (mintTo.programLabel !== 'token-2022') throw new Error('expected a token-2022 instruction');
        const parsed = mintTo.token2022.parsed;
        if (parsed?.instructionType !== Token2022Instruction.MintTo) throw new Error('expected a decoded MintTo');
        expect(parsed.data.amount).toBe(fx.mintedAmount);

        const [ata] = await findAssociatedTokenPda({
            mint: MINT,
            owner: OWNER,
            tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
        });
        expect(mintTo.accounts).toEqual([
            { address: MINT, role: AccountRole.WRITABLE },
            { address: ata, role: AccountRole.WRITABLE },
            { address: TYPED_SIGNER, role: AccountRole.WRITABLE_SIGNER },
        ]);
    });

    it('produces the same instructions as parseTokenTransaction on the wire bytes', () => {
        const confirmed = parseConfirmedTransaction(confirmedInput());
        const fromWire = parseTokenTransaction({ format: 'base64', data: fx.base64 });

        expect(fromWire.version).toBe(2);
        expect(fromWire.feePayer).toBe(confirmed.feePayer);
        expect(fromWire.summary).toEqual(confirmed.summary);
        // toEqual ignores undefined properties, so this drops the confirmed path's stackHeight.
        expect(confirmed.instructions.map(ix => ({ ...ix, stackHeight: undefined }))).toEqual(fromWire.instructions);
    });

    it('resolves parseTokenTransactionWithLookups without an RPC call', async () => {
        const result = await parseTokenTransactionWithLookups(
            { format: 'base64', data: fx.base64 },
            rpcThatMustNotBeCalled,
        );
        expect(result.version).toBe(2);
        expect(result.instructions.map(i => i.category)).toEqual(['account-init', 'supply']);
    });

    it('attaches inner CPIs, resolving their indices against the static accounts', async () => {
        // Edgenet reports no inner instructions, so supply the CreateAccount CPI
        // the ATA program makes, in the shape the cluster reports it.
        const { messageBytes } = getTransactionDecoder().decode(getBase64Encoder().encode(fx.base64));
        const { staticAccounts } = getCompiledTransactionMessageDecoder().decode(messageBytes);
        const indexOf = (address: Address) => staticAccounts.indexOf(address);
        const [ata] = await findAssociatedTokenPda({
            mint: MINT,
            owner: OWNER,
            tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
        });
        const createAccount = getCreateAccountInstruction({
            payer: createNoopSigner(TYPED_SIGNER),
            newAccount: createNoopSigner(ata),
            lamports: 2_101_920,
            space: 170,
            programAddress: TOKEN_2022_PROGRAM_ADDRESS,
        });

        const input = confirmedInput();
        const result = parseConfirmedTransaction({
            ...input,
            meta: {
                ...input.meta,
                innerInstructions: [
                    {
                        index: 0,
                        instructions: [
                            {
                                programIdIndex: indexOf(SYSTEM_PROGRAM_ADDRESS),
                                accounts: [indexOf(TYPED_SIGNER), indexOf(ata)],
                                data: getBase58Decoder().decode(createAccount.data),
                                stackHeight: 2,
                            },
                        ],
                    },
                ],
            },
        });

        const [ataCreate, mintTo] = result.instructions;
        expect(ataCreate.innerInstructions).toHaveLength(1);
        const [inner] = ataCreate.innerInstructions!;
        expect(inner.stackHeight).toBe(2);
        if (inner.programLabel !== 'system') throw new Error('expected a system instruction');
        expect(inner.system.instructionType).toBe(SystemInstruction.CreateAccount);
        expect(inner.accounts.map(a => a.address)).toEqual([TYPED_SIGNER, ata]);
        expect(mintTo.innerInstructions ?? []).toEqual([]);
        expect(result.flatInnerInstructions).toHaveLength(1);
        const totalCategorized = Object.values(result.summary).reduce((a, b) => a + b, 0);
        expect(totalCategorized).toBe(3);
    });

    it('reports the ML-DSA-44 signer and keeps its whole typed signature', () => {
        const confirmed = parseConfirmedTransaction(confirmedInput());

        expect(confirmed.signers).toEqual([{ address: TYPED_SIGNER, scheme: 'ml-dsa-44', signed: true }]);
        const signature = confirmed.signatures[TYPED_SIGNER];
        expect(signature).toHaveLength(3734);
        expect(signature?.[0]).toBe(1);
        expect(parseTokenTransaction({ format: 'base64', data: fx.base64 }).signers).toEqual(confirmed.signers);
    });
});

describe('getCompiledInstructions', () => {
    it('picks the v1 message layout by shape, so a version-2 message takes the same path', () => {
        // Built as v1 so this runs on any Kit; v2 has the same message layout
        // and differs only in its version number.
        const addrFromTag = (tag: number): Address => {
            const bytes = new Uint8Array(32);
            bytes[0] = tag;
            return getAddressDecoder().decode(bytes);
        };
        const [feePayer, mint, authority, source, destination] = [1, 2, 3, 4, 5].map(addrFromTag);
        const message = pipe(
            createTransactionMessage({ version: 1 }),
            m => setTransactionMessageFeePayer(feePayer, m),
            m =>
                setTransactionMessageLifetimeUsingBlockhash(
                    { blockhash: '11111111111111111111111111111111' as Blockhash, lastValidBlockHeight: 0n },
                    m,
                ),
            m =>
                appendTransactionMessageInstructions(
                    [
                        getMintToInstruction({ mint, token: source, mintAuthority: authority, amount: 1_000n }),
                        getTransferCheckedInstruction({
                            source,
                            mint,
                            destination,
                            authority,
                            amount: 42n,
                            decimals: 6,
                        }),
                    ],
                    m,
                ),
        );
        const v1 = getCompiledTransactionMessageDecoder().decode(compileTransaction(message).messageBytes);
        const asV2 = { ...v1, version: 2 } as unknown as Parameters<typeof getCompiledInstructions>[0];

        const fromV1 = getCompiledInstructions(v1);
        expect(fromV1).toHaveLength(2);
        expect(getCompiledInstructions(asV2)).toEqual(fromV1);
    });
});

describe('getSignerScheme', () => {
    const signature = (length: number, firstByte: number) => {
        const bytes = new Uint8Array(length).fill(7);
        bytes[0] = firstByte;
        return bytes;
    };

    it('reads a 64-byte signature as Ed25519 in any version', () => {
        expect(getSignerScheme(signature(64, 1), true)).toBe('ed25519');
        expect(getSignerScheme(signature(64, 1), false)).toBe('ed25519');
    });

    it('reads a 3,734-byte typed signature with scheme 1 as ML-DSA-44', () => {
        expect(getSignerScheme(signature(3734, 1), false)).toBe('ml-dsa-44');
    });

    it('reports a scheme id or length it does not know as unknown', () => {
        expect(getSignerScheme(signature(3734, 2), false)).toBe('unknown');
        expect(getSignerScheme(signature(3733, 1), false)).toBe('unknown');
    });

    it('settles an unsigned slot only for Ed25519-only versions', () => {
        expect(getSignerScheme(null, true)).toBe('ed25519');
        expect(getSignerScheme(null, false)).toBe('unknown');
    });
});

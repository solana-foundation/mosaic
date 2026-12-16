// Test imports - Jest globals are available automatically
import type { AccountSignerMeta, Address, Rpc, SolanaRpcApiMainnet, TransactionSigner } from '@solana/kit';
import {
    assertIsFullySignedTransaction,
    createNoopSigner,
    generateKeyPairSigner,
    signTransactionMessageWithSigners,
} from '@solana/kit';
import {
    AccountState,
    INITIALIZE_CONFIDENTIAL_MINT_BURN_DISCRIMINATOR,
    TOKEN_2022_PROGRAM_ADDRESS,
    Token2022Instruction,
    getInitializeInterestBearingMintInstructionDataDecoder,
    getInitializeTransferFeeConfigInstructionDataDecoder,
    getMintSize,
    getPreInitializeInstructionsForMintExtensions,
    identifyToken2022Instruction,
    parseUpdateMultiplierScaledUiMintInstruction,
} from '@solana-program/token-2022';
import { getCreateAccountInstructionDataDecoder } from '@solana-program/system';
import { Token, getCreateMintInstructions } from '../index.js';
import {
    createMockRpc,
    createMockSigner,
    createTestAdditionalMetadata,
    TEST_METADATA,
    TEST_AUTHORITY,
    generateMockAddress,
} from '../../__tests__/test-utils.js';

describe('Token', () => {
    let token: Token;
    let mockRpc: Rpc<SolanaRpcApiMainnet>;
    let mockMint: TransactionSigner<string>;
    let mockFeePayer: TransactionSigner<string>;

    beforeEach(() => {
        token = new Token();
        mockRpc = createMockRpc();
        mockMint = createMockSigner('A6ivpZrUV8CrDeZpZ9UXnVbbqEBQ475KYBaM8jstSZsK');
        mockFeePayer = createMockSigner('7aHo5VmQ3CXgPTr4MTEcQTAaXn5avkxwwd8g4Ryo4r9P');
    });

    describe('withMetadata', () => {
        it('should add metadata extensions to the token', () => {
            const additionalMetadata = createTestAdditionalMetadata();

            const result = token.withMetadata({
                mintAddress: mockMint.address,
                authority: TEST_AUTHORITY,
                metadata: TEST_METADATA,
                additionalMetadata,
            });

            expect(result).toBe(token); // Should return the same instance for chaining
            expect(token.getExtensions()).toHaveLength(2); // MetadataPointer + TokenMetadata

            const extensions: any = token.getExtensions();
            expect(extensions[0].__kind).toBe('MetadataPointer');
            expect(extensions[1].__kind).toBe('TokenMetadata');
            expect(extensions[1].name).toBe(TEST_METADATA.name);
            expect(extensions[1].symbol).toBe(TEST_METADATA.symbol);
            expect(extensions[1].uri).toBe(TEST_METADATA.uri);
            expect(extensions[1].additionalMetadata).toBe(additionalMetadata);
        });
    });

    describe('withPermanentDelegate', () => {
        it('should add permanent delegate extension', () => {
            const result = token.withPermanentDelegate(TEST_AUTHORITY);

            expect(result).toBe(token);
            expect(token.getExtensions()).toHaveLength(1);

            const extension: any = token.getExtensions()[0];
            expect(extension.__kind).toBe('PermanentDelegate');
            expect(extension.delegate).toBe(TEST_AUTHORITY);
        });
    });

    describe('withPausable', () => {
        it('should add pausable config extension', () => {
            const result = token.withPausable(TEST_AUTHORITY);

            expect(result).toBe(token);
            expect(token.getExtensions()).toHaveLength(1);

            const extension: any = token.getExtensions()[0];
            expect(extension.__kind).toBe('PausableConfig');
            expect(extension.authority).toEqual({
                __option: 'Some',
                value: TEST_AUTHORITY,
            });
            expect(extension.paused).toBe(false);
        });
    });

    describe('withDefaultAccountState', () => {
        it('should add default account state extension with initialized state', () => {
            const result = token.withDefaultAccountState(true);

            expect(result).toBe(token);
            expect(token.getExtensions()).toHaveLength(1);

            const extension: any = token.getExtensions()[0];
            expect(extension.__kind).toBe('DefaultAccountState');
            expect(extension.state).toBe(AccountState.Initialized);
        });

        it('should add default account state extension with uninitialized state', () => {
            const result = token.withDefaultAccountState(false);

            expect(result).toBe(token);
            expect(token.getExtensions()).toHaveLength(1);

            const extension: any = token.getExtensions()[0];
            expect(extension.__kind).toBe('DefaultAccountState');
            expect(extension.state).toBe(AccountState.Frozen);
        });
    });

    describe('withConfidentialBalances', () => {
        it('should add confidential balances extension', () => {
            const result = token.withConfidentialBalances(TEST_AUTHORITY);

            expect(result).toBe(token);
            expect(token.getExtensions()).toHaveLength(1);

            const extension: any = token.getExtensions()[0];
            expect(extension.__kind).toBe('ConfidentialTransferMint');
            expect(extension.authority).toEqual({
                __option: 'Some',
                value: TEST_AUTHORITY,
            });
            expect(extension.autoApproveNewAccounts).toBe(false);
            expect(extension.auditorElgamalPubkey).toBe(null);
        });

        it('should default to whitelist when given options without a policy', () => {
            token.withConfidentialBalances({ authority: TEST_AUTHORITY });

            const extension: any = token.getExtensions()[0];
            expect(extension.autoApproveNewAccounts).toBe(false);
            expect(extension.auditorElgamalPubkey).toBe(null);
        });

        it('should set autoApproveNewAccounts=true for the opt-in policy', () => {
            token.withConfidentialBalances({ authority: TEST_AUTHORITY, policy: 'opt-in' });

            const extension: any = token.getExtensions()[0];
            expect(extension.autoApproveNewAccounts).toBe(true);
        });

        it('should set autoApproveNewAccounts=false for the whitelist policy', () => {
            token.withConfidentialBalances({ authority: TEST_AUTHORITY, policy: 'whitelist' });

            const extension: any = token.getExtensions()[0];
            expect(extension.autoApproveNewAccounts).toBe(false);
        });

        it('should encode the auditor ElGamal pubkey as Some when provided', () => {
            const auditor = generateMockAddress() as Address;
            token.withConfidentialBalances({ authority: TEST_AUTHORITY, auditorElgamalPubkey: auditor });

            const extension: any = token.getExtensions()[0];
            expect(extension.auditorElgamalPubkey).toEqual({ __option: 'Some', value: auditor });
        });
    });

    describe('withConfidentialMintBurn', () => {
        const SUPPLY_PK = generateMockAddress() as Address;
        const DECRYPTABLE_SUPPLY = new Uint8Array(36).fill(3);

        it('adds the ConfidentialMintBurn extension with the supply pubkey + decryptable supply', () => {
            const result = token.withConfidentialBalances(TEST_AUTHORITY).withConfidentialMintBurn({
                supplyElgamalPubkey: SUPPLY_PK,
                decryptableSupply: DECRYPTABLE_SUPPLY,
            });

            expect(result).toBe(token);
            const extension: any = token.getExtensions()[1];
            expect(extension.__kind).toBe('ConfidentialMintBurn');
            expect(extension.supplyElgamalPubkey).toBe(SUPPLY_PK);
            // Stored as a defensive copy (not the caller's array) so later
            // external mutation can't corrupt the extension bytes.
            expect(extension.decryptableSupply).not.toBe(DECRYPTABLE_SUPPLY);
            expect(extension.decryptableSupply).toEqual(DECRYPTABLE_SUPPLY);
            // Placeholder ciphertexts sized for on-chain encoding (set by init).
            expect(extension.confidentialSupply).toHaveLength(64);
            expect(extension.pendingBurn).toHaveLength(64);
        });

        it('throws when ConfidentialTransferMint is not enabled first', () => {
            expect(() =>
                token.withConfidentialMintBurn({
                    supplyElgamalPubkey: SUPPLY_PK,
                    decryptableSupply: DECRYPTABLE_SUPPLY,
                }),
            ).toThrow('ConfidentialTransferMint extension must be enabled before adding ConfidentialMintBurn');
        });

        it('throws when decryptableSupply is not 36 bytes', () => {
            expect(() =>
                token.withConfidentialBalances(TEST_AUTHORITY).withConfidentialMintBurn({
                    supplyElgamalPubkey: SUPPLY_PK,
                    decryptableSupply: new Uint8Array(35).fill(3),
                }),
            ).toThrow('decryptableSupply must be 36 bytes (got 35).');
        });

        it('does not alias the confidentialSupply and pendingBurn placeholders', () => {
            token.withConfidentialBalances(TEST_AUTHORITY).withConfidentialMintBurn({
                supplyElgamalPubkey: SUPPLY_PK,
                decryptableSupply: DECRYPTABLE_SUPPLY,
            });
            const extension: any = token.getExtensions()[1];
            expect(extension.confidentialSupply).not.toBe(extension.pendingBurn);
        });

        it('composes with withConfidentialBalances (both extensions on the mint)', () => {
            token
                .withConfidentialBalances(TEST_AUTHORITY)
                .withConfidentialMintBurn({ supplyElgamalPubkey: SUPPLY_PK, decryptableSupply: DECRYPTABLE_SUPPLY });

            const kinds = token.getExtensions().map((e: any) => e.__kind);
            expect(kinds).toEqual(['ConfidentialTransferMint', 'ConfidentialMintBurn']);
        });

        it('emits the InitializeConfidentialMintBurn instruction in buildInstructions', async () => {
            token
                .withConfidentialBalances(TEST_AUTHORITY)
                .withConfidentialMintBurn({ supplyElgamalPubkey: SUPPLY_PK, decryptableSupply: DECRYPTABLE_SUPPLY });

            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals: 6,
                mint: mockMint,
                feePayer: mockFeePayer,
            });

            // Identify the InitializeConfidentialMintBurn instruction by its
            // Token-2022 discriminator (byte 0 of the data) rather than by account
            // count — withConfidentialBalances also emits single-account init
            // instructions, so a count-only check could false-pass without it.
            const initCount = instructions.filter(
                ix =>
                    ix.programAddress === TOKEN_2022_PROGRAM_ADDRESS &&
                    ix.data?.[0] === INITIALIZE_CONFIDENTIAL_MINT_BURN_DISCRIMINATOR,
            ).length;
            expect(initCount).toBe(1);
        });
    });

    describe('withConfidentialTransferFee', () => {
        it('should throw error if ConfidentialTransferMint is not enabled', () => {
            expect(() => {
                token.withConfidentialTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawWithheldAuthorityElGamalPubkey: TEST_AUTHORITY,
                });
            }).toThrow('ConfidentialTransferMint extension must be enabled before adding ConfidentialTransferFee');
        });

        it('should throw error if TransferFeeConfig is not enabled', () => {
            token.withConfidentialBalances(TEST_AUTHORITY);
            expect(() => {
                token.withConfidentialTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawWithheldAuthorityElGamalPubkey: TEST_AUTHORITY,
                });
            }).toThrow('TransferFeeConfig extension must be enabled before adding ConfidentialTransferFee');
        });

        it('should add confidential transfer fee config when both required extensions are present', () => {
            const elGamalPubkey = generateMockAddress() as Address;
            const result = token
                .withConfidentialBalances(TEST_AUTHORITY)
                .withTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawAuthority: TEST_AUTHORITY,
                    feeBasisPoints: 100,
                    maximumFee: 1000n,
                })
                .withConfidentialTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawWithheldAuthorityElGamalPubkey: elGamalPubkey,
                });

            expect(result).toBe(token);
            // Registered as an extension, so the mint account is sized for it.
            expect(token.getExtensions().map(e => e.__kind)).toEqual([
                'ConfidentialTransferMint',
                'TransferFeeConfig',
                'ConfidentialTransferFee',
            ]);
        });

        it('replaces the config on a repeat call instead of registering the extension twice', () => {
            const first = generateMockAddress() as Address;
            const second = generateMockAddress() as Address;
            token
                .withConfidentialBalances(TEST_AUTHORITY)
                .withTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawAuthority: TEST_AUTHORITY,
                    feeBasisPoints: 100,
                    maximumFee: 1000n,
                })
                .withConfidentialTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawWithheldAuthorityElGamalPubkey: first,
                })
                .withConfidentialTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawWithheldAuthorityElGamalPubkey: second,
                });

            const fees = token.getExtensions().filter(e => e.__kind === 'ConfidentialTransferFee');
            expect(fees).toHaveLength(1);
            expect(fees[0]).toEqual(expect.objectContaining({ elgamalPubkey: second }));
        });

        it('should include confidential transfer fee instruction in buildInstructions', async () => {
            const elGamalPubkey = generateMockAddress() as Address;
            token
                .withConfidentialBalances(TEST_AUTHORITY)
                .withTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawAuthority: TEST_AUTHORITY,
                    feeBasisPoints: 100,
                    maximumFee: 1000n,
                })
                .withConfidentialTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawWithheldAuthorityElGamalPubkey: elGamalPubkey,
                });

            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals: 6,
                mintAuthority: TEST_AUTHORITY,
                mint: mockMint,
                feePayer: mockFeePayer,
            });

            // The account must have room for every extension, ConfidentialTransferFee
            // included; otherwise its initializer fails on-chain with InvalidAccountData.
            const { space } = getCreateAccountInstructionDataDecoder().decode(instructions[0].data!);
            expect(space).toBe(BigInt(getMintSize(token.getExtensions())));
            expect(space).toBeGreaterThan(
                BigInt(getMintSize(token.getExtensions().filter(e => e.__kind !== 'ConfidentialTransferFee'))),
            );

            // Exactly one InitializeConfidentialTransferFee, before InitializeMint.
            const kinds = instructions
                .filter(ix => ix.programAddress === TOKEN_2022_PROGRAM_ADDRESS)
                .map(ix => identifyToken2022Instruction(ix.data!));
            expect(kinds.filter(k => k === Token2022Instruction.InitializeConfidentialTransferFee)).toHaveLength(1);
            expect(kinds.indexOf(Token2022Instruction.InitializeConfidentialTransferFee)).toBeLessThan(
                kinds.indexOf(Token2022Instruction.InitializeMint),
            );
        });
    });

    describe('rate extension sizing placeholders', () => {
        const U64_MAX = 2n ** 64n - 1n;
        const I64_MAX = 2n ** 63n - 1n;

        it('withTransferFee zeroes the fields the program sets on chain', () => {
            token.withTransferFee({
                authority: TEST_AUTHORITY,
                withdrawAuthority: TEST_AUTHORITY,
                feeBasisPoints: 100,
                maximumFee: 1000n,
            });
            const extension: any = token.getExtensions()[0];

            expect(extension.withheldAmount).toBe(0n);
            expect(extension.newerTransferFee).toEqual({ epoch: 0n, maximumFee: 1000n, transferFeeBasisPoints: 100 });
            expect(extension.olderTransferFee).toEqual(extension.newerTransferFee);
        });

        it('withInterestBearing zeroes the fields the program sets on chain', () => {
            token.withInterestBearing({ authority: TEST_AUTHORITY, rate: 500 });
            const extension: any = token.getExtensions()[0];

            expect(extension.initializationTimestamp).toBe(0n);
            expect(extension.lastUpdateTimestamp).toBe(0n);
            expect(extension.preUpdateAverageRate).toBe(0);
            expect(extension.currentRate).toBe(500);
        });

        it('getMintSize is insensitive to the TransferFeeConfig placeholder values', () => {
            token.withTransferFee({
                authority: TEST_AUTHORITY,
                withdrawAuthority: TEST_AUTHORITY,
                feeBasisPoints: 100,
                maximumFee: 1000n,
            });
            const extension: any = token.getExtensions()[0];
            const maxedFee = { epoch: U64_MAX, maximumFee: U64_MAX, transferFeeBasisPoints: 10000 };
            const maxed = {
                ...extension,
                withheldAmount: U64_MAX,
                newerTransferFee: maxedFee,
                olderTransferFee: maxedFee,
            };

            expect(getMintSize([extension])).toBe(getMintSize([maxed]));
        });

        it('getMintSize is insensitive to the InterestBearingConfig placeholder values', () => {
            token.withInterestBearing({ authority: TEST_AUTHORITY, rate: 500 });
            const extension: any = token.getExtensions()[0];
            const maxed = {
                ...extension,
                initializationTimestamp: I64_MAX,
                lastUpdateTimestamp: I64_MAX,
                preUpdateAverageRate: 32767,
                currentRate: 32767,
            };

            expect(getMintSize([extension])).toBe(getMintSize([maxed]));
        });

        it('TransferFeeConfig instruction data is insensitive to the placeholder values', () => {
            token.withTransferFee({
                authority: TEST_AUTHORITY,
                withdrawAuthority: TEST_AUTHORITY,
                feeBasisPoints: 100,
                maximumFee: 1000n,
            });
            const extension: any = token.getExtensions()[0];
            const maxed = {
                ...extension,
                withheldAmount: U64_MAX,
                newerTransferFee: { ...extension.newerTransferFee, epoch: U64_MAX },
                olderTransferFee: { epoch: U64_MAX, maximumFee: U64_MAX, transferFeeBasisPoints: 10000 },
            };
            const [instruction] = getPreInitializeInstructionsForMintExtensions(mockMint.address, [extension]);
            const [maxedInstruction] = getPreInitializeInstructionsForMintExtensions(mockMint.address, [maxed]);

            expect(instruction.data).toEqual(maxedInstruction.data);
            const data = getInitializeTransferFeeConfigInstructionDataDecoder().decode(instruction.data!);
            expect(data.transferFeeBasisPoints).toBe(100);
            expect(data.maximumFee).toBe(1000n);
        });

        it('InterestBearingConfig instruction data is insensitive to the placeholder values', () => {
            token.withInterestBearing({ authority: TEST_AUTHORITY, rate: 500 });
            const extension: any = token.getExtensions()[0];
            const maxed = {
                ...extension,
                initializationTimestamp: I64_MAX,
                lastUpdateTimestamp: I64_MAX,
                preUpdateAverageRate: 32767,
            };
            const [instruction] = getPreInitializeInstructionsForMintExtensions(mockMint.address, [extension]);
            const [maxedInstruction] = getPreInitializeInstructionsForMintExtensions(mockMint.address, [maxed]);

            expect(instruction.data).toEqual(maxedInstruction.data);
            const data = getInitializeInterestBearingMintInstructionDataDecoder().decode(instruction.data!);
            expect(data.rate).toBe(500);
        });
    });

    describe('decimals validation', () => {
        it.each([18, 255])('should build instructions for %i decimals', async decimals => {
            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals,
                mintAuthority: TEST_AUTHORITY,
                mint: mockMint,
                feePayer: mockFeePayer,
            });

            expect(instructions).toHaveLength(2);
        });

        it.each([256, -1, 6.5])('should reject %p decimals', async decimals => {
            await expect(
                token.buildInstructions({
                    rpc: mockRpc,
                    decimals,
                    mintAuthority: TEST_AUTHORITY,
                    mint: mockMint,
                    feePayer: mockFeePayer,
                }),
            ).rejects.toThrow('Decimals must be an integer between 0 and 255');
        });
    });

    describe('method chaining', () => {
        it('should allow chaining multiple extensions', () => {
            const additionalMetadata = createTestAdditionalMetadata();

            const result = token
                .withMetadata({
                    mintAddress: mockMint.address,
                    authority: TEST_AUTHORITY,
                    metadata: TEST_METADATA,
                    additionalMetadata,
                })
                .withPermanentDelegate(TEST_AUTHORITY)
                .withPausable(TEST_AUTHORITY);

            expect(result).toBe(token);
            expect(token.getExtensions()).toHaveLength(4); // 2 from metadata + 1 + 1
        });
    });

    describe('buildInstructions', () => {
        it('should build instructions for token with extensions', async () => {
            const mintAuthority = await generateKeyPairSigner();
            const additionalMetadata = createTestAdditionalMetadata();

            token.withMetadata({
                mintAddress: mockMint.address,
                authority: mintAuthority.address,
                metadata: TEST_METADATA,
                additionalMetadata,
            });

            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals: 6,
                mintAuthority: mintAuthority,
                mint: mockMint,
                feePayer: mockFeePayer,
            });

            expect(instructions).toHaveLength(6); // create + pre-init + init + post-init + 2x additional metadata
            expect(instructions[0].programAddress).toBe('11111111111111111111111111111111'); // System program for account creation
            expect(instructions[instructions.length - 1].programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS); // Token program for mint init
        });

        it("treats a mintAuthority address equal to the fee payer's as the fee payer signer", async () => {
            const feePayer = await generateKeyPairSigner();
            token.withMetadata({
                mintAddress: mockMint.address,
                authority: feePayer.address,
                metadata: TEST_METADATA,
                additionalMetadata: new Map(),
            });

            // A bare address would otherwise be rejected for TokenMetadata.
            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals: 6,
                mintAuthority: feePayer.address,
                mint: mockMint,
                feePayer,
            });

            const signersForFeePayer = new Set(
                instructions.flatMap(ix =>
                    (ix.accounts ?? [])
                        .filter(
                            (meta): meta is AccountSignerMeta => meta.address === feePayer.address && 'signer' in meta,
                        )
                        .map(meta => meta.signer),
                ),
            );
            expect(signersForFeePayer).toEqual(new Set([feePayer]));
        });

        it('rejects a transfer fee with confidential balances but no confidential transfer fee', async () => {
            token.withConfidentialBalances({ authority: TEST_AUTHORITY }).withTransferFee({
                authority: TEST_AUTHORITY,
                withdrawAuthority: TEST_AUTHORITY,
                feeBasisPoints: 50,
                maximumFee: 1_000n,
            });
            await expect(
                token.buildInstructions({ rpc: mockRpc, decimals: 6, mint: mockMint, feePayer: mockFeePayer }),
            ).rejects.toThrow(/confidential transfer fee/);
        });

        it('rejects a confidential transfer fee without confidential balances', async () => {
            token
                .withConfidentialBalances({ authority: TEST_AUTHORITY })
                .withTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawAuthority: TEST_AUTHORITY,
                    feeBasisPoints: 50,
                    maximumFee: 1_000n,
                })
                .withConfidentialTransferFee({
                    authority: TEST_AUTHORITY,
                    withdrawWithheldAuthorityElGamalPubkey: TEST_AUTHORITY,
                });
            // The builder checks call order only; the extension list itself stays mutable.
            const extensions = token.getExtensions();
            extensions.splice(
                extensions.findIndex(ext => ext.__kind === 'ConfidentialTransferMint'),
                1,
            );
            await expect(
                token.buildInstructions({ rpc: mockRpc, decimals: 6, mint: mockMint, feePayer: mockFeePayer }),
            ).rejects.toThrow(/confidential transfer fee extension needs both/);
        });

        it('rejects confidential mint and burn without confidential balances', async () => {
            token.getExtensions().push({
                __kind: 'ConfidentialMintBurn',
                confidentialSupply: new Uint8Array(64),
                decryptableSupply: new Uint8Array(36),
                supplyElgamalPubkey: TEST_AUTHORITY,
                pendingBurn: new Uint8Array(64),
            } as never);
            await expect(
                token.buildInstructions({ rpc: mockRpc, decimals: 6, mint: mockMint, feePayer: mockFeePayer }),
            ).rejects.toThrow(/confidential mint and burn extension needs confidential balances/);
        });

        it('rejects a non-transferable mint with confidential balances', async () => {
            token.withNonTransferable().withConfidentialBalances({ authority: TEST_AUTHORITY });
            await expect(
                token.buildInstructions({ rpc: mockRpc, decimals: 6, mint: mockMint, feePayer: mockFeePayer }),
            ).rejects.toThrow(/non-transferable mint with confidential balances/);
        });

        it('rejects combining scaled UI amount with interest bearing', async () => {
            token.withScaledUiAmount(TEST_AUTHORITY, 2).withInterestBearing({ authority: TEST_AUTHORITY, rate: 5 });
            await expect(
                token.buildInstructions({ rpc: mockRpc, decimals: 6, mint: mockMint, feePayer: mockFeePayer }),
            ).rejects.toThrow(/cannot be combined/);
        });

        it("uses the fee payer's signer when mintAuthority is another signer object for its address", async () => {
            const feePayer = await generateKeyPairSigner();
            token.withMetadata({
                mintAddress: mockMint.address,
                authority: feePayer.address,
                metadata: TEST_METADATA,
                additionalMetadata: new Map(),
            });

            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals: 6,
                mintAuthority: createNoopSigner(feePayer.address),
                mint: mockMint,
                feePayer,
            });

            const signersForFeePayer = new Set(
                instructions.flatMap(ix =>
                    (ix.accounts ?? [])
                        .filter(
                            (meta): meta is AccountSignerMeta => meta.address === feePayer.address && 'signer' in meta,
                        )
                        .map(meta => meta.signer),
                ),
            );
            expect(signersForFeePayer).toEqual(new Set([feePayer]));
        });

        it("uses the mint authority's signer when the fee payer is a no-op for the same key", async () => {
            const mintAuthority = await generateKeyPairSigner();
            token.withMetadata({
                mintAddress: mockMint.address,
                authority: mintAuthority.address,
                metadata: TEST_METADATA,
                additionalMetadata: new Map(),
            });

            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals: 6,
                mintAuthority,
                mint: mockMint,
                feePayer: createNoopSigner(mintAuthority.address),
            });

            const signersForKey = new Set(
                instructions.flatMap(ix =>
                    (ix.accounts ?? [])
                        .filter(
                            (meta): meta is AccountSignerMeta =>
                                meta.address === mintAuthority.address && 'signer' in meta,
                        )
                        .map(meta => meta.signer),
                ),
            );
            expect(signersForKey).toEqual(new Set([mintAuthority]));
        });

        it('should build instructions for token without extensions', async () => {
            const instructions = await token.buildInstructions({
                rpc: mockRpc,
                decimals: 9,
                mintAuthority: TEST_AUTHORITY,
                mint: mockMint,
                feePayer: mockFeePayer,
            });

            expect(instructions).toHaveLength(2); // create + init (no pre/post init for no extensions)
        });

        describe('scaled UI amount schedule', () => {
            const effectiveTimestamp = 1790072001n;

            const countUpdateMultiplier = (instructions: Awaited<ReturnType<Token['buildInstructions']>>) =>
                instructions.filter(
                    (inst: any) =>
                        inst.programAddress === TOKEN_2022_PROGRAM_ADDRESS &&
                        identifyToken2022Instruction(inst.data) === Token2022Instruction.UpdateMultiplierScaledUiMint,
                ).length;

            it('emits one UpdateMultiplierScaledUiMint as the last instruction when scheduled', async () => {
                const mintAuthority = await generateKeyPairSigner();
                token
                    .withMetadata({
                        mintAddress: mockMint.address,
                        authority: mintAuthority.address,
                        metadata: TEST_METADATA,
                        additionalMetadata: new Map(),
                    })
                    .withScaledUiAmount(mintAuthority.address, 2, effectiveTimestamp, 5);

                const instructions = await token.buildInstructions({
                    rpc: mockRpc,
                    decimals: 6,
                    mintAuthority,
                    mint: mockMint,
                    feePayer: mockFeePayer,
                });

                expect(countUpdateMultiplier(instructions)).toBe(1);
                const parsed = parseUpdateMultiplierScaledUiMintInstruction(
                    instructions[instructions.length - 1] as any,
                );
                expect(parsed.programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS);
                expect(parsed.accounts.mint.address).toBe(mockMint.address);
                expect(parsed.accounts.authority.address).toBe(mintAuthority.address);
                expect((parsed.accounts.authority as any).signer).toBe(mintAuthority);
                expect(parsed.data.multiplier).toBe(5);
                expect(parsed.data.effectiveTimestamp).toBe(effectiveTimestamp);
            });

            it('emits no update when nothing is scheduled', async () => {
                token.withScaledUiAmount(TEST_AUTHORITY, 2, 0, 2);

                const instructions = await token.buildInstructions({
                    rpc: mockRpc,
                    decimals: 6,
                    mintAuthority: TEST_AUTHORITY,
                    mint: mockMint,
                    feePayer: mockFeePayer,
                });

                expect(countUpdateMultiplier(instructions)).toBe(0);
            });

            it('defaults newMultiplier to the multiplier', () => {
                token.withScaledUiAmount(TEST_AUTHORITY, 3);

                const extension: any = token.getExtensions()[0];
                expect(extension.multiplier).toBe(3);
                expect(extension.newMultiplier).toBe(3);
                expect(extension.newMultiplierEffectiveTimestamp).toBe(0n);
            });

            it('signs with the fee payer when it is the scaled UI authority', async () => {
                // A real signer: the mock signer is not recognised as a TransactionSigner by kit
                const feePayer = await generateKeyPairSigner();
                token.withScaledUiAmount(feePayer.address, 2, effectiveTimestamp, 5);

                const instructions = await token.buildInstructions({
                    rpc: mockRpc,
                    decimals: 6,
                    mint: mockMint,
                    feePayer,
                });

                const parsed = parseUpdateMultiplierScaledUiMintInstruction(
                    instructions[instructions.length - 1] as any,
                );
                expect((parsed.accounts.authority as any).signer).toBe(feePayer);
            });

            it('uses a noop signer when the mint authority is an address equal to the scaled UI authority', async () => {
                token.withScaledUiAmount(TEST_AUTHORITY, 2, effectiveTimestamp, 5);

                const instructions = await token.buildInstructions({
                    rpc: mockRpc,
                    decimals: 6,
                    mintAuthority: TEST_AUTHORITY,
                    mint: mockMint,
                    feePayer: mockFeePayer,
                });

                const parsed = parseUpdateMultiplierScaledUiMintInstruction(
                    instructions[instructions.length - 1] as any,
                );
                expect(parsed.accounts.authority.address).toBe(TEST_AUTHORITY);
                expect((parsed.accounts.authority as any).signer?.address).toBe(TEST_AUTHORITY);
            });

            it('throws for a third-party scaled UI authority', async () => {
                const thirdParty = await generateKeyPairSigner();
                token.withScaledUiAmount(thirdParty.address, 2, effectiveTimestamp, 5);

                await expect(
                    token.buildInstructions({
                        rpc: mockRpc,
                        decimals: 6,
                        mint: mockMint,
                        feePayer: mockFeePayer,
                    }),
                ).rejects.toThrow(/scaled UI authority/);
            });

            it('throws for a millisecond timestamp', () => {
                expect(() => token.withScaledUiAmount(TEST_AUTHORITY, 2, BigInt(Date.now()), 5)).toThrow(
                    /milliseconds/,
                );
            });

            it('throws for a new multiplier without a timestamp', () => {
                expect(() => token.withScaledUiAmount(TEST_AUTHORITY, 2, 0, 5)).toThrow(
                    /newMultiplier requires newMultiplierEffectiveTimestamp/,
                );
            });

            it('throws for a negative timestamp', () => {
                expect(() => token.withScaledUiAmount(TEST_AUTHORITY, 2, -1, 5)).toThrow(/non-negative/);
            });
        });
    });

    describe('buildTransaction', () => {
        it('should build a complete transaction', async () => {
            const transaction = await token.buildTransaction({
                rpc: mockRpc,
                decimals: 6,
                mintAuthority: TEST_AUTHORITY,
                mint: mockMint,
                feePayer: mockFeePayer,
            });

            expect(transaction).toBeDefined();
            expect(transaction.version).toBe(0);
            expect(transaction.feePayer.address).toBe(mockFeePayer.address);
            expect(transaction.instructions.length).toBeGreaterThan(0);
        });

        // buildInstructions swaps a no-op fee payer for the real mint authority signer on the same
        // key. The message must carry that same object, or Kit refuses to sign it.
        it("signs when the fee payer is a no-op for the mint authority's key", async () => {
            const [mintAuthority, mint] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
            token.withMetadata({
                mintAddress: mint.address,
                authority: mintAuthority.address,
                metadata: TEST_METADATA,
                additionalMetadata: new Map(),
            });

            const transaction = await token.buildTransaction({
                rpc: mockRpc,
                decimals: 6,
                mintAuthority,
                mint,
                feePayer: createNoopSigner(mintAuthority.address),
            });

            expect(transaction.feePayer).toBe(mintAuthority);
            const signed = await signTransactionMessageWithSigners(transaction);
            assertIsFullySignedTransaction(signed);
            expect(Object.keys(signed.signatures).sort()).toEqual([mintAuthority.address, mint.address].sort());
        });
    });
});

describe('getCreateMintInstructions', () => {
    let mockRpc: Rpc<any>;
    let mockMint: TransactionSigner<string>;
    let mockPayer: TransactionSigner<string>;

    beforeEach(() => {
        mockRpc = createMockRpc();
        mockMint = createMockSigner();
        mockPayer = createMockSigner();
    });

    it('should create mint instructions with default parameters', async () => {
        const instructions = await getCreateMintInstructions({
            rpc: mockRpc,
            mint: mockMint,
            payer: mockPayer,
        });

        expect(instructions).toHaveLength(2);
        expect(instructions[0].programAddress).toBe('11111111111111111111111111111111'); // System program for account creation
        expect(instructions[1].programAddress).toBe(TOKEN_2022_PROGRAM_ADDRESS); // Token program for mint init
    });

    it('should create mint instructions with custom decimals', async () => {
        const instructions = await getCreateMintInstructions({
            rpc: mockRpc,
            decimals: 6,
            mint: mockMint,
            payer: mockPayer,
        });

        expect(instructions).toHaveLength(2);
        expect(instructions[1].data).toBeDefined(); // Should contain decimals in init instruction
    });

    it('should create mint instructions with freeze authority', async () => {
        const freezeAuthority = generateMockAddress() as Address;

        const instructions = await getCreateMintInstructions({
            rpc: mockRpc,
            freezeAuthority,
            mint: mockMint,
            payer: mockPayer,
        });

        expect(instructions).toHaveLength(2);
    });

    it('should create mint instructions with extensions', async () => {
        const extensions = [{ __kind: 'PermanentDelegate' as const, delegate: TEST_AUTHORITY }];

        const instructions = await getCreateMintInstructions({
            rpc: mockRpc,
            extensions,
            mint: mockMint,
            payer: mockPayer,
        });

        expect(instructions).toHaveLength(2);
    });

    it('should use custom program address when provided', async () => {
        const customProgramAddress = generateMockAddress() as Address;

        const instructions = await getCreateMintInstructions({
            rpc: mockRpc,
            mint: mockMint,
            payer: mockPayer,
            programAddress: customProgramAddress,
        });

        expect(instructions).toHaveLength(2);
        expect(instructions[0].programAddress).toBe('11111111111111111111111111111111'); // System program for account creation
        expect(instructions[1].programAddress).toBe(customProgramAddress); // Custom token program for mint init
    });

    it('should reject invalid decimals before fetching rent', async () => {
        const rentSpy = jest.spyOn(
            mockRpc as unknown as { getMinimumBalanceForRentExemption: (space: bigint) => unknown },
            'getMinimumBalanceForRentExemption',
        );

        await expect(
            getCreateMintInstructions({
                rpc: mockRpc,
                decimals: 256,
                mint: mockMint,
                payer: mockPayer,
            }),
        ).rejects.toThrow('Decimals must be an integer between 0 and 255');
        expect(rentSpy).not.toHaveBeenCalled();
    });
});

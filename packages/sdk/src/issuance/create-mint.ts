import type {
    Address,
    Instruction,
    ReadonlyUint8Array,
    Rpc,
    SolanaRpcApiMainnet,
    TransactionSigner,
} from '@solana/kit';
import { assertValidDecimals, type FullTransaction } from '../transaction-util.js';
import { createNoopSigner, some } from '@solana/kit';
import { getCreateAccountInstruction } from '@solana-program/system';
import {
    AccountState,
    getMintSize,
    type Extension,
    type ExtensionArgs,
    extension,
    getInitializeMintInstruction,
    getPreInitializeInstructionsForMintExtensions,
    TOKEN_2022_PROGRAM_ADDRESS,
    getInitializeTokenMetadataInstruction,
    getUpdateMultiplierScaledUiMintInstruction,
} from '@solana-program/token-2022';
import { createUpdateFieldInstruction } from './create-update-field-instruction.js';
import { addressOf, getSharedFeePayerSigner } from '../signers.js';
import { buildFullTransaction } from '../build-transaction.js';

// Anything larger is almost certainly a millisecond timestamp (10^10 s is the year 2286).
const MAX_UNIX_SECONDS_TIMESTAMP = 10_000_000_000n;

/**
 * The issuer's "how is the confidential-transfer extension enabled" setting:
 *   - `'opt-in'` — any holder can permissionlessly configure their own account
 *     (`autoApproveNewAccounts = true`).
 *   - `'whitelist'` — a holder's account must be approved by the confidential
 *     authority before use (`autoApproveNewAccounts = false`).
 *
 * To not enable confidential transfers at all, simply omit
 * {@link Token.withConfidentialBalances} (the extension can't be added after
 * mint creation).
 */
export type ConfidentialApprovePolicy = 'opt-in' | 'whitelist';

export interface ConfidentialBalancesOptions {
    /** Authority allowed to update the config and approve accounts. */
    authority: Address;
    /** Enable setting. Defaults to `'whitelist'`. */
    policy?: ConfidentialApprovePolicy;
    /**
     * Optional auditor ElGamal public key allowed to decode every confidential
     * transfer amount (compliance). Defaults to none.
     */
    auditorElgamalPubkey?: Address | null;
}

export interface ConfidentialMintBurnOptions {
    /**
     * The **supply** ElGamal public key — the encrypted total supply is maintained
     * under it, and it backs the mint/burn equality proof. Produced by
     * `deriveConfidentialKeys({ signer: supplyAuthority })` in
     * `@solana/mosaic-sdk/confidential`, via `getConfidentialMintBurnInit`.
     *
     * The supply authority should be a **dedicated wallet**: key derivation is
     * wallet-only, so any wallet that also holds confidential balances would have
     * the very same key protecting both its balances and this mint's supply.
     */
    supplyElgamalPubkey: Address;
    /**
     * The initial (zero) supply encrypted under the supply **AES** key — the
     * cheap-to-decrypt "decryptable supply". Must be produced by the same supply
     * keys as {@link supplyElgamalPubkey} (see `getConfidentialMintBurnInit`).
     * 36-byte AES ciphertext.
     */
    decryptableSupply: ReadonlyUint8Array;
}

/** Placeholder ciphertexts for extension sizing; the real values are set on-chain by init. */
const EMPTY_ENCRYPTED_BALANCE = new Uint8Array(64);

/**
 * Issuer-facing Confidential Balances configuration accepted by the token templates.
 *
 * The authority is supplied by the template (its own `confidentialBalancesAuthority`
 * input, which defaults to the mint authority), so it is not part of this config.
 */
export type ConfidentialBalancesConfig = Omit<ConfidentialBalancesOptions, 'authority'>;

/**
 * Rejects extension sets that Token-2022 refuses at `InitializeMint` with
 * `InvalidExtensionCombination`, so the caller gets a named error at build time
 * instead of a failed transaction. Mirrors every rule in upstream
 * `ExtensionType::check_for_invalid_mint_extension_combinations`.
 */
function assertValidExtensionCombination(extensions: Extension[]): void {
    const has = (kind: Extension['__kind']) => extensions.some(ext => ext.__kind === kind);
    if (has('ConfidentialTransferFee') && !(has('TransferFeeConfig') && has('ConfidentialTransferMint'))) {
        throw new Error(
            'The confidential transfer fee extension needs both the transfer fee and confidential balances ' +
                'extensions; Token-2022 rejects the mint without them.',
        );
    }
    if (has('TransferFeeConfig') && has('ConfidentialTransferMint') && !has('ConfidentialTransferFee')) {
        throw new Error(
            'A mint with both a transfer fee and confidential balances also needs the confidential transfer fee ' +
                'extension (withConfidentialTransferFee, or enableConfidentialTransferFee on the custom token ' +
                'template); Token-2022 rejects the mint without it.',
        );
    }
    if (has('ConfidentialMintBurn') && !has('ConfidentialTransferMint')) {
        throw new Error(
            'The confidential mint and burn extension needs confidential balances; Token-2022 rejects the mint without it.',
        );
    }
    if (has('ScaledUiAmountConfig') && has('InterestBearingConfig')) {
        throw new Error(
            'The scaled UI amount and interest-bearing extensions cannot be combined; Token-2022 rejects a mint with both.',
        );
    }
    if (has('NonTransferable') && has('ConfidentialTransferMint') && !has('ConfidentialMintBurn')) {
        throw new Error(
            'A non-transferable mint with confidential balances also needs the confidential mint and burn extension; ' +
                'Token-2022 rejects the mint without it.',
        );
    }
}

export class Token {
    private extensions: Extension[] = [];

    getExtensions(): Extension[] {
        return this.extensions;
    }

    withMetadata({
        mintAddress,
        authority,
        metadata,
        additionalMetadata,
    }: {
        mintAddress: Address;
        metadata: {
            name: string;
            symbol: string;
            uri: string;
        };
        authority: Address;
        additionalMetadata: Map<string, string>;
    }): Token {
        const metadataExtensions = createMetadataExtensions({
            mintAddress,
            authority,
            metadata,
            additionalMetadata,
        });
        this.extensions.push(...metadataExtensions);
        return this;
    }

    withPermanentDelegate(authority: Address): Token {
        // A plain literal: since token-2022 0.20 `extension()` returns the
        // `ExtensionArgs` variant (`delegate: Address | HasAddress`), which the
        // decoded `Extension[]` this builder stores cannot hold.
        const permanentDelegateExtension: Extension = { __kind: 'PermanentDelegate', delegate: authority };
        this.extensions.push(permanentDelegateExtension);
        return this;
    }

    withPausable(authority: Address): Token {
        const pausableConfigExtension = extension('PausableConfig', {
            authority: some(authority),
            paused: false,
        });
        this.extensions.push(pausableConfigExtension as Extension);
        return this;
    }

    withPermissionedBurn(authority: Address): Token {
        const permissionedBurnExtension = extension('PermissionedBurn', {
            authority: some(authority),
        });
        this.extensions.push(permissionedBurnExtension as Extension);
        return this;
    }

    withDefaultAccountState(initialStateInitialized: boolean): Token {
        const defaultAccountStateExtension = extension('DefaultAccountState', {
            state: initialStateInitialized ? AccountState.Initialized : AccountState.Frozen,
        });
        this.extensions.push(defaultAccountStateExtension);
        return this;
    }

    /**
     * Adds the ConfidentialTransferMint extension to the mint, enabling
     * confidential (encrypted) balances and transfers.
     *
     * The **policy** is the issuer-facing enable setting:
     *   - `'opt-in'`: any holder can permissionlessly configure their own account
     *     for confidential transfers (`autoApproveNewAccounts = true`).
     *   - `'whitelist'` (the default): a holder's account must be approved by the
     *     confidential authority before it can be used (`autoApproveNewAccounts = false`).
     *
     * An optional **auditor** ElGamal public key lets a designated party decode
     * every confidential transfer amount for compliance.
     *
     * Backwards-compatible: pass a bare `Address` to set the authority with the
     * default (`'whitelist'`, no auditor) policy.
     *
     * @param authorityOrOptions - the confidential authority address, or an
     *   options object `{ authority, policy?, auditorElgamalPubkey? }`.
     */
    withConfidentialBalances(authorityOrOptions: Address | ConfidentialBalancesOptions): Token {
        const options: ConfidentialBalancesOptions =
            typeof authorityOrOptions === 'string' ? { authority: authorityOrOptions } : authorityOrOptions;
        const { authority, policy = 'whitelist', auditorElgamalPubkey = null } = options;

        // Only `'opt-in'` auto-approves new accounts; `'whitelist'` leaves the
        // extension gated, to be enabled later by the authority.
        const confidentialBalancesExtension = extension('ConfidentialTransferMint', {
            authority: some(authority),
            autoApproveNewAccounts: policy === 'opt-in',
            auditorElgamalPubkey: auditorElgamalPubkey ? some(auditorElgamalPubkey) : null,
        });
        this.extensions.push(confidentialBalancesExtension as Extension);
        return this;
    }

    /**
     * Adds the ConfidentialMintBurn extension to the mint, enabling tokens to be
     * minted directly into — and burned from — a confidential balance (the
     * amounts stay encrypted, unlike a plaintext deposit/withdraw).
     *
     * This is a **separate** extension from `ConfidentialTransferMint`, but a
     * mint-burn mint needs **both**: accounts must be confidential-transfer
     * configured to hold the minted balance, so pair this with
     * {@link Token.withConfidentialBalances}.
     *
     * The total supply is maintained as an encrypted (ElGamal) value plus a
     * cheap-to-decrypt AES "decryptable supply", both under the mint's **supply
     * keys** — the wallet-only keys of a dedicated *supply authority* wallet.
     * Derive those keys with `deriveConfidentialKeys` and compute the two init
     * values with `getConfidentialMintBurnInit` from
     * `@solana/mosaic-sdk/confidential` (kept out of this WASM-free module).
     *
     * @param options - `{ supplyElgamalPubkey, decryptableSupply }` for the
     *   initial (zero) supply.
     */
    withConfidentialMintBurn(options: ConfidentialMintBurnOptions): Token {
        // A mint-burn mint needs both extensions; require ConfidentialTransferMint
        // to be enabled first (same prerequisite pattern as withConfidentialTransferFee).
        if (!this.extensions.some(ext => ext.__kind === 'ConfidentialTransferMint')) {
            throw new Error('ConfidentialTransferMint extension must be enabled before adding ConfidentialMintBurn');
        }
        if (options.decryptableSupply.length !== 36) {
            throw new Error(`decryptableSupply must be 36 bytes (got ${options.decryptableSupply.length}).`);
        }
        const confidentialMintBurnExtension: Extract<Extension, { __kind: 'ConfidentialMintBurn' }> = {
            __kind: 'ConfidentialMintBurn',
            // Only `supplyElgamalPubkey` + `decryptableSupply` are sent on-chain
            // (via the init instruction); the ciphertext fields below are the
            // program's own state, zero-filled here purely so the extension
            // encodes to the correct on-chain size. Clone the placeholder per
            // field so the two arrays are not aliased across Token instances.
            confidentialSupply: new Uint8Array(EMPTY_ENCRYPTED_BALANCE),
            // Copy the caller's array so later external mutation can't silently
            // corrupt the extension bytes (length already validated above).
            decryptableSupply: new Uint8Array(options.decryptableSupply),
            supplyElgamalPubkey: options.supplyElgamalPubkey,
            pendingBurn: new Uint8Array(EMPTY_ENCRYPTED_BALANCE),
        };
        this.extensions.push(confidentialMintBurnExtension);
        return this;
    }

    /**
     * Adds the ScaledUiAmount extension to the token.
     *
     * A scheduled change (`newMultiplierEffectiveTimestamp > 0`) is applied at creation with a
     * follow-up `UpdateMultiplierScaledUiMint` instruction, signed by the scaled UI authority.
     * That authority must therefore be the mint authority signer or the fee payer passed to
     * {@link Token.buildInstructions}; otherwise build throws and the change has to be
     * scheduled with `updateMultiplier` after creation. A timestamp at or before the
     * current cluster time takes effect immediately.
     *
     * @param authority - Authority that can update the multiplier
     * @param multiplier - Initial multiplier (default 1)
     * @param newMultiplierEffectiveTimestamp - When `newMultiplier` takes effect, in Unix seconds (0 = no schedule)
     * @param newMultiplier - Scheduled multiplier (defaults to `multiplier`); requires a timestamp when it differs
     * @returns The token builder for chaining
     */
    withScaledUiAmount(
        authority: Address,
        multiplier: number = 1,
        newMultiplierEffectiveTimestamp: bigint | number = 0,
        newMultiplier: number = multiplier,
    ): Token {
        const effectiveTimestamp =
            typeof newMultiplierEffectiveTimestamp === 'number'
                ? BigInt(newMultiplierEffectiveTimestamp)
                : newMultiplierEffectiveTimestamp;
        if (effectiveTimestamp < 0n) {
            throw new Error('newMultiplierEffectiveTimestamp must be a non-negative Unix timestamp in seconds');
        }
        if (effectiveTimestamp > MAX_UNIX_SECONDS_TIMESTAMP) {
            throw new Error(
                `newMultiplierEffectiveTimestamp ${effectiveTimestamp} looks like milliseconds; pass Unix seconds`,
            );
        }
        if (effectiveTimestamp === 0n && newMultiplier !== multiplier) {
            throw new Error('newMultiplier requires newMultiplierEffectiveTimestamp (Unix seconds)');
        }

        const scaledUiAmountExtension = extension('ScaledUiAmountConfig', {
            authority,
            multiplier,
            newMultiplierEffectiveTimestamp: effectiveTimestamp,
            newMultiplier,
        });
        this.extensions.push(scaledUiAmountExtension as Extension);
        return this;
    }

    /**
     * Adds the TransferFee extension to the token.
     * Automatically deducts a fee from every transfer. Fees accumulate in recipient accounts
     * and can be withdrawn by the withdraw authority.
     *
     * @param config - Transfer fee configuration
     * @param config.authority - Authority that can update the fee configuration
     * @param config.withdrawAuthority - Authority that can withdraw withheld fees
     * @param config.feeBasisPoints - Fee in basis points (0-10000, where 10000 = 100%)
     * @param config.maximumFee - Maximum fee amount (in smallest token units)
     *
     * The on-chain fee epochs and withheld amount are set by the program from the cluster, not from this object.
     */
    withTransferFee(config: {
        authority: Address;
        withdrawAuthority: Address;
        feeBasisPoints: number;
        maximumFee: bigint;
    }): Token {
        // Only the two authorities and `newerTransferFee.{transferFeeBasisPoints,maximumFee}` are sent by
        // `getPreInitializeInstructionsForMintExtensions`; the program writes the current `Clock::epoch` into
        // both fee entries. `epoch`, `olderTransferFee` and `withheldAmount` exist only so `getMintSize` can
        // encode the extension; their values are never read.
        // Note for a future fee-update feature: upstream `SetTransferFee` schedules the newer fee at
        // `epoch + 2`, so a UI must say the change takes effect in two epochs.
        const transferFees = {
            epoch: 0n,
            maximumFee: config.maximumFee,
            transferFeeBasisPoints: config.feeBasisPoints,
        };
        // Manually create extension object as `@solana-program/token-2022`'s extension() doesn't support TransferFeeConfig
        const transferFeeExtension = {
            __kind: 'TransferFeeConfig' as const,
            transferFeeConfigAuthority: config.authority,
            withdrawWithheldAuthority: config.withdrawAuthority,
            withheldAmount: 0n,
            newerTransferFee: transferFees,
            olderTransferFee: transferFees,
        };
        this.extensions.push(transferFeeExtension as Extension);
        return this;
    }

    /**
     * Adds the InterestBearing extension to the token.
     * Tokens continuously accrue interest based on a configured rate.
     * Interest is calculated on-chain but displayed cosmetically - no new tokens are minted.
     *
     * @param config - Interest bearing configuration
     * @param config.authority - Authority that can update the interest rate
     * @param config.rate - Interest rate in basis points (e.g., 500 = 5% annual rate)
     *
     * The on-chain timestamps are set by the program from the cluster clock, not from this object.
     */
    withInterestBearing(config: { authority: Address; rate: number }): Token {
        // Only `rateAuthority` and `currentRate` are sent by `getPreInitializeInstructionsForMintExtensions`;
        // the program sets both timestamps from the cluster clock and `preUpdateAverageRate` from the rate.
        // The zeroed fields exist only so `getMintSize` can encode the extension.
        // Manually create extension object as `@solana-program/token-2022`'s extension() doesn't support InterestBearingConfig
        const interestBearingExtension = {
            __kind: 'InterestBearingConfig' as const,
            rateAuthority: config.authority,
            initializationTimestamp: 0n,
            preUpdateAverageRate: 0,
            lastUpdateTimestamp: 0n,
            currentRate: config.rate,
        };
        this.extensions.push(interestBearingExtension as Extension);
        return this;
    }

    /**
     * Adds the NonTransferable extension to the token.
     * Tokens are permanently bound to the account they are minted to (soul-bound).
     * Cannot be transferred, but can be burned or the account can be closed.
     */
    withNonTransferable(): Token {
        // Manually create extension object as `@solana-program/token-2022`'s extension() doesn't support NonTransferable
        const nonTransferableExtension = {
            __kind: 'NonTransferable' as const,
        };
        this.extensions.push(nonTransferableExtension as Extension);
        return this;
    }

    /**
     * Adds the TransferHook extension to the token.
     * Executes custom program logic on every transfer.
     * Requires a deployed program implementing the transfer hook interface.
     *
     * @param config - Transfer hook configuration
     * @param config.authority - Authority that can update the hook program
     * @param config.programId - Address of the transfer hook program
     */
    withTransferHook(config: { authority: Address; programId: Address }): Token {
        // Manually create extension object as `@solana-program/token-2022`'s extension() doesn't support TransferHook
        const transferHookExtension = {
            __kind: 'TransferHook' as const,
            authority: config.authority,
            programId: config.programId,
        };
        this.extensions.push(transferHookExtension as Extension);
        return this;
    }

    /**
     * Adds the Confidential Transfer Fee extension to the token.
     * Enables confidential transfers with fees. Requires both ConfidentialTransferMint
     * and TransferFee extensions to be enabled.
     *
     * @param config - Confidential transfer fee configuration
     * @param config.authority - Authority to set the withdraw withheld authority ElGamal key
     * @param config.withdrawWithheldAuthorityElGamalPubkey - ElGamal public key for encrypted withheld fees
     */
    withConfidentialTransferFee(config: {
        authority: Address;
        withdrawWithheldAuthorityElGamalPubkey: Address;
    }): Token {
        // Check that ConfidentialTransferMint is enabled
        if (!this.extensions.some(ext => ext.__kind === 'ConfidentialTransferMint')) {
            throw new Error('ConfidentialTransferMint extension must be enabled before adding ConfidentialTransferFee');
        }
        // Check that TransferFeeConfig is enabled
        if (!this.extensions.some(ext => ext.__kind === 'TransferFeeConfig')) {
            throw new Error('TransferFeeConfig extension must be enabled before adding ConfidentialTransferFee');
        }
        // Registered as a regular extension so `getMintSize` reserves its space and
        // `getPreInitializeInstructionsForMintExtensions` emits its initializer. Only
        // `authority` and `elgamalPubkey` are sent; the program sets harvest-to-mint and
        // the zero withheld ciphertext itself, so those values exist only for sizing.
        const confidentialTransferFeeExtension = {
            __kind: 'ConfidentialTransferFee' as const,
            authority: some(config.authority),
            elgamalPubkey: config.withdrawWithheldAuthorityElGamalPubkey,
            harvestToMintEnabled: true,
            withheldAmount: new Uint8Array(64),
        } as Extension;
        // A repeat call replaces the config rather than adding a second entry, which would
        // oversize the mint and emit a second initializer that fails on chain.
        const existing = this.extensions.findIndex(ext => ext.__kind === 'ConfidentialTransferFee');
        if (existing === -1) {
            this.extensions.push(confidentialTransferFeeExtension);
        } else {
            this.extensions[existing] = confidentialTransferFeeExtension;
        }
        return this;
    }

    async buildInstructions(args: {
        rpc: Rpc<SolanaRpcApiMainnet>;
        decimals: number;
        mintAuthority?: Address | TransactionSigner<string>; // defaults to feePayer
        freezeAuthority?: Address; // default to feePayer
        mint: TransactionSigner<string>;
        feePayer: TransactionSigner<string>;
    }): Promise<Instruction[]> {
        return (await this.buildInstructionsAndFeePayer(args)).instructions;
    }

    /**
     * The mint's instructions together with the fee payer signer they were built for. Resolving
     * the shared signer once, here, is what keeps a transaction's fee payer and the signer its
     * instructions carry for that key the same object.
     */
    private async buildInstructionsAndFeePayer({
        rpc,
        decimals,
        mintAuthority: mintAuthorityInput,
        freezeAuthority,
        mint,
        feePayer: feePayerInput,
    }: {
        rpc: Rpc<SolanaRpcApiMainnet>;
        decimals: number;
        mintAuthority?: Address | TransactionSigner<string>; // defaults to feePayer
        freezeAuthority?: Address; // default to feePayer
        mint: TransactionSigner<string>;
        feePayer: TransactionSigner<string>;
    }): Promise<{ instructions: Instruction[]; feePayer: TransactionSigner<string> }> {
        assertValidExtensionCombination(this.extensions);
        // A mint authority with the fee payer's address is the fee payer, whether given as
        // a bare address or as a different signer object for the same key. Both roles use
        // one shared signer (the real one when the other is a no-op), so the metadata init
        // can sign with it and the transaction never holds two signer objects for one
        // address. A distinct bare address stays an address, so the TokenMetadata guard
        // below still rejects it.
        const shared =
            mintAuthorityInput === undefined ? undefined : getSharedFeePayerSigner(feePayerInput, mintAuthorityInput);
        const feePayer = shared ?? feePayerInput;
        const mintAuthority = shared ?? mintAuthorityInput;
        // Get instructions for creating and initializing the mint account
        const mintAuthorityAddress = mintAuthority ? addressOf(mintAuthority) : feePayer.address;
        const [createMintAccountInstruction, initMintInstruction] = await getCreateMintInstructions({
            rpc: rpc,
            decimals,
            // For empty extension arrays, we need to pass undefined to ensure we get the proper space calculation
            // Ref: https://github.com/solana-program/token-2022/blob/4adc1409eb4fd2c5fc3583a58e46c41f1d113176/clients/js/test/getMintSize.test.ts#L10
            extensions: this.extensions.length > 0 ? this.extensions : undefined,
            mintAuthority: mintAuthorityAddress,
            freezeAuthority: freezeAuthority ?? feePayer.address,
            mint: mint,
            payer: feePayer,
            programAddress: TOKEN_2022_PROGRAM_ADDRESS,
        });
        const preInitializeInstructions = this.extensions.flatMap(ext =>
            getPreInitializeInstructionsForMintExtensions(mint.address, [ext]),
        );

        // TODO: Add other post-initialize instructions as needed like for transfer hooks
        if (
            this.extensions.some(ext => ext.__kind === 'TokenMetadata') &&
            mintAuthority &&
            typeof mintAuthority === 'string'
        ) {
            throw new Error(
                'mintAuthority must be a TransactionSigner<string> (or undefined) when TokenMetadata extension is present.',
            );
        }

        const additionalMetadataInstructions: Instruction[] = [];
        const tokenMetadataExt = this.extensions.find(ext => ext.__kind === 'TokenMetadata');
        if (tokenMetadataExt && tokenMetadataExt.__kind === 'TokenMetadata') {
            for (const [key, value] of tokenMetadataExt.additionalMetadata?.entries() ?? []) {
                additionalMetadataInstructions.push(
                    createUpdateFieldInstruction({
                        programAddress: TOKEN_2022_PROGRAM_ADDRESS,
                        metadata: mint.address,
                        updateAuthority: mintAuthorityAddress,
                        field: key,
                        value: value,
                    }),
                );
            }
        }

        const postInitializeInstructions = this.extensions.flatMap(ext =>
            ext.__kind === 'TokenMetadata'
                ? [
                      getInitializeTokenMetadataInstruction({
                          metadata: mint.address,
                          mint: mint.address,
                          mintAuthority: (mintAuthority as TransactionSigner<string>) ?? feePayer, // safe to cast b/c we handle error case above
                          name: ext.name,
                          symbol: ext.symbol,
                          uri: ext.uri,
                          updateAuthority:
                              ext.updateAuthority.__option === 'Some'
                                  ? ext.updateAuthority.value
                                  : mintAuthorityAddress,
                      }),
                      ...additionalMetadataInstructions,
                  ]
                : [],
        );

        // The ScaledUiAmount initializer only takes the initial multiplier, so a scheduled
        // change has to be applied with a separate UpdateMultiplier after the mint exists.
        const scaledUiAmountExt = this.extensions.find(ext => ext.__kind === 'ScaledUiAmountConfig');
        if (
            scaledUiAmountExt &&
            scaledUiAmountExt.__kind === 'ScaledUiAmountConfig' &&
            scaledUiAmountExt.newMultiplierEffectiveTimestamp > 0n
        ) {
            const scaledUiAuthority = scaledUiAmountExt.authority;
            let scaledUiSigner: TransactionSigner<string>;
            if (mintAuthority && typeof mintAuthority !== 'string' && mintAuthority.address === scaledUiAuthority) {
                scaledUiSigner = mintAuthority;
            } else if (feePayer.address === scaledUiAuthority) {
                scaledUiSigner = feePayer;
            } else if (mintAuthority === scaledUiAuthority) {
                // Multi-signer flow: the mint authority co-signs externally
                scaledUiSigner = createNoopSigner(scaledUiAuthority);
            } else {
                throw new Error(
                    `Scheduling a scaled UI multiplier change at creation requires the scaled UI authority (${scaledUiAuthority}) to be the mint authority or fee payer; call updateMultiplier separately after creation instead.`,
                );
            }
            postInitializeInstructions.push(
                getUpdateMultiplierScaledUiMintInstruction(
                    {
                        mint: mint.address,
                        authority: scaledUiSigner,
                        multiplier: scaledUiAmountExt.newMultiplier,
                        effectiveTimestamp: scaledUiAmountExt.newMultiplierEffectiveTimestamp,
                    },
                    { programAddress: TOKEN_2022_PROGRAM_ADDRESS },
                ),
            );
        }

        return {
            instructions: [
                createMintAccountInstruction,
                ...preInitializeInstructions,
                initMintInstruction,
                ...postInitializeInstructions,
            ],
            feePayer,
        };
    }

    async buildTransaction({
        rpc,
        decimals,
        mintAuthority,
        freezeAuthority,
        mint,
        feePayer,
    }: {
        rpc: Rpc<SolanaRpcApiMainnet>;
        decimals: number;
        mintAuthority?: Address | TransactionSigner<string>;
        freezeAuthority?: Address;
        mint: TransactionSigner<string>;
        feePayer: TransactionSigner<string>;
    }): Promise<FullTransaction> {
        // The message's fee payer must be the signer object the instructions carry for that key, or
        // Kit refuses to sign, so take it from the same call that built them.
        const { instructions, feePayer: feePayerSigner } = await this.buildInstructionsAndFeePayer({
            rpc,
            decimals,
            mintAuthority,
            freezeAuthority,
            mint,
            feePayer,
        });

        return buildFullTransaction(rpc, feePayerSigner, instructions);
    }
}

/**
 * Generates instructions for creating and initializing a new token mint
 * @param input Configuration parameters for mint creation
 * @returns Array of instructions for creating and initializing the mint
 */
export const getCreateMintInstructions = async (input: {
    rpc: Rpc<SolanaRpcApiMainnet>;
    decimals?: number;
    extensions?: ExtensionArgs[];
    freezeAuthority?: Address;
    mintAuthority?: Address;
    mint: TransactionSigner<string>;
    payer: TransactionSigner<string>;
    programAddress?: Address;
}): Promise<Instruction<string>[]> => {
    assertValidDecimals(input.decimals ?? 0);

    // Calculate required space for mint account including extensions
    const space = getMintSize(input.extensions);

    const postInitializeExtensions: Extension['__kind'][] = ['TokenMetadata'];

    // Calculate space excluding post-initialization extensions
    const spaceWithoutPostInitializeExtensions = input.extensions
        ? getMintSize(input.extensions.filter(e => !postInitializeExtensions.includes(e.__kind)))
        : space;

    // Get minimum rent-exempt balance
    const rent = await input.rpc.getMinimumBalanceForRentExemption(BigInt(space)).send();

    // Return create account and initialize mint instructions
    return [
        getCreateAccountInstruction({
            payer: input.payer,
            newAccount: input.mint,
            lamports: rent,
            space: spaceWithoutPostInitializeExtensions,
            programAddress: input.programAddress ?? TOKEN_2022_PROGRAM_ADDRESS,
        }),
        getInitializeMintInstruction(
            {
                mint: input.mint.address,
                decimals: input.decimals ?? 0,
                freezeAuthority: input.freezeAuthority,
                mintAuthority: input.mintAuthority ?? input.payer.address,
            },
            {
                programAddress: input.programAddress ?? TOKEN_2022_PROGRAM_ADDRESS,
            },
        ),
    ];
};

const createMetadataExtensions = ({
    mintAddress,
    authority,
    metadata,
    additionalMetadata,
}: {
    mintAddress: Address;
    metadata: {
        name: string;
        symbol: string;
        uri: string;
    };
    authority: Address;
    additionalMetadata: Map<string, string>;
}): Extension[] => {
    const metadataPointer = extension('MetadataPointer', {
        metadataAddress: some(mintAddress),
        authority: some(authority),
    });

    const metadataExtensionData = extension('TokenMetadata', {
        updateAuthority: some(authority),
        mint: mintAddress,
        name: metadata.name,
        symbol: metadata.symbol,
        uri: metadata.uri,
        additionalMetadata: additionalMetadata,
    });

    return [metadataPointer, metadataExtensionData] as [Extension, Extension];
};

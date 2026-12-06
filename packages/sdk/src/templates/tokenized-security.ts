import { Token } from '../issuance/index.js';
import type { ConfidentialBalancesConfig } from '../issuance/create-mint.js';
import type { Rpc, Address, SolanaRpcApi, TransactionSigner } from '@solana/kit';
import type { FullTransaction } from '../transaction-util.js';
import { createNoopSigner } from '@solana/kit';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import { Mode } from '@solana/token-acl-gate-sdk';
import { ABL_PROGRAM_ID } from '../abl/utils.js';
import { getCreateConfigInstructions } from '../token-acl/create-config.js';
import { getSetGatingProgramInstructions } from '../token-acl/set-gating-program.js';
import { getEnablePermissionlessThawInstructions } from '../token-acl/enable-permissionless-thaw.js';
import { getCreateListInstructions } from '../abl/list.js';
import { getSetExtraMetasInstructions } from '../abl/set-extra-metas.js';
import { resolveFeePayerAndAuthority } from '../signers.js';
import { buildFullTransaction } from '../build-transaction.js';

/**
 * Creates a transaction to initialize a new tokenized security mint on Solana.
 * Matches the stablecoin template extensions, plus Scaled UI Amount, Permissioned Burn and,
 * when `enableTransferHook` is set, Transfer Hook.
 */
export const createTokenizedSecurityInitTransaction = async (
    rpc: Rpc<SolanaRpcApi>,
    name: string,
    symbol: string,
    decimals: number,
    uri: string,
    mintAuthority: Address | TransactionSigner<string>,
    mint: Address | TransactionSigner<string>,
    feePayer: Address | TransactionSigner<string>,
    freezeAuthority?: Address,
    options?: {
        aclMode?: 'allowlist' | 'blocklist';
        metadataAuthority?: Address;
        pausableAuthority?: Address;
        confidentialBalancesAuthority?: Address;
        permanentDelegateAuthority?: Address;
        permissionedBurnAuthority?: Address;
        enableSrfc37?: boolean;
        // Confidential Balances policy / auditor.
        confidentialBalances?: ConfidentialBalancesConfig;
        // A scheduled change (timestamp in Unix seconds) is applied at creation, so
        // `authority` must then be left unset or equal the mint authority.
        scaledUiAmount?: {
            authority?: Address;
            multiplier?: number;
            newMultiplierEffectiveTimestamp?: bigint | number;
            newMultiplier?: number;
        };
        // Transfer Hook configuration. Not added unless `enableTransferHook` is set. Omitting
        // transferHookProgramId initializes the extension inactive (no hook program); the
        // authority can set one later via UpdateTransferHook.
        enableTransferHook?: boolean;
        transferHookAuthority?: Address;
        transferHookProgramId?: Address;
    },
): Promise<FullTransaction> => {
    const mintSigner = typeof mint === 'string' ? createNoopSigner(mint) : mint;
    const { feePayerSigner, authoritySigner: mintAuthoritySigner } = resolveFeePayerAndAuthority(
        feePayer,
        mintAuthority,
    );
    const mintAuthorityAddress = typeof mintAuthority === 'string' ? mintAuthority : mintAuthority.address;

    const aclMode = options?.aclMode ?? 'blocklist';
    const useSrfc37 = options?.enableSrfc37 ?? false;
    const metadataAuthority = options?.metadataAuthority || mintAuthorityAddress;
    const pausableAuthority = options?.pausableAuthority || mintAuthorityAddress;
    const confidentialBalancesAuthority = options?.confidentialBalancesAuthority || mintAuthorityAddress;
    const permanentDelegateAuthority = options?.permanentDelegateAuthority || mintAuthorityAddress;
    const permissionedBurnAuthority = options?.permissionedBurnAuthority || mintAuthorityAddress;

    let tokenBuilder = new Token()
        .withMetadata({
            mintAddress: mintSigner.address,
            authority: metadataAuthority,
            metadata: {
                name,
                symbol,
                uri,
            },
            additionalMetadata: new Map(),
        })
        .withPausable(pausableAuthority)
        // Blocklist mints are born Initialized: accounts are usable by default and only
        // blocked wallets get frozen. Allowlist mints are born Frozen, so membership is what
        // unlocks an account via permissionless thaw.
        .withDefaultAccountState(aclMode === 'blocklist' || !useSrfc37)
        .withConfidentialBalances({
            authority: confidentialBalancesAuthority,
            ...options?.confidentialBalances,
        })
        .withPermanentDelegate(permanentDelegateAuthority)
        .withPermissionedBurn(permissionedBurnAuthority);

    // Add Scaled UI Amount extension
    tokenBuilder = tokenBuilder.withScaledUiAmount(
        options?.scaledUiAmount?.authority || mintAuthorityAddress,
        options?.scaledUiAmount?.multiplier ?? 1,
        options?.scaledUiAmount?.newMultiplierEffectiveTimestamp ?? 0n,
        options?.scaledUiAmount?.newMultiplier ?? options?.scaledUiAmount?.multiplier ?? 1,
    );

    // Add Transfer Hook extension. If transferHookProgramId is omitted, initialize it with the
    // all-zero address, which Token-2022 stores as None: the mint reserves TransferHook space
    // and can adopt a hook program later without recreating the mint. InitializeTransferHook
    // needs no authority signature, so any authority Address works here.
    if (options?.enableTransferHook) {
        tokenBuilder = tokenBuilder.withTransferHook({
            authority: options.transferHookAuthority || mintAuthorityAddress,
            programId: options.transferHookProgramId ?? SYSTEM_PROGRAM_ADDRESS,
        });
    }

    const instructions = await tokenBuilder.buildInstructions({
        rpc,
        decimals,
        // The raw input, not mintAuthoritySigner: buildInstructions resolves a fee-payer-address
        // authority itself, and must still see a distinct bare address to reject it under TokenMetadata.
        mintAuthority,
        // On the sRFC-37 path the freeze authority MUST be the mint authority: the
        // Token-ACL `create_config` instruction requires the mint's current freeze
        // authority to equal its signer (the mint authority) and then reassigns it to
        // the config PDA itself. Pre-setting it to anything else (e.g. the program id)
        // fails create_config with InvalidAuthority.
        freezeAuthority: useSrfc37 ? mintAuthorityAddress : freezeAuthority,
        mint: mintSigner,
        feePayer: feePayerSigner,
    });

    if (!useSrfc37) {
        return buildFullTransaction(rpc, feePayerSigner, instructions);
    }

    // The on-chain authority for Token-ACL/ABL setup stays the mint authority so the
    // derived config/list PDAs are keyed off custody and later custody-signed
    // mutations (addToList, thaw) succeed. Account creation is funded by the fee
    // payer via `payer`, allowing a sponsored (e.g. Kora) deploy where feePayer !== mintAuthority.
    const { instructions: createConfigInstructions } = await getCreateConfigInstructions({
        authority: mintAuthoritySigner,
        payer: feePayerSigner,
        mint: mintSigner.address,
        gatingProgram: ABL_PROGRAM_ID,
    });

    const setGatingProgramInstructions = await getSetGatingProgramInstructions({
        authority: mintAuthoritySigner,
        mint: mintSigner.address,
        gatingProgram: ABL_PROGRAM_ID,
    });

    const enablePermissionlessThawInstructions = await getEnablePermissionlessThawInstructions({
        authority: mintAuthoritySigner,
        mint: mintSigner.address,
    });

    const { instructions: createListInstructions, listConfig } = await getCreateListInstructions({
        authority: mintAuthoritySigner,
        payer: feePayerSigner,
        mint: mintSigner.address,
        mode: aclMode === 'allowlist' ? Mode.Allow : Mode.Block,
    });

    const setExtraMetasInstructions = await getSetExtraMetasInstructions({
        authority: mintAuthoritySigner,
        payer: feePayerSigner,
        mint: mintSigner.address,
        addresses: [listConfig],
    });

    instructions.push(...createConfigInstructions);
    instructions.push(...setGatingProgramInstructions);
    instructions.push(...enablePermissionlessThawInstructions);
    instructions.push(...createListInstructions);
    instructions.push(...setExtraMetasInstructions);

    return buildFullTransaction(rpc, feePayerSigner, instructions);
};

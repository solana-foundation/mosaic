import { type Address, type Commitment, fetchEncodedAccount, type Rpc, type SolanaRpcApi } from '@solana/kit';
import { TOKEN_2022_PROGRAM_ADDRESS, decodeMint } from '@solana-program/token-2022';
import type {
    AclMode,
    InterestBearingInfo,
    ScaledUiAmountInfo,
    TokenAuthorities,
    TokenDashboardData,
    TokenExtension,
    TokenInspectionResult,
    TokenMetadata,
    TokenSupplyInfo,
    TokenType,
    TransferFeeInfo,
    TransferHookInfo,
} from './types.js';
import { TOKEN_ACL_PROGRAM_ID } from '../token-acl/index.js';

// Token-2022 encodes an unset OptionalNonZeroPubkey as the all-zero key, which the generated
// decoder returns as this address rather than `None`
const ZERO_ADDRESS = '11111111111111111111111111111111';

function optionalNonZeroAddress(address: Address): Address | null {
    return address === ZERO_ADDRESS ? null : address;
}

const STABLECOIN_EXTENSIONS = [
    'TokenMetadata',
    'PermanentDelegate',
    'DefaultAccountState',
    'ConfidentialTransferMint',
    'PausableConfig',
];

const ARCADE_TOKEN_EXTENSIONS = ['TokenMetadata', 'PermanentDelegate', 'DefaultAccountState', 'PausableConfig'];

const TOKENIZED_SECURITY_EXTENSIONS = ['TokenMetadata', 'PermanentDelegate', 'DefaultAccountState', 'PausableConfig'];

const MMF_EXTENSIONS = ['TokenMetadata', 'PermanentDelegate', 'DefaultAccountState', 'TransferHook', 'PausableConfig'];

export const TOKEN_TYPE_LABELS: Record<TokenType, string> = {
    stablecoin: 'Stablecoin',
    'arcade-token': 'Arcade Token',
    'tokenized-security': 'Tokenized Security',
    mmf: 'Money Market Fund',
    unknown: 'Unknown',
};

// The stablecoin/arcade required sets are subsets of what the tokenized-security
// and mmf templates create, so the richer templates' distinguishing extensions
// must act as disqualifiers — otherwise a tokenized security also reads as a
// stablecoin (and an mmf as an arcade token). Confidential balances stay out of
// the mmf list: the mmf template adds them optionally (`enableConfidential`).
const NOT_STABLECOIN_EXTENSIONS = ['ScaledUiAmountConfig', 'PermissionedBurn', 'TransferHook'];
const NOT_ARCADE_TOKEN_EXTENSIONS = [
    'ConfidentialTransferMint',
    'ScaledUiAmountConfig',
    'PermissionedBurn',
    'TransferHook',
];
const NOT_MMF_EXTENSIONS = ['ScaledUiAmountConfig', 'PermissionedBurn'];

function satisfiesStablecoinPatternInternal(extensionNames: string[]): boolean {
    return (
        STABLECOIN_EXTENSIONS.every(ext => extensionNames.includes(ext)) &&
        !NOT_STABLECOIN_EXTENSIONS.some(ext => extensionNames.includes(ext))
    );
}

export function satisfiesStablecoinPattern(extensions: TokenExtension[]): boolean {
    const extensionNames = extensions.map(ext => ext.name);
    return satisfiesStablecoinPatternInternal(extensionNames);
}

function satisfiesArcadeTokenPatternInternal(extensionNames: string[]): boolean {
    return (
        ARCADE_TOKEN_EXTENSIONS.every(ext => extensionNames.includes(ext)) &&
        !NOT_ARCADE_TOKEN_EXTENSIONS.some(ext => extensionNames.includes(ext))
    );
}

export function satisfiesArcadeTokenPattern(extensions: TokenExtension[]): boolean {
    const extensionNames = extensions.map(ext => ext.name);
    return satisfiesArcadeTokenPatternInternal(extensionNames);
}

function satisfiesSecurityTokenPatternInternal(extensionNames: string[]): boolean {
    return (
        TOKENIZED_SECURITY_EXTENSIONS.every(ext => extensionNames.includes(ext)) &&
        extensionNames.includes('ScaledUiAmountConfig')
    );
}

export function satisfiesSecurityTokenPattern(extensions: TokenExtension[]): boolean {
    const extensionNames = extensions.map(ext => ext.name);
    return satisfiesSecurityTokenPatternInternal(extensionNames);
}

function satisfiesMmfPatternInternal(extensionNames: string[]): boolean {
    return (
        MMF_EXTENSIONS.every(ext => extensionNames.includes(ext)) &&
        !NOT_MMF_EXTENSIONS.some(ext => extensionNames.includes(ext))
    );
}

export function satisfiesMmfPattern(extensions: TokenExtension[]): boolean {
    const extensionNames = extensions.map(ext => ext.name);
    return satisfiesMmfPatternInternal(extensionNames);
}

export function detectTokenPatterns(extensions: TokenExtension[]): TokenType[] {
    const extensionNames = extensions.map(ext => ext.name);
    const matches: TokenType[] = [];

    if (satisfiesSecurityTokenPatternInternal(extensionNames)) {
        matches.push('tokenized-security');
    }
    if (satisfiesMmfPatternInternal(extensionNames)) {
        matches.push('mmf');
    }
    if (satisfiesStablecoinPatternInternal(extensionNames)) {
        matches.push('stablecoin');
    }
    if (satisfiesArcadeTokenPatternInternal(extensionNames)) {
        matches.push('arcade-token');
    }

    return matches.length > 0 ? matches : ['unknown'];
}

export async function inspectToken(
    rpc: Rpc<SolanaRpcApi>,
    mintAddress: Address,
    commitment: Commitment = 'confirmed',
): Promise<TokenInspectionResult> {
    // Fetch the mint account
    const encodedAccount = await fetchEncodedAccount(rpc, mintAddress, {
        commitment,
    });

    if (!encodedAccount.exists) {
        throw new Error(`Mint account not found at address: ${mintAddress}`);
    }

    // Check if this is a Token or Token-2022 mint
    const isToken2022 = encodedAccount.programAddress === TOKEN_2022_PROGRAM_ADDRESS;

    if (!isToken2022) {
        throw new Error(`Invalid mint account. Program owner: ${encodedAccount.programAddress}`);
    }

    // Decode mint data
    const decodedMint = decodeMint(encodedAccount);

    // Extract basic supply information
    const supplyInfo: TokenSupplyInfo = {
        supply: decodedMint.data.supply,
        decimals: decodedMint.data.decimals,
        isInitialized: decodedMint.data.isInitialized,
    };

    // Initialize authorities with basic ones from mint
    const authorities: TokenAuthorities = {
        mintAuthority:
            decodedMint.data.mintAuthority?.__option === 'Some' ? decodedMint.data.mintAuthority.value : null,
        freezeAuthority:
            decodedMint.data.freezeAuthority?.__option === 'Some' ? decodedMint.data.freezeAuthority.value : null,
    };

    const extensions: TokenExtension[] = [];
    let metadata: TokenMetadata | undefined;
    let isPausable = false;
    let aclMode: AclMode = 'none';
    let enableSrfc37 = false;
    let scaledUiAmount: ScaledUiAmountInfo | undefined;
    let transferFee: TransferFeeInfo | undefined;
    let interestBearing: InterestBearingInfo | undefined;
    let transferHook: TransferHookInfo | undefined;

    if (decodedMint.data.extensions?.__option === 'Some') {
        for (const ext of decodedMint.data.extensions.value) {
            if (!ext.__kind) continue;

            const extensionDetails: Record<string, unknown> = {};

            switch (ext.__kind) {
                case 'TokenMetadata':
                    // Extract metadata and metadata authority
                    metadata = {
                        name: ext.name,
                        symbol: ext.symbol,
                        uri: ext.uri,
                        updateAuthority: ext.updateAuthority?.__option === 'Some' ? ext.updateAuthority.value : null,
                    };

                    // Set metadata authority
                    authorities.metadataAuthority = metadata.updateAuthority;
                    authorities.updateAuthority = metadata.updateAuthority;

                    // Add additional metadata if present
                    if (ext.additionalMetadata && ext.additionalMetadata.size > 0) {
                        metadata.additionalMetadata = new Map();
                        for (const [key, value] of ext.additionalMetadata.entries()) {
                            metadata.additionalMetadata.set(key, value);
                        }
                    }

                    extensions.push({
                        name: 'TokenMetadata',
                        details: { ...metadata },
                    });
                    break;

                case 'DefaultAccountState':
                    extensionDetails.state = ext.state;

                    // Determine ACL mode based on state
                    // AccountState is likely an enum, so we need to check its string representation
                    const stateStr = String(ext.state);
                    if (stateStr === 'Frozen' || stateStr === '2') {
                        aclMode = 'allowlist'; // Frozen by default = allowlist
                    } else if (stateStr === 'Initialized' || stateStr === '1') {
                        aclMode = 'blocklist'; // Initialized by default = blocklist
                    }

                    extensions.push({
                        name: 'DefaultAccountState',
                        details: extensionDetails,
                    });
                    break;

                case 'PermanentDelegate':
                    if (ext.delegate) {
                        authorities.permanentDelegate = ext.delegate;
                        authorities.permanentDelegateAuthority = ext.delegate;
                        extensionDetails.delegate = ext.delegate;
                    }
                    extensions.push({
                        name: 'PermanentDelegate',
                        details: extensionDetails,
                    });
                    break;

                case 'ConfidentialTransferMint':
                    const confidentialAuthority = ext.authority?.__option === 'Some' ? ext.authority.value : null;

                    authorities.confidentialBalancesAuthority = confidentialAuthority;
                    extensionDetails.authority = confidentialAuthority;
                    extensionDetails.autoApproveNewAccounts = ext.autoApproveNewAccounts;
                    extensionDetails.auditorElgamalPubkey =
                        ext.auditorElgamalPubkey?.__option === 'Some' ? ext.auditorElgamalPubkey.value : null;

                    extensions.push({
                        name: 'ConfidentialTransferMint',
                        details: extensionDetails,
                    });
                    break;

                case 'PausableConfig':
                    const pausableAuthority = ext.authority?.__option === 'Some' ? ext.authority.value : null;

                    authorities.pausableAuthority = pausableAuthority;
                    extensionDetails.authority = pausableAuthority;
                    extensionDetails.paused = ext.paused;
                    isPausable = true;

                    extensions.push({
                        name: 'PausableConfig',
                        details: extensionDetails,
                    });
                    break;

                case 'PermissionedBurn': {
                    const permissionedBurnAuthority = ext.authority?.__option === 'Some' ? ext.authority.value : null;

                    authorities.permissionedBurnAuthority = permissionedBurnAuthority;
                    extensionDetails.authority = permissionedBurnAuthority;

                    extensions.push({
                        name: 'PermissionedBurn',
                        details: extensionDetails,
                    });
                    break;
                }

                case 'ScaledUiAmountConfig': {
                    const scaledUiAmountAuthority = optionalNonZeroAddress(ext.authority);

                    authorities.scaledUiAmountAuthority = scaledUiAmountAuthority;
                    extensionDetails.authority = scaledUiAmountAuthority;
                    extensionDetails.multiplier = ext.multiplier;
                    extensionDetails.newMultiplier = ext.newMultiplier;
                    extensionDetails.newMultiplierEffectiveTimestamp = ext.newMultiplierEffectiveTimestamp;
                    extensions.push({
                        name: 'ScaledUiAmountConfig',
                        details: extensionDetails,
                    });
                    scaledUiAmount = {
                        enabled: true,
                        multiplier: ext.multiplier,
                        authority: scaledUiAmountAuthority,
                        newMultiplier: ext.newMultiplier,
                        newMultiplierEffectiveTimestamp: ext.newMultiplierEffectiveTimestamp,
                    };
                    break;
                }

                case 'TransferFeeConfig': {
                    // Authorities decode as plain `Address` here (OptionalNonZeroPubkey), not `Option`
                    const feeAuthority = optionalNonZeroAddress(ext.transferFeeConfigAuthority);
                    const withdrawAuthority = optionalNonZeroAddress(ext.withdrawWithheldAuthority);
                    if (feeAuthority) {
                        extensionDetails.authority = feeAuthority;
                    }
                    if (withdrawAuthority) {
                        extensionDetails.withdrawAuthority = withdrawAuthority;
                    }
                    const olderTransferFee = {
                        epoch: ext.olderTransferFee.epoch,
                        transferFeeBasisPoints: ext.olderTransferFee.transferFeeBasisPoints,
                        maximumFee: ext.olderTransferFee.maximumFee,
                    };
                    const newerTransferFee = {
                        epoch: ext.newerTransferFee.epoch,
                        transferFeeBasisPoints: ext.newerTransferFee.transferFeeBasisPoints,
                        maximumFee: ext.newerTransferFee.maximumFee,
                    };
                    // A `SetTransferFee` only takes effect two epochs later, so the newer entry
                    // may still be pending: the program charges it from its epoch, the older one before
                    const { epoch: currentEpoch } = await rpc.getEpochInfo({ commitment }).send();
                    const activeTransferFee =
                        currentEpoch >= newerTransferFee.epoch ? newerTransferFee : olderTransferFee;
                    extensionDetails.transferFeeBasisPoints = activeTransferFee.transferFeeBasisPoints;
                    extensionDetails.maximumFee = activeTransferFee.maximumFee;
                    extensionDetails.currentEpoch = currentEpoch;
                    extensionDetails.newerTransferFee = newerTransferFee;
                    extensionDetails.olderTransferFee = olderTransferFee;
                    extensionDetails.withheldAmount = ext.withheldAmount;
                    extensions.push({
                        name: 'TransferFeeConfig',
                        details: extensionDetails,
                    });
                    transferFee = {
                        transferFeeBasisPoints: activeTransferFee.transferFeeBasisPoints,
                        maximumFee: activeTransferFee.maximumFee,
                        currentEpoch,
                        newerTransferFee: { ...newerTransferFee },
                        olderTransferFee: { ...olderTransferFee },
                        withheldAmount: ext.withheldAmount,
                        authority: feeAuthority,
                        withdrawAuthority,
                    };
                    break;
                }

                case 'InterestBearingConfig': {
                    // Rates are in basis points; timestamps are Unix seconds
                    const rateAuthority = optionalNonZeroAddress(ext.rateAuthority);
                    extensionDetails.rateAuthority = rateAuthority;
                    extensionDetails.currentRate = ext.currentRate;
                    extensionDetails.preUpdateAverageRate = ext.preUpdateAverageRate;
                    extensionDetails.initializationTimestamp = ext.initializationTimestamp;
                    extensionDetails.lastUpdateTimestamp = ext.lastUpdateTimestamp;
                    extensions.push({
                        name: 'InterestBearingConfig',
                        details: extensionDetails,
                    });
                    interestBearing = {
                        currentRate: ext.currentRate,
                        preUpdateAverageRate: ext.preUpdateAverageRate,
                        initializationTimestamp: ext.initializationTimestamp,
                        lastUpdateTimestamp: ext.lastUpdateTimestamp,
                        rateAuthority,
                    };
                    break;
                }

                case 'TransferHook': {
                    // Both fields are OptionalNonZeroPubkey: the all-zero program id is an inactive hook
                    const hookAuthority = optionalNonZeroAddress(ext.authority);
                    const hookProgramId = optionalNonZeroAddress(ext.programId);
                    authorities.transferHookAuthority = hookAuthority;
                    extensionDetails.authority = hookAuthority;
                    extensionDetails.programId = hookProgramId;
                    extensions.push({
                        name: 'TransferHook',
                        details: extensionDetails,
                    });
                    transferHook = { programId: hookProgramId, authority: hookAuthority };
                    break;
                }

                case 'MetadataPointer':
                    extensionDetails.authority = ext.authority?.__option === 'Some' ? ext.authority.value : null;
                    extensionDetails.metadataAddress =
                        ext.metadataAddress?.__option === 'Some' ? ext.metadataAddress.value : null;
                    extensions.push({
                        name: 'MetadataPointer',
                        details: extensionDetails,
                    });
                    break;

                default:
                    extensions.push({
                        name: ext.__kind,
                        details: { ...ext },
                    });
            }
        }

        if (authorities.freezeAuthority) {
            // Token ACL transfers freeze authority to a mintConfig PDA owned by the
            // Token ACL program, so detect via account owner rather than literal program ID.
            const freezeAuthorityAccount = await rpc.getAccountInfo(authorities.freezeAuthority, { commitment }).send();
            enableSrfc37 = freezeAuthorityAccount.value?.owner === TOKEN_ACL_PROGRAM_ID;
        }
    }

    const detectedPatterns = detectTokenPatterns(extensions);

    return {
        address: mintAddress,
        programId: encodedAccount.programAddress,
        supplyInfo,
        metadata,
        authorities,
        extensions,
        detectedPatterns,
        isPausable,
        aclMode,
        enableSrfc37,
        scaledUiAmount,
        transferFee,
        interestBearing,
        transferHook,
        isToken2022: encodedAccount.programAddress === TOKEN_2022_PROGRAM_ADDRESS,
    };
}

export async function getTokenMetadata(
    rpc: Rpc<SolanaRpcApi>,
    mintAddress: Address,
    commitment?: Commitment,
): Promise<TokenMetadata | null> {
    const inspection = await inspectToken(rpc, mintAddress, commitment);
    return inspection.metadata || null;
}

export async function getTokenExtensionsDetailed(
    rpc: Rpc<SolanaRpcApi>,
    mintAddress: Address,
    commitment?: Commitment,
): Promise<TokenExtension[]> {
    const inspection = await inspectToken(rpc, mintAddress, commitment);
    return inspection.extensions;
}

export function inspectionResultToDashboardData(inspection: TokenInspectionResult): TokenDashboardData {
    const {
        address,
        supplyInfo,
        metadata,
        authorities,
        extensions,
        detectedPatterns,
        aclMode,
        enableSrfc37,
        scaledUiAmount,
        transferFee,
        interestBearing,
        transferHook,
    } = inspection;

    return {
        // Basic token info
        name: metadata?.name || '',
        symbol: metadata?.symbol || '',
        address: address.toString(),
        decimals: supplyInfo.decimals,
        supply: supplyInfo.supply.toString(),
        uri: metadata?.uri,
        image: metadata?.additionalMetadata?.get('image'),
        detectedPatterns,

        // ACL configuration
        aclMode,
        enableSrfc37,

        // All authorities as strings
        mintAuthority: authorities.mintAuthority?.toString(),
        metadataAuthority: authorities.metadataAuthority?.toString(),
        pausableAuthority: authorities.pausableAuthority?.toString(),
        confidentialBalancesAuthority: authorities.confidentialBalancesAuthority?.toString(),
        permanentDelegateAuthority: authorities.permanentDelegateAuthority?.toString(),
        scaledUiAmountAuthority: authorities.scaledUiAmountAuthority?.toString(),
        permissionedBurnAuthority: authorities.permissionedBurnAuthority?.toString(),
        transferHookAuthority: authorities.transferHookAuthority?.toString(),
        freezeAuthority: authorities.freezeAuthority?.toString(),

        // Extensions list
        extensions: extensions.map(ext => ext.name),

        // Scaled UI amount multiplier (for tokenized securities)
        multiplier: scaledUiAmount?.multiplier,
        scaledUiNewMultiplier: scaledUiAmount?.newMultiplier,
        scaledUiNewMultiplierEffectiveTimestamp: scaledUiAmount?.newMultiplierEffectiveTimestamp?.toString(),

        // Rate-bearing extensions (bigints as strings so the result stays JSON-serializable)
        transferFeeBasisPoints: transferFee?.transferFeeBasisPoints,
        transferFeeMaximum: transferFee?.maximumFee.toString(),
        interestRate: interestBearing?.currentRate,

        transferHookProgramId: transferHook?.programId?.toString(),
    };
}

// Convenience function to get complete token info for dashboard
export async function getTokenDashboardData(
    rpc: Rpc<SolanaRpcApi>,
    mintAddress: Address,
    commitment?: Commitment,
): Promise<TokenDashboardData> {
    const inspection = await inspectToken(rpc, mintAddress, commitment);
    return inspectionResultToDashboardData(inspection);
}

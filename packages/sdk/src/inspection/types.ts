import type { Address } from '@solana/kit';

export interface TokenMetadata {
    name?: string;
    symbol?: string;
    uri?: string;
    decimals?: number;
    updateAuthority?: Address | null;
    additionalMetadata?: Map<string, string>;
}

export interface TokenAuthorities {
    mintAuthority?: Address | null;
    freezeAuthority?: Address | null;
    updateAuthority?: Address | null;
    permanentDelegate?: Address | null;
    permanentDelegateAuthority?: Address | null;
    metadataAuthority?: Address | null;
    pausableAuthority?: Address | null;
    confidentialBalancesAuthority?: Address | null;
    scaledUiAmountAuthority?: Address | null;
    permissionedBurnAuthority?: Address | null;
    transferHookAuthority?: Address | null;
}

export interface TokenSupplyInfo {
    supply: bigint;
    decimals: number;
    isInitialized: boolean;
}

export interface TokenExtension {
    name: string;
    details?: Record<string, unknown>;
}

export type TokenType = 'stablecoin' | 'arcade-token' | 'tokenized-security' | 'mmf' | 'unknown';

export type AclMode = 'allowlist' | 'blocklist' | 'none';

export interface ScaledUiAmountInfo {
    enabled: boolean;
    multiplier?: number;
    authority?: Address | null;
    // Scheduled multiplier change; a zero timestamp means nothing is scheduled
    newMultiplier?: number;
    newMultiplierEffectiveTimestamp?: bigint;
}

export interface TransferFeeEntry {
    epoch: bigint;
    transferFeeBasisPoints: number;
    // Raw base units
    maximumFee: bigint;
}

export interface TransferFeeInfo {
    // Fee charged at `currentEpoch`: the newer entry once its epoch is reached, else the older one
    transferFeeBasisPoints: number;
    // Raw base units
    maximumFee: bigint;
    // Epoch the active fee was resolved against
    currentEpoch: bigint;
    // Latest configured fee, in effect from its `epoch` (may still be pending)
    newerTransferFee: TransferFeeEntry;
    // Fee in effect before `newerTransferFee.epoch`
    olderTransferFee: TransferFeeEntry;
    withheldAmount: bigint;
    authority: Address | null;
    withdrawAuthority: Address | null;
}

export interface InterestBearingInfo {
    // Rates are in basis points (APR)
    currentRate: number;
    preUpdateAverageRate: number;
    // Unix seconds
    initializationTimestamp: bigint;
    lastUpdateTimestamp: bigint;
    rateAuthority: Address | null;
}

export interface TransferHookInfo {
    // Hook program Token-2022 CPIs into on every transfer; null when the hook is inactive
    programId: Address | null;
    // Can change the program id; null once revoked, which fixes the program id for good
    authority: Address | null;
}

export interface TokenInspectionResult {
    // Basic info
    address: Address;
    programId: Address;
    supplyInfo: TokenSupplyInfo;
    isToken2022: boolean;

    // Metadata
    metadata?: TokenMetadata;

    // All authorities
    authorities: TokenAuthorities;

    // Extensions and features
    extensions: TokenExtension[];
    detectedPatterns: TokenType[];
    isPausable: boolean;

    // ACL/SRFC37 info
    aclMode: AclMode;
    enableSrfc37: boolean;

    // Scaled UI amount info (for tokenized securities)
    scaledUiAmount?: ScaledUiAmountInfo;

    // Rate-bearing extensions
    transferFee?: TransferFeeInfo;
    interestBearing?: InterestBearingInfo;

    // Transfer hook (absent when the mint has no TransferHook extension)
    transferHook?: TransferHookInfo;
}

export interface TokenDashboardData {
    // Basic token info
    name: string;
    symbol: string;
    address: string;
    decimals: number;
    supply: string;
    uri?: string;
    image?: string;
    detectedPatterns: TokenType[];

    // ACL configuration
    aclMode: AclMode;
    enableSrfc37: boolean;

    // All authorities as strings
    mintAuthority?: string;
    metadataAuthority?: string;
    pausableAuthority?: string;
    confidentialBalancesAuthority?: string;
    permanentDelegateAuthority?: string;
    scaledUiAmountAuthority?: string;
    permissionedBurnAuthority?: string;
    transferHookAuthority?: string;
    freezeAuthority?: string;

    // Extensions list
    extensions: string[];

    // Scaled UI amount multiplier (for tokenized securities)
    multiplier?: number;
    scaledUiNewMultiplier?: number;
    // Unix seconds as a decimal string ('0' = nothing scheduled)
    scaledUiNewMultiplierEffectiveTimestamp?: string;

    // Rate-bearing extensions (bigints as decimal strings so the data stays JSON-serializable)
    transferFeeBasisPoints?: number;
    // Raw base units
    transferFeeMaximum?: string;
    // Current interest rate in basis points
    interestRate?: number;

    // Transfer hook program id; undefined when the hook is inactive or the extension is absent
    transferHookProgramId?: string;
}

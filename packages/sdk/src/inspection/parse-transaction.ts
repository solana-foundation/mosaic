import {
    AccountRole,
    decompileTransactionMessage,
    decompileTransactionMessageFetchingLookupTables,
    getBase58Encoder,
    getBase64Encoder,
    getCompiledTransactionMessageDecoder,
    getTransactionDecoder,
    type CompiledTransactionMessage,
    type CompiledTransactionMessageWithLifetime,
    type AccountLookupMeta,
    type AccountMeta,
    type Address,
    type AddressesByLookupTableAddress,
    type GetMultipleAccountsApi,
    type Instruction,
    type InstructionWithAccounts,
    type InstructionWithData,
    type ReadonlyUint8Array,
    type Rpc,
    type SolanaRpcApi,
    type TransactionVersion,
} from '@solana/kit';
import {
    ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    AssociatedTokenInstruction,
    identifyAssociatedTokenInstruction,
    identifyToken2022Instruction,
    parseAssociatedTokenInstruction,
    parseToken2022Instruction,
    TOKEN_2022_PROGRAM_ADDRESS,
    Token2022Instruction,
    type ParsedAssociatedTokenInstruction,
    type ParsedToken2022Instruction,
} from '@solana-program/token-2022';
import {
    identifySystemInstruction,
    parseAllocateInstruction,
    parseAllocateWithSeedInstruction,
    parseCreateAccountInstruction,
    parseCreateAccountWithSeedInstruction,
    parseTransferSolInstruction,
    SYSTEM_PROGRAM_ADDRESS,
    SystemInstruction,
    type ParsedAllocateInstruction,
    type ParsedAllocateWithSeedInstruction,
    type ParsedCreateAccountInstruction,
    type ParsedCreateAccountWithSeedInstruction,
    type ParsedTransferSolInstruction,
} from '@solana-program/system';
import { TOKEN_ACL_PROGRAM_ID } from '../token-acl/utils.js';

// Hoisted to module scope so CPI-heavy transactions don't re-create a codec per
// instruction when normalizing inner-instruction data.
const base58Encoder = getBase58Encoder();
const base64Encoder = getBase64Encoder();

/**
 * Input form for raw transaction bytes. A bare Uint8Array is treated as the
 * decoded wire format; pass an object with explicit `format` to decode a
 * base58/base64 string without heuristics.
 */
export type RawTransactionInput = Uint8Array | { format: 'base64' | 'base58' | 'bytes'; data: string | Uint8Array };

export type TokenInstructionCategory =
    | 'mint-init'
    | 'mint-config-update'
    /**
     * Covers both Pause and Resume — this bucket says the pause state was
     * touched, not which direction. Read `token2022.instructionType` to tell
     * a pause from a resume (e.g. before treating `summary.pause > 0` as "paused").
     */
    | 'pause'
    | 'supply'
    /**
     * Covers both FreezeAccount and ThawAccount — this bucket says an account's
     * freeze state was touched, not which direction. Read
     * `token2022.instructionType` to tell a freeze from a thaw (e.g. before
     * treating `summary.freeze > 0` as "locked").
     */
    | 'freeze'
    | 'transfer'
    | 'delegation'
    | 'account-init'
    | 'account-lifecycle'
    | 'fee-harvest'
    | 'confidential-config'
    | 'metadata-emit'
    | 'event'
    | 'other-token2022'
    | 'other';

export type ProgramLabel = 'token-2022' | 'system' | 'associated-token' | 'token-acl' | 'unknown';

interface ParsedInstructionBase {
    /** Position of the instruction in its enclosing list (outer or inner). */
    index: number;
    programAddress: Address;
    programLabel: ProgramLabel;
    category: TokenInstructionCategory;
    /** Resolved AccountMeta or AccountLookupMeta from kit's decompile step. */
    accounts: ReadonlyArray<AccountMeta | AccountLookupMeta>;
    rawData: ReadonlyUint8Array | undefined;
    /**
     * CPI calls emitted by this instruction during execution. Only populated by
     * {@link parseConfirmedTransaction}; pre-execution parsing has no CPI data.
     */
    innerInstructions?: ParsedTransactionInstruction[];
    /**
     * The CPI nesting depth (1 = outer instruction, 2+ = inner). Set by
     * parseConfirmedTransaction from the cluster's reported `stackHeight`.
     */
    stackHeight?: number;
    /**
     * True when the instruction's data starts with the Anchor `emit_cpi!`
     * event discriminator. These are typically self-CPIs that exist purely to
     * record an event in `meta.innerInstructions`. The full event payload is
     * not decoded (that requires the program's IDL); use `rawData.slice(8)` to
     * access the per-event discriminator + borsh-encoded body.
     */
    isEvent?: boolean;
}

export interface ParsedToken2022InstructionEntry extends ParsedInstructionBase {
    programLabel: 'token-2022';
    token2022: {
        name: string;
        instructionType: Token2022Instruction;
        /** Populated when the per-instruction codec successfully decoded the data. */
        parsed?: ParsedToken2022Instruction<string>;
        /** Set when codec decoding failed; identification still succeeded. */
        parseError?: string;
    };
}

export interface ParsedAssociatedTokenInstructionEntry extends ParsedInstructionBase {
    programLabel: 'associated-token';
    associatedToken: {
        name: string;
        instructionType: AssociatedTokenInstruction;
        parsed?: ParsedAssociatedTokenInstruction<string>;
        parseError?: string;
    };
}

type ParsedSystemPayload =
    | ParsedCreateAccountInstruction<string>
    | ParsedCreateAccountWithSeedInstruction<string>
    | ParsedAllocateInstruction<string>
    | ParsedAllocateWithSeedInstruction<string>
    | ParsedTransferSolInstruction<string>;

export interface ParsedSystemInstructionEntry extends ParsedInstructionBase {
    programLabel: 'system';
    system: {
        name: string;
        instructionType: SystemInstruction;
        /** Populated only for the subset of system instructions we parse. */
        parsed?: ParsedSystemPayload;
        /** Set when codec decoding failed; identification still succeeded. */
        parseError?: string;
    };
}

export interface UnparsedInstructionEntry extends ParsedInstructionBase {
    programLabel: 'token-acl' | 'unknown';
}

export type ParsedTransactionInstruction =
    | ParsedToken2022InstructionEntry
    | ParsedAssociatedTokenInstructionEntry
    | ParsedSystemInstructionEntry
    | UnparsedInstructionEntry;

/**
 * The signature scheme a transaction signer signed with. Legacy, v0 and v1
 * transactions are signed with Ed25519 only. A v2 transaction (SIMD-0759) can
 * also carry typed signatures, such as ML-DSA-44 from a typed-signer address.
 * `'unknown'` covers a scheme this parser doesn't recognize and an unsigned v2
 * slot, which carries no scheme.
 */
export type SignerScheme = 'ed25519' | 'ml-dsa-44' | 'unknown';

export interface ParsedTransactionSigner {
    address: Address;
    /** Read from the signature bytes; see {@link SignerScheme}. */
    scheme: SignerScheme;
    /** False when the signature slot is still empty. */
    signed: boolean;
}

export interface ParsedTokenTransaction {
    version: TransactionVersion;
    feePayer: Address;
    /**
     * Address-keyed map of signatures (null when not yet signed). For an
     * Ed25519 signer this is the 64-byte signature. For a typed signer in a v2
     * transaction it is the whole typed signature (an ML-DSA-44 one is 3,734
     * bytes: scheme, bump, public key and signature), so don't treat it as a
     * transaction ID. Read the scheme from {@link ParsedTokenTransaction.signers}.
     */
    signatures: Record<string, Uint8Array | null>;
    /** Every required signer in message order (fee payer first), with its signature scheme. */
    signers: ParsedTransactionSigner[];
    instructions: ParsedTransactionInstruction[];
    summary: Record<TokenInstructionCategory, number>;
    /** All Token-2022 instructions in order. */
    token2022Instructions: ParsedToken2022InstructionEntry[];
    /** Token transfers, including confidential transfer variants. */
    transferInstructions: ParsedTransactionInstruction[];
    /**
     * Mint-level administration: init, config updates, pause/freeze, supply,
     * fee harvest, confidential config, metadata emit.
     */
    adminInstructions: ParsedTransactionInstruction[];
}

export interface ParseTokenTransactionOptions {
    /** Provide pre-fetched LUT contents to resolve v0 lookups synchronously. */
    addressesByLookupTableAddress?: AddressesByLookupTableAddress;
}

const TOKEN_2022_CATEGORY: Record<Token2022Instruction, TokenInstructionCategory> = {
    [Token2022Instruction.InitializeMint]: 'mint-init',
    [Token2022Instruction.InitializeMint2]: 'mint-init',
    [Token2022Instruction.InitializeMintCloseAuthority]: 'mint-init',
    [Token2022Instruction.InitializePermanentDelegate]: 'mint-init',
    [Token2022Instruction.InitializeMetadataPointer]: 'mint-init',
    [Token2022Instruction.InitializeDefaultAccountState]: 'mint-init',
    [Token2022Instruction.InitializePausableConfig]: 'mint-init',
    [Token2022Instruction.InitializeTokenMetadata]: 'mint-init',
    [Token2022Instruction.InitializeScaledUiAmountMint]: 'mint-init',
    [Token2022Instruction.InitializeTransferFeeConfig]: 'mint-init',
    [Token2022Instruction.InitializeConfidentialTransferMint]: 'mint-init',
    [Token2022Instruction.InitializeConfidentialTransferFee]: 'mint-init',
    [Token2022Instruction.InitializeConfidentialMintBurn]: 'mint-init',
    [Token2022Instruction.InitializeTransferHook]: 'mint-init',
    [Token2022Instruction.InitializePermissionedBurn]: 'mint-init',
    [Token2022Instruction.InitializeInterestBearingMint]: 'mint-init',
    [Token2022Instruction.InitializeNonTransferableMint]: 'mint-init',
    [Token2022Instruction.InitializeGroupPointer]: 'mint-init',
    [Token2022Instruction.InitializeGroupMemberPointer]: 'mint-init',
    [Token2022Instruction.InitializeTokenGroup]: 'mint-init',
    [Token2022Instruction.InitializeTokenGroupMember]: 'mint-init',
    [Token2022Instruction.CreateNativeMint]: 'mint-init',

    [Token2022Instruction.SetAuthority]: 'mint-config-update',
    [Token2022Instruction.UpdateDefaultAccountState]: 'mint-config-update',
    [Token2022Instruction.UpdateMetadataPointer]: 'mint-config-update',
    [Token2022Instruction.UpdateTokenMetadataField]: 'mint-config-update',
    [Token2022Instruction.RemoveTokenMetadataKey]: 'mint-config-update',
    [Token2022Instruction.UpdateTokenMetadataUpdateAuthority]: 'mint-config-update',
    [Token2022Instruction.UpdateMultiplierScaledUiMint]: 'mint-config-update',
    [Token2022Instruction.UpdateRateInterestBearingMint]: 'mint-config-update',
    [Token2022Instruction.SetTransferFee]: 'mint-config-update',
    [Token2022Instruction.UpdateConfidentialTransferMint]: 'mint-config-update',
    [Token2022Instruction.RotateSupplyElgamalPubkey]: 'mint-config-update',
    [Token2022Instruction.UpdateConfidentialMintBurnDecryptableSupply]: 'mint-config-update',
    [Token2022Instruction.UpdateTransferHook]: 'mint-config-update',
    [Token2022Instruction.UpdateGroupPointer]: 'mint-config-update',
    [Token2022Instruction.UpdateGroupMemberPointer]: 'mint-config-update',
    [Token2022Instruction.UpdateTokenGroupMaxSize]: 'mint-config-update',
    [Token2022Instruction.UpdateTokenGroupUpdateAuthority]: 'mint-config-update',

    // Both directions map to 'pause'; distinguish via token2022.instructionType.
    [Token2022Instruction.Pause]: 'pause',
    [Token2022Instruction.Resume]: 'pause',

    [Token2022Instruction.MintTo]: 'supply',
    [Token2022Instruction.MintToChecked]: 'supply',
    [Token2022Instruction.Burn]: 'supply',
    [Token2022Instruction.BurnChecked]: 'supply',
    [Token2022Instruction.PermissionedBurn]: 'supply',
    [Token2022Instruction.PermissionedBurnChecked]: 'supply',
    [Token2022Instruction.ConfidentialMint]: 'supply',
    [Token2022Instruction.ConfidentialBurn]: 'supply',
    [Token2022Instruction.ApplyConfidentialPendingBurn]: 'supply',
    [Token2022Instruction.PermissionedConfidentialBurn]: 'supply',

    // Both directions map to 'freeze'; distinguish via token2022.instructionType.
    [Token2022Instruction.FreezeAccount]: 'freeze',
    [Token2022Instruction.ThawAccount]: 'freeze',

    [Token2022Instruction.Transfer]: 'transfer',
    [Token2022Instruction.TransferChecked]: 'transfer',
    [Token2022Instruction.TransferCheckedWithFee]: 'transfer',
    [Token2022Instruction.ConfidentialTransfer]: 'transfer',
    [Token2022Instruction.ConfidentialTransferWithFee]: 'transfer',
    [Token2022Instruction.ConfidentialDeposit]: 'transfer',
    [Token2022Instruction.ConfidentialWithdraw]: 'transfer',

    [Token2022Instruction.Approve]: 'delegation',
    [Token2022Instruction.ApproveChecked]: 'delegation',
    [Token2022Instruction.Revoke]: 'delegation',

    [Token2022Instruction.InitializeAccount]: 'account-init',
    [Token2022Instruction.InitializeAccount2]: 'account-init',
    [Token2022Instruction.InitializeAccount3]: 'account-init',
    [Token2022Instruction.InitializeMultisig]: 'account-init',
    [Token2022Instruction.InitializeMultisig2]: 'account-init',
    [Token2022Instruction.InitializeImmutableOwner]: 'account-init',

    [Token2022Instruction.CloseAccount]: 'account-lifecycle',
    [Token2022Instruction.Reallocate]: 'account-lifecycle',
    [Token2022Instruction.SyncNative]: 'account-lifecycle',
    [Token2022Instruction.WithdrawExcessLamports]: 'account-lifecycle',
    [Token2022Instruction.UnwrapLamports]: 'account-lifecycle',

    [Token2022Instruction.WithdrawWithheldTokensFromMint]: 'fee-harvest',
    [Token2022Instruction.WithdrawWithheldTokensFromAccounts]: 'fee-harvest',
    [Token2022Instruction.HarvestWithheldTokensToMint]: 'fee-harvest',
    [Token2022Instruction.WithdrawWithheldTokensFromMintForConfidentialTransferFee]: 'fee-harvest',
    [Token2022Instruction.WithdrawWithheldTokensFromAccountsForConfidentialTransferFee]: 'fee-harvest',
    [Token2022Instruction.HarvestWithheldTokensToMintForConfidentialTransferFee]: 'fee-harvest',
    [Token2022Instruction.EnableHarvestToMint]: 'fee-harvest',
    [Token2022Instruction.DisableHarvestToMint]: 'fee-harvest',

    [Token2022Instruction.ConfigureConfidentialTransferAccount]: 'confidential-config',
    [Token2022Instruction.ConfigureConfidentialTransferAccountWithRegistry]: 'confidential-config',
    [Token2022Instruction.ApproveConfidentialTransferAccount]: 'confidential-config',
    [Token2022Instruction.EmptyConfidentialTransferAccount]: 'confidential-config',
    [Token2022Instruction.ApplyConfidentialPendingBalance]: 'confidential-config',
    [Token2022Instruction.EnableConfidentialCredits]: 'confidential-config',
    [Token2022Instruction.DisableConfidentialCredits]: 'confidential-config',
    [Token2022Instruction.EnableNonConfidentialCredits]: 'confidential-config',
    [Token2022Instruction.DisableNonConfidentialCredits]: 'confidential-config',
    [Token2022Instruction.EnableMemoTransfers]: 'confidential-config',
    [Token2022Instruction.DisableMemoTransfers]: 'confidential-config',
    [Token2022Instruction.EnableCpiGuard]: 'confidential-config',
    [Token2022Instruction.DisableCpiGuard]: 'confidential-config',

    [Token2022Instruction.EmitTokenMetadata]: 'metadata-emit',

    [Token2022Instruction.AmountToUiAmount]: 'other-token2022',
    [Token2022Instruction.UiAmountToAmount]: 'other-token2022',
    [Token2022Instruction.GetAccountDataSize]: 'other-token2022',
    [Token2022Instruction.Batch]: 'other-token2022',
};

const TRANSFER_CATEGORIES: ReadonlySet<TokenInstructionCategory> = new Set(['transfer']);
const ADMIN_CATEGORIES: ReadonlySet<TokenInstructionCategory> = new Set([
    'mint-init',
    'mint-config-update',
    'pause',
    'freeze',
    'supply',
    'fee-harvest',
    'confidential-config',
    'metadata-emit',
]);

function emptySummary(): Record<TokenInstructionCategory, number> {
    return {
        'mint-init': 0,
        'mint-config-update': 0,
        pause: 0,
        supply: 0,
        freeze: 0,
        transfer: 0,
        delegation: 0,
        'account-init': 0,
        'account-lifecycle': 0,
        'fee-harvest': 0,
        'confidential-config': 0,
        'metadata-emit': 0,
        event: 0,
        'other-token2022': 0,
        other: 0,
    };
}

/**
 * The 8-byte discriminator Anchor's `emit_cpi!` macro prefixes to every event
 * CPI's data: SHA256("anchor:event")[..8]. Detection lets indexers route
 * events to a separate decoder pipeline without re-checking each ix.
 */
const ANCHOR_EVENT_DISCRIMINATOR = Object.freeze([228, 69, 165, 46, 81, 203, 154, 29] as const);

function isAnchorEventData(data: ReadonlyUint8Array | undefined): boolean {
    if (!data || data.length < 8) return false;
    for (let i = 0; i < 8; i += 1) {
        if (data[i] !== ANCHOR_EVENT_DISCRIMINATOR[i]) return false;
    }
    return true;
}

function normalizeInput(input: RawTransactionInput): Uint8Array {
    if (input instanceof Uint8Array) {
        return input;
    }
    if (input.format === 'bytes') {
        if (typeof input.data === 'string') {
            throw new Error("RawTransactionInput format 'bytes' requires Uint8Array data");
        }
        return input.data;
    }
    if (typeof input.data !== 'string') {
        throw new Error(`RawTransactionInput format '${input.format}' requires string data`);
    }
    const encoder = input.format === 'base64' ? base64Encoder : base58Encoder;
    return new Uint8Array(encoder.encode(input.data));
}

type DataInstruction = Instruction &
    InstructionWithAccounts<readonly (AccountMeta | AccountLookupMeta)[]> &
    InstructionWithData<ReadonlyUint8Array>;

function hasData(ix: Instruction): ix is DataInstruction {
    return ix.data !== undefined && ix.data.length > 0 && ix.accounts !== undefined;
}

function classifyInstruction(ix: Instruction, index: number): ParsedTransactionInstruction {
    const entry = classifyByProgram(ix, index);
    // Anchor's emit_cpi! events: a self-CPI whose data starts with the
    // Anchor:Event discriminator. Tag and override category so indexers can
    // route events to a separate decoder pipeline. Identification is best-
    // effort — we do not decode the borsh payload (that needs the program IDL).
    if (isAnchorEventData(ix.data)) {
        entry.isEvent = true;
        entry.category = 'event';
    }
    return entry;
}

function classifyByProgram(ix: Instruction, index: number): ParsedTransactionInstruction {
    const programAddress = ix.programAddress;
    const accounts = ix.accounts ?? [];
    const base = { index, programAddress, accounts, rawData: ix.data } as const;

    if (programAddress === TOKEN_2022_PROGRAM_ADDRESS) {
        if (!hasData(ix)) {
            return {
                ...base,
                programLabel: 'token-2022',
                category: 'other-token2022',
                token2022: { name: 'Unknown', instructionType: -1 as Token2022Instruction },
            };
        }
        const instructionType = identifyToken2022Instruction(ix.data);
        const category = TOKEN_2022_CATEGORY[instructionType] ?? 'other-token2022';
        // Some Token-2022 instructions (notably the SPL token-metadata interface
        // variants, where data shapes vary) don't always decode cleanly via the
        // codama-generated parser when handed real on-chain bytes. Identification
        // by discriminator still works, so fall back to that and surface the
        // decode error rather than failing the whole transaction parse.
        let parsed: ParsedToken2022Instruction<string> | undefined;
        let parseError: string | undefined;
        try {
            parsed = parseToken2022Instruction(ix);
        } catch (e) {
            parseError = e instanceof Error ? e.message : String(e);
        }
        return {
            ...base,
            programLabel: 'token-2022',
            category,
            token2022: { name: Token2022Instruction[instructionType], instructionType, parsed, parseError },
        };
    }

    if (programAddress === ASSOCIATED_TOKEN_PROGRAM_ADDRESS) {
        // ATA Create/CreateIdempotent encode the discriminator in a single byte
        // (legacy zero-length convention treats empty data as CreateAssociatedToken).
        const dataIx: DataInstruction = hasData(ix)
            ? ix
            : ({
                  ...ix,
                  accounts: ix.accounts ?? [],
                  data: new Uint8Array([0]) as ReadonlyUint8Array,
              } as DataInstruction);
        const instructionType = identifyAssociatedTokenInstruction(dataIx.data);
        let parsed: ParsedAssociatedTokenInstruction<string> | undefined;
        let parseError: string | undefined;
        try {
            parsed = parseAssociatedTokenInstruction(dataIx);
        } catch (e) {
            parseError = e instanceof Error ? e.message : String(e);
        }
        return {
            ...base,
            programLabel: 'associated-token',
            category: 'account-init',
            associatedToken: { name: AssociatedTokenInstruction[instructionType], instructionType, parsed, parseError },
        };
    }

    if (programAddress === SYSTEM_PROGRAM_ADDRESS) {
        if (!hasData(ix)) {
            // Keep programLabel 'system' (consistent with the Token-2022 no-data
            // path) so callers filtering by programLabel don't silently drop it.
            return {
                ...base,
                programLabel: 'system',
                category: 'other',
                system: { name: 'Unknown', instructionType: -1 as SystemInstruction },
            };
        }
        // System parsers require concrete AccountMeta accounts (no lookup metas).
        // AccountLookupMeta is structurally compatible with the address/role fields
        // the system parsers read, so the cast is safe even if a v0 message sources
        // a system instruction's accounts from a lookup table.
        const sysIx = ix as Instruction &
            InstructionWithAccounts<readonly AccountMeta[]> &
            InstructionWithData<ReadonlyUint8Array>;
        const instructionType = identifySystemInstruction(sysIx.data);
        let parsed: ParsedSystemPayload | undefined;
        let parseError: string | undefined;
        let category: TokenInstructionCategory = 'other';
        // Mirror the Token-2022/ATA paths: surface decode failures per-instruction
        // rather than letting a malformed system ix abort the whole parse.
        try {
            switch (instructionType) {
                case SystemInstruction.CreateAccount:
                    parsed = parseCreateAccountInstruction(sysIx);
                    category = 'account-init';
                    break;
                case SystemInstruction.CreateAccountWithSeed:
                    parsed = parseCreateAccountWithSeedInstruction(sysIx);
                    category = 'account-init';
                    break;
                case SystemInstruction.Allocate:
                    parsed = parseAllocateInstruction(sysIx);
                    category = 'account-init';
                    break;
                case SystemInstruction.AllocateWithSeed:
                    parsed = parseAllocateWithSeedInstruction(sysIx);
                    category = 'account-init';
                    break;
                case SystemInstruction.TransferSol:
                    parsed = parseTransferSolInstruction(sysIx);
                    break;
                default:
                    break;
            }
        } catch (e) {
            parseError = e instanceof Error ? e.message : String(e);
        }
        return {
            ...base,
            programLabel: 'system',
            category,
            system: { name: SystemInstruction[instructionType], instructionType, parsed, parseError },
        };
    }

    if (programAddress === TOKEN_ACL_PROGRAM_ID) {
        return { ...base, programLabel: 'token-acl', category: 'other' };
    }

    return { ...base, programLabel: 'unknown', category: 'other' };
}

// SIMD-0759 typed signatures: `scheme (1) || bump (1) || public key (1,312) ||
// signature (2,420)` for ML-DSA-44. Kit's decoder keeps that whole value in a v2
// transaction's signatures map, and strips the scheme byte from an Ed25519
// signature so it stays 64 bytes. Local constants because Kit 8.5 doesn't export
// ML_DSA_44_SIGNATURE_SCHEME / getTypedSignatureLength yet; switch to Kit's once
// its main branch ships transaction v2.
const ED25519_SIGNATURE_LENGTH = 64;
const ML_DSA_44_SIGNATURE_SCHEME_ID = 1;
const ML_DSA_44_TYPED_SIGNATURE_LENGTH = 3734;

/**
 * Reads the signature scheme from a decoded signature. `ed25519Only` says the
 * transaction version can only carry Ed25519 signatures (legacy, v0, v1), which
 * also settles the scheme of an unsigned slot.
 *
 * @internal Exported for tests; not part of the package API.
 */
export function getSignerScheme(signature: ReadonlyUint8Array | null, ed25519Only: boolean): SignerScheme {
    if (!signature) return ed25519Only ? 'ed25519' : 'unknown';
    if (signature.length === ED25519_SIGNATURE_LENGTH) return 'ed25519';
    if (signature.length === ML_DSA_44_TYPED_SIGNATURE_LENGTH && signature[0] === ML_DSA_44_SIGNATURE_SCHEME_ID) {
        return 'ml-dsa-44';
    }
    return 'unknown';
}

function readSignatures(
    signatures: Record<string, ReadonlyUint8Array | Uint8Array | null>,
    version: TransactionVersion,
): Pick<ParsedTokenTransaction, 'signatures' | 'signers'> {
    // Written as a list of the Ed25519-only versions rather than `version !== 2`:
    // version 2 isn't in Kit 8.5's TransactionVersion, so comparing to it doesn't compile there.
    const ed25519Only = version === 'legacy' || version === 0 || version === 1;
    const sigRecord: Record<string, Uint8Array | null> = {};
    const signers: ParsedTransactionSigner[] = [];
    // Kit builds the map in signer order, fee payer first.
    for (const [addr, sig] of Object.entries(signatures)) {
        sigRecord[addr] = sig ? new Uint8Array(sig) : null;
        signers.push({ address: addr as Address, scheme: getSignerScheme(sig, ed25519Only), signed: Boolean(sig) });
    }
    return { signatures: sigRecord, signers };
}

function buildResult(
    decompiled: { instructions: ReadonlyArray<Instruction>; feePayer: { address: Address } },
    signatures: Record<string, ReadonlyUint8Array | Uint8Array | null>,
    version: TransactionVersion,
): ParsedTokenTransaction {
    const summary = emptySummary();
    const instructions: ParsedTransactionInstruction[] = decompiled.instructions.map((ix, i) => {
        const entry = classifyInstruction(ix, i);
        summary[entry.category] += 1;
        return entry;
    });

    return {
        version,
        feePayer: decompiled.feePayer.address,
        ...readSignatures(signatures, version),
        instructions,
        summary,
        token2022Instructions: instructions.filter(
            (e): e is ParsedToken2022InstructionEntry => e.programLabel === 'token-2022',
        ),
        transferInstructions: instructions.filter(e => TRANSFER_CATEGORIES.has(e.category)),
        adminInstructions: instructions.filter(e => ADMIN_CATEGORIES.has(e.category)),
    };
}

/**
 * Parses raw Solana transaction wire bytes into a categorized view of its
 * Token-2022, Associated-Token, and System instructions.
 *
 * For v0 transactions that load accounts from address lookup tables, pass
 * `addressesByLookupTableAddress` to resolve those accounts. If you don't have
 * them locally, use {@link parseTokenTransactionWithLookups} to fetch via RPC.
 *
 * @throws if the transaction is v0 with unresolved lookup tables and no LUT
 *   addresses are supplied.
 */
export function parseTokenTransaction(
    input: RawTransactionInput,
    opts: ParseTokenTransactionOptions = {},
): ParsedTokenTransaction {
    const bytes = normalizeInput(input);
    const tx = getTransactionDecoder().decode(bytes);
    const compiled = decodeCompiledMessage(tx.messageBytes);
    const decompiled = decompileTransactionMessage(compiled, {
        addressesByLookupTableAddress: opts.addressesByLookupTableAddress,
    });
    return buildResult(
        { instructions: decompiled.instructions ?? [], feePayer: decompiled.feePayer },
        tx.signatures,
        compiled.version,
    );
}

/**
 * Async variant of {@link parseTokenTransaction} that resolves any address
 * lookup table accounts referenced by a v0 transaction by fetching the LUT
 * contents from `rpc`.
 */
export async function parseTokenTransactionWithLookups(
    input: RawTransactionInput,
    rpc: Rpc<GetMultipleAccountsApi & SolanaRpcApi>,
): Promise<ParsedTokenTransaction> {
    const bytes = normalizeInput(input);
    const tx = getTransactionDecoder().decode(bytes);
    const compiled = decodeCompiledMessage(tx.messageBytes);
    const decompiled = await decompileTransactionMessageFetchingLookupTables(compiled, rpc);
    return buildResult(
        { instructions: decompiled.instructions ?? [], feePayer: decompiled.feePayer },
        tx.signatures,
        compiled.version,
    );
}

// ---------------------------------------------------------------------------
// Post-execution parsing: outer + inner instructions from a getTransaction
// response. CPIs are not present in pre-execution wire bytes; the cluster
// records them under meta.innerInstructions after the transaction lands.
// ---------------------------------------------------------------------------

/** A compiled inner instruction as returned by getTransaction(encoding: 'base64'). */
export interface ConfirmedInnerInstruction {
    /** Index into the resolved account list (static accounts ++ loaded LUT accounts). */
    programIdIndex: number;
    /** Indices into the resolved account list. */
    accounts: readonly number[];
    /** base58-encoded instruction data. */
    data: string;
    /** CPI nesting depth reported by the cluster (1 = outer, 2+ = inner). */
    stackHeight?: number | null;
}

/**
 * The shape we need from a kit `getTransaction` response (encoding: 'base64',
 * maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION from
 * `@solana/kit`). Pass the response object directly.
 */
export interface ConfirmedTransactionInput {
    /** [base64WireTransaction, 'base64'] tuple, or just the raw bytes. */
    transaction: readonly [string, 'base64'] | Uint8Array;
    meta?: {
        innerInstructions?: ReadonlyArray<{
            /** Index of the outer instruction whose execution emitted these CPIs. */
            index: number;
            instructions: ReadonlyArray<ConfirmedInnerInstruction>;
        }> | null;
        /**
         * For v0 transactions, the cluster reports the addresses loaded from each
         * LUT (readonly + writable). Pass these so we can resolve LUT-referenced
         * accounts without a second RPC round trip. Accepts plain base58 strings
         * (as JSON-RPC returns them) as well as branded {@link Address} values.
         */
        loadedAddresses?: {
            readonly: readonly (Address | string)[];
            writable: readonly (Address | string)[];
        } | null;
        /** Set when the transaction failed. We surface it on the result. */
        err?: unknown;
    } | null;
}

export interface ParsedConfirmedTransaction extends ParsedTokenTransaction {
    /** Transaction-level error from meta.err, if any. */
    error?: unknown;
    /**
     * Flat view of every CPI emitted across all outer instructions, useful for
     * "did any inner ix do X?" scans. The hierarchical view is preserved on
     * each outer instruction's `innerInstructions` field.
     */
    flatInnerInstructions: ParsedTransactionInstruction[];
    /**
     * Note: unlike {@link parseTokenTransaction}, whose `summary` counts only
     * outer instructions, the confirmed-tx `summary` counts both outer
     * instructions and every CPI in `flatInnerInstructions`.
     */
    summary: Record<TokenInstructionCategory, number>;
    /**
     * Note: unlike {@link parseTokenTransaction}, this includes inner CPIs from
     * `flatInnerInstructions` in addition to outer instructions, so its length
     * will not match `instructions.length`.
     */
    token2022Instructions: ParsedToken2022InstructionEntry[];
    /**
     * Note: unlike {@link parseTokenTransaction}, this includes inner CPIs from
     * `flatInnerInstructions` in addition to outer instructions, so its length
     * will not match `instructions.length`.
     */
    transferInstructions: ParsedTransactionInstruction[];
    /**
     * Note: unlike {@link parseTokenTransaction}, this includes inner CPIs from
     * `flatInnerInstructions` in addition to outer instructions, so its length
     * will not match `instructions.length`.
     */
    adminInstructions: ParsedTransactionInstruction[];
}

/**
 * Every compiled message variant the decoder can return: legacy, v0, v1, and
 * v2 (SIMD-0759) on a Kit that decodes it. v1 and v2 share one message layout
 * with no `instructions` field, so read instructions through
 * {@link getCompiledInstructions} rather than off the message directly.
 */
type DecodedCompiledMessage = CompiledTransactionMessage & CompiledTransactionMessageWithLifetime;

type CompiledInstruction = { programAddressIndex: number; accountIndices?: number[]; data?: ReadonlyUint8Array };

/**
 * Normalizes a compiled message's instructions into the legacy/v0 shape. The
 * v1 layout, which v2 reuses, splits each instruction across two parallel
 * arrays: the program index lives in `instructionHeaders`, the account indices
 * and data in `instructionPayloads`.
 *
 * Picks the layout by shape, not by version number: a version list would send
 * the next version that reuses the layout down the wrong branch (as v2 was),
 * and `version === 2` doesn't compile against a Kit whose version union stops
 * at 1.
 *
 * @internal Exported for tests; not part of the package API.
 */
export function getCompiledInstructions(compiled: DecodedCompiledMessage): readonly CompiledInstruction[] {
    if (!('instructionHeaders' in compiled)) return compiled.instructions;
    return compiled.instructionHeaders.map((header, i) => {
        const payload = compiled.instructionPayloads[i];
        if (!payload) throw new Error(`v${compiled.version} message is missing the payload for instruction ${i}`);
        return {
            programAddressIndex: header.programAccountIndex,
            accountIndices: payload.instructionAccountIndices,
            data: payload.instructionData,
        };
    });
}

function decodeCompiledMessage(messageBytes: ReadonlyUint8Array): DecodedCompiledMessage {
    const compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
    return compiled as DecodedCompiledMessage;
}

/**
 * Compute role flags for the resolved account list using the conventions
 * documented on the message header. v0 LUT-loaded writables come right after
 * the static accounts; readonlys come last. v1 and v2 messages have no lookup
 * tables, so their account list is the static accounts alone.
 */
function buildResolvedAccountMetas(
    compiled: DecodedCompiledMessage,
    loadedAddresses?: { writable: readonly (Address | string)[]; readonly: readonly (Address | string)[] } | null,
): AccountMeta[] {
    const { numSignerAccounts, numReadonlySignerAccounts, numReadonlyNonSignerAccounts } = compiled.header;
    const staticCount = compiled.staticAccounts.length;
    const metas: AccountMeta[] = [];
    for (let i = 0; i < staticCount; i += 1) {
        const isSigner = i < numSignerAccounts;
        const isReadonly = isSigner
            ? i >= numSignerAccounts - numReadonlySignerAccounts
            : i >= staticCount - numReadonlyNonSignerAccounts;
        const role = isSigner
            ? isReadonly
                ? AccountRole.READONLY_SIGNER
                : AccountRole.WRITABLE_SIGNER
            : isReadonly
              ? AccountRole.READONLY
              : AccountRole.WRITABLE;
        metas.push({ address: compiled.staticAccounts[i], role });
    }
    if (loadedAddresses && compiled.version === 0) {
        for (const addr of loadedAddresses.writable) {
            metas.push({ address: addr as Address, role: AccountRole.WRITABLE });
        }
        for (const addr of loadedAddresses.readonly) {
            metas.push({ address: addr as Address, role: AccountRole.READONLY });
        }
    }
    return metas;
}

function compiledIxToInstruction(ix: CompiledInstruction, accountMetas: AccountMeta[]): Instruction {
    const programMeta = accountMetas[ix.programAddressIndex];
    if (!programMeta) {
        throw new Error(`Instruction references unknown program index ${ix.programAddressIndex}`);
    }
    const accounts = (ix.accountIndices ?? []).map(i => {
        const meta = accountMetas[i];
        if (!meta) throw new Error(`Instruction references unknown account index ${i}`);
        return meta;
    });
    return {
        programAddress: programMeta.address,
        accounts,
        data: ix.data,
    };
}

function innerToInstruction(inner: ConfirmedInnerInstruction, accountMetas: AccountMeta[]): Instruction {
    const programMeta = accountMetas[inner.programIdIndex];
    if (!programMeta) {
        throw new Error(`Inner instruction references unknown program index ${inner.programIdIndex}`);
    }
    const accounts = inner.accounts.map(i => {
        const meta = accountMetas[i];
        if (!meta) throw new Error(`Inner instruction references unknown account index ${i}`);
        return meta;
    });
    return {
        programAddress: programMeta.address,
        accounts,
        data: base58Encoder.encode(inner.data) as ReadonlyUint8Array,
    };
}

/**
 * Parses a confirmed `getTransaction` response. Unlike
 * {@link parseTokenTransaction}, this also walks `meta.innerInstructions` so
 * CPIs invoked by each outer instruction are categorized and attached under
 * `outerInstruction.innerInstructions`.
 *
 * The response should be fetched with `encoding: 'base64'` and
 * `maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION` (from
 * `@solana/kit`) so the wire bytes, inner instructions, and `loadedAddresses`
 * (for v0) all come back together. The RPC answers a lower version than the
 * transaction's with error -32015 instead of the transaction.
 */
export function parseConfirmedTransaction(input: ConfirmedTransactionInput): ParsedConfirmedTransaction {
    const wireBytes =
        input.transaction instanceof Uint8Array
            ? input.transaction
            : new Uint8Array(base64Encoder.encode(input.transaction[0]));
    const tx = getTransactionDecoder().decode(wireBytes);
    const compiled = decodeCompiledMessage(tx.messageBytes);
    const accountMetas = buildResolvedAccountMetas(compiled, input.meta?.loadedAddresses);

    const summary = emptySummary();

    const outer: ParsedTransactionInstruction[] = getCompiledInstructions(compiled).map((ix, i) => {
        const instruction = compiledIxToInstruction(ix, accountMetas);
        const entry = classifyInstruction(instruction, i);
        entry.stackHeight = 1;
        summary[entry.category] += 1;
        return entry;
    });

    const flatInners: ParsedTransactionInstruction[] = [];
    if (input.meta?.innerInstructions) {
        for (const group of input.meta.innerInstructions) {
            const target = outer[group.index];
            if (!target) {
                // Inner-instruction group references an outer index we don't have;
                // skip rather than throw — protects against malformed responses.
                continue;
            }
            const parsed = group.instructions.map((rawInner, i) => {
                const instruction = innerToInstruction(rawInner, accountMetas);
                const entry = classifyInstruction(instruction, i);
                entry.stackHeight = rawInner.stackHeight ?? 2;
                summary[entry.category] += 1;
                flatInners.push(entry);
                return entry;
            });
            // The spec emits at most one group per outer index, but merge rather
            // than overwrite so a malformed/future response with duplicate indices
            // stays consistent with flatInners instead of dropping earlier CPIs.
            target.innerInstructions = [...(target.innerInstructions ?? []), ...parsed];
        }
    }

    const allInstructions: ParsedTransactionInstruction[] = [...outer, ...flatInners];
    return {
        version: compiled.version,
        feePayer: accountMetas[0].address,
        ...readSignatures(tx.signatures, compiled.version),
        instructions: outer,
        summary,
        token2022Instructions: allInstructions.filter(
            (e): e is ParsedToken2022InstructionEntry => e.programLabel === 'token-2022',
        ),
        transferInstructions: allInstructions.filter(e => TRANSFER_CATEGORIES.has(e.category)),
        adminInstructions: allInstructions.filter(e => ADMIN_CATEGORIES.has(e.category)),
        flatInnerInstructions: flatInners,
        error: input.meta?.err ?? undefined,
    };
}

import { type Address, type Rpc, type TransactionSigner, createNoopSigner } from '@solana/kit';
import { TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';

/**
 * Fixed rent-exemption lamports returned by the mock RPC, independent of account space.
 * Tests should reference this rather than hard-coding the literal so assertions stay in sync
 * with the mock.
 */
export const MOCK_RENT_EXEMPT_LAMPORTS = 2039280n;

/**
 * Creates a mock RPC client for testing
 */
/** Epoch reported by {@link createMockRpc}'s `getEpochInfo`. */
export const MOCK_EPOCH = 42n;

export function createMockRpc(): Rpc<any> {
    const accountInfoRegistry = new Map<string, { owner?: Address; jsonParsed?: string; base64?: string }>();
    const programAccountsRegistry = new Map<string, Array<{ pubkey: Address; dataBase64: string }>>();

    const rpc: any = {
        __registry: { accountInfoRegistry, programAccountsRegistry },
        getMinimumBalanceForRentExemption: (_space: bigint) => ({
            send: () => Promise.resolve(MOCK_RENT_EXEMPT_LAMPORTS),
        }),
        getLatestBlockhash: () => ({
            send: () =>
                Promise.resolve({
                    value: {
                        blockhash: 'EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N',
                        lastValidBlockHeight: 12345678,
                    },
                }),
        }),
        getAccountInfo: (address: Address, opts?: { encoding?: 'jsonParsed' | 'base64' }) => ({
            send: async () => {
                const entry = accountInfoRegistry.get(address as string);
                if (!entry) return { value: null };
                const owner = entry.owner;
                if (opts?.encoding === 'jsonParsed') {
                    return entry.jsonParsed
                        ? { value: { data: { parsed: { info: entry.jsonParsed } }, owner } }
                        : { value: null };
                }
                if (opts?.encoding === 'base64') {
                    return entry.base64 ? { value: { data: [entry.base64, 'base64'], owner } } : { value: null };
                }
                return { value: { owner } };
            },
        }),
        // The fee-aware confidential transfer reads the current epoch to choose
        // between a mint's older and newer transfer-fee schedule.
        getEpochInfo: () => ({
            // Mid-epoch, far from any boundary.
            send: () => Promise.resolve({ epoch: MOCK_EPOCH, slotIndex: 0n, slotsInEpoch: 432_000n }),
        }),
        getProgramAccounts: (programAddress: Address, _opts?: any) => ({
            send: async () => {
                const entries = programAccountsRegistry.get(programAddress as string) || [];
                return entries.map(e => ({
                    pubkey: e.pubkey,
                    account: { data: [e.dataBase64, 'base64'] },
                }));
            },
        }),
    };

    return rpc as Rpc<any>;
}

/**
 * Creates a mock transaction signer for testing.
 *
 * A noop signer rather than a hand-rolled `{ address }` object: since token-2022
 * 0.20 the generated instruction builders check signer slots at runtime with
 * kit's `isTransactionSigner`, which rejects an object with no signing method.
 */
export function createMockSigner(address?: string): TransactionSigner<string> {
    const mockAddress = address || 'HA3KcFsXNjRJsRZq1P1Y8qPAeSZnZsFyauCDEsSSGqTj'; // Valid SOL mint address
    return createNoopSigner(mockAddress as Address);
}

/**
 * Generates a mock Solana address for testing
 */
export function generateMockAddress(): string {
    return 'sAPDrViGV3C6PaT4xD7uRDDvB4xCURfZzDkGEd8Yv4v'; // Valid base58 address
}

/**
 * Creates a Map with test metadata
 */
export function createTestAdditionalMetadata(): Map<string, string> {
    const metadata = new Map<string, string>();
    metadata.set('description', 'Test token description');
    metadata.set('website', 'https://example.com');
    return metadata;
}

/**
 * Test metadata object
 */
export const TEST_METADATA = {
    name: 'Test Token',
    symbol: 'TEST',
    uri: 'https://example.com/metadata.json',
};

/**
 * Mock authority address
 */
export const TEST_AUTHORITY = 'FA4EafWTpd3WEpB5hzsMjPwWnFBzjN25nKHsStgxBpiT' as Address;

/**
 * Resets all seeded data on a mock RPC created by createMockRpc.
 */
export function resetMockRpc(rpc: Rpc<any>): void {
    const reg = (rpc as any).__registry;
    if (!reg) return;
    reg.accountInfoRegistry.clear();
    reg.programAccountsRegistry.clear();
}

/**
 * Seeds jsonParsed mint details at getAccountInfo for the given address.
 */
export function seedMintDetails(
    rpc: Rpc<any>,
    input: {
        address: Address;
        decimals: number;
        freezeAuthority?: Address;
        mintAuthority?: Address;
        extensions?: any[];
    },
): void {
    const reg = (rpc as any).__registry;
    reg.accountInfoRegistry.set(input.address as string, {
        owner: TOKEN_2022_PROGRAM_ADDRESS,
        jsonParsed: {
            decimals: input.decimals,
            freezeAuthority: input.freezeAuthority,
            mintAuthority: input.mintAuthority,
            extensions: input.extensions ?? [],
        },
    });
}

/**
 * Seeds a token account (ATA) jsonParsed info.
 */
export function seedTokenAccount(
    rpc: Rpc<any>,
    input: {
        address: Address;
        mint: Address;
        owner?: Address;
        state?: 'initialized' | 'frozen';
        amount?: string;
    },
): void {
    const reg = (rpc as any).__registry;
    reg.accountInfoRegistry.set(input.address as string, {
        owner: TOKEN_2022_PROGRAM_ADDRESS,
        jsonParsed: {
            mint: input.mint,
            owner: input.owner ?? ('OwnerMock11111111111111111111111111111111' as Address),
            tokenAmount: { amount: input.amount ?? '0' },
            state: (input.state ?? 'initialized') === 'frozen' ? 'frozen' : 'initialized',
        },
    });
}

/**
 * Seeds a base64 program account entry for getProgramAccounts.
 * Pass already-encoded base64 data.
 */
export function seedProgramAccountBase64(
    rpc: Rpc<any>,
    programAddress: Address,
    entry: { pubkey: Address; dataBase64: string },
): void {
    const reg = (rpc as any).__registry;
    const arr = reg.programAccountsRegistry.get(programAddress as string) || [];
    arr.push(entry);
    reg.programAccountsRegistry.set(programAddress as string, arr);
}

/**
 * Seeds a plain account owner for getAccountInfo calls that only need owner metadata.
 */
export function seedAccountOwner(rpc: Rpc<any>, account: Address, owner: Address): void {
    const reg = (rpc as any).__registry;
    reg.accountInfoRegistry.set(account as string, { owner });
}

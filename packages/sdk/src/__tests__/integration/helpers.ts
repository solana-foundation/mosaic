import type {
    Address,
    Rpc,
    SolanaRpcApi,
    TransactionMessageWithFeePayer,
    TransactionVersion,
    TransactionMessageWithBlockhashLifetime,
    Commitment,
    Signature,
    TransactionSigner,
} from '@solana/kit';
import { MAX_SUPPORTED_TRANSACTION_VERSION } from '@solana/kit';
import type { FullTransaction } from '../../transaction-util.js';
import { setTimeout as sleep } from 'timers/promises';
import type { Client } from './setup.js';
import { createStablecoinInitTransaction } from '../../templates/index.js';
import { createAddToAllowlistTransaction } from '../../management/index.js';
import { isInstructionFailure, sendAndPollConfirm } from './polling.js';
import { TEST_BACKEND } from './env.js';
import { findAssociatedTokenPda, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import {
    inspectToken,
    type AclMode,
    type ScaledUiAmountInfo,
    type TokenAuthorities,
    type TokenExtension,
    type TokenMetadata,
    type TokenSupplyInfo,
    type TokenType,
} from '../../inspection/index.js';

// surfpool resolves every account it hasn't seen through its remote datasource, and a fetch
// from public devnet can stall for ~30 s before it fails and the send is retried.
export const DEFAULT_TIMEOUT = TEST_BACKEND === 'surfpool' ? 120_000 : 60_000;
// Use 'confirmed' commitment to ensure transactions are visible to subsequent RPC reads
// 'processed' is too weak and can cause race conditions where accounts aren't found yet
export const DEFAULT_COMMITMENT = 'confirmed';

export const describeSkipIf = (condition?: boolean) => (condition ? describe.skip : describe);

export const itSkipIf = (condition?: boolean) => (condition ? it.skip : it);

/**
 * Submit a transaction and wait for confirmation. Confirms over HTTP polling rather than
 * the kit's WS subscriptions, which surfpool does not reliably deliver. Throws (with the
 * program logs) if the transaction fails.
 */
export async function sendAndConfirmTransaction(
    client: Client,
    tx: FullTransaction,
    commitment: Commitment = DEFAULT_COMMITMENT,
    skipPreflight = true,
): Promise<Signature> {
    return sendAndPollConfirm(client.rpc, tx, commitment, 30_000, { skipPreflight });
}

/**
 * Poll until the cluster reaches `epoch`, then return its epoch info.
 *
 * Throws straight away on long epochs (the default 432000 slots would take days): the caller
 * needs a validator started with a short `--slots-per-epoch`, which `test-with-validator.js`
 * sets by default. Throws on timeout, so an epoch check can never pass vacuously at epoch 0.
 */
export async function waitForEpochAtLeast(
    rpc: Rpc<SolanaRpcApi>,
    epoch: bigint | number,
    timeoutMs = 30_000,
    commitment: Commitment = DEFAULT_COMMITMENT,
) {
    const target = BigInt(epoch);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const epochInfo = await rpc.getEpochInfo({ commitment }).send();
        if (epochInfo.epoch >= target) {
            return epochInfo;
        }
        if (epochInfo.slotsInEpoch > 10_000n) {
            throw new Error(
                `Cluster epochs are ${epochInfo.slotsInEpoch} slots long, so epoch ${target} is out of reach; ` +
                    'start the validator with a short epoch (e.g. `--slots-per-epoch 32`)',
            );
        }
        if (Date.now() > deadline) {
            throw new Error(`Cluster still at epoch ${epochInfo.epoch} after ${timeoutMs} ms, expected ${target}`);
        }
        await sleep(500);
    }
}

/**
 * Cluster time (Unix seconds) of the block that confirmed `signature`
 */
export async function getConfirmationBlockTime(rpc: Rpc<SolanaRpcApi>, signature: Signature): Promise<bigint> {
    const { value: statuses } = await rpc.getSignatureStatuses([signature]).send();
    const status = statuses[0];
    if (!status) {
        throw new Error(`No status for signature ${signature}`);
    }
    const blockTime = await rpc.getBlockTime(status.slot).send();
    if (blockTime === null) {
        throw new Error(`No block time for slot ${status.slot}`);
    }
    return BigInt(blockTime);
}

/**
 * Get token balance for a wallet
 */
export async function getBalance(
    rpc: Rpc<SolanaRpcApi>,
    wallet: Address,
    mint: Address,
    commitment: Commitment = DEFAULT_COMMITMENT,
): Promise<bigint> {
    const [ata] = await findAssociatedTokenPda({ owner: wallet, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS, mint });

    const accountInfo = await rpc.getAccountInfo(ata, { encoding: 'jsonParsed', commitment }).send();

    if (!accountInfo?.value?.data) {
        return 0n;
    }

    const balance = await rpc.getTokenAccountBalance(ata, { commitment }).send();
    return BigInt(balance.value.amount);
}

/**
 * Check if an account is frozen
 */
export async function isAccountFrozen(
    rpc: Rpc<SolanaRpcApi>,
    wallet: Address,
    mint: Address,
    commitment: Commitment = DEFAULT_COMMITMENT,
): Promise<boolean> {
    const [ata] = await findAssociatedTokenPda({ owner: wallet, tokenProgram: TOKEN_2022_PROGRAM_ADDRESS, mint });

    const accountInfo = await rpc.getAccountInfo(ata, { encoding: 'jsonParsed', commitment }).send();

    if (!accountInfo?.value?.data) {
        return false;
    }

    const parsed = (accountInfo.value.data as any).parsed?.info;
    return parsed?.state === 'frozen';
}

/**
 * Assert transaction succeeded
 */
export function assertTxSuccess(signature: string): void {
    expect(signature).toBeDefined();
    expect(typeof signature).toBe('string');
    expect(signature.length).toBeGreaterThan(0);
}

/**
 * Assert a transaction landed on chain and succeeded. Unlike `assertTxSuccess`, which only
 * checks the signature string, this reads the transaction back from the cluster.
 */
export async function assertTxLanded(rpc: Rpc<SolanaRpcApi>, signature: Signature): Promise<void> {
    const tx = await rpc
        .getTransaction(signature, {
            commitment: 'confirmed',
            encoding: 'base64',
            maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
        })
        .send();
    expect(tx).not.toBeNull();
    expect(tx?.meta?.err).toBeNull();
}

/**
 * Create an SRFC-37 mint the way the stablecoin template's single-signer flow does it: Token ACL
 * config (the freeze authority moves to the config PDA), an ABL list in `aclMode`, and
 * permissionless thaw. Allowlist mints are born with frozen accounts, blocklist mints with
 * initialized ones. `authority` is the mint authority, the fee payer, and the Token ACL / ABL
 * authority (so it is also who freezes and thaws through Token ACL). Needs the real Token ACL and
 * ABL programs, so surfpool leg only.
 */
export async function createSrfc37Mint(
    client: Client,
    authority: TransactionSigner<string>,
    mint: TransactionSigner<string>,
    aclMode: 'allowlist' | 'blocklist',
    permanentDelegate?: Address,
): Promise<void> {
    const createTx = await createStablecoinInitTransaction(
        client.rpc,
        `SRFC-37 ${aclMode} token`,
        'SRFC',
        6,
        'https://example.com/srfc.json',
        authority,
        mint,
        authority,
        aclMode,
        undefined,
        undefined,
        undefined,
        permanentDelegate,
        true,
    );
    await assertTxLanded(client.rpc, await sendAndConfirmTransaction(client, createTx));
}

/** Add `wallet` to the mint's ABL allowlist, so the gate approves permissionless thaws of its accounts. */
export async function addToAllowlist(
    client: Client,
    mint: Address,
    wallet: Address,
    authority: TransactionSigner<string>,
): Promise<void> {
    const tx = await createAddToAllowlistTransaction(client.rpc, mint, wallet, authority);
    await assertTxLanded(client.rpc, await sendAndConfirmTransaction(client, tx));
}

export async function assertMemo(
    rpc: Rpc<SolanaRpcApi>,
    transactionId: Signature,
    memo: string,
    commitment: Commitment = 'confirmed', // method doesn't support processed commitment
): Promise<void> {
    const transaction = await rpc
        .getTransaction(transactionId, {
            commitment,
            encoding: 'base64',
            maxSupportedTransactionVersion: MAX_SUPPORTED_TRANSACTION_VERSION,
        })
        .send();
    const logs = transaction?.meta?.logMessages;
    expect(transaction?.meta?.logMessages).toBeDefined();
    const joinedLogs = logs?.join('\n');
    expect(joinedLogs).toContain(`${memo}`);
}

/**
 * Assert a program rejects the transaction: one of its instructions must fail. Sends with
 * preflight enabled so a program error rejects at simulation, without a round of confirmation
 * polling, on every backend. Any other failure (a send that never reached a program, a network
 * or decode error, a blockhash or fee problem) is rethrown, so it can't pass a negative-path test.
 */
export async function assertTxFailure(client: Client, transactionToThrow: FullTransaction): Promise<void> {
    let error: unknown;
    try {
        await sendAndConfirmTransaction(client, transactionToThrow, DEFAULT_COMMITMENT, false);
    } catch (e) {
        error = e;
    }
    if (error === undefined) {
        throw new Error('Expected the transaction to fail, but it confirmed');
    }
    if (!isInstructionFailure(error)) {
        throw new Error('Expected a program to reject the transaction, but the send failed for another reason', {
            cause: error,
        });
    }
}

/**
 * Assert single balance for a wallet
 */
export async function assertBalance(
    rpc: Rpc<SolanaRpcApi>,
    wallet: Address,
    mint: Address,
    expectedAmount: bigint,
    commitment: Commitment = DEFAULT_COMMITMENT,
): Promise<void> {
    let balance: bigint;
    try {
        balance = await getBalance(rpc, wallet, mint, commitment);
    } catch {
        balance = 0n;
    }
    expect(balance).toBe(expectedAmount);
}

/**
 * Assert multiple balances at once
 */
export async function assertBalances(
    rpc: Rpc<SolanaRpcApi>,
    assertions: Array<{
        wallet: Address;
        mint: Address;
        expectedAmount: bigint;
    }>,
    commitment: Commitment = DEFAULT_COMMITMENT,
): Promise<void> {
    await Promise.all(
        assertions.map(assertion =>
            assertBalance(rpc, assertion.wallet, assertion.mint, assertion.expectedAmount, commitment),
        ),
    );
}

export interface AssertTokenOptions {
    exists?: boolean;
    supplyInfo?: TokenSupplyInfo;
    authorities?: Partial<TokenAuthorities>;
    extensions?: TokenExtension[];
    tokenType?: TokenType;
    isPausable?: boolean;
    aclMode?: AclMode;
    enableSrfc37?: boolean;
    scaledUiAmount?: ScaledUiAmountInfo;
    metadata?: TokenMetadata;
}

/**
 * Assert token state matches expected values
 */
export async function assertToken(
    rpc: Rpc<SolanaRpcApi>,
    mintAddress: Address,
    expected: AssertTokenOptions,
    commitment: Commitment = DEFAULT_COMMITMENT,
): Promise<void> {
    const exists = expected.exists ?? true;
    const tokenInspection = inspectToken(rpc, mintAddress, commitment);

    // Verify token status
    if (!exists) {
        await expect(tokenInspection).rejects.toThrow();
        return;
    }
    const inspection = await tokenInspection;
    expect(inspection).toBeDefined();
    expect(inspection.programId).toBe(TOKEN_2022_PROGRAM_ADDRESS);
    expect(inspection.isToken2022).toBe(true);

    // Verify authorities
    if (expected.authorities) {
        for (const authority of Object.keys(expected.authorities) as Array<keyof TokenAuthorities>) {
            expect(inspection.authorities[authority]).toBe(expected.authorities[authority]);
        }
    }

    // Verify token type
    if (expected.tokenType) {
        expect(inspection.detectedPatterns).toContain(expected.tokenType);
    }

    // Verify supply info
    if (expected.supplyInfo) {
        expect(inspection.supplyInfo).toEqual(expected.supplyInfo);
    }

    // Verify extensions (use partial matching to handle null/undefined differences)
    if (expected.extensions) {
        for (const expectedExtension of expected.extensions) {
            const matchingExtension = inspection.extensions.find(ext => ext.name === expectedExtension.name);
            expect(matchingExtension).toBeDefined();
            expect(matchingExtension).toMatchObject(expectedExtension);
        }
    }

    // Verify is pausable
    if (expected.isPausable !== undefined) {
        expect(inspection.isPausable).toBe(expected.isPausable);
    }

    // Verify acl mode
    if (expected.aclMode) {
        expect(inspection.aclMode).toBe(expected.aclMode);
    }

    // Verify enable Srfc37
    if (expected.enableSrfc37 !== undefined) {
        expect(inspection.enableSrfc37).toBe(expected.enableSrfc37);
    }

    // Verify scaled UI amount (partial: the schedule fields are only checked when given)
    if (expected.scaledUiAmount) {
        expect(inspection.scaledUiAmount).toMatchObject(expected.scaledUiAmount);
    }

    // Verify metadata
    if (expected.metadata) {
        if (expected.metadata.name) {
            expect(inspection.metadata?.name).toBe(expected.metadata.name);
        }
        if (expected.metadata.symbol) {
            expect(inspection.metadata?.symbol).toBe(expected.metadata.symbol);
        }
        if (expected.metadata.uri) {
            expect(inspection.metadata?.uri).toBe(expected.metadata.uri);
        }
        if (expected.metadata.updateAuthority) {
            expect(inspection.metadata?.updateAuthority).toBe(expected.metadata.updateAuthority.toString());
        }
        if (expected.metadata.additionalMetadata) {
            for (const [key, value] of expected.metadata.additionalMetadata.entries()) {
                expect(inspection.metadata?.additionalMetadata?.get(key)).toBe(value);
            }
        }
    }
}

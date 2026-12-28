/**
 * HOO-3263 spike (throwaway branch, never merged): post-quantum PoC for Mosaic on edgenet.
 *
 * Takes the unchanged Mosaic SDK builders, rebuilds each returned v0 message as a v2 (SIMD-0759)
 * message, and drives a Token-2022 stablecoin whose authorities are an ML-DSA-44 typed signer.
 *
 * Run:  pnpm --filter @solana/mosaic-cli exec tsx spike/pq-poc.ts
 * Env:  RPC_URL (default https://edgenet.solana.com), RPC_SUBSCRIPTIONS_URL (default wss://edgenet.solana.com),
 *       WALLETS_DIR (default ~/gdrive/dev/hoodies/solana-foundation/shared-wallets),
 *       POC_OUT (results JSON path), PQ_POC_MODE=addresses (print addresses only).
 *
 * Never prints key material.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
    appendTransactionMessageInstructions,
    assertIsSendableTransaction,
    assertIsTransactionWithBlockhashLifetime,
    createKeyPairSignerFromBytes,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    createTransactionMessage,
    createTypedSigner,
    generateKeyPairSigner,
    getBase64EncodedWireTransaction,
    getSignatureFromTransaction,
    getSignersFromTransactionMessage,
    getTransactionSize,
    getTransactionSizeLimit,
    isOffCurveAddress,
    isSolanaError,
    lamports,
    ML_DSA_44_SIGNATURE_SCHEME,
    pipe,
    sendAndConfirmTransactionFactory,
    setTransactionMessageConfig,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
    signTransactionMessageWithSigners,
    SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE,
    type Address,
    type Instruction,
    type Signature,
    type TransactionSigner,
} from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import { AuthorityType, findAssociatedTokenPda, TOKEN_2022_PROGRAM_ADDRESS } from '@solana-program/token-2022';
import {
    createForceTransferTransaction,
    createMintToTransaction,
    createPauseTransaction,
    createResumeTransaction,
    createStablecoinInitTransaction,
    getFreezeTransaction,
    getThawTransaction,
    getUpdateAuthorityInstructions,
    inspectToken,
    parseConfirmedTransaction,
    parseTokenTransaction,
} from '@solana/mosaic-sdk';

// ---------------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------------

const RPC_URL = process.env.RPC_URL ?? 'https://edgenet.solana.com';
const RPC_SUBSCRIPTIONS_URL = process.env.RPC_SUBSCRIPTIONS_URL ?? 'wss://edgenet.solana.com';
const WALLETS_DIR = process.env.WALLETS_DIR ?? join(homedir(), 'gdrive/dev/hoodies/solana-foundation/shared-wallets');
const POC_OUT = process.env.POC_OUT ?? 'pq-poc-results.json';
const CONFIRM_TIMEOUT_MS = Number(process.env.CONFIRM_TIMEOUT_MS ?? 45_000);
const DATA_LIMIT = 16 * 1024 * 1024;

const rpc = createSolanaRpc(RPC_URL);
const rpcSubscriptions = createSolanaRpcSubscriptions(RPC_SUBSCRIPTIONS_URL);
const sendAndConfirm = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions } as never);

const T0 = Date.now();
if (process.env.POC_TRACE) {
    const orig = console.log.bind(console);
    console.log = (...a: unknown[]) => {
        if (a.length === 1 && a[0] === undefined) orig(`[console.log(undefined) from]\n${new Error().stack}`);
        orig(...a);
    };
    const ow = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
        if (String(chunk).trim() === 'undefined') ow(`[stdout 'undefined' from]\n${new Error().stack}\n`);
        return (ow as (...x: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stdout.write;
}
const log = (...a: unknown[]) => console.log(...a);
let phase = 'start';
const setPhase = (p: string) => {
    phase = p;
    if (process.env.POC_TRACE) console.log(`    [${((Date.now() - T0) / 1000).toFixed(1)}s] ${p}`);
};
process.on('unhandledRejection', e =>
    console.log(`    [unhandledRejection in ${phase}] ${String((e as Error)?.stack ?? e)}`),
);
if (process.env.POC_TRACE) {
    setInterval(() => {
        const m = process.memoryUsage();
        console.log(
            `    [hb ${((Date.now() - T0) / 1000).toFixed(0)}s] phase=${phase} rss=${(m.rss / 1e6).toFixed(0)}MB heap=${(m.heapUsed / 1e6).toFixed(0)}MB`,
        );
    }, 15_000).unref();
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

async function loadEd25519(name: string) {
    const bytes = new Uint8Array(JSON.parse(readFileSync(join(WALLETS_DIR, `${name}.json`), 'utf8')) as number[]);
    return createKeyPairSignerFromBytes(bytes);
}

async function mlDsaSignerFromSeed(seed: Uint8Array) {
    const keys = ml_dsa44.keygen(seed);
    return createTypedSigner({
        publicKey: keys.publicKey,
        scheme: ML_DSA_44_SIGNATURE_SCHEME,
        sign: (message, context) =>
            ml_dsa44.sign(message as Uint8Array, keys.secretKey, { context: context as Uint8Array }),
    });
}

async function loadMlDsa(name: string) {
    const file = JSON.parse(readFileSync(join(WALLETS_DIR, `${name}.json`), 'utf8')) as {
        scheme: string;
        seed: number[];
    };
    if (file.scheme !== 'ml-dsa-44' || file.seed.length !== 32) throw new Error(`${name}.json: not an ml-dsa-44 seed`);
    return mlDsaSignerFromSeed(new Uint8Array(file.seed));
}

const a = await loadEd25519('devnet-a'); // Ed25519 issuer + payer
const b = await loadEd25519('devnet-b'); // holder
const pq = await loadMlDsa('pq-a'); // ML-DSA-44 authority (typed-signer PDA)

const labels = new Map<string, string>([
    [a.address, 'a'],
    [b.address, 'b'],
    [pq.address, 'pq'],
]);
const label = (addr: string) => labels.get(addr) ?? `${addr.slice(0, 4)}…`;

if (process.env.PQ_POC_MODE === 'addresses') {
    log(
        json({
            a: a.address,
            b: b.address,
            pq: pq.address,
            pqBump: pq.bump,
            pqOffCurve: isOffCurveAddress(pq.address),
        }),
    );
    process.exit(0);
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

type Row = {
    step: string;
    version: number | string | null;
    signers: string[];
    bytes: number | null;
    limit: number | null;
    idKind: 'hex' | 'base58' | null;
    id: string | null;
    confirmPath: string | null;
    ok: boolean;
    expected?: string;
    error: string | null;
    explorer: string | null;
    fetchedVersion: number | string | null;
    fee: string | null;
    notes: string[];
};
const rows: Row[] = [];
const extra: Record<string, unknown> = {};

type BuiltMessage = {
    version: number | string;
    instructions: readonly Instruction[];
    feePayer: { address: Address };
    lifetimeConstraint: { blockhash: string; lastValidBlockHeight: bigint };
};

/** Rebuilds an SDK-built (v0) message as v2: same instructions, signer objects and lifetime. */
function asV2(message: BuiltMessage, feePayer?: TransactionSigner, computeUnitLimit = 400_000) {
    const payer = feePayer ?? (message.feePayer as unknown as TransactionSigner);
    return pipe(
        createTransactionMessage({ version: 2 }),
        m => setTransactionMessageFeePayerSigner(payer, m),
        m => setTransactionMessageLifetimeUsingBlockhash(message.lifetimeConstraint as never, m),
        m => setTransactionMessageConfig({ computeUnitLimit, loadedAccountsDataSizeLimit: DATA_LIMIT }, m),
        m => appendTransactionMessageInstructions(message.instructions, m),
    );
}

async function freshLifetime() {
    const { value } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    return value;
}

/** A v0 message built exactly like the SDK's buildFullTransaction (not exported from the root barrel). */
async function v0Message(feePayer: TransactionSigner, instructions: readonly Instruction[]) {
    const lifetime = await freshLifetime();
    return pipe(
        createTransactionMessage({ version: 0 }),
        m => setTransactionMessageFeePayerSigner(feePayer, m),
        m => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        m => appendTransactionMessageInstructions(instructions, m),
    );
}

function describeSigners(message: unknown): string[] {
    return getSignersFromTransactionMessage(message as never).map((s: TransactionSigner) => {
        const scheme = (s as { scheme?: number }).scheme;
        return `${label(s.address)}:${scheme === ML_DSA_44_SIGNATURE_SCHEME ? 'ml-dsa-44' : 'ed25519'}`;
    });
}

function fmtErr(e: unknown): string {
    const err = e as { message?: string; name?: string; context?: Record<string, unknown>; cause?: unknown };
    const parts = [err?.message ?? String(e)];
    const code = err?.context?.__code;
    if (code !== undefined) parts.push(`code ${String(code)}`);
    const cause = err?.cause as { message?: string } | undefined;
    if (cause) parts.push(`cause: ${cause.message ?? json(cause)}`);
    const logs = err?.context?.logs;
    if (Array.isArray(logs) && logs.length) parts.push(`logs: ${logs.slice(-6).join(' | ')}`);
    return parts.join(' — ');
}

function isOnChainOrPreflightFailure(e: unknown): boolean {
    if (isSolanaError(e, SOLANA_ERROR__JSON_RPC__SERVER_ERROR_SEND_TRANSACTION_PREFLIGHT_FAILURE)) return true;
    const code = String((e as { context?: { __code?: number } })?.context?.__code ?? '');
    return code.startsWith('705') || code.startsWith('4615'); // TRANSACTION_ERROR__* / INSTRUCTION_ERROR__*
}

async function status(id: string) {
    const { value } = await rpc.getSignatureStatuses([id as Signature]).send();
    return value[0];
}

type Signed = Awaited<ReturnType<typeof signTransactionMessageWithSigners>>;

async function confirm(signed: Signed, id: string, row: Row): Promise<string> {
    try {
        assertIsSendableTransaction(signed);
        assertIsTransactionWithBlockhashLifetime(signed);
        setPhase('confirm: sendAndConfirm');
        await sendAndConfirm(signed as never, {
            commitment: 'confirmed',
            abortSignal: AbortSignal.timeout(CONFIRM_TIMEOUT_MS),
        });
        return 'sendAndConfirmTransactionFactory';
    } catch (e) {
        if (isOnChainOrPreflightFailure(e)) throw e;
        row.notes.push(`sendAndConfirmTransactionFactory failed: ${fmtErr(e)}`);
        log(
            `  … sendAndConfirmTransactionFactory failed (${fmtErr(e)}); falling back to sendTransaction + getSignatureStatuses`,
        );
    }
    let st = await status(id);
    if (!st) {
        try {
            const sent = await rpc
                .sendTransaction(getBase64EncodedWireTransaction(signed), {
                    encoding: 'base64',
                    preflightCommitment: 'confirmed',
                })
                .send();
            row.notes.push(`fallback sendTransaction returned ${sent}`);
        } catch (e) {
            if (!/already been processed|AlreadyProcessed/i.test(fmtErr(e))) throw e;
        }
    }
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        st = await status(id);
        if (st?.err) throw new Error(`on-chain error: ${json(st.err)}`);
        if (st && (st.confirmationStatus === 'confirmed' || st.confirmationStatus === 'finalized'))
            return 'sendTransaction+getSignatureStatuses';
        await sleep(1000);
    }
    throw new Error('fallback: not confirmed within 60s');
}

async function fetchTx(id: string) {
    for (let i = 0; i < 15; i++) {
        setPhase(`fetchTx attempt ${i}`);
        const tx = await rpc
            .getTransaction(id as Signature, {
                commitment: 'confirmed',
                encoding: 'base64',
                maxSupportedTransactionVersion: 2 as never,
            })
            .send();
        if (tx)
            return tx as unknown as {
                version: number | string;
                transaction: readonly [string, 'base64'];
                meta: { fee: bigint; err: unknown; innerInstructions?: unknown; loadedAddresses?: unknown } | null;
            };
        await sleep(1000);
    }
    return null;
}

const explorer = (id: string) =>
    `https://explorer.solana.com/tx/${id}?cluster=custom&customUrl=${encodeURIComponent(RPC_URL)}`;

type Sent = { row: Row; signed?: Signed; fetched?: Awaited<ReturnType<typeof fetchTx>> };

async function send(step: string, build: () => Promise<unknown> | unknown): Promise<Sent> {
    const row: Row = {
        step,
        version: null,
        signers: [],
        bytes: null,
        limit: null,
        idKind: null,
        id: null,
        confirmPath: null,
        ok: false,
        error: null,
        explorer: null,
        fetchedVersion: null,
        fee: null,
        notes: [],
    };
    rows.push(row);
    log(`\n▶ ${step}`);
    try {
        setPhase(`${step}: build`);
        const message = (await build()) as BuiltMessage;
        row.version = message.version;
        row.signers = describeSigners(message);
        setPhase(`${step}: sign`);
        const signed = await signTransactionMessageWithSigners(message as never);
        row.bytes = getTransactionSize(signed);
        row.limit = getTransactionSizeLimit(signed);
        const id = getSignatureFromTransaction(signed);
        row.id = id;
        row.idKind = /^[0-9a-f]{64}$/.test(id) ? 'hex' : 'base58';
        row.explorer = explorer(id);
        log(
            `  v${row.version} signers=${row.signers.join(',')} size=${row.bytes}/${row.limit} id(${row.idKind})=${id}`,
        );
        row.confirmPath = await confirm(signed, id, row);
        setPhase(`${step}: confirmed, fetching`);
        const fetched = await fetchTx(id);
        row.fetchedVersion = fetched?.version ?? null;
        row.fee = fetched?.meta?.fee?.toString() ?? null;
        if (!fetched) row.notes.push('getTransaction(maxSupportedTransactionVersion: 2) returned null');
        if (fetched?.meta?.err) throw new Error(`landed with error: ${json(fetched.meta.err)}`);
        row.ok = true;
        log(`  ✔ confirmed via ${row.confirmPath}; getTransaction v=${row.fetchedVersion} fee=${row.fee}`);
        log(`    ${row.explorer}`);
        return { row, signed, fetched };
    } catch (e) {
        row.error = fmtErr(e);
        log(`  ✘ ${row.error}`);
        return { row };
    }
}

/** Records a non-transaction check (inspection, parse, simulate) as a row. */
async function check(step: string, fn: () => Promise<{ ok: boolean; detail: unknown; expected?: string }>) {
    const row: Row = {
        step,
        version: null,
        signers: [],
        bytes: null,
        limit: null,
        idKind: null,
        id: null,
        confirmPath: null,
        ok: false,
        error: null,
        explorer: null,
        fetchedVersion: null,
        fee: null,
        notes: [],
    };
    rows.push(row);
    log(`\n▶ ${step}`);
    try {
        const { ok, detail, expected } = await fn();
        row.ok = ok;
        row.expected = expected;
        row.notes.push(typeof detail === 'string' ? detail : json(detail));
        log(`  ${ok ? '✔' : '✘'} ${row.notes[0]}`);
        if (!ok) row.error = row.notes[0];
    } catch (e) {
        row.error = fmtErr(e);
        const frames = String((e as Error)?.stack ?? '')
            .split('\n')
            .slice(1, 4)
            .map(l => l.trim().replace(/.*mosaic-pq-poc\//, ''));
        if (frames.length) row.notes.push(`stack: ${frames.join(' < ')}`);
        log(`  ✘ ${row.error}${frames.length ? `\n    ${frames.join('\n    ')}` : ''}`);
    }
    return row;
}

async function authoritiesOf(mint: Address) {
    const info = await inspectToken(rpc, mint);
    return info.authorities as Record<string, string | null | undefined>;
}

// ---------------------------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------------------------

const [genesis, version] = await Promise.all([rpc.getGenesisHash().send(), rpc.getVersion().send()]);
log(json({ rpc: RPC_URL, genesis, version, a: a.address, b: b.address, pq: pq.address }));
const URI = 'https://example.com/pq-poc.json';
const SOL = (n: number) => lamports(BigInt(Math.round(n * 1e9)));

// --- 1. Baselines -----------------------------------------------------------------------------
await send('1a baseline: v0 SOL transfer a→b (buildFullTransaction shape)', () =>
    v0Message(a, [getTransferSolInstruction({ source: a, destination: b.address, amount: SOL(0.001) })]),
);
await send('1b baseline: v2 SOL transfer a→b (Ed25519)', async () =>
    asV2(
        (await v0Message(a, [
            getTransferSolInstruction({ source: a, destination: b.address, amount: SOL(0.001) }),
        ])) as unknown as BuiltMessage,
        a,
        10_000,
    ),
);
await send('1c baseline: v2 SOL transfer pq→b (ML-DSA fee payer)', async () =>
    asV2(
        (await v0Message(pq, [
            getTransferSolInstruction({ source: pq, destination: b.address, amount: SOL(0.001) }),
        ])) as unknown as BuiltMessage,
        pq,
        10_000,
    ),
);

// --- 2. Create S1 with Ed25519 authorities ----------------------------------------------------
const s1 = await generateKeyPairSigner();
labels.set(s1.address, 'mintS1');
extra.S1 = s1.address;
const create1 = await send('2 create S1 (v2, all authorities a, fee payer a)', async () =>
    asV2(
        (await createStablecoinInitTransaction(
            rpc,
            'PQ PoC S1',
            'PQS1',
            6,
            URI,
            a,
            s1,
            a,
            'blocklist',
            undefined,
            undefined,
            undefined,
            undefined,
            false,
        )) as unknown as BuiltMessage,
    ),
);
const s1Ok = create1.row.ok;

if (s1Ok) {
    await send('2b control: v0 mint 1 S1 → a, unchanged SDK message (base58 id)', () =>
        createMintToTransaction(rpc, s1.address, a.address, 1, a, a),
    );

    // --- 3. Rotate every authority to the pq PDA ----------------------------------------------
    const roles = [
        AuthorityType.MintTokens,
        AuthorityType.FreezeAccount,
        AuthorityType.Pause,
        AuthorityType.ConfidentialTransferMint,
        AuthorityType.PermanentDelegate,
        AuthorityType.MetadataPointer,
        'Metadata' as const,
    ];
    extra.authoritiesBeforeRotation = await authoritiesOf(s1.address);
    await send('3 rotate S1: 7 authorities a → pq in one v2 tx (signed by a)', async () => {
        const instructions = roles.flatMap(role =>
            getUpdateAuthorityInstructions({ mint: s1.address, role, currentAuthority: a, newAuthority: pq.address }),
        );
        return asV2((await v0Message(a, instructions)) as unknown as BuiltMessage);
    });
    await check('3 check: inspectToken(S1) authorities are all the pq PDA; PDA is off-curve', async () => {
        const auth = await authoritiesOf(s1.address);
        extra.authoritiesAfterRotation = auth;
        const set = Object.entries(auth).filter(([, v]) => v);
        const notPq = set.filter(([, v]) => v !== pq.address);
        const offCurve = isOffCurveAddress(pq.address);
        return {
            ok: notPq.length === 0 && set.length > 0 && offCurve,
            detail: { pqOffCurve: offCurve, set: Object.fromEntries(set.map(([k, v]) => [k, label(v as string)])) },
        };
    });

    // --- 4. Operate S1 with the ML-DSA authority (all v2, mixed fee payers) ---------------------
    const [bAta] = await findAssociatedTokenPda({
        owner: b.address,
        mint: s1.address,
        tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
    });
    const mintTo = await send('4a mint 100 S1 → b (authority pq, fee payer pq)', async () =>
        asV2((await createMintToTransaction(rpc, s1.address, b.address, 100, pq, pq)) as unknown as BuiltMessage),
    );
    if (mintTo.fetched) extra.v2Sample = { step: mintTo.row.step, id: mintTo.row.id, fetched: mintTo.fetched };
    await send('4b pause S1 (authority pq, fee payer a)', async () => {
        const { transactionMessage } = await createPauseTransaction(rpc, {
            mint: s1.address,
            pauseAuthority: pq,
            feePayer: a,
        });
        return asV2(transactionMessage as unknown as BuiltMessage);
    });
    await send('4c resume S1 (authority pq, fee payer pq)', async () => {
        const { transactionMessage } = await createResumeTransaction(rpc, {
            mint: s1.address,
            pauseAuthority: pq,
            feePayer: pq,
        });
        return asV2(transactionMessage as unknown as BuiltMessage);
    });
    await send("4d freeze b's S1 ATA (authority pq, fee payer a)", async () =>
        asV2(
            (await getFreezeTransaction({
                rpc,
                payer: a,
                authority: pq,
                tokenAccount: bAta,
            })) as unknown as BuiltMessage,
        ),
    );
    await send("4e thaw b's S1 ATA (authority pq, fee payer pq)", async () =>
        asV2(
            (await getThawTransaction({
                rpc,
                payer: pq,
                authority: pq,
                tokenAccount: bAta,
            })) as unknown as BuiltMessage,
        ),
    );
    await send('4f force-transfer 10 S1 b → a (permanent delegate pq, fee payer a)', async () =>
        asV2(
            (await createForceTransferTransaction(
                rpc,
                s1.address,
                b.address,
                a.address,
                10,
                pq,
                a,
            )) as unknown as BuiltMessage,
        ),
    );

    // --- 5. Negative: the old Ed25519 authority can no longer mint ------------------------------
    await check('5 negative: simulate v2 mint S1 signed by old authority a', async () => {
        const msg = asV2(
            (await createMintToTransaction(rpc, s1.address, b.address, 1, a, a)) as unknown as BuiltMessage,
        );
        const signed = await signTransactionMessageWithSigners(msg as never);
        const { value } = await rpc
            .simulateTransaction(getBase64EncodedWireTransaction(signed), {
                encoding: 'base64',
                sigVerify: true,
                commitment: 'confirmed',
            })
            .send();
        const err = json(value.err);
        // Token-2022 error 4 = OwnerMismatch.
        return {
            ok: /"Custom":"?4"?[,}]/.test(err),
            expected: 'InstructionError Custom 4 (OwnerMismatch)',
            detail: { err: value.err, logs: (value.logs ?? []).slice(-4) },
        };
    });
}

// --- 6. Create S2 directly with ML-DSA authorities ---------------------------------------------
const s2 = await generateKeyPairSigner();
labels.set(s2.address, 'mintS2');
extra.S2 = s2.address;
const create2 = await send('6 create S2 (v2, all authorities pq, fee payer pq, Ed25519 mint keypair)', async () =>
    asV2(
        (await createStablecoinInitTransaction(
            rpc,
            'PQ PoC S2',
            'PQS2',
            6,
            URI,
            pq,
            s2,
            pq,
            'blocklist',
            undefined,
            undefined,
            undefined,
            undefined,
            false,
        )) as unknown as BuiltMessage,
    ),
);
if (create2.row.ok) {
    await check('6 check: inspectToken(S2) authorities are all the pq PDA', async () => {
        const auth = await authoritiesOf(s2.address);
        extra.authoritiesS2 = auth;
        const set = Object.entries(auth).filter(([, v]) => v);
        return {
            ok: set.length > 0 && set.every(([, v]) => v === pq.address),
            detail: Object.fromEntries(set.map(([k, v]) => [k, label(v as string)])),
        };
    });
    await send('6b mint 5 S2 → b (authority pq, fee payer pq)', async () =>
        asV2((await createMintToTransaction(rpc, s2.address, b.address, 5, pq, pq)) as unknown as BuiltMessage),
    );
}

// --- 7. Size probe: two ML-DSA signers ---------------------------------------------------------
const pq2 = await mlDsaSignerFromSeed(crypto.getRandomValues(new Uint8Array(32)));
labels.set(pq2.address, 'pq2');
await send('7 size probe: v2 with two ML-DSA signers (pq pays, pq→pq2→a)', async () =>
    asV2(
        (await v0Message(pq, [
            getTransferSolInstruction({ source: pq, destination: pq2.address, amount: SOL(0.01) }),
            getTransferSolInstruction({ source: pq2, destination: a.address, amount: SOL(0.001) }),
        ])) as unknown as BuiltMessage,
        pq,
        10_000,
    ),
);

// --- 8. Inspection gap: SDK parsers on a fetched v2 tx -----------------------------------------
const sample = extra.v2Sample as { id: string; fetched: NonNullable<Awaited<ReturnType<typeof fetchTx>>> } | undefined;
if (sample) {
    await check('8a parseTokenTransaction(wire bytes) on a v2 tx', async () => {
        const parsed = parseTokenTransaction({ format: 'base64', data: sample.fetched.transaction[0] });
        return {
            ok: true,
            detail: {
                version: parsed.version,
                feePayer: parsed.feePayer,
                instructions: parsed.instructions.map(i => `${i.programLabel}:${i.category}`),
            },
        };
    });
    await check('8b parseConfirmedTransaction(getTransaction response) on a v2 tx', async () => {
        const parsed = parseConfirmedTransaction(sample.fetched as never);
        return {
            ok: true,
            detail: {
                version: parsed.version,
                feePayer: parsed.feePayer,
                instructions: parsed.instructions.map(i => `${i.programLabel}:${i.category}`),
                // HOO-3268: each signer's scheme, read from the signature bytes.
                signers: parsed.signers.map(
                    s => `${labels.get(s.address) ?? s.address}:${s.scheme}${s.signed ? '' : ' (unsigned)'}`,
                ),
            },
        };
    });
    await check('8c getTransaction(v2 id, maxSupportedTransactionVersion: 0), as the app fetches', async () => {
        try {
            const tx = await rpc
                .getTransaction(sample.id as Signature, {
                    commitment: 'confirmed',
                    encoding: 'base64',
                    maxSupportedTransactionVersion: 0,
                })
                .send();
            return { ok: false, detail: `returned ${tx ? 'a transaction' : 'null'}`, expected: 'RPC error' };
        } catch (e) {
            return { ok: true, detail: fmtErr(e), expected: 'RPC error' };
        }
    });
} else {
    rows.push({
        step: '8 inspection gap',
        version: null,
        signers: [],
        bytes: null,
        limit: null,
        idKind: null,
        id: null,
        confirmPath: null,
        ok: false,
        error: 'skipped: no fetched v2 sample (step 4a failed)',
        explorer: null,
        fetchedVersion: null,
        fee: null,
        notes: [],
    });
}

// ---------------------------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------------------------

log('\n\nRESULTS');
const table = rows.map(r => ({
    step: r.step.slice(0, 64),
    v: r.version ?? '',
    signers: r.signers.join(' '),
    bytes: r.bytes ? `${r.bytes}/${r.limit}` : '',
    id: r.idKind ?? '',
    confirm: r.confirmPath === 'sendAndConfirmTransactionFactory' ? 'factory' : (r.confirmPath ?? ''),
    result: r.ok ? 'ok' : `ERR ${(r.error ?? '').slice(0, 80)}`,
}));
console.table(table);
writeFileSync(
    POC_OUT,
    json({
        runAt: new Date().toISOString(),
        rpc: RPC_URL,
        genesis,
        version,
        pq: pq.address,
        pq2: pq2.address,
        rows,
        extra,
    }),
);
log(`wrote ${POC_OUT}`);
process.exit(0);

import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
    createKeyPairSignerFromBytes,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    generateKeyPairSigner,
    lamports,
    sendAndConfirmTransactionFactory,
    signTransactionMessageWithSigners,
    assertIsTransactionWithBlockhashLifetime,
    type Address,
    type KeyPairSigner,
} from '@solana/kit';
import { createCustomTokenInitTransaction, inspectToken } from '@solana/mosaic-sdk';

/**
 * Runs `mosaic transfer-hook set|clear|show` as a real process against a validator and reads
 * every change back from the mint (HOO-1960). The hook program is never called (no transfer is
 * sent), so any address will do as a program id.
 */

const RPC_URL = process.env.SOLANA_RPC_URL || 'http://127.0.0.1:8899';
const WS_URL = process.env.SOLANA_WS_URL || 'ws://127.0.0.1:8900';
const TIMEOUT = 60_000;

const PACKAGE_ROOT = resolve(__dirname, '../../..');
const TSX = join(PACKAGE_ROOT, 'node_modules/.bin/tsx');
const CLI_ENTRY = join(PACKAGE_ROOT, 'src/index.ts');

const rpc = createSolanaRpc(RPC_URL);
const sendAndConfirm = sendAndConfirmTransactionFactory({
    rpc,
    rpcSubscriptions: createSolanaRpcSubscriptions(WS_URL),
});

interface CliResult {
    code: number | null;
    stdout: string;
    stderr: string;
}

function runCli(args: string[]): Promise<CliResult> {
    return new Promise((resolvePromise, reject) => {
        const proc = spawn(TSX, [CLI_ENTRY, '--rpc-url', RPC_URL, ...args], {
            cwd: PACKAGE_ROOT,
            env: { ...process.env, FORCE_COLOR: '0' },
        });
        let stdout = '';
        let stderr = '';
        proc.stdout.on('data', chunk => (stdout += chunk));
        proc.stderr.on('data', chunk => (stderr += chunk));
        proc.on('error', reject);
        proc.on('close', code => resolvePromise({ code, stdout, stderr }));
    });
}

// A keypair the CLI can load from disk: the Solana CLI format is the 32-byte seed then the public key
async function createKeypairFile(dir: string, name: string): Promise<{ path: string; signer: KeyPairSigner }> {
    const jwk = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
    const bytes = new Uint8Array([...Buffer.from(jwk.d!, 'base64url'), ...Buffer.from(jwk.x!, 'base64url')]);
    const path = join(dir, `${name}.json`);
    writeFileSync(path, JSON.stringify([...bytes]));
    return { path, signer: await createKeyPairSignerFromBytes(bytes) };
}

async function airdrop(address: Address): Promise<void> {
    await rpc.requestAirdrop(address, lamports(1_000_000_000n), { commitment: 'confirmed' }).send();
    for (let i = 0; i < 60; i++) {
        const { value } = await rpc.getBalance(address, { commitment: 'confirmed' }).send();
        if (value > 0n) return;
        await new Promise(r => setTimeout(r, 500));
    }
    throw new Error(`Airdrop to ${address} did not land`);
}

describe('mosaic transfer-hook (validator)', () => {
    let dir: string;
    let authority: { path: string; signer: KeyPairSigner };
    let stranger: { path: string; signer: KeyPairSigner };
    let mint: Address;

    const createMint = async (enableTransferHook: boolean): Promise<Address> => {
        const mintSigner = await generateKeyPairSigner();
        const tx = await createCustomTokenInitTransaction(
            rpc,
            'Hook Token',
            'HOOK',
            6,
            'https://example.com/hook.json',
            authority.signer,
            mintSigner,
            authority.signer,
            { enableTransferHook },
        );
        const signed = await signTransactionMessageWithSigners(tx);
        assertIsTransactionWithBlockhashLifetime(signed);
        await sendAndConfirm(signed, { commitment: 'confirmed' });
        return mintSigner.address;
    };

    const readTransferHook = async () => (await inspectToken(rpc, mint)).transferHook;

    const hookCli = (args: string[], keypair = authority.path) =>
        runCli(['--keypair', keypair, 'transfer-hook', ...args]);

    beforeAll(async () => {
        dir = mkdtempSync(join(tmpdir(), 'mosaic-cli-transfer-hook-'));
        authority = await createKeypairFile(dir, 'authority');
        stranger = await createKeypairFile(dir, 'stranger');
        await airdrop(authority.signer.address);
    }, TIMEOUT);

    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    beforeEach(async () => {
        mint = await createMint(true);
    }, TIMEOUT);

    it(
        'shows a hook reserved at creation as inactive, with its authority',
        async () => {
            const { code, stdout } = await hookCli(['show', '-m', mint]);

            expect(code).toBe(0);
            expect(stdout).toContain(`Mint Address: ${mint}`);
            expect(stdout).toContain('Transfer Hook: inactive (no hook program)');
            expect(stdout).toContain(`Transfer Hook Authority: ${authority.signer.address}`);
        },
        TIMEOUT,
    );

    it(
        'sets, shows and clears the hook program',
        async () => {
            const programId = (await generateKeyPairSigner()).address;

            const set = await hookCli(['set', '-m', mint, '-p', programId]);
            expect(set.code).toBe(0);
            expect(await readTransferHook()).toEqual({ programId, authority: authority.signer.address });

            const shown = await hookCli(['show', '-m', mint]);
            expect(shown.code).toBe(0);
            expect(shown.stdout).toContain(`Transfer Hook: ${programId}`);

            const cleared = await hookCli(['clear', '-m', mint]);
            expect(cleared.code).toBe(0);
            expect(await readTransferHook()).toEqual({ programId: null, authority: authority.signer.address });

            const shownCleared = await hookCli(['show', '-m', mint]);
            expect(shownCleared.stdout).toContain('Transfer Hook: inactive (no hook program)');
        },
        TIMEOUT,
    );

    it(
        'treats clearing an inactive hook as a no-op',
        async () => {
            const { code, stdout } = await hookCli(['clear', '-m', mint]);

            expect(code).toBe(0);
            expect(stdout).toContain('No change needed');
            expect(await readTransferHook()).toEqual({ programId: null, authority: authority.signer.address });
        },
        TIMEOUT,
    );

    it(
        'refuses to set the hook when the signer is not the hook authority',
        async () => {
            const programId = (await generateKeyPairSigner()).address;

            const { code, stderr } = await hookCli(['set', '-m', mint, '-p', programId], stranger.path);

            expect(code).toBe(1);
            expect(stderr).toContain('is not the transfer hook authority');
            expect((await readTransferHook())?.programId).toBeNull();
        },
        TIMEOUT,
    );

    it(
        'prints an unsigned transaction with --raw-tx and leaves the mint unchanged',
        async () => {
            const programId = (await generateKeyPairSigner()).address;

            const { code, stdout } = await runCli([
                '--raw-tx',
                'b64',
                '--authority',
                authority.signer.address,
                'transfer-hook',
                'set',
                '-m',
                mint,
                '-p',
                programId,
            ]);

            expect(code).toBe(0);
            expect(stdout.trim()).toMatch(/^[A-Za-z0-9+/]+=*$/);
            expect((await readTransferHook())?.programId).toBeNull();
        },
        TIMEOUT,
    );

    it(
        'fails on a mint without the TransferHook extension',
        async () => {
            mint = await createMint(false);

            const shown = await hookCli(['show', '-m', mint]);
            expect(shown.code).toBe(1);
            expect(shown.stderr).toContain('has no TransferHook extension');

            const set = await hookCli(['set', '-m', mint, '-p', (await generateKeyPairSigner()).address]);
            expect(set.code).toBe(1);
            expect(set.stderr).toContain('has no TransferHook extension');
        },
        TIMEOUT,
    );
});

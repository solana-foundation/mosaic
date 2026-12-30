// Bundles test-wallet.ts into a single IIFE for `agent-browser --init-script`,
// with a devnet test keypair embedded.
//
// Usage: node e2e/agent-browser/build-test-wallet.mjs [options]
//   --role a|b           sign with that role's keypair (default a), resolved by
//                        keypairs.mjs exactly as chain.mjs resolves it
//   --keypair <path>     sign with this Solana CLI keypair JSON instead
//   --alt-role b         second keypair, reachable with window.__mosaicTestWallet.switchAccount()
//   --alt <path>         the same, from a file
//   --no-sign-message    leave out solana:signMessage, like a wallet that cannot sign messages
//   --pq-role pq         PQ mode: sign with that role's ML-DSA-44 seed (keypairs.mjs) instead
//                        of an Ed25519 keypair. The account is the seed's typed-signer PDA,
//                        the wallet signs only transaction v2 and has no signMessage. Not
//                        with --keypair, --alt or --alt-role.
//   --pq <path>          the same, from an ML-DSA-44 seed file
//   --out <path>         output file, relative to apps/app/.agent-browser/
//                        (default: test-wallet.js); a path outside it is refused
//
// Prints the address it embedded. Output: apps/app/.agent-browser/<path>,
// which is gitignored because it contains secret keys. Never commit it or
// paste it anywhere.
/* global process, console */
import { build } from 'esbuild';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getBase58Decoder } from '@solana/kit';
import { keypairPath, pqIdentity, readKeypairFile, readPqKeyFile } from './keypairs.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '../..');

function die(message) {
    console.error(`build-test-wallet: ${message}`);
    process.exit(1);
}

const { values: args } = parseArgs({
    options: {
        role: { type: 'string', default: 'a' },
        keypair: { type: 'string' },
        'alt-role': { type: 'string' },
        alt: { type: 'string' },
        'no-sign-message': { type: 'boolean', default: false },
        'pq-role': { type: 'string' },
        pq: { type: 'string' },
        out: { type: 'string', default: 'test-wallet.js' },
    },
});

// Bundles stay inside the gitignored .agent-browser/, whatever --out says.
const outDir = join(appRoot, '.agent-browser');
const outfile = resolve(outDir, args.out);
const inside = relative(outDir, outfile);
if (!inside || inside.startsWith('..') || isAbsolute(inside)) {
    die(`--out ${args.out} is outside ${outDir}: the bundle embeds secret keys`);
}

function pathFor(path, role) {
    if (path) return path;
    try {
        return keypairPath(role);
    } catch (error) {
        die(error.message);
    }
}

function readKeypair(path) {
    try {
        return readKeypairFile(path);
    } catch (error) {
        die(error.message);
    }
}

const pqPath = args.pq ?? (args['pq-role'] ? pathFor(undefined, args['pq-role']) : null);
if (pqPath && (args.keypair || args.alt || args['alt-role'])) {
    die('a PQ wallet (--pq/--pq-role) holds one ML-DSA-44 key: drop --keypair, --alt and --alt-role');
}

let secretKey = null;
let altSecretKey = null;
let pq = null;
let walletAddress;
if (pqPath) {
    let seed;
    try {
        seed = readPqKeyFile(pqPath);
    } catch (error) {
        die(error.message);
    }
    // Derived here because the wallet registers synchronously and the PDA needs WebCrypto's async SHA-256.
    const { address, bump } = await pqIdentity(seed);
    pq = { seed, address, bump };
    walletAddress = address;
} else {
    secretKey = readKeypair(pathFor(args.keypair, args.role));
    const altPath = args.alt ?? (args['alt-role'] ? pathFor(undefined, args['alt-role']) : null);
    altSecretKey = altPath ? readKeypair(altPath) : null;
    // A Solana CLI keypair file is the 32-byte seed followed by the 32-byte public key.
    walletAddress = getBase58Decoder().decode(new Uint8Array(secretKey.slice(32)));
}

mkdirSync(dirname(outfile), { recursive: true });

await build({
    entryPoints: [join(here, 'test-wallet.ts')],
    outfile,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    // Pick the browser builds of @solana/kit so signing uses WebCrypto Ed25519.
    conditions: ['browser'],
    define: {
        __MOSAIC_TEST_SECRET_KEY__: JSON.stringify(secretKey),
        __MOSAIC_TEST_ALT_SECRET_KEY__: JSON.stringify(altSecretKey),
        __MOSAIC_TEST_SIGN_MESSAGE__: JSON.stringify(!pq && !args['no-sign-message']),
        __MOSAIC_TEST_PQ__: JSON.stringify(pq),
    },
    legalComments: 'none',
    logLevel: 'warning',
});
// Owner-only: the bundle embeds secret keys.
chmodSync(outfile, 0o600);

const modes = [
    pq && 'ML-DSA-44, tx v2 only',
    altSecretKey && 'alt account',
    !pq && args['no-sign-message'] && 'no signMessage',
].filter(Boolean);
console.log(`build-test-wallet: wrote ${outfile} for ${walletAddress}${modes.length ? ` (${modes.join(', ')})` : ''}`);

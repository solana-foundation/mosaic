// Offline self-test for the agent-browser harness: no browser, no app, no
// network, and throwaway keys generated per run. It checks the parts that
// decide whether a run is reported green: the test wallet's bookkeeping, the
// keypair resolution, and run.sh/lib.sh driven through a stub agent-browser.
//
// Run from apps/app: `node e2e/agent-browser/selftest.mjs` (also `pnpm test`).
/* global process */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import {
    cpSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { runInThisContext } from 'node:vm';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import {
    address,
    blockhash,
    compileTransaction,
    createTransactionMessage,
    getAddressEncoder,
    getBase58Decoder,
    getTransactionDecoder,
    getTransactionEncoder,
    ML_DSA_44_SIGNATURE_SCHEME,
    pipe,
    setTransactionMessageConfig,
    setTransactionMessageFeePayer,
    setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';
import { pqIdentity } from './keypairs.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(HERE, '../..');
const TMP = mkdtempSync(join(tmpdir(), 'mosaic-e2e-selftest-'));
// Bundles this test builds, one per suite: tests run after every suite has been collected.
const BUNDLE = 'selftest-wallet.js';
const KEYS_BUNDLE = 'selftest-keys.js';
const PQ_BUNDLE = 'selftest-pq-wallet.js';

after(() => {
    rmSync(TMP, { recursive: true, force: true });
    for (const name of [BUNDLE, KEYS_BUNDLE, PQ_BUNDLE]) {
        rmSync(join(APP_ROOT, '.agent-browser', name), { force: true });
    }
});

/** Writes a fresh Solana CLI keypair file (seed followed by public key) and returns its path and address. */
function newKeypair(name) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    const pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const path = join(TMP, `${name}.json`);
    writeFileSync(path, JSON.stringify([...seed, ...pub]));
    return { path, address: getBase58Decoder().decode(pub) };
}

const KEY_A = newKeypair('a');
const KEY_B = newKeypair('b');

/** Writes a fresh ML-DSA-44 seed file and returns its path with the PDA, bump and public key it controls. */
async function newPqKey(name) {
    const seed = [...randomBytes(32)];
    const path = join(TMP, `${name}.json`);
    writeFileSync(path, JSON.stringify({ scheme: 'ml-dsa-44', seed }));
    return { path, ...(await pqIdentity(seed)) };
}

const KEY_PQ = await newPqKey('pq');

/**
 * The environment child processes get: no keypair or RPC variables from the
 * caller, and HOME pointed at the scratch directory, so the default
 * ~/.config/solana keypairs can never be the real ones.
 */
const BASE_ENV = {
    ...Object.fromEntries(
        Object.entries(process.env).filter(([k]) => !k.startsWith('MOSAIC_TEST_KEYPAIR') && k !== 'SOLANA_RPC_URL'),
    ),
    HOME: TMP,
};

/** Runs a node script with BASE_ENV plus `env`; returns { status, stdout, stderr }. */
function runNode(script, args, env = {}) {
    const result = spawnSync(process.execPath, [script, ...args], {
        cwd: APP_ROOT,
        env: { ...BASE_ENV, ...env },
        encoding: 'utf8',
    });
    return { status: result.status, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
}

/** Runs build-test-wallet.mjs; returns the address it says it embedded. */
function buildWallet(args, env = {}, out = BUNDLE) {
    const { status, stdout, stderr } = runNode(join(HERE, 'build-test-wallet.mjs'), [...args, '--out', out], env);
    assert.equal(status, 0, stderr);
    const embedded = / for ([1-9A-HJ-NP-Za-km-z]{32,44})/.exec(stdout);
    assert.ok(embedded, `no address in: ${stdout}`);
    return embedded[1];
}

// ---------------------------------------------------------------------------
// Keypairs: one resolution for the wallet bundle and chain.mjs
// ---------------------------------------------------------------------------

describe('keypairs', () => {
    test('chain.mjs runs through a symlinked path', () => {
        const link = join(TMP, 'linked-harness');
        symlinkSync(HERE, link, 'dir');
        const chain = join(link, 'chain.mjs');
        const address = runNode(chain, ['address', '--role', 'a'], { MOSAIC_TEST_KEYPAIR_A: KEY_A.path });
        assert.equal(address.status, 0, address.stderr);
        assert.equal(address.stdout, KEY_A.address);
        const bogus = runNode(chain, ['no-such-command']);
        assert.equal(bogus.status, 1);
        assert.match(bogus.stderr, /unknown command 'no-such-command'/);
    });

    test('the wallet bundle and chain.mjs use the same key by default', () => {
        const chainAddress = env => {
            const { status, stdout, stderr } = runNode(join(HERE, 'chain.mjs'), ['address', '--role', 'a'], env);
            assert.equal(status, 0, stderr);
            return stdout;
        };
        const legacy = { MOSAIC_TEST_KEYPAIR: KEY_A.path };
        assert.equal(buildWallet([], legacy, KEYS_BUNDLE), KEY_A.address);
        assert.equal(chainAddress(legacy), KEY_A.address);
        const both = { MOSAIC_TEST_KEYPAIR: KEY_A.path, MOSAIC_TEST_KEYPAIR_A: KEY_B.path };
        assert.equal(buildWallet([], both, KEYS_BUNDLE), KEY_B.address);
        assert.equal(chainAddress(both), KEY_B.address);
        assert.equal(buildWallet(['--role', 'b'], { MOSAIC_TEST_KEYPAIR_B: KEY_A.path }, KEYS_BUNDLE), KEY_A.address);
    });

    test('the PQ bundle and chain.mjs resolve the pq role to the same typed-signer PDA', () => {
        const env = { MOSAIC_TEST_KEYPAIR_PQ: KEY_PQ.path };
        assert.equal(buildWallet(['--pq-role', 'pq'], env, KEYS_BUNDLE), KEY_PQ.address);
        const chain = runNode(join(HERE, 'chain.mjs'), ['address', '--role', 'pq'], env);
        assert.equal(chain.status, 0, chain.stderr);
        assert.equal(chain.stdout, KEY_PQ.address);
        const fund = runNode(
            join(HERE, 'chain.mjs'),
            ['fund', '--role', 'pq', '--to', KEY_A.address, '--sol', '1'],
            env,
        );
        assert.equal(fund.status, 1);
        assert.match(fund.stderr, /holds an ML-DSA-44 key/);
    });

    test('a PQ bundle refuses a second key and a file that is not an ML-DSA-44 seed', () => {
        const build = args => runNode(join(HERE, 'build-test-wallet.mjs'), [...args, '--out', KEYS_BUNDLE]);
        const alt = build(['--pq', KEY_PQ.path, '--alt', KEY_B.path]);
        assert.equal(alt.status, 1);
        assert.match(alt.stderr, /holds one ML-DSA-44 key/);
        const notPq = build(['--pq', KEY_A.path]);
        assert.equal(notPq.status, 1);
        assert.match(notPq.stderr, /is not an ML-DSA-44 seed file/);
    });

    test('a bundle cannot be written outside .agent-browser/', () => {
        const { status, stderr } = runNode(join(HERE, 'build-test-wallet.mjs'), ['--out', '../selftest-escape.js'], {
            MOSAIC_TEST_KEYPAIR_A: KEY_A.path,
        });
        assert.equal(status, 1);
        assert.match(stderr, /outside/);
        assert.ok(!existsSync(join(APP_ROOT, 'selftest-escape.js')));
        // What the build wrote before it refused paths: the basename, inside .agent-browser/.
        rmSync(join(APP_ROOT, '.agent-browser', 'selftest-escape.js'), { force: true });
    });

    test('a missing keypair fails the build and names the file', () => {
        const { status, stderr } = runNode(join(HERE, 'build-test-wallet.mjs'), ['--out', KEYS_BUNDLE]);
        assert.equal(status, 1);
        assert.match(stderr, /could not read keypair at .*mosaic-e2e-a\.json/);
    });

    test('a keypair whose public half is not its own is refused by the build and chain.mjs', () => {
        const mismatched = join(TMP, 'mismatched.json');
        const a = JSON.parse(readFileSync(KEY_A.path, 'utf8'));
        const b = JSON.parse(readFileSync(KEY_B.path, 'utf8'));
        writeFileSync(mismatched, JSON.stringify([...a.slice(0, 32), ...b.slice(32)]));
        const env = { MOSAIC_TEST_KEYPAIR_A: mismatched };
        const build = runNode(join(HERE, 'build-test-wallet.mjs'), ['--out', KEYS_BUNDLE], env);
        assert.equal(build.status, 1);
        assert.match(build.stderr, /public key does not match the secret key/);
        const chain = runNode(join(HERE, 'chain.mjs'), ['address', '--role', 'a'], env);
        assert.equal(chain.status, 1);
        assert.match(chain.stderr, /public key does not match the secret key/);
    });
});

// ---------------------------------------------------------------------------
// chain.mjs refuses anything but devnet and localnet
// ---------------------------------------------------------------------------

describe('devnet guard', () => {
    test('only a loopback host or a devnet host name passes', async () => {
        const { isDevnetRpcUrl } = await import('./chain.mjs');
        const cases = {
            'https://api.devnet.solana.com': true,
            'https://devnet.helius-rpc.com/?api-key=k': true,
            'https://solana-devnet.g.alchemy.com/v2/k': true,
            'http://127.0.0.1:8899': true,
            'http://localhost:8899': true,
            'http://[::1]:8899': true,
            'https://rpc.example.com/?cluster=devnet': false,
            'https://mainnet.example.com/devnet': false,
            'https://localhost.example.com': false,
            'https://api.mainnet-beta.solana.com': false,
            'https://mydevnet.example.com': false,
            'https://edgenet.solana.com': true,
            'https://edgenet.solana.com.example.com': false,
            'https://myedgenet.solana.com': false,
            'not a url': false,
        };
        for (const [url, expected] of Object.entries(cases)) assert.equal(isDevnetRpcUrl(url), expected, url);
    });

    test('chain.mjs refuses an RPC whose host name is not devnet', () => {
        const { status, stderr } = runNode(join(HERE, 'chain.mjs'), ['address', '--role', 'a'], {
            MOSAIC_TEST_KEYPAIR_A: KEY_A.path,
            SOLANA_RPC_URL: 'https://rpc.example.com/mainnet?tag=devnet',
        });
        assert.equal(status, 1);
        assert.match(stderr, /refusing to run against/);
    });
});

// ---------------------------------------------------------------------------
// The test wallet
// ---------------------------------------------------------------------------

/**
 * Loads the built bundle into this process the way an init script loads it
 * into a page, and returns the registered wallet and its control surface.
 * Each call evaluates the bundle again, so every wallet starts fresh.
 */
function loadWallet(bundle = BUNDLE) {
    let wallet;
    globalThis.isSecureContext = true;
    globalThis.window = new EventTarget();
    window.addEventListener('wallet-standard:register-wallet', event => event.detail({ register: w => (wallet = w) }));
    runInThisContext(readFileSync(join(APP_ROOT, '.agent-browser', bundle), 'utf8'), { filename: bundle });
    assert.ok(wallet, 'the bundle registered no wallet');
    return { wallet, control: window.__mosaicTestWallet };
}

/** A compiled, unsigned wire transaction with `feePayer` as its only signer. */
function wireTransaction(feePayer) {
    const message = pipe(
        createTransactionMessage({ version: 0 }),
        m => setTransactionMessageFeePayer(address(feePayer), m),
        m =>
            setTransactionMessageLifetimeUsingBlockhash(
                { blockhash: blockhash('1'.repeat(32)), lastValidBlockHeight: 0n },
                m,
            ),
    );
    return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
}

/** The same as a version-2 transaction (SIMD-0759): its empty slots are 65 zero bytes. */
function wireTransactionV2(feePayer) {
    const message = pipe(
        createTransactionMessage({ version: 2 }),
        m => setTransactionMessageFeePayer(address(feePayer), m),
        m =>
            setTransactionMessageLifetimeUsingBlockhash(
                { blockhash: blockhash('1'.repeat(32)), lastValidBlockHeight: 0n },
                m,
            ),
        m => setTransactionMessageConfig({ computeUnitLimit: 1_000, loadedAccountsDataSizeLimit: 1_024 }, m),
    );
    return new Uint8Array(getTransactionEncoder().encode(compileTransaction(message)));
}

async function connected(bundle = BUNDLE) {
    const w = loadWallet(bundle);
    const { accounts } = await w.wallet.features['standard:connect'].connect();
    return { ...w, account: accounts[0] };
}

const signTransaction = (w, account, chain = 'solana:devnet') =>
    w.wallet.features['solana:signTransaction'].signTransaction({
        account,
        chain,
        transaction: wireTransaction(account.address),
    });
const signMessage = (w, account) =>
    w.wallet.features['solana:signMessage'].signMessage({ account, message: new TextEncoder().encode('hello') });
const entry = (kind, n, outcome, account) => ({ kind, n, outcome, account });

describe('test wallet', () => {
    buildWallet(['--keypair', KEY_A.path, '--alt', KEY_B.path]);

    test("the connector's non-standard probe is not a sign request", async () => {
        const w = await connected();
        await assert.rejects(
            w.wallet.features['solana:signTransaction'].signTransaction({
                account: w.account,
                chain: 'solana:devnet',
                transactions: [wireTransaction(w.account.address)],
            }),
            /expected the Wallet Standard `transaction` input/,
        );
        assert.deepEqual(w.control.counts, { signTransaction: 0, signMessage: 0 });
        assert.deepEqual(w.control.log, []);
        assert.equal(w.control.lastError, null);
    });

    test('a signed transaction is counted and logged once', async () => {
        const w = await connected();
        const [{ signedTransaction }] = await signTransaction(w, w.account);
        assert.ok(signedTransaction instanceof Uint8Array);
        assert.equal(w.control.counts.signTransaction, 1);
        assert.deepEqual(w.control.log, [entry('signTransaction', 1, 'signed', KEY_A.address)]);
        assert.equal(w.control.lastError, null);
    });

    test('a request for another chain is counted and logged as refused', async () => {
        const w = await connected();
        await assert.rejects(signTransaction(w, w.account, 'solana:mainnet'), /only signs for solana:devnet/);
        assert.equal(w.control.counts.signTransaction, 1);
        assert.deepEqual(w.control.log, [entry('signTransaction', 1, 'refused', KEY_A.address)]);
        assert.match(w.control.lastError, /only signs for solana:devnet/);
    });

    test('a request for an account that is not connected is counted and logged as refused', async () => {
        const w = await connected();
        assert.equal(w.control.switchAccount(), KEY_B.address);
        await assert.rejects(signTransaction(w, w.account), /is not connected/);
        await assert.rejects(signMessage(w, w.account), /is not connected/);
        assert.deepEqual(w.control.counts, { signTransaction: 1, signMessage: 1 });
        assert.deepEqual(w.control.log, [
            entry('signTransaction', 1, 'refused', KEY_A.address),
            entry('signMessage', 1, 'refused', KEY_A.address),
        ]);
    });

    test("lastError is the most recent request's error and a later success clears it", async () => {
        const w = await connected();
        w.control.refuseSignMessage();
        await assert.rejects(signMessage(w, w.account), /cannot sign solana transactions/);
        assert.match(w.control.lastError, /cannot sign solana transactions/);
        w.control.refuseSignMessage(null);
        await signMessage(w, w.account);
        assert.equal(w.control.lastError, null);
        assert.deepEqual(
            w.control.log.map(r => r.outcome),
            ['refused', 'signed'],
        );
    });

    test('overlapping requests keep their own number and account', async () => {
        const w = await connected();
        w.control.delaySignMs(50);
        const first = signTransaction(w, w.account);
        const second = signTransaction(w, w.account);
        // The user switches accounts while both signatures are pending.
        w.control.switchAccount();
        await Promise.all([first, second]);
        const log = [...w.control.log].sort((x, y) => x.n - y.n);
        assert.deepEqual(log, [
            entry('signTransaction', 1, 'signed', KEY_A.address),
            entry('signTransaction', 2, 'signed', KEY_A.address),
        ]);
    });

    test('a request still pending when reset() runs leaves no trace', async () => {
        const w = await connected();
        w.control.refuseSignMessage();
        w.control.delaySignMs(50);
        const signed = signTransaction(w, w.account);
        const refused = signMessage(w, w.account);
        w.control.reset();
        await Promise.all([signed, assert.rejects(refused)]);
        assert.deepEqual(w.control.counts, { signTransaction: 0, signMessage: 0 });
        assert.deepEqual(w.control.log, []);
        assert.equal(w.control.lastError, null);
        // The next request is booked and logged as usual.
        await signTransaction(w, w.account);
        assert.deepEqual(w.control.log, [entry('signTransaction', 1, 'signed', KEY_A.address)]);
    });

    test('rejectSignTransaction(2) rejects the second request from arming with code 4001', async () => {
        const w = await connected();
        await signTransaction(w, w.account);
        w.control.rejectSignTransaction(2);
        await signTransaction(w, w.account);
        await assert.rejects(signTransaction(w, w.account), error => error.code === 4001);
        assert.match(w.control.lastError, /User rejected/);
        await signTransaction(w, w.account);
        assert.deepEqual(
            w.control.log.map(r => `${r.n}:${r.outcome}`),
            ['1:signed', '2:signed', '3:rejected', '4:signed'],
        );
    });
});

describe('test wallet, PQ mode', () => {
    buildWallet(['--pq', KEY_PQ.path], {}, PQ_BUNDLE);
    const signV2 = (w, account, transaction = wireTransactionV2(account.address)) =>
        w.wallet.features['solana:signTransaction'].signTransaction({ account, chain: 'solana:devnet', transaction });

    test('its account is the typed-signer PDA, it advertises only v2 and cannot sign messages', async () => {
        const w = await connected(PQ_BUNDLE);
        assert.equal(w.account.address, KEY_PQ.address);
        assert.deepEqual([...w.account.publicKey], [...getAddressEncoder().encode(address(KEY_PQ.address))]);
        assert.deepEqual([...w.account.features], ['solana:signTransaction']);
        assert.deepEqual([...w.wallet.features['solana:signTransaction'].supportedTransactionVersions], [2]);
        assert.ok(!('solana:signMessage' in w.wallet.features));
        assert.equal(w.control.address, KEY_PQ.address);
    });

    test('it fills its v2 slot with an ML-DSA-44 typed signature over the message, in the PDA context', async () => {
        const w = await connected(PQ_BUNDLE);
        const [{ signedTransaction }] = await signV2(w, w.account);
        const signed = getTransactionDecoder().decode(signedTransaction);
        const typed = signed.signatures[KEY_PQ.address];
        assert.equal(typed.length, 3734);
        assert.equal(typed[0], ML_DSA_44_SIGNATURE_SCHEME);
        assert.equal(typed[1], KEY_PQ.bump);
        assert.deepEqual([...typed.subarray(2, 2 + 1312)], [...KEY_PQ.publicKey]);
        const context = new Uint8Array(getAddressEncoder().encode(address(KEY_PQ.address)));
        const signature = typed.subarray(2 + 1312);
        assert.ok(ml_dsa44.verify(signature, signed.messageBytes, KEY_PQ.publicKey, { context }));
        // Signed under another context, it does not verify: the PDA is part of what is signed.
        assert.ok(!ml_dsa44.verify(signature, signed.messageBytes, KEY_PQ.publicKey));
        assert.deepEqual(w.control.log, [entry('signTransaction', 1, 'signed', KEY_PQ.address)]);
    });

    test('a version-0 transaction is refused, not signed with the wrong scheme', async () => {
        const w = await connected(PQ_BUNDLE);
        await assert.rejects(signV2(w, w.account, wireTransaction(w.account.address)), /signs only transaction v2/);
        assert.deepEqual(w.control.log, [entry('signTransaction', 1, 'refused', KEY_PQ.address)]);
        assert.match(w.control.lastError, /signs only transaction v2/);
    });

    test('a v2 transaction that does not list the PDA as a signer is refused', async () => {
        const w = await connected(PQ_BUNDLE);
        await assert.rejects(signV2(w, w.account, wireTransactionV2(KEY_A.address)), /does not list/);
        assert.deepEqual(w.control.log, [entry('signTransaction', 1, 'refused', KEY_PQ.address)]);
    });
});

// ---------------------------------------------------------------------------
// run.sh and lib.sh, against a stub agent-browser and a local app/RPC server
// ---------------------------------------------------------------------------

// A copy of the harness at the same depth (so ../.. and module resolution
// still work), where fixture flows can be added without touching the real one.
const SANDBOX_ROOT = join(APP_ROOT, '.agent-browser', 'selftest');
const SANDBOX = join(SANDBOX_ROOT, 'e2e', 'agent-browser');
const BIN = join(TMP, 'bin');
/** Whether `tool` is on PATH. Not a `--version` probe: BusyBox awk and older BSD awk reject the flag. */
function hasCommand(tool, env = process.env) {
    return spawnSync('sh', ['-c', 'command -v "$1"', 'sh', tool], { env }).status === 0;
}
const HAS_BASH = hasCommand('bash');
const HAS_SHELL_TOOLS = ['bash', 'jq', 'curl', 'awk'].every(tool => hasCommand(tool));

// Logs every call, fails the ones whose arguments match $STUB_FAIL, answers
// `eval` from $STUB_EVAL: lines of "<regex><TAB><answer>", first match wins,
// `null` otherwise, and reports a page error for the sessions in
// $STUB_ERRORS_SESSIONS.
const STUB_AGENT_BROWSER = `#!/usr/bin/env bash
printf '%s\\n' "$*" >>"$STUB_LOG"
if [[ -n "\${STUB_FAIL:-}" && "$*" =~ $STUB_FAIL ]]; then
    echo "stub: failing '$*'" >&2
    exit 1
fi
if [[ "$3" == errors && $# == 3 && " \${STUB_ERRORS_SESSIONS:-} " == *" $2 "* ]]; then
    echo "Uncaught TypeError: boom"
fi
if [[ "$3" == eval ]]; then
    if [[ -n "\${STUB_EVAL:-}" ]]; then
        while IFS=$'\\t' read -r pattern answer; do
            if [[ -n "$pattern" && "$4" =~ $pattern ]]; then
                printf '%s\\n' "$answer"
                exit 0
            fi
        done <"$STUB_EVAL"
    fi
    echo null
fi
exit 0
`;

/** Fixture flows, by name: the header line and the body after sourcing lib.sh. */
const FIXTURE_FLOWS = {
    noop: ['# e2e:', 'check "the stub answers" ab get title'],
    spend: ['# e2e: funded', 'check "the stub answers" ab get title'],
    'two-sessions': ['# e2e: sessions=b,nosign', 'check "the stub answers" ab get title'],
    // A soft failure, and no finish_flow at the end.
    soft: ['# e2e:', 'soft_check "a soft check" false', 'check "a later check" true'],
    // A command that fails outside any check.
    boom: ['# e2e:', 'false', 'check "never reached" true'],
    blocked: ['# e2e:', 'block_run "the fixture is missing"'],
    'connect-check': ['# e2e:', 'ensure_connected', 'check "ensure_connected returned" true'],
    // A poll that fails once, then answers; and a zero timeout.
    'await-flaky': [
        '# e2e:',
        'flaky() { if [[ -f "$OUT/flaky" ]]; then echo ok; return 0; fi; touch "$OUT/flaky"; return 1; }',
        'await_value 10 ok flaky',
        'check "a zero timeout still polls once" await_value 0 y echo y',
    ],
    // Text read inline from a failing `ab get text`.
    'inline-text': ['# e2e:', 'check "no error banner" not_contains "$(ab get text main)" "Error"'],
    'page-errors': ['# e2e: sessions=b', 'assert_no_page_errors', 'check "no page errors" true'],
    // Raw token amounts past 2^53 (awk's doubles) and 2^63 (Bash arithmetic).
    'raw-amounts': [
        '# e2e:',
        'refuses() { ! "$@" 2>/dev/null; }',
        'check "raw keeps every digit" [ "$(raw 123456789.123456789 9)" = 123456789123456789 ]',
        'check "raw pads the fraction" [ "$(raw 1.5)" = 1500000 ]',
        'check "raw_add sums past 2^63" [ "$(raw_add 10000000000000000000 100000000)" = 10000000000100000000 ]',
        'check "raw refuses more decimals than the mint has" refuses raw 1.1234567',
    ],
};

/** Fixture groups, by name: their lines. `suite` is made only of @groups. */
const FIXTURE_GROUPS = {
    'st-one': ['noop'],
    'st-two': ['noop'],
    'st-suite': ['# two runs', '@st-one', '@st-two'],
    'st-empty': ['# nothing here yet'],
    'st-cycle': ['noop', '@st-cycle'],
    'st-loop': ['@st-loop'],
};

function writeFlow(name, [header, ...body]) {
    const script = ['#!/usr/bin/env bash', header, `FLOW=${name}`, 'source "$(dirname "$0")/../lib.sh"', ...body, ''];
    writeFileSync(join(SANDBOX, 'flows', `${name}.sh`), script.join('\n'));
}

/** What the local server answers: the app's page, and getBalance in lamports. */
const server = { page: '<html><body>Mosaic</body></html>', lamports: 1_000_000_000, url: '' };
const httpServer = createServer((req, res) => {
    if (req.method !== 'POST') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(server.page);
        return;
    }
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
        const { id, method } = JSON.parse(body);
        const result = method === 'getBalance' ? { context: { slot: 1 }, value: server.lamports } : null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
});

let runCount = 0;
/**
 * Runs the sandbox's run.sh with the stub and returns its exit status, output,
 * and the stub's call log. Every run gets wallets A and B unless `env` says
 * otherwise; pass a missing path to take a wallet away.
 */
function runHarness(args, env = {}, stubEval = []) {
    runCount += 1;
    const log = join(TMP, `stub-${runCount}.log`);
    const evalFile = join(TMP, `stub-eval-${runCount}.tsv`);
    writeFileSync(log, '');
    writeFileSync(evalFile, stubEval.map(([pattern, answer]) => `${pattern}\t${answer}\n`).join(''));
    const child = spawn('bash', [join(SANDBOX, 'run.sh'), ...args], {
        cwd: APP_ROOT,
        env: {
            ...BASE_ENV,
            PATH: `${BIN}:${process.env.PATH}`,
            AB_BIN: join(BIN, 'agent-browser'),
            BASE_URL: server.url,
            SOLANA_RPC_URL: server.url,
            AB_SESSION: 'st',
            MOSAIC_TEST_KEYPAIR_A: KEY_A.path,
            MOSAIC_TEST_KEYPAIR_B: KEY_B.path,
            STUB_LOG: log,
            STUB_EVAL: evalFile,
            ...env,
        },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => (stdout += chunk));
    child.stderr.on('data', chunk => (stderr += chunk));
    return new Promise(resolvePromise =>
        child.on('close', status =>
            resolvePromise({ status, stdout, stderr, calls: readFileSync(log, 'utf8').split('\n').filter(Boolean) }),
        ),
    );
}

/** The directory of the most recent run in the sandbox. */
function lastRunDir() {
    const runs = join(SANDBOX_ROOT, '.agent-browser', 'runs');
    return join(runs, readdirSync(runs).sort().pop());
}

/** The results.tsv of the most recent run in the sandbox. */
function lastResults() {
    const file = join(lastRunDir(), 'results.tsv');
    return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

describe('run.sh', { skip: !HAS_SHELL_TOOLS && 'needs bash, jq, curl and awk' }, () => {
    before(async () => {
        rmSync(SANDBOX_ROOT, { recursive: true, force: true });
        cpSync(HERE, SANDBOX, { recursive: true });
        for (const [name, flow] of Object.entries(FIXTURE_FLOWS)) writeFlow(name, flow);
        for (const [name, lines] of Object.entries(FIXTURE_GROUPS)) {
            writeFileSync(join(SANDBOX, 'groups', `${name}.group`), `${lines.join('\n')}\n`);
        }
        mkdirSync(BIN, { recursive: true });
        writeFileSync(join(BIN, 'agent-browser'), STUB_AGENT_BROWSER, { mode: 0o755 });
        // The node that runs this test, whatever version manager put it on PATH.
        symlinkSync(process.execPath, join(BIN, 'node'));
        await new Promise(ready => httpServer.listen(0, '127.0.0.1', ready));
        server.url = `http://127.0.0.1:${httpServer.address().port}`;
    });
    after(() => {
        httpServer.close();
        rmSync(SANDBOX_ROOT, { recursive: true, force: true });
    });

    test('an unfunded run needs neither wallet B nor devnet', async () => {
        const run = await runHarness(['noop'], {
            MOSAIC_TEST_KEYPAIR_B: join(TMP, 'missing.json'),
            SOLANA_RPC_URL: 'http://127.0.0.1:9',
        });
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.match(run.stdout, /no wallet B keypair/);
        assert.match(run.stdout, /all flows passed/);
    });

    const launchedBundles = run => run.calls.map(call => / --init-script (\S+) /.exec(call)?.[1]).filter(Boolean);

    test("each session loads a wallet bundle from its own run's directory, deleted when the run ends", async () => {
        const run = await runHarness(['two-sessions']);
        assert.equal(run.status, 0, run.stdout + run.stderr);
        const bundles = launchedBundles(run);
        assert.equal(bundles.length, 3, run.calls.join('\n'));
        const runDir = lastRunDir();
        for (const bundle of bundles) {
            assert.ok(bundle.startsWith(`${runDir}/`), `${bundle} is outside the run's directory ${runDir}`);
            assert.ok(!existsSync(bundle), `${bundle} holds secret keys and outlived the run`);
        }
    });

    test('KEEP_OPEN=1 keeps the wallet bundles, readable by their owner only', async () => {
        const run = await runHarness(['noop'], { KEEP_OPEN: '1' });
        assert.equal(run.status, 0, run.stdout + run.stderr);
        const [bundle] = launchedBundles(run);
        assert.ok(existsSync(bundle), `${bundle} was not kept`);
        assert.equal(statSync(bundle).mode & 0o777, 0o600);
        assert.match(run.stdout, /wallet bundles kept/);
    });

    test('a BASE_URL that is not a secure context is refused before anything launches', async () => {
        const run = await runHarness(['noop'], { BASE_URL: 'http://my-box.invalid:3000' });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(run.stderr, /not a secure context/);
        assert.deepEqual(launchedBundles(run), []);
    });

    test('a failed poll in await_value is retried, and a zero timeout polls once', async () => {
        const run = await runHarness(['await-flaky'], { AWAIT_POLL_S: '0' });
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.match(lastResults(), /^pass\tawait-flaky\ta zero timeout still polls once$/m);
    });

    test('raw and raw_add are exact for any u64 amount', async () => {
        const run = await runHarness(['raw-amounts']);
        assert.equal(run.status, 0, run.stdout + run.stderr + lastResults());
    });

    test('a failed text read does not pass not_contains', async () => {
        const run = await runHarness(['inline-text'], { STUB_FAIL: ' get text ' });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(lastResults(), /^fail\tinline-text\tno error banner$/m);
    });

    test("assert_no_page_errors checks every session's page", async () => {
        const run = await runHarness(['page-errors'], { STUB_ERRORS_SESSIONS: 'st-b' });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(lastResults(), /^fail\tpage-errors\tpage errors in page-errors \(sessions: b\)$/m);
        const clean = await runHarness(['page-errors']);
        assert.equal(clean.status, 0, clean.stdout + clean.stderr);
    });

    test('a failed launch closes the sessions already started', async () => {
        const run = await runHarness(['two-sessions'], { STUB_FAIL: '^--session st-b .*open about:blank' });
        assert.notEqual(run.status, 0);
        assert.ok(run.calls.includes('--session st close'), run.calls.join('\n'));
        assert.ok(run.calls.includes('--session st-b close'), run.calls.join('\n'));
        assert.deepEqual(
            run.calls.filter(call => call.startsWith('--session st-nosign ')),
            [],
            'a session that never launched was touched (agent-browser would start a browser for it)',
        );
    });

    test('a funded run stops when wallet A is below the minimum, and runs at 1 SOL', async () => {
        server.lamports = 100_000_000;
        const poor = await runHarness(['spend']);
        assert.equal(poor.status, 1, poor.stdout + poor.stderr);
        assert.match(poor.stderr, /need at least 0\.3 devnet SOL/);
        server.lamports = 1_000_000_000;
        const funded = await runHarness(['spend']);
        assert.equal(funded.status, 0, funded.stdout + funded.stderr);
    });

    test('a funded run fails when the balance cannot be read', async () => {
        const run = await runHarness(['spend'], { SOLANA_RPC_URL: 'http://127.0.0.1:9' });
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(run.stderr, /could not read wallet a's balance/);
        assert.doesNotMatch(run.stdout, /all flows passed/);
    });

    test('a failed soft_check fails the run without finish_flow', async () => {
        const run = await runHarness(['soft']);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.doesNotMatch(run.stdout, /all flows passed/);
        assert.match(lastResults(), /^fail\tsoft\ta soft check$/m);
    });

    test('a command that fails outside a check is recorded', async () => {
        const run = await runHarness(['boom']);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(lastResults(), /^fail\tboom\tstopped at: false$/m);
        assert.match(run.stdout, /results.* \(.*results\.tsv\)/, 'the summary was not printed');
        assert.doesNotMatch(lastResults(), /never reached/);
    });

    test('a blocked run exits 3 and skips the remaining flows', async () => {
        const run = await runHarness(['blocked', 'noop']);
        assert.equal(run.status, 3, run.stdout + run.stderr);
        assert.match(run.stdout, /run blocked during blocked/);
        assert.doesNotMatch(lastResults(), /the stub answers/);
    });

    // Stub answers for lib.sh's wallet probes.
    const WALLET_PRESENT = ['!!window\\.__mosaicTestWallet\\)', 'true'];
    const CONNECT_BUTTON_SHOWN = ['=== "Connect Wallet"', 'true'];

    test('ensure_connected fails on a page with neither the wallet nor a Connect Wallet button', async () => {
        const run = await runHarness(['connect-check'], { STUB_FAIL: 'wait --fn' }, [WALLET_PRESENT]);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(lastResults(), /^fail\tconnect-check\tthe page shows neither the connected wallet/m);
    });

    test('ensure_connected does not pass when eval fails', async () => {
        const run = await runHarness(['connect-check'], { STUB_FAIL: '( eval | wait --fn )' });
        assert.notEqual(run.status, 0, run.stdout + run.stderr);
        assert.doesNotMatch(run.stdout, /all flows passed/);
    });

    test('ensure_connected connects through Connect Wallet when auto-connect does not come', async () => {
        const run = await runHarness(['connect-check'], { STUB_FAIL: 'wait --fn .* --timeout 5000$' }, [
            WALLET_PRESENT,
            CONNECT_BUTTON_SHOWN,
        ]);
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.ok(
            run.calls.includes('--session st find role button click --name Connect Wallet'),
            run.calls.join('\n'),
        );
        assert.ok(
            run.calls.includes('--session st find role button click --name Mosaic Test Wallet'),
            run.calls.join('\n'),
        );
    });

    test('ensure_connected waits out a slow auto-connect instead of failing', async () => {
        const run = await runHarness(['connect-check'], { STUB_FAIL: 'wait --fn .* --timeout 5000$' }, [
            WALLET_PRESENT,
            ['w\\.address\\.slice', 'true'],
        ]);
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.ok(!run.calls.some(call => call.includes('click --name Connect Wallet')), run.calls.join('\n'));
    });

    test('a page where the wallet cannot run blocks with the reason', async () => {
        const run = await runHarness(['connect-check'], {}, [['__mosaicTestWalletUnavailable', '"insecure context"']]);
        assert.equal(run.status, 3, run.stdout + run.stderr);
        assert.match(lastResults(), /^blocked\tconnect-check\tthe test wallet needs a secure context/m);
    });

    test('a group made only of @groups runs each as its own run', async () => {
        const run = await runHarness(['st-suite']);
        assert.equal(run.status, 0, run.stdout + run.stderr);
        assert.equal(run.stdout.match(/all flows passed/g)?.length, 2, run.stdout);
        assert.equal(run.calls.filter(call => call.endsWith('open about:blank')).length, 2, run.calls.join('\n'));
    });

    test('several suites run one after the other; a suite mixed with a flow is refused', async () => {
        const two = await runHarness(['st-suite', 'st-suite']);
        assert.equal(two.status, 0, two.stdout + two.stderr);
        assert.equal(two.stdout.match(/all flows passed/g)?.length, 4, two.stdout);
        const mixed = await runHarness(['st-suite', 'noop']);
        assert.equal(mixed.status, 1, mixed.stdout + mixed.stderr);
        assert.match(mixed.stderr, /pass suites on their own/);
        assert.deepEqual(mixed.calls, []);
    });

    test('an empty group fails instead of passing with no flows', async () => {
        const run = await runHarness(['st-empty']);
        assert.equal(run.status, 1, run.stdout + run.stderr);
        assert.match(run.stderr, /group st-empty lists no flows/);
    });

    test('a group or suite that includes itself stops', async () => {
        for (const group of ['st-cycle', 'st-loop']) {
            const run = await runHarness([group]);
            assert.equal(run.status, 1, run.stdout + run.stderr);
            assert.match(run.stderr, new RegExp(`${group} includes itself`));
            assert.deepEqual(run.calls, []);
        }
    });
});

// ---------------------------------------------------------------------------
// Shell scripts: prettier and eslint do not read them
// ---------------------------------------------------------------------------

test('a tool that rejects --version still counts as installed', () => {
    const bin = join(TMP, 'version-bin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'no-version-flag'), '#!/bin/sh\n[ "$1" = --version ] && exit 2\nexit 0\n', { mode: 0o755 });
    assert.ok(hasCommand('no-version-flag', { ...process.env, PATH: `${bin}:${process.env.PATH}` }));
    assert.ok(!hasCommand('mosaic-selftest-no-such-tool'));
});

test('every harness shell script parses', { skip: !HAS_BASH && 'needs bash' }, () => {
    const scripts = [
        ...readdirSync(HERE).filter(name => name.endsWith('.sh')),
        ...readdirSync(join(HERE, 'flows')).map(name => join('flows', name)),
    ].filter(name => name.endsWith('.sh'));
    assert.ok(scripts.length > 3, `found only ${scripts.join(', ')}`);
    for (const script of scripts) {
        const { status, stderr } = spawnSync('bash', ['-n', join(HERE, script)], { encoding: 'utf8' });
        assert.equal(status, 0, `${script}: ${stderr}`);
    }
});

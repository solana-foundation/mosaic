import { PHASE_DEVELOPMENT_SERVER, PHASE_PRODUCTION_BUILD } from 'next/constants.js';

/**
 * The per-network RPC variables, keyed by the network each one serves; mirrors
 * getEnvRpcUrl() in src/lib/solana/network.ts.
 */
const RPC_URL_VARS = {
    'mainnet-beta': 'NEXT_PUBLIC_SOLANA_RPC_URL',
    devnet: 'NEXT_PUBLIC_SOLANA_DEVNET_RPC_URL',
    testnet: 'NEXT_PUBLIC_SOLANA_TESTNET_RPC_URL',
};

/** Genesis hashes of the public clusters, keyed by network name. */
const GENESIS_HASHES = {
    devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
    testnet: '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY',
    'mainnet-beta': '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
};

/** Hides query strings, where providers put API keys. */
function redact(url) {
    try {
        const parsed = new URL(url);
        return parsed.search ? `${parsed.origin}${parsed.pathname}?…` : url;
    } catch {
        return '<invalid URL>';
    }
}

/**
 * Each RPC variable replaces one network's endpoint, so a URL that serves
 * another public cluster would put e.g. mainnet behind the Devnet entry, where
 * test actions move real funds. Refuse that. An unknown genesis hash (a local validator, surfpool) is
 * allowed, and an endpoint that is unreachable or replies with an error only
 * warns, so offline builds still work.
 */
async function assertRpcServesNetwork(variable, url, network) {
    let genesisHash;
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }),
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const reply = await response.json();
        if (reply.error) throw new Error(`RPC error ${reply.error.code}: ${reply.error.message}`);
        if (typeof reply.result !== 'string' || reply.result === '') {
            throw new Error('no genesis hash in the reply');
        }
        genesisHash = reply.result;
    } catch (error) {
        console.warn(`Could not check which cluster ${redact(url)} serves: ${error.message}`);
        return;
    }
    const served = Object.keys(GENESIS_HASHES).find(name => GENESIS_HASHES[name] === genesisHash);
    if (served && served !== network) {
        throw new Error(
            `${variable} (${redact(url)}) serves ${served}, but it is the ${network} endpoint. ` +
                `Point it at ${network}, or move the URL to ${RPC_URL_VARS[served]}.`,
        );
    }
}

/** @type {import('next').NextConfig} */
const nextConfig = {
    transpilePackages: ['@solana/mosaic-sdk'],
    // `@solana-program/token-2022` (pulled in via `@solana/mosaic-sdk`) does a
    // top-level `import { ... } from '@solana/zk-sdk/bundler'`, dragging a
    // 2.6 MB `.wasm` confidential-transfer crypto module into BOTH the client
    // and server bundles. Under Turbopack production this broke at runtime on
    // Vercel: the client fetched the wasm chunk as `text/plain`, and
    // `WebAssembly.instantiateStreaming` (no MIME fallback) threw. We therefore
    // build production with webpack (`next build --webpack`) and split the two
    // compilations — see below. See HOO-628.
    //
    // Dev runs on webpack too (`next dev --webpack`). Everything this config
    // does lives in the `webpack` hook below, and Turbopack runs none of it:
    // the SDK's `.js` -> `.ts` `resolve.extensionAlias` in particular has no
    // Turbopack equivalent (`experimental.extensionAlias` is on Next's
    // Turbopack-unsupported list), so `next dev --turbopack` fails to resolve
    // the SDK source at all. Keeping both compilations on the same bundler
    // also stops dev and prod from drifting apart the way they did in HOO-628.
    webpack: (config, { isServer, webpack }) => {
        // `@solana/connector` (≥ 0.3.0) lazily imports its optional
        // `@walletconnect/universal-provider` peer inside a try/catch, only when
        // WalletConnect is enabled — which this app does not do. Ignoring the
        // request silences webpack's "Module not found" for the missing peer
        // while keeping the import a runtime miss, so the connector's own
        // "WalletConnect is enabled but … not installed" error still applies
        // should WalletConnect ever be switched on without installing it.
        config.plugins.push(new webpack.IgnorePlugin({ resourceRegExp: /^@walletconnect\/universal-provider$/ }));

        // The SDK is consumed from source (transpilePackages + the tsconfig
        // paths alias) but its relative imports carry explicit `.js`
        // extensions for Node ESM; map them back onto the `.ts` sources.
        config.resolve.extensionAlias = {
            ...config.resolve.extensionAlias,
            '.js': ['.ts', '.tsx', '.js'],
        };
        if (isServer) {
            // The browser `bundler` wasm build cannot be emitted/resolved in
            // Next's server bundle (webpack emits it inside `.next/server` but
            // the prerender runtime can't locate it → ENOENT). Route the server
            // to zk-sdk's Node build, which loads `index_bg.wasm` from
            // node_modules via `fs.readFileSync(join(__dirname, ...))` at
            // runtime, and keep it EXTERNAL so `__dirname` stays in node_modules
            // instead of being rewritten to a bundled chunk path.
            const externalizeZkSdkToNode = ({ request }, callback) => {
                if (request === '@solana/zk-sdk/bundler' || request === '@solana/zk-sdk') {
                    return callback(null, 'commonjs @solana/zk-sdk/node');
                }
                return callback();
            };
            const previous = config.externals;
            config.externals = [
                externalizeZkSdkToNode,
                ...(Array.isArray(previous) ? previous : previous ? [previous] : []),
            ];
        } else {
            // Client: enable async wasm bundling and emit the wasm as a hashed
            // `.wasm` asset under `_next/static/wasm/` so Vercel's CDN serves it
            // with the correct `application/wasm` MIME type. Only the client
            // actually bundles the wasm — the server externalizes it above.
            config.experiments = {
                ...config.experiments,
                asyncWebAssembly: true,
            };
            config.output.webassemblyModuleFilename = 'static/wasm/[modulehash].wasm';
        }

        return config;
    },
};

export default async function config(phase) {
    if (phase === PHASE_PRODUCTION_BUILD || phase === PHASE_DEVELOPMENT_SERVER) {
        for (const [network, variable] of Object.entries(RPC_URL_VARS)) {
            const url = process.env[variable];
            if (url) await assertRpcServesNetwork(variable, url, network);
        }
    }
    return nextConfig;
}

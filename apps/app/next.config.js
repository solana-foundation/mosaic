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
        //
        // Its optional `@solana/web3.js` peer is handled the same way. The
        // connector only does `await import('@solana/web3.js')` to hand a
        // signed transaction back as a web3.js object when the caller passed
        // one in. This app passes Kit transactions only, and the root
        // `pnpm.overrides` keeps web3.js out of the tree (HOO-3127).
        config.plugins.push(
            new webpack.IgnorePlugin({ resourceRegExp: /^(@walletconnect\/universal-provider|@solana\/web3\.js)$/ }),
        );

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

export default nextConfig;

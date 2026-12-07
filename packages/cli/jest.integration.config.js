import base from './jest.config.js';

// Integration config, used by `pnpm test:integration` through the SDK's validator launcher
// (../sdk/src/scripts/test-with-validator.js), which runs `jest -c jest.integration.config.js`
// here with SOLANA_RPC_URL / SOLANA_WS_URL pointing at a fresh solana-test-validator.

/** @type {import('jest').Config} */
export default {
    ...base,
    testPathIgnorePatterns: ['/node_modules/'],
    testMatch: ['**/__tests__/integration/**/*.test.ts'],
};

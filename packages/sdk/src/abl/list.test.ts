import type { Address, Rpc, SolanaRpcApi } from '@solana/kit';
import { getListConfigEncoder, Mode } from '@solana/token-acl-gate-sdk';
import { getAllListConfigs } from './list.js';

// The unit-test config maps the gate SDK to a stub whose decoder ignores its input. Reading an
// account needs the real codecs.
jest.mock('@solana/token-acl-gate-sdk', () =>
    jest.requireActual('../../node_modules/@solana/token-acl-gate-sdk/dist/src/index.js'),
);

const authority = 'sAPDrViGV3C6PaT4xD7uRDDvB4xCURfZzDkGEd8Yv4v' as Address;
const seed = 'HA3KcFsXNjRJsRZq1P1Y8qPAeSZnZsFyauCDEsSSGqTj' as Address;
const blocklist = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' as Address;
const allowlist = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' as Address;

const programAccount = (pubkey: Address, mode: Mode) => {
    const data = getListConfigEncoder().encode({ authority, seed, mode, walletsCount: 3n });
    return { pubkey, account: { data: [Buffer.from(data).toString('base64'), 'base64'] } };
};

describe('getAllListConfigs', () => {
    test('decodes the mode, seed and authority of each list', async () => {
        const send = jest
            .fn()
            .mockResolvedValue([programAccount(blocklist, Mode.Block), programAccount(allowlist, Mode.Allow)]);
        const rpc = { getProgramAccounts: jest.fn(() => ({ send })) } as unknown as Rpc<SolanaRpcApi>;

        expect(await getAllListConfigs({ rpc })).toEqual([
            { listConfig: blocklist, mode: Mode.Block, seed, authority },
            { listConfig: allowlist, mode: Mode.Allow, seed, authority },
        ]);
    });
});

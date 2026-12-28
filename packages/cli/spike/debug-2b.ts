// HOO-3263 spike debug: reproduce the step-2b hang (v0 SDK mint, unchanged message).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    address,
    createKeyPairSignerFromBytes,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    getSignatureFromTransaction,
    sendAndConfirmTransactionFactory,
    signTransactionMessageWithSigners,
    type Signature,
} from '@solana/kit';
import { createMintToTransaction } from '@solana/mosaic-sdk';
const W = join(homedir(), 'gdrive/dev/hoodies/solana-foundation/shared-wallets');
const t0 = Date.now();
const T = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
const rpc = createSolanaRpc('https://edgenet.solana.com');
const subs = createSolanaRpcSubscriptions('wss://edgenet.solana.com');
const a = await createKeyPairSignerFromBytes(
    new Uint8Array(JSON.parse(readFileSync(join(W, 'devnet-a.json'), 'utf8'))),
);
const mint = address(process.argv[2]!);
const msg = await createMintToTransaction(rpc, mint, a.address, 1, a, a);
T('built');
const signed = await signTransactionMessageWithSigners(msg);
const id = getSignatureFromTransaction(signed);
T(`signed ${id}`);
try {
    await sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: subs } as never)(signed as never, {
        commitment: 'confirmed',
        abortSignal: AbortSignal.timeout(45_000),
    });
    T('confirmed');
} catch (e) {
    T(`sendAndConfirm threw: ${(e as Error).message}`);
}
const tx = await rpc
    .getTransaction(id as Signature, {
        commitment: 'confirmed',
        encoding: 'base64',
        maxSupportedTransactionVersion: 2 as never,
    })
    .send();
T(`getTransaction v=${tx?.version}`);
process.exit(0);

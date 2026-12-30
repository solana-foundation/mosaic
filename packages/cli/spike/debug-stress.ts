// HOO-3263 spike debug: isolate the intermittent event-loop stall + multi-GB RSS seen after sendAndConfirm.
// MODE=sac: sendAndConfirm only; MODE=gt: getTransaction on a fixed id only; MODE=both: send, confirm, then getTransaction.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
    appendTransactionMessageInstructions,
    createKeyPairSignerFromBytes,
    createSolanaRpc,
    createSolanaRpcSubscriptions,
    createTransactionMessage,
    getSignatureFromTransaction,
    lamports,
    pipe,
    sendAndConfirmTransactionFactory,
    setTransactionMessageConfig,
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
    signTransactionMessageWithSigners,
    type Signature,
} from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
const W = join(homedir(), 'gdrive/dev/hoodies/solana-foundation/shared-wallets');
const t0 = Date.now();
const T = (s: string) => console.log(`${((Date.now() - t0) / 1000).toFixed(1)}s ${s}`);
const rpc = createSolanaRpc('https://edgenet.solana.com');
const subs = createSolanaRpcSubscriptions('wss://edgenet.solana.com');
const sac = sendAndConfirmTransactionFactory({ rpc, rpcSubscriptions: subs } as never);
const load = (n: string) =>
    createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(join(W, `${n}.json`), 'utf8'))));
const a = await load('devnet-a');
const b = await load('devnet-b');
const MODE = process.env.MODE ?? 'both';
const N = Number(process.env.N ?? 25);
const V = Number(process.env.V ?? 2);
const FIXED = (process.env.ID ?? 'a99a1f4772badbd998cb41a10cdffa6b26992bfa993eb1024bf4f2244a2caa27') as Signature;
for (let i = 1; i <= N; i++) {
    if (MODE !== 'gt') {
        const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
        let msg: any = pipe(
            createTransactionMessage({ version: V as 0 }),
            m => setTransactionMessageFeePayerSigner(a, m),
            m => setTransactionMessageLifetimeUsingBlockhash(bh, m),
            m =>
                appendTransactionMessageInstructions(
                    [
                        getTransferSolInstruction({
                            source: a,
                            destination: b.address,
                            amount: lamports(BigInt(1000 + i)),
                        }),
                    ],
                    m,
                ),
        );
        if (V === 2)
            msg = setTransactionMessageConfig({ computeUnitLimit: 10_000, loadedAccountsDataSizeLimit: 1 << 24 }, msg);
        const signed = await signTransactionMessageWithSigners(msg);
        const id = getSignatureFromTransaction(signed);
        T(`${i} send ${id.slice(0, 12)}`);
        await sac(signed as never, { commitment: 'confirmed' });
        T(`${i} confirmed`);
        if (MODE === 'both') {
            const tx = await rpc
                .getTransaction(id as Signature, {
                    commitment: 'confirmed',
                    encoding: 'base64',
                    maxSupportedTransactionVersion: 2 as never,
                })
                .send();
            T(`${i} getTransaction v=${tx?.version ?? 'null'}`);
        }
    } else {
        const tx = await rpc
            .getTransaction(FIXED, {
                commitment: 'confirmed',
                encoding: 'base64',
                maxSupportedTransactionVersion: 2 as never,
            })
            .send();
        T(`${i} getTransaction(fixed) v=${tx?.version ?? 'null'}`);
    }
}
T('done');
process.exit(0);

// HOO-3263 spike debug: does a late-firing abortSignal from an earlier, already-confirmed send break later sends?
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
    setTransactionMessageFeePayerSigner,
    setTransactionMessageLifetimeUsingBlockhash,
    signTransactionMessageWithSigners,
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
const ABORT_MS = Number(process.env.ABORT_MS ?? 8000);
const VERSION = Number(process.env.V ?? 0) as 0;
process.on('unhandledRejection', e => T(`unhandledRejection: ${String((e as Error)?.message ?? e)}`));
for (let i = 1; i <= 3; i++) {
    const { value: bh } = await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send();
    const msg = pipe(
        createTransactionMessage({ version: VERSION }),
        m => setTransactionMessageFeePayerSigner(a, m),
        m => setTransactionMessageLifetimeUsingBlockhash(bh, m),
        m =>
            appendTransactionMessageInstructions(
                [getTransferSolInstruction({ source: a, destination: b.address, amount: lamports(BigInt(1000 + i)) })],
                m,
            ),
    );
    const signed = await signTransactionMessageWithSigners(msg);
    T(`send ${i} ${getSignatureFromTransaction(signed).slice(0, 12)}`);
    try {
        await sac(signed as never, { commitment: 'confirmed', abortSignal: AbortSignal.timeout(ABORT_MS) });
        T(`confirmed ${i}`);
    } catch (e) {
        T(`threw ${i}: ${(e as Error).message}`);
    }
    await new Promise(r => setTimeout(r, ABORT_MS + 2000));
    T(`slept past abort ${i}`);
}
T('done');
process.exit(0);

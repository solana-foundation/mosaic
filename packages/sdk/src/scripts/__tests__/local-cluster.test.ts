import { spawnSync } from 'child_process';
import { resolve } from 'path';
import { pathToFileURL } from 'url';

// local-cluster.js is a plain Node ESM script, so drive it from a child Node process: that also
// exercises the runner's real `process.exit(code)` path, which is where a null code turns into 0.
const LOCAL_CLUSTER_URL = pathToFileURL(resolve(__dirname, '..', 'local-cluster.js')).href;

/** Exit status of a runner that exits with whatever `runToExitCode` resolves for `childScript`. */
function runnerExitStatus(childScript: string): number | null {
    const runner = `
        const { runToExitCode } = await import(${JSON.stringify(LOCAL_CLUSTER_URL)});
        process.exit(await runToExitCode(process.execPath, ['-e', ${JSON.stringify(childScript)}]));
    `;
    return spawnSync(process.execPath, ['--input-type=module', '-e', runner], { stdio: 'ignore' }).status;
}

describe('runToExitCode', () => {
    it('passes a normal exit code through', () => {
        expect(runnerExitStatus('process.exit(0)')).toBe(0);
        expect(runnerExitStatus('process.exit(3)')).toBe(3);
    });

    it('fails the run when the child is killed by a signal', () => {
        // A signal-killed child (OOM killer, runner timeout) has no exit code. The runner must not
        // turn that into a passing exit status.
        expect(runnerExitStatus("process.kill(process.pid, 'SIGKILL')")).not.toBe(0);
    });
});

describe('waitForHealthy', () => {
    it('gives up at the startup deadline when the RPC never answers', () => {
        // A server that accepts the connection but never responds: without a per-request deadline,
        // the getHealth fetch blocks forever and the retry budget never runs out.
        const runner = `
            import { createServer } from 'http';
            const { waitForHealthy } = await import(${JSON.stringify(LOCAL_CLUSTER_URL)});
            const server = createServer(() => {});
            await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
            const url = 'http://127.0.0.1:' + server.address().port;
            const start = Date.now();
            try {
                await waitForHealthy(url, 3, { intervalMs: 100 });
                process.exit(2);
            } catch {
                process.exit(Date.now() - start < 2000 ? 0 : 3);
            }
        `;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
            stdio: 'ignore',
            timeout: 10_000,
        });
        expect(result.status).toBe(0);
    }, 15_000);
});

describe('stopProcess', () => {
    it('SIGKILLs a process that ignores SIGTERM once the grace period runs out', () => {
        // A cluster that is slow to stop must not outlive the runner and keep its port busy.
        const runner = `
            import { spawn } from 'child_process';
            const { stopProcess } = await import(${JSON.stringify(LOCAL_CLUSTER_URL)});
            const child = spawn(process.execPath, [
                '-e',
                "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000);",
            ], { stdio: ['ignore', 'pipe', 'ignore'] });
            await new Promise(resolve => child.stdout.once('data', resolve));
            await stopProcess(child, 'stubborn child', 200);
            process.exit(child.signalCode === 'SIGKILL' ? 0 : 2);
        `;
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', runner], {
            stdio: 'ignore',
            timeout: 10_000,
        });
        expect(result.status).toBe(0);
    }, 15_000);
});

import { spawn } from 'child_process';
import { setTimeout } from 'timers/promises';
import { platform } from 'os';

// Shared skeleton for the integration runners (test-with-validator.js, test-with-surfpool.js):
// spawn a local cluster, wait for its RPC to report healthy, run jest against it, and make sure
// the cluster is torn down however the run ends.

/** Exit code of `command args`, or null if it could not be spawned at all. */
export async function commandExitCode(command, args) {
    try {
        const proc = spawn(command, args, { stdio: 'ignore' });
        return await new Promise(resolve => {
            proc.on('error', () => resolve(null));
            proc.on('close', resolve);
        });
    } catch {
        return null;
    }
}

/** Stdout of `command args`, or null if it could not be spawned or exited non-zero. */
export async function commandOutput(command, args) {
    try {
        const proc = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'] });
        let out = '';
        proc.stdout.on('data', chunk => (out += chunk));
        const code = await new Promise(resolve => {
            proc.on('error', () => resolve(null));
            proc.on('close', resolve);
        });
        return code === 0 ? out : null;
    } catch {
        return null;
    }
}

/**
 * Poll the RPC's getHealth until it answers "ok". Queries the URL directly, so a healthy
 * remote cluster in the ambient `solana config` can't make a local one look ready.
 * `assertAlive` runs before each poll and can throw to stop waiting early, e.g. when the
 * cluster process has already exited.
 *
 * The whole wait is bounded by a wall-clock deadline of `retries * intervalMs`: each request,
 * body read included, is aborted when the deadline passes, so a stalled RPC can't stretch it.
 */
export async function waitForHealthy(rpcUrl, retries, { intervalMs = 1000, assertAlive = () => {} } = {}) {
    console.log(`Waiting for ${rpcUrl} to be healthy...`);
    const budgetMs = retries * intervalMs;
    const deadline = Date.now() + budgetMs;
    for (let i = 0; i < retries; i++) {
        assertAlive();
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
            break;
        }
        try {
            const res = await fetch(rpcUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{"jsonrpc":"2.0","id":1,"method":"getHealth"}',
                signal: AbortSignal.timeout(remaining),
            });
            const body = await res.json();
            if (body.result === 'ok') {
                console.log('Cluster is ready!');
                return;
            }
        } catch {
            // Not listening yet, or the request ran into the deadline
        }
        const sleepMs = Math.min(intervalMs, deadline - Date.now());
        if (sleepMs <= 0) {
            break;
        }
        await setTimeout(sleepMs);
    }
    throw new Error(`${rpcUrl} did not become healthy within ${budgetMs / 1000}s`);
}

/**
 * This script's own CLI args, to forward to jest (e.g. `pnpm test:integration -- templates`).
 * pnpm forwards the `--` separator itself, which jest would read as a test path pattern.
 */
export function jestPassthroughArgs() {
    const args = process.argv.slice(2);
    return args[0] === '--' ? args.slice(1) : args;
}

/**
 * Run `command args` with inherited stdio and the extra `env`, resolving to its exit code. A
 * process killed by a signal (OOM killer, SIGKILL, runner timeout) has no exit code, and
 * `process.exit(null)` exits 0, so that resolves to 1 instead: a killed run must never pass.
 */
export async function runToExitCode(command, args, env) {
    const proc = spawn(command, args, {
        stdio: 'inherit',
        env: { ...process.env, ...env },
        shell: platform() === 'win32', // Windows compatibility
    });
    return new Promise((resolve, reject) => {
        proc.on('error', reject);
        proc.on('close', (code, signal) => {
            if (code === null) {
                console.error(`${command} was killed by ${signal}`);
            }
            resolve(code ?? 1);
        });
    });
}

/** Run jest with `args` and the extra `env`, resolving to its exit code. */
export function spawnJest(args, env) {
    return runToExitCode('jest', args, env);
}

/** Whether `proc` has exited, whether on its own or by a signal. */
function hasExited(proc) {
    return proc.exitCode !== null || proc.signalCode !== null;
}

/**
 * SIGTERM `proc` and wait for it to exit, escalating to SIGKILL after `graceMs`, so a cluster that
 * is slow to stop can't keep its RPC port busy for the next run.
 */
export async function stopProcess(proc, name, graceMs = 5_000) {
    if (!proc || hasExited(proc)) {
        return;
    }
    console.log(`Shutting down ${name}...`);
    const exited = new Promise(resolve => proc.once('exit', resolve));
    proc.kill('SIGTERM');
    const timeout = setTimeout(graceMs, 'timeout', { ref: false });
    if ((await Promise.race([exited, timeout])) === 'timeout' && !hasExited(proc)) {
        console.warn(`${name} did not stop within ${graceMs / 1000}s, sending SIGKILL`);
        proc.kill('SIGKILL');
        await exited;
    }
}

/**
 * Tear down `getProc()`'s process however this process ends, and return `shutdown(code)`, which
 * stops the cluster (SIGTERM, then SIGKILL after a grace period) and then exits with `code`.
 * Runners exit through `shutdown`; the synchronous 'exit' handler is only a last-resort SIGTERM
 * for a path that calls `process.exit` directly, since no async work can run there.
 */
export function installCleanup(name, getProc) {
    let shuttingDown = null;
    function shutdown(code) {
        shuttingDown ??= stopProcess(getProc(), name)
            .catch(error => console.error(`Failed to stop ${name}:`, error))
            .finally(() => process.exit(code));
        return shuttingDown;
    }

    process.on('exit', () => {
        const proc = getProc();
        if (proc && !hasExited(proc)) {
            proc.kill('SIGTERM');
        }
    });
    process.on('SIGINT', () => shutdown(130));
    process.on('SIGTERM', () => shutdown(143));
    process.on('uncaughtException', error => {
        console.error('Uncaught exception:', error);
        shutdown(1);
    });
    return shutdown;
}

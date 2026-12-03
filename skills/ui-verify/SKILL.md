---
name: ui-verify
description: Drive the Mosaic dashboard (apps/app) in a real headless browser with agent-browser and an injected devnet test wallet, to see a UI change working end to end. Use when verifying a dashboard change in the running app, reproducing a UI bug, walking a PR's affected flow, or running the agent-browser smoke flows.
argument-hint: '[what to verify, e.g. "the mint modal shows the new decimals hint"]'
---

# ui-verify

Verify in the running dashboard: `$ARGUMENTS` (if that placeholder arrives unsubstituted or empty, verify whatever UI change is in the working tree).

The app is driven by [agent-browser](https://agent-browser.dev), and it connects a **test wallet**: a Wallet Standard wallet loaded as an init script that signs with the shared devnet keypair without prompting. Background and design are in `apps/app/e2e/agent-browser/README.md`.

## Steps

### 1. Tooling is ready

agent-browser is a devDependency of `apps/app`, pinned to an exact version in its `package.json` and locked in `pnpm-lock.yaml`. Run it from `apps/app` as `pnpm exec agent-browser`, never a global install; every `agent-browser` command below means that. `pnpm exec agent-browser doctor` reports `Launch test: pass`. If the binary or its Chrome is missing: `pnpm install && pnpm e2e:agent:install`. On Linux a failed launch citing a missing `lib*.so` needs the Chrome runtime libraries (`pnpm exec agent-browser install --with-deps`, or `apt-get install` the libraries `ldd` reports as not found).

### 2. A dev server is answering

`curl -sf http://localhost:3000/` succeeds. If not, start one in the background from `apps/app` with `pnpm exec next dev --webpack -H localhost -p 3000`, and wait for a 200: the first request compiles for up to a minute. Pass `-H localhost` explicitly, because `next dev` otherwise listens on every network interface. Only when the human asks to watch from another machine, start it with `-H 0.0.0.0` instead and give them the machine's network host name. agent-browser keeps using `http://localhost:3000` either way: the test wallet signs with WebCrypto, which only works in a secure context (https, or http on localhost).

### 3. The test wallet is built

From `apps/app`: `node e2e/agent-browser/build-test-wallet.mjs`, which writes `.agent-browser/test-wallet.js` (gitignored: it embeds the secret key) and prints the address it embedded. It signs as wallet A, resolved by `e2e/agent-browser/keypairs.mjs`: `MOSAIC_TEST_KEYPAIR_A`, else `MOSAIC_TEST_KEYPAIR`, else `~/.config/solana/mosaic-e2e-a.json`. `node e2e/agent-browser/chain.mjs balance` reads the same key. Anything that sends a transaction needs devnet SOL on it; top it up at https://faucet.solana.com. Pass `--role b` or `--keypair <path>` to sign as another wallet, `--alt-role b` for a second account `switchAccount()` can swap to, `--no-sign-message` for a wallet that cannot sign messages, and `--out <path>` (relative to `.agent-browser/`) to keep several bundles side by side. In the page, `window.__mosaicTestWallet` can refuse messages, reject the Nth transaction, delay signatures, disconnect or switch accounts, and counts every sign request; see the e2e README.

### 4. A session is launched with the wallet

Pick a fresh session name, then launch it with the init script and the page in one command:

```bash
S="ui-verify-$(date +%s)"
pnpm exec agent-browser --session "$S" --init-script "$PWD/.agent-browser/test-wallet.js" open http://localhost:3000/
```

Every later command passes the same `--session "$S"`. To connect: click "Connect Wallet", `wait --text "Mosaic Test Wallet"`, then click it. The header then shows the address the build printed, shortened to its first and last four characters. Under `next dev` every full page load (`open`, `reload`) lands disconnected, so connect again after each one; a production build (`pnpm build && pnpm start`) reconnects by itself.

### 5. The change is exercised

Work the **observe → act → re-observe** loop until the thing under test has been seen working, or seen failing with a cause:

- `snapshot -i` to see interactive elements and their refs, then act by ref (`click @e12`, `fill @e7 "100"`).
- Re-snapshot after every action that changes the DOM, because refs are reassigned on each snapshot.
- `errors` and `console` after each significant step. A Next.js error overlay or uncaught exception is a finding in its own right.
- `screenshot <scratchpad>/<name>.png` when the visual result matters, and read the image back to check it.
- For a regression check across the core flows, run `pnpm e2e:agent` from `apps/app` (connect → create stablecoin → manage/mint), against either server: against `next dev` the connect flow skips its reload auto-connect check and notes why. `pnpm e2e:agent connect` runs a single flow; every flow connects the wallet itself.

Done means: every claim in your report is backed by a snapshot line, a `get text` result, a screenshot you looked at, or command output.

### 6. Clean up and report

`pnpm exec agent-browser --session "$S" close`, then delete the wallet bundles, because each one embeds a secret key. From `apps/app`, first remove the ones this session built: `rm -f .agent-browser/test-wallet.js`, plus every `--out` path you passed. Then sweep the bundles that `KEEP_OPEN=1` or killed `pnpm e2e:agent` runs left in `runs/<run id>/`, but only while no run is in progress, because a live run builds its bundles before its browsers load them: `pgrep -f '[e]2e/agent-browser/run.sh' >/dev/null || find .agent-browser/runs -name 'test-wallet-*.js' -delete`. The sweep keeps the runs' results and screenshots; when a run is in progress it is skipped, so say so in the report. Report what you verified, the evidence, and any page errors. Stop the dev server only if you started it.

## Reference

**Devnet only.** The test wallet advertises only `solana:devnet` and throws on any other chain. If signing fails with "only signs for solana:devnet", the app's network picker is on another cluster, or on a custom RPC whose chain id is not `solana:devnet`. Keep the app on Devnet and keep the keypair out of output, notes, and commits.

**Launch options are fixed for a session's lifetime.** Pass `--init-script` when the session's browser first starts. Changing `AGENT_BROWSER_*` environment variables between commands of the same session makes the daemon relaunch the browser blank and without the init script, so set them once or not at all. For a longer wait, use the per-call flag: `wait --text "..." --timeout 90000`.

**Scripts use semantic locators.** Refs suit interactive exploration. For anything repeatable (the files under `e2e/agent-browser/flows/`), target by `find role|label|placeholder|text ...` and `wait --text`.

**Timing in this app:**

- The wallet list in the connect modal can trail the init script by a few seconds; wait for the "Mosaic Test Wallet" text before clicking.
- Devnet transactions and cold routes regularly exceed the 25s default timeout.
- The manage page loads authorities and extensions live from chain.

**State lives in localStorage** (`mosaic_tokens`, `mosaic_rpc_settings`, `recentlyConnectedWallet`). A fresh session starts empty. `storage local` reads and seeds it, and `storage local clear` resets it.

**React internals:** launching with `--enable react-devtools` adds `react tree`, `react inspect <fiberId>`, and `react renders start|stop` for render and state questions.

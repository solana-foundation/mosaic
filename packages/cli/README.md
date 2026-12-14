# @solana/mosaic-cli

CLI for building and operating Token-2022 mints with modern extensions on Solana. Pairs with `@solana/mosaic-sdk` and uses your filesystem keypair or the Solana CLI config by default.

## Features

- **Templates**: Create Stablecoin, Arcade Token, and Tokenized Security mints
- **Operations**: Mint, transfer, force-transfer (permanent delegate), inspect mints
- **Access control**: Manage allowlists/blocklists
- **Token ACL**: Create config, set gating program, enable permissionless thaw, thaw/freeze

## Installation

Requires Node.js 20.19+.

```bash
# from npm
npm install -g @solana/mosaic-cli
mosaic --help

# or inside this monorepo
pnpm i && pnpm -w build
node packages/cli/bin/mosaic.mjs --help
```

## Global options

Note that all commands expect the fee payer to be the authority for the action executed. All commands accept:

```bash
--rpc-url <url>    # RPC endpoint (default: https://api.devnet.solana.com or Solana CLI config)
--keypair <path>   # Path to keypair JSON (default: Solana CLI keypair path)

# Build an unsigned transaction instead of sending it (e.g. for a multisig or hardware wallet)
--raw-tx <b64|b58>      # Print the unsigned transaction in this encoding
--authority <address>   # Authority address to use with --raw-tx
--fee-payer <address>   # Fee payer address to use with --raw-tx
```

Exceptions in `--raw-tx` mode:

- The `create` commands ignore `--authority` and `--fee-payer`. They build the transaction for `--mint-authority`, so pass it explicitly, and pass `--mint-keypair`: the new mint must co-sign, and a generated mint keypair is not saved. The output is only the encoded transaction, so read the mint address from the `--mint-keypair` file. With `--enable-srfc37`, the Token ACL and ABL setup is part of that same transaction (see [Note on templates and side-effects](#note-on-templates-and-side-effects)).
- `control resume` and `allowlist`/`blocklist` `add`/`remove` use the authority as the fee payer and ignore `--fee-payer`.

## Quick start

```bash
# Create a stablecoin (blocklist by default)
mosaic create stablecoin \
  --name "USD Token" \
  --symbol "USDtoken" \
  --decimals 6 \
  --uri https://example.com/usdtoken.json

# Mint to a recipient (ATA auto-creation; permissionless thaw if needed)
mosaic mint \
  --mint-address <MINT> \
  --recipient <RECIPIENT_WALLET> \
  --amount 10.5
```

### Note on templates and side-effects

With `--enable-srfc37 true`, the create commands add these steps to the create transaction itself, so they are also part of a `--raw-tx` transaction:

- create Token ACL config and set gating program to the ABL program
- create an ABL list (allowlist for Arcade, configurable for Stablecoin and Tokenized Security)
- set ABL extra metas on the mint
- enable Token ACL permissionless thaw

The mint authority stays the authority for this setup, and the fee payer funds the new accounts. Without the flag (the default), the transaction only creates the mint. The CLI reads the flag's value as text, so `--enable-srfc37 false` also turns it on: leave the flag out to keep it off.

## Command reference

> **Confidential balances.** The CLI exposes confidential balances only as a mint-creation flag (`--confidential-balances-authority`). Confidential _runtime_ operations — configure account, deposit/apply/withdraw, and confidential transfer — are SDK-only for now; see the [SDK confidential guide](../sdk/README.md#confidential-balances--transfers).

### Create

```bash
# Stablecoin (metadata, pausable, confidential balances, permanent delegate)
mosaic create stablecoin \
  --name <name> \
  --symbol <symbol> \
  [--decimals <number=6>] \
  [--uri <uri>] \
  [--acl-mode <allowlist|blocklist=blocklist>] \
  [--mint-authority <address>] \
  [--metadata-authority <address>] \
  [--pausable-authority <address>] \
  [--confidential-balances-authority <address>] \
  [--permanent-delegate-authority <address>] \
  [--enable-srfc37 true] \
  [--mint-keypair <path>]

# Arcade Token (metadata, pausable, permanent delegate, allowlist)
mosaic create arcade-token \
  --name <name> \
  --symbol <symbol> \
  [--decimals <number=0>] \
  [--uri <uri>] \
  [--mint-authority <address>] \
  [--metadata-authority <address>] \
  [--pausable-authority <address>] \
  [--permanent-delegate-authority <address>] \
  [--enable-srfc37 true] \
  [--mint-keypair <path>]

# Tokenized Security (stablecoin set + Permissioned Burn + Scaled UI Amount)
mosaic create tokenized-security \
  --name <name> \
  --symbol <symbol> \
  [--decimals <number=6>] \
  [--uri <uri>] \
  [--acl-mode <allowlist|blocklist=blocklist>] \
  [--mint-authority <address>] \
  [--metadata-authority <address>] \
  [--pausable-authority <address>] \
  [--confidential-balances-authority <address>] \
  [--permanent-delegate-authority <address>] \
  [--permissioned-burn-authority <address>] \
  [--multiplier <number=1>] \
  [--scaled-ui-amount-authority <address>] \
  [--enable-srfc37 true] \
  [--mint-keypair <path>]
```

### Token management

```bash
# Mint tokens to a recipient wallet (ATA auto-create)
mosaic mint \
  --mint-address <mint> \
  --recipient <wallet> \
  --amount <decimal>

# Transfer tokens (optional memo)
mosaic transfer \
  --mint-address <mint> \
  --recipient <wallet> \
  --amount <decimal> \
  [--memo <text>]

# Force transfer using permanent delegate authority
mosaic force-transfer \
  --mint-address <mint> \
  --from-account <wallet_or_ata> \
  --recipient <wallet_or_ata> \
  --amount <decimal>

# Burn tokens from the signer wallet. On permissioned burn mints the burn
# authority must co-sign; pass its keypair if it differs from the signer.
mosaic burn \
  --mint-address <mint> \
  --amount <decimal> \
  [--permissioned-burn-keypair <path>]

# Force burn using permanent delegate authority
mosaic force-burn \
  --mint-address <mint> \
  --from-account <wallet_or_ata> \
  --amount <decimal> \
  [--permissioned-burn-keypair <path>]

# Inspect a mint and list extensions
mosaic inspect-mint --mint-address <mint>
```

### ABL (Address-Based Lists)

```bash
# Create a list for a mint (authority = signer)
mosaic abl create-list --mint <mint>

# Set ABL extra metas on a mint (associate list with mint)
mosaic abl set-extra-metas --mint <mint> --list <list_address>

# Fetch a specific list
mosaic abl fetch-list --list <list_address>

# Fetch all lists
mosaic abl fetch-lists

# Allowlist: add/remove wallet addresses
mosaic allowlist add --mint-address <mint> --account <wallet>
mosaic allowlist remove --mint-address <mint> --account <wallet>

# Blocklist: add/remove wallet addresses
mosaic blocklist add --mint-address <mint> --account <wallet>
mosaic blocklist remove --mint-address <mint> --account <wallet>
```

### Token ACL (Access Control Lists for Solana Tokens)

```bash
# Create Token ACL config for a mint (supply gating program; use ABL program for ABL gating)
mosaic token-acl create --mint <mint> [--gating-program <address>]

# Set/Update the gating program
mosaic token-acl set-gating-program --mint <mint> --gating-program <address>

# Enable permissionless thaw on a mint
mosaic token-acl enable-permissionless-thaw --mint <mint>

# Freeze a token account (authority required)
mosaic token-acl freeze --token-account <ata>

# Thaw a frozen token account (authority required)
mosaic token-acl thaw --token-account <ata>

# Permissionless thaw for your own ATA (if enabled)
mosaic token-acl thaw-permissionless --mint <mint>
```

### Pause control

For mints created with the Pausable extension. `pause` and `resume` are signed by the pausable authority.

```bash
# Pause all transfers of a mint. Without --skip-warning the command only
# prints what pausing does and exits without sending anything. With --raw-tx
# the warning is skipped and the unsigned transaction is always printed.
mosaic control pause --mint-address <mint> [--skip-warning]

# Resume transfers
mosaic control resume --mint-address <mint>

# Show whether the mint is currently paused
mosaic control status --mint-address <mint>
```

## Configuration and keys

- Uses `--rpc-url` and `--keypair` when provided.
- Otherwise reads `~/.config/solana/cli/config.yml` for `json_rpc_url` and `keypair_path`.
- Defaults to Devnet and the Solana CLI default keypair if nothing is set.

## Examples

```bash
# Arcade token with allowlist and custom authorities
mosaic create arcade-token \
  --name "Points" \
  --symbol PTS \
  --decimals 0 \
  --mint-authority <AUTH> \
  --metadata-authority <AUTH> \
  --pausable-authority <AUTH> \
  --permanent-delegate-authority <AUTH>

# Add a wallet to an allowlist
mosaic allowlist add --mint-address <MINT> --account <WALLET>

# Enable permissionless thaw for a mint
mosaic token-acl enable-permissionless-thaw --mint <MINT>
```

## Development

```bash
pnpm i
pnpm build
pnpm dev:run <command> …    # run from source (tsx, e.g. pnpm dev:run inspect-mint --help)
pnpm dev                    # watch build (tsc --watch)
pnpm start                  # run the built CLI (bin/mosaic.mjs)
pnpm type-check
pnpm lint && pnpm lint:fix
```

## Notes

- This CLI uses `@solana/kit` for RPC and `@solana-program/token-2022` for SPL Token-2022 helpers.
- Command output includes addresses and signatures suitable for copy/paste.

## License

MIT

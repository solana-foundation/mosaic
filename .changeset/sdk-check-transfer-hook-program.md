---
'@solana/mosaic-sdk': minor
---

Add `checkTransferHookProgram(rpc, { mint, programId })`, a read-only check to run before attaching a transfer hook program. It reports whether an executable program is deployed at `programId` (`executable`, `not-executable` or `missing`) and whether that program has initialised the `extra-account-metas` validation account for the mint (`initialized`, `missing` or `wrong-owner`, with the account's address). Token-2022 calls the hook on every transfer, so a hook that fails either check makes every transfer of the mint fail. It uses one `getMultipleAccounts` call and fetches no account data.

It only reports; the caller decides what to block. A missing program can be legitimate when the hook's program address is known before the program is deployed. `createUpdateTransferHookTransaction` is unchanged.

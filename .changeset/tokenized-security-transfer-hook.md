---
'@solana/mosaic-sdk': minor
'@solana/mosaic-cli': minor
---

The tokenized-security template can now reserve the Transfer Hook extension at creation. `createTokenizedSecurityInitTransaction` accepts the same options as the custom-token template: `enableTransferHook`, `transferHookAuthority` (defaults to the mint authority) and `transferHookProgramId`. Without a program id the extension is initialized inactive (Token-2022 stores the all-zero address as no program), so a hook program can be attached later with `createUpdateTransferHookTransaction` without recreating the mint. Leaving `enableTransferHook` unset creates the same mint as before. A tokenized security with a transfer hook still detects as `tokenized-security` only.

`mosaic create tokenized-security` gains `--enable-transfer-hook`, `--transfer-hook-program-id <address>` (implies the hook) and `--transfer-hook-authority <address>`. Transfers of a mint with an active hook need the hook program deployed and its extra accounts resolved.

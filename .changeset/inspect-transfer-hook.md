---
'@solana/mosaic-sdk': patch
'@solana/mosaic-cli': patch
---

`inspectToken` now decodes the TransferHook extension. The result has a `transferHook` field (`{ programId, authority }`), and `authorities.transferHookAuthority` is set. An inactive hook (the all-zero program id Token-2022 stores as `None`) is reported as `programId: null`, and a revoked authority as `authority: null`. The TransferHook entry in `extensions[].details` uses the same nulls instead of the raw all-zero address. `getTokenDashboardData` adds `transferHookProgramId` and `transferHookAuthority`, both `undefined` when unset. `inspect-mint` prints Transfer Hook and Transfer Hook Authority lines in its Compliance section.

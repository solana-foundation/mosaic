---
'@solana/mosaic-cli': patch
---

Add `mosaic transfer-hook set --mint-address <mint> --program-id <program-id>`, `clear --mint-address <mint>` and `show --mint-address <mint>`. `set` and `clear` update the mint's TransferHook program id (clear leaves the extension inactive) and are signed by the transfer hook authority, with `--raw-tx` support. They fail with a readable error when the mint has no TransferHook extension, the authority is revoked or the signer isn't the authority, and do nothing when the program id already matches. `show` prints the hook program id (or "inactive") and the hook authority.

---
'@solana/mosaic-sdk': patch
---

Fix `getAllListConfigs` returning the wrong mode, seed and authority: it read the base64 account data one character at a time instead of decoding it, so blocklists were usually reported as allowlists.

#!/usr/bin/env bash
# e2e: funded
# Pause the token create-stablecoin.sh made (or MINT=...) through Admin
# Actions, check the chain says paused, then unpause it and check again. The
# connected wallet must be the pause authority, as create-stablecoin.sh leaves
# it. With MOSAIC_E2E_WALLET=pq both transactions are version 2, signed by the
# PQ test wallet's ML-DSA-44 key.
FLOW=pause-resume
source "$(dirname "$0")/../lib.sh"

MINT="${MINT:-$(cat "$OUT/mint.txt" 2>/dev/null || true)}"
[[ -n "$MINT" ]] ||
    fail "no mint address: run it after create-stablecoin (pnpm e2e:agent create-stablecoin pause-resume), or set MINT"

step "open the manage page"
goto "/manage/$MINT"
ab wait --fn '["Admin Actions", "Token Not Found"].some(t => document.body.innerText.includes(t))' \
    --timeout "$SLOW_TIMEOUT_MS" >/dev/null
if [[ "$(js 'document.body.innerText.includes("Token Not Found")')" == true ]]; then
    step "import the token from chain"
    dom_click "Import this token" || fail "Token Not Found offers no Import this token button"
    ab wait --text "Import Existing Token" >/dev/null
    ab find role button click --name "Import Token" --exact >/dev/null
fi
wait_slow "Admin Actions"
[[ "$(mint_field "$MINT" paused)" == false ]] || fail "the mint is not an unpaused Pausable mint: paused=$(mint_field "$MINT" paused)"

# Opens Admin Actions, picks `$1` (Pause Token / Unpause Token) and confirms
# with `$2` (Confirm Pause / Confirm Unpause).
toggle_pause() {
    # Admin Actions items open their dialog with onSelect preventDefault, so the
    # menu stays open behind it afterwards, and an open menu hides the rest of
    # the page (the Admin Actions button too) from the accessibility tree.
    ab wait --fn '!document.querySelector("[role=alertdialog]")' --timeout 20000 >/dev/null ||
        fail "the $1 dialog did not close"
    if [[ "$(js '!!document.querySelector("[role=menu]")')" == true ]]; then ab press Escape >/dev/null; fi
    ab find role button click --name "Admin Actions" >/dev/null
    ab find role menuitem click --name "$1" >/dev/null
    ab find role button click --name "$2" >/dev/null
}

step "pause the token"
toggle_pause "Pause Token" "Confirm Pause"
# The toast lands when the app's sendAndConfirm returns; read it before it fades.
soft_check "the app reports Token paused" wait_slow "Token paused"
check "the mint is paused on chain" await_value 60 true mint_field "$MINT" paused

step "unpause the token"
# The menu item follows the store's pause state, which the toggle just updated.
toggle_pause "Unpause Token" "Confirm Unpause"
soft_check "the app reports Token unpaused" wait_slow "Token unpaused"
check "the mint is unpaused on chain" await_value 60 false mint_field "$MINT" paused

assert_no_page_errors
finish_flow

# MosaicSync 1.33.0.99 publication notes

## GitHub release title

`MosaicSync 1.33.0.99`

## Firefox Add-ons — What's new

MosaicSync protects shortcut edits when two tabs save at once, keeps uploaded images during folder loading and respects Automatic site icons across tabs. No new permissions.

## Chrome Web Store — What's new

MosaicSync protects shortcut edits when two tabs save at once, preserves newer artwork and respects Automatic site icons across tabs. No new permissions.

## GitHub release notes

- Protects the last grid slot and detects stale edits to deleted or moved shortcuts. A failed shortcut save keeps the editor open for review.
- Prevents an older startup migration from overwriting a newer local profile.
- Preserves newer artwork during unrelated saves. Checks local image availability before falling back to a browser icon.
- Applies device icon preferences across open tabs and checks the current automatic icon setting before saved favicon requests. Explicitly linked images remain separate.
- Retains the existing profile, Recovery and Sync formats, permissions and translations.

If an older profile already exceeds 96 top-level items in a Space, group shortcuts into folders until it fits and then export again. This build refuses to produce an oversized backup that cannot be imported. Previously lost images cannot be reconstructed by this update.

Private candidate. Complete browser, release CI and signed-in testing before public distribution.

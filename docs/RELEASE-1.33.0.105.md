# MosaicSync 1.33.0.105 publication notes

## Firefox Add-ons — What's new

Fixed a rare Sync stall when two devices rearranged the same shortcuts and one also deleted a shortcut. Sync can now resume after the browser restarts the background worker during this repair.

If you change a shortcut’s artwork in one tab while another tab renames it, MosaicSync keeps both edits. No new permissions.

## Chrome Web Store — What's new

Sync handles overlapping shortcut moves and deletions more reliably. If Chrome pauses and restarts the background worker during a repair, MosaicSync can pick up where it left off within the same browser session.

Changing a shortcut’s artwork in one tab now preserves an independent rename from another tab. No new permissions.

## GitHub Desktop summary

Fix Sync stalls after overlapping moves and preserve concurrent shortcut renames

## GitHub Desktop description

Recognize an observed automatic position correction on the originating device and apply the same checks before committing a repaired Sync marker. Retain the bounded position evidence in browser session storage across worker restarts. In the shortcut editor and storage merge, combine independent title and artwork edits. Add regression tests for restart handling, stale editors and concurrent saves.

## GitHub release title

`MosaicSync 1.33.0.105`

## GitHub release notes

### Changes since 1.33.0.104

- **Sync after overlapping edits.** Fixed a rare wait when two devices rearranged the same shortcuts and one device deleted a shortcut involved in the moves. The affected sequence can now finish without an extra edit.
- **Background worker restarts.** Sync can recognize a recent automatic tile shift after the browser restarts its worker in the same session. This helps both devices finish agreeing on the layout.
- **Concurrent edits.** Changing artwork in an older tab preserves an independent rename from another tab. This also covers a shortcut editor left open during the rename.

For the Sync fixes to work consistently, update MosaicSync on each synced device. An older installation can still hold up a repair.

The temporary repair information stays on the device. It contains IDs, positions and timestamps, with no site names, URLs or image data. The permission list, Sync format and profile backup format are unchanged.

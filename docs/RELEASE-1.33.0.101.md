# MosaicSync 1.33.0.101 publication notes

## GitHub release title

`MosaicSync 1.33.0.101`

## Firefox Add-ons — What's new

Fixes a problem that could leave Sync waiting when two computers added shortcuts to the same spot. MosaicSync can now recover affected layouts when it can verify the saved positions. If syncing would exceed 96 tiles, it tells you which Space needs room. The other Space can keep syncing. No new permissions.

## Chrome Web Store — What's new

Fixes a problem that could leave Sync waiting when two computers added shortcuts to the same spot. MosaicSync can now recover affected layouts when it can verify the saved positions. If syncing would exceed 96 tiles, it tells you which Space needs room. The other Space can keep syncing. No new permissions.

## GitHub Desktop summary

Fix Sync stalls after simultaneous shortcut additions

## GitHub Desktop description

Preserve verified tile positions during live reconciliation. Repair an earlier collision only when the applied layout and the original Sync fingerprint agree. Keep the unaffected Space syncing when a merge would exceed 96 tiles. Add localized guidance and two-device regression tests.

## GitHub release notes

- Fixes a Sync stall when two devices add shortcuts to the same grid position before exchanging changes.
- Automatically restores a displaced tile's position when a previously synced layout exactly matches the expected data. Sync keeps waiting if it cannot verify the repair.
- Identifies which Space would exceed 96 tiles and explains how to make room. The other Space can keep syncing.
- Includes the new message in all 34 languages. Permissions, profile files and the Sync and Recovery formats are unchanged.

For the best results, update MosaicSync on each computer. If you see the 96-tile warning, group a newly added shortcut with another in a folder in the indicated Space. Sync retries automatically.

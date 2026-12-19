# MosaicSync 1.33.0.102 publication notes

## Firefox Add-ons — What's new

Saving edits to shortcuts and folders takes less work, especially with custom images. Hidden New Tabs pause background folder image loading until you return. Renaming a shortcut can now update just that tile. Routine Sync status updates also do less work in each open tab. Your artwork, settings and permissions stay the same.

## Chrome Web Store — What's new

MosaicSync now reuses verified images when saving edits and pauses background folder image loading in hidden New Tabs. Simple renames can update just one tile. Sync status updates also do less work in each open tab. No new permissions.

## GitHub Desktop summary

Reduce edit, folder and New Tab overhead in MosaicSync 1.33.0.102

## GitHub Desktop description

Reuse verified artwork IDs by exact value and normalize each Space once. Limit deferred image batches to affected folders and pause speculative reads in hidden tabs. Skip redundant preview work for Sync status events and replace a single tile after an isolated rename in manual order. Keep the existing renderer for complex changes and add regression coverage for both browsers.

## GitHub release title

`MosaicSync 1.33.0.102`

## GitHub release notes

This maintenance release focuses on everyday responsiveness, especially on older computers and profiles with custom artwork.

- Saving edits reuses verified artwork and avoids processing the active Space twice.
- Hidden New Tabs pause optional folder image loading. Opening a folder still requests its missing images immediately.
- Routine Sync status changes can skip checks for an unchanged New Tab preview.
- A simple rename in manual order can update one tile while keeping the rest of the grid in place.

Artwork quality, permissions, profile files and the Sync and Recovery formats are unchanged. No migration is required.

# MosaicSync 1.33.0.100 publication notes

## GitHub release title

`MosaicSync 1.33.0.100`

## Firefox Add-ons — What's new

MosaicSync now does less work when opening several tabs or updating grids with many custom images. It also improves preview caching after a browser restart. The update preserves full-size artwork and requests no new permissions.

## Chrome Web Store — What's new

MosaicSync now does less work when opening several tabs or updating grids with many custom images. It also improves preview caching after a browser restart. The update preserves full-size artwork and requests no new permissions.

## GitHub release notes

- Reduces work when saving previews for large grids and folders.
- Reuses verified artwork during updates from other tabs and keeps the preview cache available after a cold start.
- Limits the artwork copied into temporary session storage while preserving full images on the device.
- Shares simultaneous New Tab Sync checks and avoids reading the whole local image library when checking for pending moves on supported browsers.
- Keeps existing permissions, profile files and Sync and Recovery formats.

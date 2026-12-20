# MosaicSync 1.33.0.104 publication notes

## Firefox Add-ons — What's new

Drag Frequently Visited sites into the order you want, or use Alt + Left or Right. Your order stays on this device. You can restore automatic order at any time.

Shortcut colours now trace the whole tile. Folder previews keep their small coloured dots. Under Custom Branding, move the new slider to preview your New Tab logo at 50–150% and choose Save when it looks right.

New Tab does less repeated work when suggestions stay the same, when you edit a single shortcut and while a tab is hidden. No new permissions.

## Chrome Web Store — What's new

Rearrange Frequently Visited sites with the mouse or Alt + Left or Right. Reset the order in Settings. Shortcut colours now form a full frame, and Custom Branding lets you preview your logo at 50–150%. New Tab also reuses unchanged suggestions and reduces background work in hidden tabs. No new permissions.

## GitHub Desktop summary

Add local Frequently Visited ordering, shortcut colour frames and live logo sizing

## GitHub Desktop description

Keep the browser’s eligible site list and store a bounded, local ordering preference. Support drag, keyboard moves and reset. Extend the existing inset shortcut accent around the tile and preserve folder dots. Add a live Custom Branding size control with explicit save and cancellation. Coalesce candidate reads, skip hidden-tab rendering, schedule drag and preview updates per frame, patch isolated edits and release temporary image references. Add regression tests and 34-language UI strings.

## GitHub release title

`MosaicSync 1.33.0.104`

## GitHub release notes

### Changes since 1.33.0.103

- **Arrange Frequently Visited.** Drag a site onto another position, or focus it and press Alt + Left or Right. Moving a site shifts its neighbours. The browser still chooses the sites. New arrivals follow the sites you arranged. Restore automatic order from Settings or a site’s menu.
- **See shortcut colours more easily.** The colour line follows all four sides of the tile at the same inset. Small folder preview dots stay as they were.
- **Resize your custom logo.** In Settings → Custom Branding, use the 50–150% slider. Preview changes immediately, reset to 100%, cancel to discard changes or save to keep the size. Resizing preserves the original logo file stored by MosaicSync.
- **Reduce repeated work.** New Tab reuses unchanged suggestion cards, shares overlapping requests within the page, skips hidden-tab rendering and updates only the affected tile for eligible edits.

The custom order stays on this device and is excluded from Sync, Recovery and profile exports. Custom Branding stays local and is included in explicit profile backups. This release adds no browser permissions and keeps the existing Sync and Recovery algorithms.

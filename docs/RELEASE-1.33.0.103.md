# MosaicSync 1.33.0.103 publication notes

## Firefox Add-ons — What's new

Fixed a Sync issue that could leave two computers waiting after shortcuts were rearranged on both devices. New Tab now postpones some Settings and shortcut editor setup until the browser has time to spare. Both controls still work on the first click. No new permissions.

## Chrome Web Store — What's new

Sync now recovers from a case where overlapping shortcut moves on two computers could leave both waiting. New Tab does less setup for hidden controls at startup. No new permissions.

## GitHub Desktop summary

Fix Sync stalls after overlapping swaps and defer secondary New Tab setup

## GitHub Desktop description

Use a delivered position change to distinguish an automatically displaced shortcut from a pending local move during Sync repair. Keep the existing confirmation, deletion and journal checks. Prepare Settings and editor listeners during idle time or on first open, and skip platform detection for named devices. Add two-device and startup regression tests for Firefox and Chrome.

## GitHub release title

`MosaicSync 1.33.0.103`

## GitHub release notes

### Changes since 1.33.0.102

- Fixed a case where rearranging shortcuts on two devices could leave Sync waiting even after both devices received the updates. The correction applies to Personal and Work.
- Reduced New Tab startup work by postponing setup for hidden Settings and shortcut editor controls. Opening either panel immediately still works.
- Avoided an unnecessary browser request when the current device already has a name.
- Added automated coverage for overlapping swaps, delayed delivery, keyboard focus and repeated dialog opens on both browser targets.

Update both computers for the best Sync results. Existing profiles, artwork, exports and browser permissions are unchanged.

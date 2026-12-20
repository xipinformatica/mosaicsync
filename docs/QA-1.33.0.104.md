# MosaicSync 1.33.0.104 QA / release-candidate checklist

Use clean Firefox and Chromium profiles and a separate upgrade copy from .103. Keep a backup. Check each release archive and the rebuilt source.

- Enable Frequently Visited. Move the first site to the last position, move it back, cancel a drag, try Alt + Left and Right, reset from Settings and from the site menu. Verify focus, reduced motion and that one ordinary click still opens the site.
- Try counts 3, 5, 8 and 10. Change the browser ranking, hide a site, clear history, restart, refresh a second tab and revoke Top Sites access with and without New Tab open. Only eligible suggestions should appear. Verify order data stays out of exports and Sync.
- Copy a suggestion to an empty manual grid slot and verify the Recent grid remains locked. Check a full grid. Switch Spaces during a pending refresh.
- Inspect coloured tiles on light and dark backgrounds, inside open folders and in folder previews. Check keyboard focus, hover, drag, edits, artwork changes, colour removal and high zoom.
- Try square, wide, small and tall logos at 50%, 100% and 150%. Test keyboard, narrow screens, Cancel, Escape, Save, reopening, stale tabs, invalid files, replacing or removing a logo, profile round trips and the original image bytes.
- Compare cold and warm opens and repeated edits on a low-end PC. Hide and resume several tabs. Check frame pacing, memory after closing dialogs and for layout shifts.
- On two signed-in devices, retest overlapping swaps, an interrupted background worker, cross-Space moves, the 96-tile limit and freeing a slot. Verify artwork, profile restore and permission opt-outs after an upgrade.

Automated tests simulate browser APIs. Record native browser versions and results separately before publication.

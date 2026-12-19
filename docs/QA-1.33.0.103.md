# MosaicSync 1.33.0.103 QA / release-candidate checklist

Compare with 1.33.0.102 using separate test profiles. Use disposable shortcuts and a test Sync account. Run `npm run certify` on a machine with Firefox, Chromium and their drivers. The mechanical check skips that gate.

## New Tab

- On an older dual-core PC, alternate 20 local starts and 20 session-cache starts per build in each browser. Keep the same tiles, artwork, language and power settings. Compare median and 95th percentile time to interaction and first panel display. Repeat with a nearly full grid.
- Click Settings or Add as soon as the grid becomes interactive. Check the first click, repeated opens, keyboard activation, Escape, URL focus for Add and title focus for Edit. Repeat after idle and after returning from a background tab.
- Test grid size, wallpaper colors, Sync controls, a folder child and an image upload. Confirm each gesture saves only once. Check named and unnamed devices, including a failed platform lookup.

## Sync

Use two installations of the same browser with Sync active. Repeat for Personal and Work. Start from four shortcuts in order, labeled 0 through 3. Let initial Sync complete.

1. Delay B's incoming changes. A swaps 3 with 0. B swaps 2 with 0 before receiving A's swap.
2. Let A receive B's change. Rename 3 on A and open a New Tab on A.
3. Before B sees A's latest layout, rename 2 on B. Resume delivery on both.
4. Verify both titles, all four shortcuts, matching positions, no repeated writes and Ready on both computers. Repeat with simultaneous additions and with one older device.

Live delivery order can vary. Run `node --test tests/sync-displacement-1330103.test.mjs` to force both precise delivery sequences. A deliberately missing position event must keep the original strict checks in place. Also verify genuine simultaneous moves, delayed deletions and the [capacity scenarios](QA-1.33.0.101.md).

Check an existing .102 profile on .103 and exchange exports both ways. Verify Settings, originals, folder images, Recovery and site-icon preferences. Record any browser, hardware or account checks still pending.

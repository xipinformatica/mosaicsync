# MosaicSync 1.33.0.101 QA / release-candidate checklist

Use disposable Firefox and Chrome profiles and a test Sync account. Test pairs within each browser family. Save a .100 export before upgrading.

- Start with nine shortcuts. Add different shortcuts to slot ten on two offline devices. Reconnect in each order. Confirm that both grids show the same eleven shortcuts in the same positions and report ready. Repeat in Work, with eight and ten starting tiles, and after restarting.
- Upgrade a stalled .100 pair with a known applied layout. Check that the missing shortcut returns without manual reset, that title, artwork and order survive, and that both devices become ready. Repeat while upgrading one device at a time.
- Check intentional moves to earlier and later positions and a collision at the last slot with a gap at the beginning. Confirm that deleted tiles stay deleted and newer titles survive.
- Start with 95 tiles and add one on each device while offline. Verify the 96-tile warning names the correct Space. Make an edit in the other Space and confirm delivery. Group a new shortcut with another in a folder. Check all 97 shortcuts, 96 top-level tiles and automatic recovery after a restart.
- Confirm that partial delivery, a different commit, a newer edit and mismatched settings cannot trigger position replay. Keep the account online for ordinary Sync delivery.
- Check the localized warning, a .100 profile import and export, custom images, automatic site icon preferences, Recovery restore and permissions.
- Run the release certification and native browser checks. Simulated storage tests do not establish signed-in convergence or timing on physical devices.

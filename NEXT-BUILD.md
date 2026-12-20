# MosaicSync 1.33.0.105 · P6 investigation

Start the next release by investigating simultaneous New Tab starts. This item was explicitly deferred from 1.33.0.104. The earlier .103 editor listener work is complete.

Measure opening one, three and ten tabs together on low-end hardware, with cold and warm caches, hidden tabs and an image-heavy profile. Compare Firefox and Chromium with the existing startup coalescing enabled. Record local and Sync read counts, retained memory, time to interactive and first input delay.

Only consider sharing identical, read-only work if the measurements show a repeatable benefit. Test edits between reads, permission changes, Space changes, a restarted worker, failed reads and cancelled tabs. Never reuse stale profile state, skip the first action or delay the visible tab. Leave the existing path in place if a safe gain cannot be demonstrated.

Keep the separate .103 worker-restart Sync case on the regression list. Recheck the two-device swap recordings and the 96-tile recovery case. Prepare Firefox, Chrome and GitHub source archives and changelogs against the accepted base.

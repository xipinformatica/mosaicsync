# MosaicSync 1.33.0.105 QA / release-candidate checklist

Test the exact archives in clean and upgraded .104 profiles. Use disposable profiles and back up any data you want to keep. Record browser versions, device specifications and results.

- On two devices, replay the nine steps from the verification archive. Confirm both Spaces agree, the deleted shortcut stays deleted, both additions survive and each device reaches Ready without editing again. Repeat with the devices reversed. Recheck a mixed .104 and .105 pair before and after upgrading the second device.
- Test the shorter eight-step sequence. After the second device has received its layout correction at step seven, allow its background worker to stop. Wake it within ten minutes, finish the sequence and compare the two grids. Repeat the longer sequence around steps 15–19. Include a genuine move after displacement and a settings change.
- Check normal waiting with incomplete delivery. Reset and disable Sync in separate test profiles. Check that the session entry is discarded and that no URL, title, pixel data or extra cloud record was saved. Test a full browser shutdown separately because session data may be gone. If delivery stops before the session write completes or the observation is older than ten minutes, expect the strict waiting path when evidence is missing.
- Open an existing shortcut in two tabs. Rename in one. In the other, upload an image, choose a built-in icon or remove the image. Repeat in reverse order, in Work and in a folder. Verify explicit title changes, deletion protection, the saved profile and a second device.
- Retest a full grid, Personal and Work, moving shortcuts between Spaces, custom logo sizing, Frequently Visited drag, permissions and shortcut colour frames. Check .104 profile imports and export round trips.
- On a slower PC, open one, three and ten tabs with a light and image-heavy profile. Compare cold and warm starts, switch from hidden tabs and open Settings immediately. Record visible paint, first input and memory on both browsers.

Node simulations cannot establish native rendering, service-worker suspension or browser-vendor Sync delivery.

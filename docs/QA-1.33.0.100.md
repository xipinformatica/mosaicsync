# MosaicSync 1.33.0.100 QA / release-candidate checklist

Run these checks in disposable Firefox and Chrome profiles. Preserve a .99 export for comparison.

- Upgrade in place from .99. Check both Spaces, folder order, custom images, automatic icon preferences, a profile round trip and Recovery.
- Open a cold New Tab, then a warm one. Check a full grid and folders with over four images on a slower machine. Watch for visual flashes and a stale image after editing in a second tab.
- Switch to Work during preview generation. Verify that no Work tiles persist in the Personal preview cache.
- Launch six tabs together, edit a title on a second device, and confirm convergence. Repeat with a pending move and after restarting the browser.
- Disable and re-enable Sync between launches. Verify reset, retry and restore in a disposable account.
- Run the mechanical certification and browser smoke checks before distribution. Simulated storage tests do not establish native browser performance or real account convergence.

The .99 limit of 96 top-level tiles per Space remains. An offline merge that would exceed it can report a local storage error until a slot is freed.

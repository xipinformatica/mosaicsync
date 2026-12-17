# MosaicSync 1.33.0.99 QA / release-candidate checklist

Use disposable Firefox and Chrome profiles with synthetic data. Keep the 1.33.0.98 release checklist for the broader regression pass.

- Run `npm run certify:mechanical` and compare the generated source and browser hashes against the clean rebuild.
- Run `npm run certify` with matched browsers and drivers. Check the exact release packages in CI.
- Upgrade a populated .98 profile. Verify Personal, Work, folder contents, pictures and preferences. Verify profile export and reimport.
- Race two additions to a 95-item Space. Verify a retryable draft, 96 saved items and a restorable backup. Make room and retry once.
- With a stale editor, delete or move a shortcut from another tab. Check both Spaces for duplicates. Replace a picture, then edit another tile. Check the saved bytes after restart.
- Interrupt legacy startup with a second tab editing the newly upgraded workspace. Confirm the later edit survives.
- With local Top Sites permission, open a folder of 17 or more images. Verify the last custom upload survives slow reads and restarts. Confirm fallback for a genuinely absent image.
- Turn Automatic site icons off in another tab. Change the Frequently visited count, reopen Settings and verify the preference in each Space. Use a controlled recorder to check saved favicon requests with Website access granted and denied. Test a deliberately linked image separately.
- Check normal Sync, moves, deletion, Recovery and restoration across two signed-in test devices per supported browser. Confirm device-only options stay local. Keep test accounts separate from production data.

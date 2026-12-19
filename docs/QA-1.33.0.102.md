# MosaicSync 1.33.0.102 QA / release-candidate checklist

Compare with 1.33.0.101 on disposable Firefox and Chrome profiles. Use a low-end dual-core computer as well as a current desktop.

- Measure cold and warm New Tab time to first interaction, median and 95th percentile, input delay while renaming, and retained memory with one and five tabs. Check 24 ordinary tiles, 96 custom images and 10 folders with 20 images each.
- Rename a shortcut locally and from a second tab. Check label, tooltip, keyboard focus, fallback letter, context menu, edit button, drag and drop and click destination. Repeat in Work and in Recent order. Check that concurrent moves and active folder edits use the full renderer.
- Hide a loading tab, show it again, click a folder mid-load and switch Spaces. Check that images appear at full quality and that an upload made in a second tab wins over a stale batch.
- Check onboarding, missing previews, Sync status, quotas and retry after a transient storage failure. Confirm that Automatic site icons stays off and makes no web requests when disabled.
- Open a .101 profile on .102 and export back to .101. Exercise Recovery and repeat the [two-device Sync checks](QA-1.33.0.101.md) with one and both computers upgraded.
- Run the full certification with browser drivers before public distribution. Record any timing or real-device checks still outstanding.

## Next build after .102

Review P6 before planning .103, even if the request omits it. Follow the [next-build plan](../NEXT-BUILD.md).

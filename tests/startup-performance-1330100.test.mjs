// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { store, workspace, shortcut, meta, png } from "./harness/integrity-fixtures-133099.mjs";

function folder(n, items) {
  return { type: "folder", id: "folder-" + n, title: "Folder", position: n, createdAt: 1, modifiedAt: 100, items };
}

for (const target of ["firefox", "chrome"]) {
  const load = name => import("../dist/" + target + "/" + name);
  const c = await load("core/constants.js"), model = await load("core/model.js");
  const pixel = png(41, 16), id = model.assetIdForDataUrl(pixel);
  const check = (title, run) => test(target + " " + title, run);
  let sequence = 0;
  async function seed(items = [shortcut(0, pixel)]) {
    const local = store({ [c.LOCAL_META_KEY]: meta(c), [c.LOCAL_ACTIVE_SPACE_KEY]: "personal" });
    const writer = await load("core/storage.js?writer=" + ++sequence);
    await writer.writeLocalState(model.normalizeState(workspace(items)));
    const reader = await load("core/storage.js?reader=" + sequence);
    return { local, reader, writer, compact: local.data[c.LOCAL_STATE_KEY] };
  }

  check("P1 matches reverse eviction even with escaped strings and exact boundaries", () => {
    const source = readFileSync("dist/" + target + "/newtab/render-manifest.js", "utf8");
    const start = source.indexOf("function serializeWithinBudget");
    const body = source.slice(start, source.indexOf("\n}", start) + 2);
    const original = { shortcuts: [
      { preview: "😀abc" }, { type: "folder", items: [{ preview: 'a"\\\n' }, { preview: "xyz" }] },
      { preview: "end" }
    ] };
    const size = JSON.stringify(original).length;
    for (let budget = size + 1; budget > size - 28; budget--) {
      let count = 0;
      const trim = vm.runInNewContext("(" + body + ")", {
        RENDER_MANIFEST_MAX_CHARS: budget,
        JSON: { stringify(value) { if (value.shortcuts) count++; return JSON.stringify(value); } }
      });
      const reference = structuredClone(original), [first, group, last] = reference.shortcuts;
      for (const tile of [last, ...group.items.slice().reverse(), first]) {
        if (JSON.stringify(reference).length <= budget) break;
        tile.preview = "";
      }
      assert.equal(trim(structuredClone(original)), JSON.stringify(reference));
      assert.equal(count, budget >= size ? 1 : 2);
    }
  });

  check("P1 full grids keep the earliest previews and skip oversized metadata", async () => {
    const r = await load("newtab/render-manifest.js?large");
    const data = new Map(), writes = [];
    globalThis.localStorage = { getItem: k => data.get(k), removeItem: k => data.delete(k),
      setItem(k, v) { data.set(k, v); writes.push(k); } };
    const image = png(12, 32);
    const state = model.normalizeState(workspace(Array.from({ length: 96 }, (_, i) => shortcut(i, image))));
    const previews = new Map([[model.assetIdForDataUrl(image), image]]);
    assert.equal(r.persistRenderManifest(state, meta(c), previews), true);
    const text = data.get(c.RENDER_MANIFEST_KEY);
    assert.ok(text.length <= c.RENDER_MANIFEST_MAX_CHARS);
    const list = JSON.parse(text).shortcuts;
    assert.equal(list.length, 96);
    const cutoff = list.findIndex(item => !item.preview);
    assert.ok(cutoff > 0 && list.slice(cutoff).every(item => item.preview === ""));
    assert.ok(text.length + image.length > c.RENDER_MANIFEST_MAX_CHARS);
    assert.equal(r.persistRenderManifest(state, meta(c), previews), true);
    assert.equal(writes.length, 1);
    state.shortcuts[0].title = "x".repeat(c.RENDER_MANIFEST_MAX_CHARS);
    assert.equal(r.persistRenderManifest(state, meta(c)), false);
    assert.equal(data.size, 0);
  });

  check("P2 verified IDs are local to one event and preserve normalized data", async () => {
    const { reader, compact, local } = await seed([shortcut(0, pixel), folder(1, [shortcut(1, pixel), shortcut(2)])]);
    const opts = { spaceIds: ["personal"] };
    const first = await reader.hydratePersistedStateWithMemo(compact, opts);
    assert.deepEqual([...first.assetIdMemo], [[pixel, id]]);
    local.calls.length = 0;
    first.assetIdMemo.clear();
    const next = await reader.hydratePersistedStateWithMemo(compact, opts);
    assert.equal(next.assetIdMemo.get(pixel), id);
    assert.equal(local.calls.length, 0);
    const plain = await reader.hydratePersistedState(compact, opts);
    assert.deepEqual(model.normalizeState(next.hydratedRaw, next.assetIdMemo), model.normalizeState(plain));
    assert.deepEqual(next.hydratedRaw, plain);
    assert.equal(first.assetIdMemo.size, 0);
    const empty = await reader.hydratePersistedStateWithMemo(workspace([]));
    assert.equal(empty.assetIdMemo.size, 0);
  });

  for (const [label, invalid] of [["different valid pixels", png(42, 16)], ["truncated PNG", pixel.slice(0, 40)], ["missing", undefined]]) {
    check("P2 refuses " + label + " until a later verified read", async () => {
      const { reader, compact, local } = await seed();
      const key = c.LOCAL_ASSET_PREFIX + id;
      local.data[key] = invalid;
      const read = await reader.hydratePersistedStateWithMemo(compact);
      assert.equal(read.assetIdMemo.size, 0);
      assert.equal(read.hydratedRaw.spaces.personal.shortcuts[0].image, "");
      local.data[key] = pixel;
      const fixed = await reader.hydratePersistedStateWithMemo(compact);
      assert.equal(fixed.assetIdMemo.get(pixel), id);
      assert.equal(fixed.hydratedRaw.spaces.personal.shortcuts[0].image, pixel);
    });
  }

  check("P3 accepts verified equivalent nested artwork without mutating either input", async () => {
    const { writer, reader } = await seed([shortcut(0, pixel), folder(1, [shortcut(1, pixel), shortcut(2)])]);
    const { state } = await writer.ensureLocalStorage();
    const full = writer.createRenderSnapshot(state);
    await writer.warmSessionRenderCache(state, meta(c));
    const shared = browser.storage.session.data[c.SESSION_RENDER_STATE_KEY];
    const original = structuredClone({ shared, state });
    assert.equal(shared.shortcuts[0].imageDeferred, true);
    assert.equal(reader.sessionRenderCoreMatchesState(shared, state), false);
    await reader.ensureLocalStorage();
    assert.equal(reader.sessionRenderCoreMatchesState(shared, state), true);
    assert.equal(reader.sessionRenderCoreMatchesState(full, state), true);
    assert.equal(reader.sessionRenderCoreMatchesState(full, { ...state, shortcuts: shared.shortcuts }), true);
    assert.deepEqual({ shared, state }, original);
    const forged = structuredClone(state);
    forged.shortcuts[0].image = png(211, 16);
    assert.equal(reader.sessionRenderCoreMatchesState(shared, forged), false);
    assert.equal(reader.sessionRenderCoreMatchesState(full, forged), false);
  });

  check("P3 rejects stale layouts, settings, revisions, Spaces, sources and forged ID pairs", async () => {
    const { reader } = await seed([folder(0, [shortcut(0, pixel), shortcut(1)])]);
    const { state } = await reader.ensureLocalStorage();
    await reader.warmSessionRenderCache(state, meta(c));
    const shared = browser.storage.session.data[c.SESSION_RENDER_STATE_KEY];
    assert.equal(reader.sessionRenderCoreMatchesState(shared, state), true);
    for (const patch of [
      x => x.activeSpaceId = "work", x => x.firstPaint.spaceNames.work = "Changed",
      x => x.updatedAt++, x => x.settingsModifiedAt++, x => x.settings.columns--,
      x => x.settings.autoSiteIcons = !x.settings.autoSiteIcons, x => x.shortcuts[0].position++,
      x => x.shortcuts[0].title += " renamed", x => x.shortcuts[0].items.pop(),
      ...Object.entries({ url: "https://new.test/", id: "replaced", image: png(52, 16),
        localImageAssetId: "a0-1", imageSourceUrl: "https://x.test/", imageSourceKind: "favicon",
        imageStyle: "cover", imageDeferred: false, imageIsFallback: true, source: "firefox-import",
        modifiedAt: 999, builtinIcon: "other", colorTag: "red" }).map(([k,v]) => x => x.shortcuts[0].items[0][k] = v)
    ]) {
      const other = structuredClone(shared);
      patch(other);
      assert.equal(reader.sessionRenderCoreMatchesState(other, state), false, String(patch));
    }
  });

  check("P3 bounds folder previews, prioritizes top-level icons and preserves every original", async () => {
    const large = png(23, 72);
    const folders = Array.from({ length: 40 }, (_, i) => folder(i, Array.from({ length: 6 }, (_, j) => shortcut(i*6+j, large))));
    const { writer, reader } = await seed([...folders, shortcut(40, large)]);
    const snapshot = browser.storage.session.data[c.SESSION_RENDER_STATE_KEY];
    const tiles = snapshot.shortcuts.flatMap(x => x.items || [x]);
    assert.ok(tiles.reduce((n, item) => n + item.image.length, 0) <= 96 * c.SESSION_RENDER_INLINE_IMAGE_MAX_CHARS);
    assert.equal(snapshot.shortcuts.at(-1).image, large);
    assert.equal(snapshot.shortcuts[0].items[3].image, large);
    assert.equal(snapshot.shortcuts[0].items[4].imageDeferred, true);
    assert.equal(snapshot.shortcuts[39].items[0].imageDeferred, true);
    const { state } = await reader.ensureLocalStorage();
    assert.ok(state.shortcuts.flatMap(x => x.items || [x]).every(item => item.image === large));
    assert.equal(writer.sessionRenderCoreMatchesState(snapshot, state), true);
  });

  check("P3 withholds a preview if another tab changes Space before the commit", async () => {
    const { writer } = await seed();
    const { state } = await writer.ensureLocalStorage();
    const r = await load("newtab/render-manifest.js?stale");
    const data = new Map();
    globalThis.localStorage = { getItem: k => data.get(k), removeItem: k => data.delete(k), setItem: (k,v) => data.set(k,v) };
    const current = () => writer.sessionRenderCoreMatchesState(browser.storage.session.data[c.SESSION_RENDER_STATE_KEY], state);
    assert.equal(current(), true);
    let checked = 0;
    const committed = await r.refreshRenderManifestPreviews(state, meta(c), { shouldCommit: async () => {
      checked++;
      await writer.writeActiveSpace("work");
      return current();
    } });
    assert.equal(checked, 1);
    assert.equal(committed, false);
    assert.equal(data.size, 0);
    const work = model.selectActiveSpaceNormalized(state, "work");
    r.persistRenderManifest(work, meta(c));
    assert.deepEqual(JSON.parse(data.get(c.RENDER_MANIFEST_KEY)).shortcuts, []);
  });

  for (const scenario of ["cold", "warm", "migrated", "peer", "reordered"]) {
    check("P3 complete New Tab startup with custom image and " + scenario + " session", () => {
      const output = execFileSync(process.execPath, ["tests/harness/newtab-runtime-smoke.mjs", process.cwd(), target,
        "--preview-1330100", scenario], { encoding: "utf8", timeout: 15000 });
      assert.match(output, /preview scenario passed/);
    });
  }
}

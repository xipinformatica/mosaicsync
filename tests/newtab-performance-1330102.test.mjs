// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { store, workspace, shortcut, meta, png } from "./harness/integrity-fixtures-133099.mjs";

const folder = (index, images) => ({
  type: "folder", position: index, id: "f-" + index, title: "Folder " + index,
  createdAt: 1, modifiedAt: 100,
  items: images.map((image, i) => ({ ...shortcut(100 * (index + 1) + i, image), position: i }))
});
for (const target of ["firefox", "chrome"]) {
  const load = name => import("../dist/" + target + "/core/" + name);
  const c = await load("constants.js"), M = await load("model.js"), L = await load("local-assets.js");
  const check = (title, fn) => test(target + " .102 " + title, fn);
  const pixel = png(42, 16), other = png(43, 16), key = image => c.LOCAL_ASSET_PREFIX + M.assetIdForDataUrl(image);
  let sequence = 0;
  async function seed(items) {
    const local = store({ [c.LOCAL_META_KEY]: meta(c), [c.LOCAL_ACTIVE_SPACE_KEY]: "personal" });
    const writer = await load("storage.js?writer=" + ++sequence);
    await writer.writeLocalState(M.normalizeState(workspace(items)));
    const reader = await load("storage.js?reader=" + sequence);
    return { local, reader, writer };
  }
  async function first(reader) {
    const result = await reader.materializeLocalStorage(await reader.readLocalStorageRaw(),
      { hydrateAssets: "active-no-background", folderChildLimit: 4 });
    return result.state;
  }
  async function edit(S, change) {
    const { state, compactBaseline } = await S.ensureLocalStorage();
    change(state.shortcuts[0]);
    state.updatedAt = state.shortcuts[0].modifiedAt = 200;
    return S.writeLocalStateWithBaseline(state, { baseState: compactBaseline, baseStateIsCompact: true });
  }
  check("P1 a verified image hits the write memo before the first hash lookup", async () => {
    const { reader } = await seed([shortcut(0, pixel)]);
    const expected = M.assetIdForDataUrl(pixel);
    const { state, compactBaseline } = await reader.ensureLocalStorage();
    state.shortcuts[0].title = "Renamed";
    state.updatedAt = state.shortcuts[0].modifiedAt = 200;
    const original = Map.prototype.has;
    const hits = [];
    // Observe the existing content memo without substituting a hash or a storage value.
    try {
      Map.prototype.has = function (value) {
        const hit = original.call(this, value);
        if (value === pixel) hits.push(hit ? this.get(value) : null);
        return hit;
      };
      await reader.writeLocalStateWithBaseline(state, { baseState: compactBaseline, baseStateIsCompact: true });
    } finally { Map.prototype.has = original; }
    assert.equal(hits[0], expected);
  });
  check("P1 an equally long replacement overrides a stale image ID", async () => {
    const { local, reader } = await seed([shortcut(0, pixel)]);
    assert.equal(pixel.length, other.length);
    const { state } = await edit(reader, item => { item.image = other; });
    assert.equal(state.shortcuts[0].localImageAssetId, M.assetIdForDataUrl(other));
    assert.equal(local.data[key(other)], other);
    const fresh = await load("storage.js?reopen=" + sequence);
    assert.equal((await fresh.ensureLocalStorage()).state.shortcuts[0].image, other);
  });
  check("P1 canonical formatting, rejected payloads and corrupt bytes retain validation", () => {
    const wrapped = pixel.replace("png", "PNG").replace("base64,", "base64, \n ");
    assert.equal(M.assetIdForDataUrl(wrapped), M.assetIdForDataUrl(pixel));
    assert.equal(L.validateLocalAsset(M.assetIdForDataUrl(pixel), other), false);
    for (const value of ["data:image/png;base64,abcde", "data:image/svg+xml;base64,AABB",
      "data:image/png;base64,AA==AA", pixel + "A".repeat(1500001), "https://example.test/", null]) {
      assert.equal(M.assetIdForDataUrl(value), "");
    }
  });
  check("P1 corrupt local bytes cannot be adopted under a verified ID in a new tab", async () => {
    const { local, reader } = await seed([shortcut(0, pixel)]);
    local.data[key(pixel)] = other;
    const loaded = await reader.ensureLocalStorage();
    assert.equal(loaded.state.shortcuts[0].image, "");
    assert.equal(loaded.assetIdMemo.size, 0);
    local.data[key(pixel)] = pixel;
    assert.equal((await reader.ensureLocalStorage()).state.shortcuts[0].image, pixel);
  });
  for (const id of ["personal", "work"]) {
    check("P2 ignores overwritten " + id + " tree and validates the whole live view once", () => {
      const dropped = shortcut(0, pixel);
      let reads = 0;
      Object.defineProperty(dropped, "image", { get() { ++reads; return pixel; } });
      const stale = workspace([dropped]);
      const otherSpace = workspace([shortcut(10)]);
      const live = workspace([shortcut(1, other), { ...shortcut(2), url: "javascript:void(0)" }]);
      const spaces = { personal: otherSpace, work: otherSpace, [id]: stale };
      const raw = { ...live, activeSpaceId: id, spaces, updatedAt: 200 };
      const result = M.normalizeState(raw);
      assert.equal(reads, 0);
      assert.equal(result.shortcuts.length, 1);
      assert.equal(result.shortcuts[0].image, other);
      assert.deepEqual(result, M.normalizeState({ activeSpaceId: id, spaces: {
        ...spaces, [id]: { ...live, updatedAt: 200 } } }));
      assert.equal(raw.spaces[id], stale);
      assert.equal(result.spaces[id].shortcuts, result.shortcuts);
    });
    check("P2 " + id + " shared references with a newer top-level revision are folded once", () => {
      const raw = M.normalizeState({ activeSpaceId: id, spaces: { [id]: workspace([shortcut(0, pixel)]) } });
      raw.updatedAt++;
      let calls = 0;
      const memo = new Map([[pixel, M.assetIdForDataUrl(pixel)]]);
      memo.has = value => { if (value === pixel) calls++; return Map.prototype.has.call(memo, value); };
      const result = M.normalizeState(raw, memo);
      assert.equal(calls, 1);
      assert.equal(result.updatedAt, 101);
      assert.equal(result.spaces[id].updatedAt, 101);
      assert.equal(result.shortcuts[0].image, pixel);
    });
  }
  check("P2 legacy profiles and missing clocks keep the same defaults", () => {
    const legacy = workspace([shortcut(2, pixel)]);
    const expected = M.normalizeState(legacy);
    assert.deepEqual(M.normalizeState({ spaces: { personal: legacy } }), expected);
    const stale = structuredClone(expected);
    stale.spaces.personal.settingsClock = M.normalizeSettingsClock(null, 150);
    stale.settingsClock = null;
    assert.deepEqual(M.normalizeState(stale).settingsClock, stale.spaces.personal.settingsClock);
  });
  const sequenceImages = Array.from({length: 20}, (_, i) => png(500 + i, 16));
  const defer = (reader, state, options = {}) =>
    reader.hydrateDeferredFolderLocalAssetsNormalized(state, "personal", 4, { batchSize: 5, ...options });
  check("P3 skip already loaded children on restart without touching unrelated folders", async () => {
    const { reader, local } = await seed([folder(0, sequenceImages), folder(1, [pixel, other])]);
    const preview = await first(reader);
    const batches = [];
    const full = await defer(reader, preview, { onBatch: (s, info) => {
      batches.push(info.loaded);
      assert.equal(s.shortcuts[1], preview.shortcuts[1]);
    } });
    assert.deepEqual(batches, [5, 10, 15, 16]);
    assert.deepEqual(full.shortcuts[0].items.map(item => item.image), sequenceImages);
    local.calls.length = 0;
    assert.equal(await defer(reader, full, { onBatch: () => assert.fail("redundant batch") }), full);
    assert.equal(local.calls.length, 0);
    assert.equal(preview.shortcuts[0].items[4].image, "");
  });
  check("P3 duplicate IDs in previews and multiple folders hydrate all missing references", async () => {
    const list = [...sequenceImages.slice(0, 4), pixel, other, pixel];
    const { reader } = await seed([folder(0, list), folder(1, [pixel, ...list.slice(1)])]);
    const preview = await first(reader);
    assert.equal(preview.shortcuts[1].items[0].image, pixel);
    const full = await defer(reader, preview, { batchSize: 1 });
    for (const f of full.shortcuts) assert.deepEqual(f.items.slice(4).map(x => x.image), [pixel, other, pixel]);
    assert.equal(full.shortcuts[1].items[0].image, pixel);
    assert.equal(full.shortcuts, full.spaces.personal.shortcuts);
  });
  for (const phase of ["before", "during", "between"]) {
    check("P3 superseded work stops " + phase + " reads", async () => {
      const { reader, local } = await seed([folder(0, sequenceImages)]);
      const preview = await first(reader);
      let live = phase !== "before", batches = 0, reads = 0;
      const get = local.get.bind(local);
      local.get = async keys => {
        reads++;
        const value = await get(keys);
        if (phase === "during") live = false;
        return value;
      };
      const partial = await defer(reader, preview, { isCurrent: () => live,
        yieldBetween: () => { live = false; }, onBatch: () => { batches++; } });
      assert.equal(reads, phase === "before" ? 0 : 1);
      assert.equal(batches, phase === "between" ? 1 : 0);
      assert.equal(partial.shortcuts[0].items.filter(x => x.image).length, phase === "between" ? 9 : 4);
      assert.deepEqual((await defer(reader, partial)).shortcuts[0].items.map(x => x.image), sequenceImages);
    });
  }
  check("P3 a missing deferred image can be retried after storage recovery", async () => {
    const { local, reader } = await seed([folder(0, sequenceImages)]);
    const preview = await first(reader);
    const image = sequenceImages[7];
    delete local.data[key(image)];
    const partial = await defer(reader, preview);
    assert.equal(partial.shortcuts[0].items[7].image, "");
    local.data[key(image)] = image;
    const sizes = [];
    const full = await defer(reader, partial, { onBatch: (_, info) => sizes.push(info.total) });
    assert.deepEqual(sizes, [1]);
    assert.equal(full.shortcuts[0].items[7].image, image);
  });
  for (const scenario of ["hidden", "hideBetween", "metadata", "onboarding", "retry", "local", "remote",
      "focus", "multiple", "move", "url", "recent", "unverified", "work"]) {
    check("New Tab " + scenario, () => {
      const output = execFileSync(process.execPath, ["tests/harness/newtab-runtime-smoke.mjs",
        process.cwd(), target, "--performance-1330102", scenario], { encoding: "utf8", timeout: 20000 });
      assert.match(output, /performance scenario passed/);
    });
  }
}

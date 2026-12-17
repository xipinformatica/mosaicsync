import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { png, workspace, shortcut, meta } from "./integrity-fixtures-133099.mjs";

export async function exercisePreview(scenario, { root, browserName, constants: c, local, session, listeners }) {
  const entry = name => pathToFileURL(resolve(root, "dist", browserName, name)).href;
  const model = await import(entry("core/model.js"));
  const peer = await import(entry("core/storage.js") + "?peer");
  let pixel = png(30, 16);
  const state = model.normalizeState(workspace([shortcut(0, pixel)]));
  if (scenario !== "migrated") {
    for (const space of c.SPACE_IDS) Object.assign(state.spaces[space].settings, { lightBackgroundDim: 0, darkBackgroundDim: 0 });
  }
  const idle = [];
  globalThis.requestIdleCallback = (fn, options) => idle.push({ fn, timeout: options?.timeout });
  globalThis.fetch = () => { throw new Error("Offline"); };
  await local.set({ [c.LOCAL_META_KEY]: meta(c), [c.LOCAL_ACTIVE_SPACE_KEY]: "personal" });
  await peer.writeLocalState(state);
  if (scenario !== "warm") await session.clear();
  const read = () => JSON.parse(localStorage.getItem(c.RENDER_MANIFEST_KEY) || "null");
  const wait = async predicate => {
    for (let i = 0; i < 300; i++) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("Timed out waiting for " + String(predicate));
  };
  await import(entry("newtab/newtab.js"));
  await wait(() => globalThis.__mosaicsyncStartupTiming.phases.startupMaintenanceScheduled);
  await wait(() => read()?.shortcuts?.[0]?.imageKey === model.assetIdForDataUrl(pixel));
  await wait(() => idle.some(job => job.timeout === 900));
  if (scenario === "migrated") {
    await wait(() => idle.filter(job => job.timeout === 900).length >= 2);
    assert.ok(session.data[c.SESSION_RENDER_STATE_KEY].updatedAt > 100);
  }
  if (scenario === "reordered") {
    const slow = png(31, 16), slowKey = c.LOCAL_ASSET_PREFIX + model.assetIdForDataUrl(slow);
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const get = local.get.bind(local);
    local.get = async keys => {
      const result = await get(keys);
      if (Array.isArray(keys) && keys.includes(slowKey) && keys.length === 1) {
        entered.resolve();
        await resume.promise;
      }
      return result;
    };
    async function update(image, time) {
      const before = structuredClone(local.data[c.LOCAL_STATE_KEY]);
      const loaded = await peer.ensureLocalStorage();
      Object.assign(loaded.state.shortcuts[0], { image, title: "Update " + time, modifiedAt: time });
      loaded.state.updatedAt = time;
      await peer.writeLocalStateWithBaseline(loaded.state, { baseState: loaded.compactBaseline, baseStateIsCompact: true });
      const newValue = structuredClone(local.data[c.LOCAL_STATE_KEY]);
      for (const listener of listeners.storageChanged) listener({ [c.LOCAL_STATE_KEY]: { oldValue: before, newValue } }, "local");
    }
    await update(slow, 200);
    await entered.promise;
    pixel = png(32, 16);
    await update(pixel, 300);
    await wait(() => read()?.shortcuts[0]?.title === "Update 300");
    await peer.warmSessionRenderCache(state, meta(c));
    resume.resolve();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(read().shortcuts[0].title, "Update 300");
  }
  if (scenario === "peer") {
    await peer.writeActiveSpace("work");
    localStorage.removeItem(c.RENDER_MANIFEST_KEY);
  }
  for (const job of idle.filter(job => job.timeout === 900)) {
    await job.fn({ didTimeout: false, timeRemaining: () => 50 });
  }
  if (scenario === "peer") {
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(read(), null);
    assert.equal(session.data[c.SESSION_RENDER_STATE_KEY].activeSpaceId, "work");
  } else {
    await wait(() => read()?.shortcuts?.[0]?.preview === pixel);
    assert.equal(read().paintSpaceId, "personal");
  }
}

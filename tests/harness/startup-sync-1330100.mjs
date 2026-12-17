import assert from "node:assert/strict";
import { png, meta } from "./integrity-fixtures-133099.mjs";

export async function exerciseStartup(name, {
  constants: c, local, sync, events, send, storageCore, stateWith, shortcut,
  resetStorageStats, waitForStorageStatsToSettle
}) {
  const tile = shortcut("a", "https://a.example.test/");
  Object.assign(tile, { image: png(11, 16), imageSyncKind: "device", imageSourceKind: "upload" });
  const initial = stateWith({ personal: [tile], autoPersonal: false, autoWork: false });
  await local.set({ [c.LOCAL_META_KEY]: meta(c), [c.LOCAL_ACTIVE_SPACE_KEY]: "personal",
    [c.LOCAL_MAINTENANCE_MIGRATIONS_KEY]: 2 });
  await storageCore.writeLocalState(initial);
  assert.equal((await send({ type: "mosaicsync:set-sync-enabled", enabled: true })).ok, true);
  assert.equal((await send({ type: "mosaicsync:bootstrap-local" })).ok, true);
  const check = (reason = "newtab-startup") => send({ type: "mosaicsync:reconcile-if-needed", reason });
  const broadcast = (changes, area) => {
    for (const listener of events.onStorageChanged.listeners) listener(changes, area);
  };
  const batch = (reason, count = 6) => Promise.all(Array.from({ length: count }, () => check(reason)));
  resetStorageStats();
  if (name === "batch") {
    const one = await check();
    assert.equal(one.reason, "already-applied");
    const { getCalls, getAllCalls } = sync.stats, localGets = local.stats.getCalls;
    assert.equal(getAllCalls, 1);
    for (const reason of ["newtab-startup", "foreground", "newtab-startup"]) {
      resetStorageStats();
      const results = await batch(reason, 24);
      assert.ok(results.every(item => item.ok && item.reason === one.reason));
      assert.equal(sync.stats.getAllCalls, getAllCalls);
      assert.equal(sync.stats.getCalls, getCalls);
      assert.equal(sync.stats.setCalls, 0);
      if (reason === "newtab-startup") assert.equal(local.stats.getCalls, localGets);
    }
  } else if (name === "barriers") {
    const results = await Promise.all([check(), check("foreground"), check(),
      send({ type: "mosaicsync:reconcile-now" }), check(), check("settings")]);
    assert.ok(results.every(item => item.ok));
    assert.equal(sync.stats.getAllCalls, 6);
    const [old, transition, fresh] = await Promise.all([batch(), send({
      type: "mosaicsync:set-sync-enabled", enabled: false }), batch()]);
    assert.ok(old.every(item => item.reason === "already-applied"));
    assert.equal(transition.ok, true);
    assert.ok(fresh.every(item => item.reason === "sync-off"));
  } else if (name === "retry") {
    sync.failNextGetAll = true;
    const failed = await batch();
    assert.ok(failed.every(item => item.ok === false));
    assert.equal(sync.stats.getAllCalls, 1);
    const retry = await batch();
    assert.ok(retry.every(item => item.ok === true));
    assert.equal(sync.stats.getAllCalls, 2);
  } else if (name === "changed" || name === "pending") {
    // Deliver a burst after the contents of the first full read have been captured.
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const get = sync.get.bind(sync);
    let first = true;
    sync.get = async keys => {
      const result = await get(keys);
      if (keys === null && first) {
        first = false;
        entered.resolve();
        await resume.promise;
      }
      return result;
    };
    const tabs = batch();
    await entered.promise;
    const joined = batch();
    let later;
    if (name === "changed") {
      for (let i = 0; i < 10; i++) {
        const key = c.SYNC_PREFIX + "delivery-probe";
        const change = { oldValue: sync.data.get(key), newValue: i };
        sync.data.set(key, i);
        broadcast({ [key]: change }, "sync");
      }
    } else {
      broadcast({ [c.LOCAL_PENDING_SYNC_MUTATION_KEY]: { oldValue: { journalId: "done" } } }, "local");
      later = batch();
    }
    resume.resolve();
    await Promise.all([tabs, joined, later]);
    await waitForStorageStatsToSettle({ stablePasses: 12 });
    assert.equal(sync.stats.getAllCalls, 2);
    assert.equal(sync.stats.setCalls, 0);
    if (name === "changed") {
      assert.equal(local.data.get(c.LOCAL_SYNC_DIAGNOSTICS_KEY).lastCheckReason, "storage-event");
    }
  } else if (name === "journal" || name === "readFailure") {
    const loaded = await storageCore.ensureLocalStorage();
    const before = structuredClone(local.data.get(c.LOCAL_STATE_KEY));
    loaded.state.shortcuts[0].title = "Renamed";
    loaded.state.shortcuts[0].modifiedAt = loaded.state.updatedAt = Date.now();
    await storageCore.writeLocalStateWithBaseline(loaded.state, {
      recordSyncMutation: true, baseStateIsCompact: true, baseState: loaded.compactBaseline
    });
    let count = 0, fail = name === "readFailure";
    local.getKeys = async () => {
      count++;
      if (fail) throw new Error("Cannot list journal keys");
      return [...local.data.keys()];
    };
    resetStorageStats();
    broadcast({ [c.LOCAL_STATE_KEY]: { oldValue: before, newValue: structuredClone(local.data.get(c.LOCAL_STATE_KEY)) } }, "local");
    await waitForStorageStatsToSettle({ stablePasses: 15 });
    assert.ok(count > 0);
    assert.equal(local.stats.getAllCalls, 0);
    if (fail) {
      assert.equal(sync.stats.setCalls, 0);
      assert.ok(local.data.get(c.LOCAL_PENDING_SYNC_MUTATION_KEY));
      fail = false;
      assert.equal((await check()).ok, true);
    }
    assert.ok([...sync.data.values()].some(value => value?.title === "Renamed"));
    assert.equal(JSON.stringify([...sync.data.values()]).includes("data:image/"), false);
    assert.equal(local.data.has(c.LOCAL_PENDING_SYNC_MUTATION_KEY), false);
  } else assert.fail("Unknown startup scenario");
}

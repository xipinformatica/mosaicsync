// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { readdir } from "node:fs/promises";

// Run the built background in isolated device processes, including notifications
// of their own writes. The relay reads its source roots once at import time.
const previous = process.env.R64;
process.env.R64 = resolve(import.meta.dirname, "..");
const { bootN, ledger, settle } = await import("./s2d-64-multi.mjs");
if (previous === undefined) delete process.env.R64;
else process.env.R64 = previous;

async function pair(browser, space, count, run, policy = "lww") {
  const env = await bootN(browser, policy, ["101", "101"]);
  const { relay, devs } = env;
  try {
    const { state } = await devs[0].command("snapshot");
    const workspace = state.spaces[space];
    workspace.shortcuts = Array.from({ length: count }, (_, position) => ({
      ...workspace.shortcuts[0], id: "tile-" + position, title: "Test " + position,
      url: "https://tile-" + position + ".test/", position
    }));
    const result = await devs[0].command("restore-profile", { state });
    assert.equal(result.published.ok, true);
    await settle(relay, devs, 4);
    const read = () => Promise.all(devs.map(dev => dev.command("snapshot")));
    const start = await read();
    for (const device of start) {
      assert.equal(device.meta.syncStatus, "ready");
      assert.equal(device.state.spaces[space].shortcuts.length, count);
    }
    const prefix = space === "personal" ? "mosaicsync.sync." : "mosaicsync.sync.space.work.";
    await run({ relay, devs, space, read, start, prefix });
  } finally {
    env.close();
  }
}

async function collide({ devs, relay, space }) {
  for (const [i, dev] of devs.entries()) {
    await dev.command("mutate", { space, action: "add", id: "new-" + i });
  }
  for (const dev of devs) relay.upload(dev.view);
  await settle(relay, devs, 8);
}

async function checkPair({ read, relay, space, start }, removed = "") {
  const ids = start[0].state.spaces[space].shortcuts.map(x => x.id)
    .filter(id => id !== removed).concat("new-0", "new-1").sort();
  const cloud = ledger(relay, space);
  assert.equal(cloud.coherent, true);
  assert.deepEqual(cloud.live, ids);
  const views = await read();
  for (const view of views) {
    const { shortcuts, settings } = view.state.spaces[space];
    assert.equal(view.meta.syncStatus, "ready");
    assert.equal(view.meta.lastSyncError, "");
    assert.ok(!view.pending);
    assert.deepEqual(shortcuts.map(x => x.id).sort(), ids);
    assert.equal(new Set(shortcuts.map(x => x.position)).size, shortcuts.length);
    assert.ok(shortcuts.every(x => x.position >= 0 && x.position < settings.rows * settings.columns));
  }
  const slots = view => view.state.spaces[space].shortcuts.map(x => [x.id, x.position]);
  assert.deepEqual(slots(views[0]), slots(views[1]));
}

// Model a peer publishing a complete, fingerprinted layout.
function seal(area, prefix, commitId, stableStringify) {
  const items = [...area.view.entries()]
    .filter(([k, v]) => k.startsWith(prefix + "item.") && v.kind !== "deleted")
    .map(([, { deviceId, ...v }]) => v).sort((a, b) => a.id < b.id ? -1 : 1);
  let hash = 0x811c9dc5;
  for (const ch of stableStringify(items)) hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  const marker = prefix + "dataset";
  area.view.set(marker, { ...area.view.get(marker), commitId, originDeviceId: "A",
    recordFingerprint: hash.toString(16).padStart(8, "0") });
}

for (const browser of ["firefox", "chrome"]) {
  const check = (name, fn) => test(browser + " 1.33.0.101 " + name, { timeout: 60000 }, fn);

  for (const [space, count] of [["personal", 8], ["personal", 9], ["personal", 10], ["work", 9]]) {
    check(space + " concurrent additions after " + count + " tiles reach identical slots", () =>
      pair(browser, space, count, async ctx => {
        await collide(ctx);
        await checkPair(ctx);
        await settle(ctx.relay, ctx.devs, 3);
        await checkPair(ctx);
      }, space === "work" ? "server-wins" : "lww"));
  }

  for (const space of ["personal", "work"]) {
    check(space + " overflow identifies the affected grid and lets the other Space sync", () =>
      pair(browser, space, 95, async ctx => {
        const { devs, relay, read } = ctx;
        const other = space === "personal" ? "work" : "personal";
        await collide(ctx);
        await devs[0].command("mutate", { space: other, action: "add", id: "unrelated" });
        await settle(relay, devs, 5);
        const en = (await import("../dist/" + browser + "/core/i18n-locales/en.js")).MESSAGES;
        const key = space === "personal" ? "syncGridFullPersonal" : "syncGridFullWork";
        assert.equal(ledger(relay, space).live.length, 97);
        for (const [i, view] of (await read()).entries()) {
          assert.equal(view.meta.syncStatus, "error");
          assert.equal(view.meta.lastSyncError, en[key]);
          assert.equal(view.state.spaces[space].shortcuts.length, 96);
          assert.ok(view.ids.includes(space + ":new-" + i));
          assert.ok(view.ids.includes(other + ":unrelated"));
        }
        await devs[0].command("mutate", { space, action: "delete", id: "tile-0" });
        await settle(relay, devs, 7);
        await checkPair(ctx, "tile-0");
      }));

    check(space + " repairs a reverted position against the already applied marker", () =>
      pair(browser, space, 11, async ({ relay, devs, prefix, read }) => {
        const view = relay.d(devs[0].view).view;
        const key = prefix + "item.tile-10";
        const before = structuredClone(view.get(key));
        const marker = structuredClone(view.get(prefix + "dataset"));
        assert.equal(before.position, 10);
        view.set(key, { ...before, position: 9 });
        const reconcile = () => devs[0].command("call", { message: { type: "mosaicsync:reconcile-now" } });
        await reconcile();
        assert.deepEqual(view.get(key), before);
        assert.deepEqual(view.get(prefix + "dataset"), marker);
        await reconcile();
        assert.equal((await read())[0].meta.syncStatus, "ready");
      }));
  }

  check("the committed slot wins a position-only tie but newer moves still win in either direction", () =>
    pair(browser, "personal", 11, async ({ relay, devs, prefix, read }) => {
      const area = relay.d(devs[0].view);
      const { stableStringify } = await import("../dist/" + browser + "/core/model.js");
      const key = prefix + "item.tile-10";
      const other = prefix + "item.tile-9";
      const originalTime = area.view.get(key).modifiedAt;
      const update = async (position, clockDelta, expected, commitId) => {
        for (const [k, pos] of [[key, position], [other, 19 - position]]) {
          const rec = area.view.get(k);
          area.view.set(k, { ...rec, deviceId: "A", position: pos,
            modifiedAt: rec.modifiedAt + clockDelta });
        }
        seal(area, prefix, commitId, stableStringify);
        const result = await devs[0].command("call", { message: { type: "mosaicsync:reconcile-now" } });
        assert.ok(result.ok && !result.pending);
        const ws = (await read())[0].state.spaces.personal;
        assert.equal(ws.shortcuts.find(x => x.id === "tile-10").position, expected);
        assert.equal(ws.shortcuts.find(x => x.id === "tile-9").position, 19 - expected);
        assert.equal(area.view.get(key).position, expected);
      };
      await update(9, 0, 9, "equal-clock");
      await update(10, -1, 9, "older-clock");
      assert.equal(area.view.get(key).modifiedAt, originalTime);
      await update(10, 10, 10, "newer-forward");
      await update(9, 10, 9, "newer-back");
    }));

  check("a collision in the last slot can wrap back to slot zero", () =>
    pair(browser, "personal", 2, async ({ relay, devs, prefix, read }) => {
      const area = relay.d(devs[0].view);
      const { stableStringify } = await import("../dist/" + browser + "/core/model.js");
      const { settings } = (await read())[0].state.spaces.personal;
      const last = settings.columns * settings.rows - 1;
      for (let i = 0; i < 2; i++) {
        const rec = area.view.get(prefix + "item.tile-" + i);
        rec.position = last;
        rec.modifiedAt += 10 + i;
      }
      seal(area, prefix, "wrap", stableStringify);
      for (let i = 0; i < 3; i++) {
        await devs[0].command("call", { message: { type: "mosaicsync:reconcile-now" } });
        assert.equal(area.view.get(prefix + "item.tile-0").position, 0);
        assert.equal(area.view.get(prefix + "item.tile-1").position, last);
      }
      assert.equal((await read())[0].meta.syncStatus, "ready");
    }));

  check("a changed record on the verification read aborts replay", () =>
    pair(browser, "personal", 11, async ({ relay, devs, prefix }) => {
      const area = relay.d(devs[0].view);
      const key = prefix + "item.tile-10";
      area.view.get(key).position = 9;
      let fullReads = 0, intervening;
      const rpc = relay.rpc.bind(relay);
      relay.rpc = (id, op, args) => {
        if (op === "get" && args.keys == null && ++fullReads === 2) {
          const record = area.view.get(key);
          intervening = { ...record, modifiedAt: record.modifiedAt + 1, title: "Later edit" };
          area.view.set(key, structuredClone(intervening));
        }
        return rpc(id, op, args);
      };
      await devs[0].command("call", { message: { type: "mosaicsync:reconcile-now" } });
      assert.ok(intervening);
      assert.deepEqual(area.view.get(key), intervening);
    }));

  check("a partial or unrelated ledger never qualifies for position replay", () =>
    pair(browser, "personal", 11, async ({ relay, devs, prefix }) => {
      const area = relay.d(devs[0].view);
      const original = structuredClone(area.view);
      const key = prefix + "item.tile-10", marker = prefix + "dataset";
      for (const variant of ["missing", "newer", "title", "deleted", "commit", "fingerprint", "settings", "no-collision"]) {
        const view = area.view = structuredClone(original);
        const changed = view.get(key);
        changed.position = variant === "no-collision" ? 11 : 9;
        if (variant === "missing") view.delete(prefix + "item.tile-2");
        if (variant === "newer") changed.modifiedAt += 1;
        if (variant === "title") changed.title += " changed";
        if (variant === "deleted") view.set(prefix + "item.tile-1", {
          id: "tile-1", kind: "deleted", deletedAt: Date.now(), deviceId: "another"
        });
        if (variant === "commit") view.get(marker).commitId = "other-commit";
        if (variant === "fingerprint") view.get(marker).recordFingerprint = "unmatched";
        if (variant === "settings") view.get(prefix + "settings").modifiedAt += 1;
        const expected = structuredClone(view);
        await devs[0].command("call", { message: { type: "mosaicsync:reconcile-now" } });
        for (const [k, item] of expected) {
          if (k === marker || k.startsWith(prefix + "item.")) assert.deepEqual(view.get(k), item, variant);
        }
        if (variant === "missing") assert.equal(view.has(prefix + "item.tile-2"), false);
      }
    }));

  check("all 34 catalogs translate both capacity messages through the Sync UI lookup", async () => {
    const path = "../dist/" + browser + "/core/";
    const { translateText, setLocalePreference } = await import(path + "i18n.js");
    const en = (await import(path + "i18n-locales/en.js")).MESSAGES;
    const files = (await readdir(new URL(path + "i18n-locales/", import.meta.url))).filter(f => f.endsWith(".js"));
    assert.equal(files.length, 34);
    const priorStorage = globalThis.localStorage;
    let stored;
    globalThis.localStorage = { getItem: () => stored, setItem: (_, value) => { stored = value; } };
    try {
      for (const file of files) {
        const locale = file.slice(0, -3);
        await setLocalePreference(locale);
        const dict = (await import(path + "i18n-locales/" + file)).MESSAGES;
        for (const key of ["syncGridFullPersonal", "syncGridFullWork"]) {
          assert.equal(translateText(en[key]), dict[key], locale);
          assert.match(dict[key], /96/);
          if (locale !== "en") assert.notEqual(dict[key], en[key]);
        }
      }
    } finally {
      await setLocalePreference("en");
      if (priorStorage === undefined) delete globalThis.localStorage;
      else globalThis.localStorage = priorStorage;
    }
  });
}

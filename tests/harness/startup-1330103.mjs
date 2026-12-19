import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export async function exercise(mode, { root, browserName, constants, FakeElement, byId, local }) {
  const load = name => import(pathToFileURL(resolve(root, "dist", browserName, name)).href);
  const el = key => byId.get(key);
  const count = (id, type) => el(id).listeners.get(type)?.length || 0;
  const wait = async fn => {
    const until = performance.now() + 4500;
    while (!fn()) {
      if (performance.now() > until) throw Error("Timed out waiting for " + fn);
      await new Promise(resolve => setTimeout(resolve, 3));
    }
  };
  const time = () => globalThis.__mosaicsyncStartupTiming;
  const idle = [];
  if (mode === "no-idle") delete globalThis.requestIdleCallback;
  else globalThis.requestIdleCallback = (task, opts) => { if (!opts) idle.push(task); };
  document.hidden = mode === "hidden";
  FakeElement.prototype.reset = FakeElement.prototype.select = function () {};
  const raw = local.data[constants.LOCAL_META_KEY];
  const unnamed = mode === "unnamed" || mode === "platform-failure";
  if (unnamed) raw.deviceName = "";
  const calls = [], published = [];
  const send = browser.runtime.sendMessage;
  browser.runtime.getPlatformInfo = () => {
    calls.push(time().phases.interactionReady);
    if (mode === "platform-failure") throw Error("Platform unavailable");
    return Promise.resolve({ os:"linux" });
  };
  browser.runtime.sendMessage = message => {
    if (message.type === "mosaicsync:set-device-name") {
      published.push(message.deviceName);
      raw.deviceName = message.deviceName;
    }
    return send(message);
  };
  if (mode === "warm") await (await load("core/storage.js")).warmSessionRenderCache();
  const settings = expected => {
    for (const [id,type] of [["settingsForm","submit"],["settingsColumns","change"],
      ["settingsSyncEnabled","click"],["settingsDeviceNameInput","keydown"],
      ["customBrandingSave","click"],["backgroundColorPlane","keydown"],["sendToSyncButton","click"]]) {
      assert.equal(count(id,type),expected,id);
    }
  };
  const editor = expected => {
    for (const [id,type] of [["shortcutForm","submit"],["shortcutAutomaticName","change"],
      ["shortcutUrl","input"],["shortcutDialog","keydown"],["deleteShortcutButton","click"]]) {
      assert.equal(count(id,type),expected,id);
    }
  };
  await load("newtab/newtab.js");
  await wait(()=>time()?.phases.startupMaintenanceScheduled);
  assert.equal(time().diagnostics.firstSource, mode==="warm"?"session":"local");
  settings(0);
  editor(0);
  assert.equal(count("settingsButton","click"),1);
  assert.equal(count("addFirstButton","click"),1);
  if (unnamed) {
    await wait(()=>published.length);
    assert.ok(published[0].length>0);
    assert.equal(calls.length,1);
    assert.ok(Number.isFinite(calls[0]));
  } else assert.equal(calls.length,0);

  const runIdle = ms => idle.forEach(task=>task({timeRemaining:()=>ms}));
  if (mode==="idle" || mode==="warm") {
    runIdle(20);
    settings(1);
    editor(1);
  } else if (mode === "busy" || mode === "hidden" || mode === "became-hidden") {
    if (mode==="became-hidden") document.hidden=true;
    runIdle(mode==="busy"?0:20);
    settings(0);
    editor(0);
    document.hidden=false;
  }
  const openSettings = async () => {
    el("settingsButton").click();
    await wait(()=>el("settingsButton").getAttribute("aria-expanded")==="true");
    settings(1);
    el("editDeviceNameButton").click();
    await wait(()=>document.activeElement===el("settingsDeviceNameInput"));
    assert.equal(el("deviceNameEditor").hidden,false);
    el("settingsDeviceNameInput").dispatchEvent({type:"keydown",key:"Escape",preventDefault(){}});
    assert.equal(el("deviceNameEditor").hidden,true);
    el("settingsButton").click();
    await wait(()=>el("settingsDialog").hidden);
  };
  const openEditor = async () => {
    el("addFirstButton").click();
    await wait(()=>el("shortcutDialog").open);
    editor(1);
    assert.equal(document.activeElement,el("shortcutUrl"));
    el("shortcutDialog").close();
    el("shortcutDialog").dispatchEvent({type:"close"});
  };
  if(mode==="editor-first"){
    await openEditor();
    settings(0);
    await openSettings();
  } else {
    await openSettings();
    if(mode==="immediate") editor(0);
    await openEditor();
  }
  runIdle(20);
  await openSettings();
  await openEditor();
  settings(1);
  editor(1);
  assert.equal(calls.length,unnamed?1:0);
}

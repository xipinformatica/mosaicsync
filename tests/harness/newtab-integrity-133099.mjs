// Run the real New Tab entry point. The caller supplies the existing offline DOM and storage.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { png, workspace, shortcut, meta } from "./integrity-fixtures-133099.mjs";

export const targets = [
  "draftAndRetry", "editorMove", "editorImage", "nativeFirst", "transientReadError",
  "option", "inactiveOption", "pendingFolderOptOut", "deferredFaviconOff",
  "deferredFaviconOn", "noFaviconWhenOff", "peerOptOutBeforeEvent"
];
export const controls = ["folderFirst", "missingAssetFallback", "denied", "discovery", "linked"];

export function runPage(root, browserName, name) {
  const runner = fileURLToPath(new URL("./newtab-runtime-smoke.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [runner, root, browserName, "--integrity-133099", name],
    { timeout: 20000, encoding: "utf8" });
  return JSON.parse(output.trim().split("\n").at(-1));
}

export async function exercise(name, {root, browserName, constants: C, FakeElement, byId, local, session, listeners}) {
  assert.ok([...targets, ...controls].includes(name));
  const entry = rel => pathToFileURL(resolve(root, "dist", browserName, rel)).href;
  const M = await import(entry("core/model.js"));
  const S = await import(entry("core/storage.js") + "?peer");
  const id = key => byId.get(key);
  const K = C.LOCAL_STATE_KEY;
  const idle = [], network = [];
  globalThis.requestIdleCallback = (cb, opts) => idle.push({cb, limit:opts?.timeout});
  globalThis.fetch = async url => { network.push(String(url)); throw new Error("Offline recorder"); };
  const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function wait(fn) {
    for (let i=0; i<500; i++) { if (fn()) return; await tick(10); }
    throw new Error("Timed out in " + name + " waiting for " + fn);
  }
  async function runIdle(limit) {
    const index = idle.findIndex(i => i.limit === limit);
    assert.ok(index >= 0, "missing idle callback " + limit);
    const result = idle.splice(index, 1)[0].cb({didTimeout:false,timeRemaining:()=>10});
    if (limit !== 700) await result;
    await tick(30);
  }
  // Support the edit button and form methods used by the real editor.
  FakeElement.prototype.reset = function() {};
  FakeElement.prototype.select = function() {};
  FakeElement.prototype.querySelector = function(selector) {
    if (!selector.startsWith(":scope > .")) return null;
    const tokens = selector.slice(10).split(".");
    return this.children.find(child => tokens.every(t => child.className?.split(/\s+/).includes(t))) || null;
  };

  const old = png(111,16), native = png(222,16), replacement = png(333,16);
  const key = C.LOCAL_ASSET_PREFIX + M.assetIdForDataUrl(old);
  const editor = name.startsWith("editor"), adding = name === "draftAndRetry";
  const option = ["option","inactiveOption","pendingFolderOptOut"].includes(name);
  const remote = ["deferredFaviconOn","deferredFaviconOff","noFaviconWhenOff","peerOptOutBeforeEvent","denied","discovery","linked"].includes(name);
  const missing = ["missingAssetFallback","noFaviconWhenOff","peerOptOutBeforeEvent","denied","discovery","linked"].includes(name);
  const items = Array.from({length:17}, (_,i) => shortcut(i,png(i+555,16)));
  const last = items[16];
  last.image = old;
  if (remote) {
    last.imageSourceKind = name==="linked" ? "remote" : "favicon";
    last.imageSourceUrl = "https://site-16.example.test/image.png";
  }
  browser.topSites.get = async options => [{ title:last.title, url:last.url,
    ...(browserName==="firefox" && options?.includeFavicon ? {favicon:native} : {}) }];
  if (name==="denied") browser.permissions.contains = async req => !req.origins;
  const folder = {type:"folder", id:"folder", title:"Folder", position:0, createdAt:1, modifiedAt:100, items};
  const list = adding ? Array.from({length:95}, (_,i) => shortcut(i))
    : editor || (option && name!=="pendingFolderOptOut") ? [shortcut(0,old)] : [folder];
  const state = M.normalizeState(workspace(list));
  for (const space of C.SPACE_IDS) Object.assign(state.spaces[space].settings, {
    lightBackgroundDim:0, darkBackgroundDim:0, frequentlyVisitedEnabled:option,
    autoSiteIcons:!["deferredFaviconOff","noFaviconWhenOff","linked","draftAndRetry"].includes(name)
  });
  await local.set({[C.LOCAL_META_KEY]:meta(C), [C.LOCAL_ACTIVE_SPACE_KEY]:"personal"});
  await S.writeLocalState(state);
  if (missing) await local.remove(key);
  await session.clear();
  const personal = () => local.data[K].spaces.personal;
  const listNow = () => personal().shortcuts;
  const out = {name, browserName};
  const emit = async oldValue => {
    for (const cb of listeners.storageChanged) cb({[K]:{oldValue,newValue:structuredClone(local.data[K])}}, "local");
    await tick(80);
  };
  async function peer(edit, deliver=true) {
    const before = structuredClone(local.data[K]);
    const loaded = await S.ensureLocalStorage();
    const next = edit(loaded.state) || loaded.state;
    await S.writeLocalStateWithBaseline(next,{baseState:loaded.compactBaseline,baseStateIsCompact:true});
    if (deliver) await emit(before);
  }
  await import(entry("newtab/newtab.js"));
  await wait(() => globalThis.__mosaicsyncStartupTiming?.phases?.startupMaintenanceScheduled);
  await tick(50);
  if (editor || adding) {
    const button = id("shortcutGrid").children.flatMap(slot => slot.children)
      .find(button => button.className === (adding ? "add-slot" : "edit-chip"));
    assert.ok(button, "real grid button");
    button.click();
    await wait(() => id("shortcutDialog").open);
    const title = "My saved draft";
    id("shortcutTitle").value = title;
    id("shortcutAutomaticName").checked = false;
    if (adding) id("shortcutUrl").value = "https://draft.example.test/";
    const submit = async () => {
      for (const fn of id("shortcutForm").listeners.get("submit")) await fn({preventDefault(){}});
      await tick(20);
    };
    if (adding) {
      await peer(s => { s.shortcuts.push(shortcut(95)); s.updatedAt = 200; },false);
      await submit();
      out.count = listNow().length;
      out.draft = id("shortcutDialog").open && id("shortcutTitle").value === title;
      if (out.draft && out.count === 96) {
        await peer(s => { s.shortcuts.shift(); s.updatedAt = 300; });
        await submit();
        out.retry = !id("shortcutDialog").open && listNow().length === 96 &&
          listNow().filter(x => x.title === title).length === 1 && listNow().some(x => x.id==="id-95");
      }
      out.pass = !!(out.draft && out.retry);
    } else if (name==="editorMove") {
      await peer(s => M.moveShortcutBetweenSpacesNormalized(s, {shortcutId:"id-0",fromSpaceId:"personal",toSpaceId:"work"}));
      await submit();
      out.work = local.data[K].spaces.work.shortcuts.map(x => x.id);
      out.pass = listNow().length === 0 && out.work.length === 1 && out.work[0]==="id-0";
    } else {
      await peer(s => { Object.assign(s.shortcuts[0],{image:replacement,modifiedAt:200}); s.updatedAt=200; });
      await submit();
      const reopened = (await S.ensureLocalStorage()).state.shortcuts[0];
      out.preserved = reopened.image === replacement;
      out.pass = out.preserved && reopened.title === title && local.data[C.LOCAL_ASSET_PREFIX+M.assetIdForDataUrl(replacement)]===replacement;
    }
  } else if (option) {
    id("settingsButton").click();
    await wait(() => id("settingsButton").getAttribute("aria-expanded")==="true");
    if (name==="pendingFolderOptOut") await runIdle(700);
    const target = name==="inactiveOption" ? "work" : "personal";
    await peer(s => { s.spaces[target].settings.autoSiteIcons = false; });
    assert.equal(local.data[K].spaces[target].settings.autoSiteIcons,false);
    if (name==="pendingFolderOptOut") await runIdle(180);
    out.checkbox = id("settingsAutoSiteIcons").checked;
    const count = id("settingsFrequentlyVisitedCount");
    count.value = "8";
    count.dispatchEvent({type:"change",preventDefault(){},stopPropagation(){}});
    await wait(() => personal().settings.frequentlyVisitedCount===8);
    out.saved = local.data[K].spaces[target].settings.autoSiteIcons;
    out.pass = out.saved===false && out.checkbox===(target==="work");
  } else {
    await runIdle(700);
    assert.ok(idle.some(t => t.limit===180), "17th child must remain deferred");
    if (name==="folderFirst") await runIdle(180);
    if (name==="peerOptOutBeforeEvent") await peer(s => { s.settings.autoSiteIcons=false; },false);
    const get = local.get.bind(local);
    if (name==="transientReadError") local.get = async keys => {
      if ([keys].flat().includes(key)) {out.failedRead=true; throw new Error("Temporary local read failure");}
      return get(keys);
    };
    await runIdle(remote ? 2500 : 320);
    local.get = get;
    if (name!=="folderFirst") await runIdle(180);
    const fresh = await import(entry("core/storage.js")+"?reopen");
    const reloaded = (await fresh.ensureLocalStorage()).state.shortcuts[0].items[16];
    out.requests = network.filter(url => url === last.imageSourceUrl).length;
    out.original = reloaded.image===old && local.data[key]===old;
    out.fallback = reloaded.image===native && reloaded.imageIsFallback;
    if (remote) out.pass = out.requests === (["linked","discovery"].includes(name)?1:0) && (missing || out.original);
    else if (missing) out.pass = browserName==="firefox" ? out.fallback : !reloaded.image;
    else out.pass = out.original && !reloaded.imageIsFallback;
  }
  return out;
}

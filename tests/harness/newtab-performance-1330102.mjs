// Exercise the packaged New Tab controller in an isolated offline page for each case.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { png, workspace, shortcut, meta } from "./integrity-fixtures-133099.mjs";

export async function exercise(name, {root, browserName, constants: c, FakeElement, byId, local, session, listeners}) {
  const entry = rel => pathToFileURL(resolve(root, "dist", browserName, rel)).href;
  const M = await import(entry("core/model.js"));
  const peer = await import(entry("core/storage.js") + "?peer");
  const idle = [], visibility = [], network = [];
  const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async fn => {
    for (let i = 0; i < 300; i++) { if (fn()) return; await tick(10); }
    assert.fail(name + " timed out waiting for " + fn);
  };
  globalThis.fetch = async url => { network.push(String(url)); throw Error("offline"); };
  globalThis.requestIdleCallback = (fn, options) => idle.push({ fn, timeout: options?.timeout });
  async function turn(timeout) {
    await wait(() => idle.some(x => x.timeout === timeout));
    idle.splice(idle.findIndex(x => x.timeout === timeout), 1)[0].fn({timeRemaining: () => 10});
    await tick(25);
  }
  document.hidden = name === "hidden";
  document.addEventListener = (type, cb) => { if (type === "visibilitychange") visibility.push(cb); };
  const show = visible => { document.hidden = !visible; for (const f of visibility) f(); };
  FakeElement.prototype.reset = FakeElement.prototype.select = function () {};
  FakeElement.prototype.matches = function (selector) {
    const classes = this.className.split(/\s+/);
    return selector[0] === "." && selector.slice(1).split(".").every(part => classes.includes(part));
  };
  FakeElement.prototype.querySelector = function (selector) {
    return this.children.find(x => x.matches?.(selector.replace(/^:scope > /, ""))) || null;
  };
  const id = key => byId.get(key), grid = id("shortcutGrid");
  const images = name === "hidden" || name === "hideBetween";
  const tiles = images ? [{
    type:"folder", id:"folder", title:"Folder", position:0, createdAt:10, modifiedAt:100,
    items:Array.from({length:20},(_,i) => shortcut(i,png(110+i,16)))
  }] : Array.from({length:96},(_,i) => shortcut(i));
  const space = name === "work" ? "work" : "personal";
  const data = M.normalizeState({activeSpaceId:space,spaces:{[space]:workspace(tiles)}});
  for (const key of c.SPACE_IDS) Object.assign(data.spaces[key].settings,{
    lightBackgroundDim:0, darkBackgroundDim:0, autoSiteIcons:false, frequentlyVisitedEnabled:false
  });
  const K = c.LOCAL_STATE_KEY, H = c.LOCAL_META_KEY, R = c.RENDER_MANIFEST_KEY;
  if (name === "recent") localStorage.setItem(c.SHORTCUT_ORDER_PREF_KEY, "recent");
  const initial = {...meta(c),syncEnabled:true,syncInitialized:true,lastSyncAt:10};
  await local.set({[H]:initial,[c.LOCAL_ACTIVE_SPACE_KEY]:space});
  await peer.writeLocalState(data);
  await session.clear();
  const readSizes = [], getLocal = local.get.bind(local);
  local.get = async keys => {
    const count = Array.isArray(keys) && keys.filter(key => key.startsWith(c.LOCAL_ASSET_PREFIX)).length;
    if (count) readSizes.push(count);
    return getLocal(keys);
  };
  const emit = (key, oldValue) => {
    for (const cb of listeners.storageChanged) cb({[key]:{oldValue,newValue:structuredClone(local.data[key])}},"local");
  };
  const status = patch => {
    const old = local.data[H];
    local.data[H] = { ...old, ...patch };
    emit(H, old);
  };
  await import(entry("newtab/newtab.js"));
  await wait(() => globalThis.__mosaicsyncStartupTiming.phases.startupMaintenanceScheduled);
  await wait(() => localStorage.getItem(R));
  await tick(55);
  assert.deepEqual(network, []);
  if (images) {
    assert.deepEqual(readSizes,[4]);
    if (name === "hidden") {
      assert.equal(idle.some(x => x.timeout === 700), false);
      show(true);
    }
    await turn(700);
    assert.deepEqual(readSizes,[4,12]);
    if (name === "hideBetween") {
      show(false);
      await turn(180);
      assert.deepEqual(readSizes,[4,12]);
      show(true);
      await turn(700);
    } else await turn(180);
    assert.deepEqual(readSizes,[4,12,4]);
    assert.deepEqual(network,[]);
    return;
  }
  let reads = 0;
  const getSession = session.get.bind(session);
  session.get = async keys => {
    if (keys === c.SESSION_RENDER_STATE_KEY) reads++;
    return getSession(keys);
  };
  if (name === "metadata") {
    const before = localStorage.getItem(R);
    for (let i=0;i<10;i++) status({lastSyncAt:200+i});
    await tick(100);
    assert.equal(reads,0);
    assert.equal(localStorage.getItem(R),before);
    status({syncInitialized:false,syncBootstrapMode:"await-remote"});
    assert.equal(id("syncPendingState").hidden,false);
    status({syncInitialized:true,syncBootstrapMode:"none"});
    assert.equal(id("syncPendingState").hidden,true);
    return;
  }
  if (name === "onboarding" || name === "retry") {
    status({onboardingCompleted:false});
    assert.equal(localStorage.getItem(R),null);
    if (name === "retry") {
      const current = session.get;
      session.get = async () => { throw Error("temporary session read error"); };
      status({onboardingCompleted:true});
      await tick(50);
      assert.equal(localStorage.getItem(R),null);
      session.get = current;
      status({lastSyncAt:50});
    } else {
      status({onboardingCompleted:true});
      status({onboardingCompleted:false});
      await tick(50);
      assert.equal(localStorage.getItem(R),null);
      status({onboardingCompleted:true});
    }
    await wait(() => localStorage.getItem(R));
    assert.equal(JSON.parse(localStorage.getItem(R)).ready,true);
    assert.equal(reads,2);
    return;
  }
  const slots = [...grid.children], old = slots[7];
  assert.equal(slots.length,96);
  assert.equal(old.dataset.interactive,"true");
  const label = slot => slot.children[0].querySelector(".shortcut-label").textContent;
  const button = slot => slot.querySelector(".edit-chip");
  const renamed = "New name";
  const open = async slot => {
    button(slot).click();
    await wait(() => id("shortcutDialog").open);
  };
  if (name === "local") {
    await open(old);
    id("shortcutTitle").value = renamed;
    id("shortcutAutomaticName").checked = false;
    for (const f of id("shortcutForm").listeners.get("submit")) await f({preventDefault(){}});
    assert.equal(id("shortcutDialog").open,false);
  } else {
    if (name === "focus") button(old).focus();
    if (name === "unverified") old.dataset.interactive = "false";
    const before = structuredClone(local.data[K]);
    const { state,compactBaseline } = await peer.ensureLocalStorage();
    const rows = state.spaces[space].shortcuts;
    Object.assign(rows[7], { title:renamed,modifiedAt:200 });
    if (name === "multiple") Object.assign(rows[8], {title:"Another change",modifiedAt:200});
    if (name === "move") [rows[7].position,rows[8].position] = [8,7];
    if (name === "url") rows[7].url = "https://new-site.example.test/";
    state.updatedAt = 200;
    await peer.writeLocalStateWithBaseline(state,{baseState:compactBaseline,baseStateIsCompact:true});
    emit(K, before);
  }
  await wait(() => grid.children.some(slot => label(slot) === renamed));
  const tile = grid.children.find(slot => label(slot) === renamed);
  const kept = grid.children.filter((slot,i) => slots[i] === slot).length;
  assert.equal(kept, ["local","remote","focus","work"].includes(name) ? 95 : 0);
  assert.equal(tile.dataset.interactive,"true");
  assert.match(tile.children[0].getAttribute("aria-label"),/^New name,/);
  assert.match(button(tile).getAttribute("aria-label"),/New name/);
  if (name === "focus") assert.equal(document.activeElement,button(tile));
  if (name === "url") assert.equal(tile.children[0].href,"https://new-site.example.test/");
  if (name === "move") assert.equal(tile,grid.children[8]);
  if (name === "multiple") assert.equal(label(grid.children[8]),"Another change");
  assert.equal(tile.draggable,name !== "recent");
  await open(tile);
  assert.equal(id("shortcutTitle").value,renamed);
  assert.deepEqual(network,[]);
}

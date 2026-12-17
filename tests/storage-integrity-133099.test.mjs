// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import {store, workspace, shortcut, meta, png} from "./harness/integrity-fixtures-133099.mjs";

for (const browserName of ["firefox","chrome"]) {
  const load = (name, query="") => import("../dist/" + browserName + "/core/" + name + ".js" + query);
  const c = await load("constants"), M = await load("model"), P = await load("profile");
  const K = c.LOCAL_STATE_KEY, I = c.LOCAL_ASSET_INDEX_KEY, B = c.LOCAL_PRE_SPACES_BACKUP_KEY;
  const register = (title, run) => test(browserName + " 1.33.0.99 " + title, run);
  const old = png(1,16), newer = png(2,16);
  const rows = n => Array.from({length:n}, (_,i) => shortcut(i));
  const move = {shortcutId:"id-0",fromSpaceId:"personal",toSpaceId:"work"};
  const asset = value => c.LOCAL_ASSET_PREFIX + M.assetIdForDataUrl(value);
  let run = 0;
  async function setup(list=rows(2), options={}) {
    const local = store({[c.LOCAL_META_KEY]:meta(c),[c.LOCAL_ACTIVE_SPACE_KEY]:"personal"});
    const A = await load("storage","?a="+ ++run), D = await load("storage","?b="+run);
    if (list) await A.writeLocalState(M.normalizeState({...workspace(list),...options}));
    const read = async mod => {
      const loaded = await mod.ensureLocalStorage();
      loaded.save = (extra={}) => mod.writeLocalStateWithBaseline(loaded.state, {
        baseState:loaded.compactBaseline,baseStateIsCompact:true,recordSyncMutation:true,...extra
      });
      return loaded;
    };
    return { local, A, D, a:list && await read(A), b:list && await read(D),
      saved:() => local.data[K].spaces.personal.shortcuts,
      reopen:async () => (await (await load("storage","?fresh="+ ++run)).ensureLocalStorage()).state };
  }
  function rename(s, i, t=300) { s.shortcuts[i].title="Edit "+i; s.shortcuts[i].modifiedAt=t; s.updatedAt=t; }
  function remove(s) { s.shortcuts.shift(); s.updatedAt=200; }
  async function conflict(local, b, reason="LOCAL_SHORTCUT_CONFLICT") {
    const before = structuredClone(local.data), cache = structuredClone(browser.storage.session.data);
    const count = local.calls.length;
    let callback = false;
    await assert.rejects(b.save({beforeWrite(){callback=true;}}),{code:"STORAGE_LOCAL_WRITE_FAILED",reason});
    assert.equal(callback,false);
    assert.deepEqual(local.data,before);
    assert.deepEqual(browser.storage.session.data,cache);
    assert.ok(local.calls.slice(count).every(x=>x.op==="get"));
  }
  const roundTrip = async s => (await P.parseProfilePackage(P.serializeProfilePackage(await P.createProfilePackage(s)))).state;
  register("R1 last slot remains restorable and rejects a stale second insert before side effects",async () => {
    const {a,b,local,reopen} = await setup(rows(95));
    a.state.shortcuts.push(shortcut(95)); a.state.updatedAt=200; await a.save();
    b.state.shortcuts.push({...shortcut(96,old),position:95}); b.state.updatedAt=300;
    await conflict(local,b,"LOCAL_GRID_CAPACITY");
    assert.equal(local.data[asset(old)],undefined);
    assert.equal((await roundTrip(await reopen())).shortcuts.length,96);
  });
  register("R1 with room available both additions survive",async () => {
    const {a,b,reopen} = await setup(rows(94));
    a.state.shortcuts.push(shortcut(94)); b.state.shortcuts.push({...shortcut(95),position:94});
    await a.save(); await b.save();
    const list = (await roundTrip(await reopen())).shortcuts;
    assert.equal(new Set(list.map(x=>x.position)).size,96);
    assert.equal(new Set(list.map(x=>x.id)).size,96);
  });
  register("R1 pre-existing overflow can be grouped and backed up without losing IDs",async () => {
    const {a,reopen} = await setup(rows(97));
    await assert.rejects(P.createProfilePackage(a.state),{code:"PROFILE_DAMAGED"});
    const ids = a.state.shortcuts.map(x=>x.id);
    const items = a.state.shortcuts.splice(0,2);
    a.state.shortcuts.push({type:"folder",id:"pair",title:"Pair",items,position:0});
    await a.save();
    const list = (await roundTrip(await reopen())).shortcuts;
    assert.equal(list.length,96);
    assert.deepEqual(list.flatMap(x=>x.items || [x]).map(x=>x.id).sort(),ids.sort());
  });
  register("R1 export also checks inactive Work",async () => {
    const {a} = await setup();
    a.state.spaces.work.shortcuts=rows(97).map(x=>({...x,id:"work-"+x.id}));
    await assert.rejects(P.createProfilePackage(a.state),{code:"PROFILE_DAMAGED"});
  });
  register("R2 stale rename cannot restore a deletion",async () => {
    const {a,b,local} = await setup();
    remove(a.state); await a.save(); rename(b.state,0); await conflict(local,b);
  });
  register("R2 stale rename cannot duplicate a move",async () => {
    const {a,b,local} = await setup();
    a.state=M.moveShortcutBetweenSpacesNormalized(a.state,move); await a.save();
    rename(b.state,0,a.state.updatedAt+10); await conflict(local,b);
    assert.equal(local.data[K].spaces.work.shortcuts[0].id,"id-0");
  });
  register("R2 stale move cannot reinsert a deleted shortcut in Work",async () => {
    const {a,b,local} = await setup();
    remove(a.state); await a.save();
    b.state=M.moveShortcutBetweenSpacesNormalized(b.state,move);
    await conflict(local,b);
  });
  register("R2 a legitimate move and an unrelated peer edit both survive",async () => {
    const {a,b,reopen} = await setup();
    rename(a.state,1); await a.save(); b.state=M.moveShortcutBetweenSpacesNormalized(b.state,move);
    await b.save();
    const state=await reopen();
    assert.equal(state.spaces.work.shortcuts[0].id,"id-0");
    assert.equal(state.spaces.personal.shortcuts[0].title,"Edit 1");
  });
  register("R3 a stale move carries a new upload to Work and keeps the asset",async () => {
    const {a,b,local,reopen} = await setup([shortcut(0,old),shortcut(1)]);
    Object.assign(a.state.shortcuts[0],{image:newer,modifiedAt:200});
    a.state.updatedAt=200;
    await a.save();
    const before=b.state;
    b.state=M.moveShortcutBetweenSpacesNormalized(before,move);
    const intent=M.createCrossSpaceSyncIntentNormalized(before,b.state,{
      ...move,shortcutIds:["id-0"],deviceId:"test-device",timestamp:b.state.updatedAt
    });
    await b.save({crossSpaceSyncIntent:intent,recordSyncMutation:false});
    const s=await reopen();
    assert.equal(s.spaces.personal.shortcuts.some(x=>x.id==="id-0"),false);
    assert.equal(s.spaces.work.shortcuts[0].image,newer);
    assert.equal(local.data[asset(newer)],newer);
  });
  register("R3 conflicting manual replacements during a move leave the newer profile untouched",async () => {
    const {a,b,local} = await setup([shortcut(0,old)]);
    Object.assign(a.state.shortcuts[0],{image:newer,modifiedAt:200});
    await a.save();
    b.state.shortcuts[0].image=png(3,16);
    b.state=M.moveShortcutBetweenSpacesNormalized(b.state,move);
    await conflict(local,b);
    assert.equal(local.data[asset(newer)],newer);
  });
  register("R3 reading an older upload does not reverse a replacement during another edit",async () => {
    const {a,b,local,reopen} = await setup([shortcut(0,old),shortcut(1)]);
    assert.equal(b.compactBaseline.spaces.personal.shortcuts[0].image,"");
    a.state.shortcuts[0].image=newer; a.state.shortcuts[0].modifiedAt=200; await a.save();
    rename(b.state,1); await b.save();
    const s = await reopen();
    assert.equal(s.shortcuts[0].image,newer); assert.equal(local.data[asset(newer)],newer);
    assert.equal(s.shortcuts[1].title,"Edit 1");
  });
  register("R3 same-tile title edit keeps newer uploaded bytes",async () => {
    const {a,b,reopen} = await setup([shortcut(0,old)]);
    Object.assign(a.state.shortcuts[0],{image:newer,modifiedAt:200}); await a.save();
    rename(b.state,0); await b.save();
    const s=await reopen();
    assert.equal(s.shortcuts[0].image,newer); assert.equal(s.shortcuts[0].title,"Edit 0");
  });
  register("R3 a deliberate same-length replacement still applies during rebase",async () => {
    const {a,b,reopen} = await setup([shortcut(0,old),shortcut(1)]);
    assert.equal(old.length,newer.length);
    rename(a.state,1); await a.save(); b.state.shortcuts[0].image=newer; await b.save();
    const s=await reopen();
    assert.equal(s.shortcuts[0].image,newer); assert.equal(s.shortcuts[1].title,"Edit 1");
  });
  register("R3 stale automatic fallback yields to a manual upload",async () => {
    const {a,b,reopen} = await setup();
    Object.assign(a.state.shortcuts[0],shortcut(0,newer),{modifiedAt:200}); await a.save();
    Object.assign(b.state.shortcuts[0],shortcut(0,old),{imageSourceKind:"firefox"});
    await b.save({recordSyncMutation:false});
    const s=await reopen();
    assert.equal(s.shortcuts[0].image,newer); assert.equal(s.shortcuts[0].imageSourceKind,"upload");
  });
  register("R3 title edit keeps a newly chosen built-in icon",async () => {
    const {a,b,reopen} = await setup([shortcut(0,old)]);
    Object.assign(a.state.shortcuts[0],{builtinIcon:"home",modifiedAt:200}); await a.save();
    rename(b.state,0); await b.save();
    const s=await reopen();
    assert.equal(s.shortcuts[0].builtinIcon,"home"); assert.equal(s.shortcuts[0].image,"");
  });
  register("R3 hydration is not a wallpaper edit",async () => {
    const {a,b,reopen} = await setup(rows(2),{settings:{...workspace([]).settings,backgroundImage:old,backgroundSourceKind:"upload"}});
    assert.equal(b.state.settings.backgroundImage,old);
    Object.assign(a.state.settings,{backgroundImage:newer,backgroundLocalAssetId:""});
    await a.save(); rename(b.state,0); await b.save();
    assert.equal((await reopen()).settings.backgroundImage,newer);
  });
  register("R4 delayed schema migration sees a newer title and image",async () => {
    const {A,D,local} = await setup([shortcut(0,old)]);
    local.data[K].schemaVersion--;
    const early=await D.readLocalStorageRaw();
    const migrated=await A.ensureLocalStorage();
    rename(migrated.state,0); migrated.state.shortcuts[0].image=newer;
    await A.writeLocalState(migrated.state);
    const result=await D.materializeLocalStorage(early,{hydrateAssets:"active-no-background",folderChildLimit:4});
    assert.equal(result.state.shortcuts[0].title,"Edit 0");
    assert.equal(result.state.shortcuts[0].image,newer);
    assert.equal(local.data[asset(newer)],newer);
  });
  register("R4 first launch in a delayed second tab cannot erase a newly added tile",async () => {
    const {A,D,local} = await setup(null);
    const early=await D.readLocalStorageRaw();
    await A.writeLocalState(M.normalizeState(workspace(rows(1))));
    const result=await D.materializeLocalStorage(early);
    assert.equal(result.state.shortcuts[0].id,"id-0");
    assert.equal(local.data[K].spaces.personal.shortcuts[0].id,"id-0");
  });
  register("R4 a newer active Space survives index migration",async () => {
    const {D,local} = await setup();
    delete local.data[I];
    const early=await D.readLocalStorageRaw();
    local.data[c.LOCAL_ACTIVE_SPACE_KEY]="work";
    const result=await D.materializeLocalStorage(early);
    assert.equal(result.state.activeSpaceId,"work");
    assert.equal(local.data[K].activeSpaceId,"work");
  });
  register("R4 an index-only repair prevents a redundant older migration write",async () => {
    const {D,local} = await setup();
    const original=local.data[I]; delete local.data[I];
    const early=await D.readLocalStorageRaw();
    local.data[I]=original;
    local.calls=[];
    await D.materializeLocalStorage(early);
    assert.ok(local.calls.every(x=>x.op==="get"));
  });
  register("R4 pre-Spaces backup and migration share one write",async () => {
    const {D,local} = await setup(null);
    const legacy={schemaVersion:13,...workspace([shortcut(0,old)])};
    local.data[K]=structuredClone(legacy);
    await D.ensureLocalStorage();
    assert.deepEqual(local.data[B],legacy);
    assert.ok(local.calls.some(x=>x.op==="set" && [B,K,I,asset(old)].every(key=>x.keys.includes(key))));
  });
  register("R4 a rejected migration cannot leave a partial upgrade or a new backup key",async () => {
    const {D,local} = await setup(null);
    local.data[K]={schemaVersion:13,...workspace(rows(2))};
    const before=structuredClone(local.data);
    local.set=async () => { throw new Error("Injected storage failure"); };
    await assert.rejects(D.ensureLocalStorage());
    assert.deepEqual(local.data,before);
  });
}

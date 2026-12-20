// Run a complete packaged New Tab controller with isolated browser APIs.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { png, shortcut, workspace, meta } from "./integrity-fixtures-133099.mjs";

export async function exercise(name, {root, browserName, constants:c, FakeElement, byId, local, listeners}) {
  const entry = rel => pathToFileURL(resolve(root,"dist",browserName,rel)).href;
  const id = key => byId.get(key);
  const event = (type,target,extra={}) => ({type,target,preventDefault(){this.defaultPrevented=true;},
    stopPropagation(){this.stopped=true;},...extra});
  const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
  const wait = async fn => {
    for(let i=0;i<350;i++) { if(fn()) return; await tick(10); }
    assert.fail(name+" timed out waiting for "+fn);
  };
  const doc = {};
  document.addEventListener = (key,fn) => (doc[key] ??= []).push(fn);
  document.hidden = name === "hidden";
  const visibility = hidden => {
    document.hidden = hidden;
    for(const fn of doc.visibilitychange) fn();
  };
  const emit = (key,oldValue) => {
    for (const fn of listeners.storageChanged) fn({[key]:{oldValue,newValue:structuredClone(local.data[key])}},"local");
  };
  const frame = globalThis.requestAnimationFrame;
  FakeElement.prototype.reset = FakeElement.prototype.select = function () {};
  FakeElement.prototype.matches = function(selector) {
    return selector[0] === "." && selector.slice(1).split(".").every(x=>this.className.split(/\s+/).includes(x));
  };
  FakeElement.prototype.closest = function(selector) {
    if(selector === "[data-shortcut-color]" && this.dataset.shortcutColor !== undefined) return this;
    return this.matches(selector) ? this : this.parentElement?.closest?.(selector);
  };
  FakeElement.prototype.querySelector = function(selector) {
    return this.children.find(x=>x.matches?.(selector.replace(/^:scope > /,""))) || null;
  };
  FakeElement.prototype.insertBefore = function(node,reference) {
    node.remove();
    this.children.splice(this.children.indexOf(reference),0,node);
    node.parentElement = this;
  };
  Object.defineProperty(FakeElement.prototype,"src",{
    set(value){this.setAttribute("src",value);},get(){return this.getAttribute("src") || "";}
  });
  const list=id("frequentSitesList"), grid=id("shortcutGrid"), dialog=id("customBrandingDialog");
  const mark=id("brandMark"), preview=id("customBrandingLogoImage");
  let row;
  id("customBrandingLogoPreview").parentElement = {after(node){ row=node; }};
  for(const d of [dialog,id("shortcutDialog")]) {
    d.close = () => { d.open=false; d.dispatchEvent(event("close",d)); };
  }
  let reads=0, permitted=true, fail=false, held, frames=0, brandWrites=0, moves=0, rebuilds=0, orderReads=0;
  let candidates = ["one","two","three","four","five","six"];
  const sites = () => candidates.map(title=>({title,url:"https://"+title+".test/"}));
  const getSites = async (...args) => {
    reads++;
    assert.equal(args.length,browserName === "firefox" ? 1 : 0);
    if(fail) throw Error("unavailable");
    if(held) return held;
    return [{title:"invalid",url:"file:///invalid"}, ...sites(),...sites()];
  };
  browser.topSites.get=getSites;
  browser.permissions.contains=async data => !data.permissions?.includes("topSites") || permitted;
  const B=c.LOCAL_CUSTOM_BRANDING_KEY, K=c.LOCAL_FREQUENT_ORDER_KEY, S=c.LOCAL_STATE_KEY;
  const set=local.set.bind(local),get=local.get.bind(local),replace=list.replaceChildren.bind(list);
  list.replaceChildren=(...args)=>{rebuilds++;return replace(...args);};
  local.set=async updates=>{if(B in updates)brandWrites++;if(K in updates)moves++;return set(updates);};
  local.get=async keys=>{if(keys===K)orderReads++;return get(keys);};
  const image = png(13,64);
  const baseline = {schemaVersion:1,enabled:true,text:"Mosaic",logo:image};
  local.data[B]=structuredClone(baseline);
  const brand = name.startsWith("logo"), edits = name.startsWith("edit");
  if(name==="recent")localStorage.setItem(c.SHORTCUT_ORDER_PREF_KEY,"recent");
  const state = (await import(entry("core/model.js"))).normalizeState({activeSpaceId:"personal",spaces:{
    personal:workspace(Array.from({length:edits ? 96 : 2},(_,i)=>shortcut(i,brand || (edits && i===7) ? image : "")))
  }});
  for(const space of Object.values(state.spaces)) Object.assign(space.settings,{
    lightBackgroundDim:0,darkBackgroundDim:0,frequentlyVisitedEnabled:!brand && !edits, frequentlyVisitedCount:5,autoSiteIcons:false,webAccessPrompted:true
  });
  local.data[c.LOCAL_META_KEY]=meta(c);
  const peer = await import(entry("core/storage.js")+"?peer");
  await peer.writeLocalState(state);
  const network=[];
  globalThis.fetch=async url=>{network.push(String(url));throw Error("offline");};
  const original=structuredClone(local.data[S]);
  const result = () => {
    assert.deepEqual(network,[]);
    return {pass:true,name,browserName,reads,orderReads,rebuilds,brandWrites,moves,frames};
  };
  if(name==="upload-race"){
    const {createBrandingEditor}=await import(entry("newtab/branding-editor.js"));
    let finish;
    const editor=createBrandingEditor({dialog,saveButton:id("customBrandingSave"),
      optimizeImageFile:()=>new Promise(resolve=>{finish=resolve;}),t:key=>key,showToast:assert.fail,
      closeDialog:d=>d.close(),paintBrandIdentity(){},restore(){}});
    const file=id("customBrandingLogoFile");
    const start=()=>{
      file.files=[{type:"image/png"}];
      file.dispatchEvent(event("change",file));
      assert.ok(id("customBrandingSave").disabled);
    };
    dialog.showModal();
    editor.open(baseline);
    start();
    dialog.close();
    dialog.showModal();
    editor.open({...baseline,logoScale:130});
    finish(png(43));
    await tick(15);
    assert.equal(preview.src,baseline.logo);
    assert.equal(row.children[1].value,"130");
    start();
    id("customBrandingRemoveLogo").click();
    finish(png(44));
    await tick(15);
    assert.equal(preview.src,"");
    assert.equal(row.hidden,true);
    start();
    const fresh=png(45);
    finish(fresh);
    await wait(()=>preview.src===fresh);
    assert.equal(row.children[1].value,"100");
    assert.equal(brandWrites,0);
    dialog.close();
    assert.equal(preview.src,"");
    return result();
  }
  await import(entry("newtab/newtab.js"));
  await wait(()=>globalThis.__mosaicsyncStartupTiming.phases.startupMaintenanceScheduled);
  await wait(()=>grid.children.length===96 && grid.children[0].dataset.interactive==="true");
  if(brand) {
    assert.equal(row,undefined);
    mark.naturalWidth=240;
    mark.naturalHeight=120;
    mark.onload?.();
    id("settingsButton").click();
    await wait(()=>!id("settingsDialog").hidden);
    const open=async()=>{id("customBrandingButton").click();await wait(()=>dialog.open); await tick(15);};
    await open();
    const [label,slider,output,reset] = row.children;
    assert.equal(label.htmlFor,slider.id);
    assert.deepEqual([slider.min,slider.max,slider.value,slider.step],["50","150","100","1"]);
    assert.equal(mark.style.width,"104px");
    const adjust=n=>{slider.value=String(n);slider.dispatchEvent(event("input",slider));};
    globalThis.requestAnimationFrame=fn=>{frames++;return frame(fn);};
    for(let i=50;i<=150;i++)adjust(i);
    assert.equal(frames,1);
    await wait(()=>mark.style.width==="156px");
    assert.equal(output.textContent,"150%");
    assert.equal(slider.getAttribute("aria-valuetext"),"150%");
    assert.equal(preview.style.transform,"scale(1.5)");
    assert.equal(mark.src,image);
    assert.deepEqual(local.data[B],baseline);
    assert.equal(brandWrites,0);
    if(name==="logo-cancel") {
      reset.click();
      await wait(()=>mark.style.width==="104px");
      adjust(50);
      await wait(()=>mark.style.width==="52px");
      adjust(145);
      dialog.close();
      await tick(20);
      assert.equal(mark.style.width,"104px");
      assert.equal(preview.src,"");
      assert.deepEqual(local.data[B],baseline);
      await open();
      assert.equal(slider.value,"100");
      id("customBrandingRemoveLogo").click();
      assert.equal(row.hidden,true);
      assert.equal(preview.src,"");
      dialog.close();
      assert.equal(mark.src,image);
      assert.equal(brandWrites,0);
    } else if(name==="logo-stale") {
      local.data[B]={...baseline,text:"Peer",logoScale:78};
      emit(B,baseline);
      await wait(()=>id("brandName").textContent==="Peer");
      adjust(112);
      id("customBrandingSave").click();
      await wait(()=>!id("customBrandingSave").disabled);
      assert.equal(brandWrites,0);
      assert.equal(dialog.open,true);
      dialog.close();
      assert.equal(mark.style.width,"81.12px");
      assert.equal(id("brandName").textContent,"Peer");
    } else {
      adjust(123);
      id("customBrandingSave").click();
      await wait(()=>!dialog.open);
      assert.equal(brandWrites,1);
      assert.deepEqual(local.data[B],{...baseline,logoScale:123});
      assert.equal(preview.src,"");
      await open();
      assert.equal(slider.value,"123");
      assert.equal(mark.style.width,"127.92px");
      reset.click();
      id("customBrandingSave").click();
      await wait(()=>!dialog.open);
      assert.deepEqual(local.data[B],baseline);
      assert.equal(brandWrites,2);
    }
    assert.equal(reads,0);
    assert.deepEqual(local.data[S],original);
    return result();
  }
  if(name.startsWith("edit-peer-")) {
    const tile=grid.children[7];
    tile.querySelector(".edit-chip").click();
    await wait(()=>id("shortcutDialog").open);
    const oldTitle=id("shortcutTitle").value;
    assert.equal(oldTitle,"Example 7");
    const {state:updated,compactBaseline}=await peer.ensureLocalStorage();
    Object.assign(updated.spaces.personal.shortcuts[7],{title:"Peer rename",modifiedAt:200});
    updated.updatedAt=200;
    await peer.writeLocalStateWithBaseline(updated,{baseState:compactBaseline,baseStateIsCompact:true});
    emit(S,original);
    await wait(()=>grid.children[7]!==tile);
    assert.equal(id("shortcutTitle").value,oldTitle);
    if(name==="edit-peer-clear") id("clearShortcutImage").click();
    else {
      id("chooseBuiltinShortcutIcon").click();
      const icon=id("shortcutBuiltinIconPicker").children.find(x=>x.dataset.builtinIcon==="star");
      icon.click();
    }
    const explicit=name==="edit-peer-explicit";
    if(explicit) id("shortcutTitle").value="My new title";
    for(const f of id("shortcutForm").listeners.get("submit"))await f(event("submit",id("shortcutForm")));
    assert.equal(id("shortcutDialog").open,false);
    const saved=(await peer.ensureLocalStorage()).state.spaces.personal.shortcuts[7];
    assert.equal(saved.title,explicit?"My new title":"Peer rename");
    assert.equal(saved.image,"");
    assert.equal(saved.builtinIcon,name==="edit-peer-clear"?"":"star");
    return result();
  }
  if(edits) {
    const before=[...grid.children], old=before[7];
    if(name==="edit-artwork"){
      const {state:updated,compactBaseline}=await peer.ensureLocalStorage();
      Object.assign(updated.spaces.personal.shortcuts[7],shortcut(7,png(42,64)),{modifiedAt:200});
      updated.updatedAt=200;
      await peer.writeLocalStateWithBaseline(updated,{baseState:compactBaseline,baseStateIsCompact:true});
      emit(S,original);
    } else {
      old.querySelector(".edit-chip").click();
      await wait(()=>id("shortcutDialog").open);
      const picker=id("shortcutColorPicker"), button=new FakeElement("button");
      button.dataset.shortcutColor="teal";
      picker.append(button);
      picker.dispatchEvent(event("click",button));
      id("shortcutAutomaticName").checked=false;
      for(const f of id("shortcutForm").listeners.get("submit"))await f(event("submit",id("shortcutForm")));
      assert.equal(id("shortcutDialog").open,false);
      assert.equal(id("imagePreview").children.length,0);
    }
    await wait(()=>grid.children[7]!==old);
    assert.equal(before.filter((x,i)=>grid.children[i]===x).length,95);
    const saved=(await peer.ensureLocalStorage()).state.spaces.personal.shortcuts[7];
    const flatten=node=>[node,...node.children.flatMap(flatten)];
    if(name==="edit-color") {
      assert.equal(saved.colorTag,"teal");
      assert.ok(flatten(grid.children[7]).some(x=>x.dataset.colorTag==="teal"));
      assert.equal(saved.image,image);
    } else {
      assert.equal(saved.image,png(42,64));
      assert.ok(flatten(grid.children[7]).some(x=>x.src===saved.image));
    }
    return result();
  }
  if(name==="hidden") {
    await tick(180);
    assert.equal(reads,0);
    assert.equal(orderReads,0);
    visibility(false);
  }
  const cards=()=>list.children.filter(x=>x.href);
  const order=()=>cards().map(x=>new URL(x.href).hostname.split(".")[0]).join(",");
  const initial="one,two,three,four,five",reordered="two,three,four,one,five";
  await wait(()=>order()===initial && cards()[0].draggable);
  assert.equal(orderReads,1);
  assert.equal(local.data[K],undefined);
  // Match browser DOMTokenList semantics for cards assigned via .className.
  for (const card of cards()) card.classList.setFromText(card.className);
  const originalCards=cards(),initialRebuilds=rebuilds;
  const drag=(type,target,transfer={setData(){}})=>{
    const ev=event(type,target,{dataTransfer:transfer});
    list.dispatchEvent(ev);
    return ev;
  };
  const key=(card,key)=>list.dispatchEvent(event("keydown",card,{altKey:true,key}));
  if(name==="hidden"){
    let release;
    held=new Promise(resolve=>{release=resolve;});
    visibility(true);visibility(false);
    await wait(()=>reads===2);
    visibility(true);
    release([{url:"https://stale.test/",title:"stale"}]);
    await tick(50);
    assert.equal(order(),initial);
    assert.equal(reads,2);
    held=null;
    visibility(false);
    await wait(()=>reads===3);
    await tick(30);
    assert.deepEqual(cards(),originalCards);
    assert.equal(rebuilds,initialRebuilds);
    assert.equal(orderReads,1);
    return result();
  }
  const first=originalCards[0];
  const transfer=drag("dragstart",first).dataTransfer;
  assert.equal(transfer.effectAllowed,name==="recent"?"move":"copyMove");
  if(name==="copy" || name==="recent") {
    const empty=grid.children[5];
    const e=event("dragover",empty,{dataTransfer:transfer});
    empty.dispatchEvent(e);
    assert.equal(transfer.dropEffect,name==="copy"?"copy":"none");
    for(const f of empty.listeners.get("drop"))await f(event("drop",empty,{dataTransfer:transfer}));
    drag("dragend",first);
    if(name==="copy"){
      const added=local.data[S].spaces.personal.shortcuts.find(x=>x.position===5);
      assert.equal(added.url,"https://one.test/");
      await wait(()=>order()==="two,three,four,five,six");
      assert.equal(moves,0);
      return result();
    }
    assert.deepEqual(local.data[S],original);
    drag("dragstart",first);
  }
  globalThis.requestAnimationFrame=fn=>{frames++;return frame(fn);};
  for(let i=0;i<60;i++)drag("dragover",originalCards[1+(i%4)]);
  assert.equal(frames,1);
  await wait(()=>originalCards[4].classList.contains("order-target"));
  drag("drop",originalCards[3]);
  drag("dragend",first);
  assert.equal(order(),reordered);
  await wait(()=>local.data[K]?.ids.length===5);
  await tick(40);
  assert.equal(order(),reordered);
  assert.equal(rebuilds,initialRebuilds);
  assert.equal(reads,1);
  const preference=structuredClone(local.data[K]);
  assert.deepEqual(Object.keys(preference).sort(),["ids","salt"]);
  assert.doesNotMatch(JSON.stringify(preference),/one|two|\.test|http/);
  assert.deepEqual(browser.storage.sync.data,{});
  assert.deepEqual(local.data[S],original);
  if (name==="write-error") {
    const write=local.set;
    local.set=async updates=>{
      if(K in updates) throw Error("local full");
      return write(updates);
    };
    key(first,"ArrowLeft");
    assert.equal(order(),"two,three,one,four,five");
    await wait(()=>order()===reordered);
    assert.deepEqual(local.data[K],preference);
    assert.equal(rebuilds,initialRebuilds);
  } else if (name==="burst") {
    first.focus();
    key(first,"ArrowLeft");
    key(first,"ArrowLeft");
    key(first,"ArrowLeft");
    await wait(()=>moves===4);
    await tick(60);
    assert.equal(order(),initial);
    assert.equal(document.activeElement,first);
    const {arrange}=await import(entry("newtab/frequent-order.js"));
    const restored=await arrange(sites().slice(0,5).reverse(),local.data[K],()=>true);
    assert.deepEqual(restored.map(x=>x.title),candidates.slice(0,5));
    assert.equal(rebuilds,initialRebuilds);
  } else if(name==="eligible") {
    candidates=["five","three","six","one","four","two"];
    visibility(true);visibility(false);
    await wait(()=>order()==="three,four,one,five,six");
    assert.equal(local.data[K].ids.length,4);
    candidates=["one","four","three","six","five"];
    visibility(true);visibility(false);
    await wait(()=>reads===3);
    await tick(35);
    assert.equal(order(),"three,four,one,five,six");
    id("frequentOptions").children.at(-1).click();
    await wait(()=>order()==="one,four,three,six,five");
    assert.equal(local.data[K],undefined);
  } else if(name==="permission") {
    permitted=false;
    for(const fn of listeners.permissionsRemoved)fn({permissions:["topSites"]});
    await wait(()=>cards().length===0 && !id("frequentlyVisitedPermissionButton").hidden);
    assert.equal(reads,1);
    assert.equal(id("frequentlyVisitedPermissionButton").hidden,false);
  } else if(name==="failure"){
    fail=true;
    visibility(true);visibility(false);
    await wait(()=>reads===2);
    await tick(35);
    assert.deepEqual(local.data[K],preference);
    assert.equal(order(),reordered);
    fail=false;
    visibility(true);visibility(false);
    await wait(()=>reads===3);
    await tick(35);
    assert.equal(order(),reordered);
  } else if(name==="peer"){
    delete local.data[K];
    emit(K,preference);
    await wait(()=>order()===initial);
    local.data[K]=preference;
    emit(K,undefined);
    await wait(()=>order()===reordered);
    assert.equal(rebuilds,initialRebuilds);
  } else {
    first.focus();
    key(first,"ArrowLeft");
    assert.equal(order(),"two,three,one,four,five");
    assert.equal(document.activeElement,first);
    await wait(()=>moves===2);
    await tick(40);
    drag("dragstart",first);
    drag("dragover",cards()[0]);
    drag("dragend",first);
    assert.equal(order(),"two,three,one,four,five");
    assert.equal(reads,1);
    assert.equal(rebuilds,initialRebuilds);
    id("frequentOptions").children.at(-1).click();
    await wait(()=>order()===initial);
    assert.equal(local.data[K],undefined);
    assert.equal(cards()[0],first);
  }
  return result();
}

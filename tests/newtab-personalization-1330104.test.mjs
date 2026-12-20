// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { png, store } from "./harness/integrity-fixtures-133099.mjs";
const root = resolve(import.meta.dirname,"..");
for (const browser of ["firefox","chrome"]) {
  const base="../dist/"+browser+"/";
  const c=await import(base+"core/constants.js");
  const {createProfilePackage,serializeProfilePackage,parseProfilePackage}=await import(base+"core/profile.js");
  const {normalizeCustomBranding,writeCustomBranding}=await import(base+"core/custom-branding.js");
  const {arrange}=await import(base+"newtab/frequent-order.js");
  const prefix=browser+" .104 ";
  const logo=png(5,128);
  const baseRecord={schemaVersion:1,enabled:true,text:"XIP",logo};
  for (const name of ["drag","hidden","copy","recent","eligible","permission","failure","peer",
    "logo-save","logo-stale","logo-cancel","edit-color","edit-artwork","upload-race","write-error","burst"]) {
    test(prefix+"packaged New Tab "+name,()=>{
      const output=execFileSync(process.execPath,[resolve(root,"tests/harness/newtab-runtime-smoke.mjs"),
        root,browser,"--personalize-1330104",name],{encoding:"utf8",timeout:17000});
      const result=JSON.parse(output.trim().split("\n").at(-1));
      assert.ok(result.pass && result.name===name && result.browserName===browser);
    });
  }
  for(const size of [50,51,99,100,101,149,150]) {
    test(prefix+"profile backup round trip preserves image bytes at "+size+"%",async()=>{
      const local=store({[c.LOCAL_FREQUENT_ORDER_KEY]:{salt:"e".repeat(32),ids:["a".repeat(64)]}});
      const saved=await writeCustomBranding({...baseRecord,logoScale:size});
      const expected=size===100?baseRecord:{...baseRecord,logoScale:size};
      assert.deepEqual(local.data[c.LOCAL_CUSTOM_BRANDING_KEY],expected);
      const text=serializeProfilePackage(await createProfilePackage(c.DEFAULT_STATE,{},saved));
      assert.ok(!text.includes(c.LOCAL_FREQUENT_ORDER_KEY) && !text.includes("e".repeat(32)));
      assert.deepEqual((await parseProfilePackage(text)).branding,expected);
    });
  }
  test(prefix+"scale bounds, invalid values and older logos",()=>{
    for(const scale of [-1,0,49,100.1,151,"120",true,{},[],NaN,Infinity]){
      const raw={...baseRecord,logoScale:scale};
      assert.throws(()=>normalizeCustomBranding(raw,{strict:true}));
      assert.deepEqual(normalizeCustomBranding(raw),baseRecord);
    }
    assert.deepEqual(normalizeCustomBranding({...baseRecord,logo:"",logoScale:75}),{...baseRecord,logo:""});
    assert.deepEqual(normalizeCustomBranding(baseRecord,{strict:true}),baseRecord);
  });
  const sites=["one","two","three","four","five","six","seven","eight","nine","ten"]
    .map(name=>({title:name,url:"https://"+name+".test/page"}));
  const salt="1".repeat(32),key=c.LOCAL_FREQUENT_ORDER_KEY;
  const ids=await Promise.all(sites.map(async site=>Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(salt+"/"+new URL(site.url).hostname))).toString("hex")));
  for(const count of [3,5,8,10]){
    test(prefix+"reopen in a different native order with count "+count,async()=>{
      const input=sites.slice(0,count);
      const pref={salt,ids:ids.slice(0,count).reverse()};
      const local=store({[key]:pref});
      const result=await arrange(input,structuredClone(pref),()=>true);
      assert.deepEqual(result,[...input].reverse());
      assert.equal(local.calls.length,0);
      assert.deepEqual(await arrange(input,null,()=>true),input);
    });
  }
  test(prefix+"prune only missing hosts and never overwrite a later move or reset",async()=>{
    const pref={salt,ids:ids.slice(0,3).reverse()};
    const latest={salt,ids:ids.slice(0,2)};
    const local=store({[key]:latest});
    const subset=[sites[0],sites[2],sites[4]];
    assert.deepEqual(await arrange(subset,pref,()=>true),[sites[2],sites[0],sites[4]]);
    assert.deepEqual(local.data[key],latest);
    delete local.data[key];
    await arrange(subset,pref,()=>true);
    assert.ok(!(key in local.data));
    local.data[key]=pref;
    await arrange(subset,pref,()=>false);
    assert.deepEqual(local.data[key],pref);
    await arrange([],pref,()=>true);
    assert.ok(!(key in local.data));
  });
  test(prefix+"invalid stored order never supplies a site",async()=>{
    for(const pref of [{salt,ids:[...ids,ids[0]]},{salt,ids:[ids[0],ids[0]]},{salt,ids:["bogus"]},
      {salt:"",ids}, "bad", null, undefined]){
      assert.deepEqual(await arrange(sites,pref,()=>true),sites);
    }
  });
  test(prefix+"shortcut frame, open folder and folder mosaic dot geometry",()=>{
    const read=kind=>readFileSync(resolve(root,"dist",browser,"newtab/newtab-"+kind+".css"),"utf8");
    const critical=read("critical"),secondary=read("secondary");
    for(const [css,selector] of [[critical,".tile"],[secondary,".folder-item-tile"]]){
      const rule=css.split(selector+"[data-color-tag]::after{")[1].split("}")[0];
      assert.match(rule,/inset:5px;border:3px solid var\(--shortcut-tag-color\)/);
      assert.match(rule,/pointer-events:none/);
    }
    const dot=critical.split(".folder-mosaic-cell[data-color-tag]::after{")[1].split("}")[0];
    assert.match(dot,/right: 2px;\s*bottom: 2px;\s*width: 5px;\s*height: 5px;\s*border-radius: 50%/);
  });
}

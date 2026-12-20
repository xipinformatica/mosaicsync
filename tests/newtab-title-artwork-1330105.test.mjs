// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { png, store, workspace, shortcut, meta } from "./harness/integrity-fixtures-133099.mjs";

const root = resolve(import.meta.dirname,"..");
for (const browser of ["firefox","chrome"]) {
  const base="../dist/"+browser+"/core/";
  const c=await import(base+"constants.js"), M=await import(base+"model.js");
  const check=(name,fn)=>test(browser+" .105 "+name,fn);
  for(const name of ["edit-peer-icon","edit-peer-clear","edit-peer-explicit"]) {
    check("live editor after external rename "+name,()=>{
      const out=execFileSync(process.execPath,[resolve(root,"tests/harness/newtab-runtime-smoke.mjs"),
        root,browser,"--personalize-1330104",name],{encoding:"utf8",timeout:17000});
      assert.equal(JSON.parse(out.trim().split("\n").at(-1)).pass,true);
    });
  }
  let seq=0;
  const old=png(1,32), image=png(2,32);
  async function setup() {
    const local=store({[c.LOCAL_META_KEY]:meta(c),[c.LOCAL_ACTIVE_SPACE_KEY]:"personal"});
    const tab=()=>import(base+"storage.js?art-title-"+ ++seq);
    await (await tab()).writeLocalState(M.normalizeState(workspace([shortcut(0,old),shortcut(1)])));
    const open=async()=>{
      const t=await tab(), {state,compactBaseline}=await t.ensureLocalStorage();
      return async (changes,at)=>{
        Object.assign(state.shortcuts[0],changes,{modifiedAt:at});
        state.updatedAt=at;
        await t.writeLocalStateWithBaseline(state,{baseState:compactBaseline,baseStateIsCompact:true,recordSyncMutation:true});
      };
    };
    return {a:await open(),b:await open(),local,
      async saved(){return (await (await tab()).ensureLocalStorage()).state.shortcuts[0];}};
  }
  const arts={
    upload:{image,imageSyncKind:"device",imageSourceKind:"upload",imageAssetId:"",imageSyncData:"",imageSourceUrl:"",imageIsFallback:false,source:"manual"},
    builtin:{builtinIcon:"star",image:"",imageSourceKind:"builtin",imageSyncKind:"none",localImageAssetId:""},
    clear:{image:"",imageSourceKind:"none",imageSyncKind:"none",localImageAssetId:""},
    sync:{image,imageSyncData:image,imageSyncKind:"sync",imageSourceKind:"upload",imageAssetId:""}
  };
  for (const [kind,art] of Object.entries(arts)) for(const order of ["title","art"]) for(const stamp of [200,300,400]) {
    check(kind+" after "+order+" first, second clock "+stamp,async()=>{
      const {a,b,saved}=await setup();
      const title={title:"Independent title"};
      await a(order==="title"?title:art,300);
      await b(order==="title"?art:title,stamp);
      const result=await saved();
      assert.equal(result.title,title.title);
      assert.equal(result.image,art.image);
      assert.equal(result.builtinIcon,art.builtinIcon||"");
      if(kind==="sync")assert.equal(result.imageSyncData,image);
      assert.ok(result.modifiedAt>300);
      assert.equal(result.url,shortcut(0).url);
    });
  }
  check("keeps an explicit second title with an upload",async()=>{
    const {a,b,saved}=await setup();
    await a({title:"First rename"},200);
    await b({...arts.upload,title:"Final rename"},300);
    assert.equal((await saved()).title,"Final rename");
    assert.equal((await saved()).image,image);
  });
  check("does not copy the other URL's title onto a replacement",async()=>{
    const {a,b,saved}=await setup();
    await a({title:"Peer rename"},200);
    await b({...arts.upload,url:"https://different.example.test/"},300);
    assert.equal((await saved()).title,shortcut(0).title);
    assert.equal((await saved()).url,"https://different.example.test/");
  });
}

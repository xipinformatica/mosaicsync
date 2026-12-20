// @kind behavioral
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// Execute the actual event and admission functions with controlled journal and clock inputs.
for (const target of ["firefox", "chrome"]) {
  const dist = "../dist/" + target + "/";
  const model = await import(dist + "core/model.js");
  const { ledgerContainsOwnChanges } = await import(dist + "background/sync-ledger-repair.js");
  const { trimExpectationMap } = await import(dist + "background/runtime-utils.js");
  const source = readFileSync("dist/" + target + "/background/background-core.js", "utf8");
  function fn(name) {
    const start = source.search(new RegExp("^  (?:async )?function " + name + "\\(", "m"));
    const end = source.indexOf("\n  }", start);
    assert.ok(start >= 0 && end > start,name);
    return source.slice(start,end+4);
  }
  const code = ["coreEvidenceDescriptor", "pruneDeliveredCoreEvidence", "clearDeliveredCoreEvidence",
    "rememberDeliveredCoreEvidence", "sameEditRepositioned", "rememberOverwrittenCoreEvidence",
    "onlyObservedPositionsDiffer"].map(fn).join("\n");
  function setup() {
    const key = "personal.item.x";
    const previous = {id:"x", kind:"shortcut", title:"X", url:"https://x.test/", position:1, modifiedAt:200, deviceId:"A"};
    const remote = {...previous, position:2};
    const local = {...previous, deviceId:"B"};
    const settings = model.makeSettingsRecordNormalized(model.normalizeState({}),"A");
    const snapshot = {records:new Map([["x",remote]]),settings,
      dataset:{liveRecordCount:1,recordFingerprint:"different",commitId:"batch"}};
    const own = new Map([["x",local]]), deletions = new Map();
    const env = vm.createContext({
      ...model, ledgerContainsOwnChanges, trimExpectationMap, structuredClone, Map,
      deliveredCoreEvidence:new Map(), deliveredPositions:new Map(),
      MAX_EXPECTATIONS:3, DELIVERED_CORE_EVIDENCE_TTL_MS:1000, Date:{now:()=>100},
      PERSONAL_SPACE_ID:"personal",WORK_SPACE_ID:"work",
      syncNamespace:space=>({itemPrefix:space+".item.",settingsKey:space+".settings"}),
      itemKey:(id,space)=>space+".item."+id,
      liveRecordCount:records=>[...records.values()].filter(r=>r.kind!=="deleted").length,
      readPendingLocalSyncMutation:async()=>null
    });
    vm.runInContext(code,env);
    return { env,key,local,remote,own,snapshot,deletions,previous,
      record:(a=previous,b=remote)=>env.rememberOverwrittenCoreEvidence(key,a,b),
      approve:(space="personal")=>env.onlyObservedPositionsDiffer(space,snapshot,own,settings,deletions) };
  }
  const check=(name,cb)=>test(target+" .103 position proof "+name,async()=>cb(setup()));
  check("requires an actual delivery and leaves the inputs untouched",async h=>{
    const before=structuredClone([h.own,h.snapshot]);
    assert.equal(await h.approve(),false);
    h.record();
    assert.equal(await h.approve(),true);
    h.record(h.remote,{...h.remote});
    assert.equal(await h.approve(),true);
    assert.deepEqual([h.own,h.snapshot],before);
    assert.equal(await h.approve("work"),false);
  });
  for (const [label,change] of Object.entries({
    "newer local edit":{modifiedAt:201}, "renamed":{title:"Local"}, "URL changed":{url:"https://other.test/"},
    "artwork changed":{builtinIcon:"star"}, "moved across Spaces":{spaceMoveAt:155},
    "different source slot":{position:3}, "new folder parent":{parentId:"folder"}
  })) check("rejects "+label, async h=>{
    h.record();
    Object.assign(h.local,change);
    assert.equal(await h.approve(),false);
  });
  check("accepts a delivered automatic shift on its author with an unrelated tombstone",async h=>{
    h.local.deviceId=h.previous.deviceId;
    h.local.position=h.previous.position=9;
    h.remote.position=10;
    const removed=model.makeTombstone("gone","B",3105);
    h.snapshot.records.set("gone",removed);
    h.deletions.set("gone",removed);
    assert.equal(await h.approve(),false);
    h.record();
    assert.equal(await h.approve(),true);
    assert.equal(h.local.position,9);
    h.snapshot.records.delete("gone");
    assert.equal(await h.approve(),false);
  });
  check("same-author proof excludes later real moves, edits and pending writes",async h=>{
    h.local.deviceId=h.previous.deviceId;
    h.record();
    assert.equal(await h.approve(),true);
    for(const delta of [{modifiedAt:201},{position:3},{title:"New title"},{builtinIcon:"star"},{parentId:"p"}]){
      h.own.set("x",{...h.local,...delta});
      assert.equal(await h.approve(),false);
    }
    h.own.set("x",h.local);
    h.env.readPendingLocalSyncMutation=async()=>({pending:true});
    assert.equal(await h.approve(),false);
  });
  check("does not suppress an intentional same-clock move by a different author",async h=>{
    h.record({...h.previous,deviceId:"B"},h.remote);
    assert.equal(h.env.deliveredPositions.size,0);
    assert.equal(await h.approve(),false);
  });
  check("requires both sides of the same delivered edit",async h=>{
    for(const key of [{position:96},{position:-1},{deviceId:""},{modifiedAt:0},{modifiedAt:199},
      {kind:"folder"},{parentId:"p"},{title:"Another title"}]){
      h.record({...h.previous,...key},h.remote);
      assert.equal(h.env.deliveredPositions.size,0);
    }
    for (const change of [{kind:"folder"},{parentId:"p"},{deviceId:""},{modifiedAt:0}]) {
      h.record({...h.previous,...change},{...h.remote,...change});
      assert.equal(h.env.deliveredPositions.size,0);
    }
  });
  check("requires a complete set of local entries and a usable marker",async h=>{
    h.record();
    h.own.set("y",{...h.local,id:"y"});
    assert.equal(await h.approve(),false);
    h.own.delete("y");
    h.snapshot.dataset.liveRecordCount=2;
    assert.equal(await h.approve(),false);
    h.snapshot.dataset.liveRecordCount=1;
    h.snapshot.dataset.recordFingerprint="";
    assert.equal(await h.approve(),false);
  });
  check("retains deletion evidence and a pending mutation",async h=>{
    h.record();
    h.deletions.set("z",model.makeTombstone("z","B",210));
    assert.equal(await h.approve(),false);
    h.deletions.clear();
    h.env.readPendingLocalSyncMutation=async()=>({journalId:"pending"});
    assert.equal(await h.approve(),false);
    h.env.readPendingLocalSyncMutation=async()=>{throw Error("disk");};
    await assert.rejects(h.approve(),/disk/);
  });
  check("rejects a later replacement or missing item",async h=>{
    h.record();
    h.remote.position=5;
    assert.equal(await h.approve(),false);
    h.remote.position=2;
    h.record(h.remote,null);
    assert.equal(await h.approve(),false);
  });
  check("expires, clears on reset and stays bounded",async h=>{
    h.record();
    h.env.Date.now=()=>1100;
    assert.equal(await h.approve(),false);
    h.env.pruneDeliveredCoreEvidence();
    assert.equal(h.env.deliveredPositions.size,0);
    h.record();
    h.env.clearDeliveredCoreEvidence();
    assert.equal(await h.approve(),false);
    for(let i=0;i<6;i++) {
      const id="x"+i;
      h.env.rememberOverwrittenCoreEvidence("personal.item."+id,{...h.previous,id},{...h.remote,id});
    }
    assert.equal(h.env.deliveredPositions.size,3);
  });
}

// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

const previous = process.env.R64;
process.env.R64 = resolve(import.meta.dirname, "..");
const { bootN, ledger, settle, round } = await import("./s2d-64-multi.mjs");
if (previous === undefined) delete process.env.R64;
else process.env.R64 = previous;

async function replay(browser, space, count, { rejectEvidence = false } = {}) {
  const env = await bootN(browser, "lww", ["103", "103"]);
  const { relay, devs } = env;
  const [a,b] = devs;
  const prefix = space === "personal" ? "mosaicsync.sync." : "mosaicsync.sync.space.work.";
  const read = () => Promise.all(devs.map(d => d.command("snapshot")));
  const id = n => "home-" + n;
  const edit = async (device, n, other) => {
    const change = typeof other === "string" ? { title: other } : { swapWith: id(other) };
    const result = await device.command("grid-edit", { space, id: id(n), ...change });
    assert.equal(result.ok, true);
    relay.upload(device.view);
  };
  try {
    const { state } = await a.command("snapshot");
    const ws = state.spaces[space];
    ws.shortcuts = Array.from({length:count}, (_,i) => ({
      ...ws.shortcuts[0], id:id(i), title:id(i), url:"https://" + id(i) + ".test/", position:i
    }));
    assert.equal((await a.command("restore-profile",{ state })).published.ok, true);
    await settle(relay,devs,4);
    const list = s => s.state.spaces[space].shortcuts;
    const get = (s,n) => list(s).find(t=>t.id===id(n));
    const start = await read();
    for(const s of start) {
      assert.equal(s.meta.syncStatus,"ready");
      assert.equal(list(s).length,count);
      assert.equal(get(s,1).position,1);
    }
    await edit(a,count===4?3:4,0);
    await edit(b,2,0);
    await round(relay,a);
    if(count===4) await edit(a,3,"New title A");
    else await edit(a,11,3);
    await a.command("call",{message:{type:"mosaicsync:reconcile-if-needed",reason:"newtab-startup"}});
    relay.upload(a.view);
    if(count===4) await edit(b,2,"New title B");
    else {
      await edit(a,9,3);
      await edit(b,9,0);
    }
    const before = await read();
    assert.equal(get(before[0],1).position,2);
    assert.equal(get(before[1],1).position,1);
    const stamp = get(start[0],1).modifiedAt;
    for(const s of before) assert.equal(get(s,1).modifiedAt,stamp);
    if(rejectEvidence) {
      // A missed event cannot establish whether the two positions are the same edit.
      const key = prefix+"item.home-1";
      relay.d(b.view).view.set(key,structuredClone(relay.server.get(key)));
    }
    await settle(relay,devs,8);
    const views = await read();
    if(rejectEvidence) {
      assert.equal(views[1].meta.syncStatus,"waiting");
      assert.equal(get(views[1],1).position,1);
      assert.equal(ledger(relay,space).coherent,false);
      return;
    }
    assert.equal(ledger(relay,space).coherent,true);
    const ids = list(start[0]).map(x=>x.id).sort();
    for(const s of views) {
      assert.equal(s.meta.syncStatus,"ready");
      assert.equal(s.meta.lastSyncError,"");
      assert.equal(s.meta.lastSyncWarning,"");
      assert.ok(!s.pending);
      assert.deepEqual(list(s).map(x=>x.id).sort(),ids);
      assert.equal(new Set(list(s).map(x=>x.position)).size,count);
      assert.equal(get(s,1).modifiedAt,stamp);
      if(count===4) {
        assert.equal(get(s,3).title,"New title A");
        assert.equal(get(s,2).title,"New title B");
      }
    }
    const layout = s => list(s).map(x=>[x.id,x.position,x.title,x.url,x.modifiedAt]).sort();
    assert.deepEqual(layout(views[0]),layout(views[1]));
    await settle(relay,devs,3);
    for(const s of await read()) {
      assert.equal(s.meta.syncStatus,"ready");
      assert.deepEqual(layout(s),layout(views[0]));
    }
  } finally { env.close(); }
}

for(const browser of ["firefox","chrome"]) {
  for(const space of ["personal","work"]) {
    for(const n of [4,12]) {
      test(browser+" .103 "+space+" "+n+" tiles converge after overlapping swaps and staggered delivery",
        {timeout:30000},()=>replay(browser,space,n));
    }
    test(browser+" .103 "+space+" missing position event keeps strict repair checks",
      {timeout:30000},()=>replay(browser,space,4,{rejectEvidence:true}));
  }
}

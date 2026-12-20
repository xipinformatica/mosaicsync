// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

const previous = process.env.R64;
process.env.R64 = resolve(import.meta.dirname, "..");
const { bootN, ledger, settle, round } = await import("./s2d-64-multi.mjs");
if (previous === undefined) delete process.env.R64;
else process.env.R64 = previous;

for (const browser of ["firefox","chrome"]) {
  test(browser+" .105 two devices finish overlapping swaps with a deletion and independent Work change",
    {timeout:30000},async()=>{
    const env=await bootN(browser,"lww",["105","105"]);
    const {relay,devs}=env;
    const [a,b]=devs;
    const id=i=>"home-"+i;
    const edit=async(d,n,other)=>{
      const change=typeof other==="number"?{swapWith:id(other)}:other;
      const result=await d.command("grid-edit",{space:"personal",id:id(n),...change});
      assert.ok(result.ok);
      relay.upload(d.view);
    };
    try {
      const {state}=await a.command("snapshot");
      const ws=state.spaces.personal;
      ws.shortcuts=Array.from({length:12},(_,i)=>({...ws.shortcuts[0],id:id(i),title:id(i),
        url:"https://"+id(i)+".test/",position:i}));
      assert.ok((await a.command("restore-profile",{state})).published.ok);
      await settle(relay,devs,4);
      await a.command("add-work-shortcut",{id:"w1-1",url:"https://w1.t/",modifiedAt:3007});
      relay.upload(a.view);
      await round(relay,b);
      await edit(a,8,5);
      await edit(b,1,8);
      await round(relay,a);
      await edit(a,12,{add:"https://n11.t/"});
      await Promise.all([1,2,3].map(()=>a.command("call",{message:{type:"mosaicsync:reconcile-if-needed",reason:"newtab-startup"}})));
      relay.upload(a.view);
      await edit(a,1,{remove:true});
      await edit(b,2,11);
      await settle(relay,devs,5);
      const results=[];
      for(const d of devs){
        const s=await d.command("snapshot");
        assert.equal(s.meta.syncStatus,"ready");
        assert.equal(s.meta.lastSyncError,"");
        assert.ok(!s.pending);
        const items=s.state.spaces.personal.shortcuts;
        assert.equal(items.length,12);
        assert.equal(new Set(items.map(x=>x.position)).size,12);
        assert.deepEqual(items.map(x=>x.id).sort(),[...ws.shortcuts.map(x=>x.id).filter(k=>k!==id(1)),id(12)].sort());
        assert.ok(s.state.spaces.work.shortcuts.some(x=>x.id==="w1-1"));
        assert.equal(items.find(x=>x.id===id(2)).position,11);
        assert.equal(items.find(x=>x.id===id(11)).position,2);
        results.push(items.map(x=>[x.id,x.position,x.title,x.url,x.modifiedAt]).sort());
      }
      assert.equal(ledger(relay,"personal").coherent,true);
      assert.deepEqual(results[0],results[1]);
    } finally {env.close();}
  });
}

// @kind behavioral
import test from "node:test";
import assert from "node:assert/strict";
import { Area } from "./harness/integrity-fixtures-133099.mjs";

// A new map and session controller model a fresh worker. The session itself
// survives. No record payload, rendered bytes or workspace is persisted.
for (const target of ["firefox","chrome"]) {
  const {createPositionSession}=await import("../dist/"+target+"/background/sync-position-session.js");
  const owner={syncEnabled:true,deviceId:"this-device"};
  const key="p.x", peer="peer", ttl=600000;
  function fixture(){
    const area=new Area(), expiry=Date.now()+ttl-1000;
    const value={from:9,to:10,modifiedAt:200,deviceId:peer,expiresAt:expiry};
    const wake=(storage=area)=>{
      const map=new Map();
      const session=createPositionSession(storage,map,{max:3,ttl,prefixes:["p.","w."],readMeta:async()=>owner,
        equal:(a,b)=>JSON.stringify(a)===JSON.stringify(b)});
      const replace=(k,v)=>{
        const before=map.get(k);
        if(v)map.set(k,v);
        else map.delete(k);
        session.changed(k,before,{oldValue:before,newValue:v});
      };
      return {map,session,replace};
    };
    const persist=async()=>{
      const f=wake();
      f.replace(key,{...value,title:"Secret",url:"https://private.test",image:"data:image/png;base64,abc"});
      await f.session.flush();
      return Object.keys(area.data)[0];
    };
    return {wake,area,value,persist};
  }
  const check=(name,fn)=>test(target+" .105 session evidence "+name,()=>fn(fixture()));
  check("saves only exact slots and edit identity with original expiry",async({area,persist,wake,value})=>{
    const slot=await persist();
    assert.deepEqual(area.data[slot],{owner:owner.deviceId,rows:[[key,9,10,200,peer,value.expiresAt]]});
    const {map,session}=wake();
    await session.flush();
    assert.deepEqual(map.get(key),value);
    const calls=area.calls.length;
    await session.flush();
    assert.equal(area.calls.length,calls);
    assert.equal(area.calls.filter(x=>x.op==="set").length,1);
  });
  check("no item activity means no storage work",async({wake,area})=>{
    const {session}=wake();
    session.changed("unrelated",undefined,{});
    assert.equal(session.pending(),false);
    assert.equal(area.calls.length,0);
  });
  check("a changed item without a displacement causes no write",async({wake,area})=>{
    const f=wake();
    f.replace(key);
    await f.session.flush();
    assert.deepEqual(area.calls.map(x=>x.op),["get"]);
  });
  check("same-value notification on wake retains evidence",async({persist,wake,value})=>{
    await persist();
    const f=wake();
    f.session.changed(key,undefined,{oldValue:value,newValue:{...value}});
    await f.session.flush();
    assert.deepEqual(f.map.get(key),value);
  });
  check("a fresh delivery during restore wins",async({area,persist,wake,value})=>{
    await persist();
    const f=wake(), next={...value,from:10,to:11};
    const pending=f.session.flush();
    f.replace(key,next);
    await pending;
    assert.deepEqual(f.map.get(key),next);
    assert.equal(Object.values(area.data)[0].rows[0][2],11);
  });
  check("a removal during restore wins",async({area,persist,wake})=>{
    await persist();
    const f=wake(), pending=f.session.flush();
    f.replace(key);
    await pending;
    assert.equal(f.map.size,0);
    assert.deepEqual(area.data,{});
  });
  check("a later removal invalidates the session copy",async({area,persist,wake})=>{
    await persist();
    const f=wake();
    await f.session.flush();
    f.replace(key);
    await f.session.flush();
    assert.deepEqual(area.data,{});
  });
  check("reset removes both copies",async({area,persist,wake})=>{
    await persist();
    const f=wake();
    await f.session.flush();
    assert.equal(f.map.size,1);
    await f.session.reset();
    assert.equal(f.map.size,0);
    assert.deepEqual(area.data,{});
  });
  check("reset during cold restore cannot revive the entry",async({area,persist,wake})=>{
    await persist();
    const f=wake(), pending=f.session.flush();
    await f.session.reset();
    await pending;
    assert.equal(f.map.size,0);
    assert.deepEqual(area.data,{});
  });
  check("invalidation overflow discards old session data",async({area,persist,wake})=>{
    await persist();
    const f=wake();
    for(let i=0;i<5;i++)f.replace("w."+i);
    await f.session.flush();
    assert.equal(f.map.size,0);
    assert.deepEqual(area.data,{});
  });
  for (const [label,meta] of [["different device",{...owner,deviceId:"another"}],["Sync off",{...owner,syncEnabled:false}]]) {
    check("rejects "+label,async({area,persist,wake})=>{
      await persist();
      const f=wake();
      await f.session.flush(meta);
      assert.equal(f.map.size,0);
      assert.deepEqual(area.data,{});
    });
  }
  for(const [label,mutate] of Object.entries({
      expired:r=>r[5]=Date.now()-1, future:r=>r[5]=Date.now()+ttl*2, negative:r=>r[1]=-1, fraction:r=>r[1]=0.5,
      oversized:r=>r[2]=96, same:r=>r[2]=9, owner:r=>r[4]="", timestamp:r=>r[3]=0,
      extra:r=>r.push("payload"), namespace:r=>r[0]="settings", empty:r=>r[0]="w."
    }))check("ignores malformed entry "+label,async({area,persist,wake})=>{
      const slot=await persist();
      mutate(area.data[slot].rows[0]);
      const f=wake();
      await f.session.flush();
      assert.equal(f.map.size,0);
      assert.deepEqual(area.data,{});
    });
  check("rejects an oversized list",async({area,persist,wake})=>{
    const slot=await persist(), entry=area.data[slot];
    entry.rows=new Array(4).fill(entry.rows[0]);
    const f=wake();
    await f.session.flush();
    assert.equal(f.map.size,0);
  });
  for(const method of ["get","set","remove","missing"])check("optional storage "+method+" failure",async({area,wake,value})=>{
    area[method]=async()=>{throw Error("unavailable");};
    const f=wake(method==="missing"?null:area);
    f.replace(key,value);
    await f.session.flush();
    assert.deepEqual(f.map.get(key),value);
    await f.session.reset();
    assert.equal(f.map.size,0);
  });
}

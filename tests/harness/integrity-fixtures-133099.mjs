// Synthetic storage and PNGs for deterministic multi-tab cases.
import { crc32, deflateSync } from 'node:zlib';
export class Area {
  constructor(data = {}) { this.data = structuredClone(data); this.calls = []; }
  async get(keys = null) {
    this.calls.push({op:'get',keys});
    if (keys === null) return structuredClone(this.data);
    const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
    const output = Array.isArray(keys) || typeof keys === 'string' ? {} : {...keys};
    for (const key of list) if (Object.hasOwn(this.data,key)) output[key]=this.data[key];
    return structuredClone(output);
  }
  async set(values) {
    this.calls.push({op:'set',keys:Object.keys(values)});
    Object.assign(this.data, structuredClone(values));
  }
  async remove(keys) {
    this.calls.push({op:'remove',keys});
    for (const key of [keys].flat()) delete this.data[key];
  }
  async getKeys() { this.calls.push({op:'getKeys'}); return Object.keys(this.data); }
}
export function store(data = {}) {
  const local = new Area(data), session = new Area();
  globalThis.browser = { storage:{local, session} };
  globalThis.chrome = globalThis.browser;
  return local;
}
if (!globalThis.navigator?.locks?.request) {
  // Tests issue writes in a prescribed order, so this is a single-process FIFO fallback.
  let tail = Promise.resolve();
  globalThis.navigator ??= {};
  Object.defineProperty(globalThis.navigator,'locks',{value:{request(_name,fn) {
    const run = tail.then(fn); tail = run.catch(()=>{}); return run;
  }}});
}
export function shortcut(n, image='') {
  return {type:'shortcut', id:'id-'+n, title:'Example '+n, url:'https://site-'+n+'.example.test/',
    position:n, createdAt:10, modifiedAt:100, image, imageSourceKind:image?'upload':'none',
    imageSyncKind:image?'device':'none', imageStyle:'contain', source:'manual'};
}
export function workspace(shortcuts) {
  return {shortcuts,settings:{columns:12,rows:8,autoSiteIcons:false,webAccessPrompted:true,multipleSpacesEnabled:true},
    settingsModifiedAt:100,updatedAt:100};
}
export function meta(C) {
  return {...C.DEFAULT_META, deviceId:'test-device', deviceName:'Audit',onboardingCompleted:true,
    syncEnabled:false,syncInitialized:false};
}
// Deterministic RGB fixtures with standard PNG chunks, scanline filters, CRCs and zlib data.
export function png(seed, edge = 72) {
  function u32(i){const b=Buffer.alloc(4);b.writeUInt32BE(i);return b;}
  function chunk(name,bytes) {
    const body=Buffer.concat([Buffer.from(name),bytes]);
    return Buffer.concat([u32(bytes.length),body,u32(crc32(body))]);
  }
  let x=seed+1;
  const stride=1+3*edge, raw=Buffer.alloc(edge*stride);
  for (let i=0;i<raw.length;i++) if (i%stride) {
    x=(Math.imul(x,1664525)+1013904223)>>>0; raw[i]=x>>>24;
  }
  const header=Buffer.concat([u32(edge),u32(edge),Buffer.from([8,2,0,0,0])]);
  const b=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(raw)),chunk('IEND',Buffer.alloc(0))]);
  return 'data:image/png;base64,'+b.toString('base64');
}

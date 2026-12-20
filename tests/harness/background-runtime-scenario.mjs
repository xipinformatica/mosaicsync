import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const [browserName, scenario] = process.argv.slice(2);
if (!['firefox','chrome'].includes(browserName) || !scenario) throw new Error('usage: browser scenario');
const root = resolve(import.meta.dirname, '../..');

let fakeNow = 1_787_920_000_000;
if (/^sync-loss-1301(?:3|4|9)-/.test(scenario)) Date.now = () => fakeNow;

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function makeEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { listeners.push(fn); },
    removeListener(fn) { const i=listeners.indexOf(fn); if(i>=0) listeners.splice(i,1); },
    hasListener(fn) { return listeners.includes(fn); }
  };
}

function makeStorageArea(initial = {}) {
  const data = new Map(Object.entries(clone(initial)));
  const stats = { getCalls: 0, getAllCalls: 0, getBytesInUseCalls: 0, setCalls: 0, removeCalls: 0, clearCalls: 0 };
  return {
    data, stats,
    failNextGetAll: false,
    failNextGetKeys: new Set(),
    failNextRemoveKeys: new Set(),
    async get(keys = null) {
      stats.getCalls += 1;
      if (keys === null || keys === undefined) {
        stats.getAllCalls += 1;
        if (this.failNextGetAll) {
          this.failNextGetAll = false;
          throw new Error('simulated storage.get(null) failure');
        }
        return Object.fromEntries([...data].map(([k,v]) => [k, clone(v)]));
      }
      if (typeof keys === 'string' && this.failNextGetKeys.has(keys)) {
        this.failNextGetKeys.delete(keys);
        throw new Error(`simulated storage.get failure for ${keys}`);
      }
      if (typeof keys === 'string') return data.has(keys) ? { [keys]: clone(data.get(keys)) } : {};
      if (Array.isArray(keys)) {
        const out={}; for (const k of keys) if (data.has(k)) out[k]=clone(data.get(k)); return out;
      }
      if (typeof keys === 'object') {
        const out={}; for (const [k,def] of Object.entries(keys)) out[k]=data.has(k)?clone(data.get(k)):clone(def); return out;
      }
      return {};
    },
    async set(items) { stats.setCalls += 1; for (const [k,v] of Object.entries(items || {})) data.set(k, clone(v)); },
    async remove(keys) {
      stats.removeCalls += 1;
      const list = Array.isArray(keys) ? keys : [keys];
      const failed = list.find(key => this.failNextRemoveKeys.has(key));
      if (failed !== undefined) {
        this.failNextRemoveKeys.delete(failed);
        throw new Error(`simulated storage.remove failure for ${failed}`);
      }
      for (const k of list) data.delete(k);
    },
    async clear() { stats.clearCalls += 1; data.clear(); },
    async getBytesInUse(keys = null) {
      stats.getBytesInUseCalls += 1;
      const obj = await this.get(keys);
      return Buffer.byteLength(JSON.stringify(obj));
    }
  };
}

const events = {
  onInstalled: makeEvent(), onStartup: makeEvent(), onMessage: makeEvent(), onStorageChanged: makeEvent(),
  onAlarm: makeEvent(), onPermissionAdded: makeEvent(), onPermissionRemoved: makeEvent(),
  onTabUpdated: makeEvent(), onTabRemoved: makeEvent(), onActionClicked: makeEvent()
};
const local = makeStorageArea();
const sync = makeStorageArea();
const session = makeStorageArea();

// Adjudication-only hook for Claude F1: pause bootstrapRemote after its
// post-initialization LOCAL_STATE_KEY recheck, at markSyncContinuityHealthy's
// continuity write, so another New Tab can persist with stale cached meta.
let signalPostHandoffContinuityWrite = null;
let releasePostHandoffContinuityWrite = null;
let postHandoffContinuityEntered = null;
let postHandoffContinuityRelease = null;
if (scenario === "adjudicate-claude-f1-post-recheck-stale-meta") {
  postHandoffContinuityEntered = new Promise(resolve => { signalPostHandoffContinuityWrite = resolve; });
  postHandoffContinuityRelease = new Promise(resolve => { releasePostHandoffContinuityWrite = resolve; });
  const normalLocalSet = local.set.bind(local);
  let blockedContinuityWrite = false;
  local.set = async items => {
    const meta = local.data.get('mosaicsync.meta');
    const hasContinuity = Object.prototype.hasOwnProperty.call(items || {}, 'mosaicsync.sync-continuity.v1');
    if (!blockedContinuityWrite && hasContinuity && meta?.syncEnabled === true && meta?.syncInitialized === true) {
      blockedContinuityWrite = true;
      signalPostHandoffContinuityWrite();
      await postHandoffContinuityRelease;
    }
    return normalLocalSet(items);
  };
}
if (/^sync-loss-1301(?:3|4|9)-/.test(scenario)) {
  sync.getBytesInUse = async function(keys = null) {
    const obj = await this.get(keys);
    return Object.entries(obj).reduce((sum,[key,value]) => sum + Buffer.byteLength(String(key)) + Buffer.byteLength(JSON.stringify(value)), 0);
  };
}
const alarms = new Map();
let websiteAccess = false;
let topSitesPermission = false;
const createdTabs = [];
let fetchHandler = async () => { throw new Error('unexpected fetch'); };
const fetchLog = [];
let tabQueryHandler = async () => [];
const tabQueryLog = [];

let decompressionStreamCount = 0;
const nativeDecompressionStream = globalThis.DecompressionStream;
if (scenario.startsWith("sync-13010-") && typeof nativeDecompressionStream === "function") {
  // Count the production decoder's expensive gzip phase without changing its
  // behavior. CompressionStream used by the test fixture is intentionally left
  // untouched.
  globalThis.DecompressionStream = function MosaicSyncCountedDecompressionStream(format) {
    decompressionStreamCount += 1;
    return new nativeDecompressionStream(format);
  };
}

// 1.32.0.6 bootstrap concurrency regressions need a real shared-lock queue so a
// New Tab persistence transaction can deterministically win immediately before
// the background bootstrap's local-state commit.
let bootstrapRaceLockArmed = false;
let bootstrapRaceLockCount = 0;
let signalDelayedBootstrapLock = null;
let releaseDelayedBootstrapLock = null;
let delayedBootstrapLockEntered = null;
let delayedBootstrapLockRelease = null;
if (scenario === "sync-13206-restore-preserves-concurrent-edit" ||
    scenario === "sync-13206-await-remote-preserves-concurrent-edit") {
  delayedBootstrapLockEntered = new Promise(resolve => { signalDelayedBootstrapLock = resolve; });
  delayedBootstrapLockRelease = new Promise(resolve => { releaseDelayedBootstrapLock = resolve; });
  const held = new Map();
  const queues = new Map();
  const acquire = (name, callback) => new Promise((resolve, reject) => {
    const run = async () => {
      held.set(name, true);
      try { resolve(await callback()); }
      catch (error) { reject(error); }
      finally {
        const queue = queues.get(name) || [];
        const next = queue.shift();
        if (next) queueMicrotask(next);
        else held.delete(name);
      }
    };
    if (held.get(name)) {
      if (!queues.has(name)) queues.set(name, []);
      queues.get(name).push(run);
    } else {
      run();
    }
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { locks: { request(name, callback) {
      if (bootstrapRaceLockArmed) {
        bootstrapRaceLockCount += 1;
        if (bootstrapRaceLockCount === 2) {
          signalDelayedBootstrapLock();
          return delayedBootstrapLockRelease.then(() => acquire(name, callback));
        }
      }
      return acquire(name, callback);
    } } }
  });
}

globalThis.fetch = async (url, options = {}) => {
  fetchLog.push({ url: String(url), options: clone(options) });
  return fetchHandler(String(url), options);
};

const runtimeId = `mosaicsync-${browserName}-test`;
const api = {
  runtime: {
    id: runtimeId,
    getURL: path => `${browserName === 'chrome' ? 'chrome-extension' : 'moz-extension'}://${runtimeId}/${path}`,
    onInstalled: events.onInstalled,
    onStartup: events.onStartup,
    onMessage: events.onMessage,
    async sendMessage(message) {
      const listener = events.onMessage.listeners[0];
      if (!listener) return undefined;
      return new Promise((resolve, reject) => {
        if (listener(message, { id: runtimeId }, resolve) !== true) reject(new Error('Runtime callback channel closed'));
      });
    }
  },
  action: { onClicked: events.onActionClicked },
  storage: { local, sync, session, onChanged: events.onStorageChanged },
  alarms: {
    onAlarm: events.onAlarm,
    async create(name, info) { alarms.set(name, clone(info || {})); },
    async clear(name) { return alarms.delete(name); },
    async get(name) { return alarms.has(name) ? { name, ...clone(alarms.get(name)) } : undefined; }
  },
  permissions: {
    onAdded: events.onPermissionAdded,
    onRemoved: events.onPermissionRemoved,
    async contains(request) {
      if (Array.isArray(request?.permissions) && request.permissions.includes("topSites")) return topSitesPermission;
      if (Array.isArray(request?.origins) && request.origins.length) return websiteAccess;
      return false;
    },
    async request(request) {
      if (Array.isArray(request?.permissions) && request.permissions.includes("topSites")) return topSitesPermission;
      if (Array.isArray(request?.origins) && request.origins.length) return websiteAccess;
      return false;
    },
    async remove() { websiteAccess = false; return true; }
  },
  tabs: {
    onUpdated: events.onTabUpdated,
    onRemoved: events.onTabRemoved,
    async create(options = {}) { createdTabs.push(clone(options)); return { id: createdTabs.length }; },
    async query(options = {}) { tabQueryLog.push(clone(options)); return clone(await tabQueryHandler(options)); }
  },
  topSites: { async get() { return []; } },
  bookmarks: {}
};
if (browserName === 'chrome') {
  globalThis.chrome = api;
  globalThis.browser = undefined;
} else {
  globalThis.browser = api;
  globalThis.chrome = undefined;
}

const constants = await import(`${pathToFileURL(resolve(root, `dist/${browserName}/core/constants.js`)).href}?h=${Date.now()}`);
const model = await import(`${pathToFileURL(resolve(root, `dist/${browserName}/core/model.js`)).href}?h=${Date.now()}`);
const storageCore = await import(`${pathToFileURL(resolve(root, `dist/${browserName}/core/storage.js`)).href}?h=${Date.now()}`);

function workspace(shortcuts, settings = {}) {
  return {
    shortcuts,
    settings: { ...constants.DEFAULT_SETTINGS, ...settings },
    settingsModifiedAt: 100,
    updatedAt: 100
  };
}
function shortcut(id, url, modifiedAt = 100) {
  return {
    type: 'shortcut', id, title: id, url, image: '', imageSyncData: '', imageAssetId: '', localImageAssetId: '',
    imageSyncKind: 'none', imageSourceKind: 'none', imageSourceUrl: '', imageIsFallback: false, imageStyle: 'contain',
    position: 0, createdAt: 100, modifiedAt, source: 'manual'
  };
}
function stateWith({ personal = [], work = [], activeSpaceId = 'personal', autoPersonal = true, autoWork = true } = {}) {
  return model.normalizeState({
    schemaVersion: constants.STATE_SCHEMA_VERSION,
    activeSpaceId,
    spaces: {
      personal: workspace(personal, { autoSiteIcons: autoPersonal }),
      work: workspace(work, { autoSiteIcons: autoWork })
    }
  });
}
async function seedLocalState(state, metaPatch = {}) {
  const compact = model.projectStateToLocalAssets ? model.projectStateToLocalAssets(state).state : state;
  // projectStateToLocalAssets is exported from local-assets, not model; for iconless states normalized state is already compact.
  await local.set({
    [constants.LOCAL_STATE_KEY]: clone(state),
    [constants.LOCAL_ACTIVE_SPACE_KEY]: state.activeSpaceId,
    [constants.LOCAL_META_KEY]: { ...constants.DEFAULT_META, deviceId: 'device-b', onboardingCompleted: true, ...metaPatch }
  });
}

function tinyPng(width = 32, height = 32, marker = 0) {
  const bytes = new Uint8Array(32);
  bytes.set([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,13,0x49,0x48,0x44,0x52],0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16,width); view.setUint32(20,height); bytes[24]=8; bytes[25]=6; bytes[31]=marker;
  return bytes;
}
function responseBytes(bytes, type='image/png', url='') {
  return {
    ok: true, status: 200, url,
    headers: { get(name) { const n=String(name).toLowerCase(); if(n==='content-type') return type; if(n==='content-length') return String(bytes.length); return null; } },
    body: null,
    async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset+bytes.byteLength); },
    async blob() { return new Blob([bytes], { type }); },
    async text() { return new TextDecoder().decode(bytes); }
  };
}

// Import the unmodified production background after every browser API/storage fixture is installed.
await import(`${pathToFileURL(resolve(root, `dist/${browserName}/background/background.js`)).href}?scenario=${encodeURIComponent(scenario)}-${Date.now()}`);
assert.equal(events.onMessage.listeners.length, 1, 'production background should install one runtime message listener');
const send = (message, sender = { id: runtimeId }) => new Promise((resolve, reject) => {
  const returned = events.onMessage.listeners[0](message, sender, resolve);
  if (returned !== true) reject(new Error(`Runtime callback channel closed for ${message?.type}`));
});

function remotePersonalEntries(remoteState, commitId, originDeviceId = "remote-device") {
  const personal = model.workspaceStateNormalized(remoteState, "personal");
  const records = model.flattenStateNormalized(personal, originDeviceId);
  const settings = model.makeSettingsRecordNormalized(personal, originDeviceId);
  const entries = {};
  for (const [id, record] of records) entries[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent(id)}`] = record;
  entries[constants.SYNC_SETTINGS_KEY] = settings;
  entries[constants.SYNC_DATASET_KEY] = {
    schemaVersion: constants.SYNC_SCHEMA_VERSION,
    kind: "dataset",
    updatedAt: 500,
    liveRecordCount: records.size,
    settingsModifiedAt: Number(settings.modifiedAt) || 0,
    commitId,
    originDeviceId
  };
  return entries;
}

function remoteWorkEntries(remoteState, commitId, originDeviceId = "remote-device") {
  const work = model.workspaceStateNormalized(remoteState, "work");
  const records = model.flattenStateNormalized(work, originDeviceId);
  const settings = model.makeSettingsRecordNormalized(work, originDeviceId);
  const prefix = `${constants.SYNC_SPACE_PREFIX}work.`;
  const entries = {};
  for (const [id, record] of records) entries[`${prefix}item.${encodeURIComponent(id)}`] = record;
  entries[`${prefix}settings`] = settings;
  entries[`${prefix}dataset`] = {
    schemaVersion: constants.SYNC_SCHEMA_VERSION,
    kind: "dataset",
    updatedAt: 500,
    liveRecordCount: records.size,
    settingsModifiedAt: Number(settings.modifiedAt) || 0,
    commitId,
    originDeviceId
  };
  return entries;
}


// Stage 3A fixtures model a .71+ resetter: completed dataset markers carry the reset epoch stamp.
function stampResetEpoch(entries, epoch, device) {
  for (const key of [constants.SYNC_DATASET_KEY, `${constants.SYNC_SPACE_PREFIX}work.dataset`]) {
    if (entries[key]) { entries[key].resetEpoch = epoch; entries[key].resetInitiatedByDevice = device; }
  }
  return entries;
}

function findCompactShortcut(rawState, id) {
  for (const spaceId of ['personal','work']) {
    for (const item of rawState?.spaces?.[spaceId]?.shortcuts || []) {
      if (item?.type === 'shortcut' && item.id === id) return item;
      if (item?.type === 'folder') {
        const child=(item.items||[]).find(v=>v?.id===id); if(child) return child;
      }
    }
  }
  return null;
}

function fnv1aForFixture(value) {
  let hash = 0x811c9dc5;
  const text = String(value);
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function liveRecordCountForFixture(records) {
  let count = 0;
  for (const record of records?.values?.() || []) {
    if (record?.kind === "shortcut" || record?.kind === "folder") count += 1;
  }
  return count;
}

function recordFingerprintForFixture(records) {
  const live = [];
  for (const record of records?.values?.() || []) {
    if (record?.kind !== "shortcut" && record?.kind !== "folder") continue;
    const { deviceId: _deviceId, ...semantic } = record;
    live.push(semantic);
  }
  live.sort((a, b) => String(a.id ?? "").localeCompare(String(b.id ?? "")));
  return fnv1aForFixture(model.stableStringify(live));
}

async function gzipBase64ForFixture(value) {
  const json = JSON.stringify(value);
  const input = new TextEncoder().encode(json);
  const stream = new Blob([input]).stream().pipeThrough(new CompressionStream("gzip"));
  const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
  return {
    data: Buffer.from(compressed).toString("base64"),
    compressedBytes: compressed.byteLength,
    jsonChars: json.length
  };
}

async function completeProfileSnapshotFixture(baseState, {
  deviceId = "remote-cache-device",
  commitId = "cache-generation",
  slot = "a",
  publishedAt = 500,
  chunkChars = 1400,
  previousProfile = null,
  transformSettings = null,
  transformWorkSettings = null
} = {}) {
  const personal = model.workspaceStateNormalized(baseState, "personal");
  const work = model.workspaceStateNormalized(baseState, "work");
  const personalRecords = model.flattenStateNormalized(personal, deviceId);
  const workRecords = model.flattenStateNormalized(work, deviceId);
  let personalSettings = model.makeSettingsRecordNormalized(personal, deviceId);
  let workSettings = model.makeSettingsRecordNormalized(work, deviceId);
  if (typeof transformSettings === "function") personalSettings = transformSettings(clone(personalSettings));
  if (typeof transformWorkSettings === "function") workSettings = transformWorkSettings(clone(workSettings));
  const payload = {
    version: constants.DEVICE_SNAPSHOT_SCHEMA_VERSION,
    records: [...personalRecords.values()],
    settings: personalSettings,
    workRecords: [...workRecords.values()],
    workSettings
  };
  const encoded = await gzipBase64ForFixture(payload);
  const parts = [];
  for (let offset = 0; offset < encoded.data.length; offset += chunkChars) parts.push(encoded.data.slice(offset, offset + chunkChars));
  const rootKey = `${constants.SYNC_DEVICE_SNAPSHOT_PREFIX}${encodeURIComponent(deviceId)}`;
  const updatedAt = Math.max(Number(personal.updatedAt) || 0, Number(work.updatedAt) || 0);
  const root = {
    schemaVersion: constants.DEVICE_SNAPSHOT_SCHEMA_VERSION,
    kind: "device-snapshot-manifest",
    chunkSchemaVersion: constants.DEVICE_SNAPSHOT_CHUNK_SCHEMA_VERSION,
    deviceId, commitId, publishedAt, updatedAt,
    liveRecordCount: liveRecordCountForFixture(personalRecords),
    recordFingerprint: recordFingerprintForFixture(personalRecords),
    settingsModifiedAt: Number(personalSettings.modifiedAt) || 0,
    encoding: "gzip-base64",
    compressedBytes: encoded.compressedBytes,
    jsonChars: encoded.jsonChars,
    profileSnapshotVersion: constants.PROFILE_SNAPSHOT_SCHEMA_VERSION,
    profileComplete: true,
    workLiveRecordCount: liveRecordCountForFixture(workRecords),
    workRecordFingerprint: recordFingerprintForFixture(workRecords),
    workSettingsModifiedAt: Number(workSettings.modifiedAt) || 0,
    slot, parts: parts.length, dataChars: encoded.data.length,
    dataFingerprint: fnv1aForFixture(encoded.data),
    ...(previousProfile ? { previousProfile: clone(previousProfile) } : {})
  };
  const entries = { [rootKey]: root };
  parts.forEach((data, index) => {
    entries[`${rootKey}.chunk.${slot}.${index}`] = {
      schemaVersion: constants.DEVICE_SNAPSHOT_CHUNK_SCHEMA_VERSION,
      kind: "device-snapshot-chunk",
      deviceId, commitId, slot, index, total: parts.length, data
    };
  });
  return { rootKey, root, entries, parts, personalRecords, workRecords, personalSettings, workSettings };
}

async function modernCompleteProfileSnapshotFixture(baseState, {
  deviceId = "recovery-manager-device",
  commitId = "recovery-manager-generation",
  publishedAt = 500,
  chunkChars = 1400
} = {}) {
  const personal = model.workspaceStateNormalized(baseState, "personal");
  const work = model.workspaceStateNormalized(baseState, "work");
  const personalRecords = model.flattenStateNormalized(personal, deviceId);
  const workRecords = model.flattenStateNormalized(work, deviceId);
  const personalSettings = model.makeSettingsRecordNormalized(personal, deviceId);
  const workSettings = model.makeSettingsRecordNormalized(work, deviceId);
  const payload = {
    version: constants.DEVICE_SNAPSHOT_SCHEMA_VERSION,
    records: [...personalRecords.values()],
    settings: personalSettings,
    workRecords: [...workRecords.values()],
    workSettings
  };
  const encoded = await gzipBase64ForFixture(payload);
  const parts = [];
  for (let offset = 0; offset < encoded.data.length; offset += chunkChars) parts.push(encoded.data.slice(offset, offset + chunkChars));
  const deviceRoot = `${constants.SYNC_DEVICE_SNAPSHOT_PREFIX}${encodeURIComponent(deviceId)}`;
  const rootKey = `${deviceRoot}.snapshot.${encodeURIComponent(commitId)}`;
  const updatedAt = Math.max(Number(personal.updatedAt) || 0, Number(work.updatedAt) || 0);
  const root = {
    schemaVersion: constants.DEVICE_SNAPSHOT_SCHEMA_VERSION,
    kind: "device-snapshot-manifest",
    chunkSchemaVersion: constants.DEVICE_SNAPSHOT_CHUNK_SCHEMA_VERSION,
    chunkKeyMode: "generation",
    snapshotId: commitId,
    deviceId, commitId, publishedAt, updatedAt,
    liveRecordCount: liveRecordCountForFixture(personalRecords),
    recordFingerprint: recordFingerprintForFixture(personalRecords),
    settingsModifiedAt: Number(personalSettings.modifiedAt) || 0,
    encoding: "gzip-base64",
    compressedBytes: encoded.compressedBytes,
    jsonChars: encoded.jsonChars,
    profileSnapshotVersion: constants.PROFILE_SNAPSHOT_SCHEMA_VERSION,
    profileComplete: true,
    workLiveRecordCount: liveRecordCountForFixture(workRecords),
    workRecordFingerprint: recordFingerprintForFixture(workRecords),
    workSettingsModifiedAt: Number(workSettings.modifiedAt) || 0,
    parts: parts.length,
    dataChars: encoded.data.length,
    dataFingerprint: fnv1aForFixture(encoded.data)
  };
  const entries = { [rootKey]: root };
  parts.forEach((data, index) => {
    entries[`${rootKey}.chunk.${index}`] = {
      schemaVersion: constants.DEVICE_SNAPSHOT_CHUNK_SCHEMA_VERSION,
      kind: "device-snapshot-chunk",
      chunkKeyMode: "generation",
      snapshotId: commitId,
      deviceId, commitId, publishedAt, index, total: parts.length, data
    };
  });
  return { rootKey, root, entries };
}

function previousDescriptorForFixture(root) {
  const fields = [
    "commitId", "publishedAt", "updatedAt", "liveRecordCount", "recordFingerprint", "settingsModifiedAt",
    "encoding", "compressedBytes", "jsonChars", "slot", "parts", "dataChars", "dataFingerprint",
    "workLiveRecordCount", "workRecordFingerprint", "workSettingsModifiedAt"
  ];
  const out = {};
  for (const field of fields) out[field] = root[field];
  return out;
}

function deviceSnapshotRootEntries(all, deviceId) {
  const prefix = `${constants.SYNC_DEVICE_SNAPSHOT_PREFIX}${encodeURIComponent(deviceId)}`;
  return Object.entries(all || {})
    .filter(([key, value]) => key.startsWith(prefix) && !key.includes('.chunk.') &&
      value?.deviceId === deviceId && ['device-snapshot', 'device-snapshot-manifest'].includes(value?.kind))
    .sort(([, a], [, b]) =>
      (Number(b?.publishedAt) || 0) - (Number(a?.publishedAt) || 0) ||
      String(b?.commitId || '').localeCompare(String(a?.commitId || ''))
    );
}

async function latestDeviceSnapshotRoot(syncArea, deviceId) {
  const entries = deviceSnapshotRootEntries(await syncArea.get(null), deviceId);
  return entries.length ? { key: entries[0][0], root: entries[0][1] } : { key: '', root: null };
}

function resetStorageStats() {
  for (const area of [local, sync, session]) {
    for (const key of Object.keys(area.stats)) area.stats[key] = 0;
  }
}

function storageStatsSnapshot() {
  const pick = area => ({ ...area.stats, itemCount: area.data.size });
  return { local: pick(local), sync: pick(sync), session: pick(session) };
}

async function waitForStorageStatsToSettle({ stablePasses = 6, delayMs = 4, maxPasses = 80 } = {}) {
  let previous = "";
  let stable = 0;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const current = JSON.stringify(storageStatsSnapshot());
    if (current === previous) stable += 1;
    else stable = 0;
    if (stable >= stablePasses) return;
    previous = current;
    await new Promise(resolve => setTimeout(resolve, delayMs));
  }
  throw new Error("storage stats did not settle");
}

async function restartBackgroundForStep5Measurement(label) {
  for (const event of Object.values(events)) event.listeners.splice(0);
  const nonce = `${encodeURIComponent(label)}-${Date.now()}-${Math.random()}`;
  const core = await import(`${pathToFileURL(resolve(root, `dist/${browserName}/background/background-core.js`)).href}?step5=${nonce}`);
  const adapter = await import(`${pathToFileURL(resolve(root, `dist/${browserName}/background/background-adapter.js`)).href}?step5=${nonce}`);
  assert.equal(core.startBackground(adapter.backgroundAdapter), true, 'cold measurement worker should start exactly once');
  assert.equal(events.onMessage.listeners.length, 1, 'cold measurement worker should install one runtime message listener');
}


if (scenario.startsWith("performance-1330100-")) {
  const { exerciseStartup } = await import("./startup-sync-1330100.mjs");
  await exerciseStartup(scenario.slice("performance-1330100-".length), {
    constants, local, sync, events, send, storageCore, stateWith, shortcut,
    resetStorageStats, waitForStorageStatsToSettle
  });
  console.log("startup scenario passed");
  process.exit(0);
}

if (scenario === 'neofix-133045-legacy-message-callback') {
  // Simulate Chromium's callback-only MV3 messaging API (versions before
  // Promise-returning listeners were supported). The real background listener
  // must return literal true and deliver exactly one callback reply.
  const listener = events.onMessage.listeners[0];
  async function oldChromiumMessage(message, sender = { id: runtimeId }) {
    let responses = 0;
    let deliver;
    const received = new Promise(resolve => { deliver = resolve; });
    const returnValue = listener(message, sender, value => { responses++; deliver(value); });
    assert.equal(returnValue, true, 'callback-based Chrome requires literal true to keep channel alive');
    const result = await Promise.race([received, new Promise((_, reject) => setTimeout(() => reject(new Error('background did not respond')), 1500))]);
    assert.equal(responses, 1, 'each runtime command receives exactly one reply');
    return result;
  }
  await seedLocalState(stateWith({personal:[],work:[]}), {
    syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'neofix-legacy'
  });
  const status = await oldChromiumMessage({type:'mosaicsync:get-sync-status'});
  assert.equal(status?.ok,true, 'setup background round-trip must succeed');
  const enable = await oldChromiumMessage({type:'mosaicsync:set-sync-enabled',enabled:true});
  assert.equal(enable?.ok,true, 'enabling Sync also requires a callback reply');
  const bootstrap = await oldChromiumMessage({type:'mosaicsync:bootstrap-local'});
  assert.equal(bootstrap?.ok,true, 'Keep it on this computer must finish background bootstrap');
  const unknown = await oldChromiumMessage({type:'mosaicsync:not-a-command'});
  assert.equal(unknown?.ok,false, 'unknown extension commands receive an explicit error');
  let invalidResponded = false;
  assert.equal(listener({type:'mosaicsync:get-sync-status'}, {id:'foreign-extension'}, () => {invalidResponded=true;}), undefined,
    'foreign sender cannot keep a response channel open');
  assert.equal(listener({type:'not-mosaicsync'}, {id:runtimeId}, () => {invalidResponded=true;}), undefined,
    'foreign message namespace cannot keep a response channel open');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(invalidResponded,false, 'ignored commands must not receive callbacks');
  console.log(JSON.stringify({ok:true,oldChromiumCallback:true,status:true,setup:true,ignored:true}));
}

else if (scenario === 'neofix-133046-rejected-message-callback') {
  const listener = events.onMessage.listeners[0];
  let replies = 0;
  const originalGet = local.get.bind(local);
  local.get = async () => { throw new Error('neofix-injected-read-failure'); };
  try {
    let reply;
    const received = new Promise(resolve => { reply = resolve; });
    const returned = listener({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: ['neofix-id'] }, { id: runtimeId }, value => {
      replies++; reply(value);
    });
    assert.equal(returned, true);
    const result = await Promise.race([received, new Promise((_, reject) => setTimeout(() => reject(new Error('error reply timed out')), 1500))]);
    assert.equal(replies, 1, 'rejected message must reply once');
    assert.equal(result?.ok, false);
    assert.match(String(result?.error || ''), /neofix-injected-read-failure/);
    console.log(JSON.stringify({ ok: true, rejectedCallback: true, exactlyOnce: true }));
  } finally { local.get = originalGet; }
}

else if (scenario === 'snow-step5a-startup-sync-off') {
  const base = stateWith({ personal: [], work: [], autoPersonal: false, autoWork: false });
  await seedLocalState(base, { syncEnabled: false, syncInitialized: false, syncBootstrapMode: 'none', syncStatus: 'off' });
  await storageCore.ensureLocalStorage();
  await local.set({ [constants.LOCAL_MAINTENANCE_MIGRATIONS_KEY]: 2 });
  await restartBackgroundForStep5Measurement('startup-sync-off');
  resetStorageStats();
  events.onStartup.listeners[0]();
  await waitForStorageStatsToSettle();
  console.log(JSON.stringify({ ok: true, scenario, storage: storageStatsSnapshot(), alarmCount: alarms.size }));
}

else if (scenario === 'snow-step5a-startup-sync-on') {
  const base = stateWith({ personal: [], work: [], autoPersonal: false, autoWork: false });
  await seedLocalState(base, { syncEnabled: false, syncInitialized: false, syncBootstrapMode: 'none', syncStatus: 'off', deviceId: 'step5-device' });
  await storageCore.ensureLocalStorage();
  await local.set({ [constants.LOCAL_MAINTENANCE_MIGRATIONS_KEY]: 2 });
  const enabled = await send({ type: 'mosaicsync:set-sync-enabled', enabled: true });
  assert.equal(enabled?.ok, true);
  const bootstrapped = await send({ type: 'mosaicsync:bootstrap-local' });
  assert.equal(bootstrapped?.ok, true);
  await restartBackgroundForStep5Measurement('startup-sync-on');
  resetStorageStats();
  events.onStartup.listeners[0]();
  await waitForStorageStatsToSettle();
  console.log(JSON.stringify({ ok: true, scenario, storage: storageStatsSnapshot(), alarmCount: alarms.size }));
}

else if (scenario === 'snow-step5a-sync-watch-alarm') {
  const base = stateWith({ personal: [], work: [], autoPersonal: false, autoWork: false });
  await seedLocalState(base, { syncEnabled: false, syncInitialized: false, syncBootstrapMode: 'none', syncStatus: 'off', deviceId: 'step5-device' });
  await storageCore.ensureLocalStorage();
  await local.set({ [constants.LOCAL_MAINTENANCE_MIGRATIONS_KEY]: 2 });
  const enabled = await send({ type: 'mosaicsync:set-sync-enabled', enabled: true });
  assert.equal(enabled?.ok, true);
  const bootstrapped = await send({ type: 'mosaicsync:bootstrap-local' });
  assert.equal(bootstrapped?.ok, true);
  await restartBackgroundForStep5Measurement('sync-watch-alarm');
  resetStorageStats();
  events.onAlarm.listeners[0]({ name: constants.SYNC_WATCH_ALARM });
  await waitForStorageStatsToSettle();
  console.log(JSON.stringify({ ok: true, scenario, storage: storageStatsSnapshot(), alarmCount: alarms.size }));
}

else if (scenario === 'snow-step5b-sync-watch-routine' || scenario === 'snow-step5b-sync-watch-gc-due') {
  const base = stateWith({ personal: [], work: [], autoPersonal: false, autoWork: false });
  await seedLocalState(base, { syncEnabled: false, syncInitialized: false, syncBootstrapMode: 'none', syncStatus: 'off', deviceId: 'step5-device' });
  await storageCore.ensureLocalStorage();
  await local.set({ [constants.LOCAL_MAINTENANCE_MIGRATIONS_KEY]: 2 });
  const enabled = await send({ type: 'mosaicsync:set-sync-enabled', enabled: true });
  assert.equal(enabled?.ok, true);
  const bootstrapped = await send({ type: 'mosaicsync:bootstrap-local' });
  assert.equal(bootstrapped?.ok, true);

  const currentMeta = await storageCore.readLocalMeta();
  await storageCore.writeLocalMeta({
    ...currentMeta,
    lastDeviceSnapshotGcAt: scenario.endsWith('routine') ? Date.now() : 0
  });

  await restartBackgroundForStep5Measurement(scenario.endsWith('routine') ? 'step5b-routine' : 'step5b-gc-due');
  resetStorageStats();
  events.onAlarm.listeners[0]({ name: constants.SYNC_WATCH_ALARM });
  await waitForStorageStatsToSettle();
  console.log(JSON.stringify({ ok: true, scenario, storage: storageStatsSnapshot(), alarmCount: alarms.size }));
}

else if (scenario === 'corrective-133023-probe-dynamic-item-only') {
  const base = stateWith({
    personal: [shortcut('personal-live-only','https://personal-live-only.test/',500)],
    work: [shortcut('work-live-only','https://work-live-only.test/',500)],
    autoPersonal: false, autoWork: false
  });
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'probe-device'});
  await storageCore.ensureLocalStorage();
  const enabled=await send({type:'mosaicsync:set-sync-enabled',enabled:true});
  assert.equal(enabled?.ok,true);
  const boot=await send({type:'mosaicsync:bootstrap-local'});
  assert.equal(boot?.ok,true);
  const workPrefix=`${constants.SYNC_SPACE_PREFIX}work.`;
  await sync.remove([constants.SYNC_SETTINGS_KEY,constants.SYNC_DATASET_KEY,`${workPrefix}settings`,`${workPrefix}dataset`]);
  const before=await sync.get(null);
  assert.ok(Object.keys(before).some(key=>key.startsWith(constants.SYNC_ITEM_PREFIX)),'fixture must retain a dynamic Personal item signal');
  resetStorageStats();
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity?.lossState,'none','dynamic item-only live signal must not enter catastrophic-loss quarantine');
  assert.notEqual(result?.reason,'remote-loss-quarantine');
  assert.ok(sync.stats.getAllCalls>=1,'negative fixed-key probe must fall back to a full namespace read');
  console.log(JSON.stringify({ok:true,scenario,reason:result?.reason||'',storage:storageStatsSnapshot(),lossState:continuity?.lossState}));
}

else if (scenario === 'corrective-133023-probe-empty-namespace') {
  const base=stateWith({personal:[shortcut('personal','https://personal.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'probe-device'});
  await storageCore.ensureLocalStorage();
  assert.equal((await send({type:'mosaicsync:set-sync-enabled',enabled:true}))?.ok,true);
  assert.equal((await send({type:'mosaicsync:bootstrap-local'}))?.ok,true);
  await sync.clear();
  resetStorageStats();
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.equal(result?.reason,'remote-loss-quarantine');
  assert.equal(result?.pending,true);
  assert.equal(sync.stats.getAllCalls,2,'empty probe must preserve the two independent full negative confirmations');
  console.log(JSON.stringify({ok:true,scenario,storage:storageStatsSnapshot(),reason:result.reason}));
}

else if (scenario === 'corrective-133023-probe-read-failure') {
  const base=stateWith({personal:[shortcut('personal','https://personal.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'probe-device'});
  await storageCore.ensureLocalStorage();
  assert.equal((await send({type:'mosaicsync:set-sync-enabled',enabled:true}))?.ok,true);
  assert.equal((await send({type:'mosaicsync:bootstrap-local'}))?.ok,true);
  const originalGet=sync.get.bind(sync);
  let failedProbe=false;
  sync.get=async keys=>{
    if (!failedProbe && Array.isArray(keys)) {
      failedProbe=true;
      throw new Error('simulated targeted liveness probe failure');
    }
    return originalGet(keys);
  };
  resetStorageStats();
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  sync.get=originalGet;
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(failedProbe,true,'fixture must fail the optimization-only targeted read');
  assert.equal(continuity?.lossState,'none','probe failure must not be interpreted as remote loss');
  assert.ok(sync.stats.getAllCalls>=2,'probe failure must preserve established full-read authority plus normal reconciliation');
  assert.notEqual(result?.ok,false,'a failed optimization-only probe must not break a healthy reconciliation when full reads work');
  console.log(JSON.stringify({ok:true,scenario,storage:storageStatsSnapshot(),reason:result?.reason||'',lossState:continuity?.lossState}));
}

else if (scenario === 'firefox-open-tab-cache-1301816') {
  assert.equal(browserName, 'firefox');
  websiteAccess = true;
  const pageUrl = 'https://cached.test/path';
  const iconBytes = tinyPng(48, 48, 16);
  const iconDataUrl = `data:image/png;base64,${Buffer.from(iconBytes).toString('base64')}`;
  await seedLocalState(stateWith({ personal: [shortcut('cached', pageUrl)] }), {
    syncEnabled: true,
    syncInitialized: true,
    syncBootstrapMode: 'local',
    syncStatus: 'ready'
  });
  tabQueryHandler = async options => {
    assert.ok(Array.isArray(options?.url) || typeof options?.url === 'string');
    const patterns = Array.isArray(options.url) ? options.url : [options.url];
    return patterns.some(pattern => String(pattern).includes('cached.test'))
      ? [{ id: 7, url: pageUrl, favIconUrl: iconDataUrl }]
      : [];
  };
  fetchHandler = async url => { throw new Error(`network fallback must not run: ${url}`); };

  const result = await send({ type:'mosaicsync:hydrate-missing-icons', shortcutIds:['cached'], force:true });
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const item=findCompactShortcut(raw,'cached');
  assert.equal(result.hydrated, 1, 'real Firefox open-tab favicon cache must hydrate the shortcut');
  assert.ok(tabQueryLog.length >= 1, 'Firefox adapter must execute tabs.query');
  assert.ok(tabQueryLog.some(entry => String(entry?.url || '').includes('cached.test')), 'tabs.query must be host-scoped to the shortcut site');
  assert.equal(fetchLog.length, 0, 'no website/network fallback may make the test pass');
  assert.equal(item.imageSyncKind, 'device');
  assert.equal(item.imageSourceKind, 'favicon');
  assert.equal(item.imageSourceUrl, '', 'data: tab favicon must not persist remote provenance');
  assert.ok(item.localImageAssetId, 'browser-cached favicon must materialize only into local assets');
  const assetKey=`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`;
  assert.equal((await local.get(assetKey))[assetKey], iconDataUrl);
  const normalized=model.normalizeState(raw);
  const record=model.flattenStateNormalized(model.workspaceStateNormalized(normalized,'personal'),'device-b').get('cached');
  assert.equal(record.imageKind, 'none', 'automatic favicon pixels must be absent from Sync records');
  assert.equal(record.imageSourceKind, 'none');
  assert.equal(record.imageSourceUrl, '');
  assert.doesNotMatch(JSON.stringify(await sync.get(null)), /data:image\//, 'automatic favicon bytes must not enter storage.sync');
  console.log(JSON.stringify({ok:true,hydrated:result.hydrated,tabQueries:tabQueryLog.length,networkFetches:fetchLog.length,imageKind:record.imageKind}));
}
else if (scenario === 'firefox-tab-updated-learning-1301816') {
  assert.equal(browserName, 'firefox');
  websiteAccess = false;
  const tabId = 42;
  const pageUrl = 'https://learned.test/page';
  const iconBytes = tinyPng(32, 32, 17);
  const iconDataUrl = `data:image/png;base64,${Buffer.from(iconBytes).toString('base64')}`;
  await seedLocalState(stateWith({ personal: [shortcut('learned', pageUrl)] }));
  fetchHandler = async url => { throw new Error(`network must stay unavailable: ${url}`); };
  assert.equal(events.onTabUpdated.listeners.length, 1, 'production background must register one tabs.onUpdated listener');
  const onUpdated = events.onTabUpdated.listeners[0];

  onUpdated(tabId, { favIconUrl: iconDataUrl }, { id: tabId, url: pageUrl, favIconUrl: iconDataUrl });
  await new Promise(resolve => setTimeout(resolve, 30));
  let raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(findCompactShortcut(raw,'learned').localImageAssetId, '', 'unrelated tab updates must be gated by expected-navigation state');

  // A clicked tile only learns from its own host. Whatever else the tab reports (another site after a page
  // without an icon, or after the tile's page never answered: a sibling subdomain, the same host on
  // another port) must not become the tile's icon.
  for (const [otherTab, firstUrl, secondUrl] of [[43, pageUrl, 'https://unrelated.test/'], [44, '', 'https://maps.learned.test/'], [45, '', 'https://learned.test:8443/']]) {
    await send({ type:'mosaicsync:expect-shortcut-navigation', shortcutId:'learned' }, { id: runtimeId, tab: { id: otherTab } });
    if (firstUrl) onUpdated(otherTab, { status:'complete' }, { id: otherTab, url: firstUrl, favIconUrl: '' });
    onUpdated(otherTab, { status:'complete', favIconUrl: iconDataUrl }, { id: otherTab, url: secondUrl, favIconUrl: iconDataUrl });
    await new Promise(resolve => setTimeout(resolve, 60));
    raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    assert.equal(findCompactShortcut(raw,'learned').localImageAssetId, '', `${secondUrl} must not donate its icon to the learned.test tile`);
  }

  const expected = await send({ type:'mosaicsync:expect-shortcut-navigation', shortcutId:'learned' }, { id: runtimeId, tab: { id: tabId } });
  assert.equal(expected?.ok, true);
  let pending=(await session.get(constants.SESSION_PENDING_NAVIGATIONS_KEY))[constants.SESSION_PENDING_NAVIGATIONS_KEY];
  assert.equal(pending?.[String(tabId)]?.shortcutId, 'learned', 'expected navigation must be durably/session marked before learning');

  onUpdated(tabId, { status:'complete', favIconUrl: iconDataUrl }, { id: tabId, url: pageUrl, favIconUrl: iconDataUrl });
  const deadline = Date.now() + 1500;
  let item = findCompactShortcut(raw,'learned');
  while (Date.now() < deadline && !item?.localImageAssetId) {
    await new Promise(resolve => setTimeout(resolve, 5));
    raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    item=findCompactShortcut(raw,'learned');
  }
  assert.ok(item?.localImageAssetId, 'real tabs.onUpdated path must learn the Firefox tab favicon');
  assert.equal(item.imageSyncKind, 'device');
  assert.equal(item.imageSourceKind, 'firefox', 'real Firefox resolveTabNativeFavicon adapter must supply the learned source');
  assert.equal(item.imageSourceUrl, '');
  assert.equal(fetchLog.length, 0, 'native data favicon learning must not depend on network fallback');
  pending=(await session.get(constants.SESSION_PENDING_NAVIGATIONS_KEY))[constants.SESSION_PENDING_NAVIGATIONS_KEY];
  assert.ok(!pending?.[String(tabId)], 'successful learning must clear the durable/session expected-navigation marker');
  const record=model.flattenStateNormalized(model.workspaceStateNormalized(model.normalizeState(raw),'personal'),'device-b').get('learned');
  assert.equal(record.imageKind, 'none');
  assert.equal(record.imageSourceKind, 'none');
  console.log(JSON.stringify({ok:true,gated:true,learned:true,markerCleared:true,networkFetches:fetchLog.length}));
}
else if (scenario === 'chrome-protected-native-1301816') {
  assert.equal(browserName, 'chrome');
  websiteAccess = true;
  const storeUrl = 'https://chromewebstore.google.com/detail/example/abcdefghijklmnop';
  const placeholderUrl = 'https://chromewebstore.google.com/detail/unknown/ponmlkjihgfedcba';
  const nativeBytes = tinyPng(64, 64, 18);
  const globeBytes = tinyPng(64, 64, 19);
  await seedLocalState(stateWith({ personal: [shortcut('store',storeUrl), shortcut('store-placeholder',placeholderUrl)] }));
  fetchHandler = async (url, options) => {
    if (!url.startsWith(`chrome-extension://${runtimeId}/_favicon/`)) {
      throw new Error(`protected remote URL must never be fetched: ${url}`);
    }
    assert.equal(options?.cache, 'no-store');
    const decoded = decodeURIComponent(url);
    if (decoded.includes('mosaicsync-placeholder-')) return responseBytes(globeBytes,'image/png',url);
    if (decoded.includes(storeUrl)) return responseBytes(nativeBytes,'image/png',url);
    if (decoded.includes(placeholderUrl)) return responseBytes(globeBytes,'image/png',url);
    throw new Error(`unexpected _favicon URL ${url}`);
  };

  const real = await send({ type:'mosaicsync:hydrate-missing-icons', shortcutIds:['store'], force:true });
  let raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  let item=findCompactShortcut(raw,'store');
  assert.equal(real.hydrated,1,'Chrome Web Store favicon must hydrate from Chromium _favicon');
  assert.ok(item.localImageAssetId);
  assert.equal(item.imageSyncKind,'device');
  assert.equal(item.imageSourceKind,'favicon');
  assert.equal(item.imageSourceUrl,'','protected Chrome Web Store remote provenance must be stripped');
  assert.ok(fetchLog.length >= 2, 'native page and sentinel reads must execute');
  assert.ok(fetchLog.every(entry => entry.url.startsWith(`chrome-extension://${runtimeId}/_favicon/`)), 'only Chromium-local _favicon may be read for protected pages');

  const beforePlaceholderFetches = fetchLog.length;
  const blocked = await send({ type:'mosaicsync:hydrate-missing-icons', shortcutIds:['store-placeholder'], force:true });
  raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  item=findCompactShortcut(raw,'store-placeholder');
  assert.equal(item.localImageAssetId,'','sentinel-equivalent Chrome placeholder must never become durable artwork');
  assert.equal(blocked.hydrated,0);
  assert.ok(fetchLog.length > beforePlaceholderFetches, 'placeholder case must still consult _favicon');
  assert.ok(fetchLog.every(entry => entry.url.startsWith(`chrome-extension://${runtimeId}/_favicon/`)), 'protected placeholder path must not fall back to remote fetches');
  const storeRecord=model.flattenStateNormalized(model.workspaceStateNormalized(model.normalizeState(raw),'personal'),'device-b').get('store');
  assert.equal(storeRecord.imageKind,'none');
  assert.equal(storeRecord.imageSourceKind,'none');
  assert.doesNotMatch(JSON.stringify(await sync.get(null)), /data:image\//);
  console.log(JSON.stringify({ok:true,nativeHydrated:true,protectedRemoteFetches:0,provenanceStripped:true,placeholderBlocked:true,faviconFetches:fetchLog.length}));
}
else if (scenario === 'step3-listener-topology') {
  console.log(JSON.stringify({
    ok: true,
    onInstalled: events.onInstalled.listeners.length,
    onStartup: events.onStartup.listeners.length,
    onMessage: events.onMessage.listeners.length,
    onStorageChanged: events.onStorageChanged.listeners.length,
    onAlarm: events.onAlarm.listeners.length,
    onPermissionAdded: events.onPermissionAdded.listeners.length,
    onPermissionRemoved: events.onPermissionRemoved.listeners.length,
    onTabUpdated: events.onTabUpdated.listeners.length,
    onTabRemoved: events.onTabRemoved.listeners.length,
    onActionClicked: events.onActionClicked.listeners.length
  }));
}
else if (scenario === 'step3-data-collection-revoke') {
  const state = stateWith();
  await seedLocalState(state, {
    syncEnabled: true,
    syncInitialized: true,
    syncBootstrapMode: 'local',
    syncStatus: 'ready',
    lastRemoteReceiptAt: 123,
    lastRemoteReceiptRevision: 'remote',
    lastRemoteReceiptUpdatedAt: 122,
    lastRemoteReceiptOriginDeviceId: 'other-device'
  });
  for (const listener of events.onPermissionRemoved.listeners) listener({ data_collection: ['required'] });
  const deadline = Date.now() + 1000;
  let next = (await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  while (Date.now() < deadline && browserName === 'firefox' && next?.syncEnabled !== false) {
    await new Promise(resolve => setTimeout(resolve, 5));
    next = (await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  }
  if (browserName === 'firefox') {
    assert.equal(next.syncEnabled, false, 'Firefox data_collection revocation must disable Sync');
    assert.equal(next.syncInitialized, false);
    assert.equal(next.syncStatus, 'off');
    assert.equal(next.lastRemoteReceiptAt, 0);
    assert.equal(next.lastRemoteReceiptOriginDeviceId, '');
  } else {
    assert.equal(next.syncEnabled, true, 'Chrome must ignore Firefox-only data_collection permission events');
    assert.equal(next.syncInitialized, true);
    assert.equal(next.syncStatus, 'ready');
  }
  console.log(JSON.stringify({ ok: true, syncEnabled: next.syncEnabled, syncInitialized: next.syncInitialized, syncStatus: next.syncStatus }));
}
else if (scenario === 'favicon-preference-rehydrate-13014') {
  websiteAccess = true;
  const preferredBytes = tinyPng(64,64,4);
  const fallbackBytes = tinyPng(32,32,1);
  const preferredDataUrl = `data:image/png;base64,${Buffer.from(preferredBytes).toString('base64')}`;
  const preference = model.faviconPreferenceForCandidate({
    image: preferredDataUrl,
    sourceUrl: 'https://pref.test/chosen.png',
    source: 'link'
  });
  const chosen = shortcut('preferred','https://pref.test/');
  chosen.imageSyncKind = 'device';
  chosen.imageSourceKind = 'upload';
  chosen.imageIsFallback = true;
  chosen.faviconPreference = preference;
  const s = stateWith({ personal: [chosen], autoPersonal: false });
  await seedLocalState(s);
  const html = new TextEncoder().encode('<html><head><link rel="icon" type="image/png" sizes="64x64" href="/chosen.png"></head><body></body></html>');
  fetchHandler = async url => {
    if (url === 'https://pref.test/') return responseBytes(html,'text/html',url);
    if (url === 'https://pref.test/favicon.ico') return responseBytes(fallbackBytes,'image/png',url);
    if (url === 'https://pref.test/chosen.png') return responseBytes(preferredBytes,'image/png',url);
    throw new Error(`unexpected fetch ${url}`);
  };
  const result = await send({ type:'mosaicsync:hydrate-missing-icons', shortcutIds:['preferred'], force:true });
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const item=findCompactShortcut(raw,'preferred');
  assert.equal(result.hydrated,1,'explicit favicon preference must hydrate even with automatic site icons disabled');
  assert.equal(item.faviconPreference,preference,'compact user preference must remain durable after local hydration');
  assert.equal(item.imageSourceKind,'upload','preferred detected favicon remains explicit user artwork semantics');
  assert.equal(item.imageSyncKind,'device','actual favicon pixels must remain device-local');
  assert.equal(item.imageIsFallback,false,'exact preferred candidate must resolve the pending preference');
  assert.ok(item.localImageAssetId,'preferred candidate must be materialized as a local asset');
  const asset=(await local.get(`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`))[`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`];
  assert.equal(asset,preferredDataUrl,'receiver must reconstruct the exact selected candidate rather than automatic fallback');
  console.log(JSON.stringify({ok:true,hydrated:1,preference,exact:true}));
}
else if (scenario === 'favicon-network') {
  websiteAccess = true;
  const s = stateWith({ personal: [shortcut('fresh','https://fresh.test/')] });
  await seedLocalState(s);
  const icon = tinyPng(32,32,1);
  fetchHandler = async url => {
    if (url === 'https://fresh.test/favicon.ico') return responseBytes(icon,'image/png',url);
    if (browserName === 'chrome' && url.includes('_favicon/')) {
      const globe = tinyPng(32,32,9);
      return responseBytes(globe,'image/png',url);
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const result = await send({ type:'mosaicsync:hydrate-missing-icons', shortcutIds:['fresh'], force:true });
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const item=findCompactShortcut(raw,'fresh');
  assert.equal(result.hydrated,1);
  assert.ok(item.localImageAssetId,'favicon should be materialized into local content-addressed asset');
  assert.equal(item.imageSyncKind,'device');
  assert.equal(item.imageSourceKind,'favicon');
  const asset=(await local.get(`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`))[`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`];
  assert.match(asset,/^data:image\/png;base64,/);
  console.log(JSON.stringify({ok:true, hydrated:result.hydrated, localImageAssetId:item.localImageAssetId}));
}
else if (scenario === 'favicon-work-space') {
  websiteAccess = true;
  const s=stateWith({ personal:[], work:[shortcut('work-fresh','https://work-fresh.test/')], activeSpaceId:'personal' });
  await seedLocalState(s);
  const icon=tinyPng(48,48,2);
  fetchHandler=async url => {
    if(url==='https://work-fresh.test/favicon.ico') return responseBytes(icon,'image/png',url);
    if(browserName==='chrome' && url.includes('_favicon/')) return responseBytes(tinyPng(32,32,9),'image/png',url);
    throw new Error(`unexpected fetch ${url}`);
  };
  const result=await send({type:'mosaicsync:hydrate-missing-icons', shortcutIds:['work-fresh'], force:true});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const item=findCompactShortcut(raw,'work-fresh');
  assert.equal(result.hydrated,1); assert.ok(item.localImageAssetId); assert.equal(raw.activeSpaceId,'personal');
  console.log(JSON.stringify({ok:true,hydrated:1,space:'work'}));
}
else if (scenario === 'chrome-placeholder-failure') {
  assert.equal(browserName,'chrome');
  websiteAccess=false;
  const s=stateWith({ personal:[shortcut('native','https://native.test/')] });
  await seedLocalState(s);
  const globe=tinyPng(32,32,7), real=tinyPng(32,32,3);
  let sentinelAttempts=0, pageMode='globe';
  fetchHandler=async (url, options) => {
    if(!url.includes('_favicon/')) throw new Error(`unexpected fetch ${url}`);
    assert.match(url,/scaleFactor=1x/);
    assert.equal(options?.cache,'no-store');
    if(url.includes('mosaicsync-placeholder-')) {
      sentinelAttempts += 1;
      if(sentinelAttempts===1) throw new Error('transient sentinel failure');
      return responseBytes(globe,'image/png',url);
    }
    return responseBytes(pageMode==='real'?real:globe,'image/png',url);
  };
  const first=await send({type:'mosaicsync:hydrate-missing-icons',shortcutIds:['native'],force:true});
  let raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(Boolean(findCompactShortcut(raw,'native').localImageAssetId),false,'unknown placeholder identity must fail closed');
  assert.equal(sentinelAttempts,1);
  const second=await send({type:'mosaicsync:hydrate-missing-icons',shortcutIds:['native'],force:true});
  raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(Boolean(findCompactShortcut(raw,'native').localImageAssetId),false,'learned generic globe must be rejected');
  assert.equal(sentinelAttempts,2,'failed sentinel must be retried, not negatively cached');
  pageMode='real';
  const third=await send({type:'mosaicsync:hydrate-missing-icons',shortcutIds:['native'],force:true});
  raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(third.hydrated,1); assert.ok(findCompactShortcut(raw,'native').localImageAssetId,'real native favicon should commit after sentinel recovers');
  console.log(JSON.stringify({ok:true,sentinelAttempts,first,second,third}));
}
else if (scenario === 'chrome-native-miss-scheduling') {
  assert.equal(browserName,'chrome'); websiteAccess=false;
  const s=stateWith({personal:[shortcut('missing','https://never-visited.test/') ]}); await seedLocalState(s);
  const globe=tinyPng(32,32,7);
  fetchHandler=async url => {
    if(url.includes('_favicon/')) return responseBytes(globe,'image/png',url);
    throw new Error(`unexpected fetch ${url}`);
  };
  const result=await send({type:'mosaicsync:hydrate-missing-icons',shortcutIds:['missing'],force:true});
  const q=(await local.get(constants.LOCAL_ICON_RECOVERY_QUEUE_KEY))[constants.LOCAL_ICON_RECOVERY_QUEUE_KEY];
  assert.equal(result.hydrated,0); assert.equal(result.blockedByPermission,1); assert.equal(result.pending,1);
  assert.ok(q.items[0].nextAttemptAt > Date.now()+60*60*1000,'native miss should be deferred, not immediately due');
  assert.ok(alarms.has(constants.ICON_RECOVERY_ALARM),'bounded permission-free native retry should be durably scheduled');
  console.log(JSON.stringify({ok:true,pending:result.pending,nextAttemptAt:q.items[0].nextAttemptAt,alarm:alarms.get(constants.ICON_RECOVERY_ALARM)}));
}
else if (scenario === 'permission-regrant') {
  websiteAccess = false;
  const s=stateWith({personal:[shortcut('grant-me','https://grant-me.test/') ]}); await seedLocalState(s);
  const icon=tinyPng(64,64,5);
  const globe=tinyPng(32,32,7);
  fetchHandler=async url => {
    if(browserName==='chrome' && url.includes('_favicon/')) return responseBytes(globe,'image/png',url);
    if(url==='https://grant-me.test/favicon.ico') return responseBytes(icon,'image/png',url);
    throw new Error(`unexpected fetch ${url}`);
  };
  const blocked=await send({type:'mosaicsync:hydrate-missing-icons',shortcutIds:['grant-me'],force:true});
  let raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(Boolean(findCompactShortcut(raw,'grant-me').localImageAssetId),false);
  websiteAccess=true;
  for(const listener of events.onPermissionAdded.listeners) listener({origins:['https://*/*','http://*/*']});
  const deadline=Date.now()+2500;
  let item=null;
  while(Date.now()<deadline){
    await new Promise(r=>setTimeout(r,20));
    raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    item=findCompactShortcut(raw,'grant-me');
    if(item?.localImageAssetId) break;
  }
  assert.ok(item?.localImageAssetId,'permission re-grant must re-seed and recover the missing favicon');
  assert.equal(item.imageSourceKind,'favicon');
  console.log(JSON.stringify({ok:true,blocked:blocked.blockedByPermission||0,recovered:true}));
}
else if (scenario === 'permission-revoke-drops-quality') {
  websiteAccess = true;
  const recovered=shortcut('quality','https://quality.test/');
  recovered.image=`data:image/png;base64,${Buffer.from(tinyPng(32,32,6)).toString('base64')}`;
  recovered.imageSyncKind='device';
  recovered.imageSourceKind='favicon';
  recovered.imageSourceUrl='https://quality.test/favicon.ico';
  const s=stateWith({personal:[recovered]}); await seedLocalState(s);
  await local.set({
    [constants.LOCAL_ICON_RECOVERY_QUEUE_KEY]: {
      version: constants.ICON_RECOVERY_QUEUE_VERSION,
      updatedAt: Date.now(),
      items: [{id:'quality',url:'https://quality.test/',attempts:0,nextAttemptAt:Date.now()+60_000,qualityUpgrade:true,lastReason:'',lastAttemptAt:0}]
    }
  });
  websiteAccess=false;
  for(const listener of events.onPermissionRemoved.listeners) listener({origins:['https://*/*','http://*/*']});
  const deadline=Date.now()+1000;
  let q=null;
  while(Date.now()<deadline){
    await new Promise(r=>setTimeout(r,10));
    q=(await local.get(constants.LOCAL_ICON_RECOVERY_QUEUE_KEY))[constants.LOCAL_ICON_RECOVERY_QUEUE_KEY];
    if(!q || !(q.items||[]).some(item=>item.qualityUpgrade)) break;
  }
  assert.ok(!q || !(q.items||[]).some(item=>item.qualityUpgrade),'permission revoke must drop quality-only recovery work');
  console.log(JSON.stringify({ok:true,qualityPending:false}));
}

else if (scenario === 'sync-partial-ledger-no-repair') {
  websiteAccess=false;
  const localState=stateWith({personal:[shortcut('shared','https://local-partial.test/',100)]});
  await seedLocalState(localState,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready'});
  const remoteState=stateWith({personal:[shortcut('shared','https://remote-partial.test/',200)]});
  const remotePersonal=model.workspaceStateNormalized(remoteState,'personal');
  const records=model.flattenStateNormalized(remotePersonal,'remote-device');
  const settings=model.makeSettingsRecordNormalized(remotePersonal,'remote-device');
  const payload={version:constants.DEVICE_SNAPSHOT_SCHEMA_VERSION,records:[...records.values()],settings};
  const json=JSON.stringify(payload);
  const compressed=new Uint8Array(await new Response(new Blob([new TextEncoder().encode(json)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  const data=Buffer.from(compressed).toString('base64');
  const deviceId='remote-device';
  const deviceRootKey=`${constants.SYNC_DEVICE_SNAPSHOT_PREFIX}${encodeURIComponent(deviceId)}`;
  const deviceRoot={
    schemaVersion:constants.DEVICE_SNAPSHOT_SCHEMA_VERSION,kind:'device-snapshot',deviceId,commitId:'device-new',publishedAt:200,updatedAt:200,
    liveRecordCount:records.size,settingsModifiedAt:Number(settings.modifiedAt)||0,encoding:'gzip-base64',compressedBytes:compressed.length,jsonChars:json.length,data
  };
  // The atomic device snapshot is complete, but the compatibility shared ledger
  // advertises two live records while only one has arrived. This is the exact
  // partial-delivery shape where 1.26.17 must avoid repairing/republishing the
  // ledger until Firefox/Chrome finishes delivering it.
  const [onlyId,onlyRecord]=[...records.entries()][0];
  await sync.set({
    [deviceRootKey]:deviceRoot,
    [constants.SYNC_SETTINGS_KEY]:settings,
    [`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent(onlyId)}`]:onlyRecord,
    [constants.SYNC_DATASET_KEY]:{schemaVersion:constants.SYNC_SCHEMA_VERSION,kind:'dataset',updatedAt:200,liveRecordCount:2,settingsModifiedAt:Number(settings.modifiedAt)||0,commitId:'partial',originDeviceId:'remote-device'}
  });
  let syncWrites=0; const originalSet=sync.set.bind(sync); sync.set=async items=>{syncWrites+=1; return originalSet(items);};
  const result=await send({type:'mosaicsync:reconcile-now'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(findCompactShortcut(raw,'shared')?.url,'https://local-partial.test/','automatic reconciliation must preserve local state while the live shared ledger is partial');
  assert.equal(result?.sharedLedgerPending,true,'reconcile should report the incomplete compatibility ledger');
  assert.equal(syncWrites,0,'partial compatibility ledger must not be repaired/republished immediately');
  console.log(JSON.stringify({ok:true,sharedLedgerPending:true,syncWrites}));
}


else if (scenario === 'sync-1278-fresh-waits-for-work') {
  websiteAccess=false;
  const localWaiting=stateWith({personal:[shortcut('local-new','https://local-new.test/',300)],work:[]});
  await seedLocalState(localWaiting,{
    syncEnabled:true,syncInitialized:false,syncBootstrapMode:'await-remote',syncStatus:'waiting',
    lastAppliedSyncRevision:'',lastAppliedWorkSyncRevision:'',lastAppliedProfileSnapshotRevision:''
  });

  const remoteState=stateWith({
    personal:[shortcut('home-a','https://home-a.test/',200),shortcut('home-b','https://home-b.test/',200)],
    work:[shortcut('work-a','https://work-a.test/',200),shortcut('work-b','https://work-b.test/',200)]
  });
  const personal=model.workspaceStateNormalized(remoteState,'personal');
  const work=model.workspaceStateNormalized(remoteState,'work');
  const personalRecords=model.flattenStateNormalized(personal,'home-device');
  const workRecords=model.flattenStateNormalized(work,'home-device');
  const personalSettings=model.makeSettingsRecordNormalized(personal,'home-device');
  const workSettings=model.makeSettingsRecordNormalized(work,'home-device');
  const seed={};
  for(const [id,record] of personalRecords) seed[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent(id)}`]=record;
  seed[constants.SYNC_SETTINGS_KEY]=personalSettings;
  seed[constants.SYNC_DATASET_KEY]={
    schemaVersion:constants.SYNC_SCHEMA_VERSION,kind:'dataset',updatedAt:200,liveRecordCount:personalRecords.size,
    settingsModifiedAt:Number(personalSettings.modifiedAt)||0,commitId:'personal-complete',originDeviceId:'home-device'
  };
  const workPrefix=`${constants.SYNC_SPACE_PREFIX}work.`;
  const workEntries=[...workRecords.entries()];
  seed[`${workPrefix}settings`]=workSettings;
  seed[`${workPrefix}item.${encodeURIComponent(workEntries[0][0])}`]=workEntries[0][1];
  seed[`${workPrefix}dataset`]={
    schemaVersion:constants.SYNC_SCHEMA_VERSION,kind:'dataset',updatedAt:200,liveRecordCount:workRecords.size,
    settingsModifiedAt:Number(workSettings.modifiedAt)||0,commitId:'work-partial',originDeviceId:'home-device'
  };
  await sync.set(seed);

  let syncWrites=0; const originalSet=sync.set.bind(sync); sync.set=async items=>{syncWrites+=1; return originalSet(items);};
  const waiting=await send({type:'mosaicsync:wait-for-remote'});
  const waitingMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const waitingState=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(waitingMeta.syncInitialized,false,'Personal alone plus partial Work must not initialize the fresh profile');
  assert.equal(waitingMeta.syncStatus,'waiting');
  assert.equal(findCompactShortcut(waitingState,'local-new')?.url,'https://local-new.test/','local edit made while waiting must remain local');
  assert.equal(findCompactShortcut(waitingState,'work-a'),null,'partial Work must not be activated');
  assert.equal(syncWrites,0,'fresh incomplete profile must not publish its temporary local state');
  assert.equal(waiting?.pending,true);

  // Firefox finishes delivering the remaining Work record. The existing dataset
  // marker now becomes valid without needing a user Restore/Send action.
  await originalSet({[`${workPrefix}item.${encodeURIComponent(workEntries[1][0])}`]:workEntries[1][1]});
  const restored=await send({type:'mosaicsync:wait-for-remote'});
  const finalMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const finalState=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  for(const id of ['home-a','home-b','local-new','work-a','work-b']) assert.ok(findCompactShortcut(finalState,id),`missing merged shortcut ${id}`);
  assert.equal(finalMeta.syncInitialized,true);
  assert.equal(finalMeta.syncStatus,'ready');
  assert.ok(finalMeta.lastAppliedWorkSyncRevision,'Work revision must be recorded before ready');
  assert.ok(finalMeta.lastAppliedProfileSnapshotRevision,'completed bootstrap must publish/record a full profile safety generation');
  const ownRoot=(await latestDeviceSnapshotRoot(sync,'device-b')).root;
  assert.equal(ownRoot?.profileComplete,true,'fresh device should publish a full profile only after complete bootstrap');
  assert.equal(ownRoot?.chunkKeyMode,'generation','new complete-profile recovery snapshots use immutable generation roots');
  assert.ok(syncWrites>0,'after completeness is proven the merged local delta/profile may be published');
  console.log(JSON.stringify({ok:true,waiting:waitingMeta.syncStatus,final:finalMeta.syncStatus,syncWrites,restored:restored?.ok===true}));
}

else if (scenario === 'sync-12781-work-quota-protection') {
  websiteAccess=false;
  const initial=stateWith({
    personal:[shortcut('personal-a','https://personal-a.test/',100)],
    work:[shortcut('work-a','https://work-a.test/',100)]
  });
  await seedLocalState(initial,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off'});
  await send({type:'mosaicsync:set-sync-enabled',enabled:true});
  const boot=await send({type:'mosaicsync:bootstrap-local'});
  assert.equal(boot?.ok,true);
  let meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(meta.syncProfileProtection,'protected','initial complete profile snapshot should establish protection');
  assert.equal(meta.syncFastSnapshotFallback,false);

  const normalSet=sync.set.bind(sync);
  sync.set=async items=>{
    const keys=Object.keys(items||{});
    if(keys.some(key=>key.startsWith(`${constants.SYNC_DEVICE_SNAPSHOT_PREFIX}${encodeURIComponent('device-b')}`))){
      const error=new Error('simulated storage.sync quota exhaustion while publishing profile protection');
      error.name='QuotaExceededError';
      throw error;
    }
    return normalSet(items);
  };

  const edited=stateWith({
    personal:[shortcut('personal-a','https://personal-a.test/',100)],
    work:[shortcut('work-a','https://work-a.test/',100),shortcut('work-new','https://work-new.test/',400)]
  });
  const oldRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  await local.set({[constants.LOCAL_STATE_KEY]:edited});
  for(const listener of events.onStorageChanged.listeners){
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:oldRaw,newValue:edited}},'local');
  }
  // Runtime messages use the same serialized queue, so this waits until the
  // local-change publication has finished before inspecting metadata.
  const status=await send({type:'mosaicsync:get-sync-status'});
  meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const workItemKey=`${constants.SYNC_SPACE_PREFIX}work.item.${encodeURIComponent('work-new')}`;
  assert.ok((await sync.get(workItemKey))[workItemKey],'ordinary Work ledger must still synchronize');
  assert.equal(meta.syncStatus,'ready','ordinary Sync remains healthy when only the additional recovery copy cannot fit');
  assert.equal(meta.syncProfileProtection,'limited');
  assert.equal(meta.syncProfileProtectionReason,'quota');
  assert.equal(meta.syncFastSnapshotFallback,true,'existing localized warning must remain visible for a Work-only mutation');
  assert.equal(status?.recoveryProtection,'limited');
  assert.equal(status?.recoveryProtectionReason,'quota');
  assert.equal(status?.meta?.syncFastSnapshotFallback,true);
  console.log(JSON.stringify({ok:true,status:meta.syncStatus,protection:meta.syncProfileProtection,reason:meta.syncProfileProtectionReason,warning:meta.syncFastSnapshotFallback}));
}

else if (scenario === 'sync-12781-profile-root-quota-rollback') {
  websiteAccess=false;
  const initial=stateWith({
    personal:[shortcut('personal-a','https://personal-a.test/',100)],
    work:[shortcut('work-a','https://work-a.test/',100)]
  });
  await seedLocalState(initial,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off'});
  await send({type:'mosaicsync:set-sync-enabled',enabled:true});
  const boot=await send({type:'mosaicsync:bootstrap-local'});
  assert.equal(boot?.ok,true);
  const beforeSnapshot=await latestDeviceSnapshotRoot(sync,'device-b');
  const beforeRoot=beforeSnapshot.root;
  assert.equal(beforeRoot?.profileComplete,true);
  const beforeCommit=beforeRoot.commitId;

  const normalSet=sync.set.bind(sync);
  let newChunkWrites=0;
  let failedRootKey='';
  sync.set=async items=>{
    const entries=Object.entries(items||{});
    const newRoot=entries.find(([key,value])=>
      value?.kind==='device-snapshot-manifest' && value?.deviceId==='device-b' && value?.commitId!==beforeCommit && !key.includes('.chunk.')
    );
    if(newRoot){
      failedRootKey=newRoot[0];
      const error=new Error('simulated quota failure on immutable profile generation root');
      error.name='QuotaExceededError';
      throw error;
    }
    if(entries.some(([,value])=>value?.kind==='device-snapshot-chunk' && value?.deviceId==='device-b' && value?.commitId!==beforeCommit)) newChunkWrites += 1;
    return normalSet(items);
  };

  const edited=stateWith({
    personal:[shortcut('personal-a','https://personal-a.test/',100)],
    work:[shortcut('work-a','https://work-a.test/',100),shortcut('work-new','https://work-new.test/',500)]
  });
  const oldRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  await local.set({[constants.LOCAL_STATE_KEY]:edited});
  for(const listener of events.onStorageChanged.listeners){
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:oldRaw,newValue:edited}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});

  const afterSnapshot=await latestDeviceSnapshotRoot(sync,'device-b');
  assert.equal(afterSnapshot.root?.commitId,beforeCommit,'failed immutable root commit must leave the previous complete generation authoritative');
  assert.ok(newChunkWrites>0,'test must fail after at least one new-generation chunk write');
  assert.ok(failedRootKey,'test must intercept the attempted immutable generation root');
  const all=await sync.get(null);
  assert.equal(Object.keys(all).some(key=>key.startsWith(`${failedRootKey}.chunk.`)),false,'failed generation chunks must be cleaned up');
  const meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(meta.syncProfileProtection,'limited');
  assert.equal(meta.syncProfileProtectionReason,'quota');
  assert.equal(meta.syncFastSnapshotFallback,true);
  const workItemKey=`${constants.SYNC_SPACE_PREFIX}work.item.${encodeURIComponent('work-new')}`;
  assert.ok(all[workItemKey],'ordinary Work ledger must retain the edit despite safety-root failure');
  console.log(JSON.stringify({ok:true,beforeCommit,afterCommit:afterSnapshot.root?.commitId,newChunkWrites,protection:meta.syncProfileProtection}));
}

else if (scenario === 'sync-1307-foreground-single-flight') {
  const localState = stateWith({ personal:[shortcut('local','https://local.test/')] });
  await seedLocalState(localState, {
    syncEnabled:true, syncInitialized:true, syncStatus:'ready',
    lastAppliedSyncRevision:'', lastAppliedWorkSyncRevision:'',
    lastAppliedDeviceSnapshotRevision:'', lastAppliedProfileSnapshotRevision:''
  });
  const before = sync.stats.getAllCalls;
  const results = await Promise.all(Array.from({ length: 20 }, () => send({ type:'mosaicsync:reconcile-if-needed', reason:'foreground' })));
  const reads = sync.stats.getAllCalls - before;
  assert.equal(reads, 1, 'simultaneous foreground requests must share one background freshness read');
  assert.ok(results.every(result => result?.ok !== false));
  console.log(JSON.stringify({ok:true, requests:results.length, syncGetAllCalls:reads}));
}
else if (scenario === 'sync-1306-foreground-recovery') {
  websiteAccess=false;
  const localState=stateWith({personal:[shortcut('shared','https://local.test/',100)]});
  await seedLocalState(localState,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:old'});
  const remoteState=stateWith({personal:[shortcut('shared','https://remote.test/',500),shortcut('remote-new','https://remote-new.test/',500)]});
  await sync.set(remotePersonalEntries(remoteState,'remote-1306-foreground'));
  assert.equal(alarms.has(constants.SYNC_WATCH_ALARM),false,'fixture starts with no Sync watchdog alarm');
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(findCompactShortcut(raw,'shared')?.url,'https://remote.test/');
  assert.ok(findCompactShortcut(raw,'remote-new'),'foreground recovery must apply remote data even without storage.onChanged');
  const alarm=alarms.get(constants.SYNC_WATCH_ALARM);
  assert.equal(Number(alarm?.periodInMinutes),constants.SYNC_WATCH_PERIOD_MINUTES,'foreground recovery must self-heal the existing watchdog');
  const diag=(await local.get(constants.LOCAL_SYNC_DIAGNOSTICS_KEY))[constants.LOCAL_SYNC_DIAGNOSTICS_KEY];
  assert.equal(diag?.lastCheckReason,'foreground');
  assert.ok(Number(diag?.lastForegroundSyncCheckAt)>0);
  assert.equal(diag?.lastObservedSharedRevision,'commit:remote-1306-foreground');
  assert.equal((await sync.get(constants.LOCAL_SYNC_DIAGNOSTICS_KEY))[constants.LOCAL_SYNC_DIAGNOSTICS_KEY],undefined,'diagnostics must remain device-local');
  console.log(JSON.stringify({ok:true,recovered:true,alarmPeriod:alarm.periodInMinutes,reason:diag.lastCheckReason,outcome:diag.lastCheckOutcome,resultOk:result?.ok===true}));
}

else if (scenario === 'sync-1306-alarm-recovery') {
  websiteAccess=false;
  const localState=stateWith({personal:[shortcut('shared','https://local.test/',100)]});
  await seedLocalState(localState,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:old'});
  const remoteState=stateWith({personal:[shortcut('shared','https://alarm-remote.test/',500),shortcut('alarm-new','https://alarm-new.test/',500)]});
  await sync.set(remotePersonalEntries(remoteState,'remote-1306-alarm'));
  for(const listener of events.onAlarm.listeners) listener({name:constants.SYNC_WATCH_ALARM});
  await send({type:'mosaicsync:get-sync-status'}); // waits behind the alarm's serialized task
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(findCompactShortcut(raw,'shared')?.url,'https://alarm-remote.test/');
  assert.ok(findCompactShortcut(raw,'alarm-new'),'watchdog must recover remote data without a storage event');
  const diag=(await local.get(constants.LOCAL_SYNC_DIAGNOSTICS_KEY))[constants.LOCAL_SYNC_DIAGNOSTICS_KEY];
  assert.equal(diag?.lastCheckReason,'alarm');
  assert.ok(Number(diag?.lastSyncWatchCheckAt)>0);
  assert.equal(diag?.lastObservedSharedRevision,'commit:remote-1306-alarm');
  console.log(JSON.stringify({ok:true,recovered:true,reason:diag.lastCheckReason,outcome:diag.lastCheckOutcome}));
}

else if (scenario === 'sync-1306-local-edit-foreground-race') {
  websiteAccess=false;
  const originalLocal=stateWith({personal:[shortcut('shared','https://local.test/',100)]});
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:old'});
  const remoteState=stateWith({personal:[shortcut('shared','https://remote-race.test/',500),shortcut('remote-new','https://remote-new.test/',500)]});
  await sync.set(remotePersonalEntries(remoteState,'remote-1306-local-race'));

  const editedLocal=stateWith({personal:[shortcut('shared','https://local.test/',100),shortcut('local-new','https://local-new.test/',600)]});
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  const foreground=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.ok(findCompactShortcut(raw,'local-new'),'local edit racing foreground recovery must survive');
  assert.ok(findCompactShortcut(raw,'remote-new'),'remote edit must still arrive');
  assert.equal(findCompactShortcut(raw,'shared')?.url,'https://remote-race.test/','newer remote winner should still converge deterministically');
  console.log(JSON.stringify({ok:true,localSurvived:true,remoteArrived:true,resultOk:foreground?.ok===true}));
}

else if (scenario === 'sync-1306-work-publication-rebase') {
  websiteAccess=false;
  const originalLocal=stateWith({work:[shortcut('work-shared','https://work-local.test/',100)]});
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:personal-old',lastAppliedWorkSyncRevision:'commit:work-old'});
  const remoteState=stateWith({work:[shortcut('work-shared','https://work-remote.test/',500),shortcut('work-remote-new','https://work-remote-new.test/',500)]});
  await sync.set(remoteWorkEntries(remoteState,'remote-1306-work'));

  const editedLocal=stateWith({work:[shortcut('work-shared','https://work-local.test/',100),shortcut('work-local-new','https://work-local-new.test/',600)]});
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});
  const prefix=`${constants.SYNC_SPACE_PREFIX}work.`;
  const remoteShared=(await sync.get(`${prefix}item.${encodeURIComponent('work-shared')}`))[`${prefix}item.${encodeURIComponent('work-shared')}`];
  const localNew=(await sync.get(`${prefix}item.${encodeURIComponent('work-local-new')}`))[`${prefix}item.${encodeURIComponent('work-local-new')}`];
  const dataset=(await sync.get(`${prefix}dataset`))[`${prefix}dataset`];
  assert.equal(remoteShared?.url,'https://work-remote.test/','normal Work publication must not overwrite a newer delivered remote record');
  assert.ok(localNew,'the unrelated local Work addition must still publish');
  assert.equal(Number(dataset?.liveRecordCount),3,'Work commit marker must describe the post-write ledger including delivered remote records');
  console.log(JSON.stringify({ok:true,remotePreserved:true,localPublished:true,liveRecordCount:dataset.liveRecordCount}));
}

else if (scenario === 'sync-1306-multi-trigger-idempotent') {
  websiteAccess=false;
  const localState=stateWith({personal:[shortcut('shared','https://local.test/',100)]});
  await seedLocalState(localState,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:old'});
  const remoteState=stateWith({personal:[shortcut('shared','https://race-remote.test/',500),shortcut('race-new','https://race-new.test/',500)]});
  const entries=remotePersonalEntries(remoteState,'remote-1306-race');
  await sync.set(entries);
  for(const listener of events.onAlarm.listeners) listener({name:constants.SYNC_WATCH_ALARM});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.SYNC_DATASET_KEY]:{oldValue:undefined,newValue:entries[constants.SYNC_DATASET_KEY]}},'sync');
  }
  const foreground=send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  await foreground;
  await send({type:'mosaicsync:get-sync-status'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(findCompactShortcut(raw,'shared')?.url,'https://race-remote.test/');
  const ids=[];
  for(const item of raw?.spaces?.personal?.shortcuts||[]) {
    if(item?.type==='shortcut') ids.push(item.id);
    else if(item?.type==='folder') for(const child of item.items||[]) ids.push(child?.id);
  }
  assert.equal(ids.filter(id=>id==='race-new').length,1,'overlapping recovery triggers must not duplicate shortcuts');
  const diag=(await local.get(constants.LOCAL_SYNC_DIAGNOSTICS_KEY))[constants.LOCAL_SYNC_DIAGNOSTICS_KEY];
  assert.ok(Number(diag?.lastSyncStorageChangeEventAt)>0,'storage event must be recorded');
  assert.ok(Number(diag?.lastForegroundSyncCheckAt)>0,'foreground check must be recorded');
  assert.ok(Number(diag?.lastSyncWatchCheckAt)>0,'alarm check must be recorded');
  assert.equal((await sync.get(constants.LOCAL_SYNC_DIAGNOSTICS_KEY))[constants.LOCAL_SYNC_DIAGNOSTICS_KEY],undefined);
  console.log(JSON.stringify({ok:true,idempotent:true,count:ids.filter(id=>id==='race-new').length,lastReason:diag.lastCheckReason}));
}

else if (scenario === 'sync-1308-personal-mid-publication-evidence') {
  websiteAccess=false;
  const originalLocal=stateWith({personal:[shortcut('shared','https://local-old.test/',100)]});
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:initial'});
  const initialRemote=stateWith({personal:[shortcut('shared','https://remote-old.test/',100)]});
  await sync.set(remotePersonalEntries(initialRemote,'initial-1308'));

  const targetKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('shared')}`;
  const newerRemoteState=stateWith({personal:[shortcut('shared','https://remote-newer.test/',500)]});
  const newerRemoteRecord=remotePersonalEntries(newerRemoteState,'foreign-1308')[targetKey];
  const originalSet=sync.set.bind(sync);
  let injected=false;
  sync.set=async items => {
    const targetValue=items?.[targetKey];
    if (targetValue && !injected && Number(targetValue.modifiedAt) < 500) {
      injected=true;
      const previous=clone(sync.data.get(targetKey));
      sync.data.set(targetKey,clone(newerRemoteRecord));
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:previous,newValue:clone(newerRemoteRecord)}},'sync');
      }
    }
    const oldTarget=targetValue ? clone(sync.data.get(targetKey)) : undefined;
    await originalSet(items);
    if (targetValue) {
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:oldTarget,newValue:clone(targetValue)}},'sync');
      }
    }
  };

  const editedLocal=stateWith({personal:[shortcut('shared','https://local-mid.test/',200),shortcut('local-new','https://local-new.test/',300)]});
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});
  const finalShared=(await sync.get(targetKey))[targetKey];
  const localNewKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('local-new')}`;
  const finalLocalNew=(await sync.get(localNewKey))[localNewKey];
  const dataset=(await sync.get(constants.SYNC_DATASET_KEY))[constants.SYNC_DATASET_KEY];
  assert.equal(injected,true,'fixture must inject a newer same-key remote record between read and write');
  assert.equal(finalShared?.url,'https://remote-newer.test/','newer delivered same-key evidence must survive the racing local publication');
  assert.ok(finalLocalNew,'unrelated local record must still publish');
  assert.equal(Number(dataset?.liveRecordCount),2,'commit marker must describe the repaired post-write ledger');
  console.log(JSON.stringify({ok:true,injected,remoteWinner:finalShared?.url,localPublished:Boolean(finalLocalNew),liveRecordCount:dataset?.liveRecordCount}));
}

else if (scenario === 'sync-1308-work-mid-publication-evidence') {
  websiteAccess=false;
  const originalLocal=stateWith({work:[shortcut('work-shared','https://work-local-old.test/',100)]});
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:personal',lastAppliedWorkSyncRevision:'commit:work-initial'});
  const initialRemote=stateWith({work:[shortcut('work-shared','https://work-remote-old.test/',100)]});
  await sync.set(remoteWorkEntries(initialRemote,'work-initial-1308'));

  const prefix=`${constants.SYNC_SPACE_PREFIX}work.`;
  const targetKey=`${prefix}item.${encodeURIComponent('work-shared')}`;
  const newerRemoteState=stateWith({work:[shortcut('work-shared','https://work-remote-newer.test/',500)]});
  const newerRemoteRecord=remoteWorkEntries(newerRemoteState,'work-foreign-1308')[targetKey];
  const originalSet=sync.set.bind(sync);
  let injected=false;
  sync.set=async items => {
    const targetValue=items?.[targetKey];
    if (targetValue && !injected && Number(targetValue.modifiedAt) < 500) {
      injected=true;
      const previous=clone(sync.data.get(targetKey));
      sync.data.set(targetKey,clone(newerRemoteRecord));
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:previous,newValue:clone(newerRemoteRecord)}},'sync');
      }
    }
    const oldTarget=targetValue ? clone(sync.data.get(targetKey)) : undefined;
    await originalSet(items);
    if (targetValue) {
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:oldTarget,newValue:clone(targetValue)}},'sync');
      }
    }
  };

  const editedLocal=stateWith({work:[shortcut('work-shared','https://work-local-mid.test/',200),shortcut('work-local-new','https://work-local-new.test/',300)]});
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});
  const finalShared=(await sync.get(targetKey))[targetKey];
  const localNewKey=`${prefix}item.${encodeURIComponent('work-local-new')}`;
  const finalLocalNew=(await sync.get(localNewKey))[localNewKey];
  const dataset=(await sync.get(`${prefix}dataset`))[`${prefix}dataset`];
  assert.equal(injected,true,'fixture must inject a newer Work same-key remote record between read and write');
  assert.equal(finalShared?.url,'https://work-remote-newer.test/','newer delivered Work evidence must survive the racing local publication');
  assert.ok(finalLocalNew,'unrelated local Work record must still publish');
  assert.equal(Number(dataset?.liveRecordCount),2,'Work commit marker must describe the repaired post-write ledger');
  console.log(JSON.stringify({ok:true,injected,remoteWinner:finalShared?.url,localPublished:Boolean(finalLocalNew),liveRecordCount:dataset?.liveRecordCount}));
}

else if (scenario === 'sync-1308-single-flight-failure-recovery') {
  const localState=stateWith({personal:[shortcut('local','https://local.test/',100)]});
  await seedLocalState(localState,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready'});
  const originalGet=sync.get.bind(sync);
  let failOnce=true;
  sync.get=async keys => {
    if ((keys === null || keys === undefined) && failOnce) {
      failOnce=false;
      throw new Error('forced sync read failure');
    }
    return originalGet(keys);
  };
  const first=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const beforeSecond=sync.stats.getAllCalls;
  const second=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.equal(first?.ok,false,'first forced freshness check should fail through the serialized queue result');
  assert.notEqual(second?.ok,false,'a failed shared request must clear single-flight state so the next request can execute');
  assert.ok(sync.stats.getAllCalls > beforeSecond,'second request must perform a fresh storage.sync read');
  console.log(JSON.stringify({ok:true,firstFailed:first?.ok===false,secondRecovered:second?.ok!==false}));
}

else if (scenario === 'sync-1308-post-single-flight-freshness') {
  const localState=stateWith({personal:[shortcut('shared','https://local.test/',100)]});
  await seedLocalState(localState,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready'});
  const firstBatch=await Promise.all(Array.from({length:20},()=>send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'})));
  assert.ok(firstBatch.every(result=>result?.ok!==false));
  const readsAfterBatch=sync.stats.getAllCalls;
  const remoteState=stateWith({personal:[shortcut('shared','https://fresh-after-flight.test/',500)]});
  await sync.set(remotePersonalEntries(remoteState,'after-flight-1308'));
  const second=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.ok(sync.stats.getAllCalls > readsAfterBatch,'request after settled single-flight must perform a new freshness read');
  assert.equal(findCompactShortcut(raw,'shared')?.url,'https://fresh-after-flight.test/','newly delivered data after the shared request must be discoverable immediately');
  console.log(JSON.stringify({ok:true,firstRequests:firstBatch.length,newRead:true,recovered:second?.ok!==false}));
}

else if (scenario === 'sync-1309-personal-local-newer-than-evidence') {
  websiteAccess=false;
  const originalLocal=stateWith({personal:[shortcut('shared','https://local-old.test/',100)]});
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:initial'});
  const initialRemote=stateWith({personal:[shortcut('shared','https://remote-old.test/',100)]});
  await sync.set(remotePersonalEntries(initialRemote,'initial-1309-local-newer'));

  const targetKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('shared')}`;
  const deliveredRemoteState=stateWith({personal:[shortcut('shared','https://remote-mid.test/',500)]});
  const deliveredRemoteRecord=remotePersonalEntries(deliveredRemoteState,'foreign-1309-local-newer')[targetKey];
  const originalSet=sync.set.bind(sync);
  let injected=false;
  sync.set=async items => {
    const targetValue=items?.[targetKey];
    if (targetValue && !injected && Number(targetValue.modifiedAt) > 500) {
      injected=true;
      const previous=clone(sync.data.get(targetKey));
      sync.data.set(targetKey,clone(deliveredRemoteRecord));
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:previous,newValue:clone(deliveredRemoteRecord)}},'sync');
      }
    }
    const oldTarget=targetValue ? clone(sync.data.get(targetKey)) : undefined;
    await originalSet(items);
    if (targetValue) {
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:oldTarget,newValue:clone(targetValue)}},'sync');
      }
    }
  };

  const editedLocal=stateWith({personal:[shortcut('shared','https://local-newer.test/',600),shortcut('local-new','https://local-new.test/',700)]});
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});
  const finalShared=(await sync.get(targetKey))[targetKey];
  const dataset=(await sync.get(constants.SYNC_DATASET_KEY))[constants.SYNC_DATASET_KEY];
  assert.equal(injected,true,'fixture must inject an older-than-local same-key remote value during publication');
  assert.equal(finalShared?.url,'https://local-newer.test/','delivered evidence must never reintroduce an older remote record over a newer local winner');
  assert.equal(Number(dataset?.liveRecordCount),2);
  console.log(JSON.stringify({ok:true,injected,localWinner:finalShared?.url,liveRecordCount:dataset?.liveRecordCount}));
}

else if (scenario === 'sync-1309-personal-newer-remote-tombstone-evidence') {
  websiteAccess=false;
  const originalLocal=stateWith({personal:[shortcut('shared','https://local-old.test/',100)]});
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:initial'});
  const initialRemote=stateWith({personal:[shortcut('shared','https://remote-old.test/',100)]});
  await sync.set(remotePersonalEntries(initialRemote,'initial-1309-tombstone'));

  const targetKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('shared')}`;
  const deliveredTombstone=model.makeTombstone('shared','remote-device',500);
  const originalSet=sync.set.bind(sync);
  let injected=false;
  sync.set=async items => {
    const targetValue=items?.[targetKey];
    if (targetValue && !injected && targetValue.kind !== 'deleted' && Number(targetValue.modifiedAt) < 500) {
      injected=true;
      const previous=clone(sync.data.get(targetKey));
      sync.data.set(targetKey,clone(deliveredTombstone));
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:previous,newValue:clone(deliveredTombstone)}},'sync');
      }
    }
    const oldTarget=targetValue ? clone(sync.data.get(targetKey)) : undefined;
    await originalSet(items);
    if (targetValue) {
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:oldTarget,newValue:clone(targetValue)}},'sync');
      }
    }
  };

  const editedLocal=stateWith({personal:[shortcut('shared','https://local-mid.test/',200),shortcut('local-new','https://local-new.test/',300)]});
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});
  const finalShared=(await sync.get(targetKey))[targetKey];
  const localNewKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('local-new')}`;
  const finalLocalNew=(await sync.get(localNewKey))[localNewKey];
  const dataset=(await sync.get(constants.SYNC_DATASET_KEY))[constants.SYNC_DATASET_KEY];
  assert.equal(injected,true,'fixture must inject a newer remote tombstone during publication');
  assert.equal(finalShared?.kind,'deleted','a newer delivered tombstone must survive a racing older local live record');
  assert.ok(finalLocalNew,'unrelated local record must still publish while the tombstone wins');
  assert.equal(Number(dataset?.liveRecordCount),1,'tombstones are not live records in the repaired commit marker');
  console.log(JSON.stringify({ok:true,injected,tombstoneWinner:finalShared?.kind,localPublished:Boolean(finalLocalNew),liveRecordCount:dataset?.liveRecordCount}));
}

else if (scenario === 'sync-1309-personal-local-live-newer-than-tombstone-evidence') {
  websiteAccess=false;
  const originalLocal=stateWith({personal:[shortcut('shared','https://local-old.test/',100)]});
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:initial'});
  const initialRemote=stateWith({personal:[shortcut('shared','https://remote-old.test/',100)]});
  await sync.set(remotePersonalEntries(initialRemote,'initial-1309-local-live'));

  const targetKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('shared')}`;
  const deliveredTombstone=model.makeTombstone('shared','remote-device',500);
  const originalSet=sync.set.bind(sync);
  let injected=false;
  sync.set=async items => {
    const targetValue=items?.[targetKey];
    if (targetValue && !injected && targetValue.kind !== 'deleted' && Number(targetValue.modifiedAt) > 500) {
      injected=true;
      const previous=clone(sync.data.get(targetKey));
      sync.data.set(targetKey,clone(deliveredTombstone));
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:previous,newValue:clone(deliveredTombstone)}},'sync');
      }
    }
    const oldTarget=targetValue ? clone(sync.data.get(targetKey)) : undefined;
    await originalSet(items);
    if (targetValue) {
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:oldTarget,newValue:clone(targetValue)}},'sync');
      }
    }
  };

  const editedLocal=stateWith({personal:[shortcut('shared','https://local-live-newer.test/',600),shortcut('local-new','https://local-new.test/',700)]});
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});
  const finalShared=(await sync.get(targetKey))[targetKey];
  const dataset=(await sync.get(constants.SYNC_DATASET_KEY))[constants.SYNC_DATASET_KEY];
  assert.equal(injected,true,'fixture must inject an older remote tombstone during publication');
  assert.equal(finalShared?.kind,'deleted','an older tombstone still dominates a later ordinary edit unless an explicit newer cross-Space move revives the record');
  assert.equal(Number(dataset?.liveRecordCount),1);
  console.log(JSON.stringify({ok:true,injected,tombstoneWinner:finalShared?.kind,liveRecordCount:dataset?.liveRecordCount}));
}

else if (scenario === 'sync-1309-personal-settings-mid-publication-evidence') {
  websiteAccess=false;
  const base=stateWith({personal:[]});
  const originalWorkspace=model.workspaceStateNormalized(base,'personal');
  const originalLocal=model.replaceWorkspaceNormalized(base,'personal',{
    ...originalWorkspace,
    settings:{...originalWorkspace.settings,columns:8},
    settingsModifiedAt:100,
    updatedAt:100
  });
  await seedLocalState(originalLocal,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:initial'});
  await sync.set(remotePersonalEntries(originalLocal,'initial-1309-settings'));

  const targetKey=constants.SYNC_SETTINGS_KEY;
  const remoteWorkspace=model.workspaceStateNormalized(originalLocal,'personal');
  const newerRemoteState=model.stampSettingsMutationClocks(originalLocal, model.replaceWorkspaceNormalized(originalLocal,'personal',{
    ...remoteWorkspace,
    settings:{...remoteWorkspace.settings,columns:12},
    settingsModifiedAt:500,
    updatedAt:500
  }));
  const newerRemoteSettings=remotePersonalEntries(newerRemoteState,'foreign-1309-settings')[targetKey];
  const originalSet=sync.set.bind(sync);
  let injected=false;
  sync.set=async items => {
    const targetValue=items?.[targetKey];
    if (targetValue && !injected && Number(targetValue.modifiedAt) < 500) {
      injected=true;
      const previous=clone(sync.data.get(targetKey));
      sync.data.set(targetKey,clone(newerRemoteSettings));
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:previous,newValue:clone(newerRemoteSettings)}},'sync');
      }
    }
    const oldTarget=targetValue ? clone(sync.data.get(targetKey)) : undefined;
    await originalSet(items);
    if (targetValue) {
      for(const listener of events.onStorageChanged.listeners) {
        listener({[targetKey]:{oldValue:oldTarget,newValue:clone(targetValue)}},'sync');
      }
    }
  };

  const localWorkspace=model.workspaceStateNormalized(originalLocal,'personal');
  const editedLocal=model.stampSettingsMutationClocks(originalLocal, model.replaceWorkspaceNormalized(originalLocal,'personal',{
    ...localWorkspace,
    settings:{...localWorkspace.settings,columns:10},
    settingsModifiedAt:200,
    updatedAt:200
  }));
  await local.set({[constants.LOCAL_STATE_KEY]:editedLocal});
  for(const listener of events.onStorageChanged.listeners) {
    listener({[constants.LOCAL_STATE_KEY]:{oldValue:originalLocal,newValue:editedLocal}},'local');
  }
  await send({type:'mosaicsync:get-sync-status'});
  const finalSettings=(await sync.get(targetKey))[targetKey];
  const dataset=(await sync.get(constants.SYNC_DATASET_KEY))[constants.SYNC_DATASET_KEY];
  assert.equal(injected,true,'fixture must inject newer same-key settings during publication');
  assert.equal(Number(finalSettings?.settings?.columns),12,'newer delivered Settings evidence must survive the racing older local Settings write');
  assert.equal(Number(finalSettings?.modifiedAt),500);
  assert.equal(Number(dataset?.settingsModifiedAt),500,'commit marker must reflect the repaired Settings winner');
  console.log(JSON.stringify({ok:true,injected,columns:finalSettings?.settings?.columns,settingsModifiedAt:dataset?.settingsModifiedAt}));
}

else if (scenario === 'sync-13010-device-cache-reuse') {
  const items=[];
  for(let i=0;i<12;i++) items.push(shortcut(`p${i}`,`https://p${i}.cache.test/`,200+i));
  const workItems=[];
  for(let i=0;i<8;i++) workItems.push(shortcut(`w${i}`,`https://w${i}.cache.test/`,300+i));
  const base=stateWith({personal:items,work:workItems});
  const allEntries={};
  for(let index=0;index<8;index++){
    const fixture=await completeProfileSnapshotFixture(base,{deviceId:`cache-device-${index}`,commitId:`cache-g${index}`,publishedAt:1000+index});
    Object.assign(allEntries,fixture.entries);
  }
  await sync.set(allEntries);
  decompressionStreamCount=0;
  const first=await send({type:'mosaicsync:get-sync-status'});
  const afterFirst=decompressionStreamCount;
  const second=await send({type:'mosaicsync:get-sync-status'});
  const afterSecond=decompressionStreamCount;
  assert.equal(first?.remoteState,'complete');
  assert.equal(second?.remoteState,'complete');
  assert.equal(first?.remoteItems,second?.remoteItems,'cached read must preserve merged Personal+Work semantics');
  assert.equal(afterFirst,8,'first read must decode all eight retained device generations');
  assert.equal(afterSecond,8,'identical second read must reuse all eight verified generations');
  console.log(JSON.stringify({ok:true,afterFirst,afterSecond,remoteCommitId:second?.remoteCommitId,remoteItems:second?.remoteItems}));
}

else if (scenario === 'sync-13010-cache-incomplete-then-complete') {
  const base=stateWith({personal:[shortcut('p','https://p.cache.test/',200)],work:[shortcut('w','https://w.cache.test/',200)]});
  const fixture=await completeProfileSnapshotFixture(base,{deviceId:'incomplete-device',commitId:'incomplete-g',publishedAt:2000,chunkChars:24});
  assert.ok(fixture.parts.length>1,'fixture must be multi-chunk');
  const missingKey=`${fixture.rootKey}.chunk.${fixture.root.slot}.${fixture.parts.length-1}`;
  const missingValue=fixture.entries[missingKey];
  const partial={...fixture.entries}; delete partial[missingKey];
  await sync.set(partial);
  decompressionStreamCount=0;
  const incomplete=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,0,'incomplete generation must fail before gzip and cannot populate cache');
  assert.equal(incomplete?.remoteState,'partial');
  await sync.set({[missingKey]:missingValue});
  const complete=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,1,'later completion of the same generation must perform its first full decode');
  assert.equal(complete?.remoteState,'complete');
  await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,1,'completed generation must then be reusable');
  console.log(JSON.stringify({ok:true,decompressions:decompressionStreamCount,remoteState:complete?.remoteState}));
}

else if (scenario === 'sync-13010-cache-revalidates-current-bytes') {
  const base=stateWith({personal:[shortcut('p','https://p.cache.test/',200)],work:[shortcut('w','https://w.cache.test/',200)]});
  const fixture=await completeProfileSnapshotFixture(base,{deviceId:'corrupt-device',commitId:'corrupt-g',publishedAt:3000,chunkChars:64});
  await sync.set(fixture.entries);
  decompressionStreamCount=0;
  const first=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(first?.remoteState,'complete');
  assert.equal(decompressionStreamCount,1);
  const chunkKey=`${fixture.rootKey}.chunk.${fixture.root.slot}.0`;
  const chunk=clone(fixture.entries[chunkKey]);
  chunk.data=(chunk.data[0]==='A'?'B':'A')+chunk.data.slice(1);
  await sync.set({[chunkKey]:chunk});
  const corrupt=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,1,'changed compressed bytes must be rejected before a cache lookup can mask corruption');
  assert.equal(corrupt?.remoteState,'partial');
  await sync.set({[chunkKey]:fixture.entries[chunkKey]});
  const restored=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,1,'restoring identical verified bytes may safely reuse the prior complete decode');
  assert.equal(restored?.remoteState,'complete');
  console.log(JSON.stringify({ok:true,decompressions:decompressionStreamCount,corruptState:corrupt?.remoteState,restoredState:restored?.remoteState}));
}

else if (scenario === 'sync-13010-cache-previous-generation-fallback') {
  const oldState=stateWith({personal:[shortcut('old','https://old.cache.test/',200)],work:[shortcut('work-old','https://work-old.cache.test/',200)]});
  const currentState=stateWith({personal:[shortcut('new','https://new.cache.test/',500)],work:[shortcut('work-new','https://work-new.cache.test/',500)]});
  const oldFixture=await completeProfileSnapshotFixture(oldState,{deviceId:'fallback-device',commitId:'old-generation',slot:'a',publishedAt:4000,chunkChars:48});
  const currentFixture=await completeProfileSnapshotFixture(currentState,{deviceId:'fallback-device',commitId:'new-generation',slot:'b',publishedAt:5000,chunkChars:48,previousProfile:previousDescriptorForFixture(oldFixture.root)});
  const all={...oldFixture.entries,...currentFixture.entries};
  const missingCurrentKey=`${currentFixture.rootKey}.chunk.${currentFixture.root.slot}.${currentFixture.parts.length-1}`;
  const missingCurrentValue=all[missingCurrentKey];
  delete all[missingCurrentKey];
  // Both fixtures share one root key: restore the current root after merging the
  // old chunks so previousProfile is authoritative while current is torn.
  all[currentFixture.rootKey]=currentFixture.root;
  await sync.set(all);
  decompressionStreamCount=0;
  const fallback=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,1,'torn current generation must decode the previous complete slot once');
  assert.equal(fallback?.remoteCommitId,'old-generation');
  await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,1,'unchanged previous fallback should be cached');
  await sync.set({[missingCurrentKey]:missingCurrentValue});
  const current=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,2,'newly completed current generation must decode once rather than being blocked by cached previous data');
  assert.equal(current?.remoteCommitId,'new-generation');
  await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,2,'completed current generation should then reuse its cache entry');
  console.log(JSON.stringify({ok:true,decompressions:decompressionStreamCount,fallbackCommit:fallback?.remoteCommitId,currentCommit:current?.remoteCommitId}));
}

else if (scenario === 'sync-13010-cache-failures-never-cache') {
  const base=stateWith({personal:[shortcut('p','https://p.cache.test/',200)],work:[shortcut('w','https://w.cache.test/',200)]});
  const invalidFingerprint=await completeProfileSnapshotFixture(base,{deviceId:'invalid-record-device',commitId:'invalid-record-g',publishedAt:5500});
  invalidFingerprint.root.recordFingerprint='00000000';
  invalidFingerprint.entries[invalidFingerprint.rootKey]=invalidFingerprint.root;
  await sync.set(invalidFingerprint.entries);
  decompressionStreamCount=0;
  const firstInvalid=await send({type:'mosaicsync:get-sync-status'});
  const secondInvalid=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(firstInvalid?.remoteState,'partial');
  assert.equal(secondInvalid?.remoteState,'partial');
  assert.equal(decompressionStreamCount,2,'decoded-but-invalid record fingerprints must never populate the cache');

  await sync.clear();
  const malformed=await completeProfileSnapshotFixture(base,{deviceId:'invalid-gzip-device',commitId:'invalid-gzip-g',publishedAt:5600});
  const raw=Buffer.from('not-a-gzip-stream').toString('base64');
  const root={...malformed.root,compressedBytes:Buffer.byteLength('not-a-gzip-stream'),dataChars:raw.length,dataFingerprint:fnv1aForFixture(raw),parts:1};
  const chunkKey=`${malformed.rootKey}.chunk.${root.slot}.0`;
  await sync.set({
    [malformed.rootKey]:root,
    [chunkKey]:{schemaVersion:constants.DEVICE_SNAPSHOT_CHUNK_SCHEMA_VERSION,kind:'device-snapshot-chunk',deviceId:root.deviceId,commitId:root.commitId,slot:root.slot,index:0,total:1,data:raw}
  });
  decompressionStreamCount=0;
  const firstGzip=await send({type:'mosaicsync:get-sync-status'});
  const secondGzip=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(firstGzip?.remoteState,'partial');
  assert.equal(secondGzip?.remoteState,'partial');
  assert.equal(decompressionStreamCount,2,'malformed gzip generations must be retried rather than cached as a failure');

  await sync.clear();
  const legacyNoFingerprint=await completeProfileSnapshotFixture(base,{deviceId:'no-fingerprint-device',commitId:'no-fingerprint-g',publishedAt:5700});
  legacyNoFingerprint.root.dataFingerprint='';
  legacyNoFingerprint.entries[legacyNoFingerprint.rootKey]=legacyNoFingerprint.root;
  await sync.set(legacyNoFingerprint.entries);
  decompressionStreamCount=0;
  const firstLegacy=await send({type:'mosaicsync:get-sync-status'});
  const secondLegacy=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(firstLegacy?.remoteState,'complete','legacy compatible manifest without a data fingerprint remains readable');
  assert.equal(secondLegacy?.remoteState,'complete');
  assert.equal(decompressionStreamCount,2,'a generation without a verified compressed-data fingerprint must never enter the cache');
  console.log(JSON.stringify({ok:true,invalidFingerprintDecodes:2,invalidGzipDecodes:2,unfingerprintedDecodes:decompressionStreamCount}));
}

else if (scenario === 'sync-13010-cache-validation-metadata-miss') {
  const base=stateWith({personal:[shortcut('p','https://p.cache.test/',200)],work:[shortcut('w','https://w.cache.test/',200)]});
  const fixture=await completeProfileSnapshotFixture(base,{deviceId:'metadata-device',commitId:'metadata-g',publishedAt:6000});
  await sync.set(fixture.entries);
  decompressionStreamCount=0;
  const first=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(first?.remoteCommitId,'metadata-g');
  assert.equal(decompressionStreamCount,1);
  const changedRoot={...fixture.root,publishedAt:6001};
  await sync.set({[fixture.rootKey]:changedRoot});
  const second=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,2,'manifest metadata that changes decoded semantics must invalidate the cache even when compressed bytes match');
  assert.equal(second?.remoteCommitId,'metadata-g');

  const changedCommit='metadata-g2';
  const commitEntries={[fixture.rootKey]:{...changedRoot,commitId:changedCommit}};
  for(let index=0;index<fixture.parts.length;index++) {
    const key=`${fixture.rootKey}.chunk.${fixture.root.slot}.${index}`;
    commitEntries[key]={...fixture.entries[key],commitId:changedCommit};
  }
  await sync.set(commitEntries);
  const third=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,3,'a new generation identity must decode again even when payload bytes are unchanged');
  assert.equal(third?.remoteCommitId,changedCommit);
  await send({type:'mosaicsync:get-sync-status'});
  assert.equal(decompressionStreamCount,3);
  console.log(JSON.stringify({ok:true,decompressions:decompressionStreamCount,commitId:third?.remoteCommitId}));
}

else if (scenario === 'lifecycle-13012-false-install-preserves-complete') {
  const existingState=stateWith({
    personal:[shortcut('personal-kept','https://personal-kept.test/',400)],
    work:[shortcut('work-kept','https://work-kept.test/',450)],
    activeSpaceId:'work'
  });
  const existingMeta={
    ...constants.DEFAULT_META,
    deviceId:'device-preserved',
    syncEnabled:true,
    syncInitialized:true,
    syncBootstrapMode:'remote',
    syncStatus:'ready',
    lastSyncAt:123456,
    syncProfileProtection:'protected',
    syncProfileProtectionReason:'',
    onboardingCompleted:true,
    onboardingVersion:'1.30.10',
    syncWaitStartedAt:999,
    lastAppliedSyncRevision:'personal-rev',
    lastAppliedWorkSyncRevision:'work-rev',
    lastAppliedDeviceSnapshotRevision:'device-rev',
    lastAppliedProfileSnapshotRevision:'profile-rev',
    lastProfileSnapshotPublishedAt:777,
    lastRemoteReceiptAt:888,
    lastRemoteReceiptRevision:'receipt-rev',
    lastRemoteReceiptUpdatedAt:666,
    lastRemoteReceiptOriginDeviceId:'remote-device'
  };
  await local.set({
    [constants.LOCAL_STATE_KEY]:existingState,
    [constants.LOCAL_ACTIVE_SPACE_KEY]:'work',
    [constants.LOCAL_META_KEY]:existingMeta
  });
  const beforeState=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const beforeMeta=clone((await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY]);
  assert.equal(events.onInstalled.listeners.length,1);
  events.onInstalled.listeners[0]({reason:'install'});
  await send({type:'mosaicsync:get-sync-status'});
  const afterState=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const afterMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.deepEqual(model.normalizeState(afterState),model.normalizeState(beforeState),'an install-like lifecycle event must not replace the semantic existing layout');
  for (const key of [
    'deviceId','syncEnabled','syncInitialized','syncBootstrapMode','syncStatus','lastSyncAt',
    'syncProfileProtection','syncProfileProtectionReason','onboardingCompleted','onboardingVersion',
    'syncWaitStartedAt','lastAppliedSyncRevision','lastAppliedWorkSyncRevision',
    'lastAppliedDeviceSnapshotRevision','lastAppliedProfileSnapshotRevision','lastProfileSnapshotPublishedAt',
    'lastRemoteReceiptAt','lastRemoteReceiptRevision','lastRemoteReceiptUpdatedAt','lastRemoteReceiptOriginDeviceId'
  ]) assert.deepEqual(afterMeta[key],beforeMeta[key],`false install must preserve meta.${key}`);
  assert.equal(createdTabs.length,0,'completed onboarding must not be reopened by a false install event');
  console.log(JSON.stringify({ok:true,preserved:true,onboarding:afterMeta.onboardingCompleted,syncStatus:afterMeta.syncStatus}));
}

else if (scenario === 'lifecycle-13012-false-install-preserves-waiting') {
  const existingState=stateWith({personal:[shortcut('local-draft','https://draft.test/',300)]});
  await seedLocalState(existingState,{
    syncEnabled:true,
    syncInitialized:false,
    syncBootstrapMode:'remote',
    syncStatus:'waiting',
    onboardingCompleted:false,
    onboardingVersion:'',
    syncWaitStartedAt:424242,
    lastRemoteReceiptAt:313131,
    lastRemoteReceiptRevision:'partial-receipt'
  });
  const beforeMeta=clone((await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY]);
  events.onInstalled.listeners[0]({reason:'install'});
  await send({type:'mosaicsync:get-sync-status'});
  const afterMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const afterState=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.ok(findCompactShortcut(afterState,'local-draft'),'waiting local draft must survive an install-like recovery event');
  for (const key of ['syncEnabled','syncInitialized','syncBootstrapMode','syncStatus','syncWaitStartedAt','lastRemoteReceiptAt','lastRemoteReceiptRevision']) {
    assert.deepEqual(afterMeta[key],beforeMeta[key],`false install must preserve waiting meta.${key}`);
  }
  assert.equal(createdTabs.length,1,'incomplete onboarding may still foreground Welcome without resetting recovery state');
  console.log(JSON.stringify({ok:true,preservedWaiting:true,syncStatus:afterMeta.syncStatus,welcomeTabs:createdTabs.length}));
}

else if (scenario === 'lifecycle-13012-genuine-fresh-install-defaults') {
  assert.equal((await local.get(null))[constants.LOCAL_STATE_KEY],undefined);
  assert.equal((await local.get(null))[constants.LOCAL_META_KEY],undefined);
  events.onInstalled.listeners[0]({reason:'install'});
  await send({type:'mosaicsync:get-sync-status'});
  const state=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.ok(state && typeof state==='object','fresh install must materialize default local state');
  assert.equal(meta?.syncEnabled,false);
  assert.equal(meta?.syncInitialized,false);
  assert.equal(meta?.syncBootstrapMode,'none');
  assert.equal(meta?.syncStatus,'off');
  assert.equal(meta?.onboardingCompleted,false);
  assert.ok(typeof meta?.deviceId==='string' && meta.deviceId.length>0,'fresh install must receive a device id');
  assert.equal(createdTabs.length,1,'genuine fresh install must foreground Welcome');
  console.log(JSON.stringify({ok:true,fresh:true,syncStatus:meta.syncStatus,welcomeTabs:createdTabs.length}));
}

else if (scenario === 'lifecycle-13012-update-and-downgrade-preserve') {
  const existingState=stateWith({personal:[shortcut('kept','https://kept.test/',500)]});
  await seedLocalState(existingState,{
    syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',
    onboardingCompleted:true,onboardingVersion:'1.30.10',lastAppliedSyncRevision:'stable-rev'
  });
  const baselineState=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const baselineMeta=clone((await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY]);
  events.onInstalled.listeners[0]({reason:'update',previousVersion:'1.30.10'});
  await send({type:'mosaicsync:get-sync-status'});
  let currentState=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  let currentMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.deepEqual(model.normalizeState(currentState),model.normalizeState(baselineState),'normal update must preserve semantic local layout');
  for(const key of ['deviceId','syncEnabled','syncInitialized','syncBootstrapMode','syncStatus','onboardingCompleted','onboardingVersion','lastAppliedSyncRevision']) {
    assert.deepEqual(currentMeta[key],baselineMeta[key],`normal update must preserve meta.${key}`);
  }
  events.onInstalled.listeners[0]({reason:'update',previousVersion:'1.30.99'});
  await send({type:'mosaicsync:get-sync-status'});
  currentState=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  currentMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.deepEqual(model.normalizeState(currentState),model.normalizeState(baselineState),'downgrade/re-upgrade style update event must preserve semantic local layout');
  for(const key of ['deviceId','syncEnabled','syncInitialized','syncBootstrapMode','syncStatus','onboardingCompleted','onboardingVersion','lastAppliedSyncRevision']) {
    assert.deepEqual(currentMeta[key],baselineMeta[key],`downgrade/update must preserve meta.${key}`);
  }
  assert.equal(createdTabs.length,0,'completed onboarding must stay completed across update/downgrade events');
  console.log(JSON.stringify({ok:true,updatePreserved:true,downgradePreserved:true}));
}

else if (scenario === 'sync-loss-13013-single-survivor-recovers') {
  const base=stateWith({
    personal:[shortcut('keep','https://keep.test/',500),shortcut('delete-during-loss','https://delete-during-loss.test/',500)],
    work:[shortcut('work-keep','https://work-keep.test/',500)]
  });
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncBootstrapMode:'none',syncStatus:'ready',lastSyncAt:fakeNow-1000});
  const healthy={...remotePersonalEntries(base,'personal-healthy'),...remoteWorkEntries(base,'work-healthy')};
  const deletedKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('old-deleted')}`;
  healthy[deletedKey]={schemaVersion:constants.SYNC_SCHEMA_VERSION,kind:'deleted',id:'old-deleted',deletedAt:fakeNow-2000,modifiedAt:fakeNow-2000,deviceId:'remote-device'};
  await sync.set(healthy);
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  let continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity?.established,true,'healthy established device must record Sync continuity');
  assert.ok(continuity.personalTombstones.some(t=>t.id==='old-deleted'),'continuity must retain synchronized tombstones needed to prevent stale resurrection');

  const before=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const writesBefore=sync.stats.setCalls;
  await sync.clear();
  const first=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.equal(first?.reason,'remote-loss-quarantine');
  assert.equal(sync.stats.setCalls,writesBefore,'first empty observation must not immediately republish');
  assert.deepEqual(model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]),model.normalizeState(before),'quarantine must preserve the local profile');
  continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity.lossState,'quarantine');
  assert.ok(Number(continuity.recoveryEligibleAt)>fakeNow);
  assert.ok(alarms.has(constants.SYNC_RECOVERY_ALARM),'quarantine must persist a recovery wakeup');

  // A local edit made while the cloud is absent must remain local and must not
  // accidentally recreate the namespace before the quarantine expires.
  const edited=stateWith({
    personal:[shortcut('keep','https://keep.test/',500),shortcut('during-loss','https://during-loss.test/',700)],
    work:[shortcut('work-keep','https://work-keep.test/',500)]
  });
  const oldRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  await storageCore.writeLocalState(edited,{recordSyncMutation:true,baseState:oldRaw,baseStateIsCompact:true});
  const newRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const writesBeforeLocalEvent=sync.stats.setCalls;
  for(const listener of events.onStorageChanged.listeners) listener({[constants.LOCAL_STATE_KEY]:{oldValue:oldRaw,newValue:newRaw}},'local');
  await send({type:'mosaicsync:get-sync-status'});
  assert.equal(sync.stats.setCalls,writesBeforeLocalEvent,'local edits must be write-blocked during catastrophic-loss quarantine');

  fakeNow=Number(continuity.recoveryEligibleAt)+1;
  for(const listener of events.onAlarm.listeners) listener({name:constants.SYNC_RECOVERY_ALARM});
  const status=await send({type:'mosaicsync:get-sync-status'}); // flush the serialized recovery queue
  assert.equal(status.hasRemoteData,true,'surviving device must recreate a complete remote profile');
  const remote=await sync.get(null);
  assert.ok(remote[deletedKey]?.kind==='deleted','recovery must republish last-known-good tombstones');
  assert.ok(Object.values(remote).some(v=>v?.id==='during-loss' && v?.kind==='shortcut'),'local edits made during quarantine must be included in the recovered profile');
  assert.ok(Object.values(remote).some(v=>v?.id==='delete-during-loss' && v?.kind==='deleted'),'deletions made during quarantine must be replayed as tombstones after recovery');
  continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity.lossState,'none');
  assert.equal(continuity.established,true);
  assert.ok(Number(continuity.lastRecoveredAt)>0);
  const recoveryStatus=(await local.get(constants.LOCAL_SYNC_RECOVERY_STATUS_KEY))[constants.LOCAL_SYNC_RECOVERY_STATUS_KEY];
  assert.equal(recoveryStatus?.state,'restored');
  console.log(JSON.stringify({ok:true,recovered:true,remoteItems:status.remoteItems,tombstonePreserved:true,editPreserved:true,deletePreserved:true}));
}

else if (scenario === 'sync-loss-13013-upgrade-infers-established') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{
    syncEnabled:true,syncInitialized:true,syncBootstrapMode:'none',syncStatus:'ready',
    lastAppliedSyncRevision:'commit:old-personal',lastAppliedWorkSyncRevision:'commit:old-work',
    lastAppliedProfileSnapshotRevision:'profile:old',lastSyncAt:fakeNow-1000
  });
  assert.equal((await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY],undefined,'1.30.12-style profile must begin without the new continuity key');
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(result?.reason,'remote-loss-quarantine','upgrade must infer prior healthy participation instead of treating zero as a fresh install');
  assert.equal(continuity?.established,true);
  assert.equal(continuity?.lossState,'quarantine');
  assert.equal(sync.stats.setCalls,0,'migration guard must not publish before quarantine expires');
  console.log(JSON.stringify({ok:true,inferredEstablished:true,quarantined:true}));
}

else if (scenario === 'sync-loss-13013-fresh-empty-waits') {
  const fresh=stateWith();
  await seedLocalState(fresh,{syncEnabled:true,syncInitialized:false,syncBootstrapMode:'await-remote',syncStatus:'waiting',onboardingCompleted:false});
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  const recoveryStatus=(await local.get(constants.LOCAL_SYNC_RECOVERY_STATUS_KEY))[constants.LOCAL_SYNC_RECOVERY_STATUS_KEY];
  assert.equal(result?.pending,true);
  assert.equal(meta.syncBootstrapMode,'await-remote');
  assert.notEqual(continuity?.lossState,'quarantine','fresh device must not mistake an empty cloud for catastrophic loss');
  assert.equal(recoveryStatus,undefined);
  assert.equal(sync.stats.setCalls,0,'fresh waiting device must not publish');
  console.log(JSON.stringify({ok:true,freshWait:true,syncStatus:meta.syncStatus}));
}

else if (scenario === 'sync-loss-13013-transient-empty-cancels') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  const healthy={...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')};
  await sync.set(healthy);
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  await sync.clear();
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  let continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity.lossState,'quarantine');
  await sync.set(healthy);
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity.lossState,'none','valid data reappearing during quarantine must cancel recovery');
  const recoveryStatus=(await local.get(constants.LOCAL_SYNC_RECOVERY_STATUS_KEY))[constants.LOCAL_SYNC_RECOVERY_STATUS_KEY];
  assert.equal(recoveryStatus,undefined,'transient suspicion must remain silent to the user');
  assert.equal(Number(continuity.recoveryAttempts)||0,0,'cancelling transient loss must not manufacture a catastrophic recovery attempt');
  console.log(JSON.stringify({ok:true,cancelled:true,silent:true}));
}

else if (scenario === 'sync-1301843-full-quota-clear') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:Date.now()-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  const before=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);

  // Fill the real item-count boundary. The reset must retire enough old entries
  // to fit its sentinel while never passing through an empty namespace.
  const filler={};
  for(let index=sync.data.size;index<constants.SYNC_QUOTA_MAX_ITEMS;index+=1) {
    filler[`mosaicsync.test.filler.${index}`]={kind:'test-filler',index};
  }
  await sync.set(filler);
  assert.equal(sync.data.size,constants.SYNC_QUOTA_MAX_ITEMS);
  const normalSet=sync.set.bind(sync);
  sync.set=async items => {
    const keys=Object.keys(items||{});
    const additions=keys.filter(key=>!sync.data.has(key)).length;
    if (sync.data.size+additions>constants.SYNC_QUOTA_MAX_ITEMS) {
      sync.stats.setCalls += 1;
      const error=new Error('simulated storage.sync item quota exhaustion');
      error.name='QuotaExceededError';
      throw error;
    }
    return normalSet(items);
  };

  const cleared=await send({type:'mosaicsync:clear-sync-data'});
  const remote=await sync.get(null);
  const keys=Object.keys(remote);
  const after=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(cleared?.ok,true);
  assert.deepEqual(keys,[constants.SYNC_RESET_INTENT_KEY, constants.SYNC_RESET_EPOCH_KEY]);
  assert.deepEqual(model.normalizeState(after),model.normalizeState(before));
  assert.equal(meta.syncEnabled,true,'explicit clear must preserve the enabled Sync preference');
  assert.equal(meta.syncInitialized,false);
  assert.equal(meta.syncBootstrapMode,'await-remote');
  assert.equal(meta.syncStatus,'waiting');
  const setsAfterClear=sync.stats.setCalls;
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const afterWaitMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(afterWaitMeta.syncEnabled,true);
  assert.equal(afterWaitMeta.syncInitialized,false);
  assert.equal(afterWaitMeta.syncBootstrapMode,'await-remote');
  assert.equal(sync.stats.setCalls,setsAfterClear,'waiting initiator must not automatically republish over reset-intent');
  console.log(JSON.stringify({
    ok:true,
    cleared:true,
    localPreserved:true,
    onlyResetIntent:keys.length===2 && keys.includes(constants.SYNC_RESET_INTENT_KEY) && keys.includes(constants.SYNC_RESET_EPOCH_KEY),
    syncWaiting:meta.syncEnabled===true && meta.syncInitialized===false && meta.syncBootstrapMode==='await-remote',
    noAutoRepublish:sync.stats.setCalls===setsAfterClear,
    clearCalls:sync.stats.clearCalls
  }));
}


else if (scenario==='stage2f-legacy-current-epoch-preserves-unsynced') {
  // Device joined the post-reset epoch while on .69 (never saw reset-intent, continuity.lastResetEpoch=0),
  // is healthy and in sync, then upgrades to .70 with one unsynced local edit pending (journal + state).
  const E=Date.now()+100000;
  const cloudLayout=stateWith({personal:[shortcut('shared','https://shared.test/',4000)],work:[shortcut('w','https://w.test/',4000)]});
  await sync.set({...remotePersonalEntries(cloudLayout,'cp'),...remoteWorkEntries(cloudLayout,'cw')});
  await seedLocalState(cloudLayout,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});            // healthy, no marker yet (as on .69)
  const c0=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY]||{};
  // The same commits were published by the .71+ resetter WITH its stamp; a <=.69 client simply ignored the field.
  for (const key of [constants.SYNC_DATASET_KEY, `${constants.SYNC_SPACE_PREFIX}work.dataset`]) {
    const value=clone(sync.data.get(key)); value.resetEpoch=E; value.resetInitiatedByDevice='peer-a'; sync.data.set(key,value);
  }
  await sync.set({[constants.SYNC_RESET_EPOCH_KEY]:{schemaVersion:1,kind:'reset-epoch',epoch:E,initiatedByDevice:'peer-a',initiatedAt:Date.now()}}); // marker written by the .70 resetter earlier
  const edited=stateWith({personal:[shortcut('shared','https://shared.test/',4000),shortcut('unsynced-edit','https://unsynced.test/',6000)],work:[shortcut('w','https://w.test/',4000)]});
  await local.set({[constants.LOCAL_STATE_KEY]:clone(edited),[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:'unsynced',createdAt:Date.now(),before:clone(cloudLayout),after:clone(edited)}});
  const rs=[]; for(let i=0;i<4;i++){const r=await send({type:'mosaicsync:reconcile-if-needed',reason:i%2?'alarm':'foreground'}); rs.push(r?.reason||(r?.ok?'ok':'fail'));}
  const st=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const c=await sync.get(null);
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  const result={ok:rs[0]!=='intentional-remote-reset' && st.spaces.personal.shortcuts.some(x=>x.id==='unsynced-edit') &&
    !!c[`${constants.SYNC_ITEM_PREFIX}unsynced-edit`] && Number(continuity.lastResetEpoch)===E,
    scenario,continuityEstablishedBefore:!!c0.established,lastResetEpochBefore:c0.lastResetEpoch||0,checks:rs,
    localHasUnsyncedEdit:st.spaces.personal.shortcuts.some(x=>x.id==='unsynced-edit'),
    cloudHasUnsyncedEdit:!!c[`${constants.SYNC_ITEM_PREFIX}unsynced-edit`],epochAdopted:Number(continuity.lastResetEpoch)===E};
  console.log(JSON.stringify(result));
}

else if (scenario==='stage2f-legacy-matching-ids-new-epoch-resets') {
  // Matching IDs alone must NOT authorize adoption: this initialized device
  // really missed a peer reset, and both IDs were republished with new content.
  const E=Date.now()+100000;
  const old=stateWith({personal:[shortcut('shared','https://old.test/',9000)],work:[shortcut('w','https://old-work.test/',9000)]});
  const fresh=stateWith({personal:[shortcut('shared','https://new.test/',5000)],work:[shortcut('w','https://new-work.test/',5000)]});
  await seedLocalState(old,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await sync.set({...remotePersonalEntries(old,'before-p'),...remoteWorkEntries(old,'before-w')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const core=stampResetEpoch({...remotePersonalEntries(fresh,'after-p','peer-a'),...remoteWorkEntries(fresh,'after-w','peer-a')},E,'peer-a');
  for(const key of [...sync.data.keys()]) if(!(key in core)) sync.data.delete(key);
  for(const [key,value] of Object.entries(core)) sync.data.set(key,clone(value));
  sync.data.set(constants.SYNC_RESET_EPOCH_KEY,{schemaVersion:1,kind:'reset-epoch',epoch:E,initiatedByDevice:'peer-a',initiatedAt:Date.now()});
  const beforeSets=sync.stats.setCalls;
  const observed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const waiting=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const noWritesBeforeJoin=sync.stats.setCalls===beforeSets;
  const joined=await send({type:'mosaicsync:wait-for-remote'});
  const st=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const persisted=st.spaces.personal.shortcuts.find(x=>x.id==='shared')?.url==='https://new.test/' &&
    st.spaces.work.shortcuts.find(x=>x.id==='w')?.url==='https://new-work.test/';
  console.log(JSON.stringify({ok:observed.reason==='intentional-remote-reset'&&waiting.syncBootstrapMode==='await-remote'&&
    noWritesBeforeJoin&&joined.ok&&persisted,observed:observed.reason,joined:joined.ok,persisted}));
}

else if (['stage2f-offline-reset-entirely-missed','stage2f-offline-reset-pending-edit','stage2f-reset-arrives-between-probe-and-full'].includes(scenario)) {
  const old=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500)],work:[shortcut('old-work','https://old-work.test/',500)]});
  const replacement=stateWith({personal:[shortcut('new-only','https://new-only.test/',5000)],work:[shortcut('new-work','https://new-work.test/',5000)]});
  await seedLocalState(old,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await sync.set({...remotePersonalEntries(old,'old-p'),...remoteWorkEntries(old,'old-w')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  let before=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(before.established,true);
  const marker={schemaVersion:1,kind:'reset-epoch',epoch:Date.now()+100000,initiatedByDevice:'peer-a',initiatedAt:Date.now()};
  // Simulate server-side Sync state changing while this browser is offline:
  // NONE of the intermediate reset-intent or replacement events are delivered.
  sync.data.clear();
  for(const [key,value] of Object.entries(stampResetEpoch({...remotePersonalEntries(replacement,'new-p'),...remoteWorkEntries(replacement,'new-w')},marker.epoch,'peer-a'))) sync.data.set(key,clone(value));
  sync.data.set(constants.SYNC_RESET_EPOCH_KEY,marker);
  if (scenario === 'stage2f-reset-arrives-between-probe-and-full') {
    const normalGet=sync.get.bind(sync);
    let once=true;
    sync.get=async keys=> {
      if (once && Array.isArray(keys) && keys.includes(constants.SYNC_RESET_EPOCH_KEY)) {
        once=false;
        const result=await normalGet(keys);
        delete result[constants.SYNC_RESET_EPOCH_KEY];
        return result;
      }
      return normalGet(keys);
    };
  }
  if (scenario === 'stage2f-offline-reset-pending-edit') {
    // Force a pending write that would publish an old-world shortcut unless
    // epoch authority is tested before replaying local durability journals.
    const after=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500),shortcut('stray','https://stray.test/',900)],work:[shortcut('old-work','https://old-work.test/',500)]});
    await local.set({[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:'old-world',before:old,after}});
  }
  const beforeSets=sync.stats.setCalls;
  const observed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const waiting=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(observed.reason,'intentional-remote-reset','offline survivor must observe persistent marker');
  assert.equal(waiting.syncInitialized,false);
  assert.equal(waiting.syncBootstrapMode,'await-remote');
  assert.equal(sync.stats.setCalls,beforeSets,'offline survivor cannot rewrite new epoch');
  assert.ok(sync.data.has(constants.SYNC_RESET_EPOCH_KEY));
  const joined=await send({type:'mosaicsync:wait-for-remote'});
  const received=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const fresh=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(joined.ok,true);
  assert.equal(fresh.syncInitialized,true);
  assert.equal(continuity.lastResetEpoch,marker.epoch);
  assert.deepEqual(received.spaces.personal.shortcuts.map(x=>x.id),['new-only']);
  assert.deepEqual(received.spaces.work.shortcuts.map(x=>x.id),['new-work']);
  const next=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.notEqual(next.reason,'intentional-remote-reset','joining epoch must not reset again');
  const cloud=await sync.get(null);
  assert.ok(!Object.keys(cloud).some(k=>k.includes('obsolete')||k.includes('old-work')||k.includes('stray')));
  console.log(JSON.stringify({ok:true,guarded:true,notRearmed:true,epochRetained:true,ready:true}));
}

else if (scenario === 'sync-loss-13013-intentional-reset-is-nonzero') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const before=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const cleared=await send({type:'mosaicsync:clear-sync-data'});
  const remote=await sync.get(null);
  const keys=Object.keys(remote);
  assert.deepEqual(keys,[constants.SYNC_RESET_INTENT_KEY, constants.SYNC_RESET_EPOCH_KEY],'intentional clear must leave a reset sentinel and durable epoch');
  assert.ok(await sync.getBytesInUse(null)>0,'intentional clear must never create a 0-byte namespace');
  assert.ok(Number(remote[constants.SYNC_RESET_INTENT_KEY]?.epoch)>0);
  assert.deepEqual(model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]),model.normalizeState(before),'clearing cloud copy must preserve local profile');
  let continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity.established,false);
  assert.ok(Number(continuity.lastResetEpoch)>0);
  assert.equal(cleared.meta.syncEnabled,true);
  assert.equal(cleared.meta.syncInitialized,false);
  assert.equal(cleared.meta.syncBootstrapMode,'await-remote');

  // Model another established device observing the reset marker: it must
  // preserve its local profile, stay safely enrolled in await-remote mode, and
  // never resurrect the cloud while the explicit reset sentinel remains.
  await local.set({
    [constants.LOCAL_META_KEY]:{...cleared.meta,syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-100},
    [constants.LOCAL_SYNC_CONTINUITY_KEY]:{...continuity,established:true,lastResetEpoch:0,lossState:'none',lastHealthyAt:fakeNow-100}
  });
  const setsBefore=sync.stats.setCalls;
  const observed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const observerMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(observed.reason,'intentional-remote-reset');
  assert.equal(observerMeta.syncEnabled,true,'observer must remain enrolled without becoming a recovery publisher');
  assert.equal(observerMeta.syncInitialized,false);
  assert.equal(observerMeta.syncBootstrapMode,'await-remote');
  assert.equal(sync.stats.setCalls,setsBefore,'observer must not write over the reset sentinel');

  // A later explicit local-source choice is allowed to supersede the reset, but
  // the marker must disappear only after a complete Personal+Work publication.
  const republished=await send({type:'mosaicsync:bootstrap-local'});
  assert.equal(republished?.ok,true);
  const afterRepublish=await sync.get(null);
  assert.equal(afterRepublish[constants.SYNC_RESET_INTENT_KEY],undefined,'successful explicit local bootstrap must retire the reset sentinel');
  const status=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(status.hasRemoteData,true,'explicit local bootstrap after reset must create a complete synchronized profile');
  console.log(JSON.stringify({ok:true,nonzeroReset:true,observerRespected:true,republishedAfterReset:true,remainingBytes:await sync.getBytesInUse(null)}));
}

else if (scenario === 'sync-loss-13013-recovery-failure-preserves-local') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  const healthy={...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')};
  await sync.set(healthy);
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const before=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  await sync.clear();
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});

  const originalSet=sync.set.bind(sync);
  sync.set=async () => { sync.stats.setCalls += 1; throw new Error('injected recovery write failure'); };
  for(let attempt=1; attempt<=constants.SYNC_RECOVERY_MAX_ATTEMPTS; attempt+=1){
    let continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
    fakeNow=Number(continuity.recoveryEligibleAt)+1;
    for(const listener of events.onAlarm.listeners) listener({name:constants.SYNC_RECOVERY_ALARM});
    await send({type:'mosaicsync:get-sync-status'});
  }
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  const meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const recoveryStatus=(await local.get(constants.LOCAL_SYNC_RECOVERY_STATUS_KEY))[constants.LOCAL_SYNC_RECOVERY_STATUS_KEY];
  assert.equal(continuity.lossState,'failed');
  assert.equal(continuity.recoveryAttempts,constants.SYNC_RECOVERY_MAX_ATTEMPTS);
  assert.equal(meta.syncStatus,'error');
  assert.match(meta.lastSyncError,/local profile is still safe/i);
  assert.equal(recoveryStatus?.state,'failed');
  assert.deepEqual(model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]),model.normalizeState(before),'exhausted recovery must never damage the local profile');
  sync.set=originalSet;
  console.log(JSON.stringify({ok:true,failedSafely:true,attempts:continuity.recoveryAttempts,localPreserved:true}));
}

else if (scenario === 'sync-loss-13013-partial-nonzero-does-not-recover') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  await sync.clear();
  const settings=model.makeSettingsRecordNormalized(model.workspaceStateNormalized(base,'personal'),'remote-device');
  await sync.set({[constants.SYNC_SETTINGS_KEY]:settings});
  const setsBefore=sync.stats.setCalls;
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity.lossState,'none','non-zero partial/corrupt delivery must stay in existing torn-delivery handling');
  assert.equal(sync.stats.setCalls,setsBefore,'partial non-zero remote must not trigger catastrophic recovery publication');
  assert.notEqual(result?.reason,'remote-loss-quarantine');
  console.log(JSON.stringify({ok:true,partialStayedPartial:true,noRecovery:true}));
}

else if (scenario === 'sync-loss-13014-zero-double-check') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  const healthy={...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')};
  await sync.set(healthy);
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const setsBefore=sync.stats.setCalls;
  sync.getBytesInUse=async()=>0; // simulate a transient quota/API false zero
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.notEqual(continuity?.lossState,'quarantine','non-empty namespace must defeat a false getBytesInUse zero');
  assert.notEqual(result?.reason,'remote-loss-quarantine');
  assert.equal(sync.stats.setCalls,setsBefore,'double-check must not publish or mutate remote data');
  console.log(JSON.stringify({ok:true,doubleChecked:true,falseZeroIgnored:true}));
}

else if (scenario === 'sync-loss-13014-startup-warmup') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  await sync.clear();
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  let continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  const oldEligible=Number(continuity.recoveryEligibleAt);
  fakeNow=oldEligible+(3*60*60*1000);
  const setsBefore=sync.stats.setCalls;
  for(const listener of events.onStartup.listeners) listener();
  await send({type:'mosaicsync:get-sync-status'}); // flush startup queue
  continuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(continuity.lossState,'quarantine');
  assert.ok(Number(continuity.recoveryEligibleAt)>=fakeNow+constants.SYNC_RECOVERY_STARTUP_WARMUP_MS,
    'browser restart must grant Firefox Sync a fresh warm-up window before recovery');
  assert.equal(sync.stats.setCalls,setsBefore,'expired quarantine from a previous session must not publish immediately on startup');
  console.log(JSON.stringify({ok:true,startupWarmup:true,recoveryEligibleAt:continuity.recoveryEligibleAt}));
}

else if (scenario === 'stage2e-remote-reset-deletion-evidence') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const tombstone=model.makeTombstone('reused','device-b',fakeNow-1000);
  const beforeMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  await local.set({
    [constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY]:{personal:{reused:tombstone}},
    [constants.LOCAL_META_KEY]:{...beforeMeta,syncDeletionEvidencePresent:true}
  });
  await sync.clear();
  const epoch=fakeNow+100;
  await sync.set({[constants.SYNC_RESET_INTENT_KEY]:{schemaVersion:constants.SYNC_RESET_INTENT_SCHEMA_VERSION,kind:'reset-intent',epoch,initiatedByDevice:'peer-reset-device',initiatedAt:fakeNow}});
  const observed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.equal(observed.reason,'intentional-remote-reset');
  const afterResetMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const afterResetEvidence=(await local.get(constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY))[constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY];
  const replacement=stateWith({personal:[shortcut('reused','https://new.example.test/',900)],work:[shortcut('work-new','https://work-new.test/',900)]});
  await sync.clear();
  await sync.set({...remotePersonalEntries(replacement,'p2'),...remoteWorkEntries(replacement,'w2')});
  const rejoined=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const afterJoinMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const afterJoinEvidence=(await local.get(constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY))[constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY];
  const afterJoinState=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  // Deliver a post-reset partial update to the new shortcut, without its marker.
  // The previous-epoch journal must never overwrite the new epoch's live record.
  const key=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('reused')}`;
  const beforeTorn=(await sync.get(key))[key];
  await sync.set({[key]:{...beforeTorn,title:'post-reset-new-edit',modifiedAt:fakeNow+300}});
  const tornResult=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const afterTorn=(await sync.get(key))[key];
  console.log(JSON.stringify({
    ok:true,resetObserved:observed.reason,postResetInitialized:afterJoinMeta.syncInitialized,
    journalRetainedAfterReset:Boolean(afterResetEvidence?.personal?.reused),
    journalRetainedAfterRejoin:Boolean(afterJoinEvidence?.personal?.reused),
    presenceBitAfterReset:afterResetMeta.syncDeletionEvidencePresent,
    presenceBitAfterRejoin:afterJoinMeta.syncDeletionEvidencePresent,
    replacementVisible:afterJoinState.spaces.personal.shortcuts.some(item=>item.id==='reused'),
    tornResult:tornResult?.reason||'',postResetCloudKind:afterTorn?.kind,postResetCloudTitle:afterTorn?.title,
    rejoinReason:rejoined?.reason||''
  }));
}

else if (scenario === 'stage2e-remote-reset-atomic-failure' || scenario === 'stage2e-remote-reset-pending-failure' || scenario === 'stage2e-remote-reset-ambiguous-replay') {
  const base=stateWith({personal:[shortcut('old','https://old.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const beforeMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const tombstone=model.makeTombstone('reused','device-b',fakeNow-1000);
  await local.set({
    [constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY]:{personal:{reused:tombstone}},
    [constants.LOCAL_META_KEY]:{...beforeMeta,syncDeletionEvidencePresent:true}
  });
  await sync.clear();
  await sync.set({[constants.SYNC_RESET_INTENT_KEY]:{
    schemaVersion:constants.SYNC_RESET_INTENT_SCHEMA_VERSION,kind:'reset-intent',
    epoch:fakeNow+100,initiatedByDevice:'peer-reset-device',initiatedAt:fakeNow
  }});
  const atomicFailure=scenario === 'stage2e-remote-reset-atomic-failure' || scenario === 'stage2e-remote-reset-ambiguous-replay';
  if (scenario === 'stage2e-remote-reset-ambiguous-replay') {
    const edited=stateWith({personal:[shortcut('old','https://old.test/',500),shortcut('obsolete','https://obsolete.test/',600)],work:[shortcut('work','https://work.test/',500)]});
    await local.set({[constants.LOCAL_STATE_KEY]:clone(edited),[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{
      schemaVersion:1,journalId:'old-epoch-pending',createdAt:fakeNow-100,before:clone(base),after:clone(edited)
    }});
  }
  if (atomicFailure) {
    const normalSet=local.set.bind(local);
    let injected=false;
    local.set=async items=>{
      if (!injected && Object.hasOwn(items||{}, constants.LOCAL_META_KEY) &&
          Object.hasOwn(items||{}, constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY)) {
        injected=true;
        // Simulate an ambiguous successful commit: durable keys change but the
        // storage API reports rejection after writing them.
        if (scenario === 'stage2e-remote-reset-ambiguous-replay') await normalSet(items);
        throw new Error('simulated atomic reset storage.local.set failure');
      }
      return normalSet(items);
    };
  } else {
    await local.set({[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{
      schemaVersion:1,journalId:'old-epoch-pending',createdAt:fakeNow-100,before:clone(base),after:clone(base)
    }});
    local.failNextRemoveKeys.add(constants.LOCAL_PENDING_SYNC_MUTATION_KEY);
  }
  const cloudWritesBefore=sync.stats.setCalls;
  const failed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const heldMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const heldEvidence=(await local.get(constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY))[constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY];
  const heldPending=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  if (scenario === 'stage2e-remote-reset-ambiguous-replay') {
    assert.equal(failed?.ok,false,'reported storage rejection is still surfaced');
    assert.equal(heldMeta.syncInitialized,false,'ambiguous commit already switched to reset-waiting authority');
    assert.equal(heldMeta.syncBootstrapMode,'await-remote');
    assert.equal(heldMeta.syncDeletionEvidencePresent,false);
    assert.equal(Boolean(heldEvidence?.personal?.reused),false);
    assert.equal(heldPending?.journalId,'old-epoch-pending','the old rollback path reinstates the obsolete pending journal');
    // A New Tab edit while the reset observer is waiting changes the local
    // profile signature, so bootstrap cannot acknowledge the old journal as
    // pendingAtStart. The new epoch must explicitly retire it BEFORE rejoin.
    const duringWait=stateWith({personal:[shortcut('old','https://old.test/',500),shortcut('during-wait','https://wait.test/',750)],work:[shortcut('work','https://work.test/',500)]});
    await local.set({[constants.LOCAL_STATE_KEY]:duringWait});
    const replacement=stateWith({personal:[shortcut('new','https://new.test/',950)],work:[shortcut('work-new','https://work-new.test/',950)]});
    await sync.clear();
    await sync.set({...remotePersonalEntries(replacement,'p2'),...remoteWorkEntries(replacement,'w2')});
    const bootstrap=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
    assert.equal(bootstrap?.ok,true,'valid new epoch must rejoin normally');
    const afterJoinPending=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
    assert.equal(afterJoinPending,undefined,'rejoin must retire previous-epoch pending mutations, even when signature changed');
    const replay=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
    assert.equal(replay?.ok,true);
    const cloud=await sync.get(null);
    assert.equal(cloud[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('obsolete')}`],undefined,'obsolete previous-epoch addition must not be republished');
    assert.equal(cloud[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('old')}`],undefined,'old previous-epoch shortcut must not be republished');
    console.log(JSON.stringify({ok:true,ambiguousWriteObserved:true,staleJournalDiscarded:true,rejoinSucceeded:true,oldCloudRecordsNotResurrected:true}));
    process.exit(0);
  }
  assert.equal(failed?.ok,false,'storage failure must not report reset success');
  assert.equal(heldMeta.syncInitialized,true,'failed reset cleanup must not transition to the new authority');
  assert.equal(heldMeta.syncDeletionEvidencePresent,true,'failed reset cleanup must retain previous meta authority');
  assert.ok(heldEvidence?.personal?.reused,'failed reset cleanup must preserve previous deletion journal');
  if (!atomicFailure) assert.equal(heldPending?.journalId,'old-epoch-pending','failed pending cleanup must retain retry authority');
  assert.equal(sync.stats.setCalls,cloudWritesBefore,'failed reset cleanup must not publish obsolete shortcuts');
  const retried=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const readyMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const readyEvidence=(await local.get(constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY))[constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY];
  const readyPending=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(retried?.reason,'intentional-remote-reset');
  assert.equal(readyMeta.syncInitialized,false);
  assert.equal(readyMeta.syncDeletionEvidencePresent,false);
  assert.equal(Boolean(readyEvidence?.personal?.reused),false);
  assert.equal(readyPending,undefined,'successful reset retry removes old pending authority');
  assert.equal((await sync.get(constants.SYNC_RESET_INTENT_KEY))[constants.SYNC_RESET_INTENT_KEY]?.kind,'reset-intent');
  console.log(JSON.stringify({ok:true,variant:atomicFailure?'atomic-set-failure':'pending-remove-failure',failedClosed:true,retrySucceeded:true,oldEvidenceRetired:true}));
}

else if (scenario === 'stage2e-bootstrap-local-ambiguous') {
  // Ambiguous reset commit restores an old journal; user edits while waiting; then chooses "Use this device".
  const base=stateWith({personal:[shortcut('old','https://old.test/',500),shortcut('gone','https://gone.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  await sync.clear();
  await sync.set({[constants.SYNC_RESET_INTENT_KEY]:{schemaVersion:constants.SYNC_RESET_INTENT_SCHEMA_VERSION,kind:'reset-intent',epoch:fakeNow+100,initiatedByDevice:'peer-reset-device',initiatedAt:fakeNow}});
  // Old-epoch journal: adds 'obsolete', deletes 'gone'.
  const edited=stateWith({personal:[shortcut('old','https://old.test/',500),shortcut('obsolete','https://obsolete.test/',600)],work:[shortcut('work','https://work.test/',500)]});
  await local.set({[constants.LOCAL_STATE_KEY]:clone(edited),[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:'old-epoch-pending',createdAt:fakeNow-100,before:clone(base),after:clone(edited)}});
  const normalSet=local.set.bind(local); let injected=false;
  local.set=async items=>{ if(!injected && Object.hasOwn(items||{},constants.LOCAL_META_KEY) && Object.hasOwn(items||{},constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY)){ injected=true; await normalSet(items); throw new Error('ambiguous commit'); } return normalSet(items); };
  const failed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  local.set=normalSet;
  assert.equal(injected,true,'the reset-meta commit must be ambiguous');
  const heldPending=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  // While waiting, the user deletes 'obsolete' (no journal is written in await-remote mode).
  const duringWait=stateWith({personal:[shortcut('old','https://old.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await local.set({[constants.LOCAL_STATE_KEY]:duringWait});
  const useThis=await send({type:'mosaicsync:bootstrap-local'});
  const pendingAfterUse=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  const r1=await send({type:'mosaicsync:reconcile-if-needed',reason:'alarm'});
  const r2=await send({type:'mosaicsync:reconcile-if-needed',reason:'alarm'});
  const cloud=await sync.get(null);
  const meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const ev=(await local.get(constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY))[constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY];
  const k=id=>cloud[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent(id)}`]?.kind||null;
  console.log(JSON.stringify({scenario,ambiguousWriteInjected:injected,failedOk:failed?.ok,heldPending:heldPending?.journalId||null,useThisOk:useThis?.ok,pendingAfterUse:pendingAfterUse?.journalId||null,
    r1:r1?.reason||r1?.ok,r2:r2?.reason||r2?.ok,cloud:{old:k('old'),obsolete:k('obsolete'),gone:k('gone')},
    evidencePresentBit:meta.syncDeletionEvidencePresent,evidenceIds:Object.keys(ev?.personal||{}),pendingAtEnd:((await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]?.journalId)||null}));
}

else if (scenario === 'stage2e-bootstrap-local-restored-shortcut') {
  // E2 sequence, then a peer intentionally restores same-ID 'gone' (e.g. backup import) in the new epoch.
  const base=stateWith({personal:[shortcut('old','https://old.test/',500),shortcut('gone','https://gone.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  await sync.clear();
  await sync.set({[constants.SYNC_RESET_INTENT_KEY]:{schemaVersion:constants.SYNC_RESET_INTENT_SCHEMA_VERSION,kind:'reset-intent',epoch:fakeNow+100,initiatedByDevice:'peer-reset-device',initiatedAt:fakeNow}});
  const edited=stateWith({personal:[shortcut('old','https://old.test/',500),shortcut('obsolete','https://obsolete.test/',600)],work:[shortcut('work','https://work.test/',500)]});
  await local.set({[constants.LOCAL_STATE_KEY]:clone(edited),[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:'old-epoch-pending',createdAt:fakeNow-100,before:clone(base),after:clone(edited)}});
  const normalSet=local.set.bind(local); let injected=false;
  local.set=async items=>{ if(!injected && Object.hasOwn(items||{},constants.LOCAL_META_KEY) && Object.hasOwn(items||{},constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY)){ injected=true; await normalSet(items); throw new Error('ambiguous commit'); } return normalSet(items); };
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'}); local.set=normalSet;
  assert.equal(injected,true,'the reset-meta commit must be ambiguous');
  await local.set({[constants.LOCAL_STATE_KEY]:stateWith({personal:[shortcut('old','https://old.test/',500)],work:[shortcut('work','https://work.test/',500)]})});
  await send({type:'mosaicsync:bootstrap-local'});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'alarm'}); await send({type:'mosaicsync:reconcile-if-needed',reason:'alarm'});
  // Peer publishes a complete new-epoch ledger that intentionally contains 'gone' again (same ID, newer).
  const restored=stateWith({personal:[shortcut('old','https://old.test/',500),shortcut('gone','https://gone.test/',fakeNow+5000)],work:[shortcut('work','https://work.test/',500)]});
  await sync.clear();
  await sync.set({...remotePersonalEntries(restored,'p9','peer-restore-device'),...remoteWorkEntries(restored,'w9','peer-restore-device')});
  const r=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const r2=await send({type:'mosaicsync:reconcile-if-needed',reason:'alarm'});
  const cloud=await sync.get(null); const st=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const k=id=>cloud[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent(id)}`]?.kind||null;
  console.log(JSON.stringify({scenario,ambiguousWriteInjected:injected,r:r?.reason||r?.ok,r2:r2?.reason||r2?.ok,cloudGone:k('gone'),localHasGone:st.spaces.personal.shortcuts.some(x=>x.id==='gone'),cloudObsolete:k('obsolete')}));
}

else if (scenario.startsWith('claude71-')) {
  // TEST-ONLY (Claude, .71 audit). Real shipped background, harness storage. Each scenario prints one JSON line.
  const E=Date.now()+100000;
  const WDS=`${constants.SYNC_SPACE_PREFIX}work.dataset`;
  const keyRec=(e=E,dev='peer-reset')=>({schemaVersion:1,kind:'reset-epoch',epoch:e,initiatedByDevice:dev,initiatedAt:Date.now()});
  const stamp=(entries,which=['personal','work'],e=E,dev='peer-reset')=>{
    for(const sp of which){const k=sp==='work'?WDS:constants.SYNC_DATASET_KEY; if(entries[k]){entries[k].resetEpoch=e;entries[k].resetInitiatedByDevice=dev;}}
    return entries;};
  const old=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500),shortcut('keep','https://keep-old.test/',500)],work:[shortcut('old-work','https://old-work.test/',500)]});
  const fresh=stateWith({personal:[shortcut('current','https://current.test/',5000)],work:[shortcut('new-work','https://new-work.test/',5000)]});
  const oldCore=()=>({...remotePersonalEntries(old,'old-p','device-b'),...remoteWorkEntries(old,'old-w','device-b')});
  const newP=()=>remotePersonalEntries(fresh,'new-p','peer-reset');
  const newW=()=>remoteWorkEntries(fresh,'new-w','peer-reset');
  const metaNow=async()=>(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const cont=async()=>(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY]||{};
  const ids=async sp=>model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]).spaces[sp].shortcuts.map(x=>x.id).sort();
  const cloudIds=async(sp='personal')=>{const c=await sync.get(null);const pre=sp==='work'?`${constants.SYNC_SPACE_PREFIX}work.item.`:constants.SYNC_ITEM_PREFIX;
    return Object.entries(c).filter(([k,v])=>k.startsWith(pre)&&(v?.kind==='shortcut'||v?.kind==='folder')).map(([,v])=>v.id).sort();};
  const checks=async n=>{const out=[];for(let i=0;i<n;i++){let r;try{r=await send({type:'mosaicsync:reconcile-if-needed',reason:i%2?'alarm':'foreground'});}catch(e){r={reason:'THROW:'+String(e.message||e).slice(0,90)};}
    out.push(r?.reason||(r?.ok?'ok':('fail:'+String(r?.error||'').slice(0,90))));}return out;};
  const call=async m=>{try{const r=await send(m);return r?.ok?'ok':('fail:'+String(r?.error||r?.reason||JSON.stringify(r)).slice(0,110));}catch(e){return 'THROW:'+String(e.message||e).slice(0,110);}};
  const replace=entries=>{sync.data.clear();for(const [k,v] of Object.entries(entries))sync.data.set(k,clone(v));};
  const state=async extra=>{const m=await metaNow();const c=await cont();const s=await sync.get(null);
    return {scenario,...extra,init:m.syncInitialized,mode:m.syncBootstrapMode||'',status:m.syncStatus,lastResetEpoch:c.lastResetEpoch===E?'E':(c.lastResetEpoch||0),
      localP:await ids('personal'),localW:await ids('work'),cloudP:await cloudIds('personal'),cloudW:await cloudIds('work'),
      pStamp:s[constants.SYNC_DATASET_KEY]?.resetEpoch===E?'E':(s[constants.SYNC_DATASET_KEY]?.resetEpoch??'-'),wStamp:s[WDS]?.resetEpoch===E?'E':(s[WDS]?.resetEpoch??'-'),
      pending:!!(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]};};
  const startOld=async()=>{await seedLocalState(old,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});replace(oldCore());await checks(1);
    assert.equal((await cont()).established,true);};
  const pendingAdd=async(id,space='personal')=>{const before=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
    const ws=model.workspaceStateNormalized(before,space); const t=model.nextMutationTime(ws.updatedAt);
    const after=model.replaceWorkspaceNormalized(before,space,{...ws,shortcuts:[...ws.shortcuts,shortcut(id,`https://${id}.test/`,t)],updatedAt:t});
    await local.set({[constants.LOCAL_STATE_KEY]:after,[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:`j-${id}`,createdAt:Date.now(),before,after}});};
  const out=[];
  if (scenario==='claude71-o1-n4-stamped-core-first') {
    // My .70 N4 with a .71 resetter: removals + stamped core delivered first, separate key later.
    await startOld(); replace(stamp({...newP(),...newW()}));
    const sets0=sync.stats.setCalls; const first=await checks(2); const setsBeforeKey=sync.stats.setCalls-sets0;
    const mid=await state({});
    sync.data.set(constants.SYNC_RESET_EPOCH_KEY,keyRec());
    const later=await checks(2); const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,setsBeforeKey,midLocalP:mid.localP,midCloudP:mid.cloudP,midMode:mid.mode,later,join,after})));
  } else if (scenario==='claude71-o2-work-stamp-personal-old' || scenario==='claude71-o3-personal-stamp-work-old') {
    // Only ONE Space's reset delivery has arrived; the other Space still holds the complete OLD ledger.
    await startOld(); await pendingAdd('stray');
    const workFirst=scenario==='claude71-o2-work-stamp-personal-old';
    const o=oldCore(); const keep={}; for(const [k,v] of Object.entries(o)){const isWork=k.startsWith(`${constants.SYNC_SPACE_PREFIX}work.`); if(workFirst?!isWork:isWork) keep[k]=v;}
    replace({...keep,...(workFirst?stamp(newW(),['work']):stamp(newP(),['personal']))});
    const sets0=sync.stats.setCalls; const first=await checks(3); const setsBeforeRest=sync.stats.setCalls-sets0;
    const mid=await state({});
    replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()});
    const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,setsBeforeRest,mid:{mode:mid.mode,localP:mid.localP,cloudP:mid.cloudP,cloudW:mid.cloudW,pending:mid.pending},join,after})));
  } else if (scenario==='claude71-o4-batches') {
    // Delivery in four separate batches with checks between: removals, Work core, Personal core, separate key.
    await startOld(); const sets0=sync.stats.setCalls; const steps={};
    sync.data.clear(); steps.removals=await checks(2);
    for(const [k,v] of Object.entries(stamp(newW(),['work']))) sync.data.set(k,clone(v)); steps.work=await checks(2);
    for(const [k,v] of Object.entries(stamp(newP(),['personal']))) sync.data.set(k,clone(v)); steps.personal=await checks(2);
    const setsBeforeKey=sync.stats.setCalls-sets0;
    sync.data.set(constants.SYNC_RESET_EPOCH_KEY,keyRec()); steps.key=await checks(2);
    const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({steps,setsBeforeKey,join,after})));
  } else if (scenario==='claude71-o5-marker-without-records') {
    // Stamped dataset markers overwrite the old markers before any new record/settings arrives.
    await startOld(); await pendingAdd('stray'); const s={...oldCore()}; const nP=stamp(newP()), nW=stamp(newW(),['work']);
    s[constants.SYNC_DATASET_KEY]=nP[constants.SYNC_DATASET_KEY]; s[WDS]=nW[WDS]; replace(s);
    const sets0=sync.stats.setCalls; const first=await checks(3);
    console.log(JSON.stringify(await state({first,writes:sync.stats.setCalls-sets0})));
  } else if (scenario==='claude71-o10-stamped-markers-old-recovery-profile') {
    // Stamped new markers arrive first (old records still present -> torn), and an OLD complete Recovery
    // generation (written by an old-world peer, not yet removed on this device) is still visible.
    await startOld(); const s={...oldCore()}; const nP=stamp(newP()), nW=stamp(newW(),['work']);
    s[constants.SYNC_DATASET_KEY]=nP[constants.SYNC_DATASET_KEY]; s[WDS]=nW[WDS];
    const fx=await completeProfileSnapshotFixture(old,{deviceId:'old-peer',commitId:'old-gen',publishedAt:900});
    replace({...s,...fx.entries});
    const sets0=sync.stats.setCalls; const first=await checks(3); const mid=await state({});
    const join=await call({type:'mosaicsync:wait-for-remote'}); const afterJoin=await state({});
    replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()}); const after=await checks(3);
    console.log(JSON.stringify(await state({first,writes:sync.stats.setCalls-sets0,mid:{mode:mid.mode,localP:mid.localP},join,afterJoin:{mode:afterJoin.mode,localP:afterJoin.localP,cloudP:afterJoin.cloudP},after})));
  } else if (scenario==='claude71-o6-records-without-marker' || scenario==='claude71-o6b-records-without-marker-pending') {
    // New records/settings delivered, both markers and the separate key still in flight (old markers removed).
    await startOld(); if(scenario.endsWith('pending')) await pendingAdd('stray');
    const n={...newP(),...newW()}; delete n[constants.SYNC_DATASET_KEY]; delete n[WDS]; replace(n);
    const sets0=sync.stats.setCalls; const first=await checks(3); const writesBeforeMarkers=sync.stats.setCalls-sets0;
    const mid=await state({});
    const st=stamp({...newP(),...newW()}); sync.data.set(constants.SYNC_DATASET_KEY,st[constants.SYNC_DATASET_KEY]); sync.data.set(WDS,st[WDS]);
    const afterMarkers=await checks(2); sync.data.set(constants.SYNC_RESET_EPOCH_KEY,keyRec());
    const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,writesBeforeMarkers,mid:{mode:mid.mode,cloudP:mid.cloudP,pStamp:mid.pStamp,localP:mid.localP},afterMarkers,join,after})));
  } else if (scenario==='claude71-o7-newer-stamp-older-key') {
    // Device already joined epoch E1 (key E1). A second reset E2 is visible only as a dataset stamp.
    const E1=E-50000; await seedLocalState(fresh,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
    replace({...stamp({...newP(),...newW()},['personal','work'],E1),[constants.SYNC_RESET_EPOCH_KEY]:keyRec(E1)}); const c0=await checks(2);
    const e1Recorded=(await cont()).lastResetEpoch===E1;
    const f2=stateWith({personal:[shortcut('second','https://second.test/',7000)],work:[shortcut('w2','https://w2.test/',7000)]});
    replace({...stamp({...remotePersonalEntries(f2,'p2','peer-2'),...remoteWorkEntries(f2,'w2','peer-2')},['personal','work'],E,'peer-2'),[constants.SYNC_RESET_EPOCH_KEY]:keyRec(E1)});
    await pendingAdd('epoch1-edit');
    const sets0=sync.stats.setCalls; const first=await checks(2);
    console.log(JSON.stringify(await state({c0,e1Recorded,first,writes:sync.stats.setCalls-sets0})));
  } else if (scenario==='claude71-o7b-stale-stamp-newer-key') {
    // Device in epoch E; key says E; a stale Personal marker stamped with an OLDER epoch is (re)delivered.
    await seedLocalState(fresh,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
    replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()}); const c0=await checks(2);
    const d=clone(sync.data.get(constants.SYNC_DATASET_KEY)); d.resetEpoch=E-50000; d.resetInitiatedByDevice='older'; sync.data.set(constants.SYNC_DATASET_KEY,d);
    const first=await checks(2); await pendingAdd('ok-edit'); const second=await checks(2);
    console.log(JSON.stringify(await state({c0,first,second})));
  } else if (scenario==='claude71-o8-same-epoch-conflict' || scenario==='claude71-o8b-invalid-stamp') {
    // Healthy device already in epoch E. The account then carries contradictory authority for the SAME epoch
    // (two devices minted E concurrently) or a malformed stamp. Is there any way out?
    await seedLocalState(fresh,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
    replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()}); const c0=await checks(2);
    const d=clone(sync.data.get(constants.SYNC_DATASET_KEY));
    if (scenario.endsWith('conflict')) d.resetInitiatedByDevice='peer-other'; else d.resetEpoch='not-a-number';
    sync.data.set(constants.SYNC_DATASET_KEY,d);
    const routine=await checks(2); await pendingAdd('user-edit'); const edit=await checks(1);
    const clear=await call({type:'mosaicsync:clear-sync-data'});
    const afterClear=await state({});
    const useLocal=await call({type:'mosaicsync:bootstrap-local'});
    const off=await call({type:'mosaicsync:set-sync-enabled',enabled:false}); const on=await call({type:'mosaicsync:set-sync-enabled',enabled:true});
    const useLocal2=await call({type:'mosaicsync:bootstrap-local'}); const useRemote=await call({type:'mosaicsync:wait-for-remote'});
    console.log(JSON.stringify(await state({c0,routine,edit,clear,afterClearMode:afterClear.mode,useLocal,off,on,useLocal2,useRemote,cloudKeyEpoch:(await sync.get(constants.SYNC_RESET_EPOCH_KEY))[constants.SYNC_RESET_EPOCH_KEY]?.epoch===E?'E':'other'})));
  } else if (scenario==='claude71-o9-old-deletion-evidence') {
    // Old-world device deleted 'keep' (tombstone + durable deletion evidence). The new epoch deliberately
    // contains a same-ID 'keep'. Stamped core first, key later. Evidence must not be reasserted.
    await startOld();
    const before=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    const nb=model.normalizeState(before); const ws=model.workspaceStateNormalized(nb,'personal'); const stampT=model.nextMutationTime(ws.updatedAt);
    const after=model.replaceWorkspaceNormalized(nb,'personal',{...ws,shortcuts:ws.shortcuts.filter(x=>x.id!=='keep'),updatedAt:stampT});
    await local.set({[constants.LOCAL_STATE_KEY]:after});
    for(const l of events.onStorageChanged.listeners) l({[constants.LOCAL_STATE_KEY]:{oldValue:before,newValue:after}},'local');
    const s0=sync.stats.setCalls; await send({type:'mosaicsync:get-sync-status'}); const dbg={sets:sync.stats.setCalls-s0,err:(await metaNow()).lastSyncError,n:events.onStorageChanged.listeners.length};
    const del=await checks(2); const ev=(await local.get(constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY))[constants.LOCAL_SYNC_DELETION_EVIDENCE_KEY]; const evidenceArmed=JSON.stringify(ev||{}).includes('keep'); const keepAfterDel=(await sync.get(null))[`${constants.SYNC_ITEM_PREFIX}keep`]?.kind;
    const f=stateWith({personal:[shortcut('current','https://current.test/',5000),shortcut('keep','https://keep-new.test/',5000)],work:[shortcut('new-work','https://new-work.test/',5000)]});
    replace(stamp({...remotePersonalEntries(f,'new-p','peer-reset'),...remoteWorkEntries(f,'new-w','peer-reset')}));
    const sets0=sync.stats.setCalls; const first=await checks(2); const writesBeforeKey=sync.stats.setCalls-sets0;
    sync.data.set(constants.SYNC_RESET_EPOCH_KEY,keyRec()); const join=await call({type:'mosaicsync:wait-for-remote'}); const after2=await checks(3);
    const c=await sync.get(null); const keepRec=c[`${constants.SYNC_ITEM_PREFIX}keep`];
    console.log(JSON.stringify(await state({dbg,del,evidenceArmed,keepAfterDel,evKeys:Object.keys(ev||{}),first,writesBeforeKey,join,after:after2,cloudKeep:keepRec?.kind==='deleted'?'TOMBSTONE':keepRec?.url})));
  } else if (scenario==='claude71-n6b-legacy-remote-advanced') {
    // N6 variant: legacy device (lastResetEpoch 0) already in the current epoch with one unsynced edit, but a peer
    // made one more ordinary edit in the current epoch before this device's first .71 check.
    const cloud=stateWith({personal:[shortcut('shared','https://shared.test/',4000)],work:[shortcut('w','https://w.test/',4000)]});
    replace({...remotePersonalEntries(cloud,'cp','peer-a'),...remoteWorkEntries(cloud,'cw','peer-a')});
    await seedLocalState(cloud,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'}); await checks(1);
    const c0=await cont(); sync.data.set(constants.SYNC_RESET_EPOCH_KEY,keyRec(E,'peer-a'));
    await pendingAdd('unsynced-edit');
    const adv=stateWith({personal:[shortcut('shared','https://shared.test/',4000),shortcut('peer-later','https://peer-later.test/',8000)],work:[shortcut('w','https://w.test/',4000)]});
    for(const [k,v] of Object.entries(stamp(remotePersonalEntries(adv,'cp2','peer-a'),['personal'],E,'peer-a'))) sync.data.set(k,clone(v));
    const first=await checks(4);
    console.log(JSON.stringify(await state({legacyBefore:c0.lastResetEpoch||0,first})));
  } else if (scenario==='claude71-s1-stamps-all-paths') {
    // After a real reset by THIS device: do ordinary later publications (Personal edit, Work edit, merge commit) keep stamps?
    const base=stateWith({personal:[shortcut('p','https://p.test/',500)],work:[shortcut('w','https://w.test/',500)]});
    await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
    replace({...remotePersonalEntries(base,'b-p','device-b'),...remoteWorkEntries(base,'b-w','device-b')}); await checks(1);
    const clear=await call({type:'mosaicsync:clear-sync-data'}); const pub=await call({type:'mosaicsync:bootstrap-local'});
    const key=(await sync.get(constants.SYNC_RESET_EPOCH_KEY))[constants.SYNC_RESET_EPOCH_KEY];
    const st=async()=>{const s=await sync.get(null);return [s[constants.SYNC_DATASET_KEY]?.resetEpoch===key.epoch&&s[constants.SYNC_DATASET_KEY]?.resetInitiatedByDevice===key.initiatedByDevice,
      s[WDS]?.resetEpoch===key.epoch&&s[WDS]?.resetInitiatedByDevice===key.initiatedByDevice];};
    const r={clear,pub,afterPublish:await st()};
    await pendingAdd('p2','personal'); r.personalEditChecks=await checks(1); r.afterPersonalEdit=await st();
    await pendingAdd('w2','work'); r.workEditChecks=await checks(1); r.afterWorkEdit=await st();
    // A peer's ordinary unstamped commit (.70 peer) adds a record; this device merges and re-commits.
    const s=await sync.get(null); const rec={...s[`${constants.SYNC_ITEM_PREFIX}p`],id:'peer70',url:'https://peer70.test/',deviceId:'peer70',modifiedAt:Date.now()+5};
    sync.data.set(`${constants.SYNC_ITEM_PREFIX}peer70`,rec); const d=clone(s[constants.SYNC_DATASET_KEY]); delete d.resetEpoch; delete d.resetInitiatedByDevice; d.commitId='c70'; d.originDeviceId='peer70';
    d.liveRecordCount=(d.liveRecordCount||0)+1; delete d.recordFingerprint; sync.data.set(constants.SYNC_DATASET_KEY,d);
    r.mergeChecks=await checks(3); r.afterPeer70=await st(); r.localP=await ids('personal'); r.cloudP=await cloudIds('personal');
    console.log(JSON.stringify({scenario,...r}));
  } else if (scenario==='claude71-r1-readcount') {
    // Sync I/O for a routine healthy watch and for one ordinary local edit (stamped account).
    await seedLocalState(fresh,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
    replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()}); await checks(3);
    const g0={...sync.stats}; await send({type:'mosaicsync:reconcile-if-needed',reason:'alarm'}); const g1={...sync.stats};
    await pendingAdd('edit'); await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'}); const g2={...sync.stats};
    const d=(a,b)=>({get:b.getCalls-a.getCalls,getAll:b.getAllCalls-a.getAllCalls,set:b.setCalls-a.setCalls,remove:b.removeCalls-a.removeCalls});
    console.log(JSON.stringify({scenario,routineWatch:d(g0,g1),oneEdit:d(g1,g2)}));
  } else if (scenario==='claude71-w1-reset-learned-mid-push') {
    // The reset (separate key AND stamped core) becomes visible after the pre-publication guard but while this
    // old-world device is writing its record batch. Does datasetRecord's check prevent damage?
    await startOld(); await pendingAdd('stray');
    const realSet=sync.set.bind(sync); let armed=true;
    sync.set=async items=>{await realSet(items);
      if(armed && Object.keys(items||{}).some(k=>k===`${constants.SYNC_ITEM_PREFIX}stray`)){armed=false;
        const keepStray=sync.data.get(`${constants.SYNC_ITEM_PREFIX}stray`);
        replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()}); sync.data.set(`${constants.SYNC_ITEM_PREFIX}stray`,keepStray);}};
    const first=await checks(1); sync.set=realSet;
    const mid=await state({});
    const s=await sync.get(null);
    const live=[...Object.entries(s)].filter(([k,v])=>k.startsWith(constants.SYNC_ITEM_PREFIX)&&v?.kind==='shortcut').length;
    const later=await checks(2); const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,mid:{mode:mid.mode,cloudP:mid.cloudP,pStamp:mid.pStamp,pendingKept:mid.pending},markerLiveCount:s[constants.SYNC_DATASET_KEY]?.liveRecordCount,actualLive:live,later,join,after})));
  } else throw new Error('unknown claude71 scenario');
}

else if (scenario.startsWith('claude71x-')) {
  // TEST-ONLY (Claude, .71 audit). Real shipped background, harness storage. Each scenario prints one JSON line.
  const E=Date.now()+100000;
  const WDS=`${constants.SYNC_SPACE_PREFIX}work.dataset`;
  const keyRec=(e=E,dev='peer-reset')=>({schemaVersion:1,kind:'reset-epoch',epoch:e,initiatedByDevice:dev,initiatedAt:Date.now()});
  const stamp=(entries,which=['personal','work'],e=E,dev='peer-reset')=>{
    for(const sp of which){const k=sp==='work'?WDS:constants.SYNC_DATASET_KEY; if(entries[k]){entries[k].resetEpoch=e;entries[k].resetInitiatedByDevice=dev;}}
    return entries;};
  const old=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500),shortcut('keep','https://keep-old.test/',500)],work:[shortcut('old-work','https://old-work.test/',500)]});
  const fresh=stateWith({personal:[shortcut('current','https://current.test/',5000)],work:[shortcut('new-work','https://new-work.test/',5000)]});
  const oldCore=()=>({...remotePersonalEntries(old,'old-p','device-b'),...remoteWorkEntries(old,'old-w','device-b')});
  const newP=()=>remotePersonalEntries(fresh,'new-p','peer-reset');
  const newW=()=>remoteWorkEntries(fresh,'new-w','peer-reset');
  const metaNow=async()=>(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const cont=async()=>(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY]||{};
  const ids=async sp=>model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]).spaces[sp].shortcuts.map(x=>x.id).sort();
  const cloudIds=async(sp='personal')=>{const c=await sync.get(null);const pre=sp==='work'?`${constants.SYNC_SPACE_PREFIX}work.item.`:constants.SYNC_ITEM_PREFIX;
    return Object.entries(c).filter(([k,v])=>k.startsWith(pre)&&(v?.kind==='shortcut'||v?.kind==='folder')).map(([,v])=>v.id).sort();};
  const checks=async n=>{const out=[];for(let i=0;i<n;i++){let r;try{r=await send({type:'mosaicsync:reconcile-if-needed',reason:i%2?'alarm':'foreground'});}catch(e){r={reason:'THROW:'+String(e.message||e).slice(0,90)};}
    out.push(r?.reason||(r?.ok?'ok':('fail:'+String(r?.error||'').slice(0,90))));}return out;};
  const call=async m=>{try{const r=await send(m);return r?.ok?'ok':('fail:'+String(r?.error||r?.reason||JSON.stringify(r)).slice(0,110));}catch(e){return 'THROW:'+String(e.message||e).slice(0,110);}};
  const replace=entries=>{sync.data.clear();for(const [k,v] of Object.entries(entries))sync.data.set(k,clone(v));};
  const state=async extra=>{const m=await metaNow();const c=await cont();const s=await sync.get(null);
    return {scenario,...extra,init:m.syncInitialized,mode:m.syncBootstrapMode||'',status:m.syncStatus,lastResetEpoch:c.lastResetEpoch===E?'E':(c.lastResetEpoch||0),
      localP:await ids('personal'),localW:await ids('work'),cloudP:await cloudIds('personal'),cloudW:await cloudIds('work'),
      pStamp:s[constants.SYNC_DATASET_KEY]?.resetEpoch===E?'E':(s[constants.SYNC_DATASET_KEY]?.resetEpoch??'-'),wStamp:s[WDS]?.resetEpoch===E?'E':(s[WDS]?.resetEpoch??'-'),
      pending:!!(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]};};
  const startOld=async()=>{await seedLocalState(old,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});replace(oldCore());await checks(1);
    assert.equal((await cont()).established,true);};
  const pendingAdd=async(id,space='personal')=>{const before=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
    const ws=model.workspaceStateNormalized(before,space); const t=model.nextMutationTime(ws.updatedAt);
    const after=model.replaceWorkspaceNormalized(before,space,{...ws,shortcuts:[...ws.shortcuts,shortcut(id,`https://${id}.test/`,t)],updatedAt:t});
    await local.set({[constants.LOCAL_STATE_KEY]:after,[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:`j-${id}`,createdAt:Date.now(),before,after}});};

  const fullLater=async()=>{replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()});};
  if (scenario==='claude71x-p1-stale-prior-old-personal') {
    // Like O2, but before the reset ANOTHER old-world device edited Personal while this device was offline,
    // so the still-visible old Personal ledger has a revision this device never applied.
    await startOld();
    const old2=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500),shortcut('keep','https://keep-old.test/',500),shortcut('peer-old-edit','https://peer-old-edit.test/',700)],work:[shortcut('old-work','https://old-work.test/',500)]});
    const p2=remotePersonalEntries(old2,'old-p2','old-peer');
    replace({...p2,...stamp(newW(),['work'])});
    const sets0=sync.stats.setCalls; const first=await checks(3); const mid=await state({});
    await fullLater(); const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,writesBeforeRest:sync.stats.setCalls-sets0,mid:{mode:mid.mode,localP:mid.localP,cloudP:mid.cloudP},join,after})));
  } else if (scenario==='claude71x-p2-initiator-old-recovery-future-clock') {
    // O10, but the stale Recovery generation was written BEFORE the reset by the device that later initiated it,
    // while its clock was ahead (publishedAt > epoch). Still pre-reset data.
    await startOld(); const s={...oldCore()}; const nP=stamp(newP()), nW=stamp(newW(),['work']);
    s[constants.SYNC_DATASET_KEY]=nP[constants.SYNC_DATASET_KEY]; s[WDS]=nW[WDS];
    const fx=await completeProfileSnapshotFixture(old,{deviceId:'peer-reset',commitId:'old-gen',publishedAt:E+3600000});
    replace({...s,...fx.entries});
    const sets0=sync.stats.setCalls; const first=await checks(3); const mid=await state({});
    const join=await call({type:'mosaicsync:wait-for-remote'}); const afterJoin=await state({});
    await fullLater(); const after=await checks(3);
    console.log(JSON.stringify(await state({first,writes:sync.stats.setCalls-sets0,mid:{mode:mid.mode,localP:mid.localP},join,afterJoin:{mode:afterJoin.mode,localP:afterJoin.localP,cloudP:afterJoin.cloudP},after})));
  } else if (scenario==='claude71x-p3-max-epoch-stamp') {
    // Corrupt-but-"valid" stamp: resetEpoch = Number.MAX_SAFE_INTEGER. Is Clear Sync still an escape hatch?
    await seedLocalState(fresh,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
    replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()}); const c0=await checks(2);
    const d=clone(sync.data.get(constants.SYNC_DATASET_KEY)); d.resetEpoch=Number.MAX_SAFE_INTEGER; sync.data.set(constants.SYNC_DATASET_KEY,d);
    const routine=await checks(2); const join=await call({type:'mosaicsync:wait-for-remote'});
    const clear=await call({type:'mosaicsync:clear-sync-data'}); const useLocal=await call({type:'mosaicsync:bootstrap-local'});
    const off=await call({type:'mosaicsync:set-sync-enabled',enabled:false}); const on=await call({type:'mosaicsync:set-sync-enabled',enabled:true});
    const useLocal2=await call({type:'mosaicsync:bootstrap-local'});
    console.log(JSON.stringify(await state({c0,routine,join,clear,useLocal,off,on,useLocal2})));
  } else if (scenario==='claude71x-p4-fresh-device-mixed-70-personal' || scenario==='claude71x-p4b-fresh-device-mixed-70-personal-with-recovery') {
    // A brand-new device chooses "use the synchronized layout" while Work is stamped E (a .71 publication) and
    // Personal was last republished by a .70 peer (unstamped, but genuinely new-epoch data).
    const blank=stateWith({personal:[],work:[]});
    await seedLocalState(blank,{syncEnabled:true,syncInitialized:false,syncBootstrapMode:''});
    const p=newP(); const extra=scenario.includes('recovery')?(await completeProfileSnapshotFixture(fresh,{deviceId:'peer-70',commitId:'g70',publishedAt:E+10})).entries:{};
    replace({...p,...stamp(newW(),['work']),[constants.SYNC_RESET_EPOCH_KEY]:keyRec(),...extra});
    const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(3);
    console.log(JSON.stringify(await state({join,after})));
  } else if (scenario==='claude71x-p5-continuity-read-fails-at-gate') {
    // O2 state, then the full replacement arrives; the continuity read inside the new gate fails once.
    await startOld(); const o=oldCore(); const keep={}; for(const [k,v] of Object.entries(o)) if(!k.startsWith(`${constants.SYNC_SPACE_PREFIX}work.`)) keep[k]=v;
    replace({...keep,...stamp(newW(),['work'])}); const first=await checks(2);
    const mid=await state({});
    local.failNextGetKeys.add(constants.LOCAL_SYNC_CONTINUITY_KEY);
    const tryWhileOld=await call({type:'mosaicsync:wait-for-remote'}); const m1=await state({});
    await fullLater(); const join=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,mid:{mode:mid.mode},tryWhileOld,afterFailMode:m1.mode,afterFailLocalP:m1.localP,join,after})));
  } else if (scenario==='claude71x-p6-clear-fails-in-conflict') {
    // O8 conflict; the first Clear Sync write of reset-intent fails (quota/error); then the user retries.
    await seedLocalState(fresh,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
    replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()}); await checks(2);
    const d=clone(sync.data.get(constants.SYNC_DATASET_KEY)); d.resetInitiatedByDevice='peer-other'; sync.data.set(constants.SYNC_DATASET_KEY,d);
    const realSet=sync.set.bind(sync); let armed=true;
    sync.set=async items=>{ if(armed && Object.hasOwn(items||{},constants.SYNC_RESET_INTENT_KEY)){armed=false; const e=new Error('QUOTA_BYTES quota exceeded'); throw e;} return realSet(items); };
    const clear1=await call({type:'mosaicsync:clear-sync-data'}); const m1=await state({}); sync.set=realSet;
    const clear2=await call({type:'mosaicsync:clear-sync-data'}); const useLocal=await call({type:'mosaicsync:bootstrap-local'}); const after=await checks(2);
    console.log(JSON.stringify(await state({clear1,afterFail:{mode:m1.mode,init:m1.init,status:m1.status},clear2,useLocal,after})));
  } else if (scenario==='claude71x-p7-fresh-device-old-personal') {
    // A brand-new device chooses "use the synchronized layout" while the reset's Work half (stamped) has arrived
    // but the Personal removals have not: Personal is still the complete OLD ledger.
    const blank=stateWith({personal:[],work:[]});
    await seedLocalState(blank,{syncEnabled:true,syncInitialized:false,syncBootstrapMode:''});
    const o=oldCore(); const keep={}; for(const [k,v] of Object.entries(o)) if(!k.startsWith(`${constants.SYNC_SPACE_PREFIX}work.`)) keep[k]=v;
    replace({...keep,...stamp(newW(),['work'])});
    const join1=await call({type:'mosaicsync:wait-for-remote'}); const mid=await state({});
    await fullLater(); const join2=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(3);
    console.log(JSON.stringify(await state({join1,mid:{mode:mid.mode,init:mid.init,localP:mid.localP,cloudP:mid.cloudP},join2,after})));
  } else if (scenario==='claude71x-p8-unstamped-personal-then-stamped') {
    // ChatGPT's stage3a-single-work-stamp shape: Personal NEW but unstamped (a .70 publisher), Work stamped.
    // Must wait (not join) while Personal is unproven, then join cleanly once Personal is stamped.
    await startOld(); const c=stamp({...newP(),...newW()}); delete c[constants.SYNC_DATASET_KEY].resetEpoch; delete c[constants.SYNC_DATASET_KEY].resetInitiatedByDevice;
    replace(c); const sets0=sync.stats.setCalls; const first=await checks(2); sync.data.set(constants.SYNC_RESET_EPOCH_KEY,keyRec());
    const join1=await call({type:'mosaicsync:wait-for-remote'}); const mid=await state({});
    await fullLater(); const join2=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,writesBeforeStamp:sync.stats.setCalls-sets0,join1,mid:{mode:mid.mode,localP:mid.localP},join2,after})));
  } else throw new Error('unknown claude71x scenario');
}


else if (scenario === 'sync-loss-13014-reset-peer-rejoins') {
  const base=stateWith({personal:[shortcut('old','https://old.test/',500)],work:[shortcut('work-old','https://work-old.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const epoch=fakeNow+100;
  await sync.clear();
  await sync.set({[constants.SYNC_RESET_INTENT_KEY]:{schemaVersion:constants.SYNC_RESET_INTENT_SCHEMA_VERSION,kind:'reset-intent',epoch,initiatedByDevice:'peer-reset-device',initiatedAt:fakeNow}});
  const observed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  let observerMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(observed.reason,'intentional-remote-reset');
  assert.equal(observerMeta.syncEnabled,true,'reset observer must remain enrolled in Sync');
  assert.equal(observerMeta.syncInitialized,false);
  assert.equal(observerMeta.syncBootstrapMode,'await-remote');
  assert.equal(observerMeta.syncStatus,'waiting');

  const replacement=stateWith({personal:[shortcut('new','https://new.test/',900)],work:[shortcut('work-new','https://work-new.test/',900)]});
  await sync.clear();
  await sync.set({...remotePersonalEntries(replacement,'p2'),...remoteWorkEntries(replacement,'w2')});
  const restored=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  observerMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const localState=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  assert.equal(observerMeta.syncEnabled,true);
  assert.equal(observerMeta.syncInitialized,true,'observer must automatically rejoin when a complete post-reset profile appears');
  assert.equal(localState.spaces.personal.shortcuts.some(item=>item.id==='new'),true);
  assert.equal(localState.spaces.personal.shortcuts.some(item=>item.id==='old'),false);
  console.log(JSON.stringify({ok:true,waited:true,rejoined:true,restoredReason:restored?.reason||''}));
}

else if (scenario === 'sync-loss-13014-recovering-restart-grace') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'p1'),...remoteWorkEntries(base,'w1')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  await sync.clear();
  await local.set({[constants.LOCAL_SYNC_CONTINUITY_KEY]:{
    schemaVersion:constants.SYNC_CONTINUITY_SCHEMA_VERSION,established:true,lastHealthyAt:fakeNow-1000,
    lastCompleteRevision:'x',lastPublisherDeviceId:'peer',lastResetEpoch:0,personalTombstones:[],workTombstones:[],
    lossState:'recovering',lossDetectedAt:fakeNow-600000,recoveryEligibleAt:fakeNow+constants.SYNC_RECOVERY_RESTART_GRACE_MS,
    recoveryAttempts:1,lastRecoveredAt:0
  }});
  const setsBefore=sync.stats.setCalls;
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'alarm'});
  assert.equal(result?.pending,true);
  assert.equal(sync.stats.setCalls,setsBefore,'replacement worker must respect persisted recovering grace before another publication');
  console.log(JSON.stringify({ok:true,restartGrace:true}));
}

else if (scenario === 'sync-13017-legacy-snapshot-settings-protected') {
  const waiting=stateWith();
  await seedLocalState(waiting,{syncEnabled:true,syncInitialized:false,syncBootstrapMode:'await-remote',syncStatus:'waiting'});

  const legacyState=stateWith();
  const legacyize = record => {
    delete record.settingsClock;
    record.schemaVersion = 10;
    record.modifiedAt = 5000;
    record.deviceId = 'legacy-device';
    record.settings.rows = 6;
    record.settings.columns = 10;
    return record;
  };
  const legacyFixture=await completeProfileSnapshotFixture(legacyState,{
    deviceId:'legacy-device',commitId:'legacy-profile',publishedAt:5000,
    transformSettings:legacyize,transformWorkSettings:legacyize
  });

  const modernState=stateWith();
  const modernPersonal=model.workspaceStateNormalized(modernState,'personal');
  const modernSettings=model.makeSettingsRecordNormalized(modernPersonal,'modern-device');
  modernSettings.settings.rows=7;
  modernSettings.settingsClock.r=[1000,'modern-device'];
  modernSettings.modifiedAt=1000;
  const modernWork=model.makeSettingsRecordNormalized(model.workspaceStateNormalized(modernState,'work'),'modern-device');
  modernWork.settings.rows=5;
  modernWork.settingsClock.r=[1100,'modern-device'];
  modernWork.modifiedAt=1100;
  const workPrefix=`${constants.SYNC_SPACE_PREFIX}work.`;
  await sync.set({
    ...legacyFixture.entries,
    [constants.SYNC_SETTINGS_KEY]:modernSettings,
    [constants.SYNC_DATASET_KEY]:{
      schemaVersion:constants.SYNC_SCHEMA_VERSION,kind:'dataset',updatedAt:1000,liveRecordCount:0,
      settingsModifiedAt:1000,commitId:'modern-shared',originDeviceId:'modern-device'
    },
    [`${workPrefix}settings`]:modernWork,
    [`${workPrefix}dataset`]:{
      schemaVersion:constants.SYNC_SCHEMA_VERSION,kind:'dataset',updatedAt:1100,liveRecordCount:0,
      settingsModifiedAt:1100,commitId:'modern-work-shared',originDeviceId:'modern-device'
    }
  });

  const result=await send({type:'mosaicsync:wait-for-remote'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const normalized=model.normalizeState(raw);
  assert.equal(result?.ok,true);
  assert.equal(normalized.spaces.personal.settings.rows,7,'decoded raw legacy snapshot must not revert explicit modern rows');
  assert.equal(normalized.spaces.personal.settings.columns,11,'legacy unrelated whole-record write must not override modern columns');
  assert.equal(normalized.spaces.work.settings.rows,5,'decoded raw legacy Work snapshot must not revert explicit modern Work rows');
  assert.equal(normalized.spaces.work.settings.columns,11,'legacy Work whole-record write must not override unrelated modern Work columns');
  console.log(JSON.stringify({ok:true,rows:normalized.spaces.personal.settings.rows,columns:normalized.spaces.personal.settings.columns,workRows:normalized.spaces.work.settings.rows,workColumns:normalized.spaces.work.settings.columns}));
}

else if (scenario === 'sync-13017-legacy-shared-settings-protected') {
  const waiting=stateWith();
  await seedLocalState(waiting,{syncEnabled:true,syncInitialized:false,syncBootstrapMode:'await-remote',syncStatus:'waiting'});

  const modernState=stateWith();
  const modernize = record => {
    record.settings.rows = 7;
    record.settingsClock.r = [1000,'modern-device'];
    record.modifiedAt = 1000;
    return record;
  };
  const modernizeWork = record => {
    record.settings.rows = 5;
    record.settingsClock.r = [1100,'modern-device'];
    record.modifiedAt = 1100;
    return record;
  };
  const modernFixture=await completeProfileSnapshotFixture(modernState,{
    deviceId:'modern-device',commitId:'modern-profile',publishedAt:1000,
    transformSettings:modernize,transformWorkSettings:modernizeWork
  });
  const legacyPersonal=model.workspaceStateNormalized(stateWith(),'personal');
  const legacySettings=model.makeSettingsRecordNormalized(legacyPersonal,'legacy-device');
  delete legacySettings.settingsClock;
  legacySettings.schemaVersion=10;
  legacySettings.modifiedAt=5000;
  legacySettings.settings.rows=6;
  legacySettings.settings.columns=10;

  const legacyWork=clone(legacySettings);
  legacyWork.settings.rows=6;
  legacyWork.settings.columns=10;
  const workPrefix=`${constants.SYNC_SPACE_PREFIX}work.`;
  await sync.set({
    ...modernFixture.entries,
    [constants.SYNC_SETTINGS_KEY]:legacySettings,
    [constants.SYNC_DATASET_KEY]:{
      schemaVersion:10,kind:'dataset',updatedAt:5000,liveRecordCount:0,
      settingsModifiedAt:5000,commitId:'legacy-shared',originDeviceId:'legacy-device'
    },
    [`${workPrefix}settings`]:legacyWork,
    [`${workPrefix}dataset`]:{
      schemaVersion:10,kind:'dataset',updatedAt:5000,liveRecordCount:0,
      settingsModifiedAt:5000,commitId:'legacy-work-shared',originDeviceId:'legacy-device'
    }
  });

  const result=await send({type:'mosaicsync:wait-for-remote'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const normalized=model.normalizeState(raw);
  assert.equal(result?.ok,true);
  assert.equal(normalized.spaces.personal.settings.rows,7,'raw legacy shared record must not revert explicit modern rows from a device snapshot');
  assert.equal(normalized.spaces.personal.settings.columns,11,'legacy shared whole-record write must not claim unrelated modern settings');
  assert.equal(normalized.spaces.work.settings.rows,5,'raw legacy Work shared record must not revert explicit modern Work rows from a device snapshot');
  assert.equal(normalized.spaces.work.settings.columns,11,'legacy Work shared record must not claim unrelated modern Work settings');
  console.log(JSON.stringify({ok:true,rows:normalized.spaces.personal.settings.rows,columns:normalized.spaces.personal.settings.columns,workRows:normalized.spaces.work.settings.rows,workColumns:normalized.spaces.work.settings.columns}));
}

else if (scenario === 'sync-loss-13019-pending-journal-quarantine') {
  const base=stateWith({personal:[shortcut('keep','https://keep.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  const healthy={...remotePersonalEntries(base,'healthy-p'),...remoteWorkEntries(base,'healthy-w')};
  await sync.set(healthy);
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});

  const after=stateWith({
    personal:[shortcut('keep','https://keep.test/',500),shortcut('pending','https://pending.test/',900)],
    work:[shortcut('work','https://work.test/',500)]
  });
  const journal={schemaVersion:1,journalId:'pending-after-loss',createdAt:fakeNow,before:clone(base),after:clone(after)};
  await local.set({
    [constants.LOCAL_STATE_KEY]:clone(after),
    [constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:journal
  });

  await sync.clear();
  const setsBefore=sync.stats.setCalls;
  const quarantineResult=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const continuityDuring=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  const pendingDuring=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(quarantineResult?.reason,'remote-loss-quarantine');
  assert.equal(continuityDuring?.lossState,'quarantine');
  assert.equal(sync.stats.setCalls,setsBefore,'quarantine must return before replaying a durable local mutation into an empty namespace');
  assert.equal(pendingDuring?.journalId,journal.journalId,'pending mutation must remain durable while Recovery owns the empty namespace');

  fakeNow=Number(continuityDuring.recoveryEligibleAt)+1;
  for(const listener of events.onAlarm.listeners) listener({name:constants.SYNC_RECOVERY_ALARM});
  await send({type:'mosaicsync:get-sync-status'});

  const pendingAfter=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  const continuityAfter=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  const recoveryStatus=(await local.get(constants.LOCAL_SYNC_RECOVERY_STATUS_KEY))[constants.LOCAL_SYNC_RECOVERY_STATUS_KEY];
  const localAfter=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const remoteAfter=await sync.get(null);
  const pendingKey=`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('pending')}`;
  assert.equal(pendingAfter,undefined,'journal may clear only after the Recovery publication is authoritative');
  assert.equal(continuityAfter?.lossState,'none');
  assert.equal(recoveryStatus?.state,'restored');
  assert.ok(remoteAfter[pendingKey],'the pending local edit must be present after authoritative Recovery finishes');
  assert.ok(findCompactShortcut(localAfter,'pending'),'Recovery/journal replay must never discard the local edit');
  console.log(JSON.stringify({
    ok:true,
    quarantinedBeforeReplay:true,
    pendingPreservedDuringQuarantine:true,
    replayedAfterRecovery:true,
    localPreserved:true
  }));
}

else if (scenario === 'top-sites-permission-session-lifecycle') {
  const s=stateWith();
  // Frequently Visited intent is synchronized profile state; actual permission
  // and suggestions are device-local. Keep the preference ON throughout.
  s.spaces.personal.settings.frequentlyVisitedEnabled=true;
  s.spaces.personal.settings.frequentlyVisitedCount=5;
  s.spaces.work.settings.frequentlyVisitedEnabled=true;
  s.spaces.work.settings.frequentlyVisitedCount=5;
  await seedLocalState(s);
  await storageCore.writeLocalState(s);
  topSitesPermission=true;

  const prefBefore=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]).spaces.personal.settings.frequentlyVisitedEnabled;
  await local.set({[constants.LOCAL_FREQUENT_ORDER_KEY]:{salt:'a'.repeat(32),ids:['f'.repeat(64)]}});
  topSitesPermission=false;
  for(const listener of events.onPermissionRemoved.listeners) listener({permissions:['topSites']});
  const removedDeadline=Date.now()+1000;
  while(Date.now()<removedDeadline && session.data.get(constants.SESSION_FREQUENTLY_VISITED_SUPPRESSED_KEY)!==true) {
    await new Promise(r=>setTimeout(r,5));
  }
  const suppressed=session.data.get(constants.SESSION_FREQUENTLY_VISITED_SUPPRESSED_KEY)===true;
  assert.equal(local.data.has(constants.LOCAL_FREQUENT_ORDER_KEY),false,"Revocation clears local ordering without an open tab");
  const afterRemove=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]).spaces.personal.settings.frequentlyVisitedEnabled;

  topSitesPermission=true;
  for(const listener of events.onPermissionAdded.listeners) listener({permissions:['topSites']});
  const addedDeadline=Date.now()+1000;
  while(Date.now()<addedDeadline && session.data.get(constants.SESSION_FREQUENTLY_VISITED_SUPPRESSED_KEY)===true) {
    await new Promise(r=>setTimeout(r,5));
  }
  const cleared=session.data.get(constants.SESSION_FREQUENTLY_VISITED_SUPPRESSED_KEY)!==true;
  const afterAdd=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]).spaces.personal.settings.frequentlyVisitedEnabled;
  assert.equal(prefBefore,true);
  assert.equal(suppressed,true,'permission removal must set the session tombstone');
  assert.equal(afterRemove,true,'permission removal must not rewrite synchronized Show intent');
  assert.equal(cleared,true,'permission restoration must clear the session tombstone');
  assert.equal(afterAdd,true,'permission restoration must not rewrite synchronized Show intent');
  console.log(JSON.stringify({ok:true,suppressed,cleared,prefBefore,afterRemove,afterAdd}));
}

else if (scenario === 'sync-same-marker-divergence') {
  websiteAccess=false;
  const localState=stateWith({personal:[shortcut('shared','https://local.test/',100)]});
  await seedLocalState(localState, {syncEnabled:true,syncInitialized:true,syncBootstrapMode:'local',syncStatus:'ready',lastAppliedSyncRevision:'commit:same'});
  const remoteState=stateWith({personal:[shortcut('shared','https://remote.test/',200)]});
  const remotePersonal=model.workspaceStateNormalized(remoteState,'personal');
  const records=model.flattenStateNormalized(remotePersonal,'remote-device');
  const settings=model.makeSettingsRecordNormalized(remotePersonal,'remote-device');
  const entries={}; for(const [id,record] of records) entries[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent(id)}`]=record;
  entries[constants.SYNC_SETTINGS_KEY]=settings;
  entries[constants.SYNC_DATASET_KEY]={schemaVersion:constants.SYNC_SCHEMA_VERSION,kind:'dataset',updatedAt:200,liveRecordCount:1,settingsModifiedAt:Number(settings.modifiedAt)||0,commitId:'same',originDeviceId:'remote-device'};
  await sync.set(entries);
  const beforeSets=[]; const originalSet=sync.set.bind(sync); sync.set=async items=>{beforeSets.push(clone(items)); return originalSet(items);};
  const result=await send({type:'mosaicsync:reconcile-if-needed'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const merged=findCompactShortcut(raw,'shared');
  assert.equal(merged?.url,'https://remote.test/','semantic divergence under the same marker must apply the newer remote winner');
  assert.notEqual(result?.reason,'already-applied');
  console.log(JSON.stringify({ok:true,result,syncWrites:beforeSets.length}));
}

else if (scenario === 'sync-1310-reset-sentinel-failure-safe') {
  const base=stateWith({
    personal:[shortcut('current','https://current.test/',900)],
    work:[shortcut('current-work','https://current-work.test/',900)]
  });
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  await sync.set({...remotePersonalEntries(base,'current-p'),...remoteWorkEntries(base,'current-w')});

  // Fill the item-count budget so the reset must create capacity before it can
  // add the fixed sentinel. Every capacity-removal boundary must still leave a
  // non-empty namespace if the sentinel write fails.
  const filler={};
  for(let index=sync.data.size;index<constants.SYNC_QUOTA_MAX_ITEMS;index+=1) {
    filler[`mosaicsync.audit.filler.${index}`]={kind:'audit-filler',index};
  }
  await sync.set(filler);
  assert.equal(sync.data.size,constants.SYNC_QUOTA_MAX_ITEMS);

  const normalSet=sync.set.bind(sync);
  sync.set=async items=>{
    if(Object.prototype.hasOwnProperty.call(items||{},constants.SYNC_RESET_INTENT_KEY)) {
      sync.stats.setCalls+=1;
      throw new Error('simulated worker/API stop before reset sentinel durability');
    }
    return normalSet(items);
  };

  const cleared=await send({type:'mosaicsync:clear-sync-data'});
  const remoteAfterFailure=await sync.get(null);
  const metaAfterFailure=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(cleared?.ok,false,'sentinel failure must surface');
  assert.ok(Object.keys(remoteAfterFailure).length>0,'an interrupted reset must never leave an empty namespace without a sentinel');
  assert.equal(remoteAfterFailure[constants.SYNC_RESET_INTENT_KEY],undefined);
  assert.equal(metaAfterFailure.syncInitialized,false,'a remotely mutated reset attempt must remain locally unable to republish');

  // Model an established peer returning with stale local state. Non-empty
  // partial data is existing torn-delivery territory and must not start
  // catastrophic Recovery in the absence of reset authority.
  await local.set({
    [constants.LOCAL_META_KEY]:{...constants.DEFAULT_META,deviceId:'stale-peer',onboardingCompleted:true,syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-10000},
    [constants.LOCAL_SYNC_CONTINUITY_KEY]:{
      schemaVersion:constants.SYNC_CONTINUITY_SCHEMA_VERSION,established:true,lastHealthyAt:fakeNow-10000,
      lastCompleteRevision:'old',lastPublisherDeviceId:'stale-peer',lastResetEpoch:0,personalTombstones:[],workTombstones:[],
      lossState:'none',lossDetectedAt:0,recoveryEligibleAt:0,recoveryAttempts:0,lastRecoveredAt:0
    }
  });
  const peerResult=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const peerContinuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.notEqual(peerResult?.reason,'remote-loss-quarantine');
  assert.notEqual(peerContinuity?.lossState,'quarantine');
  console.log(JSON.stringify({
    ok:true,
    resetFailedSafely:true,
    remainingItems:Object.keys(remoteAfterFailure).length,
    initiatorBlocked:metaAfterFailure.syncInitialized===false,
    stalePeerDidNotRecover:true,
    clearCalls:sync.stats.clearCalls
  }));
}

else if (scenario === 'sync-1310-newer-atomic-outranks-older-live') {
  const waiting=stateWith();
  await seedLocalState(waiting,{
    syncEnabled:true,syncInitialized:false,syncBootstrapMode:'await-remote',syncStatus:'waiting',
    lastAppliedSyncRevision:'',lastAppliedWorkSyncRevision:'',lastAppliedProfileSnapshotRevision:''
  });

  const current=stateWith({
    personal:[shortcut('shared','https://current.test/',900)],
    work:[shortcut('shared-work','https://current-work.test/',900)]
  });
  const currentAtomic=await completeProfileSnapshotFixture(current,{
    deviceId:'same-publisher',commitId:'current-atomic',publishedAt:1000
  });
  const stale=stateWith({
    personal:[shortcut('shared','https://stale.test/',500)],
    work:[shortcut('shared-work','https://stale-work.test/',500)]
  });
  await sync.set({
    ...currentAtomic.entries,
    ...remotePersonalEntries(stale,'stale-personal','same-publisher'),
    ...remoteWorkEntries(stale,'stale-work','same-publisher')
  });

  const result=await send({type:'mosaicsync:restore-from-sync'});
  const restored=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  assert.equal(result?.ok,true);
  assert.equal(result?.sourceKind,'profile-snapshot');
  assert.equal(restored.spaces.personal.shortcuts.find(item=>item.id==='shared')?.url,'https://current.test/');
  assert.equal(restored.spaces.work.shortcuts.find(item=>item.id==='shared-work')?.url,'https://current-work.test/');
  console.log(JSON.stringify({ok:true,newerAtomicSelected:true,sourceKind:result.sourceKind}));
}

else if (scenario === 'sync-1311-reset-marker-blocks-uninitialized-bootstrap') {
  const waiting=stateWith();
  await seedLocalState(waiting,{
    syncEnabled:true,syncInitialized:false,syncBootstrapMode:'await-remote',syncStatus:'waiting',
    lastAppliedSyncRevision:'',lastAppliedWorkSyncRevision:'',lastAppliedProfileSnapshotRevision:''
  });
  const oldRemote=stateWith({
    personal:[shortcut('pre-reset','https://pre-reset.test/',500)],
    work:[shortcut('pre-reset-work','https://pre-reset-work.test/',500)]
  });
  await sync.set({
    ...remotePersonalEntries(oldRemote,'pre-reset-personal','old-device'),
    ...remoteWorkEntries(oldRemote,'pre-reset-work','old-device'),
    [constants.SYNC_RESET_INTENT_KEY]:{
      schemaVersion:constants.SYNC_RESET_INTENT_SCHEMA_VERSION,kind:'reset-intent',epoch:fakeNow-100,
      initiatedByDevice:'reset-device',initiatedAt:fakeNow-100
    }
  });
  const setCallsBefore=sync.stats.setCalls;
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const raw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(result?.reason,'intentional-remote-reset','a valid reset marker must outrank complete old data even for an uninitialized device');
  assert.equal(meta.syncInitialized,false);
  assert.equal(findCompactShortcut(raw,'pre-reset'),null,'pre-reset remote data must not be consumed');
  assert.equal(sync.stats.setCalls,setCallsBefore,'waiting on reset authority must not publish a safety generation');
  console.log(JSON.stringify({ok:true,waitedOnReset:true,remoteWasNotConsumed:true,noSafetyRepublish:true}));
}

else if (scenario === 'sync-1311-restore-live-tombstone-authority') {
  const clean=stateWith({
    personal:[shortcut('keep','https://keep.test/',500)],
    work:[shortcut('work-keep','https://work-keep.test/',500)]
  });
  const waiting=stateWith({
    personal:[shortcut('keep','https://keep.test/',500),shortcut('deleted','https://deleted.test/',100)],
    work:[shortcut('work-keep','https://work-keep.test/',500)]
  });
  await seedLocalState(waiting,{
    syncEnabled:true,syncInitialized:false,syncBootstrapMode:'await-remote',syncStatus:'waiting',
    lastAppliedSyncRevision:'',lastAppliedWorkSyncRevision:'',lastAppliedProfileSnapshotRevision:''
  });
  const atomic=await completeProfileSnapshotFixture(clean,{
    deviceId:'same-publisher',commitId:'atomic-before-delete',publishedAt:1000
  });
  const livePersonal=remotePersonalEntries(clean,'live-after-delete','same-publisher');
  const liveWork=remoteWorkEntries(clean,'live-work-after-delete','same-publisher');
  livePersonal[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('deleted')}`]=model.makeTombstone('deleted','same-publisher',fakeNow-1000);
  await sync.set({...atomic.entries,...livePersonal,...liveWork});

  const result=await send({type:'mosaicsync:restore-from-sync'});
  const restored=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  assert.equal(result?.ok,true);
  assert.equal(result?.sourceKind,'complete-legacy-ledgers','live tombstone authority must prevent an equivalent-looking atomic copy from overriding deletion state');
  assert.equal(findCompactShortcut(restored,'deleted'),null,'deleted shortcut must stay deleted immediately after Restore');
  console.log(JSON.stringify({ok:true,sourceKind:result.sourceKind,deletedStayedDeleted:true}));
}

else if (scenario === 'sync-1311-reset-preserves-live-core-evidence') {
  const base=stateWith({personal:[shortcut('local','https://local.test/',100)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-1000});
  const longUrl=`https://live-core.test/${'x'.repeat(1700)}`;
  const partial=stateWith({personal:[shortcut('last-live',longUrl,100)]});
  const personal=model.workspaceStateNormalized(partial,'personal');
  const liveRecord=model.flattenStateNormalized(personal,'remote-device').get('last-live');
  await sync.set({[`${constants.SYNC_ITEM_PREFIX}${encodeURIComponent('last-live')}`]:liveRecord});
  const filler={};
  for(let index=sync.data.size;index<constants.SYNC_QUOTA_MAX_ITEMS;index+=1) {
    filler[`mosaicsync.audit.meta.${index}`]={kind:'audit-meta',index};
  }
  await sync.set(filler);
  assert.equal(sync.data.size,constants.SYNC_QUOTA_MAX_ITEMS);

  const normalSet=sync.set.bind(sync);
  sync.set=async items=>{
    if(Object.prototype.hasOwnProperty.call(items||{},constants.SYNC_RESET_INTENT_KEY)) {
      sync.stats.setCalls+=1;
      throw new Error('simulated sentinel failure after capacity staging');
    }
    return normalSet(items);
  };
  const cleared=await send({type:'mosaicsync:clear-sync-data'});
  const after=await sync.get(null);
  const keys=Object.keys(after);
  const workPrefix=`${constants.SYNC_SPACE_PREFIX}work.`;
  const liveCoreSurvived=keys.some(key=>key===constants.SYNC_SETTINGS_KEY||key===constants.SYNC_DATASET_KEY||key.startsWith(constants.SYNC_ITEM_PREFIX)||key===`${workPrefix}settings`||key===`${workPrefix}dataset`||key.startsWith(`${workPrefix}item.`));
  assert.equal(cleared?.ok,false);
  assert.equal(after[constants.SYNC_RESET_INTENT_KEY],undefined);
  assert.equal(liveCoreSurvived,true,'capacity staging must preserve a key Recovery itself recognizes as live core');

  await local.set({
    [constants.LOCAL_META_KEY]:{...constants.DEFAULT_META,deviceId:'stale-peer',onboardingCompleted:true,syncEnabled:true,syncInitialized:true,syncStatus:'ready',lastSyncAt:fakeNow-10000},
    [constants.LOCAL_SYNC_CONTINUITY_KEY]:{
      schemaVersion:constants.SYNC_CONTINUITY_SCHEMA_VERSION,established:true,lastHealthyAt:fakeNow-10000,
      lastCompleteRevision:'old',lastPublisherDeviceId:'stale-peer',lastResetEpoch:0,personalTombstones:[],workTombstones:[],
      lossState:'none',lossDetectedAt:0,recoveryEligibleAt:0,recoveryAttempts:0,lastRecoveredAt:0
    }
  });
  const peerResult=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const peerContinuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.notEqual(peerResult?.reason,'remote-loss-quarantine');
  assert.notEqual(peerContinuity?.lossState,'quarantine');
  console.log(JSON.stringify({ok:true,resetFailedSafely:true,liveCoreSurvived:true,peerStayedOutOfRecovery:true}));
}


else if (scenario === 'sync-1315-cross-space-journal-read-fails-closed') {
  const base=stateWith({personal:[shortcut('base','https://base.test/',100)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  const pendingKey=`${constants.LOCAL_PENDING_CROSS_SPACE_SYNC_PREFIX}existing`;
  await local.set({
    [pendingKey]:{
      schemaVersion:1,kind:'intent',intentId:'existing',createdAt:fakeNow-100,
      fromSpaceId:'personal',toSpaceId:'work',shortcutIds:['moved'],
      destination:{placeholder:true},source:{placeholder:true}
    }
  });
  const edited=stateWith({personal:[shortcut('base','https://base.test/',100),shortcut('new','https://new.test/',500)]});
  const oldRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  await local.set({[constants.LOCAL_STATE_KEY]:edited});
  const syncSetsBefore=sync.stats.setCalls;
  local.failNextGetAll=true;
  for(const listener of events.onStorageChanged.listeners) listener({[constants.LOCAL_STATE_KEY]:{oldValue:oldRaw,newValue:edited}},'local');
  await send({type:'mosaicsync:get-sync-status'});
  const pendingAfter=(await local.get(pendingKey))[pendingKey];
  assert.equal(sync.stats.setCalls,syncSetsBefore,'an unreadable durable cross-Space journal must block new Sync publication');
  assert.ok(pendingAfter,'unreadable pending cross-Space authority must remain durable');
  console.log(JSON.stringify({ok:true,blockedPublication:true,pendingPreserved:true}));
}

else if (scenario === 'sync-1315-local-journal-read-fails-closed') {
  const base=stateWith({personal:[shortcut('base','https://base.test/',100)]});
  const edited=stateWith({personal:[shortcut('base','https://base.test/',100),shortcut('new','https://new.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await local.set({
    [constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{
      schemaVersion:1,journalId:'existing-local',createdAt:fakeNow-100,before:clone(base),after:clone(edited)
    },
    [constants.LOCAL_STATE_KEY]:clone(edited)
  });
  const syncSetsBefore=sync.stats.setCalls;
  local.failNextGetKeys.add(constants.LOCAL_PENDING_SYNC_MUTATION_KEY);
  for(const listener of events.onStorageChanged.listeners) listener({[constants.LOCAL_STATE_KEY]:{oldValue:base,newValue:edited}},'local');
  await send({type:'mosaicsync:get-sync-status'});
  const pendingAfter=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(sync.stats.setCalls,syncSetsBefore,'an unreadable durable local mutation journal must block direct fallback publication');
  assert.equal(pendingAfter?.journalId,'existing-local','unreadable local mutation authority must remain durable');
  console.log(JSON.stringify({ok:true,blockedPublication:true,pendingPreserved:true}));
}

else if (scenario === 'sync-1315-cleanup-failure-blocks-disable') {
  const base=stateWith({personal:[shortcut('base','https://base.test/',100)]});
  const edited=stateWith({personal:[shortcut('base','https://base.test/',100),shortcut('pending','https://pending.test/',500)]});
  await seedLocalState(edited,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await local.set({
    [constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{
      schemaVersion:1,journalId:'must-clear',createdAt:fakeNow-100,before:clone(base),after:clone(edited)
    }
  });
  local.failNextRemoveKeys.add(constants.LOCAL_PENDING_SYNC_MUTATION_KEY);
  const failed=await send({type:'mosaicsync:set-sync-enabled',enabled:false});
  let meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  let pending=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(failed?.ok,false,'failed durable cleanup must abort the Sync-disable authority transition');
  assert.equal(meta.syncEnabled,true,'Sync must remain enabled when its pending durable journal could not be cleared');
  assert.equal(pending?.journalId,'must-clear','failed cleanup must preserve the journal for an explicit retry');

  const retried=await send({type:'mosaicsync:set-sync-enabled',enabled:false});
  meta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  pending=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(retried?.ok,true,'the authority transition should succeed once durable storage recovers');
  assert.equal(meta.syncEnabled,false);
  assert.equal(pending,undefined,'successful retry must verify the durable journal was cleared');
  console.log(JSON.stringify({ok:true,failedClosed:true,retrySucceeded:true,journalCleared:true}));
}


else if (scenario === 'sync-13206-bootstrap-local-preserves-newer-journal') {
  const base=stateWith({personal:[shortcut('base','https://base.test/',100)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});

  let releaseFirstSyncSet;
  let firstSyncSetEntered;
  const entered = new Promise(resolve => { firstSyncSetEntered = resolve; });
  const release = new Promise(resolve => { releaseFirstSyncSet = resolve; });
  const normalSyncSet = sync.set.bind(sync);
  let blocked = false;
  sync.set = async items => {
    if (!blocked) {
      blocked = true;
      firstSyncSetEntered();
      await release;
    }
    return normalSyncSet(items);
  };

  const bootPromise=send({type:'mosaicsync:bootstrap-local'});
  await entered;

  const edited=clone(base);
  edited.spaces.personal.shortcuts.push(shortcut('newer','https://newer.test/',900));
  edited.spaces.personal.updatedAt=900;
  edited.updatedAt=900;
  edited.shortcuts=edited.spaces.personal.shortcuts;
  await storageCore.writeLocalState(edited,{
    baseState:storageCore.createWriteBaseline(base),
    recordSyncMutation:true
  });
  const pendingDuring=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.ok(pendingDuring?.journalId,'the concurrent New Tab edit must create durable pending authority');

  releaseFirstSyncSet();
  const result=await bootPromise;
  assert.equal(result?.ok,true);
  const finalLocal=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const pendingAfter=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  const remote=(await sync.get(null));
  const remoteHasNewer=Object.values(remote).some(value=>value && typeof value==='object' && value.id==='newer' && value.kind!=='deleted');

  assert.equal(finalLocal.spaces.personal.shortcuts.some(item=>item.id==='newer'),true,'the newer edit must remain authoritative locally');
  assert.equal(remoteHasNewer,false,'the older authoritative publication must not pretend it included the later edit');
  assert.equal(pendingAfter?.journalId,pendingDuring.journalId,'bootstrapLocal must preserve a newer journal generation it did not publish');
  console.log(JSON.stringify({ok:true,pendingPreserved:true,localHasNewer:true,remoteHasNewer:false}));
}

else if (scenario === 'sync-13206-bootstrap-remote-preserves-newer-journal') {
  const base=stateWith({
    personal:[shortcut('base','https://base.test/',100)],
    work:[shortcut('work-base','https://work-base.test/',100)]
  });
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await sync.set({
    ...remotePersonalEntries(base,'remote-personal','remote-device'),
    ...remoteWorkEntries(base,'remote-work','remote-device')
  });

  let releaseFirstSyncSet;
  let firstSyncSetEntered;
  const entered = new Promise(resolve => { firstSyncSetEntered = resolve; });
  const release = new Promise(resolve => { releaseFirstSyncSet = resolve; });
  const normalSyncSet = sync.set.bind(sync);
  let blocked = false;
  sync.set = async items => {
    if (!blocked) {
      blocked = true;
      firstSyncSetEntered();
      await release;
    }
    return normalSyncSet(items);
  };

  const restorePromise=send({type:'mosaicsync:restore-from-sync'});
  await entered;

  const currentRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const current=model.normalizeState(currentRaw);
  const edited=clone(current);
  edited.spaces.personal.shortcuts.push(shortcut('newer-remote-race','https://newer-remote-race.test/',950));
  edited.spaces.personal.updatedAt=950;
  edited.updatedAt=950;
  edited.shortcuts=edited.spaces.personal.shortcuts;
  await storageCore.writeLocalState(edited,{
    baseState:storageCore.createWriteBaseline(current),
    recordSyncMutation:true
  });
  const pendingDuring=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.ok(pendingDuring?.journalId,'the concurrent edit during restore must be durably journaled');

  releaseFirstSyncSet();
  const result=await restorePromise;
  assert.equal(result?.ok,true);
  const finalLocal=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const pendingAfter=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(finalLocal.spaces.personal.shortcuts.some(item=>item.id==='newer-remote-race'),true,'the later edit must remain local');
  assert.equal(pendingAfter?.journalId,pendingDuring.journalId,'bootstrapRemote must not delete a journal generation created after its initial baseline');
  console.log(JSON.stringify({ok:true,pendingPreserved:true,localHasNewer:true}));
}

else if (scenario === 'sync-13206-await-remote-preserves-concurrent-edit') {
  const localBase=stateWith({personal:[shortcut('local-before-sync','https://local-before-sync.test/',150)]});
  const remoteBase=stateWith({
    personal:[shortcut('remote','https://remote.test/',500)],
    work:[shortcut('remote-work','https://remote-work.test/',500)]
  });
  await seedLocalState(localBase,{
    syncEnabled:true,
    syncInitialized:false,
    syncBootstrapMode:'await-remote',
    syncStatus:'waiting'
  });
  await sync.set({
    ...remotePersonalEntries(remoteBase,'remote-personal-await','remote-device'),
    ...remoteWorkEntries(remoteBase,'remote-work-await','remote-device')
  });

  bootstrapRaceLockArmed = true;
  bootstrapRaceLockCount = 0;
  const reconcilePromise=send({type:'mosaicsync:reconcile-now'});
  await delayedBootstrapLockEntered;

  const currentRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const current=model.normalizeState(currentRaw);
  const edited=clone(current);
  edited.spaces.personal.shortcuts.push(shortcut('during-delivery-edit','https://during-delivery-edit.test/',999));
  edited.spaces.personal.updatedAt=999;
  edited.updatedAt=999;
  edited.shortcuts=edited.spaces.personal.shortcuts;
  await storageCore.writeLocalState(edited,{
    baseState:storageCore.createWriteBaseline(current),
    recordSyncMutation:false
  });

  releaseDelayedBootstrapLock();
  const result=await reconcilePromise;
  assert.equal(result?.ok,true);
  const finalLocal=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  assert.equal(finalLocal.spaces.personal.shortcuts.some(item=>item.id==='during-delivery-edit'),true,
    'automatic await-remote bootstrap must rebase and preserve an edit committed after its baseline');
  assert.equal(finalLocal.spaces.personal.shortcuts.some(item=>item.id==='remote'),true,
    'the verified remote profile must still be applied');
  console.log(JSON.stringify({ok:true,editSurvived:true,action:result?.action||'',lockRequests:bootstrapRaceLockCount}));
}

else if (scenario === 'sync-13206-restore-preserves-concurrent-edit') {
  const base=stateWith({
    personal:[shortcut('base','https://base.test/',100)],
    work:[shortcut('work-base','https://work-base.test/',100)]
  });
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await sync.set({
    ...remotePersonalEntries(base,'remote-personal-overwrite','remote-device'),
    ...remoteWorkEntries(base,'remote-work-overwrite','remote-device')
  });

  bootstrapRaceLockArmed = true;
  bootstrapRaceLockCount = 0;
  const restorePromise=send({type:'mosaicsync:restore-from-sync'});
  await delayedBootstrapLockEntered;

  const currentRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const current=model.normalizeState(currentRaw);
  const edited=clone(current);
  edited.spaces.personal.shortcuts.push(shortcut('concurrent-user-edit','https://concurrent-user-edit.test/',999));
  edited.spaces.personal.updatedAt=999;
  edited.updatedAt=999;
  edited.shortcuts=edited.spaces.personal.shortcuts;
  await storageCore.writeLocalState(edited,{
    baseState:storageCore.createWriteBaseline(current),
    recordSyncMutation:true
  });
  const pendingDuring=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.ok(pendingDuring?.journalId,'concurrent edit must be durable before restore resumes');

  releaseDelayedBootstrapLock();
  const result=await restorePromise;
  assert.equal(result?.ok,true);
  const finalLocal=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const pendingAfter=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(finalLocal.spaces.personal.shortcuts.some(item=>item.id==='concurrent-user-edit'),true,
    'explicit Restore must rebase and preserve a concurrent persisted user edit');
  assert.equal(pendingAfter?.journalId,pendingDuring.journalId,
    'Restore completion must not delete the concurrent edit journal that replaced its entry-time generation');
  console.log(JSON.stringify({ok:true,editSurvived:true,pendingPreserved:true,lockRequests:bootstrapRaceLockCount}));
}


else if (scenario === 'sync-13206-bootstrap-local-snapshot-journal-gap-preserves-newer') {
  const base=stateWith({personal:[shortcut('base','https://base.test/',100)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});

  let signalPendingRead;
  let releasePendingRead;
  const entered = new Promise(resolve => { signalPendingRead = resolve; });
  const release = new Promise(resolve => { releasePendingRead = resolve; });
  const normalLocalGet = local.get.bind(local);
  let blocked = false;
  local.get = async keys => {
    if (!blocked && keys === constants.LOCAL_PENDING_SYNC_MUTATION_KEY) {
      blocked = true;
      signalPendingRead();
      await release;
    }
    return normalLocalGet(keys);
  };

  const bootPromise=send({type:'mosaicsync:bootstrap-local'});
  await entered;

  // The bootstrap already captured `base`, but its separate journal read has not
  // resolved yet. Commit a newer state+journal atomically in this exact gap.
  const edited=clone(base);
  edited.spaces.personal.shortcuts.push(shortcut('gap-edit','https://gap-edit.test/',925));
  edited.spaces.personal.updatedAt=925;
  edited.updatedAt=925;
  edited.shortcuts=edited.spaces.personal.shortcuts;
  await storageCore.writeLocalState(edited,{
    baseState:storageCore.createWriteBaseline(base),
    recordSyncMutation:true
  });
  const pendingDuring=(await normalLocalGet(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.ok(pendingDuring?.journalId);

  releasePendingRead();
  const result=await bootPromise;
  assert.equal(result?.ok,true);
  const pendingAfter=(await normalLocalGet(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  const remote=(await sync.get(null));
  const remoteHasGapEdit=Object.values(remote).some(value=>value && typeof value==='object' && value.id==='gap-edit' && value.kind!=='deleted');
  assert.equal(remoteHasGapEdit,false,'bootstrapLocal must publish only the state it captured before the gap edit');
  assert.equal(pendingAfter?.journalId,pendingDuring.journalId,
    'a journal read after snapshot capture is not superseded unless its after-state matches that captured snapshot');
  console.log(JSON.stringify({ok:true,pendingPreserved:true,remoteHasGapEdit:false}));
}

else if (scenario === 'sync-13206-await-remote-late-uninitialized-edit-is-published') {
  const localBase=stateWith({personal:[shortcut('local-before-sync','https://local-before-sync.test/',150)]});
  const remoteBase=stateWith({
    personal:[shortcut('remote','https://remote.test/',500)],
    work:[shortcut('remote-work','https://remote-work.test/',500)]
  });
  await seedLocalState(localBase,{
    syncEnabled:true,
    syncInitialized:false,
    syncBootstrapMode:'await-remote',
    syncStatus:'waiting'
  });
  await sync.set({
    ...remotePersonalEntries(remoteBase,'remote-personal-late','remote-device'),
    ...remoteWorkEntries(remoteBase,'remote-work-late','remote-device')
  });

  let signalQuotaRead;
  let releaseQuotaRead;
  const entered = new Promise(resolve => { signalQuotaRead = resolve; });
  const release = new Promise(resolve => { releaseQuotaRead = resolve; });
  const normalGetBytes = sync.getBytesInUse.bind(sync);
  let blocked = false;
  sync.getBytesInUse = async keys => {
    if (!blocked) {
      blocked = true;
      signalQuotaRead();
      await release;
    }
    return normalGetBytes(keys);
  };

  const reconcilePromise=send({type:'mosaicsync:reconcile-now'});
  await entered;

  // bootstrapRemote has committed its merged local state, but durable meta is
  // still uninitialized while refreshQuota is paused. This user edit therefore
  // cannot create an outbound journal yet and must be swept into bootstrap before
  // the authority handoff completes.
  const currentRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const current=model.normalizeState(currentRaw);
  const edited=clone(current);
  edited.spaces.personal.shortcuts.push(shortcut('late-uninitialized-edit','https://late-uninitialized-edit.test/',997));
  edited.spaces.personal.updatedAt=997;
  edited.updatedAt=997;
  edited.shortcuts=edited.spaces.personal.shortcuts;
  await storageCore.writeLocalState(edited,{
    baseState:storageCore.createWriteBaseline(current),
    recordSyncMutation:true
  });
  const pendingDuring=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.equal(pendingDuring,undefined,'durable meta is still uninitialized in this deliberately exposed handoff window');

  releaseQuotaRead();
  const result=await reconcilePromise;
  assert.equal(result?.ok,true);
  const finalLocal=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const remote=(await sync.get(null));
  const remoteHasLate=Object.values(remote).some(value=>value && typeof value==='object' && value.id==='late-uninitialized-edit' && value.kind!=='deleted');
  assert.equal(finalLocal.spaces.personal.shortcuts.some(item=>item.id==='late-uninitialized-edit'),true);
  assert.equal(remoteHasLate,true,
    'first-Sync bootstrap must re-read and publish an edit that committed before initialized durable authority became active');
  console.log(JSON.stringify({ok:true,lateEditPreserved:true,lateEditPublished:true}));
}


else if (scenario === 'adjudicate-claude-f1-post-recheck-stale-meta') {
  const localBase=stateWith({personal:[shortcut('local-before-sync','https://local-before-sync.test/',150)]});
  const remoteBase=stateWith({
    personal:[shortcut('remote','https://remote.test/',500)],
    work:[shortcut('remote-work','https://remote-work.test/',500)]
  });
  await seedLocalState(localBase,{
    syncEnabled:true,
    syncInitialized:false,
    syncBootstrapMode:'await-remote',
    syncStatus:'waiting'
  });
  await sync.set({
    ...remotePersonalEntries(remoteBase,'remote-personal-f1','remote-device'),
    ...remoteWorkEntries(remoteBase,'remote-work-f1','remote-device')
  });

  const reconcilePromise=send({type:'mosaicsync:reconcile-now'});
  await postHandoffContinuityEntered;

  // We are now after bootstrapRemote's one-time post-initialization local-state
  // recheck. Durable meta is initialized, while a New Tab may still have stale
  // cached meta from before the storage.onChanged notification. New Tab persistence
  // must describe this as a Sync-eligible user mutation and let durable meta decide
  // whether journal authority is active.
  const durableMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  assert.equal(durableMeta?.syncInitialized,true,'hook must be after durable Sync authority initialization');
  const currentRaw=(await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const current=model.normalizeState(currentRaw);
  const edited=clone(current);
  edited.spaces.personal.shortcuts.push(shortcut('post-recheck-stale-meta-edit','https://post-recheck-stale-meta.test/',998));
  edited.spaces.personal.updatedAt=998;
  edited.updatedAt=998;
  edited.shortcuts=edited.spaces.personal.shortcuts;
  await storageCore.writeLocalState(edited,{
    baseState:storageCore.createWriteBaseline(current),
    recordSyncMutation:true
  });
  const pendingDuring=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  assert.ok(pendingDuring?.journalId,'initialized durable authority must journal the late Sync-eligible edit despite stale cached UI meta');

  releasePostHandoffContinuityWrite();
  const result=await reconcilePromise;
  assert.equal(result?.ok,true);
  const finalLocal=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const pendingAfter=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  const remote=(await sync.get(null));
  const localHas=finalLocal.spaces.personal.shortcuts.some(item=>item.id==='post-recheck-stale-meta-edit');
  const remoteHas=Object.values(remote).some(value=>value && typeof value==='object' && value.id==='post-recheck-stale-meta-edit' && value.kind!=='deleted');
  assert.equal(pendingAfter?.journalId,pendingDuring.journalId,'bootstrap must preserve the later journal generation it did not publish');
  const second=await send({type:'mosaicsync:reconcile-now'});
  const remote2=(await sync.get(null));
  const remoteHasAfterReconcile=Object.values(remote2).some(value=>value && typeof value==='object' && value.id==='post-recheck-stale-meta-edit' && value.kind!=='deleted');
  const pendingAfterReconcile=(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY];
  console.log(JSON.stringify({ok:true,localHas,remoteHas,pendingAfter:Boolean(pendingAfter),pendingPreserved:true,secondOk:second?.ok,remoteHasAfterReconcile,pendingAfterReconcile:Boolean(pendingAfterReconcile)}));
}

else if (scenario === 'recovery-manager-132010-safe-cleanup') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,deviceId:'device-b',deviceName:'Current'});
  const localOld=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'local-old',publishedAt:100});
  const localNew=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'local-new',publishedAt:200});
  const remoteOld=await modernCompleteProfileSnapshotFixture(base,{deviceId:'old-device',commitId:'remote-old',publishedAt:300});
  const remoteNew=await modernCompleteProfileSnapshotFixture(base,{deviceId:'old-device',commitId:'remote-new',publishedAt:400});
  const liveSentinels={
    [constants.SYNC_DATASET_KEY]:{kind:'dataset',schemaVersion:constants.SYNC_SCHEMA_VERSION,commitId:'live',updatedAt:999,liveRecordCount:0,settingsModifiedAt:0},
    [constants.SYNC_RESET_INTENT_KEY]:{schemaVersion:constants.SYNC_RESET_INTENT_SCHEMA_VERSION,kind:'reset-intent',intentId:'keep-reset',updatedAt:998},
    [`${constants.SYNC_DEVICE_NAME_PREFIX}${encodeURIComponent('old-device')}`]:{schemaVersion:constants.SYNC_DEVICE_NAME_SCHEMA_VERSION,kind:'device-name',deviceId:'old-device',name:'Old device',updatedAt:997}
  };
  await sync.set({...localOld.entries,...localNew.entries,...remoteOld.entries,...remoteNew.entries,...liveSentinels});
  const before=await send({type:'mosaicsync:get-recovery-copies'});
  assert.equal(before?.ok,true);
  assert.equal(before.safeCleanupCount,2);
  const result=await send({type:'mosaicsync:cleanup-recovery-copies',mode:'superseded'});
  assert.equal(result?.ok,true);
  assert.equal(result.removedGenerations,2);
  const after=await sync.get(null);
  assert.equal(Object.hasOwn(after,localOld.rootKey),false);
  assert.equal(Object.hasOwn(after,remoteOld.rootKey),false);
  assert.equal(Object.hasOwn(after,localNew.rootKey),true);
  assert.equal(Object.hasOwn(after,remoteNew.rootKey),true);
  for (const key of Object.keys(liveSentinels)) assert.equal(Object.hasOwn(after,key),true,`manual Recovery cleanup touched unrelated key ${key}`);
  console.log(JSON.stringify({ok:true,safeCleanupCount:before.safeCleanupCount,removedGenerations:result.removedGenerations,newestProtected:true,unrelatedKeysProtected:true}));
}

else if (scenario === 'recovery-manager-133094-display-hint') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  const own=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'own',publishedAt:500});
  const remote=await modernCompleteProfileSnapshotFixture(base,{deviceId:'old-device',commitId:'remote',publishedAt:400});
  const remoteOld=await modernCompleteProfileSnapshotFixture(base,{deviceId:'old-device',commitId:'older',publishedAt:300});
  const matureMeta={syncEnabled:true,syncInitialized:true,deviceId:'device-b',deviceSnapshotGcPass:10,
    deviceSnapshotRootSeenPass:{[own.rootKey]:1,[remote.rootKey]:1,[remoteOld.rootKey]:1}};
  await seedLocalState(base,matureMeta);
  await sync.set({...own.entries,...remote.entries});
  const oneEach=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(oneEach.recoveryOldDeviceHintAvailable,true,'mature remote copy with a current-device fallback permits the hint');
  const model=await send({type:'mosaicsync:get-recovery-copies'});
  assert.equal(model.devices.find(d=>d.deviceId==='old-device')?.canRemoveDevice,true,
    'hint must agree with the actual Remove device copies button');
  // The button is eligible, but removing the device first publishes another
  // complete copy of this computer. With only ~1 KB left, even the current
  // verified copy cannot fit, so Settings must not recommend the dead end.
  const usedBeforeFiller=await sync.getBytesInUse(null);
  const fillerKey='mosaicsync.sync.readonly-hint-filler';
  const fillerValue={kind:'display-filler',text:'x'.repeat(Math.max(0,102400-usedBeforeFiller-1100-150))};
  await sync.set({[fillerKey]:fillerValue});
  const nearlyFull=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(nearlyFull.recoveryOldDeviceHintAvailable,false,
    'eligible old-device button cannot be recommended without space for a fresh own snapshot');
  const stillRemovable=await send({type:'mosaicsync:get-recovery-copies'});
  assert.equal(stillRemovable.devices.find(d=>d.deviceId==='old-device')?.canRemoveDevice,true,
    'storage-space check only controls the hint, not Recovery deletion authority');
  await sync.remove(fillerKey);
  await seedLocalState(base,{...matureMeta,deviceSnapshotGcPass:1});
  const immature=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(immature.recoveryOldDeviceHintAvailable,false,'unmatured old-device copies must not produce an unusable hint');
  const immatureModel=await send({type:'mosaicsync:get-recovery-copies'});
  assert.equal(immatureModel.devices.find(d=>d.deviceId==='old-device')?.canRemoveDevice,false,
    'unmatured old-device copies must not offer the button');
  await seedLocalState(base,matureMeta);
  await sync.set({...remoteOld.entries});
  const hasOlder=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(hasOlder.recoveryOldDeviceHintAvailable,false,'removable older copy suppresses hint');
  await sync.remove(Object.keys(remoteOld.entries));
  await sync.remove(Object.keys(own.entries));
  const missingFallback=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(missingFallback.recoveryOldDeviceHintAvailable,false,'missing own verified fallback suppresses hint');
  await sync.set({...own.entries});
  await sync.remove(Object.keys(remote.entries));
  const onlyCurrent=await send({type:'mosaicsync:get-sync-status'});
  assert.equal(onlyCurrent.recoveryOldDeviceHintAvailable,false,'no other device suppresses hint');
  assert.ok(Number(oneEach.usage.itemCount) >= Object.keys(own.entries).length+Object.keys(remote.entries).length,
    'display item count includes the full namespace');
  console.log(JSON.stringify({ok:true,oneEach:true,nearlyFull:false,immature:false,hasOlder:false,missingFallback:false,onlyCurrent:false}));
}

else if (scenario === 'recovery-manager-132010-device-revalidation') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  const current=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'current',publishedAt:500});
  const remote=await modernCompleteProfileSnapshotFixture(base,{deviceId:'old-device',commitId:'remote',publishedAt:400});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,deviceId:'device-b',deviceSnapshotGcPass:10,deviceSnapshotRootSeenPass:{[current.rootKey]:1,[remote.rootKey]:1}});
  await sync.set({...current.entries,...remote.entries});
  const originalGet=sync.get.bind(sync);
  let sawFreshSurvivor=false;
  let removedCurrentFallbacks=false;
  sync.get=async keys=>{
    if (keys===null || keys===undefined) {
      const visible=Object.fromEntries([...sync.data].map(([key,value])=>[key,clone(value)]));
      const currentRoots=deviceSnapshotRootEntries(visible,'device-b').map(([key])=>key);
      if (!sawFreshSurvivor && currentRoots.some(key=>key!==current.rootKey)) {
        sawFreshSurvivor=true;
      } else if (sawFreshSurvivor && !removedCurrentFallbacks) {
        removedCurrentFallbacks=true;
        for (const key of [...sync.data.keys()]) {
          if (key.startsWith(`${constants.SYNC_DEVICE_SNAPSHOT_PREFIX}${encodeURIComponent('device-b')}`)) sync.data.delete(key);
        }
      }
    }
    return originalGet(keys);
  };
  const result=await send({type:'mosaicsync:cleanup-recovery-copies',mode:'device',deviceId:'old-device'});
  assert.equal(result?.ok,false,'cleanup must fail closed if every current-device fallback disappears before final revalidation');
  const after=await sync.get(null);
  assert.equal(Object.hasOwn(after,remote.rootKey),true,'old-device Recovery must survive cancelled revalidation');
  console.log(JSON.stringify({ok:true,revalidationCancelled:true,remotePreserved:true,freshSurvivorWasTested:sawFreshSurvivor}));
}

else if (scenario === 'recovery-manager-132010-remove-failure') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,deviceId:'device-b'});
  const old=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'old',publishedAt:100});
  const newest=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'new',publishedAt:200});
  await sync.set({...old.entries,...newest.entries});
  sync.failNextRemoveKeys.add(old.rootKey);
  const failedResponse=await send({type:'mosaicsync:cleanup-recovery-copies',mode:'generation',rootKey:old.rootKey});
  assert.equal(failedResponse?.ok,false,'storage removal failure must return explicit failure instead of cleanup success');
  const after=await sync.get(null);
  assert.equal(Object.hasOwn(after,old.rootKey),true);
  assert.equal(Object.hasOwn(after,newest.rootKey),true);
  console.log(JSON.stringify({ok:true,failedClosed:failedResponse?.ok===false,oldPreserved:true,newestPreserved:true}));
}


else if (scenario === 'corrective-133019-device-cleanup-survivor') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  const current=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-a',commitId:'current',publishedAt:500});
  const remote=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'remote',publishedAt:400});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,deviceId:'device-a',deviceName:'A',lastAppliedWorkSyncRevision:'work-seed',lastAppliedProfileSnapshotRevision:'profile-seed',deviceSnapshotGcPass:10,deviceSnapshotRootSeenPass:{[current.rootKey]:1,[remote.rootKey]:1}});
  await sync.set({...current.entries,...remote.entries});
  const before=await sync.get(null);
  const beforeOwn=deviceSnapshotRootEntries(before,'device-a').map(([key])=>key);
  const result=await send({type:'mosaicsync:cleanup-recovery-copies',mode:'device',deviceId:'device-b'});
  assert.equal(result?.ok,true,'whole-device cleanup should succeed after establishing a fresh local survivor');
  const after=await sync.get(null);
  const afterOwn=deviceSnapshotRootEntries(after,'device-a').map(([key])=>key);
  assert.ok(afterOwn.length>=1,'acting device must retain a complete Recovery generation');
  assert.ok(afterOwn.some(key=>!beforeOwn.includes(key)),'whole-device cleanup must publish a fresh post-plan survivor generation');
  assert.equal(Object.hasOwn(after,remote.rootKey),false,'target device generations should still be removed');
  console.log(JSON.stringify({ok:true,freshSurvivor:true,targetRemoved:true,beforeOwn,afterOwn}));
}

else if (scenario === 'corrective-133019-recovery-self-heal') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'device-a'});
  const enabled=await send({type:'mosaicsync:set-sync-enabled',enabled:true});
  assert.equal(enabled?.ok,true);
  const bootstrapped=await send({type:'mosaicsync:bootstrap-local'});
  assert.equal(bootstrapped?.ok,true);
  let all=await sync.get(null);
  const existing=deviceSnapshotRootEntries(all,'device-a').map(([key])=>key);
  assert.ok(existing.length>=1,'fixture must begin with a complete current-device Recovery generation');
  const recoveryKeys=Object.keys(all).filter(key=>key.startsWith(constants.SYNC_DEVICE_SNAPSHOT_PREFIX));
  await sync.remove(recoveryKeys);
  assert.equal(deviceSnapshotRootEntries(await sync.get(null),'device-a').length,0,'fixture must remove every current-device Recovery generation');
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.equal(result?.ok,true);
  all=await sync.get(null);
  const repaired=deviceSnapshotRootEntries(all,'device-a').map(([key])=>key);
  assert.ok(repaired.length>=1,'healthy unchanged reconcile must repair a missing current-device Recovery generation');
  console.log(JSON.stringify({ok:true,repaired:true,reason:result?.reason||'',repairedRoots:repaired}));
}

else if (scenario === 'corrective-133019-stale-sync-error-heal') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'device-a'});
  const enabled=await send({type:'mosaicsync:set-sync-enabled',enabled:true});
  assert.equal(enabled?.ok,true);
  const bootstrapped=await send({type:'mosaicsync:bootstrap-local'});
  assert.equal(bootstrapped?.ok,true);
  const healthy=await storageCore.readLocalMeta();
  await storageCore.writeLocalMeta({...healthy,syncStatus:'error',lastSyncError:'null has no properties'});
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.equal(result?.ok,true);
  assert.equal(result?.reason,'already-applied');
  const healed=await storageCore.readLocalMeta();
  assert.equal(healed.syncStatus,'ready','a successful authoritative no-op reconcile must clear stale non-quota error status');
  assert.equal(healed.lastSyncError,'','a successful authoritative no-op reconcile must clear stale exception text');
  assert.equal(result?.meta?.syncStatus,'ready','returned meta must match healed persisted status');
  assert.equal(result?.meta?.lastSyncError,'');
  console.log(JSON.stringify({ok:true,healed:true,reason:result.reason}));
}


else if (scenario === 'corrective-133019-quota-error-preserved') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)]});
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'device-a'});
  const enabled=await send({type:'mosaicsync:set-sync-enabled',enabled:true});
  assert.equal(enabled?.ok,true);
  const bootstrapped=await send({type:'mosaicsync:bootstrap-local'});
  assert.equal(bootstrapped?.ok,true);
  const healthy=await storageCore.readLocalMeta();
  const quotaMessage='Firefox Sync storage quota was exceeded.';
  await storageCore.writeLocalMeta({...healthy,syncStatus:'error',lastSyncError:quotaMessage});
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  assert.equal(result?.ok,true);
  assert.equal(result?.reason,'already-applied');
  const preserved=await storageCore.readLocalMeta();
  assert.equal(preserved.syncStatus,'error','generic healthy reconciliation must not erase the explicit quota error');
  assert.equal(preserved.lastSyncError,quotaMessage);
  console.log(JSON.stringify({ok:true,preserved:true,reason:result.reason}));
}


else if (scenario === 'corrective-133020-torn-personal-live-guard' || scenario === 'corrective-133020-torn-work-live-guard') {
  const tornPersonal = scenario.endsWith('torn-personal-live-guard');
  const base=stateWith({
    personal:[shortcut('safe-personal','https://safe-personal.test/',100)],
    work:[shortcut('safe-work','https://safe-work.test/',100)]
  });
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'device-a'});
  assert.equal((await send({type:'mosaicsync:set-sync-enabled',enabled:true}))?.ok,true);
  assert.equal((await send({type:'mosaicsync:bootstrap-local'}))?.ok,true);

  const healthyAll=await sync.get(null);
  const liveEntries=Object.fromEntries(Object.entries(healthyAll).filter(([key]) =>
    key === constants.SYNC_SETTINGS_KEY || key === constants.SYNC_DATASET_KEY || key.startsWith(constants.SYNC_ITEM_PREFIX) ||
    key === `${constants.SYNC_SPACE_PREFIX}work.settings` || key === `${constants.SYNC_SPACE_PREFIX}work.dataset` ||
    key.startsWith(`${constants.SYNC_SPACE_PREFIX}work.item.`)
  ));
  const fallback=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'fallback',publishedAt:700});

  // Remove every current-device Recovery generation, then leave only one live
  // ledger complete. The other side is intentionally torn but can be reconstructed
  // from another device's complete Recovery snapshot. This is the exact boundary
  // where .19 confused fallback-complete with live-complete.
  const ownRecoveryKeys=Object.keys(healthyAll).filter(key=>key.startsWith(`${constants.SYNC_DEVICE_SNAPSHOT_PREFIX}${encodeURIComponent('device-a')}`));
  await sync.clear();
  await sync.set({...fallback.entries});
  if (tornPersonal) {
    for (const [key,value] of Object.entries(liveEntries)) {
      if (key.startsWith(`${constants.SYNC_SPACE_PREFIX}work.`)) await sync.set({[key]:value});
    }
    // Keep one Personal live signal so catastrophic-loss quarantine does not own
    // this partial-delivery case.
    await sync.set({[constants.SYNC_SETTINGS_KEY]:liveEntries[constants.SYNC_SETTINGS_KEY]});
  } else {
    for (const [key,value] of Object.entries(liveEntries)) {
      if (!key.startsWith(`${constants.SYNC_SPACE_PREFIX}work.`)) await sync.set({[key]:value});
    }
  }
  assert.equal(deviceSnapshotRootEntries(await sync.get(null),'device-a').length,0);
  const healthyMeta=await storageCore.readLocalMeta();
  await storageCore.writeLocalMeta({...healthyMeta,syncStatus:'error',lastSyncError:'simulated transient failure'});

  const partial=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const afterPartial=await storageCore.readLocalMeta();
  const partialOwn=deviceSnapshotRootEntries(await sync.get(null),'device-a').map(([key])=>key);
  assert.equal(partial?.reason,'already-applied','partial non-zero live delivery remains existing torn-delivery handling');
  assert.equal(partialOwn.length,0,'torn live delivery must not manufacture a current-device Recovery generation');
  assert.equal(afterPartial.syncStatus,'error','torn live delivery must not clear a generic Sync error');
  assert.equal(afterPartial.lastSyncError,'simulated transient failure');

  // Once the missing live ledger arrives, the same no-op reconcile becomes an
  // authoritative complete-live proof. It must then perform both intended .19
  // side effects: repair the missing own Recovery copy and clear the stale error.
  await sync.set(liveEntries);
  const complete=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const afterComplete=await storageCore.readLocalMeta();
  const completeOwn=deviceSnapshotRootEntries(await sync.get(null),'device-a').map(([key])=>key);
  assert.equal(complete?.reason,'already-applied');
  assert.ok(completeOwn.length>=1,'complete live delivery must converge by repairing the missing own Recovery generation');
  assert.equal(afterComplete.syncStatus,'ready');
  assert.equal(afterComplete.lastSyncError,'','complete live delivery must clear the stale generic Sync error');
  console.log(JSON.stringify({ok:true,tornPersonal,partialGuarded:true,completeConverged:true,partialOwn,completeOwn}));
}

else if (scenario === 'corrective-133020-total-live-wipe-negative-control') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)],work:[shortcut('work','https://work.test/',100)]});
  await seedLocalState(base,{syncEnabled:false,syncInitialized:false,syncBootstrapMode:'none',syncStatus:'off',deviceId:'device-a'});
  assert.equal((await send({type:'mosaicsync:set-sync-enabled',enabled:true}))?.ok,true);
  assert.equal((await send({type:'mosaicsync:bootstrap-local'}))?.ok,true);
  const fallback=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'fallback-wipe',publishedAt:700});
  await sync.clear();
  await sync.set(fallback.entries);
  const meta=await storageCore.readLocalMeta();
  await storageCore.writeLocalMeta({...meta,syncStatus:'error',lastSyncError:'simulated transient failure'});
  const result=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const after=await storageCore.readLocalMeta();
  assert.equal(result?.reason,'remote-loss-quarantine','a total live wipe must remain owned by catastrophic-loss quarantine');
  assert.equal(deviceSnapshotRootEntries(await sync.get(null),'device-a').length,0,'quarantine must not run unchanged-state Recovery self-heal');
  assert.equal(after.syncStatus,'error','quarantine must not erase an unrelated current generic Sync error');
  assert.equal(after.lastSyncError,'simulated transient failure');
  console.log(JSON.stringify({ok:true,quarantined:true,noRepair:true,errorPreserved:true}));
}

else if (scenario === 'corrective-133020-frozen-target-survives-post-plan-generation') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)],work:[shortcut('work','https://work.test/',100)]});
  const current=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-a',commitId:'current-a',publishedAt:500});
  const oldTarget=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'old-b',publishedAt:400});
  const newTarget=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'new-b',publishedAt:900});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,deviceId:'device-a',deviceName:'A',deviceSnapshotGcPass:10,deviceSnapshotRootSeenPass:{[current.rootKey]:1,[oldTarget.rootKey]:1}});
  await sync.set({...current.entries,...oldTarget.entries});

  const originalGet=sync.get.bind(sync);
  let sawFreshSurvivor=false;
  let injectedPostPlan=false;
  sync.get=async keys=>{
    if (keys===null || keys===undefined) {
      const visible=Object.fromEntries([...sync.data].map(([key,value])=>[key,clone(value)]));
      const currentRoots=deviceSnapshotRootEntries(visible,'device-a').map(([key])=>key);
      if (!sawFreshSurvivor && currentRoots.some(key=>key!==current.rootKey)) {
        sawFreshSurvivor=true;
      } else if (sawFreshSurvivor && !injectedPostPlan) {
        injectedPostPlan=true;
        for (const [key,value] of Object.entries(newTarget.entries)) sync.data.set(key,clone(value));
      }
    }
    return originalGet(keys);
  };

  const result=await send({type:'mosaicsync:cleanup-recovery-copies',mode:'device',deviceId:'device-b'});
  assert.equal(result?.ok,false,'a newly observed target generation should now cancel whole-device cleanup rather than expand destructive authority');
  assert.equal(sawFreshSurvivor,true,'fixture must observe the post-plan acting-device survivor');
  assert.equal(injectedPostPlan,true,'fixture must publish a target generation after the original delete plan');
  const after=await originalGet(null);
  assert.equal(Object.hasOwn(after,oldTarget.rootKey),true,'the original target generation must remain when fresh target state invalidates whole-device maturity');
  assert.equal(Object.hasOwn(after,newTarget.rootKey),true,'a target generation published after plan capture must never be added to the delete set');
  console.log(JSON.stringify({ok:true,cancelled:true,oldPreserved:true,newSurvived:true}));
}

else if (scenario === 'corrective-133020-survivor-publication-failure-aborts-cleanup') {
  const base=stateWith({personal:[shortcut('safe','https://safe.test/',100)],work:[shortcut('work','https://work.test/',100)]});
  const current=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-a',commitId:'current-a',publishedAt:500});
  const target=await modernCompleteProfileSnapshotFixture(base,{deviceId:'device-b',commitId:'target-b',publishedAt:400});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,deviceId:'device-a',deviceName:'A',deviceSnapshotGcPass:10,deviceSnapshotRootSeenPass:{[current.rootKey]:1,[target.rootKey]:1}});
  await sync.set({...current.entries,...target.entries});
  const originalSet=sync.set.bind(sync);
  sync.set=async()=>{ throw new Error('simulated survivor publication failure'); };
  const result=await send({type:'mosaicsync:cleanup-recovery-copies',mode:'device',deviceId:'device-b'});
  sync.set=originalSet;
  assert.equal(result?.ok,false,'failed post-plan survivor publication must fail whole-device cleanup closed');
  const after=await sync.get(null);
  assert.equal(Object.hasOwn(after,target.rootKey),true,'target Recovery must remain untouched when the fresh survivor cannot be published');
  assert.ok(typeof result?.error === 'string' && result.error.length>0,'failed publication must return an explicit error');
  console.log(JSON.stringify({ok:true,failedClosed:true,targetPreserved:true}));
}



else if (scenario.startsWith('claude71y-')) {
  // TEST-ONLY (Claude, .71 audit). Real shipped background, harness storage. Each scenario prints one JSON line.
  const E=Date.now()+100000;
  const WDS=`${constants.SYNC_SPACE_PREFIX}work.dataset`;
  const keyRec=(e=E,dev='peer-reset')=>({schemaVersion:1,kind:'reset-epoch',epoch:e,initiatedByDevice:dev,initiatedAt:Date.now()});
  const stamp=(entries,which=['personal','work'],e=E,dev='peer-reset')=>{
    for(const sp of which){const k=sp==='work'?WDS:constants.SYNC_DATASET_KEY; if(entries[k]){entries[k].resetEpoch=e;entries[k].resetInitiatedByDevice=dev;}}
    return entries;};
  const old=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500),shortcut('keep','https://keep-old.test/',500)],work:[shortcut('old-work','https://old-work.test/',500)]});
  const fresh=stateWith({personal:[shortcut('current','https://current.test/',5000)],work:[shortcut('new-work','https://new-work.test/',5000)]});
  const oldCore=()=>({...remotePersonalEntries(old,'old-p','device-b'),...remoteWorkEntries(old,'old-w','device-b')});
  const newP=()=>remotePersonalEntries(fresh,'new-p','peer-reset');
  const newW=()=>remoteWorkEntries(fresh,'new-w','peer-reset');
  const metaNow=async()=>(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const cont=async()=>(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY]||{};
  const ids=async sp=>model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]).spaces[sp].shortcuts.map(x=>x.id).sort();
  const cloudIds=async(sp='personal')=>{const c=await sync.get(null);const pre=sp==='work'?`${constants.SYNC_SPACE_PREFIX}work.item.`:constants.SYNC_ITEM_PREFIX;
    return Object.entries(c).filter(([k,v])=>k.startsWith(pre)&&(v?.kind==='shortcut'||v?.kind==='folder')).map(([,v])=>v.id).sort();};
  const checks=async n=>{const out=[];for(let i=0;i<n;i++){let r;try{r=await send({type:'mosaicsync:reconcile-if-needed',reason:i%2?'alarm':'foreground'});}catch(e){r={reason:'THROW:'+String(e.message||e).slice(0,90)};}
    out.push(r?.reason||(r?.ok?'ok':('fail:'+String(r?.error||'').slice(0,90))));}return out;};
  const call=async m=>{try{const r=await send(m);return r?.ok?'ok':('fail:'+String(r?.error||r?.reason||JSON.stringify(r)).slice(0,110));}catch(e){return 'THROW:'+String(e.message||e).slice(0,110);}};
  const replace=entries=>{sync.data.clear();for(const [k,v] of Object.entries(entries))sync.data.set(k,clone(v));};
  const state=async extra=>{const m=await metaNow();const c=await cont();const s=await sync.get(null);
    return {scenario,...extra,init:m.syncInitialized,mode:m.syncBootstrapMode||'',status:m.syncStatus,lastResetEpoch:c.lastResetEpoch===E?'E':(c.lastResetEpoch||0),
      localP:await ids('personal'),localW:await ids('work'),cloudP:await cloudIds('personal'),cloudW:await cloudIds('work'),
      pStamp:s[constants.SYNC_DATASET_KEY]?.resetEpoch===E?'E':(s[constants.SYNC_DATASET_KEY]?.resetEpoch??'-'),wStamp:s[WDS]?.resetEpoch===E?'E':(s[WDS]?.resetEpoch??'-'),
      pending:!!(await local.get(constants.LOCAL_PENDING_SYNC_MUTATION_KEY))[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]};};
  const startOld=async()=>{await seedLocalState(old,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});replace(oldCore());await checks(1);
    assert.equal((await cont()).established,true);};
  const pendingAdd=async(id,space='personal')=>{const before=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
    const ws=model.workspaceStateNormalized(before,space); const t=model.nextMutationTime(ws.updatedAt);
    const after=model.replaceWorkspaceNormalized(before,space,{...ws,shortcuts:[...ws.shortcuts,shortcut(id,`https://${id}.test/`,t)],updatedAt:t});
    await local.set({[constants.LOCAL_STATE_KEY]:after,[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:`j-${id}`,createdAt:Date.now(),before,after}});};


  const fullLater=async()=>{replace({...stamp({...newP(),...newW()}),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()});};
  if (scenario==='claude71y-k1-key-first-old-ledgers') {
    // The EXPECTED order: the durable key arrives first (the transient reset-intent already came and went, or was
    // never seen), while both old ledgers are still intact; removals + stamped replacement arrive later.
    await startOld(); sync.data.set(constants.SYNC_RESET_EPOCH_KEY,keyRec());
    const sets0=sync.stats.setCalls; const first=await checks(3); const mid=await state({});
    const join1=await call({type:'mosaicsync:wait-for-remote'}); const mid2=await state({});
    await fullLater(); const join2=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(2);
    console.log(JSON.stringify(await state({first,writesBeforeCore:sync.stats.setCalls-sets0,mid:{mode:mid.mode,init:mid.init,localP:mid.localP,cloudP:mid.cloudP},join1,mid2:{mode:mid2.mode,localP:mid2.localP,cloudP:mid2.cloudP},join2,after})));
  } else if (scenario==='claude71y-k2-fresh-device-key-first') {
    // A brand-new device joins while only the key has arrived and both OLD ledgers are still intact.
    await seedLocalState(stateWith({personal:[],work:[]}),{syncEnabled:true,syncInitialized:false,syncBootstrapMode:''});
    replace({...oldCore(),[constants.SYNC_RESET_EPOCH_KEY]:keyRec()});
    const join1=await call({type:'mosaicsync:wait-for-remote'}); const mid=await state({});
    await fullLater(); const join2=await call({type:'mosaicsync:wait-for-remote'}); const after=await checks(3);
    console.log(JSON.stringify(await state({join1,mid:{mode:mid.mode,init:mid.init,localP:mid.localP,cloudP:mid.cloudP},join2,after})));
  } else if (scenario==='claude71y-k3-fresh-conflict-authority') {
    // Fresh device, contradictory stamps visible: join must fail closed, Clear Sync must still work.
    await seedLocalState(stateWith({personal:[shortcut('mine','https://mine.test/',100)],work:[]}),{syncEnabled:true,syncInitialized:false,syncBootstrapMode:''});
    const c=stamp({...newP(),...newW()}); c[WDS].resetInitiatedByDevice='other'; replace({...c,[constants.SYNC_RESET_EPOCH_KEY]:keyRec()});
    const join=await call({type:'mosaicsync:wait-for-remote'}); const m=await state({});
    const clear=await call({type:'mosaicsync:clear-sync-data'}); const useLocal=await call({type:'mosaicsync:bootstrap-local'}); const after=await checks(2);
    console.log(JSON.stringify(await state({join,afterJoin:{mode:m.mode,init:m.init,localP:m.localP},clear,useLocal,after})));
  } else throw new Error('unknown claude71y scenario');
}


else if (scenario==='stage3a-published-markers') {
  // Prove the *actual producer*, not only a hand-written fixture, stamps both
  // finished dataset markers with its durable reset authority.
  const base=stateWith({personal:[shortcut('personal','https://personal.test/',500)],work:[shortcut('work','https://work.test/',500)]});
  await seedLocalState(base,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await sync.set({...remotePersonalEntries(base,'old-p'),...remoteWorkEntries(base,'old-w')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const reset=await send({type:'mosaicsync:clear-sync-data'});
  assert.equal(reset?.ok,true);
  const published=await send({type:'mosaicsync:bootstrap-local'});
  const cloud=await sync.get(null);
  const authority=cloud[constants.SYNC_RESET_EPOCH_KEY];
  const p=cloud[constants.SYNC_DATASET_KEY];
  const w=cloud[`${constants.SYNC_SPACE_PREFIX}work.dataset`];
  const ok=published?.ok===true && authority?.epoch>0 && p?.resetEpoch===authority.epoch &&
    w?.resetEpoch===authority.epoch && p?.resetInitiatedByDevice===authority.initiatedByDevice &&
    w?.resetInitiatedByDevice===authority.initiatedByDevice;
  console.log(JSON.stringify({ok,published:published?.ok,personalEpoch:p?.resetEpoch||0,workEpoch:w?.resetEpoch||0,resetEpoch:authority?.epoch||0}));
}

else if (scenario.startsWith('stage3a-')) {
  // A peer has reset and published the new complete ledgers, but browser Sync
  // delivers the reset-epoch KEY after those ledgers. The dataset COMMIT markers
  // already carry that epoch: they must quarantine the offline old-world device.
  const old=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500)],work:[shortcut('old-work','https://old-work.test/',500)]});
  const fresh=stateWith({personal:[shortcut('current','https://current.test/',5000)],work:[shortcut('new-work','https://new-work.test/',5000)]});
  const E=Date.now()+100000;
  const resetMarker={schemaVersion:1,kind:'reset-epoch',epoch:E,initiatedByDevice:'peer-reset',initiatedAt:Date.now()};
  const workDatasetKey=`${constants.SYNC_SPACE_PREFIX}work.dataset`;
  const cloudNew={...remotePersonalEntries(fresh,'new-p','peer-reset'),...remoteWorkEntries(fresh,'new-w','peer-reset')};
  for(const k of [constants.SYNC_DATASET_KEY,workDatasetKey]) {
    cloudNew[k].resetEpoch=E;
    cloudNew[k].resetInitiatedByDevice='peer-reset';
  }
  const originallyCurrent=scenario==='stage3a-current-legacy-adopts-without-key';
  await seedLocalState(originallyCurrent ? fresh : old,{syncEnabled:true,syncInitialized:true,syncStatus:'ready'});
  await sync.set(originallyCurrent
    ? {...remotePersonalEntries(fresh,'new-p','peer-reset'),...remoteWorkEntries(fresh,'new-w','peer-reset')}
    : {...remotePersonalEntries(old,'old-p'),...remoteWorkEntries(old,'old-w')});
  await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
  const beforeContinuity=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY];
  assert.equal(beforeContinuity.established,true);
  if (scenario==='stage3a-current-legacy-adopts-without-key') {
    // This .70 device has already joined a complete replacement while the new
    // dataset stamp was not yet visible; it has an unuploaded local mutation.
    // Matching complete applied revisions and local baseline is positive proof.
    for(const [k,v] of Object.entries(cloudNew)) sync.data.set(k,clone(v));
    // Let it observe current core WITHOUT either embedded stamp or separate key.
    const untaggedP=clone(cloudNew[constants.SYNC_DATASET_KEY]);
    const untaggedW=clone(cloudNew[workDatasetKey]);
    delete untaggedP.resetEpoch; delete untaggedP.resetInitiatedByDevice;
    delete untaggedW.resetEpoch; delete untaggedW.resetInitiatedByDevice;
    sync.data.set(constants.SYNC_DATASET_KEY,untaggedP);
    sync.data.set(workDatasetKey,untaggedW);
    await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
    // Keep the current state as a synced baseline then introduce the new stamp.
    const baseline=clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
    const edited=clone(baseline);
    edited.spaces.personal.shortcuts.push(shortcut('unsynced','https://unsynced.test/',9000));
    await local.set({[constants.LOCAL_STATE_KEY]:edited,[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:'current-world',before:baseline,after:edited}});
    sync.data.set(constants.SYNC_DATASET_KEY,clone(cloudNew[constants.SYNC_DATASET_KEY]));
    sync.data.set(workDatasetKey,clone(cloudNew[workDatasetKey]));
    const observed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
    const localAfter=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
    const c=await sync.get(null);
    const epoch=(await local.get(constants.LOCAL_SYNC_CONTINUITY_KEY))[constants.LOCAL_SYNC_CONTINUITY_KEY]?.lastResetEpoch;
    console.log(JSON.stringify({ok:observed?.reason!=='intentional-remote-reset' && localAfter.spaces.personal.shortcuts.some(x=>x.id==='unsynced') &&
      !!c[`${constants.SYNC_ITEM_PREFIX}unsynced`] && epoch===E,adopted:epoch===E,preserved:localAfter.spaces.personal.shortcuts.some(x=>x.id==='unsynced'),published:!!c[`${constants.SYNC_ITEM_PREFIX}unsynced`],observed:observed?.reason||''}));
  } else {
    sync.data.clear();
    for(const [k,v] of Object.entries(cloudNew)) sync.data.set(k,clone(v));
    if (scenario==='stage3a-single-work-stamp') {
      delete sync.data.get(constants.SYNC_DATASET_KEY).resetEpoch;
      delete sync.data.get(constants.SYNC_DATASET_KEY).resetInitiatedByDevice;
    }
    if (scenario==='stage3a-pending-edit-late-key') {
      const pending=stateWith({personal:[shortcut('obsolete','https://obsolete.test/',500),shortcut('stray','https://stray.test/',900)],work:[shortcut('old-work','https://old-work.test/',500)]});
      await local.set({[constants.LOCAL_PENDING_SYNC_MUTATION_KEY]:{schemaVersion:1,journalId:'old-world',before:old,after:pending}});
    }
    const beforeSets=sync.stats.setCalls;
    const observed=await send({type:'mosaicsync:reconcile-if-needed',reason:'foreground'});
    const waiting=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
    const noWrite=sync.stats.setCalls===beforeSets;
    const noObsolete=!sync.data.has(`${constants.SYNC_ITEM_PREFIX}obsolete`);
    const noStray=!sync.data.has(`${constants.SYNC_ITEM_PREFIX}stray`);
    // The separate reset marker arrives *after* this check, as in N4.
    await sync.set({[constants.SYNC_RESET_EPOCH_KEY]:resetMarker});
    let unstampedSpaceRefused=true;
    if (scenario==='stage3a-single-work-stamp') {
      // Unstamped Personal is unproven; wait until both Spaces carry the current epoch.
      const early=await send({type:'mosaicsync:wait-for-remote'});
      const earlyMeta=(await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
      const earlyIds=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]).spaces.personal.shortcuts.map(x=>x.id);
      unstampedSpaceRefused=early?.ok===true && earlyMeta.syncBootstrapMode==='await-remote' && !earlyIds.includes('current');
      sync.data.set(constants.SYNC_DATASET_KEY,clone(cloudNew[constants.SYNC_DATASET_KEY]));
    }
    const joined=await send({type:'mosaicsync:wait-for-remote'});
    const state=model.normalizeState((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
    const ids=state.spaces.personal.shortcuts.map(x=>x.id);
    const finalCloud=await sync.get(null);
    const ok=observed?.reason==='intentional-remote-reset' && waiting.syncBootstrapMode==='await-remote' && unstampedSpaceRefused &&
      noWrite && noObsolete && noStray && joined?.ok===true && ids.includes('current') &&
      !ids.includes('obsolete') && !ids.includes('stray') && !finalCloud[`${constants.SYNC_ITEM_PREFIX}obsolete`];
    console.log(JSON.stringify({ok,observed:observed?.reason||'',waiting:waiting.syncBootstrapMode,noWrite,noObsolete,noStray,joined:joined?.ok===true,ids}));
  }
}

else if (scenario.startsWith('audit-ig')) {
  // Independent Claude favicon audit (.82). Instagram-like deterministic fixture built from a saved
  // instagram.com <head> (icon 192, apple-touch 76/120/152/167/180, shortcut .ico, manifest).
  const variant = process.env.IG_VARIANT || 'healthy';
  const S = 'https://static.cdninstagram.com/rsrc.php/';
  const ico = frames => { // frames: [[side, marker]]
    const pngs = frames.map(([s, m]) => tinyPng(s, s, m));
    const header = new Uint8Array(6 + 16 * frames.length); const dv = new DataView(header.buffer);
    dv.setUint16(2, 1, true); dv.setUint16(4, frames.length, true);
    let offset = header.length;
    frames.forEach(([s], i) => { const e = 6 + i * 16; header[e] = s >= 256 ? 0 : s; header[e + 1] = s >= 256 ? 0 : s; dv.setUint16(e + 4, 1, true); dv.setUint16(e + 6, 32, true); dv.setUint32(e + 8, pngs[i].length, true); dv.setUint32(e + 12, offset, true); offset += pngs[i].length; });
    const out = new Uint8Array(offset); out.set(header, 0); let p = header.length; for (const b of pngs) { out.set(b, p); p += b.length; } return out;
  };
  const files = {
    [`${S}v4/yR/r/lam-fZmwmvn.png`]: ['touch76', tinyPng(76, 76, 1)],
    [`${S}v4/ys/r/aM-g435MtEX.png`]: ['touch120', tinyPng(120, 120, 2)],
    [`${S}v4/yx/r/H1l_HHqi4p6.png`]: ['touch152', tinyPng(152, 152, 3)],
    [`${S}v4/yB/r/-7Z_RkdLJUX.png`]: ['touch167', tinyPng(167, 167, 4)],
    [`${S}v4/yG/r/De-Dwpd5CHc.png`]: ['touch180', tinyPng(180, 180, 5)],
    [`${S}v4/yI/r/VsNE-OHk_8a.png`]: ['icon192', tinyPng(192, 192, 6)],
    [`${S}y4/r/QaBlI0OZiks.ico`]: ['shortcutIco16+32', ico([[16, 7], [32, 8]]), 'image/x-icon'],
    ['https://www.instagram.com/favicon.ico']: ['wwwFavicon16+32', ico([[16, 9], [32, 10]]), 'image/x-icon'],
    ['https://www.instagram.com/static/m192.png']: ['manifest192', tinyPng(192, 192, 11)],
    ['https://www.instagram.com/static/m512.png']: ['manifest512', tinyPng(512, 512, 12)]
  };
  const head = `<!DOCTYPE html><html><head><link data-default-icon="${S}v4/yI/r/VsNE-OHk_8a.png" rel="icon" sizes="192x192" href="${S}v4/yI/r/VsNE-OHk_8a.png" /><meta name="x" content="y" />` +
    [['76x76', 'v4/yR/r/lam-fZmwmvn.png'], ['120x120', 'v4/ys/r/aM-g435MtEX.png'], ['152x152', 'v4/yx/r/H1l_HHqi4p6.png'], ['167x167', 'v4/yB/r/-7Z_RkdLJUX.png'], ['180x180', 'v4/yG/r/De-Dwpd5CHc.png']]
      .map(([s, p]) => `<link rel="apple-touch-icon" sizes="${s}" href="${S}${p}" />`).join('') +
    `<link data-default-icon="${S}y4/r/QaBlI0OZiks.ico" rel="shortcut icon" type="image/x-icon" href="${S}y4/r/QaBlI0OZiks.ico" /><link rel="manifest" href="/data/manifest.json" crossorigin="use-credentials" /><title>Instagram</title></head><body></body></html>`;
  const manifest = JSON.stringify({ name: 'Instagram', icons: [{ src: '/static/m192.png', sizes: '192x192', type: 'image/png' }, { src: '/static/m512.png', sizes: '512x512', type: 'image/png' }] });
  const text = (t, type, url) => responseBytes(new TextEncoder().encode(t), type, url);
  const notOk = (status, url) => ({ ok: false, status, url, headers: { get() { return null; } }, body: null, async arrayBuffer() { return new ArrayBuffer(0); } });
  const counts = {}; let failIcon192 = false; let pageMode = variant === 'html-429' ? '429' : variant === 'html-challenge' ? 'challenge' : 'ok';
  const nameOf = url => files[url]?.[0] || url;
  fetchHandler = async url => {
    counts[nameOf(url)] = (counts[nameOf(url)] || 0) + 1;
    if (browserName === 'chrome' && url.includes('_favicon/')) return responseBytes(tinyPng(128, 128, url.includes('placeholder') ? 14 : 13), 'image/png', url); // Chromium renders its 16/32 cache into a 128 canvas
    if (url === 'https://www.instagram.com/' || url === 'https://www.instagram.com/accounts/login/') {
      if (pageMode === '429') return notOk(429, url);
      if (pageMode === 'challenge') return text('<!DOCTYPE html><html><head><title>Instagram</title><meta name="robots" content="noindex"></head><body>Please wait a few minutes before you try again.</body></html>', 'text/html; charset=utf-8', url);
      return text(head, 'text/html; charset=utf-8', url);
    }
    if (url === 'https://www.instagram.com/data/manifest.json') {
      if (variant === 'manifest-ok') return text(manifest, 'application/manifest+json', url);
      return notOk(401, url);
    }
    if (url === 'https://shop.example/') return text('<!DOCTYPE html><html><head><link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png"><link rel="apple-touch-icon" sizes="120x120" href="/touch120.png"><link rel="manifest" href="/site.webmanifest"></head></html>', 'text/html', url);
    if (url === 'https://shop.example/site.webmanifest') return text(JSON.stringify({ icons: [{ src: '/m192.png', sizes: '192x192', purpose: 'any' }, { src: '/m512.png', sizes: '512x512', purpose: 'any' }] }), 'application/manifest+json', url);
    if (url === 'https://shop.example/favicon-32.png') { counts['shop-link32'] = (counts['shop-link32'] || 0) + 1; return responseBytes(tinyPng(32, 32, 21), 'image/png', url); }
    if (url === 'https://shop.example/touch120.png') return responseBytes(tinyPng(120, 120, 22), 'image/png', url);
    if (url === 'https://shop.example/m192.png') return responseBytes(tinyPng(192, 192, 23), 'image/png', url);
    if (url === 'https://shop.example/m512.png') return responseBytes(tinyPng(512, 512, 24), 'image/png', url);
    if (failIcon192 && url.endsWith('VsNE-OHk_8a.png')) throw new TypeError('network');
    if (files[url]) return responseBytes(files[url][1], files[url][2] || 'image/png', url);
    return notOk(404, url);
  };
  const id = 'ig';
  const describe = async () => {
    const raw = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    const item = findCompactShortcut(raw, id);
    if (!item?.localImageAssetId) return 'none';
    const asset = (await local.get(`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`))[`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`] || '';
    const m = /^data:([^;]+);base64,(.*)$/.exec(asset); if (!m) return 'unknown';
    const b = Buffer.from(m[2], 'base64');
    if (b[0] === 0x89) { const marker = b[31]; const hit = Object.values(files).find(([, f]) => f[31] === marker && f[0] === 0x89); const shop = {21:'shop link 32x32',22:'shop touch 120',23:'shop manifest 192',24:'shop manifest 512'}[marker]; return marker === 13 ? 'chromeNative128canvas' : shop || (hit ? hit[0] : `png(${b.readUInt32BE(16)})`); }
    if (b[0] === 0 && b[2] === 1) { const hit = Object.values(files).find(([, f]) => Buffer.compare(Buffer.from(f), b) === 0); return hit ? hit[0] : 'ico'; }
    return m[1];
  };
  const ledger = async () => ((await local.get(constants.LOCAL_FAVICON_QUALITY_AUDIT_KEY))[constants.LOCAL_FAVICON_QUALITY_AUDIT_KEY]?.items || []).length;
  const queue = async () => ((await local.get(constants.LOCAL_ICON_RECOVERY_QUEUE_KEY))[constants.LOCAL_ICON_RECOVERY_QUEUE_KEY]?.items || []).map(i => `${i.qualityUpgrade ? 'Q' : 'F'}${i.attempts}`).join(',');
  const settle = ms => new Promise(r => setTimeout(r, ms));
  const fireRecovery = async () => { for (const l of events.onAlarm.listeners) l({ name: constants.ICON_RECOVERY_ALARM }); await settle(400); };
  const out = { variant, browser: browserName, steps: [] };
  const step = async tag => out.steps.push({ tag, stored: await describe(), queue: await queue(), auditLedger: await ledger() });
  let realNow = Date.now(); let offset = 0; Date.now = () => realNow + offset;

  websiteAccess = variant !== 'no-access-then-grant';
  const siteUrl = variant === 'generic-ranking' ? 'https://shop.example/' : 'https://www.instagram.com/';
  if (variant === 'upgrade-weak' || variant === 'upgrade-manual') {
    const manual = variant === 'upgrade-manual';
    const old = shortcut(id, siteUrl);
    old.image = `data:image/png;base64,${Buffer.from(tinyPng(32, 32, 9)).toString('base64')}`;
    old.imageSyncKind = 'device';
    old.imageSourceKind = manual ? 'upload' : 'favicon';
    old.imageSourceUrl = manual ? '' : 'https://www.instagram.com/favicon.ico';
    await seedLocalState(stateWith({ personal: [old] }));
    await local.set({ [constants.LOCAL_FAVICON_QUALITY_AUDIT_KEY]: {
      version: 1, items: [{ url: siteUrl, checkedAt: Date.now(), policyVersion: constants.FAVICON_QUALITY_AUDIT_POLICY_VERSION }]
    } });
    await step('before upgrade (checked recently)');
    for (const listener of events.onInstalled.listeners) listener({ reason: 'update', previousVersion: process.env.IG_PREVIOUS_VERSION || '1.33.0.82' });
    await settle(2200);
    await step('after upgrade, without user action');
    out.finalSourceKind = findCompactShortcut((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY],id)?.imageSourceKind;
    out.fetchCounts = counts;
    console.log(JSON.stringify(out));
  } else {
  await seedLocalState(stateWith({ personal: [shortcut(id, siteUrl)] }));
  await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: [id], force: true });
  await step('after first (fast) pass');
  await settle(600); await step('after automatic quality continuation');
  if (variant === 'no-access-then-grant') {
    websiteAccess = true;
    for (const l of events.onPermissionAdded.listeners) l({ origins: ['http://*/*', 'https://*/*'] });
    await settle(1500); await step('after Website Access granted');
    await fireRecovery(); await step('after next recovery alarm');
  }
  if (variant === 'html-429' || variant === 'html-challenge') {
    for (let i = 0; i < 6; i++) { offset += 31 * 60_000; await fireRecovery(); await step(`retry ${i + 1} (+31 min)`); }
    pageMode = 'ok'; offset += 8 * 24 * 60 * 60_000;
    await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: [id] }); await settle(600); await step('8 days later, site healthy, ordinary hydration request');
  }
  if (variant === 'regress-after-30d') {
    // A good icon is stored; 31 days later the audit re-runs while the 192 icon transiently fails.
    failIcon192 = true; offset += 31 * 24 * 60 * 60_000;
    await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: [id] });
    await settle(600); await step('30-day re-audit with icon192 temporarily unreachable');
    failIcon192 = false; await fireRecovery(); await step('after next alarm (icon192 reachable again)');
  }
  if (variant === 'regress-429-after-30d') {
    pageMode = '429'; offset += 31 * 24 * 60 * 60_000;
    await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: [id] });
    await settle(600); await step('30-day re-audit while instagram.com returns 429');
    for (let i = 0; i < 5; i++) { offset += 31 * 60_000; await fireRecovery(); await step(`re-audit retry ${i + 1} (+31 min, still 429)`); }
    pageMode = 'ok'; offset += 2 * 24 * 60 * 60_000; await fireRecovery(); await step('2 days later, site healthy again (no new trigger)');
    await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: [id] }); await settle(600); await step('ordinary New Tab hydration request');
    offset += 7 * 24 * 60 * 60_000;
    await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: [id] }); await settle(600); await step('+7 more days, ordinary hydration request');
  }
  const picker = await send({ type: 'mosaicsync:discover-favicon-choices', pageUrl: siteUrl, requestId: 'audit-request-1' });
  out.manualPicker = (picker.candidates || []).map(c => `${(nameOf(c.sourceUrl) || 'browser').replace('https://shop.example/','')}:${c.source}:${c.qualitySide}`);
  out.fetchCounts = counts;
  console.log(JSON.stringify(out));
  }
}

else if (scenario === 'naming-identity') {
  // Automatic naming: real shipped background title lookup over deterministic local pages.
  websiteAccess = true;
  const pages = {
    'https://tesla.com/': '<head><meta property="og:site_name" content="Tesla"><title>Electric Cars, Solar &amp; Clean Energy | Tesla</title></head>',
    'https://lemonde.fr/': '<head><meta property="og:site_name" content="LeMonde.fr"><title>Le Monde.fr - Actualités et Infos en France et dans le monde</title></head>',
    'https://tesla.com/model3': '<head><meta property="og:site_name" content="Tesla"><title>Model 3 | Tesla</title></head>',
    'https://booking.com/': '<head><meta property="og:site_name" content="Booking.com"><title>Booking.com | Official site | The best hotels</title></head>'
  };
  fetchHandler = async url => pages[url]
    ? responseBytes(new TextEncoder().encode(pages[url]), 'text/html; charset=utf-8', url)
    : { ok: false, status: 404, url, headers: { get() { return null; } }, body: null, async arrayBuffer() { return new ArrayBuffer(0); } };
  const out = {};
  let n = 0;
  for (const pageUrl of Object.keys(pages)) {
    out[pageUrl] = await send({ type: 'mosaicsync:suggest-shortcut-title', pageUrl, requestId: `naming-identity-${n++}` });
  }
  console.log(JSON.stringify(out));
}

else if (scenario === 'favicon-undeclared-touch') {
  // A site declares only a favicon.ico (as icon, shortcut icon and apple-touch-icon, like
  // newyorker.com) while a sharper home-screen icon lives at the standard /apple-touch-icon.png.
  websiteAccess = true;
  const frames = (process.env.TOUCH_ICO_FRAMES || '16,32,48,64').split(',').map(Number);
  const touchMode = process.env.TOUCH_ICON || 'ok';
  const pngs = frames.map((side, i) => tinyPng(side, side, 80 + i));
  const header = new Uint8Array(6 + 16 * frames.length); const dv = new DataView(header.buffer);
  dv.setUint16(2, 1, true); dv.setUint16(4, frames.length, true);
  let offset = header.length;
  frames.forEach((side, i) => { const e = 6 + i * 16; header[e] = side >= 256 ? 0 : side; header[e + 1] = side >= 256 ? 0 : side; dv.setUint16(e + 4, 1, true); dv.setUint16(e + 6, 32, true); dv.setUint32(e + 8, pngs[i].length, true); dv.setUint32(e + 12, offset, true); offset += pngs[i].length; });
  const favicon = new Uint8Array(offset); favicon.set(header, 0); let cursor = header.length; for (const png of pngs) { favicon.set(png, cursor); cursor += png.length; }
  const ico = 'https://news.example/assets/favicon.ico';
  const page = `<!doctype html><html><head><title>News</title><link rel="icon" href="${ico}"><link rel="shortcut icon" href="${ico}" type="image/x-icon"><link rel="apple-touch-icon" href="${ico}"><link rel="apple-touch-icon-precomposed" href="${ico}"></head></html>`;
  const fetched = [];
  fetchHandler = async url => {
    fetched.push(url);
    if (browserName === 'chrome' && url.includes('_favicon/')) return responseBytes(tinyPng(128, 128, url.includes('placeholder') ? 14 : 13), 'image/png', url);
    if (url === 'https://news.example/') return responseBytes(new TextEncoder().encode(page), 'text/html; charset=utf-8', url);
    if (url === ico) return responseBytes(favicon, 'image/x-icon', url);
    if (url === 'https://news.example/apple-touch-icon.png') {
      if (touchMode === 'ok') return responseBytes(tinyPng(180, 180, 90), 'image/png', url);
      if (touchMode === 'network') throw new TypeError('network');
    }
    return { ok: false, status: 404, url, headers: { get() { return null; } }, body: null, async arrayBuffer() { return new ArrayBuffer(0); } };
  };
  const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
  const stored = async () => {
    const raw = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    const item = findCompactShortcut(raw, 'news');
    if (!item?.localImageAssetId) return 'none';
    const asset = (await local.get(`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`))[`${constants.LOCAL_ASSET_PREFIX}${item.localImageAssetId}`] || '';
    const bytes = Buffer.from(asset.split(',')[1] || '', 'base64');
    return bytes[0] === 0x89 && bytes[31] === 90 ? 'touch' : bytes[0] === 0x89 && bytes[31] === 13 ? 'native' : 'favicon';
  };
  await seedLocalState(stateWith({ personal: [shortcut('news', 'https://news.example/')] }));
  await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: ['news'], force: true });
  await settle(1200);
  await send({ type: 'mosaicsync:hydrate-missing-icons', shortcutIds: ['news'] });
  await settle(1200);
  const ledger = ((await local.get(constants.LOCAL_FAVICON_QUALITY_AUDIT_KEY))[constants.LOCAL_FAVICON_QUALITY_AUDIT_KEY]?.items || []).length;
  const queue = ((await local.get(constants.LOCAL_ICON_RECOVERY_QUEUE_KEY))[constants.LOCAL_ICON_RECOVERY_QUEUE_KEY]?.items || []).length;
  console.log(JSON.stringify({ stored: await stored(), ledger, queue, touchRequests: fetched.filter(url => url.endsWith('/apple-touch-icon.png')).length }));
}

else if (scenario === 'sync-recovery-copies-yield-to-layout' || scenario === 'sync-recovery-copies-kept-on-write-rate-limit' || scenario === 'sync-recovery-copies-yield-in-firefox-quota-window' || scenario === 'sync-recovery-copies-yield-at-firefox-item-limit') {
  // Three computers share one browser-Sync namespace with the real 100 KB byte quota.
  // When a layout change does not fit, older Recovery generations must give way
  // (the newest complete copy of every computer stays) instead of Sync stopping.
  // Firefox enforces its quota counting 4 more bytes per stored item (plus 1) than
  // getBytesInUse reports (measured in Firefox 158); Chrome counts key + JSON.
  const bytesOf = (key, value) => Buffer.byteLength(String(key)) + Buffer.byteLength(JSON.stringify(value));
  const used = () => { let total = 0; for (const [k, v] of sync.data) total += bytesOf(k, v); return total; };
  // Both browsers report key + JSON bytes from getBytesInUse (measured in Chrome 153 and Firefox 158).
  sync.getBytesInUse = async (keys = null) => { const wanted = keys == null ? null : new Set([].concat(keys)); let total = 0; for (const [k, v] of sync.data) if (!wanted || wanted.has(k)) total += bytesOf(k, v); return total; };
  const normalSet = sync.set.bind(sync);
  sync.set = async items => {
    let total = used();
    const keys = new Set(sync.data.keys());
    for (const [k, v] of Object.entries(items || {})) { total += bytesOf(k, v) - (sync.data.has(k) ? bytesOf(k, sync.data.get(k)) : 0); keys.add(k); }
    if (browserName === 'firefox') total += 4 * keys.size + 1;
    if (total > constants.SYNC_QUOTA_BYTES) {
      const e = browserName === 'firefox' ? new Error('QuotaExceededError: storage.sync API call exceeded its quota limitations.') : new Error('QUOTA_BYTES quota exceeded');
      e.name = 'QuotaExceededError'; throw e;
    }
    return normalSet(items);
  };
  let seed = 7;
  const rnd = n => { let out = ''; for (let i = 0; i < n; i += 1) { seed = (seed * 1103515245 + 12345) % 2147483648; out += (seed % 36).toString(36); } return out; };
  const many = (prefix, n) => Array.from({ length: n }, (_, i) => ({ ...shortcut(`${prefix}-${i}`, `https://${rnd(8)}.test/${rnd(16)}`, 100 + i), title: rnd(12) }));
  const atItemLimit = scenario === 'sync-recovery-copies-yield-at-firefox-item-limit';
  await seedLocalState(stateWith({ personal: many('p', atItemLimit ? 40 : 100), work: many('w', atItemLimit ? 10 : 40) }), { syncEnabled: false, syncInitialized: false, syncBootstrapMode: 'none', syncStatus: 'off' });
  await send({ type: 'mosaicsync:set-sync-enabled', enabled: true });
  assert.equal((await send({ type: 'mosaicsync:bootstrap-local' }))?.ok, true);
  let counter = 0;
  const addShortcut = async () => {
    const oldRaw = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    const next = clone(oldRaw); const id = `added-${counter++}`;
    next.spaces.personal.shortcuts.push({ ...shortcut(id, `https://${rnd(8)}.test/${rnd(16)}`, 5000 + counter), title: rnd(12), position: next.spaces.personal.shortcuts.length });
    const normalized = model.normalizeState(next);
    await local.set({ [constants.LOCAL_STATE_KEY]: normalized });
    for (const listener of events.onStorageChanged.listeners) listener({ [constants.LOCAL_STATE_KEY]: { oldValue: oldRaw, newValue: normalized } }, 'local');
    await send({ type: 'mosaicsync:get-sync-status' });
    const key = `${constants.SYNC_ITEM_PREFIX}${encodeURIComponent(id)}`;
    return Boolean((await sync.get(key))[key]);
  };
  const setDevice = async id => { const m = (await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY]; await local.set({ [constants.LOCAL_META_KEY]: { ...m, deviceId: id } }); };
  for (const device of ['device-c', 'device-d']) { await setDevice(device); await addShortcut(); await addShortcut(); }
  await setDevice('device-b');
  const generations = async () => {
    const copies = await send({ type: 'mosaicsync:get-recovery-copies' });
    return Object.fromEntries((copies?.devices || []).map(d => [d.deviceId, d.generations.length]));
  };
  const before = await generations();
  if (atItemLimit) {
    // The exact edge of Firefox's accounting: 512 items after the write and 100,352 bytes by
    // getBytesInUse, so Firefox counts 100,352 + 4 x 512 + 1 = 102,401 and refuses by one byte.
    for (let i = 0; sync.data.size < constants.SYNC_QUOTA_MAX_ITEMS - 1; i += 1) await normalSet({ [`audit.fill.${i}`]: '' });
    let arranged = null;
    const quotaSet = sync.set;
    sync.set = async items => {
      const keys = Object.keys(items || {});
      if (!arranged && keys.some(key => key.startsWith(`${constants.SYNC_ITEM_PREFIX}added-`))) {
        const writeBytes = keys.reduce((sum, key) => sum + bytesOf(key, items[key]) - (sync.data.has(key) ? bytesOf(key, sync.data.get(key)) : 0), 0);
        const others = used() - bytesOf('audit.fill.0', sync.data.get('audit.fill.0'));
        const target = constants.SYNC_QUOTA_BYTES - 4 * constants.SYNC_QUOTA_MAX_ITEMS;
        sync.data.set('audit.fill.0', 'f'.repeat(target - writeBytes - others - bytesOf('audit.fill.0', '')));
        const newKeys = keys.filter(key => !sync.data.has(key)).length;
        arranged = { itemsAfterWrite: sync.data.size + newKeys, bytesAfterWrite: used() + writeBytes };
      }
      return quotaSet(items);
    };
    const reached = await addShortcut();
    console.log(JSON.stringify({ ...arranged, reached, before, after: await generations() }));
  } else if (scenario === 'sync-recovery-copies-yield-in-firefox-quota-window') {
    // Firefox refuses a write that still fits by getBytesInUse (it counts 4 more bytes per
    // item). Fill Sync so the next layout change lands exactly in that window.
    const layoutBytes = () => { let total = 0; for (const [k, v] of sync.data) if (!k.startsWith(constants.SYNC_DEVICE_SNAPSHOT_PREFIX) && k !== 'audit.filler') total += bytesOf(k, v); return total; };
    const startLayout = layoutBytes(); await addShortcut(); const write = layoutBytes() - startLayout;
    const free = write + 2 * sync.data.size;
    const fillerBytes = constants.SYNC_QUOTA_BYTES - free - used() - Buffer.byteLength('audit.filler') - 2;
    await normalSet({ 'audit.filler': 'f'.repeat(Math.max(0, fillerBytes)) });
    const plainFreeBefore = constants.SYNC_QUOTA_BYTES - used();
    const reached = await addShortcut();
    console.log(JSON.stringify({ write, plainFreeBefore, items: sync.data.size, reached, before, after: await generations() }));
  } else if (scenario === 'sync-recovery-copies-kept-on-write-rate-limit') {
    // A temporary write-rate limit while space remains must not cost any safety copy.
    let armed = true;
    const capacitySet = sync.set;
    sync.set = async items => {
      if (armed && Object.keys(items || {}).some(key => key.startsWith(constants.SYNC_ITEM_PREFIX))) {
        armed = false;
        // Chrome's write-rate wording; Firefox has no write-rate limit, so its variant uses Firefox's
        // generic quota error while space remains (an unexplained refusal must not cost copies either).
        throw new Error(browserName === 'firefox' ? 'QuotaExceededError: storage.sync API call exceeded its quota limitations.' : 'This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.');
      }
      return capacitySet(items);
    };
    const usedBefore = used();
    const first = await addShortcut();
    const second = await addShortcut();
    console.log(JSON.stringify({ rateLimited: !armed, usedBefore, first, second, before, after: await generations() }));
  } else {
  let edits = 0, allReached = true;
  while (edits < 30) { edits += 1; if (!(await addShortcut())) { allReached = false; break; } }
  const after = await generations();
  const meta = (await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  console.log(JSON.stringify({ edits, allReached, syncStatus: meta.syncStatus, before, after, usedBytes: used() }));
  }
}

else if (scenario.startsWith('sync-reset-browser-quota-')) {
  // Clear Sync copy at each browser's real Sync quota rule (measured in Firefox 140/158
  // and Chrome 153). Firefox serializes the whole namespace as one JSON object and
  // refuses a write when that text exceeds 102,400 bytes, although getBytesInUse sums
  // only key + JSON per item (4 bytes per item plus 1 less). Chrome reports and
  // enforces key + its own JSON per item: numbers beyond 32 bits are doubles
  // ("2147483648.0", "1.794152714551e+12") and "<", U+2028 and U+2029 are escaped.
  const mode = scenario.slice('sync-reset-browser-quota-'.length);
  const firefox = browserName === 'firefox';
  const enc = text => Buffer.byteLength(String(text));
  const bytesOf = (key, value) => enc(key) + enc(JSON.stringify(value));
  const chromeExtra = value => {
    let extra = 0;
    JSON.stringify(value, (key, item) => {
      if (typeof item === 'number' && Number.isInteger(item) && Math.abs(item) > 2147483647 && Math.abs(item) < 1e21) {
        extra += Math.abs(item) < 1e12 ? 2 : item.toExponential().length - String(item).length;
      } else if (typeof item === 'string') extra += 5 * (item.match(/</g) || []).length + 3 * (item.match(/[\u2028\u2029]/g) || []).length;
      return item;
    });
    return extra;
  };
  const browserBytesOf = (key, value) => bytesOf(key, value) + (firefox ? 0 : chromeExtra(value));
  const reportedOf = map => { let total = 0; for (const [k, v] of map) total += browserBytesOf(k, v); return total; };
  const enforcedOf = map => firefox ? enc(JSON.stringify(Object.fromEntries(map))) : reportedOf(map);
  sync.getBytesInUse = async (keys = null) => { const wanted = keys == null ? null : new Set([].concat(keys)); let total = 0; for (const [k, v] of sync.data) if (!wanted || wanted.has(k)) total += browserBytesOf(k, v); return total; };
  const INTENT = constants.SYNC_RESET_INTENT_KEY, EPOCH = constants.SYNC_RESET_EPOCH_KEY;
  const work = `${constants.SYNC_SPACE_PREFIX}work.`;
  const liveCore = key => key === constants.SYNC_SETTINGS_KEY || key === constants.SYNC_DATASET_KEY || key.startsWith(constants.SYNC_ITEM_PREFIX) ||
    key === `${work}settings` || key === `${work}dataset` || key.startsWith(`${work}item.`);
  const quotaError = () => { const e = firefox ? new Error('QuotaExceededError: storage.sync API call exceeded its quota limitations.') : new Error('QUOTA_BYTES quota exceeded'); e.name = 'QuotaExceededError'; return e; };
  const unicode = mode === 'unicode';
  const many = (prefix, n) => Array.from({ length: n }, (_, i) => ({ ...shortcut(`${prefix}-${i}`, `https://${prefix}${i}.example.test/path/${i}`, 1794152714551 + i), title: unicode ? `Ràdio <Sant Fost> · Català ${i} 🧡` : `Site ${i}` }));
  await seedLocalState(stateWith({ personal: many('p', 60), work: many('w', 20) }), { syncEnabled: false, syncInitialized: false, syncBootstrapMode: 'none', syncStatus: 'off' });
  await send({ type: 'mosaicsync:set-sync-enabled', enabled: true });
  assert.equal((await send({ type: 'mosaicsync:bootstrap-local' }))?.ok, true);
  await send({ type: 'mosaicsync:get-sync-status' });

  // Pad precisely with test filler records, as the existing full-quota reset test does.
  const normalSet = sync.set.bind(sync), normalRemove = sync.remove.bind(sync);
  const deviceId = (await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY].deviceId || '';
  const now = Date.now();
  const markerBytes = bytesOf(INTENT, { schemaVersion: constants.SYNC_RESET_INTENT_SCHEMA_VERSION, kind: 'reset-intent', epoch: now, initiatedByDevice: deviceId, initiatedAt: now }) +
    bytesOf(EPOCH, { schemaVersion: 1, kind: 'reset-epoch', epoch: now, initiatedByDevice: deviceId, initiatedAt: now });
  // The markers cost 4 serialization bytes each in Firefox; in Chrome their four timestamps
  // cost up to 5 bytes each. 'exact-fit' leaves exactly that much room; otherwise the namespace
  // is 'full': Firefox 100 bytes under its limit, Chrome 10 bytes short of the markers' cost.
  const markerCost = markerBytes + (firefox ? 8 : 20);
  const metric = () => firefox ? enforcedOf(sync.data) : reportedOf(sync.data);
  const target = constants.SYNC_QUOTA_BYTES - (['exact-fit', 'rate-limit', 'own-unmutated-interrupted'].includes(mode) ? markerCost : firefox ? 100 : markerCost - 10);
  const fillerKey = i => `mosaicsync.test.filler.${String(i).padStart(3, '0')}`;
  let index = 0;
  if (mode === 'item-limit') {
    const slots = constants.SYNC_QUOTA_MAX_ITEMS - 2 - sync.data.size;
    // Each filler costs its key (26 bytes) + JSON quotes (2), plus Firefox's 4 serialization bytes.
    const per = Math.floor((target - metric() - slots * (28 + (firefox ? 4 : 0))) / slots);
    for (let s = 0; s < slots - 1; s += 1) await normalSet({ [fillerKey(index++)]: 'x'.repeat(per) });
  } else {
    const unit = unicode ? 'àé🧡' : 'x';
    while (target - metric() > 7900) await normalSet({ [fillerKey(index++)]: unit.repeat(Math.floor(7000 / enc(unit))) });
  }
  await normalSet({ [fillerKey(index)]: '' });
  await normalSet({ [fillerKey(index)]: 'x'.repeat(target - metric()) });
  assert.equal(metric(), target);
  if (mode === 'item-limit') assert.equal(sync.data.size, constants.SYNC_QUOTA_MAX_ITEMS - 2);

  // A pending, not yet published local edit must survive and must not be republished.
  const raw0 = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const edited = clone(raw0);
  edited.spaces.personal.shortcuts.push({ ...shortcut('pending-edit', 'https://pending.example.test/', 9000), title: 'Pending', position: edited.spaces.personal.shortcuts.length });
  await storageCore.writeLocalState(edited, { recordSyncMutation: true, baseState: raw0, baseStateIsCompact: true });
  const localBefore = clone((await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY]);
  const remoteBefore = JSON.stringify(Object.fromEntries(sync.data));

  // Browser-faithful writer, with the reset invariants checked after every mutation.
  const preSentinelRemovals = [], violations = [];
  const durable = () => sync.data.has(INTENT) && sync.data.has(EPOCH);
  const check = op => {
    if (!sync.data.size) violations.push(`${op}: empty namespace`);
    else if (!durable() && ![...sync.data.keys()].some(liveCore)) violations.push(`${op}: no live-core key before durable reset authority`);
  };
  let rateLimitArmed = mode === 'rate-limit';
  sync.set = async items => {
    const projected = new Map(sync.data);
    for (const [k, v] of Object.entries(items || {})) {
      if (bytesOf(k, v) > constants.SYNC_QUOTA_BYTES_PER_ITEM) throw quotaError();
      projected.set(k, v);
    }
    if (projected.size > constants.SYNC_QUOTA_MAX_ITEMS || enforcedOf(projected) > constants.SYNC_QUOTA_BYTES) throw quotaError();
    if (rateLimitArmed && Object.prototype.hasOwnProperty.call(items || {}, INTENT)) {
      rateLimitArmed = false;
      const e = new Error('This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.'); e.name = 'QuotaExceededError'; throw e;
    }
    await normalSet(items);
    check('set');
  };
  sync.remove = async keys => {
    if (!durable()) preSentinelRemovals.push([].concat(keys).length);
    await normalRemove(keys);
    check('remove');
  };

  if (mode.startsWith('own-')) {
    // R1: this computer's own reset did not make its marker durable (refused, write-rate limited,
    // or the worker stopped mid-write). Nothing automatic may adopt the pre-reset cloud over the
    // unsynced local edit or discard its journal: not a reconcile, an alarm, an incoming Sync
    // change, a worker restart, nor another computer's later reset.
    const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
    const failure = mode.replace(/^own-/, '').replace(/-peer-reset$/, '');
    const journalKey = constants.LOCAL_PENDING_SYNC_MUTATION_KEY;
    const journalBefore = JSON.stringify((await local.get(journalKey))[journalKey] || null);
    let deviceWrites = 0, reachedMarker;
    const markerReached = new Promise(resolve => { reachedMarker = resolve; });
    const strictSet = sync.set, strictRemove = sync.remove;
    let markerFailureArmed = true;
    sync.set = async items => {
      deviceWrites += 1;
      if (markerFailureArmed && Object.prototype.hasOwnProperty.call(items || {}, INTENT)) {
        markerFailureArmed = false;
        reachedMarker();
        if (failure === 'refused') throw quotaError();
        if (failure === 'rate') { const e = new Error('This request exceeds the MAX_WRITE_OPERATIONS_PER_MINUTE quota.'); e.name = 'QuotaExceededError'; throw e; }
        if (failure === 'committed-interrupted') await normalSet(items);
        return new Promise(() => {}); // the worker stops here
      }
      return strictSet(items);
    };
    sync.remove = async keys => { deviceWrites += 1; return strictRemove(keys); };
    const clearing = send({ type: 'mosaicsync:clear-sync-data' }).then(r => r, e => ({ ok: false, error: String(e?.message || e) }));
    await markerReached;
    const interrupted = failure.endsWith('interrupted');
    const firstResult = interrupted ? null : await clearing;
    if (interrupted) {
      // Fresh worker over the same persisted storage, as after a browser or worker restart.
      await restartBackgroundForStep5Measurement(`own-reset-${mode}`);
      for (const listener of events.onStartup.listeners) await listener();
      await settle(300);
    }
    if (mode.endsWith('-peer-reset')) {
      // Another computer completes its own reset and publishes a new, stamped layout.
      const peerEpoch = Date.now() + 60_000;
      const peerState = stateWith({ personal: [shortcut('peer-new', 'https://peer-new.test/', 1794152714551)], work: [shortcut('peer-work', 'https://peer-work.test/', 1794152714551)] });
      const stamp = entries => Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, v?.kind === 'dataset' ? { ...v, resetEpoch: peerEpoch, resetInitiatedByDevice: 'device-peer' } : v]));
      await normalRemove([...sync.data.keys()]);
      await normalSet({ [EPOCH]: { schemaVersion: 1, kind: 'reset-epoch', epoch: peerEpoch, initiatedByDevice: 'device-peer', initiatedAt: Date.now() },
        ...stamp(remotePersonalEntries(peerState, 'peer-p', 'device-peer')), ...stamp(remoteWorkEntries(peerState, 'peer-w', 'device-peer')) });
    }
    const writesAtFailure = deviceWrites;
    // Every automatic trigger a real browser would fire.
    await send({ type: 'mosaicsync:reconcile-if-needed', reason: 'foreground' });
    for (const listener of events.onAlarm.listeners) await listener({ name: constants.SYNC_WATCH_ALARM });
    const liveKey = [...sync.data.keys()].find(liveCore);
    if (liveKey) for (const listener of events.onStorageChanged.listeners) await listener({ [liveKey]: { oldValue: null, newValue: sync.data.get(liveKey) } }, 'sync');
    await settle(300);
    await send({ type: 'mosaicsync:get-sync-status' });
    const localAfter = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    const metaAfter = (await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
    const journalAfter = JSON.stringify((await local.get(journalKey))[journalKey] || null);
    const automatic = {
      localPreserved: JSON.stringify(model.normalizeState(localAfter)) === JSON.stringify(model.normalizeState(localBefore)),
      pendingEditKept: localAfter.spaces.personal.shortcuts.some(s => s.id === 'pending-edit'),
      journalKept: journalBefore !== 'null' && journalAfter === journalBefore,
      noDeviceWrites: deviceWrites === writesAtFailure,
      syncInitialized: metaAfter.syncInitialized === true,
      syncEnabled: metaAfter.syncEnabled === true
    };
    // The user's explicit retry still completes the reset with the local layout kept.
    markerFailureArmed = false;
    const retry = await send({ type: 'mosaicsync:clear-sync-data' });
    const retryKeys = Object.keys(Object.fromEntries(sync.data));
    const localRetry = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
    console.log(JSON.stringify({
      failure, firstFailed: interrupted ? true : firstResult?.ok === false, automatic,
      retry: { cleared: retry?.ok === true, error: String(retry?.error || ''), onlyResetMarkers: retryKeys.length === 2 && retryKeys.includes(INTENT) && retryKeys.includes(EPOCH),
        pendingEditKept: localRetry.spaces.personal.shortcuts.some(s => s.id === 'pending-edit') },
      violations
    }));
  } else {
  const cleared = await send({ type: 'mosaicsync:clear-sync-data' });
  const remote = Object.fromEntries(sync.data);
  const keys = Object.keys(remote);
  const meta = (await local.get(constants.LOCAL_META_KEY))[constants.LOCAL_META_KEY];
  const localAfter = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  // No automatic resurrection: neither a reconcile nor a new local edit may publish.
  const setsAfter = sync.stats.setCalls;
  await send({ type: 'mosaicsync:reconcile-if-needed', reason: 'foreground' });
  const raw1 = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  const edit2 = clone(raw1);
  edit2.spaces.personal.shortcuts.push({ ...shortcut('after-clear', 'https://after.example.test/', 9100), title: 'After', position: edit2.spaces.personal.shortcuts.length });
  await storageCore.writeLocalState(edit2, { recordSyncMutation: true, baseState: raw1, baseStateIsCompact: true });
  const raw2 = (await local.get(constants.LOCAL_STATE_KEY))[constants.LOCAL_STATE_KEY];
  for (const listener of events.onStorageChanged.listeners) listener({ [constants.LOCAL_STATE_KEY]: { oldValue: raw1, newValue: raw2 } }, 'local');
  await send({ type: 'mosaicsync:get-sync-status' });
  console.log(JSON.stringify({
    cleared: cleared?.ok === true, error: String(cleared?.error || ''),
    remoteUnchanged: JSON.stringify(remote) === remoteBefore,
    onlyResetMarkers: keys.length === 2 && keys.includes(INTENT) && keys.includes(EPOCH),
    localPreserved: JSON.stringify(model.normalizeState(localAfter)) === JSON.stringify(model.normalizeState(localBefore)),
    pendingEditKept: localAfter.spaces.personal.shortcuts.some(s => s.id === 'pending-edit'),
    syncEnabled: meta.syncEnabled === true, syncInitialized: meta.syncInitialized === true,
    syncWaiting: meta.syncBootstrapMode === 'await-remote' && meta.syncStatus === 'waiting',
    noAutoRepublish: sync.stats.setCalls === setsAfter,
    preSentinelRemovals, violations, items: keys.length
  }));
  }
}

else {
  throw new Error(`unknown scenario ${scenario}`);
}

/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */

// A stopped worker loses the before/after pair that allowed it to attest to
// a collision. Carry just that observation across wakes in the same session.
// The live ledger and the local journal still decide whether it can be used.
const KEY = "mosaicsync.session.delivered-positions.v1";

export function createPositionSession(session, positions, { max, ttl, prefixes, readMeta, equal }) {
  let loaded = !session;
  let dirty = false;
  const touched = new Set();

  function validKey(key) {
    return typeof key === "string" && key.length <= 256 &&
      prefixes.some(prefix => key.startsWith(prefix) && key.length > prefix.length);
  }

  // Events can arrive while a cold read is in flight. Never restore an older
  // observation over a delivered replacement, including a removal.
  function changed(key, previous, change) {
    if (!session) return;
    if (previous !== positions.get(key)) dirty = true;
    if (!loaded && validKey(key)) {
      if (change.oldValue && change.newValue && equal(change.oldValue, change.newValue)) return;
      touched.add(key);
      if (touched.size > max) {
        loaded = dirty = true;
        touched.clear();
      }
    }
  }

  function restore(rows) {
    const now = Date.now();
    if (!Array.isArray(rows) || rows.length > max) { dirty = true; return; }
    for (const row of rows) {
      if (!Array.isArray(row) || row.length !== 6) { dirty = true; continue; }
      const [key, from, to, modifiedAt, deviceId, expiresAt] = row;
      if (!validKey(key) || touched.has(key) || positions.has(key) || positions.size >= max ||
          !Number.isInteger(from) || from < 0 || from >= 96 || !Number.isInteger(to) || to < 0 || to >= 96 ||
          from === to || !Number.isSafeInteger(modifiedAt) || modifiedAt < 1 ||
          typeof deviceId !== "string" || !deviceId || deviceId.length > 256 ||
          !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + ttl) {
        dirty = true;
        continue;
      }
      positions.set(key, { from, to, modifiedAt, deviceId, expiresAt });
    }
  }

  // Called on the serialized background queue, never on a normal New Tab read.
  async function flush(meta) {
    if (!session || (loaded && !dirty)) return;
    try {
      if (!loaded) {
        const saved = (await session.get(KEY))?.[KEY];
        if (!loaded && saved) {
          meta ??= await readMeta();
          if (!loaded && meta.syncEnabled && meta.deviceId && saved.owner === meta.deviceId) restore(saved.rows);
          else dirty = true;
        }
        loaded = true;
        touched.clear();
      }
      if (!dirty) return;
      meta ??= await readMeta();
      dirty = false;
      const rows = [];
      if (meta.syncEnabled && meta.deviceId) {
        for (const [key, p] of positions) {
          if (p.expiresAt > Date.now() && validKey(key)) rows.push([key, p.from, p.to, p.modifiedAt, p.deviceId, p.expiresAt]);
        }
      }
      if (rows.length) await session.set({ [KEY]: { owner: meta.deviceId, rows } });
      else await session.remove(KEY);
    } catch {
      // Storage is optional. Only observations already in memory remain usable.
      loaded = true;
      touched.clear();
      await discard();
    }
  }

  async function discard() {
    try { await session?.remove(KEY); } catch { /* Optional, bounded by the original expiry. */ }
  }

  async function reset() {
    positions.clear();
    touched.clear();
    loaded = true;
    dirty = false;
    await discard();
  }

  return { changed, flush, reset, pending: () => dirty || touched.size > 0 };
}

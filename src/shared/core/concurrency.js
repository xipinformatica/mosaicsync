/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
// Rebase only the calling tab's delta onto the latest persisted state.
import {
  chooseNewerRecord,
  flattenStateNormalized,
  makeSettingsRecordNormalized,
  makeTombstone,
  mergeSettingsRecords,
  nextMutationTime,
  normalizeState,
  normalizeWorkspace,
  replaceWorkspaceNormalized,
  selectActiveSpaceNormalized,
  stampSettingsMutationClocksTrustedNormalized,
  stateFromRecords,
  syncRecordEqual
} from "./model.js";
import { SPACE_IDS } from "./constants.js";

const ARTWORK_FIELDS = Object.freeze([
  "image",
  "builtinIcon",
  "faviconPreference",
  "localImageAssetId",
  "imageSyncData",
  "imageAssetId",
  "imageSyncKind",
  "imageSourceKind",
  "imageSourceUrl",
  "imageIsFallback"
]);

const BACKGROUND_ASSET_IDENTITY_FIELDS = Object.freeze([
  "backgroundImageKind",
  "backgroundAssetId",
  "backgroundSourceKind",
  "backgroundSourceUrl",
  "backgroundPreset"
]);

export function jsonValueEqual(left, right) {
  if (left === right) return true;
  if (left == null || right == null) return false;
  if (typeof left !== typeof right) return false;
  if (typeof left !== "object") return Number.isNaN(left) && Number.isNaN(right);
  const leftArray = Array.isArray(left);
  if (leftArray !== Array.isArray(right)) return false;
  if (leftArray) {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!jsonValueEqual(left[index], right[index])) return false;
    }
    return true;
  }
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !jsonValueEqual(left[key], right[key])) return false;
  }
  return true;
}

/** Compare only the persisted workspace payload; activeSpaceId has its own key. */
export function persistedWorkspacePayloadEqual(left, right) {
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Number(left.schemaVersion) !== Number(right.schemaVersion)) return false;
  for (const spaceId of SPACE_IDS) {
    if (!jsonValueEqual(left.spaces?.[spaceId], right.spaces?.[spaceId])) return false;
  }
  return true;
}

function workspaceAsState(workspace) {
  return normalizeState({
    shortcuts: workspace?.shortcuts || [],
    settings: workspace?.settings || {},
    settingsClock: workspace?.settingsClock || {},
    settingsModifiedAt: Number(workspace?.settingsModifiedAt) || 0,
    updatedAt: Number(workspace?.updatedAt) || 0
  });
}

function itemIndex(workspace) {
  const index = new Map();
  for (const item of workspace?.shortcuts || []) {
    if (!item || typeof item !== "object") continue;
    index.set(item.id, item);
    if (item.type === "folder") {
      for (const child of item.items || []) {
        if (child?.id) index.set(child.id, child);
      }
    }
  }
  return index;
}

function artworkChanged(baseItem, intendedItem) {
  if (!baseItem || !intendedItem) return baseItem !== intendedItem;
  // Normalization hashes actual pixels. Loading bytes behind the same ID is not a user edit.
  return ARTWORK_FIELDS.some(key => key !== "image" && baseItem[key] !== intendedItem[key]);
}

function copyArtwork(target, source) {
  if (!target || !source || target.type !== "shortcut" || source.type !== "shortcut") return;
  for (const key of ARTWORK_FIELDS) target[key] = source[key];
}

function applyShortcutArtwork(mergedWorkspace, { baseWorkspace, intendedWorkspace, latestWorkspace, intendedRecords, latestRecords, mergedRecords, deltaRecords, winnerSources }) {
  const baseItems = itemIndex(baseWorkspace);
  const intendedItems = itemIndex(intendedWorkspace);
  const latestItems = itemIndex(latestWorkspace);
  const mergedItems = itemIndex(mergedWorkspace);

  for (const [id, target] of mergedItems) {
    if (target?.type !== "shortcut") continue;
    const finalRecord = mergedRecords.get(id);
    if (!finalRecord || finalRecord.kind !== "shortcut") continue;

    const intendedItem = intendedItems.get(id);
    const latestItem = latestItems.get(id);
    const baseItem = baseItems.get(id);
    const intendedRecord = intendedRecords.get(id);
    const latestRecord = latestRecords.get(id);
    const deltaRecord = deltaRecords.get(id);
    const winnerSource = winnerSources.get(id) || "latest";

    const intendedArtworkChanged = intendedItem && artworkChanged(baseItem, intendedItem);
    const latestArtworkChanged = latestItem && artworkChanged(baseItem, latestItem);

    const cache = intendedItem?.imageIsFallback || ["firefox", "favicon"].includes(intendedItem?.imageSourceKind);
    // Compose an independent rename and artwork change on the same shortcut.
    if (baseItem && intendedItem && latestItem && intendedArtworkChanged !== latestArtworkChanged &&
        intendedRecord?.url === latestRecord?.url && baseItem.url === latestItem.url &&
        intendedItem.createdAt === baseItem.createdAt && latestItem.createdAt === baseItem.createdAt &&
        intendedRecord.parentId === latestRecord.parentId && intendedRecord.spaceMoveAt === latestRecord.spaceMoveAt) {
      const renamed = intendedArtworkChanged ? latestItem : intendedItem;
      const painted = intendedArtworkChanged ? intendedItem : latestItem;
      if (painted.title === baseItem.title && renamed.title !== baseItem.title) {
        target.title = renamed.title;
        if (!(intendedArtworkChanged && cache) && target.modifiedAt <= latestItem.modifiedAt) {
          target.modifiedAt = nextMutationTime(latestItem.modifiedAt);
          mergedWorkspace.updatedAt = Math.max(mergedWorkspace.updatedAt, target.modifiedAt);
        }
      }
    }

    // A delayed automatic lookup must yield to a newer manual choice.
    if (intendedArtworkChanged && intendedRecord && finalRecord.url === intendedRecord.url &&
        !(latestArtworkChanged && cache && latestRecord?.url === finalRecord.url)) {
      copyArtwork(target, intendedItem);
      continue;
    }

    if (latestArtworkChanged && latestRecord && finalRecord.url === latestRecord.url) {
      copyArtwork(target, latestItem);
      continue;
    }

    // No independent artwork mutation occurred. Follow whichever core record won.
    if (winnerSource === "intended" && deltaRecord?.kind === "shortcut" && intendedItem) {
      copyArtwork(target, intendedItem);
      continue;
    }
    if (latestItem && latestRecord && syncRecordEqual(finalRecord, latestRecord)) copyArtwork(target, latestItem);
  }
}

function localBackgroundChanged(baseSettings, intendedSettings) {
  return (baseSettings?.backgroundLocalAssetId || "") !== (intendedSettings?.backgroundLocalAssetId || "");
}

function settingsFieldsMatch(leftRecord, rightRecord, fields) {
  const left = leftRecord?.settings || {};
  const right = rightRecord?.settings || {};
  return fields.every(key => jsonValueEqual(left[key], right[key]));
}

function shortcutConflict() {
  throw Object.assign(new Error("Shortcut changed in another tab."), {
    code: "STORAGE_LOCAL_WRITE_FAILED", reason: "LOCAL_SHORTCUT_CONFLICT"
  });
}

function rebaseWorkspace(baseWorkspace, intendedWorkspace, latestWorkspace) {
  // Preserve the clock on a no-op.
  if (jsonValueEqual(baseWorkspace, intendedWorkspace)) return normalizeWorkspace(latestWorkspace);

  const baseState = workspaceAsState(baseWorkspace);
  const intendedState = workspaceAsState(intendedWorkspace);
  const latestState = workspaceAsState(latestWorkspace);
  const baseRecords = flattenStateNormalized(baseState);
  const intendedRecords = flattenStateNormalized(intendedState);
  const latestRecords = flattenStateNormalized(latestState);
  const deltaRecords = new Map();

  for (const [id, record] of intendedRecords) {
    const previous = baseRecords.get(id);
    if (previous && syncRecordEqual(previous, record)) continue;
    if (previous && !latestRecords.has(id)) shortcutConflict();
    deltaRecords.set(id, record);
  }
  for (const [id, previous] of baseRecords) {
    if (intendedRecords.has(id)) continue;
    const deletionAt = Math.max(
      Number(intendedWorkspace?.updatedAt) || 0,
      (Number(previous?.modifiedAt) || 0) + 1
    );
    deltaRecords.set(id, makeTombstone(id, "", deletionAt));
  }

  const mergedRecords = new Map(latestRecords);
  const winnerSources = new Map();
  for (const [id, delta] of deltaRecords) {
    const latest = latestRecords.get(id);
    const winner = chooseNewerRecord(latest, delta);
    mergedRecords.set(id, winner);
    winnerSources.set(id, winner === delta ? "intended" : "latest");
  }

  const baseSettingsRecord = makeSettingsRecordNormalized(baseState);
  const intendedSettingsRecord = makeSettingsRecordNormalized(intendedState);
  const latestSettingsRecord = makeSettingsRecordNormalized(latestState);
  const mergedSettingsRecord = mergeSettingsRecords(latestSettingsRecord, intendedSettingsRecord);
  const intendedWinsConflict = chooseNewerRecord(latestSettingsRecord, intendedSettingsRecord) === intendedSettingsRecord;

  const reconstructed = stateFromRecords(mergedRecords, mergedSettingsRecord, {
    shortcuts: latestWorkspace?.shortcuts || [],
    settings: latestWorkspace?.settings || {},
    settingsClock: latestWorkspace?.settingsClock || {},
    settingsModifiedAt: Number(latestWorkspace?.settingsModifiedAt) || 0,
    updatedAt: Number(latestWorkspace?.updatedAt) || 0
  });
  const mergedWorkspace = reconstructed.spaces.personal;

  applyShortcutArtwork(mergedWorkspace, {
    baseWorkspace,
    intendedWorkspace,
    latestWorkspace,
    intendedRecords,
    latestRecords,
    mergedRecords,
    deltaRecords,
    winnerSources
  });

  const baseSettings = baseWorkspace?.settings || {};
  const intendedSettings = intendedWorkspace?.settings || {};
  const latestSettings = latestWorkspace?.settings || {};
  const finalSettings = mergedWorkspace.settings;

  // Browser-local preferences are independent of synchronized settings. If this
  // mutation changed them, keep that explicit local action even when another tab
  // concurrently changed a different visual setting.
  if (baseSettings.autoSiteIcons !== intendedSettings.autoSiteIcons) {
    finalSettings.autoSiteIcons = intendedSettings.autoSiteIcons !== false;
  } else {
    finalSettings.autoSiteIcons = latestSettings.autoSiteIcons !== false;
  }
  if (baseSettings.webAccessPrompted !== intendedSettings.webAccessPrompted) {
    finalSettings.webAccessPrompted = intendedSettings.webAccessPrompted === true;
  } else {
    finalSettings.webAccessPrompted = latestSettings.webAccessPrompted === true;
  }

  // Wallpaper pixels are device-local. Carry the intended pixels/reference only
  // if the final core settings still describe the intended wallpaper; otherwise
  // retain the latest tab's local pixels for the core settings that won.
  const intendedBackgroundChanged = localBackgroundChanged(baseSettings, intendedSettings);
  const latestBackgroundChanged = localBackgroundChanged(baseSettings, latestSettings);
  const finalMatchesIntendedBackground = settingsFieldsMatch(mergedSettingsRecord, intendedSettingsRecord, BACKGROUND_ASSET_IDENTITY_FIELDS);
  let backgroundSource = latestSettings;
  if (intendedBackgroundChanged && latestBackgroundChanged) {
    backgroundSource = intendedWinsConflict ? intendedSettings : latestSettings;
  } else if (intendedBackgroundChanged && finalMatchesIntendedBackground) {
    backgroundSource = intendedSettings;
  } else if (settingsFieldsMatch(mergedSettingsRecord, intendedSettingsRecord, BACKGROUND_ASSET_IDENTITY_FIELDS) &&
      !settingsFieldsMatch(baseSettingsRecord, intendedSettingsRecord, BACKGROUND_ASSET_IDENTITY_FIELDS)) {
    // An intended preset/source change may deliberately clear device-local bytes.
    backgroundSource = intendedSettings;
  }
  finalSettings.backgroundImage = backgroundSource.backgroundImage || "";
  finalSettings.backgroundLocalAssetId = backgroundSource.backgroundLocalAssetId || "";

  return normalizeWorkspace(mergedWorkspace);
}

/**
 * Rebase the mutation represented by base -> intended onto latest persisted data.
 * Unrelated concurrent additions/edits survive; same-record conflicts use the
 * exact deterministic record semantics already used by MosaicSync Sync.
 */
export function rebaseConcurrentState(baseState, intendedState, latestState) {
  const base = normalizeState(baseState);
  const intended = stampSettingsMutationClocksTrustedNormalized(base, normalizeState(intendedState));
  const latest = stampSettingsMutationClocksTrustedNormalized(base, normalizeState(latestState));

  // A move is a deletion and insertion in separate workspaces. Reconcile its
  // artwork once, while both source and destination are still identifiable.
  const destinations = new Map(SPACE_IDS.map(id => [id, itemIndex(intended.spaces[id])]));
  for (const spaceId of SPACE_IDS) {
    const next = destinations.get(spaceId);
    const current = itemIndex(latest.spaces[spaceId]);
    for (const [id, before] of itemIndex(base.spaces[spaceId])) {
      if (next.has(id)) continue;
      const to = SPACE_IDS.find(other => other !== spaceId && destinations.get(other).has(id));
      if (!to) continue;
      const peer = current.get(id);
      const moved = destinations.get(to).get(id);
      if (!peer || peer.type !== before.type || peer.url !== before.url || peer.title !== before.title) shortcutConflict();
      if (artworkChanged(before, peer)) {
        if (moved.url !== peer.url || (artworkChanged(before, moved) && artworkChanged(peer, moved))) shortcutConflict();
        copyArtwork(moved, peer);
      }
    }
  }

  let merged = latest;
  const seen = new Set();
  for (const spaceId of SPACE_IDS) {
    const workspace = rebaseWorkspace(base.spaces[spaceId], intended.spaces[spaceId], latest.spaces[spaceId]);
    for (const id of itemIndex(workspace).keys()) {
      if (seen.has(id)) shortcutConflict();
      seen.add(id);
    }
    merged = replaceWorkspaceNormalized(merged, spaceId, workspace);
  }
  return selectActiveSpaceNormalized(merged, intended.activeSpaceId);
}

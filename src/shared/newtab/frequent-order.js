/*
 * This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/.
 */
import { LOCAL_FREQUENT_ORDER_KEY as KEY } from "../core/constants.js";
import { hasTopSitesPermission } from "../core/permissions.js";
import { canonicalSiteHost } from "./ui-utils.js";

// Only an explicit move stores a device-local preference. Never save a URL,
// title, image or browser rank. A preference cannot create or pin a candidate.
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
function valid(value) {
  return typeof value?.salt === "string" && /^[a-f0-9]{32}$/.test(value.salt) &&
    Array.isArray(value.ids) && value.ids.length > 0 && value.ids.length <= 10 &&
    new Set(value.ids).size === value.ids.length &&
    value.ids.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id));
}
async function identify(salt, sites) {
  const encoder = new TextEncoder();
  return Promise.all(sites.map(async site => {
    const host = canonicalSiteHost(site.url);
    if (!host) throw new Error("Missing host");
    return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(salt + "/" + host))));
  }));
}
const serialized = fn => globalThis.navigator?.locks?.request
  ? navigator.locks.request(KEY, fn) : fn();
const read = async () => (await browser.storage.local.get(KEY))[KEY];
const equal = (a,b) => a.length === b.length && a.every((v,i) => v === b[i]);

// The caller passes only the browser's current eligible top N, after exclusions.
export async function arrange(sites, preference, current) {
  if (!valid(preference)) return sites;
  const { salt, ids } = preference;
  const keys = await identify(salt, sites);
  if (!current()) return sites;
  const kept = ids.filter(id => keys.includes(id));
  if (kept.length !== ids.length) {
    // A slow tab must never overwrite a later move or reset. Only prune,
    // never add history-derived identities on an unattended refresh.
    await serialized(async () => {
      const latest = await read();
      if (!current() || !valid(latest) || latest.salt !== salt || !equal(latest.ids, ids)) return;
      if (kept.length) await browser.storage.local.set({ [KEY]: { salt, ids: kept } });
      else await browser.storage.local.remove(KEY);
    }).catch(() => {});
  }
  return [...kept.map(key => sites[keys.indexOf(key)]), ...sites.filter((_,i) => !kept.includes(keys[i]))];
}

function sameCard(a,b) {
  return a.url === b.url && a.title === b.title && a.favicon === b.favicon;
}

export function createFrequentOrder({ list, options, t, notify, refresh, setDrag, canCopy }) {
  let live = [], capacity = 0, cards = [], dragged = null, over = null, frame = 0, pending = null;
  let loaded = false, preference, ranking, revision = 0, writes = Promise.resolve();
  const reset = document.createElement("button");
  reset.className = "text-button";
  reset.type = "button";
  reset.hidden = true;
  const hint = document.createElement("small");
  hint.className = "hint";
  hint.id = "frequentMoveHint";
  const status = document.createElement("span");
  // The secondary stylesheet may still be unloaded on the first keyboard move.
  status.style.position = "absolute";
  status.style.clipPath = "inset(50%)";
  status.setAttribute("role","status");
  status.setAttribute("aria-live","polite");
  list.parentElement.append(status);
  options.append(hint, reset);
  function describe(card,site) {
    card.title = (site.title || canonicalSiteHost(site.url)) + "\n" + site.url + "\n" + t("frequentMoveHint");
  }
  function labels() {
    reset.textContent = t("frequentResetOrder");
    hint.textContent = t("frequentMoveHint");
    cards.forEach((card,i) => describe(card,live[i]));
  }
  labels();
  const active = () => !list.parentElement.inert && !list.parentElement.hidden && !document.hidden;
  function accept(value) {
    ranking = null;
    preference = valid(value) ? value : null;
    reset.hidden = !preference;
    loaded = true;
    revision++;
  }
  function queue(task) {
    writes = writes.then(() => serialized(task)).then(() => refresh(), () => {
      loaded = false;
      notify(t("operationFailed"));
      refresh();
    });
    return writes;
  }
  function automatic() {
    return queue(async () => {
      await browser.storage.local.remove(KEY);
      accept(null);
    });
  }
  reset.addEventListener("click", automatic);

  function highlight(next) {
    if (pending === next) return;
    pending = next;
    if (!frame) frame = requestAnimationFrame(() => {
      frame = 0;
      over?.classList.remove("order-target");
      over = pending;
      over?.classList.add("order-target");
    });
  }
  function end() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    over?.classList.remove("order-target");
    dragged?.classList.remove("dragging");
    if (dragged) setDrag(null);
    dragged = over = pending = null;
  }
  function reorder(indices, animate) {
    const positions = animate && !matchMedia("(prefers-reduced-motion: reduce)").matches &&
      typeof cards[0]?.animate === "function" ? cards.map(card => card.getBoundingClientRect()) : null;
    const focus = document.activeElement;
    const previous = cards;
    cards = indices.map(i => cards[i]);
    live = indices.map(i => live[i]);
    for (let i=0; i<cards.length; i++) {
      if (cards[i] !== list.children[i]) list.insertBefore(cards[i], list.children[i]);
    }
    if (cards.includes(focus) && focus !== document.activeElement) focus.focus({ preventScroll:true });
    if (positions) {
      // Slots have fixed geometry. A single set of reads before the move suffices.
      cards.forEach((card, i) => {
        if (previous[i] === card) return;
        const before = positions[indices[i]];
        card.animate([{transform:"translate(" + (before.left-positions[i].left) + "px," +
          (before.top-positions[i].top) + "px)"},{transform:"translate(0,0)"}],{duration:145,easing:"ease-out"});
      });
    }
  }
  function move(from,to) {
    if (!active() || from < 0 || from === to || to < 0 || to >= live.length || !cards.length) return;
    const order = live.map((_,i) => i);
    order.splice(to,0,order.splice(from,1)[0]);
    reorder(order,true);
    const sites = live.slice();
    status.textContent = (sites[to].title || canonicalSiteHost(sites[to].url)) + " · " + (to+1) + " / " + sites.length;
    return queue(async () => {
      const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
      const ids = await identify(salt,sites);
      if (!(await hasTopSitesPermission()) || !sites.every(site => live.includes(site))) return;
      const next = {salt,ids};
      await browser.storage.local.set({[KEY]:next});
      accept(next);
    });
  }
  function target(event) {
    const card = event.target?.closest?.(".frequent-site-card");
    return cards.includes(card) ? card : null;
  }
  list.addEventListener("dragstart", event => {
    const card = target(event);
    const site = live[cards.indexOf(card)];
    if (!site || !active() || !event.dataTransfer) { event.preventDefault(); return; }
    dragged = card;
    setDrag({url:site.url,title:site.title || canonicalSiteHost(site.url)});
    card.classList.add("dragging");
    event.dataTransfer.effectAllowed = canCopy() ? "copyMove" : "move";
    event.dataTransfer.setData("text/uri-list", site.url);
    event.dataTransfer.setData("text/plain", site.url);
  });
  list.addEventListener("dragover", event => {
    if (!dragged) return;
    event.preventDefault();
    const card = target(event);
    event.dataTransfer.dropEffect = card ? "move" : "none";
    highlight(card === dragged ? null : card);
  });
  list.addEventListener("dragleave", event => {
    if (dragged && !list.contains(event.relatedTarget)) highlight(null);
  });
  list.addEventListener("drop", event => {
    event.preventDefault();
    if (!dragged) return;
    event.stopPropagation();
    const from = cards.indexOf(dragged), to = cards.indexOf(target(event));
    end();
    void move(from,to);
  });
  list.addEventListener("dragend", () => {
    end();
    document.querySelectorAll(".shortcut-slot.drag-over-empty").forEach(el => el.classList.remove("drag-over-empty"));
  });
  list.addEventListener("keydown", event => {
    if (!event.altKey || event.shiftKey || event.ctrlKey || event.metaKey || dragged) return;
    const delta = {ArrowLeft:-1,ArrowRight:1}[event.key];
    const from = cards.indexOf(target(event));
    if (!delta || from < 0) return;
    event.preventDefault();
    event.stopPropagation();
    move(from,from + delta);
  });
  return {
    automatic, labels, end,
    get manual() { return !!preference; },
    changed(value) {
      if (loaded && (value == null ? !preference :
        valid(value) && value.salt === preference?.salt && equal(value.ids, preference.ids))) return;
      accept(value);
      refresh();
    },
    clear() {
      end();
      live = []; cards = [];
      status.textContent = "";
      loaded = false;
      reset.hidden = true;
      hint.hidden = true;
      ranking = preference = null;
      revision++;
    },
    async sorted(sites, current) {
      if (!loaded) {
        const before = revision;
        const data = await read();
        if (!current()) return sites;
        if (before === revision) accept(data);
      }
      if (!preference) return sites;
      // Remember only the current permutation. Always use today's live objects.
      const hosts = sites.map(site => canonicalSiteHost(site.url));
      if (ranking && equal(hosts,ranking.hosts)) return ranking.indices.map(i => sites[i]);
      const before = revision;
      const result = await arrange(sites,preference,current);
      if (before === revision && current()) ranking = { hosts, indices:result.map(site => sites.indexOf(site)) };
      return result;
    },
    activate(sites, count) {
      end();
      live = sites;
      hint.hidden = sites.length < 2;
      capacity = count;
      cards = Array.from(list.children).slice(0,sites.length);
      for (const [i,card] of cards.entries()) {
        card.draggable = true;
        card.setAttribute("aria-keyshortcuts","Alt+ArrowLeft Alt+ArrowRight");
        card.setAttribute("aria-describedby",hint.id);
        describe(card,live[i]);
      }
    },
    reuse(sites, count) {
      if (!active() || !sites.length || count !== capacity || sites.length !== live.length ||
          cards.some((card,i) => card !== list.children[i])) return false;
      const indices = sites.map(site => live.findIndex(old => sameCard(old,site)));
      if (indices.includes(-1)) return false;
      if (indices.some((v,i) => v !== i)) reorder(indices,false);
      return true;
    }
  };
}

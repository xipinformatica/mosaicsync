// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { store } from "./harness/integrity-fixtures-133099.mjs";

for (const target of ["firefox", "chrome"]) {
  const load = rel => import("../dist/" + target + "/" + rel);
  const c = await load("core/constants.js"), journal = await load("background/sync-pending-journal.js");
  const check = (title, fn) => test(target + " P4 " + title, fn);
  const spaces = new Set(c.SPACE_IDS);
  const read = () => journal.readPendingCrossSpaceSyncEntries(spaces);
  const key = name => c.LOCAL_PENDING_CROSS_SPACE_SYNC_PREFIX + name;
  const intent = t => ({ schemaVersion: 1, kind: "intent", fromSpaceId: "personal", toSpaceId: "work",
    source: {}, destination: {}, createdAt: t });
  const data = { [key("b")]: intent(5), [key("c")]: intent(1), [key("a")]: intent(5),
    [key("ignored")]: { ...intent(4), fromSpaceId: "work" }, [c.LOCAL_ASSET_PREFIX + "photo"]: "device-only" };
  const expected = ["c", "a", "b"].map(key);

  check("under lock, fetches journal values only and preserves validation and stable order", async () => {
    const local = store(data);
    let held = false;
    const original = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: { async request(name, callback) {
      assert.equal(name, c.LOCAL_ASSET_WRITE_LOCK_NAME);
      assert.equal(held, false);
      held = true;
      try { return await callback(); } finally { held = false; }
    } } } });
    try {
      for (const op of ["get", "getKeys"]) {
        const fn = local[op].bind(local);
        local[op] = (...args) => { assert.equal(held, true); return fn(...args); };
      }
      assert.deepEqual((await read()).map(row => row.key), expected);
      assert.equal(held, false);
      assert.deepEqual(local.calls.map(call => call.op), ["getKeys", "get", "getKeys"]);
      assert.deepEqual(local.calls[1].keys, ["a", "b", "c", "ignored"].map(key));
    } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: original }); }
  });

  check("no pending moves means no image values copied", async () => {
    const local = store({ [c.LOCAL_ASSET_PREFIX + "big"]: "photo" });
    assert.deepEqual(await read(), []);
    assert.deepEqual(local.calls.map(call => call.op), ["getKeys", "getKeys"]);
  });

  for (const missing of ["keys", "locks"]) check("single atomic fallback without " + missing, async () => {
    const local = store(data);
    const original = globalThis.navigator;
    if (missing === "keys") local.getKeys = undefined;
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    try {
      assert.deepEqual((await read()).map(row => row.key), expected);
      assert.deepEqual(local.calls, [{ op: "get", keys: null }]);
    } finally { Object.defineProperty(globalThis, "navigator", { configurable: true, value: original }); }
  });

  for (const empty of [true, false]) check("detects key churn from " + (empty ? "empty" : "nonempty") + " listing", async () => {
    const local = store(empty ? {} : data);
    let count = 0;
    local.getKeys = async () => {
      if (++count === 2) {
        delete local.data[key("a")];
        local.data[key("first")] = intent(0);
      }
      return Object.keys(local.data);
    };
    assert.deepEqual((await read()).map(row => row.key), (empty ? ["first"] : ["first", "c", "b"]).map(key));
    assert.equal(local.calls.at(-1).keys, null);
  });

  for (const failure of ["list", "recheck", "partial", "malformed", "badKey", "values", "fallback"]) {
    check("aborts on " + failure + " read failure", async t => {
      const warn = t.mock.method(console, "warn", () => {});
      const local = store(data);
      let count = 0;
      const fail = async () => { throw new Error("Unavailable storage"); };
      if (failure === "list") local.getKeys = fail;
      if (failure === "recheck") local.getKeys = async () => ++count === 1 ? Object.keys(data) : fail();
      if (failure === "partial") local.get = async () => ({});
      if (failure === "malformed") local.getKeys = async () => null;
      if (failure === "badKey") local.getKeys = async () => ["ok", null];
      if (failure === "values") local.get = fail;
      if (failure === "fallback") { local.getKeys = undefined; local.get = fail; }
      await assert.rejects(read());
      assert.equal(warn.mock.callCount(), 1);
      assert.deepEqual(local.data, data);
    });
  }

  check("authority transitions retain a complete rollback snapshot with getKeys present", async t => {
    t.mock.method(console, "warn", () => {});
    const original = { ...data, [c.LOCAL_PENDING_SYNC_MUTATION_KEY]: { journalId: "pending" } };
    const local = store(original);
    await assert.rejects(journal.clearAllPendingSyncRecoveryState(spaces, async () => {
      assert.equal(local.data[key("b")], undefined);
      assert.equal(local.data[c.LOCAL_PENDING_SYNC_MUTATION_KEY], undefined);
      throw new Error("commit rejected");
    }), /commit rejected/);
    assert.deepEqual(local.data, original);
    assert.deepEqual(local.calls[0], { op: "get", keys: null });
    assert.ok(!local.calls.some(call => call.op === "getKeys"));
  });

  for (const scenario of ["batch", "barriers", "retry", "changed", "pending", "journal", "readFailure"]) {
    check("production background " + scenario, () => {
      const output = execFileSync(process.execPath, ["tests/harness/background-runtime-scenario.mjs",
        target, "performance-1330100-" + scenario], { encoding: "utf8", timeout: 15000, stdio: "pipe" });
      assert.match(output, /startup scenario passed/);
    });
  }
}

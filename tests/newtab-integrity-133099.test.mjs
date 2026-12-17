// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import {targets, controls, runPage} from "./harness/newtab-integrity-133099.mjs";

for (const browser of ["firefox","chrome"]) {
  for (const name of [...targets,...controls]) test(browser + " New Tab 1.33.0.99 " + name, () => {
    const result = runPage(process.cwd(), browser, name);
    assert.equal(result.pass, true, JSON.stringify(result));
    if (name === "transientReadError" && browser === "firefox") assert.equal(result.failedRead, true);
  });
}

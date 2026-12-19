// @kind integration
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname,"..");
for (const browser of ["firefox","chrome"]) {
  for (const mode of ["immediate","editor-first","idle","warm","busy","hidden","became-hidden",
    "no-idle","unnamed","platform-failure"]) {
    test(browser+" .103 Settings and shortcut editor startup, "+mode, () => {
      const result = execFileSync(process.execPath, [
        resolve(root,"tests/harness/newtab-runtime-smoke.mjs"), root, browser, "--startup-1330103",mode
      ], { encoding:"utf8",timeout:15000 });
      assert.match(result,/startup scenario passed/);
    });
  }
}

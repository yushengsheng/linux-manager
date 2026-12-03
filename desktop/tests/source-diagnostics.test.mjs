import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { transformSync } from "../../.runtime/termix/node_modules/esbuild/lib/main.js";

test("production readiness reads the existing plugin store and exposes no records", () => {
  const source = fs.readFileSync(
    new URL("../source-diagnostics.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /import \{ getPluginStoreState \} from "@\/plugin-host\/plugin-store"/,
  );
  const code = transformSync(source.replace(/^import[^\n]+\n/, ""), {
    loader: "ts",
    format: "cjs",
  }).code;
  const records = new Map([
    [
      "local-linux-manager",
      {
        summary: { id: "local-linux-manager", enabled: true, frontend: true },
        frontend: "active",
      },
    ],
    [
      "fixture-tool",
      {
        summary: {
          id: "fixture-tool",
          enabled: true,
          frontend: true,
          private: "fixture-hidden-value",
        },
        frontend: "active",
      },
    ],
  ]);
  const state = { loaded: true, settled: true, records };
  const module = { exports: {} };
  new Function("module", "exports", "getPluginStoreState", code)(
    module,
    module.exports,
    () => state,
  );
  assert.deepEqual(Object.keys(module.exports), ["requiredPluginsReady"]);
  const read = module.exports.requiredPluginsReady;
  assert.equal(read(["local-linux-manager", "fixture-tool"]), true);
  records.get("fixture-tool").frontend = "failed";
  assert.equal(read(["local-linux-manager", "fixture-tool"]), false);
  records.get("fixture-tool").frontend = "active";
  state.settled = false;
  assert.equal(read(["local-linux-manager", "fixture-tool"]), false);
  state.settled = true;
  records.get("local-linux-manager").frontend = "inactive";
  assert.equal(read(["local-linux-manager", "fixture-tool"]), false);
  assert.equal(typeof read(["local-linux-manager"]), "boolean");
  assert.equal(
    records.get("fixture-tool").summary.private,
    "fixture-hidden-value",
  );
});

#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { measureRuntimeAssets } from "../desktop/runtime-assets.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const values = { "--plugins-dir": path.join(root, ".runtime/termix/dist/plugins"), "--symbols-dir": path.join(root, ".runtime/symbols/plugins") };
try {
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index += 2) {
    if (!["--plugins-dir", "--symbols-dir", "--output"].includes(args[index]) || !args[index + 1]) throw new Error("invalid arguments");
    values[args[index]] = args[index + 1];
  }
  const report = { scope: "staged-plugin-runtime-assets", ...measureRuntimeAssets({ pluginsDir: values["--plugins-dir"], symbolsDir: values["--symbols-dir"] }),
    limits: ["Logical file bytes; excludes Electron, Python, development dependencies, archives and personal data.", "Runtime and independent symbols are also reported together; this is not an installer size."] };
  const output = JSON.stringify(report, null, 2) + "\n";
  if (values["--output"]) fs.writeFileSync(values["--output"], output, { mode: 0o600 });
  process.stdout.write(output);
} catch (error) {
  console.error(error.code?.startsWith("RUNTIME_ASSETS_") ? error.code : "RUNTIME_ASSETS_MEASUREMENT_FAILED");
  process.exitCode = 1;
}

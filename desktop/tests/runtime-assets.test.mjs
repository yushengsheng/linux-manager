import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { transformSync } from "../../.runtime/termix/node_modules/esbuild/lib/main.js";
import { compactPluginAssets, measureRuntimeAssets } from "../runtime-assets.mjs";

function fixture(t, { manifest = {}, source, css = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lm-runtime-assets-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pluginsDir = path.join(root, "plugins"), symbolsDir = path.join(root, "symbols"), plugin = path.join(pluginsDir, "fixture-plugin");
  const write = (relative, content) => {
    const file = path.join(plugin, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  write("manifest.json", JSON.stringify({ id: "fixture-plugin", locales: "locales", ...manifest }));
  write("dist/package.json", '{"type":"module"}');
  write("LICENSE", "Fixture MIT license must remain unchanged.\n");
  write("dist/asset.txt", "fixture asset");
  const ts = source ?? `/*! @license fixture-code MIT */
export function preservedFunctionName(value: number) {
  if (value < 0) throw new Error("fixture validation");
  console.log("fixture retained log");
  return { unmangledContract: value + 1 };
}
export class PreservedClassName { answer() { return 42; } }
export const resource = new URL("./asset.txt", import.meta.url).href;
`;
  const result = transformSync(ts, { loader: "ts", format: "esm", sourcefile: "../src/fixture.ts", sourcemap: "external" });
  write("dist/backend.js", result.code + "\n//# sourceMappingURL=backend.js.map\n");
  write("dist/backend.js.map", result.map);
  if (css) {
    const result = transformSync('/*! @license fixture-css MIT */\n.fixture { background-image: url("./asset.txt"); --unmangled-variable: "Contract"; color: #ffffff; }', {
      loader: "css", sourcefile: "../src/style.css", sourcemap: "external",
    });
    write("dist/frontend.css", result.code + "\n/*# sourceMappingURL=frontend.css.map */\n");
    write("dist/frontend.css.map", result.map);
  }
  for (const name of ["en.json", "translated/zh_CN.json"]) {
    const locale = JSON.stringify({ fixture: name, contract: "all languages remain" });
    write("locales/" + name, locale);
    write("dist/locales/" + name, locale);
  }
  fs.writeFileSync(path.join(pluginsDir, "bundled-index.json"), '{"fixture-plugin":{"sha256":"original-pinned-archive"}}');
  return { pluginsDir, symbolsDir, plugin, write, options: { pluginsDir, symbolsDir }, ts };
}

test("compaction preserves exports, names, validation, logs, URLs, CSS, licenses and all source content", async (t) => {
  const f = fixture(t), before = measureRuntimeAssets(f.options);
  const original = await import(pathToFileURL(path.join(f.plugin, "dist/backend.js")).href + "?original");
  const license = fs.readFileSync(path.join(f.plugin, "LICENSE"), "utf8");
  const pin = fs.readFileSync(path.join(f.pluginsDir, "bundled-index.json"), "utf8");
  const report = await compactPluginAssets(f.options);
  const compact = await import(pathToFileURL(path.join(f.plugin, "dist/backend.js")).href + "?compact");
  assert.deepEqual(Object.keys(compact), Object.keys(original));
  assert.equal(compact.preservedFunctionName.name, "preservedFunctionName");
  assert.equal(compact.PreservedClassName.name, "PreservedClassName");
  assert.equal(new compact.PreservedClassName().answer(), 42);
  assert.equal(compact.resource, original.resource);
  assert.throws(() => compact.preservedFunctionName(-1), /fixture validation/);
  const logs = [], log = console.log;
  try { console.log = (...args) => logs.push(args); assert.deepEqual(compact.preservedFunctionName(2), { unmangledContract: 3 }); }
  finally { console.log = log; }
  assert.deepEqual(logs, [["fixture retained log"]]);
  assert.equal(report.beforeBytes, before.runtimeBytes);
  assert.ok(report.afterBytes < report.beforeBytes);
  assert.ok(report.symbolsBytes > 0);
  assert.equal(report.totalBytesWithSymbols, report.afterBytes + report.symbolsBytes);
  assert.notEqual(report.sourceSha256, report.runtimeSha256);
  assert.equal(report.plugins[0].transformedFiles, 2);
  assert.equal(fs.readFileSync(path.join(f.plugin, "LICENSE"), "utf8"), license);
  assert.equal(fs.readFileSync(path.join(f.pluginsDir, "bundled-index.json"), "utf8"), pin);
  assert.match(fs.readFileSync(path.join(f.plugin, "dist/backend.js"), "utf8"), /@license fixture-code MIT/);
  const css = fs.readFileSync(path.join(f.plugin, "dist/frontend.css"), "utf8");
  assert.match(css, /asset\.txt/);
  assert.match(css, /--unmangled-variable/);
  assert.match(css, /@license fixture-css MIT/);
  assert.equal(fs.existsSync(path.join(f.plugin, "dist/backend.js.map")), false);
  const compressedMap = fs.readFileSync(path.join(f.symbolsDir, "fixture-plugin/dist/backend.js.map.gz"));
  const originalMap = gunzipSync(compressedMap);
  const map = JSON.parse(originalMap);
  assert.ok(map.sourcesContent.includes(f.ts));
  assert.deepEqual(gzipSync(originalMap, { level: 9 }), compressedMap);
  const mapping = report.mappings.find((item) => item.file === "fixture-plugin/dist/backend.js");
  assert.equal(mapping.symbolEncoding, "gzip");
  assert.equal(mapping.sourceMapSha256, crypto.createHash("sha256").update(originalMap).digest("hex"));
  assert.equal(mapping.symbolSha256, crypto.createHash("sha256").update(compressedMap).digest("hex"));
  for (const name of ["en.json", "translated/zh_CN.json"]) {
    assert.equal(fs.existsSync(path.join(f.plugin, "locales", name)), true);
    assert.equal(fs.existsSync(path.join(f.plugin, "dist/locales", name)), false);
  }
  const again = await compactPluginAssets(f.options);
  assert.equal(again.reused, true);
  assert.equal(again.runtimeSha256, report.runtimeSha256);
  assert.equal(again.symbolsSha256, report.symbolsSha256);
  assert.deepEqual(measureRuntimeAssets(f.options).runtimeBytes, report.afterBytes);
});

test("debug preserves the original staged tree and requires rebuilding a compacted tree", async (t) => {
  const f = fixture(t), before = measureRuntimeAssets(f.options);
  const debug = await compactPluginAssets({ ...f.options, debug: true });
  assert.equal(debug.profile, "debug");
  assert.equal(debug.sourceSha256, before.runtimeSha256);
  assert.deepEqual(measureRuntimeAssets(f.options), before);
  assert.equal(fs.existsSync(f.symbolsDir), false);
  await compactPluginAssets(f.options);
  await assert.rejects(compactPluginAssets({ ...f.options, debug: true }), { code: "RUNTIME_ASSETS_DEBUG_REBUILD_REQUIRED" });
});

test("debug refuses any existing tool index, including corrupt or unknown index formats", async (t) => {
  const f = fixture(t), before = measureRuntimeAssets(f.options).runtimeSha256;
  fs.mkdirSync(f.symbolsDir);
  const index = path.join(f.symbolsDir, "runtime-assets.json");
  for (const value of ["{invalid", "{}", '{"version":99,"symbols":[1]}']) {
    fs.writeFileSync(index, value);
    await assert.rejects(compactPluginAssets({ ...f.options, debug: true }), { code: "RUNTIME_ASSETS_DEBUG_REBUILD_REQUIRED" });
    assert.equal(measureRuntimeAssets(f.options).runtimeSha256, before);
    assert.equal(fs.readFileSync(index, "utf8"), value);
  }
});

for (const [name, mutate] of [
  ["custom locale directory", (f) => f.write("manifest.json", '{"id":"fixture-plugin","locales":"dist/locales"}')],
  ["different locale contents", (f) => f.write("dist/locales/en.json", '{"changed":true}')],
  ["missing duplicate language", (f) => fs.unlinkSync(path.join(f.plugin, "dist/locales/translated/zh_CN.json"))],
  ["code-owned locale access", (f) => f.write("dist/locale-reader.mjs", 'export const locale = new URL("./locales/en.json", import.meta.url);')],
]) test(`${name} retains the additional locale tree`, async (t) => {
  const f = fixture(t); mutate(f);
  const duplicate = fs.readFileSync(path.join(f.plugin, "dist/locales/en.json"), "utf8");
  await compactPluginAssets(f.options);
  assert.equal(fs.readFileSync(path.join(f.plugin, "dist/locales/en.json"), "utf8"), duplicate);
});

for (const [name, mutate] of [
  ["signature sidecar", (f) => f.write("artifact.tmxplug.sig", "fictional signature")],
  ["integrity declaration", (f) => f.write("manifest.json", '{"id":"fixture-plugin","locales":"locales","integrity":{}}')],
  ["manifest identifier mismatch", (f) => f.write("manifest.json", '{"id":"other-plugin","locales":"locales"}')],
  ["symbolic link", (f) => fs.symlinkSync("asset.txt", path.join(f.plugin, "dist/linked.txt"))],
]) test(`${name} retains the complete plugin unchanged`, async (t) => {
  const f = fixture(t); mutate(f);
  const before = measureRuntimeAssets(f.options);
  const result = await compactPluginAssets(f.options);
  assert.equal(result.changedFiles, 0);
  assert.deepEqual(measureRuntimeAssets(f.options), before);
});

test("unsupported or incomplete maps remain beside their untouched code", async (t) => {
  const f = fixture(t, { css: false });
  f.write("dist/backend.js.map", '{"version":3,"sources":["private.ts"],"mappings":""}');
  const before = fs.readFileSync(path.join(f.plugin, "dist/backend.js"));
  const result = await compactPluginAssets(f.options);
  assert.deepEqual(fs.readFileSync(path.join(f.plugin, "dist/backend.js")), before);
  assert.equal(fs.existsSync(path.join(f.plugin, "dist/backend.js.map")), true);
  assert.match(result.plugins[0].retained.join(" "), /no-complete-source-map/);
});

test("escaping map references never read outside the plugin and remain untouched", async (t) => {
  const f = fixture(t, { css: false });
  const code = fs.readFileSync(path.join(f.plugin, "dist/backend.js"), "utf8").replace("sourceMappingURL=backend.js.map", "sourceMappingURL=../../outside.map");
  f.write("dist/backend.js", code);
  await compactPluginAssets(f.options);
  assert.equal(fs.readFileSync(path.join(f.plugin, "dist/backend.js"), "utf8"), code);
});

test("overlapping roots and linked symbol destinations fail before changing runtime files", async (t) => {
  const f = fixture(t), before = measureRuntimeAssets(f.options);
  await assert.rejects(compactPluginAssets({ ...f.options, symbolsDir: path.join(f.pluginsDir, "symbols") }), { code: "RUNTIME_ASSETS_ROOTS_OVERLAP" });
  fs.mkdirSync(f.symbolsDir);
  fs.symlinkSync(f.plugin, path.join(f.symbolsDir, "fixture-plugin"));
  await assert.rejects(compactPluginAssets(f.options), { code: "RUNTIME_ASSETS_SYMBOL_LINK" });
  assert.equal(measureRuntimeAssets(f.options).runtimeSha256, before.runtimeSha256);
});

test("a failed final index write rolls back code, maps, locales and newly written symbols", async (t) => {
  const f = fixture(t), before = measureRuntimeAssets(f.options), rename = fs.renameSync;
  fs.renameSync = (source, target) => {
    if (path.basename(target) === "runtime-assets.json") throw new Error("fixture index failure");
    return rename(source, target);
  };
  try { await assert.rejects(compactPluginAssets(f.options), /fixture index failure/); }
  finally { fs.renameSync = rename; }
  assert.deepEqual(measureRuntimeAssets(f.options), before);
});

test("missing or changed gzip symbols require an original rebuild without modifying runtime", async (t) => {
  const f = fixture(t), report = await compactPluginAssets(f.options), before = measureRuntimeAssets(f.options);
  const symbol = path.join(f.symbolsDir, report.symbols[0][0]), original = fs.readFileSync(symbol);
  for (const action of [() => fs.unlinkSync(symbol), () => fs.writeFileSync(symbol, "corrupt gzip")]) {
    fs.writeFileSync(symbol, original); action();
    await assert.rejects(compactPluginAssets(f.options), { code: "RUNTIME_ASSETS_SYMBOLS_REBUILD_REQUIRED" });
    assert.equal(measureRuntimeAssets(f.options).runtimeSha256, before.runtimeSha256);
    await assert.rejects(compactPluginAssets({ ...f.options, debug: true }), { code: "RUNTIME_ASSETS_DEBUG_REBUILD_REQUIRED" });
  }
});

test("corrupt index shapes fail closed on compacted inputs instead of reusing or throwing a parser type error", async (t) => {
  const f = fixture(t); await compactPluginAssets(f.options);
  const index = path.join(f.symbolsDir, "runtime-assets.json"), original = JSON.parse(fs.readFileSync(index, "utf8"));
  const before = measureRuntimeAssets(f.options).runtimeSha256;
  for (const changes of [{ symbols: [1] }, { symbols: [], mappings: [] }, { changedFiles: undefined }, { plugins: [null] }]) {
    fs.writeFileSync(index, JSON.stringify({ ...original, ...changes }));
    await assert.rejects(compactPluginAssets(f.options), { code: "RUNTIME_ASSETS_INDEX_REBUILD_REQUIRED" });
    assert.equal(measureRuntimeAssets(f.options).runtimeSha256, before);
  }
});

test("rebuilding replaces only hash-verified symbols owned by the previous index", async (t) => {
  const f = fixture(t), original = path.join(path.dirname(f.pluginsDir), "original");
  fs.cpSync(f.plugin, original, { recursive: true });
  await compactPluginAssets(f.options);
  const obsolete = path.join(f.symbolsDir, "fixture-plugin/dist/frontend.css.map.gz");
  assert.equal(fs.existsSync(obsolete), true);
  const unrelated = path.join(f.symbolsDir, "unrelated-debug.map");
  fs.writeFileSync(unrelated, "keep unrelated debug file");
  fs.rmSync(f.plugin, { recursive: true }); fs.cpSync(original, f.plugin, { recursive: true });
  fs.unlinkSync(path.join(f.plugin, "dist/frontend.css"));
  fs.unlinkSync(path.join(f.plugin, "dist/frontend.css.map"));
  await compactPluginAssets(f.options);
  assert.equal(fs.existsSync(obsolete), false);
  assert.equal(fs.readFileSync(unrelated, "utf8"), "keep unrelated debug file");
});

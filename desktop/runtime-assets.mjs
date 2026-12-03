import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const VERSION = 2;
const INDEX = "runtime-assets.json";
const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");
const inside = (root, target) => target === root || target.startsWith(root + path.sep);

function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function directory(value, optional = false) {
  const absolute = path.resolve(value);
  if (!fs.existsSync(absolute)) {
    if (!optional) throw failure("RUNTIME_ASSETS_DIRECTORY_MISSING");
    let parent = path.dirname(absolute);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    return path.join(fs.realpathSync(parent), path.relative(parent, absolute));
  }
  const stat = fs.lstatSync(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw failure("RUNTIME_ASSETS_DIRECTORY_INVALID");
  return fs.realpathSync(absolute);
}

function tree(root) {
  const files = new Map();
  if (!fs.existsSync(root)) return files;
  function visit(dir) {
    for (const name of fs.readdirSync(dir).sort()) {
      const absolute = path.join(dir, name), stat = fs.lstatSync(absolute);
      const relative = path.relative(root, absolute).split(path.sep).join("/");
      if (stat.isSymbolicLink()) {
        files.set(relative, { size: stat.size, sha256: hash(fs.readlinkSync(absolute)), link: true });
      } else if (stat.isDirectory()) visit(absolute);
      else if (stat.isFile()) files.set(relative, { size: stat.size, sha256: hash(fs.readFileSync(absolute)), mode: stat.mode & 0o777 });
      else throw failure("RUNTIME_ASSETS_SPECIAL_FILE");
    }
  }
  visit(root);
  return files;
}

function digest(files) {
  const checksum = crypto.createHash("sha256");
  for (const [name, info] of [...files].sort(([a], [b]) => a.localeCompare(b))) {
    checksum.update(JSON.stringify([name, info.size, info.sha256, Boolean(info.link)])).update("\n");
  }
  return checksum.digest("hex");
}

const bytes = (files) => [...files.values()].reduce((total, info) => total + info.size, 0);

function validIndex(value, versions = [VERSION]) {
  const sha = (item) => typeof item === "string" && /^[a-f0-9]{64}$/.test(item);
  const count = (item) => Number.isSafeInteger(item) && item >= 0;
  const symbol = (item) => typeof item === "string" && /^[a-z0-9][a-z0-9-]{0,63}\/dist\/.+\.map(?:\.gz)?$/.test(item) &&
    !item.split("/").some((part) => part === ".." || part === "." || part === "") && !item.includes("\\");
  if (!value || !versions.includes(value.version) || value.profile !== "compact" || !sha(value.sourceSha256) || !sha(value.runtimeSha256) ||
      !count(value.beforeBytes) || !count(value.afterBytes) || !count(value.changedFiles) || value.changedFiles === 0 || !Array.isArray(value.plugins) ||
      !value.plugins.every((item) => item && typeof item.id === "string" && ID.test(item.id) && count(item.beforeBytes) && count(item.afterBytes) &&
        count(item.transformedFiles) && count(item.duplicateLocaleBytes) && Array.isArray(item.retained) && item.retained.every((reason) => typeof reason === "string")) ||
      !Array.isArray(value.symbols) || !value.symbols.every((item) => Array.isArray(item) && item.length === 2 && symbol(item[0]) && sha(item[1])) ||
      new Set(value.symbols.map(([name]) => name)).size !== value.symbols.length || !Array.isArray(value.mappings)) return false;
  const symbols = new Map(value.symbols);
  return value.mappings.length === value.plugins.reduce((sum, plugin) => sum + plugin.transformedFiles, 0) && value.mappings.length === symbols.size && value.mappings.every((item) => item && symbol(item.symbol) &&
    sha(item.originalSha256) && sha(item.runtimeSha256) && sha(item.originalMapSha256) && symbols.get(item.symbol) === item.symbolSha256 &&
    (value.version === 1 || item.symbolEncoding === "gzip" && sha(item.sourceMapSha256))) &&
    value.changedFiles >= value.mappings.length * 2;
}

export function measureRuntimeAssets({ pluginsDir, symbolsDir }) {
  const runtime = tree(directory(pluginsDir));
  const symbols = symbolsDir ? tree(directory(symbolsDir, true)) : new Map();
  return { runtimeBytes: bytes(runtime), symbolsBytes: bytes(symbols), totalBytesWithSymbols: bytes(runtime) + bytes(symbols),
    runtimeFiles: runtime.size, symbolFiles: symbols.size, runtimeSha256: digest(runtime), symbolsSha256: digest(symbols) };
}

function integrityContract(manifest, files) {
  if (["signature", "signatures", "signed", "integrity", "checksums", "hashes"].some((key) => key in manifest)) return true;
  return [...files.keys()].some((name) => /(?:^|\/)(?:[^/]+\.(?:sig|tmxplug|sha256)|(?:integrity|checksums|provenance)(?:[.-][^/]*)?|SHA256SUMS)$/i.test(name));
}

function sourceMap(source, relative, root, files) {
  const css = relative.endsWith(".css");
  const footer = css ? /(?:\r?\n)?\/\*[#@]\s*sourceMappingURL=([^*]+)\*\/\s*$/ : /(?:\r?\n)\/\/[#@]\s*sourceMappingURL=([^\r\n]+)\s*$/;
  const match = source.match(footer);
  if (!match) return null;
  const reference = match[1].trim();
  if (reference !== path.posix.basename(relative) + ".map" && reference !== "./" + path.posix.basename(relative) + ".map") return null;
  const name = relative + ".map";
  if (!files.has(name) || files.get(name).link) return null;
  try {
    const original = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
    if (original.version !== 3 || original.sections || original.sourceRoot || typeof original.mappings !== "string" ||
        !Array.isArray(original.sources) || !original.sources.every((item) => typeof item === "string") ||
        !Array.isArray(original.sourcesContent) || original.sourcesContent.length !== original.sources.length ||
        !original.sourcesContent.every((item) => typeof item === "string")) return null;
    const inline = "data:application/json;base64," + Buffer.from(JSON.stringify(original)).toString("base64");
    return { original, name, source: source.slice(0, match.index) + (css ? `\n/*# sourceMappingURL=${inline} */` : `\n//# sourceMappingURL=${inline}`) };
  } catch { return null; }
}

function sourceContentsPreserved(original, transformed) {
  if (transformed.version !== 3 || !Array.isArray(transformed.sources) || !Array.isArray(transformed.sourcesContent)) return false;
  const contents = new Set(transformed.sourcesContent.flatMap((item, index) => typeof item === "string" && typeof transformed.sources[index] === "string"
    ? [JSON.stringify([path.posix.normalize(transformed.sources[index]), hash(item)])] : []));
  return original.sourcesContent.every((item, index) => contents.has(JSON.stringify([path.posix.normalize(original.sources[index]), hash(item)])));
}

function duplicateLocales(manifest, files, code) {
  if (manifest.locales !== "locales") return [];
  // A plugin may use the extra directory itself even though core serves the
  // manifest's directory. Preserve such plugins instead of guessing.
  const reference = /["'`](?:\.{1,2}\/|\/)?(?:dist\/)?locales(?:\/[^"'`\r\n]*)?["'`]/;
  if (code.some((source) => reference.test(source))) return [];
  const declared = JSON.stringify(manifest);
  if (/dist\/(?:locales)(?:\/|["'])/.test(declared)) return [];
  const original = [...files].filter(([name]) => name.startsWith("locales/"));
  const duplicate = [...files].filter(([name]) => name.startsWith("dist/locales/"));
  if (!original.length || original.length !== duplicate.length) return [];
  const equal = duplicate.every(([name, info]) => {
    const owner = files.get(name.slice("dist/".length));
    return owner && !owner.link && !info.link && owner.size === info.size && owner.sha256 === info.sha256;
  });
  return equal ? duplicate.map(([name]) => name) : [];
}

function atomicWrite(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = path.join(path.dirname(file), `.runtime-assets-${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, content, { flag: "wx", mode });
    fs.renameSync(temporary, file);
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
}

function commit(changes) {
  const done = [];
  try {
    for (const change of changes) {
      const exists = fs.existsSync(change.file);
      if (exists && fs.lstatSync(change.file).isSymbolicLink()) throw failure("RUNTIME_ASSETS_LINK_CHANGED");
      const previous = exists ? fs.readFileSync(change.file) : null;
      if (change.expected !== undefined && (previous === null || hash(previous) !== change.expected)) throw failure("RUNTIME_ASSETS_INPUT_CHANGED");
      const mode = exists ? fs.statSync(change.file).mode & 0o777 : 0o600;
      done.push({ file: change.file, previous, mode });
      if (change.content === null) fs.unlinkSync(change.file);
      else atomicWrite(change.file, change.content, mode);
    }
  } catch (error) {
    for (const previous of done.reverse()) {
      if (previous.previous === null) fs.rmSync(previous.file, { force: true });
      else atomicWrite(previous.file, previous.previous, previous.mode);
    }
    throw error;
  }
}

/** Compact a freshly staged, checksum-verified plugin tree, never its .tmxplug. */
export async function compactPluginAssets({ pluginsDir, symbolsDir, debug = false }) {
  if (typeof pluginsDir !== "string" || !pluginsDir || typeof symbolsDir !== "string" || !symbolsDir || typeof debug !== "boolean") throw failure("RUNTIME_ASSETS_OPTIONS_INVALID");
  const runtimeRoot = directory(pluginsDir), symbolRoot = directory(symbolsDir, true);
  if (inside(runtimeRoot, symbolRoot) || inside(symbolRoot, runtimeRoot)) throw failure("RUNTIME_ASSETS_ROOTS_OVERLAP");
  const before = tree(runtimeRoot), symbolFiles = tree(symbolRoot);
  if ([...symbolFiles.values()].some((info) => info.link)) throw failure("RUNTIME_ASSETS_SYMBOL_LINK");
  const sourceSha256 = digest(before), beforeBytes = bytes(before);
  let previous;
  if (symbolFiles.has(INDEX)) {
    try { previous = JSON.parse(fs.readFileSync(path.join(symbolRoot, INDEX), "utf8")); } catch { /* never trust an incomplete index */ }
  }
  const previousValid = validIndex(previous);
  const sameRuntime = previousValid && previous.runtimeSha256 === sourceSha256;
  const reused = sameRuntime && previous.symbols.every(([name, sha256]) => symbolFiles.get(name)?.sha256 === sha256);
  if (debug) {
    if (symbolFiles.has(INDEX)) throw failure("RUNTIME_ASSETS_DEBUG_REBUILD_REQUIRED");
    return { profile: "debug", beforeBytes, afterBytes: beforeBytes, sourceSha256, ...measureRuntimeAssets({ pluginsDir: runtimeRoot, symbolsDir: symbolRoot }), plugins: [] };
  }
  if (reused) return { ...previous, beforeBytes, afterBytes: beforeBytes, originalBytes: previous.beforeBytes, reused: true,
    ...measureRuntimeAssets({ pluginsDir: runtimeRoot, symbolsDir: symbolRoot }) };
  if (sameRuntime || validIndex(previous, [1]) && previous.runtimeSha256 === sourceSha256) throw failure("RUNTIME_ASSETS_SYMBOLS_REBUILD_REQUIRED");

  const after = new Map(before), changes = [], symbolChanges = [], reports = [], mappings = [];
  let transform;
  for (const entry of fs.readdirSync(runtimeRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const pluginRoot = path.join(runtimeRoot, entry.name), files = tree(pluginRoot);
    const report = { id: entry.name, beforeBytes: bytes(files), afterBytes: bytes(files), transformedFiles: 0, duplicateLocaleBytes: 0, retained: [] };
    reports.push(report);
    if ([...files.values()].some((info) => info.link)) { report.retained.push("symbolic-link"); continue; }
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, "manifest.json"), "utf8")); } catch { report.retained.push("manifest-unavailable"); continue; }
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest) || !ID.test(entry.name) || manifest.id !== entry.name || integrityContract(manifest, files)) {
      report.retained.push("unknown-link-or-integrity-contract"); continue;
    }
    const code = [...files.keys()].filter((name) => /\.(?:[cm]?js|tsx?|html)$/.test(name)).map((name) => fs.readFileSync(path.join(pluginRoot, name), "utf8"));
    for (const [relative, original] of files) {
      if (!relative.startsWith("dist/") || !/\.(?:js|css)$/.test(relative)) continue;
      const source = fs.readFileSync(path.join(pluginRoot, relative), "utf8");
      const map = sourceMap(source, relative, pluginRoot, files);
      if (!map) { report.retained.push(relative + ":no-complete-source-map"); continue; }
      transform ??= (await import(path.join(ROOT, ".runtime/termix/node_modules/esbuild/lib/main.js"))).transform;
      let result, composed;
      try {
        result = await transform(map.source, { loader: relative.endsWith(".css") ? "css" : "js", sourcefile: path.posix.basename(relative),
          minify: true, keepNames: true, treeShaking: false, ignoreAnnotations: true, target: "es2022", sourcemap: "external", legalComments: "inline" });
        composed = JSON.parse(result.map);
      } catch { report.retained.push(relative + ":transform-unsupported"); continue; }
      if (!sourceContentsPreserved(map.original, composed)) { report.retained.push(relative + ":source-content-not-preserved"); continue; }
      const output = Buffer.from(result.code), mapBytes = Buffer.from(result.map), symbol = gzipSync(mapBytes, { level: 9 }), target = entry.name + "/" + relative;
      const symbolName = target + ".map.gz";
      mappings.push({ file: target, originalSha256: original.sha256, runtimeSha256: hash(output),
        originalMapSha256: files.get(map.name).sha256, symbol: symbolName, symbolEncoding: "gzip", symbolSha256: hash(symbol),
        sourceMapSha256: hash(mapBytes), sourceMapBytes: mapBytes.length });
      changes.push({ file: path.join(pluginRoot, relative), content: output, expected: original.sha256 },
        { file: path.join(pluginRoot, map.name), content: null, expected: files.get(map.name).sha256 });
      symbolChanges.push({ file: path.join(symbolRoot, symbolName), content: symbol });
      after.set(target, { ...original, size: output.length, sha256: hash(output) });
      after.delete(entry.name + "/" + map.name);
      report.afterBytes += output.length - original.size - files.get(map.name).size;
      report.transformedFiles++;
    }
    for (const relative of duplicateLocales(manifest, files, code)) {
      const original = files.get(relative);
      changes.push({ file: path.join(pluginRoot, relative), content: null, expected: original.sha256 });
      after.delete(entry.name + "/" + relative);
      report.duplicateLocaleBytes += original.size;
      report.afterBytes -= original.size;
    }
  }
  const record = { version: VERSION, profile: "compact", beforeBytes, afterBytes: bytes(after), sourceSha256, runtimeSha256: digest(after),
    changedFiles: changes.length, plugins: reports, mappings, symbols: symbolChanges.map((change) => [path.relative(symbolRoot, change.file).split(path.sep).join("/"), hash(change.content)]) };
  if (!changes.length && symbolFiles.has(INDEX) && !previousValid) throw failure("RUNTIME_ASSETS_INDEX_REBUILD_REQUIRED");
  const obsolete = validIndex(previous, [1, VERSION]) ? previous.symbols.filter(([name, sha256]) =>
    !record.symbols.some(([current]) => current === name) && symbolFiles.get(name)?.sha256 === sha256).map(([name, sha256]) =>
      ({ file: path.join(symbolRoot, name), content: null, expected: sha256 })) : [];
  if (changes.length) commit([...symbolChanges, ...obsolete, ...changes, { file: path.join(symbolRoot, INDEX), content: Buffer.from(JSON.stringify(record, null, 2) + "\n") }]);
  return { ...record, reused: false, ...measureRuntimeAssets({ pluginsDir: runtimeRoot, symbolsDir: symbolRoot }) };
}

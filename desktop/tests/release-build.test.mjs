import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { patchReleaseMain } from "../release-electron.cjs";
import {
  stageRelease,
  copyReleaseBroker,
  packageStage,
  signPluginRuntime,
  signReleaseNativeFiles,
  verifyReleaseNativeFiles,
  prepareReleaseNativeFiles,
  releaseMinimumMacOS,
  releaseHooks,
  runReleaseBuilder,
} from "../release-build.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");

function nativeFixture(t) {
  const stage = fs.mkdtempSync("/private/tmp/lm-release-native-signing-");
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  const directory = path.join(stage, "node_modules/fixture-native");
  fs.mkdirSync(directory, { recursive: true });
  const native = path.join(directory, "native.node");
  fs.writeFileSync(native, Buffer.from("cffaedfe01020304", "hex"));
  const script = path.join(directory, "index.js");
  fs.writeFileSync(script, "module.exports = 7;\n");
  const resources = path.join(stage, "output/Resources");
  fs.mkdirSync(resources, { recursive: true });
  const destination = path.join(resources, "app");
  const relative = "node_modules/fixture-native/native.node";
  const calls = [];
  const run = (program, args) => {
    if (program === "/usr/bin/lipo") return "arm64\n";
    assert.equal(program, "/usr/bin/codesign");
    calls.push(args);
    if (args[0] === "--force")
      fs.appendFileSync(args.at(-1), "fixture-signature-that-changes-size");
    return "";
  };
  const fileSets = [
    {
      src: directory,
      destination: path.join(destination, "node_modules/fixture-native"),
      files: [native, script],
    },
  ];
  return {
    stage,
    directory,
    native,
    script,
    resources,
    destination,
    relative,
    run,
    calls,
    fileSets,
  };
}

test("production native signing precedes official ASAR sizes and integrity while unused dev files remain untouched", async (t) => {
  const f = nativeFixture(t);
  const unused = path.join(f.stage, "node_modules/unused-dev/native.node");
  fs.mkdirSync(path.dirname(unused), { recursive: true });
  fs.copyFileSync(f.native, unused);
  const before = fs.statSync(f.native).size;
  const signed = signReleaseNativeFiles(
    f.stage,
    f.destination,
    f.fileSets,
    f.run,
  );
  assert.deepEqual(Object.keys(signed), [f.relative]);
  assert.ok(fs.statSync(f.native).size > before);
  assert.equal(fs.statSync(unused).size, before);
  const { createPackageFromFiles, statFile } = await import(
    path.join(root, ".runtime/termix/node_modules/@electron/asar/lib/asar.js")
  );
  const archive = path.join(f.resources, "app.asar");
  await createPackageFromFiles(
    f.stage,
    archive,
    [f.native, f.script],
    undefined,
    { unpack: "**/*.node" },
  );
  const entry = statFile(archive, f.relative);
  const unpacked = path.join(f.resources, "app.asar.unpacked", f.relative);
  assert.equal(entry.unpacked, true);
  assert.equal(entry.size, fs.statSync(f.native).size);
  assert.equal(entry.integrity.hash, signed[f.relative]);
  assert.deepEqual(entry.integrity.blocks, [signed[f.relative]]);
  assert.equal(sha(fs.readFileSync(unpacked)), signed[f.relative]);
  const verified = verifyReleaseNativeFiles(f.resources, signed, f.run);
  assert.deepEqual([...verified], [unpacked]);
  assert.equal(f.calls.filter((args) => args[0] === "--force").length, 1);
  verifyReleaseNativeFiles(f.resources, signed, f.run);
  assert.equal(sha(fs.readFileSync(unpacked)), signed[f.relative]);
});

test("unpacked native files require a matching signed production source and unchanged bytes", (t) => {
  const f = nativeFixture(t);
  const signed = signReleaseNativeFiles(
    f.stage,
    f.destination,
    f.fileSets,
    f.run,
  );
  const unpacked = path.join(f.resources, "app.asar.unpacked", f.relative);
  fs.mkdirSync(path.dirname(unpacked), { recursive: true });
  fs.copyFileSync(f.native, unpacked);
  assert.throws(
    () => verifyReleaseNativeFiles(f.resources, {}, f.run),
    /NATIVE_CHANGED_AFTER_PACK/,
  );
  fs.appendFileSync(unpacked, "changed");
  assert.throws(
    () => verifyReleaseNativeFiles(f.resources, signed, f.run),
    /NATIVE_CHANGED_AFTER_PACK/,
  );
});

test("native pre-signing refuses a non-stage source or an unsupported unpacked bundle", (t) => {
  const f = nativeFixture(t);
  const outside = fs.mkdtempSync("/private/tmp/lm-release-native-outside-");
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const native = path.join(outside, "native.node");
  fs.copyFileSync(f.native, native);
  assert.throws(
    () =>
      signReleaseNativeFiles(
        f.stage,
        f.destination,
        [
          {
            src: outside,
            destination: path.join(
              f.destination,
              "node_modules/fixture-native",
            ),
            files: [native],
          },
        ],
        f.run,
      ),
    /NATIVE_SOURCE_INVALID/,
  );
  fs.mkdirSync(
    path.join(
      f.resources,
      "app.asar.unpacked/node_modules/fixture-native/Native.framework",
    ),
    { recursive: true },
  );
  assert.throws(
    () => verifyReleaseNativeFiles(f.resources, {}, f.run),
    /NATIVE_BUNDLE_UNSUPPORTED/,
  );
  assert.equal(f.calls.length, 0);
});

test("the official production collector and builder file filters select native pre-signing inputs", async (t) => {
  const f = nativeFixture(t);
  const pkg = {
    name: "fixture-release",
    version: "1.0.0",
    dependencies: { "fixture-native": "1.0.0" },
    devDependencies: { "unused-dev": "1.0.0" },
  };
  fs.writeFileSync(path.join(f.stage, "package.json"), JSON.stringify(pkg));
  fs.writeFileSync(
    path.join(f.stage, "package-lock.json"),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
    }),
  );
  fs.writeFileSync(
    path.join(f.directory, "package.json"),
    JSON.stringify({
      name: "fixture-native",
      version: "1.0.0",
      dependencies: { "nested-native": "1.0.0" },
    }),
  );
  const nested = path.join(f.directory, "node_modules/nested-native");
  const dev = path.join(f.stage, "node_modules/unused-dev");
  const foreign = path.join(f.directory, "prebuilds/darwin-x64");
  for (const [dir, name] of [
    [nested, "nested-native"],
    [dev, "unused-dev"],
  ]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name, version: "1.0.0" }),
    );
    fs.copyFileSync(f.native, path.join(dir, "native.node"));
  }
  fs.mkdirSync(foreign, { recursive: true });
  fs.copyFileSync(f.native, path.join(foreign, "native.node"));
  const before = fs.statSync(f.native).size;
  const require = createRequire(
    path.join(root, ".runtime/termix/package.json"),
  );
  const { PM } = require("app-builder-lib/out/node-module-collector/index.js");
  const config = { files: ["!node_modules/**/prebuilds/darwin-x64/**/*"] };
  const info = {
    projectDir: f.stage,
    appDir: f.stage,
    nodePackageName: pkg.name,
    config,
    originalMetadata: pkg,
    appInfo: { type: "commonjs" },
    debugLogger: { isEnabled: false },
    getWorkspaceRoot: async () => f.stage,
    getPackageManager: async () => PM.NPM,
    tempDirManager: {
      getTempFile: async () => path.join(f.stage, "dependency-tree.json"),
    },
  };
  const packager = {
    info,
    config,
    platformSpecificBuildOptions: {},
    createGetFileMatchersOptions: () => ({ macroExpander: (value) => value }),
  };
  const signed = await runReleaseBuilder(f.stage, () =>
    prepareReleaseNativeFiles(
      {
        packager,
        appOutDir: path.join(f.stage, "output"),
        outDir: path.join(f.stage, "output"),
        arch: 3,
      },
      f.stage,
      require,
      f.run,
    ),
  );
  assert.deepEqual(
    Object.keys(signed).sort(),
    [f.relative, "node_modules/nested-native/native.node"].sort(),
  );
  assert.equal(fs.statSync(path.join(dev, "native.node")).size, before);
  assert.equal(fs.statSync(path.join(foreign, "native.node")).size, before);
  const {
    getNodeModuleFileMatcher,
  } = require("app-builder-lib/out/fileMatcher.js");
  const {
    computeNodeModuleFileSets,
  } = require("app-builder-lib/out/util/appFileCopier.js");
  const matcher = getNodeModuleFileMatcher(
    f.stage,
    f.destination,
    (value) => value,
    {},
    info,
  );
  const refreshed = await runReleaseBuilder(f.stage, () =>
    computeNodeModuleFileSets(packager, matcher),
  );
  const selected = refreshed.find((set) => set.files.includes(f.native));
  assert.ok(selected.metadata.get(f.native).size > before);
  assert.equal(
    selected.metadata.get(f.native).size,
    fs.statSync(f.native).size,
  );
});

test("broker staging preserves a versioned Python framework and its relative aliases", (t) => {
  const folder = fs.mkdtempSync("/private/tmp/lm-release-broker-links-");
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const broker = path.join(folder, "source");
  const framework = path.join(broker, "_internal/Python.framework");
  fs.mkdirSync(path.join(framework, "Versions/3.13/Resources"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(framework, "Versions/3.13/Python"),
    "fixture-python-binary",
  );
  fs.writeFileSync(
    path.join(framework, "Versions/3.13/Resources/Info.plist"),
    "fixture-info",
  );
  fs.symlinkSync("3.13", path.join(framework, "Versions/Current"));
  fs.symlinkSync("Versions/Current/Python", path.join(framework, "Python"));
  fs.symlinkSync(
    "Versions/Current/Resources",
    path.join(framework, "Resources"),
  );
  fs.symlinkSync(
    "Python.framework/Versions/Current/Python",
    path.join(broker, "_internal/Python"),
  );
  const target = path.join(folder, "stage");
  copyReleaseBroker(broker, target);
  for (const relative of [
    "_internal/Python",
    "_internal/Python.framework/Python",
    "_internal/Python.framework/Resources",
    "_internal/Python.framework/Versions/Current",
  ]) {
    assert.equal(
      fs.lstatSync(path.join(target, relative)).isSymbolicLink(),
      true,
    );
    assert.equal(
      fs.readlinkSync(path.join(target, relative)),
      fs.readlinkSync(path.join(broker, relative)),
    );
    assert.ok(
      fs
        .realpathSync(path.join(target, relative))
        .startsWith(target + path.sep),
    );
  }
  assert.equal(
    fs.readFileSync(path.join(target, "_internal/Python"), "utf8"),
    "fixture-python-binary",
  );
  assert.equal(
    fs.readFileSync(
      path.join(target, "_internal/Python.framework/Resources/Info.plist"),
      "utf8",
    ),
    "fixture-info",
  );
});

test("broker staging refuses absolute, escaping and dangling links before copying", (t) => {
  const folder = fs.mkdtempSync(
    "/private/tmp/lm-release-broker-invalid-links-",
  );
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(folder, "outside"), "fixture-outside");
  for (const [kind, link] of [
    ["absolute", path.join(folder, "outside")],
    ["escape", "../outside"],
    ["dangling", "missing"],
  ]) {
    const source = path.join(folder, kind);
    const target = path.join(folder, kind + "-target");
    fs.mkdirSync(source);
    fs.symlinkSync(link, path.join(source, "link"));
    assert.throws(
      () => copyReleaseBroker(source, target),
      /BROKER_LINK_INVALID/,
    );
    assert.equal(fs.existsSync(target), false);
  }
});

test("mac release disables unused MSI/notarization hooks and binds real hooks and entitlements to staging", () => {
  const stage = "/private/tmp/fixture-release-stage";
  const config = JSON.parse(
    fs.readFileSync(
      path.join(root, ".runtime/termix/electron-builder.json"),
      "utf8",
    ),
  );
  const original = structuredClone(config);
  const afterPack = () => {};
  const result = releaseHooks(stage, config, afterPack);
  assert.equal(result.msiProjectCreated, null);
  assert.equal(result.afterSign, null);
  assert.equal(result.afterPack, afterPack);
  assert.equal(
    result.mac.entitlements,
    path.join(stage, "packaging/build/entitlements.mac.plist"),
  );
  assert.equal(
    result.mac.entitlementsInherit,
    path.join(stage, "packaging/build/entitlements.mac.inherit.plist"),
  );
  assert.deepEqual(config, original);
});

test("additional relative builder hooks resolve from stage instead of the caller's working directory", () => {
  const stage = "/private/tmp/fixture-release-stage";
  const result = releaseHooks(
    stage,
    {
      beforePack: "scripts/before.cjs",
      artifactBuildCompleted: "scripts/done.cjs",
      mac: {
        entitlements: "entitlements.plist",
        entitlementsInherit: "inherit.plist",
      },
    },
    () => {},
  );
  assert.equal(result.beforePack, path.join(stage, "scripts/before.cjs"));
  assert.equal(
    result.artifactBuildCompleted,
    path.join(stage, "scripts/done.cjs"),
  );
});

test("release builder collects actual production dependencies from stage when called from another project", async (t) => {
  const stage = fs.mkdtempSync("/private/tmp/lm-release-collector-test-");
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  const pkg = {
    name: "fixture-release",
    version: "1.0.0",
    dependencies: { "fixture-native": "1.0.0" },
  };
  fs.writeFileSync(path.join(stage, "package.json"), JSON.stringify(pkg));
  fs.writeFileSync(
    path.join(stage, "package-lock.json"),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
    }),
  );
  const dependency = path.join(stage, "node_modules/fixture-native");
  fs.mkdirSync(dependency, { recursive: true });
  fs.writeFileSync(
    path.join(dependency, "package.json"),
    JSON.stringify({ name: "fixture-native", version: "1.0.0" }),
  );
  fs.writeFileSync(
    path.join(dependency, "native.node"),
    "staged-native-fixture",
  );
  const require = createRequire(
    path.join(root, ".runtime/termix/package.json"),
  );
  const {
    determinePackageManagerEnv,
    getCollectorByPackageManager,
  } = require("app-builder-lib/out/node-module-collector/index.js");
  const previous = process.cwd();
  const options = { projectDir: stage };
  await runReleaseBuilder(
    stage,
    async (actual) => {
      assert.equal(actual, options);
      assert.equal(process.cwd(), stage);
      const manager = await determinePackageManagerEnv({
        projectDir: actual.projectDir,
        appDir: actual.projectDir,
      }).value;
      assert.equal(await manager.workspaceRoot, stage);
      const collector = getCollectorByPackageManager(manager.pm, stage, {
        getTempFile: async () => path.join(stage, "dependency-tree.json"),
      });
      const { nodeModules } = await collector.getNodeModules({
        packageName: pkg.name,
      });
      assert.deepEqual(nodeModules, [
        { name: "fixture-native", version: "1.0.0", dir: dependency },
      ]);
      assert.equal(
        fs.readFileSync(path.join(nodeModules[0].dir, "native.node"), "utf8"),
        "staged-native-fixture",
      );
    },
    options,
  );
  assert.equal(process.cwd(), previous);
});

test("release builder restores the caller directory after an asynchronous failure", async (t) => {
  const stage = fs.mkdtempSync("/private/tmp/lm-release-builder-test-");
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  const previous = process.cwd();
  await assert.rejects(
    runReleaseBuilder(stage, async () => {
      await Promise.resolve();
      assert.equal(process.cwd(), stage);
      throw new Error("FIXTURE_BUILD_FAILED");
    }),
    /FIXTURE_BUILD_FAILED/,
  );
  assert.equal(process.cwd(), previous);
});

test("release minimum OS follows the one pinned runtime constraint without a fallback", () => {
  const lock = JSON.parse(
    fs.readFileSync(path.join(root, "desktop/upstream.json"), "utf8"),
  );
  assert.equal(releaseMinimumMacOS(lock), lock.minimum_macos);
  for (const value of [undefined, null, "", "private", true, 13.5])
    assert.throws(
      () => releaseMinimumMacOS({ minimum_macos: value }),
      /MINIMUM_OS_INVALID/,
    );
});

test("release staging refuses unsupported architecture, existing content and link destinations before copying", (t) => {
  const folder = fs.mkdtempSync("/private/tmp/lm-release-stage-test-");
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  for (const arch of ["x64", "universal", "x86_64", undefined])
    assert.throws(() => stageRelease({ arch }), /ARCH_INVALID/);
  assert.throws(
    () => stageRelease({ arch: "arm64", stage: root }),
    /STAGE_NOT_EMPTY/,
  );
  fs.mkdirSync(path.join(folder, "occupied"));
  fs.writeFileSync(path.join(folder, "occupied/sentinel"), "original");
  assert.throws(
    () => stageRelease({ arch: "arm64", stage: path.join(folder, "occupied") }),
    /STAGE_NOT_EMPTY/,
  );
  fs.mkdirSync(path.join(folder, "target"));
  fs.symlinkSync(path.join(folder, "target"), path.join(folder, "link"));
  assert.throws(
    () => stageRelease({ arch: "arm64", stage: path.join(folder, "link") }),
    /STAGE_NOT_EMPTY/,
  );
  assert.equal(
    fs.readFileSync(path.join(folder, "occupied/sentinel"), "utf8"),
    "original",
  );
  assert.equal(fs.readdirSync(path.join(folder, "target")).length, 0);
});

function runtime(t, arch = "arm64") {
  const folder = fs.mkdtempSync("/private/tmp/lm-release-runtime-test-");
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.mkdirSync(path.join(folder, "electron"));
  const target = path.join(folder, `.plugin-runtime/darwin-${arch}`);
  fs.mkdirSync(target, { recursive: true });
  const files = {};
  for (const name of ["node", "termix-plugin-jail"]) {
    const text = `original ${name}`;
    fs.writeFileSync(path.join(target, name), text);
    files[name] = sha(text);
  }
  fs.writeFileSync(
    path.join(folder, "electron/plugin-node.json"),
    JSON.stringify({ version: "26.13.1" }),
  );
  const lock = path.join(folder, "electron/plugin-runtime.lock.json");
  fs.writeFileSync(
    lock,
    JSON.stringify({
      version: "26.13.1",
      files: { [`darwin-${arch}`]: files },
    }),
  );
  return { folder, target, lock, files };
}

test("signed ARM runtime remains architecture checked and hash-pinned", (t) => {
  const f = runtime(t),
    calls = [];
  const signed = signPluginRuntime(f.folder, "arm64", (program, args) => {
    if (program === "/usr/bin/lipo") {
      assert.equal(args[0], "-archs");
      return "arm64\n";
    }
    assert.equal(program, "/usr/bin/codesign");
    assert.deepEqual(args.slice(0, 4), ["--force", "--sign", "-", args[3]]);
    calls.push(args.at(-1));
    fs.appendFileSync(args.at(-1), " signed");
  });
  assert.equal(calls.length, 2);
  const actual = JSON.parse(fs.readFileSync(f.lock, "utf8"));
  assert.deepEqual(actual.files, { "darwin-arm64": signed });
  for (const [name, digest] of Object.entries(signed)) {
    assert.equal(digest, sha(fs.readFileSync(path.join(f.target, name))));
    assert.notEqual(digest, f.files[name]);
  }
});

test("Intel release requests are rejected before reading a stage or invoking the builder", async (t) => {
  await assert.rejects(packageStage({ arch: "x64" }), /ARCH_INVALID/);
  assert.throws(() => signPluginRuntime(undefined, "x64"), /ARCH_INVALID/);
  const stage = fs.mkdtempSync("/private/tmp/lm-release-intel-rejection-test-");
  t.after(() => fs.rmSync(stage, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(stage, "release-stage.json"),
    JSON.stringify({ arch: "x64" }),
  );
  await assert.rejects(packageStage({ stage }), /ARCH_INVALID/);
  for (const mode of ["stage", "package"]) {
    const result = spawnSync(
      process.execPath,
      [
        path.join(root, "desktop/release-build.mjs"),
        "--mode",
        mode,
        "--arch",
        "x64",
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), "RELEASE_BUILD_FAILED");
  }
});

test("a hash-valid Intel native binary is rejected before either ARM runtime file is signed", (t) => {
  const f = runtime(t);
  let signed = false;
  assert.throws(
    () =>
      signPluginRuntime(f.folder, "arm64", (program, args) => {
        if (program === "/usr/bin/lipo")
          return args[1].endsWith("/node") ? "arm64\n" : "x86_64\n";
        signed = true;
      }),
    /RUNTIME_ARCH_INVALID/,
  );
  assert.equal(signed, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.lock, "utf8")).files, {
    "darwin-arm64": f.files,
  });
});

test("changed runtime bytes or a missing architecture fail before any codesign", (t) => {
  const f = runtime(t);
  fs.appendFileSync(path.join(f.target, "node"), " changed");
  let signed = false;
  assert.throws(
    () =>
      signPluginRuntime(f.folder, "arm64", () => {
        signed = true;
      }),
    /RUNTIME_INVALID/,
  );
  assert.equal(signed, false);
  const missing = runtime(t);
  fs.writeFileSync(
    missing.lock,
    JSON.stringify({ version: "26.13.1", files: {} }),
  );
  assert.throws(
    () =>
      signPluginRuntime(missing.folder, "arm64", () => {
        signed = true;
      }),
    /RUNTIME_MISSING/,
  );
  assert.equal(signed, false);
});

test("release staging composes the same authoritative brand patch with the packaged main contract", () => {
  const source = execFileSync("git", ["show", "HEAD:electron/main.cjs"], {
    cwd: path.join(root, ".runtime/termix"),
    encoding: "utf8",
  });
  const brandScript = `import ast,json,sys\np=json.load(sys.stdin);f=next(n for n in ast.parse(p['prepare']).body if isinstance(n,ast.FunctionDef) and n.name=='patch_app_branding');ns={'json':json};exec(compile(ast.Module(body=[f],type_ignores=[]),'<test-release-brand>','exec'),ns);sys.stdout.write(ns['patch_app_branding'](p['source'],'linux服务器管理','0.4.0'))`;
  const branded = execFileSync(
    path.join(root, ".venv/bin/python"),
    ["-I", "-c", brandScript],
    {
      input: JSON.stringify({
        prepare: fs.readFileSync(path.join(root, "desktop/prepare.py"), "utf8"),
        source,
      }),
      encoding: "utf8",
    },
  );
  const fixed = patchReleaseMain(branded);
  assert.doesNotThrow(() => new vm.Script(fixed));
  assert.match(fixed, /linux服务器管理 v0\.4\.0/);
  assert.match(fixed, /VERSION: releaseMetadata.framework.version/);
  assert.doesNotMatch(
    fixed,
    /\.runtime\/termix|renderer-diagnostics[^\n]*Users/,
  );
});

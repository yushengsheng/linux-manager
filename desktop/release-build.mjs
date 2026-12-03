import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { patchReleaseMain } from "./release-electron.cjs";

const PROJECT = fileURLToPath(new URL("../", import.meta.url));
const sha = (file) =>
  crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const fail = (code) => {
  throw new Error(code);
};
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const write = (file, value) =>
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
const MACHO_MAGIC = new Set([
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
]);

function isMachO(file) {
  const fd = fs.openSync(file, "r"),
    magic = Buffer.alloc(4);
  try {
    fs.readSync(fd, magic, 0, 4, 0);
  } finally {
    fs.closeSync(fd);
  }
  return MACHO_MAGIC.has(magic.toString("hex"));
}

function signNative(file, stage, run) {
  run(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign",
      "-",
      "--options",
      "runtime",
      "--entitlements",
      path.join(stage, "packaging/build/entitlements.mac.plist"),
      file,
    ],
    { stdio: "pipe" },
  );
}

function verifyNative(file, run) {
  const architectures = run("/usr/bin/lipo", ["-archs", file], {
    encoding: "utf8",
    stdio: "pipe",
  })
    .trim()
    .split(/\s+/);
  if (!architectures.includes("arm64")) fail("RELEASE_NATIVE_ARCH_INVALID");
  run("/usr/bin/codesign", ["--verify", "--strict", file], { stdio: "pipe" });
}

// Use electron-builder's selected production file sets, before ASAR records sizes
// and integrity. Signing its unpacked copies afterwards would invalidate both.
export function signReleaseNativeFiles(
  stage,
  destination,
  fileSets,
  run = execFileSync,
) {
  const signed = {};
  stage = fs.realpathSync(stage);
  for (const set of fileSets) {
    for (const file of set.files) {
      if (!fs.statSync(file).isFile() || !isMachO(file)) continue;
      const real = fs.realpathSync(file);
      const relative = path.relative(
        destination,
        path.join(set.destination, path.relative(set.src, file)),
      );
      if (
        !real.startsWith(stage + path.sep) ||
        !relative.startsWith("node_modules" + path.sep) ||
        relative.split(path.sep).includes("..") ||
        relative
          .split(path.sep)
          .some((part) => /\.(app|framework|xpc)$/.test(part))
      )
        fail("RELEASE_NATIVE_SOURCE_INVALID");
      signNative(file, stage, run);
      verifyNative(file, run);
      signed[relative] = sha(file);
    }
  }
  return signed;
}

export function verifyReleaseNativeFiles(
  resources,
  signed,
  run = execFileSync,
) {
  const unpacked = path.join(resources, "app.asar.unpacked"),
    verified = new Set();
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (/\.(app|framework|xpc)$/.test(entry.name))
          fail("RELEASE_UNPACKED_NATIVE_BUNDLE_UNSUPPORTED");
        visit(file);
      } else if (entry.isSymbolicLink()) {
        const real = fs.realpathSync(file);
        if (!real.startsWith(unpacked + path.sep))
          fail("RELEASE_UNPACKED_LINK_INVALID");
        if (fs.statSync(file).isFile() && isMachO(file))
          fail("RELEASE_UNPACKED_NATIVE_LINK_UNSUPPORTED");
      } else if (entry.isFile() && isMachO(file)) {
        const relative = path.relative(unpacked, file);
        if (!Object.hasOwn(signed, relative) || sha(file) !== signed[relative])
          fail("RELEASE_NATIVE_CHANGED_AFTER_PACK");
        verifyNative(file, run);
        verified.add(file);
      }
    }
  }
  visit(unpacked);
  return verified;
}

export async function prepareReleaseNativeFiles(
  context,
  stage,
  require,
  run = execFileSync,
) {
  const {
    getNodeModuleFileMatcher,
  } = require("app-builder-lib/out/fileMatcher.js");
  const {
    computeNodeModuleFileSets,
  } = require("app-builder-lib/out/util/appFileCopier.js");
  const packager = context.packager;
  const destination = path.join(context.appOutDir, "native-signing-input");
  const { macroExpander } = packager.createGetFileMatchersOptions(
    context.outDir,
    context.arch,
    packager.platformSpecificBuildOptions,
  );
  const matcher = getNodeModuleFileMatcher(
    stage,
    destination,
    macroExpander,
    packager.platformSpecificBuildOptions,
    packager.info,
  );
  const fileSets = await computeNodeModuleFileSets(packager, matcher);
  return signReleaseNativeFiles(stage, destination, fileSets, run);
}

export function releaseMinimumMacOS(lock) {
  if (
    typeof lock.minimum_macos !== "string" ||
    !/^\d+\.\d+(?:\.\d+)?$/.test(lock.minimum_macos)
  )
    fail("RELEASE_MINIMUM_OS_INVALID");
  return lock.minimum_macos;
}

export function releaseHooks(stage, config, afterPack) {
  const hooks = {};
  for (const name of [
    "beforeBuild",
    "beforePack",
    "afterExtract",
    "artifactBuildStarted",
    "artifactBuildCompleted",
    "appxManifestCreated",
    "afterAllArtifactBuild",
  ]) {
    if (typeof config[name] === "string")
      hooks[name] = path.resolve(stage, config[name]);
  }
  return {
    ...hooks,
    msiProjectCreated: null,
    afterSign: null,
    afterPack,
    mac: {
      ...config.mac,
      entitlements: path.resolve(stage, config.mac.entitlements),
      entitlementsInherit: path.resolve(stage, config.mac.entitlementsInherit),
    },
  };
}

export async function runReleaseBuilder(stage, build, options) {
  const previous = process.cwd();
  process.chdir(stage);
  try {
    return await build(options);
  } finally {
    process.chdir(previous);
  }
}

function copy(from, to) {
  fs.cpSync(from, to, {
    recursive: true,
    dereference: true,
    filter: (source) =>
      ![".cache", ".git", "__pycache__", ".DS_Store"].includes(
        path.basename(source),
      ),
  });
}

export function copyReleaseBroker(from, to) {
  const root = fs.realpathSync(from);
  function validate(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        let resolved;
        try {
          resolved = fs.realpathSync(file);
        } catch {
          fail("RELEASE_BROKER_LINK_INVALID");
        }
        if (
          path.isAbsolute(fs.readlinkSync(file)) ||
          (resolved !== root && !resolved.startsWith(root + path.sep))
        )
          fail("RELEASE_BROKER_LINK_INVALID");
      } else if (entry.isDirectory()) validate(file);
    }
  }
  validate(root);
  fs.cpSync(root, to, {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
  });
}

export function stageRelease({
  stage,
  arch,
  broker,
  project = PROJECT,
  python = "python3",
}) {
  if (arch !== "arm64") fail("RELEASE_ARCH_INVALID");
  stage = path.resolve(stage);
  const parent = fs.realpathSync(path.dirname(stage));
  if (
    !stage.startsWith("/private/tmp/") ||
    !`${parent}/`.startsWith("/private/tmp/") ||
    (fs.existsSync(stage) &&
      (fs.lstatSync(stage).isSymbolicLink() ||
        !fs.statSync(stage).isDirectory() ||
        fs.readdirSync(stage).length))
  )
    fail("RELEASE_STAGE_NOT_EMPTY");
  const upstream = path.join(project, ".runtime/termix");
  const lock = json(path.join(project, "desktop/upstream.json"));
  const minimumMacOS = releaseMinimumMacOS(lock);
  const pkg = json(path.join(upstream, "package.json"));
  const commit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: upstream,
    encoding: "utf8",
  }).trim();
  if (commit !== lock.commit) fail("RELEASE_UPSTREAM_PIN_MISMATCH");
  const versionSource = fs.readFileSync(
    path.join(project, "linux_manager/__init__.py"),
    "utf8",
  );
  const version = /^VERSION = "([0-9]+\.[0-9]+\.[0-9]+)"$/m.exec(
    versionSource,
  )?.[1];
  const applicationName = /^APP_NAME = "([^"]+)"$/m.exec(versionSource)?.[1];
  if (!version || !applicationName || pkg.version !== lock.version)
    fail("RELEASE_VERSION_INVALID");
  if (!fs.statSync(path.join(broker, "local-broker")).isFile())
    fail("RELEASE_BROKER_MISSING");
  for (const file of [
    "dist/ui/index.html",
    "dist/ui/importmap.sha256",
    "dist/ui/source-diagnostics.js",
    "dist/frame/frame.html",
    "dist/backend/backend/starter.js",
    "dist/plugins/bundled-index.json",
  ]) {
    if (!fs.existsSync(path.join(upstream, file)))
      fail("RELEASE_RUNTIME_NOT_PREPARED");
  }
  fs.mkdirSync(stage, { recursive: true, mode: 0o700 });
  for (const relative of [
    "dist",
    "electron",
    "public",
    "packaging",
    "node_modules",
    "native/plugin-jail",
  ]) {
    const target = path.join(stage, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (relative === "native/plugin-jail") {
      fs.cpSync(path.join(upstream, relative), target, {
        recursive: true,
        filter: (source) => !["target", ".git"].includes(path.basename(source)),
      });
    } else copy(path.join(upstream, relative), target);
  }
  fs.mkdirSync(path.join(stage, "scripts"));
  for (const file of [
    "patch-node-pty.cjs",
    "build-plugin-runtime.cjs",
    "install-macos-sharp.cjs",
    "drop-cpu-features.cjs",
  ])
    copy(
      path.join(upstream, "scripts", file),
      path.join(stage, "scripts", file),
    );
  const sdk = path.join(stage, "packages/plugin-sdk");
  fs.mkdirSync(sdk, { recursive: true });
  for (const file of ["package.json", "dist"])
    copy(
      path.join(upstream, "packages/plugin-sdk", file),
      path.join(sdk, file),
    );
  for (const file of ["package-lock.json", "electron-builder.json", "LICENSE"])
    copy(path.join(upstream, file), path.join(stage, file));
  copy(
    path.join(upstream, "node_modules/electron/dist/LICENSE"),
    path.join(stage, "ELECTRON-LICENSE"),
  );
  copy(
    path.join(upstream, "node_modules/electron/dist/LICENSES.chromium.html"),
    path.join(stage, "ELECTRON-LICENSES.chromium.html"),
  );
  const runtime = ".plugin-runtime/darwin-arm64";
  fs.mkdirSync(path.join(stage, ".plugin-runtime"));
  if (fs.existsSync(path.join(upstream, runtime)))
    copy(path.join(upstream, runtime), path.join(stage, runtime));
  copyReleaseBroker(broker, path.join(stage, "local-broker"));
  const originalMain = execFileSync("git", ["show", "HEAD:electron/main.cjs"], {
    cwd: upstream,
    encoding: "utf8",
  });
  const brandScript = `import ast,json,sys\np=json.load(sys.stdin);f=next(n for n in ast.parse(p['prepare']).body if isinstance(n,ast.FunctionDef) and n.name=='patch_app_branding');ns={'json':json};exec(compile(ast.Module(body=[f],type_ignores=[]),'<release-brand>','exec'),ns);sys.stdout.write(ns['patch_app_branding'](p['source'],p['name'],p['version']))\n`;
  const brandedMain = execFileSync(python, ["-I", "-c", brandScript], {
    input: JSON.stringify({
      prepare: fs.readFileSync(
        path.join(project, "desktop/prepare.py"),
        "utf8",
      ),
      source: originalMain,
      name: applicationName,
      version,
    }),
    encoding: "utf8",
  });
  fs.writeFileSync(
    path.join(stage, "electron/main.cjs"),
    patchReleaseMain(brandedMain),
  );
  for (const file of [
    "release-host.cjs",
    "renderer-diagnostics.cjs",
    "interaction-benchmark.cjs",
    "upstream.json",
  ])
    copy(
      path.join(project, "desktop", file),
      path.join(stage, "electron", file),
    );
  const metadata = {
    application_name: applicationName,
    version,
    framework: { version: lock.version, commit: lock.commit },
    arch,
    minimum_macos: minimumMacOS,
  };
  write(path.join(stage, "electron/release-metadata.json"), metadata);
  write(path.join(stage, "package.json"), {
    ...pkg,
    name: "linux-server-manager",
    version,
    main: "electron/main.cjs",
    productName: applicationName,
  });
  write(path.join(stage, "release-stage.json"), {
    ...metadata,
    project,
    upstream,
  });
  return metadata;
}

export function signPluginRuntime(stage, arch, run = execFileSync) {
  if (arch !== "arm64") fail("RELEASE_ARCH_INVALID");
  const file = path.join(stage, "electron/plugin-runtime.lock.json"),
    lock = json(file);
  const key = "darwin-arm64",
    expected = lock.files?.[key];
  if (
    lock.version !==
      json(path.join(stage, "electron/plugin-node.json")).version ||
    !expected?.node ||
    !expected["termix-plugin-jail"]
  )
    fail("RELEASE_PLUGIN_RUNTIME_MISSING");
  for (const [name, digest] of Object.entries(expected)) {
    if (path.basename(name) !== name) fail("RELEASE_PLUGIN_RUNTIME_INVALID");
    const binary = path.join(stage, ".plugin-runtime", key, name);
    if (sha(binary) !== digest) fail("RELEASE_PLUGIN_RUNTIME_INVALID");
    const architectures = run("/usr/bin/lipo", ["-archs", binary], {
      encoding: "utf8",
      stdio: "pipe",
    })
      .trim()
      .split(/\s+/);
    if (!architectures.includes("arm64"))
      fail("RELEASE_PLUGIN_RUNTIME_ARCH_INVALID");
  }
  for (const name of Object.keys(expected)) {
    const binary = path.join(stage, ".plugin-runtime", key, name);
    run("/usr/bin/codesign", ["--force", "--sign", "-", binary], {
      stdio: "pipe",
    });
  }
  const signed = Object.fromEntries(
    Object.keys(expected).map((name) => [
      name,
      sha(path.join(stage, ".plugin-runtime", key, name)),
    ]),
  );
  write(file, { version: lock.version, files: { [key]: signed } });
  return signed;
}

function signApplication(bundle, stage, verifiedNativeFiles) {
  const resources = path.join(bundle, "Contents/Resources");
  const pluginRuntime = path.join(resources, "plugin-runtime") + path.sep;
  const binaries = [],
    bundles = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        visit(file);
        if (/\.(app|framework|xpc)$/.test(entry.name)) bundles.push(file);
      } else if (
        entry.isFile() &&
        !file.startsWith(pluginRuntime) &&
        !verifiedNativeFiles.has(file)
      ) {
        if (isMachO(file)) binaries.push(file);
      }
    }
  }
  visit(bundle);
  const entitlements = path.join(
    stage,
    "packaging/build/entitlements.mac.plist",
  );
  for (const file of [...binaries, ...bundles])
    execFileSync(
      "/usr/bin/codesign",
      [
        "--force",
        "--sign",
        "-",
        "--options",
        "runtime",
        "--entitlements",
        entitlements,
        file,
      ],
      { stdio: "pipe" },
    );
}

export async function packageStage({
  stage,
  arch = "arm64",
  output,
  electronDist,
  python = "python3",
  runBuilder,
}) {
  if (arch !== "arm64") fail("RELEASE_ARCH_INVALID");
  stage = fs.realpathSync(stage);
  const metadata = json(path.join(stage, "release-stage.json"));
  if (metadata.arch !== "arm64") fail("RELEASE_ARCH_INVALID");
  const minimumMacOS = releaseMinimumMacOS(
    json(path.join(metadata.project, "desktop/upstream.json")),
  );
  if (metadata.minimum_macos !== minimumMacOS) fail("RELEASE_MINIMUM_OS_STALE");
  const outputRoot = path.join(metadata.project, "dist/release");
  output = path.resolve(output);
  if (output !== outputRoot && !output.startsWith(outputRoot + path.sep))
    fail("RELEASE_OUTPUT_INVALID");
  const runtimeDigests = signPluginRuntime(stage, metadata.arch);
  const require = createRequire(path.join(metadata.upstream, "package.json"));
  const config = json(path.join(stage, "electron-builder.json"));
  const afterPack = require(
    path.join(stage, "packaging/build/after-pack.cjs"),
  ).default;
  const hooks = releaseHooks(stage, config, afterPack);
  let signedNativeFiles;
  const { build, Platform, Arch } = require("electron-builder");
  await runReleaseBuilder(stage, runBuilder || build, {
    projectDir: stage,
    targets: Platform.MAC.createTarget("dir", Arch.arm64),
    publish: "never",
    config: {
      ...config,
      ...hooks,
      beforePack: async (context) => {
        if (hooks.beforePack) {
          const hook = require(hooks.beforePack);
          await (hook.default || hook)(context);
        }
        signedNativeFiles = await prepareReleaseNativeFiles(
          context,
          stage,
          require,
        );
      },
      appId: "local.linuxservermanager.desktop",
      productName: metadata.application_name,
      files: [
        ...config.files,
        "!node_modules/**/prebuilds/darwin-x64/**/*",
        "!node_modules/**/prebuilds/darwin-x64.node",
        "!node_modules/@img/*-darwin-x64/**/*",
      ],
      protocols: [],
      publish: null,
      npmRebuild: false,
      directories: { output },
      ...(electronDist ? { electronDist: path.resolve(electronDist) } : {}),
      extraResources: [
        ...config.extraResources,
        { from: "local-broker", to: "local-broker" },
        { from: "LICENSE", to: "TERMIX-LICENSE" },
        { from: "ELECTRON-LICENSE", to: "ELECTRON-LICENSE" },
        {
          from: "ELECTRON-LICENSES.chromium.html",
          to: "ELECTRON-LICENSES.chromium.html",
        },
      ],
      mac: {
        ...hooks.mac,
        target: ["dir"],
        identity: null,
        minimumSystemVersion: minimumMacOS,
        extendInfo: {
          ...config.mac.extendInfo,
          CFBundleDisplayName: `${metadata.application_name} v${metadata.version}`,
        },
      },
    },
  });
  const parent = path.join(output, "mac-arm64");
  let bundle = path.join(parent, `${metadata.application_name}.app`);
  const resources = path.join(bundle, "Contents/Resources");
  const displayScript = `import plistlib,sys\nfrom pathlib import Path\np=Path(sys.argv[1]);m=plistlib.loads(p.read_bytes());m['CFBundleDisplayName']=sys.argv[2];p.write_bytes(plistlib.dumps(m))\n`;
  execFileSync(
    python,
    [
      "-I",
      "-c",
      displayScript,
      path.join(bundle, "Contents/Info.plist"),
      `${metadata.application_name} v${metadata.version}`,
    ],
    { stdio: "pipe" },
  );
  for (const [name, digest] of Object.entries(runtimeDigests))
    if (sha(path.join(resources, "plugin-runtime", name)) !== digest)
      fail("RELEASE_RUNTIME_CHANGED_AFTER_PACK");
  if (!signedNativeFiles) fail("RELEASE_NATIVE_SIGNING_NOT_RUN");
  const verifiedNativeFiles = verifyReleaseNativeFiles(
    resources,
    signedNativeFiles,
  );
  signApplication(bundle, stage, verifiedNativeFiles);
  verifyReleaseNativeFiles(resources, signedNativeFiles);
  const manifestScript = `import json,sys\nfrom pathlib import Path\nsys.path.insert(0,sys.argv[1])\nfrom tools.audit_termix_release import source_hashes,resource_inventory,audit_asar\nr=Path(sys.argv[1]);p=Path(sys.argv[2]);m=json.loads(sys.argv[3]);audit_asar(p,json.loads((r/'desktop/upstream.json').read_text()),{},m['architecture'],r);m['sources']=source_hashes(r);m['resources']=resource_inventory(p);m['trusted_files']={};(p/'build-manifest.json').write_text(json.dumps(m,ensure_ascii=False,sort_keys=True)+'\\n')\n`;
  const manifest = {
    format: 1,
    version: metadata.version,
    framework: metadata.framework,
    platform: "darwin",
    architecture: metadata.arch,
    minimum_macos: minimumMacOS,
  };
  execFileSync(
    python,
    [
      "-I",
      "-c",
      manifestScript,
      metadata.project,
      resources,
      JSON.stringify(manifest),
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign",
      "-",
      "--options",
      "runtime",
      "--entitlements",
      path.join(stage, "packaging/build/entitlements.mac.plist"),
      bundle,
    ],
    { stdio: "pipe" },
  );
  execFileSync(
    "/usr/bin/codesign",
    ["--verify", "--deep", "--strict", bundle],
    { stdio: "pipe" },
  );
  const renamed = path.join(
    parent,
    `${metadata.application_name} v${metadata.version}.app`,
  );
  fs.renameSync(bundle, renamed);
  return {
    architecture: metadata.arch,
    version: metadata.version,
    app: renamed,
  };
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2),
    options = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i];
    if (
      ![
        "--stage",
        "--arch",
        "--broker",
        "--output",
        "--electron-dist",
        "--python",
        "--mode",
      ].includes(key) ||
      !args[i + 1]
    )
      fail("RELEASE_ARGUMENT_INVALID");
    options[key.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] =
      args[i + 1];
  }
  try {
    if (options.mode === "stage") {
      const metadata = stageRelease(options);
      console.log(
        JSON.stringify({
          ok: true,
          phase: "staged",
          version: metadata.version,
          architecture: metadata.arch,
        }),
      );
    } else if (options.mode === "package") {
      const result = await packageStage(options);
      console.log(
        JSON.stringify({
          ok: true,
          phase: "packaged",
          version: result.version,
          architecture: result.architecture,
        }),
      );
    } else fail("RELEASE_ARGUMENT_INVALID");
  } catch {
    console.error("RELEASE_BUILD_FAILED");
    process.exitCode = 1;
  }
}

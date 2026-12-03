import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const VERSION = 2;
const SELF = fileURLToPath(import.meta.url);
const NAMES = ["sdk", "backend", "frontend", "frame", "plugins"];
const LOCK_SCRIPT = `import fcntl,sys,time
with open(sys.argv[1], 'a') as lock:
 deadline=time.monotonic()+45
 while True:
  try:
   fcntl.flock(lock, fcntl.LOCK_EX|fcntl.LOCK_NB)
   break
  except BlockingIOError:
   if time.monotonic()>=deadline: sys.exit(3)
   time.sleep(.05)
 print('LOCKED', flush=True)
 sys.stdin.buffer.read()
`;

function failure(code, component) {
  const error = new Error(
    component
      ? `Source ${component} build failed`
      : code === "SOURCE_BUILD_TARGET_INVALID"
        ? "Unknown source build target"
        : "Source build lock unavailable",
  );
  error.code = code;
  if (component) error.component = component;
  return error;
}

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function files(root, entries, ignored = new Set()) {
  const result = [];
  function visit(relative, ancestors = new Set()) {
    const absolute = path.join(root, relative);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (stat.isDirectory()) {
      const real = fs.realpathSync(absolute);
      if (ancestors.has(real)) throw failure("SOURCE_BUILD_INPUT_CYCLE");
      const next = new Set([...ancestors, real]);
      for (const name of fs.readdirSync(absolute).sort()) {
        if (!ignored.has(name)) visit(path.join(relative, name), next);
      }
    } else if (stat.isFile())
      result.push({ path: relative, size: stat.size, mtimeMs: stat.mtimeMs });
  }
  for (const entry of [...entries].sort()) visit(entry);
  return result.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );
}

function inputHash(root, entries, dependencies, ignored) {
  const digest = crypto.createHash("sha256");
  digest.update(
    JSON.stringify({
      version: VERSION,
      node: process.versions.node,
      dependencies,
      entries,
    }),
  );
  for (const item of files(root, entries, ignored)) {
    digest
      .update(item.path)
      .update("\0")
      .update(fs.readFileSync(path.join(root, item.path)))
      .update("\0");
  }
  return digest.digest("hex");
}

function outputSnapshot(root, component) {
  for (const relative of component.required) {
    try {
      if (!fs.statSync(path.join(root, relative)).isFile()) return null;
    } catch {
      return null;
    }
  }
  return files(root, component.outputs);
}

function validOutputs(root, component, previous) {
  if (!Array.isArray(previous) || previous.length === 0) return null;
  const current = outputSnapshot(root, component);
  if (!current || current.length !== previous.length) return null;
  const verified = [];
  for (let index = 0; index < current.length; index++) {
    const item = current[index],
      old = previous[index];
    if (
      item.path !== old?.path ||
      item.size !== old?.size ||
      typeof old.sha256 !== "string"
    )
      return null;
    // Warm launches only stat outputs. Touching an unchanged package.json must
    // not force a rebuild, while changed bytes still invalidate the component.
    const sha256 =
      item.mtimeMs === old.mtimeMs
        ? old.sha256
        : hash(fs.readFileSync(path.join(root, item.path)));
    if (sha256 !== old.sha256) return null;
    verified.push({ ...item, sha256 });
  }
  return verified;
}

function save(file, cache) {
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(cache), {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(temporary, file);
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch {}
  }
}

async function lockBuilds(lockFile, python) {
  // Python is already required by the desktop. flock releases on a crash too;
  // the child only owns this descriptor and exits when its parent's pipe closes.
  const child = spawn(python, ["-c", LOCK_SCRIPT, lockFile], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => {});
  child.stderr.resume();
  const closed = new Promise((resolve) => child.once("close", resolve));
  const releaseOnExit = () => child.stdin.destroy();
  process.once("exit", releaseOnExit);
  try {
    await new Promise((resolve, reject) => {
      let text = "";
      child.stdout.on("data", (chunk) => {
        text = (text + chunk.toString()).slice(-32);
        if (text.includes("LOCKED\n")) resolve();
      });
      child.once("error", () => reject(failure("SOURCE_BUILD_LOCK_FAILED")));
      child.once("close", () => reject(failure("SOURCE_BUILD_LOCK_FAILED")));
    });
  } catch (error) {
    process.removeListener("exit", releaseOnExit);
    child.stdin.destroy();
    await closed;
    throw error;
  }
  return async () => {
    process.removeListener("exit", releaseOnExit);
    child.stdin.end();
    await closed;
  };
}

function runBuild(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: options.cwd, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) =>
      code === 0
        ? resolve()
        : reject(failure("SOURCE_BUILD_FAILED", options.component)),
    );
  });
}

function configuration(upstreamDir, desktopDir) {
  const projectDir = path.dirname(desktopDir);
  const npmCli = path.join(
    projectDir,
    ".runtime/tooling/node_modules/npm/bin/npm-cli.js",
  );
  const npm = fs.existsSync(npmCli)
    ? [process.execPath, [npmCli]]
    : ["npm", []];
  const lock = JSON.parse(
    fs.readFileSync(path.join(desktopDir, "upstream.json"), "utf8"),
  );
  const common = ["package.json", "package-lock.json"];
  return {
    projectDir,
    components: {
      sdk: {
        root: upstreamDir,
        inputs: [
          ...common,
          "packages/plugin-sdk/src",
          "packages/plugin-sdk/cli",
          "packages/plugin-sdk/schema",
          "packages/plugin-sdk/package.json",
          "packages/plugin-sdk/tsconfig.json",
          "packages/plugin-sdk/tsconfig.plugin.json",
          "scripts/build-sdk-host.mjs",
          "tsconfig.sdk-ui.json",
          "tsconfig.app.json",
          "src/main.tsx",
          "src/vite-env.d.ts",
          "src/ui",
          "src/types",
        ],
        outputs: ["packages/plugin-sdk/dist"],
        required: [
          "packages/plugin-sdk/dist/backend.js",
          "packages/plugin-sdk/dist/frontend.js",
          "packages/plugin-sdk/dist/manifest.js",
          "packages/plugin-sdk/dist/host/ui.js",
          "packages/plugin-sdk/dist/host/frame-host.js",
          "packages/plugin-sdk/dist/host/frame-host.css",
        ],
        dependencies: [],
        commands: [[npm[0], [...npm[1], "run", "build:sdk"], upstreamDir]],
      },
      backend: {
        root: upstreamDir,
        inputs: [
          ...common,
          "tsconfig.node.json",
          "src/backend",
          "src/types",
          "src/ui/types",
        ],
        outputs: ["dist/backend"],
        required: [
          "dist/backend/backend/starter.js",
          "dist/backend/package.json",
        ],
        dependencies: ["sdk"],
        commands: [
          [
            process.execPath,
            ["node_modules/typescript/bin/tsc", "-p", "tsconfig.node.json"],
            upstreamDir,
          ],
        ],
      },
      frontend: {
        root: upstreamDir,
        inputs: [
          ...common,
          "index.html",
          "vite.config.ts",
          "src/backend/http/security-headers.ts",
          path.relative(
            upstreamDir,
            path.join(desktopDir, "source-diagnostics.ts"),
          ),
          "src/main.tsx",
          "src/ui",
          "src/types",
          "public",
          "scripts/vite-plugin-termix-plugins.mjs",
          "scripts/lib/plugin-import-map.mjs",
        ],
        outputs: ["dist/ui"],
        required: [
          "dist/ui/index.html",
          "dist/ui/importmap.sha256",
          "dist/ui/source-diagnostics.js",
          "dist/ui/shared/react.js",
          "dist/ui/shared/termix-ssh-plugin-sdk-frontend.js",
          "dist/ui/shared/termix-ssh-plugin-sdk-ui.js",
        ],
        dependencies: ["sdk"],
        commands: [
          [
            process.execPath,
            [
              "node_modules/vite/bin/vite.js",
              "build",
              "--outDir",
              "dist/ui",
              "--emptyOutDir",
            ],
            upstreamDir,
          ],
        ],
      },
      frame: {
        root: upstreamDir,
        inputs: [
          ...common,
          "src/main.tsx",
          "src/ui",
          "src/types",
          "public/fonts",
          "frame.html",
          "vite.frame.config.ts",
          "scripts/vite-plugin-termix-plugins.mjs",
          "scripts/lib/plugin-import-map.mjs",
        ],
        outputs: ["dist/frame"],
        required: [
          "dist/frame/frame.html",
          "dist/frame/shared/react.js",
          "dist/frame/shared/termix-ssh-plugin-sdk-frontend.js",
          "dist/frame/shared/termix-ssh-plugin-sdk-ui.js",
        ],
        dependencies: ["sdk"],
        commands: [[npm[0], [...npm[1], "run", "build:frame"], upstreamDir]],
      },
      plugins: {
        root: projectDir,
        inputs: [
          path.relative(projectDir, path.join(desktopDir, "plugin")),
          path.relative(projectDir, path.join(desktopDir, "upstream.json")),
          path.relative(
            projectDir,
            path.join(desktopDir, "runtime-assets.mjs"),
          ),
          path.relative(
            projectDir,
            path.join(upstreamDir, "docker/bundled-plugins.json"),
          ),
          path.relative(
            projectDir,
            path.join(upstreamDir, "scripts/build-plugins.cjs"),
          ),
          path.relative(
            projectDir,
            path.join(upstreamDir, "scripts/lib/bundled-plugins.cjs"),
          ),
        ],
        ignored: new Set(["node_modules", "dist", ".git", "tests", "coverage"]),
        outputRoot: upstreamDir,
        outputs: ["dist/plugins"],
        required: [
          "dist/plugins/bundled-index.json",
          "dist/plugins/local-linux-manager/dist/frontend.js",
          "dist/plugins/local-linux-manager/dist/backend.js",
          ...[...lock.plugins, "local-linux-manager"].flatMap((id) => [
            `dist/plugins/${id}/manifest.json`,
          ]),
        ],
        dependencies: ["sdk"],
        commands: [
          [
            process.execPath,
            [
              path.join(upstreamDir, "packages/plugin-sdk/cli/index.mjs"),
              "build",
            ],
            path.join(desktopDir, "plugin"),
          ],
          [
            process.execPath,
            [
              "scripts/build-plugins.cjs",
              "--profile",
              "minimal",
              "--local",
              desktopDir,
            ],
            upstreamDir,
          ],
        ],
      },
    },
  };
}

export async function ensureSourceBuilds({
  upstreamDir,
  desktopDir,
  run = runBuild,
  log = () => {},
  pythonExecutable,
  targets = NAMES,
  debug = process.env.LM_DESKTOP_DEBUG === "1",
  compactAssets,
} = {}) {
  if (
    !Array.isArray(targets) ||
    targets.length === 0 ||
    targets.some((name) => !NAMES.includes(name))
  )
    throw failure("SOURCE_BUILD_TARGET_INVALID");
  upstreamDir = fs.realpathSync(upstreamDir);
  desktopDir = fs.realpathSync(desktopDir);
  const projectDir = path.dirname(desktopDir);
  const runtime = path.join(projectDir, ".runtime");
  fs.mkdirSync(runtime, { recursive: true });
  const file = path.join(runtime, "source-builds.json");
  const venv = ["python3", "python"]
    .map((name) => path.join(projectDir, ".venv/bin", name))
    .find((candidate) => fs.existsSync(candidate));
  const release = await lockBuilds(
    path.join(runtime, "source-builds.lock"),
    pythonExecutable || process.env.LM_PYTHON_EXECUTABLE || venv || "python3",
  );
  try {
    const { components } = configuration(upstreamDir, desktopDir);
    const selected = new Set();
    function select(name) {
      for (const dependency of components[name].dependencies)
        select(dependency);
      selected.add(name);
    }
    for (const name of targets) select(name);
    let cache;
    try {
      cache = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {}
    if (
      cache?.version !== VERSION ||
      cache?.upstreamDir !== upstreamDir ||
      !cache?.components ||
      typeof cache.components !== "object" ||
      Array.isArray(cache.components)
    )
      cache = { version: VERSION, upstreamDir, components: {} };
    const results = {},
      fingerprints = {};
    for (const name of NAMES.filter((name) => selected.has(name))) {
      const component = components[name],
        started = performance.now();
      if (name === "plugins" && !debug) {
        component.outputs.push("../symbols/plugins");
        component.required.push("../symbols/plugins/runtime-assets.json");
      }
      const dependencies = [
        hash(fs.readFileSync(SELF)),
        ...component.dependencies.map((dependency) => fingerprints[dependency]),
        ...(name === "plugins" ? ["debug=" + debug] : []),
      ];
      const fingerprint = inputHash(
        component.root,
        component.inputs,
        dependencies,
        component.ignored,
      );
      fingerprints[name] = fingerprint;
      const outputRoot = component.outputRoot || component.root;
      const record = cache.components[name];
      const needsSymbolsIndex = (assets) =>
        !(assets?.changedFiles === 0 && assets.symbols?.length === 0);
      if (name === "plugins" && !debug && !needsSymbolsIndex(record?.assets))
        component.required = component.required.filter(
          (file) => file !== "../symbols/plugins/runtime-assets.json",
        );
      const dependenciesBuilt = component.dependencies.some(
        (dependency) => results[dependency] === "built",
      );
      const outputs =
        !dependenciesBuilt && record?.fingerprint === fingerprint
          ? validOutputs(outputRoot, component, record.outputs)
          : null;
      if (outputs) {
        cache.components[name] = {
          fingerprint,
          outputs,
          ...(record.assets ? { assets: record.assets } : {}),
        };
        results[name] = "hit";
      } else {
        delete cache.components[name];
        save(file, cache);
        try {
          let assets;
          for (const [command, args, cwd] of component.commands)
            await run(command, args, { cwd, component: name });
          if (name === "backend") {
            fs.mkdirSync(path.join(upstreamDir, "dist/backend"), {
              recursive: true,
            });
            fs.copyFileSync(
              path.join(upstreamDir, "src/backend/package.json"),
              path.join(upstreamDir, "dist/backend/package.json"),
            );
          }
          if (name === "plugins") {
            const pluginsDir = path.join(upstreamDir, "dist/plugins");
            if (debug) {
              // The build commands above restage original sources; old symbols
              // remain independent and must not authorize compacted debug input.
              const { measureRuntimeAssets } =
                await import("./runtime-assets.mjs");
              assets = {
                profile: "debug",
                ...measureRuntimeAssets({ pluginsDir }),
              };
            } else {
              const compact =
                compactAssets ||
                (await import("./runtime-assets.mjs")).compactPluginAssets;
              assets = await compact({
                pluginsDir,
                symbolsDir: path.join(runtime, "symbols/plugins"),
                debug: false,
              });
              if (!needsSymbolsIndex(assets))
                component.required = component.required.filter(
                  (file) => file !== "../symbols/plugins/runtime-assets.json",
                );
            }
          }
          const snapshot = outputSnapshot(outputRoot, component);
          if (
            !snapshot?.length ||
            inputHash(
              component.root,
              component.inputs,
              dependencies,
              component.ignored,
            ) !== fingerprint
          )
            throw failure("SOURCE_BUILD_OUTPUT_INVALID", name);
          cache.components[name] = {
            fingerprint,
            outputs: snapshot.map((item) => ({
              ...item,
              sha256: hash(fs.readFileSync(path.join(outputRoot, item.path))),
            })),
            ...(assets ? { assets } : {}),
          };
        } catch {
          throw failure("SOURCE_BUILD_FAILED", name);
        }
        results[name] = "built";
      }
      if (results[name] === "built") save(file, cache);
      try {
        log({
          component: name,
          status: results[name],
          elapsedMs: Math.round(performance.now() - started),
        });
      } catch {}
    }
    save(file, cache);
    return {
      components: results,
      fingerprint: hash(JSON.stringify(fingerprints)),
      assets: cache.components.plugins?.assets || null,
    };
  } finally {
    await release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  const targets =
    process.argv.length === 4
      ? NAMES
      : process.argv.length === 5 && process.argv[4] === "--sdk-only"
        ? ["sdk"]
        : [];
  ensureSourceBuilds({
    upstreamDir: process.argv[2],
    desktopDir: process.argv[3],
    targets,
    log: (entry) => console.log("[source-build]", JSON.stringify(entry)),
  }).catch((error) => {
    console.error(error.code || "SOURCE_BUILD_FAILED");
    process.exitCode = 1;
  });
}

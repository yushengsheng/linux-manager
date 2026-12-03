import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { ensureSourceBuilds } from "../source-builds.mjs";

function write(root, relative, text = "fixture") {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function fixture(t) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "source-builds-test-"));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const upstreamDir = path.join(project, ".runtime/termix");
  const desktopDir = path.join(project, "desktop");
  for (const name of [
    "package.json",
    "package-lock.json",
    "tsconfig.node.json",
    "tsconfig.sdk-ui.json",
    "packages/plugin-sdk/package.json",
    "packages/plugin-sdk/tsconfig.json",
    "packages/plugin-sdk/tsconfig.plugin.json",
  ])
    write(upstreamDir, name, "{}");
  for (const name of [
    "packages/plugin-sdk/src/backend.ts",
    "packages/plugin-sdk/cli/index.mjs",
    "scripts/build-sdk-host.mjs",
    "src/backend/starter.ts",
    "src/types/shared.ts",
    "src/ui/component.tsx",
    "src/ui/types/host.ts",
    "index.html",
    "vite.config.ts",
    "src/main.tsx",
    "public/icon.svg",
    "frame.html",
    "vite.frame.config.ts",
    "scripts/vite-plugin-termix-plugins.mjs",
    "scripts/lib/plugin-import-map.mjs",
    "scripts/build-plugins.cjs",
    "scripts/lib/bundled-plugins.cjs",
  ])
    write(upstreamDir, name);
  write(upstreamDir, "src/backend/package.json", '{"type":"module"}');
  write(upstreamDir, "docker/bundled-plugins.json", '{"plugins":[]}');
  write(desktopDir, "upstream.json", '{"plugins":["host-metrics"]}');
  write(desktopDir, "plugin/manifest.json", '{"id":"local-linux-manager"}');
  write(desktopDir, "plugin/src/frontend/index.tsx");
  write(desktopDir, "plugin/src/backend/index.ts");
  write(desktopDir, "plugin/locales/en.json", "{}");
  const calls = [],
    logs = [],
    compactCalls = [];
  let failing = null;
  const outputs = {
    sdk: [
      "packages/plugin-sdk/dist/backend.js",
      "packages/plugin-sdk/dist/frontend.js",
      "packages/plugin-sdk/dist/manifest.js",
      "packages/plugin-sdk/dist/host/ui.js",
      "packages/plugin-sdk/dist/host/frame-host.js",
      "packages/plugin-sdk/dist/host/frame-host.css",
    ],
    backend: ["dist/backend/backend/starter.js"],
    frontend: [
      "dist/ui/index.html",
      "dist/ui/importmap.sha256",
      "dist/ui/source-diagnostics.js",
      "dist/ui/shared/react.js",
      "dist/ui/shared/termix-ssh-plugin-sdk-frontend.js",
      "dist/ui/shared/termix-ssh-plugin-sdk-ui.js",
    ],
    frame: [
      "dist/frame/frame.html",
      "dist/frame/shared/react.js",
      "dist/frame/shared/termix-ssh-plugin-sdk-frontend.js",
      "dist/frame/shared/termix-ssh-plugin-sdk-ui.js",
    ],
    plugins: [
      "dist/plugins/bundled-index.json",
      "dist/plugins/host-metrics/manifest.json",
      "dist/plugins/local-linux-manager/manifest.json",
      "dist/plugins/local-linux-manager/dist/frontend.js",
      "dist/plugins/local-linux-manager/dist/backend.js",
    ],
  };
  const run = async (_command, args, { component }) => {
    calls.push(component);
    if (failing === component) throw new Error("fixture build failed");
    if (component !== "plugins" || args.includes("scripts/build-plugins.cjs"))
      for (const output of outputs[component])
        write(upstreamDir, output, `${component} compiled fixture`);
  };
  return {
    project,
    upstreamDir,
    desktopDir,
    calls,
    logs,
    compactCalls,
    fail(name) {
      failing = name;
    },
    ensure: (extra = {}) =>
      ensureSourceBuilds({
        upstreamDir,
        desktopDir,
        run,
        compactAssets: async (options) => {
          compactCalls.push(options);
          if (!options.debug) {
            write(options.symbolsDir, "runtime-assets.json", "{}");
            write(options.symbolsDir, "fixture.map.gz", "fixture symbol bytes");
          }
          return { compacted: !options.debug };
        },
        log: (entry) => logs.push(entry),
        ...extra,
      }),
  };
}

test("unchanged sources and complete artifacts produce zero build calls on the next launch", async (t) => {
  const item = fixture(t);
  const first = await item.ensure();
  assert.deepEqual(first.components, {
    sdk: "built",
    backend: "built",
    frontend: "built",
    frame: "built",
    plugins: "built",
  });
  item.calls.length = 0;
  const second = await item.ensure();
  assert.deepEqual(second.components, {
    sdk: "hit",
    backend: "hit",
    frontend: "hit",
    frame: "hit",
    plugins: "hit",
  });
  assert.deepEqual(item.calls, []);
  assert.equal(first.fingerprint, second.fingerprint);
  for (const entry of item.logs) {
    assert.deepEqual(Object.keys(entry).sort(), [
      "component",
      "elapsedMs",
      "status",
    ]);
    assert.ok(
      ["sdk", "backend", "frontend", "frame", "plugins"].includes(
        entry.component,
      ),
    );
  }
});

test("local extension changes rebuild only the extension staging component", async (t) => {
  const item = fixture(t);
  await item.ensure();
  item.calls.length = 0;
  write(
    item.desktopDir,
    "plugin/src/frontend/index.tsx",
    "changed local source",
  );
  const result = await item.ensure();
  assert.deepEqual(result.components, {
    sdk: "hit",
    backend: "hit",
    frontend: "hit",
    frame: "hit",
    plugins: "built",
  });
  assert.deepEqual(item.calls, ["plugins", "plugins"]);
});

test("backend source changes stay local; SDK source changes invalidate all its consumers", async (t) => {
  const item = fixture(t);
  await item.ensure();
  item.calls.length = 0;
  write(item.upstreamDir, "src/backend/starter.ts", "new backend");
  assert.deepEqual((await item.ensure()).components, {
    sdk: "hit",
    backend: "built",
    frontend: "hit",
    frame: "hit",
    plugins: "hit",
  });
  assert.deepEqual(item.calls, ["backend"]);
  item.calls.length = 0;
  write(
    item.upstreamDir,
    "packages/plugin-sdk/src/backend.ts",
    "new SDK contract",
  );
  assert.deepEqual((await item.ensure()).components, {
    sdk: "built",
    backend: "built",
    frontend: "built",
    frame: "built",
    plugins: "built",
  });
  assert.deepEqual(item.calls, [
    "sdk",
    "backend",
    "frontend",
    "frame",
    "plugins",
    "plugins",
  ]);
});

test("removed source files and changed pinned plugin metadata invalidate their components", async (t) => {
  const item = fixture(t);
  await item.ensure();
  fs.unlinkSync(path.join(item.desktopDir, "plugin/src/frontend/index.tsx"));
  assert.equal((await item.ensure()).components.plugins, "built");
  write(
    item.upstreamDir,
    "docker/bundled-plugins.json",
    '{"plugins":[{"id":"changed-pin"}]}',
  );
  assert.equal((await item.ensure()).components.plugins, "built");
});

test("frame build configuration only invalidates the frame; generated build info is not an input", async (t) => {
  const item = fixture(t);
  await item.ensure();
  write(
    item.upstreamDir,
    "node_modules/.tmp/tsconfig.node.tsbuildinfo",
    "new generated metadata",
  );
  assert.deepEqual((await item.ensure()).components, {
    sdk: "hit",
    backend: "hit",
    frontend: "hit",
    frame: "hit",
    plugins: "hit",
  });
  write(item.upstreamDir, "vite.frame.config.ts", "new frame config");
  assert.deepEqual((await item.ensure()).components, {
    sdk: "hit",
    backend: "hit",
    frontend: "hit",
    frame: "built",
    plugins: "hit",
  });
});

test("missing required or previously recorded artifacts never count as cache hits", async (t) => {
  const item = fixture(t);
  await item.ensure();
  fs.unlinkSync(path.join(item.upstreamDir, "dist/frame/shared/react.js"));
  assert.equal((await item.ensure()).components.frame, "built");
  write(
    item.upstreamDir,
    "dist/plugins/host-metrics/chunk.js",
    "a staged chunk",
  );
  // An output appearing outside a successful build changes the recorded tree.
  assert.equal((await item.ensure()).components.plugins, "built");
  fs.unlinkSync(
    path.join(item.upstreamDir, "dist/plugins/host-metrics/chunk.js"),
  );
  assert.equal((await item.ensure()).components.plugins, "built");
});

test("a failed build clears its old cache record and retries instead of using stale output", async (t) => {
  const item = fixture(t);
  await item.ensure();
  write(item.upstreamDir, "src/backend/starter.ts", "changed backend");
  item.fail("backend");
  await assert.rejects(item.ensure(), {
    code: "SOURCE_BUILD_FAILED",
    component: "backend",
  });
  const cache = JSON.parse(
    fs.readFileSync(
      path.join(item.project, ".runtime/source-builds.json"),
      "utf8",
    ),
  );
  assert.equal(cache.components.backend, undefined);
  item.fail(null);
  assert.equal((await item.ensure()).components.backend, "built");
  assert.equal((await item.ensure()).components.backend, "hit");
});

test("unchanged bytes with a newer output timestamp remain valid", async (t) => {
  const item = fixture(t);
  await item.ensure();
  const file = path.join(item.upstreamDir, "dist/backend/package.json");
  const future = new Date(Date.now() + 10_000);
  fs.utimesSync(file, future, future);
  item.calls.length = 0;
  assert.equal((await item.ensure()).components.backend, "hit");
  assert.deepEqual(item.calls, []);
});

test("concurrent startup requests share the OS lock and build once", async (t) => {
  const item = fixture(t);
  const first = item.ensure();
  const second = item.ensure();
  const results = await Promise.all([first, second]);
  assert.equal(
    results.filter((result) => result.components.sdk === "built").length,
    1,
  );
  assert.equal(
    results.filter((result) => result.components.sdk === "hit").length,
    1,
  );
  assert.equal(item.calls.filter((name) => name === "sdk").length, 1);
});

test("SDK-only preparation shares the full cache and targets include their dependencies", async (t) => {
  const item = fixture(t);
  assert.deepEqual((await item.ensure({ targets: ["sdk"] })).components, {
    sdk: "built",
  });
  item.calls.length = 0;
  assert.deepEqual((await item.ensure()).components, {
    sdk: "hit",
    backend: "built",
    frontend: "built",
    frame: "built",
    plugins: "built",
  });
  assert.equal(item.calls.includes("sdk"), false);
  const another = fixture(t);
  assert.deepEqual((await another.ensure({ targets: ["frame"] })).components, {
    sdk: "built",
    frame: "built",
  });
  assert.deepEqual(another.calls, ["sdk", "frame"]);
});

test("unknown or empty target selections cannot start any build", async (t) => {
  const item = fixture(t);
  for (const targets of [["unknown"], [], "sdk", ["sdk", "unknown"]])
    await assert.rejects(item.ensure({ targets }), {
      code: "SOURCE_BUILD_TARGET_INVALID",
    });
  assert.deepEqual(item.calls, []);
});

test("production frontend inputs rebuild only the shell and never clear sibling artifacts", async (t) => {
  const item = fixture(t);
  await item.ensure();
  item.calls.length = 0;
  write(item.upstreamDir, "vite.config.ts", "changed shell config");
  const result = await item.ensure();
  assert.equal(result.components.frontend, "built");
  assert.deepEqual(item.calls, ["frontend"]);
  for (const file of [
    "dist/backend/backend/starter.js",
    "dist/frame/frame.html",
    "dist/plugins/bundled-index.json",
  ])
    assert.ok(fs.existsSync(path.join(item.upstreamDir, file)));
});

test("runtime compaction runs after staging, caches its result, and debug rebuilds originals", async (t) => {
  const item = fixture(t);
  await item.ensure({ debug: false });
  assert.equal(item.compactCalls.length, 1);
  assert.equal(item.compactCalls[0].debug, false);
  const cached = await item.ensure({ debug: false });
  assert.equal(item.compactCalls.length, 1);
  assert.deepEqual(cached.assets, { compacted: true });
  item.calls.length = 0;
  await item.ensure({ debug: true });
  assert.equal(item.compactCalls.length, 1);
  assert.ok(
    fs.existsSync(
      path.join(item.project, ".runtime/symbols/plugins/runtime-assets.json"),
    ),
  );
  assert.deepEqual(item.calls, ["plugins", "plugins"]);
});

test("missing or changed independent symbols invalidate compacted output without decoding", async (t) => {
  const item = fixture(t);
  await item.ensure({ debug: false });
  const symbols = path.join(item.project, ".runtime/symbols/plugins");
  fs.unlinkSync(path.join(symbols, "fixture.map.gz"));
  assert.equal(
    (await item.ensure({ debug: false })).components.plugins,
    "built",
  );
  write(symbols, "fixture.map.gz", "changed symbol bytes");
  assert.equal(
    (await item.ensure({ debug: false })).components.plugins,
    "built",
  );
  fs.unlinkSync(path.join(symbols, "runtime-assets.json"));
  assert.equal(
    (await item.ensure({ debug: false })).components.plugins,
    "built",
  );
});

test("normal to debug restages raw assets without invoking the helper against existing symbols", async (t) => {
  const item = fixture(t);
  const { compactPluginAssets } = await import("../runtime-assets.mjs");
  let compacted = 0;
  const compactAssets = async (options) => {
    compacted += 1;
    for (const id of ["host-metrics", "local-linux-manager"])
      write(
        options.pluginsDir,
        id + "/manifest.json",
        JSON.stringify({ id, version: "1.0.0", locales: "locales" }),
      );
    write(options.pluginsDir, "host-metrics/locales/en.json", "{}");
    write(options.pluginsDir, "host-metrics/dist/locales/en.json", "{}");
    return compactPluginAssets(options);
  };
  await item.ensure({ debug: false, compactAssets });
  const index = path.join(
    item.project,
    ".runtime/symbols/plugins/runtime-assets.json",
  );
  const original = fs.readFileSync(index);
  const result = await item.ensure({ debug: true, compactAssets });
  assert.equal(compacted, 1);
  assert.equal(result.assets.profile, "debug");
  assert.deepEqual(fs.readFileSync(index), original);
  assert.equal(
    fs.readFileSync(
      path.join(
        item.upstreamDir,
        "dist/plugins/local-linux-manager/dist/backend.js",
      ),
      "utf8",
    ),
    "plugins compiled fixture",
  );
});

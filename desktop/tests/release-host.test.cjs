const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { execFileSync } = require("node:child_process");
const {
  bridgeEnvironment,
  createReleaseHost,
  releaseFixture,
} = require("../release-host.cjs");
const { patchReleaseMain } = require("../release-electron.cjs");

const credentials = () => ({
  LM_BRIDGE_URL: "http://127.0.0.1:32001",
  LM_BRIDGE_TOKEN: "a".repeat(43),
  LM_BRIDGE_AUTH_TOKEN: "b".repeat(43),
});
function fixture(t, extra = {}) {
  const directory = fs.mkdtempSync("/private/tmp/lm-release-host-test-");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "local-broker"));
  fs.writeFileSync(
    path.join(directory, "local-broker/local-broker"),
    "fixture",
  );
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const kills = [],
    failures = [],
    calls = [];
  child.stdin.on("finish", () => queueMicrotask(() => child.emit("exit", 0)));
  child.kill = (signal) => {
    kills.push(signal);
    queueMicrotask(() => child.emit("exit", 1));
  };
  const environment = {
    LM_BRIDGE_TOKEN: "inherited-private-value",
    LM_SOURCE_STATIC: "true",
    TERMIX_DEV_RUNNER: "true",
    NODE_ENV: "development",
  };
  const host = createReleaseHost({
    app: { getPath: () => directory, quit: () => failures.push("quit") },
    resourcesPath: directory,
    applicationName: "fixture-application",
    environment,
    spawnProcess: (...args) => {
      calls.push(args);
      return child;
    },
    onFailure: (code) => failures.push(code),
    ...extra,
  });
  t.after(() => host.stop());
  return { directory, child, kills, failures, calls, environment, host };
}

test("the broker pipe is the only source of credentials and the backend receives a copy", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.calls[0][1], []);
  assert.deepEqual(f.calls[0][2].stdio, ["pipe", "pipe", "ignore"]);
  assert.equal(f.environment.LM_BRIDGE_TOKEN, undefined);
  assert.equal(f.environment.NODE_ENV, "production");
  assert.equal(f.environment.LM_SOURCE_STATIC, undefined);
  assert.equal(f.environment.TERMIX_DEV_RUNNER, undefined);
  assert.equal(
    f.environment.TERMIX_DATA_DIR,
    path.join(f.directory, "fixture-application/termix"),
  );
  assert.throws(() => f.host.backendEnvironment(), /NOT_READY/);
  f.child.stdout.write(
    JSON.stringify({ ok: true, environment: credentials() }) + "\n",
  );
  assert.equal(await f.host.ready, true);
  const actual = f.host.backendEnvironment();
  assert.deepEqual(actual, credentials());
  actual.LM_BRIDGE_TOKEN = "changed";
  assert.deepEqual(f.host.backendEnvironment(), credentials());
  assert.equal(f.environment.LM_BRIDGE_TOKEN, undefined);
  await f.host.stop();
  assert.equal(f.kills.length, 0);
  assert.equal(f.failures.length, 0);
  assert.throws(() => f.host.backendEnvironment(), /NOT_READY/);
});

test("invalid, non-loopback, equal and additional credential fields are refused", () => {
  for (const patch of [
    { LM_BRIDGE_URL: "https://127.0.0.1:32001" },
    { LM_BRIDGE_URL: "http://fixture.invalid:32001" },
    { LM_BRIDGE_URL: "http://127.0.0.1:32001/path" },
    { LM_BRIDGE_AUTH_TOKEN: "a".repeat(43) },
    { secret: "private-value" },
  ])
    assert.equal(bridgeEnvironment({ ...credentials(), ...patch }), null);
});

for (const packet of [
  "not-json\n",
  JSON.stringify({ ok: false, code: "private error content" }) + "\n",
  JSON.stringify({ ok: true, environment: credentials(), private: "content" }) +
    "\n",
  "x".repeat(16385),
]) {
  test("a malformed broker handshake fails with fixed metadata and stops its own child", async (t) => {
    const f = fixture(t);
    f.child.stdout.write(packet);
    assert.equal(await f.host.ready, false);
    assert.deepEqual(f.failures, ["RELEASE_BROKER_FAILED"]);
    await f.host.stop();
    assert.equal(f.kills.length, 0);
  });
}

test("an unexpected broker exit invalidates credentials and requests normal app shutdown once", async (t) => {
  const f = fixture(t);
  f.child.stdout.write(
    JSON.stringify({ ok: true, environment: credentials() }) + "\n",
  );
  assert.equal(await f.host.ready, true);
  f.child.emit("exit", 1);
  assert.deepEqual(f.failures, ["RELEASE_BROKER_FAILED"]);
  assert.throws(() => f.host.backendEnvironment(), /NOT_READY/);
  await f.host.stop();
  assert.deepEqual(f.kills, []);
});

test("stopping before readiness releases the pipe without accepting a late handshake", async (t) => {
  const f = fixture(t);
  const stopping = f.host.stop();
  f.child.stdout.write(
    JSON.stringify({ ok: true, environment: credentials() }) + "\n",
  );
  assert.equal(await f.host.ready, false);
  await stopping;
  assert.deepEqual(f.failures, []);
});

test("smoke mode is bound to the marked private archive and refuses invalid paths", (t) => {
  const folder = fs.mkdtempSync("/private/tmp/lm-release-smoke-");
  fs.chmodSync(folder, 0o700);
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const env = { LM_RELEASE_SMOKE: "1", LM_RELEASE_FIXTURE: folder };
  assert.throws(() => releaseFixture(env));
  fs.writeFileSync(
    path.join(folder, "release-fixture.json"),
    JSON.stringify({ kind: "linux-manager-release-smoke", version: 1 }),
  );
  assert.equal(releaseFixture(env), folder);
  const f = fixture(t, { environment: env });
  assert.deepEqual(f.calls[0][1], ["--fixture", folder]);
  assert.equal(f.host.dataDir, path.join(folder, "archive/termix"));
  assert.equal(f.host.smoke, true);
  fs.symlinkSync("/private/tmp", path.join(folder, "archive"));
  assert.throws(() => releaseFixture(env));
});

function failurePromptFixture(t, smoke) {
  let ready, dismiss, f;
  const appReady = new Promise((resolve) => {
    ready = resolve;
  });
  const dialogDismissed = new Promise((resolve) => {
    dismiss = resolve;
  });
  const events = [],
    dialogs = [];
  let continued = 0;
  const app = {
    getPath: () => "/private/tmp/fixture-app-data",
    whenReady: () => appReady,
    quit: () => events.push("quit"),
    commandLine: { appendSwitch: () => {} },
  };
  const dialog = {
    showMessageBox: (options) => {
      dialogs.push(JSON.parse(JSON.stringify(options)));
      events.push("dialog");
      return dialogDismissed;
    },
  };
  const original = execFileSync("git", ["show", "HEAD:electron/main.cjs"], {
    cwd: path.join(__dirname, "../../.runtime/termix"),
    encoding: "utf8",
  });
  const fixed = patchReleaseMain(original);
  const prefix = fixed.slice(0, fixed.indexOf("const { getUnpackedAppRoot }"));
  const gate = fixed.slice(
    fixed.indexOf("app.whenReady().then(async () => {"),
    fixed.indexOf('  logToFile("=== App ready ===");'),
  );
  vm.runInNewContext(prefix + gate + "startupContinued();\n});", {
    process: {
      env: smoke ? { LM_RELEASE_SMOKE: "1" } : {},
      resourcesPath: "/private/tmp/fixture-release-resources",
    },
    startupContinued: () => {
      continued += 1;
    },
    require: (name) => {
      if (name === "electron") return { app, dialog };
      if (name === "path") return path;
      if (name === "./release-metadata.json")
        return { application_name: "fixture-application" };
      if (name === "./release-host.cjs")
        return {
          createReleaseHost: (options) => {
            f = fixture(t, { app, onFailure: options.onFailure });
            return f.host;
          },
        };
      throw new Error("UNEXPECTED_FIXTURE_REQUIRE");
    },
  });
  return { ...f, ready, dismiss, events, dialogs, continued: () => continued };
}

for (const mode of ["handshake", "runtime"])
  for (const smoke of [false, true])
    test(`the actual release main handles ${mode} failure ${smoke ? "without a smoke dialog" : "with a safe prompt before quitting"}`, async (t) => {
      const f = failurePromptFixture(t, smoke);
      const flush = () => new Promise(setImmediate);
      if (mode === "runtime") {
        f.child.stdout.write(
          JSON.stringify({ ok: true, environment: credentials() }) + "\n",
        );
        f.ready();
        await flush();
        assert.equal(f.continued(), 1);
        f.child.emit("exit", 1);
      } else {
        f.child.stdout.write(
          JSON.stringify({ ok: false, code: "fixture-private-error" }) + "\n",
        );
        await flush();
        assert.deepEqual(f.events, []);
        f.ready();
      }
      await flush();
      if (smoke) {
        assert.deepEqual(f.events, ["quit"]);
        assert.deepEqual(f.dialogs, []);
      } else {
        assert.deepEqual(f.events, ["dialog"]);
        assert.deepEqual(f.dialogs, [
          {
            type: "error",
            title: "本地服务不可用",
            message: "本地服务无法运行，程序将退出。",
            detail:
              "请先退出已运行的本程序，再重试。若问题持续，请检查本机档案权限。",
            buttons: ["退出"],
            noLink: true,
          },
        ]);
        f.dismiss();
        await flush();
        assert.deepEqual(f.events, ["dialog", "quit"]);
      }
      if (mode === "handshake") assert.equal(f.continued(), 0);
    });

test("the isolated production patch preserves app routing, backend identity and ordered cleanup", () => {
  const original = execFileSync("git", ["show", "HEAD:electron/main.cjs"], {
    cwd: path.join(__dirname, "../../.runtime/termix"),
    encoding: "utf8",
  });
  const fixed = patchReleaseMain(original);
  assert.doesNotThrow(() => new vm.Script(fixed));
  assert.match(fixed, /const isDev = false/);
  assert.match(fixed, /VERSION: releaseMetadata.framework.version/);
  assert.match(fixed, /\.\.\.releaseHost.backendEnvironment\(\)/);
  assert.match(
    fixed,
    /app\.whenReady\(\).then\(async \(\) => \{\s*if \(!\(await releaseHost.ready\)\)/,
  );
  assert.match(
    fixed,
    /appProtocol.serveApp\([^]*?path.join\(appRoot, "dist", "ui"\)/,
  );
  assert.match(
    fixed,
    /stopBackendServer\(\).finally\(\(\) => releaseHost.stop\(\)\)/,
  );
  assert.doesNotMatch(fixed, /^  startAppUpdater\(\);/m);
  assert.match(fixed, /const dataDir = releaseHost.dataDir;/);
  assert.match(fixed, /appVersion: releaseMetadata.version/);
  assert.throws(
    () =>
      patchReleaseMain(
        original.replace("VERSION: app.getVersion(),", "VERSION: changed,"),
      ),
    /CONTRACT_CHANGED/,
  );
});

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { attachRendererDiagnostics } = require("../renderer-diagnostics.cjs");

class Contents extends EventEmitter {
  constructor(result = {}) {
    super();
    this.result = result;
    this.calls = [];
  }
  isDestroyed() { return false; }
  isDevToolsOpened() { return false; }
  async executeJavaScript(script, gesture) {
    this.calls.push({ script, gesture });
    return this.result;
  }
}

class Debugger extends EventEmitter {
  constructor(attached = false) {
    super(); this.attached = attached; this.commands = []; this.invocations = []; this.attachCount = 0; this.detachCount = 0;
  }
  isAttached() { return this.attached; }
  attach(version) { assert.equal(version, "1.3"); this.attached = true; this.attachCount += 1; }
  detach() { this.attached = false; this.detachCount += 1; }
  async sendCommand(name, params, sessionId) { this.commands.push(name); this.invocations.push({ name, params, sessionId }); }
}

function fixture(t, result, overrides = {}) {
  const runtime = path.resolve(__dirname, "../../.runtime");
  fs.mkdirSync(runtime, { recursive: true });
  const directory = fs.mkdtempSync(path.join(runtime, "renderer-smoke-diagnostics-"));
  const probeFile = path.join(directory, "probe.json");
  const dataDir = path.join(directory, "archive/termix");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(directory, "fixture.json"), JSON.stringify({ kind: "renderer-smoke", parent_pid: process.pid }));
  const contents = new Contents(result);
  const logs = [];
  const dispose = attachRendererDiagnostics(contents, { probeFile, dataDir, ...overrides, log: (entry) => logs.push(entry) });
  t.after(() => { dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { contents, logs, probeFile, read: () => JSON.parse(fs.readFileSync(probeFile, "utf8")) };
}

async function flush() { await new Promise(setImmediate); }

function networkFixture(t, debuggerApi) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lm-renderer-network-lifecycle-"));
  const probeFile = path.join(directory, "probe.json");
  const contents = new Contents(), logs = [];
  contents.debugger = debuggerApi;
  const dispose = attachRendererDiagnostics(contents, { probeFile, log: entry => logs.push(entry) });
  t.after(() => { dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { logs, probeFile, dispose, read: () => JSON.parse(fs.readFileSync(probeFile, "utf8")) };
}

function deferred() {
  let reject;
  const promise = new Promise((_resolve, rejected) => { reject = rejected; });
  return { promise, reject };
}

const releaseEnvironmentOwners = new WeakSet();
function releaseFixture(t, timeout, populated = false) {
  const names = ["LM_RENDERER_SMOKE", "LM_RELEASE_SMOKE", "LM_RELEASE_SMOKE_TIMEOUT", "LM_RENDERER_BENCHMARK"];
  if (!releaseEnvironmentOwners.has(t)) {
    releaseEnvironmentOwners.add(t);
    const saved = names.map(name => process.env[name]);
    t.after(() => names.forEach((name, index) => {
      if (saved[index] === undefined) delete process.env[name]; else process.env[name] = saved[index];
    }));
  }
  names.forEach((name, index) => process.env[name] = ["true", "1", timeout, "1"][index]);
  const folder = fs.mkdtempSync("/private/tmp/lm-release-smoke-window-");
  fs.chmodSync(folder, 0o700);
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const dataDir = path.join(folder, "archive/termix"), probeFile = path.join(folder, "probe.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(folder, "release-fixture.json"), JSON.stringify({ kind: "linux-manager-release-smoke", version: 1 }));
  if (populated) fs.writeFileSync(path.join(folder, "archive/profiles.json"), '[{"fixture":"populated"}]');
  return { folder, dataDir, probeFile };
}

test("explicit release window observes delayed readiness past the benchmark cap and stops at its bound", { skip: !fs.existsSync("/private/tmp") }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { folder, dataDir, probeFile } = releaseFixture(t, "300");
  const contents = new Contents();
  let ready = false;
  contents.executeJavaScript = async script => {
    contents.calls.push({ script });
    if (script.includes("button.click()")) return false;
    return { rootChildren: 3, workspaceVisible: ready, workspaceReady: ready, requiredPluginsReady: ready,
      titlePresent: ready, versionPresent: ready, onboardingVisible: !ready, loadingVisible: false };
  };
  contents.capturePage = async () => ({ toPNG: () => Buffer.from(ready ? "ready workspace" : "waiting") });
  const dispose = attachRendererDiagnostics(contents, { probeFile, dataDir, appVersion: "0.4.0" });
  t.after(dispose);
  contents.emit("did-finish-load");
  t.mock.timers.tick(180000);
  await flush();
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).afterMs, 180000);
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).workspaceReady, false);
  ready = true;
  t.mock.timers.tick(500);
  await flush();
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).afterMs, 180500);
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).versionPresent, true);
  assert.equal(fs.readFileSync(path.join(folder, "window.png"), "utf8"), "ready workspace");
  t.mock.timers.tick(119500);
  await flush();
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).afterMs, 300000);
  const calls = contents.calls.length;
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(contents.calls.length, calls);
});

test("invalid release timeout values fall back to 30 seconds and populated archives never extend", { skip: !fs.existsSync("/private/tmp") }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const timeout of ["29", "301", "300.0", "private invalid"]) {
    const { dataDir, probeFile } = releaseFixture(t, timeout);
    const contents = new Contents({ rootChildren: 1 });
    const dispose = attachRendererDiagnostics(contents, { probeFile, dataDir });
    contents.emit("did-finish-load");
    t.mock.timers.tick(30000);
    await flush();
    assert.equal(JSON.parse(fs.readFileSync(probeFile)).afterMs, 30000);
    const calls = contents.calls.length;
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(contents.calls.length, calls);
    dispose();
  }
  const { dataDir, probeFile } = releaseFixture(t, "300", true);
  const contents = new Contents({ rootChildren: 1 });
  contents.capturePage = async () => { throw new Error("must not capture populated data"); };
  const dispose = attachRendererDiagnostics(contents, { probeFile, dataDir });
  t.after(dispose);
  contents.emit("did-finish-load");
  t.mock.timers.tick(300000);
  await flush();
  assert.deepEqual(JSON.parse(fs.readFileSync(probeFile)).samples.map(sample => sample.afterMs), [1000, 3000, 8000, 15000]);
  assert.equal(contents.calls.some(({ script }) => script.includes("button.click()")), false);
});

test("expected product version checks both DOM title and brand without returning their text", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { contents, read } = fixture(t, { versionPresent: "private version" }, { appVersion: "0.4.0" });
  contents.emit("did-finish-load");
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(read().versionPresent, false);
  const script = contents.calls[0].script.replace("await import('/source-diagnostics.js')",
    "await Promise.resolve({ requiredPluginsReady: () => true })");
  let brand = "Linux 服务器管理 v0.4.0";
  const document = { title: "linux服务器管理 v0.4.0", body: { textContent: "private page content" },
    getElementById: () => ({ childElementCount: 1 }), querySelector: selector =>
      selector === ".lm-app-brand strong" ? { textContent: brand } : null };
  assert.equal((await vm.runInNewContext(script, { document })).versionPresent, true);
  brand = "Linux 服务器管理 v0.3.13";
  assert.equal((await vm.runInNewContext(script, { document })).versionPresent, false);
  brand = "Linux 服务器管理 v0.4.0";
  document.title = "Termix";
  assert.equal((await vm.runInNewContext(script, { document })).versionPresent, false);
  assert.doesNotMatch(JSON.stringify(read()), /private version|private page content/);
  assert.throws(() => attachRendererDiagnostics(new Contents(), { appVersion: "private invalid" }), /Invalid expected application version/);
});

test("cold release onboarding is reprobed after async completion before the 30-second deadline", { skip: !fs.existsSync("/private/tmp") }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saved = [process.env.LM_RENDERER_SMOKE, process.env.LM_RELEASE_SMOKE];
  process.env.LM_RENDERER_SMOKE = "true";
  process.env.LM_RELEASE_SMOKE = "1";
  t.after(() => ["LM_RENDERER_SMOKE", "LM_RELEASE_SMOKE"].forEach((name, i) => {
    if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i];
  }));
  const folder = fs.mkdtempSync("/private/tmp/lm-release-smoke-async-");
  fs.chmodSync(folder, 0o700);
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const dataDir = path.join(folder, "archive/termix"), probeFile = path.join(folder, "probe.json");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(folder, "release-fixture.json"), JSON.stringify({ kind: "linux-manager-release-smoke", version: 1 }));
  const contents = new Contents();
  let elapsed = 0, finishing = false, ready = false, clicks = 0, captures = 0;
  contents.executeJavaScript = async script => {
    contents.calls.push({ script });
    if (script.includes("button.click()")) {
      if (elapsed >= 8000 && !finishing && !ready) {
        clicks += 1; finishing = true;
        setTimeout(() => { ready = true; }, 750);
      }
      return false;
    }
    return { rootChildren: 3, workspaceVisible: ready, workspaceReady: ready, requiredPluginsReady: true,
      titlePresent: ready, versionPresent: ready, onboardingVisible: elapsed >= 8000 && !ready, loadingVisible: false };
  };
  contents.capturePage = async () => { captures += 1; return { toPNG: () => Buffer.from(ready ? "workspace" : "onboarding") }; };
  const dispose = attachRendererDiagnostics(contents, { probeFile, dataDir, appVersion: "0.4.0" });
  t.after(dispose);
  const tick = async ms => { elapsed += ms; t.mock.timers.tick(ms); await flush(); };
  contents.emit("did-finish-load");
  for (let i = 0; i < 16; i++) await tick(500);
  assert.equal(clicks, 1);
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).workspaceReady, false);
  await tick(1000);
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).workspaceReady, true);
  assert.equal(captures, 0);
  await tick(6000);
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).versionPresent, true);
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).afterMs, 15000);
  assert.equal(fs.readFileSync(path.join(folder, "window.png"), "utf8"), "workspace");
  await tick(500);
  assert.equal(JSON.parse(fs.readFileSync(probeFile)).afterMs, 15500);
  assert.equal(captures, 2);
});

test("ordinary diagnostics contain only fixed codes and numeric metadata", (t) => {
  const contents = new Contents();
  const logs = [];
  const dispose = attachRendererDiagnostics(contents, { log: (entry) => logs.push(entry) });
  t.after(dispose);
  const privateText = "operator@example.invalid password=fictional-password https://fixture.invalid/private?token=fictional-token";
  contents.emit("console-message", { level: "info", message: privateText });
  contents.emit("console-message", { level: "error", message: privateText, sourceId: privateText });
  contents.emit("console-message", {}, 3, privateText, 99, privateText);
  contents.emit("preload-error", {}, "/fictional/private/key.js", new Error(privateText));
  contents.emit("did-fail-load", {}, -102, privateText, "https://fixture.invalid", true);
  contents.emit("render-process-gone", {}, { reason: privateText, exitCode: 7 });
  assert.deepEqual(logs.map((entry) => entry.code), ["CONSOLE_ERROR", "CONSOLE_ERROR", "PRELOAD_ERROR", "LOAD_FAILED", "RENDER_PROCESS_GONE"]);
  const text = JSON.stringify(logs);
  for (const secret of ["operator", "fictional-password", "fictional-token", "fixture.invalid", "/fictional", "sourceId", "stack"])
    assert.equal(text.includes(secret), false, secret);
  assert.equal(logs[4].reason, "unknown");
  assert.equal(logs[4].errors, 5);
  assert.equal(contents.calls.length, 0);
});

test("module failure preserves a useful export name without URL, credentials or stack", (t) => {
  const { contents, logs, read, probeFile } = fixture(t);
  const raw = "Uncaught SyntaxError: The requested module 'https://operator:fictional-password@203.0.113.7/src/private.js?token=fictional-token#secret' does not provide an export named 'useShell'\n at /fictional/private/file.js:1";
  contents.emit("console-message", { level: "error", message: raw });
  const record = read();
  assert.deepEqual(record.firstModuleError, { code: "MODULE_EXPORT_MISSING", message: "Requested module does not provide export 'useShell'" });
  contents.emit("console-message", { level: "error", message: "Uncaught TypeError: bridge.connect is not a function" });
  assert.equal(read().firstModuleError.code, "MODULE_EXPORT_MISSING");
  const text = fs.readFileSync(probeFile, "utf8");
  for (const secret of ["203.0.113.7", "operator", "fictional-password", "fictional-token", "/fictional", "https:", "stack"])
    assert.equal(text.includes(secret), false, secret);
  assert.equal(JSON.stringify(logs).includes("useShell"), false);
  assert.equal(fs.statSync(probeFile).mode & 0o777, 0o600);
});

test("reference and type errors retain bounded identifiers rather than arbitrary text", (t) => {
  for (const [input, expected] of [
    ["Uncaught ReferenceError: workspace is not defined at https://fixture.invalid/token", "ReferenceError: 'workspace' is not defined"],
    ["Uncaught TypeError: Cannot read properties of undefined (reading 'tabs') user=private", "TypeError: cannot read 'tabs' from undefined"],
    ["Uncaught TypeError: shell.openTab is not a function password=private", "TypeError: 'shell.openTab' is not a function"],
  ]) {
    const { contents, read } = fixture(t);
    contents.emit("console-message", { level: "error", message: input });
    assert.equal(read().firstModuleError.message, expected);
    assert.equal(JSON.stringify(read()).includes("private"), false);
    assert.equal(JSON.stringify(read()).includes("fixture.invalid"), false);
  }
});

test("activation timeout and missing frame token retain only fixed diagnostics", (t) => {
  for (const [message, expected] of [
    ["[plugins] fixture failed to start Error: activate() did not finish within 20s http://private.invalid?token=private",
      { code: "PLUGIN_ACTIVATION_TIMEOUT", message: "Plugin activation did not finish within 20s" }],
    ["Error: No frame token account=private-account",
      { code: "FRAME_AUTH_MISSING", message: "No frame token" }],
  ]) {
    const { contents, read } = fixture(t);
    contents.emit("console-message", { level: "error", message });
    assert.deepEqual(read().firstModuleError, expected);
    assert.equal(read().startupFailures, 1);
    assert.doesNotMatch(JSON.stringify(read()), /private|token=/);
  }
});

test("console errors are attributed by frame identity while main-frame loader failures remain errors", (t) => {
  const { contents, logs, read } = fixture(t);
  contents.mainFrame = {};
  const child = {};
  contents.emit("console-message", { level: "error", frame: child, message: "Not available to plugin views" });
  assert.equal(read().errors, 0);
  assert.equal(read().frameErrors, 1);
  contents.emit("console-message", { level: "error", frame: child, message: "Uncaught TypeError: frame code failed" });
  assert.equal(read().errors, 0);
  assert.equal(read().firstModuleError, undefined);
  assert.equal(read().firstFrameModuleError.code, "JS_TYPE_ERROR");
  contents.emit("console-message", { level: "error", frame: contents.mainFrame, message: "Not available to plugin views" });
  contents.emit("console-message", { level: "error", frame: contents.mainFrame,
    message: "[plugins] fixture failed to start TypeError: Failed to fetch dynamically imported module: http://fixture.invalid/private" });
  assert.equal(read().errors, 2);
  assert.equal(read().frameErrors, 2);
  assert.equal(read().startupFailures, 1);
  assert.equal(read().firstModuleError.code, "MODULE_FETCH_FAILED");
  assert.deepEqual(logs.map((entry) => entry.code), ["FRAME_CONSOLE_ERROR", "FRAME_CONSOLE_ERROR", "CONSOLE_ERROR", "CONSOLE_ERROR"]);
  assert.doesNotMatch(JSON.stringify({ result: read(), logs }), /fixture\.invalid|Not available/);
});

test("startup failures count positive module/plugin/lifecycle failures while retaining ordinary API console errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { contents, read } = fixture(t);
  for (const message of ["AxiosError: REGISTRY_UNREACHABLE ERR_BAD_RESPONSE", "AxiosError: ERR_BAD_REQUEST 404 nothing to update",
    "Failed to load resource: the server responded with a status of 502"]) {
    contents.emit("console-message", { level: "error", message });
  }
  assert.equal(read().errors, 3);
  assert.equal(read().startupFailures, 0);
  for (const message of [
    "The requested module does not provide an export named 'start'",
    "Uncaught ReferenceError: workspace is not defined",
    "Refused to load a script because it violates the following Content Security Policy directive",
    "[plugins] fixture failed to start Error: activation timed out",
  ]) contents.emit("console-message", { level: "error", message });
  contents.emit("preload-error", {}, "/fictional/preload.js", new Error("fixture"));
  contents.emit("did-fail-load", {}, -102, "fixture", "http://fixture.invalid", true);
  contents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 1 });
  assert.equal(read().startupFailures, 7);
  contents.executeJavaScript = async () => { throw new Error("private probe exception"); };
  contents.emit("did-finish-load");
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(read().errors, 11);
  assert.equal(read().startupFailures, 8);
  assert.doesNotMatch(JSON.stringify(read()), /private probe|fictional|fixture\.invalid/);
});

test("probes run at 1, 3, 8 and 15 seconds and project results onto safe scalar fields", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { contents, read } = fixture(t, { rootChildren: 2, workspaceVisible: true, titlePresent: true,
    workspaceReady: true, requiredPluginsReady: true,
    onboardingVisible: true, loadingVisible: true,
    password: "fictional-secret", domText: "operator https://fixture.invalid/private", rootHtml: "<div>private</div>" });
  contents.emit("did-finish-load");
  assert.equal(contents.calls.length, 0);
  t.mock.timers.tick(999);
  await flush();
  assert.equal(contents.calls.length, 0);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(read().rootChildren, 2);
  assert.equal(read().workspaceVisible, true);
  assert.equal(read().workspaceReady, true);
  assert.equal(read().requiredPluginsReady, true);
  assert.equal(read().onboardingVisible, true);
  assert.equal(read().loadingVisible, true);
  assert.equal(read().probeCompleted, true);
  t.mock.timers.tick(14000);
  await flush();
  assert.deepEqual(read().samples.map((sample) => sample.afterMs), [1000, 3000, 8000, 15000]);
  assert.equal(contents.calls.length, 4);
  for (const { script, gesture } of contents.calls) {
    assert.equal(gesture, false);
    assert.ok(script.includes(".lm-workspace") && script.includes(".lm-servers"));
    assert.ok(script.includes("Termix setup") && script.includes("Termix 设置") && script.includes("Termix 設定"));
    assert.doesNotMatch(script, /(?:fetch\(|XMLHttpRequest|localStorage|\.cookie|\.click\(|\.submit\(|\.innerHTML|\.outerHTML)/);
  }
  assert.doesNotMatch(JSON.stringify(read()), /fictional-secret|operator|fixture\.invalid|domText|rootHtml/);
});

test("malformed renderer result cannot inject content or non-finite counts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { contents, read } = fixture(t, { rootChildren: NaN, workspaceVisible: "operator", titlePresent: {},
    workspaceReady: "operator", requiredPluginsReady: {},
    onboardingVisible: "operator", loadingVisible: {}, arbitrary: "secret" });
  contents.emit("did-finish-load");
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(read().rootChildren, 0);
  assert.equal(read().workspaceVisible, false);
  assert.equal(read().workspaceReady, false);
  assert.equal(read().requiredPluginsReady, false);
  assert.equal(read().titlePresent, false);
  assert.equal(read().onboardingVisible, false);
  assert.equal(read().loadingVisible, false);
  assert.doesNotMatch(JSON.stringify(read()), /operator|secret|arbitrary/);
});

test("readiness reads the loaded plugin store and bootstrap marker without returning plugin or API data", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { contents } = fixture(t);
  contents.emit("did-finish-load");
  t.mock.timers.tick(1000);
  await flush();
  const script = contents.calls[0].script;
  const importExpression = "await import('/src/ui/plugin-host/plugin-store.ts')";
  assert.ok(script.includes(importExpression));
  const probe = script.replace(importExpression, "await Promise.resolve({ getPluginStoreState: () => fixtureStore })");
  const ids = [...require("../upstream.json").plugins, "local-linux-manager"];
  const records = new Map(ids.map((id) => [id, { summary: { id, enabled: true, frontend: true,
    contributes: null, address: "private-address" }, frontend: "active" }]));
  records.get("classic-themes").summary.frontend = false;
  records.get("classic-themes").frontend = "none";
  records.get("local-linux-manager").summary.contributes = { layouts: [{ id: "linux-manager" }] };
  const workspace = { dataset: { ready: "true" }, getBoundingClientRect: () => ({ width: 800, height: 600 }) };
  const document = { title: "linux服务器管理", body: { textContent: "PRIVATE_DOM_TEXT" },
    getElementById: () => ({ childElementCount: 2 }), querySelector: (selector) =>
      selector === ".lm-workspace" ? workspace : selector === ".lm-servers" || selector.includes("/src/main.tsx") ? {} : null };
  const fixtureStore = { loaded: true, settled: true, records };
  const run = () => vm.runInNewContext(probe, { document, fixtureStore });
  let result = await run();
  assert.equal(result.workspaceReady, true);
  assert.equal(result.requiredPluginsReady, true);
  workspace.dataset.ready = "false";
  assert.equal((await run()).workspaceReady, false);
  workspace.dataset.ready = "true";
  records.get("ssh-terminal").frontend = "inactive";
  assert.equal((await run()).requiredPluginsReady, false);
  records.get("ssh-terminal").frontend = "active";
  records.get("local-linux-manager").frontend = "inactive";
  assert.equal((await run()).requiredPluginsReady, false);
  records.get("local-linux-manager").frontend = "active";
  records.get("snippets").summary.enabled = false;
  assert.equal((await run()).requiredPluginsReady, false);
  records.get("snippets").summary.enabled = true;
  records.set("extra", { summary: { id: "extra", enabled: true, frontend: true }, frontend: "failed" });
  assert.equal((await run()).requiredPluginsReady, false);
  records.delete("extra");
  records.delete("file-manager");
  assert.equal((await run()).requiredPluginsReady, false);
  result = await vm.runInNewContext(script.replace(importExpression, "await Promise.reject(new Error('PRIVATE_IMPORT_ERROR'))"), { document });
  assert.equal(result.requiredPluginsReady, false);
  assert.doesNotMatch(JSON.stringify(result), /private-address|PRIVATE_|records|summary|pluginId|error/);
  assert.equal(Object.values(result).every((value) => typeof value === "boolean" || typeof value === "number"), true);
});

test("native window capture requires both smoke mode and an explicit probe and starts at 15 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = process.env.LM_RENDERER_SMOKE;
  t.after(() => {
    if (previous === undefined) delete process.env.LM_RENDERER_SMOKE;
    else process.env.LM_RENDERER_SMOKE = previous;
  });
  process.env.LM_RENDERER_SMOKE = "true";
  const ordinary = new Contents();
  ordinary.capturePage = async () => { throw new Error("ordinary capture must never run"); };
  const dispose = attachRendererDiagnostics(ordinary);
  t.after(dispose);
  ordinary.emit("did-finish-load");

  for (const enabled of [false, true]) {
    if (enabled) process.env.LM_RENDERER_SMOKE = "true";
    else delete process.env.LM_RENDERER_SMOKE;
    const { contents, logs, probeFile } = fixture(t, { rootChildren: 1 });
    let captures = 0;
    contents.capturePage = async () => { captures += 1; return { toPNG: () => Buffer.from("fixture-native-image") }; };
    const screenshot = path.join(path.dirname(probeFile), "window.png");
    contents.emit("did-finish-load");
    t.mock.timers.tick(14999);
    await flush();
    assert.equal(captures, 0);
    assert.equal(fs.existsSync(screenshot), false);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(captures, enabled ? 1 : 0);
    assert.equal(fs.existsSync(screenshot), enabled);
    if (enabled) {
      assert.equal(fs.statSync(screenshot).mode & 0o777, 0o600);
      assert.equal(fs.readFileSync(screenshot, "utf8"), "fixture-native-image");
      t.mock.timers.tick(15000);
      await flush();
      assert.equal(captures, 2);
    }
    assert.equal(logs.length, 0);
    assert.doesNotMatch(fs.readFileSync(probeFile, "utf8"), /fixture-native-image|window\.png|lm-renderer-diagnostics/);
  }
});

test("only the explicit smoke fixture advances the known onboarding footer and receives a 30-second sample", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previous = process.env.LM_RENDERER_SMOKE;
  t.after(() => {
    if (previous === undefined) delete process.env.LM_RENDERER_SMOKE;
    else process.env.LM_RENDERER_SMOKE = previous;
  });
  for (const enabled of [false, true]) {
    if (enabled) process.env.LM_RENDERER_SMOKE = "true";
    else delete process.env.LM_RENDERER_SMOKE;
    const { contents, read } = fixture(t, { rootChildren: 1, onboardingVisible: true });
    contents.emit("did-finish-load");
    t.mock.timers.tick(30000);
    await flush();
    const advances = contents.calls.filter(({ script }) => script.includes("button.click()"));
    assert.equal(advances.length, enabled ? 4 : 0);
    assert.deepEqual(read().samples.map(({ afterMs }) => afterMs), enabled
      ? [1000, 3000, 8000, 15000, 30000] : [1000, 3000, 8000, 15000]);
    if (!enabled) continue;
    const script = advances[0].script;
    assert.doesNotMatch(script, /fetch\(|XMLHttpRequest|localStorage|\.cookie|submit\(|innerHTML|outerHTML/);
    let buttons = [];
    const clicked = [];
    const button = (label, disabled = false) => ({ textContent: label, disabled,
      getAttribute: () => null, getBoundingClientRect: () => ({ width: 50, height: 20 }),
      click: () => clicked.push(label) });
    const document = { querySelector: (selector) => {
      assert.match(selector, /aria-label="Termix setup"/);
      assert.match(selector, /aria-label="Termix 设置"/);
      assert.match(selector, /aria-label="Termix 設定"/);
      return { firstElementChild: { lastElementChild: { querySelectorAll: (selector) => {
        assert.equal(selector, "button"); return buttons;
      } } } };
    } };
    buttons = [button("删除服务器"), button("Next"), button("Skip setup")];
    assert.equal(vm.runInNewContext(script, { document }), true);
    assert.deepEqual(clicked, ["Skip setup"]);
    clicked.length = 0;
    buttons = [button("跳过设置", true), button("下一步")];
    assert.equal(vm.runInNewContext(script, { document }), true);
    assert.deepEqual(clicked, ["下一步"]);
    clicked.length = 0;
    buttons = [button("删除服务器")];
    assert.equal(vm.runInNewContext(script, { document }), false);
    assert.deepEqual(clicked, []);
    assert.equal(vm.runInNewContext(script, { document: { querySelector: () => null } }), false);
  }
});

test("explicit smoke benchmark samples every 250ms, bounds history and advances onboarding only at its four milestones", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previousSmoke = process.env.LM_RENDERER_SMOKE;
  const previousBenchmark = process.env.LM_RENDERER_BENCHMARK;
  t.after(() => {
    if (previousSmoke === undefined) delete process.env.LM_RENDERER_SMOKE;
    else process.env.LM_RENDERER_SMOKE = previousSmoke;
    if (previousBenchmark === undefined) delete process.env.LM_RENDERER_BENCHMARK;
    else process.env.LM_RENDERER_BENCHMARK = previousBenchmark;
  });
  process.env.LM_RENDERER_SMOKE = "true";
  process.env.LM_RENDERER_BENCHMARK = "1";
  const { contents, read, probeFile } = fixture(t, { rootChildren: 1, workspaceVisible: true });
  let captures = 0;
  contents.capturePage = async () => { captures += 1; return { toPNG: () => Buffer.from("benchmark-fixture-image") }; };
  const samples = () => contents.calls.filter(({ script }) => script.includes(".lm-workspace"));
  const advances = () => contents.calls.filter(({ script }) => script.includes("button.click()"));
  const tick = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  contents.emit("did-finish-load");
  await tick(249);
  assert.equal(contents.calls.length, 0);
  assert.equal(fs.existsSync(probeFile), false);
  await tick(1);
  assert.equal(samples().length, 1);
  assert.equal(read().afterMs, 250);
  assert.equal(advances().length, 0);
  await tick(250);
  assert.equal(samples().length, 2);
  assert.deepEqual(read().samples.map(({ afterMs }) => afterMs), [250, 500]);
  await tick(2250);
  assert.equal(samples().length, 11);
  assert.equal(advances().length, 0);
  await tick(250);
  assert.equal(samples().length, 12);
  assert.equal(advances().length, 1);
  await tick(4750);
  assert.equal(samples().length, 31);
  assert.equal(advances().length, 1);
  assert.equal(read().samples.length, 16);
  assert.equal(read().samples[0].afterMs, 4000);
  await tick(250);
  assert.equal(advances().length, 2);
  await tick(6750);
  assert.equal(samples().length, 59);
  assert.equal(advances().length, 2);
  assert.equal(captures, 0);
  await tick(250);
  assert.equal(advances().length, 3);
  assert.equal(captures, 1);
  await tick(14750);
  assert.equal(samples().length, 119);
  assert.equal(advances().length, 3);
  assert.equal(captures, 1);
  await tick(250);
  assert.equal(advances().length, 4);
  assert.equal(captures, 2);
  await tick(60000);
  assert.equal(samples().length, 360);
  assert.equal(advances().length, 4);
  assert.equal(captures, 2);
  assert.deepEqual(read().samples.map(({ afterMs }) => afterMs),
    Array.from({ length: 16 }, (_, index) => 86250 + index * 250));
  assert.equal(read().afterMs, 90000);
  await tick(250);
  assert.equal(samples().length, 360);
  assert.equal(contents.calls.every(({ gesture }) => gesture === false), true);
  assert.doesNotMatch(fs.readFileSync(probeFile, "utf8"), /benchmark-fixture-image|window\.png|lm-renderer-diagnostics/);
});

test("benchmark flag alone never enables fast probes, onboarding or captures outside the complete smoke fixture", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const previousSmoke = process.env.LM_RENDERER_SMOKE;
  const previousBenchmark = process.env.LM_RENDERER_BENCHMARK;
  t.after(() => {
    if (previousSmoke === undefined) delete process.env.LM_RENDERER_SMOKE;
    else process.env.LM_RENDERER_SMOKE = previousSmoke;
    if (previousBenchmark === undefined) delete process.env.LM_RENDERER_BENCHMARK;
    else process.env.LM_RENDERER_BENCHMARK = previousBenchmark;
  });
  process.env.LM_RENDERER_BENCHMARK = "1";
  for (const smoke of [undefined, "false", "1"]) {
    if (smoke === undefined) delete process.env.LM_RENDERER_SMOKE;
    else process.env.LM_RENDERER_SMOKE = smoke;
    const { contents, read } = fixture(t, { rootChildren: 1 });
    let captures = 0;
    contents.capturePage = async () => { captures += 1; throw new Error("must not capture ordinary probes"); };
    contents.emit("did-finish-load");
    t.mock.timers.tick(999);
    await flush();
    assert.equal(contents.calls.length, 0);
    t.mock.timers.tick(89001);
    await flush();
    assert.equal(contents.calls.length, 4);
    assert.deepEqual(read().samples.map(({ afterMs }) => afterMs), [1000, 3000, 8000, 15000]);
    assert.equal(captures, 0);
    assert.equal(contents.calls.some(({ script }) => script.includes("button.click()")), false);
  }
  process.env.LM_RENDERER_SMOKE = "true";
  for (const benchmark of [undefined, "true", "0"]) {
    if (benchmark === undefined) delete process.env.LM_RENDERER_BENCHMARK;
    else process.env.LM_RENDERER_BENCHMARK = benchmark;
    const { contents, read } = fixture(t, { rootChildren: 1 });
    let ordinarySmokeCaptures = 0;
    contents.capturePage = async () => {
      ordinarySmokeCaptures += 1;
      return { toPNG: () => Buffer.from("ordinary-smoke-fixture-image") };
    };
    contents.emit("did-finish-load");
    t.mock.timers.tick(999);
    await flush();
    assert.equal(contents.calls.length, 0);
    t.mock.timers.tick(89001);
    await flush();
    assert.deepEqual(read().samples.map(({ afterMs }) => afterMs), [1000, 3000, 8000, 15000, 30000]);
    assert.equal(contents.calls.filter(({ script }) => script.includes(".lm-workspace")).length, 5);
    assert.equal(contents.calls.filter(({ script }) => script.includes("button.click()")).length, 4);
    assert.equal(ordinarySmokeCaptures, 2);
  }
  process.env.LM_RENDERER_BENCHMARK = "1";
  const ordinary = new Contents();
  let captures = 0;
  ordinary.capturePage = async () => { captures += 1; throw new Error("must not capture without an explicit probe"); };
  const dispose = attachRendererDiagnostics(ordinary);
  t.after(dispose);
  ordinary.emit("did-finish-load");
  t.mock.timers.tick(90000);
  await flush();
  assert.equal(ordinary.calls.length, 0);
  assert.equal(captures, 0);
  assert.throws(() => attachRendererDiagnostics(new Contents(), { probeFile: "relative-benchmark.json" }), /absolute local path/);
});

test("a real archive cannot inherit fixture navigation, screenshots, raw console or fast probes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const keys = ["LM_RENDERER_SMOKE", "LM_RENDERER_INTERACTION", "LM_RENDERER_BENCHMARK"];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, index) => {
    if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
  }));
  keys.forEach(key => process.env[key] = key === "LM_RENDERER_SMOKE" ? "true" : "1");
  const { contents, probeFile, read } = fixture(t, {}, { dataDir: os.tmpdir() });
  let captures = 0;
  contents.capturePage = async () => { captures += 1; throw new Error("must not capture"); };
  contents.emit("console-message", { level: "error", message: "private fixture value" });
  contents.emit("did-finish-load");
  t.mock.timers.tick(90000);
  await flush();
  assert.equal(captures, 0);
  assert.equal(fs.existsSync(path.join(path.dirname(probeFile), "console.log")), false);
  assert.deepEqual(read().samples.map(sample => sample.afterMs), [1000, 3000, 8000, 15000]);
  assert.equal(contents.calls.some(({ script }) => script.includes("button.click()")), false);
  assert.doesNotMatch(JSON.stringify(read()), /private fixture value/);
});

test("interaction navigation requires the explicit smoke fixture and interaction flag", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saved = [process.env.LM_RENDERER_SMOKE, process.env.LM_RENDERER_INTERACTION];
  t.after(() => {
    ["LM_RENDERER_SMOKE", "LM_RENDERER_INTERACTION"].forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
    });
  });
  for (const [smoke, interaction] of [["false", "1"], ["true", "0"], ["true", "1"]]) {
    process.env.LM_RENDERER_SMOKE = smoke;
    process.env.LM_RENDERER_INTERACTION = interaction;
    const { contents } = fixture(t, { workspaceReady: true, requiredPluginsReady: true, onboardingVisible: false });
    contents.emit("did-finish-load");
    t.mock.timers.tick(1000);
    await flush();
    assert.equal(contents.calls.filter(({ script }) => script.includes("const routes =")).length, 0);
  }
  const runtime = path.resolve(__dirname, "../../.runtime");
  fs.mkdirSync(runtime, { recursive: true });
  const directory = fs.mkdtempSync(path.join(runtime, "renderer-smoke-diagnostics-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, "fixture.json"), JSON.stringify({ kind: "renderer-smoke", parent_pid: process.pid }));
  fs.writeFileSync(path.join(directory, "benchmark.json"), JSON.stringify({ kind: "startup-benchmark", version: 1 }));
  const dataDir = path.join(directory, "archive/termix");
  fs.mkdirSync(dataDir, { recursive: true });
  const contents = new Contents({ workspaceReady: true, requiredPluginsReady: true, onboardingVisible: false });
  t.after(attachRendererDiagnostics(contents, { probeFile: path.join(directory, "probe.json"), dataDir }));
  contents.emit("did-finish-load");
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(contents.calls.filter(({ script }) => script.includes("const routes =")).length, 1);
});

test("destroyed contents and disposal cancel probes without navigation or shutdown", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { contents, probeFile } = fixture(t, { rootChildren: 1 });
  contents.emit("did-finish-load");
  contents.emit("destroyed");
  t.mock.timers.tick(15000);
  await flush();
  assert.equal(contents.calls.length, 0);
  assert.equal(fs.existsSync(probeFile), false);
  for (const name of ["console-message", "preload-error", "did-fail-load", "render-process-gone", "did-finish-load", "destroyed"])
    assert.equal(contents.listenerCount(name), 0);
});

test("diagnostic write errors cannot disclose paths or break rendering", (t) => {
  const contents = new Contents();
  const logs = [];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lm-renderer-refused-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const dispose = attachRendererDiagnostics(contents, { probeFile: path.join(directory, "missing", "private.json"), log: (entry) => logs.push(entry) });
  t.after(dispose);
  assert.doesNotThrow(() => contents.emit("console-message", { level: "error", message: "private diagnostic text" }));
  assert.equal(logs[1].code, "PROBE_WRITE_FAILED");
  assert.doesNotMatch(JSON.stringify(logs), /private|missing|lm-renderer/);
});

test("probe target must be an explicit absolute path", () => {
  assert.throws(() => attachRendererDiagnostics(new Contents(), { probeFile: "relative.json" }), /absolute local path/);
});

test("network diagnostics are opt-in and never take an existing debugger session", (t) => {
  for (const enabled of [false, true]) {
    const contents = new Contents();
    const debuggerApi = new Debugger(enabled);
    contents.debugger = debuggerApi;
    const dispose = attachRendererDiagnostics(contents, enabled ? { probeFile: path.join(os.tmpdir(), "not-written-probe.json") } : {});
    dispose();
    assert.equal(debuggerApi.attachCount, 0);
    assert.equal(debuggerApi.detachCount, 0);
    assert.deepEqual(debuggerApi.commands, []);
  }
});

test("network capture contains only module categories, status and safe failure enums", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lm-renderer-network-"));
  const probeFile = path.join(directory, "probe.json");
  const contents = new Contents();
  const debuggerApi = new Debugger();
  contents.debugger = debuggerApi;
  const dispose = attachRendererDiagnostics(contents, { probeFile });
  t.after(() => { dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  const event = (method, params) => debuggerApi.emit("message", {}, method, params);
  const moduleUrl = "http://localhost:30001/plugin-assets/local-linux-manager/frontend.js?token=fictional-private-token";
  event("Network.requestWillBeSent", { requestId: "request-private-id", request: { url: moduleUrl,
    headers: { Authorization: "Bearer private-authorization" }, postData: "private-body" } });
  event("Network.responseReceived", { requestId: "request-private-id", type: "Script",
    response: { url: moduleUrl, status: 200, headers: { Cookie: "private-cookie" }, body: "private-response" } });
  event("Network.loadingFailed", { requestId: "request-private-id", type: "Script", errorText: "net::ERR_BLOCKED_BY_RESPONSE",
    blockedReason: "corp-not-same-origin", corsErrorStatus: { corsError: "AllowOriginMismatch", failedParameter: "private-origin" } });
  event("Network.requestWillBeSent", { requestId: "shared", request: { url: "http://127.0.0.1:5173/@id/__x00__termix-shared:react" } });
  event("Network.loadingFailed", { requestId: "shared", type: "Script", errorText: "private-account-error",
    blockedReason: "private-account", corsErrorStatus: { corsError: "private-account" } });
  event("Network.responseReceived", { requestId: "core", type: "Stylesheet", response: { url: "http://[::1]:5173/src/ui/index.css", status: 404 } });
  const result = JSON.parse(fs.readFileSync(probeFile, "utf8"));
  assert.deepEqual(result.network, [
    { code: "NETWORK_RESPONSE", resource: "plugin-bundle", type: "Script", status: 200 },
    { code: "NETWORK_LOADING_FAILED", resource: "plugin-bundle", type: "Script", error: "ERR_BLOCKED_BY_RESPONSE", blockedReason: "corp-not-same-origin", corsError: "AllowOriginMismatch" },
    { code: "NETWORK_LOADING_FAILED", resource: "shared-module", type: "Script", error: "NETWORK_FAILED", blockedReason: "unknown", corsError: "unknown" },
    { code: "NETWORK_RESPONSE", resource: "core-module", type: "Stylesheet", status: 404 },
  ]);
  assert.deepEqual(debuggerApi.commands, ["Network.enable", "Target.setAutoAttach"]);
  assert.doesNotMatch(JSON.stringify(result), /localhost|127\.0\.0\.1|\[::1\]|30001|private|frontend\.js|headers|body|requestId|plugin-assets/);
  assert.equal(fs.statSync(probeFile).mode & 0o777, 0o600);
  dispose();
  assert.equal(debuggerApi.detachCount, 1);
  assert.equal(debuggerApi.listenerCount("message"), 0);
});

test("network capture excludes business APIs, non-loopback resources and credential-bearing URLs", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lm-renderer-network-ignore-"));
  const probeFile = path.join(directory, "probe.json");
  const contents = new Contents();
  contents.debugger = new Debugger();
  const dispose = attachRendererDiagnostics(contents, { probeFile });
  t.after(() => { dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  for (const url of ["http://localhost:30001/plugin-api/local-linux-manager/rpc", "http://localhost:30001/users/me",
    "https://example.invalid/src/main.js", "file:///fictional/private/main.js", "http://private:secret@localhost:30001/plugin-assets/local-linux-manager/frontend.js"]) {
    contents.debugger.emit("message", {}, "Network.requestWillBeSent", { requestId: url, request: { url } });
    contents.debugger.emit("message", {}, "Network.responseReceived", { requestId: url, type: "Script", response: { url, status: 500 } });
    contents.debugger.emit("message", {}, "Network.loadingFailed", { requestId: url, type: "Script", errorText: "net::ERR_FAILED" });
  }
  assert.equal(fs.existsSync(probeFile), false);
});

test("a debugger detached by the user is not detached again on cleanup", (t) => {
  const contents = new Contents();
  contents.debugger = new Debugger();
  const dispose = attachRendererDiagnostics(contents, { probeFile: path.join(os.tmpdir(), "not-written-probe.json") });
  contents.debugger.emit("detach", {}, "replaced_with_devtools");
  dispose();
  assert.equal(contents.debugger.detachCount, 0);
  assert.equal(contents.debugger.invocations.filter(({ name }) => name === "Target.setAutoAttach").length, 1);
});

test("a late iframe enable failure cannot poison a detached or replacement session", async (t) => {
  const debuggerApi = new Debugger(), pending = [];
  const sendCommand = debuggerApi.sendCommand.bind(debuggerApi);
  debuggerApi.sendCommand = (name, params, sessionId) => {
    const result = sendCommand(name, params, sessionId);
    if (name !== "Network.enable" || !sessionId) return result;
    const command = deferred();
    pending.push(command);
    return command.promise;
  };
  const { logs, probeFile, read } = networkFixture(t, debuggerApi);
  const attach = () => debuggerApi.emit("message", {}, "Target.attachedToTarget", {
    sessionId: "fictional-private-session", targetInfo: { type: "iframe" } });
  attach();
  debuggerApi.emit("message", {}, "Target.detachedFromTarget", { sessionId: "fictional-private-session" });
  attach();
  pending[0].reject(new Error("Session with given id not found. fictional-private-details"));
  await flush();
  assert.deepEqual(logs, []);
  assert.equal(fs.existsSync(probeFile), false);
  // Even a 'session closed' error is fatal while that session is still active.
  pending[1].reject(new Error("Session with given id not found. fictional-private-details"));
  await flush();
  assert.equal(read().startupFailures, 1);
  assert.deepEqual(read().firstNetworkProbeError, { stage: "iframe-network", reason: "session-closed" });
  assert.deepEqual(logs[0], { code: "PROBE_NETWORK_UNAVAILABLE", errors: 1, frameErrors: 0, startupFailures: 1,
    stage: "iframe-network", reason: "session-closed" });
  assert.doesNotMatch(JSON.stringify({ logs, state: read() }), /fictional-private|sessionId|message|stack/);
});

test("ending the debugger session discards only iframe failures, and disposal discards pending diagnostics", async (t) => {
  for (const disposed of [false, true]) {
    const debuggerApi = new Debugger(), main = deferred(), iframe = deferred();
    debuggerApi.sendCommand = (name, _params, sessionId) => name === "Network.enable"
      ? (sessionId ? iframe.promise : main.promise) : Promise.resolve();
    const { logs, probeFile, read, dispose } = networkFixture(t, debuggerApi);
    debuggerApi.emit("message", {}, "Target.attachedToTarget", { sessionId: "private-session", targetInfo: { type: "iframe" } });
    if (disposed) dispose();
    else debuggerApi.emit("detach", {}, "target_closed");
    iframe.reject(new Error("Target closed. fictional-private-details"));
    main.reject(new Error("Debugger is detached. fictional-private-details"));
    await flush();
    if (disposed) {
      assert.deepEqual(logs, []);
      assert.equal(fs.existsSync(probeFile), false);
    } else {
      assert.equal(read().startupFailures, 1);
      assert.equal(logs.length, 1);
      assert.deepEqual(read().firstNetworkProbeError, { stage: "main-network", reason: "debugger-detached" });
    }
  }
});

test("network probe failures retain their exact fixed stage for synchronous and asynchronous errors", async (t) => {
  for (const [stage, synchronous] of [["attach", true], ["main-network", true], ["main-network", false],
    ["auto-attach", true], ["auto-attach", false], ["iframe-network", true], ["iframe-network", false]]) {
    const debuggerApi = new Debugger();
    const failure = new Error("Protocol error: fictional-private-details https://example.invalid/private");
    if (stage === "attach") debuggerApi.attach = () => { throw failure; };
    debuggerApi.sendCommand = (name, _params, sessionId) => {
      const matches = stage === "main-network" ? name === "Network.enable" && !sessionId
        : stage === "auto-attach" ? name === "Target.setAutoAttach" : stage === "iframe-network" && Boolean(sessionId);
      if (!matches) return Promise.resolve();
      if (synchronous) throw failure;
      return Promise.reject(failure);
    };
    const { logs, read, dispose } = networkFixture(t, debuggerApi);
    if (stage === "iframe-network") debuggerApi.emit("message", {}, "Target.attachedToTarget", {
      sessionId: "private-session", targetInfo: { type: "iframe" } });
    await flush();
    assert.equal(read().startupFailures, 1, `${stage} ${synchronous}`);
    assert.deepEqual(read().firstNetworkProbeError, { stage, reason: "protocol-error" });
    assert.equal(logs[0].stage, stage);
    assert.doesNotMatch(JSON.stringify({ logs, state: read() }), /fictional-private|example\.invalid|https:|stack|message/);
    dispose();
  }
});

test("network probe reasons expose only fixed classifications, including unreadable errors", async (t) => {
  for (const [failure, reason] of [
    [new Error("Session with given id not found. private-detail"), "session-closed"],
    [new Error("Target was closed: private-detail"), "target-closed"],
    [new Error("Debugger has been detached: private-detail"), "debugger-detached"],
    [new Error("Debugger is not attached: private-detail"), "not-attached"],
    [new Error("Protocol error: private-detail"), "protocol-error"],
    [new Error("private-detail"), "command-failed"],
    [{ get message() { throw new Error("private-detail"); } }, "command-failed"],
  ]) {
    const debuggerApi = new Debugger();
    debuggerApi.sendCommand = name => name === "Network.enable" ? Promise.reject(failure) : Promise.resolve();
    const { logs, read, dispose } = networkFixture(t, debuggerApi);
    await flush();
    assert.equal(read().startupFailures, 1);
    assert.deepEqual(read().firstNetworkProbeError, { stage: "main-network", reason });
    assert.doesNotMatch(JSON.stringify({ logs, state: read() }), /private-detail|stack|message/);
    dispose();
  }
});

test("OOPIF network capture enables only iframe sessions and isolates identical request IDs", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lm-renderer-oopif-"));
  const probeFile = path.join(directory, "probe.json");
  const contents = new Contents();
  const debuggerApi = new Debugger();
  contents.debugger = debuggerApi;
  const dispose = attachRendererDiagnostics(contents, { probeFile });
  t.after(() => { dispose(); fs.rmSync(directory, { recursive: true, force: true }); });
  const event = (method, params, session) => debuggerApi.emit("message", {}, method, params, session);
  for (const [sessionId, type] of [["private-frame-a", "iframe"], ["private-frame-b", "iframe"], ["private-worker", "worker"]])
    event("Target.attachedToTarget", { sessionId, targetInfo: { type, url: "https://private.invalid/account" } });
  assert.deepEqual(debuggerApi.invocations, [
    { name: "Network.enable", params: undefined, sessionId: undefined },
    { name: "Target.setAutoAttach", params: { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId: undefined },
    { name: "Network.enable", params: {}, sessionId: "private-frame-a" },
    { name: "Network.enable", params: {}, sessionId: "private-frame-b" },
  ]);
  for (const [session, url] of [
    [undefined, "http://localhost:5173/src/main.tsx"],
    ["private-frame-a", "http://localhost:30001/plugin-assets/_runtime/0123456789abcdef/assets/frame.js?token=private-token"],
    ["private-frame-b", "http://localhost:5173/node_modules/.vite/deps/react.js"],
    ["private-worker", "http://localhost:5173/src/worker.js"],
  ]) event("Network.requestWillBeSent", { requestId: "same-private-id", request: { url } }, session);
  for (const session of ["private-frame-b", undefined, "private-frame-a", "private-worker"])
    event("Network.loadingFailed", { requestId: "same-private-id", type: "Script", errorText: "net::ERR_FAILED",
      corsErrorStatus: { corsError: "LocalNetworkAccessPermissionDenied", failedParameter: "private-parameter" } }, session);
  let result = JSON.parse(fs.readFileSync(probeFile, "utf8"));
  assert.deepEqual(result.network.map(({ resource }) => resource), ["shared-module", "core-module", "plugin-bundle"]);
  assert.equal(result.network.every(({ corsError }) => corsError === "LocalNetworkAccessPermissionDenied"), true);
  event("Network.requestWillBeSent", { requestId: "late-private-id", request: { url: "http://localhost:5173/src/main.tsx" } }, "private-frame-a");
  event("Target.detachedFromTarget", { sessionId: "private-frame-a" });
  event("Network.loadingFailed", { requestId: "late-private-id", type: "Script", errorText: "net::ERR_FAILED" }, "private-frame-a");
  result = JSON.parse(fs.readFileSync(probeFile, "utf8"));
  assert.equal(result.network.length, 3);
  assert.doesNotMatch(JSON.stringify(result), /private|localhost|sessionId|requestId|headers|url|token/);
  dispose();
  assert.deepEqual(debuggerApi.invocations.at(-1), { name: "Target.setAutoAttach",
    params: { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, sessionId: undefined });
  assert.equal(debuggerApi.detachCount, 1);
});

test("raw console messages stay in the explicit smoke fixture and never enter normal diagnostics", (t) => {
  const previous = process.env.LM_RENDERER_SMOKE;
  t.after(() => {
    if (previous === undefined) delete process.env.LM_RENDERER_SMOKE;
    else process.env.LM_RENDERER_SMOKE = previous;
  });
  for (const enabled of [false, true]) {
    if (enabled) process.env.LM_RENDERER_SMOKE = "true";
    else delete process.env.LM_RENDERER_SMOKE;
    const { contents, logs, probeFile, read } = fixture(t);
    contents.emit("console-message", { level: "error", message: "fixture-only raw diagnostic" });
    const consoleFile = path.join(path.dirname(probeFile), "console.log");
    assert.equal(fs.existsSync(consoleFile), enabled);
    if (enabled) {
      assert.match(fs.readFileSync(consoleFile, "utf8"), /fixture-only raw diagnostic/);
      assert.equal(fs.statSync(consoleFile).mode & 0o777, 0o600);
    }
    assert.doesNotMatch(JSON.stringify({ logs, result: read() }), /fixture-only|raw diagnostic|console\.log/);
  }
});


test("production readiness imports the stable read-only entry and keeps only its boolean", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { contents } = fixture(t);
  contents.emit("did-finish-load");
  t.mock.timers.tick(1000);
  await flush();
  const script = contents.calls[0].script;
  const expression = "await import('/source-diagnostics.js')";
  assert.ok(script.includes(expression));
  const document = { title: "linux服务器管理", body: {}, getElementById: () => null, querySelector: () => null };
  for (const ready of [false, true]) {
    const probe = script.replace(expression, "await Promise.resolve({ requiredPluginsReady: () => ready })");
    const result = await vm.runInNewContext(probe, { document, ready });
    assert.equal(result.requiredPluginsReady, ready);
    assert.ok(Object.values(result).every(value => typeof value === "boolean" || typeof value === "number"));
  }
});

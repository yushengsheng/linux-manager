// Renderer diagnostics never record page content, connection data or stacks.
const fs = require("node:fs");
const path = require("node:path");
const REQUIRED_PLUGIN_IDS = [...require("./upstream.json").plugins, "local-linux-manager"];
const FATAL_MODULE_CODES = new Set(["MODULE_EXPORT_MISSING", "MODULE_FETCH_FAILED", "MODULE_IMPORT_UNRESOLVED", "MODULE_MIME_TYPE",
  "RESOURCE_POLICY_BLOCKED", "REACT_PREAMBLE_MISSING", "JS_REFERENCE_ERROR", "JS_TYPE_ERROR", "JS_SYNTAX_ERROR",
  "PLUGIN_ACTIVATION_TIMEOUT", "FRAME_AUTH_MISSING"]);

const PROBE_DELAYS = [1000, 3000, 8000, 15000];
const RESOURCE_TYPES = new Set(["Script", "Stylesheet", "Other"]);
const NETWORK_PROBE_STAGES = new Set(["attach", "main-network", "auto-attach", "iframe-network"]);
const NETWORK_PROBE_REASONS = new Set(["session-closed", "target-closed", "debugger-detached", "not-attached", "protocol-error", "command-failed"]);
const BLOCKED_REASONS = new Set(["other", "csp", "mixed-content", "origin", "inspector", "subresource-filter", "content-type",
  "coep-frame-resource-needs-coep-header", "coop-sandboxed-iframe-cannot-navigate-to-coop-page", "corp-not-same-origin",
  "corp-not-same-origin-after-defaulted-to-same-origin-by-coep", "corp-not-same-site", "sri-message-signature-mismatch"]);
const CORS_ERRORS = new Set(["DisallowedByMode", "InvalidResponse", "WildcardOriginNotAllowed", "MissingAllowOriginHeader",
  "MultipleAllowOriginValues", "InvalidAllowOriginValue", "AllowOriginMismatch", "InvalidAllowCredentials",
  "PreflightInvalidStatus", "PreflightDisallowedRedirect", "PreflightWildcardOriginNotAllowed", "PreflightMissingAllowOriginHeader",
  "PreflightMultipleAllowOriginValues", "PreflightInvalidAllowOriginValue", "PreflightAllowOriginMismatch", "PreflightInvalidAllowCredentials",
  "PreflightMissingAllowExternal", "PreflightInvalidAllowExternal", "PreflightMissingAllowPrivateNetwork", "PreflightInvalidAllowPrivateNetwork",
  "InvalidAllowMethodsPreflightResponse", "InvalidAllowHeadersPreflightResponse", "MethodDisallowedByPreflightResponse",
  "HeaderDisallowedByPreflightResponse", "RedirectContainsCredentials", "InsecurePrivateNetwork", "InvalidPrivateNetworkAccess",
  "UnexpectedPrivateNetworkAccess", "NoCorsRedirectModeNotFollow", "PrivateNetworkAccessPermissionDenied", "LocalNetworkAccessPermissionDenied"]);
const PROBE_SCRIPT = `(async () => {
  const expectedVersion = __LM_EXPECTED_VERSION__;
  const root = document.getElementById('root');
  const workspace = document.querySelector('.lm-workspace');
  const servers = document.querySelector('.lm-servers');
  const onboarding = document.querySelector('[role="dialog"][aria-modal="true"][aria-label="Termix setup"], [role="dialog"][aria-modal="true"][aria-label="Termix 设置"], [role="dialog"][aria-modal="true"][aria-label="Termix 設定"]');
  const loading = document.querySelector('#root .w-5.h-5.border-2.border-primary.border-t-transparent.rounded-full.animate-spin');
  let requiredPluginsReady = false;
  try {
    const required = ${JSON.stringify(REQUIRED_PLUGIN_IDS)};
    if (document.querySelector('script[type="module"][src="/src/main.tsx"]')) {
      const { getPluginStoreState } = await import('/src/ui/plugin-host/plugin-store.ts');
      const store = getPluginStoreState();
      requiredPluginsReady = Boolean(store.loaded && store.settled && required.every(id => store.records.get(id)?.summary.enabled === true)
        && store.records.get('local-linux-manager')?.frontend === 'active'
        && [...store.records.values()].every(record => !record.summary.enabled || !record.summary.frontend
          || (record.summary.contributes?.layouts?.length > 0 && record.summary.id !== 'local-linux-manager') || record.frontend === 'active'));
    } else {
      const diagnostics = await import('/source-diagnostics.js');
      requiredPluginsReady = diagnostics.requiredPluginsReady(required);
    }
  } catch { /* A missing or unready store is a false readiness signal. */ }
  return {
    rootChildren: root ? root.childElementCount : 0,
    workspaceVisible: Boolean(workspace && servers && workspace.getBoundingClientRect().width > 0 && workspace.getBoundingClientRect().height > 0),
    workspaceReady: Boolean(workspace && workspace.dataset.ready === 'true'),
    requiredPluginsReady,
    onboardingVisible: Boolean(onboarding && onboarding.getBoundingClientRect().width > 0 && onboarding.getBoundingClientRect().height > 0),
    loadingVisible: Boolean(loading && loading.getBoundingClientRect().width > 0 && loading.getBoundingClientRect().height > 0),
    titlePresent: Boolean((document.title || '').includes('linux服务器管理') || (document.body && document.body.textContent || '').includes('Linux 服务器管理')),
    versionPresent: Boolean(expectedVersion && (document.title || '').trim().endsWith(' v' + expectedVersion)
      && (document.querySelector('.lm-app-brand strong')?.textContent || '').trim().endsWith(' v' + expectedVersion))
  };
})()`;
const ONBOARDING_ADVANCE_SCRIPT = `(() => {
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"][aria-label="Termix setup"], [role="dialog"][aria-modal="true"][aria-label="Termix 设置"], [role="dialog"][aria-modal="true"][aria-label="Termix 設定"]');
  const footer = dialog && dialog.firstElementChild && dialog.firstElementChild.lastElementChild;
  if (!footer) return false;
  const buttons = [...footer.querySelectorAll('button')].filter(button => !button.disabled && button.getAttribute('aria-disabled') !== 'true' && button.getBoundingClientRect().width > 0 && button.getBoundingClientRect().height > 0);
  const skips = ['Skip setup', 'Not now', '跳过设置', '暂不设置', '跳過設定', '現在不要'];
  const nexts = ['Next', 'Done', 'Finish', '下一步', '完成'];
  const matches = names => buttons.find(button => names.includes((button.textContent || '').trim()));
  const button = matches(skips) || matches(nexts);
  if (!button) return false;
  button.click();
  return true;
})()`;

function moduleFailure(value) {
  if (typeof value !== "string") return null;
  const message = value.slice(0, 16384);
  const activationTimeout = /activate\(\) did not finish within ([1-9][0-9]{0,3})s\b/.exec(message);
  if (activationTimeout) return { code: "PLUGIN_ACTIVATION_TIMEOUT", message: `Plugin activation did not finish within ${activationTimeout[1]}s` };
  if (/\bNo frame token\b/.test(message)) return { code: "FRAME_AUTH_MISSING", message: "No frame token" };
  const missing = /does not provide an export named ['"]([A-Za-z_$][A-Za-z0-9_$]{0,80})['"]/.exec(message);
  if (missing) return { code: "MODULE_EXPORT_MISSING", message: `Requested module does not provide export '${missing[1]}'` };
  if (/Failed to fetch dynamically imported module/.test(message))
    return { code: "MODULE_FETCH_FAILED", message: "Failed to fetch dynamically imported module" };
  if (/Failed to resolve (?:module specifier|import)/.test(message))
    return { code: "MODULE_IMPORT_UNRESOLVED", message: "Failed to resolve module import" };
  if (/Expected a JavaScript(?:-or-Wasm)? module script|disallowed MIME type/.test(message))
    return { code: "MODULE_MIME_TYPE", message: "Module response has an incompatible MIME type" };
  if (/(?:Content Security Policy|violates? the following.*policy)/i.test(message))
    return { code: "RESOURCE_POLICY_BLOCKED", message: "Content Security Policy blocked a resource" };
  if (/preamble/i.test(message) && /react|vite/i.test(message))
    return { code: "REACT_PREAMBLE_MISSING", message: "React development preamble was not available" };
  // Preserve an identifier/property name only for standard JavaScript errors;
  // arbitrary console text, URL, path and Error.stack are never serialized.
  const reference = /(?:Uncaught\s+)?ReferenceError:\s*([A-Za-z_$][A-Za-z0-9_$]{0,80}) is not defined/.exec(message);
  if (reference) return { code: "JS_REFERENCE_ERROR", message: `ReferenceError: '${reference[1]}' is not defined` };
  const property = /(?:Uncaught\s+)?TypeError:\s*Cannot read properties of (undefined|null) \(reading ['"]([A-Za-z_$][A-Za-z0-9_$]{0,80})['"]\)/.exec(message);
  if (property) return { code: "JS_TYPE_ERROR", message: `TypeError: cannot read '${property[2]}' from ${property[1]}` };
  const callable = /(?:Uncaught\s+)?TypeError:\s*([A-Za-z_$][A-Za-z0-9_$.]{0,100}) is not a function/.exec(message);
  if (callable) return { code: "JS_TYPE_ERROR", message: `TypeError: '${callable[1]}' is not a function` };
  if (/\bTypeError\b/.test(message)) return { code: "JS_TYPE_ERROR", message: "TypeError during renderer startup" };
  if (/\bSyntaxError\b/.test(message)) return { code: "JS_SYNTAX_ERROR", message: "SyntaxError during module startup" };
  const network = /\b(ERR_[A-Z][A-Z0-9_]{1,60})\b/.exec(message);
  return network ? { code: network[1], message: "A renderer resource failed to load" } : null;
}

function count(value) {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(1000000, Math.max(0, Math.trunc(value))) : 0;
}

function networkProbeReason(failure) {
  let message = "";
  try { if (typeof failure?.message === "string") message = failure.message.slice(0, 4096); } catch { /* Only fixed enums leave this function. */ }
  if (/\b(?:session (?:with given id )?not found|no session with given id|session (?:is |was |has been )?closed)\b/i.test(message)) return "session-closed";
  if (/\btarget (?:is |was |has been )?closed\b/i.test(message)) return "target-closed";
  if (/\bdebugger (?:is |was |has been )?detached\b/i.test(message)) return "debugger-detached";
  if (/\b(?:debugger is not attached|not attached to (?:a |this )?target|no debugger attached)\b/i.test(message)) return "not-attached";
  return /\bprotocol error\b/i.test(message) ? "protocol-error" : "command-failed";
}

function publicModuleCategory(value) {
  if (typeof value !== "string") return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password)
    return null;
  const file = url.pathname;
  if (/^\/plugin-assets\/[a-z0-9_-]+\/.+\.(?:m?js|css)$/.test(file)) return "plugin-bundle";
  if (/^\/@id\/__x00__termix-shared:/.test(file) || /^\/node_modules\/\.vite\/deps\/.+\.js$/.test(file) ||
      /^\/packages\/plugin-sdk\/src\/.+\.[cm]?[jt]sx?$/.test(file)) return "shared-module";
  if (/^\/shared\/.+\.js$/.test(file)) return "shared-module";
  if (/^\/assets\/.+\.(?:js|css)$/.test(file) || file === "/source-diagnostics.js") return "core-module";
  if (/^\/src\/.+\.(?:[cm]?[jt]sx?|css)$/.test(file) || ["/@vite/client", "/@react-refresh"].includes(file)) return "core-module";
  return null;
}

function attachRendererDiagnostics(contents, options = {}) {
  const appVersion = options.appVersion ?? null;
  if (appVersion !== null && (typeof appVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(appVersion)))
    throw new TypeError("Invalid expected application version");
  const probeScript = PROBE_SCRIPT.replace("__LM_EXPECTED_VERSION__", JSON.stringify(appVersion));
  const probeFile = options.probeFile || null;
  if (probeFile !== null && (typeof probeFile !== "string" || !path.isAbsolute(probeFile)))
    throw new TypeError("Renderer probe file must be an absolute local path");
  const log = typeof options.log === "function" ? options.log : () => {};
  const smokeCaptureEnabled = Boolean(probeFile && process.env.LM_RENDERER_SMOKE === "true" &&
    require("./interaction-benchmark.cjs").isSmokeFixture(probeFile, options.dataDir));
  const releaseSmokeEnabled = smokeCaptureEnabled && process.env.LM_RELEASE_SMOKE === "1" &&
    path.basename(path.dirname(probeFile)).startsWith("lm-release-smoke-");
  const releaseTimeoutValue = process.env.LM_RELEASE_SMOKE_TIMEOUT;
  const releaseTimeout = releaseSmokeEnabled && typeof releaseTimeoutValue === "string" &&
    /^(?:[3-9][0-9]|[12][0-9]{2}|300)$/.test(releaseTimeoutValue) ? Number(releaseTimeoutValue) : 30;
  const interactionEnabled = smokeCaptureEnabled && process.env.LM_RENDERER_INTERACTION === "1" &&
    require("./interaction-benchmark.cjs").isInteractionFixture(probeFile, options.dataDir);
  const state = { probeCompleted: false, rootChildren: 0, workspaceVisible: false, titlePresent: false, versionPresent: false,
    workspaceReady: false, requiredPluginsReady: false, onboardingVisible: false, loadingVisible: false,
    devToolsOpen: false, errors: 0, frameErrors: 0, startupFailures: 0, samples: [] };
  const listeners = [];
  const timers = new Set();
  const smokeConsole = [];
  let disposed = false, generation = 0, sequence = 0, latestDelay = 0;
  let interactionStarted = false;
  let ownedDebugger = false, networkListener = null, debuggerDetached = null, autoAttachRequested = false;

  function emit(code, fields = {}) {
    try { log({ code, ...fields }); } catch { /* Diagnostics cannot break startup. */ }
  }

  function persist() {
    if (!probeFile || disposed) return;
    const temporary = `${probeFile}.${process.pid}.${sequence++}.tmp`;
    let created = false;
    try {
      fs.writeFileSync(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      created = true;
      fs.renameSync(temporary, probeFile);
    } catch {
      if (created) try { fs.unlinkSync(temporary); } catch { /* Only our temporary file. */ }
      state.startupFailures += 1;
      emit("PROBE_WRITE_FAILED", { startupFailures: state.startupFailures });
    }
  }

  function error(code, message, fields = {}, subframe = false) {
    state[subframe ? "frameErrors" : "errors"] += 1;
    const failure = moduleFailure(message);
    if (!subframe && (code !== "CONSOLE_ERROR" || FATAL_MODULE_CODES.has(failure?.code)
        || (typeof message === "string" && /^\[plugins\] [a-z][a-z0-9-]{1,39} failed to start(?:\s|$)/.test(message))))
      state.startupFailures += 1;
    emit(code, { errors: state.errors, frameErrors: state.frameErrors, startupFailures: state.startupFailures, ...fields });
    const failureKey = subframe ? "firstFrameModuleError" : "firstModuleError";
    if (probeFile && !state[failureKey]) {
      if (failure) state[failureKey] = failure;
    }
    persist();
  }

  async function captureSmokeWindow(current) {
    if (!smokeCaptureEnabled || disposed || typeof contents.capturePage !== "function" ||
        !require("./interaction-benchmark.cjs").isSmokeFixture(probeFile, options.dataDir)) return;
    let temporary, created = false;
    try {
      const picture = await contents.capturePage();
      if (disposed || current !== generation ||
          !require("./interaction-benchmark.cjs").isSmokeFixture(probeFile, options.dataDir)) return;
      const destination = path.join(path.dirname(probeFile), "window.png");
      temporary = `${destination}.${process.pid}.${sequence++}.tmp`;
      fs.writeFileSync(temporary, picture.toPNG(), { flag: "wx", mode: 0o600 });
      created = true;
      fs.renameSync(temporary, destination);
    } catch {
      if (created) try { fs.unlinkSync(temporary); } catch { /* Only our temporary file. */ }
      error("PROBE_CAPTURE_FAILED", "");
    }
  }

  function recordSmokeConsole(message) {
    if (!smokeCaptureEnabled || disposed || typeof message !== "string" || smokeConsole.length >= 100) return;
    smokeConsole.push(JSON.stringify({ level: "error", message: message.slice(0, 16384) }));
    const destination = path.join(path.dirname(probeFile), "console.log");
    const temporary = `${destination}.${process.pid}.${sequence++}.tmp`;
    let created = false;
    try {
      fs.writeFileSync(temporary, `${smokeConsole.join("\n")}\n`, { flag: "wx", mode: 0o600 });
      created = true;
      fs.renameSync(temporary, destination);
    } catch {
      if (created) try { fs.unlinkSync(temporary); } catch { /* Only our temporary file. */ }
      error("PROBE_CONSOLE_WRITE_FAILED", "");
    }
  }

  function on(name, listener) {
    contents.on(name, listener);
    listeners.push([name, listener]);
  }

  function attachNetworkProbe() {
    if (!probeFile || !contents.debugger) return;
    const api = contents.debugger;
    const requests = new Map();
    const iframeSessions = new Map();
    const unavailable = (stage, failure) => {
      if (disposed) return;
      const fields = { stage, reason: networkProbeReason(failure) };
      state.firstNetworkProbeError ??= fields;
      error("PROBE_NETWORK_UNAVAILABLE", "", fields);
    };
    const record = (entry) => {
      state.network ??= [];
      if (state.network.length >= 100) {
        const successful = state.network.findIndex((item) => item.code === "NETWORK_RESPONSE" && item.status < 400);
        if (successful !== -1) state.network.splice(successful, 1);
        else if (entry.code === "NETWORK_LOADING_FAILED" || entry.status >= 400) state.network.shift();
        else return;
      }
      state.network.push(entry);
      persist();
    };
    let stage = "attach";
    try {
      if (api.isAttached()) return;
      api.attach("1.3");
      ownedDebugger = true;
      debuggerDetached = () => { ownedDebugger = false; iframeSessions.clear(); requests.clear(); };
      api.on("detach", debuggerDetached);
      networkListener = (_event, method, params, sessionId) => {
        if (disposed || !ownedDebugger || !params || typeof params !== "object") return;
        if (method === "Target.attachedToTarget") {
          const child = params.sessionId;
          if (params.targetInfo?.type === "iframe" && typeof child === "string" && child && !iframeSessions.has(child)) {
            const session = {};
            iframeSessions.set(child, session);
            const failed = (failure) => {
              // A detached/replaced session cannot report the outcome of its old command.
              if (iframeSessions.get(child) === session) unavailable("iframe-network", failure);
            };
            try { Promise.resolve(api.sendCommand("Network.enable", {}, child)).catch(failed); }
            catch (failure) { failed(failure); }
          }
          return;
        }
        if (method === "Target.detachedFromTarget") {
          if (typeof params.sessionId === "string") {
            iframeSessions.delete(params.sessionId);
            for (const key of requests.keys()) if (key.startsWith(`${params.sessionId}:`)) requests.delete(key);
          }
          return;
        }
        if (sessionId && !iframeSessions.has(sessionId)) return;
        const requestKey = `${sessionId || ""}:${params.requestId}`;
        if (method === "Network.requestWillBeSent") {
          const category = publicModuleCategory(params.request?.url);
          if (category && requests.size < 5000) requests.set(requestKey, category);
        } else if (method === "Network.responseReceived") {
          const category = publicModuleCategory(params.response?.url);
          if (!category) return;
          requests.set(requestKey, category);
          const numeric = params.response?.status;
          record({ code: "NETWORK_RESPONSE", resource: category,
            type: RESOURCE_TYPES.has(params.type) ? params.type : "Other",
            status: Number.isInteger(numeric) && numeric >= 100 && numeric <= 599 ? numeric : 0 });
        } else if (method === "Network.loadingFailed") {
          const category = requests.get(requestKey);
          requests.delete(requestKey);
          if (!category) return;
          const net = typeof params.errorText === "string" && /^(?:net::)?ERR_[A-Z0-9_]{1,60}$/.test(params.errorText)
            ? params.errorText.replace(/^net::/, "") : "NETWORK_FAILED";
          record({ code: "NETWORK_LOADING_FAILED", resource: category,
            type: RESOURCE_TYPES.has(params.type) ? params.type : "Other", error: net,
            blockedReason: BLOCKED_REASONS.has(params.blockedReason) ? params.blockedReason : "unknown",
            corsError: CORS_ERRORS.has(params.corsErrorStatus?.corsError) ? params.corsErrorStatus.corsError : "unknown" });
        } else if (method === "Network.loadingFinished") requests.delete(requestKey);
      };
      api.on("message", networkListener);
      stage = "main-network";
      Promise.resolve(api.sendCommand("Network.enable")).catch(failure => unavailable("main-network", failure));
      autoAttachRequested = true;
      stage = "auto-attach";
      Promise.resolve(api.sendCommand("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }))
        .catch(failure => unavailable("auto-attach", failure));
    } catch (failure) { unavailable(stage, failure); }
  }

  attachNetworkProbe();

  on("console-message", (event, level, message) => {
    const severity = event?.level ?? level;
    if (severity !== "error" && severity !== 3) return;
    const text = event?.message ?? message;
    recordSmokeConsole(text);
    const subframe = Boolean(event?.frame && event.frame !== contents.mainFrame);
    error(subframe ? "FRAME_CONSOLE_ERROR" : "CONSOLE_ERROR", text, {}, subframe);
  });
  on("preload-error", (_event, _preloadPath, failure) => {
    let message;
    try { message = typeof failure?.message === "string" ? failure.message : ""; } catch { message = ""; }
    error("PRELOAD_ERROR", message);
  });
  on("did-fail-load", (_event, errorCode, description, _url, mainFrame) => {
    const numericCode = typeof errorCode === "number" && Number.isInteger(errorCode) ? errorCode : 0;
    error("LOAD_FAILED", description, { errorCode: numericCode, mainFrame: mainFrame === true });
  });
  on("render-process-gone", (_event, details) => {
    const allowed = new Set(["clean-exit", "abnormal-exit", "killed", "crashed", "oom", "launch-failed", "integrity-failure", "memory-eviction"]);
    error("RENDER_PROCESS_GONE", "", { reason: allowed.has(details?.reason) ? details.reason : "unknown",
      exitCode: typeof details?.exitCode === "number" && Number.isInteger(details.exitCode) ? details.exitCode : 0 });
  });
  on("did-finish-load", () => {
    if (!probeFile || disposed) return;
    generation += 1;
    const current = generation;
    interactionStarted = false;
    latestDelay = 0;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    const measuring = smokeCaptureEnabled && process.env.LM_RENDERER_BENCHMARK === "1";
    const delays = releaseSmokeEnabled
      ? Array.from({ length: releaseTimeout * 2 }, (_, index) => (index + 1) * 500)
      : measuring ? Array.from({ length: 360 }, (_, index) => (index + 1) * 250)
        : smokeCaptureEnabled ? [...PROBE_DELAYS, 30000] : PROBE_DELAYS;
    for (const afterMs of delays) {
      const timer = setTimeout(async () => {
        timers.delete(timer);
        if (disposed || current !== generation || contents.isDestroyed?.()) return;
        try {
          if (smokeCaptureEnabled && (releaseSmokeEnabled || [3000, 8000, 15000, 30000].includes(afterMs)) &&
              require("./interaction-benchmark.cjs").isSmokeFixture(probeFile, options.dataDir)) {
            await contents.executeJavaScript(ONBOARDING_ADVANCE_SCRIPT, false);
            if (disposed || current !== generation) return;
          }
          const result = await contents.executeJavaScript(probeScript, false);
          if (disposed || current !== generation) return;
          const sample = { afterMs, rootChildren: count(result?.rootChildren), workspaceVisible: result?.workspaceVisible === true,
            workspaceReady: result?.workspaceReady === true, requiredPluginsReady: result?.requiredPluginsReady === true,
            titlePresent: result?.titlePresent === true, versionPresent: result?.versionPresent === true,
            onboardingVisible: result?.onboardingVisible === true,
            loadingVisible: result?.loadingVisible === true, devToolsOpen: contents.isDevToolsOpened?.() === true,
            errors: state.errors, frameErrors: state.frameErrors, startupFailures: state.startupFailures };
          state.samples = state.samples.filter((entry) => entry.afterMs !== afterMs).concat(sample).sort((a, b) => a.afterMs - b.afterMs).slice(-16);
          if (afterMs >= latestDelay) { latestDelay = afterMs; Object.assign(state, sample, { probeCompleted: true }); }
          persist();
          if (interactionEnabled && !interactionStarted && sample.workspaceReady && sample.requiredPluginsReady && !sample.onboardingVisible) {
            interactionStarted = true;
            const result = await require("./interaction-benchmark.cjs").measureInteractions(contents);
            if (disposed || current !== generation) return;
            state.interactions = result;
            persist();
          }
          if (afterMs === 15000 || afterMs === 30000 ||
              (releaseSmokeEnabled && afterMs >= 15000 && sample.workspaceReady && sample.requiredPluginsReady &&
               sample.titlePresent && sample.versionPresent && !sample.onboardingVisible && !sample.loadingVisible))
            await captureSmokeWindow(current);
        } catch { error("PROBE_EXECUTION_FAILED", ""); }
      }, afterMs);
      timer.unref?.();
      timers.add(timer);
    }
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation += 1;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const [name, listener] of listeners) contents.removeListener(name, listener);
    if (contents.debugger) {
      if (networkListener) contents.debugger.removeListener("message", networkListener);
      if (debuggerDetached) contents.debugger.removeListener("detach", debuggerDetached);
      if (ownedDebugger) {
        if (autoAttachRequested) try {
          Promise.resolve(contents.debugger.sendCommand("Target.setAutoAttach", { autoAttach: false, waitForDebuggerOnStart: false, flatten: true })).catch(() => {});
        } catch { /* Detaching our debugger also ends its child sessions. */ }
        try { contents.debugger.detach(); } catch { /* Only our own diagnostic session. */ }
      }
      ownedDebugger = false;
    }
  }
  on("destroyed", dispose);
  return dispose;
}

module.exports = { attachRendererDiagnostics };

#!/usr/bin/env python3
"""Prepare the pinned upstream runtime without producing a desktop package."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import html
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from linux_manager import APP_NAME, VERSION
from linux_manager.desktop import check_node_runtime, check_platform
RUNTIME = ROOT / ".runtime"
UPSTREAM = RUNTIME / "termix"
PLUGIN = ROOT / "desktop/plugin"
LOCK = json.loads((ROOT / "desktop/upstream.json").read_text())


def patch_app_branding(source, name, version):
    """Change visible labels without changing the framework or storage identity."""
    display = json.dumps(name + " v" + version, ensure_ascii=False)
    replacements = [
        ('    title: "Termix",', '    title: ' + display + ',', 1),
        ('    tray.setToolTip("Termix");', '    tray.setToolTip(' + display + ');', 1),
        ('        label: app.name,', '        label: ' + display + ',', 2),
        ('  const ses = mainWindow.webContents.session;',
         '  mainWindow.on("page-title-updated", (event) => event.preventDefault());\n'
         '  const ses = mainWindow.webContents.session;', 1),
        ('app.whenReady().then(async () => {',
         'app.whenReady().then(async () => {\n'
         '  app.setAboutPanelOptions({ applicationName: ' + display + ', applicationVersion: '
         + json.dumps(version) + ' });', 1),
    ]
    for before, after, count in replacements:
        if source.count(before) != count:
            raise RuntimeError("上游程序名称显示入口已变化，需要先核对版本和存储身份。")
        source = source.replace(before, after)
    return source


def patch_html_branding(source, name, version):
    if source.count("<title>Termix</title>") != 1:
        raise RuntimeError("上游页面标题已变化，需要先核对应用版本显示。")
    return source.replace("<title>Termix</title>", "<title>" + html.escape(name + " v" + version) + "</title>", 1)


def patch_branding_context(source, name, version):
    display = json.dumps(name + " v" + version, ensure_ascii=False)
    suffix = json.dumps(" v" + version)
    replacements = [
        ('const DEFAULT_APP_NAME = "Termix";',
         'const DEFAULT_APP_NAME = ' + display + ';\n'
         'const APP_VERSION_SUFFIX = ' + suffix + ';\n\n'
         'function versionedBranding(settings: BrandingSettings): BrandingSettings {\n'
         '  const appName = typeof settings.appName === "string"\n'
         '    ? settings.appName.trim() || DEFAULT_APP_NAME : DEFAULT_APP_NAME;\n'
         '  return { ...settings, appName: appName.endsWith(APP_VERSION_SUFFIX)\n'
         '    ? appName : appName + APP_VERSION_SUFFIX };\n'
         '}'),
        ('        setBranding(settings);\n        applyDocumentBranding(settings);',
         '        const displayed = versionedBranding(settings);\n'
         '        setBranding(displayed);\n        applyDocumentBranding(displayed);'),
        ('    setBranding(settings);\n    applyDocumentBranding(settings);',
         '    const displayed = versionedBranding(settings);\n'
         '    setBranding(displayed);\n    applyDocumentBranding(displayed);'),
    ]
    for before, after in replacements:
        if source.count(before) != 1:
            raise RuntimeError("上游品牌显示入口已变化，需要先核对冷启动版本显示。")
        source = source.replace(before, after, 1)
    return source


def patch_branding_settings(source, name, version):
    anchor = 'export const BRANDING_DEFAULT_APP_NAME = "Termix";'
    if source.count(anchor) != 1:
        raise RuntimeError("上游品牌默认入口已变化，需要先核对冷启动版本显示。")
    return source.replace(anchor, 'export const BRANDING_DEFAULT_APP_NAME = '
                          + json.dumps(name + " v" + version, ensure_ascii=False) + ';', 1)


def run(arguments, *, cwd=ROOT, env=None):
    subprocess.run([str(value) for value in arguments], cwd=cwd, env=env, check=True)


def npm_command():
    return [shutil.which("node") or "node", RUNTIME / "tooling/node_modules/npm/bin/npm-cli.js"]


def prepare_plugin_runtime(npm, *, offline=False):
    helper = UPSTREAM / ".plugin-runtime/darwin-arm64/termix-plugin-jail"
    if helper.is_file() and (UPSTREAM / "electron/plugin-runtime.lock.json").is_file():
        return
    if offline:
        raise RuntimeError("尚未准备 Termix 插件运行组件，请先联网执行 desktop/prepare.py。")
    env = dict(os.environ)
    local_cargo = RUNTIME / "cargo/bin"
    if (local_cargo / "cargo").is_file():
        env.update({"CARGO_HOME": str(RUNTIME / "cargo"), "RUSTUP_HOME": str(RUNTIME / "rustup")})
        env["PATH"] = str(local_cargo) + os.pathsep + env.get("PATH", "")
    elif not shutil.which("cargo"):
        raise RuntimeError("Termix 源码插件沙箱需要 Rust 工具链。准备 Rust 后重新执行 desktop/prepare.py。")
    run([*npm, "run", "plugin-runtime"], cwd=UPSTREAM, env=env)


def patch_sandbox_http_child(source):
    """Release one-way HTTP streams without changing SSH/socket half-closes."""
    start = 'endpoint.handle("http.dispatch", ([metaArg, portArg, bodyArg]) => {'
    end = '\n// ---- WebSockets ----'
    if source.count(start) != 1 or source.count(end) != 1:
        raise RuntimeError("上游沙箱 HTTP 接口已变化，需要先核对流回收契约。")
    begin, stop = source.index(start), source.index(end, source.index(start))
    handler = source[begin:stop]
    replacements = {
        '  if (!handler) return { next: true };':
            '  if (!handler) {\n    port.destroy();\n    bodyPort?.destroy();\n'
            '    return { next: true };\n  }\n'
            '  // End is only a writable half-close; release after queued output flushes.\n'
            '  port.once("finish", () => port.destroy());',
        '      if (!req.destroyed) req.destroy();\n    });':
            '      if (!req.destroyed) req.destroy();\n      bodyPort?.destroy();\n'
            '      resolve({ handled: true });\n    });',
        '    void Promise.resolve(\n'
        '      handler(req as never, res as never, (error?: unknown) => {\n'
        '        if (error) reject(error);\n'
        '        else resolve({ next: true });\n'
        '      }),\n    ).catch(reject);':
            '    const fail = (error: unknown) => {\n'
            '      port.destroy();\n      bodyPort?.destroy();\n      reject(error);\n    };\n'
            '    req.on("error", fail);\n'
            '    try {\n      void Promise.resolve(\n'
            '        handler(req as never, res as never, (error?: unknown) => {\n'
            '          if (error) fail(error);\n'
            '          else {\n            port.destroy();\n            bodyPort?.destroy();\n'
            '            resolve({ next: true });\n          }\n'
            '        }),\n      ).catch(fail);\n'
            '    } catch (error) {\n      fail(error);\n    }',
    }
    for before, after in replacements.items():
        if handler.count(before) != 1:
            raise RuntimeError("上游沙箱 HTTP 接口已变化，需要先核对流回收契约。")
        handler = handler.replace(before, after, 1)
    return source[:begin] + handler + source[stop:]


def patch_sandbox_http_bridge(source):
    forward = '      pump(req as unknown as NodeReadable, body);'
    if source.count(forward) != 1:
        raise RuntimeError("上游沙箱 HTTP 代理已变化，需要先核对流回收契约。")
    source = source.replace(forward,
        '      const resumeBody = () => req.resume();\n'
        '      const forwardBody = (chunk: Buffer) => {\n'
        '        if (!body.write(chunk)) {\n          req.pause();\n'
        '          body.once("drain", resumeBody);\n        }\n      };\n'
        '      req.on("data", forwardBody);\n'
        '      body.once("close", () => {\n'
        '        req.removeListener("data", forwardBody);\n'
        '        body.removeListener("drain", resumeBody);\n'
        '        if (!req.destroyed) req.resume();\n      });', 1)
    interrupted = '      req.on("error", () => body.destroy());'
    if source.count(interrupted) != 1:
        raise RuntimeError("上游沙箱 HTTP 代理已变化，需要先核对流回收契约。")
    source = source.replace(interrupted,
        '      req.on("error", () => body.destroy(new Error("HTTP request interrupted")));', 1)
    cancelled = '      bodyPort?.destroy();\n      if (res.headersSent) {'
    if source.count(cancelled) != 1:
        raise RuntimeError("上游沙箱 HTTP 代理已变化，需要先核对流回收契约。")
    source = source.replace(cancelled, '      if (res.headersSent) {', 1)
    before = '    } finally {\n      this.liveRequests.delete(token);\n      this.releaseLater(token);\n    }'
    if source.count(before) != 1:
        raise RuntimeError("上游沙箱 HTTP 代理已变化，需要先核对流回收契约。")
    return source.replace(before,
        '    } finally {\n      port.destroy();\n'
        '      // A terminal frame follows all in-flight upload bytes on the same channel.\n'
        '      bodyPort?.destroy(new Error("HTTP request completed"));\n'
        '      this.liveRequests.delete(token);\n      this.releaseLater(token);\n    }', 1)


def patch_sandbox_http_rpc(source):
    before = '        if (message.op === "e" && !this.streams.has(message.s)) return;'
    if source.count(before) != 1:
        raise RuntimeError("上游沙箱流协议已变化，需要先核对流回收契约。")
    return source.replace(before,
        '        // Late credit cannot belong to a future stream; never revive a closed writer.\n'
        '        if ((message.op === "e" || message.op === "c") && !this.streams.has(message.s)) return;', 1)


def patch_source_static_database(source):
    replacements = {
        'app.use(httpsPolicyMiddleware);':
            'app.use((req, res, next) => {\n'
            '  if (process.env.LM_SOURCE_STATIC === "true" && req.socket.localPort === 5173) return next();\n'
            '  return httpsPolicyMiddleware(req, res, next);\n});',
        'const frontendDistPaths = [\n':
            'const frontendDistPaths = [\n'
            '  ...(process.env.LM_SOURCE_STATIC === "true" ? [path.join(process.cwd(), "dist/ui")] : []),\n',
        'const importMapHash = readImportMapHash(frontendDist);':
            'if (process.env.LM_SOURCE_STATIC === "true" &&\n'
            '    (frontendDist !== path.join(process.cwd(), "dist/ui") || !fs.existsSync(path.join(frontendDist, "importmap.sha256")))) {\n'
            '  throw new Error("SOURCE_FRONTEND_MISSING");\n}\n\n'
            'const importMapHash = readImportMapHash(frontendDist);',
        '  app.use(\n    express.static(frontendDist, {':
            '  const serveSourceFrontend = express.static(frontendDist, {',
        '    }),\n  );\n\n'
        '  app.use((req, res, next) => {\n    if (\n      req.method === "GET" &&':
            '    });\n'
            '  app.use((req, res, next) => {\n'
            '    if (process.env.LM_SOURCE_STATIC === "true" && req.socket.localPort !== 5173) return next();\n'
            '    serveSourceFrontend(req, res, next);\n  });\n\n'
            '  app.use((req, res, next) => {\n    if (\n'
            '      (process.env.LM_SOURCE_STATIC !== "true" || req.socket.localPort === 5173) &&\n'
            '      req.method === "GET" &&',
        'const httpServer = http.createServer(app);':
            'const httpServer = http.createServer(app);\n'
            'let sourceUiServer: ReturnType<typeof http.createServer> | null = null;\n'
            'let sourceHttpStopping = false;\n\n'
            'export function closeSourceHttpServers(): void {\n'
            '  if (process.env.LM_SOURCE_STATIC !== "true") return;\n'
            '  sourceHttpStopping = true;\n'
            '  for (const server of [sourceUiServer, httpServer]) {\n'
            '    if (!server?.listening) continue;\n'
            '    server.close();\n    server.closeIdleConnections();\n  }\n}',
        'export const serverReady = new Promise<void>((resolve) => {\n'
        '  httpServer.listen(HTTP_PORT, "127.0.0.1", async () => {\n'
        '    if (!fs.existsSync(uploadsDir)) {\n'
        '      fs.mkdirSync(uploadsDir, { recursive: true });\n'
        '    }\n\n'
        '    await initializeSecurity();\n    resolve();\n  });\n});':
            'export const serverReady = new Promise<void>((resolve, reject) => {\n'
            '  httpServer.listen(HTTP_PORT, "127.0.0.1", async () => {\n'
            '    try {\n'
            '      if (!fs.existsSync(uploadsDir)) {\n'
            '        fs.mkdirSync(uploadsDir, { recursive: true });\n      }\n'
            '      await initializeSecurity();\n'
            '      if (process.env.LM_SOURCE_STATIC === "true") {\n'
            '        if (sourceHttpStopping) throw new Error("SOURCE_START_STOPPED");\n'
            '        sourceUiServer = http.createServer(app);\n'
            '        attachPluginWebSockets(sourceUiServer);\n'
            '        await new Promise<void>((ready, failed) => {\n'
            '          sourceUiServer!.once("error", failed);\n'
            '          sourceUiServer!.listen(5173, "127.0.0.1", ready);\n        });\n'
            '      }\n      resolve();\n    } catch (error) {\n      reject(error);\n    }\n  });\n});',
    }
    for before, after in replacements.items():
        if source.count(before) != 1:
            raise RuntimeError("上游源码静态服务已变化，需要先核对启动与关闭契约。")
        source = source.replace(before, after, 1)
    return source


def patch_source_static_starter(source):
    replacements = {
        'let persistOnShutdown = false;':
            'let persistOnShutdown = false;\nlet closeSourceHttp: (() => void) | undefined;',
        'const gracefulShutdown = createShutdown(\n  () => [\n':
            'const gracefulShutdown = createShutdown(\n  () => [\n'
            '    { name: "source-http", run: () => closeSourceHttp?.() },\n',
        '    const { serverReady } = await import("./database/database.js");\n':
            '    const { serverReady, closeSourceHttpServers } = await import("./database/database.js");\n'
            '    closeSourceHttp = closeSourceHttpServers;\n',
    }
    for before, after in replacements.items():
        if source.count(before) != 1:
            raise RuntimeError("上游源码启动流程已变化，需要先核对静态服务关闭契约。")
        source = source.replace(before, after, 1)
    return source


def patch_source_static_host(source):
    before = '    !isEmbeddedHostAllowed(req.headers.host, embeddedPort())'
    if source.count(before) != 1:
        raise RuntimeError("上游本机 Host 核验已变化，需要先核对双端口身份边界。")
    return source.replace(before,
        '    !isEmbeddedHostAllowed(req.headers.host,\n'
        '      process.env.LM_SOURCE_STATIC === "true" && req.socket?.localPort === 5173\n'
        '        ? 5173 : embeddedPort())', 1)


def patch_source_static_loader(source):
    before = 'import { getBackendUrl } from "@/main-axios";'
    asset = '  return getBackendUrl(\n'
    asset += '    `/plugin-assets/${encodeURIComponent(pluginId)}/${file}${query}`,\n  );'
    if source.count(before) != 1 or source.count(asset) != 1:
        raise RuntimeError("上游插件资产入口已变化，需要先核对生产同源加载契约。")
    source = source.replace(before, 'import { getBackendUrl, isElectron } from "@/main-axios";', 1)
    return source.replace(asset,
        '  const asset = `/plugin-assets/${encodeURIComponent(pluginId)}/${file}${query}`;\n'
        '  // The source shell and backend share the verified page listener.\n'
        '  if (import.meta.env.PROD && isElectron() && typeof window !== "undefined" &&\n'
        '      window.location.origin === "http://localhost:5173") return asset;\n'
        '  return getBackendUrl(asset);', 1)


def patch_source_static_theme(source):
    before = 'import { arePluginThemesKnown, type ThemeDef } from "./theme-registry";'
    cached = '      return parsed as { id: string; href: string };'
    if source.count(before) != 1 or source.count(cached) != 1:
        raise RuntimeError("上游主题缓存入口已变化，需要先核对旧档案同源加载契约。")
    source = source.replace(before, before + '\nimport { isElectron } from "@/lib/electron";', 1)
    return source.replace(cached,
        '      const cached = parsed as { id: string; href: string };\n'
        '      if (import.meta.env.PROD && isElectron() && typeof window !== "undefined" &&\n'
        '          window.location.origin === "http://localhost:5173") {\n'
        '        const asset = new URL(cached.href, window.location.href);\n'
        '        if (asset.protocol === "http:" && asset.port === "30001" &&\n'
        '            ["localhost", "127.0.0.1", "[::1]"].includes(asset.hostname) &&\n'
        '            !asset.username && !asset.password &&\n'
        '            /^\\/plugin-assets\\/[a-z0-9][a-z0-9-]*\\/_themes\\/[a-zA-Z0-9][a-zA-Z0-9._-]*\\.css$/.test(asset.pathname)) {\n'
        '          return { ...cached, href: asset.pathname + asset.search + asset.hash };\n'
        '        }\n      }\n      return cached;', 1)


def patch_tab_stage_layout(source):
    replacements = {
        '  // Tab id the enter animation has already played for, so a re-render while\n'
        '  // the tab stays active (there can be several right after a switch) doesn\'t\n'
        '  // replay it, only a genuine switch to a different tab should.\n'
        '  let lastAnimatedTabId: string | null = null;':
            '  // Stable portal nodes enter once; returning tabs are shown immediately.\n'
            '  const enteredNodes = new WeakSet<HTMLDivElement>();',
        '        // Plays a quick opacity fade-in on the tab that just became active.\n'
        '        // Only play it on an actual switch into this tab -- gating on the\n'
        '        // class alone replayed the animation on every unrelated re-render\n'
        '        // that happened while the tab was still active (any render after\n'
        '        // animationend had stripped the class), which looked like the\n'
        '        // panel kept growing for up to a second after switching.\n'
        '        if (activeInline && lastAnimatedTabId !== tab.id) {\n'
        '          lastAnimatedTabId = tab.id;\n'
        '          node.classList.remove("motion-workspace-enter");\n'
        '          // Force a reflow so re-adding the class restarts the animation\n'
        '          // instead of no-oping because it was already removed this tick.\n'
        '          void node.offsetWidth;\n':
            '        if (activeInline && !enteredNodes.has(node)) {\n'
            '          enteredNodes.add(node);\n',
        '          if (lastAnimatedTabId === tab.id) lastAnimatedTabId = null;\n': '',
    }
    for before, after in replacements.items():
        if source.count(before) != 1:
            raise RuntimeError("上游标签舞台动画已变化，需要先核对节点与会话生命周期。")
        source = source.replace(before, after, 1)
    return source


def patch_source_benchmark(source, module):
    """Observe the existing ordered startup without changing its ready boundary."""
    prefix = suffix = ""
    def replace(before, after):
        nonlocal source
        if source.count(before) != 1:
            raise RuntimeError("上游启动计时入口已变化，需要先核对阶段边界。")
        source = source.replace(before, after, 1)

    imports = 'sourceBenchmark, sourceBenchmarkNow'
    if module == "starter":
        source = ('import { ' + imports + ' } from "./plugins/sandbox/source-benchmark.js";\n'
                  + source)
        replace('installConsoleCapture();',
                'installConsoleCapture();\nsourceBenchmark("backend-module-loaded");')
        replace('  const initStartTime = Date.now();',
                '  const initStartTime = Date.now();\n  let sourcePhaseStarted = sourceBenchmarkNow();')
        checkpoints = [
            ('    const systemCrypto = SystemCrypto.getInstance();', "environment"),
            ('    const { needsExplicitPersist, resolveDatabaseDialect } =', "crypto"),
            ('    const { backupBeforeUpgrade } = await import("./boot.js");', "database-dialect-import"),
            ('    await AutoSSLSetup.initialize();', "upgrade-backup"),
            ('    const dbModule = await import("./database/db/index.js");', "ssl"),
            ('    await dbModule.initializeDatabase();', "database-import"),
            ('    databaseOpen = true;', "database-initialize"),
            ('    const { runCoreBootMigrations } = await import("./boot.js");', "trusted-proxy"),
            ('    // Status comes from whichever plugin provides it; none means unknown.', "core-migrations"),
            ('    // Counted before the desktop user is provisioned,', "host-status"),
            ('    const { serverReady, closeSourceHttpServers } = await import("./database/database.js");', "desktop-user"),
            ('    closeSourceHttp = closeSourceHttpServers;', "http-import"),
            ('    // Before any role is edited: a role may hold a plugin permission whose', "http-ready"),
            ('    // Plugins serve their routes under /plugin-api/<id>/ and /plugin-ws/<id>/', "known-permissions"),
            ('    try {\n      const { startOperationsMaintenance } =', "security"),
            ('      const { initializePlugins } = await import("./plugins/index.js");', "operations-maintenance"),
            ('      const loaded = await initializePlugins({ freshInstall });', "plugins-import"),
            ('      if (loaded.length > 0) {', "plugins-initialize"),
            ('      const { startPluginAutoUpdate } =', "plugin-data-migrations"),
            ('    systemLogger.success("Termix backend started successfully", {', "backend-complete"),
        ]
        for anchor, name in checkpoints:
            indent = anchor[:len(anchor) - len(anchor.lstrip())]
            replace(anchor, indent + f'sourceBenchmark("{name}", sourcePhaseStarted);\n'
                    + indent + 'sourcePhaseStarted = sourceBenchmarkNow();\n' + anchor)
    elif module == "index":
        source = ('import { ' + imports + ' } from "./sandbox/source-benchmark.js";\n' + source)
        begin = source.index('export async function initializePlugins(')
        end = source.index('/** Mirrors loader state', begin)
        prefix, source, suffix = source[:begin], source[begin:end], source[end:]
        replace('  const { loader: pluginLoader } = getPluginRuntime();\n\n  const { applyStoredPluginChoices }',
                '  let sourcePhaseStarted = sourceBenchmarkNow();\n'
                '  const { loader: pluginLoader } = getPluginRuntime();\n'
                '  sourceBenchmark("plugins-runtime", sourcePhaseStarted);\n'
                '  sourcePhaseStarted = sourceBenchmarkNow();\n\n  const { applyStoredPluginChoices }')
        checkpoints = [
            ('  const { loadStoredRevocations } = await import("./revocations.js");', "plugins-choices"),
            ('  const { loadCommunityLooks } = await import("./community-looks.js");', "plugins-revocations"),
            ('  const loaded = await pluginLoader.loadAll();', "plugins-looks"),
            ('  if (loaded.length === 0) {', "plugins-load"),
            ('  if (!fresh) {', "plugins-seed"),
            ('  await syncCapabilityGrants(loaded);', "plugins-install"),
            ('  const { noteSignerChanges } = await import("./signers.js");', "plugins-grants"),
            ('  if (loaded.some((plugin) => plugin.source === "bundled")) {', "plugins-signers"),
            ('  const records = await createCurrentPluginRepository().listAll();\n  const enabled', "plugins-onboarding"),
            ('  startupCandidates = new Set(candidates);', "plugins-permissions"),
            ('  await persistRuntimeState(loaded);', "plugins-activate-all"),
            ('  const { updateStuckSyncProvider } = await import("./manage.js");', "plugins-persist"),
        ]
        for anchor, name in checkpoints:
            replace(anchor, f'  sourceBenchmark("{name}", sourcePhaseStarted);\n'
                    + '  sourcePhaseStarted = sourceBenchmarkNow();\n' + anchor)
    elif module == "loader":
        source = ('import { ' + imports + ' } from "./sandbox/source-benchmark.js";\n' + source)
        replace('    for (const id of order) {\n      try {\n        await this.activate(id);',
                '    for (const id of order) {\n      const sourcePhaseStarted = sourceBenchmarkNow();\n'
                '      try {\n        await this.activate(id);')
        anchor = '          { operation: "plugin_activate" },\n        );\n      }\n    }\n\n    return { activated, blocked, failed };'
        replace(anchor, anchor.replace('      }\n    }',
                '      } finally {\n        sourceBenchmark("plugin-activate", sourcePhaseStarted, id);\n      }\n    }'))
    elif module == "supervisor":
        source = ('import { ' + imports + ', sourceBenchmarkEnabled, sourceBenchmarkChild } '
                  'from "./source-benchmark.js";\n' + source)
        replace('    const flags = buildChildFlags({',
                '    let sourcePhaseStarted = sourceBenchmarkNow();\n    const flags = buildChildFlags({')
        replace('    const child = await getSpawner().spawn({',
                '    sourceBenchmark("plugin-flags", sourcePhaseStarted, this.id);\n'
                '    sourcePhaseStarted = sourceBenchmarkNow();\n    const child = await getSpawner().spawn({')
        replace('    this.child = child;',
                '    sourceBenchmark("plugin-spawn", sourcePhaseStarted, this.id);\n'
                '    sourcePhaseStarted = sourceBenchmarkNow();\n    this.child = child;')
        replace('    const entryUrl = pathToFileURL(this.spec.entryPath).href;',
                '    sourceBenchmark("plugin-context", sourcePhaseStarted, this.id);\n'
                '    const entryUrl = pathToFileURL(this.spec.entryPath).href;')
        replace('        await bridge.endpoint.call("init", [bridge.initConfig(entryUrl)]);',
                '        sourcePhaseStarted = sourceBenchmarkNow();\n'
                '        const sourceInit = await bridge.endpoint.call("init", [{\n'
                '          ...bridge.initConfig(entryUrl), sourceBenchmark: sourceBenchmarkEnabled(),\n'
                '        }]);\n'
                '        sourceBenchmark("plugin-init", sourcePhaseStarted, this.id);\n'
                '        sourceBenchmarkChild(sourceInit, this.id);')
        replace('        await bridge.endpoint.call("activate", []);',
                '        sourcePhaseStarted = sourceBenchmarkNow();\n'
                '        const sourceActivate = await bridge.endpoint.call("activate", []);\n'
                '        sourceBenchmark("plugin-activate-rpc", sourcePhaseStarted, this.id);\n'
                '        sourceBenchmarkChild(sourceActivate, this.id);')
    elif module == "child":
        replace('  extraCaCertificates?: string[];',
                '  extraCaCertificates?: string[];\n  sourceBenchmark?: boolean;')
        replace('let config: InitConfig;',
                'let config: InitConfig;\nlet sourceMeasuring = false;\n'
                'let sourceMetrics: Record<string, number> = {};\n'
                'const sourceNow = () => sourceMeasuring ? performance.now() : 0;\n'
                'const sourceNote = (name: string, started: number) => {\n'
                '  if (sourceMeasuring) sourceMetrics[name] = performance.now() - started;\n};')
        replace('  config = cfg as InitConfig;',
                '  config = cfg as InitConfig;\n  sourceMeasuring = config.sourceBenchmark === true;\n'
                '  sourceMetrics = {};\n  let sourcePhaseStarted = sourceNow();')
        checkpoints = [
            ('  expressModule = (await import("express")).default;', "child-trust"),
            ('  // Narrow imports: the package root costs over 100 MB of parse garbage.', "child-express-import"),
            ('  pluginModule = (await import(config.entryUrl)) as typeof pluginModule;', "child-table-import"),
            ('  const def = (pluginModule as { default?: typeof pluginModule }).default;', "child-entry-import"),
        ]
        for anchor, name in checkpoints:
            replace(anchor, f'  sourceNote("{name}", sourcePhaseStarted);\n'
                    + '  sourcePhaseStarted = sourceNow();\n' + anchor)
        replace('  if (!pluginModule.activate && def) pluginModule = def;\n  return true;',
                '  if (!pluginModule.activate && def) pluginModule = def;\n'
                '  return sourceMeasuring ? { sourceBenchmark: sourceMetrics } : true;')
        replace('  const ctx = buildCtx();',
                '  sourceMetrics = {};\n  let sourcePhaseStarted = sourceNow();\n  const ctx = buildCtx();')
        replace('  await pluginModule.activate(ctx);',
                '  sourceNote("child-context", sourcePhaseStarted);\n  sourcePhaseStarted = sourceNow();\n'
                '  await pluginModule.activate(ctx);\n'
                '  sourceNote("child-activate", sourcePhaseStarted);\n  sourcePhaseStarted = sourceNow();')
        replace('  setTimeout(() => collect?.(), 1000).unref();\n  return true;',
                '  setTimeout(() => collect?.(), 1000).unref();\n'
                '  sourceNote("child-gc", sourcePhaseStarted);\n'
                '  return sourceMeasuring ? { sourceBenchmark: sourceMetrics } : true;')
    else:
        raise ValueError("Unknown source benchmark module")
    return prefix + source + suffix


def prepare(*, offline=False):
    check_platform()
    if not shutil.which("node") or not shutil.which("npm"):
        raise RuntimeError("需要 Node.js 22.12 或更新版本及 npm。")
    check_node_runtime()
    RUNTIME.mkdir(exist_ok=True)
    if not (UPSTREAM / ".git").is_dir():
        if offline:
            raise RuntimeError("尚未准备 Termix 源码，请先联网运行 desktop/prepare.py。")
        run(["git", "clone", "--depth", "1", "--branch", "v" + LOCK["version"], LOCK["repository"], UPSTREAM])
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=UPSTREAM, text=True).strip()
    if revision != LOCK["commit"]:
        raise RuntimeError("Termix 版本与固定版本不一致；未自动修改已有检出。")
    index = subprocess.check_output(["git", "show", "HEAD:index.html"], cwd=UPSTREAM, text=True)
    (UPSTREAM / "index.html").write_text(patch_html_branding(index, APP_NAME, VERSION))
    for relative, patch in (
        ("src/ui/contexts/BrandingContext.tsx", patch_branding_context),
        ("src/backend/database/routes/branding-settings.ts", patch_branding_settings),
    ):
        original = subprocess.check_output(["git", "show", "HEAD:" + relative], cwd=UPSTREAM, text=True)
        (UPSTREAM / relative).write_text(patch(original, APP_NAME, VERSION))
    # Production UI shares one module graph with the diagnostic entry. The
    # official developer runner and Vite server keep their upstream behavior.
    vite = subprocess.check_output(["git", "show", "HEAD:vite.config.ts"], cwd=UPSTREAM, text=True)
    chunk_output = '      output: {\n        manualChunks: getManualChunk,'
    if vite.count('    rollupOptions: {\n') != 1 or vite.count(chunk_output) != 1:
        raise RuntimeError("上游前端构建入口已变化，需要先核对共享诊断模块契约。")
    vite = vite.replace('    rollupOptions: {\n',
        '    rollupOptions: {\n      input: { "source-diagnostics": '
        + json.dumps(str(ROOT / "desktop/source-diagnostics.ts")) + ' },\n', 1)
    vite = vite.replace(chunk_output,
        '      output: {\n'
        '        entryFileNames: (chunk) => chunk.name === "source-diagnostics" ? "source-diagnostics.js" : "assets/[name]-[hash].js",\n'
        '        manualChunks: getManualChunk,', 1)
    (UPSTREAM / "vite.config.ts").write_text(vite)
    runner = subprocess.check_output(["git", "show", "HEAD:scripts/dev.mjs"], cwd=UPSTREAM, text=True)
    (UPSTREAM / "scripts/dev.mjs").write_text(runner)
    electron = subprocess.check_output(["git", "show", "HEAD:electron/main.cjs"], cwd=UPSTREAM, text=True)
    electron = patch_app_branding(electron, APP_NAME, VERSION)
    entry = '  if (isDev) {\n    mainWindow.loadURL("http://localhost:5173");\n    mainWindow.webContents.openDevTools();'
    replacement = (
        '  if (process.env.LM_RESTART_ONLY === "true") {\n'
        f'    require({json.dumps(str(ROOT / "desktop/renderer-diagnostics.cjs"))}).attachRendererDiagnostics(mainWindow.webContents, {{\n'
        '      probeFile: process.env.LM_RENDERER_PROBE_FILE,\n'
        '      dataDir: app.getPath("userData"),\n'
        '      appVersion: ' + json.dumps(VERSION) + ',\n'
        '      log: (entry) => console.error("[renderer]", JSON.stringify(entry)),\n'
        '    });\n'
        '  }\n'
        '  if (isDev) {\n    mainWindow.loadURL("http://localhost:5173");\n'
        '    if (process.env.LM_RESTART_ONLY !== "true" || process.env.LM_DESKTOP_DEBUG === "1") mainWindow.webContents.openDevTools();'
    )
    if electron.count(entry) != 1:
        raise RuntimeError("上游桌面入口已变化，需要先核对窗口加载契约。")
    electron = electron.replace(entry, replacement, 1)
    development = 'const isDev = process.env.NODE_ENV === "development" || !app.isPackaged;'
    if electron.count(development) != 1:
        raise RuntimeError("上游桌面测试入口已变化，需要先核对运行契约。")
    electron = electron.replace(development,
        'if (process.env.LM_RENDERER_SMOKE === "true") app.commandLine.appendSwitch("use-mock-keychain");\n' + development, 1)
    cache_startup = "  await clearElectronClientCacheIfBuildChanged();\n  await clearElectronJwtCookiesAtStartup();"
    if electron.count(cache_startup) != 1:
        raise RuntimeError("上游桌面缓存入口已变化，需要先核对源码刷新契约。")
    # Source revisions share one upstream version. Refresh the actual window's
    # HTTP partition so failed module responses cannot survive a source restart.
    electron = electron.replace(cache_startup,
        '  await clearElectronClientCacheIfBuildChanged();\n'
        '  if (process.env.LM_RESTART_ONLY === "true") {\n'
        '    await session.fromPartition(termixSessionPartition).clearCache();\n'
        '  }\n  await clearElectronJwtCookiesAtStartup();', 1)
    (UPSTREAM / "electron/main.cjs").write_text(electron)
    assets = subprocess.check_output(["git", "show", "HEAD:src/backend/plugins/assets.ts"], cwd=UPSTREAM, text=True)
    send_file = "res.sendFile(file, (error) => {"
    rest = "      const rest = params[1];\n      const file ="
    if assets.count(send_file) != 1 or assets.count(rest) != 1:
        raise RuntimeError("上游静态资源接口已变化，需要先核对文件服务边界。")
    # Reject hidden URL segments, but allow hidden ancestors of validated
    # runtime files. Font fallbacks may live outside frameDir in public/fonts.
    assets = assets.replace(rest,
        '      const rest = params[1];\n      if (rest.split("/").some((part) => part.startsWith("."))) {\n'
        '        res.status(404).json({ error: "Not found" });\n        return;\n      }\n      const file =', 1)
    assets = assets.replace(send_file,
        "res.sendFile(path.basename(file), { root: path.dirname(file) }, (error) => {", 1)
    (UPSTREAM / "src/backend/plugins/assets.ts").write_text(assets)
    for relative, patch in (
        ("src/backend/plugins/sandbox/child/runtime.ts", patch_sandbox_http_child),
        ("src/backend/plugins/sandbox/bridge.ts", patch_sandbox_http_bridge),
        ("src/backend/plugins/sandbox/rpc.ts", patch_sandbox_http_rpc),
        ("src/backend/database/database.ts", patch_source_static_database),
        ("src/backend/starter.ts", patch_source_static_starter),
        ("src/backend/utils/embedded-host.ts", patch_source_static_host),
        ("src/ui/plugin-host/loader.ts", patch_source_static_loader),
        ("src/ui/look/theme-css.ts", patch_source_static_theme),
        ("src/ui/shell/stage/tab-stage-store.ts", patch_tab_stage_layout),
    ):
        original = subprocess.check_output(["git", "show", "HEAD:" + relative], cwd=UPSTREAM, text=True)
        (UPSTREAM / relative).write_text(patch(original))
    benchmark = (ROOT / "desktop/source-benchmark.ts").read_text()
    plugin_id = json.loads((PLUGIN / "manifest.json").read_text())["id"]
    benchmark = benchmark.replace('/* source-locked-plugins */ []', json.dumps([*LOCK["plugins"], plugin_id]))
    (UPSTREAM / "src/backend/plugins/sandbox/source-benchmark.ts").write_text(benchmark)
    for relative, module in (
        ("src/backend/starter.ts", "starter"),
        ("src/backend/plugins/index.ts", "index"),
        ("src/backend/plugins/loader.ts", "loader"),
        ("src/backend/plugins/sandbox/supervisor.ts", "supervisor"),
        ("src/backend/plugins/sandbox/child/runtime.ts", "child"),
    ):
        source = ((UPSTREAM / relative).read_text() if module in {"starter", "child"} else
                  subprocess.check_output(["git", "show", "HEAD:" + relative], cwd=UPSTREAM, text=True))
        (UPSTREAM / relative).write_text(patch_source_benchmark(source, module))
    npm = npm_command()
    if not Path(npm[1]).is_file():
        if offline:
            raise RuntimeError("尚未准备固定版本 npm。")
        run(["npm", "install", "--prefix", RUNTIME / "tooling", "npm@" + LOCK["npm"], "--ignore-scripts", "--no-audit", "--no-fund"])
    if not (UPSTREAM / "node_modules/.package-lock.json").is_file():
        if offline:
            raise RuntimeError("尚未安装 Termix 固定依赖。")
        run([*npm, "ci", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=UPSTREAM)
        run([*npm, "run", "postinstall"], cwd=UPSTREAM)
        run([*npm, "rebuild", "node-pty", "better-sqlite3", "electron"], cwd=UPSTREAM)
    if not (UPSTREAM / "node_modules/electron/path.txt").is_file():
        if offline:
            raise RuntimeError("尚未准备 Electron 开发运行时。")
        run([npm[0], "node_modules/electron/install.js"], cwd=UPSTREAM)
    modules = PLUGIN / "node_modules"
    if not modules.exists():
        modules.symlink_to(UPSTREAM / "node_modules", target_is_directory=True)
    source_builder = [npm[0], ROOT / "desktop/source-builds.mjs", UPSTREAM, ROOT / "desktop"]
    run([*source_builder, "--sdk-only"])
    prepare_plugin_runtime(npm, offline=offline)
    cli = UPSTREAM / "packages/plugin-sdk/cli/index.mjs"
    with (RUNTIME / "source-builds.lock").open("a") as source_lock:
        fcntl.flock(source_lock, fcntl.LOCK_EX)
        run([npm[0], cli, "build"], cwd=PLUGIN)
        # .tmxplug is an internal source-runtime asset, not an application installer.
        run([npm[0], cli, "pack", "--out", RUNTIME / "plugins"], cwd=PLUGIN)
        artifact = RUNTIME / "plugins/local-linux-manager-1.0.0.tmxplug"
        # This is a derived bundle selection inside the ignored upstream checkout.
        # Every official artifact retains the checksum from that pinned commit.
        original = subprocess.check_output(["git", "show", "HEAD:docker/bundled-plugins.json"], cwd=UPSTREAM, text=True)
        catalog = {entry["id"]: entry for entry in json.loads(original)["plugins"]}
        selected = []
        for identifier in LOCK["plugins"]:
            entry = dict(catalog[identifier])
            entry.pop("defaultLook", None)
            entry["tier"] = "minimal"
            entry["onboarding"] = {"recommended": True, "consent": False}
            selected.append(entry)
            if offline and not (UPSTREAM / "node_modules/.cache/termix-bundled-plugins" / (entry["sha256"] + ".tmxplug")).is_file():
                raise RuntimeError("官方插件尚未缓存，请先联网运行 desktop/prepare.py。")
        selected.append({
            "id": "local-linux-manager", "source": "tmxplug", "path": str(artifact),
            "sha256": hashlib.sha256(artifact.read_bytes()).hexdigest(),
            "tier": "minimal", "defaultLook": True,
            "onboarding": {"recommended": True, "consent": False},
        })
        # Local sources are rebuilt by the upstream development runner. The
        # compiled local artifact is also a valid fallback when no watcher runs.
        bundle = {"plugins": selected}
        (UPSTREAM / "docker/bundled-plugins.json").write_text(json.dumps(bundle, indent=2) + "\n")
    run([sys.executable, ROOT / "desktop/verify_upstream.py"], cwd=ROOT)
    run(source_builder)


def main():
    parser = argparse.ArgumentParser(description="准备 Termix 源码运行依赖，不生成安装包")
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    try:
        prepare(offline=args.offline)
    except (OSError, RuntimeError, subprocess.CalledProcessError) as error:
        print("桌面环境准备未完成：" + (str(error) if isinstance(error, RuntimeError) else "请检查依赖准备步骤。"), file=sys.stderr)
        return 1
    print("Termix 固定源码与本地扩展开发环境已准备。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

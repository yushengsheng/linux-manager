import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { transformSync } from "../../.runtime/termix/node_modules/esbuild/lib/main.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const prepare = fs.readFileSync(
  new URL("../prepare.py", import.meta.url),
  "utf8",
);
const upstream = (file) =>
  execFileSync("git", ["show", `HEAD:${file}`], {
    cwd: path.join(root, ".runtime/termix"),
    encoding: "utf8",
  });
const database = upstream("src/backend/database/database.ts");
const starter = upstream("src/backend/starter.ts");
const express = createRequire(path.join(root, ".runtime/termix/package.json"))(
  "express",
);
const { JSDOM } = createRequire(
  path.join(root, ".runtime/termix/package.json"),
)("jsdom");

function patch(source, helper) {
  const output = spawnSync(
    path.join(root, ".venv/bin/python"),
    [
      "-I",
      "-c",
      `
import ast,json,sys
p=json.load(sys.stdin)
f=next(n for n in ast.parse(p['prepare']).body if isinstance(n,ast.FunctionDef) and n.name==p['helper'])
ns={}
exec(compile(ast.Module(body=[f],type_ignores=[]),'<source-static-patch>','exec'),ns)
try: print(json.dumps({'source':ns[p['helper']](p['source'])}))
except RuntimeError as e: print(json.dumps({'error':str(e)}))
`,
    ],
    {
      input: JSON.stringify({ prepare, source, helper }),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.ifError(output.error);
  assert.equal(output.status, 0, output.stderr);
  return JSON.parse(output.stdout);
}

const fixed = patch(database, "patch_source_static_database");
const fixedStarter = patch(starter, "patch_source_static_starter");
assert.equal(fixed.error, undefined);
assert.equal(fixedStarter.error, undefined);

function listenerFixture({
  source = true,
  uiPort = 0,
  security = async () => {},
} = {}) {
  const declarations = fixed.source.slice(
    fixed.source.indexOf("const httpServer = http.createServer(app);"),
    fixed.source.indexOf("// Plugin sockets ride this server"),
  );
  const ready = fixed.source.slice(
    fixed.source.indexOf("export const serverReady = new Promise<void>"),
    fixed.source.indexOf("\nconst sslConfig = getTlsConfig();"),
  );
  assert.match(ready, /listen\(5173, "127\.0\.0\.1"/);
  const code = transformSync(
    (declarations + "\n" + ready)
      .replaceAll("export ", "")
      .replace("listen(5173,", `listen(${uiPort},`),
    { loader: "ts", format: "cjs" },
  ).code;
  const state = new Function(
    "http",
    "app",
    "fs",
    "uploadsDir",
    "initializeSecurity",
    "attachPluginWebSockets",
    "process",
    "HTTP_PORT",
    code +
      "\nreturn {serverReady,closeSourceHttpServers,getServers:()=>[httpServer,sourceUiServer]};",
  )(
    http,
    (_req, res) => res.end("same app"),
    { existsSync: () => true },
    "/fixture/uploads",
    security,
    () => {},
    { env: { LM_SOURCE_STATIC: source ? "true" : undefined } },
    0,
  );
  const cleanup = async () => {
    await Promise.all(
      state
        .getServers()
        .filter(Boolean)
        .map(
          (server) =>
            new Promise((resolve) => {
              if (!server.listening) return resolve();
              server.close(resolve);
              server.closeAllConnections();
            }),
        ),
    );
  };
  return { ...state, cleanup };
}

test("source static mode serves the same app on two loopback listeners and closes both", async () => {
  const f = listenerFixture();
  try {
    await f.serverReady;
    const servers = f.getServers();
    assert.equal(servers.length, 2);
    assert.notEqual(servers[0].address().port, servers[1].address().port);
    for (const server of servers) {
      assert.equal(server.address().address, "127.0.0.1");
      const response = await fetch(
        `http://127.0.0.1:${server.address().port}/fixture`,
      );
      assert.equal(await response.text(), "same app");
    }
    f.closeSourceHttpServers();
    for (const server of servers) assert.equal(server.listening, false);
  } finally {
    await f.cleanup();
  }
});

test("ordinary development creates one listener and source shutdown does not claim it", async () => {
  const f = listenerFixture({ source: false });
  try {
    await f.serverReady;
    f.closeSourceHttpServers();
    assert.equal(f.getServers()[0].listening, true);
    assert.equal(f.getServers()[1], null);
  } finally {
    await f.cleanup();
  }
});

test("an occupied frontend port rejects readiness and source cleanup closes its API peer", async () => {
  const occupied = http.createServer();
  await new Promise((resolve) => occupied.listen(0, "127.0.0.1", resolve));
  const f = listenerFixture({ uiPort: occupied.address().port });
  try {
    await assert.rejects(f.serverReady, { code: "EADDRINUSE" });
    f.closeSourceHttpServers();
    assert.equal(f.getServers()[0].listening, false);
  } finally {
    await f.cleanup();
    await new Promise((resolve) => occupied.close(resolve));
  }
});

test("security initialization failure rejects readiness before creating a frontend listener", async () => {
  const f = listenerFixture({
    security: async () => {
      throw new Error("fixture security failure");
    },
  });
  try {
    await assert.rejects(f.serverReady, /fixture security failure/);
    assert.equal(f.getServers()[1], null);
    f.closeSourceHttpServers();
  } finally {
    await f.cleanup();
  }
});

test("shutdown during initialization cannot start a new frontend listener", async () => {
  let finish, entered;
  const wait = new Promise((resolve) => {
    finish = resolve;
  });
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const f = listenerFixture({
    security: async () => {
      entered();
      await wait;
    },
  });
  try {
    await started;
    f.closeSourceHttpServers();
    finish();
    await assert.rejects(f.serverReady, /SOURCE_START_STOPPED/);
    assert.equal(f.getServers()[1], null);
  } finally {
    finish();
    await f.cleanup();
  }
});

test("the existing startup owns the source HTTP close callback without importing during shutdown", () => {
  assert.match(
    fixedStarter.source,
    /name: "source-http", run: \(\) => closeSourceHttp\?\.\(\)/,
  );
  assert.match(
    fixedStarter.source,
    /closeSourceHttp = closeSourceHttpServers;\s+await serverReady/,
  );
  assert.match(fixed.source, /SOURCE_FRONTEND_MISSING/);
  assert.match(fixed.source, /sourceUiServer!\.listen\(5173, "127\.0\.0\.1"/);
  assert.match(
    fixed.source,
    /const HTTP_PORT = Number\(process\.env\.EMBEDDED_BACKEND_PORT\) \|\| 30001/,
  );
});

test("changed upstream startup anchors refuse mutation", () => {
  assert.match(
    patch(
      database.replace(
        "const frontendDistPaths = [",
        "const differentPaths = [",
      ),
      "patch_source_static_database",
    ).error,
    /启动与关闭契约/,
  );
  assert.match(
    patch(
      starter.replace(
        "let persistOnShutdown = false;",
        "let persistOnShutdown = true;",
      ),
      "patch_source_static_starter",
    ).error,
    /关闭契约/,
  );
});

test("source SPA and shell assets stay on the page listener while existing API routes retain their responses", async (t) => {
  const os = await import("node:os");
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "source-static-route-"),
  );
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "assets"));
  fs.writeFileSync(
    path.join(directory, "index.html"),
    "<!doctype html>fixture shell",
  );
  fs.writeFileSync(
    path.join(directory, "assets/main.js"),
    "export const fixture = true;",
  );
  const app = express();
  app.use((req, _res, next) => {
    Object.defineProperty(req.socket, "localPort", {
      configurable: true,
      get: () => Number(req.headers["x-fixture-port"]),
    });
    next();
  });
  app.get("/health", (_req, res) => res.json({ healthy: true }));
  app.get("/plugin-assets/fixture.js", (_req, res) =>
    res.type("js").send("fixture plugin asset"),
  );
  const start = fixed.source.indexOf("if (frontendDist) {");
  const stop = fixed.source.indexOf("\napp.use(finalErrorHandler);", start);
  const code = transformSync(fixed.source.slice(start, stop), {
    loader: "ts",
    format: "cjs",
  }).code;
  new Function(
    "app",
    "express",
    "frontendDist",
    "path",
    "setAppShellHeaders",
    "importMapHash",
    "staticCacheControl",
    "process",
    "databaseLogger",
    code,
  )(
    app,
    express,
    directory,
    path,
    () => {},
    "fixture-hash",
    () => null,
    { env: { LM_SOURCE_STATIC: "true" } },
    { info() {} },
  );
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const port of [5173, 30001]) {
      const headers = { "x-fixture-port": String(port), Accept: "text/html" };
      for (const route of [
        "/sync/link/session",
        "/assets/main.js",
        "/index.html",
      ]) {
        const response = await fetch(base + route, { headers });
        assert.equal(response.status, port === 5173 ? 200 : 404, route);
        await response.text();
      }
      const asset = await fetch(base + "/plugin-assets/fixture.js", {
        headers,
      });
      assert.equal(asset.status, 200);
      assert.equal(await asset.text(), "fixture plugin asset");
      const health = await fetch(base + "/health", { headers });
      assert.deepEqual(await health.json(), { healthy: true });
    }
  } finally {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
  }
});

test("the second source listener retains numeric loopback Host validation on its real port", () => {
  const result = patch(
    upstream("src/backend/utils/embedded-host.ts"),
    "patch_source_static_host",
  );
  assert.equal(result.error, undefined);
  const code = transformSync(result.source, {
    loader: "ts",
    format: "cjs",
  }).code;
  const env = { ELECTRON_EMBEDDED: "true", LM_SOURCE_STATIC: "true" };
  const module = { exports: {} };
  new Function("module", "exports", "process", code)(module, module.exports, {
    env,
  });
  const refused = module.exports.embeddedHostRefused;
  for (const port of [30001, 5173]) {
    assert.equal(
      refused({
        headers: { host: `localhost:${port}` },
        socket: { localPort: port },
      }),
      false,
    );
    for (const host of [
      "untrusted.invalid:" + port,
      "localhost:43210",
      "localhost",
      "127.0.0.1.evil.invalid:" + port,
    ])
      assert.equal(
        refused({ headers: { host }, socket: { localPort: port } }),
        true,
      );
  }
  assert.equal(
    refused({
      headers: { host: "localhost:5173" },
      socket: { localPort: 30001 },
    }),
    true,
  );
  env.LM_SOURCE_STATIC = "false";
  assert.equal(
    refused({
      headers: { host: "localhost:5173" },
      socket: { localPort: 5173 },
    }),
    true,
  );
});

test("forced TLS keeps source UI HTTP while API redirects and spoofed ports or Hosts cannot bypass", async () => {
  const tlsSource = upstream("src/backend/tls/https-policy.ts");
  const middleware = tlsSource.match(
    /^export async function httpsPolicyMiddleware\([^]*?^}/m,
  )?.[0];
  const urlBuilder = tlsSource.match(/^function httpsUrl\([^]*?^}/m)?.[0];
  assert.ok(middleware && urlBuilder);
  const policyCode = transformSync(
    (urlBuilder + "\n" + middleware).replace("export ", ""),
    { loader: "ts", format: "cjs" },
  ).code;
  const policy = new Function(
    "getTlsConfig",
    "isForceHttpsEnabled",
    "isSecureRequest",
    "HSTS_VALUE",
    "EXEMPT",
    policyCode + "\nreturn httpsPolicyMiddleware;",
  )(
    () => ({ enabled: true, port: 8443 }),
    async () => true,
    () => false,
    "fixture-hsts",
    [],
  );
  const hostSource = patch(
    upstream("src/backend/utils/embedded-host.ts"),
    "patch_source_static_host",
  ).source;
  const hostCode = transformSync(hostSource, {
    loader: "ts",
    format: "cjs",
  }).code;
  const env = { ELECTRON_EMBEDDED: "true", LM_SOURCE_STATIC: "true" };
  const module = { exports: {} };
  new Function("module", "exports", "process", hostCode)(
    module,
    module.exports,
    { env },
  );
  const hook = fixed.source.match(
    /^app.use\(\(req, res, next\) => {\n  if \(process.env.LM_SOURCE_STATIC[^]*?^}\);/m,
  )?.[0];
  assert.ok(hook);
  let sourcePolicy;
  new Function("app", "process", "httpsPolicyMiddleware", hook)(
    {
      use: (value) => {
        sourcePolicy = value;
      },
    },
    { env },
    policy,
  );
  const request = async (port, host, extras = {}) => {
    const headers = { host, ...extras };
    const req = {
      headers,
      socket: { localPort: port },
      path: "/index.html",
      originalUrl: "/index.html",
      get: (name) => headers[name.toLowerCase()],
    };
    const result = { next: false, status: 0, location: "" };
    const res = {
      status: (code) => {
        result.status = code;
        return res;
      },
      json: () => {},
      redirect: (code, value) => {
        result.status = code;
        result.location = value;
      },
    };
    await module.exports.embeddedHostGuard(req, res, () =>
      sourcePolicy(req, res, () => {
        result.next = true;
      }),
    );
    return result;
  };
  assert.equal((await request(5173, "localhost:5173")).next, true);
  assert.equal((await request(30001, "localhost:30001")).status, 308);
  assert.equal(
    (await request(30001, "localhost:30001", { "x-forwarded-port": "5173" }))
      .status,
    308,
  );
  assert.equal((await request(30001, "localhost:5173")).status, 403);
  assert.equal((await request(5173, "untrusted.invalid:5173")).status, 403);
  env.LM_SOURCE_STATIC = "false";
  assert.equal((await request(30001, "localhost:30001")).status, 308);
});

test("both source listeners retain the existing WebSocket Host and authentication checks", async () => {
  const wsSource = upstream("src/backend/plugins/ws.ts");
  const functions = [
    "normalizePath",
    "key",
    "parsePluginWsUrl",
    "reject",
    "handlePluginUpgrade",
    "attachPluginWebSockets",
  ]
    .map((name) => {
      const found = wsSource.match(
        new RegExp(`^(?:export )?(?:async )?function ${name}\\([^]*?^}`, "m"),
      );
      assert.ok(found, name);
      return found[0];
    })
    .join("\n")
    .replaceAll("export ", "")
    .replace(
      'await import("./permissions.js")',
      "await Promise.resolve({ hasCapability: async () => true })",
    );
  const code = transformSync(functions, { loader: "ts", format: "cjs" }).code;
  const hostCode = transformSync(
    patch(
      upstream("src/backend/utils/embedded-host.ts"),
      "patch_source_static_host",
    ).source,
    { loader: "ts", format: "cjs" },
  ).code;
  const module = { exports: {} };
  new Function("module", "exports", "process", hostCode)(
    module,
    module.exports,
    { env: { ELECTRON_EMBEDDED: "true", LM_SOURCE_STATIC: "true" } },
  );
  const users = [],
    routes = new Map([
      [
        "fixture:/socket",
        {
          pluginId: "fixture",
          path: "/socket",
          options: {},
          declared: [],
          rawSockets: new Set(),
          rawHandler: (_req, socket, _head, userId) => {
            users.push(userId);
            socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
            socket.destroy();
          },
        },
      ],
    ]);
  const attachedServers = new Set();
  const attach = new Function(
    "PLUGIN_WS_PREFIX",
    "routes",
    "servers",
    "attachedServers",
    "wakePlugin",
    "isPluginInstalled",
    "isCookieOriginAllowed",
    "verifyToken",
    "runAsActor",
    "bindSocket",
    "embeddedHostRefused",
    "normalizeCookieHeader",
    "pluginLogger",
    code + "\nreturn attachPluginWebSockets;",
  )(
    "/plugin-ws/",
    routes,
    new Map(),
    attachedServers,
    async () => false,
    () => true,
    () => true,
    async (req) =>
      req.headers.authorization === "Bearer fixture-session"
        ? { userId: "fixture-user", sessionId: "fixture-session" }
        : null,
    (_id, _source, run) => run(),
    () => ({ unbind() {} }),
    module.exports.embeddedHostRefused,
    (value) => value,
    { error() {} },
  );
  for (const port of [30001, 5173]) {
    const server = new EventEmitter();
    attach(server);
    attach(server);
    assert.equal(server.listenerCount("upgrade"), 1);
    for (const [host, authorization, status] of [
      [`localhost:${port}`, "", 401],
      [`untrusted.invalid:${port}`, "Bearer fixture-session", 403],
      [`localhost:${port}`, "Bearer fixture-session", 101],
    ]) {
      const socket = new EventEmitter();
      const chunks = [];
      socket.write = (value) => {
        chunks.push(String(value));
        return true;
      };
      socket.destroy = () => socket.emit("close");
      server.emit(
        "upgrade",
        {
          url: "/plugin-ws/fixture/socket",
          headers: { host, authorization },
          socket: { localPort: port },
        },
        socket,
        Buffer.alloc(0),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.match(chunks.join(""), new RegExp(`^HTTP/1.1 ${status} `));
    }
  }
  assert.equal(attachedServers.size, 2);
  assert.deepEqual(users, ["fixture-user", "fixture-user"]);
});

test("source production plugin assets share the shell origin without changing API routing or CSP", () => {
  const original = upstream("src/ui/plugin-host/loader.ts");
  const fixedLoader = patch(original, "patch_source_static_loader");
  assert.equal(fixedLoader.error, undefined);
  const functionSource = fixedLoader.source.match(
    /^function assetUrlWithVersion\([^]*?^}/m,
  )?.[0];
  assert.ok(functionSource);
  const code = transformSync(
    functionSource.replace("import.meta.env.PROD", "production"),
    { loader: "ts", format: "cjs" },
  ).code;
  const make = (production, electron, origin) =>
    new Function(
      "production",
      "isElectron",
      "window",
      "getBackendUrl",
      code + "\nreturn assetUrlWithVersion;",
    )(
      production,
      () => electron,
      { location: { origin } },
      (route) => `http://localhost:30001${route}`,
    );
  const source = make(true, true, "http://localhost:5173");
  for (const file of [
    "frontend.js",
    "frontend.css",
    "locales/en.json",
    "_themes/dark.css",
    "assets/font.woff2",
    "assets/worker.js",
  ]) {
    const route = source("fixture-plugin", file, "fixture-version");
    assert.equal(
      route,
      `/plugin-assets/fixture-plugin/${file}?v=fixture-version`,
    );
    assert.equal(
      new URL(route, "http://localhost:5173").origin,
      "http://localhost:5173",
    );
  }
  for (const read of [
    make(false, true, "http://localhost:5173"),
    make(true, true, "app://termix"),
    make(true, false, "http://localhost:5173"),
    make(true, true, "http://127.0.0.1:5173"),
    make(true, true, "http://localhost.evil.invalid:5173"),
    make(true, false, "null"),
    make(true, true, "http://localhost:43210"),
  ])
    assert.equal(
      read("fixture-plugin", "frontend.js", null),
      "http://localhost:30001/plugin-assets/fixture-plugin/frontend.js",
    );
  assert.equal(
    source("fixture-plugin", "frontend.js", "space + hash#"),
    "/plugin-assets/fixture-plugin/frontend.js?v=space%20%2B%20hash%23",
  );
  assert.equal((fixedLoader.source.match(/const asset =/g) || []).length, 1);
  assert.match(
    patch(
      original.replace('import { getBackendUrl } from "@/main-axios";', ""),
      "patch_source_static_loader",
    ).error,
    /同源加载契约/,
  );
});

test("an old cached theme is normalized before its first stylesheet load without changing stored preferences", () => {
  const original = upstream("src/ui/look/theme-css.ts");
  const result = patch(original, "patch_source_static_theme");
  assert.equal(result.error, undefined);
  const code = transformSync(
    result.source
      .replace(/^import[^\n]+\n/gm, "")
      .replace("import.meta.env.PROD", "production"),
    { loader: "ts", format: "cjs" },
  ).code;
  const render = (
    href,
    {
      production = true,
      electron = true,
      page = "http://localhost:5173/",
    } = {},
  ) => {
    const dom = new JSDOM("<!doctype html><head></head><body></body>", {
      url: page,
    });
    const saved = new Map([
      ["termix-theme-css", JSON.stringify({ id: "dark", href })],
      ["vite-ui-theme", "dark"],
      ["fixture-unrelated", "untouched"],
    ]);
    const before = [...saved];
    const localStorage = {
      getItem: (key) => saved.get(key) || null,
      setItem: (key, value) => saved.set(key, value),
      removeItem: (key) => saved.delete(key),
    };
    const module = { exports: {} };
    new Function(
      "module",
      "exports",
      "localStorage",
      "document",
      "window",
      "URL",
      "production",
      "isElectron",
      "arePluginThemesKnown",
      code,
    )(
      module,
      module.exports,
      localStorage,
      dom.window.document,
      dom.window,
      URL,
      production,
      () => electron,
      () => false,
    );
    module.exports.applyThemeCss("dark", undefined);
    const actual = dom.window.document.getElementById("termix-theme-css")?.href;
    assert.deepEqual(
      [...saved],
      before,
      "read normalization cannot clear or overwrite any stored preference",
    );
    dom.window.close();
    return actual;
  };
  for (const host of ["localhost", "127.0.0.1", "[::1]"])
    assert.equal(
      render(
        `http://${host}:30001/plugin-assets/classic-themes/_themes/dark.css?v=fixture#saved`,
      ),
      "http://localhost:5173/plugin-assets/classic-themes/_themes/dark.css?v=fixture#saved",
    );
  const old =
    "http://localhost:30001/plugin-assets/classic-themes/_themes/dark.css";
  for (const options of [
    { production: false },
    { electron: false },
    { page: "http://127.0.0.1:5173/" },
    { page: "app://termix/index.html" },
  ])
    assert.equal(render(old, options), old);
  for (const custom of [
    "https://themes.fixture.invalid/dark.css",
    "http://localhost:30001/custom/dark.css",
    "http://localhost:30002/plugin-assets/classic-themes/_themes/dark.css",
    "https://localhost:30001/plugin-assets/classic-themes/_themes/dark.css",
    "http://fixture-user:fixture-password@localhost:30001/plugin-assets/classic-themes/_themes/dark.css",
  ])
    assert.equal(render(custom), custom);
  assert.match(
    patch(
      original.replace(
        "      return parsed as { id: string; href: string };",
        "      return null;",
      ),
      "patch_source_static_theme",
    ).error,
    /旧档案同源加载契约/,
  );
});

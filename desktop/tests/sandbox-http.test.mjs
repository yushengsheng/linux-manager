import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { transformSync } from "../../.runtime/termix/node_modules/esbuild/lib/main.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const upstream = (relative) =>
  execFileSync("git", ["show", `HEAD:${relative}`], {
    cwd: path.join(root, ".runtime/termix"),
    encoding: "utf8",
  });
const childSource = upstream("src/backend/plugins/sandbox/child/runtime.ts");
const bridgeSource = upstream("src/backend/plugins/sandbox/bridge.ts");
const rpcSource = upstream("src/backend/plugins/sandbox/rpc.ts");
const rpcCode = transformSync(rpcSource, {
  loader: "ts",
  format: "esm",
}).code;
const { Endpoint } = await import(
  `data:text/javascript;base64,${Buffer.from(rpcCode).toString("base64")}`
);
const { streamRequestBody } = await import(
  `data:text/javascript;base64,${Buffer.from(
    transformSync(
      upstream("src/backend/plugins/sandbox/child/request-body.ts"),
      {
        loader: "ts",
        format: "esm",
      },
    ).code,
  ).toString("base64")}`
);
const pumpSource = bridgeSource.match(/^function pump\([^]*?^}/m)?.[0];
assert.ok(pumpSource);
const pump = new Function(
  transformSync(pumpSource, { loader: "ts", format: "cjs" }).code +
    "\nreturn pump;",
)();
const prepare = fs.readFileSync(
  new URL("../prepare.py", import.meta.url),
  "utf8",
);
const python = path.join(root, ".venv/bin/python");

// Execute only the pure patches; never prepare or write to the running checkout.
function patch(source, helper) {
  const result = spawnSync(
    fs.existsSync(python) ? python : "python3",
    [
      "-I",
      "-c",
      `
import ast, json, sys
payload = json.load(sys.stdin)
function = next(node for node in ast.parse(payload["prepare"]).body
                if isinstance(node, ast.FunctionDef) and node.name == payload["helper"])
namespace = {}
exec(compile(ast.Module(body=[function], type_ignores=[]), "<sandbox-http-patch>", "exec"), namespace)
try:
    print(json.dumps({"source": namespace[payload["helper"]](payload["source"])}))
except RuntimeError as error:
    print(json.dumps({"error": str(error)}))
`,
    ],
    {
      input: JSON.stringify({ prepare, source, helper }),
      encoding: "utf8",
      timeout: 10_000,
      env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR },
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const fixedChild = patch(childSource, "patch_sandbox_http_child");
const fixedBridge = patch(bridgeSource, "patch_sandbox_http_bridge");
const fixedRpc = patch(rpcSource, "patch_sandbox_http_rpc");
assert.equal(fixedChild.error, undefined);
assert.equal(fixedBridge.error, undefined);
assert.equal(fixedRpc.error, undefined);
const { Endpoint: FixedEndpoint } = await import(
  `data:text/javascript;base64,${Buffer.from(
    transformSync(fixedRpc.source, {
      loader: "ts",
      format: "esm",
    }).code,
  ).toString("base64")}`
);

function dispatchSource(source) {
  const start = source.indexOf('endpoint.handle("http.dispatch",');
  const end = source.indexOf("\n// ---- WebSockets ----", start);
  assert.ok(start > 0 && end > start);
  return transformSync(source.slice(start, end), {
    loader: "ts",
    format: "cjs",
  }).code;
}
function bridgeDispatch(source) {
  const start = source.indexOf("  private async dispatchHttp(");
  const end = source.indexOf("\n  private requestHeaders(", start);
  assert.ok(start > 0 && end > start);
  return transformSync(
    source
      .slice(start, end)
      .replace("  private async dispatchHttp(", "async function dispatchHttp("),
    {
      loader: "ts",
      format: "cjs",
    },
  ).code;
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

class FixtureResponse extends EventEmitter {
  statusCode = 200;
  headersSent = false;
  writableFinished = false;
  writableEnded = false;
  chunks = [];
  blocked = false;
  status(code) {
    this.statusCode = code;
    return this;
  }
  setHeader() {}
  append() {}
  write(chunk) {
    this.headersSent = true;
    this.chunks.push(Buffer.from(chunk));
    return !this.blocked;
  }
  end() {
    this.writableFinished = this.writableEnded = true;
    this.emit("close");
  }
}

function fixture(
  handler,
  {
    patched = true,
    lateCredits = false,
    rpcPatched = patched,
    raw = false,
    lateBodyFrames = false,
  } = {},
) {
  let receiveCore, receiveChild;
  const credits = [],
    bodyFrames = [],
    bodySids = new Set();
  const Peer = rpcPatched ? FixedEndpoint : Endpoint;
  const core = new Peer(
    {
      send: (value) => {
        if (lateCredits && value.t === "s" && value.op === "c")
          credits.push(value);
        else if (
          lateBodyFrames &&
          value.t === "s" &&
          (["d", "x"].includes(value.op) ||
            (value.op === "e" && bodySids.has(value.s)))
        ) {
          bodySids.add(value.s);
          bodyFrames.push(value);
        } else queueMicrotask(() => receiveChild(value));
      },
      onMessage: (receive) => {
        receiveCore = receive;
      },
    },
    {
      side: "h",
      outboundToken: () => undefined,
      inbound: (_token, run) => run(),
    },
  );
  const child = new Peer(
    {
      send: (value) => queueMicrotask(() => receiveCore(value)),
      onMessage: (receive) => {
        receiveChild = receive;
      },
    },
    {
      side: "c",
      outboundToken: () => undefined,
      inbound: (_token, run) => run(),
    },
  );
  new Function(
    "endpoint",
    "PassThrough",
    "http",
    "app",
    "syncApp",
    "parseCookies",
    "streamRequestBody",
    dispatchSource(patched ? fixedChild.source : childSource),
  )(child, PassThrough, http, handler, handler, () => ({}), streamRequestBody);
  const dispatch = new Function(
    "pluginCookiePrefix",
    "validStatus",
    "ownSetCookies",
    "isSafeHeaderName",
    "streamsBody",
    "pluginUrl",
    "pump",
    bridgeDispatch(patched ? fixedBridge.source : bridgeSource) +
      "\nreturn dispatchHttp;",
  )(
    () => "fixture",
    (value) => value,
    (value) => value,
    () => true,
    () => raw,
    (req) => req.url,
    pump,
  );
  const context = {
    endpoint: core,
    closed: false,
    pluginId: "fixture",
    touch() {},
    mintForCurrentActor: () => "fixture-token",
    liveRequests: new Map(),
    requestHeaders: () => ({}),
    safeBaseUrl: () => "",
    releaseLater() {},
    routerRaw: false,
  };
  const request = (response = new FixtureResponse()) => {
    const req = Object.assign(raw ? new PassThrough() : new EventEmitter(), {
      method: "POST",
      url: "/fixture",
      originalUrl: "/fixture",
      body: raw ? undefined : {},
      ip: "127.0.0.1",
    });
    const errors = [];
    const done = dispatch.call(context, req, response, (error) =>
      errors.push(error),
    );
    return { response, done, errors, req };
  };
  const assertReleased = () => {
    assert.equal(core.streams.size, 0, "core streams");
    assert.equal(child.streams.size, 0, "child streams");
    assert.equal(core.pendingCount, 0, "core RPCs");
    assert.equal(child.pendingCount, 0, "child RPCs");
    assert.equal(context.liveRequests.size, 0, "live HTTP requests");
  };
  const close = () => {
    core.close("fixture complete");
    child.close("fixture complete");
  };
  const flushCredits = async () => {
    for (const value of credits.splice(0)) receiveChild(value);
    await tick();
  };
  const flushBodyFrames = async () => {
    for (const value of bodyFrames.splice(0)) receiveChild(value);
    await tick();
  };
  return {
    core,
    child,
    request,
    assertReleased,
    close,
    flushCredits,
    flushBodyFrames,
  };
}

test("the pinned unpatched HTTP lifecycle retains one child stream per completed request", async () => {
  const f = fixture((_req, res) => res.end("fixture"), { patched: false });
  try {
    for (let index = 0; index < 20; index++) {
      await f.request().done;
      await tick();
    }
    assert.equal(f.core.streams.size, 0);
    assert.equal(f.child.streams.size, 20);
  } finally {
    f.close();
  }
});

test("1000 actual patched HTTP dispatches release both endpoints and retain complete responses", async () => {
  const f = fixture((_req, res) => res.end("fixture body"));
  try {
    for (let index = 0; index < 1000; index++) {
      const call = f.request();
      await call.done;
      await tick();
      assert.equal(
        Buffer.concat(call.response.chunks).toString(),
        "fixture body",
      );
      f.assertReleased();
    }
  } finally {
    f.close();
  }
});

test("the HTTP fix alone still leaks when delayed credits revive closed response writers", async () => {
  const f = fixture((_req, res) => res.end("fixture"), {
    lateCredits: true,
    rpcPatched: false,
  });
  try {
    for (let index = 0; index < 20; index++) {
      await f.request().done;
      await tick();
    }
    await f.flushCredits();
    assert.equal(f.child.streams.size, 20);
  } finally {
    f.close();
  }
});

test("late credit frames cannot recreate completed response streams", async () => {
  const f = fixture((_req, res) => res.end("fixture"), { lateCredits: true });
  try {
    for (let index = 0; index < 1000; index++) {
      await f.request().done;
      await tick();
    }
    f.assertReleased();
    await f.flushCredits();
    f.assertReleased();
  } finally {
    f.close();
  }
});

test("ordinary duplex streams preserve their half-close and can still return data after peer EOF", async () => {
  const f = fixture(null);
  try {
    let peer;
    f.child.handle("fixture.duplex", ([port]) => {
      peer = port;
      return true;
    });
    const local = f.core.openStream();
    const got = [];
    local.on("data", (chunk) => got.push(chunk));
    await f.core.call("fixture.duplex", [local]);
    peer.resume();
    local.end();
    await tick();
    assert.equal(peer.writableEnded, false);
    assert.equal(peer.destroyed, false);
    peer.end(Buffer.from("duplex reply after EOF"));
    await tick();
    assert.equal(Buffer.concat(got).toString(), "duplex reply after EOF");
    f.assertReleased();
  } finally {
    f.close();
  }
});

test("large streamed responses drain all buffered bytes before their child stream closes", async () => {
  const chunk = Buffer.alloc(64 * 1024, 42),
    count = 64;
  const f = fixture((_req, res) => {
    for (let index = 0; index < count; index++) res.write(chunk);
    res.end();
  });
  try {
    const response = new FixtureResponse();
    response.blocked = true;
    const call = f.request(response);
    await tick();
    assert.equal(
      f.child.streams.size,
      1,
      "a backpressured response remains live",
    );
    assert.equal(response.writableEnded, false);
    response.blocked = false;
    response.emit("drain");
    await call.done;
    await tick();
    assert.equal(Buffer.concat(response.chunks).length, chunk.length * count);
    assert.deepEqual(
      Buffer.concat(response.chunks),
      Buffer.alloc(chunk.length * count, 42),
    );
    f.assertReleased();
  } finally {
    f.close();
  }
});

for (const [name, handler] of [
  ["missing handler", null],
  ["next", (_req, _res, next) => next()],
  ["next error", (_req, _res, next) => next(new Error("fixture failure"))],
  [
    "synchronous throw",
    () => {
      throw new Error("fixture failure");
    },
  ],
  [
    "asynchronous rejection",
    async () => {
      throw new Error("fixture failure");
    },
  ],
])
  test(`${name} releases both HTTP endpoints`, async () => {
    const f = fixture(handler);
    try {
      const call = f.request();
      await call.done;
      await tick();
      f.assertReleased();
      assert.equal(call.errors.length, 1);
      assert.equal(
        Boolean(call.errors[0]),
        name.includes("error") ||
          name.includes("throw") ||
          name.includes("rejection"),
      );
    } finally {
      f.close();
    }
  });

test("an early client disconnect settles HTTP dispatch and releases streams without awaiting the handler", async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const f = fixture(async (_req, res) => {
    await pending;
    res.end("late response");
  });
  try {
    const call = f.request();
    await tick();
    call.response.emit("close");
    await call.done;
    await tick();
    f.assertReleased();
    finish();
    await tick();
    f.assertReleased();
    assert.equal(Buffer.concat(call.response.chunks).length, 0);
  } finally {
    finish();
    f.close();
  }
});

test("handoff completes and releases its response port", async () => {
  const f = fixture((_req, res) => res.termixHandOff());
  try {
    await f.request().done;
    await tick();
    f.assertReleased();
  } finally {
    f.close();
  }
});

test("streamed request bodies reach the handler completely and release both body/response endpoints", async () => {
  const body = Buffer.alloc(1024 * 1024, 43);
  const f = fixture(
    async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(Buffer.concat(chunks), body);
      res.end("upload complete");
    },
    { raw: true },
  );
  try {
    const call = f.request();
    call.req.end(body);
    await call.done;
    await tick();
    f.assertReleased();
    assert.equal(
      Buffer.concat(call.response.chunks).toString(),
      "upload complete",
    );
  } finally {
    f.close();
  }
});

test("an early response to a still-open streamed request releases both body/response endpoints", async () => {
  const f = fixture((_req, res) => res.end("early response"), { raw: true });
  try {
    const call = f.request();
    call.req.write(Buffer.alloc(64 * 1024, 43));
    await call.done;
    await tick();
    call.req.end(Buffer.alloc(64 * 1024, 43));
    await tick();
    f.assertReleased();
    assert.equal(
      call.req.isPaused(),
      false,
      "the HTTP source cannot remain paused on a destroyed body port",
    );
  } finally {
    f.close();
  }
});

test("a disconnected client releases an in-flight streamed request and response", async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const f = fixture(
    async () => {
      await pending;
    },
    { raw: true, lateBodyFrames: true },
  );
  try {
    const call = f.request();
    call.req.write(Buffer.alloc(64 * 1024, 43));
    await tick();
    call.response.emit("close");
    await call.done;
    await tick();
    call.req.end(Buffer.alloc(64 * 1024, 43));
    await tick();
    await f.flushBodyFrames();
    f.assertReleased();
    assert.equal(
      call.req.isPaused(),
      false,
      "the HTTP source cannot remain paused after disconnect",
    );
  } finally {
    finish();
    f.close();
  }
});

test("an upload source error sends a terminal frame after in-flight body data", async () => {
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const f = fixture(
    async () => {
      await pending;
    },
    { raw: true, lateBodyFrames: true },
  );
  try {
    const call = f.request();
    call.req.write(Buffer.alloc(64 * 1024, 43));
    await tick();
    call.req.emit("error", new Error("fixture upload interrupted"));
    await tick();
    await f.flushBodyFrames();
    await call.done;
    await tick();
    f.assertReleased();
    call.req.end(Buffer.alloc(64 * 1024, 43));
    await tick();
    f.assertReleased();
    assert.equal(call.errors.length, 1);
    assert.ok(call.errors[0]);
    assert.equal(call.req.isPaused(), false);
  } finally {
    finish();
    f.close();
  }
});

for (const [name, handler] of [
  ["an early response", (_req, res) => res.end("early response")],
  ["next", (_req, _res, next) => next()],
  [
    "a synchronous error",
    () => {
      throw new Error("fixture failure");
    },
  ],
  [
    "an asynchronous error",
    async () => {
      throw new Error("fixture failure");
    },
  ],
])
  test(`in-flight body frames cannot revive upload streams after ${name}`, async () => {
    const f = fixture(handler, { raw: true, lateBodyFrames: true });
    try {
      const call = f.request();
      call.req.end(Buffer.alloc(64 * 1024, 43));
      await call.done;
      await tick();
      await f.flushBodyFrames();
      f.assertReleased();
    } finally {
      f.close();
    }
  });

test("changed or duplicate upstream HTTP anchors refuse the preparation patch", () => {
  for (const source of [
    childSource.replace(
      "  if (!handler) return { next: true };",
      "  if (!handler) return {};",
    ),
    childSource + "\n// ---- WebSockets ----",
  ])
    assert.match(
      patch(source, "patch_sandbox_http_child").error ?? "",
      /流回收契约/,
    );
  for (const source of [
    bridgeSource.replace(
      "      this.liveRequests.delete(token);",
      "      this.liveRequests.clear();",
    ),
    bridgeSource +
      "\n    } finally {\n      this.liveRequests.delete(token);\n      this.releaseLater(token);\n    }",
  ])
    assert.match(
      patch(source, "patch_sandbox_http_bridge").error ?? "",
      /流回收契约/,
    );
  for (const source of [
    rpcSource.replace('message.op === "e" &&', 'message.op === "missing" &&'),
    rpcSource +
      '\n        if (message.op === "e" && !this.streams.has(message.s)) return;',
  ])
    assert.match(
      patch(source, "patch_sandbox_http_rpc").error ?? "",
      /流回收契约/,
    );
});

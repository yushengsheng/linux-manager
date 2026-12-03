import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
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
const modules = {
  starter: "src/backend/starter.ts",
  index: "src/backend/plugins/index.ts",
  loader: "src/backend/plugins/loader.ts",
  supervisor: "src/backend/plugins/sandbox/supervisor.ts",
  child: "src/backend/plugins/sandbox/child/runtime.ts",
};
const originals = Object.fromEntries(
  Object.entries(modules).map(([key, file]) => [key, upstream(file)]),
);
function patch(sources) {
  const result = spawnSync(
    path.join(root, ".venv/bin/python"),
    [
      "-I",
      "-c",
      `
import ast,json,sys
p=json.load(sys.stdin)
names={'patch_source_benchmark','patch_source_static_starter'}
nodes=[n for n in ast.parse(p['prepare']).body if isinstance(n,ast.FunctionDef) and n.name in names]
ns={}
exec(compile(ast.Module(body=nodes,type_ignores=[]),'<source-benchmark-patch>','exec'),ns)
try:
  result={}
  for name,source in p['sources'].items():
    if name=='starter': source=ns['patch_source_static_starter'](source)
    result[name]=ns['patch_source_benchmark'](source,name)
  print(json.dumps({'sources':result}))
except RuntimeError as e: print(json.dumps({'error':str(e)}))
`,
    ],
    {
      input: JSON.stringify({ prepare, sources }),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const fixed = patch(originals);
assert.equal(fixed.error, undefined);
const source = fs.readFileSync(
  new URL("../source-benchmark.ts", import.meta.url),
  "utf8",
);
const locked = JSON.parse(
  fs.readFileSync(new URL("../upstream.json", import.meta.url)),
).plugins;
const local = JSON.parse(
  fs.readFileSync(new URL("../plugin/manifest.json", import.meta.url)),
).id;
const helperCode = transformSync(
  source.replace(
    "/* source-locked-plugins */ []",
    JSON.stringify([...locked, local]),
  ),
  {
    loader: "ts",
    format: "cjs",
  },
).code;

function helper(flag) {
  const records = [];
  const module = { exports: {} };
  let now = 50;
  new Function(
    "module",
    "exports",
    "process",
    "console",
    "performance",
    helperCode,
  )(
    module,
    module.exports,
    { env: { LM_RENDERER_BENCHMARK: flag } },
    {
      log: (line) =>
        records.push(JSON.parse(line.slice("[source-backend-phase] ".length))),
    },
    { now: () => ++now },
  );
  return { ...module.exports, records };
}

for (const flag of [undefined, "false", "1", "true"]) {
  test(`backend measurements are gated and project fixed fields (${flag ?? "unset"})`, () => {
    const f = helper(flag);
    f.sourceBenchmark("crypto", f.sourceBenchmarkNow());
    f.sourceBenchmark("plugin-activate", f.sourceBenchmarkNow(), local);
    f.sourceBenchmark("private-marker", 0);
    f.sourceBenchmark("plugin-activate", 0, "private-plugin");
    f.sourceBenchmarkChild(
      {
        sourceBenchmark: {
          "child-entry-import": 23.4,
          "child-trust": Infinity,
          "child-context": -1,
          "child-gc": "private-value",
          "child-activate": 30_001,
          "private-field": 10,
        },
        privateData: "private-value",
      },
      local,
    );
    f.sourceBenchmarkChild(
      { sourceBenchmark: { "child-entry-import": 9 } },
      "private-plugin",
    );
    if (flag !== "1" && flag !== "true") return assert.deepEqual(f.records, []);
    assert.deepEqual(
      f.records.map((r) => r.name),
      ["crypto", "plugin-activate", "child-entry-import"],
    );
    assert.equal(f.records[2].durationMs, 23);
    for (const record of f.records) {
      assert.equal(Number.isInteger(record.elapsedMs), true);
      assert.equal(Number.isInteger(record.durationMs), true);
      assert.ok(record.durationMs >= 0);
      assert.deepEqual(
        Object.keys(record).sort(),
        record.plugin
          ? ["durationMs", "elapsedMs", "name", "plugin"]
          : ["durationMs", "elapsedMs", "name"],
      );
    }
    assert.doesNotMatch(JSON.stringify(f.records), /private/);
  });
}

test("all five instrumentation patches match the locked upstream and compile", () => {
  for (const value of Object.values(fixed.sources)) {
    assert.doesNotThrow(() =>
      transformSync(value, { loader: "ts", format: "esm" }),
    );
  }
  assert.match(
    fixed.sources.starter,
    /sourceBenchmark\("backend-complete"[\s\S]*sendToParent\(\{ type: "backend-ready" \}\)/,
  );
  assert.match(
    fixed.sources.supervisor,
    /sourceBenchmark: sourceBenchmarkEnabled\(\)/,
  );
  assert.match(
    fixed.sources.loader,
    /for \(const id of order\)[\s\S]*await this.activate\(id\)/,
  );
  assert.match(
    fixed.sources.loader,
    /finally \{\s*sourceBenchmark\("plugin-activate", sourcePhaseStarted, id\)/,
  );
});

test("changed startup anchors refuse the instrumentation patch", () => {
  const changed = {
    child: originals.child.replace(
      'expressModule = (await import("express")).default;',
      "expressModule = changed;",
    ),
  };
  assert.match(patch(changed).error, /启动计时入口已变化/);
});

function childFixture(benchmark) {
  let lifecycle = fixed.sources.child.slice(
    fixed.sources.child.indexOf("// ---- Lifecycle ----"),
    fixed.sources.child.indexOf('endpoint.handle("deactivate"'),
  );
  lifecycle = lifecycle.replaceAll("await import(", "await importModule(");
  const declarations = fixed.sources.child.slice(
    fixed.sources.child.indexOf("let config: InitConfig;"),
    fixed.sources.child.indexOf("let pluginModule:"),
  );
  const code = transformSync(declarations + lifecycle, {
    loader: "ts",
    format: "cjs",
  }).code;
  const handlers = new Map(),
    events = [];
  const entry = {
    activate: async (ctx) => {
      assert.deepEqual(ctx, { fixture: true });
      events.push("activate");
    },
  };
  const pluginModule = {};
  const result = new Function(
    "endpoint",
    "trustExtraCertificates",
    "importModule",
    "buildCtx",
    "createChildSyncHost",
    "setPath",
    "SYNC_HOST",
    "collect",
    "setTimeout",
    "performance",
    `
    let pluginModule = {}, expressModule, tableName;
    ${code}
  `,
  )(
    { handle: (name, handler) => handlers.set(name, handler) },
    () => events.push("trust"),
    async (name) => {
      if (name === "express") {
        events.push("express");
        return { default: {} };
      }
      if (name === "./table-name.js") {
        events.push("table");
        return { drizzleTableName() {} };
      }
      events.push("entry");
      return entry;
    },
    () => {
      events.push("context");
      return { fixture: true };
    },
    () => assert.fail("sync capability absent"),
    () => assert.fail("sync capability absent"),
    "sync.host",
    () => events.push("gc"),
    () => ({ unref: () => events.push("timer") }),
    { now: () => 10 },
  );
  assert.equal(result, undefined);
  return {
    handlers,
    events,
    config: {
      pluginId: local,
      entryUrl: "private-entry",
      sourceBenchmark: benchmark,
      manifest: {},
    },
  };
}

for (const measuring of [false, true]) {
  test(`child instrumentation preserves init, activation, GC and result contract (${measuring})`, async () => {
    const f = childFixture(measuring);
    const init = await f.handlers.get("init")([f.config]);
    const activate = await f.handlers.get("activate")([]);
    assert.deepEqual(f.events, [
      "trust",
      "express",
      "table",
      "entry",
      "context",
      "activate",
      "gc",
      "timer",
    ]);
    if (!measuring) {
      assert.equal(init, true);
      assert.equal(activate, true);
    } else {
      assert.deepEqual(Object.keys(init.sourceBenchmark), [
        "child-trust",
        "child-express-import",
        "child-table-import",
        "child-entry-import",
      ]);
      assert.deepEqual(Object.keys(activate.sourceBenchmark), [
        "child-context",
        "child-activate",
        "child-gc",
      ]);
      assert.doesNotMatch(JSON.stringify([init, activate]), /private-entry/);
    }
  });
}

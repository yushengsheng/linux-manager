import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { transformSync } from "../../.runtime/termix/node_modules/esbuild/lib/main.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const upstreamDir = path.join(root, ".runtime/termix");
const require = createRequire(path.join(upstreamDir, "package.json"));
const { JSDOM } = require("jsdom");
const upstream = (file) =>
  execFileSync("git", ["show", `HEAD:${file}`], {
    cwd: upstreamDir,
    encoding: "utf8",
  });
const original = upstream("src/ui/shell/stage/tab-stage-store.ts");
const portals = upstream("src/ui/shell/stage/TabPortals.tsx");
const css = upstream("src/ui/index.css");
const prepare = fs.readFileSync(
  new URL("../prepare.py", import.meta.url),
  "utf8",
);

function patch(source) {
  const result = spawnSync(
    path.join(root, ".venv/bin/python"),
    [
      "-I",
      "-c",
      `
import ast,json,sys
p=json.load(sys.stdin)
f=next(n for n in ast.parse(p['prepare']).body if isinstance(n,ast.FunctionDef) and n.name=='patch_tab_stage_layout')
ns={}
exec(compile(ast.Module(body=[f],type_ignores=[]),'<tab-stage-patch>','exec'),ns)
try: print(json.dumps({'source':ns['patch_tab_stage_layout'](p['source'])}))
except RuntimeError as e: print(json.dumps({'error':str(e)}))
`,
    ],
    {
      input: JSON.stringify({ prepare, source }),
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}
const fixed = patch(original);
assert.equal(fixed.error, undefined);

function load(source, dependencies, document) {
  const code = transformSync(source, {
    loader: "tsx",
    jsx: "automatic",
    format: "cjs",
  }).code;
  const module = { exports: {} };
  new Function("module", "exports", "require", "document", code)(
    module,
    module.exports,
    (name) => dependencies[name] || require(name),
    document,
  );
  return module.exports;
}

test("the locked stage patch replaces replay state with node lifetime and rejects changed anchors", () => {
  assert.match(fixed.source, /new WeakSet<HTMLDivElement>\(\)/);
  assert.doesNotMatch(fixed.source, /lastAnimatedTabId|offsetWidth/);
  assert.match(
    patch(original.replace("void node.offsetWidth;", "readLayout();")).error,
    /标签舞台动画已变化/,
  );
});

async function exerciseStage(source, enterOnce = false) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url: "http://fixture.invalid",
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const saved = new Map(
    Object.keys(globals).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(globals))
    Object.defineProperty(globalThis, key, {
      value,
      writable: true,
      configurable: true,
    });
  const document = dom.window.document;
  let layoutReads = 0;
  Object.defineProperty(dom.window.HTMLElement.prototype, "offsetWidth", {
    configurable: true,
    get: () => {
      layoutReads++;
      return 800;
    },
  });
  const React = require("react");
  const { act, useEffect, useState } = React;
  const { createRoot } = require("react-dom/client");
  const mounts = new Map(),
    unmounts = new Map();
  let root;
  try {
    const { createTabStageStore } = load(source, {}, document);
    const store = createTabStageStore();
    let tabs = [
      { id: "a", type: "page" },
      { id: "b", type: "page" },
      { id: "terminal", type: "terminal" },
      { id: "frame", type: "frame" },
    ];
    const shell = {
      tabs: { list: tabs, activeId: "a", close() {} },
      split: { paneIdByTabId: new Map() },
      callbacks: {},
    };
    function Probe({ id }) {
      const [session] = useState(() => ({ id }));
      const [lines, setLines] = useState([]);
      useEffect(() => {
        mounts.set(id, (mounts.get(id) || 0) + 1);
        return () => unmounts.set(id, (unmounts.get(id) || 0) + 1);
      }, [id]);
      return React.createElement(
        "article",
        { "data-probe": id, "data-session": session.id },
        React.createElement(
          "button",
          { onClick: () => setLines((lines) => [...lines, "line"]) },
          "write",
        ),
        React.createElement("pre", null, lines.join("\n")),
        id === "frame"
          ? React.createElement("iframe", {
              title: "fixture frame",
              src: "about:blank",
            })
          : null,
      );
    }
    const { TabPortals } = load(
      portals,
      {
        "@/components/surface/surface-scope": {
          SurfaceScope: ({ children }) =>
            React.createElement("section", null, children),
        },
        "@/shell/tab-registry": {
          getTabType: (type) => ({ ownBackground: type === "terminal" }),
        },
        "@/shell/tabUtils": {
          renderTabContent: (tab) => React.createElement(Probe, { id: tab.id }),
        },
        "@/shell/controller/ShellControllerProvider": {
          useShellController: () => shell,
          useTabStageStore: () => store,
        },
      },
      document,
    );
    const host = document.createElement("div"),
      stage = document.createElement("main");
    document.body.append(host, stage);
    store.setNormalView(stage);
    root = createRoot(host);
    const render = async (id = shell.tabs.activeId) => {
      shell.tabs = { ...shell.tabs, list: tabs, activeId: id };
      await act(async () => root.render(React.createElement(TabPortals)));
    };
    await render();
    const nodes = new Map(
      tabs.map((tab) => [
        tab.id,
        store.getNode(tab.id, tab.type === "terminal"),
      ]),
    );
    const contents = new Map(
      tabs.map((tab) => [tab.id, nodes.get(tab.id).querySelector("article")]),
    );
    const expectedMounts = new Map(tabs.map((tab) => [tab.id, 1]));
    const expectedUnmounts = new Map(tabs.map((tab) => [tab.id, 0]));
    const frame = contents.get("frame").querySelector("iframe"),
      frameWindow = frame.contentWindow;
    const checkAlive = () => {
      for (const tab of tabs) {
        assert.equal(
          store.getNode(tab.id, tab.type === "terminal"),
          nodes.get(tab.id),
        );
        assert.equal(
          nodes.get(tab.id).querySelector("article"),
          contents.get(tab.id),
        );
        assert.equal(mounts.get(tab.id), expectedMounts.get(tab.id));
        assert.equal(unmounts.get(tab.id) || 0, expectedUnmounts.get(tab.id));
      }
    };
    assert.equal(stage.children.length, 4);
    assert.equal(
      nodes.get("a").classList.contains("motion-workspace-enter"),
      true,
    );
    await act(async () =>
      contents.get("terminal").querySelector("button").click(),
    );
    // Return before the first fade could finish: an existing node must still
    // show immediately, even when reduced motion never dispatches animationend.
    await render("b");
    assert.equal(
      nodes.get("b").classList.contains("motion-workspace-enter"),
      true,
    );
    await render("a");
    assert.equal(
      nodes.get("a").classList.contains("motion-workspace-enter"),
      !enterOnce,
    );
    nodes.get("a").dispatchEvent(new dom.window.Event("animationend"));
    await render();
    assert.equal(
      nodes.get("a").classList.contains("motion-workspace-enter"),
      false,
    );
    const entered = new Set(["a", "b"]);
    for (const id of ["b", "terminal", "frame", "a", "b", "a"]) {
      await render(id);
      checkAlive();
      assert.equal(frame.contentWindow, frameWindow);
      assert.equal(
        nodes.get("terminal").style.visibility,
        id === "terminal" ? "visible" : "hidden",
      );
      assert.equal(
        nodes.get("terminal").style.contentVisibility,
        id === "terminal" ? "" : "hidden",
      );
      assert.equal(
        nodes.get("terminal").classList.contains("motion-workspace-enter"),
        false,
      );
      for (const page of ["a", "b", "frame"])
        assert.equal(nodes.get(page).style.display, page === id ? "" : "none");
      if (id !== "terminal") {
        assert.equal(
          nodes.get(id).classList.contains("motion-workspace-enter"),
          !enterOnce || !entered.has(id),
        );
        entered.add(id);
      }
    }
    assert.equal(
      nodes.get("a").classList.contains("motion-workspace-enter"),
      !enterOnce,
    );
    nodes.get("a").dispatchEvent(new dom.window.Event("animationend"));
    assert.equal(
      nodes.get("a").classList.contains("motion-workspace-enter"),
      false,
    );
    // All three placements happen before a paint. Existing nodes must not
    // request another decorative effect.
    await act(async () => {
      const ownBackground = (tab) => tab.type === "terminal";
      store.place(tabs, "a", new Map(), ownBackground);
      store.place(tabs, "b", new Map(), ownBackground);
      store.place(tabs, "a", new Map(), ownBackground);
    });
    assert.equal(
      nodes.get("a").classList.contains("motion-workspace-enter"),
      !enterOnce,
    );
    assert.equal(
      nodes.get("b").classList.contains("motion-workspace-enter"),
      false,
    );
    checkAlive();
    tabs = [tabs[3], tabs[2], tabs[1], tabs[0]];
    await render();
    checkAlive();
    assert.deepEqual(
      store.portalOrder(tabs).map((tab) => tab.id),
      ["a", "b", "terminal", "frame"],
    );
    const pane = document.createElement("aside");
    document.body.append(pane);
    await act(async () => store.setPaneEl("fixture-pane", pane));
    shell.split.paneIdByTabId = new Map([["terminal", "fixture-pane"]]);
    await render();
    checkAlive();
    assert.equal(nodes.get("terminal").parentElement, pane);
    assert.equal(pane.children.length, 1);
    assert.equal(stage.children.length, 3);
    shell.split.paneIdByTabId = new Map();
    await render();
    checkAlive();
    assert.equal(nodes.get("terminal").parentElement, stage);
    assert.equal(
      contents.get("terminal").querySelector("pre").textContent,
      "line",
    );
    // Ordinary tab nodes also return from panes without another enter effect.
    shell.split.paneIdByTabId = new Map([["a", "fixture-pane"]]);
    await render();
    checkAlive();
    assert.equal(nodes.get("a").parentElement, pane);
    shell.split.paneIdByTabId = new Map();
    await render();
    checkAlive();
    if (enterOnce)
      assert.equal(
        nodes.get("a").classList.contains("motion-workspace-enter"),
        false,
      );
    await act(async () => store.setNormalView(null));
    stage.remove();
    checkAlive();
    const newStage = document.createElement("main");
    document.body.append(newStage);
    await act(async () => store.setNormalView(newStage));
    checkAlive();
    assert.equal(newStage.children.length, 4);
    tabs = tabs.filter((tab) => tab.id !== "b");
    await render();
    checkAlive();
    assert.equal(nodes.get("b").isConnected, false);
    assert.equal(newStage.children.length, 3);
    assert.equal(unmounts.get("b"), 1);
    const closedNode = nodes.get("b"),
      closedContent = contents.get("b");
    tabs = [...tabs, { id: "b", type: "page" }];
    expectedMounts.set("b", 2);
    expectedUnmounts.set("b", 1);
    await render("b");
    nodes.set("b", store.getNode("b", false));
    contents.set("b", nodes.get("b").querySelector("article"));
    checkAlive();
    assert.notEqual(nodes.get("b"), closedNode);
    assert.notEqual(contents.get("b"), closedContent);
    assert.equal(closedNode.isConnected, false);
    assert.equal(newStage.children.length, 4);
    assert.equal(
      nodes.get("b").classList.contains("motion-workspace-enter"),
      true,
    );
    assert.equal(contents.get("b").querySelector("pre").textContent, "");
    await render("a");
    checkAlive();
    if (enterOnce)
      assert.equal(
        nodes.get("a").classList.contains("motion-workspace-enter"),
        false,
      );
    return {
      layoutReads,
      mounts: Object.fromEntries(mounts),
      unmounts: Object.fromEntries(unmounts),
      terminalLines: contents.get("terminal").querySelector("pre").textContent,
    };
  } finally {
    if (root) await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  }
}

test("real upstream portals enter ordinary nodes once and preserve sessions through hot switches, panes and reopening", async () => {
  const before = await exerciseStage(original);
  const after = await exerciseStage(fixed.source, true);
  assert.ok(before.layoutReads > 0);
  assert.equal(after.layoutReads, 0);
  assert.deepEqual({ ...after, layoutReads: 0 }, { ...before, layoutReads: 0 });
});

test("returning tabs stay immediate when reduced motion never emits animationend", () => {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  try {
    const { document, HTMLElement } = dom.window;
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      get: () => assert.fail("returning tabs must not flush layout"),
    });
    const { createTabStageStore } = load(fixed.source, {}, document);
    const store = createTabStageStore();
    store.setNormalView(document.body);
    const tabs = [
      { id: "a", type: "page" },
      { id: "b", type: "page" },
    ];
    const place = (id) => store.place(tabs, id, new Map(), () => false);
    place("a");
    const a = store.getNode("a", false),
      b = store.getNode("b", false);
    assert.equal(a.classList.contains("motion-workspace-enter"), true);
    assert.equal(b.classList.contains("motion-workspace-enter"), false);
    place("b");
    assert.equal(a.classList.contains("motion-workspace-enter"), false);
    assert.equal(b.classList.contains("motion-workspace-enter"), true);
    // CSS animation:none does not emit animationend; no event is sent here.
    place("a");
    place("b");
    assert.equal(a.classList.contains("motion-workspace-enter"), false);
    assert.equal(b.classList.contains("motion-workspace-enter"), false);
    assert.equal(document.body.children.length, 2);
  } finally {
    dom.window.close();
  }
});

test("ordinary fade and reduced-motion rules remain the upstream CSS policy", () => {
  const postcss = require("postcss");
  const stylesheet = postcss.parse(css);
  const durations = new Set();
  stylesheet.walkDecls("--motion-duration-panel", (declaration) =>
    durations.add(declaration.value),
  );
  let fade = false,
    reduced = false;
  stylesheet.walkRules((rule) => {
    if (!rule.selectors?.includes(".motion-workspace-enter")) return;
    rule.walkDecls("animation", (declaration) => {
      if (
        rule.parent.type === "atrule" &&
        rule.parent.name === "media" &&
        rule.parent.params === "(prefers-reduced-motion: reduce)"
      )
        reduced = declaration.value === "none";
      else fade = declaration.value.startsWith("motion-workspace-enter ");
    });
  });
  assert.equal(fade, true);
  assert.equal(reduced, true);
  assert.equal(durations.has("220ms"), true);
  assert.equal(durations.has("1ms"), true);
});

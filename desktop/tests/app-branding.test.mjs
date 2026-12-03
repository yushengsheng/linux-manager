import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "../../.runtime/termix/node_modules/typescript/lib/typescript.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const original = execFileSync("git", ["show", "HEAD:electron/main.cjs"], { cwd: path.join(root, ".runtime/termix"), encoding: "utf8" });
function patch(source, name = "linux服务器管理", version = "0.4.0", functionName = "patch_app_branding") {
  const script = `import ast,json,sys
p=json.load(sys.stdin)
tree=ast.parse(p['prepare'])
f=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name==p['functionName'])
ns={'json':json,'html':__import__('html')}
exec(compile(ast.Module(body=[f],type_ignores=[]),'<branding>','exec'),ns)
try: print(json.dumps({'source':ns[p['functionName']](p['source'],p['name'],p['version'])}))
except RuntimeError: print(json.dumps({'error':'UPSTREAM_CHANGED'}))
`;
  return JSON.parse(execFileSync(path.join(root, ".venv/bin/python"), ["-I", "-c", script], {
    input: JSON.stringify({ source, name, version, functionName, prepare: fs.readFileSync(path.join(root, "desktop/prepare.py"), "utf8") }), encoding: "utf8",
  }));
}

test("application labels show the product version while framework and storage identity stay unchanged", () => {
  const source = patch(original).source;
  assert.doesNotThrow(() => new vm.Script(source));
  const tree = ts.createSourceFile("main.cjs", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const windows = [], tooltips = [], labels = [];
  const visit = (node) => {
    if (ts.isNewExpression(node) && node.expression.getText(tree) === "BrowserWindow")
      windows.push(node.arguments[0].properties.find(property => property.name?.getText(tree) === "title").initializer.text);
    if (ts.isCallExpression(node) && node.expression.getText(tree) === "tray.setToolTip") tooltips.push(node.arguments[0].text);
    if (ts.isPropertyAssignment(node) && node.name.getText(tree) === "label" && node.initializer.text === "linux服务器管理 v0.4.0") labels.push(node);
    ts.forEachChild(node, visit);
  };
  visit(tree);
  assert.ok(windows.includes("linux服务器管理 v0.4.0"));
  assert.deepEqual(tooltips, ["linux服务器管理 v0.4.0"]);
  assert.equal(labels.length, 2);
  assert.match(source, /mainWindow\.on\("page-title-updated", \(event\) => event\.preventDefault\(\)\)/);
  assert.match(source, /applicationVersion: "0.4.0"/);
  assert.equal((source.match(/app\.getVersion\(\)/g) || []).length, (original.match(/app\.getVersion\(\)/g) || []).length);
  assert.equal((source.match(/app\.setPath/g) || []).length, (original.match(/app\.setPath/g) || []).length);
  assert.equal((source.match(/app\.setName/g) || []).length, (original.match(/app\.setName/g) || []).length);
});

test("branding safely quotes labels and rejects changed upstream display anchors", () => {
  const source = patch(original, 'fixture "quoted"', "0.4.1").source;
  assert.doesNotThrow(() => new vm.Script(source));
  assert.equal(patch(original.replace('title: "Termix"', 'title: other')).error, "UPSTREAM_CHANGED");
});

function upstream(relative) {
  return execFileSync("git", ["show", "HEAD:" + relative], { cwd: path.join(root, ".runtime/termix"), encoding: "utf8" });
}

function loadTypeScript(source, dependencies, globals = {}) {
  const module = { exports: {} };
  const compiled = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  vm.runInNewContext(compiled, { module, exports: module.exports,
    require: name => {
      assert.ok(Object.hasOwn(dependencies, name), "Unexpected branding dependency");
      return dependencies[name];
    }, ...globals });
  return module.exports;
}

function brandingHarness() {
  let resolve, reject, reads = 0, index = 0;
  const response = new Promise((yes, no) => { resolve = yes; reject = no; });
  const states = [], effects = [];
  const document = { title: "linux服务器管理 v0.4.0", querySelector: () => null };
  const react = {
    createContext: value => ({ Provider: {}, defaultValue: value }),
    useState: initial => {
      const current = index++;
      if (!(current in states)) states[current] = initial;
      return [states[current], value => { states[current] = value; }];
    },
    useEffect: effect => { if (!effects.length) effects.push(effect); },
    useCallback: callback => callback, useMemo: callback => callback(), useContext: context => context,
  };
  const original = upstream("src/ui/contexts/BrandingContext.tsx");
  const source = patch(original, undefined, undefined, "patch_branding_context").source;
  const context = loadTypeScript(source, {
    react, "react/jsx-runtime": { jsx: (type, props) => ({ type, props }) },
    "@/api/settings-api": { getBranding: () => { reads += 1; return response; } },
    "./branding-document.ts": { BRANDING_ICON_SELECTORS: [], captureDefaultIconHrefs() {}, nextIconHref() {} },
  }, { document });
  const render = () => { index = 0; return context.BrandingProvider({ children: null }).props.value; };
  return { render, effects, resolve, reject, document, reads: () => reads };
}

test("a late branding provider preserves the product name and version from the first paint", async () => {
  const app = brandingHarness();
  assert.equal(app.render().appName, "linux服务器管理 v0.4.0");
  app.effects[0]();
  app.resolve({ appName: "linux服务器管理 v0.4.0", tagline: "", logo: null });
  await new Promise(setImmediate);
  assert.equal(app.render().appName, "linux服务器管理 v0.4.0");
  assert.equal(app.document.title, "linux服务器管理 v0.4.0");
  assert.equal(app.render().ready, true);
  assert.equal(app.reads(), 1);
});

test("stored and newly applied custom branding keeps its fields and displays the current version once", async () => {
  const app = brandingHarness();
  app.render(); app.effects[0]();
  const settings = { appName: "  Custom v1.2.3  ", tagline: "custom tagline", logo: null };
  app.resolve(settings);
  await new Promise(setImmediate);
  assert.equal(app.render().appName, "Custom v1.2.3 v0.4.0");
  assert.equal(app.document.title, app.render().appName);
  assert.equal(settings.appName, "  Custom v1.2.3  ");
  app.render().applyBranding({ ...settings, appName: "Custom v0.4.0" });
  assert.equal(app.render().appName, "Custom v0.4.0");
  assert.equal(app.render().tagline, settings.tagline);
  assert.equal(app.document.title, app.render().appName);
  app.render().applyBranding({ ...settings, appName: " " });
  assert.equal(app.render().appName, "linux服务器管理 v0.4.0");
  assert.equal(app.reads(), 1);
});

test("failed initial branding reads retain the generated product fallback without retrying", async () => {
  const app = brandingHarness();
  app.render(); app.effects[0](); app.reject(new Error("fixture-unavailable"));
  await new Promise(setImmediate);
  assert.equal(app.render().appName, "linux服务器管理 v0.4.0");
  assert.equal(app.document.title, app.render().appName);
  assert.equal(app.render().ready, true);
  assert.equal(app.reads(), 1);
});

test("backend fallback and HTML title use the same generated version without persisting settings", async () => {
  const original = upstream("src/backend/database/routes/branding-settings.ts");
  const source = patch(original, undefined, undefined, "patch_branding_settings").source;
  const branding = loadTypeScript(source, { "../../plugins/registry.js": { consumeByName: () => null } });
  let reads = 0;
  const settings = await branding.resolveBrandingSettings({ get: async () => { reads += 1; return null; } });
  assert.equal(settings.appName, "linux服务器管理 v0.4.0");
  assert.equal(reads, 3);
  assert.equal(patch("<title>Termix</title>", 'A & "B"', "0.4.0", "patch_html_branding").source,
    "<title>A &amp; &quot;B&quot; v0.4.0</title>");
  assert.equal(patch(original.replace('BRANDING_DEFAULT_APP_NAME = "Termix"', 'BRANDING_DEFAULT_APP_NAME = other'),
    undefined, undefined, "patch_branding_settings").error, "UPSTREAM_CHANGED");
});

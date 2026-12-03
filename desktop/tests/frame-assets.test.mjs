import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";

const require = createRequire(new URL("../../.runtime/termix/package.json", import.meta.url));
const express = require("express");
const { createPluginAssetsRouter } = await import(
  new URL("../../.runtime/termix/dist/backend/backend/plugins/assets.js", import.meta.url)
);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

// Preserve the requested path, including dot segments, instead of allowing a
// URL constructor to normalize the traversal before it reaches the router.
function request(server, requestPath) {
  return new Promise((resolve, reject) => {
    const outgoing = http.get({ hostname: "127.0.0.1", port: server.address().port, path: requestPath }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body }));
      response.on("error", reject);
    });
    outgoing.on("error", reject);
  });
}

test("the real frame asset router serves a hidden source checkout without exposing private files", async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "lm-frame-assets-"));
  const checkout = path.join(temporary, ".runtime", "termix");
  const frameDir = path.join(checkout, "dist", "frame");
  const pluginDir = path.join(checkout, ".unpacked", "framed");
  const version = "0123456789abcdef";
  const files = {
    "assets/frame-abc.js": "export const frameFixture = true;",
    "assets/frame-abc.css": ".frame-fixture { color: green; }",
    "shared/react.js": "export const reactFixture = true;",
  };
  for (const [name, content] of Object.entries(files)) write(path.join(frameDir, name), content);
  write(path.join(frameDir, "frame.html"), "<!doctype html>frame fixture");
  write(path.join(frameDir, "assets", ".private.js"), "PRIVATE_DOTFILE");
  write(path.join(frameDir, "assets", ".private", "source.js"), "PRIVATE_HIDDEN_DIRECTORY");
  write(path.join(checkout, "dist", "fonts", "DistFont.woff2"), "dist-font-fixture");
  write(path.join(checkout, "public", "fonts", "PublicFont.woff2"), "public-font-fixture");
  write(path.join(checkout, "dist", "fonts", ".private", "font.woff2"), "PRIVATE_HIDDEN_FONT");
  write(path.join(checkout, "dist", "private", "source.js"), "PRIVATE_FRAME_SIBLING");
  write(path.join(pluginDir, "dist", "frontend.js"), "export function activate() {}");
  write(path.join(pluginDir, "dist", "backend.js"), "PRIVATE_BACKEND");
  write(path.join(pluginDir, "src", "private.js"), "PRIVATE_PLUGIN_SOURCE");
  const plugin = { id: "framed", dir: pluginDir, source: "bundled", state: "active",
    manifest: { id: "framed", version: "1.0.0", engine: { termix: ">=26.11.2-0", api: "^2.0.0" }, capabilities: [] } };
  const app = express();
  app.use("/plugin-assets", createPluginAssetsRouter((id) => id === plugin.id ? plugin : undefined, {
    frameDir: () => frameDir,
    framePage: () => ({ html: "<!doctype html>served frame fixture", version }),
  }));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  server = await new Promise((resolve, reject) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
    started.on("error", reject);
  });

  await t.test("current shared runtime files keep their type, CORS and immutable cache headers", async () => {
    for (const [file, content] of Object.entries(files)) {
      const response = await request(server, `/plugin-assets/_runtime/${version}/${file}`);
      assert.equal(response.status, 200, file);
      assert.equal(response.body, content);
      assert.match(response.headers["content-type"], file.endsWith(".css") ? /text\/css/ : /(?:text|application)\/javascript/);
      assert.equal(response.headers["access-control-allow-origin"], "*");
      assert.equal(response.headers["access-control-allow-credentials"], undefined);
      assert.equal(response.headers["cache-control"], "public, max-age=31536000, immutable");
    }
  });

  await t.test("per-plugin frame assets and unpacked frontend files also load from hidden ancestors", async () => {
    const page = await request(server, "/plugin-assets/framed/_frame/frame.html");
    assert.equal(page.status, 200);
    assert.equal(page.body, "<!doctype html>served frame fixture");
    const script = await request(server, "/plugin-assets/framed/_frame/assets/frame-abc.js");
    assert.equal(script.status, 200);
    assert.equal(script.body, files["assets/frame-abc.js"]);
    const frontend = await request(server, "/plugin-assets/framed/frontend.js");
    assert.equal(frontend.status, 200);
    assert.equal(frontend.body, "export function activate() {}");
  });

  await t.test("shared runtime fonts retain both dist and source-public fallback locations", async () => {
    for (const [name, content] of [["DistFont.woff2", "dist-font-fixture"], ["PublicFont.woff2", "public-font-fixture"]]) {
      const response = await request(server, `/plugin-assets/_runtime/${version}/fonts/${name}`);
      assert.equal(response.status, 200, name);
      assert.equal(response.body, content);
      assert.match(response.headers["content-type"], /font\/woff2/);
      assert.equal(response.headers["access-control-allow-origin"], "*");
    }
  });

  await t.test("expired versions, traversal, backend/source paths and dotfile names remain inaccessible", async () => {
    const paths = [
      "/plugin-assets/_runtime/fedcba9876543210/assets/frame-abc.js",
      `/plugin-assets/_runtime/${version}/assets/missing.js`,
      `/plugin-assets/_runtime/${version}/frame.html`,
      `/plugin-assets/_runtime/${version}/private/source.js`,
      `/plugin-assets/_runtime/${version}/../private/source.js`,
      `/plugin-assets/_runtime/${version}/%2e%2e%2fprivate/source.js`,
      `/plugin-assets/_runtime/${version}/assets/.private.js`,
      `/plugin-assets/_runtime/${version}/assets/.private/source.js`,
      `/plugin-assets/_runtime/${version}/fonts/.private/font.woff2`,
      "/plugin-assets/framed/_frame/%2e%2e%2fprivate/source.js",
      "/plugin-assets/framed/backend.js",
      "/plugin-assets/framed/src/private.js",
      "/plugin-assets/framed/%2e%2e%2fsrc/private.js",
    ];
    for (const requestPath of paths) {
      const response = await request(server, requestPath);
      assert.equal(response.status, 404, requestPath);
      assert.doesNotMatch(response.body, /PRIVATE_(?:DOTFILE|HIDDEN_DIRECTORY|HIDDEN_FONT|FRAME_SIBLING|BACKEND|PLUGIN_SOURCE)/);
    }
  });
});

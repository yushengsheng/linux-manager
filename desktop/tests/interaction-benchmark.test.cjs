const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { normalize, measureInteractions, isInteractionFixture, isSmokeFixture } = require("../interaction-benchmark.cjs");

function result() {
  return { ok: true, samples: Array.from({ length: 15 }, (_, index) => ({
    route: ["projects", "deploy", "security", "clients", "history"][index % 5],
    round: Math.floor(index / 5), paintMs: 1.234, readyMs: 15.1, requests: 1,
    longTasks: 0, longTaskMs: 0, maxFrameGapMs: 16.7,
  })) };
}

test("interaction metrics project fixed routes and numeric fields only", () => {
  const input = result();
  input.secret = "private fixture value";
  input.samples[0].path = "private fixture path";
  const actual = normalize(input);
  assert.equal(actual.ok, true);
  assert.equal(actual.samples.length, 15);
  assert.equal(actual.samples[0].paintMs, 1.23);
  assert.doesNotMatch(JSON.stringify(actual), /private|secret|path/);
});

test("invalid, unbounded or incomplete interaction data fails closed", () => {
  for (const value of [NaN, Infinity, -1, 100001, "fixture"]) {
    const input = result(); input.samples[0].readyMs = value;
    assert.equal(normalize(input).ok, false);
  }
  const unknown = result(); unknown.samples[0].route = "private fixture label";
  assert.equal(normalize(unknown).ok, false);
  assert.equal(normalize({ ok: true, samples: [] }).ok, false);
});

test("only a marked benchmark archive under the runtime can enable navigation", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "interaction-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "renderer-smoke-fixture");
  fs.mkdirSync(folder);
  const probe = path.join(folder, "probe.json");
  const dataDir = path.join(folder, "archive/termix");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(folder, "fixture.json"), JSON.stringify({ kind: "renderer-smoke", parent_pid: process.pid }));
  assert.equal(isInteractionFixture(probe, dataDir, root), false);
  fs.writeFileSync(path.join(folder, "benchmark.json"), JSON.stringify({ kind: "startup-benchmark", version: 1 }));
  assert.equal(isInteractionFixture(probe, dataDir, root), true);
  assert.equal(isInteractionFixture(probe, root, root), false);
  assert.equal(isInteractionFixture(path.join(folder, "private.json"), dataDir, root), false);
  assert.equal(isInteractionFixture(probe, dataDir, os.tmpdir()), false);
  fs.symlinkSync(folder, path.join(root, "renderer-smoke-link"));
  assert.equal(isInteractionFixture(path.join(root, "renderer-smoke-link/probe.json"), dataDir, root), false);
});

test("interaction script contains fixed read-only navigation, restores instrumentation and rejects errors", async () => {
  let script;
  const actual = await measureInteractions({ executeJavaScript: async (value, gesture) => {
    script = value; assert.equal(gesture, false); return result();
  } });
  assert.equal(actual.ok, true);
  assert.match(script, /getEntriesByType\('resource'\)/);
  assert.match(script, /observer\?\.disconnect/);
  assert.doesNotMatch(script, /localStorage|indexedDB|textContent|innerHTML|outerHTML/);
  assert.deepEqual(await measureInteractions({ executeJavaScript: async () => { throw new Error("private error"); } }),
    { ok: false, code: "INTERACTION_FAILED" });
});

test("release captures require an exact private tmp marker and actual userData binding", { skip: !fs.existsSync("/private/tmp") }, (t) => {
  const saved = process.env.LM_RELEASE_SMOKE;
  t.after(() => { if (saved === undefined) delete process.env.LM_RELEASE_SMOKE; else process.env.LM_RELEASE_SMOKE = saved; });
  const folder = fs.mkdtempSync("/private/tmp/lm-release-smoke-guard-");
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.chmodSync(folder, 0o700);
  const probe = path.join(folder, "probe.json"), data = path.join(folder, "archive/termix");
  fs.mkdirSync(data, { recursive: true });
  const marker = path.join(folder, "release-fixture.json");
  fs.writeFileSync(marker, JSON.stringify({ kind: "linux-manager-release-smoke", version: 1 }));
  delete process.env.LM_RELEASE_SMOKE;
  assert.equal(isSmokeFixture(probe, data), false);
  process.env.LM_RELEASE_SMOKE = "1";
  assert.equal(isSmokeFixture(probe, data), true);
  assert.equal(isSmokeFixture(probe, path.join(folder, "real-archive")), false);
  assert.equal(isInteractionFixture(probe, data), false);
  const profiles = path.join(folder, "archive/profiles.json");
  fs.writeFileSync(profiles, "[]");
  assert.equal(isSmokeFixture(probe, data), true);
  fs.writeFileSync(profiles, '[{"fixture":"nonempty"}]');
  assert.equal(isSmokeFixture(probe, data), false);
  fs.unlinkSync(profiles);
  fs.chmodSync(folder, 0o755);
  assert.equal(isSmokeFixture(probe, data), false);
  fs.chmodSync(folder, 0o700);
  fs.writeFileSync(marker, JSON.stringify({ kind: "linux-manager-release-smoke", version: 1, extra: true }));
  assert.equal(isSmokeFixture(probe, data), false);
  fs.unlinkSync(marker);
  fs.symlinkSync("probe.json", marker);
  assert.equal(isSmokeFixture(probe, data), false);
});

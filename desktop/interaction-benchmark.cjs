// Used only with an isolated renderer smoke fixture. Never records page values.
const fs = require("node:fs");
const path = require("node:path");
const ROUTES = ["projects", "deploy", "security", "clients", "history"];

function isSmokeFixture(probeFile, dataDir, runtimeDir = path.resolve(__dirname, "../.runtime")) {
  try {
    if (typeof probeFile !== "string" || !path.isAbsolute(probeFile)) return false;
    const folder = path.dirname(probeFile);
    if (path.basename(probeFile) !== "probe.json" || fs.lstatSync(folder).isSymbolicLink()) return false;
    const release = path.basename(folder).startsWith("lm-release-smoke-");
    if (release) {
      if (process.env.LM_RELEASE_SMOKE !== "1") return false;
      const stat = fs.statSync(folder);
      if (fs.realpathSync(path.dirname(folder)) !== fs.realpathSync("/private/tmp") || !stat.isDirectory() ||
          typeof process.getuid !== "function" || stat.uid !== process.getuid() || (stat.mode & 0o077)) return false;
    } else if (!path.basename(folder).startsWith("renderer-smoke-") ||
        fs.realpathSync(path.dirname(folder)) !== fs.realpathSync(runtimeDir)) return false;
    const archive = path.join(folder, "archive"), expectedData = path.join(archive, "termix");
    if (typeof dataDir !== "string" || !path.isAbsolute(dataDir) || path.resolve(dataDir) !== expectedData ||
        fs.lstatSync(archive).isSymbolicLink() || fs.lstatSync(expectedData).isSymbolicLink() ||
        fs.realpathSync(dataDir) !== path.join(fs.realpathSync(folder), "archive", "termix")) return false;
    const read = name => {
      const file = path.join(folder, name), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("invalid fixture");
      return JSON.parse(fs.readFileSync(file, "utf8"));
    };
    if (release) {
      const marker = read("release-fixture.json");
      if (Object.keys(marker).sort().join() !== "kind,version" || marker.kind !== "linux-manager-release-smoke" || marker.version !== 1) return false;
      for (const name of ["profiles.json", "history.json"]) {
        const file = path.join(archive, name);
        if (!fs.existsSync(file)) continue;
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) return false;
        const value = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!Array.isArray(value) || value.length) return false;
      }
      return true;
    }
    const marker = read("fixture.json");
    return marker.kind === "renderer-smoke" && Number.isInteger(marker.parent_pid) && marker.parent_pid > 1;
  } catch { return false; }
}

function isInteractionFixture(probeFile, dataDir, runtimeDir) {
  if (!isSmokeFixture(probeFile, dataDir, runtimeDir)) return false;
  try {
    const file = path.join(path.dirname(probeFile), "benchmark.json"), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) return false;
    const marker = JSON.parse(fs.readFileSync(file, "utf8"));
    return marker.kind === "startup-benchmark" && marker.version === 1;
  } catch { return false; }
}
const SCRIPT = `(async () => {
  const routes = ${JSON.stringify(ROUTES)};
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  const now = () => performance.now();
  const requestCount = start => performance.getEntriesByType('resource').filter(entry =>
    entry.startTime >= start && ['fetch', 'xmlhttprequest'].includes(entry.initiatorType)).length;
  const tasks = [];
  const observer = typeof PerformanceObserver === 'function' ? new PerformanceObserver(list => {
    for (const entry of list.getEntries()) tasks.push({ start: entry.startTime, duration: entry.duration });
  }) : null;
  try { observer?.observe({ type: 'longtask', buffered: false }); } catch {}
  const result = [];
  try {
    // Wait for the initial catalog read rather than timing over its tail.
    let stable = 0, deadline = now() + 10000;
    while (stable < 3 && now() < deadline) {
      await frame();
      stable = !document.querySelector('.lm-server-select:disabled') ? stable + 1 : 0;
    }
    for (let round = 0; round < 3; round += 1) {
      for (const index of [1, 2, 3, 4, 0]) {
        const button = document.querySelectorAll('.lm-main-nav button')[index];
        if (!button || button.disabled) return { ok: false, code: 'INTERACTION_CONTROL_UNAVAILABLE' };
        const start = now();
        let painted = false, paintMs = 0, readyFrames = 0, last = start, maxFrameGapMs = 0;
        button.click();
        do {
          await frame();
          const time = now();
          maxFrameGapMs = Math.max(maxFrameGapMs, time - last); last = time;
          if (button.getAttribute('aria-current') === 'page') {
            if (!painted) { painted = true; paintMs = time - start; }
            const idle = !document.querySelector('.lm-server-select:disabled, .lm-content [aria-busy="true"]');
            readyFrames = idle ? readyFrames + 1 : 0;
          }
        } while (readyFrames < 3 && now() - start < 10000);
        if (!painted || readyFrames < 3) return { ok: false, code: 'INTERACTION_TIMEOUT' };
        const end = now();
        const blocking = tasks.filter(task => task.start >= start && task.start < end);
        result.push({ route: routes[index], round, paintMs, readyMs: end - start,
          requests: requestCount(start), longTasks: blocking.length,
          longTaskMs: blocking.reduce((sum, task) => sum + task.duration, 0), maxFrameGapMs });
      }
    }
    const tabSamples = [];
    for (let round = 0; round < 3; round += 1) {
      for (const route of ['settings', 'workspace']) {
        const button = document.querySelectorAll('.lm-appbar .lm-actions button')[route === 'settings' ? 1 : 0];
        const stage = document.querySelector('.lm-shell-stage [data-slot="tab-stage"]');
        if (!button || !stage) return { ok: false, code: 'INTERACTION_CONTROL_UNAVAILABLE' };
        const start = now();
        let paintMs = 0, painted = false, readyFrames = 0, last = start, maxFrameGapMs = 0;
        button.click();
        do {
          await frame();
          const time = now();
          maxFrameGapMs = Math.max(maxFrameGapMs, time - last); last = time;
          const node = [...stage.children].find(child => getComputedStyle(child).display !== 'none' && child.childElementCount > 0);
          const workspace = node?.querySelector('.lm-workspace[data-ready="true"]');
          const visible = node && (route === 'workspace' ? workspace : !workspace);
          if (visible) {
            if (!painted) { painted = true; paintMs = time - start; }
            const animating = node.getAnimations().some(animation => animation.animationName === 'motion-workspace-enter' && animation.playState === 'running');
            readyFrames = !animating ? readyFrames + 1 : 0;
          }
        } while (readyFrames < 3 && now() - start < 10000);
        if (!painted || readyFrames < 3) return { ok: false, code: 'INTERACTION_TIMEOUT' };
        const end = now(), blocking = tasks.filter(task => task.start >= start && task.start < end);
        tabSamples.push({ route, round, paintMs, readyMs: end - start, requests: requestCount(start),
          longTasks: blocking.length, longTaskMs: blocking.reduce((sum, task) => sum + task.duration, 0), maxFrameGapMs });
      }
    }
    return { ok: true, samples: result, tabSamples };
  } finally { observer?.disconnect(); }
})()`;

function projectSamples(input, length, routes) {
  if (!Array.isArray(input) || input.length !== length) return null;
  const samples = [];
  for (const entry of input) {
    if (!routes.includes(entry?.route) || !Number.isInteger(entry.round) || entry.round < 0 || entry.round > 2) return null;
    const row = { route: entry.route, round: entry.round };
    for (const key of ["paintMs", "readyMs", "requests", "longTasks", "longTaskMs", "maxFrameGapMs"]) {
      const value = entry[key];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100000)
        return null;
      row[key] = Math.round(value * 100) / 100;
    }
    samples.push(row);
  }
  return samples;
}

function normalize(result) {
  const samples = result?.ok === true && projectSamples(result.samples, 15, ROUTES);
  if (!samples) return { ok: false, code: "INTERACTION_FAILED" };
  const tabSamples = result.tabSamples === undefined ? undefined : projectSamples(result.tabSamples, 6, ["settings", "workspace"]);
  if (tabSamples === null) return { ok: false, code: "INTERACTION_FAILED" };
  return { ok: true, samples, ...(tabSamples ? { tabSamples } : {}) };
}

async function measureInteractions(contents) {
  try { return normalize(await contents.executeJavaScript(SCRIPT, false)); }
  catch { return { ok: false, code: "INTERACTION_FAILED" }; }
}

module.exports = { measureInteractions, normalize, isInteractionFixture, isSmokeFixture };

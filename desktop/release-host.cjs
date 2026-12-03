const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const ENV_KEYS = ["LM_BRIDGE_URL", "LM_BRIDGE_TOKEN", "LM_BRIDGE_AUTH_TOKEN"];

function bridgeEnvironment(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).sort().join() !== [...ENV_KEYS].sort().join()
  )
    return null;
  if (!ENV_KEYS.every((key) => typeof value[key] === "string")) return null;
  let url;
  try {
    url = new URL(value.LM_BRIDGE_URL);
  } catch {
    return null;
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    return null;
  if (
    ![value.LM_BRIDGE_TOKEN, value.LM_BRIDGE_AUTH_TOKEN].every((token) =>
      /^[A-Za-z0-9_-]{32,256}$/.test(token),
    ) ||
    value.LM_BRIDGE_TOKEN === value.LM_BRIDGE_AUTH_TOKEN
  )
    return null;
  return Object.fromEntries(ENV_KEYS.map((key) => [key, value[key]]));
}

function releaseFixture(environment) {
  if (environment.LM_RELEASE_SMOKE !== "1") return null;
  const folder = environment.LM_RELEASE_FIXTURE;
  if (
    typeof folder !== "string" ||
    !path.isAbsolute(folder) ||
    !path.basename(folder).startsWith("lm-release-smoke-") ||
    fs.lstatSync(folder).isSymbolicLink() ||
    fs.realpathSync(path.dirname(folder)) !== fs.realpathSync("/private/tmp")
  )
    throw new Error("RELEASE_FIXTURE_INVALID");
  const stat = fs.statSync(folder),
    marker = path.join(folder, "release-fixture.json");
  if (
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    !stat.isDirectory() ||
    fs.lstatSync(marker).isSymbolicLink() ||
    !fs.statSync(marker).isFile() ||
    fs.statSync(marker).size > 4096
  )
    throw new Error("RELEASE_FIXTURE_INVALID");
  const value = JSON.parse(fs.readFileSync(marker, "utf8"));
  if (
    JSON.stringify(value) !==
    JSON.stringify({ kind: "linux-manager-release-smoke", version: 1 })
  )
    throw new Error("RELEASE_FIXTURE_INVALID");
  const archive = path.join(folder, "archive");
  for (const target of [archive, path.join(archive, "termix")]) {
    let stat;
    try {
      stat = fs.lstatSync(target);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error("RELEASE_FIXTURE_INVALID");
  }
  return fs.realpathSync(folder);
}

function createReleaseHost({
  app,
  resourcesPath,
  applicationName,
  environment = process.env,
  spawnProcess = spawn,
  timeoutMs = 15_000,
  stopTimeoutMs = 5_000,
  onFailure = () => app.quit(),
}) {
  // Only the data location enters Electron's environment. Bridge credentials
  // stay in this closure until passed to the embedded backend explicitly.
  const fixture = releaseFixture(environment);
  const archive = fixture
    ? path.join(fixture, "archive")
    : path.join(app.getPath("appData"), applicationName);
  const dataDir = path.join(archive, "termix");
  environment.TERMIX_DATA_DIR = dataDir;
  environment.NODE_ENV = "production";
  for (const key of ENV_KEYS) delete environment[key];
  for (const key of [
    "LM_SOURCE_STATIC",
    "LM_RESTART_ONLY",
    "TERMIX_DEV_RUNNER",
    "TERMIX_DEV_RELOAD",
    "ELECTRON_RUN_AS_NODE",
  ])
    delete environment[key];
  const executable = path.join(resourcesPath, "local-broker", "local-broker");
  let child,
    credentials,
    stopping = false,
    exited = false,
    stopPromise;
  let resolveReady, resolveExit;
  const ready = new Promise((resolve) => {
    resolveReady = resolve;
  });
  const exit = new Promise((resolve) => {
    resolveExit = resolve;
  });
  let buffer = "",
    settled = false,
    failureReported = false;
  const fail = () => {
    if (!settled) {
      settled = true;
      resolveReady(false);
    }
    credentials = undefined;
    if (!stopping && !failureReported) {
      failureReported = true;
      onFailure("RELEASE_BROKER_FAILED");
    }
  };
  const timer = setTimeout(fail, timeoutMs);
  timer.unref?.();
  const stopped = () => {
    exited = true;
    clearTimeout(timer);
    resolveExit();
    if (!stopping) fail();
  };
  try {
    if (!fs.statSync(executable).isFile()) throw new Error("missing");
    child = spawnProcess(executable, fixture ? ["--fixture", fixture] : [], {
      env: { ...environment },
      cwd: resourcesPath,
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      if (settled || stopping) return;
      buffer += chunk;
      if (buffer.length > 16_384) {
        clearTimeout(timer);
        fail();
        return;
      }
      if (!buffer.includes("\n")) return;
      clearTimeout(timer);
      let message;
      try {
        message = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
      } catch {
        fail();
        return;
      }
      const valid =
        message?.ok === true &&
        Object.keys(message).sort().join() === "environment,ok"
          ? bridgeEnvironment(message.environment)
          : null;
      buffer = "";
      if (!valid) {
        fail();
        return;
      }
      credentials = valid;
      settled = true;
      resolveReady(true);
    });
    child.once("error", stopped);
    child.once("exit", stopped);
  } catch {
    stopped();
  }

  return {
    dataDir,
    fixture,
    smoke: fixture !== null,
    ready,
    backendEnvironment() {
      if (!credentials || stopping || exited)
        throw new Error("RELEASE_BROKER_NOT_READY");
      return { ...credentials };
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopping = true;
      credentials = undefined;
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolveReady(false);
      }
      stopPromise = (async () => {
        if (!child || exited) return;
        child.stdin.end();
        const wait = (ms) =>
          new Promise((resolve) => {
            const delay = setTimeout(resolve, ms);
            exit.then(() => {
              clearTimeout(delay);
              resolve();
            });
          });
        await wait(stopTimeoutMs);
        if (!exited) {
          child.kill("SIGTERM");
          await wait(2_000);
        }
        if (!exited) {
          child.kill("SIGKILL");
          await wait(2_000);
        }
      })();
      return stopPromise;
    },
  };
}

module.exports = { bridgeEnvironment, createReleaseHost, releaseFixture };

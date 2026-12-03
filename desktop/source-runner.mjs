import path from "node:path";
import fs from "node:fs";
import { fork, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const STOP_TIMEOUT_MS = 10_000;

export async function runSourceDesktop({
  upstreamDir,
  desktopDir,
  dataDir,
  prepare,
  io = process,
  forkProcess = fork,
  spawnProcess = spawn,
  requireElectron,
  env = process.env,
} = {}) {
  const started = performance.now();
  const measuring = ["1", "true"].includes(env.LM_RENDERER_BENCHMARK);
  const trace = (name) => {
    if (!measuring) return;
    try {
      io.stdout.write(
        "[source-phase] " +
          JSON.stringify({
            name,
            elapsedMs: Math.round(performance.now() - started),
          }) +
          "\n",
      );
    } catch {}
  };
  upstreamDir = fs.realpathSync(upstreamDir);
  desktopDir = fs.realpathSync(desktopDir);
  dataDir = path.resolve(dataDir);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const version = JSON.parse(
    fs.readFileSync(path.join(desktopDir, "upstream.json"), "utf8"),
  ).version;
  const commonEnv = {
    ...env,
    TERMIX_DATA_DIR: dataDir,
    VERSION: version,
    NODE_ENV: "production",
    LM_RESTART_ONLY: "true",
    LM_SOURCE_STATIC: "true",
  };
  delete commonEnv.TERMIX_DEV_RELOAD;
  const children = new Set();
  let backend,
    electron,
    shuttingDown = false,
    shutdownPromise,
    lastProxy;
  let finish;
  const finished = new Promise((resolve) => {
    finish = resolve;
  });
  const safeSend = (child, message) => {
    if (child?.connected)
      try {
        child.send(message);
        return true;
      } catch {}
    return false;
  };
  const stopChild = (child) =>
    new Promise((resolve) => {
      if (
        !child ||
        !Number.isInteger(child.pid) ||
        child.exitCode !== null ||
        child.signalCode !== null
      )
        return resolve();
      const timer = setTimeout(() => child.kill("SIGKILL"), STOP_TIMEOUT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      child.once("exit", done);
      child.once("close", done);
      if (child === backend && safeSend(child, { type: "shutdown" })) return;
      child.kill("SIGTERM");
    });
  const shutdown = (code) => {
    if (shutdownPromise) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = Promise.allSettled([...children].map(stopChild)).then(
      () => {
        finish(code);
        return code;
      },
    );
    return shutdownPromise;
  };
  const onSignal = () => void shutdown(0);
  io.on("SIGINT", onSignal);
  io.on("SIGTERM", onSignal);
  try {
    await prepare({
      upstreamDir,
      desktopDir,
      log: (entry) =>
        io.stdout.write("[source-build] " + JSON.stringify(entry) + "\n"),
    });
    trace("prepare-done");
    if (shuttingDown) return await finished;
    backend = forkProcess(
      path.join(upstreamDir, "dist/backend/backend/starter.js"),
      [],
      {
        cwd: upstreamDir,
        execArgv: ["--disable-sigusr1"],
        env: {
          ...commonEnv,
          DATA_DIR: dataDir,
          ALLOW_EMPTY_DATA_DIR: "true",
          ELECTRON_EMBEDDED: "true",
        },
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      },
    );
    trace("backend-forked");
    children.add(backend);
    const ready = new Promise((resolve, reject) => {
      backend.on("message", (message) => {
        if (message?.type === "backend-ready") {
          trace("backend-ready");
          resolve();
          return;
        }
        if (message?.type !== "backend-request") return;
        if (message.channel === "sync-proxy-config") lastProxy = message;
        if (safeSend(electron, message)) return;
        const ok = message.channel === "sync-proxy-config";
        safeSend(backend, {
          type: "backend-response",
          id: message.id,
          ok,
          ...(ok
            ? { result: { success: true } }
            : { error: "The desktop app is not running" }),
        });
      });
      backend.once("error", () => {
        reject(new Error("SOURCE_BACKEND_START_FAILED"));
        void shutdown(1);
      });
      backend.once("exit", () => {
        reject(new Error("SOURCE_BACKEND_EXITED"));
        if (!shuttingDown) void shutdown(1);
      });
    });
    await ready;
    if (shuttingDown) return await finished;
    const electronEnv = {
      ...commonEnv,
      NODE_ENV: "development",
      TERMIX_DEV_RUNNER: "true",
    };
    delete electronEnv.ELECTRON_RUN_AS_NODE;
    const executable = requireElectron
      ? requireElectron()
      : createRequire(path.join(upstreamDir, "package.json"))("electron");
    electron = spawnProcess(executable, ["."], {
      cwd: upstreamDir,
      env: electronEnv,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    trace("electron-spawned");
    children.add(electron);
    electron.on("message", (message) => {
      if (
        message?.type === "backend-response" &&
        !String(message.id).startsWith("source-replay-")
      )
        safeSend(backend, message);
    });
    if (lastProxy)
      safeSend(electron, { ...lastProxy, id: "source-replay-" + Date.now() });
    electron.once("error", () => {
      void shutdown(1);
    });
    electron.once("exit", (code, signal) => {
      if (!shuttingDown) void shutdown(code === 0 && !signal ? 0 : 1);
    });
    return await finished;
  } catch {
    io.stderr?.write("[source-runner] SOURCE_START_FAILED\n");
    await shutdown(1);
    return 1;
  } finally {
    io.removeListener("SIGINT", onSignal);
    io.removeListener("SIGTERM", onSignal);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  if (process.argv.length !== 5) process.exitCode = 1;
  else {
    const desktopDir = path.resolve(process.argv[3]);
    const { ensureSourceBuilds } = await import(
      pathToFileURL(path.join(desktopDir, "source-builds.mjs"))
    );
    process.exitCode = await runSourceDesktop({
      upstreamDir: process.argv[2],
      desktopDir,
      dataDir: process.argv[4],
      prepare: ensureSourceBuilds,
    });
  }
}

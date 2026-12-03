import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runSourceDesktop } from "../source-runner.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
function fixture({ prepareFailure = false, backendFailure = false } = {}) {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "source-runner-unit-"),
  );
  const upstreamDir = path.join(directory, "upstream"),
    desktopDir = path.join(directory, "desktop"),
    dataDir = path.join(directory, "archive");
  fs.mkdirSync(upstreamDir);
  fs.mkdirSync(desktopDir);
  fs.writeFileSync(
    path.join(desktopDir, "upstream.json"),
    JSON.stringify({ version: "0.0.0-fixture" }),
  );
  const events = [],
    io = new EventEmitter();
  io.stdout = { write: (text) => events.push(["log", text]) };
  let backend, electron;
  const child = (kind, pid) => {
    const c = new EventEmitter();
    Object.assign(c, {
      pid,
      connected: true,
      exitCode: null,
      signalCode: null,
    });
    c.send = (message) => {
      events.push([kind, "send", message]);
      if (message.type === "shutdown") {
        c.exitCode = 0;
        c.connected = false;
        queueMicrotask(() => c.emit("exit", 0, null));
      }
    };
    c.kill = (signal) => {
      events.push([kind, "kill", signal]);
      c.signalCode = signal;
      c.connected = false;
      queueMicrotask(() => c.emit("exit", null, signal));
    };
    return c;
  };
  const options = {
    upstreamDir,
    desktopDir,
    dataDir,
    io,
    env: {
      LM_RESTART_ONLY: "true",
      ELECTRON_RUN_AS_NODE: "1",
      LM_BRIDGE_TOKEN: "fixture-token",
    },
    prepare: async () => {
      events.push(["prepare"]);
      if (prepareFailure) throw new Error("fixture");
    },
    requireElectron: () => "fixture-electron",
    forkProcess: (entry, args, options) => {
      events.push(["fork", entry, args, options]);
      backend = child("backend", 100);
      queueMicrotask(() =>
        backendFailure
          ? backend.kill("SIGABRT")
          : backend.emit("message", { type: "backend-ready" }),
      );
      return backend;
    },
    spawnProcess: (entry, args, options) => {
      events.push(["spawn", entry, args, options]);
      electron = child("electron", 101);
      return electron;
    },
  };
  return {
    options,
    events,
    io,
    get backend() {
      return backend;
    },
    get electron() {
      return electron;
    },
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }),
  };
}

test("prepared source starts one backend and Electron, preserves archive and IPC, and owns shutdown", async () => {
  const f = fixture();
  try {
    const run = runSourceDesktop(f.options);
    await tick();
    assert.ok(f.electron);
    assert.equal(f.events[0][0], "prepare");
    const fork = f.events.find((e) => e[0] === "fork")[3],
      spawn = f.events.find((e) => e[0] === "spawn")[3];
    assert.equal(fork.env.DATA_DIR, f.options.dataDir);
    assert.equal(fork.env.LM_SOURCE_STATIC, "true");
    assert.equal(fork.env.ELECTRON_EMBEDDED, "true");
    assert.equal(fork.env.TERMIX_DEV_RELOAD, undefined);
    assert.equal(spawn.env.TERMIX_DEV_RUNNER, "true");
    assert.equal(spawn.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(spawn.env.LM_BRIDGE_TOKEN, "fixture-token");
    f.backend.emit("message", {
      type: "backend-request",
      id: "fixture-request",
      channel: "fixture-channel",
    });
    assert.deepEqual(f.events.at(-1), [
      "electron",
      "send",
      {
        type: "backend-request",
        id: "fixture-request",
        channel: "fixture-channel",
      },
    ]);
    f.electron.emit("message", {
      type: "backend-response",
      id: "fixture-request",
      ok: true,
    });
    assert.equal(f.events.at(-1)[0], "backend");
    f.io.emit("SIGTERM");
    assert.equal(await run, 0);
    assert.equal(f.io.listenerCount("SIGTERM"), 0);
    assert.ok(
      f.events.some(
        (e) =>
          e[0] === "backend" && e[1] === "send" && e[2].type === "shutdown",
      ),
    );
    assert.ok(f.events.some((e) => e[0] === "electron" && e[1] === "kill"));
  } finally {
    f.cleanup();
  }
});

test("preparation failure never starts desktop processes", async () => {
  const f = fixture({ prepareFailure: true });
  try {
    assert.equal(await runSourceDesktop(f.options), 1);
    assert.equal(f.events.length, 1);
  } finally {
    f.cleanup();
  }
});

test("backend failure before readiness prevents Electron and returns failure", async () => {
  const f = fixture({ backendFailure: true });
  try {
    assert.equal(await runSourceDesktop(f.options), 1);
    assert.equal(f.electron, undefined);
  } finally {
    f.cleanup();
  }
});

test("a failed backend after startup terminates its Electron peer", async () => {
  const f = fixture();
  try {
    const run = runSourceDesktop(f.options);
    await tick();
    f.backend.kill("SIGABRT");
    assert.equal(await run, 1);
    assert.ok(f.events.some((e) => e[0] === "electron" && e[1] === "kill"));
  } finally {
    f.cleanup();
  }
});

test("Electron normal exit shuts down only its paired backend", async () => {
  const f = fixture();
  try {
    const run = runSourceDesktop(f.options);
    await tick();
    f.electron.exitCode = 0;
    f.electron.emit("exit", 0, null);
    assert.equal(await run, 0);
    assert.ok(
      f.events.some(
        (e) =>
          e[0] === "backend" && e[1] === "send" && e[2].type === "shutdown",
      ),
    );
  } finally {
    f.cleanup();
  }
});

for (const configured of [undefined, "/fixture/previous-archive"])
  test(`the data argument owns both archives when inherited state is ${configured ? "different" : "missing"}`, async () => {
    const f = fixture();
    try {
      if (configured) f.options.env.TERMIX_DATA_DIR = configured;
      const running = runSourceDesktop(f.options);
      await tick();
      const backend = f.events.find((entry) => entry[0] === "fork")[3].env;
      const electron = f.events.find((entry) => entry[0] === "spawn")[3].env;
      assert.equal(backend.DATA_DIR, f.options.dataDir);
      assert.equal(backend.TERMIX_DATA_DIR, f.options.dataDir);
      assert.equal(electron.TERMIX_DATA_DIR, f.options.dataDir);
      f.io.emit("SIGTERM");
      assert.equal(await running, 0);
    } finally {
      f.cleanup();
    }
  });

for (const flag of [undefined, "false", "1", "true"])
  test(`phase traces are fixed numeric metadata only when benchmark is ${flag || "missing"}`, async () => {
    const f = fixture();
    try {
      if (flag) f.options.env.LM_RENDERER_BENCHMARK = flag;
      const running = runSourceDesktop(f.options);
      await tick();
      const lines = f.events.filter(
        (entry) => entry[0] === "log" && entry[1].startsWith("[source-phase] "),
      );
      if (flag === "1" || flag === "true") {
        const events = lines.map((entry) =>
          JSON.parse(entry[1].slice("[source-phase] ".length)),
        );
        assert.deepEqual(
          events.map((entry) => entry.name),
          [
            "prepare-done",
            "backend-forked",
            "backend-ready",
            "electron-spawned",
          ],
        );
        for (const [index, entry] of events.entries()) {
          assert.deepEqual(Object.keys(entry).sort(), ["elapsedMs", "name"]);
          assert.equal(Number.isInteger(entry.elapsedMs), true);
          assert.ok(
            entry.elapsedMs >= 0 &&
              (index === 0 || entry.elapsedMs >= events[index - 1].elapsedMs),
          );
        }
        assert.doesNotMatch(
          JSON.stringify(events),
          /fixture-token|previous-archive|archive|upstream|\/|arguments/,
        );
      } else assert.equal(lines.length, 0);
      f.io.emit("SIGTERM");
      assert.equal(await running, 0);
    } finally {
      f.cleanup();
    }
  });

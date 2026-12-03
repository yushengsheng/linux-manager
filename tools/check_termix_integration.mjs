// Runs the real upstream backend and plugin against a fixture-only Python broker.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWorkspace, startServer } from "../.runtime/termix/scripts/authz/lib/server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workspace = createWorkspace();
let server;
try {
  server = await startServer({
    coreDir: path.join(root, ".runtime/termix"),
    pluginsDir: path.join(root, ".runtime/termix/dist/plugins"),
    workDir: workspace.workDir,
    env: {
      ALLOW_EMPTY_DATA_DIR: "true", ELECTRON_EMBEDDED: "true",
      LM_BRIDGE_URL: process.env.LM_BRIDGE_URL,
      LM_BRIDGE_TOKEN: process.env.LM_BRIDGE_TOKEN,
      LM_BRIDGE_AUTH_TOKEN: process.env.LM_BRIDGE_AUTH_TOKEN,
    },
  });
  const session = await fetch(`${server.base}/users/internal/auto-session`, {
    method: "POST", headers: { "X-Electron-App": "true", "Content-Type": "application/json" }, body: "{}",
  });
  const account = await session.json();
  if (!account.success || !account.token) throw new Error("fixture-session");
  const rpc = async (method, params = {}) => {
    const response = await fetch(`${server.base}/plugin-api/local-linux-manager/rpc`, {
      method: "POST",
      headers: { Authorization: `Bearer ${account.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ method, params }),
    });
    const packet = await response.json();
    if (!packet.ok) throw new Error(`fixture-rpc-${method}-${packet.error?.code ?? response.status}`);
    return packet.result;
  };
  const first = await rpc("bootstrap");
  if (first.profiles.length !== 1 || Object.keys(first.termix_hosts ?? {}).length !== 1) throw new Error("fixture-mapping");
  const second = await rpc("bootstrap");
  const profileId = first.profiles[0].id;
  if (first.termix_hosts[profileId] !== second.termix_hosts[profileId]) throw new Error("fixture-stable-id");
  const nativeHost = await rpc("termix.host", { profile_id: profileId });
  if (!nativeHost.host?.id || nativeHost.host.password || nativeHost.host.privateKey) throw new Error("fixture-host-secrets");
  const state = await rpc("tasks.state");
  if (state.busy !== false) throw new Error("fixture-state");
  console.log(JSON.stringify({ upstream: true, plugin: true, stableHostMapping: true, publicSecretsAbsent: true }));
} catch (error) {
  const code = error instanceof Error && /^fixture-[a-zA-Z0-9._-]+$/.test(error.message)
    ? error.message : "fixture-backend-start";
  // Fixture logs stay in the ignored runtime, never copied into chat unchecked.
  const log = path.join(workspace.workDir, "server.log");
  if (fs.existsSync(log)) fs.copyFileSync(log, path.join(root, ".runtime/integration-check.log"));
  console.log(JSON.stringify({ upstream: false, code }));
  process.exitCode = 1;
} finally {
  await server?.stop();
  workspace.cleanup();
}

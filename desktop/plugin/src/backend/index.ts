import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import {
  BridgeError,
  bridgeConfiguration,
  isPlainObject,
  LocalBridge,
  type ProfileList,
  type RpcRequest,
  validProfileId,
} from "./bridge.js";
import { LocalHosts } from "./hosts.js";

export const RPC_METHODS = new Set([
  "app.info",
  "bootstrap",
  "profiles.list",
  "profiles.save",
  "profiles.select",
  "profiles.details",
  "profiles.remove",
  "tasks.state",
  "tasks.poll",
  "tasks.stop_waiting",
  "tasks.submit",
  "tasks.list",
  "tasks.lookup",
  "tasks.recover",
  "tasks.password.list",
  "tasks.password.reveal",
  "history",
  "oauth.cancel",
  "oauth.start",
  "security.plan",
  "connection.state",
  "connection.fingerprint",
  "connection.trust",
  "connection.disconnect",
  "connection.connect",
  "inspect",
  "projects",
  "projects.cached",
  "project.details",
  "project.logs",
  "projects.register",
  "projects.forget",
  "projects.credentials.save",
  "project.qr",
  "project.copy",
  "project.reveal",
  "project.secrets.reveal",
  "keys.public",
  "keys.generate",
  "deployment.preview",
  "deployment.defaults",
  "deployment.generate_keys",
  "uninstall.preview",
  "accounts.details",
  "clients.list",
  "clients.paths",
  "clients.applications",
  "clients.application",
  "clients.backups",
  "clients.directory",
  "clients.restore",
  "clients.models",
  "clients.configure",
  "termix.hosts.sync",
  "termix.host",
]);

const BUSY_ALLOWED = new Set([
  "app.info",
  "bootstrap",
  "profiles.list",
  "connection.state",
  "tasks.state",
  "tasks.poll",
  "history",
  "oauth.cancel",
  "tasks.stop_waiting",
  "termix.hosts.sync",
]);

interface RpcIncoming {
  body?: unknown;
  socket?: { remoteAddress?: string };
  ip?: string;
  userId?: string;
}

interface RpcOutgoing {
  status(code: number): RpcOutgoing;
  json(body: unknown): unknown;
  setHeader?(name: string, value: string): unknown;
}

type RpcHandler = (req: RpcIncoming, res: RpcOutgoing) => Promise<void>;
interface RpcRouter {
  post(path: string, handler: RpcHandler): unknown;
}

function isLoopback(value: unknown): boolean {
  return (
    value === "127.0.0.1" || value === "::1" || value === "::ffff:127.0.0.1"
  );
}

export function parseRpc(value: unknown): RpcRequest {
  if (
    !isPlainObject(value) ||
    typeof value.method !== "string" ||
    !RPC_METHODS.has(value.method) ||
    (value.params !== undefined && !isPlainObject(value.params)) ||
    Object.keys(value).some((key) => key !== "method" && key !== "params")
  ) {
    throw new BridgeError("INVALID_REQUEST", "未支持这个本机接口", 400);
  }
  return {
    method: value.method,
    params: (value.params ?? {}) as Record<string, unknown>,
  };
}

export function createRpcHandler(
  ctx: PluginContext,
  bridge: LocalBridge,
  hosts: LocalHosts,
): RpcHandler {
  return async (req, res) => {
    res.setHeader?.("Cache-Control", "no-store");
    try {
      if (
        !ctx.currentActor() ||
        !isLoopback(req.socket?.remoteAddress ?? req.ip) ||
        !(await ctx.desktop.local.available()) ||
        !(await ctx.rbac.has("use"))
      ) {
        throw new BridgeError(
          "FORBIDDEN",
          "此接口仅供已登录的本机管理界面使用",
          403,
        );
      }
      const request = parseRpc(req.body);
      if (
        !BUSY_ALLOWED.has(request.method) &&
        (await bridge.taskState()).busy
      ) {
        throw new BridgeError(
          "BUSY",
          "管理任务正在执行，请等待当前任务完成",
          409,
        );
      }
      let result: unknown;
      if (
        request.method === "termix.hosts.sync" ||
        request.method === "termix.host"
      ) {
        const profiles = await bridge.rpc<ProfileList>("profiles.list");
        const mapping = await hosts.sync(profiles);
        if (request.method === "termix.host") {
          const profileId = request.params.profile_id;
          if (!validProfileId(profileId) || !mapping[profileId]) {
            throw new BridgeError(
              "INVALID_PROFILE",
              "请选择现有的本机服务器档案",
              400,
            );
          }
          const host = (await ctx.hosts.listOwned()).find(
            (entry) => entry.id === mapping[profileId],
          );
          if (!host)
            throw new BridgeError(
              "INVALID_PROFILE",
              "服务器档案暂不可用，请刷新重试",
              400,
            );
          result = { host };
        } else {
          result = { termix_hosts: mapping };
        }
      } else {
        result = await bridge.rpc(request.method, request.params);
        if (
          ["bootstrap", "profiles.list"].includes(request.method) &&
          isPlainObject(result)
        ) {
          const publicResult = result;
          try {
            const mapping = await hosts.sync(publicResult as ProfileList);
            result = { ...publicResult, termix_hosts: mapping };
          } catch {
            // The original workflows remain available if a native tab cannot sync.
            result = {
              ...publicResult,
              termix_hosts: {},
              termix_warning: "通用工具的服务器列表暂不可同步，请刷新重试",
            };
          }
        }
      }
      res.json({ ok: true, result });
    } catch (error) {
      const failure =
        error instanceof BridgeError
          ? error
          : new BridgeError("BRIDGE_ERROR", "本机操作未完成，请刷新后重试");
      res.status(failure.status).json({
        ok: false,
        error: { code: failure.code, message: failure.message },
      });
    }
  };
}

export async function activate(ctx: PluginContext): Promise<void> {
  const configuration = bridgeConfiguration(process.env);
  const bridge = new LocalBridge(ctx, configuration);
  ctx.registry.provide("local-linux-manager.brandingProvider", async () => {
    const info = await bridge.rpc<unknown>("app.info");
    if (
      !isPlainObject(info) ||
      typeof info.name !== "string" ||
      !info.name.trim() ||
      typeof info.version !== "string" ||
      !info.version.trim()
    )
      throw new BridgeError("BRIDGE_UNAVAILABLE", "本机应用版本暂不可用");
    return {
      appName: `${info.name.trim()} v${info.version.trim()}`,
      tagline: "",
      logo: null,
    };
  });
  if (!(await ctx.desktop.local.available())) {
    throw new BridgeError("DESKTOP_REQUIRED", "本机管理功能需要桌面运行环境");
  }
  const hosts = new LocalHosts(ctx, bridge);
  ctx.auth.registerSshAuthProvider(hosts.authenticationProvider());
  hosts.registerSecretResolver();
  ctx.hosts.connectPolicy.provide({
    check: async (input) => {
      try {
        if (
          !(await ctx.desktop.local.available()) ||
          !(await ctx.rbac.hasFor(input.userId, "use"))
        ) {
          return { decision: "deny", reason: "没有本机服务器管理权限" };
        }
        return (await bridge.taskState()).busy
          ? { decision: "deny", reason: "管理任务正在执行，请等待当前任务完成" }
          : { decision: "allow" };
      } catch {
        return {
          decision: "deny",
          reason: "本机任务状态暂不可用，请刷新后重试",
        };
      }
    },
  });
  await hosts.initialize();
  const router = ctx.http.router<RpcRouter>({ bodyLimit: "1mb" });
  /** @openapi
   * /rpc:
   *   post:
   *     summary: Execute an allowed local manager action as the signed-in desktop user.
   *     responses:
   *       '200':
   *         description: Local operation result; credentials are resolved separately by the backend.
   */
  router.post("/rpc", createRpcHandler(ctx, bridge, hosts));
}

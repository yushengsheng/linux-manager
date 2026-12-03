import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";

export interface RpcRequest {
  method: string;
  params: Record<string, unknown>;
}

export interface BridgeFailure {
  ok: false;
  error: { code: string; message: string };
}

export type BridgeEnvelope<T = unknown> =
  { ok: true; result: T } | BridgeFailure;

export interface ProfileSummary {
  id: string;
  label: string;
  port: number;
  auth: string;
  remember?: boolean;
  connected?: boolean;
}

export interface ProfileList {
  profiles: ProfileSummary[];
  selected_profile_id?: string | null;
  [key: string]: unknown;
}

export interface ProfileMetadata {
  profile_id: string;
  host: string;
  port: number;
  username: string;
  auth: string;
  trusted: boolean;
  has_sudo_password: boolean;
}

export interface ProfileAuthentication extends ProfileMetadata {
  password?: string;
  private_key?: string;
  passphrase?: string;
  sudo_password?: string;
}

export interface TaskState {
  busy: boolean;
  job?: unknown;
}

export interface BridgeConfiguration {
  url: string;
  token: string;
  authToken: string;
}

export class BridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 503,
  ) {
    super(message);
    this.name = "BridgeError";
  }
}

const PROFILE_ID = /^[a-f0-9]{16}$/;

export function validProfileId(value: unknown): value is string {
  return typeof value === "string" && PROFILE_ID.test(value);
}

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function bridgeConfiguration(
  env: Record<string, string | undefined>,
): BridgeConfiguration {
  let url: URL;
  try {
    url = new URL(env.LM_BRIDGE_URL ?? "");
  } catch {
    throw new BridgeError("BRIDGE_UNAVAILABLE", "本机业务服务尚未就绪");
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]"].includes(url.hostname) ||
    !url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !["", "/"].includes(url.pathname) ||
    !env.LM_BRIDGE_TOKEN ||
    !env.LM_BRIDGE_AUTH_TOKEN ||
    env.LM_BRIDGE_TOKEN === env.LM_BRIDGE_AUTH_TOKEN
  ) {
    throw new BridgeError("BRIDGE_UNAVAILABLE", "本机业务服务配置无效");
  }
  return {
    url: url.origin,
    token: env.LM_BRIDGE_TOKEN,
    authToken: env.LM_BRIDGE_AUTH_TOKEN,
  };
}

export class LocalBridge {
  constructor(
    private readonly ctx: Pick<PluginContext, "fetch">,
    private readonly configuration: BridgeConfiguration,
  ) {}

  private async request<T>(
    path: "/rpc" | "/auth",
    body: Record<string, unknown>,
  ): Promise<T> {
    try {
      const target = new URL(path, this.configuration.url);
      const response = await this.ctx.fetch(target.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${
            path === "/auth"
              ? this.configuration.authToken
              : this.configuration.token
          }`,
        },
        body: JSON.stringify(body),
        allowPrivateHosts: [target.hostname],
        redirect: "error",
        // Existing remote inventory calls may legitimately take up to 90 seconds.
        timeoutMs: path === "/rpc" ? 120_000 : 30_000,
      });
      const envelope: unknown = await response.json();
      if (!isPlainObject(envelope) || typeof envelope.ok !== "boolean") {
        throw new BridgeError("BRIDGE_UNAVAILABLE", "本机业务服务返回无效响应");
      }
      if (envelope.ok !== true) {
        // Authentication failures never forward broker text to another plugin.
        if (path === "/auth") {
          throw new BridgeError(
            "AUTH_UNAVAILABLE",
            "请先在本机服务器页面完成连接与身份核验",
            403,
          );
        }
        const error = isPlainObject(envelope.error) ? envelope.error : {};
        throw new BridgeError(
          typeof error.code === "string" && /^[A-Z_]{1,64}$/i.test(error.code)
            ? error.code
            : "BRIDGE_ERROR",
          typeof error.message === "string" && error.message.length < 1000
            ? error.message
            : "本机操作未完成",
          response.ok ? 400 : response.status,
        );
      }
      if (!response.ok) {
        throw new BridgeError("BRIDGE_UNAVAILABLE", "本机业务服务暂不可用");
      }
      return envelope.result as T;
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      // fetch errors can contain bearer headers, paths or connection details.
      throw new BridgeError("BRIDGE_UNAVAILABLE", "本机业务服务暂不可用");
    }
  }

  rpc<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    return this.request<T>("/rpc", { method, params });
  }

  async metadata(profileId: string): Promise<ProfileMetadata> {
    if (!validProfileId(profileId)) {
      throw new BridgeError("INVALID_PROFILE", "服务器档案无效", 400);
    }
    const raw = await this.request<Record<string, unknown>>("/auth", {
      profile_id: profileId,
      metadata_only: true,
    });
    if (
      !isPlainObject(raw) ||
      raw.profile_id !== profileId ||
      typeof raw.host !== "string" ||
      !raw.host ||
      typeof raw.username !== "string" ||
      !raw.username ||
      !Number.isInteger(raw.port) ||
      Number(raw.port) < 1 ||
      Number(raw.port) > 65535
    ) {
      throw new BridgeError("INVALID_PROFILE", "服务器档案无法同步", 400);
    }
    // Copy the allowed metadata only; never retain known_hosts or secrets here.
    return {
      profile_id: profileId,
      host: raw.host,
      port: Number(raw.port),
      username: raw.username,
      auth: typeof raw.auth === "string" ? raw.auth : "",
      trusted: raw.trusted === true,
      has_sudo_password: raw.has_sudo_password === true,
    };
  }

  async authentication(profileId: string): Promise<ProfileAuthentication> {
    if (!validProfileId(profileId)) {
      throw new BridgeError("INVALID_PROFILE", "服务器档案无效", 400);
    }
    const raw = await this.request<Record<string, unknown>>("/auth", {
      profile_id: profileId,
    });
    if (
      !isPlainObject(raw) ||
      raw.profile_id !== profileId ||
      typeof raw.host !== "string" ||
      typeof raw.username !== "string" ||
      !Number.isInteger(raw.port)
    ) {
      throw new BridgeError("AUTH_UNAVAILABLE", "本机认证信息暂不可用", 403);
    }
    return {
      profile_id: profileId,
      host: raw.host,
      port: Number(raw.port),
      username: raw.username,
      auth: typeof raw.auth === "string" ? raw.auth : "",
      trusted: true,
      has_sudo_password:
        typeof raw.sudo_password === "string" && !!raw.sudo_password,
      ...(typeof raw.password === "string" ? { password: raw.password } : {}),
      ...(typeof raw.private_key === "string"
        ? { private_key: raw.private_key }
        : {}),
      ...(typeof raw.passphrase === "string"
        ? { passphrase: raw.passphrase }
        : {}),
      ...(typeof raw.sudo_password === "string"
        ? { sudo_password: raw.sudo_password }
        : {}),
    };
  }

  async taskState(): Promise<TaskState> {
    const state = await this.rpc<unknown>("tasks.state", { summary: true });
    if (!isPlainObject(state) || typeof state.busy !== "boolean") {
      throw new BridgeError("BRIDGE_UNAVAILABLE", "无法确认本机任务状态");
    }
    return { busy: state.busy, job: state.job };
  }
}

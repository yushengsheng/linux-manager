import type { PluginApiClient } from "@termix-ssh/plugin-sdk/frontend";
import type { Job, Values } from "./types";

export class RpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
type Envelope<T> =
  | { ok: true; result: T }
  | { ok: false; error: { code: string; message: string } };
const LONG_READS = new Set([
  "projects",
  "project.details",
  "project.logs",
  "project.reveal",
  "project.copy",
  "project.qr",
  "connection.connect",
  "connection.fingerprint",
  "connection.trust",
  "inspect",
  "deployment.defaults",
  "deployment.preview",
  "uninstall.preview",
  "profiles.save",
  "profiles.details",
  "clients.models",
  "clients.configure",
  "clients.restore",
  "clients.applications",
  "tasks.recover",
  "keys.generate",
]);

function responseError(data: unknown): RpcError | null {
  if (
    !data ||
    typeof data !== "object" ||
    !("ok" in data) ||
    data.ok !== false ||
    !("error" in data)
  )
    return null;
  const error = data.error;
  if (
    !error ||
    typeof error !== "object" ||
    !("code" in error) ||
    !("message" in error) ||
    typeof error.code !== "string" ||
    typeof error.message !== "string"
  )
    return null;
  return new RpcError(error.code, error.message);
}

export function createRpc(client: PluginApiClient) {
  return async function rpc<T = unknown>(
    method: string,
    params: Values = {},
  ): Promise<T> {
    let data: Envelope<T>;
    try {
      ({ data } = await client.post<Envelope<T>>(
        "/rpc",
        { method, params },
        LONG_READS.has(method) ? { timeout: 180_000 } : undefined,
      ));
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "response" in error &&
        error.response &&
        typeof error.response === "object" &&
        "data" in error.response
      ) {
        const precise = responseError(error.response.data);
        if (precise) throw precise;
      }
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        ["ECONNABORTED", "ETIMEDOUT"].includes(String(error.code))
      )
        throw new RpcError(
          "WAIT_TIMEOUT",
          "等待超时，操作可能仍在执行。请先核对任务和记录，再决定后续操作。",
        );
      throw new RpcError(
        "UNAVAILABLE",
        "本机管理服务暂时不可用，请重新打开程序后重试。",
      );
    }
    if (!data || typeof data !== "object" || !("ok" in data))
      throw new RpcError(
        "INVALID_RESPONSE",
        "本机管理服务返回了无法识别的结果。",
      );
    if (data.ok === false) {
      const precise = responseError(data);
      if (precise) throw precise;
      throw new RpcError(
        "INVALID_RESPONSE",
        "本机管理服务返回了无法识别的结果。",
      );
    }
    return data.result;
  };
}
export type Rpc = ReturnType<typeof createRpc>;
export function messageOf(error: unknown): string {
  return error instanceof RpcError
    ? error.message
    : "操作未完成，请查看任务状态后重试。";
}
export function jobError(job: Job): string {
  return typeof job.error === "string"
    ? job.error
    : job.error?.message || "任务未完成，请查看操作记录。";
}

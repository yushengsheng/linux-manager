import type { Profile, Project, Values } from "./types";

export function connectionLabel(profile: Profile): string {
  const labels: Record<string, string> = {
    connecting: "正在连接",
    connected: "已连接",
    reconnecting: "正在重连",
    authentication_failed: "认证失败",
    identity_changed: "身份待核对",
    failed: "连接失败",
    disconnected: "未连接",
  };
  return (
    labels[profile.connection_state || ""] ||
    (profile.connected ? "已连接" : "未连接")
  );
}

export function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (Array.isArray(value)) return value.map(formatValue).join("、");
  if (typeof value === "object")
    return Object.entries(value as Values)
      .map(([key, item]) => `${key}：${formatValue(item)}`)
      .join("\n");
  return String(value);
}
export function projectLabel(
  project: { name?: string; product?: string; kind?: string },
  privacy: boolean,
  index = 0,
): string {
  return (
    project.product ||
    (privacy && project.kind !== "builtin"
      ? `外部项目 ${index + 1}`
      : project.name) ||
    "未命名项目"
  );
}
export function sortProjects(projects: Project[]): Project[] {
  const priority = (project: Project) =>
    ["active", "running", "online"].includes(project.state || "")
      ? 0
      : project.state === "not_installed"
        ? 3
        : project.kind === "builtin" && project.state === "unknown"
          ? 2
          : 1;
  return [...projects].sort((a, b) => priority(a) - priority(b));
}

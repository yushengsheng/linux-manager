import type { PluginHostRecord } from "@termix-ssh/plugin-sdk/frontend";
import type { Tool } from "./types";

export interface RegisteredToolTab {
  id: string;
  pluginId?: unknown;
}

export type ToolRoute =
  | { status: "ready"; tabType: string }
  | { status: "unavailable" | "forbidden" | "ssh-disabled" };

const ROUTES: Record<
  Tool,
  { pluginId: string; tabType: string; match: RegExp; permission: string }
> = {
  terminal: {
    pluginId: "ssh-terminal",
    tabType: "terminal",
    match: /^(ssh|terminal|ssh-terminal)$/,
    permission: "ssh-terminal.sessions",
  },
  metrics: {
    pluginId: "host-metrics",
    tabType: "host-metrics",
    match: /host-metrics|monitor|metrics/,
    permission: "host-metrics.use",
  },
  files: {
    pluginId: "file-manager",
    tabType: "files",
    match: /file-manager|sftp|^files$/,
    permission: "file-manager.use",
  },
  services: {
    pluginId: "service-manager",
    tabType: "service-manager",
    match: /service-manager|^services$/,
    permission: "service-manager.use",
  },
  containers: {
    pluginId: "docker",
    tabType: "docker",
    match: /docker|podman|container/,
    permission: "docker.use",
  },
  processes: {
    pluginId: "process-manager",
    tabType: "process-manager",
    match: /process-manager|^processes$/,
    permission: "process-manager.use",
  },
};

/** Resolve a registered official tool, without treating a cold frame's `when` as disabled. */
export async function resolveToolRoute({
  tool,
  host,
  tabTypes,
  hasPermission,
}: {
  tool: Tool;
  host: PluginHostRecord;
  tabTypes: ReadonlyArray<RegisteredToolTab>;
  hasPermission: (permission: string) => Promise<boolean>;
}): Promise<ToolRoute> {
  if (host.enableSsh !== true) return { status: "ssh-disabled" };
  const route = ROUTES[tool];
  const candidates = tabTypes.filter(
    (tab) => tab.pluginId === route.pluginId && route.match.test(tab.id),
  );
  const tab =
    candidates.find((entry) => entry.id === route.tabType) ?? candidates[0];
  if (!tab) return { status: "unavailable" };
  try {
    if ((await hasPermission(route.permission)) !== true)
      return { status: "forbidden" };
  } catch {
    return { status: "forbidden" };
  }
  // The owning tab still checks its own host settings and connection policy.
  return { status: "ready", tabType: tab.id };
}

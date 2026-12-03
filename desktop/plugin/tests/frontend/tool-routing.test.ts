import { describe, expect, it, vi } from "vitest";
import type {
  HostActionContribution,
  PluginHostRecord,
} from "@termix-ssh/plugin-sdk/frontend";
import { resolveToolRoute } from "../../src/frontend/tool-routing";

const host: PluginHostRecord = {
  id: "fixture-host",
  name: "测试服务器",
  ip: "fixture.invalid",
  port: 22,
  enableSsh: true,
};

describe("official tool routing", () => {
  it("opens a registered metrics tab while a framed action predicate has not answered yet", async () => {
    let frameAnswered = false;
    const action = {
      tabType: "host-metrics",
      when: (_host: PluginHostRecord) => frameAnswered,
    } satisfies Pick<HostActionContribution, "tabType" | "when">;
    expect([action].find((entry) => entry.when(host))).toBeUndefined();
    const hasPermission = vi.fn().mockResolvedValue(true);
    await expect(
      resolveToolRoute({
        tool: "metrics",
        host,
        tabTypes: [{ id: "host-metrics", pluginId: "host-metrics" }],
        hasPermission,
      }),
    ).resolves.toEqual({ status: "ready", tabType: "host-metrics" });
    expect(hasPermission).toHaveBeenCalledWith("host-metrics.use");
    frameAnswered = true;
    expect(action.when(host)).toBe(true);
  });

  it.each([
    ["terminal", "terminal", "ssh-terminal", "ssh-terminal.sessions"],
    ["metrics", "host-metrics", "host-metrics", "host-metrics.use"],
    ["files", "files", "file-manager", "file-manager.use"],
    ["services", "service-manager", "service-manager", "service-manager.use"],
    ["containers", "docker", "docker", "docker.use"],
    ["processes", "process-manager", "process-manager", "process-manager.use"],
  ] as const)(
    "routes %s through its registered owner and permission",
    async (tool, tabType, pluginId, permission) => {
      const hasPermission = vi.fn().mockResolvedValue(true);
      await expect(
        resolveToolRoute({
          tool,
          host,
          tabTypes: [{ id: tabType, pluginId }],
          hasPermission,
        }),
      ).resolves.toEqual({ status: "ready", tabType });
      expect(hasPermission).toHaveBeenCalledWith(permission);
    },
  );

  it.each([
    ["terminal", "ssh", "ssh-terminal"],
    ["terminal", "ssh-terminal", "ssh-terminal"],
    ["metrics", "monitor", "host-metrics"],
    ["metrics", "metrics", "host-metrics"],
    ["files", "file-manager", "file-manager"],
    ["files", "sftp", "file-manager"],
    ["services", "services", "service-manager"],
    ["containers", "podman", "docker"],
    ["containers", "containers", "docker"],
    ["processes", "processes", "process-manager"],
  ] as const)(
    "keeps the existing %s tab alias %s",
    async (tool, tabType, pluginId) => {
      await expect(
        resolveToolRoute({
          tool,
          host,
          tabTypes: [{ id: tabType, pluginId }],
          hasPermission: async () => true,
        }),
      ).resolves.toEqual({ status: "ready", tabType });
    },
  );

  it("prefers the main files tab over a secondary SFTP transfer tab", async () => {
    await expect(
      resolveToolRoute({
        tool: "files",
        host,
        tabTypes: [
          { id: "sftp-transfer", pluginId: "file-manager" },
          { id: "files", pluginId: "file-manager" },
        ],
        hasPermission: async () => true,
      }),
    ).resolves.toEqual({ status: "ready", tabType: "files" });
  });

  it("reports an absent or unrelated plugin without requesting a permission", async () => {
    const hasPermission = vi.fn().mockResolvedValue(true);
    for (const tabTypes of [
      [],
      [{ id: "host-metrics", pluginId: "other-plugin" }],
      [{ id: "host-metrics" }],
    ]) {
      await expect(
        resolveToolRoute({ tool: "metrics", host, tabTypes, hasPermission }),
      ).resolves.toEqual({ status: "unavailable" });
    }
    expect(hasPermission).not.toHaveBeenCalled();
  });

  it("keeps permission denials and failures closed even when the tab is registered", async () => {
    for (const hasPermission of [
      vi.fn().mockResolvedValue(false),
      vi.fn().mockRejectedValue(new Error("fixture permission failure")),
    ]) {
      await expect(
        resolveToolRoute({
          tool: "metrics",
          host,
          tabTypes: [{ id: "host-metrics", pluginId: "host-metrics" }],
          hasPermission,
        }),
      ).resolves.toEqual({ status: "forbidden" });
    }
  });

  it.each([false, undefined])(
    "does not route a host whose SSH is %s",
    async (enableSsh) => {
      const hasPermission = vi.fn().mockResolvedValue(true);
      await expect(
        resolveToolRoute({
          tool: "metrics",
          host: { ...host, enableSsh },
          tabTypes: [{ id: "host-metrics", pluginId: "host-metrics" }],
          hasPermission,
        }),
      ).resolves.toEqual({ status: "ssh-disabled" });
      expect(hasPermission).not.toHaveBeenCalled();
    },
  );
});

import { vi } from "vitest";
import type { WorkspaceActions } from "../../src/frontend/types";

export function actionsFor(
  overrides: Partial<WorkspaceActions> = {},
): WorkspaceActions {
  return {
    run: vi.fn().mockResolvedValue(undefined),
    submit: vi.fn().mockResolvedValue(undefined),
    refresh: vi.fn().mockResolvedValue(undefined),
    openTool: vi.fn().mockResolvedValue(undefined),
    notice: vi.fn(),
    confirm: vi.fn().mockResolvedValue(true),
    profile: {
      id: "fixture-profile",
      label: "测试服务器",
      port: 22,
      auth: "key",
      remember: true,
      connected: true,
    },
    busy: false,
    privacy: true,
    services: [
      {
        id: "exchange",
        label: "小军交易系统",
        fields: [
          {
            name: "port",
            label: "服务端口",
            type: "number",
            default: 26483,
            required: true,
          },
          { name: "host", label: "访问域名", type: "text", default: "" },
          { name: "version", label: "版本", type: "text", default: "" },
        ],
      },
      {
        id: "nginx",
        label: "Nginx",
        fields: [
          {
            name: "port",
            label: "服务端口",
            type: "number",
            default: 80,
            required: true,
          },
        ],
      },
    ],
    clients: [
      { id: "codex", label: "GPT / Codex" },
      { id: "claude", label: "Claude Code" },
    ],
    oauthProviders: [{ id: "codex", label: "Codex" }],
    ...overrides,
  };
}

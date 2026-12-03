// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PluginHostRecord,
  TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import { Workspace } from "../../src/frontend/Workspace";
import { SecurityPlanResult } from "../../src/frontend/task-status";
import { actionsFor } from "./fixtures";
import type { Profile, Values } from "../../src/frontend/types";

afterEach(cleanup);

describe("workspace results and local tools", () => {
  it("shows an incomplete security plan with its completed steps, not a success result", () => {
    render(
      <SecurityPlanResult
        job={{
          job_id: "fixture-job",
          profile_id: "fixture-profile",
          operation: "security.plan",
          state: "failed",
          error: { code: "PLAN_INCOMPLETE", message: "防护未启用" },
          result: {
            complete: false,
            message: "方案未全部完成；防护未启用",
            stages: [{ step: "安装并验证新密钥" }],
          },
        }}
      />,
    );
    expect(
      screen.getByRole("heading", { name: "安全方案未全部完成" }),
    ).toBeTruthy();
    expect(screen.getByText("安装并验证新密钥")).toBeTruthy();
    expect(screen.getByText("方案未全部完成；防护未启用")).toBeTruthy();
    expect(screen.queryByText("安全方案已完成")).toBeNull();
  });

  it("opens local client recovery when the server list is empty", async () => {
    const post = vi
      .fn()
      .mockImplementation(async (_path: string, body: { method: string }) => ({
        data: {
          ok: true,
          result:
            body.method === "bootstrap"
              ? {
                  version: "fixture",
                  profiles: [],
                  selected_profile_id: null,
                  busy: false,
                  services: [],
                  clients: actionsFor().clients,
                }
              : body.method === "connection.state"
                ? { profiles: [] }
                : { backups: [] },
        },
      }));
    const app = {
      api: { post },
      confirm: vi.fn().mockResolvedValue(true),
    } as unknown as TermixApp;
    render(<Workspace app={app} tabTypes={[]} />);
    await screen.findByText("从添加服务器开始");
    fireEvent.click(screen.getByRole("button", { name: "本机客户端" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "查看可恢复版本" }),
    );
    await screen.findByText("暂无可恢复配置");
    expect(
      post.mock.calls.some(([, body]) => body.method === "clients.backups"),
    ).toBe(true);
    expect(
      post.mock.calls.some(([, body]) => body.method === "clients.models"),
    ).toBe(false);
  });
});
const GiB = 1024 ** 3;

function workspace() {
  const profiles: Profile[] = [
    {
      id: "fixture-a",
      label: "测试 A",
      port: 22,
      auth: "key",
      remember: true,
      connected: true,
    },
    {
      id: "fixture-b",
      label: "测试 B",
      port: 22,
      auth: "key",
      remember: true,
      connected: true,
    },
  ];
  const hosts: Record<string, PluginHostRecord> = Object.fromEntries(
    profiles.map((profile) => [
      profile.id,
      {
        id: `host-${profile.id}`,
        name: profile.label,
        ip: "fixture.invalid",
        port: profile.port,
        enableSsh: true,
      },
    ]),
  );
  const reports: Record<string, Values> = {
    "fixture-a": {
      memory: { MemTotal: 8 * GiB, MemAvailable: 2 * GiB },
      disk_total: 100 * GiB,
      disk_free: 40 * GiB,
      load: [1, 0.5, 0.25],
    },
    "fixture-b": {
      memory: { MemTotal: 16 * GiB, MemAvailable: 12 * GiB },
      disk_total: 200 * GiB,
      disk_free: 150 * GiB,
      load: [2, 1, 0.5],
    },
  };
  let selected = profiles[0].id;
  const dispatch = async (method: string, params: Values) => {
    if (method === "bootstrap")
      return {
        version: "fixture",
        profiles: profiles.map((profile) => ({ ...profile })),
        selected_profile_id: selected,
        busy: false,
        services: [],
        clients: [],
      };
    if (method === "connection.state")
      return { profiles: profiles.map((profile) => ({ ...profile })) };
    if (method === "projects" || method === "projects.cached")
      return { projects: [] };
    if (method === "inspect") return reports[String(params.profile_id)];
    if (method === "profiles.select") {
      selected = String(params.profile_id);
      return { selected_profile_id: selected };
    }
    if (method === "termix.host")
      return { host: hosts[String(params.profile_id)] };
    if (method === "connection.disconnect") {
      const profile = profiles.find((entry) => entry.id === params.profile_id)!;
      profile.connected = false;
      return { connected: false };
    }
    throw new Error(`Unexpected fixture RPC: ${method}`);
  };
  const post = vi.fn(
    async (_path: string, body: { method: string; params: Values }) => ({
      data: { ok: true, result: await dispatch(body.method, body.params) },
    }),
  );
  const hasPermission = vi
    .fn<(permission: string) => Promise<boolean>>()
    .mockResolvedValue(true);
  const openTab = vi.fn();
  const app = {
    api: { post },
    tabs: { openTab },
    hasPermission,
    confirm: vi.fn().mockResolvedValue(true),
  } as unknown as TermixApp;
  render(
    <Workspace
      app={app}
      tabTypes={[{ id: "host-metrics", pluginId: "host-metrics" }]}
    />,
  );
  return {
    hosts,
    profiles,
    post,
    hasPermission,
    openTab,
    inspectCalls: () =>
      post.mock.calls.filter(([, body]) => body.method === "inspect"),
  };
}

async function ready(label = "测试 A") {
  await screen.findByRole("heading", { level: 1, name: label });
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "刷新快照" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
}

async function select(label: string) {
  const button = screen.getByRole("button", {
    name: new RegExp(`${label}.*已连接`),
  });
  await waitFor(() =>
    expect((button as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(button);
  await ready(label);
}

function memory() {
  return within(screen.getByRole("article", { name: "内存" }));
}

describe("workspace resource and tool integration", () => {
  it("updates connection failures without re-inspecting or resynchronizing hosts", async () => {
    const fixture = workspace();
    await ready();
    fixture.profiles[0].connected = false;
    fixture.profiles[0].connection_state = "authentication_failed";
    await waitFor(
      () => expect(screen.getAllByText("认证失败").length).toBeGreaterThan(0),
      { timeout: 3500 },
    );
    expect(screen.getByRole("button", { name: "连接并检查" })).toBeTruthy();
    expect(fixture.inspectCalls()).toHaveLength(0);
    expect(
      fixture.post.mock.calls.filter(([, body]) => body.method === "bootstrap"),
    ).toHaveLength(1);
    expect(
      fixture.post.mock.calls.some(
        ([, body]) => body.method === "connection.state",
      ),
    ).toBe(true);
  });
  it("refreshes explicitly and keeps each connected server's snapshot separate when switching", async () => {
    const fixture = workspace();
    await ready();
    expect(fixture.inspectCalls()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    await waitFor(() => expect(memory().getByText("8 GiB")).toBeTruthy());
    expect(memory().getByText("6 GiB")).toBeTruthy();
    expect(memory().getByText("2 GiB")).toBeTruthy();
    expect(
      within(screen.getByRole("article", { name: "系统盘 /" })).getByText(
        "40 GiB",
      ),
    ).toBeTruthy();

    await select("测试 B");
    expect(memory().queryByText("8 GiB")).toBeNull();
    expect(memory().queryByRole("progressbar")).toBeNull();
    expect(fixture.inspectCalls()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    await waitFor(() => expect(memory().getByText("16 GiB")).toBeTruthy());
    expect(memory().getByText("12 GiB")).toBeTruthy();

    await select("测试 A");
    expect(memory().getByText("8 GiB")).toBeTruthy();
    expect(memory().queryByText("16 GiB")).toBeNull();
    expect(
      fixture.inspectCalls().map(([, body]) => body.params.profile_id),
    ).toEqual(["fixture-a", "fixture-b"]);
  });

  it("opens live monitoring on the first click through a registered official tab and explicit permission", async () => {
    // No SDK host-action bridge is installed: a deferred frame predicate is
    // not a prerequisite for the already registered tab to open.
    const fixture = workspace();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "实时监控" }));
    await waitFor(() =>
      expect(fixture.openTab).toHaveBeenCalledWith(
        fixture.hosts["fixture-a"],
        "host-metrics",
      ),
    );
    expect(fixture.openTab).toHaveBeenCalledOnce();
    expect(fixture.hasPermission).toHaveBeenCalledWith("host-metrics.use");
    expect(fixture.inspectCalls()).toHaveLength(0);
  });

  it("does not open the previous server's tool when permission resolves after a server switch", async () => {
    const fixture = workspace();
    let allow!: (value: boolean) => void;
    const permission = new Promise<boolean>((resolve) => {
      allow = resolve;
    });
    fixture.hasPermission.mockImplementation(() => permission);
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "实时监控" }));
    await waitFor(() =>
      expect(fixture.hasPermission).toHaveBeenCalledWith("host-metrics.use"),
    );
    await select("测试 B");
    await act(async () => {
      allow(true);
      await permission;
    });
    expect(fixture.openTab).not.toHaveBeenCalled();
    expect(
      screen.getByRole("heading", { level: 1, name: "测试 B" }),
    ).toBeTruthy();
  });

  it("clears resource values after disconnect and does not issue another inspection", async () => {
    const fixture = workspace();
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    await waitFor(() => expect(memory().getByText("8 GiB")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "断开连接" }));
    await screen.findByRole("button", { name: "连接并检查" });
    expect(memory().queryByText("8 GiB")).toBeNull();
    expect(memory().queryByRole("progressbar")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "刷新快照" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "实时监控" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(fixture.inspectCalls()).toHaveLength(1);
  });
});

// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectsPage as ProjectView } from "../../src/frontend/projects";
import { useProjectCatalog } from "../../src/frontend/use-project-catalog";
import type { WorkspaceActions } from "../../src/frontend/types";
import { HistoryPage } from "../../src/frontend/history";
import { actionsFor } from "./fixtures";

afterEach(cleanup);
function ProjectsPage({
  actions,
  revision,
  onDeploy,
}: {
  actions: WorkspaceActions;
  revision: number;
  onDeploy: (service?: string) => void;
}) {
  const catalogState = useProjectCatalog(actions, revision, true);
  return (
    <ProjectView
      actions={actions}
      catalogState={catalogState}
      onDeploy={onDeploy}
    />
  );
}
describe("project privacy and selected row identity", () => {
  it("reveals connection values only after a user action, copies the chosen duplicate row, and clears on privacy reset", async () => {
    const run = vi.fn().mockImplementation(async (method: string) => {
      if (method === "projects")
        return {
          projects: [
            {
              id: "builtin:exchange",
              service: "exchange",
              kind: "builtin",
              name: "小军交易系统",
              state: "running",
            },
          ],
        };
      if (method === "project.details")
        return {
          rows: [
            ["访问地址", "[已隐藏]"],
            ["访问地址", "[已隐藏]"],
          ],
        };
      if (method === "project.reveal")
        return {
          rows: [
            ["访问地址", "https://first.fixture.invalid"],
            ["访问地址", "https://second.fixture.invalid"],
          ],
        };
      return { copied: true };
    });
    const actions = actionsFor({ run, privacy: false });
    const { rerender } = render(
      <ProjectsPage actions={actions} revision={0} onDeploy={vi.fn()} />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /小军交易系统.*运行中/ }),
    );
    await screen.findByRole("button", { name: "显示连接信息" });
    expect(run.mock.calls.some(([method]) => method === "project.reveal")).toBe(
      false,
    );
    fireEvent.click(screen.getByRole("button", { name: "显示连接信息" }));
    await screen.findByText("https://second.fixture.invalid");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(
      dialog.querySelectorAll('button[aria-label="复制访问地址"]')[1],
    );
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("project.copy", {
        profile_id: "fixture-profile",
        project_id: "builtin:exchange",
        field: "访问地址",
        row_index: 1,
      }),
    );
    rerender(
      <ProjectsPage
        actions={{ ...actions, privacy: true }}
        revision={0}
        onDeploy={vi.fn()}
      />,
    );
    await waitFor(() =>
      expect(screen.queryByText("https://second.fixture.invalid")).toBeNull(),
    );
  });
});
describe("offline project snapshots", () => {
  it("shows saved metadata per server and disables every remote action", async () => {
    const run = vi
      .fn()
      .mockImplementation(
        async (_method: string, params: { profile_id: string }) => {
          const label =
            params.profile_id === "fixture-profile" ? "Cached A" : "Cached B";
          const project = {
            id: `external:systemd:${params.profile_id}.service`,
            name: label,
            kind: "systemd",
            state: "active",
            capabilities: ["start", "stop", "restart", "enable", "disable"],
          };
          return {
            projects: [
              {
                ...project,
                information: {
                  project,
                  rows: [["保存的目录", `/cache/${params.profile_id}`]],
                },
              },
            ],
            cached: true,
            saved_at: "2026-12-01T10:00:00",
          };
        },
      );
    const actions = actionsFor({ run, privacy: false, services: [] });
    actions.profile = { ...actions.profile!, connected: false };
    const { rerender } = render(
      <ProjectsPage actions={actions} revision={0} onDeploy={vi.fn()} />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Cached A.*运行中/ }),
    );
    await screen.findByText("/cache/fixture-profile");
    expect(screen.getByText(/保存于 2026-12-01/)).toBeTruthy();
    for (const name of [
      "启动",
      "停止",
      "重启",
      "日志",
      "显示连接信息",
      "补充登录信息",
      "开启自启",
      "关闭自启",
    ])
      expect(
        (screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    expect(screen.queryByRole("button", { name: /复制保存的目录/ })).toBeNull();
    rerender(
      <ProjectsPage
        actions={{
          ...actions,
          profile: { ...actions.profile!, id: "other-profile" },
        }}
        revision={0}
        onDeploy={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Cached B.*运行中/ }),
    );
    await screen.findByText("/cache/other-profile");
    expect(screen.queryByText("/cache/fixture-profile")).toBeNull();
    expect(
      run.mock.calls.every(([method]) => method === "projects.cached"),
    ).toBe(true);
    expect(actions.submit).not.toHaveBeenCalled();
  });
});
describe("task target continuity", () => {
  it("offers guarded recovery for an orphaned running task using its original id", async () => {
    const run = vi.fn().mockImplementation(async (method: string) => {
      if (method === "history")
        return {
          history: [
            {
              task_id: "fixture-orphan",
              server_id: "fixture-profile",
              operation: "deploy",
              state: "running",
            },
          ],
        };
      if (method === "tasks.recover")
        return {
          id: "fixture-orphan",
          state: "rolled_back",
          message: "原任务已恢复",
        };
      return {};
    });
    const actions = actionsFor({ run });
    render(<HistoryPage actions={actions} revision={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "恢复此任务" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("tasks.recover", {
        profile_id: "fixture-profile",
        task_id: "fixture-orphan",
      }),
    );
    expect(actions.confirm).toHaveBeenCalledWith(
      expect.stringContaining("服务器执行锁被占用时会拒绝恢复"),
      "恢复原任务",
    );
    await screen.findByText("原任务已恢复");
    expect(run.mock.calls.some(([method]) => method === "tasks.submit")).toBe(
      false,
    );
  });
  it("does not offer another server's history for remote lookup", async () => {
    const run = vi.fn().mockImplementation(async () => ({
      history: [
        {
          task_id: "fixture-a",
          server_id: "fixture-profile",
          operation: "deploy",
          state: "succeeded",
        },
        {
          task_id: "fixture-b",
          server_id: "another-profile",
          operation: "password",
          state: "failed",
        },
      ],
    }));
    render(<HistoryPage actions={actionsFor({ run })} revision={0} />);
    await screen.findByText("安装与配置");
    expect(screen.queryByText("修改密码")).toBeNull();
  });
  it("unwraps the original task lookup response instead of showing an empty envelope", async () => {
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "history"
        ? { history: [] }
        : {
            task: {
              id: "fixture-task",
              operation: "deploy",
              state: "succeeded",
              message: "虚构任务完成",
            },
          },
    );
    render(<HistoryPage actions={actionsFor({ run })} revision={0} />);
    fireEvent.click(screen.getByRole("button", { name: "按任务编号查询" }));
    fireEvent.change(screen.getByLabelText(/任务编号/), {
      target: { value: "fixture-task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "查询任务" }));
    await screen.findByText("虚构任务完成");
    expect(screen.getByText("fixture-task")).toBeTruthy();
  });
});

describe("reviewed project backup scope", () => {
  it.each(["exchange", "cliproxyapi"])(
    "does not offer unsupported configuration backup for %s",
    async (service) => {
      const run = vi.fn().mockImplementation(async (method: string) =>
        method === "projects"
          ? {
              projects: [
                {
                  id: `builtin:${service}`,
                  service,
                  kind: "builtin",
                  name: "Fixture project",
                  state: "running",
                },
              ],
            }
          : { rows: [] },
      );
      render(
        <ProjectsPage
          actions={actionsFor({ run, privacy: false, services: [] })}
          revision={0}
          onDeploy={vi.fn()}
        />,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /Fixture project.*运行中/ }),
      );
      await screen.findByRole("button", { name: "显示连接信息" });
      expect(screen.queryByRole("button", { name: "备份配置" })).toBeNull();
      expect(screen.queryByRole("button", { name: "恢复备份" })).toBeNull();
    },
  );

  it("binds a configuration restore to the selected project", async () => {
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "projects"
        ? {
            projects: [
              {
                id: "builtin:nginx",
                service: "nginx",
                kind: "builtin",
                name: "Fixture nginx",
                state: "running",
              },
            ],
          }
        : { rows: [] },
    );
    const actions = actionsFor({ run, privacy: false });
    render(<ProjectsPage actions={actions} revision={0} onDeploy={vi.fn()} />);
    fireEvent.click(
      await screen.findByRole("button", { name: /Fixture nginx.*运行中/ }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "恢复备份" }));
    fireEvent.change(screen.getByLabelText(/备份编号/), {
      target: { value: "fixture-backup" },
    });
    fireEvent.click(screen.getByRole("button", { name: "确认恢复范围" }));
    await waitFor(() =>
      expect(actions.submit).toHaveBeenCalledWith(
        "restore",
        { service: "nginx", backup_id: "fixture-backup" },
        expect.any(String),
      ),
    );
  });
});

describe("late project responses", () => {
  it.each(["project.reveal", "project.qr"])(
    "discards %s after privacy is enabled",
    async (method) => {
      let finish!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        finish = resolve;
      });
      const run = vi.fn().mockImplementation(async (called: string) => {
        if (called === "projects")
          return {
            projects: [
              {
                id: "builtin:reality",
                service: "reality",
                kind: "builtin",
                name: "Fixture node",
                state: "running",
              },
            ],
          };
        if (called === method) return pending;
        return { rows: [] };
      });
      const actions = actionsFor({ run, privacy: false, services: [] });
      const { rerender } = render(
        <ProjectsPage actions={actions} revision={0} onDeploy={vi.fn()} />,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /Fixture node.*运行中/ }),
      );
      fireEvent.click(
        await screen.findByRole("button", {
          name: method === "project.reveal" ? "显示连接信息" : "展示节点二维码",
        }),
      );
      rerender(
        <ProjectsPage
          actions={{ ...actions, privacy: true }}
          revision={0}
          onDeploy={vi.fn()}
        />,
      );
      await act(async () => {
        finish({
          rows: [["节点", "fixture-sensitive-node"]],
          data_uri: "data:image/png;base64,Zml4dHVyZQ==",
        });
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText("fixture-sensitive-node")).toBeNull();
    },
  );

  it("keeps the newest selected project's details when an older request finishes last", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const run = vi
      .fn()
      .mockImplementation(
        async (method: string, params?: { project_id?: string }) => {
          if (method === "projects")
            return {
              projects: ["first", "second"].map((name) => ({
                id: `external:${name}`,
                kind: "systemd",
                name,
                state: "running",
              })),
            };
          if (method === "project.details")
            return params?.project_id === "external:first"
              ? pending
              : { rows: [["fixture detail", "second project details"]] };
          return {};
        },
      );
    render(
      <ProjectsPage
        actions={actionsFor({ run, privacy: false, services: [] })}
        revision={0}
        onDeploy={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /first.*运行中/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: /second.*运行中/ }));
    await screen.findByText("second project details");
    await act(async () => {
      finish({ rows: [["fixture detail", "first project stale details"]] });
    });
    expect(screen.getByText("second project details")).toBeTruthy();
    expect(screen.queryByText("first project stale details")).toBeNull();
  });

  it("discards a prior server's pending reveal after switching the target", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const run = vi.fn().mockImplementation(async (method: string) => {
      if (method === "projects")
        return {
          projects: [
            {
              id: "builtin:nginx",
              service: "nginx",
              kind: "builtin",
              name: "Fixture nginx",
              state: "running",
            },
          ],
        };
      if (method === "project.reveal") return pending;
      return { rows: [] };
    });
    const actions = actionsFor({ run, privacy: false, services: [] });
    const { rerender } = render(
      <ProjectsPage actions={actions} revision={0} onDeploy={vi.fn()} />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Fixture nginx.*运行中/ }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "显示连接信息" }),
    );
    rerender(
      <ProjectsPage
        actions={{
          ...actions,
          profile: { ...actions.profile!, id: "fixture-other-profile" },
        }}
        revision={0}
        onDeploy={vi.fn()}
      />,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Fixture nginx.*运行中/ }),
    );
    await act(async () => {
      finish({ rows: [["节点", "prior-server-secret"]] });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("prior-server-secret")).toBeNull();
  });
});

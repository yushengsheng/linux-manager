// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcError, type Rpc } from "../../src/frontend/api";
import { Workspace } from "../../src/frontend/Workspace";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import { ProfileEditor } from "../../src/frontend/profiles";
import { HistoryPage } from "../../src/frontend/history";
import { useWorkspace } from "../../src/frontend/use-workspace";
import type { Job } from "../../src/frontend/types";
import { actionsFor } from "./fixtures";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function stateFixture(initialBusy: boolean) {
  let busy = initialBusy;
  let job: Job | null = null;
  let loseSubmitReply = false;
  const profile = actionsFor().profile!;
  const rpc = vi.fn(async (method: string) => {
    if (method === "bootstrap")
      return {
        version: "fixture",
        profiles: [profile],
        selected_profile_id: profile.id,
        busy,
        job,
        services: [],
        clients: [],
      };
    if (method === "connection.state")
      return {
        profiles: [profile],
        busy,
        job: job?.state === "running" ? job : null,
      };
    if (method === "tasks.poll") return job;
    if (method === "tasks.submit") {
      busy = true;
      job = {
        job_id: "fixture-job",
        profile_id: profile.id,
        operation: "updates",
        state: "running",
      };
      if (loseSubmitReply)
        throw new RpcError("WAIT_TIMEOUT", "提交回包丢失，请核对原任务。");
      return job;
    }
    throw new Error(`Unexpected fixture request: ${method}`);
  });
  return {
    rpc: rpc as unknown as Rpc,
    calls: rpc,
    idle: () => {
      busy = false;
    },
    loseReply: () => {
      loseSubmitReply = true;
    },
    externalJob: () => {
      busy = true;
      job = {
        job_id: "external-job",
        profile_id: profile.id,
        operation: "updates",
        state: "running",
      };
    },
    finish: () => {
      busy = false;
      job = { ...job!, state: "succeeded", result: {} };
    },
  };
}

describe("authoritative workspace status", () => {
  it("keeps unchanged connection snapshots from rerendering the workspace", async () => {
    vi.useFakeTimers();
    const fixture = stateFixture(false);
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useWorkspace(fixture.rpc);
    });
    await act(async () => {});
    const bootstrap = result.current.bootstrap;
    const profile = bootstrap.profiles[0];
    const warmRenders = renders;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(result.current.bootstrap).toBe(bootstrap);
    expect(result.current.bootstrap.profiles[0]).toBe(profile);
    expect(renders).toBe(warmRenders);
    expect(
      fixture.calls.mock.calls.filter(([method]) => method === "connection.state"),
    ).toHaveLength(31);
  });

  it("unlocks an initially busy bootstrap after a synchronous read ends without a job", async () => {
    vi.useFakeTimers();
    const fixture = stateFixture(true);
    const { result } = renderHook(() => useWorkspace(fixture.rpc));
    await act(async () => {});
    expect(result.current.bootstrap.busy).toBe(true);
    expect(result.current.job).toBeNull();
    fixture.idle();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(result.current.bootstrap.busy).toBe(false);
    expect(
      fixture.calls.mock.calls.some(
        ([method]) => method === "tasks.poll" || method === "inspect",
      ),
    ).toBe(false);
  });

  it("adopts another view's running job and observes its completion instead of freezing", async () => {
    vi.useFakeTimers();
    const fixture = stateFixture(false);
    const { result } = renderHook(() => useWorkspace(fixture.rpc));
    await act(async () => {});
    fixture.externalJob();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2100);
    });
    expect(result.current.job?.job_id).toBe("external-job");
    expect(result.current.bootstrap.busy).toBe(true);
    fixture.finish();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(result.current.job?.state).toBe("succeeded");
    expect(result.current.bootstrap.busy).toBe(false);
    expect(result.current.revision).toBeGreaterThan(0);
  });

  it("reconciles a lost submit response without resending the operation", async () => {
    vi.useFakeTimers();
    const fixture = stateFixture(false);
    fixture.loseReply();
    const { result } = renderHook(() => useWorkspace(fixture.rpc));
    await act(async () => {});
    await act(async () => {
      await result.current.run("tasks.submit", { operation: "updates" });
    });
    expect(result.current.job?.job_id).toBe("fixture-job");
    expect(result.current.bootstrap.busy).toBe(true);
    expect(result.current.message).toContain("提交回包丢失");
    fixture.finish();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(result.current.job?.state).toBe("succeeded");
    expect(result.current.bootstrap.busy).toBe(false);
    expect(
      fixture.calls.mock.calls.filter(([method]) => method === "tasks.submit"),
    ).toHaveLength(1);
  });
});

describe("partial persistence and legacy recovery messages", () => {
  it("keeps a credential-read warning visible without blocking local recovery", async () => {
    const warning = "本机登录信息未能读取；原凭据保持不变。";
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
                  warning,
                }
              : body.method === "connection.state"
                ? { profiles: [], busy: false, job: null }
                : { backups: [] },
        },
      }));
    const app = {
      api: { post },
      confirm: vi.fn().mockResolvedValue(true),
    } as unknown as TermixApp;
    render(<Workspace app={app} tabTypes={[]} />);
    await screen.findByText(warning);
    fireEvent.click(screen.getByRole("button", { name: "本机客户端" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "查看可恢复版本" }),
    );
    await screen.findByText("暂无可恢复配置");
    expect(screen.getByText(warning)).toBeTruthy();
  });
  it("reports credential persistence warnings after metadata is saved", async () => {
    const warning = "连接档案已保存，但钥匙串操作未能全部完成。";
    const run = vi.fn().mockResolvedValue({ warning });
    const onSaved = vi.fn();
    render(
      <ProfileEditor
        initial={{
          id: "fixture-profile",
          host: "fixture.invalid",
          username: "fixture",
          label: "fixture",
          auth: "password",
        }}
        actions={actionsFor({ run })}
        onClose={vi.fn()}
        onSaved={onSaved}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "保存服务器" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(warning));
  });

  it("shows missing-endpoint warnings beside a revealed legacy password", async () => {
    const message = "旧密码副本未记录 SSH 端口，仅按原档案编号关联。";
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "history"
        ? {
            history: [
              {
                task_id: "fixture-task",
                server_id: "fixture-profile",
                operation: "password",
                state: "succeeded",
              },
            ],
          }
        : { password: "fixture-task-password", message },
    );
    render(
      <HistoryPage
        actions={actionsFor({ run, privacy: false })}
        revision={0}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "查看本机密码副本" }));
    await screen.findByText(message);
    expect(
      (screen.getByLabelText("本机密码副本") as HTMLInputElement).value,
    ).toBe("fixture-task-password");
  });
});

describe("late password reveal", () => {
  it("discards a password response after the user closes the task details", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "history"
        ? {
            history: [
              {
                task_id: "fixture-task",
                server_id: "fixture-profile",
                operation: "password",
                state: "succeeded",
              },
            ],
          }
        : pending,
    );
    render(
      <HistoryPage
        actions={actionsFor({ run, privacy: false })}
        revision={0}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "查看本机密码副本" }));
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    await act(async () => {
      finish({ password: "fixture-late-password" });
    });
    fireEvent.click(screen.getByRole("button", { name: "详情" }));
    expect(screen.queryByLabelText("本机密码副本")).toBeNull();
  });
});

describe("history request target continuity", () => {
  it("does not replace the current server's records with an older history response", async () => {
    let finish!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    let reads = 0;
    const run = vi.fn().mockImplementation(async () =>
      ++reads === 1
        ? pending
        : {
            history: [
              {
                server_id: "fixture-other",
                task_id: "new-task",
                operation: "updates",
                message: "current server history",
              },
            ],
          },
    );
    const actions = actionsFor({ run, privacy: false });
    const { rerender } = render(<HistoryPage actions={actions} revision={0} />);
    rerender(
      <HistoryPage
        actions={{
          ...actions,
          profile: { ...actions.profile!, id: "fixture-other" },
        }}
        revision={0}
      />,
    );
    await screen.findByText("current server history");
    await act(async () => {
      finish({
        history: [
          {
            server_id: "fixture-profile",
            task_id: "old-task",
            operation: "password",
            message: "previous server history",
          },
        ],
      });
    });
    expect(screen.getByText("current server history")).toBeTruthy();
    expect(screen.queryByText("previous server history")).toBeNull();
  });

  it.each(["tasks.list", "tasks.password.list"])(
    "discards a previous server's delayed %s",
    async (method) => {
      let finish!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        finish = resolve;
      });
      const run = vi
        .fn()
        .mockImplementation(
          async (called: string, params?: { profile_id?: string }) => {
            if (called === "history") return { history: [] };
            if (called === method)
              return params?.profile_id === "fixture-profile"
                ? pending
                : {
                    tasks: [
                      {
                        id: "new-task",
                        operation: "updates",
                        message: "current server task",
                      },
                    ],
                  };
            return {};
          },
        );
      const actions = actionsFor({ run, privacy: false });
      const { rerender } = render(
        <HistoryPage actions={actions} revision={0} />,
      );
      const button = method === "tasks.list" ? "读取任务回执" : "本机密码副本";
      fireEvent.click(screen.getByRole("button", { name: button }));
      rerender(
        <HistoryPage
          actions={{
            ...actions,
            profile: { ...actions.profile!, id: "fixture-other" },
          }}
          revision={0}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: button }));
      await screen.findByText("current server task");
      await act(async () => {
        finish({
          tasks: [
            {
              id: "old-task",
              operation: "password",
              message: "previous server task",
            },
          ],
        });
      });
      expect(screen.getByText("current server task")).toBeTruthy();
      expect(screen.queryByText("previous server task")).toBeNull();
    },
  );

  it.each(["tasks.lookup", "tasks.recover"])(
    "cannot reopen another server's task after a delayed %s",
    async (method) => {
      let finish!: (value: unknown) => void;
      const pending = new Promise((resolve) => {
        finish = resolve;
      });
      const run = vi.fn().mockImplementation(async (called: string) => {
        if (called === "history")
          return {
            history: [
              {
                server_id: "fixture-profile",
                task_id: "old-task",
                operation: "updates",
                state: "running",
              },
            ],
          };
        if (called === method) return pending;
        return {};
      });
      const actions = actionsFor({ run, privacy: false });
      const { rerender } = render(
        <HistoryPage actions={actions} revision={0} />,
      );
      fireEvent.click(await screen.findByRole("button", { name: "详情" }));
      fireEvent.click(
        screen.getByRole("button", {
          name: method === "tasks.lookup" ? "重新核对状态" : "恢复此任务",
        }),
      );
      await waitFor(() =>
        expect(run).toHaveBeenCalledWith(method, expect.any(Object)),
      );
      rerender(
        <HistoryPage
          actions={{
            ...actions,
            profile: { ...actions.profile!, id: "fixture-other" },
          }}
          revision={0}
        />,
      );
      await act(async () => {
        finish(
          method === "tasks.lookup"
            ? {
                task: {
                  id: "old-task",
                  state: "running",
                  message: "previous server result",
                },
              }
            : {
                id: "old-task",
                state: "rolled_back",
                message: "previous server result",
              },
        );
      });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByText("previous server result")).toBeNull();
    },
  );

  it("does not submit a recovery after its confirmation's target changes", async () => {
    let confirm!: (value: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      confirm = resolve;
    });
    const run = vi.fn().mockResolvedValue({
      history: [
        {
          server_id: "fixture-profile",
          task_id: "old-task",
          operation: "updates",
          state: "running",
        },
      ],
    });
    const actions = actionsFor({
      run,
      privacy: false,
      confirm: vi.fn().mockReturnValue(pending),
    });
    const { rerender } = render(<HistoryPage actions={actions} revision={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "详情" }));
    fireEvent.click(screen.getByRole("button", { name: "恢复此任务" }));
    rerender(
      <HistoryPage
        actions={{
          ...actions,
          profile: { ...actions.profile!, id: "fixture-other" },
        }}
        revision={0}
      />,
    );
    await act(async () => {
      confirm(true);
    });
    expect(run.mock.calls.some(([method]) => method === "tasks.recover")).toBe(
      false,
    );
  });
});

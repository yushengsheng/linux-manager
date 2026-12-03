// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import { Workspace } from "../../src/frontend/Workspace";
import { useProjectCatalog } from "../../src/frontend/use-project-catalog";
import { useWorkspace } from "../../src/frontend/use-workspace";
import { ClientsPage } from "../../src/frontend/clients";
import { DeploymentPage } from "../../src/frontend/deployments";
import { RpcError, type Rpc } from "../../src/frontend/api";
import type {
  ConnectionState,
  Job,
  ProjectCatalog,
  Values,
  WorkspaceActions,
} from "../../src/frontend/types";
import { actionsFor } from "./fixtures";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function interactionFixture(maintenance = false) {
  const profile = actionsFor().profile!;
  let lock: string | null = maintenance ? "maintenance" : null;
  let job: Job | null = maintenance
    ? {
        job_id: "fixture-job",
        profile_id: profile.id,
        operation: "updates",
        state: "running",
      }
    : null;
  const counts: Record<string, number> = {};
  const blocked: string[] = [];
  const delayed = (ms: number, result: unknown) =>
    new Promise((resolve) =>
      setTimeout(() => {
        lock = null;
        resolve(result);
      }, ms),
    );
  const catalog = {
    projects: Array.from({ length: 100 }, (_, index) => ({
      id: `fixture-${index}`,
      name: `Fixture ${index}`,
      product: `Fixture product ${index}`,
      kind: "systemd",
      state: "running",
      capabilities: [],
    })),
  };
  const dispatch = async (method: string) => {
    counts[method] = (counts[method] || 0) + 1;
    if (method === "bootstrap")
      return {
        version: "fixture",
        profiles: [profile],
        selected_profile_id: profile.id,
        busy: Boolean(lock),
        job,
        services: [{ id: "nginx", label: "Nginx", fields: [] }],
        clients: actionsFor().clients,
      };
    if (method === "connection.state")
      return { profiles: [profile], busy: Boolean(lock), job };
    if (method === "tasks.poll") return job;
    if (method === "history") return { history: [] };
    if (method === "project.details")
      return { rows: [["访问地址", "[已隐藏]"]] };
    if (method === "project.reveal")
      return { rows: [["访问地址", "https://private.fixture.invalid"]] };
    if (
      ["projects", "clients.models", "deployment.defaults"].includes(method)
    ) {
      if (lock) {
        blocked.push(method);
        throw new RpcError("BUSY", "fixture busy");
      }
      lock = method;
      return delayed(
        method === "projects" ? 300 : 50,
        method === "projects"
          ? catalog
          : method === "clients.models"
            ? { models: ["gpt-fixture"], key_count: 1 }
            : { installed: false, has_configuration: false, values: {} },
      );
    }
    throw new Error(`Unexpected fixture method: ${method}`);
  };
  const post = vi.fn(async (_path: string, body: { method: string }) => {
    try {
      return { data: { ok: true, result: await dispatch(body.method) } };
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      return {
        data: {
          ok: false,
          error: { code: error.code, message: error.message },
        },
      };
    }
  });
  const app = {
    api: { post },
    confirm: vi.fn().mockResolvedValue(true),
    hasPermission: vi.fn().mockResolvedValue(true),
    tabs: { openTab: vi.fn() },
  } as unknown as TermixApp;
  const view = render(<Workspace app={app} tabTypes={[]} />);
  return {
    counts,
    blocked,
    setVisible(isVisible: boolean) {
      view.rerender(
        <Workspace app={app} tabTypes={[]} isVisible={isVisible} />,
      );
    },
    nav(label: string) {
      fireEvent.click(
        within(screen.getByRole("navigation", { name: "管理功能" })).getByRole(
          "button",
          { name: label },
        ),
      );
    },
    rows: () => document.querySelectorAll(".lm-project-row").length,
    get lock() {
      return lock;
    },
    finishMaintenance() {
      lock = null;
      job = { ...job!, state: "succeeded", result: {} };
    },
  };
}

describe("workspace navigation and request ownership", () => {
  it("keeps one public catalog across settled page switches and still refreshes explicitly", async () => {
    vi.useFakeTimers();
    const fixture = interactionFixture();
    await tick();
    await tick(2200);
    expect(fixture.rows()).toBe(101);
    for (let index = 0; index < 3; index += 1) {
      fixture.nav("操作记录");
      await tick();
      fixture.nav("项目");
      await tick();
      expect(fixture.rows()).toBe(101);
    }
    expect(fixture.counts.projects).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "刷新项目" }));
    await tick();
    expect(fixture.counts.projects).toBe(2);
    expect(fixture.lock).toBe("projects");
    await tick(300);
    expect(fixture.rows()).toBe(101);
    expect(fixture.blocked).toEqual([]);
  });

  it("keeps the UI locked across a fast history read and reuses the original in-flight scan", async () => {
    vi.useFakeTimers();
    const fixture = interactionFixture();
    await tick();
    await tick(2200);
    fireEvent.click(screen.getByRole("button", { name: "刷新项目" }));
    await tick();
    fixture.nav("操作记录");
    await tick();
    fixture.nav("账号与安全");
    await tick();
    expect(fixture.lock).toBe("projects");
    expect(
      (
        screen.getByRole("button", {
          name: "刷新服务器信息",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fixture.nav("本机客户端");
    await tick();
    fixture.nav("安装与配置");
    await tick();
    fixture.nav("项目");
    await tick();
    expect(fixture.counts.projects).toBe(2);
    expect(fixture.counts["clients.models"] || 0).toBe(0);
    expect(fixture.counts["deployment.defaults"] || 0).toBe(0);
    await tick(400);
    expect(fixture.rows()).toBe(101);
    expect(fixture.blocked).toEqual([]);
  });

  it("defers the visible client/defaults read until the preceding scan finishes", async () => {
    vi.useFakeTimers();
    const fixture = interactionFixture();
    await tick();
    await tick(2200);
    for (const [page, method] of [
      ["本机客户端", "clients.models"],
      ["安装与配置", "deployment.defaults"],
    ]) {
      fireEvent.click(screen.getByRole("button", { name: "刷新项目" }));
      await tick();
      fixture.nav(page);
      await tick();
      expect(fixture.counts[method] || 0).toBe(0);
      await tick(300);
      expect(fixture.counts[method]).toBe(1);
      await tick(50);
      expect(fixture.counts[method]).toBe(1);
      fixture.nav("项目");
      await tick();
    }
    expect(fixture.blocked).toEqual([]);
  });

  it("preserves maintenance-job locks and reads defaults after the original job completes", async () => {
    vi.useFakeTimers();
    const fixture = interactionFixture(true);
    await tick();
    fixture.nav("本机客户端");
    await tick();
    fixture.nav("安装与配置");
    await tick();
    expect(fixture.counts.projects || 0).toBe(0);
    expect(fixture.counts["clients.models"] || 0).toBe(0);
    expect(fixture.counts["deployment.defaults"] || 0).toBe(0);
    fixture.finishMaintenance();
    await tick(500);
    expect(fixture.counts["deployment.defaults"]).toBe(1);
    await tick(50);
    expect(fixture.blocked).toEqual([]);
    fixture.nav("项目");
    await tick(300);
    expect(fixture.counts.projects).toBe(1);
    expect(fixture.rows()).toBe(101);
  });

  it("destroys revealed project details when leaving the page while retaining public rows", async () => {
    vi.useFakeTimers();
    const fixture = interactionFixture();
    await tick();
    await tick(2200);
    fireEvent.click(screen.getByRole("button", { name: "显示敏感信息" }));
    fireEvent.click(
      screen.getByRole("button", { name: /Fixture product 0.*运行中/ }),
    );
    await tick();
    fireEvent.click(screen.getByRole("button", { name: "显示连接信息" }));
    await tick();
    expect(screen.getByText("https://private.fixture.invalid")).toBeTruthy();
    fixture.nav("操作记录");
    await tick();
    fixture.nav("项目");
    await tick();
    expect(screen.queryByText("https://private.fixture.invalid")).toBeNull();
    expect(screen.queryByRole("button", { name: "显示连接信息" })).toBeNull();
    expect(fixture.rows()).toBe(101);
    expect(fixture.counts.projects).toBe(1);
    expect(fixture.counts["project.reveal"]).toBe(1);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

it("keeps pending until every overlapping request settles, including a failure", async () => {
  const slow = deferred<Values>();
  const fast = deferred<Values>();
  const rpc = vi.fn((method: string) => {
    if (method === "bootstrap")
      return Promise.resolve({
        version: "fixture",
        profiles: [],
        selected_profile_id: null,
        busy: false,
        services: [],
        clients: [],
      });
    if (method === "connection.state")
      return Promise.resolve({ profiles: [], busy: false });
    return method === "slow" ? slow.promise : fast.promise;
  }) as unknown as Rpc;
  const { result } = renderHook(() => useWorkspace(rpc));
  await act(async () => {});
  let slowRead!: Promise<unknown>;
  let fastRead!: Promise<unknown>;
  act(() => {
    slowRead = result.current.run("slow");
    fastRead = result.current.run("fast");
  });
  expect(result.current.pending).toBe(true);
  await act(async () => {
    fast.reject(new RpcError("BUSY", "fixture busy"));
    await fastRead;
  });
  expect(result.current.pending).toBe(true);
  await act(async () => {
    slow.resolve({ complete: true });
    await slowRead;
  });
  expect(result.current.pending).toBe(false);
});

it("isolates target generations, defers hidden revision reads, and supports retry after failure", async () => {
  const pending: ReturnType<typeof deferred<ProjectCatalog>>[] = [];
  const run = vi.fn(() => {
    const next = deferred<ProjectCatalog>();
    pending.push(next);
    return next.promise;
  });
  const actions = actionsFor({
    run: run as unknown as WorkspaceActions["run"],
    services: [],
  });
  const { result, rerender } = renderHook(
    ({ id, connected, revision, active }) =>
      useProjectCatalog(
        { ...actions, profile: { ...actions.profile!, id, connected } },
        revision,
        active,
      ),
    {
      initialProps: {
        id: "fixture-a",
        connected: true,
        revision: 0,
        active: true,
      },
    },
  );
  expect(run).toHaveBeenCalledTimes(1);
  const first = pending[0];
  rerender({ id: "fixture-b", connected: true, revision: 0, active: true });
  rerender({ id: "fixture-a", connected: true, revision: 0, active: true });
  expect(run).toHaveBeenCalledTimes(3);
  await act(async () => {
    first.resolve({
      projects: [{ id: "old-a", name: "old-a", kind: "systemd" }],
    });
    pending[1].resolve({
      projects: [{ id: "old-b", name: "old-b", kind: "systemd" }],
    });
  });
  expect(result.current.catalog.projects).toEqual([]);
  await act(async () => {
    pending[2].resolve({
      projects: [{ id: "current-a", name: "current-a", kind: "systemd" }],
    });
  });
  expect(result.current.catalog.projects[0].id).toBe("current-a");
  rerender({ id: "fixture-a", connected: true, revision: 1, active: false });
  expect(result.current.catalog.projects).toEqual([]);
  expect(run).toHaveBeenCalledTimes(3);
  rerender({ id: "fixture-a", connected: true, revision: 1, active: true });
  expect(run).toHaveBeenCalledTimes(4);
  await act(async () =>
    pending[3].resolve(undefined as unknown as ProjectCatalog),
  );
  let retry!: Promise<void>;
  act(() => {
    retry = result.current.load();
  });
  expect(run).toHaveBeenCalledTimes(5);
  await act(async () => {
    pending[4].resolve({
      projects: [{ id: "retried", name: "retried", kind: "systemd" }],
    });
    await retry;
  });
  expect(result.current.catalog.projects[0].id).toBe("retried");
  rerender({ id: "fixture-a", connected: false, revision: 1, active: true });
  expect(run).toHaveBeenLastCalledWith("projects.cached", {
    profile_id: "fixture-a",
  });
  expect(result.current.catalog.projects).toEqual([]);
  await act(async () => pending[5].resolve({ projects: [] }));
  expect(result.current.catalog.cached).toBe(true);
});

it.each(["clients", "deployments"])(
  "does not repeat the %s automatic read during strict effect replay",
  async (page) => {
    const reply = deferred<any>();
    const run = vi.fn(() => reply.promise);
    const actions = actionsFor({ run });
    render(
      <StrictMode>
        {page === "clients" ? (
          <ClientsPage actions={actions} />
        ) : (
          <DeploymentPage actions={actions} />
        )}
      </StrictMode>,
    );
    expect(run).toHaveBeenCalledTimes(1);
    await act(async () =>
      reply.resolve(
        page === "clients"
          ? { models: ["gpt-fixture"], key_count: 1 }
          : {
              installed: true,
              has_configuration: true,
              values: { port: 31234 },
            },
      ),
    );
    expect(run).toHaveBeenCalledTimes(1);
    if (page === "clients")
      expect(
        (screen.getByLabelText("选择客户端模型") as HTMLSelectElement).value,
      ).toBe("gpt-fixture");
    else
      expect(
        (screen.getByLabelText(/服务端口/) as HTMLInputElement).value,
      ).toBe("31234");
  },
);

it("ignores late client models after selecting a different client", async () => {
  const first = deferred<Values>();
  const second = deferred<Values>();
  const run = vi
    .fn()
    .mockImplementation((method: string, params: Values) =>
      params.client === "codex" ? first.promise : second.promise,
    );
  render(<ClientsPage actions={actionsFor({ run })} />);
  fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
  await act(async () =>
    second.resolve({ models: ["claude-current"], key_count: 1 }),
  );
  expect(
    (screen.getByLabelText("选择客户端模型") as HTMLSelectElement).value,
  ).toBe("claude-current");
  await act(async () => first.resolve({ models: ["gpt-old"], key_count: 3 }));
  expect(screen.queryByRole("option", { name: "gpt-old" })).toBeNull();
  expect(
    (screen.getByLabelText("选择客户端模型") as HTMLSelectElement).value,
  ).toBe("claude-current");
});

function reconciliationFixture(
  initialPoll?: ReturnType<typeof deferred<ConnectionState>>,
) {
  const profile = actionsFor().profile!;
  let selected = profile.id;
  const reads: ReturnType<typeof deferred<Values>>[] = [];
  const statuses: ReturnType<typeof deferred<ConnectionState>>[] = initialPoll
    ? [initialPoll]
    : [];
  const activeJob: Job = {
    job_id: "new-fixture-job",
    profile_id: profile.id,
    operation: "updates",
    state: "running",
  };
  const calls = vi.fn(async (method: string) => {
    if (method === "bootstrap")
      return {
        version: "fixture",
        selected_profile_id: selected,
        profiles: [{ ...profile, id: selected }],
        busy: true,
        services: [],
        clients: [],
      };
    if (method === "connection.state")
      return (
        statuses.shift()?.promise || {
          profiles: [{ ...profile, id: selected }],
          busy: true,
          job: null,
        }
      );
    if (method === "tasks.submit" || method === "tasks.poll") return activeJob;
    const read = deferred<Values>();
    reads.push(read);
    return read.promise;
  });
  const hook = renderHook(() => useWorkspace(calls as unknown as Rpc));
  return {
    ...hook,
    calls,
    reads,
    statuses,
    state(busy = false, connected = true): ConnectionState {
      return { profiles: [{ ...profile, connected }], busy, job: null };
    },
    select(id: string) {
      selected = id;
    },
    statusCount: () =>
      calls.mock.calls.filter(([method]) => method === "connection.state")
        .length,
  };
}

async function startAndFinishRead(
  fixture: ReturnType<typeof reconciliationFixture>,
) {
  let read!: Promise<unknown>;
  act(() => {
    read = fixture.result.current.run("fixture.read");
  });
  await act(async () => {
    fixture.reads.at(-1)!.resolve({ complete: true });
    await read;
  });
}

describe("conditional authoritative lock reconciliation", () => {
  it("rechecks a latched busy state when all foreground reads end without changing the periodic schedule", async () => {
    vi.useFakeTimers();
    const fixture = reconciliationFixture();
    await tick();
    const reply = deferred<ConnectionState>();
    fixture.statuses.push(reply);
    await startAndFinishRead(fixture);
    expect(fixture.statusCount()).toBe(2);
    expect(fixture.result.current.bootstrap.busy).toBe(true);
    await act(async () => reply.resolve(fixture.state(false)));
    expect(fixture.result.current.bootstrap.busy).toBe(false);
    await startAndFinishRead(fixture);
    expect(fixture.statusCount()).toBe(2);
    await tick(1999);
    expect(fixture.statusCount()).toBe(2);
    await tick(1);
    expect(fixture.statusCount()).toBe(3);
  });

  it.each(["busy", "failure", "disconnect"])(
    "preserves authoritative %s behavior after the foreground read",
    async (mode) => {
      vi.useFakeTimers();
      const fixture = reconciliationFixture();
      await tick();
      const reply = deferred<ConnectionState>();
      fixture.statuses.push(reply);
      await startAndFinishRead(fixture);
      await act(async () => {
        if (mode === "failure")
          reply.reject(new RpcError("UNAVAILABLE", "fixture unavailable"));
        else
          reply.resolve(fixture.state(mode === "busy", mode !== "disconnect"));
      });
      expect(fixture.result.current.bootstrap.busy).toBe(mode !== "disconnect");
      expect(fixture.result.current.bootstrap.profiles[0].connected).toBe(
        mode !== "disconnect",
      );
      expect(fixture.statusCount()).toBe(2);
    },
  );

  it("rejects an old reconciliation after switching the bootstrap epoch/target", async () => {
    vi.useFakeTimers();
    const fixture = reconciliationFixture();
    await tick();
    const reply = deferred<ConnectionState>();
    fixture.statuses.push(reply);
    await startAndFinishRead(fixture);
    fixture.select("other-fixture-profile");
    await act(async () => fixture.result.current.refresh());
    await act(async () => reply.resolve(fixture.state(false, false)));
    expect(fixture.result.current.bootstrap.selected_profile_id).toBe(
      "other-fixture-profile",
    );
    expect(fixture.result.current.bootstrap.busy).toBe(true);
    expect(fixture.result.current.bootstrap.profiles[0].connected).toBe(true);
  });

  it("cannot release a newly submitted maintenance job or trigger another reconciliation during that job", async () => {
    vi.useFakeTimers();
    const fixture = reconciliationFixture();
    await tick();
    const reply = deferred<ConnectionState>();
    fixture.statuses.push(reply);
    await startAndFinishRead(fixture);
    await act(async () => {
      await fixture.result.current.run("tasks.submit");
    });
    await act(async () => reply.resolve(fixture.state(false)));
    expect(fixture.result.current.job?.job_id).toBe("new-fixture-job");
    expect(fixture.result.current.bootstrap.busy).toBe(true);
    await startAndFinishRead(fixture);
    expect(fixture.statusCount()).toBe(2);
    expect(fixture.result.current.bootstrap.busy).toBe(true);
  });

  it("does not apply the reconciliation while another foreground request remains in flight", async () => {
    vi.useFakeTimers();
    const fixture = reconciliationFixture();
    await tick();
    const first = deferred<ConnectionState>();
    fixture.statuses.push(first);
    await startAndFinishRead(fixture);
    let read!: Promise<unknown>;
    act(() => {
      read = fixture.result.current.run("fixture.next");
    });
    await act(async () => first.resolve(fixture.state(false)));
    expect(fixture.result.current.pending).toBe(true);
    expect(fixture.result.current.bootstrap.busy).toBe(true);
    const second = deferred<ConnectionState>();
    fixture.statuses.push(second);
    await act(async () => {
      fixture.reads.at(-1)!.resolve({ complete: true });
      await read;
    });
    expect(fixture.statusCount()).toBe(3);
    await act(async () => second.resolve(fixture.state(false)));
    expect(fixture.result.current.bootstrap.busy).toBe(false);
  });

  it("rejects an older periodic busy response after the newer reconciliation released the lock", async () => {
    vi.useFakeTimers();
    const poll = deferred<ConnectionState>();
    const fixture = reconciliationFixture(poll);
    await tick();
    const reply = deferred<ConnectionState>();
    fixture.statuses.push(reply);
    await startAndFinishRead(fixture);
    await act(async () => reply.resolve(fixture.state(false)));
    expect(fixture.result.current.bootstrap.busy).toBe(false);
    await act(async () => poll.resolve(fixture.state(true)));
    expect(fixture.result.current.bootstrap.busy).toBe(false);
  });
});

it("ignores a retained old-target load callback without invalidating the current request", async () => {
  const requests: Array<ReturnType<typeof deferred<ProjectCatalog>>> = [];
  const run = vi.fn(() => {
    const request = deferred<ProjectCatalog>();
    requests.push(request);
    return request.promise;
  });
  const actions = actionsFor({
    run: run as unknown as WorkspaceActions["run"],
    services: [],
  });
  const { result, rerender, unmount } = renderHook(
    ({ id }) =>
      useProjectCatalog(
        { ...actions, profile: { ...actions.profile!, id } },
        0,
        true,
      ),
    { initialProps: { id: "fixture-a" } },
  );
  const oldLoad = result.current.load;
  rerender({ id: "fixture-b" });
  await act(async () => oldLoad());
  expect(run).toHaveBeenCalledTimes(2);
  await act(async () => {
    requests[1].resolve({
      projects: [{ id: "current-b", name: "current-b", kind: "systemd" }],
    });
    requests[0].resolve({
      projects: [{ id: "old-a", name: "old-a", kind: "systemd" }],
    });
  });
  expect(result.current.catalog.projects[0].id).toBe("current-b");
  const unmountedLoad = result.current.load;
  unmount();
  await unmountedLoad();
  expect(run).toHaveBeenCalledTimes(2);
});

it("keeps task and connection polling active but defers a hidden workspace's revision scan", async () => {
  vi.useFakeTimers();
  const fixture = interactionFixture(true);
  await tick();
  fixture.setVisible(false);
  fixture.finishMaintenance();
  await tick(2200);
  expect(fixture.counts["tasks.poll"]).toBeGreaterThan(0);
  expect(fixture.counts["connection.state"]).toBe(2);
  expect(fixture.counts.projects || 0).toBe(0);
  fixture.setVisible(true);
  await tick(300);
  expect(fixture.counts.projects).toBe(1);
  expect(fixture.rows()).toBe(101);
});

it.each([
  ["本机客户端", "clients.models"],
  ["安装与配置", "deployment.defaults"],
])(
  "keeps %s automatic reads deferred while the workspace is hidden",
  async (page, method) => {
    vi.useFakeTimers();
    const fixture = interactionFixture();
    await tick();
    await tick(2200);
    fireEvent.click(screen.getByRole("button", { name: "刷新项目" }));
    await tick();
    fixture.nav(page);
    await tick();
    fixture.setVisible(false);
    await tick(400);
    expect(fixture.counts[method] || 0).toBe(0);
    fixture.setVisible(true);
    await tick();
    expect(fixture.counts[method]).toBe(1);
    fixture.setVisible(false);
    await tick(50);
    fixture.setVisible(true);
    await tick();
    expect(fixture.counts[method]).toBe(1);
    expect(fixture.blocked).toEqual([]);
  },
);

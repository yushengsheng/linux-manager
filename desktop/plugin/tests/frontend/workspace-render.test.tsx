// @vitest-environment jsdom
import { Profiler } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import { Workspace } from "../../src/frontend/Workspace";
import type { Job, Project } from "../../src/frontend/types";
import { actionsFor } from "./fixtures";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function tick(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function percentile(values: number[], fraction: number) {
  const sorted = [...values].sort((a, b) => a - b);
  return (
    sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ||
    0
  );
}

// Optional CPU report from the plugin directory:
// LM_WORKSPACE_RENDER_BENCHMARK=1 node node_modules/vitest/vitest.mjs run tests/frontend/workspace-render.test.tsx
// jsdom + React Profiler, 14-second fake-clock windows; CPU time is not browser paint time.
it.each([100, 1000])(
  "keeps %i public projects and resource cards out of task-progress renders",
  async (count) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let reads = 0;
    let pollCount = 0;
    let statusCount = 0;
    let running = false;
    let collect = false;
    let durations: number[] = [];
    const counts: Record<string, number> = {};
    const numberFormat = vi.spyOn(Number.prototype, "toLocaleString");
    const profile = {
      id: "fixture-profile",
      label: "Fixture server",
      port: 22,
      auth: "key",
      remember: true,
      connected: true,
    };
    const projects = Array.from({ length: count }, (_, index) => {
      const data = {
        id: `fixture-${index}`,
        name: `Fixture project ${index}`,
        product: `Fixture product ${index}`,
        kind: "systemd",
        state: "running",
        capabilities: [],
      };
      return Object.defineProperties(
        {},
        Object.fromEntries(
          Object.entries(data).map(([key, value]) => [
            key,
            {
              enumerable: true,
              get() {
                reads += 1;
                return value;
              },
            },
          ]),
        ),
      ) as Project;
    });
    const makeJob = (): Job => ({
      job_id: "fixture-job",
      profile_id: profile.id,
      operation: "updates",
      state: "running",
      progress: {
        message: `Fixture progress ${Math.floor(pollCount / 3)}`,
        progress: 25,
      },
    });
    const dispatch = (method: string) => {
      counts[method] = (counts[method] || 0) + 1;
      if (method === "bootstrap")
        return {
          version: "fixture",
          profiles: [profile],
          selected_profile_id: profile.id,
          busy: false,
          job: null,
          services: [],
          clients: [],
        };
      if (method === "connection.state") {
        statusCount += 1;
        return {
          profiles: [profile],
          busy: running,
          job: running ? makeJob() : null,
        };
      }
      if (method === "projects") return { projects };
      if (method === "inspect")
        return {
          memory: { MemTotal: 8 * 1024 ** 3, MemAvailable: 6 * 1024 ** 3 },
          disk_total: 100 * 1024 ** 3,
          disk_free: 25 * 1024 ** 3,
          load: [1, 0.5, 0.25],
        };
      if (method === "tasks.poll") {
        pollCount += 1;
        return makeJob();
      }
      throw new Error("Unexpected fixture method");
    };
    const app = {
      api: {
        post: vi.fn(async (_path: string, { method }: { method: string }) => ({
          data: { ok: true, result: dispatch(method) },
        })),
      },
      hasPermission: vi.fn().mockResolvedValue(true),
      confirm: vi.fn().mockResolvedValue(true),
      tabs: { openTab: vi.fn() },
    } as unknown as TermixApp;
    render(
      <Profiler
        id="fixture"
        onRender={(_id, _phase, ms) => {
          if (collect) durations.push(ms);
        }}
      >
        <Workspace app={app} tabTypes={[]} />
      </Profiler>,
    );
    await tick();
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    await tick();
    expect(document.querySelectorAll(".lm-project-row")).toHaveLength(count);

    reads = 0;
    numberFormat.mockClear();
    collect = true;
    for (let index = 0; index < 20; index += 1) await tick(700);
    const idle = {
      commits: durations.length,
      project_field_reads: reads,
      resource_number_formats: numberFormat.mock.calls.length,
      task_polls: pollCount,
    };
    expect(idle.project_field_reads).toBe(0);
    expect(idle.resource_number_formats).toBe(0);
    expect(idle.task_polls).toBe(0);

    collect = false;
    durations = [];
    running = true;
    await tick(2100);
    await tick(500);
    expect(
      (screen.getByRole("button", { name: "刷新项目" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    reads = 0;
    numberFormat.mockClear();
    const beforePoll = pollCount;
    const beforeStatus = statusCount;
    collect = true;
    for (let index = 0; index < 20; index += 1) {
      await tick(700);
      expect(document.querySelector(".lm-task-state")?.textContent).toBe(
        `Fixture progress ${Math.floor(pollCount / 3)}`,
      );
      expect(
        (document.querySelector(".lm-taskbar progress") as HTMLProgressElement)
          .value,
      ).toBe(25);
    }
    collect = false;
    const active = {
      commits: durations.length,
      project_field_reads: reads,
      resource_number_formats: numberFormat.mock.calls.length,
      task_polls: pollCount - beforePoll,
      connection_polls: statusCount - beforeStatus,
      render_median_ms: percentile(durations, 0.5),
      render_p95_ms: percentile(durations, 0.95),
      render_total_ms: durations.reduce((sum, duration) => sum + duration, 0),
    };
    expect(active.commits).toBe(20);
    expect(active.project_field_reads).toBe(0);
    expect(active.resource_number_formats).toBe(0);
    expect(active.task_polls).toBe(20);
    expect(active.connection_polls).toBe(7);
    expect(counts.projects).toBe(1);
    expect(counts.inspect).toBe(1);
    expect(counts.bootstrap).toBe(1);
    if (process.env.LM_WORKSPACE_RENDER_BENCHMARK === "1")
      console.log(
        JSON.stringify({
          label: "workspace_render",
          projects: count,
          idle,
          running: active,
        }),
      );
  },
);

it("updates terminal security results, unlocks actions, and invalidates a disconnected target", async () => {
  vi.useFakeTimers();
  let completed = false;
  let connected = true;
  const counts: Record<string, number> = {};
  const profile = actionsFor().profile!;
  const job = (): Job => ({
    job_id: "fixture-security-plan",
    profile_id: profile.id,
    operation: "security.plan",
    state: completed ? "failed" : "running",
    progress: { message: "Fixture security progress", progress: 50 },
    ...(completed
      ? {
          result: {
            complete: false,
            message: "Fixture final validation",
            stages: [{ step: "Fixture verified step" }],
          },
          error: { message: "Fixture final validation" },
        }
      : {}),
  });
  const dispatch = (method: string) => {
    counts[method] = (counts[method] || 0) + 1;
    const profiles = [{ ...profile, connected }];
    if (method === "bootstrap")
      return {
        version: "fixture",
        profiles,
        selected_profile_id: profile.id,
        busy: !completed,
        job: job(),
        services: [],
        clients: [],
      };
    if (method === "connection.state")
      return { profiles, busy: !completed, job: job() };
    if (method === "tasks.poll") {
      completed = true;
      return job();
    }
    if (method === "projects" || method === "projects.cached")
      return {
        projects: [
          { id: "fixture-project", name: "Fixture project", kind: "systemd" },
        ],
      };
    if (method === "inspect") return {};
    throw new Error("Unexpected fixture method");
  };
  const app = {
    api: {
      post: vi.fn(async (_path: string, { method }: { method: string }) => ({
        data: { ok: true, result: dispatch(method) },
      })),
    },
    confirm: vi.fn().mockResolvedValue(true),
    hasPermission: vi.fn().mockResolvedValue(true),
    tabs: { openTab: vi.fn() },
  } as unknown as TermixApp;
  render(<Workspace app={app} tabTypes={[]} />);
  await tick();
  expect(screen.queryByRole("region", { name: "安全方案结果" })).toBeNull();
  expect(
    (screen.getByRole("button", { name: "刷新快照" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  await tick(500);
  expect(
    screen.getByRole("heading", { name: "安全方案未全部完成" }),
  ).toBeTruthy();
  expect(screen.getByText("Fixture verified step")).toBeTruthy();
  expect(document.querySelectorAll(".lm-project-row")).toHaveLength(1);
  expect(
    (screen.getByRole("button", { name: "刷新快照" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
  await tick();
  expect(counts.inspect).toBe(1);
  connected = false;
  await tick(2000);
  expect(counts["projects.cached"]).toBe(1);
  expect(
    (screen.getByRole("button", { name: "刷新快照" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (screen.getByRole("button", { name: "实时监控" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(counts.inspect).toBe(1);
});

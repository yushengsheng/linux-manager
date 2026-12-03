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
import { afterEach, expect, it, vi } from "vitest";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import { Workspace } from "../../src/frontend/Workspace";
import { ProjectsPage } from "../../src/frontend/projects";
import { useProjectCatalog } from "../../src/frontend/use-project-catalog";
import type { Values, WorkspaceActions } from "../../src/frontend/types";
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

function submitDirectory() {
  fireEvent.click(screen.getByRole("button", { name: "登记目录" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.change(within(dialog).getByLabelText(/完整目录路径/), {
    target: { value: "/fixture/project" },
  });
  fireEvent.submit(dialog.querySelector("form")!);
  return dialog;
}

function registrationFixture(initialDirectory = false) {
  const profile = actionsFor().profile!;
  const counts: Record<string, number> = {};
  let registered = initialDirectory;
  let finish!: (result: Values | undefined) => void;
  const dispatch = async (method: string) => {
    counts[method] = (counts[method] || 0) + 1;
    if (method === "bootstrap")
      return {
        version: "fixture",
        profiles: [profile],
        selected_profile_id: profile.id,
        busy: false,
        services: [],
        clients: [{ id: "codex", label: "GPT / Codex" }],
      };
    if (method === "connection.state")
      return { profiles: [profile], busy: false, job: null };
    if (method === "projects") {
      const result = {
        projects: registered
          ? [
              {
                id: "fixture-directory",
                name: "Fixture directory",
                kind: "directory",
              },
            ]
          : [],
      };
      if (counts.projects === 1) return result;
      return new Promise((resolve) => setTimeout(() => resolve(result), 300));
    }
    if (method === "projects.register" || method === "projects.forget")
      return new Promise((resolve) => {
        finish = (result) => {
          if (result !== undefined) registered = method === "projects.register";
          resolve(result);
        };
      });
    if (method === "project.details")
      return { rows: [["备注", "Fixture directory"]] };
    if (method === "clients.models")
      return { models: ["gpt-fixture"], key_count: 1 };
    throw new Error("Unexpected fixture method");
  };
  const app = {
    api: {
      post: vi.fn(async (_path: string, { method }: { method: string }) => ({
        data: { ok: true, result: await dispatch(method) },
      })),
    },
    hasPermission: vi.fn().mockResolvedValue(true),
    confirm: vi.fn().mockResolvedValue(true),
    tabs: { openTab: vi.fn() },
  } as unknown as TermixApp;
  const view = render(<Workspace app={app} tabTypes={[]} />);
  return {
    counts,
    confirm: app.confirm,
    async finish(result: Values | undefined = { registered: true }) {
      await act(async () => finish(result));
      await tick();
    },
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
  };
}

it("finishes registration without a hidden scan and refreshes the public catalog on return", async () => {
  vi.useFakeTimers();
  const fixture = registrationFixture();
  await tick();
  const dialog = submitDirectory();
  await tick();
  fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
  fixture.nav("本机客户端");
  await tick();
  expect(fixture.counts["clients.models"] || 0).toBe(0);
  await fixture.finish();
  expect(fixture.counts["projects.register"]).toBe(1);
  expect(fixture.counts.projects).toBe(1);
  expect(fixture.counts["clients.models"]).toBe(1);
  await tick(300);
  expect(fixture.counts.projects).toBe(1);
  fixture.nav("项目");
  await tick();
  expect(fixture.counts.projects).toBe(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  await tick(300);
  expect(document.querySelectorAll(".lm-project-row")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "登记目录" }));
  expect(
    (screen.getByLabelText(/完整目录路径/) as HTMLInputElement).value,
  ).toBe("");
  expect(fixture.counts["projects.register"]).toBe(1);
});

it("keeps a hidden workspace's completed registration dirty until it becomes visible", async () => {
  vi.useFakeTimers();
  const fixture = registrationFixture();
  await tick();
  submitDirectory();
  await tick();
  fixture.setVisible(false);
  await fixture.finish();
  await tick(300);
  expect(fixture.counts.projects).toBe(1);
  fixture.setVisible(true);
  await tick();
  expect(fixture.counts.projects).toBe(2);
  await tick(300);
  expect(document.querySelectorAll(".lm-project-row")).toHaveLength(1);
});

it("still refreshes a successful registration while its project page remains visible", async () => {
  vi.useFakeTimers();
  const fixture = registrationFixture();
  await tick();
  submitDirectory();
  await tick();
  await fixture.finish();
  expect(fixture.counts.projects).toBe(2);
  expect(screen.queryByRole("dialog")).toBeNull();
  await tick(300);
  expect(document.querySelectorAll(".lm-project-row")).toHaveLength(1);
});

function CatalogPage({ actions }: { actions: WorkspaceActions }) {
  const catalogState = useProjectCatalog(actions, 0, true);
  return (
    <ProjectsPage
      actions={actions}
      catalogState={catalogState}
      onDeploy={vi.fn()}
    />
  );
}

it.each([false, true])(
  "isolates a late registration from another target (return to original: %s)",
  async (returnBeforeCompletion) => {
    let finish!: (value: Values) => void;
    let registered = false;
    const run = vi.fn(async (method: string, params?: Values) => {
      if (method === "projects")
        return {
          projects: [
            {
              id: String(params?.profile_id),
              name: `${params?.profile_id}${registered && params?.profile_id === "fixture-profile" ? " registered" : ""}`,
              kind: "directory",
            },
          ],
        };
      if (method === "projects.register")
        return new Promise((resolve) => {
          finish = (value) => {
            registered = true;
            resolve(value);
          };
        });
      throw new Error("Unexpected fixture method");
    });
    const actions = actionsFor({
      run: run as unknown as WorkspaceActions["run"],
      services: [],
      privacy: false,
    });
    const view = render(<CatalogPage actions={actions} />);
    await act(async () => {});
    submitDirectory();
    await act(async () => {});
    const other = {
      ...actions,
      profile: { ...actions.profile!, id: "fixture-other" },
    };
    view.rerender(<CatalogPage actions={other} />);
    await act(async () => {});
    // Explicit reads stay available; completing A must not invalidate this B snapshot.
    fireEvent.click(screen.getByRole("button", { name: "刷新项目" }));
    await act(async () => {});
    if (returnBeforeCompletion) {
      view.rerender(<CatalogPage actions={actions} />);
      await act(async () => {});
    }
    const before = run.mock.calls.filter(
      ([method]) => method === "projects",
    ).length;
    await act(async () => finish({ registered: true }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const reads = run.mock.calls.filter(([method]) => method === "projects");
    expect(reads).toHaveLength(before + (returnBeforeCompletion ? 1 : 0));
    expect(
      reads.filter(([, params]) => params?.profile_id === "fixture-other"),
    ).toHaveLength(1);
    if (!returnBeforeCompletion) {
      expect(
        screen.getByRole("button", { name: /fixture-other.*待核对/ }),
      ).toBeTruthy();
      view.rerender(<CatalogPage actions={actions} />);
      await act(async () => {});
    }
    expect(
      screen.getByRole("button", {
        name: /fixture-profile registered.*待核对/,
      }),
    ).toBeTruthy();
  },
);

it("defers the same follow-up scan after forgetting a directory and preserves its confirmation", async () => {
  vi.useFakeTimers();
  const fixture = registrationFixture(true);
  await tick();
  fireEvent.click(document.querySelector(".lm-project-row")!);
  await tick();
  fireEvent.click(screen.getByRole("button", { name: "移除目录登记" }));
  await tick();
  expect(fixture.confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      description: "仅移除这台电脑的项目目录登记，不删除服务器文件。",
      destructive: false,
    }),
  );
  expect(fixture.counts["projects.forget"]).toBe(1);
  fixture.nav("本机客户端");
  await tick();
  await fixture.finish({ forgotten: true });
  expect(fixture.counts.projects).toBe(1);
  expect(fixture.counts["clients.models"]).toBe(1);
  fixture.nav("项目");
  await tick();
  expect(fixture.counts.projects).toBe(2);
  await tick(300);
  expect(document.querySelectorAll(".lm-project-row")).toHaveLength(0);
  expect(screen.queryByText("Fixture directory")).toBeNull();
});

it.each([
  [true, false],
  [false, true],
  [false, false],
])(
  "waits for all mutations after busy clears before completion (successes: %s, %s)",
  async (firstSucceeds, secondSucceeds) => {
    const completions: Array<(value: Values | undefined) => void> = [];
    const run = vi.fn((method: string) => {
      if (method === "projects") return Promise.resolve({ projects: [] });
      return new Promise<Values | undefined>((resolve) =>
        completions.push(resolve),
      );
    });
    const actions = actionsFor({
      run: run as unknown as WorkspaceActions["run"],
      services: [],
    });
    const { result, rerender } = renderHook(
      ({ id, busy }) =>
        useProjectCatalog(
          { ...actions, busy, profile: { ...actions.profile!, id } },
          0,
          true,
        ),
      { initialProps: { id: "fixture-profile", busy: false } },
    );
    await act(async () => {});
    let first!: Promise<unknown>;
    let second!: Promise<unknown>;
    act(() => {
      first = result.current.registerDirectory({
        path: "/fixture/first",
        profile_id: "fixture-other",
      });
      second = result.current.registerDirectory({ path: "/fixture/second" });
    });
    expect(run).toHaveBeenCalledWith("projects.register", {
      path: "/fixture/first",
      profile_id: "fixture-profile",
    });
    rerender({ id: "fixture-other", busy: true });
    rerender({ id: "fixture-profile", busy: true });
    // Force the global pending/busy release to commit before either continuation.
    rerender({ id: "fixture-profile", busy: false });
    await act(async () => {});
    const reads = () =>
      run.mock.calls.filter(([method]) => method === "projects").length;
    expect(reads()).toBe(1);
    await act(async () => {
      completions[0](firstSucceeds ? { registered: true } : undefined);
      await first;
    });
    expect(reads()).toBe(1);
    await act(async () => {
      completions[1](secondSucceeds ? { registered: true } : undefined);
      await second;
    });
    expect(reads()).toBe(2);
    await act(async () => result.current.load());
    expect(reads()).toBe(3);
  },
);

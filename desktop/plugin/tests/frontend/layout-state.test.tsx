// @vitest-environment jsdom
import type { ReactNode } from "react";
import { StrictMode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";

const fixture = vi.hoisted(() => ({
  activeId: "workspace",
  stageRenders: 0,
}));
vi.mock("@termix-ssh/plugin-sdk/frontend", () => ({
  useShell: () => ({
    tabs: {
      ready: true,
      activeId: fixture.activeId,
      topLevel: [
        { id: "workspace", type: "dashboard", label: "工作台" },
        { id: "tool", type: "ssh-terminal", label: "终端" },
      ],
      list: [
        { id: "workspace", type: "dashboard", label: "工作台" },
        { id: "tool", type: "ssh-terminal", label: "终端" },
      ],
    },
  }),
}));
vi.mock("@termix-ssh/plugin-sdk/ui", () => ({
  ShellConfirmCapture: () => null,
  SurfaceScope: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  TabStage: () => {
    fixture.stageRenders += 1;
    return <div>fixture tabs</div>;
  },
}));
import { DesktopLayout } from "../../src/frontend/layout";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fixture.activeId = "workspace";
  fixture.stageRenders = 0;
});

function appFixture() {
  let busy = false;
  let message = "";
  let disconnected = false;
  const post = vi.fn(async (_path: string, body: { method: string }) => {
    if (disconnected) throw new Error("fixture unavailable");
    if (body.method === "app.info")
      return {
        data: {
          ok: true,
          result: { name: "fixture application", version: "9.8.7-fixture" },
        },
      };
    return {
      data: { ok: true, result: { busy, job: { progress: { message } } } },
    };
  });
  return {
    app: {
      api: { post },
      tabs: { openSingletonTab: vi.fn() },
    } as unknown as TermixApp,
    post,
    progress: (active: boolean, text: string) => {
      busy = active;
      message = text;
    },
    fail: (value: boolean) => {
      disconnected = value;
    },
  };
}

describe("tool maintenance status projection", () => {
  it("polls only tool views, reads summaries immediately and avoids unchanged redraws", async () => {
    vi.useFakeTimers();
    const source = appFixture();
    const view = render(<DesktopLayout app={source.app} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(source.post).toHaveBeenCalledTimes(1);
    expect(source.post.mock.calls[0][1]).toEqual({
      method: "app.info",
      params: {},
    });
    expect(screen.getByText("Linux 服务器管理 v9.8.7-fixture")).toBeTruthy();
    expect(fixture.stageRenders).toBe(2);

    fixture.activeId = "tool";
    view.rerender(<DesktopLayout app={source.app} />);
    await act(async () => {});
    expect(source.post).toHaveBeenCalledTimes(2);
    const warmRenders = fixture.stageRenders;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(source.post).toHaveBeenCalledTimes(94);
    expect(fixture.stageRenders).toBe(warmRenders);
    for (const [path, body] of source.post.mock.calls) {
      expect(path).toBe("/rpc");
      if (body.method === "app.info") continue;
      expect(body).toEqual({
        method: "tasks.state",
        params: { summary: true },
      });
    }

    fixture.activeId = "workspace";
    view.rerender(<DesktopLayout app={source.app} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(source.post).toHaveBeenCalledTimes(94);
  });

  it("keeps the busy overlay through read failures and recovers on completion", async () => {
    vi.useFakeTimers();
    fixture.activeId = "tool";
    const source = appFixture();
    render(<DesktopLayout app={source.app} />);
    await act(async () => {});
    expect(screen.queryByRole("status")).toBeNull();

    source.progress(true, "fixture maintenance progress");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(650);
    });
    expect(screen.getByRole("status").textContent).toContain(
      "fixture maintenance progress",
    );
    source.fail(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1300);
    });
    expect(screen.getByRole("status").textContent).toContain(
      "fixture maintenance progress",
    );
    source.progress(false, "fixture completed");
    source.fail(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(650);
    });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("ignores a late tool response after switching back to the workspace", async () => {
    vi.useFakeTimers();
    fixture.activeId = "tool";
    let finish!: (value: unknown) => void;
    const post = vi.fn((_path: string, body: { method: string }) =>
      body.method === "app.info"
        ? Promise.resolve({
            data: { ok: true, result: { name: "fixture", version: "" } },
          })
        : new Promise((resolve) => {
            finish = resolve;
          }),
    );
    const app = { api: { post } } as unknown as TermixApp;
    const view = render(<DesktopLayout app={app} />);
    fixture.activeId = "workspace";
    view.rerender(<DesktopLayout app={app} />);
    const renders = fixture.stageRenders;
    await act(async () => {
      finish({
        data: {
          ok: true,
          result: { busy: true, job: { progress: { message: "late" } } },
        },
      });
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(post).toHaveBeenCalledTimes(2);
    expect(fixture.stageRenders).toBe(renders);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("reads source metadata once across strict replay and tool switches without polling it", async () => {
    vi.useFakeTimers();
    const source = appFixture();
    const view = render(
      <StrictMode>
        <DesktopLayout app={source.app} />
      </StrictMode>,
    );
    await act(async () => {});
    for (const id of ["tool", "workspace", "tool", "workspace"]) {
      fixture.activeId = id;
      view.rerender(
        <StrictMode>
          <DesktopLayout app={source.app} />
        </StrictMode>,
      );
      await act(async () => {});
    }
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(
      source.post.mock.calls.filter(([, body]) => body.method === "app.info"),
    ).toHaveLength(1);
    expect(
      source.post.mock.calls.some(([, body]) => body.method === "bootstrap"),
    ).toBe(false);
    expect(screen.getByText("Linux 服务器管理 v9.8.7-fixture")).toBeTruthy();
  });

  it("keeps the workspace usable without inventing a version if metadata is unavailable", async () => {
    vi.useFakeTimers();
    const source = appFixture();
    source.fail(true);
    render(<DesktopLayout app={source.app} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000);
    });
    expect(source.post).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Linux 服务器管理")).toBeTruthy();
    expect(screen.queryByText(/v9\.8\.7/)).toBeNull();
    expect(
      (screen.getByRole("button", { name: "工作台" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false);
  });
});

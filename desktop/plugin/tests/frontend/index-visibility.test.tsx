// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ComponentType } from "react";
import type { TabProps, TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import { activate } from "../../src/frontend/index";
import { actionsFor } from "./fixtures";

vi.mock("@termix-ssh/plugin-sdk/frontend", () => ({
  useShell: () => ({ registries: { useTabTypes: () => [] } }),
}));
afterEach(cleanup);

it.each(["dashboard", "local-linux-manager"])(
  "forwards the SDK visibility for the %s workspace tab",
  async (type) => {
    const components = new Map<string, ComponentType<TabProps>>();
    const profile = { ...actionsFor().profile!, connected: false };
    const post = vi.fn(
      async (_path: string, { method }: { method: string }) => ({
        data: {
          ok: true,
          result:
            method === "bootstrap"
              ? {
                  version: "fixture",
                  profiles: [profile],
                  selected_profile_id: profile.id,
                  busy: false,
                  services: [],
                  clients: [],
                }
              : method === "connection.state"
                ? { profiles: [profile], busy: false, job: null }
                : { projects: [] },
        },
      }),
    );
    const app = {
      api: { post },
      registerTab: (name: string, component: ComponentType<TabProps>) =>
        components.set(name, component),
      registerRailItem: vi.fn(),
      registerLayout: vi.fn(),
      confirm: vi.fn().mockResolvedValue(true),
    } as unknown as TermixApp;
    activate(app);
    const Tab = components.get(type)!;
    const props = { isVisible: false } as TabProps;
    const { rerender } = render(<Tab {...props} />);
    await screen.findByRole("heading", { name: profile.label, level: 1 });
    expect(
      post.mock.calls.filter(([, body]) => body.method === "projects.cached"),
    ).toHaveLength(0);
    rerender(<Tab {...props} isVisible />);
    await waitFor(() =>
      expect(
        post.mock.calls.filter(([, body]) => body.method === "projects.cached"),
      ).toHaveLength(1),
    );
    rerender(<Tab {...props} />);
    rerender(<Tab {...props} isVisible />);
    expect(
      post.mock.calls.filter(([, body]) => body.method === "projects.cached"),
    ).toHaveLength(1);
  },
);

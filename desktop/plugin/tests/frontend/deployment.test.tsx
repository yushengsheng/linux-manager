// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeploymentPage } from "../../src/frontend/deployments";
import { actionsFor } from "./fixtures";

afterEach(cleanup);
describe("deployment form continuity", () => {
  it("prefills existing settings and preserves the current version on preview", async () => {
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "deployment.defaults"
        ? {
            installed: true,
            has_configuration: true,
            values: {
              port: 31234,
              host: "fixture.invalid",
              version: "v1.2.3",
              version_policy: "keep",
            },
          }
        : {
            preview_id: "reviewed-preview",
            fingerprint: "reviewed-plan",
            version: "v1.2.3",
            action: "unchanged",
            installed: true,
            changes: [],
          },
    );
    const actions = actionsFor({ run });
    render(<DeploymentPage actions={actions} />);
    await waitFor(() =>
      expect(
        (screen.getByLabelText(/服务端口/) as HTMLInputElement).value,
      ).toBe("31234"),
    );
    expect((screen.getByLabelText("版本选择") as HTMLSelectElement).value).toBe(
      "keep",
    );
    fireEvent.click(screen.getByRole("button", { name: "预览改动" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("deployment.preview", {
        profile_id: "fixture-profile",
        params: {
          port: 31234,
          host: "fixture.invalid",
          service: "exchange",
          operation: "deploy",
          version_policy: "keep",
        },
      }),
    );
    await screen.findByText("确认本次改动");
    fireEvent.click(screen.getByRole("button", { name: "确认执行" }));
    await waitFor(() =>
      expect(actions.submit).toHaveBeenCalledWith(
        "deploy",
        {
          operation: "deploy",
          service: "exchange",
          version: "v1.2.3",
          preview_id: "reviewed-preview",
          deployment_fingerprint: "reviewed-plan",
        },
        expect.any(String),
        { confirmed: true },
      ),
    );
  });
  it("ignores defaults returned for a previously selected service", async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    const run = vi
      .fn()
      .mockImplementation((_: string, params: { service: string }) =>
        params.service === "exchange"
          ? first
          : Promise.resolve({
              installed: true,
              has_configuration: true,
              values: {
                port: 14443,
                version_policy: "keep",
                version: "system",
              },
            }),
      );
    render(<DeploymentPage actions={actionsFor({ run })} />);
    fireEvent.click(screen.getByRole("button", { name: "Nginx" }));
    await waitFor(() =>
      expect(
        (screen.getByLabelText(/服务端口/) as HTMLInputElement).value,
      ).toBe("14443"),
    );
    resolveFirst({
      installed: true,
      has_configuration: true,
      values: { port: 31234, version_policy: "keep" },
    });
    await waitFor(() =>
      expect(
        (screen.getByLabelText(/服务端口/) as HTMLInputElement).value,
      ).toBe("14443"),
    );
  });
  it("requires an explicit maintenance acknowledgement for a running trading project", async () => {
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "deployment.defaults"
        ? {
            installed: true,
            has_configuration: true,
            values: { port: 31234, version_policy: "keep" },
          }
        : {
            preview_id: "fixture-preview",
            fingerprint: "fixture",
            version: "v1",
            action: "reconfigure",
            installed: true,
            changes: [],
          },
    );
    render(<DeploymentPage actions={actionsFor({ run })} />);
    await waitFor(() =>
      expect(
        (screen.getByLabelText(/服务端口/) as HTMLInputElement).value,
      ).toBe("31234"),
    );
    fireEvent.click(screen.getByRole("button", { name: "预览改动" }));
    const confirm = await screen.findByRole("button", { name: "确认执行" });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(
      screen.getByLabelText("我已在交易网页停止所有交易，完成撤单和清理。"),
    );
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
  });
});

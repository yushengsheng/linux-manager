// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientsPage } from "../../src/frontend/clients";
import { actionsFor } from "./fixtures";

afterEach(cleanup);
describe("local client setup", () => {
  it("restores a local backup with no server profiles and makes no remote request", async () => {
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "clients.backups"
        ? {
            backups: [
              {
                id: "fixture-backup",
                created: "2026-12-01T10:00:00",
                action: "configure",
                model: "fixture-model",
              },
            ],
          }
        : { restored_id: "fixture-backup" },
    );
    const actions = actionsFor({ run, profile: null });
    render(<ClientsPage actions={actions} />);
    expect(
      (screen.getByRole("button", { name: "读取模型" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole("button", {
          name: "配置所选客户端",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "查看可恢复版本" }));
    fireEvent.click(await screen.findByRole("button", { name: "恢复此版本" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("clients.restore", {
        client: "codex",
        backup_id: "fixture-backup",
      }),
    );
    expect(
      run.mock.calls.every(([method]) =>
        ["clients.backups", "clients.restore"].includes(method),
      ),
    ).toBe(true);
    expect(actions.confirm).toHaveBeenCalled();
  });
  it("reads models for the selected client and key, previews paths before writing", async () => {
    const run = vi.fn().mockImplementation(async (method: string) =>
      method === "clients.models"
        ? {
            models: ["other-fixture", "gpt-fixture", "claude-fixture"],
            key_count: 2,
          }
        : method === "clients.paths"
          ? { paths: ["fixture-config"] }
          : { backup_id: "fixture-backup" },
    );
    const actions = actionsFor({ run });
    render(<ClientsPage actions={actions} />);
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("clients.models", {
        profile_id: "fixture-profile",
        client: "codex",
        key_index: 0,
      }),
    );
    await waitFor(() =>
      expect(
        (screen.getByLabelText("选择客户端模型") as HTMLSelectElement).value,
      ).toBe("gpt-fixture"),
    );
    fireEvent.change(screen.getByLabelText("客户端 Key"), {
      target: { value: "1" },
    });
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("clients.models", {
        profile_id: "fixture-profile",
        client: "codex",
        key_index: 1,
      }),
    );
    await waitFor(() =>
      expect(
        (
          screen.getByRole("button", {
            name: "配置所选客户端",
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "配置所选客户端" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("clients.configure", {
        profile_id: "fixture-profile",
        client: "codex",
        model: "gpt-fixture",
        key_index: 1,
      }),
    );
    expect(actions.confirm).toHaveBeenCalledWith(
      expect.stringContaining("fixture-config"),
      "配置本机客户端",
    );
    expect(
      run.mock.calls.findIndex(([method]) => method === "clients.paths"),
    ).toBeLessThan(
      run.mock.calls.findIndex(([method]) => method === "clients.configure"),
    );
  });
  it("clears the previous model when switching to Claude Code and only offers Claude", async () => {
    const run = vi.fn().mockImplementation(async () => ({
      models: ["gpt-fixture", "claude-fixture"],
      key_count: 1,
    }));
    render(<ClientsPage actions={actionsFor({ run })} />);
    await waitFor(() =>
      expect(
        (screen.getByLabelText("选择客户端模型") as HTMLSelectElement).value,
      ).toBe("gpt-fixture"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("clients.models", {
        profile_id: "fixture-profile",
        client: "claude",
        key_index: 0,
      }),
    );
    await waitFor(() =>
      expect(
        (screen.getByLabelText("选择客户端模型") as HTMLSelectElement).value,
      ).toBe("claude-fixture"),
    );
    expect(screen.queryByRole("option", { name: "gpt-fixture" })).toBeNull();
  });
});

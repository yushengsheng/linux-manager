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
import { ConnectionControls } from "../../src/frontend/connection-controls";
import { actionsFor } from "./fixtures";

afterEach(cleanup);

describe("explicit SSH identity confirmation", () => {
  it("replaces old trust only after an explicit reconfirmation and checkbox", async () => {
    const run = vi
      .fn()
      .mockImplementation(async (method: string) =>
        method === "connection.fingerprint"
          ? { fingerprint: "SHA256:new-fixture-key", trusted: true }
          : method === "connection.connect"
            ? { accounts: [] }
            : { trusted: true },
      );
    const actions = actionsFor({ run });
    const onReport = vi.fn();
    render(
      <ConnectionControls
        actions={actions}
        onReport={onReport}
        onChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重新确认服务器身份" }));
    await screen.findByText("SHA256:new-fixture-key");
    const save = screen.getByRole("button", { name: "保存新身份并连接" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(
      run.mock.calls.some(([method]) => method === "connection.trust"),
    ).toBe(false);
    fireEvent.click(screen.getByLabelText("我已核对这是目标服务器的密钥。"));
    fireEvent.click(save);
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("connection.trust", {
        profile_id: "fixture-profile",
        fingerprint: "SHA256:new-fixture-key",
        replace: true,
      }),
    );
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("connection.connect", {
        profile_id: "fixture-profile",
      }),
    );
    expect(onReport).toHaveBeenCalledWith("fixture-profile", null);
    expect(actions.refresh).toHaveBeenCalled();
  });

  it("does not replace trust on a normal first connection", async () => {
    const run = vi
      .fn()
      .mockImplementation(async (method: string) =>
        method === "connection.fingerprint"
          ? { fingerprint: "SHA256:first-fixture", trusted: false }
          : {},
      );
    const actions = actionsFor({ run });
    actions.profile = { ...actions.profile!, connected: false };
    render(
      <ConnectionControls
        actions={actions}
        onReport={vi.fn()}
        onChanged={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "连接并检查" }));
    await screen.findByText("SHA256:first-fixture");
    fireEvent.click(screen.getByLabelText("我已核对这是目标服务器的密钥。"));
    fireEvent.click(screen.getByRole("button", { name: "信任并连接" }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("connection.trust", {
        profile_id: "fixture-profile",
        fingerprint: "SHA256:first-fixture",
        replace: false,
      }),
    );
  });

  it("ignores a fingerprint returned after its target changes", async () => {
    let resolve!: (value: unknown) => void;
    const response = new Promise((ready) => {
      resolve = ready;
    });
    const run = vi.fn().mockReturnValue(response);
    const actions = actionsFor({ run });
    const props = { onReport: vi.fn(), onChanged: vi.fn() };
    const { rerender } = render(
      <ConnectionControls actions={actions} {...props} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "重新确认服务器身份" }));
    rerender(
      <ConnectionControls
        actions={{
          ...actions,
          profile: { ...actions.profile!, id: "other-profile" },
        }}
        {...props}
      />,
    );
    await act(async () => {
      resolve({ fingerprint: "SHA256:old-target", trusted: true });
      await response;
    });
    expect(screen.queryByText("SHA256:old-target")).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });
});

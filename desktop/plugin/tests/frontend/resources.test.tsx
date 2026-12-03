// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourcesSummary } from "../../src/frontend/resources";
import type { Values } from "../../src/frontend/types";

afterEach(cleanup);
const GiB = 1024 ** 3;
function show(report: Values | null, options = {}) {
  const onRefresh = vi.fn();
  const onLive = vi.fn();
  const view = render(
    <ResourcesSummary
      report={report}
      connected={true}
      busy={false}
      onRefresh={onRefresh}
      onLive={onLive}
      {...options}
    />,
  );
  return { ...view, onRefresh, onLive };
}

describe("server resource snapshot", () => {
  it("uses byte values directly and shows usage, available capacity and the correct denominator", () => {
    show({
      memory: { MemTotal: 8 * GiB, MemAvailable: 6 * GiB },
      disk_total: 100 * GiB,
      disk_free: 25 * GiB,
      load: [2.5, 1.25, 0.5],
      accounts: [{ username: "private-fixture-account" }],
    });
    const memory = within(screen.getByRole("article", { name: "内存" }));
    expect(memory.getByText("25%")).toBeTruthy();
    expect(memory.getByText("2 GiB")).toBeTruthy();
    expect(memory.getByText("6 GiB")).toBeTruthy();
    expect(memory.getByText("8 GiB")).toBeTruthy();
    expect(memory.getByRole("progressbar").getAttribute("aria-valuenow")).toBe(
      "25",
    );
    const disk = within(screen.getByRole("article", { name: "系统盘 /" }));
    expect(disk.getByText("75%")).toBeTruthy();
    expect(disk.getByText("75 GiB")).toBeTruthy();
    expect(disk.getByText("25 GiB")).toBeTruthy();
    expect(disk.getByText("100 GiB")).toBeTruthy();
    expect(disk.getByText("占用包含系统保留空间。")).toBeTruthy();
    const load = within(screen.getByRole("article", { name: "系统负载" }));
    expect(load.getByText("2.50")).toBeTruthy();
    expect(load.queryByText(/%/)).toBeNull();
    expect(load.getByText(/并非 CPU 使用率/)).toBeTruthy();
    expect(screen.queryByText(/private-fixture-account/)).toBeNull();
    expect(screen.getByText(/非实时数据/)).toBeTruthy();
  });

  it("distinguishes a genuinely full resource from missing and zero-capacity data", () => {
    const { rerender } = show({
      memory: { MemTotal: GiB, MemAvailable: 0 },
      disk_total: GiB,
      disk_free: 0,
    });
    expect(screen.getAllByText("100%")).toHaveLength(2);
    expect(screen.getAllByText("0 B")).toHaveLength(2);
    rerender(
      <ResourcesSummary
        report={{
          memory: { MemTotal: 0, MemAvailable: 0 },
          disk_total: 0,
          disk_free: 0,
          load: [null, "secret-fixture", Number.NaN],
        }}
        connected={true}
        busy={false}
        onRefresh={vi.fn()}
        onLive={vi.fn()}
      />,
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("0 B")).toBeNull();
    expect(screen.queryByText(/NaN|Infinity|secret-fixture/)).toBeNull();
    expect(screen.getAllByText("未读取").length).toBeGreaterThan(0);
  });

  it("estimates available memory only from a complete valid fallback and labels it", () => {
    const { rerender } = show({
      memory: {
        MemTotal: 8 * GiB,
        MemFree: GiB,
        Buffers: GiB,
        Cached: 2 * GiB,
        SReclaimable: GiB,
        Shmem: GiB,
      },
    });
    expect(
      within(screen.getByRole("article", { name: "内存" })).getByText("50%"),
    ).toBeTruthy();
    expect(screen.getByText("可用（估算）")).toBeTruthy();
    expect(screen.getByText(/按内核缓存字段估算/)).toBeTruthy();
    rerender(
      <ResourcesSummary
        report={{ memory: { MemTotal: 8 * GiB, MemFree: GiB, Cached: GiB } }}
        connected={true}
        busy={false}
        onRefresh={vi.fn()}
        onLive={vi.fn()}
      />,
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("可用（估算）")).toBeNull();
    expect(screen.getByText("8 GiB")).toBeTruthy();
    rerender(
      <ResourcesSummary
        report={{
          memory: {
            MemTotal: 8 * GiB,
            MemAvailable: -1,
            MemFree: GiB,
            Buffers: GiB,
            Cached: 2 * GiB,
            SReclaimable: GiB,
            Shmem: GiB,
          },
        }}
        connected={true}
        busy={false}
        onRefresh={vi.fn()}
        onLive={vi.fn()}
      />,
    );
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText("可用（估算）")).toBeNull();
  });

  it("rejects impossible or non-finite capacity values rather than inventing a percentage", () => {
    show({
      memory: { MemTotal: GiB, MemAvailable: 2 * GiB },
      disk_total: Infinity,
      disk_free: -1,
    });
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(screen.queryByText(/NaN|Infinity|100%|0%/)).toBeNull();
  });

  it("keeps refresh and live actions explicit and disables both when disconnected or busy", () => {
    const { onRefresh, onLive, rerender } = show(null);
    fireEvent.click(screen.getByRole("button", { name: "刷新快照" }));
    fireEvent.click(screen.getByRole("button", { name: "实时监控" }));
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(onLive).toHaveBeenCalledOnce();
    rerender(
      <ResourcesSummary
        report={null}
        connected={false}
        busy={false}
        onRefresh={onRefresh}
        onLive={onLive}
      />,
    );
    expect(screen.getByText(/连接服务器后/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "刷新快照" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "实时监控" }));
    expect(onLive).toHaveBeenCalledOnce();
    rerender(
      <ResourcesSummary
        report={null}
        connected={true}
        busy={true}
        onRefresh={onRefresh}
        onLive={onLive}
      />,
    );
    expect(
      (screen.getByRole("button", { name: "刷新快照" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "实时监控" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });
});

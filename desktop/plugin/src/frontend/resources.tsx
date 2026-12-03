import { useId, type ReactNode } from "react";
import {
  Activity,
  Gauge,
  HardDrive,
  MemoryStick,
  RefreshCw,
} from "lucide-react";
import { Button } from "./primitives";
import type { Values } from "./types";
import "./resources.css";

interface Capacity {
  total: number | null;
  available: number | null;
  used: number | null;
  percent: number | null;
  estimated: boolean;
}

function reading(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function bytes(value: unknown): number | null {
  const number = reading(value);
  return number !== null && Number.isSafeInteger(number) ? number : null;
}

function capacity(
  totalValue: unknown,
  availableValue: unknown,
  estimated = false,
): Capacity {
  const total = bytes(totalValue);
  const available = bytes(availableValue);
  const validTotal = total !== null && total > 0 ? total : null;
  const validAvailable =
    validTotal !== null && available !== null && available <= validTotal
      ? available
      : null;
  const used =
    validTotal !== null && validAvailable !== null
      ? validTotal - validAvailable
      : null;
  return {
    total: validTotal,
    available: validAvailable,
    used,
    percent:
      used !== null && validTotal !== null ? (used / validTotal) * 100 : null,
    estimated: estimated && validAvailable !== null,
  };
}

function memoryCapacity(report: Values | null): Capacity {
  const memory = report?.memory;
  const values: Values =
    memory && typeof memory === "object" && !Array.isArray(memory)
      ? (memory as Values)
      : {};
  if (values.MemAvailable !== undefined && values.MemAvailable !== null)
    return capacity(values.MemTotal, values.MemAvailable);
  const parts = ["MemFree", "Buffers", "Cached", "SReclaimable", "Shmem"].map(
    (key) => bytes(values[key]),
  );
  if (parts.every((value): value is number => value !== null)) {
    const [free, buffers, cached, reclaimable, shared] = parts;
    return capacity(
      values.MemTotal,
      free + buffers + cached + reclaimable - shared,
      true,
    );
  }
  return capacity(values.MemTotal, null);
}

function formatBytes(value: number | null): string {
  if (value === null) return "未读取";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  const unit =
    value > 0
      ? Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)))
      : 0;
  return `${(value / 1024 ** unit).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} ${units[unit]}`;
}

function CapacityCard({
  title,
  icon,
  value,
  note,
}: {
  title: string;
  icon: ReactNode;
  value: Capacity;
  note?: string;
}) {
  const percent =
    value.percent === null
      ? null
      : `${value.percent.toLocaleString("zh-CN", { maximumFractionDigits: 1 })}%`;
  return (
    <article className="lm-resource-card" aria-label={title}>
      <h3>
        {icon}
        {title}
      </h3>
      <div className="lm-resource-reading">
        <strong>{percent ?? "未读取"}</strong>
        {percent && <span>已用</span>}
      </div>
      {value.percent !== null ? (
        <div
          className="lm-resource-track"
          role="progressbar"
          aria-label={`${title}占用`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={value.percent}
        >
          <span style={{ width: `${value.percent}%` }} />
        </div>
      ) : (
        <div className="lm-resource-track" aria-hidden="true" />
      )}
      <dl className="lm-resource-amounts">
        <div>
          <dt>已用</dt>
          <dd>{formatBytes(value.used)}</dd>
        </div>
        <div>
          <dt>{value.estimated ? "可用（估算）" : "可用"}</dt>
          <dd>{formatBytes(value.available)}</dd>
        </div>
        <div>
          <dt>总量</dt>
          <dd>{formatBytes(value.total)}</dd>
        </div>
      </dl>
      {note && <p className="lm-resource-note">{note}</p>}
    </article>
  );
}

export function ResourcesSummary({
  report,
  connected,
  busy,
  onRefresh,
  onLive,
}: {
  report: Values | null;
  connected: boolean;
  busy: boolean;
  onRefresh: () => void;
  onLive: () => void;
}) {
  const titleId = useId();
  const memory = memoryCapacity(report);
  const disk = capacity(report?.disk_total, report?.disk_free);
  const load = Array.isArray(report?.load) ? report.load : [];
  const disabled = !connected || busy;
  return (
    <section className="lm-resources" aria-labelledby={titleId}>
      <header className="lm-resource-header">
        <div>
          <h2 id={titleId}>服务器资源</h2>
          <p>
            {!connected
              ? report
                ? "未连接，以下为上次快照；连接后可刷新。"
                : "连接服务器后可读取资源信息。"
              : report
                ? "连接或刷新时采集的快照，非实时数据。"
                : "尚未读取快照，请刷新资源信息。"}
          </p>
        </div>
        <div className="lm-resource-actions">
          <Button disabled={disabled} onClick={onRefresh}>
            <RefreshCw size={14} />
            刷新快照
          </Button>
          <Button disabled={disabled} onClick={onLive}>
            <Activity size={14} />
            实时监控
          </Button>
        </div>
      </header>
      <div className="lm-resource-grid">
        <CapacityCard
          title="内存"
          icon={<MemoryStick size={16} />}
          value={memory}
          note={
            memory.estimated
              ? "可用内存按内核缓存字段估算。"
              : memory.available !== null
                ? "可用内存包含可回收缓存。"
                : "快照未提供完整内存数据。"
          }
        />
        <CapacityCard
          title="系统盘 /"
          icon={<HardDrive size={16} />}
          value={disk}
          note="占用包含系统保留空间。"
        />
        <article
          className="lm-resource-card lm-resource-load"
          aria-label="系统负载"
        >
          <h3>
            <Gauge size={16} />
            系统负载
          </h3>
          <dl className="lm-resource-load-values">
            {[1, 5, 15].map((minutes, index) => {
              const value = reading(load[index]);
              return (
                <div key={minutes}>
                  <dt>{minutes} 分钟</dt>
                  <dd>{value !== null ? value.toFixed(2) : "未读取"}</dd>
                </div>
              );
            })}
          </dl>
          <p className="lm-resource-note">
            平均系统负载，并非 CPU 使用率；CPU 占用请查看实时监控。
          </p>
        </article>
      </div>
    </section>
  );
}

import { LoaderCircle } from "lucide-react";
import { Button, Notice } from "./primitives";
import type { Job, Values } from "./types";

export function SecurityPlanResult({ job }: { job: Job | null }) {
  if (
    job?.operation !== "security.plan" ||
    job.state === "running" ||
    !job.result ||
    typeof job.result !== "object" ||
    !("complete" in job.result)
  )
    return null;
  const result = job.result as Values;
  const complete = result.complete === true;
  const stages = Array.isArray(result.stages)
    ? result.stages.filter(
        (stage): stage is Values =>
          stage !== null &&
          typeof stage === "object" &&
          typeof stage.step === "string",
      )
    : [];
  return (
    <section className="lm-card" aria-label="安全方案结果">
      <h3>{complete ? "安全方案已完成" : "安全方案未全部完成"}</h3>
      <Notice tone={complete ? "normal" : "warning"}>
        {String(
          result.message ||
            (complete
              ? "每次连接切换均已验证。"
              : "已保留最后验证成功的连接档案，请重新连接核对。"),
        )}
      </Notice>
      <h4>已完成步骤</h4>
      {stages.length ? (
        <ul>
          {stages.map((stage, index) => (
            <li key={index}>{String(stage.step)}</li>
          ))}
        </ul>
      ) : (
        <p className="lm-muted">暂无远程步骤完成。</p>
      )}
      {!complete && (
        <p className="lm-muted">已完成的步骤会保留，请勿重复运行整个方案。</p>
      )}
    </section>
  );
}

export function TaskBar({
  job,
  pending,
  onStop,
  onOpenHistory,
  onCancelOauth,
}: {
  job: Job | null;
  pending: boolean;
  onStop: () => Promise<void>;
  onOpenHistory: () => void;
  onCancelOauth: () => Promise<void>;
}) {
  const running = job?.state === "running";
  return (
    <footer
      className={`lm-taskbar ${running ? "is-running" : ""}`}
      aria-live="polite"
    >
      <span className="lm-task-state">
        {running || pending ? (
          <LoaderCircle size={15} className="lm-spin" />
        ) : (
          <span className="lm-dot is-online" />
        )}
        {running
          ? job.progress?.message || "任务正在执行…"
          : pending
            ? "正在读取…"
            : job
              ? job.state === "succeeded"
                ? "上次任务已完成"
                : "请查看上次任务结果"
              : "就绪 · 登录信息仅保存在本机"}
      </span>
      {running && (
        <progress
          value={Math.max(0, Math.min(100, job.progress?.progress || 0))}
          max="100"
        />
      )}
      {running && job.operation === "deploy" && (
        <Button onClick={() => void onStop()}>停止本机等待</Button>
      )}
      {running && job.operation === "oauth" && (
        <Button onClick={() => void onCancelOauth()}>取消授权等待</Button>
      )}
      {running && job.progress?.user_code && (
        <span className="lm-device-code">
          授权码：<strong>{job.progress.user_code}</strong>
        </span>
      )}
      <Button onClick={onOpenHistory}>查看记录</Button>
    </footer>
  );
}

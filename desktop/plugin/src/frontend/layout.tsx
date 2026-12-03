import { useEffect, useMemo, useRef, useState } from "react";
import { useShell, type TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import {
  ShellConfirmCapture,
  SurfaceScope,
  TabStage,
} from "@termix-ssh/plugin-sdk/ui";
import {
  ArrowLeft,
  Boxes,
  Home,
  LoaderCircle,
  Settings2,
  X,
} from "lucide-react";
import { createRpc } from "./api";
import { Button } from "./primitives";
import type { AppInfo, Job } from "./types";

export function DesktopLayout({ app }: { app: TermixApp }) {
  const shell = useShell();
  const rpc = useMemo(() => createRpc(app.api), [app]);
  const [version, setVersion] = useState("");
  const appInfoRead = useRef<{
    rpc: typeof rpc;
    result: Promise<AppInfo>;
  } | null>(null);
  useEffect(() => {
    let stopped = false;
    if (appInfoRead.current?.rpc !== rpc)
      appInfoRead.current = { rpc, result: rpc<AppInfo>("app.info") };
    void appInfoRead.current.result
      .then((info) => {
        if (!stopped && typeof info.version === "string")
          setVersion(info.version.trim());
      })
      .catch(() => {
        // Workspace reports service failures; never substitute another component's version.
      });
    return () => {
      stopped = true;
    };
  }, [rpc]);
  const [state, setState] = useState<{ busy: boolean; message: string }>({
    busy: false,
    message: "",
  });
  const active = shell?.tabs.list.find((t) => t.id === shell.tabs.activeId);
  const workspace =
    !active || ["dashboard", "local-linux-manager"].includes(active.type);
  useEffect(() => {
    if (workspace) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await rpc<{ busy: boolean; job?: Job | null }>(
          "tasks.state",
          { summary: true },
        );
        if (!stopped) {
          const message = next.job?.progress?.message || "";
          setState((current) =>
            current.busy === next.busy && current.message === message
              ? current
              : { busy: next.busy, message },
          );
        }
      } catch {
        /* Workspace reports transport failures without dismissing live sessions. */
      }
      if (!stopped)
        timer = setTimeout(() => {
          void poll();
        }, 650);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [rpc, workspace]);
  useEffect(() => {
    if (
      shell?.tabs.ready &&
      !shell.tabs.topLevel.some(
        (t) => t.type === "dashboard" || t.type === "local-linux-manager",
      )
    )
      app.tabs.openSingletonTab("dashboard");
  }, [shell?.tabs.ready, app]);
  if (!shell) return null;
  return (
    <div className="lm-shell">
      <header className="lm-appbar">
        <div className="lm-app-brand">
          <span className="lm-logo">
            <Boxes size={18} />
          </span>
          <strong>Linux 服务器管理{version ? ` v${version}` : ""}</strong>
          <span className="lm-app-subtitle">本机工作台</span>
        </div>
        <div className="lm-actions">
          <Button onClick={() => app.tabs.openSingletonTab("dashboard")}>
            <Home size={15} />
            工作台
          </Button>
          <Button onClick={() => app.tabs.openSingletonTab("plugins")}>
            <Settings2 size={15} />
            功能与设置
          </Button>
        </div>
      </header>
      <div className="lm-tabbar" role="tablist" aria-label="打开的工作区">
        {shell.tabs.topLevel.map((tab) => (
          <div
            className={`lm-tab ${tab.id === shell.tabs.activeId ? "is-active" : ""}`}
            key={tab.id}
          >
            <button
              role="tab"
              aria-selected={tab.id === shell.tabs.activeId}
              type="button"
              onClick={() => shell.tabs.setActive(tab.id)}
            >
              {["dashboard", "local-linux-manager"].includes(tab.type)
                ? "工作台"
                : tab.customLabel || tab.label || "服务器工具"}
            </button>
            {!["dashboard", "local-linux-manager"].includes(tab.type) && (
              <button
                className="lm-close-tab"
                type="button"
                aria-label="关闭此标签"
                onClick={() => void shell.tabs.close(tab.id)}
              >
                <X size={12} />
              </button>
            )}
          </div>
        ))}
      </div>
      <SurfaceScope kind="tab" className="lm-shell-stage">
        <ShellConfirmCapture />
        <TabStage />
        {state.busy && !workspace && (
          <div className="lm-maintenance-overlay" role="status">
            <div>
              <LoaderCircle size={28} className="lm-spin" />
              <h2>当前操作尚未完成</h2>
              <p>
                {state.message ||
                  "为保持操作顺序，任务完成后继续使用服务器工具。"}
              </p>
              <Button
                primary
                onClick={() => app.tabs.openSingletonTab("dashboard")}
              >
                <ArrowLeft size={15} />
                返回工作台查看任务
              </Button>
            </div>
          </div>
        )}
      </SurfaceScope>
    </div>
  );
}

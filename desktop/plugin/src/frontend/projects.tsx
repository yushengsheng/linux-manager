import { useEffect, useRef, useState } from "react";
import {
  ArrowUpRight,
  Boxes,
  FileText,
  FolderPlus,
  KeyRound,
  PackagePlus,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
} from "lucide-react";
import { projectLabel, sortProjects } from "./presentation";
import {
  ActionForm,
  Button,
  DetailRows,
  Empty,
  Modal,
  Notice,
  TextOutput,
} from "./primitives";
import type {
  DeploymentPlan,
  Project,
  ProjectDetails,
  ProjectCatalogState,
  Values,
  WorkspaceActions,
} from "./types";

const KIND_NAMES: Record<string, string> = {
  builtin: "内置应用",
  systemd: "系统服务",
  systemd_user: "用户服务",
  docker: "容器",
  pm2: "PM2 应用",
  process: "独立进程",
  directory: "项目目录",
};
const STATE_NAMES: Record<string, string> = {
  running: "运行中",
  active: "运行中",
  online: "运行中",
  stopped: "已停止",
  inactive: "已停止",
  failed: "异常",
  exited: "已退出",
  unknown: "待核对",
  not_installed: "未安装",
};
function rowsOf(details: ProjectDetails): Array<[string, unknown]> {
  if (details.rows) return details.rows;
  const p = details.project;
  if (!p) return [];
  return [
    ["项目名称", p.product || p.name],
    ["运行方式", KIND_NAMES[p.kind] || p.kind],
    ["运行状态", STATE_NAMES[p.state || ""] || p.state || "待核对"],
    ...["path", "directory", "version", "ports", "url"]
      .filter((k) => p[k])
      .map(
        (k) =>
          [
            (
              {
                path: "安装路径",
                directory: "项目目录",
                version: "版本",
                ports: "监听端口",
                url: "访问地址",
              } as Record<string, string>
            )[k],
            p[k],
          ] as [string, unknown],
      ),
  ];
}
function builtinProject(
  service: { id: string; label: string },
  information?: ProjectDetails,
): Project {
  const installed = information?.data?.installed;
  return {
    id: service.id,
    service: service.id,
    kind: "builtin",
    name: service.label,
    state:
      installed === false
        ? "not_installed"
        : String(
            information?.data?.state || information?.data?.status || "unknown",
          ),
    information,
    capabilities: ["start", "stop", "restart", "enable", "disable"],
  };
}
export function ProjectsPage({
  actions,
  catalogState,
  onDeploy,
}: {
  actions: WorkspaceActions;
  catalogState: ProjectCatalogState;
  onDeploy: (service?: string) => void;
}) {
  const { catalog, loading, load, registerDirectory, forgetDirectory } =
    catalogState;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [selected, setSelected] = useState<string | null>(null);
  const [details, setDetails] = useState<ProjectDetails | null>(null);
  const [logs, setLogs] = useState<unknown>(null);
  const [register, setRegister] = useState(false);
  const [credentials, setCredentials] = useState(false);
  const [restore, setRestore] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<{
    rows: Array<[string, unknown]>;
  } | null>(null);
  const [uninstall, setUninstall] = useState<DeploymentPlan | null>(null);
  const [maintenance, setMaintenance] = useState(false);
  const target = `${actions.profile?.id || ""}:${Boolean(actions.profile?.connected)}`;
  const currentTarget = useRef(target);
  currentTarget.current = target;
  const selection = useRef(0);
  const secretRead = useRef(0);
  const mounted = useRef(true);
  const registration = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      registration.current += 1;
    };
  }, []);
  useEffect(() => {
    selection.current += 1;
    secretRead.current += 1;
    registration.current += 1;
    setSelected(null);
    setDetails(null);
    setLogs(null);
    setRevealed(null);
    setQr(null);
    setRegister(false);
    setCredentials(false);
    setRestore(false);
    setUninstall(null);
  }, [actions.profile?.id, actions.profile?.connected]);
  useEffect(() => {
    if (actions.privacy) {
      secretRead.current += 1;
      setRevealed(null);
      setQr(null);
    }
  }, [actions.privacy]);
  const merged = [...catalog.projects];
  for (const service of actions.services)
    if (!merged.some((p) => p.id === service.id || p.service === service.id))
      merged.unshift(
        builtinProject(service, catalog.builtin_information?.[service.id]),
      );
  const shown = sortProjects(merged).filter(
    (p, i) =>
      projectLabel(p, actions.privacy, i)
        .toLowerCase()
        .includes(query.toLowerCase()) &&
      (filter === "all" ||
        (filter === "builtin"
          ? p.kind === "builtin" || !!p.service
          : !(p.kind === "builtin" || p.service))),
  );
  const project = merged.find((p) => p.id === selected);
  const service =
    project?.service ||
    (actions.services.some((s) => s.id === project?.id) ? project?.id : "");
  const builtin = !!service;
  const supportsBackup = ["hysteria2", "reality", "xui", "nginx"].includes(
    service || "",
  );
  const active = Boolean(actions.profile?.connected && !catalog.cached);
  const busy = actions.busy || !active;
  const select = async (p: Project) => {
    const request = ++selection.current;
    secretRead.current += 1;
    setRevealed(null);
    setQr(null);
    setSelected(p.id);
    setDetails(null);
    setLogs(null);
    if (!active) {
      setDetails(
        p.information ||
          catalog.builtin_information?.[p.service || p.id] || { project: p },
      );
      return;
    }
    const data = await actions.run<ProjectDetails>("project.details", {
      profile_id: actions.profile!.id,
      project_id: p.id,
      service: p.service || p.id,
    });
    if (
      data &&
      request === selection.current &&
      currentTarget.current === target
    )
      setDetails(data);
  };
  const operate = async (action: string) => {
    if (!project || busy) return;
    const params: Values = { service: service || project.id, action };
    if (!builtin) params.external_fingerprint = details?.fingerprint;
    if (service === "exchange" && ["stop", "restart"].includes(action)) {
      if (
        !(await actions.confirm(
          "请先在交易网页停止任务，并确认撤单和清理全部完成。确认后继续本次维护。",
          "确认交易维护条件",
        ))
      )
        return;
      params.maintenance_confirmed = true;
    }
    await actions.submit(
      "service",
      params,
      `对所选项目执行${({ start: "启动", stop: "停止", restart: "重启", enable: "开启自启", disable: "关闭自启", check_update: "检查并更新", rollback_core: "回滚核心", enable_update: "开启自动更新", disable_update: "关闭自动更新" } as Record<string, string>)[action] || action}。停止、重启或更新会短暂中断连接。`,
    );
  };
  const readLogs = async () => {
    if (project && !busy) {
      const request = selection.current;
      const result = await actions.run("project.logs", {
        profile_id: actions.profile!.id,
        project_id: project.id,
        service: service || project.id,
      });
      if (
        result !== undefined &&
        request === selection.current &&
        currentTarget.current === target
      )
        setLogs(result);
    }
  };
  const previewUninstall = async () => {
    if (!service || busy) return;
    const request = selection.current;
    const result = await actions.run<DeploymentPlan>("uninstall.preview", {
      profile_id: actions.profile!.id,
      params: { operation: "uninstall", service, keep_data: true },
    });
    if (
      result &&
      request === selection.current &&
      currentTarget.current === target
    ) {
      setUninstall(result);
      setMaintenance(false);
    }
  };
  const backup = () =>
    actions.submit(
      "backup",
      { service },
      "将所选服务配置备份到服务器管理员专用目录，保留业务数据。",
    );
  const allRows = details ? rowsOf(details) : [];
  const copyField = async (field: string, rowIndex: number) => {
    if (!project || !active) return;
    const result = await actions.run("project.copy", {
      profile_id: actions.profile!.id,
      project_id: project.id,
      field,
      row_index: rowIndex,
    });
    if (result) actions.notice("已复制到本机剪贴板。");
  };
  if (!actions.profile)
    return (
      <Empty title="选择服务器，查看运行项目">
        左侧添加或选择服务器后，可以查看应用、资源与运行日志。
      </Empty>
    );
  return (
    <div className="lm-page">
      <div className="lm-page-heading">
        <div>
          <h2>项目</h2>
          <p>项目状态、日志与日常操作集中在这里。</p>
        </div>
        <div className="lm-actions">
          <Button
            disabled={busy}
            onClick={() => {
              registration.current += 1;
              setRegister(true);
            }}
          >
            <FolderPlus size={15} />
            登记目录
          </Button>
          <Button
            disabled={actions.busy}
            busy={loading}
            onClick={() => void load()}
          >
            <RefreshCw size={15} />
            刷新项目
          </Button>
          <Button primary disabled={busy} onClick={() => onDeploy()}>
            <PackagePlus size={15} />
            安装应用
          </Button>
        </div>
      </div>
      {!actions.profile.connected && (
        <Notice>
          当前尚未连接，可以只读查看本机保存的信息；连接并刷新后再执行维护。
        </Notice>
      )}
      {catalog.cached && (
        <Notice>
          本机缓存 ·{" "}
          {catalog.saved_at ? `保存于 ${catalog.saved_at}` : "尚无保存记录"}
          。并非实时状态，维护操作已禁用。
        </Notice>
      )}
      {catalog.warnings?.map((warning, i) => (
        <Notice tone="warning" key={i}>
          {warning}
        </Notice>
      ))}
      <div className="lm-project-toolbar">
        <div className="lm-search">
          <Search size={16} />
          <input
            aria-label="搜索项目"
            placeholder="搜索项目"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className="lm-segmented" aria-label="项目范围">
          {[
            ["all", "全部"],
            ["builtin", "内置应用"],
            ["external", "其他项目"],
          ].map(([id, title]) => (
            <button
              key={id}
              type="button"
              aria-pressed={filter === id}
              onClick={() => setFilter(id)}
            >
              {title}
            </button>
          ))}
        </div>
        <span className="lm-muted">{shown.length} 个项目</span>
      </div>
      <div className={`lm-project-workspace ${project ? "has-detail" : ""}`}>
        <div className="lm-project-list">
          {shown.map((p, index) => (
            <button
              key={p.id}
              type="button"
              className={`lm-project-row ${p.id === selected ? "is-selected" : ""}`}
              disabled={actions.busy}
              onClick={() => void select(p)}
            >
              <span className="lm-project-icon">
                <Boxes size={20} />
              </span>
              <span className="lm-project-name">
                <strong>{projectLabel(p, actions.privacy, index)}</strong>
                <small>
                  {KIND_NAMES[p.kind] ||
                    (p.service ? "内置应用" : p.kind || "项目")}
                </small>
              </span>
              <span
                className={`lm-state ${["running", "active", "online"].includes(p.state || "") ? "is-good" : p.state === "failed" ? "is-bad" : ""}`}
              >
                <i className="lm-dot" />
                {STATE_NAMES[p.state || ""] || p.state || "待核对"}
              </span>
              <ArrowUpRight size={15} className="lm-muted" />
            </button>
          ))}
          {!shown.length && (
            <Empty
              title={query ? "没有匹配的项目" : "尚未读取项目"}
              action={
                <Button onClick={() => void load()} disabled={busy}>
                  读取项目
                </Button>
              }
            >
              可识别服务、容器、PM2、独立进程及已登记目录。
            </Empty>
          )}
        </div>
        {project && (
          <section className="lm-project-detail">
            <div className="lm-detail-heading">
              <div>
                <span className="lm-eyebrow">当前项目</span>
                <h3>
                  {projectLabel(
                    project,
                    actions.privacy,
                    merged.indexOf(project),
                  )}
                </h3>
              </div>
              <Button
                onClick={() => {
                  selection.current += 1;
                  secretRead.current += 1;
                  setSelected(null);
                  setDetails(null);
                  setRevealed(null);
                  setQr(null);
                }}
              >
                收起
              </Button>
            </div>
            <div className="lm-actions lm-project-controls">
              {[
                ["start", "启动", Play],
                ["stop", "停止", Square],
                ["restart", "重启", RefreshCw],
              ].map(([id, title, Icon]) => {
                const ActionIcon = Icon as typeof Play;
                return (
                  <Button
                    key={id as string}
                    disabled={
                      busy ||
                      (!builtin &&
                        !project.capabilities?.includes(id as string)) ||
                      (!builtin && !details?.fingerprint)
                    }
                    onClick={() => void operate(id as string)}
                  >
                    <ActionIcon size={14} />
                    {title as string}
                  </Button>
                );
              })}
              <Button disabled={busy} onClick={() => void readLogs()}>
                <FileText size={14} />
                日志
              </Button>
            </div>
            {details ? (
              <DetailRows
                rows={allRows}
                privacy={actions.privacy}
                onCopy={
                  active
                    ? (_, label, index) => void copyField(label, index)
                    : undefined
                }
              />
            ) : (
              <p className="lm-muted">正在读取项目信息…</p>
            )}
            <div className="lm-actions">
              <Button
                disabled={busy}
                onClick={async () => {
                  const request = secretRead.current;
                  const selectedRequest = selection.current;
                  const value = await actions.run<{
                    rows: Array<[string, unknown]>;
                  }>("project.reveal", {
                    profile_id: actions.profile!.id,
                    project_id: project.id,
                  });
                  if (
                    value &&
                    request === secretRead.current &&
                    selectedRequest === selection.current &&
                    currentTarget.current === target
                  )
                    setRevealed(value);
                }}
              >
                显示连接信息
              </Button>
              {["hysteria2", "reality", "xui"].includes(service || "") && (
                <Button
                  disabled={busy}
                  onClick={async () => {
                    const request = secretRead.current;
                    const selectedRequest = selection.current;
                    const result = await actions.run<{ data_uri: string }>(
                      "project.qr",
                      {
                        profile_id: actions.profile!.id,
                        project_id: project.id,
                      },
                    );
                    if (
                      result &&
                      request === secretRead.current &&
                      selectedRequest === selection.current &&
                      currentTarget.current === target
                    )
                      setQr(result.data_uri);
                  }}
                >
                  展示节点二维码
                </Button>
              )}
            </div>
            {logs !== null && (
              <div className="lm-project-logs">
                <h4>运行日志</h4>
                <TextOutput
                  value={
                    typeof logs === "object" && logs !== null && "logs" in logs
                      ? (logs as Values).logs
                      : logs
                  }
                  privacy={actions.privacy}
                />
              </div>
            )}
            <div className="lm-detail-section">
              <h4>配置与备份</h4>
              <div className="lm-actions">
                {builtin && (
                  <Button disabled={busy} onClick={() => onDeploy(service)}>
                    调整配置
                  </Button>
                )}
                {supportsBackup && (
                  <Button disabled={busy} onClick={() => void backup()}>
                    备份配置
                  </Button>
                )}
                {(!builtin ||
                  ["xui", "cliproxyapi"].includes(service || "")) && (
                  <Button disabled={busy} onClick={() => setCredentials(true)}>
                    <KeyRound size={14} />
                    补充登录信息
                  </Button>
                )}
                {supportsBackup && (
                  <Button disabled={busy} onClick={() => setRestore(true)}>
                    恢复备份
                  </Button>
                )}
              </div>
            </div>
            <details className="lm-advanced">
              <summary>更多操作</summary>
              <div className="lm-actions">
                <Button
                  disabled={
                    busy ||
                    (!builtin && !project.capabilities?.includes("enable"))
                  }
                  onClick={() => void operate("enable")}
                >
                  开启自启
                </Button>
                <Button
                  disabled={
                    busy ||
                    (!builtin && !project.capabilities?.includes("disable"))
                  }
                  onClick={() => void operate("disable")}
                >
                  关闭自启
                </Button>
                {builtin && (
                  <Button
                    danger
                    disabled={busy}
                    onClick={() => void previewUninstall()}
                  >
                    <Trash2 size={14} />
                    卸载应用
                  </Button>
                )}
                {!builtin && (
                  <Button
                    danger
                    disabled={busy || project.kind !== "directory"}
                    onClick={async () => {
                      const request = selection.current;
                      if (
                        await actions.confirm(
                          "仅移除这台电脑的项目目录登记，不删除服务器文件。",
                        )
                      ) {
                        await forgetDirectory(project.id);
                        if (
                          mounted.current &&
                          request === selection.current &&
                          currentTarget.current === target
                        )
                          setSelected(null);
                      }
                    }}
                  >
                    移除目录登记
                  </Button>
                )}
              </div>
            </details>
            {service === "cliproxyapi" && (
              <AiActions actions={actions} operate={operate} busy={busy} />
            )}
          </section>
        )}
      </div>
      {register && (
        <Modal
          title="登记项目目录"
          onClose={() => {
            registration.current += 1;
            setRegister(false);
          }}
        >
          <ActionForm
            title="服务器上的项目目录"
            hint="用于补充未运行或非常用目录中的项目，不移动服务器文件。"
            fields={[
              {
                name: "path",
                label: "完整目录路径",
                type: "text",
                required: true,
              },
            ]}
            action="登记目录"
            busy={busy}
            onSubmit={async (values) => {
              const request = ++registration.current;
              const result = await registerDirectory(values);
              if (result !== undefined) {
                if (
                  mounted.current &&
                  request === registration.current &&
                  currentTarget.current === target
                )
                  setRegister(false);
              }
            }}
          />
        </Modal>
      )}
      {credentials && project && (
        <Modal title="项目登录信息" onClose={() => setCredentials(false)}>
          <ActionForm
            title="本机记录"
            hint="仅保存在本机钥匙串；实际修改服务密码请使用原项目后台。留空密码保留原记录。"
            fields={[
              {
                name: "username",
                label: "账号",
                type: "text",
                default: details?.credentials?.username || "",
              },
              { name: "password", label: "密码或管理 Key", type: "password" },
              {
                name: "url",
                label: "访问地址",
                type: "text",
                default: details?.credentials?.url || "",
              },
              {
                name: "notes",
                label: "备注",
                type: "textarea",
                default: details?.credentials?.notes || "",
              },
            ]}
            action="保存本机记录"
            busy={busy}
            onSubmit={async (values) => {
              const result = await actions.run("projects.credentials.save", {
                profile_id: actions.profile!.id,
                project_id: project.id,
                service: service || project.id,
                values,
              });
              if (result !== undefined) setCredentials(false);
            }}
          />
        </Modal>
      )}
      {restore && (
        <Modal title="恢复配置备份" onClose={() => setRestore(false)}>
          <ActionForm
            title="服务器上的配置备份"
            hint="恢复前会先保存当前配置，只恢复该备份包含的配置。"
            fields={[
              {
                name: "backup_id",
                label: "备份编号",
                type: "text",
                required: true,
              },
            ]}
            action="确认恢复范围"
            busy={busy}
            onSubmit={async (values) => {
              await actions.submit(
                "restore",
                { ...values, service },
                "恢复所选配置备份，先保存当前配置。业务账本使用项目自身备份机制。",
              );
              setRestore(false);
            }}
          />
        </Modal>
      )}
      {uninstall && (
        <Modal title="核对卸载范围" wide onClose={() => setUninstall(null)}>
          <Notice tone="warning">
            {uninstall.message ||
              "移除程序及其专属服务，默认保留配置、账号和业务数据。"}
          </Notice>
          <h4>移除范围</h4>
          <TextOutput
            value={uninstall.remove_paths || []}
            privacy={actions.privacy}
          />
          <h4>保留内容</h4>
          <TextOutput
            value={uninstall.retained_paths || []}
            privacy={actions.privacy}
          />
          {service === "exchange" && (
            <label className="lm-maintenance-confirm">
              <input
                type="checkbox"
                checked={maintenance}
                onChange={(e) => setMaintenance(e.target.checked)}
              />
              我已停止所有交易并完成撤单和清理。
            </label>
          )}
          <footer className="lm-actions">
            <Button onClick={() => setUninstall(null)}>取消</Button>
            <span className="lm-spacer" />
            <Button
              danger
              disabled={busy || (service === "exchange" && !maintenance)}
              onClick={async () => {
                await actions.submit(
                  "uninstall",
                  {
                    service,
                    keep_data: true,
                    preview_id: uninstall.preview_id,
                    uninstall_fingerprint: uninstall.fingerprint,
                    maintenance_confirmed: maintenance,
                  },
                  "按已预览范围卸载所选应用，保留数据及共享系统组件。",
                  { confirmed: true },
                );
                setUninstall(null);
              }}
            >
              确认卸载
            </Button>
          </footer>
        </Modal>
      )}
      {qr && (
        <Modal title="节点二维码" onClose={() => setQr(null)}>
          <Notice>二维码包含连接凭据，仅供你自己的设备扫码。</Notice>
          <img className="lm-qr" src={qr} alt="所选节点的连接二维码" />
        </Modal>
      )}
      {revealed && project && (
        <Modal title="连接与访问信息" wide onClose={() => setRevealed(null)}>
          <Notice>
            此处可能包含登录凭据，仅在当前窗口显示；关闭或切换目标后清除。
          </Notice>
          <DetailRows
            rows={revealed.rows}
            privacy={false}
            onCopy={
              active
                ? (_, label, index) => void copyField(label, index)
                : undefined
            }
          />
        </Modal>
      )}
    </div>
  );
}
function AiActions({
  actions,
  operate,
  busy,
}: {
  actions: WorkspaceActions;
  operate: (action: string) => Promise<void>;
  busy: boolean;
}) {
  const [provider, setProvider] = useState("codex");
  return (
    <div className="lm-detail-section">
      <h4>AI 接口与上游授权</h4>
      <div className="lm-actions">
        <Button disabled={busy} onClick={() => void operate("check_update")}>
          检查并更新
        </Button>
        <Button disabled={busy} onClick={() => void operate("rollback_core")}>
          回滚核心
        </Button>
        <Button disabled={busy} onClick={() => void operate("enable_update")}>
          开启自动更新
        </Button>
        <Button disabled={busy} onClick={() => void operate("disable_update")}>
          关闭自动更新
        </Button>
      </div>
      <div className="lm-actions">
        <select
          aria-label="上游授权提供商"
          value={provider}
          onChange={(e) => setProvider(e.target.value)}
        >
          {actions.oauthProviders.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <Button
          disabled={busy}
          onClick={async () => {
            const result = await actions.run("oauth.start", {
              profile_id: actions.profile!.id,
              provider,
            });
            if (result) await actions.refresh();
          }}
        >
          登录所选提供商
        </Button>
      </div>
    </div>
  );
}

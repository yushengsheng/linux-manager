import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  PluginHostRecord,
  TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  Activity,
  Boxes,
  Eye,
  EyeOff,
  FileCode2,
  Folder,
  History,
  Laptop,
  Layers3,
  LoaderCircle,
  PackagePlus,
  Server,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { createRpc } from "./api";
import { useWorkspace } from "./use-workspace";
import { useProjectCatalog } from "./use-project-catalog";
import { TaskBar, SecurityPlanResult } from "./task-status";
import { ClientsPage } from "./clients";
import { DeploymentPage } from "./deployments";
import { HistoryPage } from "./history";
import { ProfileEditor, ServerList } from "./profiles";
import { connectionLabel } from "./presentation";
import { ProjectsPage } from "./projects";
import { SecurityPage } from "./security";
import { ResourcesSummary } from "./resources";
import { resolveToolRoute, type RegisteredToolTab } from "./tool-routing";
import { Button, Empty, Notice } from "./primitives";
import { ConnectionControls } from "./connection-controls";
import type {
  Job,
  Profile,
  ProjectCatalogState,
  Tool,
  Values,
  WorkspaceActions,
} from "./types";

const SECTIONS = [
  { id: "projects", label: "项目", icon: Boxes },
  { id: "deploy", label: "安装与配置", icon: PackagePlus },
  { id: "security", label: "账号与安全", icon: ShieldCheck },
  { id: "clients", label: "本机客户端", icon: Laptop },
  { id: "history", label: "操作记录", icon: History },
];
const TOOLS: Array<{
  id: Tool;
  label: string;
  icon: typeof Terminal;
}> = [
  {
    id: "terminal",
    label: "终端",
    icon: Terminal,
  },
  {
    id: "metrics",
    label: "资源监控",
    icon: Activity,
  },
  {
    id: "files",
    label: "文件",
    icon: Folder,
  },
  {
    id: "services",
    label: "系统服务",
    icon: Layers3,
  },
  {
    id: "containers",
    label: "容器",
    icon: Boxes,
  },
  {
    id: "processes",
    label: "进程",
    icon: FileCode2,
  },
];

// Task progress belongs to TaskBar; active content only receives its own inputs.
const WorkspaceContent = memo(function WorkspaceContent({
  actions,
  catalogState,
  revision,
  section,
  report,
  loading,
  hasProfiles,
  securityPlan,
  deploymentService,
  isVisible,
  onAdd,
  onDeploy,
  onReport,
  onRefreshResources,
}: {
  actions: WorkspaceActions;
  catalogState: ProjectCatalogState;
  revision: number;
  section: string;
  report: Values | null;
  loading: boolean;
  hasProfiles: boolean;
  securityPlan: Job | null;
  deploymentService: string | undefined;
  isVisible: boolean;
  onAdd: () => void;
  onDeploy: (service: string) => void;
  onReport: (value: Values | null) => void;
  onRefreshResources: () => Promise<void>;
}) {
  const { profile, busy, openTool } = actions;
  return (
    <div className="lm-content">
      <SecurityPlanResult job={securityPlan} />
      {profile && section === "projects" && (
        <ResourcesSummary
          report={report}
          connected={profile.connected}
          busy={busy}
          onRefresh={() => void onRefreshResources()}
          onLive={() => void openTool("metrics")}
        />
      )}
      {loading ? (
        <Empty title="正在读取本机档案…">
          <LoaderCircle size={20} className="lm-spin" />
        </Empty>
      ) : section === "clients" ? (
        <ClientsPage
          key={profile?.id || "local"}
          actions={actions}
          isVisible={isVisible}
        />
      ) : !hasProfiles ? (
        <Empty
          title="从添加服务器开始"
          action={
            <Button primary onClick={onAdd}>
              <Server size={16} />
              添加第一台服务器
            </Button>
          }
        >
          通过 SSH 管理应用、资源和命令行。现有本机档案会自动沿用。
        </Empty>
      ) : section === "projects" ? (
        <ProjectsPage
          actions={actions}
          catalogState={catalogState}
          onDeploy={onDeploy}
        />
      ) : section === "deploy" ? (
        <DeploymentPage
          actions={actions}
          initialService={deploymentService}
          isVisible={isVisible}
        />
      ) : section === "security" ? (
        <SecurityPage
          key={profile?.id}
          actions={actions}
          report={report}
          onReport={onReport}
        />
      ) : (
        <HistoryPage key={profile?.id} actions={actions} revision={revision} />
      )}
    </div>
  );
});

export function Workspace({
  app,
  tabTypes,
  isVisible = true,
}: {
  app: TermixApp;
  tabTypes: ReadonlyArray<RegisteredToolTab>;
  isVisible?: boolean;
}) {
  const rpc = useMemo(() => createRpc(app.api), [app]);
  const state = useWorkspace(rpc);
  const { bootstrap, refresh, run, job, revision } = state;
  const [section, setSection] = useState("projects");
  const [privacy, setPrivacy] = useState(true);
  const [editor, setEditor] = useState<Values | null>(null);
  const [reports, setReports] = useState<Record<string, Values>>({});
  const [deploymentService, setDeploymentService] = useState<
    string | undefined
  >();
  const profile =
    bootstrap.profiles.find((p) => p.id === bootstrap.selected_profile_id) ||
    null;
  const report = profile ? (reports[profile.id] ?? null) : null;
  const updateReport = useCallback((id: string, value: Values | null) => {
    setReports((current) => {
      const next = { ...current };
      if (value) next[id] = value;
      else delete next[id];
      return next;
    });
  }, []);
  const setReport = useCallback(
    (value: Values | null) => {
      if (profile) updateReport(profile.id, value);
    },
    [profile, updateReport],
  );
  const busy = state.pending || bootstrap.busy || job?.state === "running";
  const currentTarget = useRef({ id: profile?.id, locked: false });
  currentTarget.current = {
    id: profile?.id,
    locked: bootstrap.busy || job?.state === "running" || !profile?.connected,
  };
  useEffect(() => {
    setEditor(null);
  }, [profile?.id]);
  const confirm = useCallback(
    (description: string, title = "确认操作") =>
      app.confirm({
        title,
        description,
        confirmLabel: "确认执行",
        cancelLabel: "取消",
        destructive: false,
      }),
    [app],
  );
  const submit = useCallback(
    async (
      operation: string,
      params: Values,
      description: string,
      options?: { confirmed?: boolean },
    ) => {
      if (!profile || busy) return;
      if (
        !options?.confirmed &&
        !(await confirm(`目标服务器：${profile.label}\n\n${description}`))
      )
        return;
      const result = await run<Job>("tasks.submit", {
        profile_id: profile.id,
        operation,
        params,
      });
      if (result) await refresh();
    },
    [profile, busy, confirm, run, refresh],
  );
  const openTool = useCallback(
    async (tool: Tool) => {
      if (!profile || busy) return;
      const result = await run<{ host: PluginHostRecord }>("termix.host", {
        profile_id: profile.id,
      });
      if (!result) return;
      const definition = TOOLS.find((t) => t.id === tool)!;
      const route = await resolveToolRoute({
        tool,
        host: result.host,
        tabTypes,
        hasPermission: app.hasPermission,
      });
      if (
        currentTarget.current.id !== profile.id ||
        currentTarget.current.locked
      )
        return;
      if (route.status === "forbidden") {
        state.setMessage(`当前账号没有使用${definition.label}的权限。`);
        return;
      }
      if (route.status === "ssh-disabled") {
        state.setMessage("请先为这台服务器启用 SSH 连接，再打开服务器工具。");
        return;
      }
      if (route.status !== "ready") {
        state.setMessage(
          `${definition.label}功能尚未启用。打开“功能与设置”，启用对应的 Termix 官方插件。`,
        );
        return;
      }
      app.tabs.openTab(result.host, route.tabType);
    },
    [profile, busy, run, tabTypes, app, state.setMessage],
  );
  const refreshResources = useCallback(async () => {
    if (!profile?.connected || busy) return;
    const result = await run<Values>("inspect", { profile_id: profile.id });
    if (result) updateReport(profile.id, result);
  }, [profile, busy, run, updateReport]);
  const oauthProviders = useMemo(
    () => bootstrap.oauth_providers || [],
    [bootstrap.oauth_providers],
  );
  const actions = useMemo<WorkspaceActions>(
    () => ({
      run,
      submit,
      refresh,
      openTool,
      notice: state.setMessage,
      confirm,
      profile,
      busy: !!busy,
      privacy,
      services: bootstrap.services,
      clients: bootstrap.clients,
      oauthProviders,
    }),
    [
      run,
      submit,
      refresh,
      openTool,
      state.setMessage,
      confirm,
      profile,
      busy,
      privacy,
      bootstrap.services,
      bootstrap.clients,
      oauthProviders,
    ],
  );
  const catalogState = useProjectCatalog(
    actions,
    revision,
    isVisible && section === "projects" && Boolean(bootstrap.version),
  );
  const addProfile = useCallback(() => setEditor({}), []);
  const deploy = useCallback((service: string) => {
    setDeploymentService(service);
    setSection("deploy");
  }, []);
  const select = async (id: string) => {
    const result = await run("profiles.select", { profile_id: id });
    if (result !== undefined) {
      await refresh();
      state.bump();
    }
  };
  const edit = async (p: Profile) => {
    const result = await run<Values>("profiles.details", { profile_id: p.id });
    if (result) setEditor(result);
  };
  return (
    <div className="lm-workspace" data-ready={Boolean(bootstrap.version)}>
      <ServerList
        profiles={bootstrap.profiles}
        selected={profile?.id}
        busy={!!busy}
        onSelect={(id) => void select(id)}
        onAdd={addProfile}
        onEdit={(p) => void edit(p)}
      />
      <main className="lm-main">
        <header className="lm-context-header">
          <div className="lm-context-title">
            <span className="lm-context-icon">
              <Server size={21} />
            </span>
            <div>
              <span className="lm-eyebrow">当前服务器</span>
              <h1>{profile?.label || "开始管理你的服务器"}</h1>
            </div>
            {profile && (
              <span
                className={`lm-state ${profile.connected ? "is-good" : ""}`}
                title={profile.connection_message}
              >
                <i className="lm-dot" />
                {connectionLabel(profile)}
              </span>
            )}
          </div>
          <div className="lm-actions">
            <Button
              title={privacy ? "显示敏感信息" : "隐藏敏感信息"}
              aria-label={privacy ? "显示敏感信息" : "隐藏敏感信息"}
              onClick={() => setPrivacy(!privacy)}
            >
              {privacy ? <EyeOff size={16} /> : <Eye size={16} />}
              <span className="lm-hide-small">
                {privacy ? "隐私已开启" : "信息已显示"}
              </span>
            </Button>
            <ConnectionControls
              actions={actions}
              onReport={updateReport}
              onChanged={state.bump}
            />
          </div>
        </header>
        {profile && (
          <div className="lm-tool-strip" aria-label="服务器工具">
            {TOOLS.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                disabled={!!busy || !profile.connected}
                onClick={() => void openTool(id)}
              >
                <Icon size={16} />
                {label}
              </button>
            ))}
          </div>
        )}
        {profile && (
          <p className="lm-tool-help lm-muted">
            首次使用通用工具，请先打开终端核对服务器身份。
          </p>
        )}
        <nav className="lm-main-nav" aria-label="管理功能">
          {SECTIONS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? "page" : undefined}
              onClick={() => setSection(id)}
            >
              <Icon size={16} />
              {label}
            </button>
          ))}
        </nav>
        {bootstrap.warning && (
          <div className="lm-message">
            <Notice tone="warning">{bootstrap.warning}</Notice>
          </div>
        )}
        {state.message && (
          <div className="lm-message">
            <Notice>{state.message}</Notice>
          </div>
        )}
        <WorkspaceContent
          actions={actions}
          catalogState={catalogState}
          revision={revision}
          section={section}
          report={report}
          loading={!bootstrap.version && !state.message}
          hasProfiles={bootstrap.profiles.length > 0}
          securityPlan={
            job?.operation === "security.plan" && job.state !== "running"
              ? job
              : null
          }
          deploymentService={deploymentService}
          isVisible={isVisible}
          onAdd={addProfile}
          onDeploy={deploy}
          onReport={setReport}
          onRefreshResources={refreshResources}
        />
        <TaskBar
          job={job}
          pending={state.pending}
          onStop={async () => {
            const result = await run("tasks.stop_waiting", {
              job_id: job?.job_id,
            });
            if (result)
              state.setMessage(
                "只停止本机等待；已提交的服务器任务继续执行，请稍后核对原任务回执。",
              );
          }}
          onOpenHistory={() => setSection("history")}
          onCancelOauth={async () => {
            await run("oauth.cancel", {});
          }}
        />
      </main>
      {editor && (
        <ProfileEditor
          initial={editor}
          actions={actions}
          onClose={() => setEditor(null)}
          onSaved={(warning) => {
            if (typeof editor.id === "string") updateReport(editor.id, null);
            state.setMessage(warning || "服务器档案已保存，连接前会核对身份。");
          }}
        />
      )}
    </div>
  );
}

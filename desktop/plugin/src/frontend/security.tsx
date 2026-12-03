import { useState } from "react";
import { ShieldCheck, UserRound, Users } from "lucide-react";
import {
  ActionForm,
  Button,
  DetailRows,
  Empty,
  Modal,
  Notice,
} from "./primitives";
import type { FieldSpec, Values, WorkspaceActions } from "./types";

const USER: FieldSpec = {
  name: "username",
  label: "账号名",
  type: "text",
  required: true,
};
const PASSWORDS: FieldSpec[] = [
  { name: "new_password", label: "新密码", type: "password", required: true },
  {
    name: "confirmation",
    label: "再次输入新密码",
    type: "password",
    required: true,
  },
];
const HARDENING: FieldSpec[] = [
  {
    name: "max_auth_tries",
    label: "允许认证尝试次数",
    type: "number",
    default: 3,
    required: true,
  },
  {
    name: "login_grace",
    label: "完成登录的等待秒数",
    type: "number",
    default: 120,
    required: true,
  },
  {
    name: "alive_interval",
    label: "断线检查间隔秒数",
    type: "number",
    default: 0,
    required: true,
  },
  {
    name: "tcp_forwarding",
    label: "允许 SSH 隧道转发",
    type: "boolean",
    default: true,
  },
  {
    name: "x11_forwarding",
    label: "允许图形界面转发",
    type: "boolean",
    default: false,
  },
  {
    name: "agent_forwarding",
    label: "允许转交本机密钥代理",
    type: "boolean",
    default: false,
  },
];
const BAN: FieldSpec[] = [
  { name: "attempts", label: "连续失败次数", type: "number", default: 5 },
  {
    name: "window_minutes",
    label: "统计时间（分钟）",
    type: "number",
    default: 10,
  },
  {
    name: "ban_minutes",
    label: "封禁时长（分钟）",
    type: "number",
    default: 60,
  },
];
export function SecurityPage({
  actions,
  report,
  onReport,
}: {
  actions: WorkspaceActions;
  report: Values | null;
  onReport: (value: Values) => void;
}) {
  const [tab, setTab] = useState("accounts");
  const [accountDetails, setAccountDetails] = useState<Values | null>(null);
  const [showSystem, setShowSystem] = useState(false);
  const [operation, setOperation] = useState("create_admin");
  const [planMode, setPlanMode] = useState("rename");
  const [keys, setKeys] = useState<Values | null>(null);
  if (!actions.profile)
    return (
      <Empty title="先选择一台服务器">
        账号与安全设置只应用到当前所选服务器。
      </Empty>
    );
  const accounts = Array.isArray(report?.accounts)
    ? (report.accounts as Values[])
    : [];
  const refreshAccounts = async () => {
    const value = await actions.run<Values>("inspect", {
      profile_id: actions.profile!.id,
    });
    if (value) onReport(value);
  };
  const accountFields = [
    USER,
    ...(operation === "create_admin" || operation === "password"
      ? PASSWORDS
      : []),
    ...(operation === "rename_user"
      ? [
          {
            name: "new_username",
            label: "新账号名",
            type: "text",
            required: true,
          },
        ]
      : []),
    ...(operation === "create_admin"
      ? [
          {
            name: "local_generate_key",
            label: "同时配置本机专用密钥",
            type: "boolean",
            default: true,
          },
        ]
      : []),
  ];
  const accountSubmit = async (values: Values) => {
    if (
      (operation === "create_admin" || operation === "password") &&
      values.new_password !== values.confirmation
    ) {
      actions.notice("两次输入的新密码不一致。");
      return;
    }
    const { confirmation: _, ...params } = values;
    if (operation === "rename_user") params.old_username = params.username;
    if (operation === "block" || operation === "unblock")
      params.blocked = operation === "block";
    const descriptions: Record<string, string> = {
      create_admin:
        "创建普通管理员，设置密码与所选登录密钥，并验证新连接及 sudo 权限。",
      password: "修改所选账号的系统密码，保留当前 SSH 登录方式。",
      rename_user:
        "修改当前连接的普通账号名，保留 UID、权限和密钥；运行中的业务进程可能阻止改名。",
      block: "禁止所选普通账号登录，保留文件与运行服务。",
      unblock: "撤销本程序为所选账号设置的登录限制，保留原有其他限制。",
      delete_user:
        "删除所选普通用户并保留家目录及文件；存在运行进程、服务或定时任务时会拒绝删除。",
    };
    await actions.submit(
      ["block", "unblock"].includes(operation) ? "account_access" : operation,
      params,
      descriptions[operation],
    );
  };
  const securityPlan = async (values: Values) => {
    const options = {
      ...values,
      mode: planMode,
      retire_old_key: planMode === "rename" && values.retire_old_key,
      fail2ban: planMode === "rename" && values.fail2ban,
      updates: planMode === "rename" && values.updates,
    };
    const description =
      planMode === "create"
        ? "创建并验证新普通管理员和加密私钥，仅新账号使用密钥登录，保留其他账号及全局登录策略。"
        : "验证新密钥和 sudo 后修改当前普通管理员账号及密钥，并全局禁止 SSH 密码登录和超级管理员直接登录。保留当前端口与地址规则。";
    if (await actions.confirm(description, "确认登录安全方案")) {
      const result = await actions.run("security.plan", {
        profile_id: actions.profile!.id,
        options,
      });
      if (result) await actions.refresh();
    }
  };
  const firewall = async () => {
    const fresh = await actions.run<Values>("inspect", {
      profile_id: actions.profile!.id,
    });
    if (!fresh) return;
    onReport(fresh);
    const listeners = Array.isArray(fresh.listeners)
      ? (fresh.listeners as Values[])
      : [];
    const allowed = new Set([
      actions.profile!.port,
      80,
      443,
      26483,
      51752,
      2053,
      30043,
      9229,
    ]);
    const ports = listeners
      .filter((p) => !p.local_only && allowed.has(Number(p.port)))
      .map((p) => ({ port: p.port, protocol: p.protocol }));
    await actions.submit(
      "firewall",
      { ssh_port: actions.profile!.port, ports },
      `开启防火墙并保留现有规则，保留当前 SSH 端口和已核对的常用服务端口。自定义端口需已有放行规则；新连接验证失败时按原流程恢复。`,
    );
  };
  const shownAccounts = accounts.filter(
    (a) =>
      showSystem ||
      !(
        a.system ??
        (a.uid !== 0 && !(Number(a.uid) >= 1000 && Number(a.uid) < 65534))
      ),
  );
  return (
    <div className="lm-page">
      <div className="lm-page-heading">
        <div>
          <h2>账号与安全</h2>
          <p>变更连接配置前备份，新连接验证成功后再完成切换。</p>
        </div>
        <Button
          disabled={actions.busy || !actions.profile.connected}
          onClick={() => void refreshAccounts()}
        >
          刷新服务器信息
        </Button>
      </div>
      <div className="lm-subtabs">
        {[
          ["accounts", "账号管理", Users],
          ["security", "登录与安全", ShieldCheck],
        ].map(([id, label, Icon]) => {
          const TabIcon = Icon as typeof Users;
          return (
            <button
              key={id as string}
              type="button"
              aria-selected={tab === id}
              onClick={() => setTab(id as string)}
            >
              <TabIcon size={16} />
              {label as string}
            </button>
          );
        })}
      </div>
      {tab === "accounts" ? (
        <>
          <section className="lm-card">
            <div className="lm-section-heading">
              <h3>服务器账号</h3>
              <label className="lm-check">
                <input
                  type="checkbox"
                  checked={showSystem}
                  onChange={(e) => setShowSystem(e.target.checked)}
                />
                显示系统账号
              </label>
            </div>
            {shownAccounts.length ? (
              <div className="lm-table-wrap">
                <table className="lm-table">
                  <thead>
                    <tr>
                      <th>账号</th>
                      <th>角色</th>
                      <th>登录密钥</th>
                      <th>登录状态</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {shownAccounts.map((account, i) => (
                      <tr key={String(account.username || i)}>
                        <td>
                          <UserRound size={14} />{" "}
                          {actions.privacy
                            ? `账号 ${i + 1}`
                            : String(account.username)}
                        </td>
                        <td>
                          {account.uid === 0
                            ? "超级管理员"
                            : account.system
                              ? "系统账号"
                              : account.admin
                                ? "管理员"
                                : "普通用户"}
                        </td>
                        <td>{Number(account.key_count || 0)} 把</td>
                        <td>
                          {account.managed_blocked || account.ssh_denied
                            ? "已限制"
                            : "按账号策略"}
                        </td>
                        <td>
                          <Button
                            disabled={actions.busy}
                            onClick={async () => {
                              const data = await actions.run<Values>(
                                "accounts.details",
                                {
                                  profile_id: actions.profile!.id,
                                  username: account.username,
                                },
                              );
                              if (data) setAccountDetails(data);
                            }}
                          >
                            详情
                          </Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <Empty
                title="尚未读取账号"
                action={
                  <Button
                    disabled={actions.busy || !actions.profile.connected}
                    onClick={() => void refreshAccounts()}
                  >
                    读取账号
                  </Button>
                }
              >
                系统服务账号默认折叠。
              </Empty>
            )}
            {accountDetails && (
              <details open className="lm-advanced">
                <summary>账号详情</summary>
                <DetailRows
                  rows={Object.entries(accountDetails)}
                  privacy={actions.privacy}
                />
              </details>
            )}
          </section>
          <div className="lm-section-heading">
            <h3>账号操作</h3>
            <select
              aria-label="选择账号操作"
              value={operation}
              onChange={(e) => setOperation(e.target.value)}
              disabled={actions.busy}
            >
              {[
                ["create_admin", "创建管理员"],
                ["password", "修改密码"],
                ["rename_user", "账号改名"],
                ["block", "禁止用户登录"],
                ["unblock", "恢复用户登录"],
                ["delete_user", "删除普通用户"],
              ].map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </div>
          <ActionForm
            key={operation}
            title="核对目标账号"
            hint="账号改名需先以该账号连接；当前账号、超级管理员和系统服务账号受原有保护规则约束。"
            fields={accountFields}
            busy={actions.busy || !actions.profile.connected}
            danger={operation === "delete_user" || operation === "block"}
            action="核对并执行"
            onSubmit={accountSubmit}
          />
        </>
      ) : (
        <>
          <section className="lm-card">
            <div className="lm-section-heading">
              <div>
                <span className="lm-eyebrow">推荐</span>
                <h3>登录安全方案</h3>
              </div>
              <select
                aria-label="安全方案类型"
                value={planMode}
                onChange={(e) => setPlanMode(e.target.value)}
                disabled={actions.busy}
              >
                <option value="rename">修改现有管理员和密钥</option>
                <option value="create">新增管理员和密钥</option>
              </select>
            </div>
            <ActionForm
              key={planMode}
              title={
                planMode === "create" ? "新增管理员" : "更新当前普通管理员"
              }
              hint={
                planMode === "create"
                  ? "保留其他账号和全局登录策略。"
                  : "验证新密钥后，全局禁止密码及超级管理员直接登录。"
              }
              fields={[
                USER,
                {
                  name: "new_password",
                  label: "系统新密码（可留空）",
                  type: "password",
                },
                {
                  name: "key_passphrase",
                  label: "加密私钥口令（留空自动生成）",
                  type: "password",
                },
                ...(planMode === "rename"
                  ? [
                      {
                        name: "retire_old_key",
                        label: "验证后撤销原档案旧密钥",
                        type: "boolean",
                        default: true,
                      },
                      {
                        name: "fail2ban",
                        label: "启用防猜密码保护",
                        type: "boolean",
                        default: true,
                      },
                      {
                        name: "updates",
                        label: "启用自动安全更新",
                        type: "boolean",
                        default: true,
                      },
                    ]
                  : []),
              ]}
              action="预览并应用方案"
              busy={actions.busy || !actions.profile.connected}
              onSubmit={securityPlan}
            />
          </section>
          <div className="lm-two-columns">
            <section className="lm-card">
              <h3>常用保护</h3>
              <p className="lm-muted">沿用现有备份、连接验证和失败恢复流程。</p>
              <div className="lm-actions lm-stack">
                <Button
                  disabled={actions.busy || !actions.profile.connected}
                  onClick={() => void firewall()}
                >
                  启用防火墙并保留现有规则
                </Button>
                <Button
                  disabled={actions.busy || !actions.profile.connected}
                  onClick={() =>
                    void actions.submit(
                      "updates",
                      { enabled: true },
                      "开启自动安全更新并验证调度，从下次计划开始执行，自动重启保持关闭。",
                    )
                  }
                >
                  开启自动安全更新
                </Button>
                <Button
                  disabled={actions.busy || !actions.profile.connected}
                  onClick={() =>
                    void actions.submit(
                      "backup",
                      { service: "security" },
                      "备份服务器当前安全配置，保存在管理员专用目录。",
                    )
                  }
                >
                  备份安全配置
                </Button>
              </div>
            </section>
            <ActionForm
              title="SSH 登录设置"
              hint="请填写当前连接账号。验证新连接后才完成切换，失败按原流程恢复。"
              fields={[
                USER,
                {
                  name: "port",
                  label: "SSH 端口",
                  type: "number",
                  default: actions.profile.port,
                  required: true,
                },
                {
                  name: "allow_password",
                  label: "允许密码登录",
                  type: "boolean",
                  default: false,
                },
                {
                  name: "allow_root",
                  label: "允许超级管理员直接登录",
                  type: "boolean",
                  default: false,
                },
                {
                  name: "local_generate_key",
                  label: "添加本机专用密钥并验证",
                  type: "boolean",
                  default: true,
                },
              ]}
              action="核对并应用 SSH 设置"
              busy={actions.busy || !actions.profile.connected}
              onSubmit={(values) =>
                actions.submit(
                  "ssh",
                  { ...values, old_port: actions.profile!.port },
                  "修改 SSH 登录策略和端口，保留原端口直到新连接验证成功；验证失败将在保护时限内恢复。",
                )
              }
            />
          </div>
          <details className="lm-advanced">
            <summary>
              自定义保护设置 <span>认证、连接检测与防猜密码规则</span>
            </summary>
            <div className="lm-two-columns">
              <ActionForm
                title="SSH 连接防护"
                fields={HARDENING}
                action="应用连接防护"
                busy={actions.busy || !actions.profile.connected}
                onSubmit={async (values) => {
                  const ssh = report?.ssh as Values | undefined;
                  const existing = Array.isArray(ssh?.allowtcpforwarding)
                    ? ssh.allowtcpforwarding[0]
                    : null;
                  if (
                    values.tcp_forwarding &&
                    (existing === "local" || existing === "remote")
                  )
                    values.tcp_forwarding = existing;
                  await actions.submit(
                    "ssh_hardening",
                    values,
                    "应用认证、登录等待和转发设置，保留端口与账号登录策略，验证失败时尝试恢复。",
                  );
                }}
              />
              <ActionForm
                title="SSH 防猜密码"
                fields={BAN}
                action="启用防猜密码保护"
                busy={actions.busy || !actions.profile.connected}
                onSubmit={(values) =>
                  actions.submit(
                    "fail2ban",
                    {
                      ...values,
                      enabled: true,
                      ssh_port: actions.profile!.port,
                    },
                    "安装并启用本程序管理的 SSH 防猜密码保护，保留其他既有配置。",
                  )
                }
              />
            </div>
            <Button
              disabled={actions.busy || !actions.profile.connected}
              onClick={() =>
                void actions.submit(
                  "fail2ban",
                  {
                    enabled: false,
                    ssh_port: actions.profile!.port,
                    attempts: 5,
                    window_minutes: 10,
                    ban_minutes: 60,
                  },
                  "关闭本程序管理的防猜密码保护，保留其他已有配置。",
                )
              }
            >
              关闭本程序的防猜密码保护
            </Button>
          </details>
          <Notice>
            私钥与口令保存在本机钥匙串；服务器连接和任务验证遵循现有规则。
          </Notice>
        </>
      )}
      <details className="lm-advanced">
        <summary>
          本机 SSH 密钥 <span>查看公钥或生成新的加密私钥</span>
        </summary>
        <div className="lm-actions">
          <Button
            disabled={actions.busy}
            onClick={async () => {
              const result = await actions.run<Values>("keys.public", {
                profile_id: actions.profile!.id,
              });
              if (result) setKeys(result);
            }}
          >
            查看当前公钥
          </Button>
        </div>
        <ActionForm
          title="生成本机加密私钥"
          hint="仅在本机生成；应用到服务器仍需执行账号或 SSH 设置并通过连接验证。"
          fields={[
            {
              name: "passphrase",
              label: "加密口令（留空自动生成）",
              type: "password",
            },
          ]}
          action="生成本机密钥"
          busy={actions.busy}
          onSubmit={async (values) => {
            if (
              !(await actions.confirm(
                "生成一把新的本机加密私钥，口令保存到本机钥匙串。此次不修改服务器登录设置。",
              ))
            )
              return;
            const result = await actions.run<Values>("keys.generate", {
              profile_id: actions.profile!.id,
              ...values,
            });
            if (result) setKeys(result);
          }}
        />
      </details>
      {keys && (
        <Modal title="本机 SSH 密钥" onClose={() => setKeys(null)}>
          <Notice>
            {String(keys.message || "私钥及口令保存在本机，服务器只接收公钥。")}
          </Notice>
          <DetailRows
            rows={Object.entries(keys).filter(([name]) => name !== "message")}
            privacy={actions.privacy}
            onCopy={(value) => {
              void navigator.clipboard
                .writeText(value)
                .then(() => actions.notice("已复制到本机剪贴板。"));
            }}
          />
        </Modal>
      )}
    </div>
  );
}

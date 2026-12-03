import { useEffect, useRef, useState } from "react";
import { Clock3, KeyRound, RefreshCw, Search } from "lucide-react";
import { formatValue } from "./presentation";
import {
  ActionForm,
  Button,
  DetailRows,
  Empty,
  Modal,
  Notice,
  TextOutput,
} from "./primitives";
import type { Values, WorkspaceActions } from "./types";

const OPERATIONS: Record<string, string> = {
  deploy: "安装与配置",
  service: "服务管理",
  backup: "备份配置",
  restore: "恢复配置",
  uninstall: "卸载项目",
  create_admin: "创建管理员",
  password: "修改密码",
  rename_user: "账号改名",
  ssh: "SSH 设置",
  firewall: "防火墙",
  updates: "安全更新",
  "security.plan": "登录安全方案",
  account_access: "账号登录限制",
  delete_user: "删除账号",
  ssh_hardening: "连接防护",
  fail2ban: "防猜密码保护",
  oauth: "上游授权",
};
const STATES: Record<string, string> = {
  succeeded: "已完成",
  failed: "未完成",
  running: "执行中",
  stopped: "已停止等待",
  rolled_back: "已恢复",
  recovery_failed: "恢复未完成",
  awaiting_verification: "等待连接验证",
  submission_unknown: "等待核对回执",
};
export function HistoryPage({
  actions,
  revision,
}: {
  actions: WorkspaceActions;
  revision: number;
}) {
  const [history, setHistory] = useState<Values[]>([]);
  const [tasks, setTasks] = useState<Values[]>([]);
  const [selected, setSelected] = useState<Values | null>(null);
  const [lookup, setLookup] = useState(false);
  const [secret, setSecret] = useState<{
    password: string;
    message?: string;
  } | null>(null);
  const target = actions.profile?.id;
  const currentTarget = useRef(target);
  currentTarget.current = target;
  const selectedTask = String(selected?.task_id || selected?.id || "");
  const currentTask = useRef(selectedTask);
  currentTask.current = selectedTask;
  const lookupOpen = useRef(lookup);
  lookupOpen.current = lookup;
  const historyRead = useRef(0);
  const taskRead = useRef(0);
  const detailRead = useRef(0);
  const secretRead = useRef(0);
  const refresh = async () => {
    const request = ++historyRead.current;
    const result = await actions.run<{ history: Values[] }>("history");
    if (
      result &&
      currentTarget.current === target &&
      request === historyRead.current
    )
      setHistory(
        result.history.filter(
          (record) => record.server_id === actions.profile?.id,
        ),
      );
  };
  const refreshTasks = async () => {
    const request = ++taskRead.current;
    const result = await actions.run<{ tasks: Values[] }>("tasks.list", {
      profile_id: actions.profile?.id,
    });
    if (
      result &&
      currentTarget.current === target &&
      request === taskRead.current
    )
      setTasks(result.tasks);
  };
  useEffect(() => {
    historyRead.current += 1;
    taskRead.current += 1;
    detailRead.current += 1;
    setHistory([]);
    setLookup(false);
    void refresh();
    setSelected(null);
    setSecret(null);
    setTasks([]);
  }, [revision, actions.profile?.id]);
  useEffect(() => {
    detailRead.current += 1;
  }, [selectedTask, lookup]);
  useEffect(() => {
    secretRead.current += 1;
    setSecret(null);
  }, [actions.privacy, actions.profile?.id, selected?.task_id, selected?.id]);
  return (
    <div className="lm-page">
      <div className="lm-page-heading">
        <div>
          <h2>操作记录</h2>
          <p>先核对原任务结果，再决定恢复；断线后不重复提交整个方案。</p>
        </div>
        <div className="lm-actions">
          <Button disabled={actions.busy} onClick={() => void refresh()}>
            <RefreshCw size={15} />
            刷新记录
          </Button>
          <Button
            disabled={actions.busy || !actions.profile?.connected}
            onClick={() => setLookup(true)}
          >
            <Search size={15} />
            按任务编号查询
          </Button>
          <Button
            disabled={actions.busy}
            onClick={async () => {
              const request = ++taskRead.current;
              const result = await actions.run<{ tasks: Values[] }>(
                "tasks.password.list",
                { profile_id: actions.profile?.id },
              );
              if (
                result &&
                currentTarget.current === target &&
                request === taskRead.current
              ) {
                setTasks(result.tasks);
                actions.notice("已读取这台电脑保存的密码副本记录。");
              }
            }}
          >
            <KeyRound size={15} />
            本机密码副本
          </Button>
        </div>
      </div>
      <section className="lm-card">
        <div className="lm-section-heading">
          <h3>当前服务器的本机记录</h3>
          <span className="lm-muted">{history.length} 条</span>
        </div>
        {history.length ? (
          <RecordTable
            records={history}
            onSelect={setSelected}
            privacy={actions.privacy}
          />
        ) : (
          <Empty title="暂无操作记录">
            <Clock3 size={22} />
            完成操作后，结果和任务编号会保存在这里。
          </Empty>
        )}
      </section>
      <section className="lm-card">
        <div className="lm-section-heading">
          <div>
            <h3>当前服务器的任务回执</h3>
            <p className="lm-muted">查询服务器保存的原任务，不重新执行。</p>
          </div>
          <Button
            disabled={actions.busy || !actions.profile?.connected}
            onClick={() => void refreshTasks()}
          >
            读取任务回执
          </Button>
        </div>
        {tasks.length > 0 ? (
          <RecordTable
            records={tasks}
            onSelect={setSelected}
            privacy={actions.privacy}
          />
        ) : (
          <p className="lm-muted">连接后可按需读取服务器任务。</p>
        )}
      </section>
      {selected && (
        <Modal
          title="任务详情"
          wide
          onClose={() => {
            setSelected(null);
            setSecret(null);
          }}
        >
          <DetailRows
            rows={[
              ["任务编号", selected.task_id || selected.id],
              [
                "操作",
                OPERATIONS[String(selected.operation)] || selected.operation,
              ],
              ["状态", STATES[String(selected.state)] || selected.state],
              ["结果", selected.message || selected.summary],
              [
                "记录时间",
                selected.created || selected.timestamp || selected.time,
              ],
            ]}
            privacy={false}
            onCopy={(value) => {
              void navigator.clipboard.writeText(value).then(
                () => actions.notice("已复制到本机剪贴板。"),
                () => actions.notice("复制未完成。"),
              );
            }}
          />
          {selected.events != null && (
            <details className="lm-advanced">
              <summary>任务进度记录</summary>
              <TextOutput value={selected.events} privacy={actions.privacy} />
            </details>
          )}
          {selected.state === "running" && (
            <Notice tone="warning">
              执行中不代表可以撤销。仅在确认任务异常中断后尝试恢复；服务器仍有任务持有执行锁时不会恢复。
            </Notice>
          )}
          <div className="lm-actions">
            <Button
              disabled={
                actions.busy ||
                !actions.profile?.connected ||
                !(selected.task_id || selected.id)
              }
              onClick={async () => {
                const request = ++detailRead.current;
                const result = await actions.run<Values>("tasks.lookup", {
                  profile_id: actions.profile?.id,
                  task_id: selected.task_id || selected.id,
                });
                if (
                  result &&
                  currentTarget.current === target &&
                  currentTask.current === selectedTask &&
                  request === detailRead.current
                ) {
                  if (result.task && typeof result.task === "object")
                    setSelected(result.task as Values);
                  else
                    actions.notice(
                      "服务器尚未找到该任务回执，请保留原编号稍后核对。",
                    );
                }
              }}
            >
              重新核对状态
            </Button>
            {["running", "recovery_failed", "awaiting_verification"].includes(
              String(selected.state),
            ) && (
              <Button
                disabled={actions.busy || !actions.profile?.connected}
                onClick={async () => {
                  const request = ++detailRead.current;
                  if (
                    await actions.confirm(
                      "仅在确认原任务异常中断或等待验证失败后，按原编号恢复备份。不会终止正在执行的任务；服务器执行锁被占用时会拒绝恢复。部署恢复可能短暂停机，交易系统请先停止交易并完成撤单与清理。",
                      "恢复原任务",
                    )
                  ) {
                    if (
                      currentTarget.current !== target ||
                      currentTask.current !== selectedTask ||
                      request !== detailRead.current
                    )
                      return;
                    const result = await actions.run<Values>("tasks.recover", {
                      profile_id: actions.profile?.id,
                      task_id: selected.task_id || selected.id,
                    });
                    if (
                      result &&
                      currentTarget.current === target &&
                      currentTask.current === selectedTask &&
                      request === detailRead.current
                    )
                      setSelected(result);
                  }
                }}
              >
                恢复此任务
              </Button>
            )}
            {["password", "create_admin"].includes(
              String(selected.operation),
            ) && (
              <Button
                disabled={actions.busy}
                onClick={async () => {
                  const request = secretRead.current;
                  const result = await actions.run<{
                    password: string;
                    message?: string;
                  }>("tasks.password.reveal", {
                    profile_id: actions.profile?.id,
                    task_id: selected.task_id || selected.id,
                  });
                  if (
                    result &&
                    request === secretRead.current &&
                    currentTarget.current === target &&
                    currentTask.current === selectedTask
                  )
                    setSecret(result);
                }}
              >
                <KeyRound size={14} />
                查看本机密码副本
              </Button>
            )}
          </div>
          {secret && (
            <div className="lm-secret">
              <Notice>
                {secret.message ||
                  "密码副本来自本机钥匙串，关闭此窗口后清除显示。"}
              </Notice>
              <input
                readOnly
                type="password"
                value={secret.password}
                aria-label="本机密码副本"
              />
              <Button
                onClick={() => {
                  void navigator.clipboard
                    .writeText(secret.password)
                    .then(() => actions.notice("已复制到本机剪贴板。"));
                }}
              >
                复制密码
              </Button>
            </div>
          )}
        </Modal>
      )}
      {lookup && (
        <Modal title="查询原任务" onClose={() => setLookup(false)}>
          <ActionForm
            title="服务器任务编号"
            hint="使用操作记录中的任务编号，查询原有执行结果。"
            fields={[
              {
                name: "task_id",
                label: "任务编号",
                type: "text",
                required: true,
              },
            ]}
            action="查询任务"
            busy={actions.busy}
            onSubmit={async (values) => {
              const request = ++detailRead.current;
              const result = await actions.run<Values>("tasks.lookup", {
                profile_id: actions.profile?.id,
                ...values,
              });
              if (
                currentTarget.current !== target ||
                !lookupOpen.current ||
                request !== detailRead.current
              )
                return;
              if (result?.task && typeof result.task === "object") {
                setLookup(false);
                setSelected(result.task as Values);
              } else if (result) {
                actions.notice(
                  "服务器尚未找到该任务回执，请保留原编号稍后核对。",
                );
              }
            }}
          />
        </Modal>
      )}
    </div>
  );
}
function RecordTable({
  records,
  onSelect,
  privacy,
}: {
  records: Values[];
  onSelect: (record: Values) => void;
  privacy: boolean;
}) {
  return (
    <div className="lm-table-wrap">
      <table className="lm-table">
        <thead>
          <tr>
            <th>操作</th>
            <th>状态</th>
            <th>记录时间</th>
            <th>说明</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {[...records].reverse().map((record, index) => (
            <tr key={String(record.task_id || record.id || index)}>
              <td>{OPERATIONS[String(record.operation)] || "服务器操作"}</td>
              <td>
                <span
                  className={`lm-state ${record.state === "succeeded" ? "is-good" : record.state === "failed" ? "is-bad" : ""}`}
                >
                  {STATES[String(record.state)] || formatValue(record.state)}
                </span>
              </td>
              <td>
                {formatValue(record.created || record.timestamp || record.time)}
              </td>
              <td className="lm-history-message">
                {privacy
                  ? "操作详情已隐藏"
                  : formatValue(record.message || record.summary)}
              </td>
              <td>
                <Button onClick={() => onSelect(record)}>详情</Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

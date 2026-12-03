import { useCallback, useEffect, useRef, useState } from "react";
import { Check, FolderOpen, History, Laptop, RefreshCw } from "lucide-react";
import { formatValue } from "./presentation";
import { ActionForm, Button, Empty, Modal, Notice } from "./primitives";
import type { Values, WorkspaceActions } from "./types";
import { clientModelChoices } from "./client-models";

export function ClientsPage({
  actions,
  isVisible = true,
}: {
  actions: WorkspaceActions;
  isVisible?: boolean;
}) {
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [client, setClient] = useState(actions.clients[0]?.id || "codex");
  const [backups, setBackups] = useState<Values[] | null>(null);
  const [directory, setDirectory] = useState(false);
  const [loading, setLoading] = useState(false);
  const [keyIndex, setKeyIndex] = useState(0);
  const [keyCount, setKeyCount] = useState(1);
  const [applications, setApplications] = useState<Array<{
    path: string;
    name: string;
    client: string;
    icon_data_uri?: string;
  }> | null>(null);
  const profileId = actions.profile?.id;
  const connected = Boolean(actions.profile?.connected);
  const target = JSON.stringify([profileId, connected, client, keyIndex]);
  const currentTarget = useRef(target);
  const modelRead = useRef(0);
  const automaticRead = useRef("");
  const mounted = useRef(true);
  if (currentTarget.current !== target) {
    modelRead.current += 1;
    automaticRead.current = "";
    currentTarget.current = target;
  }
  const loadModels = useCallback(async () => {
    if (!connected) return;
    const request = ++modelRead.current;
    setLoading(true);
    try {
      const result = await actions.run<{
        models: string[];
        key_count?: number;
      }>("clients.models", {
        profile_id: profileId,
        client,
        key_index: keyIndex,
      });
      if (
        result &&
        mounted.current &&
        request === modelRead.current &&
        currentTarget.current === target
      ) {
        setKeyCount(result.key_count || 1);
        const { choices, preferred } = clientModelChoices(
          client,
          result.models,
        );
        setModels(choices);
        setModel(preferred);
        if (!choices.length)
          actions.notice(
            client === "claude"
              ? "服务器没有可用于 Claude Code 的 Claude 模型，请先在后台添加授权或模型。"
              : "服务器没有可用于对话的模型，请先在后台添加授权或模型。",
          );
      }
    } finally {
      if (
        mounted.current &&
        request === modelRead.current &&
        currentTarget.current === target
      )
        setLoading(false);
    }
  }, [
    connected,
    profileId,
    client,
    keyIndex,
    target,
    actions.run,
    actions.notice,
  ]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    setModels([]);
    setModel("");
    setLoading(false);
  }, [target]);
  useEffect(() => {
    if (
      !isVisible ||
      !connected ||
      actions.busy ||
      automaticRead.current === target
    )
      return;
    automaticRead.current = target;
    void loadModels();
  }, [isVisible, connected, actions.busy, target, loadModels]);
  const configure = async () => {
    if (!actions.profile?.connected) return;
    if (!model) {
      actions.notice("请先读取并选择一个模型。");
      return;
    }
    const label = actions.clients.find((c) => c.id === client)?.label || client;
    const paths = await actions.run<{ paths: string[] }>("clients.paths", {
      client,
    });
    if (!paths) return;
    if (
      !(await actions.confirm(
        `将这台电脑的 ${label} 配置为通过所选服务器的 CLIProxyAPI 使用 ${model}。先备份原配置，失败时按原流程恢复；配置后重启客户端。\n\n将备份并修改：\n${paths.paths.join("\n")}`,
        "配置本机客户端",
      ))
    )
      return;
    const result = await actions.run("clients.configure", {
      profile_id: actions.profile?.id,
      client,
      model,
      key_index: keyIndex,
    });
    if (result)
      actions.notice(`${label} 已配置，原配置已备份。请重启该客户端。`);
  };
  const readBackups = async () => {
    const result = await actions.run<{ backups: Values[] }>("clients.backups", {
      client,
    });
    if (result) setBackups(result.backups);
  };
  return (
    <div className="lm-page">
      <div className="lm-page-heading">
        <div>
          <h2>本机客户端</h2>
          <p>配置当前 Mac 上的 AI 客户端，保留原配置并支持恢复。</p>
        </div>
        <span className="lm-pill">
          <Laptop size={14} />
          仅修改这台电脑
        </span>
      </div>
      <div className="lm-client-grid">
        {actions.clients.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`lm-client-choice ${client === item.id ? "is-active" : ""}`}
            disabled={actions.busy}
            onClick={() => {
              setClient(item.id);
              setBackups(null);
            }}
          >
            <Laptop size={23} />
            <strong>{item.label}</strong>
            {client === item.id && <Check size={16} />}
          </button>
        ))}
      </div>
      {!actions.profile?.connected && (
        <Notice>
          本机配置备份和恢复无需连接服务器；读取模型或配置新的网关时，请先选择服务器并连接。
        </Notice>
      )}
      <section className="lm-card">
        <h3>选择模型并配置</h3>
        <p className="lm-muted">
          接口地址和客户端密钥从所选服务器读取，保留原有备份与恢复流程。
        </p>
        <div className="lm-actions">
          <select
            aria-label="客户端 Key"
            value={keyIndex}
            disabled={actions.busy}
            onChange={(e) => setKeyIndex(Number(e.target.value))}
          >
            {Array.from({ length: keyCount }, (_, i) => (
              <option key={i} value={i}>
                客户端 Key {i + 1}
              </option>
            ))}
          </select>
          <select
            aria-label="选择客户端模型"
            value={model}
            onChange={(e) => setModel(e.target.value)}
            disabled={actions.busy || !models.length}
          >
            <option value="">
              {models.length ? "请选择模型" : "先读取可用模型"}
            </option>
            {models.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <Button
            busy={loading}
            disabled={actions.busy || !actions.profile?.connected}
            onClick={() => void loadModels()}
          >
            <RefreshCw size={15} />
            读取模型
          </Button>
          <Button
            primary
            disabled={actions.busy || !actions.profile?.connected || !model}
            onClick={() => void configure()}
          >
            配置所选客户端
          </Button>
        </div>
        <Notice>
          需要先安装 CLIProxyAPI 并完成上游授权。配置结果只影响所选客户端。
        </Notice>
      </section>
      <section className="lm-card">
        <div className="lm-section-heading">
          <div>
            <h3>配置记录与恢复</h3>
            <p className="lm-muted">
              可以回到首次配置前，也可以恢复某一次历史配置。
            </p>
          </div>
          <Button disabled={actions.busy} onClick={() => void readBackups()}>
            <History size={15} />
            查看可恢复版本
          </Button>
        </div>
        {backups &&
          (backups.length ? (
            <div className="lm-table-wrap">
              <table className="lm-table">
                <thead>
                  <tr>
                    <th>保存时间</th>
                    <th>操作</th>
                    <th>模型</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {backups.map((backup) => (
                    <tr key={String(backup.id)}>
                      <td>{formatValue(backup.created)}</td>
                      <td>{formatValue(backup.action)}</td>
                      <td>{formatValue(backup.model)}</td>
                      <td>
                        <Button
                          disabled={actions.busy}
                          onClick={async () => {
                            if (
                              await actions.confirm(
                                "恢复所选客户端的该次配置快照，先保留当前配置。",
                                "恢复客户端配置",
                              )
                            ) {
                              const result = await actions.run(
                                "clients.restore",
                                { client, backup_id: backup.id },
                              );
                              if (result) {
                                actions.notice(
                                  "客户端配置已恢复，请重启客户端。",
                                );
                                setBackups(null);
                              }
                            }
                          }}
                        >
                          恢复此版本
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty title="暂无可恢复配置">
              首次成功配置后会保存原配置和历史记录。
            </Empty>
          ))}
      </section>
      <details className="lm-advanced">
        <summary>
          客户端目录 <span>使用非默认目录时设置</span>
        </summary>
        <Button disabled={actions.busy} onClick={() => setDirectory(true)}>
          <FolderOpen size={15} />
          指定客户端配置目录
        </Button>
        <Button
          disabled={actions.busy}
          onClick={async () => {
            const result = await actions.run<{
              applications: Array<{
                path: string;
                name: string;
                client: string;
                icon_data_uri?: string;
              }>;
            }>("clients.applications");
            if (result) setApplications(result.applications);
          }}
        >
          <Laptop size={15} />
          选择已安装应用
        </Button>
      </details>
      {directory && (
        <Modal title="客户端配置目录" onClose={() => setDirectory(false)}>
          <ActionForm
            title="指定已有客户端目录"
            hint="选择已有客户端的完整配置目录，不移动已有配置。"
            fields={[
              {
                name: "path",
                label: "完整目录路径",
                type: "text",
                required: true,
              },
            ]}
            action="保存目录"
            busy={actions.busy}
            onSubmit={async (values) => {
              const result = await actions.run("clients.directory", {
                client,
                ...values,
              });
              if (result) {
                actions.notice("客户端配置目录已保存。");
                setDirectory(false);
              }
            }}
          />
        </Modal>
      )}
      {applications && (
        <Modal title="选择已安装客户端" onClose={() => setApplications(null)}>
          {applications.length ? (
            <div className="lm-application-list">
              {applications.map((application) => (
                <Button
                  key={application.path}
                  disabled={actions.busy}
                  onClick={async () => {
                    const result = await actions.run<{
                      client: string;
                      name: string;
                      directory: string;
                    }>("clients.application", { path: application.path });
                    if (result) {
                      setClient(result.client);
                      setKeyIndex(0);
                      setBackups(null);
                      setApplications(null);
                      actions.notice(
                        `已选择 ${result.name}，后续配置将使用检测到的客户端目录。`,
                      );
                    }
                  }}
                >
                  {application.icon_data_uri ? (
                    <img
                      width={24}
                      height={24}
                      src={application.icon_data_uri}
                      alt=""
                    />
                  ) : (
                    <Laptop size={20} />
                  )}
                  <span>{application.name}</span>
                </Button>
              ))}
            </div>
          ) : (
            <Empty title="未检测到支持的客户端">
              可以使用“指定客户端配置目录”设置已有应用的配置目录。
            </Empty>
          )}
        </Modal>
      )}
    </div>
  );
}

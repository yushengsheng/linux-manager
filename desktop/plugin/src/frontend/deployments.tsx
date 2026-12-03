import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, PackagePlus, ShieldCheck } from "lucide-react";
import { deploymentPreviewValues, deploymentRequest } from "./deployment-model";
import { formatValue } from "./presentation";
import { Button, Empty, Fields, Modal, Notice, defaults } from "./primitives";
import type { DeploymentPlan, Values, WorkspaceActions } from "./types";

const ACTION_NAMES: Record<string, string> = {
  install: "首次安装",
  reconfigure: "调整配置",
  update: "切换版本",
  repair: "保留数据并修复",
  retry: "重新准备安装",
  unchanged: "配置已符合要求",
};
export function DeploymentPage({
  actions,
  initialService,
  isVisible = true,
}: {
  actions: WorkspaceActions;
  initialService?: string;
  isVisible?: boolean;
}) {
  const [serviceId, setServiceId] = useState(
    initialService || actions.services[0]?.id || "exchange",
  );
  const [values, setValues] = useState<Values>({});
  const [plan, setPlan] = useState<DeploymentPlan | null>(null);
  const [maintenance, setMaintenance] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [installed, setInstalled] = useState(false);
  const [versionMode, setVersionMode] = useState("latest");
  const service = actions.services.find((s) => s.id === serviceId);
  const target = JSON.stringify([
    actions.profile?.id,
    Boolean(actions.profile?.connected),
    serviceId,
  ]);
  const currentTarget = useRef(target);
  const defaultsRead = useRef(0);
  const automaticRead = useRef("");
  const mounted = useRef(true);
  if (currentTarget.current !== target) {
    defaultsRead.current += 1;
    automaticRead.current = "";
    currentTarget.current = target;
  }
  useEffect(() => {
    if (initialService) setServiceId(initialService);
  }, [initialService]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const initial = defaults(service?.fields || []);
    setValues(initial);
    setInstalled(false);
    setVersionMode("latest");
    setPlan(null);
    setMaintenance(false);
  }, [target]);
  useEffect(() => {
    if (!isVisible || actions.busy || automaticRead.current === target) return;
    if (actions.profile?.connected && service) {
      automaticRead.current = target;
      const request = ++defaultsRead.current;
      const initial = defaults(service.fields);
      void actions
        .run<{
          installed: boolean;
          has_configuration: boolean;
          values: Values;
        }>("deployment.defaults", {
          profile_id: actions.profile.id,
          service: service.id,
        })
        .then(async (result) => {
          if (
            !result ||
            !mounted.current ||
            request !== defaultsRead.current ||
            currentTarget.current !== target
          )
            return;
          setInstalled(result.installed || result.has_configuration);
          setValues({ ...initial, ...result.values });
          setVersionMode(
            result.values.version_policy === "keep" ? "keep" : "latest",
          );
          if (!result.has_configuration && service.id === "cliproxyapi") {
            const keys = await actions.run<Values>("deployment.generate_keys", {
              profile_id: actions.profile!.id,
              service: service.id,
            });
            if (
              keys &&
              mounted.current &&
              request === defaultsRead.current &&
              currentTarget.current === target
            )
              setValues((v) => ({ ...v, ...keys }));
          }
        });
    }
  }, [
    isVisible,
    target,
    actions.busy,
    actions.profile?.connected,
    service,
    actions.run,
  ]);
  if (!actions.profile)
    return (
      <Empty title="先选择一台服务器">安装和配置会应用到所选服务器。</Empty>
    );
  const preview = async () => {
    if (!service) return;
    setPreviewing(true);
    try {
      const next = await actions.run<DeploymentPlan>("deployment.preview", {
        profile_id: actions.profile!.id,
        params: {
          ...deploymentPreviewValues(values, versionMode),
          service: service.id,
          operation: "deploy",
        },
      });
      if (next) {
        setPlan(next);
        setMaintenance(false);
      }
    } finally {
      setPreviewing(false);
    }
  };
  const execute = async () => {
    if (!service || !plan) return;
    const params = deploymentRequest(service.id, plan);
    if (
      service.id === "exchange" &&
      plan.installed &&
      !["unchanged", "retry"].includes(plan.action)
    )
      params.maintenance_confirmed = maintenance;
    await actions.submit(
      "deploy",
      params,
      `${service.label}：${ACTION_NAMES[plan.action] || plan.action}。目标版本 ${plan.version}。现有配置将按原有部署流程备份并验证。`,
      { confirmed: true },
    );
    setPlan(null);
  };
  const fieldSpecs =
    service?.fields.map((field) => ({
      ...field,
      required: field.required || (!installed && field.required_on_install),
    })) || [];
  const primaryFields =
    fieldSpecs.filter(
      (f) =>
        !f.advanced &&
        ![
          "host",
          "backend_port",
          "server_name",
          "version",
          "version_policy",
          "auto_update",
        ].includes(f.name),
    ) || [];
  const advancedFields =
    fieldSpecs.filter(
      (f) =>
        !primaryFields.includes(f) &&
        f.name !== "version" &&
        f.name !== "version_policy",
    ) || [];
  return (
    <div className="lm-page">
      <div className="lm-page-heading">
        <div>
          <h2>安装与配置</h2>
          <p>先预览实际改动，确认后执行。已有业务数据按原有规则保留。</p>
        </div>
      </div>
      <div className="lm-deploy-grid">
        <div className="lm-service-picker" role="list" aria-label="可安装应用">
          {actions.services.map((item) => (
            <button
              key={item.id}
              type="button"
              className={serviceId === item.id ? "is-active" : ""}
              disabled={actions.busy}
              onClick={() => setServiceId(item.id)}
            >
              <PackagePlus size={18} />
              <span>{item.label}</span>
              <ArrowRight size={15} />
            </button>
          ))}
        </div>
        <form
          className="lm-card"
          onSubmit={(e) => {
            e.preventDefault();
            void preview();
          }}
        >
          <h3>{service?.label || "选择应用"}</h3>
          <Fields
            specs={primaryFields}
            values={values}
            setValues={setValues}
            disabled={actions.busy}
          />
          {primaryFields.some((field) => field.secret) && (
            <div className="lm-actions">
              {serviceId === "cliproxyapi" ? (
                <Button
                  disabled={actions.busy || !actions.profile.connected}
                  onClick={async () => {
                    const keys = await actions.run<Values>(
                      "deployment.generate_keys",
                      { profile_id: actions.profile!.id, service: serviceId },
                    );
                    if (keys) setValues((current) => ({ ...current, ...keys }));
                  }}
                >
                  生成两份新 Key
                </Button>
              ) : (
                primaryFields
                  .filter((field) => field.secret)
                  .map((field) => (
                    <Button
                      key={field.name}
                      disabled={actions.busy}
                      onClick={() => {
                        const password = Array.from(
                          crypto.getRandomValues(new Uint8Array(24)),
                          (b) => b.toString(16).padStart(2, "0"),
                        ).join("");
                        setValues((current) => ({
                          ...current,
                          [field.name]: password,
                        }));
                      }}
                    >
                      生成{field.label.replace(/（.*$/, "")}
                    </Button>
                  ))
              )}
            </div>
          )}
          {advancedFields.length > 0 && (
            <details className="lm-advanced">
              <summary>
                高级设置 <span>域名、内部端口、版本等</span>
              </summary>
              <Fields
                specs={advancedFields}
                values={values}
                setValues={setValues}
                disabled={actions.busy}
              />
              <label className="lm-field">
                <span>版本选择</span>
                <select
                  value={versionMode}
                  disabled={actions.busy}
                  onChange={(e) => setVersionMode(e.target.value)}
                >
                  {installed && <option value="keep">保留当前版本</option>}
                  <option value="latest">官方最新稳定版</option>
                  <option value="specific">指定版本</option>
                </select>
              </label>
              {versionMode === "specific" && (
                <Fields
                  specs={[
                    {
                      name: "version",
                      label: "安装版本",
                      type: "text",
                      required: true,
                    },
                  ]}
                  values={values}
                  setValues={setValues}
                  disabled={actions.busy}
                />
              )}
            </details>
          )}
          <Notice>
            <ShieldCheck size={16} />
            预览时核对当前安装与配置，执行时再次确认，失败恢复沿用原业务流程。
          </Notice>
          <div className="lm-actions">
            <Button
              type="submit"
              primary
              busy={previewing}
              disabled={actions.busy || !actions.profile.connected}
            >
              预览改动
              <ArrowRight size={15} />
            </Button>
          </div>
        </form>
      </div>
      {plan && service && (
        <Modal title="确认本次改动" wide onClose={() => setPlan(null)}>
          <div className="lm-plan-heading">
            <span className="lm-plan-icon">
              <ShieldCheck size={22} />
            </span>
            <div>
              <h3>{service.label}</h3>
              <p>
                {ACTION_NAMES[plan.action] || plan.action} · {plan.version}
              </p>
            </div>
          </div>
          {plan.message && <Notice>{plan.message}</Notice>}
          <PlanChanges plan={plan} privacy={actions.privacy} />
          {service.id === "exchange" &&
            plan.installed &&
            !["unchanged", "retry"].includes(plan.action) && (
              <label className="lm-maintenance-confirm">
                <input
                  type="checkbox"
                  checked={maintenance}
                  onChange={(e) => setMaintenance(e.target.checked)}
                />
                <span>我已在交易网页停止所有交易，完成撤单和清理。</span>
              </label>
            )}
          <footer className="lm-actions">
            <Button onClick={() => setPlan(null)}>返回修改</Button>
            <span className="lm-spacer" />
            <Button
              primary
              disabled={
                actions.busy ||
                (service.id === "exchange" &&
                  plan.installed &&
                  !["unchanged", "retry"].includes(plan.action) &&
                  !maintenance)
              }
              onClick={() => void execute()}
            >
              <Check size={15} />
              确认执行
            </Button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
export function PlanChanges({
  plan,
  privacy,
}: {
  plan: DeploymentPlan;
  privacy: boolean;
}) {
  if (!plan.changes?.length)
    return (
      <p className="lm-muted">
        {plan.action === "unchanged"
          ? "当前条件与目标一致，无需重复安装。"
          : "执行范围已核对，确认后按现有部署流程执行。"}
      </p>
    );
  return (
    <div className="lm-table-wrap">
      <table className="lm-table">
        <thead>
          <tr>
            <th>项目</th>
            <th>当前</th>
            <th>变更后</th>
          </tr>
        </thead>
        <tbody>
          {plan.changes.map((change, i) => (
            <tr key={`${change.name}-${i}`}>
              <td>{change.name}</td>
              <td>{privacy ? "••••••" : formatValue(change.before)}</td>
              <td>{privacy ? "••••••" : formatValue(change.after)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

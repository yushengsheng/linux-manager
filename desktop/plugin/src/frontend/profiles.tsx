import { useState, type FormEvent } from "react";
import { Pencil, Plus, Search, Server, Trash2 } from "lucide-react";
import { Button, Fields, Modal, Notice } from "./primitives";
import { connectionLabel } from "./presentation";
import type { FieldSpec, Profile, Values, WorkspaceActions } from "./types";

const PROFILE_FIELDS: FieldSpec[] = [
  {
    name: "label",
    label: "服务器名称",
    type: "text",
    required: true,
    hint: "使用自己容易认出的名称。",
  },
  { name: "host", label: "服务器地址", type: "text", required: true },
  {
    name: "port",
    label: "SSH 端口",
    type: "number",
    default: 22,
    required: true,
  },
  { name: "username", label: "登录账号", type: "text", required: true },
  {
    name: "auth",
    label: "登录方式",
    type: "text",
    default: "password",
    options: [
      { value: "password", label: "密码" },
      { value: "key", label: "私钥" },
    ],
  },
];
export function ServerList({
  profiles,
  selected,
  busy,
  onSelect,
  onAdd,
  onEdit,
}: {
  profiles: Profile[];
  selected?: string | null;
  busy: boolean;
  onSelect: (id: string) => void;
  onAdd: () => void;
  onEdit: (profile: Profile) => void;
}) {
  const [query, setQuery] = useState("");
  const shown = profiles.filter((p) =>
    p.label.toLowerCase().includes(query.toLowerCase()),
  );
  return (
    <aside className="lm-servers">
      <div className="lm-sidebar-heading">
        <span>我的服务器</span>
        <Button aria-label="添加服务器" disabled={busy} onClick={onAdd}>
          <Plus size={17} />
        </Button>
      </div>
      <div className="lm-search">
        <Search size={15} />
        <input
          aria-label="搜索服务器"
          placeholder="搜索服务器"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <nav aria-label="服务器列表">
        {shown.map((profile) => (
          <div
            key={profile.id}
            className={`lm-server-row ${profile.id === selected ? "is-selected" : ""}`}
          >
            <button
              className="lm-server-select"
              type="button"
              disabled={busy}
              onClick={() => onSelect(profile.id)}
            >
              <span className="lm-server-icon">
                <Server size={17} />
              </span>
              <span>
                <strong>{profile.label}</strong>
                <small>
                  <i
                    className={`lm-dot ${profile.connected ? "is-online" : ""}`}
                  />
                  {connectionLabel(profile)}
                </small>
              </span>
            </button>
            <button
              type="button"
              className="lm-server-edit"
              aria-label={`编辑${profile.label}`}
              title="连接设置"
              disabled={busy}
              onClick={() => onEdit(profile)}
            >
              <Pencil size={14} />
            </button>
          </div>
        ))}
      </nav>
      {shown.length === 0 && (
        <p className="lm-sidebar-empty">
          {query ? "没有匹配的服务器" : "添加服务器后开始管理"}
        </p>
      )}
      <div className="lm-sidebar-foot">
        <span>{profiles.length} 台服务器</span>
        <span>登录信息仅存本机</span>
      </div>
    </aside>
  );
}
export function ProfileEditor({
  initial,
  actions,
  onClose,
  onSaved,
}: {
  initial?: Values;
  actions: WorkspaceActions;
  onClose: () => void;
  onSaved: (warning?: string) => void;
}) {
  const [values, setValues] = useState<Values>({
    port: 22,
    auth: "password",
    remember: true,
    ...initial,
  });
  const [saving, setSaving] = useState(false);
  const existing = Boolean(initial?.id || initial?.identifier);
  const fields: FieldSpec[] = [
    ...PROFILE_FIELDS,
    ...(values.auth === "key"
      ? [
          {
            name: "key_path",
            label: "本机私钥文件",
            type: "text",
            required: true,
          } as FieldSpec,
          {
            name: "key_passphrase",
            label: existing ? "私钥口令（留空保留）" : "私钥口令",
            type: "password",
          } as FieldSpec,
        ]
      : [
          {
            name: "password",
            label: existing ? "登录密码（留空保留）" : "登录密码",
            type: "password",
          } as FieldSpec,
        ]),
    {
      name: "sudo_password",
      label: existing ? "管理员密码（留空保留）" : "管理员密码（按需填写）",
      type: "password",
    },
    {
      name: "remember",
      label: "记住登录信息，仅保存在本机钥匙串",
      type: "boolean",
      default: true,
    },
  ];
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const result = await actions.run<{ warning?: string }>("profiles.save", {
        profile: { ...values, id: values.id || values.identifier },
      });
      if (result) {
        await actions.refresh();
        onSaved(result.warning);
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal title={existing ? "连接设置" : "添加服务器"} onClose={onClose}>
      <form onSubmit={save}>
        <Fields
          specs={fields}
          values={values}
          setValues={setValues}
          disabled={saving || actions.busy}
        />
        <Notice>修改登录信息后，连接时会重新核对服务器身份。</Notice>
        <footer className="lm-actions">
          {existing && (
            <Button
              danger
              disabled={saving || actions.busy}
              onClick={async () => {
                if (
                  await actions.confirm(
                    "仅删除这台电脑保存的服务器档案，服务器上的程序和数据保持不变。",
                    "移除服务器档案",
                  )
                ) {
                  const result = await actions.run("profiles.remove", {
                    profile_id: values.id || values.identifier,
                  });
                  if (result !== undefined) {
                    await actions.refresh();
                    onClose();
                  }
                }
              }}
            >
              <Trash2 size={15} />
              移除档案
            </Button>
          )}
          <span className="lm-spacer" />
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" primary busy={saving}>
            保存服务器
          </Button>
        </footer>
      </form>
    </Modal>
  );
}

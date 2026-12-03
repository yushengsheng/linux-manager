import { useEffect, useRef, useState } from "react";
import { PlugZap } from "lucide-react";
import { Button, Modal, Notice } from "./primitives";
import type { Values, WorkspaceActions } from "./types";

interface Identity {
  profileId: string;
  fingerprint: string;
  replace: boolean;
}

export function ConnectionControls({
  actions,
  onReport,
  onChanged,
}: {
  actions: WorkspaceActions;
  onReport: (profileId: string, report: Values | null) => void;
  onChanged: () => void;
}) {
  const { profile, busy } = actions;
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [checked, setChecked] = useState(false);
  const [loading, setLoading] = useState(false);
  const target = useRef(profile?.id);
  target.current = profile?.id;
  useEffect(() => {
    setIdentity(null);
    setChecked(false);
  }, [profile?.id]);

  const connectChecked = async (profileId: string) => {
    const report = await actions.run<Values>("connection.connect", {
      profile_id: profileId,
    });
    if (report && target.current === profileId) onReport(profileId, report);
    await actions.refresh();
    if (report) onChanged();
  };
  const readIdentity = async (replace: boolean) => {
    if (!profile || busy) return;
    setLoading(true);
    try {
      const result = await actions.run<{
        fingerprint: string;
        trusted: boolean;
      }>("connection.fingerprint", { profile_id: profile.id });
      if (!result || target.current !== profile.id) return;
      if (replace || !result.trusted) {
        setIdentity({
          profileId: profile.id,
          fingerprint: result.fingerprint,
          replace,
        });
        setChecked(false);
      } else await connectChecked(profile.id);
    } finally {
      setLoading(false);
    }
  };
  const trustAndConnect = async () => {
    if (!identity || !checked || busy || identity.profileId !== target.current)
      return;
    setLoading(true);
    try {
      const result = await actions.run("connection.trust", {
        profile_id: identity.profileId,
        fingerprint: identity.fingerprint,
        replace: identity.replace,
      });
      if (!result || identity.profileId !== target.current) return;
      setIdentity(null);
      if (identity.replace) onReport(identity.profileId, null);
      await connectChecked(identity.profileId);
    } finally {
      setLoading(false);
    }
  };
  if (!profile) return null;
  return (
    <>
      <Button
        primary={!profile.connected}
        disabled={busy}
        busy={loading}
        onClick={async () => {
          if (!profile.connected) return readIdentity(false);
          const result = await actions.run("connection.disconnect", {
            profile_id: profile.id,
          });
          if (result !== undefined) onReport(profile.id, null);
          await actions.refresh();
        }}
      >
        <PlugZap size={15} />
        {profile.connected ? "断开连接" : "连接并检查"}
      </Button>
      <Button
        disabled={busy || loading}
        onClick={() => void readIdentity(true)}
      >
        重新确认服务器身份
      </Button>
      {identity && (
        <Modal
          title={identity.replace ? "重新确认服务器身份" : "核对服务器身份"}
          onClose={() => setIdentity(null)}
        >
          {identity.replace && (
            <Notice tone="warning">
              仅在确认服务器已重装、重建，或已通过云平台控制台核实新身份时继续。身份无故变化时请取消，不要信任未知密钥。旧身份记录将保留。
            </Notice>
          )}
          <p className="lm-muted">
            请与服务器控制台或可信记录核对以下主机密钥指纹。
          </p>
          <pre className="lm-fingerprint">{identity.fingerprint}</pre>
          <label className="lm-check">
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            我已核对这是目标服务器的密钥。
          </label>
          <footer className="lm-actions">
            <Button onClick={() => setIdentity(null)}>取消</Button>
            <span className="lm-spacer" />
            <Button
              primary
              disabled={!checked || busy}
              busy={loading}
              onClick={() => void trustAndConnect()}
            >
              {identity.replace ? "保存新身份并连接" : "信任并连接"}
            </Button>
          </footer>
        </Modal>
      )}
    </>
  );
}

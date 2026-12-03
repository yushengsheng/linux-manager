import type {
  PluginContext,
  PluginHostCreateInput,
  PluginHostRecord,
  PluginSshAuthProvider,
} from "@termix-ssh/plugin-sdk/backend";
import {
  BridgeError,
  isPlainObject,
  LocalBridge,
  type ProfileList,
  type ProfileSummary,
  validProfileId,
} from "./bridge.js";

export const AUTH_TYPE = "local-linux-manager-auth";
export const SECRET_SCHEME = "local-linux-manager";
const MANAGED_KEY = "managed-hosts:v1";
const MAP_PREFIX = "profile-hosts:v1:";
const SUDO_PREFIX = "profile-sudo:v1:";
const MARKER = "local-linux-manager:profile=";

type HostMap = Record<string, number>;

function hostMap(value: unknown): HostMap {
  if (!isPlainObject(value)) return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([profile, id]) =>
        validProfileId(profile) && Number.isSafeInteger(id) && Number(id) > 0,
    ),
  ) as HostMap;
}

function marker(profileId: string): string {
  return `${MARKER}${profileId}`;
}

function managedRecord(host: PluginHostRecord, profileId: string): boolean {
  return host.authType === AUTH_TYPE && host.notes === marker(profileId);
}

function address(value: string): string {
  return value.replace(/^\[|\]$/g, "");
}

export class LocalHosts {
  private readonly managed = new Set<number>();
  private readonly pending = new Map<string, Promise<HostMap>>();

  constructor(
    private readonly ctx: PluginContext,
    private readonly bridge: LocalBridge,
  ) {}

  async initialize(): Promise<void> {
    const stored = await this.ctx.kv.get(MANAGED_KEY);
    if (Array.isArray(stored)) {
      for (const id of stored) {
        if (Number.isSafeInteger(id) && id > 0) this.managed.add(id);
      }
    }
    this.ctx.hosts.locks.provide({
      isLocked: (id) => this.managed.has(id),
      note: (id) => (this.managed.has(id) ? "此服务器由本机档案管理" : null),
      allowManualCreate: () => true,
      lockedHosts: () => [...this.managed],
    });
  }

  async mapping(userId: string): Promise<HostMap> {
    return hostMap(await this.ctx.kv.get(`${MAP_PREFIX}${userId}`));
  }

  async profileForHost(userId: string, hostId: number): Promise<string | null> {
    const mapping = await this.mapping(userId);
    const entry = Object.entries(mapping).find(([, id]) => id === hostId);
    return entry?.[0] ?? null;
  }

  async sync(profiles: ProfileList): Promise<HostMap> {
    const userId = this.ctx.currentActor();
    if (!userId) throw new BridgeError("UNAUTHORIZED", "请先登录本机界面", 401);
    if (!Array.isArray(profiles.profiles)) {
      throw new BridgeError("INVALID_PROFILE", "服务器档案列表无效", 400);
    }
    const previous = this.pending.get(userId) ?? Promise.resolve({});
    const work = previous
      .catch(() => ({}))
      .then(() => this.synchronize(userId, profiles.profiles));
    this.pending.set(userId, work);
    try {
      return await work;
    } finally {
      if (this.pending.get(userId) === work) this.pending.delete(userId);
    }
  }

  private async synchronize(
    userId: string,
    profiles: ProfileSummary[],
  ): Promise<HostMap> {
    const mappingKey = `${MAP_PREFIX}${userId}`;
    const sudoKey = `${SUDO_PREFIX}${userId}`;
    const previousMapping = await this.ctx.kv.get(mappingKey);
    const mapping = hostMap(previousMapping);
    const previousSudo = await this.ctx.kv.get(sudoKey);
    const previousManaged = await this.ctx.kv.get(MANAGED_KEY);
    // Failed writes must be retried even when the in-memory managed set grew.
    let persistedMapping = JSON.stringify(previousMapping);
    let persistedSudo = JSON.stringify(previousSudo);
    let persistedManaged = JSON.stringify(previousManaged);
    const sudoProfiles: Record<string, boolean> = isPlainObject(previousSudo)
      ? Object.fromEntries(
          Object.entries(previousSudo)
            .filter(([id, value]) => validProfileId(id) && value === true)
            .map(([id]) => [id, true]),
        )
      : {};
    const persist = async (includeManaged: boolean) => {
      const nextMapping = JSON.stringify(mapping);
      if (nextMapping !== persistedMapping) {
        await this.ctx.kv.set(mappingKey, mapping);
        persistedMapping = nextMapping;
      }
      const nextSudo = JSON.stringify(sudoProfiles);
      if (nextSudo !== persistedSudo) {
        await this.ctx.kv.set(sudoKey, sudoProfiles);
        persistedSudo = nextSudo;
      }
      if (includeManaged) {
        const managed = [...this.managed];
        const nextManaged = JSON.stringify(managed);
        if (nextManaged !== persistedManaged) {
          await this.ctx.kv.set(MANAGED_KEY, managed);
          persistedManaged = nextManaged;
        }
      }
    };
    const owned = await this.ctx.hosts.listOwned();
    const current = new Map(owned.map((host) => [host.id, host]));
    const liveProfiles = new Set<string>();

    for (const profile of profiles) {
      if (!validProfileId(profile.id)) {
        throw new BridgeError("INVALID_PROFILE", "服务器档案标识无效", 400);
      }
      liveProfiles.add(profile.id);
      const metadata = await this.bridge.metadata(profile.id);
      let stored = current.get(mapping[profile.id]);
      if (!stored || !managedRecord(stored, profile.id)) {
        stored = owned.find((host) => managedRecord(host, profile.id));
      }
      const input: PluginHostCreateInput = {
        name:
          typeof profile.label === "string" && profile.label
            ? profile.label
            : "服务器",
        ip: metadata.host,
        port: metadata.port,
        username: metadata.username,
        authType: AUTH_TYPE,
        connectionType: "ssh",
        notes: marker(profile.id),
        enableSsh: true,
        // Inventory reads must not create remote sessions before the user connects.
        statusCheckEnabled: false,
        sudoPassword: metadata.has_sudo_password
          ? `${SECRET_SCHEME}://${profile.id}/sudo`
          : null,
      };

      if (stored) {
        const changed =
          stored.name !== input.name ||
          stored.ip !== input.ip ||
          stored.port !== input.port ||
          stored.username !== input.username ||
          mapping[profile.id] !== stored.id ||
          Boolean(sudoProfiles[profile.id]) !== metadata.has_sudo_password ||
          !stored.enableSsh;
        if (changed) {
          const updated = await this.ctx.hosts.update(stored.id, input);
          if (!updated)
            throw new BridgeError("SYNC_FAILED", "服务器档案无法同步");
        }
        mapping[profile.id] = stored.id;
      } else {
        const created = await this.ctx.hosts.create(input);
        mapping[profile.id] = created.id;
      }
      this.managed.add(mapping[profile.id]);
      if (metadata.has_sudo_password) sudoProfiles[profile.id] = true;
      else delete sudoProfiles[profile.id];
      // Persist each completed association; a retry cannot duplicate prior hosts.
      await persist(true);
    }

    for (const [profileId, id] of Object.entries(mapping)) {
      if (liveProfiles.has(profileId)) continue;
      const stored = current.get(id);
      if (stored && managedRecord(stored, profileId) && stored.enableSsh) {
        // Keep an existing terminal alive; the authentication provider denies new use.
        await this.ctx.hosts.update(id, {
          enableSsh: false,
          sudoPassword: null,
        });
      }
      delete mapping[profileId];
      delete sudoProfiles[profileId];
    }
    await persist(false);
    return { ...mapping };
  }

  registerSecretResolver(): void {
    this.ctx.credentials.registerSecretResolver(
      SECRET_SCHEME,
      async (userId, reference) => {
        const match = /^local-linux-manager:\/\/([a-f0-9]{16})\/sudo$/.exec(
          reference,
        );
        if (
          !match ||
          this.ctx.currentActor() !== userId ||
          !(await this.ctx.desktop.local.available()) ||
          !(await this.ctx.rbac.hasFor(userId, "use"))
        ) {
          throw new BridgeError("FORBIDDEN", "无法使用这项本机认证信息", 403);
        }
        const mapping = await this.mapping(userId);
        const hostId = mapping[match[1]];
        const host = hostId ? await this.ctx.hosts.get(hostId) : null;
        if (!host || host.userId !== userId || host.authType !== AUTH_TYPE) {
          throw new BridgeError("FORBIDDEN", "无法使用这项本机认证信息", 403);
        }
        if ((await this.bridge.taskState()).busy) {
          throw new BridgeError(
            "BUSY",
            "管理任务正在执行，请等待当前任务完成",
            409,
          );
        }
        const authentication = await this.bridge.authentication(match[1]);
        if (
          address(authentication.host) !== address(host.ip) ||
          authentication.port !== host.port ||
          authentication.username !== host.username
        ) {
          throw new BridgeError(
            "AUTH_UNAVAILABLE",
            "服务器档案已变化，请刷新后重新连接",
            403,
          );
        }
        return authentication.sudo_password ?? "";
      },
    );
  }

  authenticationProvider(): PluginSshAuthProvider {
    return {
      type: AUTH_TYPE,
      labelKey: "auth.label",
      descriptionKey: "auth.description",
      credentialType: false,
      quickConnect: false,
      needsUserInteraction: false,
      requiresSecret: false,
      supportsBackground: true,
      prepare: async (config, host, env) => {
        try {
          if (!(await this.ctx.rbac.hasFor(env.userId, "use"))) {
            return {
              status: "error",
              code: "access-denied",
              message: "没有本机服务器管理权限",
            };
          }
          const profileId = await this.profileForHost(env.userId, env.hostId);
          if (
            !profileId ||
            host.userId !== env.userId ||
            host.id !== env.hostId
          ) {
            return {
              status: "error",
              code: "access-denied",
              message: "此连接不属于本机服务器档案",
            };
          }
          const authentication = await this.bridge.authentication(profileId);
          if (
            address(authentication.host) !== address(host.ip) ||
            authentication.port !== host.port ||
            authentication.username !== host.username
          ) {
            return {
              status: "error",
              code: "access-denied",
              message: "服务器档案已变化，请刷新后重新连接",
            };
          }
          if (
            !authentication.private_key &&
            authentication.password === undefined
          ) {
            return {
              status: "error",
              code: "missing-secret",
              message: "请先在本机服务器页面填写登录信息",
            };
          }
          config.username = authentication.username;
          if (authentication.private_key) {
            config.privateKey = authentication.private_key;
            if (authentication.passphrase)
              config.passphrase = authentication.passphrase;
          } else {
            config.password = authentication.password;
          }
          // Core retains its hostVerifier; a plugin must never trust a host itself.
          return { status: "ready" };
        } catch {
          return {
            status: "error",
            code: "missing-secret",
            message: "请先在本机服务器页面完成连接与身份核验",
          };
        }
      },
    };
  }
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type {
  PluginContext,
  PluginHostRecord,
} from "@termix-ssh/plugin-sdk/backend";
import {
  bridgeConfiguration,
  LocalBridge,
  type BridgeConfiguration,
} from "../../src/backend/bridge.js";
import {
  AUTH_TYPE,
  LocalHosts,
  SECRET_SCHEME,
} from "../../src/backend/hosts.js";
import {
  activate,
  createRpcHandler,
  parseRpc,
  RPC_METHODS,
} from "../../src/backend/index.js";

const PROFILE = "0123456789abcdef";
const OTHER_PROFILE = "fedcba9876543210";
const USER = "local-owner";
const CONFIG: BridgeConfiguration = {
  url: "http://127.0.0.1:43121",
  token: "test-rpc",
  authToken: "test-auth",
};
const METADATA = {
  profile_id: PROFILE,
  host: "server.invalid",
  port: 22,
  username: "test-account",
  auth: "password",
  trusted: true,
  has_sudo_password: true,
};
const PROFILES = {
  profiles: [{ id: PROFILE, label: "测试服务器", port: 22, auth: "password" }],
};

function result(value: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, result: value }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function harness() {
  const stored = new Map<string, unknown>();
  const records = new Map<number, PluginHostRecord>();
  let nextId = 1;
  const fetch = vi.fn(async (url: string, options?: { body?: string }) => {
    const body = JSON.parse(options?.body ?? "{}");
    if (url.endsWith("/auth")) {
      if (body.profile_id !== PROFILE)
        return new Response(
          JSON.stringify({
            ok: false,
            error: { code: "PROFILE_NOT_FOUND", message: "档案不存在" },
          }),
          { status: 400 },
        );
      return result(
        body.metadata_only
          ? METADATA
          : {
              ...METADATA,
              password: "test-value-never-persist",
              sudo_password: "test-sudo-never-persist",
              known_hosts: "not-for-the-renderer",
            },
      );
    }
    if (body.method === "tasks.state") return result({ busy: false });
    if (body.method === "profiles.list" || body.method === "bootstrap")
      return result(PROFILES);
    return result({ saved: true });
  });
  const ctx = {
    fetch,
    currentActor: () => USER,
    registry: { provide: vi.fn() },
    kv: {
      get: vi.fn(async (key: string) =>
        structuredClone(stored.get(key) ?? null),
      ),
      set: vi.fn(async (key: string, value: unknown) => {
        stored.set(key, structuredClone(value));
      }),
    },
    desktop: { local: { available: vi.fn(async () => true) } },
    rbac: { has: vi.fn(async () => true), hasFor: vi.fn(async () => true) },
    hosts: {
      get: vi.fn(async (id: number) => records.get(id) ?? null),
      listOwned: vi.fn(async () =>
        [...records.values()].map((record) => structuredClone(record)),
      ),
      create: vi.fn(async (input: Record<string, unknown>) => {
        const host = {
          ...input,
          id: nextId++,
          userId: USER,
        } as unknown as PluginHostRecord;
        records.set(host.id, host);
        return host;
      }),
      update: vi.fn(async (id: number, patch: Record<string, unknown>) => {
        const host = records.get(id);
        if (!host) return null;
        const updated = { ...host, ...patch } as PluginHostRecord;
        records.set(id, updated);
        return updated;
      }),
      locks: { provide: vi.fn(() => () => {}) },
      connectPolicy: { provide: vi.fn(() => () => {}) },
    },
    auth: { registerSshAuthProvider: vi.fn() },
    credentials: { registerSecretResolver: vi.fn() },
    http: { router: vi.fn(() => ({ post: vi.fn() })) },
  } as unknown as PluginContext;
  const bridge = new LocalBridge(ctx, CONFIG);
  const hosts = new LocalHosts(ctx, bridge);
  return { ctx, fetch, bridge, hosts, stored, records };
}

function response() {
  return {
    code: 200,
    body: undefined as unknown,
    status(code: number) {
      this.code = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
    setHeader: vi.fn(),
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("local bridge boundary", () => {
  it("only accepts an exact numeric loopback origin and separate tokens", () => {
    const env = {
      LM_BRIDGE_URL: CONFIG.url,
      LM_BRIDGE_TOKEN: CONFIG.token,
      LM_BRIDGE_AUTH_TOKEN: CONFIG.authToken,
    };
    expect(bridgeConfiguration(env)).toEqual(CONFIG);
    for (const url of [
      "https://127.0.0.1:43121",
      "http://localhost:43121",
      "http://service.invalid:43121",
      "http://127.0.0.1:43121/auth",
      "http://127.0.0.1:43121?x=1",
      "http://127.0.0.1:43121#rpc",
    ]) {
      expect(() =>
        bridgeConfiguration({ ...env, LM_BRIDGE_URL: url }),
      ).toThrow();
    }
    expect(() =>
      bridgeConfiguration({ ...env, LM_BRIDGE_AUTH_TOKEN: CONFIG.token }),
    ).toThrow();
  });

  it("uses the authentication token only for private authentication calls", async () => {
    const h = harness();
    await h.bridge.rpc("tasks.state");
    const metadata = await h.bridge.metadata(PROFILE);
    await h.bridge.authentication(PROFILE);
    const options = h.fetch.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    expect(options[0].headers).toMatchObject({
      Authorization: "Bearer test-rpc",
    });
    expect(options[1].headers).toMatchObject({
      Authorization: "Bearer test-auth",
    });
    expect(options[2].headers).toMatchObject({
      Authorization: "Bearer test-auth",
    });
    expect(options[0].timeoutMs).toBe(120_000);
    expect(options[1].timeoutMs).toBe(30_000);
    expect(options[2].timeoutMs).toBe(30_000);
    expect(
      options.every(
        (item) => JSON.stringify(item.allowPrivateHosts) === '["127.0.0.1"]',
      ),
    ).toBe(true);
    expect(metadata).not.toHaveProperty("password");
    expect(metadata).not.toHaveProperty("known_hosts");
    expect(JSON.parse(String(options[1].body))).toMatchObject({
      metadata_only: true,
    });
  });

  it("reads fresh lightweight safety checks without changing the full status API", async () => {
    const h = harness();
    h.fetch
      .mockResolvedValueOnce(result({ busy: false }))
      .mockResolvedValueOnce(result({ busy: true }))
      .mockResolvedValueOnce(
        result({
          busy: false,
          job: { result: { report: "fixture full result" } },
        }),
      );
    expect((await h.bridge.taskState()).busy).toBe(false);
    expect((await h.bridge.taskState()).busy).toBe(true);
    expect(await h.bridge.rpc("tasks.state")).toEqual({
      busy: false,
      job: { result: { report: "fixture full result" } },
    });
    expect(
      h.fetch.mock.calls.map((call) => JSON.parse(call[1]!.body!)),
    ).toEqual([
      { method: "tasks.state", params: { summary: true } },
      { method: "tasks.state", params: { summary: true } },
      { method: "tasks.state", params: {} },
    ]);
    h.fetch.mockRejectedValueOnce(new Error("fixture disconnected"));
    await expect(h.bridge.taskState()).rejects.toThrow("本机业务服务暂不可用");
  });

  it("never returns raw transport errors or authentication failures", async () => {
    const ctx = {
      fetch: vi.fn(async () => {
        throw new Error("private raw test-token and test-path");
      }),
    } as unknown as PluginContext;
    await expect(new LocalBridge(ctx, CONFIG).rpc("bootstrap")).rejects.toThrow(
      "本机业务服务暂不可用",
    );
    const authCtx = {
      fetch: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              ok: false,
              error: { code: "SECRET", message: "private raw test-password" },
            }),
            { status: 403 },
          ),
      ),
    } as unknown as PluginContext;
    await expect(
      new LocalBridge(authCtx, CONFIG).authentication(PROFILE),
    ).rejects.toThrow("请先在本机服务器页面完成连接与身份核验");
  });
});

describe("profile mirrors and authentication", () => {
  it("keeps a stable host id across retries, concurrent refreshes and plugin restarts", async () => {
    const h = harness();
    await h.hosts.initialize();
    const [first, second] = await Promise.all([
      h.hosts.sync(PROFILES),
      h.hosts.sync(PROFILES),
    ]);
    expect(first).toEqual(second);
    expect(h.ctx.hosts.create).toHaveBeenCalledTimes(1);
    const restarted = new LocalHosts(h.ctx, h.bridge);
    await restarted.initialize();
    expect(await restarted.sync(PROFILES)).toEqual(first);
    expect(h.ctx.hosts.create).toHaveBeenCalledTimes(1);
    const persisted = JSON.stringify([...h.stored, ...h.records]);
    expect(persisted).not.toContain("test-value-never-persist");
    expect(persisted).not.toContain("test-sudo-never-persist");
    expect(persisted).not.toContain("not-for-the-renderer");
    expect([...h.records.values()][0]).toMatchObject({
      authType: AUTH_TYPE,
      statusCheckEnabled: false,
      sudoPassword: `${SECRET_SCHEME}://${PROFILE}/sudo`,
    });
  });

  it("recovers an association from its ownership marker without creating another host", async () => {
    const h = harness();
    const mapping = await h.hosts.sync(PROFILES);
    h.stored.clear();
    expect(await new LocalHosts(h.ctx, h.bridge).sync(PROFILES)).toEqual(
      mapping,
    );
    expect(h.ctx.hosts.create).toHaveBeenCalledTimes(1);
  });

  it("reads fresh metadata without rewriting unchanged host associations", async () => {
    const h = harness();
    await h.hosts.initialize();
    const mapping = await h.hosts.sync(PROFILES);
    expect(h.ctx.kv.set).toHaveBeenCalledTimes(3);
    vi.mocked(h.ctx.kv.set).mockClear();
    h.fetch.mockClear();
    expect(await h.hosts.sync(PROFILES)).toEqual(mapping);
    expect(await h.hosts.sync(PROFILES)).toEqual(mapping);
    expect(h.fetch).toHaveBeenCalledTimes(2);
    expect(h.ctx.hosts.listOwned).toHaveBeenCalledTimes(3);
    expect(h.ctx.hosts.update).not.toHaveBeenCalled();
    expect(h.ctx.kv.set).not.toHaveBeenCalled();
  });

  it("persists only changed sudo associations while still updating fresh target metadata", async () => {
    const h = harness();
    const mapping = await h.hosts.sync(PROFILES);
    vi.mocked(h.ctx.kv.set).mockClear();
    h.fetch.mockImplementation(async () =>
      result({
        ...METADATA,
        host: "changed.invalid",
        has_sudo_password: false,
      }),
    );
    expect(await h.hosts.sync(PROFILES)).toEqual(mapping);
    expect(h.ctx.hosts.update).toHaveBeenCalledTimes(1);
    expect(h.records.get(mapping[PROFILE])).toMatchObject({
      ip: "changed.invalid",
      sudoPassword: null,
    });
    expect(vi.mocked(h.ctx.kv.set).mock.calls).toEqual([
      [`profile-sudo:v1:${USER}`, {}],
    ]);
    vi.mocked(h.ctx.kv.set).mockClear();
    await h.hosts.sync({ profiles: [] });
    expect(vi.mocked(h.ctx.kv.set).mock.calls).toEqual([
      [`profile-hosts:v1:${USER}`, {}],
    ]);
    expect(h.records.get(mapping[PROFILE])).toMatchObject({ enableSsh: false });
    expect(h.stored.get("managed-hosts:v1")).toEqual([mapping[PROFILE]]);
  });

  it.each([
    `profile-hosts:v1:${USER}`,
    `profile-sudo:v1:${USER}`,
    "managed-hosts:v1",
  ])(
    "retries an uncommitted %s write without duplicating the native host",
    async (key) => {
      const h = harness();
      const set = vi.mocked(h.ctx.kv.set);
      const originalSet = set.getMockImplementation()!;
      let failed = false;
      set.mockImplementation(async (nextKey, value) => {
        if (nextKey === key && !failed) {
          failed = true;
          throw new Error("fixture write failed");
        }
        return originalSet(nextKey, value);
      });
      await expect(h.hosts.sync(PROFILES)).rejects.toThrow(
        "fixture write failed",
      );
      expect(failed).toBe(true);
      expect(await h.hosts.sync(PROFILES)).toEqual({ [PROFILE]: 1 });
      expect(h.ctx.hosts.create).toHaveBeenCalledTimes(1);
      expect(h.stored.get(`profile-hosts:v1:${USER}`)).toEqual({
        [PROFILE]: 1,
      });
      expect(h.stored.get(`profile-sudo:v1:${USER}`)).toEqual({
        [PROFILE]: true,
      });
      expect(h.stored.get("managed-hosts:v1")).toEqual([1]);
      expect(
        set.mock.calls.filter(([nextKey]) => nextKey === key),
      ).toHaveLength(2);
      set.mockClear();
      await h.hosts.sync(PROFILES);
      expect(set).not.toHaveBeenCalled();
    },
  );

  it("commits each completed association before reading the next profile", async () => {
    const h = harness();
    const fetch = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url, options) => {
      const body = JSON.parse(options?.body ?? "{}");
      if (body.profile_id === OTHER_PROFILE) {
        expect(h.stored.get(`profile-hosts:v1:${USER}`)).toEqual({
          [PROFILE]: 1,
        });
        expect(h.stored.get(`profile-sudo:v1:${USER}`)).toEqual({
          [PROFILE]: true,
        });
        expect(h.stored.get("managed-hosts:v1")).toEqual([1]);
        throw new Error("fixture metadata failed");
      }
      return fetch(url, options);
    });
    await expect(
      h.hosts.sync({
        profiles: [
          ...PROFILES.profiles,
          { ...PROFILES.profiles[0], id: OTHER_PROFILE },
        ],
      }),
    ).rejects.toThrow("本机业务服务暂不可用");
    expect(await h.hosts.sync(PROFILES)).toEqual({ [PROFILE]: 1 });
    expect(h.ctx.hosts.create).toHaveBeenCalledTimes(1);
    expect(h.ctx.kv.set).toHaveBeenCalledTimes(3);
  });

  it("rechecks persisted associations after external changes and queued write failures", async () => {
    const h = harness();
    await h.hosts.sync(PROFILES);
    h.stored.delete(`profile-hosts:v1:${USER}`);
    h.stored.delete("managed-hosts:v1");
    const set = vi.mocked(h.ctx.kv.set);
    const originalSet = set.getMockImplementation()!;
    let failed = false;
    set.mockImplementation(async (key, value) => {
      if (key === "managed-hosts:v1" && !failed) {
        failed = true;
        throw new Error("fixture managed write failed");
      }
      return originalSet(key, value);
    });
    const outcomes = await Promise.allSettled([
      h.hosts.sync(PROFILES),
      h.hosts.sync(PROFILES),
    ]);
    expect(outcomes.map((outcome) => outcome.status)).toEqual([
      "rejected",
      "fulfilled",
    ]);
    expect(h.stored.get(`profile-hosts:v1:${USER}`)).toEqual({ [PROFILE]: 1 });
    expect(h.stored.get("managed-hosts:v1")).toEqual([1]);
    expect(h.ctx.hosts.create).toHaveBeenCalledTimes(1);
  });

  it("only fills in-memory SSH authentication for the matching owner and unchanged target", async () => {
    const h = harness();
    const mapping = await h.hosts.sync(PROFILES);
    const id = mapping[PROFILE];
    const record = h.records.get(id)!;
    const provider = h.hosts.authenticationProvider();
    const verifier = () => false;
    const config: Record<string, unknown> = { hostVerifier: verifier };
    const env = {
      userId: USER,
      hostId: id,
      client: {},
      purpose: "terminal",
      interactive: true,
      log: vi.fn(),
    };
    expect(await provider.prepare(config, { ...record }, env)).toEqual({
      status: "ready",
    });
    expect(config.password).toBe("test-value-never-persist");
    expect(config.hostVerifier).toBe(verifier);
    expect(JSON.stringify([...h.stored, ...h.records])).not.toContain(
      "test-value-never-persist",
    );
    expect(
      (await provider.prepare({}, { ...record, ip: "different.invalid" }, env))
        .status,
    ).toBe("error");
    expect(
      (
        await provider.prepare(
          {},
          { ...record },
          { ...env, userId: "another-user" },
        )
      ).status,
    ).toBe("error");
    vi.mocked(h.ctx.rbac.hasFor).mockResolvedValue(false);
    expect(await provider.prepare({}, { ...record }, env)).toMatchObject({
      status: "error",
      code: "access-denied",
    });
  });

  it("disables stale mirrors without ending an existing terminal or deleting another host", async () => {
    const h = harness();
    const mapping = await h.hosts.sync(PROFILES);
    expect(await h.hosts.sync({ profiles: [] })).toEqual({});
    expect(h.records.get(mapping[PROFILE])?.enableSsh).toBe(false);
    expect(await h.hosts.profileForHost(USER, mapping[PROFILE])).toBeNull();
  });

  it("rejects an invalid or absent source profile before creating a mirror", async () => {
    const h = harness();
    await expect(
      h.hosts.sync({
        profiles: [{ ...PROFILES.profiles[0], id: OTHER_PROFILE }],
      }),
    ).rejects.toThrow();
    expect(h.ctx.hosts.create).not.toHaveBeenCalled();
  });

  it("resolves an existing sudo password only for the owner and persists only its reference", async () => {
    const h = harness();
    await h.hosts.sync(PROFILES);
    h.hosts.registerSecretResolver();
    const [scheme, resolve] = vi.mocked(
      h.ctx.credentials.registerSecretResolver,
    ).mock.calls[0];
    const reference = `${SECRET_SCHEME}://${PROFILE}/sudo`;
    expect(scheme).toBe(SECRET_SCHEME);
    expect(await resolve(USER, reference)).toBe("test-sudo-never-persist");
    expect(JSON.stringify([...h.stored, ...h.records])).not.toContain(
      "test-sudo-never-persist",
    );
    expect(JSON.parse(h.fetch.mock.calls.at(-1)![1]!.body!)).toEqual({
      profile_id: PROFILE,
    });
    await expect(resolve("another-user", reference)).rejects.toThrow(
      "无法使用这项本机认证信息",
    );
    await expect(
      resolve(USER, `${SECRET_SCHEME}://${OTHER_PROFILE}/sudo`),
    ).rejects.toThrow("无法使用这项本机认证信息");
    await expect(
      resolve(USER, `${SECRET_SCHEME}://${PROFILE}/password`),
    ).rejects.toThrow("无法使用这项本机认证信息");
  });

  it("does not resolve a sudo secret while a maintenance task is busy", async () => {
    const h = harness();
    await h.hosts.sync(PROFILES);
    h.hosts.registerSecretResolver();
    const resolve = vi.mocked(h.ctx.credentials.registerSecretResolver).mock
      .calls[0][1];
    h.fetch.mockClear();
    h.fetch.mockImplementation(async () => result({ busy: true }));
    await expect(
      resolve(USER, `${SECRET_SCHEME}://${PROFILE}/sudo`),
    ).rejects.toThrow("管理任务正在执行");
    expect(h.fetch.mock.calls.every((call) => !call[0].endsWith("/auth"))).toBe(
      true,
    );
  });

  it("removes a stale sudo reference when the original profile no longer has one", async () => {
    const h = harness();
    const mapping = await h.hosts.sync(PROFILES);
    h.fetch.mockImplementation(async () =>
      result({ ...METADATA, has_sudo_password: false }),
    );
    await h.hosts.sync(PROFILES);
    expect(h.records.get(mapping[PROFILE])).toMatchObject({
      sudoPassword: null,
    });
  });
});

describe("authenticated local RPC", () => {
  it("keeps every broker RPC available while exposing no authentication endpoint", () => {
    const service = readFileSync(
      new URL("../../../../linux_manager/desktop_service.py", import.meta.url),
      "utf8",
    );
    const declaration = service.match(
      /RPC_METHODS\s*=\s*frozenset\(\{([\s\S]*?)\}\)/,
    );
    expect(declaration).not.toBeNull();
    const methods = [...declaration![1].matchAll(/"([a-z._]+)"/g)].map(
      (match) => match[1],
    );
    expect(methods.length).toBeGreaterThan(30);
    expect(
      [...RPC_METHODS].filter((method) => !method.startsWith("termix.")).sort(),
    ).toEqual(methods.sort());
    expect(RPC_METHODS.has("auth")).toBe(false);
  });

  it("refuses arbitrary methods, auth forwarding and extra request keys", () => {
    for (const value of [
      { method: "auth", params: {} },
      { method: "/auth", params: {} },
      { method: "__proto__", params: {} },
      { method: "bootstrap", params: [], extra: true },
      { method: "bootstrap", auth: true },
    ]) {
      expect(() => parseRpc(value)).toThrow();
    }
    expect(parseRpc({ method: "bootstrap" })).toEqual({
      method: "bootstrap",
      params: {},
    });
  });

  it("only serves a permitted actor on the embedded loopback desktop", async () => {
    const h = harness();
    const handler = createRpcHandler(h.ctx, h.bridge, h.hosts);
    const denied = response();
    await handler(
      {
        body: { method: "bootstrap" },
        socket: { remoteAddress: "remote.invalid" },
      },
      denied,
    );
    expect(denied.code).toBe(403);
    expect(h.fetch).not.toHaveBeenCalled();
    vi.mocked(h.ctx.rbac.has).mockResolvedValue(false);
    const forbidden = response();
    await handler(
      { body: { method: "bootstrap" }, socket: { remoteAddress: "127.0.0.1" } },
      forbidden,
    );
    expect(forbidden.code).toBe(403);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated, non-desktop and authentication-forwarding requests before the broker", async () => {
    const request = {
      body: { method: "bootstrap" },
      socket: { remoteAddress: "127.0.0.1" },
    };
    const anonymous = harness();
    anonymous.ctx.currentActor = () => undefined;
    const anonymousResponse = response();
    await createRpcHandler(
      anonymous.ctx,
      anonymous.bridge,
      anonymous.hosts,
    )(request, anonymousResponse);
    expect(anonymousResponse.code).toBe(403);
    expect(anonymous.fetch).not.toHaveBeenCalled();
    const server = harness();
    vi.mocked(server.ctx.desktop.local.available).mockResolvedValue(false);
    const serverResponse = response();
    await createRpcHandler(
      server.ctx,
      server.bridge,
      server.hosts,
    )(request, serverResponse);
    expect(serverResponse.code).toBe(403);
    expect(server.fetch).not.toHaveBeenCalled();
    const local = harness();
    const authResponse = response();
    await createRpcHandler(
      local.ctx,
      local.bridge,
      local.hosts,
    )(
      { ...request, body: { method: "auth", params: { profile_id: PROFILE } } },
      authResponse,
    );
    expect(authResponse.code).toBe(400);
    expect(local.fetch).not.toHaveBeenCalled();
  });

  it("returns only the public bootstrap and numeric host associations", async () => {
    const h = harness();
    const res = response();
    await createRpcHandler(
      h.ctx,
      h.bridge,
      h.hosts,
    )({ body: { method: "bootstrap" }, socket: { remoteAddress: "::1" } }, res);
    expect(res.body).toEqual({
      ok: true,
      result: { ...PROFILES, termix_hosts: { [PROFILE]: 1 } },
    });
    expect(JSON.stringify(res.body)).not.toContain("test-value-never-persist");
    expect(JSON.stringify(res.body)).not.toContain("not-for-the-renderer");
  });

  it("forwards lightweight connection status during maintenance without syncing hosts or resolving credentials", async () => {
    const h = harness();
    h.fetch.mockImplementation(async () => result({ ...PROFILES, busy: true }));
    const res = response();
    await createRpcHandler(
      h.ctx,
      h.bridge,
      h.hosts,
    )(
      {
        body: { method: "connection.state" },
        socket: { remoteAddress: "127.0.0.1" },
      },
      res,
    );
    expect(res.code).toBe(200);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.fetch.mock.calls[0][1]!.body!).method).toBe(
      "connection.state",
    );
    expect(h.ctx.hosts.listOwned).not.toHaveBeenCalled();
    expect(h.ctx.hosts.create).not.toHaveBeenCalled();
  });

  it("reads only application metadata during maintenance without host or credential synchronization", async () => {
    const h = harness();
    const metadata = { name: "fixture application", version: "9.8.7-fixture" };
    h.fetch.mockImplementation(async (_url, options) =>
      result(
        JSON.parse(options?.body ?? "{}").method === "app.info"
          ? metadata
          : { busy: true },
      ),
    );
    const res = response();
    await createRpcHandler(
      h.ctx,
      h.bridge,
      h.hosts,
    )(
      { body: { method: "app.info" }, socket: { remoteAddress: "127.0.0.1" } },
      res,
    );
    expect(res.code).toBe(200);
    expect(res.body).toEqual({ ok: true, result: metadata });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.fetch.mock.calls[0][1]!.body!)).toEqual({
      method: "app.info",
      params: {},
    });
    expect(h.ctx.kv.get).not.toHaveBeenCalled();
    expect(h.ctx.hosts.listOwned).not.toHaveBeenCalled();
    expect(h.ctx.hosts.create).not.toHaveBeenCalled();
  });

  it.each(["anonymous", "remote", "non-desktop", "forbidden"])(
    "keeps the %s application metadata request behind the existing local permission guard",
    async (mode) => {
      const h = harness();
      if (mode === "anonymous") h.ctx.currentActor = () => undefined;
      if (mode === "non-desktop")
        vi.mocked(h.ctx.desktop.local.available).mockResolvedValue(false);
      if (mode === "forbidden")
        vi.mocked(h.ctx.rbac.has).mockResolvedValue(false);
      const res = response();
      await createRpcHandler(
        h.ctx,
        h.bridge,
        h.hosts,
      )(
        {
          body: { method: "app.info" },
          socket: {
            remoteAddress: mode === "remote" ? "remote.invalid" : "127.0.0.1",
          },
        },
        res,
      );
      expect(res.code).toBe(403);
      expect(h.fetch).not.toHaveBeenCalled();
    },
  );

  it("never resolves SSH secrets during repeated bootstrap refreshes", async () => {
    const h = harness();
    const handler = createRpcHandler(h.ctx, h.bridge, h.hosts);
    for (let count = 0; count < 3; count++) {
      await handler(
        {
          body: { method: "bootstrap" },
          socket: { remoteAddress: "127.0.0.1" },
        },
        response(),
      );
    }
    const metadataCalls = h.fetch.mock.calls.filter((call) =>
      call[0].endsWith("/auth"),
    );
    expect(metadataCalls).toHaveLength(3);
    expect(
      metadataCalls.every(
        (call) => JSON.parse(call[1]!.body!).metadata_only === true,
      ),
    ).toBe(true);
    expect(h.ctx.hosts.create).toHaveBeenCalledTimes(1);
  });

  it("opens the current public native host record without forwarding connection secrets", async () => {
    const h = harness();
    const res = response();
    await createRpcHandler(
      h.ctx,
      h.bridge,
      h.hosts,
    )(
      {
        body: { method: "termix.host", params: { profile_id: PROFILE } },
        socket: { remoteAddress: "127.0.0.1" },
      },
      res,
    );
    expect(res.body).toMatchObject({
      ok: true,
      result: { host: { id: 1, authType: AUTH_TYPE, userId: USER } },
    });
    expect(JSON.stringify(res.body)).not.toContain("test-value-never-persist");
    expect(JSON.stringify(res.body)).not.toContain("not-for-the-renderer");
    expect(
      h.fetch.mock.calls
        .filter((call) => call[0].endsWith("/auth"))
        .every((call) => JSON.parse(call[1]!.body!).metadata_only === true),
    ).toBe(true);
  });

  it("blocks another mutation while busy and still permits task status polling", async () => {
    const h = harness();
    h.fetch.mockImplementation(async () => result({ busy: true }));
    const handler = createRpcHandler(h.ctx, h.bridge, h.hosts);
    const blocked = response();
    await handler(
      {
        body: { method: "profiles.remove", params: { profile_id: PROFILE } },
        socket: { remoteAddress: "127.0.0.1" },
      },
      blocked,
    );
    expect(blocked.code).toBe(409);
    expect(h.fetch).toHaveBeenCalledTimes(1);
    const poll = response();
    await handler(
      {
        body: { method: "tasks.state" },
        socket: { remoteAddress: "127.0.0.1" },
      },
      poll,
    );
    expect(poll.body).toEqual({ ok: true, result: { busy: true } });
  });

  it("denies new generic connections when busy or when the broker cannot answer", async () => {
    const h = harness();
    vi.stubEnv("LM_BRIDGE_URL", CONFIG.url);
    vi.stubEnv("LM_BRIDGE_TOKEN", CONFIG.token);
    vi.stubEnv("LM_BRIDGE_AUTH_TOKEN", CONFIG.authToken);
    await activate(h.ctx);
    const provider = vi.mocked(h.ctx.hosts.connectPolicy.provide).mock
      .calls[0][0];
    const input = {
      userId: USER,
      hostId: 1,
      protocol: "ssh",
      purpose: "terminal",
      profile: "terminal",
      interactive: true,
      origin: "ssh-terminal",
    };
    expect(await provider.check(input)).toEqual({ decision: "allow" });
    h.fetch.mockImplementation(async () => result({ busy: true }));
    expect((await provider.check(input)).decision).toBe("deny");
    h.fetch.mockImplementation(async () => {
      throw new Error("not available");
    });
    expect((await provider.check(input)).decision).toBe("deny");
  });
});

describe("source application branding provider", () => {
  function brandingHarness() {
    vi.stubEnv("LM_BRIDGE_URL", CONFIG.url);
    vi.stubEnv("LM_BRIDGE_TOKEN", CONFIG.token);
    vi.stubEnv("LM_BRIDGE_AUTH_TOKEN", CONFIG.authToken);
    return harness();
  }
  function provider(h: ReturnType<typeof harness>) {
    const [key, value] = vi.mocked(h.ctx.registry.provide).mock.calls[0];
    expect(key).toBe("local-linux-manager.brandingProvider");
    return value as () => Promise<{
      appName: string;
      tagline: string;
      logo: null;
    }>;
  }

  it("declares its registry key and returns only source application metadata for the host title", async () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../manifest.json", import.meta.url), "utf8"),
    );
    expect(manifest.sandbox.registry).toEqual([
      "local-linux-manager.brandingProvider",
    ]);
    const h = brandingHarness();
    await activate(h.ctx);
    expect(h.fetch).not.toHaveBeenCalled();
    h.fetch.mockImplementation(async () =>
      result({ name: "fixture application", version: "9.8.7-fixture" }),
    );
    await expect(provider(h)()).resolves.toEqual({
      appName: "fixture application v9.8.7-fixture",
      tagline: "",
      logo: null,
    });
    expect(h.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(h.fetch.mock.calls[0][1]!.body!)).toEqual({
      method: "app.info",
      params: {},
    });
    expect(h.ctx.hosts.listOwned).not.toHaveBeenCalled();
    expect(h.ctx.hosts.create).not.toHaveBeenCalled();
  });

  it("registers before the first desktop readiness await so the host can consume branding during activation", async () => {
    const h = brandingHarness();
    let ready!: (value: boolean) => void;
    vi.mocked(h.ctx.desktop.local.available).mockImplementation(
      () =>
        new Promise((resolve) => {
          ready = resolve;
        }),
    );
    const activation = activate(h.ctx);
    expect(h.ctx.registry.provide).toHaveBeenCalledTimes(1);
    expect(h.ctx.auth.registerSshAuthProvider).not.toHaveBeenCalled();
    ready(true);
    await activation;
    expect(h.ctx.auth.registerSshAuthProvider).toHaveBeenCalledTimes(1);
  });

  it.each([
    null,
    { name: "", version: "9.8.7" },
    { name: "fixture", version: 987 },
  ])(
    "rejects invalid metadata so the host retains its existing safe branding fallback",
    async (metadata) => {
      const h = brandingHarness();
      await activate(h.ctx);
      h.fetch.mockImplementation(async () => result(metadata));
      await expect(provider(h)()).rejects.toMatchObject({
        code: "BRIDGE_UNAVAILABLE",
      });
    },
  );

  it("propagates only the sanitized bridge error to the host fallback on transport failure", async () => {
    const h = brandingHarness();
    await activate(h.ctx);
    h.fetch.mockRejectedValue(new Error("fixture private transport details"));
    await expect(provider(h)()).rejects.toMatchObject({
      code: "BRIDGE_UNAVAILABLE",
      message: "本机业务服务暂不可用",
    });
  });
});

import { describe, expect, it, vi } from "vitest";
import type { PluginApiClient } from "@termix-ssh/plugin-sdk/frontend";
import { createRpc, RpcError } from "../../src/frontend/api";
import {
  deploymentPreviewValues,
  deploymentRequest,
} from "../../src/frontend/deployment-model";
import { projectLabel, sortProjects } from "../../src/frontend/presentation";
import { clientModelChoices } from "../../src/frontend/client-models";

function client(post: ReturnType<typeof vi.fn>): PluginApiClient {
  return { post } as unknown as PluginApiClient;
}
describe("local RPC failures", () => {
  it("allows the original long inspection timeout and reports uncertain timeout results accurately", async () => {
    const post = vi
      .fn()
      .mockResolvedValue({ data: { ok: true, result: { projects: [] } } });
    await createRpc(client(post))("projects", {
      profile_id: "fixture-profile",
    });
    expect(post).toHaveBeenCalledWith(
      "/rpc",
      { method: "projects", params: { profile_id: "fixture-profile" } },
      { timeout: 180_000 },
    );
    post.mockRejectedValue({ code: "ECONNABORTED" });
    await expect(createRpc(client(post))("inspect")).rejects.toMatchObject({
      code: "WAIT_TIMEOUT",
      message: expect.stringContaining("先核对任务"),
    });
  });
  it("preserves actionable errors returned with HTTP 409 or 400", async () => {
    for (const [status, code, message] of [
      [409, "BUSY", "当前操作尚未结束。"],
      [400, "TRUST_REQUIRED", "请先核对服务器身份。"],
      [409, "PREVIEW_CHANGED", "请重新预览。"],
    ] as const) {
      const rpc = createRpc(
        client(
          vi.fn().mockRejectedValue({
            response: {
              status,
              data: { ok: false, error: { code, message } },
            },
          }),
        ),
      );
      await expect(rpc("inspect")).rejects.toMatchObject({ code, message });
    }
  });
  it("uses a safe message for transport failures and malformed server errors", async () => {
    const rpc = createRpc(
      client(
        vi.fn().mockRejectedValue({
          message: "untrusted internal detail",
          response: { data: { error: { message: "untrusted detail" } } },
        }),
      ),
    );
    await expect(rpc("inspect")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    try {
      await rpc("inspect");
    } catch (error) {
      expect((error as Error).message).not.toContain("untrusted");
    }
  });
  it("validates envelopes and sends the declared request shape", async () => {
    const post = vi
      .fn()
      .mockResolvedValue({ data: { ok: true, result: { profiles: [] } } });
    const rpc = createRpc(client(post));
    await expect(rpc("profiles.list", {})).resolves.toEqual({ profiles: [] });
    expect(post).toHaveBeenCalledWith(
      "/rpc",
      {
        method: "profiles.list",
        params: {},
      },
      undefined,
    );
    post.mockResolvedValue({ data: { ok: false, error: {} } });
    await expect(rpc("history")).rejects.toBeInstanceOf(RpcError);
  });
});
describe("deployment version contracts", () => {
  const original = {
    port: 31234,
    host: "fixture.invalid",
    version: "v1.2.3",
    version_policy: "keep",
    api_key: "fictional-form-key",
  };
  it("keeps the current version unless another policy is selected", () => {
    expect(deploymentPreviewValues(original, "keep")).toEqual({
      port: 31234,
      host: "fixture.invalid",
      api_key: "fictional-form-key",
      version_policy: "keep",
    });
    expect(deploymentPreviewValues(original, "latest")).not.toHaveProperty(
      "version",
    );
    expect(deploymentPreviewValues(original, "latest")).not.toHaveProperty(
      "version_policy",
    );
    expect(
      deploymentPreviewValues({ ...original, version: " v2.3.4 " }, "specific"),
    ).toMatchObject({ version: "v2.3.4" });
    expect(original.version_policy).toBe("keep");
  });
  it("submits the reviewed fingerprint without resending normalized or secret form data", () => {
    const result = deploymentRequest("cliproxyapi", {
      preview_id: "fixture-preview",
      fingerprint: "fixture-plan",
      version: "v2.3.4",
      action: "reconfigure",
      installed: true,
    });
    expect(result).toEqual({
      operation: "deploy",
      service: "cliproxyapi",
      version: "v2.3.4",
      preview_id: "fixture-preview",
      deployment_fingerprint: "fixture-plan",
    });
    expect(result).not.toHaveProperty("api_key");
    expect(result).not.toHaveProperty("host");
  });
});
describe("visible names and client model choices", () => {
  it("shows running and installed projects before uninstalled templates without changing source order", () => {
    const projects = [
      { id: "template", name: "模板", kind: "builtin", state: "not_installed" },
      { id: "stopped", name: "已安装", kind: "systemd", state: "inactive" },
      { id: "running-a", name: "运行A", kind: "systemd", state: "active" },
      { id: "running-b", name: "运行B", kind: "docker", state: "running" },
    ];
    expect(sortProjects(projects).map((project) => project.id)).toEqual([
      "running-a",
      "running-b",
      "stopped",
      "template",
    ]);
    expect(projects[0].id).toBe("template");
  });
  it("conceals arbitrary project names while retaining recognized product names", () => {
    expect(
      projectLabel({ name: "private-process", kind: "process" }, true, 2),
    ).toBe("外部项目 3");
    expect(
      projectLabel(
        { name: "private-process", kind: "process", product: "Hermes" },
        true,
      ),
    ).toBe("Hermes");
    expect(projectLabel({ name: "CLIProxyAPI", kind: "builtin" }, true)).toBe(
      "CLIProxyAPI",
    );
  });
  it("offers only Claude models to Claude Code and prefers GPT for other clients", () => {
    const models = ["other-chat", "gpt-fixture", "claude-fixture"];
    expect(clientModelChoices("claude", models)).toEqual({
      choices: ["claude-fixture"],
      preferred: "claude-fixture",
    });
    expect(clientModelChoices("codex", models).preferred).toBe("gpt-fixture");
    expect(clientModelChoices("claude", ["gpt-fixture"])).toEqual({
      choices: [],
      preferred: "",
    });
  });
});

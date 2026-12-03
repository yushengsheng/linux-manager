import type { DeploymentPlan, Values } from "./types";

export function deploymentRequest(
  service: string,
  plan: DeploymentPlan,
): Values {
  // The bridge owns the normalized, fingerprinted preview and its secret inputs.
  return {
    operation: "deploy",
    service,
    version: plan.version,
    preview_id: plan.preview_id,
    deployment_fingerprint: plan.fingerprint,
  };
}
export function deploymentPreviewValues(
  values: Values,
  versionMode: string,
): Values {
  const { version, version_policy: _, ...params } = values;
  if (versionMode === "keep") return { ...params, version_policy: "keep" };
  if (versionMode === "specific")
    return { ...params, version: String(version || "").trim() };
  return params;
}

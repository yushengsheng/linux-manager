// Prepared into the backend only; normal startup emits no benchmark records.
const enabled = ["1", "true"].includes(process.env.LM_RENDERER_BENCHMARK ?? "");
const plugins = new Set<string>(/* source-locked-plugins */ []);
const phases = new Set([
  "backend-module-loaded",
  "environment",
  "crypto",
  "database-dialect-import",
  "upgrade-backup",
  "ssl",
  "database-import",
  "database-initialize",
  "trusted-proxy",
  "core-migrations",
  "host-status",
  "desktop-user",
  "http-import",
  "http-ready",
  "known-permissions",
  "security",
  "operations-maintenance",
  "plugins-import",
  "plugins-initialize",
  "plugin-data-migrations",
  "backend-complete",
  "plugins-runtime",
  "plugins-choices",
  "plugins-revocations",
  "plugins-looks",
  "plugins-load",
  "plugins-seed",
  "plugins-install",
  "plugins-grants",
  "plugins-signers",
  "plugins-onboarding",
  "plugins-permissions",
  "plugins-activate-all",
  "plugins-persist",
  "plugin-activate",
  "plugin-flags",
  "plugin-spawn",
  "plugin-context",
  "plugin-init",
  "plugin-activate-rpc",
]);
const childPhases = new Set([
  "child-trust",
  "child-express-import",
  "child-table-import",
  "child-entry-import",
  "child-context",
  "child-activate",
  "child-gc",
]);

export const sourceBenchmarkEnabled = (): boolean => enabled;
export const sourceBenchmarkNow = (): number =>
  enabled ? performance.now() : 0;

function emit(name: string, durationMs?: number, plugin?: string): void {
  if (!enabled || (plugin !== undefined && !plugins.has(plugin))) return;
  try {
    console.log(
      "[source-backend-phase] " +
        JSON.stringify({
          name,
          elapsedMs: Math.round(performance.now()),
          ...(durationMs === undefined
            ? {}
            : { durationMs: Math.round(durationMs) }),
          ...(plugin === undefined ? {} : { plugin }),
        }),
    );
  } catch {}
}

export function sourceBenchmark(
  name: string,
  started?: number,
  plugin?: string,
): void {
  if (!enabled || !phases.has(name)) return;
  emit(
    name,
    started === undefined ? undefined : performance.now() - started,
    plugin,
  );
}

/** Child results can contain plugin-controlled values. Project fixed numeric fields only. */
export function sourceBenchmarkChild(result: unknown, plugin: string): void {
  if (!enabled || !plugins.has(plugin) || !result || typeof result !== "object")
    return;
  const metrics = (result as { sourceBenchmark?: unknown }).sourceBenchmark;
  if (!metrics || typeof metrics !== "object") return;
  for (const name of childPhases) {
    const duration = (metrics as Record<string, unknown>)[name];
    if (
      typeof duration === "number" &&
      Number.isFinite(duration) &&
      duration >= 0 &&
      duration <= 30_000
    ) {
      emit(name, duration, plugin);
    }
  }
}

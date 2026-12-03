import { getPluginStoreState } from "@/plugin-host/plugin-store";

/** Reads the shell's existing store; no plugin records cross the probe boundary. */
export function requiredPluginsReady(required: readonly string[]): boolean {
  const store = getPluginStoreState();
  return Boolean(
    store.loaded &&
    store.settled &&
    required.every((id) => store.records.get(id)?.summary.enabled === true) &&
    store.records.get("local-linux-manager")?.frontend === "active" &&
    [...store.records.values()].every(
      (record) =>
        !record.summary.enabled ||
        !record.summary.frontend ||
        (record.summary.contributes?.layouts?.length &&
          record.summary.id !== "local-linux-manager") ||
        record.frontend === "active",
    ),
  );
}

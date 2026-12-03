import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ProjectCatalog,
  ProjectCatalogState,
  Values,
  WorkspaceActions,
} from "./types";

export function useProjectCatalog(
  actions: WorkspaceActions,
  revision: number,
  active: boolean,
): ProjectCatalogState {
  const { profile, run, busy } = actions;
  const profileId = profile?.id;
  const connected = Boolean(profile?.connected);
  const [invalidation, setInvalidation] = useState(0);
  const currentProfileId = useRef(profileId);
  currentProfileId.current = profileId;
  const target = JSON.stringify([profileId, connected, revision, invalidation]);
  const lifecycle = useRef({ target, generation: 0 });
  if (lifecycle.current.target !== target)
    lifecycle.current = {
      target,
      generation: lifecycle.current.generation + 1,
    };
  const key = `${lifecycle.current.generation}:${target}`;
  const [snapshot, setSnapshot] = useState<{
    key: string;
    catalog: ProjectCatalog;
  } | null>(null);
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const currentKey = useRef(key);
  currentKey.current = key;
  const mounted = useRef(true);
  // run() can release its pending state before the mutation continuation commits.
  const pendingMutations = useRef(0);
  const [mutationCount, setMutationCount] = useState(0);
  const sequence = useRef(0);
  const lastAutomaticRead = useRef("");
  const inFlight = useRef<{
    key: string;
    promise: Promise<void>;
  } | null>(null);
  const invalidate = useCallback(() => {
    // A completed mutation owns public data for its server, even after leaving its view.
    if (profileId && mounted.current && currentProfileId.current === profileId)
      setInvalidation((value) => value + 1);
  }, [profileId]);
  const mutateDirectory = useCallback(
    async (method: "projects.register" | "projects.forget", params: Values) => {
      if (!profileId) return;
      pendingMutations.current += 1;
      if (mounted.current) setMutationCount((count) => count + 1);
      try {
        const result = await run(method, { ...params, profile_id: profileId });
        // Forget already refreshed after an unsuccessful response as well.
        if (result !== undefined || method === "projects.forget") invalidate();
        return result;
      } finally {
        pendingMutations.current -= 1;
        if (mounted.current) setMutationCount((count) => count - 1);
      }
    },
    [profileId, run, invalidate],
  );
  const registerDirectory = useCallback(
    (values: Values) => mutateDirectory("projects.register", values),
    [mutateDirectory],
  );
  const forgetDirectory = useCallback(
    (projectId: string) =>
      mutateDirectory("projects.forget", { project_id: projectId }),
    [mutateDirectory],
  );
  const load = useCallback((): Promise<void> => {
    if (!profileId || !mounted.current || currentKey.current !== key)
      return Promise.resolve();
    lastAutomaticRead.current = key;
    if (inFlight.current?.key === key) return inFlight.current.promise;
    const request = ++sequence.current;
    setLoadingKey(key);
    const promise = (async () => {
      try {
        const next = await run<ProjectCatalog>(
          connected ? "projects" : "projects.cached",
          { profile_id: profileId },
        );
        if (
          next &&
          mounted.current &&
          request === sequence.current &&
          currentKey.current === key
        )
          setSnapshot({
            key,
            catalog: { ...next, cached: !connected || next.cached === true },
          });
      } finally {
        if (request === sequence.current) {
          inFlight.current = null;
          if (mounted.current) setLoadingKey(null);
        }
      }
    })();
    inFlight.current = { key, promise };
    return promise;
  }, [profileId, connected, key, run]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!active) {
      if (snapshot?.key !== key) lastAutomaticRead.current = "";
      return;
    }
    if (
      !profileId ||
      busy ||
      pendingMutations.current > 0 ||
      lastAutomaticRead.current === key
    )
      return;
    void load();
  }, [active, profileId, key, busy, load, snapshot?.key, mutationCount]);
  return useMemo(
    () => ({
      catalog:
        snapshot?.key === key
          ? snapshot.catalog
          : { projects: [], cached: !connected },
      loading: loadingKey === key,
      load,
      registerDirectory,
      forgetDirectory,
    }),
    [
      snapshot,
      key,
      connected,
      loadingKey,
      load,
      registerDirectory,
      forgetDirectory,
    ],
  );
}

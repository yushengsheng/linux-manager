import { useCallback, useEffect, useRef, useState } from "react";
import { jobError, messageOf, type Rpc } from "./api";
import type { Bootstrap, ConnectionState, Job, Values } from "./types";

const JOB_METHODS = new Set(["tasks.submit", "security.plan", "oauth.start"]);

const INITIAL: Bootstrap = {
  version: "",
  profiles: [],
  selected_profile_id: null,
  busy: false,
  services: [],
  clients: [],
};

export function useWorkspace(rpc: Rpc) {
  const [bootstrap, setBootstrap] = useState(INITIAL);
  const [pendingRequests, setPendingRequests] = useState(0);
  const [message, setMessage] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [revision, setRevision] = useState(0);
  const refreshEpoch = useRef(0);
  const currentBootstrap = useRef(bootstrap);
  currentBootstrap.current = bootstrap;
  const currentJob = useRef(job);
  currentJob.current = job;
  const inFlightRequests = useRef(0);
  const reconciling = useRef(false);
  const connectionRead = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const observeConnectionState = useCallback(
    (
      next: ConnectionState,
      epoch: number,
      target: string | null,
      request: number,
    ) => {
      if (!mounted.current || request !== connectionRead.current) return;
      setBootstrap((current) => {
        if (
          epoch !== refreshEpoch.current ||
          request !== connectionRead.current ||
          current.selected_profile_id !== target
        )
          return current;
        const busy = typeof next.busy === "boolean" ? next.busy : current.busy;
        let changed = busy !== current.busy;
        const statuses = new Map(
          next.profiles.map((entry) => [entry.id, entry]),
        );
        const profiles = current.profiles.map((profile) => {
          const state = statuses.get(profile.id);
          if (
            !state ||
            (state.connected === profile.connected &&
              state.connection_state === profile.connection_state &&
              state.connection_message === profile.connection_message)
          )
            return profile;
          changed = true;
          return {
            ...profile,
            connected: state.connected,
            connection_state: state.connection_state,
            connection_message: state.connection_message,
          };
        });
        return changed ? { ...current, busy, profiles } : current;
      });
      const observedJob = next.job;
      if (observedJob?.state === "running") {
        setJob((current) =>
          epoch === refreshEpoch.current &&
          request === connectionRead.current &&
          currentBootstrap.current.selected_profile_id === target &&
          current?.job_id !== observedJob.job_id
            ? observedJob
            : current,
        );
      }
    },
    [],
  );
  const reconcileAfterReads = useCallback(async () => {
    const hasRunningJob = () => currentJob.current?.state === "running";
    if (
      reconciling.current ||
      !mounted.current ||
      inFlightRequests.current > 0 ||
      !currentBootstrap.current.busy ||
      hasRunningJob()
    )
      return;
    reconciling.current = true;
    const epoch = refreshEpoch.current;
    const target = currentBootstrap.current.selected_profile_id;
    const request = ++connectionRead.current;
    try {
      const next = await rpc<ConnectionState>("connection.state");
      if (inFlightRequests.current === 0 && !hasRunningJob())
        observeConnectionState(next, epoch, target, request);
    } catch {
      // Only a fresh authoritative status can release an observed backend lock.
    } finally {
      reconciling.current = false;
    }
  }, [rpc, observeConnectionState]);
  const refresh = useCallback(async () => {
    const epoch = ++refreshEpoch.current;
    try {
      const next = await rpc<Bootstrap>("bootstrap");
      if (epoch !== refreshEpoch.current) return;
      setBootstrap(next);
      setJob(next.job || null);
    } catch (error) {
      if (epoch === refreshEpoch.current) setMessage(messageOf(error));
    }
  }, [rpc]);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!bootstrap.version) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      const epoch = refreshEpoch.current;
      const target = currentBootstrap.current.selected_profile_id;
      const request = ++connectionRead.current;
      try {
        const next = await rpc<ConnectionState>("connection.state");
        if (stopped) return;
        observeConnectionState(next, epoch, target, request);
      } catch {
        // A status read must not dismiss a live terminal or replace a task result.
      }
      if (!stopped) timer = setTimeout(() => void poll(), 2000);
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [rpc, bootstrap.version, observeConnectionState]);

  useEffect(() => {
    if (!job || job.state !== "running") return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await rpc<Job>("tasks.poll", { job_id: job.job_id });
        if (stopped) return;
        setJob(next);
        if (next.state !== "running") {
          const result =
            next.result && typeof next.result === "object"
              ? (next.result as Values)
              : {};
          const warning =
            typeof result.warning === "string" ? result.warning : "";
          const planMessage =
            next.operation === "security.plan" &&
            typeof result.message === "string"
              ? result.message
              : "";
          setMessage(
            next.state === "succeeded"
              ? warning || planMessage || "任务已完成，操作记录已保存。"
              : next.state === "stopped"
                ? "已停止本机等待，请按原任务编号核对服务器结果。"
                : jobError(next),
          );
          await refresh();
          setRevision((value) => value + 1);
          return;
        }
      } catch (error) {
        if (!stopped) setMessage(messageOf(error));
      }
      if (!stopped) timer = setTimeout(() => void poll(), 700);
    };
    timer = setTimeout(() => void poll(), 500);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [job?.job_id, job?.state, rpc, refresh]);

  const run = useCallback(
    async <T>(method: string, params: Values = {}): Promise<T | undefined> => {
      inFlightRequests.current += 1;
      setPendingRequests((count) => count + 1);
      setMessage("");
      try {
        const result = await rpc<T>(method, params);
        if (JOB_METHODS.has(method)) {
          refreshEpoch.current += 1;
          const next = result as Job;
          setJob({ ...next, operation: next.operation || method });
          setBootstrap((current) => ({ ...current, busy: true }));
        }
        return result;
      } catch (error) {
        if (JOB_METHODS.has(method)) await refresh();
        setMessage(messageOf(error));
        return undefined;
      } finally {
        inFlightRequests.current -= 1;
        setPendingRequests((count) => count - 1);
        if (inFlightRequests.current === 0 && !JOB_METHODS.has(method))
          void reconcileAfterReads();
      }
    },
    [rpc, refresh, reconcileAfterReads],
  );

  return {
    bootstrap,
    refresh,
    run,
    pending: pendingRequests > 0,
    message,
    setMessage,
    job,
    revision,
    bump: () => setRevision((value) => value + 1),
  };
}

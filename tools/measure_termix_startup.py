"""Measure the real source desktop against one reusable, empty test archive."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import time

BASE = Path(__file__).resolve().parents[1]
RUNTIME = BASE / ".runtime"
FIXTURE_RECORD = RUNTIME / "startup-benchmark-fixture.json"
REPORT = RUNTIME / "startup-benchmark.json"
SMOKE_TOOL = BASE / "tools/check_termix_renderer.py"
PHASES = ("warmup", "baseline", "optimized")
FIXTURE_MARKER = {"kind": "startup-benchmark", "version": 1}


def load_json(path):
    if path.is_symlink():
        raise ValueError("symlink-refused")
    with path.open() as stream:
        return json.loads(stream.read(1_048_577))


def existing_fixture():
    record = load_json(FIXTURE_RECORD)
    if not isinstance(record, dict):
        raise ValueError("invalid-fixture-record")
    name = record.get("folder")
    if (record.get("kind") != "startup-benchmark" or not isinstance(name, str)
            or Path(name).name != name or not name.startswith("renderer-smoke-")):
        raise ValueError("invalid-fixture-record")
    folder = RUNTIME / name
    if folder.is_symlink() or folder.resolve().parent != RUNTIME.resolve() or not folder.is_dir():
        raise ValueError("invalid-fixture-folder")
    if load_json(folder / "benchmark.json") != FIXTURE_MARKER:
        raise ValueError("invalid-fixture-marker")
    marker = load_json(folder / "fixture.json")
    if (not isinstance(marker, dict) or marker.get("kind") != "renderer-smoke"
            or type(marker.get("parent_pid")) is not int):
        raise ValueError("invalid-worker-marker")
    return folder


def ready(status):
    return (status.get("workspaceVisible") is True and status.get("workspaceReady") is True
            and status.get("requiredPluginsReady") is True and status.get("devToolsOpen") is False
            and status.get("startupFailures") == 0 and status.get("onboardingVisible") is not True)


def source_builds(folder):
    """Extract only the build helper's fixed scalar contract, never raw logs."""
    result = []
    path = folder / "archive/termix/startup.log"
    if path.is_symlink() or not path.is_file():
        return result
    with path.open(errors="replace") as stream:
        for line in stream:
            match = re.search(r"\[source-build\]\s*(\{[^\r\n]*\})", line[:65536])
            if not match:
                continue
            try:
                entry = json.loads(match[1])
            except ValueError:
                continue
            if not isinstance(entry, dict):
                continue
            elapsed = entry.get("elapsedMs")
            if (entry.get("component") in {"sdk", "backend", "frame", "frontend", "plugins"}
                    and entry.get("status") in {"hit", "built"}
                    and type(elapsed) is int and 0 <= elapsed <= 3_600_000):
                result.append({"component": entry["component"], "status": entry["status"], "elapsedMs": elapsed})
    return result[-16:]


def safe_result(value):
    if not isinstance(value, dict) or value.get("phase") not in PHASES:
        return None
    result = {"phase": value["phase"], "ok": value.get("ok") is True}
    for name in ("elapsedMs",):
        if type(value.get(name)) is int and 0 <= value[name] <= 180_000:
            result[name] = value[name]
    if type(value.get("ownedProcessesStopped")) is bool:
        result["ownedProcessesStopped"] = value["ownedProcessesStopped"]
    if value.get("code") in {"WORKSPACE_READY", "RENDERER_TIMEOUT", "DESKTOP_EXITED", "LOCAL_PREFLIGHT_FAILED", "EXISTING_INSTANCE", "FIXTURE_EXISTS", "CLEANUP_INCOMPLETE", "INTERACTION_FAILED"}:
        result["code"] = value["code"]
    if isinstance(value.get("builds"), list):
        result["builds"] = [entry for entry in value["builds"]
                           if isinstance(entry, dict) and set(entry) == {"component", "status", "elapsedMs"}
                           and entry["component"] in {"sdk", "backend", "frame", "frontend", "plugins"}
                           and entry["status"] in {"hit", "built"}
                           and type(entry["elapsedMs"]) is int and 0 <= entry["elapsedMs"] <= 3_600_000]
    resources = value.get("resources")
    if (isinstance(resources, dict) and set(resources) == {"process_count", "rss_kib"}
            and type(resources["process_count"]) is int and 0 <= resources["process_count"] <= 1000
            and type(resources["rss_kib"]) is int and 0 <= resources["rss_kib"] <= 1_000_000_000):
        result["resources"] = dict(resources)
    interactions = safe_interactions(value.get("interactions"))
    if interactions:
        result["interactions"] = interactions
    return result


def safe_interactions(value):
    if not isinstance(value, dict) or value.get("ok") is not True or not isinstance(value.get("samples"), list):
        return None
    samples = safe_interaction_samples(value["samples"], 15, {"projects", "deploy", "security", "clients", "history"})
    if samples is None:
        return None
    result = {"ok": True, "samples": samples}
    if "tabSamples" in value:
        tabs = safe_interaction_samples(value["tabSamples"], 6, {"settings", "workspace"})
        if tabs is None:
            return None
        result["tabSamples"] = tabs
    return result


def safe_interaction_samples(values, count, routes):
    if not isinstance(values, list) or len(values) != count:
        return None
    samples = []
    for entry in values:
        if (not isinstance(entry, dict) or entry.get("route") not in routes
                or type(entry.get("round")) is not int or not 0 <= entry["round"] <= 2):
            return None
        row = {"route": entry["route"], "round": entry["round"]}
        for key in ("paintMs", "readyMs", "requests", "longTasks", "longTaskMs", "maxFrameGapMs"):
            number = entry.get(key)
            if type(number) not in (int, float) or not 0 <= number <= 100000:
                return None
            row[key] = number
        samples.append(row)
    return samples


def resource_snapshot(snapshot, worker_pid):
    """Sum RSS for this fixture's descendants; shared pages may be counted twice."""
    owned = {worker_pid}
    while True:
        children = {item.pid for item in snapshot.values() if item.parent in owned}
        if children <= owned:
            break
        owned |= children
    child = subprocess.run(["/bin/ps", "-o", "pid=,rss=", "-p", ",".join(map(str, sorted(owned)))],
                           capture_output=True, text=True, timeout=3)
    rows = {}
    for line in child.stdout.splitlines():
        fields = line.split()
        if len(fields) == 2 and all(value.isdecimal() for value in fields):
            pid, rss = map(int, fields)
            if pid in owned:
                rows[pid] = rss
    if worker_pid not in rows:
        raise ValueError("fixture-resource-snapshot-unavailable")
    return {"process_count": len(rows), "rss_kib": sum(rows.values())}


def record_result(result, write_report):
    try:
        previous = load_json(REPORT)
    except (OSError, ValueError):
        previous = {}
    document = {}
    if isinstance(previous, dict):
        for phase in PHASES:
            item = safe_result(previous.get(phase))
            if item:
                document[phase] = item
    document[result["phase"]] = safe_result(result)
    write_report(REPORT, document)


def stop_worker(worker, owned, api):
    try:
        api["remember_children"](api["processes"](), worker, owned)
    except (OSError, subprocess.SubprocessError):
        pass
    try:
        return api["stop_owned"](worker, owned)
    except (OSError, subprocess.SubprocessError):
        if worker.poll() is None:
            worker.terminate()
            try:
                worker.wait(timeout=18)
            except subprocess.TimeoutExpired:
                worker.kill()
                worker.wait(timeout=2)
        return False


def measure(phase, api, *, interactions=False):
    write_report = api["write_report"]
    result = {"phase": phase, "ok": False, "code": "LOCAL_PREFLIGHT_FAILED"}
    if api["manager_exists"](api["processes"]()):
        result["code"] = "EXISTING_INSTANCE"
        return result
    api["check_environment"]()
    api["check_local_ports"]()
    if (BASE / ".runtime/termix/.env").exists():
        raise ValueError("upstream-env-refused")
    if phase == "warmup":
        if FIXTURE_RECORD.exists() or FIXTURE_RECORD.is_symlink():
            result["code"] = "FIXTURE_EXISTS"
            return result
        folder = Path(tempfile.mkdtemp(prefix="renderer-smoke-startup-", dir=RUNTIME))
        os.chmod(folder, 0o700)
        write_report(folder / "benchmark.json", FIXTURE_MARKER)
        write_report(folder / "fixture.json", {"kind": "renderer-smoke", "parent_pid": os.getpid()})
        write_report(FIXTURE_RECORD, {"kind": "startup-benchmark", "folder": folder.name})
    else:
        folder = existing_fixture()
    write_report(folder / "fixture.json", {"kind": "renderer-smoke", "parent_pid": os.getpid()})
    write_report(folder / "probe.json", {})
    allowed = {"PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
               "__CF_USER_TEXT_ENCODING", "DISPLAY", "XDG_RUNTIME_DIR"}
    environment = {key: value for key, value in os.environ.items() if key in allowed}
    environment.update(LM_RENDERER_PROBE_FILE=str(folder / "probe.json"), LM_RENDERER_SMOKE="true", LM_RENDERER_BENCHMARK="1")
    if interactions:
        environment["LM_RENDERER_INTERACTION"] = "1"
    owned = {}
    with (folder / f"worker-{phase}.log").open("wb") as log:
        os.chmod(log.name, 0o600)
        started = time.monotonic()
        worker = subprocess.Popen([sys.executable, str(SMOKE_TOOL), "--worker", str(folder)], cwd=BASE,
                                  env=environment, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                  start_new_session=True)
        try:
            result["code"] = "RENDERER_TIMEOUT"
            while time.monotonic() - started < 90:
                api["remember_children"](api["processes"](), worker, owned)
                try:
                    status = api["status_of"](load_json(folder / "probe.json"), details=False)
                except (OSError, ValueError):
                    status = {}
                if ready(status):
                    result.setdefault("elapsedMs", round((time.monotonic() - started) * 1000))
                    if interactions:
                        raw = load_json(folder / "probe.json").get("interactions")
                        if isinstance(raw, dict) and raw.get("ok") is False:
                            result["code"] = "INTERACTION_FAILED"
                            break
                        measured = safe_interactions(raw)
                        if not measured:
                            if worker.poll() is not None:
                                result["code"] = "DESKTOP_EXITED"
                                break
                            time.sleep(.15)
                            continue
                        result["interactions"] = measured
                    result.update(ok=True, code="WORKSPACE_READY")
                    if not interactions:
                        try:
                            result["resources"] = resource_snapshot(api["processes"](), worker.pid)
                        except (OSError, ValueError, subprocess.SubprocessError):
                            pass
                    break
                if worker.poll() is not None:
                    result["code"] = "DESKTOP_EXITED"
                    break
                time.sleep(.15)
            result.setdefault("elapsedMs", round((time.monotonic() - started) * 1000))
        finally:
            try:
                result["builds"] = source_builds(folder)
            except (OSError, ValueError):
                result["builds"] = []
            finally:
                result["ownedProcessesStopped"] = stop_worker(worker, owned, api)
            if not result["ownedProcessesStopped"]:
                result.update(ok=False, code="CLEANUP_INCOMPLETE")
    return result


def main():
    parser = argparse.ArgumentParser(description="使用同一空测试档案测量真实桌面启动时间")
    selection = parser.add_mutually_exclusive_group(required=True)
    selection.add_argument("--phase", choices=PHASES)
    selection.add_argument("--cleanup", action="store_true")
    parser.add_argument("--interactions", action="store_true", help="使用虚构断开档案测量五个工作台页面的切换")
    args = parser.parse_args()
    if args.interactions:
        global FIXTURE_RECORD, REPORT
        FIXTURE_RECORD = RUNTIME / "interaction-benchmark-fixture.json"
        REPORT = RUNTIME / "interaction-benchmark.json"
    RUNTIME.mkdir(exist_ok=True)
    api = runpy.run_path(str(SMOKE_TOOL))
    result = {"ok": False, "code": "LOCAL_PREFLIGHT_FAILED"}
    if args.phase:
        result["phase"] = args.phase
    try:
        with (RUNTIME / "startup-benchmark.lock").open("a") as lock:
            os.fchmod(lock.fileno(), 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if args.cleanup:
                if api["manager_exists"](api["processes"]()):
                    result["code"] = "EXISTING_INSTANCE"
                else:
                    folder = existing_fixture()
                    shutil.rmtree(folder)
                    FIXTURE_RECORD.unlink()
                    result = {"ok": True, "code": "TEST_FIXTURE_REMOVED"}
            else:
                result = measure(args.phase, api, interactions=args.interactions)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        pass
    if args.phase:
        record_result(result, api["write_report"])
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

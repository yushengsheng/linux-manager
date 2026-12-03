"""Smoke-test the real desktop renderer with an empty, isolated archive.

This invokes run_desktop and upstream electron/main.cjs, not a React fixture.
It refuses to start while another instance exists and only stops processes it
created. Probe output is reduced to non-sensitive status fields before saving.
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass
from functools import lru_cache
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from unittest import mock

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

from linux_manager import APP_NAME
from linux_manager.desktop import check_environment, check_local_ports, run_desktop
from linux_manager.desktop_service import LocalService
from linux_manager.models import Connection, Store


@dataclass(frozen=True)
class Process:
    pid: int
    parent: int
    group: int
    started: str
    command: str


def processes():
    result = subprocess.run(
        ["/bin/ps", "-ww", "-axo", "pid=,ppid=,pgid=,lstart=,command="],
        capture_output=True, text=True, errors="replace", timeout=3, check=True,
    )
    found = {}
    for line in result.stdout.splitlines():
        fields = line.strip().split(None, 8)
        if len(fields) != 9:
            continue
        try:
            item = Process(int(fields[0]), int(fields[1]), int(fields[2]),
                           " ".join(fields[3:8]), fields[8])
        except ValueError:
            continue
        found[item.pid] = item
    return found


def manager_exists(snapshot):
    """Inspect command lines locally; never include them in a report."""
    upstream = str(BASE / ".runtime/termix")
    source = str(BASE / "linux服务器管理.py")
    source_runner = str(BASE / "desktop/source-runner.mjs")
    for item in snapshot.values():
        command = item.command
        if item.pid == os.getpid():
            continue
        candidate = (upstream in command or source in command
                     or source_runner in command
                     or ("scripts/dev.mjs" in command and str(BASE) in command)
                     or f".app/Contents/MacOS/{APP_NAME}" in command)
        if not candidate:
            continue
        executable = subprocess.run(["/bin/ps", "-ww", "-p", str(item.pid), "-o", "comm="],
                                    capture_output=True, text=True, errors="replace", timeout=2).stdout.strip()
        if not executable:
            continue  # It exited between the snapshot and identity check.
        binary = Path(executable)
        if binary.name in {"node", "nodejs"} and source_runner in command:
            invocation = re.match(r"^(.+?)\s+['\"]?" + re.escape(source_runner) + r"['\"]?(?:\s|$)", command)
            if invocation:
                prefix = invocation[1].strip(" '\"")
                if prefix in {"node", "nodejs"} or (Path(prefix).is_absolute() and Path(prefix).resolve() == binary.resolve()):
                    return True
        if upstream in executable and "/Electron.app/" in executable:
            return True
        if binary.name in {"node", "nodejs", "npm"} and (
                upstream in command or ("scripts/dev.mjs" in command and str(BASE) in command)):
            return True
        if source in command and not any(flag in command for flag in ("--self-check", "--askpass")):
            # A shell discussing the path is not the Python application.
            prefix = command.split(source, 1)[0].strip(" '\"")
            if (re.fullmatch(r"[Pp]ython(?:\d+(?:\.\d+)*)?", binary.name)
                    and re.search(r"(?:^|/)[Pp]ython(?:\d+(?:\.\d+)*)?(?:\s+-\w+)*$", prefix)):
                return True
        if f".app/Contents/MacOS/{APP_NAME}" not in command:
            continue
        if not binary.is_absolute() or binary.name != APP_NAME or binary.parent.name != "MacOS":
            continue
        try:
            with (binary.parent.parent / "Info.plist").open("rb") as stream:
                if plistlib.load(stream).get("CFBundleIdentifier") == "local.linuxservermanager.desktop":
                    return True
        except (OSError, ValueError, plistlib.InvalidFileException):
            continue
    return False


def remember_children(snapshot, worker, owned):
    descendants = {worker.pid}
    while True:
        extra = {item.pid for item in snapshot.values() if item.parent in descendants}
        if extra <= descendants:
            break
        descendants |= extra
    for pid in descendants:
        item = snapshot.get(pid)
        if item is not None:
            owned[(item.pid, item.started)] = item.group


def stop_owned(worker, owned):
    if worker.poll() is None:
        worker.terminate()  # Let run_desktop close its own independent runner group.
        try:
            worker.wait(timeout=18)
        except subprocess.TimeoutExpired:
            pass
    # A crashed worker might not reach its finally block. A PID and its start
    # timestamp must still match before its recorded process group is touched.
    for escalation, wait in ((signal.SIGTERM, 2), (signal.SIGKILL, 1)):
        snapshot = processes()
        groups = {group for (pid, started), group in owned.items()
                  if group > 1 and pid in snapshot and snapshot[pid].started == started
                  and snapshot[pid].group == group}
        for group in groups:
            try:
                os.killpg(group, escalation)
            except ProcessLookupError:
                pass
        if not groups:
            break
        time.sleep(wait)
    try:
        worker.wait(timeout=2)
    except subprocess.TimeoutExpired:
        return False
    snapshot = processes()
    return not any(pid in snapshot and snapshot[pid].started == started for pid, started in owned)


@lru_cache(maxsize=1)
def diagnostic_contract():
    """Keep token whitelists in the diagnostic module as their single source."""
    source = (BASE / "desktop/renderer-diagnostics.cjs").read_text()
    found = {}
    for name in ("RESOURCE_TYPES", "BLOCKED_REASONS", "CORS_ERRORS", "NETWORK_PROBE_STAGES", "NETWORK_PROBE_REASONS"):
        match = re.search(r"const " + name + r" = new Set\((\[[\s\S]*?\])\);", source)
        values = json.loads(match[1]) if match else []
        found[name] = frozenset(value for value in values if isinstance(value, str))
    return found


def module_error_of(value):
    if not isinstance(value, dict) or not isinstance(value.get("message"), str):
        return None
    code, message = value.get("code"), value["message"]
    fixed = {
        "MODULE_FETCH_FAILED": "Failed to fetch dynamically imported module",
        "MODULE_IMPORT_UNRESOLVED": "Failed to resolve module import",
        "MODULE_MIME_TYPE": "Module response has an incompatible MIME type",
        "RESOURCE_POLICY_BLOCKED": "Content Security Policy blocked a resource",
        "REACT_PREAMBLE_MISSING": "React development preamble was not available",
        "JS_TYPE_ERROR": "TypeError during renderer startup",
        "JS_SYNTAX_ERROR": "SyntaxError during module startup",
    }
    if code in fixed and message == fixed[code]:
        return {"code": code, "message": message}
    patterns = {
        "MODULE_EXPORT_MISSING": r"Requested module does not provide export '[A-Za-z_$][A-Za-z0-9_$]{0,80}'",
        "JS_REFERENCE_ERROR": r"ReferenceError: '[A-Za-z_$][A-Za-z0-9_$]{0,80}' is not defined",
        "JS_TYPE_ERROR": r"TypeError: (?:cannot read '[A-Za-z_$][A-Za-z0-9_$]{0,80}' from (?:undefined|null)|'[A-Za-z_$][A-Za-z0-9_$.]{0,100}' is not a function)",
    }
    if code in patterns and re.fullmatch(patterns[code], message):
        return {"code": code, "message": message}
    if isinstance(code, str) and re.fullmatch(r"ERR_[A-Z][A-Z0-9_]{1,60}", code):
        return {"code": code, "message": "A renderer resource failed to load"}
    return None


def status_of(probe, *, details=True):
    if not isinstance(probe, dict):
        return {}
    result = {}
    for key in ("probeCompleted", "workspaceVisible", "workspaceReady", "requiredPluginsReady", "titlePresent", "versionPresent", "devToolsOpen", "onboardingVisible", "loadingVisible"):
        if type(probe.get(key)) is bool:
            result[key] = probe[key]
    for key in ("rootChildren", "errors", "frameErrors", "startupFailures", "afterMs"):
        value = probe.get(key)
        if type(value) is int and 0 <= value <= 1_000_000:
            result[key] = value
    if "errors" not in result and type(probe.get("errorCount")) is int and 0 <= probe["errorCount"] <= 1_000_000:
        result["errors"] = probe["errorCount"]
    if not details:
        return result
    failure = module_error_of(probe.get("firstModuleError"))
    if failure:
        result["firstModuleError"] = failure
    network_failure = probe.get("firstNetworkProbeError")
    if isinstance(network_failure, dict):
        contract = diagnostic_contract()
        if (isinstance(network_failure.get("stage"), str) and isinstance(network_failure.get("reason"), str)
                and network_failure["stage"] in contract["NETWORK_PROBE_STAGES"]
                and network_failure["reason"] in contract["NETWORK_PROBE_REASONS"]):
            result["firstNetworkProbeError"] = {key: network_failure[key] for key in ("stage", "reason")}
    if isinstance(probe.get("samples"), list):
        result["samples"] = [status_of(item, details=False) for item in probe["samples"][-16:] if isinstance(item, dict)]
    if isinstance(probe.get("network"), list):
        contract = diagnostic_contract()
        result["network"] = []
        for entry in probe["network"][-100:]:
            if not isinstance(entry, dict) or entry.get("resource") not in {"core-module", "shared-module", "plugin-bundle"}:
                continue
            item = {"code": entry.get("code"), "resource": entry["resource"],
                    "type": entry.get("type") if entry.get("type") in contract["RESOURCE_TYPES"] else "Other"}
            if item["code"] == "NETWORK_RESPONSE":
                status = entry.get("status")
                item["status"] = status if type(status) is int and 100 <= status <= 599 else 0
            elif item["code"] == "NETWORK_LOADING_FAILED":
                error = entry.get("error")
                item["error"] = error if isinstance(error, str) and re.fullmatch(r"ERR_[A-Z0-9_]{1,60}", error) else "NETWORK_FAILED"
                item["blockedReason"] = entry.get("blockedReason") if entry.get("blockedReason") in contract["BLOCKED_REASONS"] else "unknown"
                item["corsError"] = entry.get("corsError") if entry.get("corsError") in contract["CORS_ERRORS"] else "unknown"
            else:
                continue
            result["network"].append(item)
    return result


def passed(status):
    return (status.get("rootChildren", 0) > 0 and status.get("workspaceVisible") is True
            and status.get("workspaceReady") is True and status.get("requiredPluginsReady") is True
            and status.get("titlePresent") is True and status.get("devToolsOpen") is False
            and status.get("afterMs", 0) >= 15_000
            and status.get("startupFailures") == 0)


def write_report(path, result):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, prefix=".renderer-report-", delete=False) as stream:
        temporary = Path(stream.name)
        os.fchmod(stream.fileno(), 0o600)
        json.dump(result, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
    try:
        os.replace(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def preserve_fixture_artifacts(folder):
    saved = {}
    for name, source, target in (
        ("startupLog", folder / "archive/termix/startup.log", BASE / ".runtime/renderer-smoke-startup.log"),
        ("fixtureConsole", folder / "console.log", BASE / ".runtime/renderer-smoke-console.log"),
        ("windowSnapshot", folder / "window.png", BASE / ".runtime/renderer-smoke.png"),
    ):
        saved[name] = False
        temporary = None
        try:
            if source.is_symlink() or not source.is_file():
                continue
            with source.open("rb") as incoming, tempfile.NamedTemporaryFile(
                    mode="wb", dir=target.parent, prefix=".renderer-artifact-", delete=False) as output:
                temporary = Path(output.name)
                os.fchmod(output.fileno(), 0o600)
                shutil.copyfileobj(incoming, output)
            os.replace(temporary, target)
            saved[name] = True
        except OSError:
            pass
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)
    return saved


def console_result(result):
    summary = dict(result)
    if isinstance(summary.get("probe"), dict):
        summary["probe"] = {key: value for key, value in summary["probe"].items()
                            if key not in {"network", "samples"}}
    return json.dumps(summary, ensure_ascii=False)


class MemoryVault:
    def __init__(self):
        self.records = {}

    def get(self, key):
        return dict(self.records.get(key, {}))

    def put(self, key, value):
        self.records[key] = dict(value)

    def delete(self, key):
        self.records.pop(key, None)


def fixture_archive(folder):
    """Only fixture-owned regular paths may be read or seeded by this worker."""
    if folder.is_symlink():
        raise ValueError("fixture-symlink-refused")
    folder = folder.resolve()
    archive = folder / "archive"
    for relative, directory in ((".", True), ("termix", True), ("project-cache", True),
                                ("profiles.json", False), ("history.json", False), ("termix/startup.log", False)):
        path = archive / relative
        if path.is_symlink():
            raise ValueError("fixture-symlink-refused")
        if path.exists() and (not (path.is_dir() if directory else path.is_file())
                              or (not directory and path.stat().st_nlink != 1)):
            raise ValueError("fixture-path-refused")
    archive.mkdir(mode=0o700, exist_ok=True)
    if archive.resolve() != folder / "archive":
        raise ValueError("fixture-archive-escaped")
    return archive


def worker_main(folder):
    """Internal child mode; a normal data-directory argument is never accepted."""
    folder = Path(folder).resolve()
    runtime = (BASE / ".runtime").resolve()
    try:
        if folder.parent != runtime or not folder.name.startswith("renderer-smoke-"):
            return 1
        marker = json.loads((folder / "fixture.json").read_text())
        valid = (marker == {"kind": "renderer-smoke", "parent_pid": os.getppid()}
                 and Path(os.environ.get("LM_RENDERER_PROBE_FILE", "")).resolve() == folder / "probe.json")
        if not valid:
            return 1
        if manager_exists(processes()):
            return 1
        upstream = check_environment()
        archive = fixture_archive(folder)
        store = Store(archive, MemoryVault())
        if os.environ.get("LM_RENDERER_INTERACTION") == "1":
            from linux_manager.project_cache import ProjectCache
            from linux_manager.models import atomic_private
            profiles = [Connection(identifier=f"{index + 1:016x}", label=f"fixture server {index + 1}",
                                   host=f"fixture-{index + 1}.invalid", username="fixture", remember=False)
                        for index in range(10)]
            store.save(profiles)
            projects = [{"id": f"external:systemd:fixture-{index}.service", "kind": "systemd",
                         "name": f"fixture project {index}", "state": "active", "capabilities": []}
                        for index in range(100)]
            cache = ProjectCache(archive)
            cache_file = cache._path(profiles[0])
            if cache_file.is_symlink() or (cache_file.exists() and
                                          (not cache_file.is_file() or cache_file.stat().st_nlink != 1)):
                raise ValueError("fixture-cache-refused")
            cache.update(profiles[0], projects=projects, replace=True)
            atomic_private(archive / "history.json", json.dumps([
                {"task_id": f"{index + 1:024x}", "operation": "service", "state": "succeeded",
                 "server_id": profiles[0].identifier, "created": "2026-12-02T12:00:00", "message": "fixture completed"}
                for index in range(200)]))
        else:
            store.save([])
        service = LocalService(store=store)
        # All fixtures are disconnected. Refuse accidental remote requests and
        # un-injected Keychain construction rather than doing real work.
        with mock.patch("linux_manager.desktop_service.LocalService", return_value=service), \
             mock.patch.object(service.controller, "transport", side_effect=RuntimeError("fixture-remote-refused")), \
             mock.patch("linux_manager.vault.LocalVault.__init__", side_effect=RuntimeError("fixture-keychain-refused")), \
             mock.patch("linux_manager.desktop.notify", side_effect=RuntimeError("fixture-native-alert-refused")):
            return run_desktop(archive, upstream)
    except Exception:
        return 1


def main():
    parser = argparse.ArgumentParser(description="使用空临时档案验证真实 Electron 工作台；已有实例时拒绝启动")
    parser.add_argument("--timeout", type=int, default=90)
    parser.add_argument("--report", type=Path, default=BASE / ".runtime/renderer-smoke-result.json")
    parser.add_argument("--worker", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.worker:
        return worker_main(args.worker)
    result = {"ok": False, "existingInstance": False}
    if not 15 <= args.timeout <= 180:
        result["code"] = "INVALID_TIMEOUT"
        write_report(args.report, result)
        print(json.dumps(result))
        return 1
    try:
        result["phase"] = "process-audit"
        snapshot = processes()
        if manager_exists(snapshot):
            result.update(code="EXISTING_INSTANCE", existingInstance=True)
        else:
            result["phase"] = "environment"
            check_environment()
            result["phase"] = "ports"
            check_local_ports()
            upstream_env = BASE / ".runtime/termix/.env"
            if upstream_env.exists():
                raise RuntimeError("fixture-upstream-env-refused")
            runtime = BASE / ".runtime"
            runtime.mkdir(exist_ok=True)
            with tempfile.TemporaryDirectory(prefix="renderer-smoke-", dir=runtime) as temporary:
                folder = Path(temporary)
                os.chmod(folder, 0o700)
                write_report(folder / "fixture.json", {"kind": "renderer-smoke", "parent_pid": os.getpid()})
                write_report(folder / "probe.json", {})
                allowed = {"PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
                           "__CF_USER_TEXT_ENCODING", "DISPLAY", "XDG_RUNTIME_DIR"}
                environment = {key: value for key, value in os.environ.items() if key in allowed}
                environment.update(LM_RENDERER_PROBE_FILE=str(folder / "probe.json"), LM_RENDERER_SMOKE="true")
                owned = {}
                result["phase"] = "renderer"
                with (folder / "worker.log").open("wb") as log:
                    os.chmod(folder / "worker.log", 0o600)
                    worker = subprocess.Popen([sys.executable, str(Path(__file__).resolve()), "--worker", str(folder)],
                                              cwd=BASE, env=environment, stdin=subprocess.DEVNULL,
                                              stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
                    try:
                        deadline, stable_since = time.monotonic() + args.timeout, None
                        result["code"] = "RENDERER_TIMEOUT"
                        while time.monotonic() < deadline:
                            remember_children(processes(), worker, owned)
                            try:
                                with (folder / "probe.json").open() as stream:
                                    probe = json.loads(stream.read(65537))
                                result["probe"] = status_of(probe)
                            except (OSError, ValueError):
                                pass
                            if passed(result.get("probe", {})):
                                stable_since = stable_since or time.monotonic()
                                if time.monotonic() - stable_since >= 1.5:
                                    result.update(ok=True, code="WORKSPACE_RENDERED")
                                    break
                            else:
                                stable_since = None
                            if worker.poll() is not None:
                                result["code"] = "DESKTOP_EXITED_BEFORE_WORKSPACE"
                                break
                            time.sleep(0.25)
                    finally:
                        result["artifacts"] = preserve_fixture_artifacts(folder)
                        try:
                            remember_children(processes(), worker, owned)
                        except (OSError, subprocess.SubprocessError):
                            pass
                        try:
                            result["ownedProcessesStopped"] = stop_owned(worker, owned)
                        except (OSError, subprocess.SubprocessError):
                            if worker.poll() is None:
                                worker.terminate()
                                try:
                                    worker.wait(timeout=18)
                                except subprocess.TimeoutExpired:
                                    worker.kill()
                                    worker.wait(timeout=2)
                            result["ownedProcessesStopped"] = False
                        if not result["ownedProcessesStopped"]:
                            result.update(ok=False, code="OWNED_PROCESS_CLEANUP_INCOMPLETE")
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        result["code"] = "LOCAL_PREFLIGHT_FAILED"
    write_report(args.report, result)
    print(console_result(result))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

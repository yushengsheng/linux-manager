"""Source desktop entry: one application lock, one broker, one Termix runner."""
from __future__ import annotations

import argparse
import codecs
import fcntl
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import selectors
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time

from . import APP_NAME
from .paths import BASE, data_directory
from .models import ManagerError


def node_executable():
    found = shutil.which("node")
    if found:
        return found
    return next((str(path) for path in (Path("/opt/homebrew/bin/node"), Path("/usr/local/bin/node"))
                 if path.is_file() and os.access(path, os.X_OK)), None)


def check_platform():
    minimum = json.loads((BASE / "desktop/upstream.json").read_text())["minimum_macos"]
    required_version = tuple(int(part) for part in minimum.split("."))
    if sys.platform != "darwin" or tuple(int(part) for part in platform.mac_ver()[0].split(".")[:2]) < required_version:
        raise RuntimeError(f"新版源码工作台需要 macOS {minimum} 或更新版本。")
    if platform.machine().lower() != "arm64":
        raise RuntimeError("新版桌面工作台仅支持 Apple Silicon（M 系列）Mac，请使用原生 arm64 环境。")


def check_node_runtime():
    node = node_executable()
    if not node:
        raise RuntimeError("请先安装 Node.js 22.12 或更新版本，再运行 desktop/prepare.py 准备源码环境。")
    metadata = subprocess.check_output([node, "-p", "process.versions.node + ' ' + process.arch"], text=True).split()
    if len(metadata) != 2 or not re.fullmatch(r"\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?", metadata[0]):
        raise RuntimeError("无法核对 Node.js 运行环境，请准备 Apple Silicon 原生 Node.js。")
    version, architecture = metadata
    if architecture != "arm64":
        raise RuntimeError("当前 Node.js 不是原生 arm64，请使用 Apple Silicon 版本。")
    if tuple(int(part) for part in version.split(".")[:2]) < (22, 12):
        raise RuntimeError("Node.js 版本过低，需要 22.12 或更新版本。")
    return node


def check_environment():
    check_platform()
    check_node_runtime()
    import segno
    segno.make("linux-manager-runtime-check")
    upstream = BASE / ".runtime/termix"
    required = (upstream / "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
                upstream / "packages/plugin-sdk/dist/backend.js",
                upstream / "dist/ui/index.html",
                upstream / "dist/ui/importmap.sha256",
                upstream / "electron/plugin-runtime.lock.json",
                BASE / ".runtime/tooling/node_modules/npm/bin/npm-cli.js")
    if not all(path.is_file() for path in required):
        raise RuntimeError("Termix 源码环境尚未准备完成。请在项目目录运行：python3 desktop/prepare.py")
    expected = json.loads((BASE / "desktop/upstream.json").read_text())["commit"]
    actual = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=upstream, text=True).strip()
    if actual != expected:
        raise RuntimeError("Termix 版本不匹配，请先核对 desktop/upstream.json；未改动本机档案。")
    return upstream


def notify(message, *, error=False):
    # Only fixed diagnostics enter the native alert, never exception values.
    escaped = message.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
    script = f'display alert "{APP_NAME}" message "{escaped}"' + (" as critical" if error else "")
    subprocess.run(["/usr/bin/osascript", "-e", script], capture_output=True, timeout=60)


def check_local_ports():
    for port in (5173, 30001):
        for family, host in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
            try:
                with socket.socket(family, socket.SOCK_STREAM) as probe:
                    # A just-closed desktop can leave TCP connections in TIME_WAIT.
                    probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                    probe.bind((host, port))
            except OSError as error:
                if family == socket.AF_INET6 and error.errno in {47, 49, 97, 99}:
                    continue
                raise RuntimeError(f"本机端口 {port} 正被其他程序使用，工作台未启动。请先退出占用该端口的程序；现有程序与服务器连接均已保留。") from None


def legacy_instance_running(directory):
    """Older Tk processes may have a window record without the newer flock."""
    state_path = Path(directory) / "window-state.json"
    try:
        if state_path.is_symlink() or not state_path.is_file():
            return False
        with state_path.open() as stream:
            content = stream.read(65537)
        if len(content) > 65536:
            return False
        state = json.loads(content)
        pid = state.get("pid") if isinstance(state, dict) else None
        if type(pid) is not int or pid <= 1 or pid == os.getpid():
            return False
        os.kill(pid, 0)
        executable = subprocess.run(["/bin/ps", "-ww", "-p", str(pid), "-o", "comm="],
                                    text=True, capture_output=True, timeout=2, check=True).stdout.strip()
        command = subprocess.run(["/bin/ps", "-ww", "-p", str(pid), "-o", "command="],
                                 text=True, capture_output=True, timeout=2, check=True).stdout.strip()
        python_name = r"[Pp]ython(?:[0-9]+(?:\.[0-9]+)*)?"
        source = str(BASE / "linux服务器管理.py")
        invocation = re.match(r"^(.+?)\s+['\"]?" + re.escape(source) + r"['\"]?(?:\s|$)", command)
        if re.fullmatch(python_name, Path(executable).name) and invocation:
            prefix = re.sub(r"(?:\s+-(?:[uBEIsS]|O{1,2}))+\s*$", "", invocation[1]).strip(" '\"")
            if re.fullmatch(python_name, Path(prefix).name):
                return True
        # A packaged release has a different executable from a script launcher.
        binary = Path(executable)
        if binary.is_absolute() and binary.name == APP_NAME and binary.parent.name == "MacOS" and binary.parent.parent.name == "Contents":
            bundle = binary.parent.parent.parent
            if bundle.suffix == ".app":
                with (bundle / "Contents/Info.plist").open("rb") as stream:
                    metadata = plistlib.load(stream)
                return metadata.get("CFBundleIdentifier") == "local.linuxservermanager.desktop"
    except (OSError, ValueError, TypeError, plistlib.InvalidFileException, subprocess.SubprocessError):
        # A stale record or an unrelated/reused PID is not an application match.
        return False
    return False


def _group_exists(group):
    try:
        os.killpg(group, 0)
        return True
    except ProcessLookupError:
        return False


def stop_runner_group(child, timeout=12):
    """Only the new session created for this invocation belongs to us."""
    group = child.pid
    if type(group) is not int or group <= 1:
        raise RuntimeError("工作台进程状态无法核对；未向其他程序发送退出信号。")
    try:
        if _group_exists(group):
            os.killpg(group, signal.SIGTERM)
            deadline = time.monotonic() + timeout
            while _group_exists(group) and time.monotonic() < deadline:
                child.poll()  # Reap the runner even when descendants still hold its group.
                time.sleep(0.05)
            if _group_exists(group):
                os.killpg(group, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        # A runner in this group cannot survive SIGKILL; avoid an unbounded wait.
        raise RuntimeError("工作台退出尚未完成；未清理其他程序或服务器连接。") from None


def monitor_runner(child, stopped, write_line):
    """Read output without waiting forever on a pipe inherited by a grandchild."""
    decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
    pending, oversized, eof = "", False, False
    exit_deadline = None
    descriptor = child.stdout.fileno()
    os.set_blocking(descriptor, False)
    with selectors.DefaultSelector() as selected:
        selected.register(descriptor, selectors.EVENT_READ)
        while not stopped.is_set():
            code = child.poll()
            if code is not None:
                if exit_deadline is None:
                    exit_deadline = time.monotonic() + 0.25
                if eof or time.monotonic() >= exit_deadline:
                    break
            if eof:
                stopped.wait(0.1)
                continue
            for _, _ in selected.select(0.1):
                try:
                    chunk = os.read(descriptor, 65536)
                except BlockingIOError:
                    continue
                if not chunk:
                    eof = True
                    selected.unregister(descriptor)
                    break
                pending += decoder.decode(chunk)
                while "\n" in pending:
                    line, pending = pending.split("\n", 1)
                    if not oversized:
                        write_line(line + "\n")
                    oversized = False
                if len(pending) > 1024 * 1024:
                    pending, oversized = "", True
                    write_line("已忽略一条过长的启动日志。\n")
        pending += decoder.decode(b"", final=True)
        if pending and not oversized:
            write_line(pending)
    return child.poll()


def run_desktop(directory, upstream):
    from .desktop_bridge import DesktopBroker
    from .desktop_service import LocalService

    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (directory / "application.lock").open("a") as instance:
        os.chmod(directory / "application.lock", 0o600)
        try:
            fcntl.flock(instance, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            notify("程序已在运行，请切换到现有窗口。源码更新在退出并重新打开后生效。")
            return 0
        if legacy_instance_running(directory):
            notify("原有程序窗口仍在运行，请先正常退出，再打开本地最新版。现有服务器连接已保留。")
            return 0
        check_local_ports()
        # Desktop state is a child of the existing archive; profiles, keys and
        # caches continue to belong to Store at the unchanged parent directory.
        desktop_state = directory / "termix"
        desktop_state.mkdir(exist_ok=True, mode=0o700)
        service = LocalService(directory)
        with DesktopBroker(service) as broker:
            env = dict(os.environ)
            env.update(broker.environment())
            env.update({"TERMIX_DATA_DIR": str(desktop_state), "TERMIX_PLUGIN_PROFILE": "minimal", "LM_RESTART_ONLY": "true"})
            # Finder does not inherit a Homebrew terminal's PATH.
            env["PATH"] = os.pathsep.join([str(Path(node_executable()).parent),
                                           str(BASE / ".runtime/tooling/node_modules/.bin"),
                                           env.get("PATH", ""), "/opt/homebrew/bin", "/usr/local/bin"])
            env.pop("ELECTRON_RUN_AS_NODE", None)
            child = subprocess.Popen([node_executable(), str(BASE / "desktop/source-runner.mjs"),
                                      str(upstream), str(BASE / "desktop"), str(desktop_state)],
                                     cwd=upstream, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     stdin=subprocess.DEVNULL, start_new_session=True)
            stopped = threading.Event()
            previous = {kind: signal.getsignal(kind) for kind in (signal.SIGTERM, signal.SIGINT)}
            for kind in previous:
                signal.signal(kind, lambda *_: stopped.set())
            try:
                log_path = desktop_state / "startup.log"
                descriptor = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(descriptor, "w") as log:
                    os.chmod(log_path, 0o600)
                    def write_line(line):
                        line = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", line)
                        safe = service.error_message(ManagerError(line))
                        safe = safe.replace(str(directory), "[本机档案]").replace(str(BASE), "[项目目录]")
                        for token in broker.environment().values():
                            safe = safe.replace(token, "[本机会话]")
                        log.write(safe)
                        log.flush()
                    returncode = monitor_runner(child, stopped, write_line)
            finally:
                try:
                    stop_runner_group(child)
                finally:
                    child.stdout.close()
                    for kind, handler in previous.items():
                        signal.signal(kind, handler)
            if stopped.is_set():
                return 0
            if returncode:
                notify("工作台启动未完成，原有档案与钥匙串已保留。请运行 desktop/prepare.py 检查源码环境。", error=True)
            return returncode


def main():
    parser = argparse.ArgumentParser(description=APP_NAME)
    parser.add_argument("--desktop-data", action="store_true", help="沿用原桌面版本机档案和钥匙串")
    parser.add_argument("--self-check", action="store_true", help="仅检查运行环境，不读取档案或启动窗口")
    args = parser.parse_args()
    try:
        upstream = check_environment()
        if args.self_check:
            print(APP_NAME + "：Termix 源码运行环境检查通过。")
            return 0
        return run_desktop(data_directory(), upstream)
    except (RuntimeError, ManagerError, OSError, ImportError, subprocess.SubprocessError) as error:
        detail = str(error) if isinstance(error, (RuntimeError, ManagerError)) else "源码运行环境检查未完成；未连接服务器或迁移档案。"
        if args.self_check:
            print(detail, file=sys.stderr)
        else:
            notify(detail, error=True)
        return 1

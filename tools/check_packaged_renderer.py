"""Launch only an explicit packaged app against a fresh, empty smoke archive."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))
from linux_manager import APP_NAME, VERSION
from tools.check_termix_renderer import (manager_exists, passed, processes, remember_children,
                                         status_of, stop_owned, write_report)

ARCHITECTURES = {"arm64": "arm64"}
MARKER = {"kind": "linux-manager-release-smoke", "version": 1}
TIMEOUT = 30


class SmokeError(ValueError):
    pass


def application_binary(app):
    app = Path(app).absolute()
    if app.suffix != ".app" or app.is_symlink() or not app.is_dir():
        raise SmokeError("INVALID_APPLICATION")
    contents = app / "Contents"
    info_path = contents / "Info.plist"
    if contents.is_symlink() or info_path.is_symlink():
        raise SmokeError("INVALID_APPLICATION")
    info = plistlib.loads(info_path.read_bytes())
    executable = info.get("CFBundleExecutable")
    if (info.get("CFBundleIdentifier") != "local.linuxservermanager.desktop"
            or info.get("CFBundleShortVersionString") != VERSION
            or info.get("CFBundleVersion") != VERSION
            or info.get("CFBundleDisplayName") != APP_NAME + " v" + VERSION
            or not isinstance(executable, str) or not executable or "/" in executable or "\\" in executable):
        raise SmokeError("INVALID_APPLICATION")
    binary = contents / "MacOS" / executable
    if (binary.is_symlink() or not binary.is_file() or not os.access(binary, os.X_OK)
            or not binary.resolve().is_relative_to(app.resolve())):
        raise SmokeError("INVALID_APPLICATION")
    return binary


def prepare_fixture(folder):
    folder = Path(folder)
    if (not folder.is_absolute() or folder.is_symlink() or folder.resolve().parent != Path("/private/tmp").resolve()
            or not folder.name.startswith("lm-release-smoke-") or not folder.is_dir() or any(folder.iterdir())):
        raise SmokeError("INVALID_FIXTURE")
    os.chmod(folder, 0o700)
    if folder.stat().st_uid != os.getuid():
        raise SmokeError("INVALID_FIXTURE")
    write_report(folder / "release-fixture.json", MARKER)
    (folder / "archive/termix").mkdir(parents=True, mode=0o700)
    os.chmod(folder / "archive", 0o700)
    write_report(folder / "probe.json", {})


def packaged_exists(snapshot):
    """Also recognize surviving helpers/brokers by their enclosing product bundle."""
    for item in snapshot.values():
        if item.pid == os.getpid() or ".app/Contents/" not in item.command:
            continue
        executable = subprocess.run(["/bin/ps", "-ww", "-p", str(item.pid), "-o", "comm="],
                                    capture_output=True, text=True, errors="replace", timeout=2).stdout.strip()
        binary = Path(executable)
        if not binary.is_absolute():
            continue
        for bundle in binary.parents:
            if bundle.suffix != ".app":
                continue
            try:
                info = plistlib.loads((bundle / "Contents/Info.plist").read_bytes())
                if info.get("CFBundleIdentifier") == "local.linuxservermanager.desktop":
                    return True
            except (OSError, ValueError, plistlib.InvalidFileException):
                continue
    return False


def validate_timeout(timeout):
    if type(timeout) is not int or not 30 <= timeout <= 300:
        raise SmokeError("INVALID_TIMEOUT")
    return timeout


def fixture_environment(folder, timeout=TIMEOUT):
    validate_timeout(timeout)
    validate_fixture(folder)
    allowed = {"PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
               "__CF_USER_TEXT_ENCODING", "DISPLAY", "XDG_RUNTIME_DIR"}
    environment = {key: value for key, value in os.environ.items() if key in allowed}
    environment.update(PATH="/usr/bin:/bin:/usr/sbin:/sbin", LM_RELEASE_SMOKE="1",
                       LM_RELEASE_FIXTURE=str(Path(folder).resolve()), LM_RENDERER_SMOKE="true",
                       LM_RELEASE_SMOKE_TIMEOUT=str(timeout))
    return environment


def validate_fixture(folder):
    folder = Path(folder)
    marker = folder / "release-fixture.json"
    if (not folder.is_absolute() or folder.is_symlink() or not folder.name.startswith("lm-release-smoke-")
            or folder.resolve().parent != Path("/private/tmp").resolve() or not folder.is_dir()
            or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077
            or marker.is_symlink() or not marker.is_file() or marker.stat().st_size > 4096):
        raise SmokeError("INVALID_FIXTURE")
    value = json.loads(marker.read_text())
    if value != MARKER or not isinstance(value, dict) or type(value.get("version")) is not int:
        raise SmokeError("INVALID_FIXTURE")
    for path in (folder / "archive", folder / "archive/termix"):
        if path.is_symlink() or not path.is_dir() or not path.resolve().is_relative_to(folder.resolve()):
            raise SmokeError("INVALID_FIXTURE")
    for name in ("profiles.json", "history.json"):
        path = folder / "archive" / name
        if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1
                or path.stat().st_size > 4096 or json.loads(path.read_text()) != [])):
            raise SmokeError("INVALID_FIXTURE")


def release_ready(status):
    return (passed(status) and status.get("versionPresent") is True
            and status.get("onboardingVisible") is False and status.get("loadingVisible") is False)


def read_status(folder):
    path = folder / "probe.json"
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
        return {}
    try:
        return status_of(json.loads(path.read_text()))
    except (OSError, ValueError, UnicodeError):
        return {}


def output_paths(architecture):
    if architecture not in ARCHITECTURES:
        raise SmokeError("INVALID_ARCHITECTURE")
    folder = BASE / "dist/release"
    if folder.is_symlink() or folder.parent.is_symlink():
        raise SmokeError("INVALID_OUTPUT")
    folder.mkdir(parents=True, exist_ok=True)
    if not folder.resolve().is_relative_to(BASE.resolve()):
        raise SmokeError("INVALID_OUTPUT")
    report = folder / ("packaged-renderer-" + architecture + ".json")
    screenshot = folder / ("packaged-renderer-" + architecture + ".png")
    if report.is_symlink() or screenshot.is_symlink():
        raise SmokeError("INVALID_OUTPUT")
    return report, screenshot


def preserve_screenshot(folder, destination):
    validate_fixture(folder)
    if destination.is_symlink() or destination.parent.resolve() != (BASE / "dist/release").resolve():
        raise SmokeError("INVALID_OUTPUT")
    source = folder / "window.png"
    if source.is_symlink() or not source.is_file() or source.stat().st_size > 64 * 1024 * 1024:
        return False
    temporary = None
    try:
        with source.open("rb") as incoming:
            if incoming.read(8) != b"\x89PNG\r\n\x1a\n":
                return False
            incoming.seek(0)
            with tempfile.NamedTemporaryFile(dir=destination.parent, prefix=".packaged-renderer-", delete=False) as outgoing:
                temporary = Path(outgoing.name)
                os.fchmod(outgoing.fileno(), 0o600)
                shutil.copyfileobj(incoming, outgoing)
        os.replace(temporary, destination)
        return True
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def check(app, architecture, timeout=TIMEOUT):
    validate_timeout(timeout)
    if architecture not in ARCHITECTURES:
        raise SmokeError("INVALID_ARCHITECTURE")
    if sys.platform != "darwin":
        raise SmokeError("MACOS_REQUIRED")
    binary = application_binary(app)
    report, screenshot = output_paths(architecture)
    result = {"ok": False, "architecture": architecture, "version": VERSION, "timeoutSeconds": timeout, "existingInstance": False,
              "screenshotSaved": False, "ownedProcessesStopped": True}
    snapshot = processes()
    if manager_exists(snapshot) or packaged_exists(snapshot):
        result.update(code="EXISTING_INSTANCE", existingInstance=True)
        write_report(report, result)
        return result
    with tempfile.TemporaryDirectory(prefix="lm-release-smoke-", dir="/private/tmp") as temporary:
        folder = Path(temporary).resolve()
        prepare_fixture(folder)
        owned = {}
        # Audit again immediately before launch, after preparing only our own fixture.
        snapshot = processes()
        if manager_exists(snapshot) or packaged_exists(snapshot):
            result.update(code="EXISTING_INSTANCE", existingInstance=True)
            write_report(report, result)
            return result
        with (folder / "worker.log").open("wb") as log:
            os.fchmod(log.fileno(), 0o600)
            worker = subprocess.Popen(["/usr/bin/arch", "-" + ARCHITECTURES[architecture], str(binary)],
                                      cwd=folder, env=fixture_environment(folder, timeout), stdin=subprocess.DEVNULL,
                                      stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
            try:
                deadline, stable_since = time.monotonic() + timeout, None
                result["code"] = "PACKAGED_RENDERER_TIMEOUT"
                while time.monotonic() < deadline:
                    remember_children(processes(), worker, owned)
                    result["probe"] = read_status(folder)
                    if release_ready(result["probe"]):
                        stable_since = stable_since or time.monotonic()
                        if time.monotonic() - stable_since >= 1.5 and (folder / "window.png").is_file():
                            result.update(ok=True, code="PACKAGED_WORKSPACE_RENDERED")
                            break
                    else:
                        stable_since = None
                    if worker.poll() is not None:
                        result["code"] = "PACKAGED_APP_EXITED"
                        break
                    time.sleep(0.25)
            finally:
                try:
                    remember_children(processes(), worker, owned)
                    result["ownedProcessesStopped"] = stop_owned(worker, owned)
                except (OSError, subprocess.SubprocessError):
                    # The worker is our direct child in its own new session.
                    if worker.poll() is None:
                        worker.kill()
                        worker.wait(timeout=2)
                    result["ownedProcessesStopped"] = False
                result["screenshotSaved"] = preserve_screenshot(folder, screenshot)
                if not result["ownedProcessesStopped"]:
                    result.update(ok=False, code="OWNED_PROCESS_CLEANUP_INCOMPLETE")
                elif result["ok"] and not result["screenshotSaved"]:
                    result.update(ok=False, code="PACKAGED_SCREENSHOT_MISSING")
    write_report(report, result)
    return result


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise SmokeError("INVALID_ARGUMENTS")


def main(argv=None):
    try:
        parser = Parser(description="只用全新空档案验收指定独立包，拒绝已有实例")
        parser.add_argument("--app", type=Path, required=True)
        parser.add_argument("--arch", choices=ARCHITECTURES, required=True)
        parser.add_argument("--timeout", type=int, default=TIMEOUT)
        args = parser.parse_args(argv)
        result = check(args.app, args.arch, args.timeout)
    except SmokeError as error:
        result = {"ok": False, "code": str(error)}
    except Exception:
        result = {"ok": False, "code": "PACKAGED_LOCAL_CHECK_FAILED"}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())

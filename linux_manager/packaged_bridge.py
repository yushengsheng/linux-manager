"""Headless business broker embedded in the standalone Electron application."""
from __future__ import annotations

import argparse
import fcntl
import json
import os
from pathlib import Path
import selectors
import signal
import sys
import threading

from . import APP_NAME, VERSION
from .desktop import legacy_instance_running
from .desktop_bridge import DesktopBroker
from .desktop_service import LocalService
from .models import Store
from .paths import data_directory


class MemoryVault:
    def get(self, _key):
        return {}

    def put(self, _key, _value):
        raise RuntimeError("RELEASE_FIXTURE_WRITE_REFUSED")

    def delete(self, _key):
        return None


def fixture_directory(value):
    folder = Path(value)
    if (os.environ.get("LM_RELEASE_SMOKE") != "1" or not folder.is_absolute()
            or folder.is_symlink() or not folder.name.startswith("lm-release-smoke-")
            or folder.resolve().parent != Path("/private/tmp").resolve()):
        raise ValueError("INVALID_FIXTURE")
    folder = folder.resolve()
    stat = folder.stat()
    if stat.st_uid != os.getuid() or stat.st_mode & 0o077:
        raise ValueError("INVALID_FIXTURE")
    marker = folder / "release-fixture.json"
    if marker.is_symlink() or not marker.is_file() or marker.stat().st_size > 4096:
        raise ValueError("INVALID_FIXTURE")
    if json.loads(marker.read_text()) != {"kind": "linux-manager-release-smoke", "version": 1}:
        raise ValueError("INVALID_FIXTURE")
    archive = folder / "archive"
    for relative in (".", "termix", "profiles.json", "history.json", "project-cache", "application.lock"):
        path = archive / relative
        if path.is_symlink() or (path.exists() and path.is_file() and path.stat().st_nlink != 1):
            raise ValueError("INVALID_FIXTURE")
    archive.mkdir(mode=0o700, exist_ok=True)
    for name in ("profiles.json", "history.json"):
        file = archive / name
        if file.exists() and (not file.is_file() or file.stat().st_size > 4096 or json.loads(file.read_text()) != []):
            raise ValueError("INVALID_FIXTURE")
    return archive


def fixture_service(directory):
    service = LocalService(store=Store(directory, MemoryVault()))

    def refuse_remote(*_args, **_kwargs):
        raise RuntimeError("RELEASE_FIXTURE_REMOTE_REFUSED")

    service.controller.transport = refuse_remote
    return service


def send(output, packet):
    output.write(json.dumps(packet, ensure_ascii=False) + "\n")
    output.flush()


def wait_for_parent(stopped, descriptor):
    with selectors.DefaultSelector() as selected:
        selected.register(descriptor, selectors.EVENT_READ)
        while not stopped.is_set():
            if selected.select(.2) and not os.read(descriptor, 4096):
                return


def run_broker(directory, *, fixture=False, input_fd=None, output=None,
               service_factory=None, broker_factory=DesktopBroker):
    output = output or sys.stdout
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    lock_path = directory / "application.lock"
    if lock_path.is_symlink():
        raise ValueError("INVALID_LOCK")
    with lock_path.open("a") as instance:
        os.fchmod(instance.fileno(), 0o600)
        try:
            fcntl.flock(instance, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            send(output, {"ok": False, "code": "ALREADY_RUNNING"})
            return 0
        if legacy_instance_running(directory):
            send(output, {"ok": False, "code": "ALREADY_RUNNING"})
            return 0
        factory = service_factory or (fixture_service if fixture else LocalService)
        service = factory(directory)
        stopped = threading.Event()
        previous = {kind: signal.getsignal(kind) for kind in (signal.SIGTERM, signal.SIGINT)}
        for kind in previous:
            signal.signal(kind, lambda *_: stopped.set())
        try:
            with broker_factory(service) as broker:
                # This single line is consumed only by the owning Electron pipe.
                send(output, {"ok": True, "environment": broker.environment()})
                wait_for_parent(stopped, sys.stdin.fileno() if input_fd is None else input_fd)
        finally:
            for kind, handler in previous.items():
                signal.signal(kind, handler)
    return 0


class Parser(argparse.ArgumentParser):
    def error(self, _message):
        raise ValueError("INVALID_ARGUMENTS")


def main():
    if "--askpass" in sys.argv:
        from .askpass import answer_askpass
        return answer_askpass()
    try:
        parser = Parser(description=APP_NAME + " 本机业务服务")
        parser.add_argument("--self-check", action="store_true")
        parser.add_argument("--fixture", type=Path)
        args = parser.parse_args()
        if args.self_check:
            import segno
            segno.make("linux-manager-packaged-check")
            send(sys.stdout, {"ok": True, "version": VERSION, "name": APP_NAME,
                              "kind": "packaged-business-broker"})
            return 0
        directory = fixture_directory(args.fixture) if args.fixture else data_directory()
        return run_broker(directory, fixture=args.fixture is not None)
    except Exception:
        # Exceptions may contain profile paths, addresses or credential errors.
        send(sys.stdout, {"ok": False, "code": "BROKER_UNAVAILABLE"})
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

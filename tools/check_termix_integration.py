"""End-to-end contract check using only fictional profiles and an in-memory vault."""
from pathlib import Path
import os
import subprocess
import sys
import tempfile
from unittest import mock

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

from linux_manager.controller import Controller
from linux_manager.desktop_bridge import DesktopBroker
from linux_manager.desktop_service import LocalService
from linux_manager.models import Connection, Store


class MemoryVault:
    def __init__(self):
        self.records = {}

    def get(self, key):
        return dict(self.records.get(key, {}))

    def put(self, key, value):
        self.records[key] = dict(value)

    def delete(self, key):
        self.records.pop(key, None)


def main():
    with tempfile.TemporaryDirectory(prefix="lm-termix-contract-") as temporary:
        directory = Path(temporary)
        store = Store(directory, MemoryVault())
        store.save([Connection(label="虚构契约测试", host="fixture.invalid", username="fixture",
                               password="fictional-test-password", identifier="1111111111111111")])
        controller = mock.Mock(spec=Controller)
        controller.connection_status.return_value = {"state": "disconnected"}
        controller.transport.return_value.trusted.return_value = True
        controller.transport.return_value.known_hosts = directory / "fixture-known-hosts"
        with DesktopBroker(LocalService(store=store, controller=controller)) as broker:
            child = subprocess.run(["node", str(BASE / "tools/check_termix_integration.mjs")], cwd=BASE,
                                   env=dict(os.environ) | broker.environment(), timeout=90)
            return child.returncode


if __name__ == "__main__":
    raise SystemExit(main())

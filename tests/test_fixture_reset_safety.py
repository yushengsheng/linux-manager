import contextlib
import importlib.util
import io
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import unittest
from unittest import mock
import urllib.request


SCRIPT = Path(__file__).resolve().parents[1] / "tools/test_fixture_audit.py"


def load_script_without_side_effects():
    spec = importlib.util.spec_from_file_location("fixture_reset_under_test", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    with contextlib.ExitStack() as stack:
        for name in ("read_text", "exists", "is_file", "is_symlink", "glob", "iterdir", "mkdir"):
            stack.enter_context(mock.patch.object(Path, name, side_effect=AssertionError("unexpected filesystem access during import")))
        for target, name in ((subprocess, "run"), (shutil, "move"), (urllib.request, "urlopen")):
            stack.enter_context(mock.patch.object(target, name, side_effect=AssertionError("unexpected external operation during import")))
        spec.loader.exec_module(module)
    return module


def fixture_probe(scenario):
    module = load_script_without_side_effects()
    mutations = []
    probes = []
    application = "/opt/xiaojun-exchange"
    configuration = "/etc/xiaojun-exchange"
    data = "/var/lib/xiaojun-exchange"
    unit = "/etc/systemd/system/xiaojun-exchange-web.service"

    class SyntheticPath:
        def __init__(self, value):
            self.value = str(value)

        def __truediv__(self, name):
            return SyntheticPath(self.value + "/" + name)

        def __str__(self):
            return self.value

        @property
        def name(self):
            return PurePosixPath(self.value).name

        def read_text(self):
            if self.value == configuration + "/server.env":
                return 'XIAOJUN_PUBLIC_ORIGIN="https://fixture.invalid"\n'
            if self.value == application + "/.install-incomplete.json":
                return json.dumps({"phase": "services"})
            raise AssertionError("unexpected synthetic read")

        def exists(self):
            return self.value in {application, configuration, data}

        def is_file(self):
            return self.value == unit or (self.value == application + "/.install-incomplete.json" and scenario.get("marker", False))

        def is_symlink(self):
            return scenario.get("symlink", False) and self.value == application

        def iterdir(self):
            return iter(SyntheticPath(data + "/" + name) for name in scenario.get("data_files", []))

        def glob(self, pattern):
            if self.value != "/etc/systemd/system":
                raise AssertionError("unexpected synthetic glob")
            return [SyntheticPath(unit)]

        def mkdir(self, **kwargs):
            mutations.append(["mkdir", self.value])

    def system_command(arguments, **kwargs):
        if arguments[:2] == ["systemctl", "is-active"]:
            probes.append(arguments)
            return subprocess.CompletedProcess(arguments, 0, scenario.get("state", "inactive"), "")
        mutations.append(arguments)
        return subprocess.CompletedProcess(arguments, 0, "", "")

    refused = False
    with mock.patch.object(module, "Path", SyntheticPath), \
            mock.patch.object(module.urllib.request, "urlopen", return_value=io.StringIO(json.dumps({"configured": scenario.get("configured", True)}))), \
            mock.patch.object(module.subprocess, "run", side_effect=system_command), \
            mock.patch.object(module.shutil, "move", side_effect=lambda source, target: mutations.append(["move", source, target])), \
            contextlib.redirect_stdout(io.StringIO()):
        try:
            module.main()
        except RuntimeError as error:
            if not str(error).startswith("Refusing fixture reset:"):
                raise
            refused = True
    return {"refused": refused, "mutations": mutations, "probes": probes}


class FixtureResetSafetyTests(unittest.TestCase):
    def test_import_never_reads_installations_or_runs_cleanup(self):
        self.assertTrue(callable(load_script_without_side_effects().main))

    def run_probe(self, scenario, optimized):
        arguments = [sys.executable] + (["-O"] if optimized else [])
        result = subprocess.run(arguments + [str(Path(__file__).resolve()), "--fixture-probe", json.dumps(scenario)],
                                capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)
        return json.loads(result.stdout)

    def test_every_guard_refuses_before_stopping_or_moving_in_both_python_modes(self):
        scenarios = (
            {"configured": True, "data_files": ["production.db"], "state": "active"},
            {"marker": True, "data_files": ["production.db"]},
            {"marker": True, "data_files": ["setup-token"], "symlink": True},
            {"marker": True, "data_files": ["setup-token"], "state": "active"},
        )
        for optimized in (False, True):
            for index, scenario in enumerate(scenarios):
                with self.subTest(optimized=optimized, guard=index):
                    result = self.run_probe(scenario, optimized)
                    self.assertTrue(result["refused"])
                    self.assertEqual(result["mutations"], [])

    def test_existing_uninitialized_fixture_cleanup_contract_is_preserved(self):
        scenario = {"configured": False, "data_files": ["fixture.db"], "state": "active"}
        for optimized in (False, True):
            with self.subTest(optimized=optimized):
                result = self.run_probe(scenario, optimized)
                self.assertFalse(result["refused"])
                self.assertEqual(result["mutations"][1], ["systemctl", "disable", "--now", "xiaojun-exchange-web.service"])
                moves = [row for row in result["mutations"] if row[0] == "move"]
                self.assertEqual(len(moves), 4)
                self.assertEqual(result["mutations"][-1], ["systemctl", "daemon-reload"])


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--fixture-probe":
        print(json.dumps(fixture_probe(json.loads(sys.argv[2]))))
    else:
        unittest.main()

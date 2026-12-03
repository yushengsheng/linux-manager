import contextlib
import fcntl
import io
import json
import os
from pathlib import Path
import signal
import tempfile
import types
import unittest
from unittest import mock

from linux_manager import APP_NAME, VERSION
from linux_manager import packaged_bridge as packaged
from tools import build_termix_broker


class PackagedBridgeTests(unittest.TestCase):
    def test_self_check_never_opens_archives_or_keychain(self):
        output = io.StringIO()
        with mock.patch("sys.argv", ["broker", "--self-check"]), \
             mock.patch.object(packaged, "LocalService") as service, \
             mock.patch.object(packaged, "data_directory") as directory, contextlib.redirect_stdout(output):
            self.assertEqual(packaged.main(), 0)
        self.assertEqual(json.loads(output.getvalue()),
                         {"ok": True, "version": VERSION, "name": APP_NAME, "kind": "packaged-business-broker"})
        service.assert_not_called()
        directory.assert_not_called()

    def test_askpass_precedes_argument_parsing_without_ui(self):
        with mock.patch("sys.argv", ["broker", "--askpass"]), \
             mock.patch("linux_manager.askpass.answer_askpass", return_value=0) as answer, \
             mock.patch.object(packaged, "LocalService") as service:
            self.assertEqual(packaged.main(), 0)
        answer.assert_called_once()
        service.assert_not_called()

    def test_existing_lock_prevents_store_or_broker_construction(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            with (directory / "application.lock").open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                output = io.StringIO()
                factory = mock.Mock()
                self.assertEqual(packaged.run_broker(directory, output=output, service_factory=factory), 0)
            factory.assert_not_called()
            self.assertEqual(json.loads(output.getvalue()), {"ok": False, "code": "ALREADY_RUNNING"})

    def test_handshake_is_one_private_packet_and_eof_closes_owned_broker(self):
        with tempfile.TemporaryDirectory() as folder:
            output = io.StringIO()
            context = mock.MagicMock()
            broker = context.__enter__.return_value
            broker.environment.return_value = {"LM_BRIDGE_TOKEN": "fictional-only-pipe"}
            read_fd, write_fd = os.pipe()
            os.close(write_fd)
            try:
                with mock.patch.object(packaged, "legacy_instance_running", return_value=False):
                    self.assertEqual(packaged.run_broker(Path(folder), input_fd=read_fd, output=output,
                                                        service_factory=mock.Mock(), broker_factory=lambda _: context), 0)
            finally:
                os.close(read_fd)
            self.assertEqual(len(output.getvalue().splitlines()), 1)
            self.assertEqual(json.loads(output.getvalue()), {"ok": True, "environment": broker.environment.return_value})
            context.__exit__.assert_called_once()
            self.assertEqual((Path(folder) / "application.lock").stat().st_mode & 0o777, 0o600)

    def test_errors_and_invalid_arguments_never_forward_private_values(self):
        for arguments in (["broker", "--unknown-private-argument"], ["broker"]):
            output = io.StringIO()
            with mock.patch("sys.argv", arguments), contextlib.redirect_stdout(output), \
                 mock.patch.object(packaged, "data_directory", side_effect=RuntimeError("private profile credential value")):
                self.assertEqual(packaged.main(), 1)
            self.assertEqual(json.loads(output.getvalue()), {"ok": False, "code": "BROKER_UNAVAILABLE"})

    @unittest.skipUnless(Path("/private/tmp").is_dir(), "macOS private fixture directory unavailable")
    def test_fixture_requires_marked_private_temp_directory_and_refuses_links(self):
        with tempfile.TemporaryDirectory(prefix="lm-release-smoke-", dir="/private/tmp") as folder:
            directory = Path(folder)
            directory.chmod(0o700)
            (directory / "release-fixture.json").write_text(json.dumps({"kind": "linux-manager-release-smoke", "version": 1}))
            with mock.patch.dict(os.environ, {"LM_RELEASE_SMOKE": "1"}):
                self.assertEqual(packaged.fixture_directory(directory), directory / "archive")
                (directory / "archive/profiles.json").symlink_to(directory / "release-fixture.json")
                with self.assertRaises(ValueError):
                    packaged.fixture_directory(directory)
            with mock.patch.dict(os.environ, {"LM_RELEASE_SMOKE": "0"}):
                with self.assertRaises(ValueError):
                    packaged.fixture_directory(directory)

    def test_fixture_service_uses_memory_vault_and_refuses_remote_transport(self):
        with tempfile.TemporaryDirectory() as folder, \
             mock.patch("linux_manager.vault.LocalVault.__init__", side_effect=RuntimeError("keychain-refused")):
            service = packaged.fixture_service(Path(folder))
            try:
                self.assertEqual(service.dispatch("profiles.list")["profiles"], [])
                with self.assertRaisesRegex(RuntimeError, "RELEASE_FIXTURE_REMOTE_REFUSED"):
                    service.controller.transport(None)
            finally:
                service.close()


class ArmBrokerBuildTests(unittest.TestCase):
    def test_cli_defaults_to_arm64_without_starting_a_build(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "not-created/broker"
            packet = io.StringIO()
            with mock.patch.object(build_termix_broker.sys, "argv", ["build_termix_broker.py", "--output", str(output)]), \
                    mock.patch.object(build_termix_broker, "build", return_value={"version": VERSION, "architecture": "arm64"}) as build, \
                    contextlib.redirect_stdout(packet):
                self.assertEqual(build_termix_broker.main(), 0)
            self.assertEqual(build.call_args.args[2], "arm64")
            self.assertEqual(json.loads(packet.getvalue())["architecture"], "arm64")
            self.assertFalse(output.parent.exists())

    def test_intel_and_universal_targets_are_rejected_before_any_work(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "not-created/broker"
            for architecture in ("x86_64", "universal2", "x64"):
                with self.subTest(architecture=architecture), \
                        mock.patch.object(build_termix_broker, "build") as build, \
                        mock.patch.object(build_termix_broker.sys, "argv", ["build_termix_broker.py", "--output", str(output), "--target-arch", architecture]), \
                        contextlib.redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as error:
                        build_termix_broker.main()
                    self.assertEqual(error.exception.code, 2)
                    build.assert_not_called()
                with mock.patch.object(build_termix_broker.subprocess, "run") as run:
                    with self.assertRaisesRegex(ValueError, "BROKER_ARCH_UNSUPPORTED"):
                        build_termix_broker.build(Path("fixture-python"), output, architecture)
                    run.assert_not_called()
                self.assertFalse(output.parent.exists())

    def test_arm_build_rejects_an_intel_python_without_creating_output(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "not-created/broker"
            with mock.patch.object(build_termix_broker.platform, "system", return_value="Darwin"), \
                    mock.patch.object(build_termix_broker.subprocess, "run", return_value=types.SimpleNamespace(returncode=0, stdout="x86_64\n")) as run:
                with self.assertRaisesRegex(ValueError, "BROKER_ARM64_PYTHON_REQUIRED"):
                    build_termix_broker.build(Path("fixture-python"), output)
            run.assert_called_once()
            self.assertFalse(output.parent.exists())

    def test_non_macos_build_is_refused_before_subprocesses_or_output(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "not-created/broker"
            with mock.patch.object(build_termix_broker.platform, "system", return_value="Linux"), \
                    mock.patch.object(build_termix_broker.subprocess, "run") as run:
                with self.assertRaisesRegex(ValueError, "BROKER_MACOS_REQUIRED"):
                    build_termix_broker.build(Path("fixture-python"), output)
                run.assert_not_called()
            self.assertFalse(output.parent.exists())

    def test_synthetic_arm_build_freezes_and_self_checks_only_the_arm_target(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / "project"
            (source / "tools").mkdir(parents=True)
            (source / "tools/packaged_bridge_entry.py").write_text("# fixture entry\n")
            output = root / "result/broker"
            commands = []

            def run(command, **_):
                commands.append(command)
                if command[0] == "/usr/bin/lipo":
                    return types.SimpleNamespace(returncode=0, stdout="arm64 x86_64\n")
                if "PyInstaller" in command:
                    bundle = Path(command[command.index("--distpath") + 1]) / "local-broker"
                    bundle.mkdir(parents=True)
                    (bundle / "local-broker").write_text("fixture binary")
                    return types.SimpleNamespace(returncode=0)
                self.assertEqual(command[:2], ["/usr/bin/arch", "-arm64"])
                self.assertEqual(command[-1], "--self-check")
                return types.SimpleNamespace(returncode=0, stdout=json.dumps({"ok": True, "version": VERSION}))

            with mock.patch.object(build_termix_broker, "BASE", source), \
                    mock.patch.object(build_termix_broker.platform, "system", return_value="Darwin"), \
                    mock.patch.object(build_termix_broker, "payload_files", return_value={}), \
                    mock.patch.object(build_termix_broker, "collect_licenses"), \
                    mock.patch.object(build_termix_broker.subprocess, "run", side_effect=run):
                result = build_termix_broker.build(Path("fixture-python"), output)
            frozen = next(command for command in commands if "PyInstaller" in command)
            self.assertEqual(frozen[frozen.index("--target-arch") + 1], "arm64")
            self.assertEqual(len([command for command in commands if command[0] == "/usr/bin/arch"]), 1)
            self.assertEqual(result["architecture"], "arm64")
            self.assertEqual(json.loads((output / "broker-manifest.json").read_text())["architecture"], "arm64")

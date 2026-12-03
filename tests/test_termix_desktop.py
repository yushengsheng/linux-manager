import contextlib
import errno
import fcntl
import io
import json
import os
from pathlib import Path
import plistlib
import signal
import subprocess
import tempfile
import threading
import time
import unittest
from unittest import mock

from linux_manager import desktop
from linux_manager.paths import data_directory


class TermixDesktopTests(unittest.TestCase):
    def test_source_rejects_os_below_the_pinned_runtime_minimum_before_dependencies(self):
        with mock.patch.object(desktop.sys, "platform", "darwin"), \
             mock.patch.object(desktop.platform, "mac_ver", return_value=("13.4.1", (), "")), \
             mock.patch.object(desktop, "node_executable") as node:
            with self.assertRaisesRegex(RuntimeError, "macOS 13.5"):
                desktop.check_environment()
        node.assert_not_called()
        with mock.patch.object(desktop.sys, "platform", "darwin"), \
             mock.patch.object(desktop.platform, "mac_ver", return_value=("13.5", (), "")), \
             mock.patch.object(desktop.platform, "machine", return_value="arm64"), \
             mock.patch.object(desktop, "node_executable", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "Node.js"):
                desktop.check_environment()

    def test_intel_source_is_rejected_before_dependency_or_process_checks(self):
        for architecture in ("x86_64", "x64"):
            with self.subTest(architecture=architecture), \
                 mock.patch.object(desktop.sys, "platform", "darwin"), \
                 mock.patch.object(desktop.platform, "mac_ver", return_value=("13.5", (), "")), \
                 mock.patch.object(desktop.platform, "machine", return_value=architecture), \
                 mock.patch.object(desktop, "node_executable") as node:
                with self.assertRaisesRegex(RuntimeError, "M 系列"):
                    desktop.check_environment()
            node.assert_not_called()

    def test_node_runtime_accepts_native_arm_and_rejects_emulated_or_old_node(self):
        for metadata, message in (("24.0.0 x64", "原生 arm64"), ("22.11.0 arm64", "版本过低"),
                                  ("invalid arm64", "无法核对")):
            with self.subTest(metadata=metadata), \
                 mock.patch.object(desktop, "node_executable", return_value="/fixture/node"), \
                 mock.patch.object(desktop.subprocess, "check_output", return_value=metadata):
                with self.assertRaisesRegex(RuntimeError, message):
                    desktop.check_node_runtime()
        with mock.patch.object(desktop, "node_executable", return_value="/fixture/node"), \
             mock.patch.object(desktop.subprocess, "check_output", return_value="22.12.0 arm64"):
            self.assertEqual(desktop.check_node_runtime(), "/fixture/node")

    def test_environment_check_does_not_open_archives_or_start_ui(self):
        with mock.patch("sys.argv", ["source", "--desktop-data", "--self-check"]), \
             mock.patch.object(desktop, "check_environment", return_value=Path("/fictional/runtime")), \
             mock.patch.object(desktop, "run_desktop") as launch, \
             mock.patch("linux_manager.models.Store") as store, contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(desktop.main(), 0)
        launch.assert_not_called()
        store.assert_not_called()

    def test_unreadable_archive_uses_a_safe_native_startup_error(self):
        from linux_manager.models import ManagerError
        with mock.patch("sys.argv", ["source", "--desktop-data"]), \
             mock.patch.object(desktop, "check_environment", return_value=Path("/fictional/runtime")), \
             mock.patch.object(desktop, "run_desktop", side_effect=ManagerError("档案损坏，已阻止覆盖。")), \
             mock.patch.object(desktop, "notify") as notify:
            self.assertEqual(desktop.main(), 1)
        notify.assert_called_once_with("档案损坏，已阻止覆盖。", error=True)

    def test_existing_application_lock_prevents_a_second_broker(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            with (directory / "application.lock").open("a") as current:
                fcntl.flock(current, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with mock.patch("linux_manager.desktop_bridge.DesktopBroker") as broker, \
                     mock.patch("linux_manager.desktop_service.LocalService") as service, \
                     mock.patch.object(desktop, "notify") as notify:
                    self.assertEqual(desktop.run_desktop(directory, Path("/fictional/runtime")), 0)
            service.assert_not_called()
            broker.assert_not_called()
            self.assertIn("已在运行", notify.call_args.args[0])

    def test_termix_state_is_nested_without_moving_the_original_store(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            original = directory / "profiles.json"
            original.write_text("fixture unchanged")
            broker = mock.MagicMock()
            broker.environment.return_value = {"LM_BRIDGE_TOKEN": "fictional-session-token"}
            context = mock.MagicMock()
            context.__enter__.return_value = broker
            service = mock.Mock()
            service.error_message.side_effect = str
            child = mock.Mock()
            read_descriptor, write_descriptor = os.pipe()
            os.write(write_descriptor, b"startup fictional-session-token\n")
            os.close(write_descriptor)
            child.stdout = os.fdopen(read_descriptor, "rb", buffering=0)
            child.pid = 43210
            child.wait.return_value = 0
            child.poll.return_value = 0
            with mock.patch("linux_manager.desktop_bridge.DesktopBroker", return_value=context), \
                 mock.patch("linux_manager.desktop_service.LocalService", return_value=service) as create_service, \
                 mock.patch.object(desktop, "check_local_ports"), \
                 mock.patch.object(desktop, "stop_runner_group") as stop_group, \
                 mock.patch.object(desktop.shutil, "which", return_value="/fixture/bin/node"), \
                 mock.patch.object(desktop.subprocess, "Popen", return_value=child) as launch:
                self.assertEqual(desktop.run_desktop(directory, Path("/fictional/runtime")), 0)
            create_service.assert_called_once_with(directory)
            self.assertEqual(original.read_text(), "fixture unchanged")
            self.assertEqual(launch.call_args.kwargs["env"]["TERMIX_DATA_DIR"], str(directory / "termix"))
            self.assertEqual(launch.call_args.kwargs["env"]["LM_RESTART_ONLY"], "true")
            self.assertEqual(launch.call_args.args[0][1], str(desktop.BASE / "desktop/source-runner.mjs"))
            self.assertEqual(launch.call_args.args[0][-1], str(directory / "termix"))
            self.assertNotIn("scripts/dev.mjs", launch.call_args.args[0])
            self.assertTrue(launch.call_args.kwargs["start_new_session"])
            self.assertNotIn("fictional-session-token", (directory / "termix/startup.log").read_text())
            self.assertEqual((directory / "termix/startup.log").stat().st_mode & 0o777, 0o600)
            child.terminate.assert_not_called()
            stop_group.assert_called_once_with(child)
            self.assertTrue(child.stdout.closed)

    def test_legacy_source_window_without_a_lock_prevents_duplicate_start(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            (directory / "window-state.json").write_text(json.dumps({"pid": 43210, "title": desktop.APP_NAME, "mapped": True}))
            command = f"/fixture/python3 '{desktop.BASE / 'linux服务器管理.py'}' --desktop-data"
            with mock.patch.object(desktop.os, "kill") as alive, \
                 mock.patch.object(desktop.subprocess, "run", side_effect=[mock.Mock(stdout="/fixture/python3\n"), mock.Mock(stdout=command)]) as inspect, \
                 mock.patch.object(desktop, "notify") as notify, \
                 mock.patch.object(desktop, "check_local_ports") as ports, \
                 mock.patch("linux_manager.desktop_bridge.DesktopBroker") as broker, \
                 mock.patch("linux_manager.desktop_service.LocalService") as service:
                self.assertEqual(desktop.run_desktop(directory, Path("/fictional/runtime")), 0)
            alive.assert_called_once_with(43210, 0)
            self.assertEqual(inspect.call_count, 2)
            ports.assert_not_called()
            service.assert_not_called()
            broker.assert_not_called()
            self.assertIn("原有程序窗口", notify.call_args.args[0])

    def test_a_stale_or_reused_window_pid_is_not_an_application_match(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            (directory / "window-state.json").write_text(json.dumps({"pid": 43210}))
            with mock.patch.object(desktop.os, "kill", side_effect=ProcessLookupError), \
                 mock.patch.object(desktop.subprocess, "run") as inspect:
                self.assertFalse(desktop.legacy_instance_running(directory))
                inspect.assert_not_called()
            for command in ("/fixture/python3 /unrelated/project/linux服务器管理.py --desktop-data",
                            f"/fixture/python3 -c 'print(\"{desktop.BASE / 'linux服务器管理.py'}\")'"):
                with mock.patch.object(desktop.os, "kill"), \
                     mock.patch.object(desktop.subprocess, "run", side_effect=[mock.Mock(stdout="/fixture/python3"), mock.Mock(stdout=command)]):
                    self.assertFalse(desktop.legacy_instance_running(directory))

    def test_legacy_bundle_requires_its_exact_executable_and_bundle_identity(self):
        with tempfile.TemporaryDirectory() as folder:
            directory = Path(folder)
            (directory / "window-state.json").write_text(json.dumps({"pid": 43210}))
            bundle = directory / "linux服务器管理.app"
            (bundle / "Contents").mkdir(parents=True)
            executable = bundle / "Contents/MacOS/linux服务器管理"
            for identifier, expected in (("local.linuxservermanager.desktop", True), ("unrelated.app", False)):
                with (bundle / "Contents/Info.plist").open("wb") as stream:
                    plistlib.dump({"CFBundleIdentifier": identifier}, stream)
                with mock.patch.object(desktop.os, "kill"), \
                     mock.patch.object(desktop.subprocess, "run", side_effect=[mock.Mock(stdout=str(executable)), mock.Mock(stdout=str(executable))]):
                    self.assertEqual(desktop.legacy_instance_running(directory), expected)

    def test_port_conflict_never_starts_a_broker_or_kills_an_existing_process(self):
        with tempfile.TemporaryDirectory() as folder, \
             mock.patch.object(desktop, "check_local_ports", side_effect=RuntimeError("端口冲突")), \
             mock.patch("linux_manager.desktop_bridge.DesktopBroker") as broker, \
             mock.patch("linux_manager.desktop_service.LocalService") as service, \
             mock.patch.object(desktop.subprocess, "Popen") as launch:
            with self.assertRaisesRegex(RuntimeError, "端口冲突"):
                desktop.run_desktop(Path(folder), Path("/fictional/runtime"))
        service.assert_not_called()
        broker.assert_not_called()
        launch.assert_not_called()

    def test_port_preflight_checks_both_families_without_connecting(self):
        probes = []
        def socket_for(family, _kind):
            probe = mock.MagicMock()
            probe.__enter__.return_value = probe
            if family == desktop.socket.AF_INET6:
                probe.bind.side_effect = OSError(errno.EAFNOSUPPORT, "fixture")
            probes.append(probe)
            return probe
        with mock.patch.object(desktop.socket, "socket", side_effect=socket_for):
            desktop.check_local_ports()
        self.assertEqual(len(probes), 4)
        for probe in probes:
            probe.connect.assert_not_called()

    def test_group_cleanup_terminates_only_this_invocations_orphaned_descendants(self):
        child = mock.Mock(pid=43210)
        child.poll.return_value = 0
        with mock.patch.object(desktop, "_group_exists", side_effect=[True, True, False, False]), \
             mock.patch.object(desktop.os, "killpg") as terminate, \
             mock.patch.object(desktop.time, "monotonic", side_effect=[0, 1]), \
             mock.patch.object(desktop.time, "sleep"):
            desktop.stop_runner_group(child)
        terminate.assert_called_once_with(43210, signal.SIGTERM)
        child.wait.assert_called_once_with(timeout=2)
        child.terminate.assert_not_called()

    def test_group_cleanup_escalates_only_this_group_after_the_grace_period(self):
        child = mock.Mock(pid=43210)
        with mock.patch.object(desktop, "_group_exists", return_value=True), \
             mock.patch.object(desktop.os, "killpg") as terminate, \
             mock.patch.object(desktop.time, "monotonic", side_effect=[0, 13]):
            desktop.stop_runner_group(child)
        self.assertEqual(terminate.call_args_list, [mock.call(43210, signal.SIGTERM), mock.call(43210, signal.SIGKILL)])
        child.wait.assert_called_once_with(timeout=2)

    def test_invalid_group_identifier_never_signals_an_existing_group(self):
        with mock.patch.object(desktop.os, "killpg") as terminate:
            with self.assertRaisesRegex(RuntimeError, "进程状态无法核对"):
                desktop.stop_runner_group(mock.Mock(pid=1))
        terminate.assert_not_called()

    def test_monitor_does_not_hang_when_an_exited_runners_pipe_is_still_open(self):
        read_descriptor, write_descriptor = os.pipe()
        child = mock.Mock()
        child.stdout = os.fdopen(read_descriptor, "rb", buffering=0)
        child.poll.return_value = 0
        started = time.monotonic()
        try:
            self.assertEqual(desktop.monitor_runner(child, threading.Event(), mock.Mock()), 0)
        finally:
            child.stdout.close()
            os.close(write_descriptor)
        self.assertLess(time.monotonic() - started, 2)

    def test_source_runner_process_is_detected_before_its_backend_or_window_exists(self):
        import runpy
        probe = runpy.run_path(str(desktop.BASE / "tools/check_termix_renderer.py"))
        process = probe["Process"](43210, 43200, 43200, "fixture", f"/fixture/node '{desktop.BASE / 'desktop/source-runner.mjs'}'")
        with mock.patch("subprocess.run", return_value=mock.Mock(stdout="/fixture/node\n")):
            self.assertTrue(probe["manager_exists"]({process.pid: process}))

    def test_a_shell_or_node_expression_mentioning_the_source_runner_is_not_an_instance(self):
        import runpy
        probe = runpy.run_path(str(desktop.BASE / "tools/check_termix_renderer.py"))
        for executable, command in (
            ("/bin/zsh", f"/bin/zsh -c echo '{desktop.BASE / 'desktop/source-runner.mjs'}'"),
            ("/fixture/node", f"/fixture/node -e 'console.log(\"{desktop.BASE / 'desktop/source-runner.mjs'}\")'"),
        ):
            process = probe["Process"](43210, 43200, 43200, "fixture", command)
            with mock.patch("subprocess.run", return_value=mock.Mock(stdout=executable + "\n")):
                self.assertFalse(probe["manager_exists"]({process.pid: process}))

    def test_old_and_new_ui_share_the_existing_archive_location(self):
        from linux_manager.gui import data_directory as previous_location
        self.assertIs(previous_location, data_directory)
        with mock.patch("sys.argv", ["source", "--desktop-data"]):
            self.assertEqual(data_directory(), Path.home() / "Library/Application Support/linux服务器管理")


if __name__ == "__main__":
    unittest.main()

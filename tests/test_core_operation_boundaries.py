import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from linux_manager.controller import Controller
from linux_manager.models import Connection, ManagerError, Store, validate_port
from linux_manager.transport import Askpass, ConnectionInterrupted
from test_linux_manager import MemoryVault, REMOTE


class PortValidationTests(unittest.TestCase):
    def test_local_and_remote_reject_noninteger_values_without_truncation(self):
        for value in (True, False, 22.5, 22.0, float("inf"), None, [], {}):
            with self.subTest(value_type=type(value).__name__):
                with self.assertRaises(ManagerError):
                    validate_port(value)
                with self.assertRaises(REMOTE.OperationError):
                    REMOTE.port(value)

    def test_supported_integer_and_text_ports_keep_their_value(self):
        for value in (1, 22, 65535, "22", " 2201 "):
            self.assertEqual(validate_port(value), int(value))
            self.assertEqual(REMOTE.port(value), int(value))


class RestoreProjectBoundaryTests(unittest.TestCase):
    def test_mismatched_project_is_rejected_before_backups_or_system_changes(self):
        identifier = "a" * 24
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            backup = root / "tasks" / identifier / "backup"
            backup.mkdir(parents=True)
            (backup.parent / "status.json").write_text(json.dumps({"state": "succeeded"}))
            with mock.patch.object(REMOTE, "ROOT", root), \
                    mock.patch.object(REMOTE, "backup_files") as save, \
                    mock.patch.object(REMOTE, "arm_recovery") as arm, \
                    mock.patch.object(REMOTE, "restore_files") as restore, \
                    mock.patch.object(REMOTE, "command") as command, \
                    mock.patch.object(REMOTE, "firewall_snapshot") as firewall:
                for kind in ("security", "hysteria2", "reality", "xui"):
                    (backup / "manifest.json").write_text(json.dumps({"paths": [], "extra": {"service": kind}}))
                    with self.subTest(backup_service=kind), self.assertRaisesRegex(REMOTE.OperationError, "不属于当前所选项目"):
                        REMOTE.configuration_restore({"backup_id": identifier, "service": "nginx"})
                for operation in (save, arm, restore, command, firewall):
                    operation.assert_not_called()

    def test_matching_project_and_legacy_request_restore_the_original_scope(self):
        identifier = "a" * 24
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            backup = root / "tasks" / identifier / "backup"
            backup.mkdir(parents=True)
            (backup.parent / "status.json").write_text(json.dumps({"state": "succeeded"}))
            (backup / "manifest.json").write_text(json.dumps({"paths": [], "extra": {"service": "nginx"}}))
            with mock.patch.object(REMOTE, "ROOT", root), \
                    mock.patch.object(REMOTE, "backup_files"), \
                    mock.patch.object(REMOTE, "arm_recovery"), \
                    mock.patch.object(REMOTE, "restore_files") as restore, \
                    mock.patch.object(REMOTE, "unit_info", return_value={}), \
                    mock.patch.object(REMOTE, "firewall_snapshot", return_value={"active": False}):
                for params in ({"backup_id": identifier, "service": "nginx"}, {"backup_id": identifier}):
                    self.assertEqual(REMOTE.configuration_restore(params)["restored"], "nginx")
                self.assertEqual(restore.call_count, 2)
                restore.assert_called_with(identifier, project_only=True)


class EndpointRetryTests(unittest.TestCase):
    def test_candidate_identity_mismatch_stops_before_any_candidate_request(self):
        with tempfile.TemporaryDirectory() as folder:
            controller = Controller(Store(Path(folder), MemoryVault()))
            original = Connection(host="fixture.invalid", username="fixture", password="fictional-password")
            candidate = original.changed(port=2201)
            old_ssh, candidate_ssh = mock.Mock(), mock.Mock()
            old_ssh.call.side_effect = ConnectionInterrupted("fixture-old-port-closed")
            controller.transport = mock.Mock(side_effect=lambda connection, fresh=False: old_ssh if connection == original else candidate_ssh)
            controller.trust_same_server = mock.Mock(side_effect=ManagerError("fixture-identity-mismatch"))
            with mock.patch("linux_manager.controller.time.sleep"), self.assertRaisesRegex(ManagerError, "fixture-identity-mismatch"):
                controller.retry_call(original, {"action": "task"}, fallback=candidate)
            old_ssh.call.assert_called_once()
            candidate_ssh.call.assert_not_called()
            controller.trust_same_server.assert_called_once_with(old_ssh, candidate_ssh)

    def test_closed_old_port_tries_verified_candidate_without_resubmitting(self):
        with tempfile.TemporaryDirectory() as folder:
            controller = Controller(Store(Path(folder), MemoryVault()))
            original = Connection(host="fixture.invalid", username="fixture", password="fictional-password")
            candidate = original.changed(port=2201)
            request = {"action": "task_lookup", "task_id": "a" * 24}
            calls = []
            def transport(connection, fresh=False):
                ssh = mock.Mock()
                def call(payload, **kwargs):
                    calls.append((connection.port, payload))
                    if connection.port == original.port:
                        raise ConnectionInterrupted("fixture-old-port-closed")
                    return {"task": {"id": request["task_id"]}}
                ssh.call.side_effect = call
                return ssh
            controller.transport = mock.Mock(side_effect=transport)
            controller.trust_same_server = mock.Mock()
            with mock.patch("linux_manager.controller.time.sleep"):
                result = controller.retry_call(original, request, fallback=candidate)
            self.assertEqual(result["task"]["id"], request["task_id"])
            self.assertEqual(calls, [(original.port, request), (candidate.port, request)])
            controller.trust_same_server.assert_called_once()

    def test_transient_drop_does_not_try_an_unapplied_password(self):
        with tempfile.TemporaryDirectory() as folder:
            controller = Controller(Store(Path(folder), MemoryVault()))
            original = Connection(host="fixture.invalid", username="fixture", password="fictional-password")
            candidate = original.changed(password="fictional-proposed-password")
            ssh = mock.Mock()
            ssh.call.side_effect = [ConnectionInterrupted("fixture-transient-drop"), {"state": "running"}]
            controller.transport = mock.Mock(return_value=ssh)
            with mock.patch("linux_manager.controller.time.sleep"):
                self.assertEqual(controller.retry_call(original, {"action": "task"}, fallback=candidate), {"state": "running"})
            self.assertTrue(all(call.args[0] == original for call in controller.transport.call_args_list))


class AskpassInitializationTests(unittest.TestCase):
    def test_bind_failure_closes_socket_removes_directory_and_clears_secret(self):
        with tempfile.TemporaryDirectory() as folder:
            askpass = Askpass(Path(folder), "fictional-password")
            server = mock.Mock()
            server.bind.side_effect = PermissionError("fixture-bind-denied")
            with mock.patch("linux_manager.transport.socket.socket", return_value=server):
                with self.assertRaises(PermissionError):
                    askpass.__enter__()
            self.assertTrue(askpass.stop.is_set())
            server.close.assert_called_once()
            self.assertFalse(Path(askpass.socket_directory.name).exists())
            self.assertEqual(askpass.secret, "")

    def test_helper_write_failure_stops_secret_server_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as folder:
            askpass = Askpass(Path(folder), "fictional-password")
            with mock.patch("linux_manager.transport.atomic_private", side_effect=OSError("fixture-write-denied")):
                with self.assertRaises(OSError):
                    askpass.__enter__()
            self.assertTrue(askpass.stop.is_set())
            self.assertFalse(askpass.thread.is_alive())
            self.assertEqual(askpass.server.fileno(), -1)
            self.assertFalse(Path(askpass.socket_directory.name).exists())
            self.assertEqual(askpass.secret, "")

    def test_thread_start_failure_preserves_original_error_and_cleans_up(self):
        with tempfile.TemporaryDirectory() as folder:
            askpass = Askpass(Path(folder), "fictional-password")
            with mock.patch("linux_manager.transport.threading.Thread.start", side_effect=RuntimeError("fixture-thread-start-denied")):
                with self.assertRaisesRegex(RuntimeError, "fixture-thread-start-denied"):
                    askpass.__enter__()
            self.assertTrue(askpass.stop.is_set())
            self.assertFalse(askpass.thread.is_alive())
            self.assertEqual(askpass.server.fileno(), -1)
            self.assertFalse(Path(askpass.socket_directory.name).exists())
            self.assertEqual(askpass.secret, "")

    def test_directory_cleanup_failure_still_clears_secret(self):
        with tempfile.TemporaryDirectory() as folder:
            askpass = Askpass(Path(folder), "fictional-password")
            askpass.socket_directory = mock.Mock()
            askpass.socket_directory.cleanup.side_effect = OSError("fixture-cleanup-denied")
            with self.assertRaisesRegex(OSError, "fixture-cleanup-denied"):
                askpass.__exit__()
            self.assertEqual(askpass.secret, "")


if __name__ == "__main__":
    unittest.main()

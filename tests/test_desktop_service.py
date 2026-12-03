import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest import mock

from linux_manager import APP_NAME, VERSION
from linux_manager.controller import Controller
from linux_manager.desktop_service import LocalService, ServiceError, service_catalog
from linux_manager.models import Connection, Store
from linux_manager.oauth_contract import OAUTH_PROVIDERS
from linux_manager.transport import WaitingStopped
from linux_manager.vault import vault_alias


class MemoryVault:
    def __init__(self):
        self.items = {}

    def get(self, identifier):
        return self.items.get(identifier, {}).copy()

    def put(self, identifier, values):
        self.items[identifier] = values.copy()

    def delete(self, identifier):
        self.items.pop(identifier, None)


class DesktopServiceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = Store(self.root, MemoryVault())
        self.profile = Connection(label="测试服务器", host="fixture.invalid", username="fixture", password="fictional-login-password")
        self.store.save([self.profile])
        self.controller = mock.Mock(spec=Controller)
        self.controller.connection_status.return_value = {"state": "connected"}
        self.controller.inspect.return_value = {"accounts": [], "projects": []}
        self.ssh = self.controller.transport.return_value
        self.ssh.trusted.return_value = True
        self.ssh.known_hosts = self.root / "fixture-known-hosts"
        self.ssh.known_hosts.write_text("fixture.invalid ssh-ed25519 ZmljdGlvbmFs\n")
        self.service = LocalService(store=self.store, controller=self.controller)
        self.service._reports[self.profile.identifier] = {"checked": True}
        self.addCleanup(self.service.close)

    def call(self, method, **params):
        return self.service.dispatch(method, params)

    def wait_job(self, identifier):
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            result = self.call("tasks.poll", job_id=identifier)
            if result["state"] != "running":
                return result
            time.sleep(0.005)
        self.fail("fixture worker did not finish")

    def test_bootstrap_does_not_publish_connection_secrets_or_addresses(self):
        result = self.call("bootstrap")
        encoded = json.dumps(result)
        for secret in (self.profile.host, self.profile.username, self.profile.password):
            self.assertNotIn(secret, encoded)
        self.assertEqual(result["selected_profile_id"], self.profile.identifier)
        self.assertEqual({item["id"] for item in result["oauth_providers"]}, set(OAUTH_PROVIDERS))

    def test_app_info_uses_source_identity_while_busy_without_reading_profiles_or_credentials(self):
        self.controller.reset_mock()
        self.service._operation.acquire()
        try:
            with mock.patch.object(self.store, "profiles", side_effect=AssertionError("metadata read profiles")), \
                    mock.patch.object(self.store.vault, "get", side_effect=AssertionError("metadata read credentials")):
                self.assertEqual(self.call("app.info"), {"name": APP_NAME, "version": VERSION})
            self.assertEqual(self.controller.mock_calls, [])
            self.assertEqual(self.call("tasks.state", summary=True), {"busy": True, "job": None})
        finally:
            self.service._operation.release()

    def test_explicit_profile_details_excludes_passwords_and_keeps_nonsecret_edit_fields(self):
        result = self.call("profiles.details")
        self.assertEqual(result["host"], self.profile.host)
        self.assertEqual(result["username"], self.profile.username)
        self.assertNotIn("password", result)
        self.assertNotIn("sudo_password", result)
        self.assertNotIn("key_passphrase", result)

    def test_task_state_summary_keeps_progress_without_copying_or_publishing_the_result(self):
        class ResultMustNotBeRead:
            def __deepcopy__(self, memo):
                raise AssertionError("summary read a task result")

        identifier = "fixture-status-job"
        self.service._active_job = identifier
        self.service._jobs[identifier] = {
            "job_id": identifier, "profile_id": self.profile.identifier, "operation": "updates",
            "state": "succeeded", "progress": {"message": "fixture complete", "progress": 100,
                                                  "result": ResultMustNotBeRead(), "events": ResultMustNotBeRead()},
            "result": ResultMustNotBeRead(),
        }
        result = self.call("tasks.state", summary=True)
        self.assertFalse(result["busy"])
        self.assertEqual(result["job"]["state"], "succeeded")
        self.assertEqual(result["job"]["progress"]["progress"], 100)
        self.assertNotIn("result", result["job"])
        result["job"]["progress"]["message"] = "caller mutation"
        self.assertEqual(self.service._jobs[identifier]["progress"]["message"], "fixture complete")

    def test_task_state_summary_projects_nested_terminal_progress_and_still_redacts(self):
        identifier = "fixture-status-job"
        secret = "fixture-not-real-progress-credential"
        self.service._secret_values.add(secret)
        payload = {"report": "x" * 100000}
        progress = {"message": "fixture progress " + secret, "progress": 100, "task_id": "a" * 24,
                    "state": "succeeded", "result": payload, "events": [{"message": "x" * 1000}] * 120,
                    "user_code": "FIXTURE-CODE", "mode": "api-device", "ready": True, "password": secret}
        self.service._active_job = identifier
        self.service._jobs[identifier] = {
            "job_id": identifier, "profile_id": self.profile.identifier, "operation": "updates",
            "state": "succeeded", "progress": progress, "result": payload,
        }
        summary = self.call("tasks.state", summary=True)
        self.assertEqual(set(summary["job"]["progress"]),
                         {"message", "progress", "task_id", "state", "user_code", "mode", "ready"})
        self.assertEqual(summary["job"]["progress"]["progress"], 100)
        self.assertEqual(summary["job"]["progress"]["message"], "fixture progress [已隐藏]")
        self.assertNotIn(secret, json.dumps(summary))
        full = self.call("tasks.state")
        self.assertEqual(full["job"]["progress"]["result"], payload)
        self.assertEqual(len(full["job"]["progress"]["events"]), 120)
        self.assertEqual(self.call("tasks.poll")["progress"], full["job"]["progress"])
        self.assertLess(len(json.dumps(summary)), len(json.dumps(full)) // 100)

    def test_task_state_summary_excludes_wrong_progress_types_and_nonfinite_amounts(self):
        identifier = "fixture-status-job"
        self.service._active_job = identifier
        job = {"job_id": identifier, "state": "running", "progress": {
            "message": {"nested": "not a message"}, "task_id": [], "state": False,
            "mode": {}, "user_code": 123, "ready": "yes", "progress": float("inf"),
        }}
        self.service._jobs[identifier] = job
        self.assertEqual(self.call("tasks.state", summary=True)["job"]["progress"], {})
        job["progress"] = "malformed"
        self.assertNotIn("progress", self.call("tasks.state", summary=True)["job"])

    def test_task_state_default_and_bootstrap_keep_full_result_compatibility(self):
        identifier = "fixture-status-job"
        self.service._active_job = identifier
        self.service._jobs[identifier] = {
            "job_id": identifier, "profile_id": self.profile.identifier, "operation": "updates",
            "state": "succeeded", "result": {"report": "x" * 100000},
        }
        complete = self.call("tasks.state")
        self.assertEqual(self.call("bootstrap")["job"], complete["job"])
        self.assertEqual(self.call("tasks.poll")["result"], complete["job"]["result"])
        summary = self.call("tasks.state", summary=True)
        self.assertLess(len(json.dumps(summary)), len(json.dumps(complete)) // 100)
        self.assertEqual(complete["job"]["result"]["report"], "x" * 100000)
        for value in ("true", 1, None):
            with self.subTest(value=value), self.assertRaises(ServiceError):
                self.call("tasks.state", summary=value)

    def test_task_state_summary_preserves_busy_authority_without_a_job(self):
        self.service._operation.acquire()
        try:
            self.assertEqual(self.call("tasks.state", summary=True), {"busy": True, "job": None})
        finally:
            self.service._operation.release()

    def test_unknown_method_cannot_call_remote_or_select_a_target(self):
        for name in ("shell", "transport.call", "__dict__", "os.system"):
            with self.subTest(name=name), self.assertRaises(ServiceError) as error:
                self.call(name)
            self.assertEqual(error.exception.code, "METHOD_NOT_FOUND")
        self.controller.transport.assert_not_called()

    def test_request_params_and_operation_fields_are_strict(self):
        with self.assertRaises(ServiceError):
            self.service.dispatch("bootstrap", [])
        with self.assertRaises(ServiceError):
            self.call("tasks.submit", params={"operation": "updates", "command": "do-not-execute"})
        self.controller.execute.assert_not_called()

    def test_one_worker_locks_target_and_mutations_but_keeps_progress_readable(self):
        entered = threading.Event()
        release = threading.Event()
        self.addCleanup(release.set)

        def execute(connection, values, progress):
            progress({"task_id": "a" * 24, "message": "fixture progress", "progress": 33})
            entered.set()
            release.wait(2)
            return {"id": "a" * 24, "state": "succeeded"}, connection

        self.controller.execute.side_effect = execute
        first = self.call("tasks.submit", params={"operation": "updates", "enabled": True})
        self.assertTrue(entered.wait(1))
        self.assertTrue(self.call("tasks.state")["busy"])
        lightweight = self.call("connection.state")
        self.assertTrue(lightweight["busy"])
        self.assertEqual(lightweight["job"]["job_id"], first["job_id"])
        self.assertEqual(set(lightweight["job"]), {"job_id", "profile_id", "operation", "state"})
        self.assertEqual(self.call("tasks.poll")["progress"]["task_id"], "a" * 24)
        for method, params in (("profiles.select", {}), ("profiles.remove", {}), ("inspect", {}),
                               ("tasks.submit", {"params": {"operation": "updates", "enabled": True}})):
            with self.subTest(method=method), self.assertRaises(ServiceError) as error:
                self.call(method, **params)
            self.assertEqual(error.exception.code, "BUSY")
        release.set()
        self.assertEqual(self.wait_job(first["job_id"])["state"], "succeeded")
        self.controller.execute.assert_called_once()
        self.assertEqual(self.controller.execute.call_args.args[0].identifier, self.profile.identifier)

    def test_stop_waiting_cancels_local_wait_without_submitting_again(self):
        entered = threading.Event()
        values = {"operation": "deploy", "service": "nginx", "port": 80}
        self.controller.deployment_preview.return_value = {"fingerprint": "fictional-preview", "version": "fixture-version", "installed": False}
        plan = self.call("deployment.preview", params=values)

        def execute(connection, params, progress, cancel_event):
            progress({"task_id": "b" * 24})
            entered.set()
            if cancel_event.wait(2):
                raise WaitingStopped("已停止本机等待；远端继续。")
            return {}, connection

        self.controller.execute.side_effect = execute
        job = self.call("tasks.submit", params=values | {"deployment_fingerprint": "fictional-preview", "preview_id": plan["preview_id"]})
        self.assertTrue(entered.wait(1))
        self.call("tasks.stop_waiting", job_id=job["job_id"])
        self.assertEqual(self.wait_job(job["job_id"])["state"], "stopped")
        self.controller.retry_call.return_value = {"task": {"id": "b" * 24, "state": "running"}}
        self.call("tasks.lookup", task_id="b" * 24)
        self.controller.retry_call.assert_called_once_with(mock.ANY, {"action": "task_lookup", "task_id": "b" * 24})
        self.controller.execute.assert_called_once()

    def test_deployment_requires_exact_preview_and_keeps_official_resolved_version(self):
        self.controller.deployment_preview.return_value = {"fingerprint": "fixture-plan", "version": "fixture-version", "installed": False}
        plan = self.call("deployment.preview", params={"service": "nginx", "port": 80})
        with self.assertRaises(ServiceError) as error:
            self.call("tasks.submit", params={"operation": "deploy", "service": "nginx", "port": 81,
                                             "preview_id": plan["preview_id"], "deployment_fingerprint": "fixture-plan"})
        self.assertEqual(error.exception.code, "PREVIEW_CHANGED")
        self.controller.execute.return_value = ({"state": "succeeded"}, self.profile)
        job = self.call("tasks.submit", params={"operation": "deploy", "service": "nginx", "port": 80,
                                                "preview_id": plan["preview_id"], "deployment_fingerprint": "fixture-plan"})
        self.wait_job(job["job_id"])
        self.assertEqual(self.controller.execute.call_args.args[1]["version"], "fixture-version")

    def test_previews_with_the_same_remote_state_keep_independent_parameters(self):
        self.controller.deployment_preview.return_value = {"fingerprint": "same-state", "version": "fixture-version", "installed": True}
        first = self.call("deployment.preview", params={"service": "nginx", "port": 8080})
        second = self.call("deployment.preview", params={"service": "nginx", "port": 8081})
        self.assertEqual(first["fingerprint"], second["fingerprint"])
        self.assertNotEqual(first["preview_id"], second["preview_id"])
        self.controller.execute.return_value = ({"state": "succeeded"}, self.profile)
        for plan, port in ((first, 8080), (second, 8081)):
            job = self.call("tasks.submit", params={"operation": "deploy", "service": "nginx", "version": "fixture-version",
                                                   "deployment_fingerprint": plan["fingerprint"], "preview_id": plan["preview_id"]})
            self.assertEqual(self.wait_job(job["job_id"])["state"], "succeeded")
            values = self.controller.execute.call_args.args[1]
            self.assertEqual(values["port"], port)
            self.assertNotIn("preview_id", values)

    def test_uninstall_uses_its_own_reviewed_preview_and_keeps_the_remote_fingerprint(self):
        self.controller.uninstall_preview.return_value = {"fingerprint": "fixture-uninstall", "remove_paths": ["/opt/fixture"]}
        plan = self.call("uninstall.preview", params={"service": "nginx", "keep_data": True})
        self.controller.execute.return_value = ({"state": "succeeded"}, self.profile)
        job = self.call("tasks.submit", params={"operation": "uninstall", "service": "nginx", "keep_data": True,
                                               "preview_id": plan["preview_id"], "uninstall_fingerprint": plan["fingerprint"]})
        self.assertEqual(self.wait_job(job["job_id"])["state"], "succeeded")
        values = self.controller.execute.call_args.args[1]
        self.assertEqual(values["uninstall_fingerprint"], "fixture-uninstall")
        self.assertNotIn("preview_id", values)

    def test_preview_id_cannot_be_omitted_or_reused_for_another_target_or_operation(self):
        self.controller.deployment_preview.return_value = {"fingerprint": "same-state", "version": "fixture-version"}
        plan = self.call("deployment.preview", params={"service": "nginx", "port": 8080})
        other = self.profile.changed(identifier="e" * 16)
        self.service._profiles.append(other)
        request = {"operation": "deploy", "service": "nginx", "deployment_fingerprint": plan["fingerprint"]}
        for params in (request, request | {"preview_id": "unknown"}):
            with self.assertRaises(ServiceError) as error:
                self.call("tasks.submit", params=params)
            self.assertEqual(error.exception.code, "PREVIEW_REQUIRED")
        with self.assertRaises(ServiceError):
            self.call("tasks.submit", profile_id=other.identifier, params=request | {"preview_id": plan["preview_id"]})
        with self.assertRaises(ServiceError):
            self.call("tasks.submit", params={"operation": "uninstall", "service": "nginx", "preview_id": plan["preview_id"]})
        with self.assertRaises(ServiceError) as error:
            self.call("tasks.submit", params=request | {"preview_id": plan["preview_id"], "service": "xui"})
        self.assertEqual(error.exception.code, "PREVIEW_CHANGED")
        self.controller.execute.assert_not_called()

    def test_profile_save_preserves_existing_secrets_if_omitted(self):
        self.call("profiles.save", profile={"id": self.profile.identifier, "label": "重命名"})
        profile = self.store.profiles()[0]
        self.assertEqual(profile.label, "重命名")
        self.assertEqual(profile.password, self.profile.password)
        self.assertFalse(self.service._reports)

    def test_unsaved_credentials_are_usable_for_this_session_without_persisting(self):
        self.call("profiles.save", profile={"id": self.profile.identifier, "remember": False})
        self.assertEqual(self.service._profile().password, self.profile.password)
        self.assertEqual(self.store.profiles()[0].password, "")

    def test_default_project_details_hide_secrets_but_explicit_reveal_restores_original_rows(self):
        secret = "fictional-panel-secret"
        self.controller.project_information.return_value = {"service": "xui", "data": {"panel_password": secret},
            "rows": [["管理密码", secret], ["网页入口", "https://fixture.invalid"]]}
        public = self.call("project.details", project_id="builtin:xui")
        self.assertNotIn(secret, json.dumps(public))
        revealed = self.call("project.reveal", project_id="builtin:xui")
        self.assertEqual(revealed["rows"][0][1], secret)
        self.assertNotIn(secret, json.dumps(self.call("bootstrap")))
        self.assertEqual(self.store.history(), [])

    def test_project_copy_reads_authoritative_value_and_does_not_accept_arbitrary_input(self):
        self.controller.project_information.return_value = {"rows": [["管理密码", "fictional-panel-secret"]]}
        with mock.patch("linux_manager.desktop_service.subprocess.run") as run:
            run.return_value.returncode = 0
            self.assertTrue(self.call("project.copy", project_id="xui", field="管理密码")["copied"])
            self.assertEqual(run.call_args.args[0], ["/usr/bin/pbcopy"])
            self.assertEqual(run.call_args.kwargs["input"], b"fictional-panel-secret")
        with self.assertRaises(ServiceError):
            self.call("project.qr", project_id="xui", value="untrusted-value")

    def test_ssh_password_only_reaches_backend_resolver_after_trust(self):
        metadata = self.service.resolve_auth(self.profile.identifier, metadata_only=True)
        self.assertNotIn("password", metadata)
        resolved = self.service.resolve_auth(self.profile.identifier)
        self.assertEqual(resolved["password"], self.profile.password)
        self.ssh.trusted.return_value = False
        self.assertFalse(self.service.resolve_auth(self.profile.identifier, metadata_only=True)["trusted"])
        with self.assertRaises(ServiceError) as error:
            self.service.resolve_auth(self.profile.identifier)
        self.assertEqual(error.exception.code, "TRUST_REQUIRED")

    def test_connection_state_is_a_lightweight_read_even_while_a_task_is_busy(self):
        self.service._operation.acquire()
        try:
            for state in ("connected", "reconnecting", "authentication_failed", "identity_changed", "disconnected"):
                self.controller.connection_status.return_value = {"state": state, "message": "untrusted diagnostic"}
                result = self.call("connection.state")
                row = result["profiles"][0]
                self.assertEqual(row["connection_state"], state)
                self.assertEqual(row["connected"], state == "connected")
                self.assertNotIn("untrusted diagnostic", json.dumps(result))
                self.assertNotIn(self.profile.password, json.dumps(result))
            self.assertTrue(result["busy"])
            self.controller.transport.assert_not_called()
            self.controller.inspect.assert_not_called()
        finally:
            self.service._operation.release()
        self.assertFalse(self.call("connection.state")["busy"])

    def test_reconfirm_identity_preserves_old_trust_and_disconnects_only_its_profile(self):
        self.ssh.fingerprint.return_value = ("SHA256:fictional-new-key", "fictional-new-host-key")
        scanned = self.call("connection.fingerprint")
        with self.assertRaises(ServiceError):
            self.call("connection.trust", fingerprint="SHA256:different-key", replace=True)
        self.call("connection.trust", fingerprint=scanned["fingerprint"], replace=True)
        self.ssh.replace_trust.assert_called_once_with("fictional-new-host-key")
        self.ssh.trust.assert_not_called()
        self.controller.disconnect_connection.assert_called_once_with(self.profile.identifier)
        self.assertNotIn(self.profile.identifier, self.service._reports)

    def test_local_client_restore_needs_no_saved_server(self):
        self.service._profiles = []
        self.service.selected_profile_id = None
        self.service.configurator = mock.Mock()
        self.service.configurator.backups_for.return_value = [{"id": "fixture-backup"}]
        self.service.configurator.restore.return_value = {"restored_id": "fixture-backup"}
        self.assertEqual(self.call("clients.backups", client="codex")["backups"], [{"id": "fixture-backup"}])
        self.assertEqual(self.call("clients.restore", client="codex", backup_id="fixture-backup")["restored_id"], "fixture-backup")
        self.controller.transport.assert_not_called()

    def test_manual_task_recovery_requests_the_nonblocking_remote_guard(self):
        self.controller.retry_call.return_value = {"id": "a" * 24, "state": "rolled_back"}
        self.call("tasks.recover", task_id="a" * 24)
        self.controller.retry_call.assert_called_once_with(mock.ANY, {"action": "recover", "task_id": "a" * 24, "only_if_idle": True})

    def test_manager_errors_redact_profile_values_and_unexpected_errors_are_generic(self):
        from linux_manager.models import ManagerError
        text = self.service.error_message(ManagerError(" ".join([self.profile.host, self.profile.username, self.profile.password])))
        self.assertNotIn(self.profile.password, text)
        self.assertNotIn(self.profile.host, text)
        self.assertNotIn(self.profile.username, text)
        self.assertNotIn("unexpected-secret", self.service.error_message(RuntimeError("unexpected-secret")))

    def test_defaults_match_existing_gui_contract(self):
        rows = {row["id"]: {field["name"]: field.get("default") for field in row["fields"]} for row in service_catalog()}
        self.assertEqual({name: row["port"] for name, row in rows.items()},
                         {"exchange": 26483, "hysteria2": 51752, "reality": 443, "xui": 2053, "nginx": 80, "cliproxyapi": 9229})
        self.assertEqual(rows["exchange"]["backend_port"], 18880)
        self.assertEqual(rows["cliproxyapi"]["backend_port"], 8317)

    def test_password_recovery_uses_only_current_hosts_existing_local_copy(self):
        identifier = "c" * 24
        self.service._reports.clear()
        self.controller.connection_status.return_value = {"state": "disconnected"}
        self.store.vault.put(vault_alias("task-password", identifier), {"host": "other-fixture.invalid", "password": "fictional-new-password"})
        with self.assertRaises(ServiceError):
            self.call("tasks.password.reveal", task_id=identifier)
        self.store.vault.put(vault_alias("task-password", identifier), {"host": self.profile.host, "password": "fictional-new-password"})
        self.store.record({"task_id": identifier, "server_id": self.profile.identifier, "operation": "password", "state": "succeeded"})
        result = self.call("tasks.password.reveal", task_id=identifier)
        self.assertIn("未记录 SSH 端口", result["message"])
        self.assertEqual(result["password"], "fictional-new-password")
        self.assertNotIn("fictional-new-password", json.dumps(self.call("bootstrap")))

    def test_node_qr_is_generated_locally_from_authoritative_project_value(self):
        self.controller.project_information.return_value = {"rows": [["节点链接", "vless://fictional-node@fixture.invalid:443"]]}
        result = self.call("project.qr", project_id="reality")
        import base64
        self.assertTrue(base64.b64decode(result["data_uri"].split(",", 1)[1]).startswith(b"\x89PNG"))
        self.assertEqual(self.store.history(), [])

    def test_supplemented_cliproxy_key_is_verified_before_local_save(self):
        from linux_manager.project_info import credential_alias
        self.ssh.call.return_value = {"verified": False}
        with self.assertRaises(ServiceError):
            self.call("projects.credentials.save", project_id="builtin:cliproxyapi", values={"management_key": "fictional-management-secret"})
        self.assertEqual(self.store.vault.get(credential_alias(self.profile, "cliproxyapi")), {})
        self.ssh.call.return_value = {"verified": True}
        self.call("projects.credentials.save", project_id="builtin:cliproxyapi", values={"management_key": "fictional-management-secret"})
        self.assertEqual(self.store.vault.get(credential_alias(self.profile, "cliproxyapi"))["management_key"], "fictional-management-secret")

    def test_client_adapter_uses_selected_authoritative_key_and_filters_nonchat_models(self):
        self.service.configurator = mock.Mock()
        self.service.configurator.configure.return_value = {"backup_id": "fictional-backup"}
        self.controller.project_information.return_value = {"service": "cliproxyapi", "data": {"installed": True,
            "api_keys": ["fictional-first-api-key", "fictional-second-api-key"]},
            "rows": [["API 基础地址", "https://fixture.invalid/v1"]]}
        with mock.patch("linux_manager.desktop_service.gateway_models", return_value=["fixture-model", "fixture-image-model"]) as read:
            result = self.call("clients.models", key_index=1)
            self.assertEqual(result["models"], ["fixture-model"])
            read.assert_called_once_with("https://fixture.invalid/v1", "fictional-second-api-key")
            self.call("clients.configure", client="codex", model="fixture-model", key_index=1)
        self.assertEqual(self.service.configurator.configure.call_args.args[2], "fictional-second-api-key")
        self.assertNotIn("fictional-second-api-key", json.dumps(result))

    def test_oauth_reuses_existing_browser_flow_without_putting_authorization_url_in_jobs(self):
        login = mock.Mock()
        login.cancel_event = threading.Event()
        self.controller.oauth_login.return_value = login

        def run(ready, progress):
            ready({"url": "https://auth.openai.com/fictional-authorization", "mode": "device", "user_code": "FICTIONAL"})
            return {"recognized": True}

        login.run.side_effect = run
        with mock.patch("linux_manager.oauth.open_authorization_browser", return_value=True) as browser:
            job = self.call("oauth.start", provider="codex")
            result = self.wait_job(job["job_id"])
        self.assertEqual(result["state"], "succeeded")
        browser.assert_called_once_with("https://auth.openai.com/fictional-authorization")
        self.assertNotIn("fictional-authorization", json.dumps(result))
        self.assertIsNone(self.service._private_oauth_ready)

    def test_backend_auth_will_not_fall_back_to_selected_profile_for_invalid_identifier(self):
        for identifier in (None, "", "../../fixture", "b" * 15):
            with self.subTest(identifier_kind=type(identifier).__name__), self.assertRaises(ServiceError):
                self.service.resolve_auth(identifier)

    def test_auth_metadata_does_not_reread_vault_or_private_key_and_sudo_uses_existing_fallback(self):
        key = self.root / "fixture-key"
        key.write_text("fictional-private-key-content")
        profile = self.profile.changed(auth="key", key_path=str(key), key_passphrase="fictional-key-passphrase")
        self.store.save([profile])
        self.service._reload()
        read_text = Path.read_text

        def read(path, *args, **kwargs):
            self.assertNotEqual(path, key, "metadata must not read private key content")
            return read_text(path, *args, **kwargs)

        with mock.patch.object(self.store.vault, "get", wraps=self.store.vault.get) as vault, mock.patch.object(Path, "read_text", autospec=True, side_effect=read):
            metadata = self.service.resolve_auth(profile.identifier, metadata_only=True)
            vault.assert_not_called()
        self.assertTrue(metadata["has_sudo_password"])
        for secret_field in ("password", "private_key", "passphrase", "sudo_password"):
            self.assertNotIn(secret_field, metadata)
        resolved = self.service.resolve_auth(profile.identifier)
        self.assertEqual(resolved["sudo_password"], profile.password)
        self.assertEqual(resolved["private_key"], "fictional-private-key-content")

    def test_management_lock_blocks_new_ssh_auth_but_allows_metadata(self):
        self.service._operation.acquire()
        try:
            self.assertEqual(self.service.resolve_auth(self.profile.identifier, metadata_only=True)["profile_id"], self.profile.identifier)
            with self.assertRaises(ServiceError) as error:
                self.service.resolve_auth(self.profile.identifier)
            self.assertEqual(error.exception.code, "BUSY")
        finally:
            self.service._operation.release()

    def test_offline_projects_read_only_the_selected_servers_metadata_cache(self):
        from linux_manager.project_cache import ProjectCache
        project = {"id": "external:systemd:fixture.service", "name": "cached service", "kind": "systemd", "state": "active",
                   "working_directory": "/opt/fixture", "capabilities": ["start", "stop"], "ports": [], "web_endpoints": []}
        ProjectCache(self.root).update(self.profile, projects=[project], builtins={"nginx": {"data": {
            "service": "nginx", "installed": True, "port": 8080, "host": self.profile.host, "password": "must-not-cache"}}})
        self.service.controller = Controller(self.store)
        self.service._reports.clear()
        other = self.profile.changed(identifier="b" * 16, host="other.invalid")
        self.service._profiles.append(other)
        with mock.patch.object(self.service.controller, "transport", side_effect=AssertionError("cache must not connect")), \
             mock.patch.object(self.store.vault, "get", side_effect=AssertionError("cache must not read credentials")):
            result = self.call("projects.cached", profile_id=self.profile.identifier)
            empty = self.call("projects.cached", profile_id=other.identifier)
        self.assertTrue(result["cached"])
        self.assertTrue(result["saved_at"])
        row = next(row for row in result["projects"] if row["id"] == project["id"])
        self.assertEqual(row["capabilities"], [])
        self.assertIn(["安装 / 工作目录", "/opt/fixture"], row["information"]["rows"])
        self.assertTrue(any(label == "保存时间" for label, _ in row["information"]["rows"]))
        self.assertTrue(any(row["id"] == "builtin:nginx" for row in result["projects"]))
        self.assertNotIn("must-not-cache", json.dumps(result))
        self.assertEqual(empty["projects"], [])
        with self.assertRaises(ServiceError):
            self.call("tasks.submit", params={"operation": "service", "service": "nginx", "action": "stop"})

    def test_existing_deployment_defaults_preserve_custom_values_for_all_six_services(self):
        from linux_manager.models import SERVICES
        for index, kind in enumerate(SERVICES):
            with self.subTest(service=kind):
                self.controller.project_information.return_value = {"data": {"installed": True, "port": 41000 + index,
                    "host": "application.fixture.invalid", "backend_port": 42000 + index, "version": "fictional-current-version",
                    "server_name": "cdn.fixture.invalid", "panel_username": "fixture-panel", "config_file": "/etc/nginx/fixture.conf",
                    "timers": {"linux-manager-cliproxyapi-update.timer": {"UnitFileState": "enabled"}},
                    "panel_password": "fictional-existing-secret", "api_keys": ["fictional-existing-key"]}}
                result = self.call("deployment.defaults", service=kind)
                values = result["values"]
                self.assertTrue(result["installed"])
                self.assertTrue(result["has_configuration"])
                self.assertEqual(values["port"], 41000 + index)
                self.assertEqual(values["host"], "application.fixture.invalid")
                self.assertEqual(values["version"], "fictional-current-version")
                self.assertEqual(values["version_policy"], "keep")
                self.assertNotIn("fictional-existing-secret", json.dumps(result))
                self.assertNotIn("fictional-existing-key", json.dumps(result))
                if kind in {"exchange", "cliproxyapi"}:
                    self.assertEqual(values["backend_port"], 42000 + index)
                if kind == "reality":
                    self.assertEqual(values["server_name"], "cdn.fixture.invalid")
                if kind == "xui":
                    self.assertEqual(values["panel_username"], "fixture-panel")
                if kind == "cliproxyapi":
                    self.assertTrue(values["auto_update"])

    def test_first_install_defaults_match_existing_gui_and_do_not_query_or_copy_secrets(self):
        self.controller.project_information.return_value = {"data": {"installed": False}}
        expected = {"exchange": 26483, "hysteria2": 51752, "reality": 443, "xui": 2053, "nginx": 80, "cliproxyapi": 9229}
        for kind, port in expected.items():
            with self.subTest(service=kind):
                result = self.call("deployment.defaults", service=kind)
                self.assertFalse(result["installed"])
                self.assertFalse(result["has_configuration"])
                self.assertEqual(result["values"]["port"], port)
                self.assertEqual(result["values"]["host"], "")
                self.assertEqual(result["values"]["version_policy"], "latest")
                self.assertEqual(result["values"]["version"], "")
        self.assertTrue(self.call("deployment.defaults", service="cliproxyapi")["values"]["auto_update"])

    def test_retained_configuration_and_nginx_config_file_follow_original_current_detection(self):
        self.controller.project_information.return_value = {"data": {"installed": False, "uninstalled": True,
            "port": 44444, "version": "fictional-retained-version"}}
        result = self.call("deployment.defaults", service="xui")
        self.assertFalse(result["installed"])
        self.assertTrue(result["has_configuration"])
        self.assertEqual(result["values"]["port"], 44444)
        self.assertEqual(result["values"]["version_policy"], "keep")
        result = self.call("deployment.defaults", service="nginx")
        self.assertFalse(result["has_configuration"])
        self.assertEqual(result["values"]["port"], 80)
        self.assertEqual(result["values"]["version_policy"], "latest")

    def test_existing_disabled_cliproxy_update_timer_is_not_enabled_by_defaults(self):
        self.controller.project_information.return_value = {"data": {"installed": True, "port": 44444,
            "timers": {"linux-manager-cliproxyapi-update.timer": {"UnitFileState": "disabled"}}}}
        self.assertFalse(self.call("deployment.defaults", service="cliproxyapi")["values"]["auto_update"])

    def test_first_cliproxy_key_generator_is_explicit_local_and_does_not_persist(self):
        before = dict(self.store.vault.items)
        result = self.call("deployment.generate_keys", service="cliproxyapi")
        self.assertEqual(set(result), {"management_key", "api_key"})
        self.assertNotEqual(result["management_key"], result["api_key"])
        self.assertGreaterEqual(len(result["management_key"]), 32)
        self.assertEqual(self.store.vault.items, before)
        self.controller.execute.assert_not_called()
        self.controller.project_information.assert_not_called()

    def test_successful_maintenance_refreshes_checked_state_for_next_operation(self):
        self.controller.execute.return_value = ({"id": "d" * 24, "state": "succeeded"}, self.profile)
        for _ in range(2):
            job = self.call("tasks.submit", params={"operation": "updates", "enabled": True})
            result = self.wait_job(job["job_id"])
            self.assertEqual(result["state"], "succeeded")
            self.assertIn(self.profile.identifier, self.service._reports)
        self.assertEqual(self.controller.execute.call_count, 2)
        self.assertEqual(self.controller.keep_connection.call_count, 2)
        self.assertEqual(self.controller.inspect.call_count, 2)

    def test_failed_post_success_refresh_preserves_successful_receipt_and_warns_without_rerun(self):
        from linux_manager.models import ManagerError
        self.controller.execute.return_value = ({"id": "e" * 24, "state": "succeeded"}, self.profile)
        self.controller.inspect.side_effect = ManagerError("fixture refresh failed " + self.profile.password)
        job = self.call("tasks.submit", params={"operation": "updates", "enabled": True})
        result = self.wait_job(job["job_id"])
        self.assertEqual(result["state"], "succeeded")
        self.assertEqual(result["result"]["status"]["id"], "e" * 24)
        self.assertEqual(result["result"]["status"]["state"], "succeeded")
        self.assertIn("不要重复执行", result["result"]["warning"])
        self.assertNotIn(self.profile.password, result["result"]["warning"])
        self.assertNotIn(self.profile.identifier, self.service._reports)
        self.controller.execute.assert_called_once()

    def test_blank_secret_fields_in_existing_profile_editor_preserve_verified_values(self):
        self.call("profiles.save", profile={"id": self.profile.identifier, "label": "新名称", "password": "",
                                          "key_passphrase": "", "sudo_password": ""})
        self.assertEqual(self.store.profiles()[0].password, self.profile.password)
        self.assertEqual(self.store.profiles()[0].label, "新名称")

    def test_security_plan_selects_last_verified_new_administrator_profile(self):
        updated = self.profile.changed(identifier="f" * 16, label="新管理员", username="newfixture")

        def plan(connection, options, progress):
            self.store.save([self.profile, updated])
            return {"complete": False, "connection": updated, "stages": [{"step": "fixture verified"}], "message": "fixture later step failed"}

        self.controller.security_plan.side_effect = plan
        job = self.call("security.plan", options={"mode": "create", "username": "newfixture"})
        result = self.wait_job(job["job_id"])
        self.assertEqual(result["state"], "failed")
        self.assertEqual(result["error"]["code"], "PLAN_INCOMPLETE")
        self.assertIn("later step failed", result["error"]["message"])
        self.assertFalse(result["result"]["complete"])
        self.assertEqual(result["result"]["stages"], [{"step": "fixture verified"}])
        self.assertEqual(result["result"]["connection"]["id"], updated.identifier)
        self.assertFalse(self.call("tasks.state")["busy"])
        self.assertEqual(self.service.selected_profile_id, updated.identifier)
        self.assertEqual(self.call("bootstrap")["selected_profile_id"], updated.identifier)

    def test_complete_security_plan_keeps_its_success_message_and_stages(self):
        self.controller.security_plan.return_value = {"complete": True, "connection": self.profile,
            "stages": [{"step": "fixture completed", "state": "succeeded"}], "message": "fixture plan completed"}
        job = self.call("security.plan", options={"mode": "rename", "username": self.profile.username})
        result = self.wait_job(job["job_id"])
        self.assertEqual(result["state"], "succeeded")
        self.assertTrue(result["result"]["complete"])
        self.assertEqual(result["result"]["message"], "fixture plan completed")
        self.assertNotIn("error", result)

    def test_login_changes_cannot_target_another_account_or_an_outdated_ssh_port(self):
        cases = [{"operation": "rename_user", "old_username": "otherfixture", "new_username": "newfixture"},
                 {"operation": "rename_user", "username": "otherfixture", "new_username": "newfixture"},
                 {"operation": "ssh", "username": "otherfixture", "port": 4444},
                 {"operation": "ssh", "username": self.profile.username, "old_port": 2222, "port": 4444}]
        for values in cases:
            with self.subTest(operation=values["operation"]), self.assertRaises(ServiceError):
                self.call("tasks.submit", params=values)
        self.controller.execute.assert_not_called()

    def test_ssh_change_uses_current_verified_account_and_old_port(self):
        self.controller.execute.return_value = ({"state": "succeeded"}, self.profile)
        job = self.call("tasks.submit", params={"operation": "ssh", "port": 4444, "allow_password": False, "allow_root": False})
        self.wait_job(job["job_id"])
        values = self.controller.execute.call_args.args[1]
        self.assertEqual(values["old_port"], self.profile.port)
        self.assertEqual(values["username"], self.profile.username)

    def test_explicit_account_details_preserve_key_paths_and_encryption_state_without_key_material(self):
        path = str(self.root / "fixture-private-key")
        self.controller.account_details.return_value = {"username": "fixture", "local_private_keys": [path],
            "local_key_encryption": {path: True}, "private_key": "fictional-private-key", "key_passphrase": "fictional-passphrase"}
        result = self.call("accounts.details", username="fixture")
        self.assertEqual(result["local_private_keys"], [path])
        self.assertEqual(result["local_key_encryption"], {path: True})
        self.assertNotIn("fictional-private-key", json.dumps(result))
        self.assertNotIn("fictional-passphrase", json.dumps(result))
        self.assertNotIn(path, json.dumps(self.call("bootstrap")))

    def test_supplemental_credentials_keep_hidden_password_when_user_only_edits_public_fields(self):
        from linux_manager.project_info import credential_alias
        project = "external:systemd:fixture.service"
        self.store.vault.put(credential_alias(self.profile, project), {"username": "fixture", "password": "fictional-existing-password", "notes": "old"})
        result = self.call("projects.credentials.save", project_id=project, values={"username": "fixture", "password": "", "notes": "new"})
        values = self.controller.save_external_project_credentials.call_args.args[2]
        self.assertEqual(values["password"], "fictional-existing-password")
        self.assertEqual(values["notes"], "new")
        self.assertNotIn("fictional-existing-password", json.dumps(result))
        self.store.vault.put(credential_alias(self.profile, "xui"), {"panel_username": "fixture", "panel_password": "fictional-existing-panel-password"})
        self.call("projects.credentials.save", project_id="builtin:xui", values={"username": "fixture", "password": ""})
        self.assertEqual(self.store.vault.get(credential_alias(self.profile, "xui"))["panel_password"], "fictional-existing-panel-password")

    def test_external_project_rows_work_without_tk_and_explicit_reveal_includes_saved_credentials(self):
        import sys
        project = {"id": "external:systemd:fixture.service", "name": "fixture app", "kind": "systemd", "state": "active",
                   "working_directory": "/opt/fixture", "ports": [], "web_endpoints": []}
        self.controller.external_project_information.return_value = {"project": project, "fingerprint": "fixture-fingerprint",
            "credentials": {"username": "fixture-panel", "password": "fictional-existing-external-password", "url": "https://fixture.invalid"}}
        with mock.patch.dict(sys.modules, {"tkinter": None}):
            public = self.call("project.details", project_id=project["id"])
        self.assertIn(["安装 / 工作目录", "/opt/fixture"], public["rows"])
        self.assertNotIn("fictional-existing-external-password", json.dumps(public))
        revealed = self.call("project.reveal", project_id=project["id"])
        self.assertIn(("登录密码（本机记录）", "fictional-existing-external-password"), revealed["rows"])
        self.assertIn(("项目管理网址", "https://fixture.invalid"), revealed["rows"])

    def test_copy_uses_exact_selected_row_when_labels_repeat(self):
        self.controller.project_information.return_value = {"rows": [["监听端口", "10000 / TCP"], ["监听端口", "20000 / UDP"]]}
        with mock.patch("linux_manager.desktop_service.subprocess.run") as run:
            run.return_value.returncode = 0
            self.call("project.copy", project_id="xui", field="监听端口", row_index=1)
            self.assertEqual(run.call_args.kwargs["input"], b"20000 / UDP")
        with self.assertRaises(ServiceError):
            self.call("project.copy", project_id="xui", field="不存在的字段", row_index=1)

    def test_legacy_gui_reexports_the_same_pure_information_formatter(self):
        from linux_manager import external_project_info, external_projects_gui
        self.assertIs(external_projects_gui.information_rows, external_project_info.information_rows)
        self.assertIs(external_projects_gui.KINDS, external_project_info.KINDS)
        self.assertIs(external_projects_gui.STATES, external_project_info.STATES)


if __name__ == "__main__":
    unittest.main()

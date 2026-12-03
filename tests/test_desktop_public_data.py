import copy
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock

from linux_manager.controller import Controller
from linux_manager.desktop_service import LocalService
from linux_manager.models import Connection, ManagerError, Store
from test_profile_persistence_safety import MemoryVault


class DesktopPublicDataTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.store = Store(Path(folder.name), MemoryVault())
        self.profile = Connection(host="fixture.invalid", username="fixture", password="fixture-login-password")
        self.store.save([self.profile])
        self.controller = mock.Mock(spec=Controller)
        self.controller.connection_status.return_value = {"state": "connected"}
        self.controller.transport.return_value.trusted.return_value = True
        self.service = LocalService(store=self.store, controller=self.controller)
        self.service._reports[self.profile.identifier] = {"checked": True}
        self.addCleanup(self.service.close)
        self.uuid = "fixture-reality-authentication-id"
        self.client_id = "fixture-xui-authentication-id"
        self.subscription_id = "fixture-subscription-id"
        self.uri = "vless://" + self.uuid + "@fixture.invalid:443?security=reality"
        self.reality = {"service": "reality", "installed": True, "port": 443, "version": "v1.2.3", "uuid": self.uuid,
                        "public_key": "fixture-public-key", "server_name": "cdn.fixture.invalid", "short_id": "0123456789abcdef",
                        "unpublished_authentication": "fixture-future-secret"}
        self.xui = {"service": "xui", "installed": True, "port": 2053, "panel_username": "fixture",
                    "inbounds": [{"port": 8443, "protocol": "vless", "enable": True, "remark": "fixture node",
                                   "settings": {"clients": [{"id": self.client_id, "subId": self.subscription_id}]},
                                   "stream_settings": {"realitySettings": {"privateKey": "fixture-private-key"}}}]}

    def info(self, data):
        identifier = self.uuid if data["service"] == "reality" else self.client_id
        return {"service": data["service"], "data": data, "rows": [["节点链接", self.uri], ["备注", identifier]]}

    def assert_public(self, result):
        body = json.dumps(result)
        for secret in (self.uuid, self.client_id, self.subscription_id, "fixture-future-secret", "fixture-private-key"):
            self.assertNotIn(secret, body)

    def test_project_details_use_public_metadata_not_the_raw_node_configuration(self):
        for data in (self.reality, self.xui):
            with self.subTest(service=data["service"]):
                information = self.info(data)
                original = copy.deepcopy(information)
                self.controller.project_information.return_value = information
                result = self.service.dispatch("project.details", {"project_id": data["service"]})
                self.assert_public(result)
                self.assertEqual(result["data"]["port"], data["port"])
                self.assertTrue(result["data"]["installed"])
                self.assertEqual(information, original)
                if data["service"] == "xui":
                    self.assertEqual(result["data"]["inbounds"], [{"port": 8443, "protocol": "vless", "enable": True, "remark": "fixture node"}])

    def test_connection_snapshot_filters_both_raw_and_formatted_project_data(self):
        self.controller.inspect.return_value = {
            "accounts": [], "project_details": {"reality": self.reality, "xui": self.xui},
            "project_information": {"reality": self.info(self.reality), "xui": self.info(self.xui)},
        }
        result = self.service.dispatch("connection.connect")
        self.assert_public(result)
        self.assertEqual(result["project_details"]["reality"]["version"], "v1.2.3")
        self.assertEqual(result["project_details"]["xui"]["inbounds"][0]["port"], 8443)

    def test_catalog_embedded_information_is_also_public(self):
        self.controller.external_projects.return_value = {
            "projects": [{"id": "builtin:reality", "kind": "builtin", "service": "reality", "information": self.info(self.reality)}],
            "builtin_information": {"xui": self.info(self.xui)}, "warnings": [],
        }
        self.assert_public(self.service.dispatch("projects"))

    def test_explicit_reveal_and_copy_still_use_the_authoritative_node_link(self):
        self.controller.project_information.return_value = self.info(self.reality)
        self.service.dispatch("project.details", {"project_id": "reality"})
        result = self.service.dispatch("project.reveal", {"project_id": "reality"})
        self.assertEqual(result["rows"][0][1], self.uri)
        with mock.patch("linux_manager.desktop_service.subprocess.run") as clipboard:
            clipboard.return_value.returncode = 0
            self.service.dispatch("project.copy", {"project_id": "reality", "field": "节点链接", "row_index": 0})
        self.assertEqual(clipboard.call_args.kwargs["input"], self.uri.encode())
        self.assert_public(self.service.dispatch("bootstrap"))

    def test_row_notes_cannot_echo_a_client_authentication_identifier(self):
        self.controller.project_information.return_value = self.info(self.xui)
        result = self.service.dispatch("project.details", {"project_id": "xui"})
        self.assertEqual(result["rows"][1][1], "[已隐藏]")

    def test_response_collects_late_nested_secrets_before_projecting_earlier_text(self):
        known = "fixture-known-credential"
        late = known + "-longer"
        self.service._remember_secrets({"password": known})
        payload = {"message": late + " / " + known,
                   "nested": [late, {"new_password": late}], "rows": [("备注", late)]}
        original = copy.deepcopy(payload)
        self.assertEqual(self.service.public(payload), {
            "message": "[已隐藏] / [已隐藏]", "nested": ["[已隐藏]", {}], "rows": [["备注", "[已隐藏]"]]})
        self.assertEqual(payload, original)
        self.assertEqual(self.service.public({"message": late}), {"message": "[已隐藏]"})
        self.assertNotIn(late, self.service.error_message(ManagerError(late)))

    def test_tuple_late_credentials_are_precollected_as_a_security_fix(self):
        secret = "fixture-tuple-late-credential"
        payload = (secret, {"password": secret}, {"message": secret})
        self.assertEqual(self.service.public(payload), ["[已隐藏]", {}, {"message": "[已隐藏]"}])
        secret = "fixture-tuple-project-client"
        payload = {"message": secret, "entries": ({"service": "xui", "data": {"inbounds": [
            {"port": 443, "settings": {"clients": [{"id": secret}]}}]}},)}
        self.assertNotIn(secret, json.dumps(self.service.public(payload)))

    def test_projection_preserves_connection_scalars_row_policy_and_safe_urls(self):
        class DisplayValue:
            def __str__(self):
                return "fixture display value"

        safe_url = "https://fixture.invalid/docs?view=public#help"
        payload = {"profile": self.profile, "safe_url": safe_url, "values": (None, True, 7, 1.5),
                   "rows": [("管理密码", "fixture-row-password"), ("说明", "fixture normal row")],
                   "bearer": "Bearer fixture-private-bearer", "credential_url": "vless://fixture-node@fixture.invalid",
                   "assignment": "token=fixture-private-token", "privateKey": "fixture-private-key",
                   "future_secret": "fixture-private-secret", "display": DisplayValue()}
        result = self.service.public(payload)
        self.assertEqual(result["profile"], self.service._summary(self.profile))
        self.assertEqual(result["safe_url"], safe_url)
        self.assertEqual(result["values"], [None, True, 7, 1.5])
        self.assertEqual(result["rows"], [["管理密码", "[已隐藏]"], ["说明", "fixture normal row"]])
        self.assertEqual(result["bearer"], "Bearer [已隐藏]")
        self.assertEqual(result["credential_url"], "[连接信息已隐藏]")
        self.assertEqual(result["assignment"], "token=[已隐藏]")
        self.assertEqual(result["display"], "fixture display value")
        self.assertNotIn("privateKey", result)
        self.assertNotIn("future_secret", result)

    def test_text_policy_preserves_unicode_boundaries_and_exact_separator_rules(self):
        cases = [
            ("中文普通说明", "中文普通说明"),
            ("Bearer\u2003fixture-value", "Bearer [已隐藏]"),
            ("BEARER\u00a0中文值", "Bearer [已隐藏]"),
            ("汉Bearer fixture-value", "汉Bearer fixture-value"),
            ("Bearer\u2003", "Bearer\u2003"),
            ("ſecret=fixture-value", "ſecret=[已隐藏]"),
            ("API_KEY:fixture-value", "API_KEY:[已隐藏]"),
            ("token=\n中文值; end", "token=\n[已隐藏]; end"),
            ("token＝fixture-value", "token＝fixture-value"),
            ("token：fixture-value", "token：fixture-value"),
            ("password 无分隔符", "password 无分隔符"),
            ("label: harmless", "label: harmless"),
            ("vless://fixture.invalid end", "[连接信息已隐藏] end"),
            ("VLESS://fixture.invalid", "VLESS://fixture.invalid"),
            ("hy2://\u2003", "hy2://\u2003"),
            ("vless:／／fixture.invalid", "vless:／／fixture.invalid"),
            ("https://fixture.invalid/?view=public", "https://fixture.invalid/?view=public"),
        ]
        for text, expected in cases:
            with self.subTest(text=text):
                self.assertEqual(self.service.public(text), expected)
        self.assertEqual(self.service.public({"paſſword": "hidden", "prİvate-key": "hidden", "api_Key": "hidden",
                                              "normal": "visible", "tоken": "visible"}),
                         {"normal": "visible", "tоken": "visible"})

    def test_known_secrets_keep_sequential_overlap_and_placeholder_replacement(self):
        self.service._remember_secrets([{"password": value} for value in ("ab", "abcd", "已", "[已隐藏]")])
        nested = "[[已隐藏]隐藏]"
        self.assertEqual(self.service.public("abcd ab [已隐藏]"), " ".join([nested] * 3))

    def test_projection_uses_an_immutable_snapshot_without_holding_the_service_lock(self):
        secret = "fixture-initial-credential"
        later = "fixture-concurrent-credential"
        payload = {"message": secret, "password": secret}
        projecting, registered = threading.Event(), threading.Event()
        original = self.service._public
        snapshots = []

        def project(value, secret_values):
            if value is payload:
                snapshots.append(secret_values)
                projecting.set()
                if not registered.wait(2):
                    raise AssertionError("projection blocked secret registration")
            return original(value, secret_values)

        def register():
            if not projecting.wait(2):
                raise AssertionError("projection did not begin")
            try:
                self.service._remember_secrets({"password": later})
                self.assertEqual(self.service.error_message(ManagerError(later)), "[已隐藏]")
            finally:
                registered.set()

        with mock.patch.object(self.service, "_public", side_effect=project), ThreadPoolExecutor(max_workers=2) as workers:
            registration = workers.submit(register)
            response = workers.submit(self.service.public, payload)
            self.assertEqual(response.result(timeout=3), {"message": "[已隐藏]"})
            registration.result(timeout=3)
        self.assertIsInstance(snapshots[0], tuple)
        self.assertNotIn(later, snapshots[0])
        self.assertEqual(self.service.public(later), "[已隐藏]")

    def test_collection_and_snapshot_are_serialized_with_other_secret_registration(self):
        iterating, resume, attempting, updated = (threading.Event() for _ in range(4))

        class Registry(set):
            def __iter__(self):
                iterating.set()
                if not resume.wait(2):
                    raise AssertionError("snapshot was not released")
                return super().__iter__()

            def add(self, value):
                updated.set()
                return super().add(value)

        self.service._secret_values = Registry({"fixture-initial-credential"})

        def register():
            attempting.set()
            self.service._remember_secrets({"password": "fixture-concurrent-credential"})

        with ThreadPoolExecutor(max_workers=2) as workers:
            response = workers.submit(self.service.public, "fixture-initial-credential")
            try:
                self.assertTrue(iterating.wait(2))
                registration = workers.submit(register)
                self.assertTrue(attempting.wait(2))
                self.assertFalse(updated.wait(.03))
            finally:
                resume.set()
            self.assertEqual(response.result(timeout=3), "[已隐藏]")
            registration.result(timeout=3)
        self.assertTrue(updated.is_set())
        self.assertEqual(self.service.public("fixture-concurrent-credential"), "[已隐藏]")

    def test_parallel_response_and_error_boundaries_preserve_each_new_secret(self):
        def response(index):
            secret = f"fixture-parallel-credential-{index:04d}"
            result = self.service.public({"message": secret, "nested": {"password": secret}})
            self.assertEqual(result, {"message": "[已隐藏]", "nested": {}})
            self.assertEqual(self.service.error_message(ManagerError(secret)), "[已隐藏]")
            return self.service.public(secret)

        with ThreadPoolExecutor(max_workers=4) as workers:
            self.assertEqual(list(workers.map(response, range(80))), ["[已隐藏]"] * 80)


if __name__ == "__main__":
    unittest.main()

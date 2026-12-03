import http.client
import json
import unittest
from unittest import mock
from urllib.parse import urlsplit

from linux_manager.desktop_bridge import DesktopBroker, MAX_BODY_BYTES
from linux_manager.desktop_service import ServiceError


class DesktopBridgeTests(unittest.TestCase):
    def setUp(self):
        self.service = mock.Mock()
        self.service.dispatch.return_value = {"profiles": []}
        self.service.resolve_auth.return_value = {"password": "fictional-backend-secret"}
        self.service.error_message.side_effect = lambda error: str(error) if isinstance(error, ServiceError) else "操作未完成。"
        self.broker = DesktopBroker(self.service).start()
        self.addCleanup(self.broker.close)

    def request(self, path="/rpc", *, token=None, data=None, headers=None, method="POST", raw=None):
        endpoint = urlsplit(self.broker.url)
        connection = http.client.HTTPConnection(endpoint.hostname, endpoint.port, timeout=3)
        self.addCleanup(connection.close)
        body = raw if raw is not None else json.dumps(data if data is not None else {"method": "bootstrap", "params": {}}).encode()
        supplied = {"Content-Type": "application/json", "Authorization": "Bearer " + (self.broker.token if token is None else token)}
        supplied.update(headers or {})
        connection.request(method, path, body=body, headers=supplied)
        response = connection.getresponse()
        return response.status, json.loads(response.read()), dict(response.getheaders())

    def test_loopback_random_port_and_backend_environment_contract(self):
        self.assertEqual(self.broker.server.server_address[0], "127.0.0.1")
        self.assertNotEqual(self.broker.server.server_address[1], 0)
        environment = self.broker.environment()
        self.assertEqual(set(environment), {"LM_BRIDGE_URL", "LM_BRIDGE_TOKEN", "LM_BRIDGE_AUTH_TOKEN"})
        self.assertNotEqual(environment["LM_BRIDGE_TOKEN"], environment["LM_BRIDGE_AUTH_TOKEN"])

    def test_authorized_rpc_reaches_only_service_dispatch(self):
        status, body, headers = self.request(data={"method": "profiles.list", "params": {}})
        self.assertEqual(status, 200)
        self.assertTrue(body["ok"])
        self.service.dispatch.assert_called_once_with("profiles.list", {})
        self.service.resolve_auth.assert_not_called()
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_credential_endpoint_requires_distinct_backend_token(self):
        for token in ("invalid-token", self.broker.token):
            with self.subTest(token_kind="ordinary-or-invalid"):
                status, body, _ = self.request("/auth", token=token, data={"profile_id": "a" * 16})
                self.assertEqual(status, 401)
                self.assertNotIn("fictional-backend-secret", json.dumps(body))
        self.service.resolve_auth.assert_not_called()
        status, body, _ = self.request("/auth", token=self.broker.auth_token, data={"profile_id": "a" * 16, "metadata_only": True})
        self.assertEqual(status, 200)
        self.service.resolve_auth.assert_called_once_with("a" * 16, metadata_only=True)
        self.assertTrue(body["ok"])

    def test_backend_auth_token_cannot_call_renderer_rpc(self):
        status, _, _ = self.request(token=self.broker.auth_token)
        self.assertEqual(status, 401)
        self.service.dispatch.assert_not_called()

    def test_missing_or_invalid_auth_cannot_reach_service(self):
        for headers in ({"Authorization": ""}, {"Authorization": "Bearer invalid-token"}):
            status, _, _ = self.request(headers=headers)
            self.assertEqual(status, 401)
        self.service.dispatch.assert_not_called()

    def test_browser_origins_and_rebound_hosts_are_rejected(self):
        for headers in ({"Origin": "https://untrusted.invalid"}, {"Origin": "null"},
                        {"Sec-Fetch-Site": "cross-site"}, {"Host": "untrusted.invalid"}):
            with self.subTest(header_type=next(iter(headers))):
                status, _, _ = self.request(headers=headers)
                self.assertEqual(status, 403)
        self.service.dispatch.assert_not_called()

    def test_unknown_endpoint_query_and_http_methods_are_not_routed(self):
        for path in ("/", "/rpc?method=bootstrap", "/secret"):
            status, _, _ = self.request(path)
            self.assertEqual(status, 404)
        for method in ("GET", "OPTIONS", "PUT", "DELETE"):
            status, _, _ = self.request(method=method)
            self.assertEqual(status, 405)
        self.service.dispatch.assert_not_called()

    def test_size_content_type_and_json_shape_are_checked_before_dispatch(self):
        status, _, _ = self.request(headers={"Content-Length": str(MAX_BODY_BYTES + 1)})
        self.assertEqual(status, 413)
        status, _, _ = self.request(headers={"Content-Type": "text/plain"})
        self.assertEqual(status, 415)
        for value in (b"{", b"[]", b"null", b'{"method":"bootstrap","params":NaN}'):
            status, _, _ = self.request(raw=value)
            self.assertEqual(status, 400)
        status, _, _ = self.request(data={"method": "bootstrap", "params": {}, "command": "must-not-run"})
        self.assertEqual(status, 400)
        self.service.dispatch.assert_not_called()

    def test_auth_rejects_unknown_fields_and_nonboolean_metadata_flag(self):
        for value in ({"profile_id": "a" * 16, "shell": "must-not-run"},
                      {"profile_id": "a" * 16, "metadata_only": "yes"}):
            status, _, _ = self.request("/auth", token=self.broker.auth_token, data=value)
            self.assertEqual(status, 400)
        self.service.resolve_auth.assert_not_called()

    def test_busy_response_is_structured_and_unexpected_exception_cannot_leak_secrets(self):
        self.service.dispatch.side_effect = ServiceError("当前任务未完成。", "BUSY")
        status, body, _ = self.request()
        self.assertEqual(status, 409)
        self.assertEqual(body["error"]["code"], "BUSY")
        self.service.dispatch.side_effect = RuntimeError("fictional-unexpected-secret")
        status, body, _ = self.request()
        self.assertEqual(status, 400)
        self.assertNotIn("fictional-unexpected-secret", json.dumps(body))


if __name__ == "__main__":
    unittest.main()

"""Loopback-only, authenticated broker for the bundled Termix backend."""
from __future__ import annotations

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import secrets
import threading

from .desktop_service import LocalService, ServiceError


MAX_BODY_BYTES = 1024 * 1024


class DesktopBroker:
    def __init__(self, service=None):
        self.service = service or LocalService()
        self.token = secrets.token_urlsafe(48)
        self.auth_token = secrets.token_urlsafe(48)
        self._thread = None
        owner = self

        class Server(ThreadingHTTPServer):
            daemon_threads = True
            allow_reuse_address = False

            def handle_error(self, *_):
                # Handler tracebacks can contain request data or credentials.
                return

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def setup(self):
                super().setup()
                self.connection.settimeout(15)

            def log_message(self, *_):
                return

            def _send(self, status, payload):
                body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
                self.send_response(status)
                for name, value in {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store",
                                    "Pragma": "no-cache", "X-Content-Type-Options": "nosniff",
                                    "Content-Security-Policy": "default-src 'none'", "Connection": "close",
                                    "Content-Length": str(len(body))}.items():
                    self.send_header(name, value)
                self.end_headers()
                self.close_connection = True
                try:
                    self.wfile.write(body)
                except (OSError, TimeoutError):
                    pass

            def _error(self, status, code, message):
                self._send(status, {"ok": False, "error": {"code": code, "message": message}})

            def do_POST(self):
                expected_host = f"127.0.0.1:{owner.server.server_address[1]}"
                if self.headers.get("Host") != expected_host:
                    return self._error(403, "HOST_REJECTED", "本机请求目标不正确。")
                if self.headers.get("Origin") is not None or self.headers.get("Sec-Fetch-Site") not in {None, "none"}:
                    return self._error(403, "ORIGIN_REJECTED", "此接口只允许桌面后端访问。")
                if self.path not in {"/rpc", "/auth"}:
                    return self._error(404, "NOT_FOUND", "接口不存在。")
                token = owner.auth_token if self.path == "/auth" else owner.token
                authorization = self.headers.get("Authorization", "")
                if not secrets.compare_digest(authorization, "Bearer " + token):
                    return self._error(401, "UNAUTHORIZED", "本机请求未授权。")
                if self.headers.get("Transfer-Encoding") is not None:
                    return self._error(400, "INVALID_REQUEST", "不支持此请求编码。")
                if self.headers.get("Content-Type", "").split(";", 1)[0].strip().lower() != "application/json":
                    return self._error(415, "CONTENT_TYPE", "请求需为 JSON。")
                raw_length = self.headers.get("Content-Length", "")
                if not raw_length.isdecimal():
                    return self._error(411, "CONTENT_LENGTH", "请求长度无效。")
                length = int(raw_length)
                if not 0 < length <= MAX_BODY_BYTES:
                    return self._error(413, "BODY_TOO_LARGE", "请求体过大或为空。")
                try:
                    body = self.rfile.read(length)
                    if len(body) != length:
                        raise ValueError()
                    def invalid_constant(_):
                        raise ValueError()
                    request = json.loads(body.decode("utf-8"), parse_constant=invalid_constant)
                    if not isinstance(request, dict):
                        raise ValueError()
                except (ValueError, UnicodeError, OSError, TimeoutError):
                    return self._error(400, "INVALID_JSON", "请求 JSON 无效。")
                try:
                    if self.path == "/auth":
                        if set(request) - {"profile_id", "metadata_only"} or not isinstance(request.get("profile_id"), str):
                            raise ServiceError("认证请求格式不正确。")
                        if not isinstance(request.get("metadata_only", False), bool):
                            raise ServiceError("认证请求格式不正确。")
                        result = owner.service.resolve_auth(request["profile_id"], metadata_only=request.get("metadata_only", False))
                    else:
                        if set(request) - {"method", "params"}:
                            raise ServiceError("请求包含未支持的字段。")
                        result = owner.service.dispatch(request.get("method"), request.get("params"))
                    self._send(200, {"ok": True, "result": result})
                except Exception as error:
                    code = getattr(error, "code", "OPERATION_FAILED")
                    self._error(409 if code == "BUSY" else 400, code, owner.service.error_message(error))

            def do_GET(self):
                self._error(405, "METHOD_NOT_ALLOWED", "只接受 POST 请求。")

            do_OPTIONS = do_GET
            do_PUT = do_GET
            do_DELETE = do_GET

        self.server = Server(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def start(self):
        if self._thread is None:
            self._thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.1},
                                            daemon=True, name="linux-manager-desktop-broker")
            self._thread.start()
        return self

    def environment(self):
        return {"LM_BRIDGE_URL": self.url, "LM_BRIDGE_TOKEN": self.token, "LM_BRIDGE_AUTH_TOKEN": self.auth_token}

    def close(self):
        self.service.close()
        if self._thread is not None:
            self.server.shutdown()
            self._thread.join(timeout=2)
            self._thread = None
        self.server.server_close()
        self.token = self.auth_token = ""

    def __enter__(self):
        return self.start()

    def __exit__(self, *_):
        self.close()

"""Local desktop API over the existing controller; no alternate business rules."""
from __future__ import annotations

import base64
import copy
import math
from pathlib import Path
import re
import secrets
import subprocess
import threading

from . import APP_NAME, VERSION
from .client_config import CLIENTS, ClientConfigurator, chat_models, gateway_connection, gateway_models
from .controller import Controller
from .desktop_public import project_credentials, public_project_data
from .models import Connection, ManagerError, Redactor, SERVICES, Store
from .oauth_contract import OAUTH_PROVIDERS
from .project_info import credential_alias
from .transport import WaitingStopped
from .vault import vault_alias


class ServiceError(ManagerError):
    def __init__(self, message, code="INVALID_REQUEST"):
        super().__init__(message)
        self.code = code


PROFILE_FIELDS = set(Connection.__dataclass_fields__)
SECRET_FIELDS = {"password", "new_password", "key_passphrase", "sudo_password", "private_key", "privateKey", "passphrase",
                 "management_key", "proxy_password", "panel_password", "api_key", "api_keys", "secret", "token",
                 "local_key_passphrase", "key_path", "local_key_path", "local_private_keys", "local_key_encryption", "uuid", "subId"}
PUBLIC_SECRET_KEY = re.compile(r"(?:password|passphrase|private[_-]?key|secret|(?:^|_)token$|api[_-]?keys?$)", re.I)
PUBLIC_BEARER = re.compile(r"(?i)\bBearer\s+[^\s,;\"'<>]+")
PUBLIC_ASSIGNMENT = re.compile(r"(?i)((?:password|passwd|token|secret|management[_-]?key|api[_-]?keys?)\s*[=:]\s*)[^\s,;]+")
PUBLIC_NODE_LINK = re.compile(r"(?:hysteria2|hy2|ss|vmess|vless|trojan)://\S+")

RPC_METHODS = frozenset({"app.info", "bootstrap", "profiles.list", "profiles.details", "profiles.save", "profiles.remove", "profiles.select",
    "connection.state", "connection.fingerprint", "connection.trust", "connection.connect", "connection.disconnect", "inspect", "projects", "projects.cached",
    "project.details", "project.logs", "project.qr", "project.copy", "project.reveal", "project.secrets.reveal", "keys.public", "keys.generate",
    "projects.register", "projects.forget", "projects.credentials.save",
    "deployment.preview", "deployment.defaults", "deployment.generate_keys", "uninstall.preview", "accounts.details", "tasks.submit", "tasks.poll", "tasks.state", "tasks.stop_waiting",
    "tasks.list", "tasks.lookup", "tasks.recover", "tasks.password.list", "tasks.password.reveal", "history", "security.plan", "clients.list", "clients.models", "clients.configure",
    "clients.restore", "clients.backups", "clients.directory", "clients.paths", "clients.applications", "clients.application",
    "oauth.start", "oauth.cancel"})
STATUS_METHODS = frozenset({"app.info", "bootstrap", "profiles.list", "connection.state", "tasks.state", "tasks.poll", "history"})
OPERATION_FIELDS = {
    "deploy": {"service", "host", "port", "backend_port", "version", "version_policy", "server_name", "auto_update",
               "proxy_password", "panel_username", "panel_password", "management_key", "api_key", "deployment_fingerprint", "preview_id", "maintenance_confirmed"},
    "uninstall": {"service", "keep_data", "uninstall_fingerprint", "preview_id", "maintenance_confirmed"},
    "service": {"service", "action", "external_fingerprint", "maintenance_confirmed"},
    "create_admin": {"username", "new_password", "local_generate_key"},
    "rename_user": {"username", "old_username", "new_username"},
    "password": {"username", "new_password"},
    "ssh": {"username", "port", "old_port", "allow_password", "allow_root", "local_generate_key"},
    "firewall": {"ports", "ssh_port"},
    "updates": {"enabled"},
    "backup": {"service"},
    "restore": {"service", "backup_id"},
    "account_access": {"username", "blocked"},
    "delete_user": {"username"},
    "ssh_hardening": {"max_auth_tries", "login_grace", "alive_interval", "tcp_forwarding", "x11_forwarding", "agent_forwarding"},
    "fail2ban": {"enabled", "ssh_port", "attempts", "window_minutes", "ban_minutes"},
    "prepare_key": {"username", "local_generate_key"},
    "login_policy": {"username", "scope"},
    "retire_key": {"username", "old_public_key", "public_key"},
}


def service_catalog():
    ports = {"exchange": 26483, "hysteria2": 51752, "reality": 443, "xui": 2053, "nginx": 80, "cliproxyapi": 9229}
    result = []
    for kind, (label, _) in SERVICES.items():
        fields = [{"name": "port", "label": "服务端口", "type": "number", "required": True, "default": ports[kind]},
                  {"name": "host", "label": "访问域名（留空使用服务器地址）", "type": "text", "required": False, "default": ""},
                  {"name": "version", "label": "指定版本（留空使用官方稳定版）", "type": "text", "required": False, "default": ""}]
        if kind in {"exchange", "cliproxyapi"}:
            fields.append({"name": "backend_port", "label": "内部端口", "type": "number", "required": True,
                           "default": 18880 if kind == "exchange" else 8317})
        if kind == "hysteria2":
            fields.append({"name": "proxy_password", "label": "服务密码（已有项目可留空）", "type": "password", "secret": True, "required": False})
        if kind == "xui":
            fields.extend([{"name": "panel_username", "label": "面板账号", "type": "text", "required": True, "default": "manager"},
                           {"name": "panel_password", "label": "面板密码（已有项目可留空）", "type": "password", "secret": True, "required": False}])
        if kind == "cliproxyapi":
            fields.extend([{"name": "management_key", "label": "管理 Key", "type": "password", "secret": True, "required": False},
                           {"name": "api_key", "label": "客户端 API Key", "type": "password", "secret": True, "required": False},
                           {"name": "auto_update", "label": "自动更新", "type": "boolean", "required": False, "default": True}])
        if kind == "reality":
            fields.append({"name": "server_name", "label": "REALITY 目标域名", "type": "text", "required": True, "default": "www.cloudflare.com"})
        for field in fields:
            if field["name"] in {"port", "backend_port"}:
                field.update(minimum=1, maximum=65535)
            if field.get("secret"):
                field.update(min_length=12, max_length=256, required_on_install=True)
            if field["name"] == "panel_username":
                field["pattern"] = r"^[a-z_][a-z0-9_-]{0,31}$"
        result.append({"id": kind, "label": label, "fields": fields,
                       "version_policies": ["latest", "keep", "specific"],
                       "protocol": "udp" if kind == "hysteria2" else "tcp"})
    return result


class LocalService:
    """One mutation worker and one selected target, shared by every desktop view."""

    def __init__(self, directory=None, *, store=None, controller=None, configurator=None):
        self.store = store or Store(Path(directory or Path.home() / "Library/Application Support/linux服务器管理"))
        self.controller = controller or Controller(self.store)
        self.configurator = configurator
        self._lock = threading.RLock()
        self._operation = threading.Lock()
        self._profiles = self.store.profiles()
        self.selected_profile_id = self._profiles[0].identifier if self._profiles else None
        self._reports = {}
        self._fingerprints = {}
        self._previews = {}
        self._jobs = {}
        self._active_job = None
        self._worker = None
        self._closed = False
        self._oauth = None
        self._private_oauth_ready = None
        self._secret_values = set()

    def _profile(self, params=None):
        identifier = (params or {}).get("profile_id") or self.selected_profile_id
        with self._lock:
            profile = next((p for p in self._profiles if p.identifier == identifier), None)
        if profile is None:
            raise ServiceError("请先选择已保存的服务器。", "PROFILE_NOT_FOUND")
        return profile.changed()

    def _reload(self):
        with self._lock:
            previous = {p.identifier: p for p in self._profiles}
            self._profiles = self.store.profiles()
            for profile in self._profiles:
                old = previous.get(profile.identifier)
                if not profile.remember and old and old.public_record() == profile.public_record():
                    profile.password, profile.key_passphrase, profile.sudo_password = old.password, old.key_passphrase, old.sudo_password
            if self.selected_profile_id not in {p.identifier for p in self._profiles}:
                self.selected_profile_id = self._profiles[0].identifier if self._profiles else None

    def _summary(self, profile):
        from .connections import MESSAGES
        state = self.controller.connection_status(profile).get("state", "disconnected")
        if state not in MESSAGES:
            state = "disconnected"
        return {"id": profile.identifier, "identifier": profile.identifier, "label": profile.label,
                "port": profile.port, "auth": profile.auth, "remember": profile.remember,
                "connected": state == "connected", "connection_state": state, "connection_message": MESSAGES[state]}

    def _redactor(self):
        with self._lock:
            values = list(self._secret_values)
            for profile in self._profiles:
                values.extend([profile.host, profile.username, profile.key_path, profile.password,
                               profile.key_passphrase, profile.sudo_password])
        return Redactor(*values)

    def error_message(self, error):
        if isinstance(error, ManagerError):
            return self._redactor().text(str(error))
        return "操作未完成，已保留现有档案和任务记录。请检查操作记录。"

    def _remember_secrets(self, value):
        with self._lock:
            self._collect_secrets(value)

    def _collect_secrets(self, value):
        # Called only while the service owns _lock; projection uses a snapshot.
        if isinstance(value, dict):
            kind = value.get("service")
            if isinstance(kind, str) and kind in SERVICES:
                self._secret_values.update(project_credentials(value.get("data", value)))
            details = value.get("project_details")
            if isinstance(details, dict):
                for kind, data in details.items():
                    if kind in SERVICES:
                        self._secret_values.update(project_credentials(data))
            for key, item in value.items():
                if key in SECRET_FIELDS and isinstance(item, str) and item:
                    self._secret_values.add(item)
                elif isinstance(item, (dict, list, tuple)):
                    self._collect_secrets(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                self._collect_secrets(item)

    def public(self, value):
        """Never serialize credentials through the renderer-facing API."""
        with self._lock:
            self._collect_secrets(value)
            secret_values = tuple(sorted(self._secret_values, key=len, reverse=True))
        return self._public(value, secret_values)

    def _public(self, value, secret_values):
        if isinstance(value, Connection):
            return self._summary(value)
        if isinstance(value, dict):
            kind = value.get("service")
            if isinstance(kind, str) and kind in SERVICES and isinstance(value.get("data"), dict):
                value = value | {"data": public_project_data(value["data"])}
            if isinstance(value.get("project_details"), dict):
                value = value | {"project_details": {kind: public_project_data(data) for kind, data in value["project_details"].items()
                                                    if kind in SERVICES and isinstance(data, dict)}}
            return {str(key): self._public(item, secret_values) for key, item in value.items()
                    if key not in SECRET_FIELDS and not PUBLIC_SECRET_KEY.search(str(key))}
        if isinstance(value, (list, tuple)):
            if len(value) == 2 and isinstance(value[0], str) and any(word in value[0].lower() for word in ("密码", "口令", "key", "密钥", "节点", "订阅", "初始化码")):
                return [value[0], "[已隐藏]"]
            return [self._public(item, secret_values) for item in value]
        if isinstance(value, str):
            for secret in secret_values:
                value = value.replace(secret, "[已隐藏]")
            value = PUBLIC_BEARER.sub("Bearer [已隐藏]", value)
            if ":" in value or "=" in value:
                value = PUBLIC_ASSIGNMENT.sub(r"\1[已隐藏]", value)
            return PUBLIC_NODE_LINK.sub("[连接信息已隐藏]", value) if "://" in value else value
        if value is None or isinstance(value, (bool, int, float)):
            return value
        return str(value)

    def state(self, *, summary=False):
        with self._lock:
            job = self._jobs.get(self._active_job)
            if summary and job is not None:
                job = {key: job[key] for key in ("job_id", "profile_id", "operation", "state", "progress", "cancelable", "error")
                       if key in job}
                progress = job.pop("progress", None)
                if isinstance(progress, dict):
                    projected = {key: progress[key] for key in ("message", "task_id", "state", "user_code", "mode")
                                 if isinstance(progress.get(key), str)}
                    amount = progress.get("progress")
                    if type(amount) is int or type(amount) is float and math.isfinite(amount):
                        projected["progress"] = amount
                    if type(progress.get("ready")) is bool:
                        projected["ready"] = progress["ready"]
                    job["progress"] = projected
            return {"busy": self._operation.locked(), "job": self.public(copy.deepcopy(job))}

    def _idle(self, callback):
        if self._closed:
            raise ServiceError("程序正在关闭。", "CLOSED")
        if not self._operation.acquire(blocking=False):
            raise ServiceError("当前操作尚未结束，请先查看任务状态。", "BUSY")
        try:
            return callback()
        finally:
            self._operation.release()

    def _ready(self, connection):
        if self.controller.connection_status(connection).get("state") != "connected" or connection.identifier not in self._reports:
            raise ServiceError("请先连接并检查这台服务器，再执行操作。", "NOT_CONNECTED")

    def _start(self, connection, operation, callback, *, cancelable=False):
        if self._closed:
            raise ServiceError("程序正在关闭。", "CLOSED")
        if not self._operation.acquire(blocking=False):
            raise ServiceError("已有任务正在执行，请查看当前任务。", "BUSY")
        identifier = secrets.token_hex(12)
        cancel = threading.Event() if cancelable else None
        with self._lock:
            job = {"job_id": identifier, "profile_id": connection.identifier, "operation": operation,
                   "state": "running", "progress": {"message": "正在提交…", "progress": 0}, "cancelable": cancelable}
            self._jobs[identifier] = job
            self._active_job = identifier
            self._cancel = cancel
            # Only finished in-memory jobs are pruned; durable remote IDs live in Store.history.
            if len(self._jobs) > 50:
                for old in list(self._jobs)[:-50]:
                    if self._jobs[old]["state"] != "running":
                        del self._jobs[old]

        def progress(value):
            with self._lock:
                job["progress"] = self.public(value)

        def work():
            completion = {"state": "failed", "error": {"code": "OPERATION_FAILED", "message": "任务观察已中断，请核对原任务编号，不要重复执行。"}}
            try:
                result = callback(progress, cancel)
                completion = {"state": "succeeded", "result": self.public(result)}
                if operation == "security.plan" and isinstance(result, dict) and result.get("complete") is False:
                    completion.update(state="failed", error={"code": "PLAN_INCOMPLETE",
                                      "message": self.error_message(ManagerError(result.get("message") or "安全方案未全部完成，请核对已完成步骤。"))})
            except Exception as error:
                completion = {"state": "stopped" if isinstance(error, WaitingStopped) else "failed",
                              "error": {"code": getattr(error, "code", "OPERATION_FAILED"), "message": self.error_message(error)}}
            finally:
                with self._lock:
                    job.update(completion)
                    self._operation.release()

        self._worker = threading.Thread(target=work, daemon=True, name="linux-manager-desktop-task")
        try:
            self._worker.start()
        except Exception:
            job["state"] = "failed"
            self._operation.release()
            raise
        return {"job_id": identifier, "profile_id": connection.identifier, "state": "running"}

    def _operation_params(self, params, expected=None):
        values = copy.deepcopy(params.get("params", {}))
        if not isinstance(values, dict):
            raise ServiceError("操作参数需为对象。")
        operation = expected or params.get("operation") or values.get("operation")
        if operation not in OPERATION_FIELDS:
            raise ServiceError("未支持这个操作。", "METHOD_NOT_FOUND")
        if values.get("operation", operation) != operation:
            raise ServiceError("操作类型不一致。")
        unknown = set(values) - OPERATION_FIELDS[operation] - {"operation"}
        if unknown:
            raise ServiceError("操作包含未支持的参数。")
        values["operation"] = operation
        self._remember_secrets(values)
        return values

    def _execute(self, connection, values, progress, cancel):
        self._ready(connection)
        values = dict(values)
        values.pop("preview_id", None)
        if values.pop("local_generate_key", False):
            phrase = secrets.token_urlsafe(36)
            key, public = self.controller.generate_key(connection, phrase)
            values.update(local_key_path=key, local_key_passphrase=phrase, public_key=public)
        status, updated = self.controller.execute(connection, values, progress, **({"cancel_event": cancel} if cancel is not None else {}))
        with self._lock:
            self._profiles, _ = Controller.synchronize_profiles(self.controller, self._profiles, connection, updated, values)
        self._reload()
        self._reports.pop(connection.identifier, None)
        result = {"status": status, "profile": self._summary(updated)}
        try:
            progress({"task_id": status.get("id", status.get("task_id")), "state": "refreshing", "progress": 100,
                      "message": "原任务已完成，正在刷新服务器状态…"})
            self.controller.keep_connection(updated)
            report = self.controller.inspect(updated)
            self._reports[updated.identifier] = {"checked": True}
            result["report"] = self.public(report)
        except Exception as error:
            result["warning"] = "操作已完成，但服务器状态刷新未完成；原任务回执已保留，请刷新检查，不要重复执行。" + self.error_message(error)
        result["profile"] = self._summary(updated)
        return result

    def _client(self):
        if self.configurator is None:
            self.configurator = ClientConfigurator(self.store.directory / "client-config-backups")
        return self.configurator

    def _gateway(self, connection):
        return gateway_connection(self.controller.project_information(connection, "cliproxyapi"))

    def _project_info(self, connection, key):
        if not isinstance(key, str):
            raise ServiceError("项目标识无效。")
        key = key.removeprefix("builtin:")
        if key in SERVICES:
            return self.controller.project_information(connection, key)
        if key.startswith("external:"):
            from .external_project_info import information_rows
            information = self.controller.external_project_information(connection, key)
            return information | {"rows": information_rows(information, connection)}
        raise ServiceError("项目类型无效。")

    def _cached_projects(self, connection):
        from .external_project_info import information_rows
        from .project_info import server_key
        cached = self.controller.cached_projects([connection])
        snapshot = copy.deepcopy(cached.get("servers", {}).get(server_key(connection), {}))
        saved_at = snapshot.get("saved_at", "")
        projects = []
        for row in snapshot.get("projects", []):
            row["capabilities"] = []
            information = {"project": copy.deepcopy(row), "saved_at": saved_at}
            row["information"] = information | {"rows": information_rows(information, connection)}
            projects.append(row)
        builtins = snapshot.get("builtin_information", {})
        for kind, information in builtins.items():
            data = information.get("data", {})
            if kind in SERVICES and data.get("installed") and not data.get("uninstalled"):
                projects.append({"id": "builtin:" + kind, "kind": "builtin", "service": kind,
                                 "name": SERVICES[kind][0], "state": "unknown", "capabilities": [], "information": information})
        return self.public({"projects": projects, "builtin_information": builtins, "saved_at": saved_at,
                            "cached": True, "warnings": cached.get("warnings", [])})

    def _deployment_defaults(self, connection, kind):
        if kind not in SERVICES:
            raise ServiceError("请选择受支持的内置项目。")
        information = self.controller.project_information(connection, kind)
        data = information.get("data", {})
        if not isinstance(data, dict):
            raise ServiceError("项目实际配置暂不可读取，请刷新后重试。")
        current = data if (data.get("installed") or data.get("uninstalled")) and (kind != "nginx" or data.get("config_file")) else {}
        fields = next(row["fields"] for row in service_catalog() if row["id"] == kind)
        values = {field["name"]: field.get("default", "") for field in fields}
        values["version_policy"] = "latest"
        if current:
            values.update(port=current.get("port", values["port"]), host=current.get("host", ""),
                          version=current.get("version") or "", version_policy="keep")
            if kind in {"exchange", "cliproxyapi"}:
                values["backend_port"] = current.get("backend_port", 18880 if kind == "exchange" else 8317)
            if kind == "reality":
                values["server_name"] = current.get("server_name", "www.cloudflare.com")
            if kind == "xui":
                values["panel_username"] = current.get("panel_username", "")
            if kind == "cliproxyapi":
                values["auto_update"] = current.get("timers", {}).get("linux-manager-cliproxyapi-update.timer", {}).get("UnitFileState") == "enabled"
        # Existing passwords and keys remain authoritative on the host/vault;
        # an empty form preserves them. First-install keys have an explicit generator.
        for key in SECRET_FIELDS:
            if key in values:
                values[key] = ""
        return {"installed": bool(data.get("installed") and not data.get("uninstalled")),
                "has_configuration": bool(current), "values": values}

    def dispatch(self, method, params=None):
        if not isinstance(method, str) or (params is not None and not isinstance(params, dict)):
            raise ServiceError("请求格式不正确。")
        if method not in RPC_METHODS:
            raise ServiceError("未支持这个接口。", "METHOD_NOT_FOUND")
        params = params or {}
        self._remember_secrets(params)
        if method == "app.info":
            return {"name": APP_NAME, "version": VERSION}
        if method == "bootstrap":
            return {"version": VERSION, "profiles": [self._summary(p) for p in self._profiles],
                    "selected_profile_id": self.selected_profile_id, **self.state(),
                    "services": service_catalog(), "clients": [{"id": k, "label": v} for k, v in CLIENTS.items()],
                    "oauth_providers": [{"id": key, "label": value["label"]} for key, value in OAUTH_PROVIDERS.items()],
                    "warning": self.error_message(ManagerError(self.store.last_warning)) if self.store.last_warning else ""}
        if method == "profiles.list":
            return {"profiles": [self._summary(p) for p in self._profiles], "selected_profile_id": self.selected_profile_id}
        if method == "connection.state":
            with self._lock:
                active = self._jobs.get(self._active_job)
                job = {key: active[key] for key in ("job_id", "profile_id", "operation", "state")} if active and active["state"] == "running" else None
                return {"profiles": [self._summary(p) for p in self._profiles], "busy": self._operation.locked(), "job": job}
        if method == "tasks.state":
            summary = params.get("summary", False)
            if type(summary) is not bool:
                raise ServiceError("任务状态摘要选项需为布尔值。")
            return self.state(summary=summary)
        if method == "tasks.poll":
            with self._lock:
                job = self._jobs.get(params.get("job_id") or self._active_job)
                if job is None:
                    raise ServiceError("未找到这项本机任务。", "JOB_NOT_FOUND")
                return self.public(copy.deepcopy(job))
        if method == "tasks.stop_waiting":
            with self._lock:
                identifier = params.get("job_id") or self._active_job
                if identifier != self._active_job or not self._jobs.get(identifier, {}).get("state") == "running" or self._cancel is None:
                    raise ServiceError("当前任务不支持停止等待。")
                self._cancel.set()
                return {"stopping": True, "message": "只停止本机等待；已提交的服务器任务继续执行，请按原任务编号核对。"}
        if method == "history":
            return self.public({"history": self.store.history()})
        if method == "oauth.cancel":
            if self._oauth:
                self._oauth.cancel()
            return {"canceling": bool(self._oauth)}
        return self._idle_dispatch(method, params)

    def _idle_dispatch(self, method, params):
        if method in {"tasks.submit", "security.plan", "oauth.start"}:
            connection = self._profile(params)
            if method == "tasks.submit":
                values = self._operation_params(params)
                if values["operation"] == "rename_user":
                    if any(values.get(key, connection.username) != connection.username for key in ("username", "old_username")):
                        raise ServiceError("账号改名需先以该账号连接，程序才能自动验证新登录身份。")
                    values["old_username"] = connection.username
                if values["operation"] == "ssh":
                    if values.get("username", connection.username) != connection.username:
                        raise ServiceError("请先切换到验证账号并连接，再修改 SSH 设置。")
                    if values.get("old_port", connection.port) != connection.port:
                        raise ServiceError("原 SSH 端口已变化，请重新读取连接信息。")
                    values.update(username=connection.username, old_port=connection.port)
                if values["operation"] in {"deploy", "uninstall"}:
                    preview_id = values.get("preview_id")
                    saved = self._previews.get((connection.identifier, preview_id)) if isinstance(preview_id, str) else None
                    if saved is None or saved["operation"] != values["operation"]:
                        raise ServiceError("请先预览当前服务器的实际变更，再确认执行。", "PREVIEW_REQUIRED")
                    for key, value in values.items():
                        if key not in {"maintenance_confirmed"} and saved.get(key) != value:
                            raise ServiceError("预览后的参数已经变化，请重新预览。", "PREVIEW_CHANGED")
                    values = saved | {key: value for key, value in values.items() if key == "maintenance_confirmed"}
                self._ready(connection)
                return self._start(connection, values["operation"], lambda progress, cancel: self._execute(connection, values, progress, cancel),
                                   cancelable=values["operation"] == "deploy")
            self._ready(connection)
            if method == "security.plan":
                options = params.get("options", {})
                if not isinstance(options, dict) or set(options) - {"mode", "username", "new_password", "key_passphrase", "retire_old_key", "fail2ban", "updates"}:
                    raise ServiceError("安全方案参数不正确。")
                def run_plan(progress, _):
                    result = self.controller.security_plan(connection, options, progress)
                    self._reload()
                    self._reports.clear()
                    updated = result.get("connection")
                    if isinstance(updated, Connection) and any(p.identifier == updated.identifier for p in self._profiles):
                        self.selected_profile_id = updated.identifier
                    return result
                return self._start(connection, "security.plan", run_plan)
            def login(progress, _):
                self._oauth = self.controller.oauth_login(connection, params.get("provider"))
                try:
                    def ready(data):
                        from .oauth import open_authorization_browser
                        self._private_oauth_ready = data
                        progress({"message": "授权入口已准备，请完成浏览器登录。", "ready": True,
                                  "user_code": data.get("user_code", ""), "mode": data.get("mode", "")})
                        if self._oauth.cancel_event.is_set():
                            raise WaitingStopped("授权已取消，未打开旧授权页面。")
                        if not open_authorization_browser(data["url"]):
                            raise ManagerError("无法打开授权浏览器；授权已停止，请检查浏览器后重试。")
                    return self._oauth.run(ready=ready, progress=lambda message: progress({"message": message}))
                finally:
                    self._private_oauth_ready = None
                    self._oauth = None
            return self._start(connection, "oauth", login)

        def invoke():
            if method == "profiles.save":
                values = params.get("profile", params)
                if not isinstance(values, dict):
                    raise ServiceError("服务器档案格式不正确。")
                values = dict(values)
                identifier = values.pop("id", values.get("identifier"))
                if set(values) - PROFILE_FIELDS:
                    raise ServiceError("服务器档案包含未支持的字段。")
                previous = next((p for p in self._profiles if p.identifier == identifier), None)
                if identifier and previous is None:
                    raise ServiceError("服务器档案不存在。", "PROFILE_NOT_FOUND")
                if identifier and values.get("identifier", identifier) != identifier:
                    raise ServiceError("服务器档案编号不一致。")
                if previous:
                    for field in ("password", "key_passphrase", "sudo_password"):
                        if values.get(field) == "":
                            values.pop(field)
                profile = previous.changed(**values) if previous else Connection(**values)
                profile.validate()
                self.controller.disconnect_connection(profile.identifier)
                self._reports.pop(profile.identifier, None)
                self._fingerprints.pop(profile.identifier, None)
                self._previews = {key: value for key, value in self._previews.items() if key[0] != profile.identifier}
                rows = [p for p in self._profiles if p.identifier != profile.identifier] + [profile]
                warning = self.store.save(rows, update_identifiers={profile.identifier})
                self._profiles = rows
                self._reload()
                self.selected_profile_id = profile.identifier
                result = self._summary(self._profile({"profile_id": profile.identifier}))
                if warning:
                    result["warning"] = warning
                return result
            if method == "profiles.select":
                connection = self._profile(params)
                self.selected_profile_id = connection.identifier
                return self._summary(connection)
            if method == "profiles.details":
                connection = self._profile(params)
                return connection.public_record() | {"id": connection.identifier}
            if method == "profiles.remove":
                connection = self._profile(params)
                self.controller.disconnect_connection(connection.identifier)
                self.store.remove(connection.identifier)
                self._reports.pop(connection.identifier, None)
                self._reload()
                return {"removed": True}
            if method.startswith("clients."):
                return self._client_dispatch(method, params)
            connection = self._profile(params)
            if method == "connection.fingerprint":
                connection.validate()
                fingerprint, keys = self.controller.transport(connection).fingerprint()
                self._fingerprints[connection.identifier] = (fingerprint, keys)
                return {"fingerprint": fingerprint, "trusted": self.controller.transport(connection).trusted()}
            if method == "connection.trust":
                saved = self._fingerprints.get(connection.identifier)
                if not saved or params.get("fingerprint") != saved[0]:
                    raise ServiceError("服务器指纹未核对，请重新读取。")
                ssh = self.controller.transport(connection)
                if params.get("replace") is True:
                    ssh.replace_trust(saved[1])
                    self.controller.disconnect_connection(connection.identifier)
                    self._reports.pop(connection.identifier, None)
                else:
                    ssh.trust(saved[1])
                return {"trusted": True}
            if method == "connection.disconnect":
                self.controller.disconnect_connection(connection.identifier)
                self._reports.pop(connection.identifier, None)
                return {"connected": False}
            if method in {"connection.connect", "inspect"}:
                if not self.controller.transport(connection).trusted():
                    raise ServiceError("请先核对并信任服务器身份指纹。", "TRUST_REQUIRED")
                self.controller.keep_connection(connection)
                report = self.controller.inspect(connection)
                self._reports[connection.identifier] = {"checked": True}
                return self.public(report)
            if method in {"tasks.password.list", "tasks.password.reveal"}:
                if connection.identifier != self.selected_profile_id:
                    raise ServiceError("服务器已切换，请重新选择当前服务器的操作记录。", "TARGET_CHANGED")
                if method == "tasks.password.list":
                    return self.public(self.controller.saved_password_tasks(connection))
                identifier = params.get("task_id", "")
                if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{24}", identifier):
                    raise ServiceError("任务编号无效。")
                saved = self.store.vault.get(vault_alias("task-password", identifier))
                record = next((row for row in reversed(self.store.history()) if row.get("task_id") == identifier), None)
                if not Controller.password_task_matches(connection, saved, record):
                    raise ServiceError("这项操作没有当前 SSH 端点的本机新密码副本，或旧记录无法归属到当前档案。")
                return {"password": saved["password"], "message": Controller.password_task_message(saved)}
            if method == "projects.cached":
                return self._cached_projects(connection)
            self._ready(connection)
            if method == "deployment.defaults":
                return self._deployment_defaults(connection, params.get("service"))
            if method == "deployment.generate_keys":
                if params.get("service") != "cliproxyapi" or connection.identifier != self.selected_profile_id:
                    raise ServiceError("请在当前服务器的 CLIProxyAPI 部署表单生成 Key。")
                return {"management_key": secrets.token_urlsafe(32), "api_key": secrets.token_urlsafe(32)}
            if method == "keys.public":
                return {"public_key": self.controller.public_key(connection)}
            if method == "keys.generate":
                phrase = params.get("passphrase") or secrets.token_urlsafe(36)
                key, public = self.controller.generate_key(connection, phrase)
                return {"key_path": key, "public_key": public, "message": "加密私钥和口令已保存到本机；尚未修改服务器。"}
            if method == "projects":
                return self.public(self.controller.external_projects(connection, include_builtin=True))
            if method == "project.details":
                key = params.get("project_id") or params.get("service", "")
                return self.public(self._project_info(connection, key))
            if method in {"project.reveal", "project.secrets.reveal"}:
                if connection.identifier != self.selected_profile_id:
                    raise ServiceError("服务器已切换，请在当前服务器重新打开项目信息。", "TARGET_CHANGED")
                information = self._project_info(connection, params.get("project_id") or params.get("service", ""))
                # Deliberate user reveal only. Never store this result in job/history/bootstrap.
                result = {"rows": information.get("rows", [])}
                if "credentials" in information:
                    result["credentials"] = information["credentials"]
                return result
            if method in {"project.qr", "project.copy"}:
                from .qr import is_node_link, qr_png
                if "value" in params:
                    raise ServiceError("请从当前项目实际信息中选择内容。")
                information = self._project_info(connection, params.get("project_id") or params.get("service", ""))
                rows = information.get("rows", [])
                if "row_index" in params:
                    index = params["row_index"]
                    if type(index) is not int or not 0 <= index < len(rows) or (params.get("field") and rows[index][0] != params["field"]):
                        raise ServiceError("项目信息已变化，请刷新后重新选择。")
                    selected = rows[index][1]
                else:
                    selected = next((value for label, value in rows if label == params.get("field")), None) if params.get("field") else None
                if method == "project.qr":
                    selected = selected or next((value for _, value in rows if is_node_link(value)), None)
                    return {"data_uri": "data:image/png;base64," + base64.b64encode(qr_png(selected)).decode("ascii")}
                if not isinstance(selected, str) or not selected:
                    raise ServiceError("请选择项目实际存在的信息项。")
                result = subprocess.run(["/usr/bin/pbcopy"], input=selected.encode(), capture_output=True, timeout=5)
                if result.returncode:
                    raise ServiceError("复制到本机剪贴板未完成。")
                return {"copied": True}
            if method == "project.logs":
                key = params.get("project_id") or params.get("service", "")
                key = key.removeprefix("builtin:")
                request = {"action": "external_logs", "identifier": key} if key.startswith("external:") else {"action": "logs", "service": key}
                return self.public(self.controller.transport(connection).call(request))
            if method in {"deployment.preview", "uninstall.preview"}:
                operation = "deploy" if method == "deployment.preview" else "uninstall"
                values = self._operation_params(params, operation)
                if values.get("service") not in SERVICES:
                    raise ServiceError("请选择受支持的内置项目。")
                if operation == "deploy":
                    values["host"] = values.get("host") or connection.host
                    if not values.get("version"):
                        values.pop("version", None)
                    plan = self.controller.deployment_preview(connection, values)
                    values.update(version=plan["version"], deployment_fingerprint=plan["fingerprint"])
                else:
                    values["keep_data"] = True
                    plan = self.controller.uninstall_preview(connection, values)
                    values["uninstall_fingerprint"] = plan["fingerprint"]
                preview_id = secrets.token_hex(24)
                values["preview_id"] = preview_id
                self._previews[(connection.identifier, preview_id)] = values
                for old in list(self._previews)[:-100]:
                    del self._previews[old]
                return self.public(plan | {"preview_id": preview_id})
            if method == "accounts.details":
                information = self.controller.account_details(connection, params.get("username", ""))
                result = self.public(information)
                paths = [path for path in information.get("local_private_keys", []) if isinstance(path, str)]
                result["local_private_keys"] = paths
                encryption = information.get("local_key_encryption", {})
                result["local_key_encryption"] = {path: encryption[path] for path in paths
                                                   if path in encryption and (encryption[path] is None or type(encryption[path]) is bool)}
                return result
            if method == "tasks.list":
                return self.public(self.controller.tasks(connection))
            if method == "tasks.lookup":
                identifier = params.get("task_id", "")
                if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{24}", identifier):
                    raise ServiceError("任务编号无效。")
                return self.public(self.controller.retry_call(connection, {"action": "task_lookup", "task_id": identifier}))
            if method == "tasks.recover":
                identifier = params.get("task_id", "")
                if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{24}", identifier):
                    raise ServiceError("任务编号无效。")
                return self.public(self.controller.retry_call(connection, {"action": "recover", "task_id": identifier, "only_if_idle": True}))
            if method == "projects.register":
                return self.public(self.controller.register_external_directory(connection, params.get("path", "")))
            if method == "projects.forget":
                self.controller.forget_external_directory(connection, params.get("project_id", ""))
                return {"forgotten": True}
            if method == "projects.credentials.save":
                key = params.get("project_id") or params.get("service", "")
                if not isinstance(key, str) or not isinstance(params.get("values", {}), dict):
                    raise ServiceError("项目信息格式无效。")
                key = key.removeprefix("builtin:")
                values = params.get("values", {})
                if key.startswith("external:"):
                    existing = self.store.vault.get(credential_alias(connection, key))
                    merged = existing | values
                    if not values.get("password"):
                        merged["password"] = existing.get("password", "")
                    self.controller.save_external_project_credentials(connection, key, merged)
                elif key == "cliproxyapi":
                    existing = self.store.vault.get(credential_alias(connection, key))
                    secret = values.get("management_key") or values.get("password") or existing.get("management_key")
                    if not isinstance(secret, str) or not secret:
                        raise ServiceError("请填写现有管理 Key。")
                    result = self.controller.transport(connection).call({"action": "verify_cliproxy_key", "management_key": secret})
                    if not result.get("verified"):
                        raise ServiceError("管理 Key 验证失败，未保存。")
                    self.store.vault.put(credential_alias(connection, key), {"management_key": secret})
                elif key == "xui":
                    existing = self.store.vault.get(credential_alias(connection, key))
                    username = values.get("panel_username") or values.get("username") or existing.get("panel_username", "")
                    password = values.get("panel_password") or values.get("password") or existing.get("panel_password", "")
                    if not all(isinstance(value, str) and value and len(value) <= 2000 and "\x00" not in value for value in (username, password)):
                        raise ServiceError("请填写有效的后台账号和密码。")
                    self.store.vault.put(credential_alias(connection, key), {"panel_username": username.strip(), "panel_password": password})
                else:
                    raise ServiceError("这个项目的连接信息直接从服务器读取，无需补充本机登录记录。")
                return {"saved": True}
            raise ServiceError("未支持这个接口。", "METHOD_NOT_FOUND")

        return self._idle(invoke)

    def _client_dispatch(self, method, params):
        client = params.get("client")
        if method == "clients.applications":
            from .client_apps import installed_applications
            return {"applications": [{"path": str(app.path), "name": app.name, "client": app.client,
                     "icon_data_uri": "data:image/png;base64," + base64.b64encode(app.icon).decode("ascii") if app.icon else None}
                    for app in installed_applications()]}
        if method == "clients.application":
            from .client_apps import resolve_application
            app = resolve_application(params.get("path", ""))
            return {"client": app.client, "name": app.name, "directory": str(self._client().directories[app.client])}
        configurator = self._client()
        if method == "clients.list":
            return {"clients": [{"id": key, "label": value} for key, value in CLIENTS.items()]}
        if client not in CLIENTS and method != "clients.models":
            raise ServiceError("请选择受支持的客户端。")
        if method == "clients.paths":
            return {"paths": [str(path) for path in configurator.paths(client)]}
        if method == "clients.backups":
            return self.public({"backups": configurator.backups_for(client)})
        if method == "clients.directory":
            configurator.set_directory(client, params.get("path", ""))
            return {"saved": True}
        if method == "clients.restore":
            return self.public(configurator.restore(client, params.get("backup_id", "")))
        connection = self._profile(params)
        self._ready(connection)
        gateway = self._gateway(connection)
        index = params.get("key_index", 0)
        if type(index) is not int or not 0 <= index < len(gateway["api_keys"]):
            raise ServiceError("客户端 Key 选择无效，请重新读取。")
        api_key = gateway["api_keys"][index]
        if method == "clients.models":
            return {"models": chat_models(gateway_models(gateway["base_url"], api_key)), "key_count": len(gateway["api_keys"])}
        if method == "clients.configure":
            models = chat_models(gateway_models(gateway["base_url"], api_key))
            if client == "claude" and "claude" not in params.get("model", "").lower():
                raise ServiceError("Claude Code 请选择 Claude 模型。")
            return self.public(configurator.configure(client, gateway["base_url"], api_key, params.get("model", ""), models))
        raise ServiceError("未支持这个客户端接口。", "METHOD_NOT_FOUND")

    def resolve_auth(self, profile_id, *, metadata_only=False):
        """Backend-only credential resolver; never called by renderer RPC routes."""
        if not isinstance(profile_id, str) or not re.fullmatch(r"[a-f0-9]{16}", profile_id):
            raise ServiceError("服务器档案编号无效。", "PROFILE_NOT_FOUND")
        if metadata_only:
            return self._resolve_auth(profile_id, metadata_only=True)
        return self._idle(lambda: self._resolve_auth(profile_id, metadata_only=False))

    def _resolve_auth(self, profile_id, *, metadata_only):
        with self._lock:
            connection = self._profile({"profile_id": profile_id})
            if not metadata_only:
                self._reload()
                connection = self._profile({"profile_id": profile_id})
            ssh = self.controller.transport(connection)
            trusted = ssh.trusted()
            result = {"profile_id": connection.identifier, "host": connection.host, "port": connection.port,
                      "username": connection.username, "auth": connection.auth, "trusted": trusted,
                      "has_sudo_password": bool(connection.sudo_password or connection.password),
                      "known_hosts": ""}
            if ssh.known_hosts.exists():
                if ssh.known_hosts.stat().st_size > 1024 * 1024:
                    raise ServiceError("服务器身份记录过大，请检查本机档案。")
                result["known_hosts"] = ssh.known_hosts.read_text()
            if metadata_only:
                return result
            if not trusted:
                raise ServiceError("请先在本机工作台核对服务器身份指纹。", "TRUST_REQUIRED")
            connection.validate()
            if connection.auth == "password":
                result["password"] = connection.password
            else:
                path = Path(connection.key_path).expanduser()
                if path.stat().st_size > 1024 * 1024:
                    raise ServiceError("私钥文件大小无效。")
                result.update(private_key=path.read_text(), passphrase=connection.key_passphrase)
            if connection.sudo_password or connection.password:
                result["sudo_password"] = connection.sudo_password or connection.password
            return result

    def close(self):
        self._closed = True
        if self._oauth:
            self._oauth.cancel()
        if getattr(self, "_cancel", None):
            self._cancel.set()
        self.controller.close_connections()

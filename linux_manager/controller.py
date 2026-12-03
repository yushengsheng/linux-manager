from __future__ import annotations

import datetime
import json
from pathlib import Path
import subprocess
import time
import tempfile
import os
import secrets
import threading

from .models import Connection, ManagerError, Store, atomic_private, server_endpoint, validate_password, validate_user
from .transport import SSH, Askpass, ConnectionInterrupted, AuthenticationFailed, WaitingStopped
from .project_info import credential_alias, information_rows, server_key
from .vault import LocalVault, vault_alias


class Controller:
    CONNECTION_ATTEMPTS = 4
    SUBMISSION_DEADLINE = 90

    def __init__(self, store: Store):
        self.store = store
        self.connections = None
        self.connection_listener = lambda state: None
        self._connection_lock = threading.Lock()
        self._connections_closed = False
        self._oauth_login = None
        self._oauth_pending_cancellations = {}

    def transport(self, connection: Connection, fresh=False) -> SSH:
        control = self.connections.control_path(connection) if self.connections and not fresh else None
        return SSH(connection, self.store.directory / "ssh" / connection.identifier, control_path=control)

    def keep_connection(self, connection):
        with self._connection_lock:
            if self._connections_closed:
                raise ManagerError("程序正在关闭，不再建立连接。")
            if self.connections is None:
                from .connections import PersistentConnections
                self.connections = PersistentConnections(self.connection_listener)
            manager = self.connections
        manager.connect(self.transport(connection, fresh=True))

    def connection_status(self, connection):
        return self.connections.status(connection) if self.connections else {"state": "disconnected", "token": ""}

    def disconnect_connection(self, identifier):
        if self.connections:
            self.connections.disconnect(identifier)

    def close_connections(self):
        with self._connection_lock:
            self._connections_closed = True
            manager = self.connections
        if self._oauth_login:
            self._oauth_login.cancel()
        if manager:
            manager.close()

    def open_terminal(self, connection):
        from .terminal import open_terminal
        return open_terminal(self.transport(connection))

    def inspect(self, connection: Connection) -> dict:
        report = self.transport(connection).call({"action": "snapshot", "include_projects": True, "host": connection.host})
        report["project_information"] = {kind:self._read_project_information(connection, kind, data) for kind,data in report.get("project_details",{}).items()}
        self._remember_projects(connection, builtins=report["project_information"])
        self.observe_tasks(connection, report.get("tasks", []))
        return report

    def observe_tasks(self, connection, tasks):
        latest = {row["task_id"]:row for row in self.store.history() if row.get("server_id") == connection.identifier}
        redactor = self.transport(connection).redactor
        for task in tasks:
            previous = latest.get(task.get("id"))
            if previous and task.get("state") in {"succeeded", "failed", "rolled_back", "recovery_failed"} and previous.get("state") != task["state"]:
                self.store.record(previous | {"state":task["state"], "message":redactor.text(task.get("message", ""))})

    def tasks(self, connection):
        data = self.retry_call(connection, {"action": "tasks"})
        self.observe_tasks(connection, data["tasks"])
        seen = {task["id"] for task in data["tasks"]}
        latest = {row["task_id"]: row for row in self.store.history() if row.get("server_id") == connection.identifier}
        for identifier, row in latest.items():
            if identifier not in seen and row.get("state") == "submission_unknown":
                data["tasks"].append({"id": identifier, "operation": row["operation"], "state": "submission_unknown", "message": "本机已保存提交编号；服务器列表尚未显示此任务，请核对后再操作，不要重跑整个方案。", "events": []})
        return data

    def _password_history(self):
        return {row["task_id"]: row for row in self.store.history()
                if row.get("operation") in {"create_admin", "password"} and isinstance(row.get("task_id"), str)}

    @staticmethod
    def password_task_matches(connection, saved, record=None):
        if not isinstance(saved, dict) or not isinstance(saved.get("host"), str) or not isinstance(saved.get("password"), str) or not saved["password"]:
            return False
        if saved["host"].lower() != connection.host.lower():
            return False
        if "port" in saved:
            return type(saved["port"]) is int and server_endpoint(saved["host"], saved["port"]) == server_endpoint(connection.host, connection.port)
        return bool(record and record.get("server_id") == connection.identifier
                    and record.get("operation") in {"create_admin", "password"})

    @staticmethod
    def password_task_message(saved):
        if "port" not in saved:
            return "旧密码副本未记录 SSH 端口，仅按原档案编号关联；请先核对原任务的服务器，不要直接尝试登录。"
        return "本次设置的新密码；是否生效请核对原任务结果。"

    def _migrate_password_tasks(self, original, updated):
        for identifier, record in self._password_history().items():
            alias = vault_alias("task-password", identifier)
            saved = self.store.vault.get(alias)
            if "port" in saved and self.password_task_matches(original, saved, record):
                self.store.vault.put(alias, saved | {"port": updated.port})

    def saved_password_tasks(self, connection):
        tasks = []
        for identifier, row in reversed(list(self._password_history().items())):
            saved = self.store.vault.get(vault_alias("task-password", identifier))
            if self.password_task_matches(connection, saved, row):
                message = self.password_task_message(saved) if "port" not in saved else row.get("message") or self.password_task_message(saved)
                tasks.append({"id": identifier, "operation": row["operation"], "state": row["state"], "message": message})
        return {"tasks": tasks}

    def _project_information(self, connection, service, data):
        values = self.store.vault.get(credential_alias(connection,service)) if service in {"exchange","hysteria2","xui","cliproxyapi"} else {}
        if service in {"hysteria2", "xui", "cliproxyapi"}:
            alias = vault_alias("service-pending", credential_alias(connection, service))
            pending = self.store.vault.get(alias)
            verified = bool(pending.get("proxy_password") and pending["proxy_password"] == data.get("proxy_password")) if service == "hysteria2" else False
            if service == "xui" and pending.get("panel_password") and data.get("panel_username"):
                try:
                    verified = self.transport(connection).call({"action":"verify_project_password", "service":"xui", "username":pending.get("panel_username") or data["panel_username"], "password":pending["panel_password"]}).get("verified", False)
                except ManagerError:
                    # An incomplete installation must not hide the other
                    # projects or replace the last known working password.
                    verified = False
            if service == "cliproxyapi":
                proposed = pending.get("management_key") or values.get("management_key")
                if proposed and data.get("installed"):
                    try:
                        verified = self.transport(connection).call({"action": "verify_cliproxy_key", "management_key": proposed}).get("verified", False)
                    except ManagerError:
                        verified = False
                data["management_key_valid"] = verified
            if verified and pending:
                self.store.vault.put(credential_alias(connection, service), pending)
                self.store.vault.delete(alias)
                values = pending
        return {"server_key":server_key(connection),"service":service,"data":data,"rows":information_rows(data,connection,values)}

    def _read_project_information(self, connection, service, data):
        try:
            return self._project_information(connection, service, data)
        except ManagerError:
            warning = "本机登录记录未能完整读取或验证；服务器项目信息仍可查看。"
            return {"server_key": server_key(connection), "service": service, "data": data,
                    "rows": information_rows(data, connection, {}) + [("本机登录记录", warning)],
                    "credentials_warning": warning}

    def project_information(self, connection, service):
        data = self.transport(connection).call({"action":"details","service":service,"host":connection.host})
        information = self._read_project_information(connection,service,data)
        self._remember_projects(connection, builtins={service: information})
        return information

    def _remember_projects(self, connection, **values):
        from .project_cache import ProjectCache
        try: ProjectCache(self.store.directory).update(connection, **values)
        except (ManagerError, OSError):
            return "本次读取成功，但本机缓存未保存；原缓存已保留。"
        return ""

    def cached_projects(self, connections):
        from .project_cache import ProjectCache
        snapshots, warnings = {}, []
        for connection in connections:
            identity = server_key(connection)
            if identity in snapshots: continue
            try:
                data = ProjectCache(self.store.directory).load(connection)
                builtins = {kind: {"server_key": identity, "service": kind, "data": row,
                                   "rows": information_rows(row, connection, {})}
                            for kind, row in data["builtins"].items()}
                snapshots[identity] = {"projects": list(data["projects"].values()), "builtin_information": builtins,
                                       "saved_at": data.get("saved_at", "")}
            except (ManagerError, ValueError, TypeError, AttributeError):
                warnings.append("部分本机项目缓存未能读取；原文件已保留，可连接后重新读取。")
        return {"servers": snapshots, "warnings": list(dict.fromkeys(warnings))}

    def _external_registrations(self):
        path = self.store.directory / "external-projects.json"
        if not path.exists(): return {"version": 1, "servers": {}}
        try:
            data = json.loads(path.read_text())
            valid = isinstance(data, dict) and data.get("version") == 1 and isinstance(data.get("servers"), dict)
            if valid:
                valid = all(isinstance(rows, list) and len(rows) <= 100 and all(
                    isinstance(row, dict) and isinstance(row.get("id"), str) and isinstance(row.get("path"), str)
                    for row in rows) for rows in data["servers"].values())
            if valid: return data
        except (OSError, ValueError, TypeError): pass
        raise ManagerError("本机外部项目登记文件无效；原文件已保留，未覆盖。")

    def external_projects(self, connection, include_builtin=False):
        registrations = self._external_registrations()["servers"].get(server_key(connection), [])
        result = self.transport(connection).call({"action": "external_projects", "directories": [row["path"] for row in registrations],
                                                   "include_builtin": include_builtin, "host": connection.host}, timeout=90)
        result["builtin_information"] = {}
        for project in result["projects"]: self._external_web_urls(connection, project)
        for service, data in result.pop("builtin_details", {}).items():
            from .models import SERVICES
            from .project_info import SERVICE_PROTOCOLS, frontend_port_protocol
            information = self._read_project_information(connection, service, data)
            if information.get("credentials_warning"):
                result["warnings"].append("部分本机登录记录未能读取；服务器项目信息仍可查看。")
            result["builtin_information"][service] = information
            if not data.get("installed") or data.get("uninstalled"): continue
            state = "active" if any(unit.get("ActiveState") == "active" for unit in data.get("units", [])) else "inactive"
            protocol = frontend_port_protocol(data, data.get("port")) if service == "nginx" else SERVICE_PROTOCOLS.get(service, "TCP")
            ports = [{"port": data["port"], "protocol": item.lower(), "local_only": False}
                     for item in ("TCP", "UDP") if item in protocol] if data.get("port") else []
            result["projects"].insert(0, {"id": "builtin:" + service, "kind": "builtin", "service": service,
                                         "name": SERVICES[service][0], "product": SERVICES[service][0], "state": state,
                                         "ports": ports, "capabilities": [], "information": information})
        warning = self._remember_projects(connection, projects=[p for p in result["projects"] if p["kind"] != "builtin"],
                                           builtins=result["builtin_information"], replace=not result.get("warnings"))
        if warning: result["warnings"].append(warning)
        return result

    def external_project_information(self, connection, identifier):
        from .external_projects import ExternalProjects
        request = {"action": "external_details", "identifier": identifier}
        entry = None
        if identifier.startswith("external:directory:"):
            rows = self._external_registrations()["servers"].get(server_key(connection), [])
            entry = next((row for row in rows if row["id"] == identifier), None)
            if entry: request["directory"] = entry["path"]
        project = self.transport(connection).call(request, timeout=90)
        self._external_web_urls(connection, project)
        if identifier.startswith("external:directory:") and entry: project["registered_local"] = True
        cache_warning = self._remember_projects(connection, projects=[project])
        warning = ""
        try: credentials = self.store.vault.get(credential_alias(connection, identifier))
        except ManagerError:
            credentials = {}; warning = "本机钥匙串未允许读取；服务器项目信息仍可查看。"
        return {"project": project, "fingerprint": ExternalProjects.fingerprint(project),
                "credentials": credentials, "credentials_warning": warning, "cache_warning": cache_warning}

    @staticmethod
    def _external_web_urls(connection, project):
        from .project_cache import safe_url
        from .project_info import authority
        for endpoint in project.get("web_endpoints", []):
            if endpoint.get("url"): continue
            host = endpoint.get("host") or ("127.0.0.1" if endpoint.get("local_only") else connection.host)
            if endpoint.get("scheme") not in {"http", "https"} or not isinstance(endpoint.get("port"), int): continue
            url = endpoint["scheme"] + "://" + authority(host, endpoint["port"]) + endpoint.get("path", "/")
            if safe_url(url): endpoint["url"] = url

    def save_external_project_credentials(self, connection, identifier, values):
        import re
        from urllib.parse import urlsplit
        if not isinstance(identifier, str) or not re.fullmatch(r"external:(?:systemd|systemd-user|docker|pm2|process|directory):[A-Za-z0-9_.:@\\-]{1,260}", identifier):
            raise ManagerError("外部项目标识无效，请重新读取项目列表。")
        values = {key: str(values.get(key, "")) for key in ("username", "password", "url", "notes")}
        if any(len(value) > 2000 or "\x00" in value for value in values.values()):
            raise ManagerError("登录信息过长或包含无效字符，未保存。")
        values["url"] = values["url"].strip()
        if values["url"]:
            try:
                parsed = urlsplit(values["url"])
                valid = parsed.scheme in {"http", "https"} and parsed.hostname and not parsed.username and not parsed.password
                valid = valid and not any(c in values["url"] for c in "\r\n\t ")
                parsed.port
            except ValueError: valid = False
            if not valid: raise ManagerError("管理网址需为完整 HTTP 或 HTTPS 地址，且不能嵌入账号密码。")
        self.store.vault.put(credential_alias(connection, identifier), values)
        return values

    def register_external_directory(self, connection, path):
        project = self.transport(connection).call({"action": "external_directory", "directory": path})
        data = self._external_registrations()
        rows = data["servers"].setdefault(server_key(connection), [])
        if not any(row["id"] == project["id"] for row in rows):
            if len(rows) >= 100: raise ManagerError("当前服务器已登记 100 个目录，请先移除不需要的本机登记。")
            rows.append({"id": project["id"], "path": project["working_directory"]})
            atomic_private(self.store.directory / "external-projects.json", json.dumps(data, ensure_ascii=False))
        project["registered_local"] = True
        self._remember_projects(connection, projects=[project])
        return project

    def forget_external_directory(self, connection, identifier):
        data = self._external_registrations()
        rows = data["servers"].get(server_key(connection), [])
        data["servers"][server_key(connection)] = [row for row in rows if row["id"] != identifier]
        atomic_private(self.store.directory / "external-projects.json", json.dumps(data, ensure_ascii=False))
        self._remember_projects(connection, remove=identifier)

    def oauth_login(self, connection, provider):
        from .oauth import OAuthLogin
        connection = connection.changed()  # Pin a snapshot, not a mutable GUI/profile object.
        with self._connection_lock:
            if self._connections_closed:
                raise ManagerError("程序正在关闭，不再发起授权。")
            if self._oauth_login and not self._oauth_login.finished.is_set():
                raise ManagerError("另一项登录授权尚未结束，请先完成或取消。")
            def rpc(operation, **params):
                # The captured connection never follows GUI selection changes.
                secret = self.store.vault.get(credential_alias(connection, 'cliproxyapi')).get('management_key')
                if not secret:
                    raise ManagerError("请先在‘补充登录信息’保存现有管理 Key，再登录授权。")
                pending_key = (server_key(connection), params.get('session_id'))
                if operation == 'start':
                    with self._connection_lock:
                        pending = list(self._oauth_pending_cancellations.items())
                    for (target, _), previous in pending:
                        if target == server_key(connection):
                            result = rpc('cancel', **previous)
                            if result.get('cancel_unconfirmed') or result.get('cleanup_failed'):
                                raise ManagerError('服务器尚未完成上次授权清理；请稍后重试，旧授权页不可继续使用。')
                try:
                    result = self.retry_call(connection, {'action': 'cliproxy_oauth', 'oauth_operation': operation,
                                                         'management_key': secret, **params}, timeout=6 if operation == 'cancel' else 30,
                                             **({'deadline': time.monotonic() + 12} if operation == 'cancel' else {}))
                except ManagerError:
                    if operation == 'cancel':
                        with self._connection_lock:
                            self._oauth_pending_cancellations[pending_key] = dict(params)
                    raise
                if operation == 'cancel':
                    with self._connection_lock:
                        if result.get('cancel_unconfirmed') or result.get('cleanup_failed'):
                            self._oauth_pending_cancellations[pending_key] = dict(params)
                        else:
                            self._oauth_pending_cancellations.pop(pending_key, None)
                return result
            self._oauth_login = OAuthLogin(provider, rpc)
            return self._oauth_login

    def deployment_preview(self, connection, params, cancel_event=None):
        return self.transport(connection).call({"action":"deployment_preflight", "params":params}, timeout=90, **({"cancel_event": cancel_event} if cancel_event is not None else {}))

    def uninstall_preview(self, connection, params):
        return self.retry_call(connection, {"action": "uninstall_preflight", "params": params})

    def generate_key(self, connection: Connection, passphrase: str) -> tuple[str, str]:
        if len(passphrase) < 16 or any(c in passphrase for c in "\n\r\x00"):
            raise ManagerError("私钥口令至少 16 位，不能包含换行。")
        folder = self.store.directory / "keys" / connection.identifier
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        key = folder / ("manager-" + str(time.time_ns()))
        with tempfile.TemporaryDirectory(prefix="key-", dir=folder) as temporary:
            with Askpass(Path(temporary), passphrase) as environment:
                result = subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-a", "64", "-C", "linux-server-manager", "-f", str(key)], stdin=subprocess.DEVNULL, capture_output=True, env=os.environ | environment, start_new_session=True, timeout=30)
        if result.returncode:
            raise ManagerError("无法生成本机密钥，请确认 OpenSSH 工具可用。")
        key.chmod(0o600)
        # Escrow the encryption password before sending any public key to Linux.
        try:
            alias = vault_alias("generated-key", connection.identifier + "/" + key.name)
            self.store.vault.put(alias, {"key_passphrase": passphrase})
            if self.store.vault.get(alias).get("key_passphrase") != passphrase:
                raise ManagerError("本机钥匙串验证失败。")
            atomic_private(folder / (key.name + ".json"), json.dumps({"key_path": str(key), "vault_alias": alias}))
        except ManagerError:
            key.unlink(missing_ok=True)
            key.with_suffix(".pub").unlink(missing_ok=True)
            raise ManagerError("私钥口令无法安全保存到本机钥匙串，已停止；服务器尚未修改。") from None
        return str(key), key.with_suffix(".pub").read_text().strip()

    def public_key(self, connection):
        with tempfile.TemporaryDirectory(prefix="public-", dir=self.store.directory) as temporary:
            with Askpass(Path(temporary), connection.key_passphrase) as environment:
                result = subprocess.run(["ssh-keygen", "-y", "-f", connection.key_path], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=os.environ | environment, start_new_session=True, timeout=30)
        if result.returncode:
            raise ManagerError("无法读取原私钥的公钥，不能自动撤销旧钥匙。")
        return result.stdout.strip()

    def trust_same_server(self, original: SSH, candidate: SSH) -> None:
        if candidate.trusted():
            return
        _, keys = candidate.fingerprint()
        old_keys = {tuple(line.split()[1:3]) for line in original.known_hosts.read_text().splitlines() if len(line.split()) >= 3}
        new_keys = {tuple(line.split()[1:3]) for line in keys.splitlines() if len(line.split()) >= 3}
        if not new_keys or not new_keys <= old_keys:
            raise ManagerError("新端口的服务器身份不一致，已停止验证，配置将在超时后恢复。")
        candidate.trust(keys)

    def candidate(self, connection: Connection, params: dict, result: dict) -> Connection:
        operation = params["operation"]
        changes = {}
        verify = result.get("verification", {})
        if operation in {"create_admin", "rename_user", "ssh"}:
            changes["username"] = verify.get("username", connection.username)
        if operation in {"ssh", "firewall"} and "port" in verify:
            changes["port"] = verify["port"]
        if operation == "create_admin":
            changes.update(password=params["new_password"], sudo_password=params["new_password"])
            if params.get("local_key_path"):
                changes.update(auth="key", key_path=params["local_key_path"], key_passphrase=params.get("local_key_passphrase", ""))
            else:
                changes["auth"] = "password"
        if operation in {"ssh", "prepare_key"} and params.get("local_key_path"):
            changes.update(auth="key", key_path=params["local_key_path"], key_passphrase=params.get("local_key_passphrase", ""))
        if operation == "password" and params.get("username") == connection.username:
            changes.update(password=params["new_password"], sudo_password=params["new_password"])
        return connection.changed(**changes)

    def retry_call(self, connection, request, *, timeout=30, progress=lambda status: None, fallback=None, connected=lambda connection: None, deadline=None, cancel_event=None):
        # Only safe reads and idempotent confirmation use this helper. Task
        # submission separately confirms the receipt before a repeat send.
        original = connection
        last = None
        for attempt in range(self.CONNECTION_ATTEMPTS):
            remaining = deadline - time.monotonic() if deadline is not None else timeout
            if remaining <= 0:
                break
            ssh = self.transport(connection, fresh=True)
            if connection != original:
                self.trust_same_server(self.transport(original), ssh)
            try:
                data = ssh.call(request, timeout=min(timeout, remaining), **({"cancel_event": cancel_event} if cancel_event is not None else {}))
                connected(connection)
                return data
            except AuthenticationFailed:
                if fallback is None or connection == fallback:
                    raise
                connection = fallback
            except ConnectionInterrupted as error:
                last = error
                if fallback is not None and connection != fallback and server_endpoint(connection.host, connection.port) != server_endpoint(fallback.host, fallback.port):
                    connection = fallback
            if attempt + 1 < self.CONNECTION_ATTEMPTS:
                progress({"task_id": request.get("task_id"), "state": "running", "progress": 0, "message": f"连接暂时中断，正在重新连接并读取原任务（{attempt + 2}/{self.CONNECTION_ATTEMPTS}）；不会重复执行。"})
                self._wait(min(2, max(0, deadline - time.monotonic())) if deadline is not None else 2, cancel_event)
        raise ConnectionInterrupted("多次重连仍未取得有效结果。请重新连接后查看操作记录，不要重跑整个方案。" + (" " + str(last) if last else ""))

    def _task_fallback(self, connection, params):
        if params["operation"] not in {"ssh", "rename_user", "password", "login_policy", "retire_key", "prepare_key", "create_admin"}:
            return None
        preliminary = {"verification": {"username": params.get("new_username", params.get("username", connection.username)), "port": params.get("port", connection.port)}}
        candidate = self.candidate(connection, params, preliminary)
        return candidate if candidate != connection else None

    def _wait(self, seconds, cancel_event=None):
        if cancel_event is None:
            time.sleep(seconds)
        elif cancel_event.wait(seconds):
            raise WaitingStopped("已停止本机等待。Linux 已收到的后台任务继续执行，请在操作记录中查看；勿重复安装。")

    def _submit_task(self, connection, wire, identifier, params, progress, timeout, cancel_event=None):
        request = {"action": "start", "task_id": identifier, "params": wire}
        deadline = time.monotonic() + self.SUBMISSION_DEADLINE
        for attempt in range(self.CONNECTION_ATTEMPTS):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            progress({"task_id": identifier, "state": "submitting", "progress": 0, "message": f"正在提交任务（{attempt + 1}/{self.CONNECTION_ATTEMPTS}），提交与确认最多等待 {self.SUBMISSION_DEADLINE} 秒…"})
            try:
                started = self.transport(connection, fresh=True).call(request, timeout=min(timeout, 30, remaining), **({"cancel_event": cancel_event} if cancel_event is not None else {}))
                if started.get("task_id") != identifier:
                    raise ManagerError("服务器返回的任务编号不一致，已停止；请查看操作记录，不要重复提交。")
                return connection
            except ConnectionInterrupted:
                progress({"task_id": identifier, "state": "running", "progress": 0, "message": "提交响应中断，正在查询原任务回执；最多等待 90 秒，不会重跑已执行步骤。"})
                observed = []
                found = self.retry_call(connection, {"action": "task_lookup", "task_id": identifier}, timeout=15, progress=progress, fallback=self._task_fallback(connection, params), connected=observed.append, deadline=deadline, cancel_event=cancel_event)
                if found.get("task") is not None:
                    task = found["task"]
                    if not isinstance(task, dict) or task.get("id") != identifier or task.get("operation") != params["operation"]:
                        raise ManagerError("服务器任务回执不一致，已停止；请查看操作记录。")
                    return observed[-1]
                if attempt + 1 < self.CONNECTION_ATTEMPTS:
                    self._wait(min(2, max(0, deadline - time.monotonic())), cancel_event)
        raise ConnectionInterrupted("提交未能确认，任务编号已保存在操作记录中；请重新连接检查，不要重跑整个方案。")

    def verify_task(self, connection: Connection, identifier: str, params: dict, status: dict, progress=lambda status: None) -> Connection:
        candidate = self.candidate(connection, params, status.get("result", {}))
        self.trust_same_server(self.transport(connection), self.transport(candidate, fresh=True))
        try:
            self.retry_call(candidate, {"action": "ping"}, timeout=25, progress=progress)
            if params["operation"] == "password":
                checked = self.retry_call(candidate, {"action": "verify_password", "username": params["username"], "password": params["new_password"]}, progress=progress)
                if not checked["verified"]:
                    raise ManagerError("新密码的服务器端验证失败，未确认变更。")
            try:
                confirmed = self.retry_call(candidate, {"action": "confirm", "task_id": identifier}, progress=progress)
            except ConnectionInterrupted:
                # All confirmation replies may be lost even though the server
                # committed success. Read that state instead of reporting a
                # verified login as an unverified change.
                confirmed = self.retry_call(candidate, {"action": "task", "task_id": identifier}, progress=progress)
            if confirmed.get("state") != "succeeded" or confirmed.get("id") != identifier:
                raise ManagerError("任务确认结果不一致，已停止；请查看操作记录。")
            status.clear()
            status.update(confirmed)
        except ManagerError as error:
            raise ManagerError("新连接或任务确认未完成。请勿重复提交；服务器只会恢复仍未确认的变更，已确认结果请在操作记录中核对。 " + str(error)) from None
        return candidate

    def execute(self, connection: Connection, params: dict, progress=lambda status: None, cancel_event=None) -> tuple[dict, Connection]:
        original = connection
        ssh = self.transport(connection, fresh=True)
        ssh.redactor.add(*(v for k, v in params.items() if isinstance(v, str) and any(x in k for x in ["password", "username", "key", "host"])))
        wire = {k: v for k, v in params.items() if not k.startswith("local_")}
        if params.get("operation") in {"account_access", "delete_user"}:
            if params.get("username") == connection.username or connection.username == "root":
                raise ManagerError("请先使用另一个普通管理员连接，再禁用或删除账号。")
            # A new SSH session verifies the spare admin immediately before mutation.
            ssh.call({"action": "ping"})
            wire["verified_username"] = connection.username
        identifier = secrets.token_hex(12)
        created = datetime.datetime.now(datetime.timezone.utc).isoformat()
        poll_connection = connection
        def submit(timeout=60):
            nonlocal poll_connection
            if params["operation"] in {"rename_user", "password", "ssh", "prepare_key", "login_policy", "retire_key"}:
                # Stop only our own master before credentials change; its
                # watcher must not reconnect with an obsolete account/key.
                self.disconnect_connection(connection.identifier)
            self.store.record({"task_id": identifier, "server_id": connection.identifier, "operation": params["operation"], "state": "submission_unknown", "created": created, "message": "正在提交；尚未确认服务器是否收到，勿重复执行。"})
            poll_connection = self._submit_task(connection, wire, identifier, params, progress, timeout, **({"cancel_event": cancel_event} if cancel_event is not None else {}))
        deployment = params.get("operation") == "deploy" and params.get("service") in {"exchange", "hysteria2", "reality", "xui", "nginx", "cliproxyapi"}
        pending_values = None
        if deployment:
            preflight = self.retry_call(connection, {"action": "deployment_preflight", "params": wire}, progress=progress, cancel_event=cancel_event)
            if params.get("deployment_fingerprint") and params["deployment_fingerprint"] != preflight["fingerprint"]:
                raise ManagerError("项目配置在预览后发生变化，未执行改动。请重新预览。")
            kind = params["service"]
            wire["version"] = preflight["version"]
            wire["deployment_fingerprint"] = preflight["fingerprint"]
            if kind in {"hysteria2", "xui", "cliproxyapi"}:
                pending_values = self.store.vault.get(credential_alias(connection, kind)) | {key:params[key] for key in ["proxy_password", "panel_username", "panel_password", "management_key"] if params.get(key)}
                # Escrow proposed values locally without replacing a working
                # panel password before the server change has been verified.
                alias = vault_alias("service-pending", credential_alias(connection, kind))
                self.store.vault.put(alias, pending_values)
                if kind == "cliproxyapi":
                    self.store.vault.cache.pop(alias, None)
                    if self.store.vault.get(alias) != pending_values:
                        raise ManagerError("管理 Key 无法从本机钥匙串回读，服务器尚未修改。")
            if preflight["requires_archive"]:
                progress({"state": "preparing", "progress": 0, "message": "提交安装任务，Linux 将直接下载并校验官方发行包…"})
            submit()
        else:
            if params["operation"] == "uninstall":
                preflight = self.uninstall_preview(connection, wire)
                if params.get("uninstall_fingerprint") != preflight["fingerprint"]:
                    raise ManagerError("卸载范围在预览后发生变化，未执行改动。请重新预览。")
                wire["uninstall_fingerprint"] = preflight["fingerprint"]
                if params.get("service") == "exchange" and params.get("maintenance_confirmed") is not True:
                    raise ManagerError("请先在交易网页停止交易并完成撤单、清理，再卸载交易系统。")
            if params["operation"] in {"create_admin", "password"}:
                values = {"host": connection.host, "port": connection.port, "username": validate_user(params["username"]), "password": validate_password(params["new_password"])}
                alias = vault_alias("task-password", identifier)
                # Keep a per-task copy even for an account without a saved
                # login profile; never replace the verified login in advance.
                try:
                    self.store.vault.put(alias, values)
                    if isinstance(self.store.vault, LocalVault):
                        self.store.vault.cache.pop(alias, None)
                    if self.store.vault.get(alias) != values:
                        raise ManagerError("本机钥匙串回读验证失败。")
                except (ManagerError, ValueError, TypeError):
                    raise ManagerError("新密码无法安全保存并验证，已停止；服务器密码尚未修改。请允许访问本机钥匙串后重试。") from None
            submit()
        self.store.record({"task_id": identifier, "server_id": connection.identifier, "operation": params["operation"], "state": "submitted", "created": created, "message": "任务已提交。"})
        progress({"task_id": identifier, "state": "queued", "progress": 0, "message": "任务已提交。"})
        status = {}
        fallback = self._task_fallback(connection, params)
        def observed(current):
            nonlocal poll_connection
            poll_connection = current
        for _ in range(1200):
            status = self.retry_call(poll_connection, {"action": "task", "task_id": identifier}, progress=progress, fallback=fallback if fallback != poll_connection else None, connected=observed, cancel_event=cancel_event)
            progress(status)
            if status["state"] in {"succeeded", "failed", "rolled_back", "awaiting_verification", "recovery_failed"}:
                break
            self._wait(2, cancel_event)
        else:
            raise ManagerError("任务仍未结束，请在操作记录中查看后台任务，勿重复执行。")
        if status["state"] == "awaiting_verification":
            progress(status | {"message": "正在使用新连接验证账号和管理员权限…"})
            connection = self.verify_task(connection, identifier, params, status, progress)
            # Confirmation is durable; persist the verified login before any
            # further result read can fail and leave the profile outdated.
            profiles, identifiers = self.synchronize_profiles(self.store.profiles(), original, connection, params)
            self.store.save(profiles, update_identifiers=identifiers)
            if connection != original:
                self.disconnect_connection(original.identifier)
            # verify_task supplied the authoritative, idempotent confirmation
            # result; do not add an unnecessary post-confirmation SSH round-trip.
        self.store.record({"task_id": identifier, "server_id": connection.identifier, "operation": params["operation"], "state": status["state"], "created": created, "message": ssh.redactor.text(status["message"])})
        if status["state"] != "succeeded":
            if deployment and pending_values is not None and preflight["installed"] and status["state"] in {"failed", "rolled_back"}:
                self.store.vault.delete(vault_alias("service-pending", credential_alias(connection, params["service"])))
            raise ManagerError(ssh.redactor.text(status["message"]))
        if deployment and pending_values is not None:
            self.store.vault.put(credential_alias(connection, params["service"]), pending_values)
            self.store.vault.delete(vault_alias("service-pending", credential_alias(connection, params["service"])))
        if params["operation"] == "ssh" and original.port != connection.port:
            for kind in ["exchange", "hysteria2", "xui", "cliproxyapi"]:
                values = self.store.vault.get(credential_alias(original,kind))
                if values:
                    self.store.vault.put(credential_alias(connection,kind),values)
            self._migrate_password_tasks(original, connection)
        profiles, identifiers = self.synchronize_profiles(self.store.profiles(), original, connection, params)
        self.store.save(profiles, update_identifiers=identifiers)
        if params["operation"] == "delete_user":
            for profile in profiles:
                if server_endpoint(profile.host, profile.port) == server_endpoint(original.host, original.port) and profile.username == params["username"]:
                    self.store.vault.delete(vault_alias("security-recovery", profile.identifier))
        if params["operation"] in {"delete_user", "rename_user"}:
            target = params["old_username"] if params["operation"] == "rename_user" else params["username"]
            for task_id, record in self._password_history().items():
                alias = vault_alias("task-password", task_id)
                saved = self.store.vault.get(alias)
                if self.password_task_matches(original, saved, record) and saved.get("username") == target:
                    if params["operation"] == "delete_user":
                        self.store.vault.delete(alias)
                    else:
                        self.store.vault.put(alias, saved | {"username": params["new_username"]})
        project = status.get("result", {}).get("external_project")
        if project:
            self._external_web_urls(connection, project)
            self._remember_projects(connection, projects=[project])
        return status, connection

    def synchronize_profiles(self, profiles, original, updated, params):
        """Apply an execute-verified change only to its proven SSH endpoints."""
        result, identifiers = [], set()
        operation = params["operation"]
        endpoints = {server_endpoint(original.host, original.port)}
        if operation == "ssh" and original.host.lower() == updated.host.lower():
            endpoints.add(server_endpoint(updated.host, updated.port))
        for profile in profiles:
            changes = {}
            if profile.identifier == updated.identifier:
                profile = updated
                identifiers.add(profile.identifier)
            elif server_endpoint(profile.host, profile.port) in endpoints:
                target = params.get("old_username") if operation == "rename_user" else params.get("username")
                if profile.username == target:
                    if operation == "password":
                        changes.update(password=params["new_password"], sudo_password=params["new_password"])
                    elif operation == "rename_user":
                        changes["username"] = params["new_username"]
                    elif operation == "delete_user":
                        changes.update(password="", sudo_password="", key_passphrase="", remember=False)
                if operation == "ssh" and profile.port == original.port:
                    changes["port"] = updated.port
                if operation in {"ssh", "prepare_key"} and profile.username == original.username and updated.auth == "key":
                    changes.update(auth="key", key_path=updated.key_path, key_passphrase=updated.key_passphrase)
                if changes:
                    profile = profile.changed(**changes)
                    identifiers.add(profile.identifier)
            result.append(profile)
        return result, identifiers

    def account_details(self, connection, account):
        from .key_info import encrypted_key
        result = self.transport(connection).call({"action": "account_details", "username": account})
        paths = []
        for profile in self.store.profiles():
            if server_endpoint(profile.host, profile.port) == server_endpoint(connection.host, connection.port) and profile.username == account and profile.auth == "key" and profile.key_path:
                paths.append(profile.key_path)
        result["local_private_keys"] = list(dict.fromkeys(paths))
        result["local_key_encryption"] = {path: encrypted_key(path) for path in result["local_private_keys"]}
        return result

    def security_plan(self, connection, options, progress=lambda status: None):
        from .security_plan import apply_plan
        return apply_plan(self, connection, options, progress)


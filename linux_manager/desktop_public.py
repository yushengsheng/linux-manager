"""Public project metadata; node authentication stays in explicit reveal paths."""

PROJECT_FIELDS = frozenset({
    "service", "installed", "uninstalled", "version", "host", "port", "backend_port", "scheme", "path",
    "server_name", "public_key", "short_id", "frontend_ports", "frontend_listeners", "units", "timers",
    "config_file", "certificate", "certificate_expiry", "certificate_lineage", "certificate_renewal",
    "nginx", "health", "internal_host", "versions", "public_schedule", "update_schedule", "update_status",
    "backup_status", "rollback_version", "runtime", "accounts", "models", "checked", "information_error",
    "management_key_valid", "panel_username", "subscription_port", "subscription_local_only", "account_details",
})
NODE_FIELDS = frozenset({"port", "protocol", "enable", "remark"})


def project_credentials(data):
    if not isinstance(data, dict):
        return
    if isinstance(data.get("uuid"), str) and data["uuid"]:
        yield data["uuid"]
    inbounds = data.get("inbounds")
    for inbound in inbounds if isinstance(inbounds, list) else []:
        if not isinstance(inbound, dict) or not isinstance(inbound.get("settings"), dict):
            continue
        clients = inbound["settings"].get("clients")
        for client in clients if isinstance(clients, list) else []:
            if not isinstance(client, dict):
                continue
            for key in ("id", "subId"):
                if isinstance(client.get(key), str) and client[key]:
                    yield client[key]


def public_project_data(data):
    result = {key: value for key, value in data.items() if key in PROJECT_FIELDS}
    if isinstance(data.get("inbounds"), list):
        result["inbounds"] = [{key: value for key, value in inbound.items() if key in NODE_FIELDS}
                              for inbound in data["inbounds"] if isinstance(inbound, dict)]
    return result

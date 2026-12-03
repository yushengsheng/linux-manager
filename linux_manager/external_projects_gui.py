"""Formatting and login-record dialog for the existing management page."""
import tkinter as tk
from tkinter import ttk

from .project_info import server_key
from .external_project_info import KINDS, STATES, information_rows


def credentials_dialog(app, connection, information, saved):
    identifier = information["project"]["id"]
    dialog = tk.Toplevel(app); dialog.title("项目登录信息 · 仅保存在本机"); dialog.transient(app)
    body = ttk.Frame(dialog, padding=18); body.pack(fill="both", expand=True)
    ttk.Label(body, text="此处只更新本机钥匙串记录。实际修改账号密码，请进入项目原有后台。", wraplength=500).pack(anchor="w")
    variables = {}
    for key, label in (("url", "项目管理网址"), ("username", "登录账号"), ("password", "登录密码"), ("notes", "备注")):
        ttk.Label(body, text=label).pack(anchor="w", pady=(10, 3))
        variable = tk.StringVar(dialog, value=information.get("credentials", {}).get(key, "")); variables[key] = variable
        ttk.Entry(body, textvariable=variable, show="•" if key == "password" or app.privacy.get() else "", width=54).pack(fill="x")
    def save():
        if app.busy: return
        if not app.current or server_key(app.current) != server_key(connection):
            app.status.configure(text="服务器已切换，请关闭后重新补充登录信息。")
            return
        values = {key: variable.get() for key, variable in variables.items()}
        def done(values):
            if dialog.winfo_exists(): dialog.destroy()
            saved(values)
        app._run(lambda: app.controller.save_external_project_credentials(connection, identifier, values), done, "保存项目登录信息到本机钥匙串…")
    app._button(body, "保存本机记录", save, track=False).pack(anchor="w", pady=(12, 0))
    return dialog

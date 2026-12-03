"""Credential helper shared by source and frozen entry points; no UI imports."""
import os
from pathlib import Path
import socket


def answer_askpass():
    endpoint = os.environ.get("LM_ASKPASS_SOCKET", "")
    if not endpoint or Path(endpoint).name != "askpass.sock":
        return 1
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(5)
        client.connect(endpoint)
        data = b""
        while chunk := client.recv(4096):
            data += chunk
            if len(data) > 4096:
                return 1
    os.write(1, data)
    return 0

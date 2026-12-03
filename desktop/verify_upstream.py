"""Fail clearly when the integration's upstream contract changes."""
from pathlib import Path
import json


def verify(root=None):
    root = root or Path(__file__).resolve().parents[1]
    lock = json.loads((root / "desktop/upstream.json").read_text())
    package = json.loads((root / ".runtime/termix/package.json").read_text())
    sdk = json.loads((root / ".runtime/termix/packages/plugin-sdk/package.json").read_text())
    if package["version"] != lock["version"] or sdk["version"] != "2.11.0":
        raise RuntimeError("上游或 SDK 版本改变，需要先验证适配契约。")


if __name__ == "__main__":
    verify()

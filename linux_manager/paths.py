"""The shared location contract for source and installed desktop entry points."""
from pathlib import Path
import sys

BASE = Path(__file__).resolve().parents[1]


def data_directory():
    if getattr(sys, "frozen", False) or "--desktop-data" in sys.argv:
        return Path.home() / "Library/Application Support/linux服务器管理"
    return BASE / "data/linux-manager"

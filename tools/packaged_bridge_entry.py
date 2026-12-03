"""Freeze this headless entry, never the legacy Tk desktop entry."""
from linux_manager.packaged_bridge import main

if __name__ == "__main__":
    raise SystemExit(main())

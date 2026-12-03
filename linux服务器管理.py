#!/usr/bin/env python3
import sys


def main():
    if "--askpass" in sys.argv:
        from linux_manager.askpass import answer_askpass
        return answer_askpass()
    helpers = {"--ui-check", "--vault-check", "--key-check", "--check-release", "--development-profile"}
    if getattr(sys, "frozen", False) or helpers.intersection(sys.argv):
        from linux_manager.gui import main as run
    else:
        from linux_manager.desktop import main as run
    return run()

if __name__ == "__main__":
    raise SystemExit(main())

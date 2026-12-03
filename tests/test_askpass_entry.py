import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest import mock

from linux_manager.askpass import answer_askpass

BASE = Path(__file__).resolve().parents[1]


class AskpassEntryTests(unittest.TestCase):
    def test_source_helper_does_not_import_tk_or_start_a_desktop(self):
        script = "\n".join([
            "import runpy,sys",
            "sys.modules['tkinter']=None",
            f"sys.argv=[{str(BASE / 'linux服务器管理.py')!r},'--askpass']",
            "try:",
            f"    runpy.run_path({str(BASE / 'linux服务器管理.py')!r},run_name='__main__')",
            "except SystemExit as error:",
            "    assert error.code == 1",
            "else:",
            "    raise AssertionError('helper did not exit')",
            "assert 'linux_manager.gui' not in sys.modules",
            "assert 'linux_manager.desktop' not in sys.modules",
        ])
        environment = dict(os.environ)
        environment.pop("LM_ASKPASS_SOCKET", None)
        result = subprocess.run([sys.executable, "-c", script], cwd=BASE, env=environment,
                                capture_output=True, timeout=8)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")

    def test_unknown_socket_name_is_refused_without_connecting(self):
        with mock.patch.dict(os.environ, {"LM_ASKPASS_SOCKET": "/fictional/not-the-helper.sock"}), \
             mock.patch("linux_manager.askpass.socket.socket") as connect:
            self.assertEqual(answer_askpass(), 1)
        connect.assert_not_called()


if __name__ == "__main__":
    unittest.main()

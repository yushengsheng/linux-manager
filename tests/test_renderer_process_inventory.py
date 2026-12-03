import json
import plistlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from tools import check_packaged_renderer as packaged
from tools import check_termix_renderer as renderer


class RendererProcessInventoryTests(unittest.TestCase):
    def child_output(self, output):
        """Keep actual decoding in subprocess.run, without inspecting the host ps."""
        run = subprocess.run

        def synthetic_ps(arguments, **options):
            self.assertEqual(arguments[0], "/bin/ps")
            options["encoding"] = "utf-8"
            return run([sys.executable, "-c", "import os;os.write(1," + repr(output)
                        + ");os.write(2,b'fixture-\\xff')"], **options)

        return mock.patch.object(subprocess, "run", side_effect=synthetic_ps)

    def test_bad_argument_bytes_preserve_inventory_and_owned_process_identity(self):
        output = (b"43210 43200 43210 Thu Dec 3 01:02:03 2026 /fixture/node bad-\xff\n"
                  b"43211 43210 43210 Thu Dec 3 01:02:04 2026 /fixture/helper\n"
                  b"not a process row\n")
        with self.child_output(output):
            snapshot = renderer.processes()
        self.assertEqual(set(snapshot), {43210, 43211})
        self.assertEqual(snapshot[43210].started, "Thu Dec 3 01:02:03 2026")
        self.assertEqual(snapshot[43210].command, "/fixture/node bad-\ufffd")
        owned = {}
        renderer.remember_children(snapshot, SimpleNamespace(pid=43210), owned)
        self.assertEqual(owned, {(item.pid, item.started): 43210 for item in snapshot.values()})

    def test_source_identity_query_decodes_bad_executable_bytes_without_missing_the_runner(self):
        source = str(renderer.BASE / "desktop/source-runner.mjs")
        item = renderer.Process(43210, 43200, 43210, "fixture", "/fixture-\ufffd/node '" + source + "'")
        with self.child_output(b"/fixture-\xff/node\n"):
            self.assertTrue(renderer.manager_exists({item.pid: item}))

    def test_packaged_identity_query_decodes_bad_executable_bytes_and_still_checks_bundle_id(self):
        with tempfile.TemporaryDirectory(prefix="lm-process-identity-") as directory:
            bundle = Path(directory) / "fixture-\ufffd.app"
            contents = bundle / "Contents"
            contents.mkdir(parents=True)
            (contents / "Info.plist").write_bytes(plistlib.dumps({"CFBundleIdentifier": "local.linuxservermanager.desktop"}))
            executable = str(contents / "Resources/local-broker/local-broker")
            item = renderer.Process(43210, 43200, 43210, "fixture", executable)
            output = (executable + "\n").encode().replace(b"\xef\xbf\xbd", b"\xff")
            with self.child_output(output):
                self.assertTrue(packaged.packaged_exists({item.pid: item}))

    def test_network_probe_failure_projection_accepts_only_fixed_enums(self):
        failure = {"stage": "iframe-network", "reason": "session-closed", "message": "fictional-private-details"}
        self.assertEqual(renderer.status_of({"firstNetworkProbeError": failure}),
                         {"firstNetworkProbeError": {"stage": "iframe-network", "reason": "session-closed"}})
        for stage, reason in (("private-stage", "session-closed"), ("attach", "private-reason"),
                              ([], "command-failed"), ("attach", {})):
            self.assertNotIn("firstNetworkProbeError", renderer.status_of({"firstNetworkProbeError": {
                "stage": stage, "reason": reason, "message": "fictional-private-details"}}))
        self.assertNotIn("fictional-private-details", json.dumps(renderer.status_of({"firstNetworkProbeError": failure})))


if __name__ == "__main__":
    unittest.main()

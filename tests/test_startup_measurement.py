from types import SimpleNamespace
from pathlib import Path
import os
import tempfile
import unittest
from unittest import mock

from tools import measure_termix_startup as benchmark
from tools.check_termix_renderer import fixture_archive


class StartupMeasurementTests(unittest.TestCase):
    def test_fixture_archive_refuses_links_before_reading_or_seeding(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            fixture, original = root / "fixture", root / "original"
            fixture.mkdir()
            original.mkdir()
            sentinel = original / "profiles.json"
            sentinel.write_text("original unchanged")
            (fixture / "archive").symlink_to(original, target_is_directory=True)
            with self.assertRaises(ValueError):
                fixture_archive(fixture)
            self.assertEqual(sentinel.read_text(), "original unchanged")
            (fixture / "archive").unlink()
            archive = fixture_archive(fixture)
            for relative in ("termix", "project-cache", "profiles.json"):
                link = archive / relative
                link.symlink_to(original if relative != "profiles.json" else sentinel)
                with self.assertRaises(ValueError):
                    fixture_archive(fixture)
                link.unlink()
            linked = archive / "profiles.json"
            os.link(sentinel, linked)
            with self.assertRaises(ValueError):
                fixture_archive(fixture)
            linked.unlink()
            self.assertEqual(sentinel.read_text(), "original unchanged")

    def test_resource_sample_includes_only_fixture_descendants(self):
        snapshot = {
            10: SimpleNamespace(pid=10, parent=1),
            20: SimpleNamespace(pid=20, parent=10),
            30: SimpleNamespace(pid=30, parent=20),
            40: SimpleNamespace(pid=40, parent=1),
        }
        result = SimpleNamespace(stdout="10 100\n20 200\n30 300\n40 9999\n")
        with mock.patch.object(benchmark.subprocess, "run", return_value=result) as command:
            self.assertEqual(benchmark.resource_snapshot(snapshot, 10),
                             {"process_count": 3, "rss_kib": 600})
        self.assertEqual(command.call_args.args[0][-1], "10,20,30")

    def test_missing_worker_sample_is_unavailable_instead_of_zero_memory(self):
        with mock.patch.object(benchmark.subprocess, "run", return_value=SimpleNamespace(stdout="")):
            with self.assertRaisesRegex(ValueError, "snapshot-unavailable"):
                benchmark.resource_snapshot({}, 10)

    def test_saved_metrics_keep_only_numeric_resources_and_known_components(self):
        value = {"phase": "baseline", "ok": True,
                 "resources": {"process_count": 3, "rss_kib": 600},
                 "builds": [{"component": "frontend", "status": "hit", "elapsedMs": 2}]}
        self.assertEqual(benchmark.safe_result(value)["resources"], value["resources"])
        self.assertEqual(len(benchmark.safe_result(value)["builds"]), 1)
        value["resources"]["command"] = "must not appear in reports"
        self.assertNotIn("resources", benchmark.safe_result(value))

    def test_interaction_metrics_exclude_values_and_refuse_unknown_or_unbounded_results(self):
        samples = [{"route": "projects", "round": 0, "paintMs": 1.2, "readyMs": 30,
                    "requests": 1, "longTasks": 0, "longTaskMs": 0, "maxFrameGapMs": 16,
                    "secret": "private fixture value"} for _ in range(15)]
        value = {"ok": True, "samples": samples}
        self.assertNotIn("secret", str(benchmark.safe_interactions(value)))
        for number in (float("nan"), float("inf"), -1, "private value", True):
            samples[0]["readyMs"] = number
            self.assertIsNone(benchmark.safe_interactions(value))
        samples[0]["readyMs"] = 30
        samples[0]["route"] = "private route"
        self.assertIsNone(benchmark.safe_interactions(value))


if __name__ == "__main__":
    unittest.main()

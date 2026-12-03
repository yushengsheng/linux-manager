import contextlib
import io
import itertools
import json
import os
from pathlib import Path
import plistlib
import tempfile
import unittest
from unittest import mock

from linux_manager import APP_NAME, VERSION
from tools import check_packaged_renderer as checker


class PackagedRendererTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="lm-packaged-check-unit-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.app = self.root / "fixture.app"
        binary = self.app / "Contents/MacOS" / APP_NAME
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"synthetic executable, never run")
        binary.chmod(0o755)
        info = {"CFBundleIdentifier": "local.linuxservermanager.desktop", "CFBundleExecutable": APP_NAME,
                "CFBundleShortVersionString": VERSION, "CFBundleVersion": VERSION,
                "CFBundleDisplayName": APP_NAME + " v" + VERSION}
        (self.app / "Contents/Info.plist").write_bytes(plistlib.dumps(info))
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(checker, "BASE", self.root))
        self.stack.enter_context(mock.patch.object(checker.sys, "platform", "darwin"))

    def fixture(self):
        if not Path("/private/tmp").is_dir():
            self.skipTest("macOS temporary fixture directory unavailable")
        directory = tempfile.TemporaryDirectory(prefix="lm-release-smoke-unit-", dir="/private/tmp")
        self.addCleanup(directory.cleanup)
        folder = Path(directory.name).resolve()
        checker.prepare_fixture(folder)
        return folder

    def status(self):
        return {"probeCompleted": True, "rootChildren": 1, "workspaceVisible": True, "workspaceReady": True,
                "requiredPluginsReady": True, "titlePresent": True, "versionPresent": True, "devToolsOpen": False,
                "onboardingVisible": False, "loadingVisible": False, "startupFailures": 0, "afterMs": 15000}

    def test_fixture_is_new_private_and_exactly_marked_without_archives(self):
        folder = self.fixture()
        self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
        self.assertEqual(json.loads((folder / "release-fixture.json").read_text()), checker.MARKER)
        self.assertEqual(list((folder / "archive/termix").iterdir()), [])
        with self.assertRaises(checker.SmokeError):
            checker.prepare_fixture(folder)
        with mock.patch.dict(os.environ, {"LM_BRIDGE_AUTH_TOKEN": "fixture-secret", "NODE_OPTIONS": "fixture-injection",
                                          "PATH": "/fixture-development-node/bin:/fixture-development-python/bin"}):
            environment = checker.fixture_environment(folder)
        self.assertEqual(environment["LM_RELEASE_SMOKE"], "1")
        self.assertEqual(environment["LM_RELEASE_FIXTURE"], str(folder))
        self.assertEqual(environment["LM_RENDERER_SMOKE"], "true")
        self.assertNotIn("LM_BRIDGE_AUTH_TOKEN", environment)
        self.assertNotIn("NODE_OPTIONS", environment)
        self.assertEqual(environment["PATH"], "/usr/bin:/bin:/usr/sbin:/sbin")
        self.assertEqual(environment["LM_RELEASE_SMOKE_TIMEOUT"], "30")
        self.assertEqual(checker.fixture_environment(folder, 300)["LM_RELEASE_SMOKE_TIMEOUT"], "300")

    def test_timeout_is_an_explicit_bounded_integer_and_invalid_values_never_launch(self):
        for value in (29, 301, 0, -1, 30.0, True, "300"):
            with self.subTest(value=value), mock.patch.object(checker.subprocess, "Popen") as spawn:
                with self.assertRaises(checker.SmokeError):
                    checker.check(self.app, "arm64", value)
                spawn.assert_not_called()
        for value in ("29", "301", "300.0", "invalid"):
            output = io.StringIO()
            with contextlib.redirect_stdout(output), mock.patch.object(checker.subprocess, "Popen") as spawn:
                self.assertEqual(checker.main(["--app", str(self.app), "--arch", "arm64", "--timeout", value]), 1)
            self.assertIn(json.loads(output.getvalue())["code"], {"INVALID_TIMEOUT", "INVALID_ARGUMENTS"})
            spawn.assert_not_called()
        output = io.StringIO()
        with contextlib.redirect_stdout(output), mock.patch.object(checker, "check", return_value={"ok": True}) as check:
            self.assertEqual(checker.main(["--app", str(self.app), "--arch", "arm64", "--timeout", "300"]), 0)
        check.assert_called_once_with(self.app, "arm64", 300)

    def test_intel_architecture_is_rejected_before_reading_app_or_starting_any_process(self):
        for architecture in ("x64", "x86_64"):
            with mock.patch.object(checker, "application_binary") as binary, \
                    mock.patch.object(checker.subprocess, "Popen") as spawn:
                with self.assertRaisesRegex(checker.SmokeError, "INVALID_ARCHITECTURE"):
                    checker.check(self.app, architecture)
                with self.assertRaisesRegex(checker.SmokeError, "INVALID_ARCHITECTURE"):
                    checker.output_paths(architecture)
            binary.assert_not_called()
            spawn.assert_not_called()
            output = io.StringIO()
            with contextlib.redirect_stdout(output), mock.patch.object(checker, "check") as check:
                self.assertEqual(checker.main(["--app", str(self.app), "--arch", architecture]), 1)
            self.assertEqual(json.loads(output.getvalue()), {"ok": False, "code": "INVALID_ARGUMENTS"})
            check.assert_not_called()

    def test_nonempty_profiles_or_wrong_marker_prevent_capture(self):
        folder = self.fixture()
        (folder / "archive/profiles.json").write_text('[{"fixture":"nonempty"}]')
        with self.assertRaises(checker.SmokeError):
            checker.fixture_environment(folder, 300)
        (folder / "archive/profiles.json").write_text("[]")
        (folder / "release-fixture.json").write_text(json.dumps({**checker.MARKER, "extra": True}))
        with self.assertRaises(checker.SmokeError):
            checker.validate_fixture(folder)

    def test_surviving_packaged_helper_or_broker_blocks_a_new_launch(self):
        from types import SimpleNamespace
        binary = self.app / "Contents/Resources/local-broker/local-broker"
        item = SimpleNamespace(pid=987654, command=str(binary))
        with mock.patch.object(checker.subprocess, "run", return_value=SimpleNamespace(stdout=str(binary))):
            self.assertTrue(checker.packaged_exists({item.pid: item}))

    def test_explicit_app_and_matching_version_are_required(self):
        self.assertTrue(checker.application_binary(self.app).is_file())
        path = self.app / "Contents/Info.plist"
        info = plistlib.loads(path.read_bytes())
        info["CFBundleShortVersionString"] = "26.11.3"
        path.write_bytes(plistlib.dumps(info))
        with self.assertRaises(checker.SmokeError):
            checker.application_binary(self.app)

    def test_existing_instances_never_launch_or_cleanup_a_process(self):
        with mock.patch.object(checker, "processes", return_value={}), mock.patch.object(checker, "manager_exists", return_value=True), \
                mock.patch.object(checker.subprocess, "Popen") as spawn, mock.patch.object(checker, "stop_owned") as stop:
            result = checker.check(self.app, "arm64")
        self.assertEqual(result["code"], "EXISTING_INSTANCE")
        spawn.assert_not_called()
        stop.assert_not_called()

    def test_success_uses_arch_and_only_its_own_fixture_and_records_safe_status(self):
        worker = mock.Mock(pid=987654)
        worker.poll.return_value = None
        def spawn(arguments, **options):
            self.assertEqual(arguments[:2], ["/usr/bin/arch", "-arm64"])
            self.assertTrue(options["start_new_session"])
            folder = Path(options["cwd"])
            checker.validate_fixture(folder)
            self.assertEqual(options["env"]["LM_RELEASE_FIXTURE"], str(folder))
            (folder / "probe.json").write_text(json.dumps({**self.status(), "password": "fixture-secret", "versionPresent": True}))
            (folder / "window.png").write_bytes(b"\x89PNG\r\n\x1a\nfixture image")
            return worker
        with mock.patch.object(checker, "processes", return_value={}), mock.patch.object(checker, "manager_exists", return_value=False), \
                mock.patch.object(checker, "remember_children") as remember, mock.patch.object(checker, "stop_owned", return_value=True) as stop, \
                mock.patch.object(checker.subprocess, "Popen", side_effect=spawn), \
                mock.patch.object(checker.time, "monotonic", side_effect=itertools.count(0, 2)):
            result = checker.check(self.app, "arm64")
        self.assertTrue(result["ok"])
        self.assertTrue(result["screenshotSaved"])
        self.assertTrue(remember.called)
        self.assertIs(stop.call_args.args[0], worker)
        self.assertNotIn("fixture-secret", json.dumps(result))
        self.assertTrue((self.root / "dist/release/packaged-renderer-arm64.png").is_file())

    def test_explicit_cold_start_timeout_waits_for_readiness_after_default_window(self):
        clock = [0]
        worker = mock.Mock(pid=987654)
        worker.poll.return_value = None
        def now():
            clock[0] += 10
            return clock[0]
        def read(folder):
            if clock[0] < 120:
                return {}
            (folder / "window.png").write_bytes(b"\x89PNG\r\n\x1a\nfixture image")
            return self.status()
        with mock.patch.object(checker, "processes", return_value={}), mock.patch.object(checker, "manager_exists", return_value=False), \
                mock.patch.object(checker, "remember_children"), mock.patch.object(checker, "stop_owned", return_value=True), \
                mock.patch.object(checker.subprocess, "Popen", return_value=worker) as spawn, \
                mock.patch.object(checker.time, "monotonic", side_effect=now), mock.patch.object(checker.time, "sleep"), \
                mock.patch.object(checker, "read_status", side_effect=read):
            result = checker.check(self.app, "arm64", 300)
        self.assertTrue(result["ok"])
        self.assertGreater(clock[0], 30)
        self.assertEqual(result["timeoutSeconds"], 300)
        self.assertEqual(spawn.call_args.kwargs["env"]["LM_RELEASE_SMOKE_TIMEOUT"], "300")

    def test_version_loading_and_onboarding_fail_closed(self):
        status = self.status()
        self.assertTrue(checker.release_ready(status))
        for key, value in [("versionPresent", False), ("requiredPluginsReady", False), ("loadingVisible", True), ("onboardingVisible", True)]:
            self.assertFalse(checker.release_ready({**status, key: value}))
        folder = self.fixture()
        (folder / "probe.json").write_text(json.dumps({"versionPresent": "private invalid", "private": "fixture-secret"}))
        self.assertEqual(checker.read_status(folder), {})

    def test_only_fixture_png_can_be_copied_to_release_directory(self):
        folder = self.fixture()
        _, destination = checker.output_paths("arm64")
        (folder / "window.png").write_bytes(b"not a png")
        self.assertFalse(checker.preserve_screenshot(folder, destination))
        (folder / "window.png").write_bytes(b"\x89PNG\r\n\x1a\nfixture")
        with self.assertRaises(checker.SmokeError):
            checker.preserve_screenshot(folder, self.root / "outside.png")
        self.assertTrue(checker.preserve_screenshot(folder, destination))
        self.assertEqual(destination.stat().st_mode & 0o777, 0o600)

    def test_cli_requires_both_explicit_arguments_and_hides_unexpected_errors(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(checker.main([]), 1)
        self.assertEqual(json.loads(output.getvalue())["code"], "INVALID_ARGUMENTS")
        output = io.StringIO()
        with contextlib.redirect_stdout(output), mock.patch.object(checker, "check", side_effect=OSError("fixture private path and token")):
            self.assertEqual(checker.main(["--app", str(self.app), "--arch", "arm64"]), 1)
        self.assertEqual(json.loads(output.getvalue()), {"ok": False, "code": "PACKAGED_LOCAL_CHECK_FAILED"})


if __name__ == "__main__":
    unittest.main()

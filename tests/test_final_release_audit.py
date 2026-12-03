import hashlib
import contextlib
import io
import json
import os
from pathlib import Path
import plistlib
import tempfile
import types
import unittest
import zipfile
from unittest import mock

from tools import package_desktop
from tools import build_desktop
from tools import final_release_audit as legacy_audit
from linux_manager import APP_NAME, VERSION
from tools.final_release_audit import DEFAULT_ARCHIVE, DEFAULT_RELEASE_DIR, audit_archive
from tools.package_desktop import package_release


class ReleaseArchiveTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        root = Path(directory.name)
        self.release = root / 'release'; self.release.mkdir()
        (self.release / '说明.md').write_text('release')
        self.archive = root / 'release.zip'
        self.checksum = root / 'release.sha256'

    def package(self, extra=None):
        with zipfile.ZipFile(self.archive, 'w') as archive:
            for file in self.release.iterdir():
                archive.write(file, self.release.name + '/' + file.name)
            if extra:
                archive.writestr(*extra)
        self.checksum.write_text(hashlib.sha256(self.archive.read_bytes()).hexdigest() + '  ' + self.archive.name + '\n')

    def test_clean_archive_matches_the_delivery(self):
        self.package()
        audit_archive(self.release, self.archive, self.checksum)

    def test_changed_delivery_is_not_approved_with_a_valid_archive_checksum(self):
        self.package()
        (self.release / '说明.md').write_text('changed')
        with self.assertRaisesRegex(ValueError, '内容不一致'):
            audit_archive(self.release, self.archive, self.checksum)

    def test_private_data_and_traversal_are_rejected_even_with_matching_checksum(self):
        for name in ['release/profiles.json', 'release/../unexpected']:
            with self.subTest(name=name):
                self.package((name, '{}'))
                with self.assertRaises(ValueError):
                    audit_archive(self.release, self.archive, self.checksum)

    def test_missing_delivery_file_and_incorrect_checksum_are_rejected(self):
        self.package()
        (self.release / 'added.md').write_text('new')
        with self.assertRaisesRegex(ValueError, '缺少交付文件'):
            audit_archive(self.release, self.archive, self.checksum)
        self.checksum.write_text('0' * 64 + '  ' + self.archive.name)
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            audit_archive(self.release, self.archive, self.checksum)

    def test_packaging_uses_utf8_and_preserves_executable_permissions_and_links(self):
        script = self.release / '启动程序'; script.write_text('script'); script.chmod(0o755)
        (self.release / '链接').symlink_to('启动程序')
        package_release(self.release, self.archive)
        audit_archive(self.release, self.archive, self.checksum)
        with zipfile.ZipFile(self.archive) as package:
            for name in ['说明.md', '启动程序', '链接']:
                self.assertTrue(package.getinfo('release/' + name).flag_bits & 0x800)
            self.assertEqual(package.getinfo('release/启动程序').external_attr >> 16 & 0o777, 0o755)
            self.assertEqual(package.read('release/链接'), os.readlink(self.release / '链接').encode())

    def test_failed_package_audit_preserves_the_existing_archive(self):
        self.archive.write_bytes(b'existing-package')
        (self.release / 'profiles.json').write_text('{}')
        with self.assertRaises(ValueError):
            package_release(self.release, self.archive)
        self.assertEqual(self.archive.read_bytes(), b'existing-package')

    def test_missing_delivery_does_not_create_an_output_directory_or_archive(self):
        output = self.release.parent / 'not-created' / 'release.zip'
        with self.assertRaisesRegex(ValueError, '未找到正式交付目录'):
            package_release(self.release / 'missing', output)
        self.assertFalse(output.parent.exists())

    def test_default_packaging_keeps_artifacts_in_the_ignored_release_directory(self):
        with mock.patch.object(package_desktop.sys, 'argv', ['package_desktop.py']), mock.patch.object(package_desktop, 'package_release', return_value='fixture-digest') as package, mock.patch('builtins.print'):
            package_desktop.main()
        package.assert_called_once_with(DEFAULT_RELEASE_DIR, DEFAULT_ARCHIVE)
        self.assertEqual(DEFAULT_ARCHIVE.parent, package_desktop.BASE / 'dist/release')
        self.assertEqual(DEFAULT_RELEASE_DIR.parent, DEFAULT_ARCHIVE.parent)
        self.assertIn('arm64', DEFAULT_ARCHIVE.name)
        self.assertIn('legacy-tk', DEFAULT_ARCHIVE.name)
        self.assertIn('M系列', DEFAULT_RELEASE_DIR.name)
        self.assertNotIn('universal', DEFAULT_ARCHIVE.name)
        self.assertNotIn('通用', DEFAULT_RELEASE_DIR.name)

    def test_explicit_delivery_and_archive_paths_remain_supported(self):
        with mock.patch.object(package_desktop.sys, 'argv', ['package_desktop.py', '--release-dir', str(self.release), '--archive', str(self.archive)]), mock.patch.object(package_desktop, 'package_release', return_value='fixture-digest') as package, mock.patch('builtins.print'):
            package_desktop.main()
        package.assert_called_once_with(self.release, self.archive)

    def test_environment_overrides_and_ssh_key_variants_are_rejected(self):
        for relative in ['.env.production', 'settings/.env.local', 'id_rsa.backup',
                         'settings/id_ed25519_old']:
            with self.subTest(relative=relative):
                file = self.release / relative
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('fictional private data')
                try:
                    with self.assertRaises(ValueError):
                        package_release(self.release, self.archive)
                finally:
                    file.unlink()
                    if file.parent != self.release:
                        file.parent.rmdir()

    def test_project_snapshots_and_runtime_metadata_are_rejected_in_delivery(self):
        for relative in ['project-cache/fixture.json', 'external-projects.json', 'window-state.json',
                         'ui-check.json', 'ui-error.json', 'transport-error.json', 'application.lock', 'vault.lock']:
            with self.subTest(relative=relative):
                file = self.release / relative
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text('fixture metadata')
                try:
                    with self.assertRaises(ValueError):
                        package_release(self.release, self.archive)
                finally:
                    file.unlink()
                    if file.parent != self.release: file.parent.rmdir()


class LegacyArmBuildTests(unittest.TestCase):
    def test_legacy_build_remains_explicit_and_does_not_probe_or_write_by_default(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder) / "not-created"
            with mock.patch.object(build_desktop.sys, "argv", ["build_desktop.py"]), \
                    mock.patch.object(build_desktop.platform, "system", return_value="Darwin"), \
                    mock.patch.object(build_desktop, "WORK", work), \
                    mock.patch.object(build_desktop.subprocess, "run") as run:
                with self.assertRaisesRegex(SystemExit, "--legacy-tk"):
                    build_desktop.main()
                run.assert_not_called()
            self.assertFalse(work.exists())

    def test_legacy_build_rejects_intel_targets_and_python_before_writing(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder) / "not-created"
            for architecture in ("x86_64", "universal2", "x64"):
                with self.subTest(architecture=architecture), \
                        mock.patch.object(build_desktop.sys, "argv", ["build_desktop.py", "--legacy-tk", "--target-arch", architecture]), \
                        mock.patch.object(build_desktop, "WORK", work), \
                        mock.patch.object(build_desktop.subprocess, "run") as run, \
                        contextlib.redirect_stderr(io.StringIO()):
                    with self.assertRaises(SystemExit) as error:
                        build_desktop.main()
                    self.assertEqual(error.exception.code, 2)
                    run.assert_not_called()
            with mock.patch.object(build_desktop.sys, "argv", ["build_desktop.py", "--legacy-tk"]), \
                    mock.patch.object(build_desktop.platform, "system", return_value="Darwin"), \
                    mock.patch.object(build_desktop, "WORK", work), \
                    mock.patch.object(build_desktop.subprocess, "run", return_value=types.SimpleNamespace(returncode=0, stdout="x86_64\n")) as run:
                with self.assertRaisesRegex(SystemExit, "arm64 Python"):
                    build_desktop.main()
                run.assert_called_once()
            self.assertFalse(work.exists())

    def test_synthetic_explicit_legacy_build_uses_arm64_by_default_for_freeze_and_self_check(self):
        with tempfile.TemporaryDirectory() as folder:
            work = Path(folder) / "work"
            with mock.patch.object(build_desktop.sys, "argv", ["build_desktop.py", "--legacy-tk"]), \
                    mock.patch.object(build_desktop.platform, "system", return_value="Darwin"), \
                    mock.patch.object(build_desktop, "WORK", work), \
                    mock.patch.object(build_desktop, "prepare_source"), \
                    mock.patch.object(build_desktop, "configure_bundle"), \
                    mock.patch.object(build_desktop.subprocess, "run", return_value=types.SimpleNamespace(returncode=0, stdout="arm64 x86_64\n")), \
                    mock.patch.object(build_desktop, "run") as run, \
                    contextlib.redirect_stdout(io.StringIO()):
                build_desktop.main()
            commands = [call.args[0] for call in run.call_args_list]
            frozen = next(command for command in commands if "PyInstaller" in command)
            self.assertEqual(frozen[frozen.index("--target-arch") + 1], "arm64")
            self.assertEqual(commands[-1][:2], ["/usr/bin/arch", "-arm64"])
            self.assertEqual(commands[-1][-1], "--self-check")


class LegacyArmNativeAuditTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.release = self.root / "fixture-delivery"
        for name in ("linux服务器管理.app", "启动linux服务器管理.app"):
            bundle = self.release / name
            binary = bundle / "Contents/MacOS/fixture"
            binary.parent.mkdir(parents=True)
            binary.write_bytes(b"\xfe\xed\xfa\xcffixture native bytes")
            binary.chmod(0o755)
            (bundle / "Contents/Info.plist").write_bytes(plistlib.dumps({
                "CFBundleExecutable": "fixture", "CFBundleShortVersionString": VERSION,
                "CFBundleVersion": VERSION, "LSMinimumSystemVersion": "11.0",
            }))
        resources = self.release / "linux服务器管理.app/Contents/Resources"
        resources.mkdir()
        (resources / "build-manifest.json").write_text(json.dumps({"version": VERSION, "sources": {}}))

    def test_arm_only_legacy_fixture_is_accepted_and_self_checked_only_as_arm(self):
        def command(arguments):
            if arguments[0] == "/usr/bin/lipo": return "arm64\n"
            if arguments[0] == "/usr/bin/otool": return "fixture:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0)\n"
            if arguments[0] == "/usr/bin/arch": return APP_NAME + "：环境检查通过。"
            self.assertEqual(arguments[0], "/usr/bin/codesign")
            return ""

        with mock.patch.object(legacy_audit.sys, "platform", "darwin"), \
                mock.patch.object(legacy_audit, "source_hashes", return_value={}), \
                mock.patch.object(legacy_audit, "run", side_effect=command) as run, \
                mock.patch.object(legacy_audit, "audit_archive") as archive:
            result = legacy_audit.audit(self.release, self.root / "fixture.zip", self.root / "fixture.sha256")
        self.assertTrue(result["release_audit_passed"])
        self.assertEqual(result["arm64_macho_files"], 2)
        self.assertEqual(result["self_check_architectures"], ["arm64"])
        self.assertNotIn("universal_macho_files", result)
        self_checks = [call.args[0] for call in run.call_args_list if call.args[0][0] == "/usr/bin/arch"]
        self.assertEqual(len(self_checks), 1)
        self.assertEqual(self_checks[0][:2], ["/usr/bin/arch", "-arm64"])
        archive.assert_called_once()

    def test_intel_only_legacy_fixture_is_rejected_before_self_check_or_archive(self):
        def command(arguments):
            if arguments[0] == "/usr/bin/lipo": return "x86_64\n"
            self.assertEqual(arguments[0], "/usr/bin/codesign")
            return ""

        with mock.patch.object(legacy_audit.sys, "platform", "darwin"), \
                mock.patch.object(legacy_audit, "source_hashes", return_value={}), \
                mock.patch.object(legacy_audit, "run", side_effect=command) as run, \
                mock.patch.object(legacy_audit, "audit_archive") as archive:
            with self.assertRaisesRegex(ValueError, "arm64"):
                legacy_audit.audit(self.release, self.root / "fixture.zip", self.root / "fixture.sha256")
        self.assertFalse(any(call.args[0][0] == "/usr/bin/arch" for call in run.call_args_list))
        archive.assert_not_called()

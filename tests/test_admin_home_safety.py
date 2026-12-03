"""Isolated admin-home transactions: no real accounts, /etc, /home, or services."""
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock


BASE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("remote_admin_home_test", BASE / "linux_manager/remote_agent.py")
REMOTE = importlib.util.module_from_spec(spec)
spec.loader.exec_module(REMOTE)
REAL_RMTREE = shutil.rmtree


class AdminHomeSafetyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=os.environ.get("TMPDIR"))
        self.addCleanup(temporary.cleanup)
        self.base = Path(temporary.name).resolve()
        self.root = self.base / "manager"
        self.identifier = "a" * 24
        self.task = self.root / "tasks" / self.identifier
        self.task.mkdir(parents=True)
        self.home = self.base / "home" / "fixture_admin"
        self.home.parent.mkdir()
        self.etc = self.base / "etc"
        (self.etc / "sudoers.d").mkdir(parents=True)
        (self.etc / "ssh/sshd_config.d").mkdir(parents=True)
        (self.etc / "ssh/sshd_config").write_text("AllowUsers existing\n")
        (self.etc / "default").mkdir()
        (self.etc / "default/useradd").write_text('HOME=/home\nSKEL="/etc/skel"\nSHELL=/bin/sh\n')
        (self.etc / "login.defs").write_text("UMASK 027\n")
        self.skeleton = self.etc / "skel"
        self.skeleton.mkdir()
        (self.skeleton / ".profile").write_text("skeleton profile\n")
        (self.skeleton / "nested").mkdir()
        (self.skeleton / "nested/defaults").write_text("skeleton defaults\n")
        self.unrelated = self.base / "unrelated"
        self.unrelated.mkdir()
        (self.unrelated / "keep").write_text("existing data\n")
        (self.skeleton / "linked").symlink_to(self.unrelated, target_is_directory=True)
        self.original_accounts = {
            "passwd": "existing:x:1000:1000::/nonexistent:/bin/bash\n",
            "shadow": "existing:locked:1::::::\n",
            "group": "sudo:x:27:existing\nexisting:x:1000:\n",
            "gshadow": "sudo:!::existing\nexisting:!::\n",
            "subuid": "existing:100000:65536\n",
            "subgid": "existing:100000:65536\n",
        }
        for name, content in self.original_accounts.items():
            (self.etc / name).write_text(content)
        self.params = {"operation": "create_admin", "username": "fixture_admin", "new_password": "temporary-test-password", "public_key": "ssh-ed25519 Zml4dHVyZQ== fixture"}
        self.user = SimpleNamespace(pw_name="fixture_admin", pw_dir=str(self.home), pw_uid=12001, pw_gid=12002)
        self.fail_at = None
        self.useradd_hook = None
        self.write_task()
        patches = contextlib.ExitStack()
        self.addCleanup(patches.close)
        patches.enter_context(mock.patch.object(REMOTE, "ROOT", self.root))
        patches.enter_context(mock.patch.object(REMOTE, "TASK", self.task))
        patches.enter_context(mock.patch.object(REMOTE, "SECRETS", set()))
        patches.enter_context(mock.patch.object(REMOTE, "Path", side_effect=self.local_path))
        patches.enter_context(mock.patch.object(REMOTE.pwd, "getpwall", return_value=[]))
        patches.enter_context(mock.patch.object(REMOTE.pwd, "getpwnam", return_value=self.user))
        self.chown = patches.enter_context(mock.patch.object(REMOTE.os, "chown"))
        self.command = patches.enter_context(mock.patch.object(REMOTE, "command", side_effect=self.mock_command))
        self.arm = patches.enter_context(mock.patch.object(REMOTE, "arm_recovery"))
        self.backup = patches.enter_context(mock.patch.object(REMOTE, "backup_files", wraps=REMOTE.backup_files))
        patches.enter_context(mock.patch.object(REMOTE.shutil, "which", return_value=None))
        patches.enter_context(mock.patch.object(REMOTE.shutil, "rmtree", side_effect=self.local_rmtree))
        patches.enter_context(mock.patch.object(REMOTE.subprocess, "run", side_effect=AssertionError("real system command forbidden")))

    def local_path(self, *parts):
        path = Path(*parts)
        if path.is_absolute() and len(path.parts) > 1 and path.parts[1] in {"home", "etc"}:
            return self.base / path.relative_to("/")
        return path

    def local_rmtree(self, path, *args, dir_fd=None, **kwargs):
        path = Path(path)
        if dir_fd is not None:
            self.assertFalse(path.is_absolute())
            self.assertNotIn("..", path.parts)
            record = json.loads((self.task / "backup/created-home.json").read_text())
            info = os.fstat(dir_fd)
            self.assertEqual((info.st_dev, info.st_ino), (record["device"], record["inode"]))
        else:
            self.assertTrue(path.resolve().is_relative_to(self.base), "recursive deletion outside fixture forbidden")
        return REAL_RMTREE(path, *args, dir_fd=dir_fd, **kwargs)

    def write_task(self, state="queued"):
        (self.task / "request.json").write_text(json.dumps(self.params))
        (self.task / "status.json").write_text(json.dumps({"state": state, "operation": "create_admin", "events": []}))

    def mock_command(self, args, **kwargs):
        if args[0] == "useradd":
            self.assertIn("--no-create-home", args)
            self.assertIn("--home-dir", args)
            self.assertTrue((self.task / "backup/created-home.json").is_file())
            if self.useradd_hook:
                self.useradd_hook()
            if self.fail_at == "useradd_before":
                raise REMOTE.OperationError("mock useradd failed before account creation")
            with (self.etc / "passwd").open("a") as stream:
                stream.write(f"fixture_admin:x:12001:12002::{self.home}:/bin/bash\n")
            with (self.etc / "shadow").open("a") as stream:
                stream.write("fixture_admin:locked:1::::::\n")
            (self.etc / "group").write_text("sudo:x:27:existing,fixture_admin,later\nexisting:x:1000:\nfixture_admin:x:12002:\nlater:x:12003:\n")
            if self.fail_at == "useradd_after":
                raise REMOTE.OperationError("mock useradd failed after account creation")
        if args[0] == self.fail_at:
            raise REMOTE.OperationError("mock command failure")
        return subprocess.CompletedProcess(args, 1 if args[:2] == ["systemctl", "is-active"] else 0, "", "")

    def status(self):
        return json.loads((self.task / "status.json").read_text())

    def assert_rejected_before_changes(self):
        with self.assertRaises(REMOTE.OperationError):
            REMOTE.create_admin(self.params)
        self.backup.assert_not_called()
        self.arm.assert_not_called()
        self.command.assert_not_called()
        self.assertFalse((self.task / "backup").exists())

    def assert_account_restored(self):
        self.assertEqual((self.etc / "passwd").read_text(), self.original_accounts["passwd"])
        self.assertNotIn("fixture_admin", (self.etc / "group").read_text())
        self.assertEqual((self.unrelated / "keep").read_text(), "existing data\n")

    def assert_failed_new_home_removed(self, fail_at):
        self.fail_at = fail_at
        REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "failed")
        self.assertFalse(self.home.exists())
        self.assertFalse(self.home.is_symlink())
        self.assert_account_restored()
        self.assertFalse((self.task / "request.json").exists())
        self.assertNotIn(self.params["new_password"], (self.task / "status.json").read_text())

    def legacy_backup(self):
        REMOTE.backup_files([], {"created_home": str(self.home), "account_users": ["fixture_admin"]})

    def test_existing_empty_home_is_rejected_before_backup_or_useradd(self):
        self.home.mkdir()
        self.assert_rejected_before_changes()
        self.assertTrue(self.home.is_dir())

    def test_existing_home_and_residual_ssh_are_untouched(self):
        (self.home / ".ssh").mkdir(parents=True)
        key = self.home / ".ssh/authorized_keys"
        key.write_text("original keys\n")
        self.assert_rejected_before_changes()
        self.assertEqual(key.read_text(), "original keys\n")

    def test_existing_home_symlink_is_rejected_and_target_untouched(self):
        self.home.symlink_to(self.unrelated, target_is_directory=True)
        self.assert_rejected_before_changes()
        self.assertTrue(self.home.is_symlink())
        self.assertEqual((self.unrelated / "keep").read_text(), "existing data\n")

    def test_broken_home_symlink_is_rejected(self):
        self.home.symlink_to(self.base / "missing", target_is_directory=True)
        self.assert_rejected_before_changes()
        self.assertTrue(self.home.is_symlink())

    def test_existing_home_file_is_rejected(self):
        self.home.write_text("existing file\n")
        self.assert_rejected_before_changes()
        self.assertEqual(self.home.read_text(), "existing file\n")

    def test_symlinked_home_base_is_rejected_before_changes(self):
        self.home.parent.rmdir()
        self.home.parent.symlink_to(self.unrelated, target_is_directory=True)
        self.assert_rejected_before_changes()
        self.assertTrue(self.home.parent.is_symlink())

    def test_concurrent_home_creation_is_not_claimed_or_deleted(self):
        def concurrent_creator():
            (self.home / ".ssh").mkdir(parents=True)
            (self.home / ".ssh/authorized_keys").write_text("concurrent keys\n")
        self.arm.side_effect = concurrent_creator
        REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "failed")
        self.assertIn("家目录已保留", self.status()["message"])
        self.assertEqual((self.home / ".ssh/authorized_keys").read_text(), "concurrent keys\n")
        self.assertFalse((self.task / "backup/created-home.json").exists())
        self.assertFalse(any(call.args[0][0] == "useradd" for call in self.command.call_args_list))

    def test_concurrent_broken_symlink_is_not_claimed_or_deleted(self):
        self.arm.side_effect = lambda: self.home.symlink_to(self.base / "missing")
        REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "failed")
        self.assertTrue(self.home.is_symlink())
        self.assertIn("家目录已保留", self.status()["message"])

    def test_failure_before_home_reservation_creates_nothing(self):
        self.arm.side_effect = REMOTE.OperationError("mock recovery timer failure")
        REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "failed")
        self.assertFalse(self.home.exists())
        self.assertFalse((self.task / "backup/created-home.json").exists())

    def test_unpersisted_ownership_record_preserves_home(self):
        original = REMOTE.write_json
        def fail_proof(path, value):
            if Path(path).name == "created-home.json":
                raise OSError("mock proof persistence failure")
            return original(path, value)
        with mock.patch.object(REMOTE, "write_json", side_effect=fail_proof):
            REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "failed")
        self.assertTrue(self.home.is_dir())
        self.assertIn("家目录已保留", self.status()["message"])
        self.assertFalse(any(call.args[0][0] == "useradd" for call in self.command.call_args_list))

    def test_useradd_failure_before_account_creation_removes_only_owned_home(self):
        self.assert_failed_new_home_removed("useradd_before")

    def test_useradd_partial_failure_restores_account_and_owned_home(self):
        self.assert_failed_new_home_removed("useradd_after")
        self.assertIn("sudo:x:27:existing,later", (self.etc / "group").read_text())
        self.assertIn("later:x:12003:", (self.etc / "group").read_text())

    def test_useradd_failure_preserves_independently_replaced_home(self):
        def replace_home():
            self.home.rename(self.base / "moved_before_useradd_failure")
            (self.home / ".ssh").mkdir(parents=True)
            (self.home / ".ssh/authorized_keys").write_text("independent keys\n")
        self.useradd_hook = replace_home
        self.fail_at = "useradd_after"
        REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "failed")
        self.assertIn("家目录已保留", self.status()["message"])
        self.assertEqual((self.home / ".ssh/authorized_keys").read_text(), "independent keys\n")
        self.assert_account_restored()

    def test_failure_after_useradd_restores_account_and_owned_home(self):
        self.assert_failed_new_home_removed("chpasswd")

    def test_failure_after_ssh_keys_restores_home_without_following_skeleton_link(self):
        self.assert_failed_new_home_removed("visudo")

    def test_skeleton_ssh_symlink_failure_does_not_delete_its_target(self):
        (self.skeleton / ".ssh").symlink_to(self.unrelated, target_is_directory=True)
        self.assert_failed_new_home_removed(None)
        self.assertEqual((self.unrelated / "keep").read_text(), "existing data\n")

    def test_failure_during_skeleton_copy_rolls_back_owned_home(self):
        with mock.patch.object(REMOTE.shutil, "copytree", wraps=REMOTE.shutil.copytree) as copytree:
            original = copytree._mock_wraps
            def fail_skeleton(source, destination, *args, **kwargs):
                if source == self.skeleton:
                    raise OSError("mock skeleton failure")
                return original(source, destination, *args, **kwargs)
            copytree.side_effect = fail_skeleton
            self.assert_failed_new_home_removed(None)

    def test_new_admin_success_keeps_skeleton_ownership_mode_shell_and_keys(self):
        result = REMOTE.create_admin(self.params)
        self.assertTrue(result["requires_verification"])
        self.assertEqual(result["verification"], {"username": "fixture_admin", "created": True})
        self.assertEqual((self.home / ".profile").read_text(), "skeleton profile\n")
        self.assertEqual((self.home / "nested/defaults").read_text(), "skeleton defaults\n")
        self.assertTrue((self.home / "linked").is_symlink())
        self.assertEqual((self.home / ".ssh/authorized_keys").read_text(), self.params["public_key"] + "\n")
        self.assertEqual(self.home.stat().st_mode & 0o777, 0o750)
        self.assertEqual((self.home / ".ssh").stat().st_mode & 0o777, 0o700)
        self.chown.assert_any_call(self.home, 12001, 12002)
        self.chown.assert_any_call(self.home / ".profile", 12001, 12002, follow_symlinks=False)
        self.chown.assert_any_call(self.home / "linked", 12001, 12002, follow_symlinks=False)
        self.chown.assert_any_call(self.home / ".ssh/authorized_keys", 12001, 12002)
        useradd = next(call.args[0] for call in self.command.call_args_list if call.args[0][0] == "useradd")
        self.assertEqual(useradd[useradd.index("--shell") + 1], "/bin/bash")
        self.assertEqual(useradd[useradd.index("--home-dir") + 1], str(self.home))
        self.assertEqual(REMOTE.restore_files(self.identifier), "")
        self.assertFalse(self.home.exists())
        self.assert_account_restored()

    def test_unverified_success_can_still_be_recovered(self):
        REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "awaiting_verification")
        REMOTE.recover(self.identifier)
        self.assertEqual(self.status()["state"], "rolled_back")
        self.assertFalse(self.home.exists())
        self.assert_account_restored()

    def test_confirmed_new_admin_is_not_removed_by_recovery(self):
        REMOTE.run_task(self.identifier)
        REMOTE.confirm_task(self.identifier)
        REMOTE.recover(self.identifier)
        self.assertEqual(self.status()["state"], "succeeded")
        self.assertTrue(self.home.is_dir())
        self.assertEqual((self.home / ".profile").read_text(), "skeleton profile\n")

    def test_legacy_failure_preserves_existing_home_and_explains_safely(self):
        (self.home / ".ssh").mkdir(parents=True)
        (self.home / ".ssh/authorized_keys").write_text("original keys\n")
        self.legacy_backup()
        with mock.patch.object(REMOTE, "create_admin", side_effect=REMOTE.OperationError("mock old task failure")):
            REMOTE.run_task(self.identifier)
        self.assertEqual(self.status()["state"], "failed")
        self.assertIn("旧任务", self.status()["message"])
        self.assertNotIn(str(self.home), self.status()["message"])
        self.assertNotIn("fixture_admin", self.status()["message"])
        self.assertEqual((self.home / ".ssh/authorized_keys").read_text(), "original keys\n")

    def test_legacy_timed_recovery_preserves_home_symlink_and_target(self):
        self.home.symlink_to(self.unrelated, target_is_directory=True)
        self.legacy_backup()
        self.write_task("awaiting_verification")
        REMOTE.recover(self.identifier)
        self.assertEqual(self.status()["state"], "rolled_back")
        self.assertIn("家目录已保留", self.status()["message"])
        self.assertTrue(self.home.is_symlink())
        self.assertEqual((self.unrelated / "keep").read_text(), "existing data\n")

    def test_replaced_home_inode_is_not_deleted_even_with_copied_marker(self):
        REMOTE.create_admin(self.params)
        moved = self.base / "moved_owned_home"
        self.home.rename(moved)
        self.home.mkdir()
        (self.home / "keep").write_text("replacement data\n")
        marker = ".linux-manager-home-" + self.identifier
        (self.home / marker).write_text((moved / marker).read_text())
        self.assertIn("家目录已保留", REMOTE.restore_files(self.identifier))
        self.assertEqual((self.home / "keep").read_text(), "replacement data\n")
        self.assertTrue((moved / ".profile").is_file())

    def test_replaced_home_symlink_is_not_followed_or_removed(self):
        REMOTE.create_admin(self.params)
        self.home.rename(self.base / "moved_owned_home")
        self.home.symlink_to(self.unrelated, target_is_directory=True)
        self.assertIn("家目录已保留", REMOTE.restore_files(self.identifier))
        self.assertTrue(self.home.is_symlink())
        self.assertEqual((self.unrelated / "keep").read_text(), "existing data\n")

    def test_missing_marker_preserves_home(self):
        REMOTE.create_admin(self.params)
        (self.home / (".linux-manager-home-" + self.identifier)).unlink()
        self.assertIn("家目录已保留", REMOTE.restore_files(self.identifier))
        self.assertTrue((self.home / ".profile").is_file())

    def test_symlinked_marker_cannot_authorize_deletion(self):
        REMOTE.create_admin(self.params)
        marker = self.home / (".linux-manager-home-" + self.identifier)
        external = self.unrelated / "proof"
        marker.rename(external)
        marker.symlink_to(external)
        self.assertIn("家目录已保留", REMOTE.restore_files(self.identifier))
        self.assertTrue((self.home / ".profile").is_file())
        self.assertTrue(external.is_file())

    def test_nonregular_marker_is_rejected_without_blocking(self):
        REMOTE.create_admin(self.params)
        marker = self.home / (".linux-manager-home-" + self.identifier)
        marker.unlink()
        os.mkfifo(marker)
        self.assertIn("家目录已保留", REMOTE.restore_files(self.identifier))
        self.assertTrue((self.home / ".profile").is_file())

    def test_invalid_ownership_records_preserve_home(self):
        REMOTE.create_admin(self.params)
        path = self.task / "backup/created-home.json"
        original = json.loads(path.read_text())
        records = [None, [], "invalid", {}, dict(original, task="b" * 24), dict(original, path=str(self.unrelated)), dict(original, inode=original["inode"] + 1), dict(original, token="0" * 64)]
        for record in records:
            with self.subTest(record=record):
                path.write_text(json.dumps(record))
                self.assertIn("家目录已保留", REMOTE.restore_files(self.identifier))
                self.assertTrue((self.home / ".profile").is_file())
        path.write_text("invalid json")
        self.assertIn("家目录已保留", REMOTE.restore_files(self.identifier))
        self.assertTrue(self.home.is_dir())

    def test_replacement_during_cleanup_does_not_redirect_recursive_deletion(self):
        REMOTE.create_admin(self.params)
        original_listdir = REMOTE.os.listdir
        moved = self.base / "moved_during_cleanup"
        def replace_before_listing(path):
            if isinstance(path, int) and not moved.exists():
                self.home.rename(moved)
                (self.home / ".ssh").mkdir(parents=True)
                (self.home / ".ssh/authorized_keys").write_text("replacement keys\n")
            return original_listdir(path)
        with mock.patch.object(REMOTE.os, "listdir", side_effect=replace_before_listing):
            notice = REMOTE.restore_files(self.identifier)
        self.assertIn("家目录已保留", notice)
        self.assertEqual((self.home / ".ssh/authorized_keys").read_text(), "replacement keys\n")
        self.assertEqual((self.unrelated / "keep").read_text(), "existing data\n")

    def test_home_mode_honors_home_mode_then_umask_then_standard_default(self):
        settings = self.etc / "login.defs"
        for text, expected in [("HOME_MODE 0700\nUMASK 022\n", 0o700), ("HOME_MODE 0750 # local policy\nUMASK 077\n", 0o750), ("UMASK 077\n", 0o700), ("", 0o755)]:
            with self.subTest(text=text):
                settings.write_text(text)
                self.assertEqual(REMOTE.admin_home_mode(), expected)

    def test_custom_home_layouts_are_rejected_before_any_change(self):
        defaults = self.etc / "default/useradd"
        for text in ["HOME=/srv/accounts\n", "SKEL=/custom/skel\n", 'HOME="unterminated\n']:
            with self.subTest(text=text):
                defaults.write_text(text)
                self.assert_rejected_before_changes()

    def test_unrecognized_or_unsafe_home_mode_is_rejected_before_changes(self):
        settings = self.etc / "login.defs"
        for text in ["HOME_MODE not-octal\n", "UMASK 888\n", "HOME_MODE 07777\n", "HOME_MODE 0400\n"]:
            with self.subTest(text=text):
                settings.write_text(text)
                self.assert_rejected_before_changes()


if __name__ == "__main__":
    unittest.main()

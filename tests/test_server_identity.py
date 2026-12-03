import hashlib
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from linux_manager.controller import Controller
from linux_manager.desktop_service import LocalService, ServiceError
from linux_manager.models import Connection, Store, server_endpoint
from linux_manager.project_info import server_key
from linux_manager.vault import vault_alias
from test_profile_persistence_safety import MemoryVault


class ServerIdentityTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.vault = MemoryVault()
        self.store = Store(self.root, self.vault)
        self.controller = Controller(self.store)
        self.original = Connection(host="shared.invalid", port=2201, username="fixture", password="fixture-original-password")
        self.same = self.original.changed(identifier="a" * 16, host="SHARED.INVALID")
        self.foreign = self.original.changed(identifier="b" * 16, port=2202)
        self.other_user = self.original.changed(identifier="c" * 16, username="alternate")
        self.store.save([self.original, self.same, self.foreign, self.other_user])

    def test_endpoint_normalization_preserves_existing_cache_identifiers(self):
        self.assertEqual(server_endpoint("SHARED.INVALID", 2201), server_endpoint("shared.invalid", 2201))
        self.assertNotEqual(server_endpoint("shared.invalid", 2201), server_endpoint("shared.invalid", 2202))
        expected = hashlib.sha256(b"shared.invalid:2201").hexdigest()[:16]
        self.assertEqual(server_key(self.original), expected)

    def test_password_and_rename_do_not_rewrite_a_different_ssh_endpoint(self):
        for operation, values, updated in (
            ("password", {"username": "fixture", "new_password": "fixture-new-password"}, self.original.changed(password="fixture-new-password")),
            ("rename_user", {"old_username": "fixture", "new_username": "renamed"}, self.original.changed(username="renamed")),
        ):
            with self.subTest(operation=operation):
                profiles, ids = self.controller.synchronize_profiles(
                    [self.original, self.same, self.foreign, self.other_user], self.original, updated,
                    {"operation": operation, **values},
                )
                self.assertEqual(ids, {self.original.identifier, self.same.identifier})
                self.assertEqual(profiles[2], self.foreign)
                self.assertEqual(profiles[3], self.other_user)
                self.store.save(profiles, ids)
                self.assertEqual(self.vault.get(self.foreign.identifier)["password"], self.foreign.password)

    def test_delete_forgets_only_the_target_account_on_the_target_endpoint(self):
        admin = self.original.changed(username="spare")
        profiles, ids = self.controller.synchronize_profiles(
            [admin, self.same, self.foreign], admin, admin, {"operation": "delete_user", "username": "fixture"},
        )
        self.assertFalse(profiles[1].remember)
        self.assertEqual(profiles[1].password, "")
        self.assertEqual(profiles[2], self.foreign)
        self.assertNotIn(self.foreign.identifier, ids)

    def test_key_preparation_stays_on_one_endpoint_and_verified_ssh_migration_is_explicit(self):
        key_profile = self.original.changed(auth="key", key_path="fixture-new-key", key_passphrase="fixture-new-phrase", port=2203)
        for operation in ("prepare_key", "ssh"):
            updated = key_profile if operation == "ssh" else key_profile.changed(port=2201)
            profiles, ids = self.controller.synchronize_profiles(
                [self.original, self.same, self.foreign, self.other_user], self.original, updated, {"operation": operation},
            )
            self.assertEqual(profiles[1].auth, "key")
            self.assertEqual(profiles[1].port, updated.port)
            self.assertEqual(profiles[2], self.foreign)
            self.assertNotIn(self.foreign.identifier, ids)
            self.assertEqual(profiles[3].port, updated.port if operation == "ssh" else 2201)

    def save_password(self, identifier, connection, *, legacy=False):
        values = {"host": connection.host, "username": connection.username, "password": "fixture-task-password"}
        if not legacy:
            values["port"] = connection.port
        self.vault.put(vault_alias("task-password", identifier), values)
        self.store.record({"task_id": identifier, "server_id": connection.identifier, "operation": "password", "state": "succeeded"})
        return values

    def test_local_password_list_and_reveal_are_scoped_to_the_endpoint(self):
        identifier = "d" * 24
        self.save_password(identifier, self.original)
        self.assertEqual(len(self.controller.saved_password_tasks(self.original)["tasks"]), 1)
        self.assertEqual(self.controller.saved_password_tasks(self.foreign)["tasks"], [])
        service = LocalService(store=self.store, controller=self.controller)
        self.addCleanup(service.close)
        service.dispatch("profiles.select", {"profile_id": self.foreign.identifier})
        with self.assertRaises(ServiceError):
            service.dispatch("tasks.password.reveal", {"profile_id": self.foreign.identifier, "task_id": identifier})
        service.dispatch("profiles.select", {"profile_id": self.original.identifier})
        self.assertEqual(service.dispatch("tasks.password.reveal", {"task_id": identifier})["password"], "fixture-task-password")

    def test_legacy_passwords_require_the_original_profile_and_remain_explicitly_unverified(self):
        identifier = "e" * 24
        saved = self.save_password(identifier, self.original, legacy=True)
        record = self.store.history()[-1]
        self.assertTrue(Controller.password_task_matches(self.original, saved, record))
        self.assertFalse(Controller.password_task_matches(self.same, saved, record))
        self.assertFalse(Controller.password_task_matches(self.foreign, saved, record))
        self.assertFalse(Controller.password_task_matches(self.original, saved))
        self.assertIn("未记录 SSH 端口", self.controller.saved_password_tasks(self.original)["tasks"][0]["message"])

    def test_verified_port_migration_moves_only_known_endpoint_password_copies(self):
        own_id, foreign_id, legacy_id = "d" * 24, "e" * 24, "f" * 24
        self.save_password(own_id, self.original)
        foreign = self.save_password(foreign_id, self.foreign)
        self.save_password(legacy_id, self.original, legacy=True)
        updated = self.original.changed(port=2203)
        self.controller._migrate_password_tasks(self.original, updated)
        self.assertEqual(self.vault.get(vault_alias("task-password", own_id))["port"], 2203)
        self.assertEqual(self.vault.get(vault_alias("task-password", foreign_id)), foreign)
        self.assertNotIn("port", self.vault.get(vault_alias("task-password", legacy_id)))

    def test_local_private_key_lookup_does_not_mix_servers_sharing_an_address(self):
        first = self.original.changed(auth="key", key_path=str(self.root / "own-key"))
        foreign = self.foreign.changed(auth="key", key_path=str(self.root / "foreign-key"))
        self.store.save([first, foreign])
        transport = mock.Mock()
        transport.call.return_value = {"username": "fixture"}
        self.controller.transport = mock.Mock(return_value=transport)
        self.assertEqual(self.controller.account_details(first, "fixture")["local_private_keys"], [first.key_path])


if __name__ == "__main__":
    unittest.main()

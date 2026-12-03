import json
from pathlib import Path
import tempfile
import unittest
from unittest import mock

from linux_manager.controller import Controller
from linux_manager.desktop_service import LocalService
from linux_manager.models import Connection, ManagerError, Store


class MemoryVault:
    def __init__(self):
        self.items = {}
        self.deny_read = False
        self.deny_write = False
        self.writes = 0

    def get(self, identifier):
        if self.deny_read:
            raise ManagerError("fixture read denied")
        return self.items.get(identifier, {}).copy()

    def put(self, identifier, values):
        if self.deny_write:
            raise ManagerError("fixture write denied")
        self.writes += 1
        self.items[identifier] = values.copy()

    def delete(self, identifier):
        self.items.pop(identifier, None)


class ProfilePersistenceSafetyTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.vault = MemoryVault()
        self.store = Store(self.root, self.vault)
        self.key = self.root / "fixture-key"
        self.key.write_text("fictional key fixture")
        self.profile = Connection(host="fixture.invalid", username="fixture", auth="key", key_path=str(self.key),
                                  key_passphrase="fixture-original-phrase", sudo_password="fixture-original-sudo")
        self.store.save([self.profile])

    def test_corrupt_records_block_reads_saves_and_removal_without_touching_the_original(self):
        path = self.root / "profiles.json"
        for value in ("{", "{}", "[null]", "[{}]", json.dumps([self.profile.public_record()] * 2),
                      json.dumps([self.profile.public_record() | {"port": False}])):
            with self.subTest(value_kind=value[:6]):
                path.write_text(value)
                before = dict(self.vault.items)
                writes = self.vault.writes
                for action in (self.store.profiles, lambda: self.store.save([self.profile]), lambda: self.store.remove(self.profile.identifier)):
                    with self.assertRaisesRegex(ManagerError, "已阻止覆盖"):
                        action()
                    self.assertEqual(path.read_text(), value)
                    self.assertEqual(self.vault.items, before)
                    self.assertEqual(self.vault.writes, writes)

    def test_read_permission_error_does_not_turn_into_an_empty_archive(self):
        before = (self.root / "profiles.json").read_bytes()
        writes = self.vault.writes
        with mock.patch.object(Path, "read_text", side_effect=PermissionError("fixture")):
            with self.assertRaises(ManagerError):
                self.store.profiles()
            with self.assertRaises(ManagerError):
                self.store.save([self.profile.changed(label="new label")])
        self.assertEqual((self.root / "profiles.json").read_bytes(), before)
        self.assertEqual(self.vault.writes, writes)

    def test_missing_archive_is_distinct_and_a_valid_repair_can_be_saved(self):
        (self.root / "profiles.json").unlink()
        self.assertEqual(self.store.profiles(), [])
        self.store.save([self.profile])
        self.assertEqual(self.store.profiles()[0].identifier, self.profile.identifier)

    def test_metadata_write_failure_cannot_replace_working_credentials(self):
        before = (self.root / "profiles.json").read_bytes()
        secrets = self.vault.items[self.profile.identifier].copy()
        writes = self.vault.writes
        changed = self.profile.changed(host="changed.invalid", key_passphrase="fixture-new-phrase")
        with mock.patch("linux_manager.models.atomic_private", side_effect=PermissionError("fixture")):
            with self.assertRaises(PermissionError):
                self.store.save([changed])
        self.assertEqual((self.root / "profiles.json").read_bytes(), before)
        self.assertEqual(self.vault.items[self.profile.identifier], secrets)
        self.assertEqual(self.vault.writes, writes)

    def test_failed_credential_read_cannot_replace_old_credentials_with_blanks(self):
        self.vault.deny_read = True
        profile = self.store.profiles()[0]
        self.assertEqual(profile.key_passphrase, "")
        self.vault.deny_read = False
        before = self.vault.items[self.profile.identifier].copy()
        writes = self.vault.writes
        warning = self.store.save([profile.changed(label="renamed")])
        self.assertTrue(warning)
        self.assertEqual(self.vault.items[self.profile.identifier], before)
        self.assertEqual(self.vault.writes, writes)
        self.assertEqual(json.loads((self.root / "profiles.json").read_text())[0]["label"], "renamed")
        restored = self.store.profiles()[0]
        self.assertEqual(restored.key_passphrase, self.profile.key_passphrase)
        self.assertEqual(restored.sudo_password, self.profile.sudo_password)
        self.assertEqual(self.store.save([restored.changed(key_passphrase="fixture-replacement-phrase")]), "")
        self.assertEqual(self.vault.get(self.profile.identifier)["key_passphrase"], "fixture-replacement-phrase")

    def test_denied_credential_write_returns_partial_save_and_synchronizes_the_desktop(self):
        controller = mock.Mock(spec=Controller)
        controller.connection_status.return_value = {"state": "disconnected"}
        service = LocalService(store=self.store, controller=controller)
        self.addCleanup(service.close)
        self.vault.deny_write = True
        before = self.vault.items[self.profile.identifier].copy()
        result = service.dispatch("profiles.save", {"profile": {"id": self.profile.identifier, "host": "changed.invalid", "label": "changed"}})
        self.assertTrue(result["warning"])
        details = service.dispatch("profiles.details")
        on_disk = json.loads((self.root / "profiles.json").read_text())[0]
        self.assertEqual(details["host"], "changed.invalid")
        self.assertEqual(details["host"], on_disk["host"])
        self.assertEqual(details["label"], on_disk["label"])
        self.assertEqual(self.vault.items[self.profile.identifier], before)

    def test_existing_metadata_only_save_does_not_retry_or_erase_denied_credentials(self):
        controller = mock.Mock(spec=Controller)
        controller.connection_status.return_value = {"state": "disconnected"}
        self.vault.deny_read = True
        service = LocalService(store=self.store, controller=controller)
        self.addCleanup(service.close)
        before = self.vault.items[self.profile.identifier].copy()
        result = service.dispatch("profiles.save", {"profile": {"id": self.profile.identifier, "label": "new label", "key_passphrase": ""}})
        self.assertTrue(result["warning"])
        self.assertEqual(service.dispatch("profiles.details")["label"], "new label")
        self.assertEqual(self.vault.items[self.profile.identifier], before)


if __name__ == "__main__":
    unittest.main()

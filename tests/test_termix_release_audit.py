import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import struct
import subprocess
import ssl
import tempfile
import unittest
from unittest import mock

from linux_manager import APP_NAME, VERSION
from tools import audit_termix_release as audit
from tools.package_desktop import package_release


def write_asar(path, contents, *, unpacked=(), links=None):
    header = {"files": {}}
    bodies = []
    offset = 0
    for name, data in contents.items():
        node = header
        parts = name.split("/")
        for part in parts[:-1]:
            node = node["files"].setdefault(part, {"files": {}})
        if name in unpacked:
            node["files"][parts[-1]] = {"size": len(data), "unpacked": True}
            target = Path(str(path) + ".unpacked") / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
        else:
            node["files"][parts[-1]] = {"size": len(data), "offset": str(offset)}
            bodies.append(data)
            offset += len(data)
    for name, target in (links or {}).items():
        node = header
        parts = name.split("/")
        for part in parts[:-1]:
            node = node["files"].setdefault(part, {"files": {}})
        node["files"][parts[-1]] = {"link": target}
    data = json.dumps(header, separators=(",", ":")).encode()
    padding = b"\0" * (-len(data) % 4)
    header_size = 8 + len(data) + len(padding)
    path.write_bytes(struct.pack("<IIII", 4, header_size, header_size - 4, len(data)) + data + padding + b"".join(bodies))


class TermixReleaseAuditTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="lm-release-audit-fixture-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / "source"
        (self.source / "desktop").mkdir(parents=True)
        (self.source / "linux服务器管理.py").write_text("# fixture source\n")
        self.upstream = {"version": "26.11.3", "commit": "a" * 40, "plugins": ["ssh-terminal"], "minimum_macos": "13.5"}
        (self.source / "desktop/upstream.json").write_text(json.dumps(self.upstream))
        self.release = self.root / "delivery"
        self.bundle = self.release / (APP_NAME + " v" + VERSION + ".app")
        self.resources = self.bundle / "Contents/Resources"
        self.resources.mkdir(parents=True)
        self.binary = self.bundle / "Contents/MacOS" / APP_NAME
        self.binary.parent.mkdir()
        self.binary.write_bytes(b"\xfe\xed\xfa\xcf" + b"fixture native")
        self.binary.chmod(0o755)
        for name in ["local-broker/local-broker", "plugin-runtime/node", "plugin-runtime/termix-plugin-jail"]:
            path = self.resources / name
            path.parent.mkdir(exist_ok=True)
            path.write_bytes(b"\xfe\xed\xfa\xcf" + b"fixture native")
            path.chmod(0o755)
        self.info = {"CFBundleIdentifier": "local.linuxservermanager.desktop", "CFBundleExecutable": APP_NAME,
                     "CFBundleShortVersionString": VERSION, "CFBundleVersion": VERSION,
                     "CFBundleDisplayName": APP_NAME + " v" + VERSION, "LSMinimumSystemVersion": "13.5"}
        self.save_info()
        (self.resources / "LICENSE.txt").write_text("Fixture license\n")
        (self.resources / "LICENSES.chromium.html").write_text("Fixture Chromium notice\n")
        for name in ("TERMIX-LICENSE", "ELECTRON-LICENSE", "ELECTRON-LICENSES.chromium.html"):
            (self.resources / name).write_text("Fixture third-party license\n")
        self.contents = {name: b"export {};\n" for name in audit.REQUIRED_ASAR}
        self.contents["package.json"] = json.dumps({"version": VERSION}).encode()
        self.contents["dist/plugins/bundled-index.json"] = json.dumps({"version": 1, "plugins": {"ssh-terminal": {}, "local-linux-manager": {}}}).encode()
        runtime = {name: audit.sha256(self.resources / "plugin-runtime" / name) for name in ("node", "termix-plugin-jail")}
        self.contents["electron/plugin-runtime.lock.json"] = json.dumps({"version": "24.0.0", "files": {"darwin-arm64": runtime}}).encode()
        for plugin in ["ssh-terminal", "local-linux-manager"]:
            self.contents[f"dist/plugins/{plugin}/manifest.json"] = json.dumps({"id": plugin}).encode()
        self.asar = self.resources / "app.asar"
        write_asar(self.asar, self.contents)
        sdk = self.resources / "app.asar.unpacked" / audit.SDK_BACKEND
        sdk.parent.mkdir(parents=True)
        sdk.write_bytes(b"export {};\n")
        sdk_source = self.source / ".runtime/termix/packages/plugin-sdk/dist/backend.js"
        sdk_source.parent.mkdir(parents=True)
        sdk_source.write_bytes(sdk.read_bytes())
        self.manifest = {"format": 1, "version": VERSION,
                         "framework": {"version": self.upstream["version"], "commit": self.upstream["commit"]},
                         "platform": "darwin", "architecture": "arm64", "minimum_macos": "13.5",
                         "sources": audit.source_hashes(self.source), "resources": {}, "trusted_files": {}}
        self.archive = self.root / "fixture.zip"
        self.checksum = self.archive.with_suffix(".sha256")
        self.save_manifest()
        self.real_run = audit._run
        self.native = mock.Mock(side_effect=self.command)
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(mock.patch.object(audit.sys, "platform", "darwin"))
        self.stack.enter_context(mock.patch.object(audit, "_run", self.native))

    def command(self, arguments, **options):
        executable = arguments[0]
        if executable == "/usr/bin/lipo":
            return "arm64\n"
        if executable == "/usr/bin/otool":
            return "cmd LC_BUILD_VERSION\nminos 13.5\n" if arguments[1] == "-l" else "fixture:\n\t/usr/lib/libSystem.B.dylib (compatibility version 1.0)\n"
        if executable == "/usr/bin/codesign":
            return "Signature=adhoc\n" if "--display" in arguments else ""
        if executable == "/usr/bin/arch":
            return json.dumps({"ok": True, "version": VERSION, "name": APP_NAME, "kind": "packaged-business-broker"})
        raise AssertionError("unexpected fixture command")

    def save_info(self):
        (self.bundle / "Contents/Info.plist").write_bytes(plistlib.dumps(self.info))

    def save_manifest(self):
        self.manifest["resources"] = audit.resource_inventory(self.resources)
        (self.resources / audit.MANIFEST).write_text(json.dumps(self.manifest))

    def package(self):
        package_release(self.release, self.archive)

    def run_audit(self, architecture="arm64"):
        return audit.audit(self.release, self.archive, self.checksum, architecture, source_root=self.source)

    def assert_code(self, code, function=None):
        with self.assertRaises(audit.ReleaseAuditError) as raised:
            (function or self.run_audit)()
        self.assertEqual(raised.exception.code, code)

    def test_complete_release_keeps_framework_and_product_versions_separate(self):
        self.package()
        result = self.run_audit()
        self.assertTrue(result["release_audit_passed"])
        self.assertEqual(result["version"], VERSION)
        self.assertEqual(result["framework_version"], "26.11.3")
        self.assertEqual(result["macho_files_checked"], 4)
        self.assertEqual(result["signing_mode"], "ad-hoc")
        self.assertFalse(result["notarization_verified"])
        calls = self.native.call_args_list
        self.assertTrue(any(call.args[0][0] == "/usr/bin/codesign" and "--deep" in call.args[0] for call in calls))
        check = next(call for call in calls if call.args[0][0] == "/usr/bin/arch")
        self.assertEqual(check.args[0][1], "-arm64")
        self.assertNotIn("LM_BRIDGE_TOKEN", check.kwargs["env"])
        self.assertNotEqual(Path(check.kwargs["cwd"]), self.source)

    def test_intel_architecture_is_rejected_before_reading_or_running_delivery(self):
        for architecture in ("x64", "x86_64"):
            self.assert_code("ARCHITECTURE_INVALID", lambda: self.run_audit(architecture))
            self.assert_code("ARCHITECTURE_INVALID", lambda: audit.audit_native(self.bundle, architecture))
            self.assert_code("ARCHITECTURE_INVALID", lambda: audit.audit_broker(self.resources, architecture))
            self.assert_code("ARCHITECTURE_INVALID", lambda: audit.audit_asar(
                self.resources, self.upstream, {}, architecture, source_root=self.source))
            output = io.StringIO()
            with contextlib.redirect_stdout(output), mock.patch.object(audit, "audit") as inspect:
                self.assertEqual(audit.main(["--release-dir", str(self.release), "--archive", str(self.archive),
                                             "--architecture", architecture]), 1)
            self.assertEqual(json.loads(output.getvalue()), {"release_audit_passed": False, "code": "ARGUMENTS_INVALID"})
            inspect.assert_not_called()
        self.native.assert_not_called()

    def test_changed_sources_or_runtime_bytes_are_rejected_before_running_native_tools(self):
        self.package()
        (self.source / "linux服务器管理.py").write_text("# changed source\n")
        self.assert_code("SOURCE_DIGEST_MISMATCH")
        self.native.assert_not_called()
        self.manifest["sources"] = audit.source_hashes(self.source)
        self.save_manifest()
        (self.resources / "LICENSE.txt").write_text("changed bytes")
        self.assert_code("RESOURCE_DIGEST_MISMATCH")

    def test_app_product_version_and_minimum_os_are_checked(self):
        for key, value in [("CFBundleShortVersionString", "26.11.3"), ("LSMinimumSystemVersion", "11.0"),
                           ("CFBundleDisplayName", "Termix")]:
            with self.subTest(key=key):
                original = self.info[key]
                self.info[key] = value
                self.save_info()
                self.assert_code("APP_METADATA_MISMATCH")
                self.info[key] = original
                self.save_info()

    def test_general_logs_keys_databases_and_electron_state_cannot_use_the_whitelist(self):
        for name in ["startup.log", "fixture.key", "state.sqlite", "Cookies", "Local Storage/state.json", ".env.production"]:
            with self.subTest(name=name):
                path = self.resources / name
                path.parent.mkdir(exist_ok=True)
                path.write_bytes(b"fixture private state")
                self.assert_code("PRIVATE_CONTENT_PATH", lambda: audit.audit_tree(self.bundle, {}))
                self.assert_code("TRUSTED_FILES_INVALID", lambda: audit.collect_trusted_files(self.resources, {name: path}))
                path.unlink()
                if path.parent != self.resources:
                    path.parent.rmdir()

    def test_explicit_matching_vendor_public_ca_is_preserved(self):
        if not Path("/usr/bin/openssl").is_file():
            self.skipTest("fixture certificate generator unavailable")
        path = self.resources / "vendor/cacert.pem"
        path.parent.mkdir()
        subprocess.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
                        "-subj", "/CN=fixture.invalid", "-keyout", str(self.root / "synthetic.key"), "-out", str(path)],
                       check=True, capture_output=True, timeout=20)
        origin = self.root / "vendor-original.pem"
        origin.write_bytes(path.read_bytes())
        self.assert_code("PRIVATE_CONTENT_PATH", lambda: audit.audit_tree(self.bundle, {}))
        trusted = audit.collect_trusted_files(self.resources, {"vendor/cacert.pem": origin})
        self.assertGreater(audit.audit_tree(self.bundle, trusted), 0)
        der = self.resources / "vendor/cacert.cer"
        der.write_bytes(ssl.PEM_cert_to_DER_cert(path.read_text()))
        der_origin = self.root / "vendor-original.cer"
        der_origin.write_bytes(der.read_bytes())
        self.assertIn("vendor/cacert.cer", audit.collect_trusted_files(self.resources, {"vendor/cacert.cer": der_origin}))
        origin.write_bytes(b"changed origin")
        self.assert_code("TRUSTED_FILES_INVALID", lambda: audit.collect_trusted_files(self.resources, {"vendor/cacert.pem": origin}))

    def test_private_pem_cannot_be_whitelisted_and_private_material_in_other_files_is_rejected(self):
        data = b"-----BEGIN PRIVATE KEY-----\n" + b"QUFB" * 30 + b"\n-----END PRIVATE KEY-----\n"
        path = self.resources / "fixture.pem"
        path.write_bytes(data)
        self.assert_code("TRUSTED_FILES_INVALID", lambda: audit.collect_trusted_files(self.resources, {"fixture.pem": path}))
        path.unlink()
        (self.resources / "innocent.txt").write_bytes(data)
        self.assert_code("PRIVATE_KEY_MATERIAL", lambda: audit.audit_tree(self.bundle, {}))

    def test_only_identical_known_undici_cookie_source_modules_are_allowed(self):
        source = self.source / ".runtime/termix/node_modules/undici/lib/web/cookies"
        target = self.resources / "app.asar.unpacked/node_modules/undici/lib/web/cookies"
        source.mkdir(parents=True)
        target.mkdir(parents=True)
        for name in audit.UNDICI_COOKIE_FILES:
            payload = b"// synthetic public vendor source\nexport {};\n"
            (source / name).write_bytes(payload)
            (target / name).write_bytes(payload)
        self.assertGreater(audit.audit_tree(self.bundle, {}, self.source), 0)
        self.contents.update({audit.UNDICI_COOKIE_DIRECTORY + "/" + name: (source / name).read_bytes()
                              for name in audit.UNDICI_COOKIE_FILES})
        write_asar(self.asar, self.contents, unpacked={audit.UNDICI_COOKIE_DIRECTORY + "/" + name for name in audit.UNDICI_COOKIE_FILES})
        self.assertGreater(audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source), 0)
        (target / "parse.js").write_text("// changed library source")
        self.assert_code("PRIVATE_CONTENT_PATH", lambda: audit.audit_tree(self.bundle, {}, self.source))
        (target / "parse.js").write_bytes((source / "parse.js").read_bytes())
        (target / "unknown.js").write_text("// not on the precise source list")
        self.assert_code("PRIVATE_CONTENT_PATH", lambda: audit.audit_tree(self.bundle, {}, self.source))
        (target / "unknown.js").unlink()
        (self.resources / "cookies").mkdir()
        self.assert_code("PRIVATE_CONTENT_PATH", lambda: audit.audit_tree(self.bundle, {}, self.source))

    def test_asar_allows_exact_deduplicated_ranges_but_never_partial_overlap(self):
        payload = b"fixture bytes"
        def archive(offset):
            header = {"files": {"first.txt": {"offset": "0", "size": len(payload)},
                                 "second.txt": {"offset": str(offset), "size": len(payload) - offset}}}
            raw = json.dumps(header).encode()
            padding = b"\0" * (-len(raw) % 4)
            size = len(raw) + len(padding) + 8
            self.asar.write_bytes(struct.pack("<IIII", 4, size, size - 4, len(raw)) + raw + padding + payload)
        archive(0)
        entries, _ = audit.asar_files(self.asar)
        self.assertEqual(entries["first.txt"]["offset"], entries["second.txt"]["offset"])
        archive(1)
        self.assert_code("ASAR_CONTENT_OVERLAP", lambda: audit.asar_files(self.asar))

    def test_relative_internal_links_are_allowed_but_external_and_dangling_links_are_rejected(self):
        target = self.resources / "alias"
        target.symlink_to("LICENSE.txt")
        audit.resource_inventory(self.resources)
        audit.audit_tree(self.bundle, {})
        target.unlink()
        target.symlink_to(self.source / "linux服务器管理.py")
        self.assert_code("RESOURCE_LINK_ESCAPE", lambda: audit.resource_inventory(self.resources))
        target.unlink()
        target.symlink_to("missing")
        self.assert_code("BUNDLE_LINK_ESCAPE", lambda: audit.audit_tree(self.bundle, {}))

    def test_special_files_and_unsafe_permissions_are_rejected(self):
        target = self.resources / "fifo"
        os.mkfifo(target)
        self.assert_code("SPECIAL_FILE_REFUSED", lambda: audit.resource_inventory(self.resources))
        target.unlink()
        target.write_text("fixture")
        target.chmod(0o666)
        self.assert_code("UNSAFE_PERMISSIONS", lambda: audit.audit_tree(self.bundle, {}))

    def test_asar_packed_privacy_and_absolute_imports_are_checked(self):
        self.contents["hidden/state.sqlite"] = b"fixture database"
        write_asar(self.asar, self.contents)
        self.assert_code("ASAR_PRIVATE_CONTENT", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))
        del self.contents["hidden/state.sqlite"]
        self.contents["electron/main.cjs"] = b'require("/tmp/fixture-build/module.cjs");'
        write_asar(self.asar, self.contents)
        self.assert_code("EXTERNAL_SOURCE_IMPORT", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))

    def test_asar_unpacked_files_and_product_version_are_verified(self):
        name = "dist/backend/backend/starter.js"
        write_asar(self.asar, self.contents, unpacked={name})
        self.assertGreater(audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source), 0)
        (self.resources / "app.asar.unpacked" / name).write_text("truncated")
        self.assert_code("ASAR_UNPACKED_MISMATCH", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))
        self.contents["package.json"] = b'{"version":"26.11.3"}'
        write_asar(self.asar, self.contents)
        self.assert_code("PRODUCT_VERSION_MISMATCH", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))

    def test_after_pack_sdk_is_verified_in_the_physical_unpacked_tree(self):
        self.assertNotIn(audit.SDK_BACKEND, self.contents)
        self.assertGreater(audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source), 0)
        sdk = self.resources / "app.asar.unpacked" / audit.SDK_BACKEND
        sdk.write_bytes(b"export const modified = true;")
        self.assert_code("SDK_SOURCE_DIGEST_MISMATCH", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))
        sdk.unlink()
        self.assert_code("SDK_RUNTIME_MISSING", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))

    def test_asar_bad_headers_bounds_links_and_missing_assets_are_rejected(self):
        self.asar.write_bytes(b"not an archive")
        self.assert_code("ASAR_HEADER_INVALID", lambda: audit.asar_files(self.asar))
        write_asar(self.asar, {"file": b"fixture"}, links={"alias": "../outside"})
        self.assert_code("INVALID_RELATIVE_PATH", lambda: audit.asar_files(self.asar))
        write_asar(self.asar, {"file": b"fixture"}, links={"alias": "alias"})
        self.assert_code("ASAR_LINK_INVALID", lambda: audit.asar_files(self.asar))
        write_asar(self.asar, {"file": b"fixture"})
        self.asar.write_bytes(self.asar.read_bytes()[:-3])
        self.assert_code("ASAR_CONTENT_BOUNDS", lambda: audit.asar_files(self.asar))
        write_asar(self.asar, {})
        self.assert_code("RUNTIME_ASSET_MISSING", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))

    def test_asar_directory_links_and_embedded_integrity_preserve_the_real_format(self):
        write_asar(self.asar, {"folder/file.js": b"export {};"}, links={"alias": "folder"})
        entries, _ = audit.asar_files(self.asar)
        self.assertIn("alias", entries)
        payload = b"fixture contents crossing several integrity blocks"
        integrity = {"algorithm": "SHA256", "hash": hashlib.sha256(payload).hexdigest(), "blockSize": 7,
                     "blocks": [hashlib.sha256(payload[i:i + 7]).hexdigest() for i in range(0, len(payload), 7)]}
        audit._scan_stream(io.BytesIO(payload), len(payload), ".js", integrity)
        wrong = {**integrity, "hash": "0" * 64}
        self.assert_code("ASAR_INTEGRITY_MISMATCH", lambda: audit._scan_stream(io.BytesIO(payload), len(payload), ".js", wrong))
        wrong = {**integrity, "blocks": ["0" * 64] * len(integrity["blocks"])}
        self.assert_code("ASAR_INTEGRITY_MISMATCH", lambda: audit._scan_stream(io.BytesIO(payload), len(payload), ".js", wrong))

    def test_required_asar_code_cannot_be_replaced_by_a_directory(self):
        del self.contents["electron/main.cjs"]
        self.contents["electron/main.cjs/placeholder.js"] = b"export {};"
        write_asar(self.asar, self.contents)
        self.save_manifest()
        self.package()
        self.assert_code("RUNTIME_ASSET_INVALID")

    def test_asar_unpacked_and_executable_metadata_are_strict_booleans(self):
        for field in ("unpacked", "executable"):
            with self.subTest(field=field):
                header = {"files": {"main.js": {"size": 1, "offset": "0", field: "true"}}}
                raw = json.dumps(header).encode()
                padding = b"\0" * (-len(raw) % 4)
                size = len(raw) + len(padding) + 8
                self.asar.write_bytes(struct.pack("<IIII", 4, size, size - 4, len(raw)) + raw + padding + b"x")
                self.assert_code("ASAR_HEADER_INVALID", lambda: audit.asar_files(self.asar))

    def test_runtime_lock_and_plugin_inventory_match_the_shipped_assets(self):
        self.assertGreater(audit.audit_asar(self.resources, self.upstream, {}, "arm64", source_root=self.source), 0)
        (self.resources / "plugin-runtime/node").write_bytes(b"modified executable")
        self.assert_code("PLUGIN_RUNTIME_DIGEST_MISMATCH", lambda: audit.audit_asar(self.resources, self.upstream, {}, "arm64", source_root=self.source))
        self.contents["dist/plugins/bundled-index.json"] = b'{"version":1,"plugins":{}}'
        write_asar(self.asar, self.contents)
        self.assert_code("PLUGIN_INDEX_MISMATCH", lambda: audit.audit_asar(self.resources, self.upstream, {}, source_root=self.source))

    def test_runtime_build_host_paths_are_rejected_even_with_matching_lock_digests(self):
        home = Path("/fixture-current-build-home")
        for name in ("node", "termix-plugin-jail"):
            path = self.resources / "plugin-runtime" / name
            original = path.read_bytes()
            for prefix in (str(self.source.resolve()), str(home)):
                with self.subTest(runtime=name, prefix_kind="source" if prefix == str(self.source.resolve()) else "home"):
                    path.write_bytes(original + b"\0" + prefix.encode() + b"/fixture.rs\0")
                    lock = json.loads(self.contents["electron/plugin-runtime.lock.json"])
                    lock["files"]["darwin-arm64"][name] = audit.sha256(path)
                    self.contents["electron/plugin-runtime.lock.json"] = json.dumps(lock).encode()
                    write_asar(self.asar, self.contents)
                    with mock.patch.object(audit.Path, "home", return_value=home):
                        self.assert_code("BUILD_HOST_PATH_IN_RUNTIME", lambda: audit.audit_asar(
                            self.resources, self.upstream, {}, "arm64", source_root=self.source))
            path.write_bytes(original)
            lock["files"]["darwin-arm64"][name] = audit.sha256(path)
            self.contents["electron/plugin-runtime.lock.json"] = json.dumps(lock).encode()

    def test_runtime_path_scan_handles_chunk_boundaries_and_preserves_other_vendor_paths(self):
        path = self.resources / "plugin-runtime/termix-plugin-jail"
        home = Path("/fixture-current-build-home")
        prefix = str(home).encode()
        path.write_bytes(b"A" * (1024 * 1024 - len(prefix) // 2) + prefix + b"/fixture.rs")
        with mock.patch.object(audit.Path, "home", return_value=home):
            self.assert_code("BUILD_HOST_PATH_IN_RUNTIME", lambda: audit.reject_runtime_build_paths(path, self.source))
            path.write_bytes(b"\0/vendor-public-ci/build/source.rs\0")
            audit.reject_runtime_build_paths(path, self.source)

    def test_source_digest_includes_python_resources_and_refuses_external_source_links(self):
        resource = self.source / "linux_manager/resources/requirements-fixture.lock"
        resource.parent.mkdir(parents=True)
        resource.write_text("fixture dependency==1")
        initial = audit.source_hashes(self.source)
        resource.write_text("fixture dependency==2")
        self.assertNotEqual(initial, audit.source_hashes(self.source))
        ignored = self.source / "desktop/node_modules/ignored.js"
        ignored.parent.mkdir()
        ignored.write_text("generated development dependency")
        self.assertNotIn("desktop/node_modules/ignored.js", audit.source_hashes(self.source))
        link = self.source / "linux_manager/external.py"
        link.symlink_to(self.binary)
        self.assert_code("SOURCE_LINK_REFUSED", lambda: audit.source_hashes(self.source))

    def test_inherited_rpath_is_resolved_and_dylib_identity_is_not_a_dependency(self):
        library = self.bundle / "Contents/Frameworks/libfixture.dylib"
        library.parent.mkdir()
        library.write_bytes(b"fixture dylib")
        def command(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-l"]:
                return ("cmd LC_RPATH\npath @executable_path/../Frameworks (offset 12)\n"
                        if arguments[-1] == str(self.binary)
                        else "cmd LC_ID_DYLIB\nname @rpath/libfixture.dylib (offset 24)\n")
            if arguments[:2] == ["/usr/bin/otool", "-L"]:
                return "fixture:\n\t@rpath/libfixture.dylib (compatibility version 1.0)\n"
            return self.command(arguments, **options)
        self.native.side_effect = command
        audit._load_paths(self.binary, self.bundle, [self.binary])
        audit._load_paths(library, self.bundle, [self.binary])

    def test_otool_parenthesized_helpers_use_a_temporary_alias_but_original_loader_directory(self):
        helper = self.bundle / "Contents/Frameworks/Helper (Plugin).app/Contents/MacOS/Helper (Plugin)"
        helper.parent.mkdir(parents=True)
        helper.write_bytes(b"fixture native")
        library = helper.parent.parent / "lib/libfixture.dylib"
        library.parent.mkdir()
        library.write_bytes(b"fixture dylib")
        seen = []
        def command(arguments, **options):
            if arguments[0] == "/usr/bin/otool":
                alias = Path(arguments[-1])
                self.assertNotIn("(", str(alias))
                self.assertTrue(alias.is_symlink())
                self.assertEqual(alias.resolve(), helper.resolve())
                seen.append(alias)
                return ("cmd LC_RPATH\npath @loader_path/../lib (offset 12)\n" if arguments[1] == "-l"
                        else "fixture:\n\t@loader_path/../lib/libfixture.dylib (compatibility version 1.0)\n")
            return self.command(arguments, **options)
        self.native.side_effect = command
        audit._load_paths(helper, self.bundle, [])
        self.assertTrue(seen)
        self.assertTrue(all(not path.exists() for path in seen))
        self.assertTrue(helper.is_file())

    def test_executable_rpaths_never_use_another_helpers_relative_context(self):
        helper = self.bundle / "Contents/Frameworks/Helper.app/Contents/MacOS/Helper"
        helper.parent.mkdir(parents=True)
        helper.write_bytes(b"fixture native")
        def command(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-l"]:
                depth = "../../.." if arguments[-1] == str(helper) else "../Frameworks"
                return "cmd LC_RPATH\npath @executable_path/" + depth + " (offset 12)\n"
            return self.command(arguments, **options)
        self.native.side_effect = command
        audit._load_paths(self.binary, self.bundle, [self.binary, helper])
        audit._load_paths(helper, self.bundle, [self.binary, helper])

    def test_native_mh_execute_without_info_plist_keeps_its_own_context(self):
        shipit = self.bundle / "Contents/Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt"
        shipit.parent.mkdir(parents=True)
        header = struct.pack("<IIIIIIII", 0xFEEDFACF, 0x0100000C, 0, 2, 0, 0, 0, 0)
        shipit.write_bytes(header)
        self.assertTrue(audit.macho_executable(shipit))
        def command(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-l"]:
                return "cmd LC_RPATH\npath @executable_path/../../../.. (offset 12)\n"
            return self.command(arguments, **options)
        self.native.side_effect = command
        audit._load_paths(shipit, self.bundle, [self.binary])
        dylib = bytearray(header)
        dylib[12:16] = struct.pack("<I", 6)
        shipit.write_bytes(dylib)
        self.assertFalse(audit.macho_executable(shipit))

    def test_native_architecture_signature_and_external_library_failures_stop_the_audit(self):
        self.package()
        original = self.command
        def command(arguments, **options):
            if arguments[0] == "/usr/bin/lipo":
                return "x86_64"
            return original(arguments, **options)
        self.native.side_effect = command
        self.assert_code("MACHO_ARCHITECTURE_MISMATCH")
        self.native.side_effect = audit.ReleaseAuditError("SYSTEM_CHECK_FAILED")
        self.assert_code("SYSTEM_CHECK_FAILED")
        def dependencies(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-L"]:
                return "fixture:\n\t/opt/fixture-build/libbad.dylib (compatibility version 1.0)\n"
            return original(arguments, **options)
        self.native.side_effect = dependencies
        self.assert_code("EXTERNAL_LIBRARY_PATH")

    def test_rpath_escape_and_missing_relative_dependency_are_not_accepted(self):
        def command(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-l"]:
                return "cmd LC_RPATH\ncmdsize 40\npath @loader_path/../../../../../../outside (offset 12)\n"
            return self.command(arguments, **options)
        self.native.side_effect = command
        self.assert_code("RPATH_ESCAPE", lambda: audit._load_paths(self.binary, self.bundle, [self.binary]))
        def missing(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-L"]:
                return "fixture:\n\t@rpath/missing.dylib (compatibility version 1.0)\n"
            return self.command(arguments, **options)
        self.native.side_effect = missing
        self.assert_code("LIBRARY_DEPENDENCY_ESCAPE", lambda: audit._load_paths(self.binary, self.bundle, [self.binary]))

    def test_native_minimum_os_cannot_exceed_the_declared_upstream_requirement(self):
        self.package()
        def command(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-l"]:
                return "cmd LC_BUILD_VERSION\nplatform MACOS\nminos 14.0\nsdk 15.0\n"
            return self.command(arguments, **options)
        self.native.side_effect = command
        self.assert_code("MACHO_MINIMUM_OS_EXCEEDS_DECLARED")
        def legacy(arguments, **options):
            if arguments[:2] == ["/usr/bin/otool", "-l"]:
                return "cmd LC_VERSION_MIN_MACOSX\nversion 13.4\nsdk 15.0\n"
            return self.command(arguments, **options)
        self.native.side_effect = legacy
        self.assertTrue(self.run_audit()["release_audit_passed"])
        self.manifest["minimum_macos"] = "13.0"
        self.save_manifest()
        self.assert_code("MANIFEST_METADATA_MISMATCH")

    def test_broker_self_check_and_archive_failures_are_reported_without_raw_output(self):
        self.package()
        def command(arguments, **options):
            if arguments[0] == "/usr/bin/arch":
                return "fixture raw diagnostic with synthetic secret"
            return self.command(arguments, **options)
        self.native.side_effect = command
        self.assert_code("BROKER_SELF_CHECK_FAILED")
        self.native.side_effect = self.command
        self.checksum.write_text("0" * 64 + "  " + self.archive.name)
        self.assert_code("ARCHIVE_CHECK_FAILED")

    def test_cli_and_subprocess_errors_only_return_fixed_codes(self):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), mock.patch.object(audit, "audit", side_effect=OSError("fixture private path and token")):
            self.assertEqual(audit.main(["--release-dir", str(self.release), "--archive", str(self.archive), "--architecture", "arm64"]), 1)
        self.assertEqual(json.loads(output.getvalue()), {"release_audit_passed": False, "code": "RELEASE_AUDIT_FAILED"})
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.assertEqual(audit.main(["--private-fixture-argument"]), 1)
        self.assertEqual(json.loads(output.getvalue())["code"], "ARGUMENTS_INVALID")
        with mock.patch.object(audit.subprocess, "run", side_effect=OSError("fixture private subprocess failure")):
            self.assert_code("SYSTEM_CHECK_FAILED", lambda: self.real_run(["fixture"]))


if __name__ == "__main__":
    unittest.main()

"""Audit a standalone Termix release without opening windows or user archives."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import re
import ssl
import stat
import struct
import subprocess
import sys
import tempfile

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))
from linux_manager import APP_NAME, VERSION
from tools.final_release_audit import MACHO, audit_archive, private_path

MANIFEST = "build-manifest.json"
ARCHITECTURES = {"arm64": "arm64"}
HASH = re.compile(r"[a-f0-9]{64}\Z")
SOURCE_SUFFIXES = {".py", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".css", ".html", ".md", ".txt", ".sh", ".applescript", ".toml", ".svg", ".lock"}
SOURCE_EXCLUDED = {"node_modules", "dist", "build", "__pycache__", ".git", ".runtime", ".venv"}
SOURCE_ENTRIES = ("linux服务器管理.py", "requirements.txt", "pyproject.toml", "tools/build_termix_release.py",
                  "tools/build_termix_broker.py", "tools/audit_termix_release.py", "tools/packaged_bridge_entry.py")
PRIVATE_PARTS = {".cache", ".npm", ".venv", ".npmrc", ".pypirc", ".netrc", ".envrc", ".ds_store", "GPUCache", "Code Cache", "Crashpad", "Cookies", "Cookies-journal",
                 "Local Storage", "Session Storage", "Network Persistent State", "Partitions", "Preferences",
                 "Local State", "SingletonLock", "SingletonCookie", "SingletonSocket", "logs", "project-cache",
                 "test-results", "playwright-report"}
PRIVATE_SUFFIXES = {".log", ".key", ".p12", ".pfx", ".sqlite", ".sqlite3", ".db", ".sock"}
CERT_SUFFIXES = {".pem", ".crt", ".cer"}
UNDICI_COOKIE_FILES = {"constants.js", "util.js", "index.js", "parse.js"}
UNDICI_COOKIE_DIRECTORY = "node_modules/undici/lib/web/cookies"
PRIVATE_KEY = re.compile(rb"(?m)^\s*-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=\r\n]{40,}")
EXTERNAL_IMPORT = re.compile(rb"(?:require\s*\(|(?:from|import)\s*\(?)\s*[\"'](?:file://)?/(?:Users|opt/homebrew|usr/local|private/tmp|tmp)/")
REQUIRED_ASAR = {"package.json", "electron/main.cjs", "electron/plugin-runtime.lock.json", "dist/ui/index.html",
                 "dist/ui/importmap.sha256", "dist/frame/frame.html", "dist/frame/importmap.sha256",
                 "dist/backend/backend/starter.js", "dist/plugins/bundled-index.json"}
SDK_BACKEND = "node_modules/@termix-ssh/plugin-sdk/dist/backend.js"


class ReleaseAuditError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def require(condition, code):
    if not condition:
        raise ReleaseAuditError(code)


def relative_name(value):
    require(isinstance(value, str) and value and "\\" not in value and "\0" not in value,
            "INVALID_RELATIVE_PATH")
    parts = value.split("/")
    require(not value.startswith("/") and all(part not in {"", ".", ".."} for part in parts),
            "INVALID_RELATIVE_PATH")
    return PurePosixPath(value)


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def read_json(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_object)
    except (OSError, UnicodeError, ValueError, RecursionError):
        raise ReleaseAuditError("INVALID_JSON") from None


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "DUPLICATE_JSON_KEY")
        result[key] = value
    return result


def source_hashes(root):
    """Portable build inputs, including Python resources and plugin sources."""
    root = Path(root).resolve()
    paths = {root / name for name in SOURCE_ENTRIES if (root / name).is_file()}
    for folder in ("linux_manager", "desktop"):
        for path in (root / folder).rglob("*"):
            if any(part in SOURCE_EXCLUDED for part in path.relative_to(root).parts):
                continue
            if path.is_file() and path.suffix not in {".pyc", ".pyo"} and (folder == "linux_manager" or path.suffix in SOURCE_SUFFIXES):
                require(not path.is_symlink(), "SOURCE_LINK_REFUSED")
                paths.add(path)
    require(root / "linux服务器管理.py" in paths and root / "desktop/upstream.json" in paths,
            "SOURCE_INPUTS_MISSING")
    for path in paths:
        require(not path.is_symlink() and path.resolve().is_relative_to(root), "SOURCE_LINK_REFUSED")
    return {path.relative_to(root).as_posix(): sha256(path) for path in sorted(paths)}


def resource_inventory(resources):
    """All Resources bytes and links after nested signing; no absolute paths."""
    resources = Path(resources).resolve()
    result = {}
    require(resources.is_dir(), "RESOURCES_MISSING")
    for path in sorted(resources.rglob("*")):
        name = path.relative_to(resources).as_posix()
        if name == MANIFEST:
            continue
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            target = os.readlink(path)
            require(not os.path.isabs(target) and path.exists() and path.resolve().is_relative_to(resources),
                    "RESOURCE_LINK_ESCAPE")
            result[name] = {"link": target}
        elif stat.S_ISREG(mode):
            result[name] = {"sha256": sha256(path)}
        else:
            require(stat.S_ISDIR(mode), "SPECIAL_FILE_REFUSED")
    require(result, "RESOURCES_EMPTY")
    return result


def _public_certificates(data):
    if b"PRIVATE KEY" in data:
        return False
    blocks = re.findall(rb"-----BEGIN CERTIFICATE-----\s+.+?\s+-----END CERTIFICATE-----", data, re.S)
    try:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        if not blocks:
            context.load_verify_locations(cadata=data)  # DER X.509, never a private key.
            return True
        context.load_verify_locations(cadata=b"\n".join(blocks).decode("ascii"))
    except (UnicodeError, ValueError, ssl.SSLError):
        return False
    remainder = data
    for block in blocks:
        remainder = remainder.replace(block, b"")
    return all(not line.strip() or line.lstrip().startswith(b"#") for line in remainder.splitlines())


def collect_trusted_files(resources, origins):
    """Only explicitly enumerated vendor CA files, matched to their originals."""
    resources = Path(resources).resolve()
    require(isinstance(origins, dict), "TRUSTED_FILES_INVALID")
    result = {}
    for name, origin in origins.items():
        relative_name(name)
        path = resources / name
        require(path.suffix.lower() in CERT_SUFFIXES and not path.is_symlink()
                and path.resolve().is_relative_to(resources) and path.is_file(), "TRUSTED_FILES_INVALID")
        origin = Path(origin)
        require(origin.is_file() and not origin.is_symlink() and sha256(path) == sha256(origin)
                and _public_certificates(path.read_bytes()), "TRUSTED_FILES_INVALID")
        result[name] = sha256(path)
    return result


def _private_name(name, trusted=False, vendor_source=False):
    parts = relative_name(name).parts
    lowered = tuple(part.casefold() for part in parts)
    state_parts = {value.casefold() for value in PRIVATE_PARTS}
    return (private_path(parts) or private_path(lowered) or any(part in state_parts and not (vendor_source and part == "cookies") for part in lowered)
            or PurePosixPath(name).suffix.lower() in PRIVATE_SUFFIXES
            or (PurePosixPath(name).suffix.lower() in CERT_SUFFIXES and not trusted))


def _scan_stream(stream, size, suffix, integrity=None):
    block_size, block_number, block_used = 1024 * 1024, 0, 0
    whole, block = hashlib.sha256(), hashlib.sha256()
    if integrity is not None:
        require(isinstance(integrity, dict) and integrity.get("algorithm") == "SHA256"
                and isinstance(integrity.get("hash"), str) and HASH.fullmatch(integrity["hash"])
                and type(integrity.get("blockSize")) is int and 0 < integrity["blockSize"] <= 64 * 1024 * 1024
                and isinstance(integrity.get("blocks"), list)
                and all(isinstance(value, str) and HASH.fullmatch(value) for value in integrity["blocks"]),
                "ASAR_INTEGRITY_INVALID")
        block_size = integrity["blockSize"]
        require(len(integrity["blocks"]) == max(1, (size + block_size - 1) // block_size), "ASAR_INTEGRITY_INVALID")
    tail = b""
    remaining = size
    while remaining:
        part = stream.read(min(1024 * 1024, remaining, block_size - block_used))
        require(part, "CONTENT_TRUNCATED")
        remaining -= len(part)
        data = tail + part
        require(not PRIVATE_KEY.search(data), "PRIVATE_KEY_MATERIAL")
        if suffix in {".js", ".mjs", ".cjs", ".py"}:
            require(not EXTERNAL_IMPORT.search(data), "EXTERNAL_SOURCE_IMPORT")
        tail = data[-16384:]
        if integrity is not None:
            whole.update(part)
            block.update(part)
            block_used += len(part)
            if block_used == block_size:
                require(block.hexdigest() == integrity["blocks"][block_number], "ASAR_INTEGRITY_MISMATCH")
                block_number += 1
                block, block_used = hashlib.sha256(), 0
    if integrity is not None:
        require(whole.hexdigest() == integrity["hash"], "ASAR_INTEGRITY_MISMATCH")
        if block_used or size == 0:
            require(block.hexdigest() == integrity["blocks"][block_number], "ASAR_INTEGRITY_MISMATCH")


def verified_vendor_sources(resources, source_root=BASE):
    """The four required Undici source modules, never a generic cookies exception."""
    source = Path(source_root) / ".runtime/termix/node_modules/undici/lib/web/cookies"
    target = Path(resources) / "app.asar.unpacked" / UNDICI_COOKIE_DIRECTORY
    approved = set()
    if (source.is_symlink() or target.is_symlink() or not source.is_dir() or not target.is_dir()
            or not source.resolve().is_relative_to((Path(source_root) / ".runtime/termix/node_modules").resolve())
            or not target.resolve().is_relative_to(Path(resources).resolve())):
        return approved
    for name in UNDICI_COOKIE_FILES:
        original, packaged = source / name, target / name
        if (not original.is_symlink() and not packaged.is_symlink() and original.is_file() and packaged.is_file()
                and sha256(original) == sha256(packaged)):
            approved.add(UNDICI_COOKIE_DIRECTORY + "/" + name)
    if len(approved) == len(UNDICI_COOKIE_FILES):
        approved.add(UNDICI_COOKIE_DIRECTORY)
    return approved


def reject_runtime_build_paths(binary, source_root):
    prefixes = {str(Path(source_root).resolve()).encode(), str(Path.home().resolve()).encode()}
    overlap = max(map(len, prefixes)) - 1
    tail = b""
    with Path(binary).open("rb") as stream:
        while chunk := stream.read(1024 * 1024):
            data = tail + chunk
            require(not any(prefix in data for prefix in prefixes), "BUILD_HOST_PATH_IN_RUNTIME")
            tail = data[-overlap:] if overlap else b""


def audit_tree(bundle, trusted_files, source_root=BASE):
    bundle = Path(bundle).resolve()
    resources = bundle / "Contents/Resources"
    vendor_sources = {"app.asar.unpacked/" + name for name in verified_vendor_sources(resources, source_root)}
    require(isinstance(trusted_files, dict), "TRUSTED_FILES_INVALID")
    for name, digest in trusted_files.items():
        relative_name(name)
        path = resources / name
        require(isinstance(digest, str) and HASH.fullmatch(digest) and path.suffix.lower() in CERT_SUFFIXES
                and path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(resources)
                and sha256(path) == digest and _public_certificates(path.read_bytes()), "TRUSTED_FILES_INVALID")
    count = 0
    for path in bundle.rglob("*"):
        name = path.relative_to(bundle).as_posix()
        resource_name = path.relative_to(resources).as_posix() if path.is_relative_to(resources) else None
        require(not _private_name(name, resource_name in trusted_files, resource_name in vendor_sources), "PRIVATE_CONTENT_PATH")
        mode = path.lstat().st_mode
        if stat.S_ISLNK(mode):
            require(not os.path.isabs(os.readlink(path)) and path.exists()
                    and path.resolve().is_relative_to(bundle), "BUNDLE_LINK_ESCAPE")
        elif stat.S_ISREG(mode):
            require(not mode & (stat.S_ISUID | stat.S_ISGID | stat.S_IWOTH), "UNSAFE_PERMISSIONS")
            with path.open("rb") as stream:
                _scan_stream(stream, path.stat().st_size, path.suffix.lower())
            count += 1
        else:
            require(stat.S_ISDIR(mode), "SPECIAL_FILE_REFUSED")
            require(not mode & (stat.S_ISUID | stat.S_ISGID | stat.S_IWOTH), "UNSAFE_PERMISSIONS")
    return count


def asar_files(archive):
    """Read Electron's Pickle header and bounded entries without extraction."""
    archive = Path(archive)
    require(not archive.is_symlink() and archive.is_file(), "ASAR_FILE_INVALID")
    with archive.open("rb") as stream:
        prefix = stream.read(16)
        require(len(prefix) == 16, "ASAR_HEADER_INVALID")
        size_payload, header_size, payload_size, json_size = struct.unpack("<IIII", prefix)
        require(size_payload == 4 and 8 <= header_size <= 64 * 1024 * 1024
                and payload_size + 4 == header_size and json_size <= payload_size - 4,
                "ASAR_HEADER_INVALID")
        raw = stream.read(json_size)
    try:
        header = json.loads(raw, object_pairs_hook=_unique_object)
    except (ValueError, UnicodeError, RecursionError):
        raise ReleaseAuditError("ASAR_HEADER_INVALID") from None
    result = {}
    intervals = []
    total = archive.stat().st_size
    data_start = 8 + header_size

    def visit(node, prefix, depth):
        require(depth < 100 and isinstance(node, dict), "ASAR_HEADER_INVALID")
        require(all(key not in node or type(node[key]) is bool for key in ("unpacked", "executable")), "ASAR_HEADER_INVALID")
        require(prefix and prefix not in result, "ASAR_HEADER_INVALID")
        if "link" in node:
            require("offset" not in node and "size" not in node, "ASAR_HEADER_INVALID")
            relative_name(node["link"])
        else:
            size = node.get("size")
            require(type(size) is int and size >= 0, "ASAR_HEADER_INVALID")
            if node.get("unpacked") is not True:
                offset = node.get("offset")
                require(isinstance(offset, str) and re.fullmatch(r"\d+", offset), "ASAR_HEADER_INVALID")
                start = data_start + int(offset)
                require(start + size <= total and start >= data_start, "ASAR_CONTENT_BOUNDS")
                if size:
                    intervals.append((start, start + size))
        result[prefix] = node

    # Directory prefixes are added explicitly to avoid accepting separators in names.
    def walk(node, prefix="", depth=0):
        require(depth < 100 and isinstance(node, dict), "ASAR_HEADER_INVALID")
        require(all(key not in node or type(node[key]) is bool for key in ("unpacked", "executable")), "ASAR_HEADER_INVALID")
        if "files" not in node:
            visit(node, prefix, depth)
            return
        require(isinstance(node["files"], dict) and not {"link", "offset", "size"}.intersection(node),
                "ASAR_HEADER_INVALID")
        if prefix:
            result[prefix.rstrip("/")] = node
        for name, child in node["files"].items():
            require(isinstance(name, str) and "/" not in name, "ASAR_HEADER_INVALID")
            relative_name(name)
            walk(child, prefix + name + ("/" if isinstance(child, dict) and "files" in child else ""), depth + 1)
    walk(header)
    end = data_start
    for start, next_end in sorted(set(intervals)):
        require(start >= end, "ASAR_CONTENT_OVERLAP")
        end = next_end
    for name, node in result.items():
        visited = {name}
        while "link" in node:
            target = node["link"]
            require(target in result and target not in visited, "ASAR_LINK_INVALID")
            visited.add(target)
            node = result[target]
    return result, data_start


def audit_asar(resources, upstream, trusted_files, architecture=None, source_root=BASE):
    require(architecture is None or architecture in ARCHITECTURES, "ARCHITECTURE_INVALID")
    resources = Path(resources)
    require(not resources.is_symlink() and resources.is_dir(), "RESOURCES_INVALID")
    archive = resources / "app.asar"
    entries, start = asar_files(archive)
    needed = REQUIRED_ASAR | {f"dist/plugins/{name}/manifest.json" for name in [*upstream["plugins"], "local-linux-manager"]}
    require(needed <= entries.keys(), "RUNTIME_ASSET_MISSING")
    require(all("files" not in entries[name] and "link" not in entries[name] for name in needed), "RUNTIME_ASSET_INVALID")
    unpacked = resources / "app.asar.unpacked"
    require(not unpacked.is_symlink(), "ASAR_UNPACKED_MISMATCH")
    # The pinned upstream afterPack adds this runtime directly to .unpacked,
    # without an ASAR header entry. The complete Resources inventory binds it.
    sdk = unpacked / SDK_BACKEND
    sdk_source = Path(source_root) / ".runtime/termix/packages/plugin-sdk/dist/backend.js"
    require(sdk.is_file() and not sdk.is_symlink() and sdk.resolve().is_relative_to(resources.resolve()),
            "SDK_RUNTIME_MISSING")
    require(sdk_source.is_file() and not sdk_source.is_symlink()
            and sdk_source.resolve().is_relative_to((Path(source_root) / ".runtime/termix").resolve())
            and sha256(sdk) == sha256(sdk_source), "SDK_SOURCE_DIGEST_MISMATCH")
    with sdk.open("rb") as incoming:
        _scan_stream(incoming, sdk.stat().st_size, ".js")
    vendor_sources = verified_vendor_sources(resources, source_root)

    def content(name):
        node = entries[name]
        require("link" not in node and "files" not in node and node["size"] <= 8 * 1024 * 1024,
                "RUNTIME_ASSET_INVALID")
        if node.get("unpacked") is True:
            return (unpacked / name).read_bytes()
        with archive.open("rb") as stream:
            stream.seek(start + int(node["offset"]))
            return stream.read(node["size"])

    with archive.open("rb") as stream:
        for name, node in entries.items():
            trusted = "app.asar.unpacked/" + name in trusted_files and node.get("unpacked") is True
            require(not _private_name(name, trusted, name in vendor_sources and ("files" in node or node.get("unpacked") is True)), "ASAR_PRIVATE_CONTENT")
            if "link" in node or "files" in node:
                continue
            if node.get("unpacked") is True:
                path = unpacked / name
                require(path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(unpacked.resolve())
                        and path.stat().st_size == node["size"], "ASAR_UNPACKED_MISMATCH")
                with path.open("rb") as incoming:
                    _scan_stream(incoming, node["size"], path.suffix.lower(), node.get("integrity"))
            else:
                stream.seek(start + int(node["offset"]))
                _scan_stream(stream, node["size"], PurePosixPath(name).suffix.lower(), node.get("integrity"))
    try:
        package = json.loads(content("package.json"))
        require(package.get("version") == VERSION, "PRODUCT_VERSION_MISMATCH")
        for plugin in [*upstream["plugins"], "local-linux-manager"]:
            data = json.loads(content(f"dist/plugins/{plugin}/manifest.json"))
            require(data.get("id") == plugin, "PLUGIN_ID_MISMATCH")
        index = json.loads(content("dist/plugins/bundled-index.json"))
        expected = {*upstream["plugins"], "local-linux-manager"}
        require(isinstance(index, dict) and type(index.get("version")) is int and index["version"] == 1
                and isinstance(index.get("plugins"), dict) and set(index["plugins"]) == expected,
                "PLUGIN_INDEX_MISMATCH")
        if architecture is not None:
            lock = json.loads(content("electron/plugin-runtime.lock.json"))
            files = lock.get("files", {}).get("darwin-" + architecture, {})
            for name in ("node", "termix-plugin-jail"):
                runtime_file = Path(resources) / "plugin-runtime" / name
                require(isinstance(files.get(name), str) and HASH.fullmatch(files[name])
                        and sha256(runtime_file) == files[name], "PLUGIN_RUNTIME_DIGEST_MISMATCH")
                reject_runtime_build_paths(runtime_file, source_root)
    except ReleaseAuditError:
        raise
    except (ValueError, UnicodeError, AttributeError):
        raise ReleaseAuditError("RUNTIME_ASSET_INVALID") from None
    return len(entries)


def _run(arguments, *, env=None, cwd=None, stderr=False):
    try:
        result = subprocess.run(arguments, capture_output=True, text=True, timeout=120, env=env, cwd=cwd)
    except (OSError, subprocess.SubprocessError):
        raise ReleaseAuditError("SYSTEM_CHECK_FAILED") from None
    require(result.returncode == 0, "SYSTEM_CHECK_FAILED")
    return result.stderr if stderr else result.stdout


def _inside(path, bundle):
    return path.resolve().is_relative_to(bundle.resolve())


def _otool(flag, binary):
    # Apple's archive(member) parser also treats parentheses in real helper
    # filenames as archive syntax. Keep dependency resolution on the original.
    if "(" not in str(binary) and ")" not in str(binary):
        return _run(["/usr/bin/otool", flag, str(binary)])
    with tempfile.TemporaryDirectory(prefix="lm-release-otool-") as temporary:
        alias = Path(temporary) / "binary"
        alias.symlink_to(Path(binary).resolve())
        return _run(["/usr/bin/otool", flag, str(alias)])


def _macho_paths(binary):
    output = _otool("-l", binary)
    rpaths, install_name, command, minimums = [], None, None, []
    for raw in output.splitlines():
        line = raw.strip()
        if line.startswith("cmd "):
            command = line[4:]
        elif command == "LC_RPATH" and line.startswith("path "):
            rpaths.append(line[5:].split(" (offset ", 1)[0])
        elif command == "LC_ID_DYLIB" and line.startswith("name "):
            install_name = line[5:].split(" (offset ", 1)[0]
        elif command == "LC_BUILD_VERSION" and line.startswith("minos "):
            minimums.append(line[6:].strip())
        elif command == "LC_VERSION_MIN_MACOSX" and line.startswith("version "):
            minimums.append(line[8:].strip())
    return rpaths, install_name, minimums


def macos_version(value):
    require(isinstance(value, str) and re.fullmatch(r"[1-9]\d*(?:\.\d+){0,2}", value), "MACOS_VERSION_INVALID")
    parts = tuple(int(part) for part in value.split("."))
    return parts + (0,) * (3 - len(parts))


def macho_executable(binary):
    """Recognize MH_EXECUTE, including helpers without an application plist."""
    thin = {b"\xfe\xed\xfa\xce": ">", b"\xfe\xed\xfa\xcf": ">", b"\xce\xfa\xed\xfe": "<", b"\xcf\xfa\xed\xfe": "<"}
    try:
        with Path(binary).open("rb") as stream:
            magic = stream.read(4)
            offsets = [0]
            if magic not in thin:
                if magic not in MACHO:
                    return False
                endian = ">" if magic in {b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"} else "<"
                count = struct.unpack(endian + "I", stream.read(4))[0]
                if not 0 < count <= 32:
                    return False
                is64 = magic in {b"\xca\xfe\xba\xbf", b"\xbf\xba\xfe\xca"}
                layout, width = ("IIQQII", 32) if is64 else ("IIIII", 20)
                offsets = [struct.unpack(endian + layout, stream.read(width))[2] for _ in range(count)]
                if any(offset < 8 + count * width for offset in offsets):
                    return False
            for offset in offsets:
                stream.seek(offset)
                endian = thin.get(stream.read(4))
                if endian is None:
                    return False
                stream.seek(offset + 12)
                if struct.unpack(endian + "I", stream.read(4))[0] != 2:
                    return False
            return True
    except (OSError, struct.error):
        return False


def _load_paths(binary, bundle, executables, cache=None):
    cache = {} if cache is None else cache
    def commands(path):
        if path not in cache:
            cache[path] = _macho_paths(path)
        return cache[path]
    rpaths, install_name, _ = commands(binary)

    def expand(value, loader, executable):
        if value == "@loader_path" or value.startswith("@loader_path/"):
            return [loader.parent / value[len("@loader_path"):].lstrip("/")]
        if value == "@executable_path" or value.startswith("@executable_path/"):
            tail = value[len("@executable_path"):].lstrip("/")
            return [executable.parent / tail]
        if value.startswith(("/System/Library/", "/usr/lib/")):
            return []
        raise ReleaseAuditError("EXTERNAL_LIBRARY_PATH")

    dependencies = [line.strip().split(" (", 1)[0] for line in _otool("-L", binary).splitlines() if line.startswith("\t")]
    contexts = [binary] if binary in executables or macho_executable(binary) else list(executables) or [binary]
    failures = []
    for executable in contexts:
        try:
            search = []
            loaders = [(binary, rpaths)]
            if executable != binary:
                loaders.append((executable, commands(executable)[0]))
            for loader, paths in loaders:
                for value in paths:
                    candidates = expand(value, loader, executable)
                    require(all(_inside(path, bundle) for path in candidates), "RPATH_ESCAPE")
                    search.extend(candidates)
            for value in dependencies:
                if value == install_name or value.startswith(("/System/Library/", "/usr/lib/")):
                    continue
                if value.startswith("@rpath/"):
                    candidates = [root / value[len("@rpath/"):] for root in search]
                else:
                    candidates = expand(value, binary, executable)
                require(any(_inside(path, bundle) and path.is_file() for path in candidates), "LIBRARY_DEPENDENCY_ESCAPE")
            return  # One complete loader context must resolve every dependency.
        except ReleaseAuditError as error:
            failures.append(error)
    raise failures[0]


def audit_native(bundle, architecture, minimum_macos=None):
    require(architecture in ARCHITECTURES, "ARCHITECTURE_INVALID")
    bundle = Path(bundle).resolve()
    expected = ARCHITECTURES[architecture]
    if minimum_macos is None:
        minimum_macos = plistlib.loads((bundle / "Contents/Info.plist").read_bytes()).get("LSMinimumSystemVersion")
    declared_minimum = macos_version(minimum_macos)
    _run(["/usr/bin/codesign", "--verify", "--deep", "--strict", str(bundle)])
    signature = _run(["/usr/bin/codesign", "--display", "--verbose=4", str(bundle)], stderr=True)
    mode = "ad-hoc" if "Signature=adhoc" in signature else "developer-id" if "Authority=Developer ID Application:" in signature else "other"
    executables = []
    for info_path in bundle.rglob("Info.plist"):
        if info_path.parent.name != "Contents":
            continue
        info = plistlib.loads(info_path.read_bytes())
        name = info.get("CFBundleExecutable")
        if isinstance(name, str) and name and "/" not in name:
            executable = info_path.parent / "MacOS" / name
            if executable.is_file():
                executables.append(executable)
    executables.extend(path for path in [bundle / "Contents/Resources/local-broker/local-broker",
                       bundle / "Contents/Resources/plugin-runtime/node", bundle / "Contents/Resources/plugin-runtime/termix-plugin-jail"]
                       if path.is_file())
    path_cache = {}
    native_files = []
    for path in bundle.rglob("*"):
        if path.is_symlink() or not path.is_file():
            continue
        with path.open("rb") as stream:
            if stream.read(4) not in MACHO:
                continue
        native_files.append(path)
    executables = list(dict.fromkeys([*executables, *(path for path in native_files if macho_executable(path))]))
    count = 0
    for path in native_files:
        require(expected in _run(["/usr/bin/lipo", "-archs", str(path)]).split(), "MACHO_ARCHITECTURE_MISMATCH")
        _run(["/usr/bin/codesign", "--verify", "--strict", str(path)])
        path_cache[path] = _macho_paths(path)
        minimums = path_cache[path][2]
        require(minimums, "MACHO_MINIMUM_OS_MISSING")
        require(all(macos_version(version) <= declared_minimum for version in minimums), "MACHO_MINIMUM_OS_EXCEEDS_DECLARED")
        _load_paths(path, bundle, executables, path_cache)
        count += 1
    require(count > 0, "MACHO_MISSING")
    return count, mode


def audit_broker(resources, architecture):
    require(architecture in ARCHITECTURES, "ARCHITECTURE_INVALID")
    broker = Path(resources) / "local-broker/local-broker"
    require(broker.is_file() and not broker.is_symlink() and os.access(broker, os.X_OK), "BROKER_MISSING")
    with tempfile.TemporaryDirectory(prefix="lm-release-self-check-") as temporary:
        output = _run(["/usr/bin/arch", "-" + ARCHITECTURES[architecture], str(broker), "--self-check"],
                      cwd=temporary, env={"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "en_US.UTF-8",
                                          "PYTHONNOUSERSITE": "1", "PYTHONDONTWRITEBYTECODE": "1", "TMPDIR": temporary})
    try:
        value = json.loads(output)
    except ValueError:
        raise ReleaseAuditError("BROKER_SELF_CHECK_FAILED") from None
    require(value == {"ok": True, "version": VERSION, "name": APP_NAME, "kind": "packaged-business-broker"},
            "BROKER_SELF_CHECK_FAILED")


def audit(release, archive, checksum, architecture, *, source_root=BASE):
    try:
        require(architecture in ARCHITECTURES, "ARCHITECTURE_INVALID")
        require(sys.platform == "darwin", "MACOS_REQUIRED")
        release = Path(release).resolve()
        require(release.is_dir(), "RELEASE_MISSING")
        apps = [path for path in release.iterdir() if path.suffix == ".app" and not path.is_symlink()]
        require(len(apps) == 1, "MAIN_APP_AMBIGUOUS")
        bundle = apps[0]
        resources = bundle / "Contents/Resources"
        require(not (bundle / "Contents").is_symlink() and not resources.is_symlink()
                and not (resources / MANIFEST).is_symlink() and not (bundle / "Contents/Info.plist").is_symlink(),
                "BUNDLE_LINK_ESCAPE")
        manifest = read_json(resources / MANIFEST)
        upstream = read_json(Path(source_root) / "desktop/upstream.json")
        require(isinstance(manifest, dict) and set(manifest) == {"format", "version", "framework", "platform",
                "architecture", "minimum_macos", "sources", "resources", "trusted_files"}, "MANIFEST_INVALID")
        require(manifest["format"] == 1 and type(manifest["format"]) is int
                and manifest["version"] == VERSION and manifest["framework"] == {"version": upstream["version"], "commit": upstream["commit"]}
                and manifest["platform"] == "darwin" and manifest["architecture"] == architecture
                and manifest["minimum_macos"] == upstream["minimum_macos"], "MANIFEST_METADATA_MISMATCH")
        macos_version(upstream["minimum_macos"])
        require(manifest["sources"] == source_hashes(source_root), "SOURCE_DIGEST_MISMATCH")
        require(manifest["resources"] == resource_inventory(resources), "RESOURCE_DIGEST_MISMATCH")
        info = plistlib.loads((bundle / "Contents/Info.plist").read_bytes())
        require(info.get("CFBundleIdentifier") == "local.linuxservermanager.desktop"
                and info.get("CFBundleShortVersionString") == VERSION and info.get("CFBundleVersion") == VERSION
                and info.get("LSMinimumSystemVersion") == upstream["minimum_macos"]
                and info.get("CFBundleDisplayName") == APP_NAME + " v" + VERSION, "APP_METADATA_MISMATCH")
        executable = info.get("CFBundleExecutable")
        require(isinstance(executable, str) and executable and "/" not in executable and "\\" not in executable
                and (bundle / "Contents/MacOS" / executable).is_file()
                and os.access(bundle / "Contents/MacOS" / executable, os.X_OK), "APP_EXECUTABLE_INVALID")
        files = audit_tree(bundle, manifest["trusted_files"], source_root)
        entries = audit_asar(resources, upstream, manifest["trusted_files"], architecture, source_root)
        require((resources / "plugin-runtime/node").is_file() and (resources / "plugin-runtime/termix-plugin-jail").is_file(),
                "PLUGIN_RUNTIME_MISSING")
        require(all((resources / name).is_file() for name in
                    ("TERMIX-LICENSE", "ELECTRON-LICENSE", "ELECTRON-LICENSES.chromium.html")), "LICENSE_MISSING")
        native, signing = audit_native(bundle, architecture, upstream["minimum_macos"])
        audit_broker(resources, architecture)
        try:
            audit_archive(release, Path(archive), Path(checksum))
        except Exception:
            raise ReleaseAuditError("ARCHIVE_CHECK_FAILED") from None
        return {"release_audit_passed": True, "version": VERSION, "framework_version": upstream["version"],
                "architecture": architecture, "files_checked": files, "asar_entries_checked": entries,
                "macho_files_checked": native, "source_matches": True, "resource_matches": True,
                "signatures_valid": True, "signing_mode": signing, "notarization_verified": False,
                "broker_self_check": True, "archive_matches_delivery": True, "sha256_valid": True}
    except ReleaseAuditError:
        raise
    except Exception:
        raise ReleaseAuditError("RELEASE_AUDIT_FAILED") from None


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise ReleaseAuditError("ARGUMENTS_INVALID")


def main(argv=None):
    try:
        parser = _Parser(description="只读验收独立 Termix 安装包；不启动窗口或读取用户档案")
        parser.add_argument("--release-dir", type=Path, required=True)
        parser.add_argument("--archive", type=Path, required=True)
        parser.add_argument("--checksum", type=Path)
        parser.add_argument("--architecture", choices=ARCHITECTURES, required=True)
        args = parser.parse_args(argv)
        result = audit(args.release_dir, args.archive, args.checksum or args.archive.with_suffix(".sha256"), args.architecture)
    except ReleaseAuditError as error:
        print(json.dumps({"release_audit_passed": False, "code": error.code}))
        return 1
    except Exception:
        print(json.dumps({"release_audit_passed": False, "code": "RELEASE_AUDIT_FAILED"}))
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

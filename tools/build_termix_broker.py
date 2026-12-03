"""Freeze the standalone application's headless Python business service."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))
from linux_manager import VERSION


def payload_files(base=BASE):
    files = sorted((base / "linux_manager").glob("*.py"))
    files.append(base / "linux_manager/resources/requirements-certbot.lock")
    return {file.relative_to(base).as_posix(): file for file in files if file.is_file() and not file.is_symlink()}


def collect_licenses(python, bundle):
    script = '''import importlib.metadata as m,os,shutil,sys
from pathlib import Path
target=Path(sys.argv[1]);target.mkdir(parents=True,exist_ok=True)
for name in ('pyinstaller','truststore','segno'):
    dist=m.distribution(name);files=[f for f in dist.files or [] if 'licenses' in f.parts]
    if not files: raise RuntimeError('license missing')
    for file in files:
        source=Path(dist.locate_file(file))
        if source.is_file():
            folder=target/name;folder.mkdir(exist_ok=True);shutil.copy2(source,folder/source.name)
roots=(Path(os.__file__).parent,Path(os.__file__).parent.parent,Path(sys.base_prefix))
source=next((root/name for root in roots for name in ('LICENSE.txt','LICENSE') if (root/name).is_file()),None)
if source is None: raise RuntimeError('Python license missing')
shutil.copy2(source,target/'PYTHON-LICENSE.txt')
'''
    result = subprocess.run([str(python), "-I", "-c", script, str(Path(bundle) / "licenses")],
                            capture_output=True, text=True)
    if result.returncode:
        raise RuntimeError("BROKER_LICENSES_MISSING")


def build(python, output, architecture="arm64"):
    if architecture != "arm64":
        raise ValueError("BROKER_ARCH_UNSUPPORTED")
    if platform.system() != "Darwin":
        raise ValueError("BROKER_MACOS_REQUIRED")
    architectures = subprocess.run(["/usr/bin/lipo", "-archs", str(python)],
                                   capture_output=True, text=True, timeout=10)
    if architectures.returncode or "arm64" not in architectures.stdout.split():
        raise ValueError("BROKER_ARM64_PYTHON_REQUIRED")
    output = Path(output).absolute()
    if output.exists() or output.is_symlink():
        raise ValueError("BROKER_OUTPUT_EXISTS")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="lm-broker-build-", dir="/private/tmp") as temporary:
        work = Path(temporary)
        source = work / "source"
        source.mkdir()
        for name, file in payload_files().items():
            target = source / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(file, target)
        shutil.copy2(BASE / "tools/packaged_bridge_entry.py", source / "packaged_bridge_entry.py")
        command = [str(python), "-m", "PyInstaller", "--noconfirm", "--clean", "--onedir", "--console",
                   "--target-arch", architecture, "--name", "local-broker",
                   "--exclude-module", "tkinter", "--exclude-module", "_tkinter",
                   "--exclude-module", "linux_manager.gui", "--exclude-module", "linux_manager.external_projects_gui",
                   "--hidden-import", "truststore", "--add-data", "linux_manager:linux_manager",
                   "--distpath", str(work / "dist"), "--workpath", str(work / "build"),
                   "packaged_bridge_entry.py"]
        log = BASE / "dist/release/broker-build.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        with log.open("w") as stream:
            os.fchmod(stream.fileno(), 0o600)
            child = subprocess.run(command, cwd=source, stdout=stream, stderr=subprocess.STDOUT)
        if child.returncode:
            raise RuntimeError("BROKER_BUILD_FAILED")
        bundle = work / "dist/local-broker"
        collect_licenses(python, bundle)
        check = subprocess.run(["/usr/bin/arch", "-arm64", str(bundle / "local-broker"), "--self-check"],
                               capture_output=True, text=True, timeout=30)
        packet = json.loads(check.stdout)
        if check.returncode or packet.get("ok") is not True or packet.get("version") != VERSION:
            raise RuntimeError("BROKER_SELF_CHECK_FAILED")
        manifest = {"version": VERSION, "architecture": architecture,
                    "sources": {name: hashlib.sha256(file.read_bytes()).hexdigest() for name, file in payload_files().items()}}
        (bundle / "broker-manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
        shutil.copytree(bundle, output, symlinks=True)
    return manifest


def main():
    parser = argparse.ArgumentParser(description="构建正式Termix应用的独立Python业务服务，不读取本机档案")
    parser.add_argument("--python", type=Path, default=Path(sys.executable))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--target-arch", choices=["arm64"], default="arm64")
    args = parser.parse_args()
    try:
        result = build(args.python, args.output, args.target_arch)
        print(json.dumps({"ok": True, "version": result["version"], "architecture": result["architecture"]}))
        return 0
    except Exception:
        print(json.dumps({"ok": False, "code": "BROKER_BUILD_FAILED"}))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

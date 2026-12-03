"""Measure local credential-helper overhead with synthetic credentials only.

The RPC case exercises SSH.call with an in-process fake SSH result. It runs the
real helper over a private Unix socket, but never starts ssh or contacts a host.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import statistics
import subprocess
import sys
import tempfile
import time
from unittest import mock

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

from linux_manager import transport
from linux_manager.models import Connection
from tools.benchmark_desktop_state import bounded_rounds

SECRET = "fixture-askpass-password-not-real"
CASES = ("idle", "helper", "simulated_rpc", "simulated_reused_rpc")
RUN = subprocess.run


def helper(environment):
    result = RUN([environment["SSH_ASKPASS"]], capture_output=True, timeout=5,
                 env={"PATH": "/usr/bin:/bin", "LM_ASKPASS_SOCKET": environment["LM_ASKPASS_SOCKET"]})
    if result.returncode or result.stdout != (SECRET + "\n").encode():
        raise ValueError("HELPER_CONTRACT_CHANGED")


def sample(kind, implementation=transport.Askpass):
    if kind not in CASES:
        raise ValueError("UNKNOWN_BENCHMARK_CASE")
    instances = []
    close_times = []

    class TrackedAskpass(implementation):
        def __enter__(self):
            instances.append(self)
            return super().__enter__()

        def __exit__(self, *args):
            started = time.perf_counter_ns()
            try:
                return super().__exit__(*args)
            finally:
                close_times.append((time.perf_counter_ns() - started) / 1e6)

    class FixtureSSH(transport.SSH):
        def trusted(self):
            return True

    def fake_ssh(arguments, **options):
        if arguments[0] != "ssh":
            raise ValueError("UNEXPECTED_SUBPROCESS")
        if kind == "simulated_rpc":
            helper(options["env"])
        return subprocess.CompletedProcess(arguments, 0,
            'LM_RESULT:{"ok":true,"data":{"fixture":true}}\n', "")

    with tempfile.TemporaryDirectory(prefix="lm-askpass-benchmark-") as folder:
        directory = Path(folder)
        connection = FixtureSSH(Connection(host="fixture.invalid", username="fixture", password=SECRET), directory,
                                control_path=directory / "fixture-control" if kind == "simulated_reused_rpc" else None)
        started = time.perf_counter_ns()
        if kind in {"simulated_rpc", "simulated_reused_rpc"}:
            with mock.patch.object(transport, "Askpass", TrackedAskpass), \
                 mock.patch.object(transport.subprocess, "run", side_effect=fake_ssh):
                if connection.call({"action": "fixture-read"}) != {"fixture": True}:
                    raise ValueError("RPC_CONTRACT_CHANGED")
        else:
            with TrackedAskpass(directory, SECRET) as environment:
                if kind == "helper":
                    helper(environment)
        total_ms = (time.perf_counter_ns() - started) / 1e6
        clean = all(not item.thread.is_alive() and item.secret == ""
                    and not Path(item.socket_directory.name).exists() for item in instances)
        if not clean or len(instances) != 1 or len(close_times) != 1:
            raise ValueError("HELPER_CLEANUP_INCOMPLETE")
    return {"total_ms": total_ms, "close_ms": close_times[0]}


def statistics_of(values):
    ordered = sorted(values)
    return {"median_ms": round(statistics.median(ordered), 4),
            "p95_ms": round(ordered[math.ceil(len(ordered) * .95) - 1], 4),
            "max_ms": round(ordered[-1], 4), "samples": len(ordered)}


def benchmark(rounds):
    result = {}
    for kind in CASES:
        for _ in range(2):
            sample(kind)
        samples = [sample(kind) for _ in range(rounds)]
        result[kind] = {key: statistics_of([item[key] for item in samples])
                        for key in ("total_ms", "close_ms")}
    return {"ok": True, "conditions": {"rounds": rounds, "warmups": 2, "synthetic_credentials": True,
            "real_credential_helper": True, "real_ssh_or_network": False, "cleanup_verified_each_sample": True},
            "cases": result}


def main():
    parser = argparse.ArgumentParser(description="隔离合成凭据的本机辅助器和模拟RPC耗时，不启动SSH")
    parser.add_argument("--rounds", type=bounded_rounds, default=21)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = benchmark(args.rounds)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print(json.dumps({"ok": False, "code": "LOCAL_HELPER_BENCHMARK_FAILED"}))
        raise SystemExit(1) from None

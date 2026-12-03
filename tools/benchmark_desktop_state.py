"""Measure synthetic status generation and JSON encoding, without desktop or SSH.

The baseline is the retained full tasks.state API; the optimized variant asks
for its summary. Both use the same completed job, alternating warm samples.
Fixtures reproduce terminal progress with nested result/events and the final
inspect report. They are representative inputs, not observed production sizes.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
import statistics
import sys
import tempfile
import time
import tracemalloc

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

from linux_manager.desktop_service import LocalService
from linux_manager.models import Connection, Store


class MemoryVault:
    def __init__(self):
        self.values = {}

    def get(self, identifier):
        return self.values.get(identifier, {}).copy()

    def put(self, identifier, values):
        self.values[identifier] = values.copy()

    def delete(self, identifier):
        self.values.pop(identifier, None)


def bounded_rounds(value):
    try:
        number = int(value)
    except ValueError:
        raise argparse.ArgumentTypeError("rounds must be an integer from 3 to 101") from None
    if not 3 <= number <= 101:
        raise argparse.ArgumentTypeError("rounds must be an integer from 3 to 101")
    return number


def sample(service, params):
    started = time.perf_counter_ns()
    state = service.dispatch("tasks.state", params)
    body = json.dumps({"ok": True, "result": state}, ensure_ascii=False, allow_nan=False).encode()
    return (time.perf_counter_ns() - started) / 1e6, len(body)


def measure(service, profile_id, *, projects, events, nested_result, rounds):
    report = {"projects": [
        {"id": f"external:systemd:fixture-{index}.service", "name": f"fixture-{index}", "state": "active",
         "information": {"rows": [[f"field-{field}", f"fixture metadata {index}-{field} " + "x" * 120]
                                    for field in range(10)]}}
        for index in range(projects)]}
    status = {"id": "a" * 24, "operation": "updates", "state": "succeeded", "progress": 100,
              "message": "fixture completed",
              "result": {"details": report} if nested_result else {"verified": "fixture-verified"},
              "events": [{"time": "2026-12-02T12:00:00", "message": f"fixture event {index} " + "x" * 120}
                         for index in range(events)]}
    service._active_job = "fixture-job"
    service._jobs["fixture-job"] = {
        "job_id": "fixture-job", "profile_id": profile_id, "operation": "updates", "state": "succeeded",
        "progress": service.public(status),
        "result": service.public({"status": status, "profile": {"id": profile_id}, "report": report})}
    variants = (("full", {}), ("summary", {"summary": True}))
    for _ in range(5):
        for _, params in variants:
            sample(service, params)
    timings = {name: [] for name, _ in variants}
    sizes = {}
    for _ in range(rounds):
        for name, params in variants:
            elapsed, size = sample(service, params)
            timings[name].append(elapsed)
            sizes[name] = size
    result = {}
    for name, params in variants:
        tracemalloc.start()
        try:
            sample(service, params)
            _, peak = tracemalloc.get_traced_memory()
        finally:
            tracemalloc.stop()
        durations = sorted(timings[name])
        result[name] = {"median_ms": round(statistics.median(durations), 5),
                        "p95_ms": round(durations[math.ceil(rounds * 0.95) - 1], 5),
                        "max_ms": round(durations[-1], 5), "response_bytes": sizes[name],
                        "peak_allocated_bytes": peak, "samples": rounds}
    result["median_speedup"] = round(statistics.median(timings["full"]) / statistics.median(timings["summary"]), 2)
    result["payload_reduction_percent"] = round((1 - sizes["summary"] / sizes["full"]) * 100, 3)
    return result


def main():
    parser = argparse.ArgumentParser(description="使用隔离合成数据比较完整状态与轻摘要，不启动桌面或连接服务器")
    parser.add_argument("--rounds", type=bounded_rounds, default=31, help="每种状态的交替测量轮数，3–101；默认 31")
    args = parser.parse_args()
    profiles = [Connection(identifier=f"{index:016x}", label=f"fixture server {index}",
                           host="fixture.invalid", username="fixture", remember=False) for index in range(10)]
    with tempfile.TemporaryDirectory(prefix="linux-manager-state-benchmark-") as folder:
        store = Store(Path(folder), MemoryVault())
        store.save(profiles)
        service = LocalService(store=store)
        service._secret_values = {f"fixture-secret-{index:03d}-not-real" for index in range(32)}
        try:
            result = {
                "ok": True,
                "conditions": {"python_major": sys.version_info.major, "python_minor": sys.version_info.minor,
                               "profiles": 10, "metadata_rows_per_project": 10, "synthetic_secrets": 32,
                               "warmup_pairs": 5, "samples_per_variant": args.rounds,
                               "isolated_store": True, "memory_vault": True, "production_payloads_used": False,
                               "includes_json_broker_envelope": True, "includes_http_or_desktop": False},
                "ordinary_5_projects_20_events": measure(service, profiles[0].identifier, projects=5, events=20,
                                                        nested_result=False, rounds=args.rounds),
                "larger_100_projects_120_events_nested_result": measure(service, profiles[0].identifier, projects=100,
                                                                       events=120, nested_result=True, rounds=args.rounds),
            }
        finally:
            service.close()
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print(json.dumps({"ok": False, "code": "SYNTHETIC_BENCHMARK_FAILED"}))
        raise SystemExit(1) from None

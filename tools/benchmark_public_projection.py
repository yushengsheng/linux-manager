"""Compare identical synthetic public responses before and after a source change.

Save the unmodified run with --output, then pass it to --baseline after editing.
This measures full public responses and JSON encoding, never full vs summary.
"""
from __future__ import annotations

from dataclasses import asdict
import hashlib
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
from tools.benchmark_desktop_state import MemoryVault, bounded_rounds


def encoded(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True,
                      default=asdict).encode()


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def catalog(count):
    return {"projects": [{"id": f"external:systemd:fixture-{index}.service", "name": f"fixture-{index}",
                          "state": "active", "information": {"rows": [
                              [f"field-{field}", f"fixture metadata {index}-{field} " + "x" * 120]
                              for field in range(10)]}} for index in range(count)]}


def fixtures(profile):
    cases = {}
    for count, events in ((5, 20), (100, 120)):
        report = catalog(count)
        status = {"id": "a" * 24, "operation": "updates", "state": "succeeded", "progress": 100,
                  "message": "fixture completed", "result": {"details": report},
                  "events": [{"time": "2026-12-02T12:00:00", "message": "fixture event " + "x" * 120}
                             for _ in range(events)]}
        job = {"job_id": "fixture-job", "profile_id": profile.identifier, "operation": "updates",
               "state": "succeeded", "progress": status,
               "result": {"status": status, "profile": {"id": profile.identifier}, "report": report}}
        cases[f"catalog_{count}_projects"] = ("public", report)
        cases[f"full_state_{count}_projects_{events}_events"] = ("state", job)
    secret = "fixture-late-credential-not-real"
    cases["contract"] = ("public", {
        "early": secret, "late": {"password": secret}, "rows": [("备注", secret), ("管理密码", secret)],
        "connection": profile, "safe_url": "https://fixture.invalid/docs?view=public",
        "authorization": "Bearer fixture-bearer-not-real", "node": "vless://fixture-node@fixture.invalid",
        "privateKey": "fixture-private-key-not-real", "future_secret": "fixture-future-secret-not-real",
        "project_details": {"reality": {"service": "reality", "installed": True, "port": 443,
                                         "uuid": "fixture-node-id", "public_key": "fixture-public-key"}},
        "project_information": {"service": "xui", "data": {"service": "xui", "inbounds": [
            {"port": 443, "protocol": "vless", "settings": {"clients": [{"id": "fixture-client-id"}]}}]},
                                "rows": [["备注", "fixture-client-id"]]}})
    return cases


def measure(service, operation, value, rounds):
    if operation in {"state", "summary"}:
        service._active_job = "fixture-job"
        service._jobs["fixture-job"] = value
        read = lambda: service.dispatch("tasks.state", {"summary": True} if operation == "summary" else {})
    else:
        read = lambda: service.public(value)

    def sample():
        started = time.perf_counter_ns()
        body = encoded({"ok": True, "result": read()})
        return (time.perf_counter_ns() - started) / 1e6, body

    for _ in range(5):
        sample()
    durations = []
    for _ in range(rounds):
        elapsed, body = sample()
        durations.append(elapsed)
    tracemalloc.start()
    try:
        sample()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    durations.sort()
    return {"input_sha256": digest(value), "output_sha256": hashlib.sha256(body).hexdigest(),
            "response_bytes": len(body), "median_ms": round(statistics.median(durations), 5),
            "p95_ms": round(durations[math.ceil(rounds * .95) - 1], 5), "max_ms": round(durations[-1], 5),
            "peak_allocated_bytes": peak}


def benchmark(rounds, *, include_summary=False):
    profile = Connection(identifier="a" * 16, label="fixture server", host="fixture.invalid", username="fixture", remember=False)
    with tempfile.TemporaryDirectory(prefix="lm-public-benchmark-") as folder:
        store = Store(Path(folder), MemoryVault())
        store.save([profile])
        service = LocalService(store=store)
        try:
            service._remember_secrets([{"password": f"fixture-secret-{index:03d}-not-real"} for index in range(32)])
            inputs = fixtures(profile)
            if include_summary:
                inputs["small_summary"] = ("summary", inputs["full_state_100_projects_120_events"][1])
            cases = {name: measure(service, operation, value, rounds)
                     for name, (operation, value) in inputs.items()}
        finally:
            service.close()
    conditions = {"python": list(sys.version_info[:3]), "rounds": rounds, "warmups": 5, "synthetic_secrets": 32,
                  "includes_json_broker_envelope": True, "includes_http_or_desktop": False, "production_payloads_used": False}
    if include_summary:
        conditions["include_summary"] = True
    return {"format": 1, "source_sha256": hashlib.sha256((BASE / "linux_manager/desktop_service.py").read_bytes()).hexdigest(),
            "conditions": conditions, "cases": cases}


def main():
    import argparse
    parser = argparse.ArgumentParser(description="同输入完整公开响应前后对比；只用隔离合成档案")
    parser.add_argument("--rounds", type=bounded_rounds, default=31)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--include-summary", action="store_true", help="附加小摘要自身的前后对比；不与完整响应混比")
    args = parser.parse_args()
    result = benchmark(args.rounds, include_summary=args.include_summary)
    if args.baseline:
        baseline = json.loads(args.baseline.read_text())
        if baseline["format"] != result["format"] or baseline["conditions"] != result["conditions"] or set(baseline["cases"]) != set(result["cases"]):
            raise ValueError("baseline conditions differ")
        result["comparison"] = {}
        for name, after in result["cases"].items():
            before = baseline["cases"][name]
            if before["input_sha256"] != after["input_sha256"] or before["output_sha256"] != after["output_sha256"]:
                raise ValueError("baseline input or output differs")
            result["comparison"][name] = {"input_and_output_equal": True,
                "median_speedup": round(before["median_ms"] / after["median_ms"], 3),
                "p95_speedup": round(before["p95_ms"] / after["p95_ms"], 3)}
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_bytes(encoded(result) + b"\n")
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print(json.dumps({"ok": False, "code": "SYNTHETIC_PUBLIC_BENCHMARK_FAILED"}))
        raise SystemExit(1) from None

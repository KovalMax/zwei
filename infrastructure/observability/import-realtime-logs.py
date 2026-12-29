#!/usr/bin/env python3
"""Import a bounded snapshot of local Realtime call logs into the local Collector."""

import datetime
import json
import re
import subprocess
import sys
from urllib.request import Request, urlopen


EVENT = re.compile(r"group\.call\.(?:start|discover|join|leave|end|presenter\.(?:start|stop))")
SUPPORT_REF = re.compile(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
OUTCOMES = ("accepted", "rejected", "failed")
DISCONNECT_OUTCOMES = ("participant_removed", "room_ended")


def record_from_line(line):
    try:
        entry = json.loads(line)
    except ValueError:
        return None
    if not isinstance(entry, dict):
        return None
    event, ref, outcome = (entry.get(key) for key in ("command", "support_ref", "outcome"))
    if not isinstance(ref, str) or not SUPPORT_REF.fullmatch(ref):
        return None
    if (
        entry.get("msg") == "group call room cleanup after websocket disconnect"
        and entry.get("source") == "disconnect"
        and outcome in DISCONNECT_OUTCOMES
    ):
        event = "group.call.disconnect"
    elif not isinstance(event, str) or not EVENT.fullmatch(event) or outcome not in OUTCOMES:
        return None
    try:
        raw_time = re.sub(r"(\.\d{6})\d+", r"\1", entry["time"])
        timestamp = datetime.datetime.fromisoformat(raw_time.replace("Z", "+00:00"))
        if timestamp.tzinfo is None:
            return None
        unix_nano = int(timestamp.timestamp() * 1_000_000_000)
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError):
        return None
    return {
        "timeUnixNano": str(unix_nano),
        "attributes": [
            {"key": key, "value": {"stringValue": value}}
            for key, value in (("event.name", event), ("support_ref", ref), ("outcome", outcome))
        ],
    }


def main():
    if sys.argv[1:] not in ([], ["--stdin"]):
        raise SystemExit("Usage: import-realtime-logs.py [--stdin]")
    if sys.argv[1:]:
        logs = sys.stdin.buffer.read(2 * 1024 * 1024 + 1)
        if len(logs) > 2 * 1024 * 1024:
            raise SystemExit("Realtime log snapshot exceeds 2 MiB")
    else:
        logs = local_logs()
    records = [record for line in logs.splitlines() if (record := record_from_line(line))]
    send(records)
    print(f"Imported {len(records)} Realtime call records into the local Collector.")


def local_logs():
    return subprocess.check_output(
        ["docker", "logs", "--since", "2h", "--tail", "1000", "zwei-realtime-1"],
        stderr=subprocess.STDOUT,
        timeout=15,
    )


def send(records):
    for offset in range(0, len(records), 100):
        payload = {"resourceLogs": [{"scopeLogs": [{"logRecords": records[offset:offset + 100]}]}]}
        request = Request(
            "http://127.0.0.1:4318/v1/logs",
            data=json.dumps(payload).encode(),
            headers={"Content-Type": "application/json"},
        )
        with urlopen(request, timeout=5) as response:
            result = json.load(response)
        if result.get("partialSuccess", {}).get("rejectedLogRecords"):
            raise SystemExit("Collector rejected part of the batch")


if __name__ == "__main__":
    main()

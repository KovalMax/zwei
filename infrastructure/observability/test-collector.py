#!/usr/bin/env python3
"""Verify the running local Collector's log filtering and redaction."""

import json
from pathlib import Path
from urllib.request import Request, urlopen
from uuid import uuid4


def attributes(**values):
    return [{"key": key, "value": {"stringValue": value}} for key, value in values.items()]


def main():
    support_ref = str(uuid4())
    dropped_ref = str(uuid4())
    sentinel = f"private-{uuid4()}"
    records = [
        {
            "body": {"stringValue": sentinel},
            "attributes": attributes(
                **{"event.name": "group.call.join", "support_ref": support_ref,
                   "outcome": "accepted", "authorization": sentinel}
            ),
        },
        {
            "attributes": attributes(
                **{"event.name": "unrecognized.event", "support_ref": dropped_ref,
                   "outcome": "accepted"}
            ),
        },
    ]
    payload = {"resourceLogs": [{
        "resource": {"attributes": attributes(private=sentinel)},
        "scopeLogs": [{"scope": {"name": sentinel}, "logRecords": records}],
    }]}
    request = Request(
        "http://127.0.0.1:4318/v1/logs",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urlopen(request, timeout=5) as response:
        result = json.load(response)
    if result.get("partialSuccess", {}).get("rejectedLogRecords"):
        raise SystemExit("Collector rejected the test request")

    directory = Path(__file__).with_name("collector-data")
    logs = "\n".join(path.read_text() for path in directory.glob("realtime*.jsonl"))
    if support_ref not in logs:
        raise SystemExit("Collector did not retain the support reference")
    if sentinel in logs or dropped_ref in logs:
        raise SystemExit("Collector exported private fields or an unrecognized event")
    print("Collector retained the support reference and dropped private fields and unknown events")


if __name__ == "__main__":
    main()

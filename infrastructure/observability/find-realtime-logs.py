#!/usr/bin/env python3
"""Find a call's events across the local Collector's retained files."""

import argparse
import json
from pathlib import Path
from uuid import UUID


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("support_ref", type=UUID)
    args = parser.parse_args()
    directory = Path(__file__).with_name("collector-data")
    if not directory.is_dir():
        parser.exit(1, "Local Collector data directory does not exist\n")
    events = []
    for path in directory.glob("realtime*.jsonl"):
        with path.open() as logs:
            for line in logs:
                try:
                    payload = json.loads(line)
                except json.JSONDecodeError:
                    if not line.endswith("\n"):
                        continue  # The Collector may still be writing this record.
                    raise
                for resource in payload.get("resourceLogs", []):
                    for scope in resource.get("scopeLogs", []):
                        for record in scope.get("logRecords", []):
                            attributes = {
                                item["key"]: item["value"]["stringValue"]
                                for item in record.get("attributes", [])
                            }
                            if attributes.get("support_ref", "").lower() == str(args.support_ref):
                                events.append({"time_unix_nano": record.get("timeUnixNano", "0"), **attributes})
    for event in sorted(events, key=lambda event: int(event["time_unix_nano"])):
        print(json.dumps(event))


if __name__ == "__main__":
    main()

"""Local-only incident archive and release/health dashboard. No network listener."""
import argparse
import collections
import datetime as dt
import json
import os
import re
import sqlite3
import subprocess
import sys
import time


SERVICES = {"auth": "zwei-auth-1", "chat": "zwei-chat-1", "realtime": "zwei-realtime-1",
            "edge": "core-router-traefik-1"}
EVENTS = {"http request", "client diagnostic", "cookie recovery", "websocket command rejected",
          "websocket message received", "websocket read failed", "http server started",
          "group call command accepted", "group call discovered"}
UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
CODE = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
ROUTE = re.compile(r"(?:[A-Z]+ )?/api/(?:auth|chat|admin)/[a-zA-Z/0-9{}_-]{1,120}")
DAY = 86400


def project(service, row):
    """Drop unrecognized events and fields before any persistence."""
    if not isinstance(row, dict):
        return None
    result = {}
    if service == "edge":
        router = row.get("RouterName")
        if not isinstance(router, str) or not re.fullmatch(r"zwei-[a-z-]+@(?:file|docker)", router):
            return None
        result.update(msg="edge request", router=router)
        for source, field in (("DownstreamStatus", "status"), ("OriginStatus", "upstream_status"),
                              ("Duration", "duration_ns"), ("OriginDuration", "upstream_ns")):
            if type(row.get(source)) is int:
                result[field] = row[source]
        ref = row.get("downstream_X-Request-Id")
        if isinstance(ref, str) and UUID.fullmatch(ref):
            result["request_id"] = ref
        return result
    if row.get("service") != service or not isinstance(row.get("msg"), str) or row["msg"] not in EVENTS:
        return None
    result["msg"] = row["msg"]
    for key in ("level", "reason", "method", "flow", "outcome", "browser_family", "mode", "command",
                "release", "build", "fingerprint"):
        if isinstance(row.get(key), str) and CODE.fullmatch(row[key]):
            result[key] = row[key]
    for key in ("connection_ref", "request_id", "related_request_id", "attempt_id", "page_ref",
                "operation_ref", "support_ref"):
        if isinstance(row.get(key), str) and UUID.fullmatch(row[key]):
            result[key] = row[key]
    if isinstance(row.get("route"), str) and ROUTE.fullmatch(row["route"]):
        result["route"] = row["route"]
    for key in ("status", "http_status", "elapsed_ms", "duration_ms", "close_code", "lifetime_ms",
                "offline", "suppressed", "cookie_count_bucket", "header_bytes_bucket"):
        if type(row.get(key)) in (int, float, bool):
            result[key] = row[key]
    if isinstance(row.get("network"), dict):
        result["network"] = {k: v for k, v in row["network"].items()
                             if k in ("worker_controlled", "hidden", "online_age_ms", "resume_age_ms",
                                      "api_success_age_ms") and type(v) in (bool, int)}
        burst = row["network"].get("burst")
        if isinstance(burst, str) and UUID.fullmatch(burst):
            result["network"]["burst"] = burst
    if isinstance(row.get("trail"), list):
        result["trail"] = [s for s in row["trail"][:12] if isinstance(s, str) and re.fullmatch(r"[a-z_]{1,24}:\d{1,3}", s)]
    return result


def schema(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS events(ts INTEGER, service TEXT, stamp TEXT, body TEXT,
            PRIMARY KEY(service,stamp,body)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS by_time ON events(ts);
        CREATE TABLE IF NOT EXISTS alerts(name TEXT PRIMARY KEY, last INTEGER);
        CREATE TABLE IF NOT EXISTS cursors(service TEXT PRIMARY KEY, last INTEGER);
        CREATE TABLE IF NOT EXISTS daily(day INTEGER, service TEXT, release TEXT, counts TEXT,
            PRIMARY KEY(day,service,release));
        PRAGMA secure_delete=ON;
    """)


def collect(db, service, now):
    daily = collections.defaultdict(collections.Counter)
    previous = db.execute("SELECT last FROM cursors WHERE service=?", (service,)).fetchone()
    since = max(now - 3600, previous[0] - 2 if previous else now - 3600)
    command = ["docker", "logs", "--timestamps", "--since", str(since), "--until", str(now),
               "--tail", "50000", SERVICES[service]]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as proc:
        count = 0
        for line in proc.stdout:
            count += 1
            if len(line) > 16384:
                continue
            try:
                stamp, payload = line.decode().split(" ", 1)
                ts = int(dt.datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp())
                row = project(service, json.loads(payload))
            except (ValueError, OverflowError, RecursionError):
                continue
            if row:
                inserted = db.execute("INSERT OR IGNORE INTO events VALUES(?,?,?,?)",
                                      (ts, service, stamp, json.dumps(row, separators=(",", ":"))))
                if inserted.rowcount:
                    metric = "errors" if row.get("status", 0) >= 500 else row["msg"]
                    key = (ts // DAY, service, row.get("release", "-"))
                    daily[key][metric] += 1
        if proc.wait():
            raise RuntimeError("Docker logs unavailable: " + service)
        if count == 50000:
            print("Collection window truncated: " + service, file=sys.stderr)
    for key, counts in daily.items():
        old = db.execute("SELECT counts FROM daily WHERE day=? AND service=? AND release=?", key).fetchone()
        if old:
            counts.update(json.loads(old[0]))
        db.execute("INSERT OR REPLACE INTO daily VALUES(?,?,?,?)", (*key, json.dumps(counts)))
    db.execute("INSERT OR REPLACE INTO cursors VALUES(?,?)", (service, now))


def summary(db, since):
    totals = collections.defaultdict(collections.Counter)
    for service, body in db.execute("SELECT service,body FROM events WHERE ts>=?", (since,)):
        e = json.loads(body)
        counts = totals[service, e.get("release", "-"), e.get("build", "-")]
        name = e["msg"]
        counts[name] += 1
        if name in ("edge request", "http request"):
            if e.get("status") == 429:
                counts["rate_limited"] += 1
            if e.get("status", 0) >= 500:
                counts["5xx"] += 1
            if e.get("route") == "/api/auth/client-diagnostics":
                counts["intake"] += 1
                if e.get("status", 0) >= 400:
                    counts["intake_error"] += 1
        if name == "client diagnostic":
            counts[e.get("outcome", "unknown")] += 1
            counts["suppressed"] += e.get("suppressed", 0)
            if e.get("http_status") == 504:
                counts["client_504"] += 1
        if name == "websocket command rejected":
            counts["reject:" + e.get("reason", "unknown")] += 1
    return totals


def alerts(db, now):
    for (service, release, build), counts in summary(db, now - 300).items():
        http = counts["http request"] + counts["edge request"]
        rules = {"5xx": counts["5xx"] >= max(5, http * .05),
                 "rate_limited": counts["rate_limited"] >= 5,
                 "ws_rejections": counts["websocket command rejected"] >= max(10, counts["websocket message received"] * .1),
                 "intake_error": counts["intake_error"] >= 3, "client_504": counts["client_504"] >= 5,
                 "runtime": counts["unexpected_error"] + counts["bootstrap_failed"] >= 3,
                 "limiter_unavailable": counts["reject:limiter_unavailable"] > 0}
        for reason, active in rules.items():
            name = "/".join((service, release, build, reason))
            previous = db.execute("SELECT last FROM alerts WHERE name=?", (name,)).fetchone()
            if active and (not previous or now - previous[0] >= 1800):
                db.execute("INSERT OR REPLACE INTO alerts VALUES(?,?)", (name, now))
                yield name


def prune(db, now):
    db.execute("DELETE FROM daily WHERE day<?", (now // DAY - 29,))
    db.execute("DELETE FROM events WHERE ts<?", (now - 14 * DAY,))
    db.execute("DELETE FROM alerts WHERE last<?", (now - DAY,))
    # Keep extra space for SQLite journals. Free pages are reused on the next run.
    while True:
        pages = db.execute("PRAGMA page_count").fetchone()[0] - db.execute("PRAGMA freelist_count").fetchone()[0]
        if pages * db.execute("PRAGMA page_size").fetchone()[0] <= 384 * 1024**2:
            return
        if not db.execute("DELETE FROM events WHERE ts <= (SELECT min(ts) FROM events) + 300").rowcount:
            break


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("collect", "dashboard", "trace", "trends"))
    parser.add_argument("--db", default="/var/lib/zwei-observability/events.db")
    parser.add_argument("--hours", type=int, choices=range(1, 337), default=24, metavar="1..336")
    parser.add_argument("--ref")
    args = parser.parse_args()
    os.umask(0o077)
    now = int(time.time())
    since = now - args.hours * 3600
    with sqlite3.connect(args.db, timeout=10) as db:
        schema(db)
        if args.action == "collect":
            failed = False
            for service in SERVICES:
                try:
                    with db:
                        collect(db, service, now)
                except RuntimeError as err:
                    print(err, file=sys.stderr)
                    failed = True
            prune(db, now)
            for name in alerts(db, now):
                print("<3>Zwei alert (5m): " + name, file=sys.stderr)
            return int(failed)
        if args.action == "trends":
            for day, service, release, counts in db.execute("SELECT * FROM daily ORDER BY day DESC,service"):
                print(dt.date.fromordinal(dt.date(1970, 1, 1).toordinal() + day), service, release, counts)
        elif args.action == "dashboard":
            print("SERVICE / IMAGE DIGEST / CLIENT BUILD — last", args.hours, "hours")
            for key, counts in sorted(summary(db, since).items()):
                print(" / ".join(key), json.dumps(counts, sort_keys=True))
            for service, last in db.execute("SELECT service,last FROM cursors"):
                print(service, "collector age (seconds):", now - last)
            for name, last in db.execute("SELECT name,last FROM alerts WHERE last>=?", (since,)):
                print("alert", name, "seconds ago:", now - last)
        else:
            if not args.ref or not UUID.fullmatch(args.ref):
                parser.error("trace requires --ref UUID")
            for row in db.execute("SELECT stamp,service,body FROM events WHERE ts>=? AND instr(body,?) ORDER BY stamp LIMIT 500",
                                  (since, args.ref)):
                print(*row)
    return 0


if __name__ == "__main__":
    sys.exit(main())

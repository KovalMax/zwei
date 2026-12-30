import json
import sqlite3
import unittest
from unittest.mock import patch

from . import observability as obs


class ObservabilityTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        obs.schema(self.db)

    def test_group_call_trace_preserves_support_reference_without_identity(self):
        ref = "14d56f4c-0000-4000-8000-000000000001"
        event = obs.project("realtime", dict(service="realtime", msg="group call command accepted",
                                             support_ref=ref, command="group.call.start",
                                             actor_device_id="private", actor_user_id="private"))
        self.assertEqual(event, {"msg": "group call command accepted", "support_ref": ref,
                                 "command": "group.call.start"})

    def test_projection(self):
        private = {"url": "secret", "Authorization": "secret", "user_id": "secret",
                   "RequestPath": "/ws?ticket=secret", "request_X-Request-Id": "secret"}
        edge = obs.project("edge", dict(private, RouterName="zwei-auth@file", DownstreamStatus=504,
                                        OriginStatus=0, Duration=1200))
        self.assertNotIn("secret", json.dumps(edge))
        self.assertEqual(edge["upstream_status"], 0)
        self.assertIsNone(obs.project("edge", {"RouterName": "other@file"}))
        event = obs.project("auth", dict(private, service="auth", msg="client diagnostic",
                                         network={"hidden": False, "url": "secret"},
                                         trail=["send:2", "secret"], flow="pictures"))
        self.assertNotIn("secret", json.dumps(event))
        self.assertEqual(event["trail"], ["send:2"])

    def test_edge_throttling_alert_with_no_upstream_errors(self):
        now = 20 * obs.DAY
        for i in range(5):
            event = obs.project("edge", {"RouterName": "zwei-chat-api@file", "DownstreamStatus": 429,
                                         "OriginStatus": 0})
            self.db.execute("INSERT INTO events VALUES(?,?,?,?)", (now, "edge", str(i), json.dumps(event)))
        self.assertEqual(list(obs.alerts(self.db, now)), ["edge/-/-/rate_limited"])
        self.assertEqual(list(obs.alerts(self.db, now + 60)), [])

    def test_rolling_alert_and_retention(self):
        now = 20 * obs.DAY
        for i in range(10):
            event = {"msg": "websocket command rejected", "reason": "rate_limited", "release": "abc"}
            self.db.execute("INSERT INTO events VALUES(?,?,?,?)", (now, "realtime", str(i), json.dumps(event)))
        self.assertEqual(list(obs.alerts(self.db, now)), ["realtime/abc/-/ws_rejections"])
        self.assertEqual(list(obs.alerts(self.db, now + 60)), [])
        obs.prune(self.db, now + 15 * obs.DAY)
        self.assertFalse(obs.summary(self.db, 0))

    def test_collection_overlap_and_daily_counts(self):
        now = 20 * obs.DAY
        line = b'1970-01-21T00:00:00.000000123Z {"service":"auth","msg":"http request","status":503}\n'
        with patch.object(obs.subprocess, "Popen") as start:
            proc = start.return_value.__enter__.return_value
            proc.stdout = [line, b"not-json"]
            proc.wait.return_value = 0
            obs.collect(self.db, "auth", now + 1)
            obs.collect(self.db, "auth", now + 2)
        self.assertEqual(obs.summary(self.db, now)[("auth", "-", "-")]["5xx"], 1)
        obs.prune(self.db, now + 15 * obs.DAY)
        self.assertEqual(json.loads(self.db.execute("SELECT counts FROM daily").fetchone()[0]), {"errors": 1})
        obs.prune(self.db, now + 31 * obs.DAY)
        self.assertIsNone(self.db.execute("SELECT counts FROM daily").fetchone())

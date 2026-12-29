"""Unit tests for the operator's request metrics.

The module's promise is that a metric is a count, a class or a bucket — never a
traveller's value, an id or a caller-supplied string — that the table of labels
cannot grow past the routes the node has, and that a node which has answered
nothing reports no rate and no percentile rather than a zero.

Author: HugoXK. Python standard library only.
"""
import re
import threading
import unittest
from pathlib import Path

import metrics


class RouteLabelTests(unittest.TestCase):
    def test_a_route_is_named_by_its_own_words(self):
        for path in ("/api/state", "/api/admin/overview", "/api/tools/enable", "/api/circle/follows/request",
                     "/api/billing/provider/events", "/api/next/session-check", "/api/auth/github/start"):
            self.assertEqual(metrics.route_label(path), path, path)
        # The fourth word of a route is not part of its label.
        self.assertEqual(metrics.route_label("/api/session/identity/github/unlink"), "/api/session/identity/github")

    def test_an_id_or_a_caller_supplied_segment_never_reaches_the_label(self):
        workspace = "ws_" + "a" * 32
        self.assertEqual(metrics.route_label("/api/admin/workspaces/%s/suspend" % workspace), "/api/admin/workspaces")
        self.assertEqual(metrics.route_label("/api/workspaces/%s" % workspace), "/api/workspaces")
        self.assertEqual(metrics.route_label("/api/circle/follows/%s/accept" % workspace), "/api/circle/follows")
        self.assertEqual(metrics.route_label("/api/Mixed/Case"), "/api")
        self.assertEqual(metrics.route_label("/api/9lives"), "/api")
        self.assertEqual(metrics.route_label("/api/" + "x" * 400), "/api")
        # A word the node does not use on that route ends the label, even when
        # it is a word of another route.
        self.assertEqual(metrics.route_label("/api/nowhere"), "/api")
        self.assertEqual(metrics.route_label("/api/state/nowhere"), "/api/state")
        self.assertEqual(metrics.route_label("/api/workspaces/hugo"), "/api/workspaces")
        self.assertEqual(metrics.route_label("/api/session/state"), "/api/session")
        self.assertEqual(metrics.route_label("/api/admin/state"), "/api/admin")
        self.assertEqual(metrics.route_label("/api/state/state"), "/api/state")
        for path in ("/api/state?note=PRIVATE", "/api/state#PRIVATE", "/api/../api/state"):
            self.assertNotIn("PRIVATE", metrics.route_label(path))

    def test_probes_and_static_files(self):
        self.assertEqual(metrics.route_label("/healthz"), "/healthz")
        self.assertEqual(metrics.route_label("/readyz"), "/readyz")
        for path in ("/", "/index.html", "/next.html", "/healthz/extra", "/api", ""):
            self.assertIn(metrics.route_label(path), ("static", "/api"), path)

    def test_every_label_is_one_the_node_can_produce(self):
        for label in metrics.ROUTE_LABELS:
            self.assertEqual(metrics.route_label(label), label, label)
            self.assertLessEqual(len([part for part in label.split("/") if part]) - 1, metrics.MAX_SEGMENTS, label)
        produced = {metrics.route_label(path) for path in
                    ("", "/", "/index.html", "/healthz", "/readyz", "/api", "/api/state", "/api/nowhere",
                     "/api/workspaces/" + "ws_" + "0" * 32, "/api/session/identity/github/unlink")}
        self.assertLessEqual(produced, set(metrics.KNOWN_LABELS))
        self.assertEqual(metrics.KNOWN_LABELS - metrics.ROUTE_LABELS,
                         set(metrics.RESERVED) | set(metrics.PROBES))

    def test_every_route_the_node_serves_is_named(self):
        # The route literals of the service itself. A route that is not in the
        # tree is counted under its parent, so this fails when one is added.
        source = "".join(Path(__file__).with_name(name).read_text(encoding="utf-8")
                         for name in ("service.py", "github_auth.py"))
        literals = set(re.findall(r'"(/api/[^"]*)"', source))
        self.assertGreaterEqual(len(literals), 60)
        for literal in sorted(literals):
            node = metrics.ROUTES
            for word in [part for part in literal.split("/") if part][1:1 + metrics.MAX_SEGMENTS]:
                self.assertIn(word, node, "%s is not named by the metrics vocabulary" % literal)
                node = node[word]

    def test_status_classes(self):
        self.assertEqual(metrics.status_class(200), "2xx")
        self.assertEqual(metrics.status_class(302), "3xx")
        self.assertEqual(metrics.status_class(404), "4xx")
        self.assertEqual(metrics.status_class(503), "5xx")
        for value in (None, "x", 0, 99, 600):
            self.assertEqual(metrics.status_class(value), "other")


class MetricsTests(unittest.TestCase):
    def setUp(self):
        self.now = [1000.0]
        self.metrics = metrics.Metrics(clock=lambda: self.now[0])

    def test_a_node_that_answered_nothing_reports_no_rate_and_no_percentile(self):
        snapshot = self.metrics.snapshot()
        self.assertEqual(snapshot["requests"]["requests"], 0)
        self.assertIsNone(snapshot["requests"]["errorRate"])
        self.assertIsNone(snapshot["requests"]["p50Ms"])
        self.assertIsNone(snapshot["requests"]["p95Ms"])
        self.assertIsNone(snapshot["requests"]["maxMs"])
        self.assertEqual(snapshot["routes"], [])
        self.assertEqual(snapshot["uptimeSeconds"], 0.0)

    def test_counts_classes_and_the_error_rate_name_their_denominator(self):
        for status in (200, 200, 204, 302, 404, 404, 500, 503):
            self.metrics.record("/api/state", status, 12.0)
        row = self.metrics.snapshot()["routes"][0]
        self.assertEqual(row["route"], "/api/state")
        self.assertEqual(row["requests"], 8)
        self.assertEqual(row["byStatusClass"], {"2xx": 3, "3xx": 1, "4xx": 2, "5xx": 2, "other": 0})
        self.assertEqual(row["errors"], 2)
        self.assertEqual(self.metrics.snapshot()["requests"]["errorRate"], 0.25)

    def test_a_percentile_is_the_upper_bound_of_its_bucket(self):
        for _ in range(90):
            self.metrics.record("/api/state", 200, 40.0)     # the 50 ms bucket
        for _ in range(10):
            self.metrics.record("/api/state", 200, 220.0)    # the 250 ms bucket
        row = self.metrics.snapshot()["routes"][0]
        self.assertEqual(row["p50Ms"], 50)
        self.assertEqual(row["p95Ms"], 250)
        self.assertEqual(row["maxMs"], 220.0)
        self.assertEqual(row["meanMs"], 58.0)
        # A duration equal to a bound is inside that bucket.
        self.metrics.record("/api/session", 200, 300.0)
        self.assertEqual(self.metrics.snapshot()["api"]["p50Ms"], 50)

    def test_the_open_bucket_reports_the_largest_duration_observed(self):
        self.metrics.record("/api/state", 200, 9000.0)
        self.metrics.record("/api/state", 200, 12000.0)
        row = self.metrics.snapshot()["routes"][0]
        self.assertEqual(row["p95Ms"], 12000.0)
        self.assertEqual(row["maxMs"], 12000.0)

    def test_api_and_static_are_grouped_without_the_probes(self):
        self.metrics.record("/api/state", 200, 10.0)
        self.metrics.record("/api/state", 500, 30.0)
        self.metrics.record("static", 200, 5.0)
        self.metrics.record("/readyz", 200, 1.0)
        snapshot = self.metrics.snapshot()
        self.assertEqual(snapshot["api"]["requests"], 2)
        self.assertEqual(snapshot["api"]["errors"], 1)
        self.assertEqual(snapshot["api"]["errorRate"], 0.5)
        self.assertEqual(snapshot["static"]["requests"], 1)
        self.assertEqual(snapshot["static"]["errorRate"], 0.0)
        self.assertEqual(snapshot["requests"]["requests"], 4)
        self.assertEqual([row["route"] for row in snapshot["routes"]], ["/api/state", "/readyz", "static"])

    def test_a_label_outside_the_vocabulary_is_never_stored(self):
        foreign = ("PRIVATE_MARKER", "/api/" + "x" * 200, None, 7, "/api/状态", "/api/nowhere",
                   "/api/state/nowhere", ["/api/state"])
        for label in foreign:
            self.metrics.record(label, 200, 1.0)
        snapshot = self.metrics.snapshot()
        self.assertNotIn("PRIVATE_MARKER", repr(snapshot))
        self.assertEqual(snapshot["requests"]["requests"], len(foreign))
        self.assertEqual([row["route"] for row in snapshot["routes"]], ["other"])
        self.assertEqual(snapshot["overflow"], len(foreign))

    def test_the_table_cannot_grow_past_the_routes_the_node_has(self):
        for label in sorted(metrics.KNOWN_LABELS):
            self.metrics.record(label, 200, 1.0)
        for index in range(40):
            self.metrics.record("/api/route%d" % index, 200, 1.0)
        snapshot = self.metrics.snapshot()
        self.assertEqual(snapshot["labels"], len(metrics.KNOWN_LABELS))
        self.assertEqual(sorted(row["route"] for row in snapshot["routes"]), sorted(metrics.KNOWN_LABELS))
        self.assertEqual(snapshot["overflow"], 40)
        self.assertEqual(snapshot["requests"]["requests"], len(metrics.KNOWN_LABELS) + 40)
        self.assertGreaterEqual(len(metrics.KNOWN_LABELS), 80)

    def test_a_negative_or_unreadable_duration_is_counted_as_zero(self):
        self.metrics.record("/api/state", 200, -5.0)
        self.metrics.record("/api/state", 200, "fast")
        self.metrics.record("/api/state", 200, None)
        row = self.metrics.snapshot()["routes"][0]
        self.assertEqual(row["requests"], 3)
        self.assertEqual(row["maxMs"], 0.0)
        self.assertEqual(row["p95Ms"], 5)

    def test_uptime_follows_the_clock(self):
        self.now[0] = 1042.5
        self.assertEqual(self.metrics.snapshot()["uptimeSeconds"], 42.5)

    def test_concurrent_recording_loses_nothing(self):
        def work():
            for _ in range(500):
                self.metrics.record("/api/state", 200, 3.0)

        threads = [threading.Thread(target=work) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(self.metrics.snapshot()["requests"]["requests"], 4000)

    def test_the_snapshot_carries_only_the_documented_fields(self):
        self.metrics.record("/api/state", 200, 3.0)
        snapshot = self.metrics.snapshot()
        self.assertEqual(sorted(snapshot), ["api", "bucketsMs", "labels", "overflow", "requests", "routes",
                                            "static", "uptimeSeconds"])
        self.assertEqual(sorted(snapshot["requests"]),
                         ["byStatusClass", "errorRate", "errors", "maxMs", "meanMs", "p50Ms", "p95Ms", "requests"])
        self.assertEqual(sorted(snapshot["routes"][0]),
                         ["byStatusClass", "errors", "maxMs", "meanMs", "p50Ms", "p95Ms", "requests", "route"])
        self.assertEqual(snapshot["bucketsMs"], list(metrics.BUCKET_MS))


class IntervalTests(unittest.TestCase):
    """The interval a harvest takes: additive, aggregate-only, and separate
    from the counters since the process started."""

    def setUp(self):
        self.metrics = metrics.Metrics()

    def test_a_harvest_takes_the_interval_and_resets_it(self):
        for _ in range(3):
            self.metrics.record("/api/state", 200, 12.0)
        first = self.metrics.harvest()
        self.assertEqual(first["api"]["requests"], 3)
        self.assertEqual(first["total"]["requests"], 3)
        self.metrics.record("/api/state", 500, 30.0)
        second = self.metrics.harvest()
        self.assertEqual(second["api"]["requests"], 1)
        self.assertEqual(second["api"]["classes"]["5xx"], 1)
        # What the operator route answers is since the process started, and a
        # harvest does not touch it.
        self.assertEqual(self.metrics.snapshot()["requests"]["requests"], 4)
        self.assertEqual(self.metrics.snapshot()["api"]["errors"], 1)

    def test_the_interval_separates_the_api_group_from_the_whole_node(self):
        self.metrics.record("/api/state", 200, 1.0)
        self.metrics.record("static", 200, 1.0)
        self.metrics.record("/readyz", 200, 1.0)
        interval = self.metrics.harvest()
        self.assertEqual(interval["api"]["requests"], 1)
        self.assertEqual(interval["total"]["requests"], 3)
        self.assertEqual(sorted(interval), ["api", "total"])

    def test_pending_reads_the_interval_without_taking_it(self):
        self.metrics.record("/api/state", 200, 1.0)
        self.assertEqual(self.metrics.pending()["api"]["requests"], 1)
        self.assertEqual(self.metrics.pending()["api"]["requests"], 1)
        self.assertEqual(self.metrics.harvest()["api"]["requests"], 1)
        self.assertEqual(self.metrics.pending()["api"]["requests"], 0)

    def test_an_interval_carries_no_label_and_no_caller_supplied_string(self):
        for label in ("PRIVATE_MARKER", "/api/" + "x" * 200, None, 7, "/api/nowhere"):
            self.metrics.record(label, 200, 1.0)
        self.metrics.record("/api/state", 200, 1.0)
        interval = self.metrics.harvest()
        self.assertNotIn("PRIVATE_MARKER", repr(interval))
        self.assertEqual(interval["total"]["requests"], 6)
        self.assertEqual(interval["api"]["requests"], 1)

    def test_an_interval_is_plain_data_the_history_can_validate(self):
        self.metrics.record("/api/state", 200, 12.0)
        interval = self.metrics.harvest()
        for name in ("api", "total"):
            self.assertEqual(sorted(interval[name]), ["buckets", "classes", "maxMs", "requests", "totalMs"])
            self.assertTrue(metrics.valid_group(interval[name]))

    def test_valid_group_refuses_anything_this_module_could_not_produce(self):
        base = {"requests": 2, "classes": {"2xx": 1, "3xx": 0, "4xx": 1, "5xx": 0, "other": 0},
                "totalMs": 3.0, "maxMs": 2.0, "buckets": [2] + [0] * len(metrics.BUCKET_MS)}
        self.assertTrue(metrics.valid_group(base))
        for broken in (
            dict(base, requests=3),                                  # the classes do not add up
            dict(base, buckets=[1] + [0] * len(metrics.BUCKET_MS)),  # the buckets do not add up
            dict(base, buckets=[2]),                                 # not this module's bucket count
            dict(base, classes={"2xx": 2}),                          # not this module's classes
            dict(base, requests=True),                               # a boolean is not a count
            dict(base, totalMs=-1.0),
            dict(base, totalMs="3.0"),
            dict(base, maxMs=float("nan")),
            dict(base, maxMs=float("inf")),
            dict(base, route="/api/state"),                          # a label never belongs in a group
            "not a group",
            None,
        ):
            self.assertFalse(metrics.valid_group(broken), broken)

    def test_merge_intervals_uses_this_module_s_bucket_arithmetic(self):
        for _ in range(90):
            self.metrics.record("/api/state", 200, 40.0)     # the 50 ms bucket
        first = self.metrics.harvest()
        for _ in range(10):
            self.metrics.record("/api/state", 200, 220.0)    # the 250 ms bucket
        second = self.metrics.harvest()
        merged = metrics.summarize(metrics.merge_intervals([first["api"], second["api"]]))
        self.assertEqual(sorted(merged), ["byStatusClass", "errorRate", "errors", "maxMs", "meanMs",
                                          "p50Ms", "p95Ms", "requests"])
        self.assertEqual(merged["requests"], 100)
        self.assertEqual(merged["p50Ms"], 50)
        self.assertEqual(merged["p95Ms"], 250)
        self.assertEqual(merged["maxMs"], 220.0)
        self.assertEqual(merged["meanMs"], 58.0)
        self.assertEqual(merged["errorRate"], 0.0)

    def test_concurrent_recording_and_harvesting_lose_nothing(self):
        stop = threading.Event()
        taken = []

        def harvest():
            while not stop.is_set():
                taken.append(self.metrics.harvest()["total"]["requests"])

        def work():
            for _ in range(500):
                self.metrics.record("/api/state", 200, 3.0)

        harvester = threading.Thread(target=harvest)
        harvester.start()
        threads = [threading.Thread(target=work) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        stop.set()
        harvester.join()
        taken.append(self.metrics.harvest()["total"]["requests"])
        self.assertEqual(sum(taken), 4000)
        self.assertEqual(self.metrics.snapshot()["requests"]["requests"], 4000)


if __name__ == "__main__":
    unittest.main()

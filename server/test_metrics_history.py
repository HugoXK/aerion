"""Unit tests for the node's bounded metric history and its verdict.

The module's promise is that a window is answered from intervals the node
harvested, that the file never exceeds its bounds, that nothing in it is a
traveller's value, and that a verdict is `met`, `unmet` or `unknown` with the
measured value and its denominator — never a zero standing in for a
measurement that was not made.

Author: HugoXK. Python standard library only.
"""
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path

import metrics
import metrics_history as history

NOW = 1_800_000_000


def group(requests=0, errors=0, bucket=0, total_ms=0.0, max_ms=0.0):
    """One group in the shape the node harvests: counts, classes and buckets."""
    classes = dict.fromkeys(metrics.CLASSES, 0)
    classes["2xx"] = requests - errors
    classes["5xx"] = errors
    buckets = [0] * (len(metrics.BUCKET_MS) + 1)
    buckets[bucket] = requests
    return {"requests": requests, "classes": classes, "totalMs": total_ms, "maxMs": max_ms, "buckets": buckets}


def groups(requests=0, errors=0, bucket=0, at=NOW, total_ms=0.0, max_ms=0.0):
    """What one harvest of a node that answered `requests` requests looks like."""
    return {"api": group(requests, errors, bucket, total_ms, max_ms),
            "total": group(requests, errors, bucket, total_ms, max_ms)}


def ring(path=None, **kwargs):
    kwargs.setdefault("interval", 300.0)
    kwargs.setdefault("clock", lambda: NOW)
    return history.MetricsHistory(path=path, **kwargs)


def judge(requests, errors=0, bucket=3, min_samples=100):
    """The verdict on a window that holds exactly one interval."""
    store = ring(min_samples=min_samples)
    store.append(groups(requests=requests, errors=errors, bucket=bucket), at=NOW - 60)
    return store.report(3600)["verdict"]


class BoundsTests(unittest.TestCase):
    def test_the_file_never_holds_more_intervals_than_configured(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            store = ring(path, max_intervals=5)
            for index in range(20):
                store.append(groups(requests=1), at=NOW - index)
                lines = Path(path).read_text(encoding="utf-8").splitlines()
                self.assertLessEqual(len(lines), 5, index)
            self.assertEqual(store.state()["intervals"], 5)
            self.assertEqual(store.state()["dropped"], 15)
            stamps = [json.loads(line)["t"] for line in lines]
            self.assertEqual(stamps, sorted(stamps))
            self.assertEqual(stamps, [NOW - 4, NOW - 3, NOW - 2, NOW - 1, NOW])

    def test_the_file_never_holds_more_bytes_than_configured(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            store = ring(path, max_intervals=100000, max_bytes=history.MIN_MAX_BYTES)
            for index in range(220):
                store.append(groups(requests=1000), at=NOW - index)
                self.assertLessEqual(os.path.getsize(path), history.MIN_MAX_BYTES, index)
            self.assertLessEqual(store.state()["bytes"], history.MIN_MAX_BYTES)
            self.assertGreater(store.state()["dropped"], 0)
            self.assertGreater(store.state()["intervals"], 0)

    def test_a_ring_that_would_keep_one_line_above_the_cap_keeps_nothing(self):
        # A hand-written line larger than the whole cap is dropped rather than
        # kept above the bound.
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            huge = dict(group(requests=1), totalMs=float("1" + "0" * 400))
            Path(path).write_text(json.dumps({"v": 1, "t": NOW, "api": huge, "total": group(requests=1)}),
                                  encoding="utf-8")
            store = ring(path, max_bytes=history.MIN_MAX_BYTES)
            self.assertEqual(store.state()["intervals"], 0)
            self.assertLessEqual(os.path.getsize(path), history.MIN_MAX_BYTES)

    def test_the_bounds_are_refused_when_they_cannot_be_met(self):
        for kwargs in ({"max_intervals": 0}, {"max_bytes": 1024}, {"interval": 0}, {"min_samples": 0}):
            with self.assertRaises(ValueError, msg=str(kwargs)):
                ring(**kwargs)


class PersistenceTests(unittest.TestCase):
    def test_a_request_answered_before_a_restart_is_in_the_window_after_it(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            counters = metrics.Metrics()
            for _ in range(7):
                counters.record("/api/state", 200, 40.0)
            first = ring(path)
            first.append(counters.harvest(), at=NOW - 300)
            second = ring(path)
            report = second.report(3600)
            self.assertEqual(report["window"]["intervals"], 1)
            self.assertEqual(report["api"]["requests"], 7)
            self.assertEqual(report["api"]["p95Ms"], 50)
            self.assertEqual(second.state()["persisted"], True)
            self.assertEqual(second.state()["skipped"], 0)
            self.assertEqual(second.state()["dropped"], 0)

    def test_a_corrupt_line_is_skipped_and_the_rest_survives(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            good = json.dumps({"v": 1, "t": NOW - 300, "api": group(requests=3),
                               "total": group(requests=3)})
            Path(path).write_text("not json\n" + good + '\n{"v":1}\n', encoding="utf-8")
            store = ring(path)
            self.assertEqual(store.state()["intervals"], 1)
            self.assertEqual(store.state()["skipped"], 2)
            self.assertEqual(store.report(3600)["api"]["requests"], 3)
            # The file is rewritten as exactly the ring, so the corrupt lines
            # are gone rather than skipped again on the next start.
            self.assertEqual(Path(path).read_text(encoding="utf-8").count("\n"), 1)

    def test_a_line_whose_arithmetic_does_not_add_up_is_skipped(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            broken = dict(group(requests=3), requests=4)
            Path(path).write_text(json.dumps({"v": 1, "t": NOW - 300, "api": broken,
                                              "total": group(requests=3)}), encoding="utf-8")
            store = ring(path)
            self.assertEqual(store.state()["intervals"], 0)
            self.assertEqual(store.state()["skipped"], 1)
            self.assertEqual(store.report(3600)["verdict"]["state"], "unknown")

    def test_a_line_of_another_format_or_of_the_future_is_skipped(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            lines = []
            for data in ({"v": 2, "t": NOW, "api": group(1), "total": group(1)},
                         {"v": 1, "t": 0, "api": group(1), "total": group(1)},
                         {"v": 1, "t": NOW, "api": group(1)},
                         {"v": 1, "t": NOW, "api": group(1), "total": group(1), "route": "/api/state"}):
                lines.append(json.dumps(data))
            Path(path).write_text("\n".join(lines) + "\n", encoding="utf-8")
            store = ring(path)
            self.assertEqual(store.state()["intervals"], 0)
            self.assertEqual(store.state()["skipped"], 4)

    def test_a_file_larger_than_the_cap_is_read_from_its_tail(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            writer = ring(path, max_intervals=100000)
            for index in range(1000):
                writer.append(groups(requests=1), at=NOW - 100000 + index)
            self.assertGreater(os.path.getsize(path), history.READ_FACTOR * history.MIN_MAX_BYTES)
            reader = ring(path, max_intervals=3, max_bytes=history.MIN_MAX_BYTES)
            self.assertEqual(reader.state()["intervals"], 3)
            self.assertEqual([data["t"] for data, _ in reader._ring],
                             [NOW - 100000 + index for index in (997, 998, 999)])
            self.assertGreater(reader.state()["dropped"], 0)
            self.assertEqual(Path(path).read_text(encoding="utf-8").count("\n"), 3)

    def test_an_unwritable_path_degrades_to_memory_and_says_so(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            os.mkdir(path)
            store = ring(path)
            self.assertEqual(store.state()["persisted"], False)
            self.assertEqual(store.state()["reason"], "unreadable")
            store.append(groups(requests=4), at=NOW - 60)
            self.assertEqual(store.state()["persisted"], False)
            self.assertEqual(store.state()["reason"], "write_failed")
            self.assertEqual(store.state()["intervals"], 1)
            self.assertEqual(store.report(3600)["api"]["requests"], 4)
            self.assertEqual([item.name for item in Path(temp).iterdir()], ["history.jsonl"])

    def test_a_file_is_private_from_its_first_byte_and_leaves_no_scratch(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "nested", "history.jsonl")
            store = ring(path)
            store.append(groups(requests=1), at=NOW)
            self.assertEqual(oct(os.stat(path).st_mode & 0o777), "0o600")
            self.assertEqual([item.name for item in Path(temp, "nested").iterdir()], ["history.jsonl"])

    def test_an_interval_that_is_not_the_node_s_own_arithmetic_is_refused(self):
        store = ring()
        for bad in ({"api": group(requests=1)},
                    {"api": group(requests=1), "total": dict(group(requests=1), requests=2)},
                    {"api": "x", "total": group(requests=1)}):
            with self.assertRaises(ValueError):
                store.append(bad, at=NOW)
        self.assertEqual(store.state()["intervals"], 0)


class WindowTests(unittest.TestCase):
    def test_a_window_merges_the_intervals_inside_it_and_names_the_span(self):
        store = ring()
        store.append(groups(requests=10, bucket=3), at=NOW - 3300)
        store.append(groups(requests=5, bucket=3), at=NOW - 600)
        store.append(groups(requests=1, bucket=3), at=NOW - 9000)
        report = store.report(3600)
        self.assertEqual(report["window"]["intervals"], 2)
        self.assertEqual(report["api"]["requests"], 15)
        self.assertEqual(report["total"]["requests"], 15)
        self.assertEqual(report["window"]["requestedSeconds"], 3600)
        self.assertEqual(report["window"]["resolutionSeconds"], 300.0)
        self.assertEqual(report["window"]["complete"], True)
        self.assertEqual(report["window"]["coveredSeconds"], 3600.0)
        self.assertEqual(report["window"]["staleSeconds"], 600.0)
        self.assertEqual(report["window"]["from"], history._iso(NOW - 3600))
        self.assertEqual(report["window"]["to"], history._iso(NOW - 600))
        self.assertEqual(sorted(report), ["api", "generatedAt", "history", "targets", "total", "verdict", "window"])

    def test_a_window_the_ring_does_not_reach_back_over_is_reported_incomplete(self):
        store = ring()
        store.append(groups(requests=1), at=NOW - 60)
        report = store.report(86400)
        self.assertEqual(report["window"]["intervals"], 1)
        self.assertEqual(report["window"]["complete"], False)
        self.assertEqual(report["window"]["coveredSeconds"], 360.0)
        self.assertEqual(report["window"]["requestedSeconds"], 86400)

    def test_a_window_that_holds_nothing_is_unknown_and_never_a_zero(self):
        report = ring().report(3600)
        self.assertEqual(report["window"]["intervals"], 0)
        self.assertIsNone(report["window"]["from"])
        self.assertIsNone(report["window"]["to"])
        self.assertIsNone(report["window"]["staleSeconds"])
        self.assertEqual(report["window"]["coveredSeconds"], 0.0)
        self.assertEqual(report["window"]["complete"], False)
        self.assertEqual(report["api"]["requests"], 0)
        self.assertIsNone(report["api"]["errorRate"])
        self.assertIsNone(report["api"]["p95Ms"])
        self.assertIsNone(report["api"]["maxMs"])
        self.assertEqual(report["verdict"]["state"], "unknown")
        self.assertEqual(report["verdict"]["reason"], "no_requests")
        self.assertEqual(report["verdict"]["denominator"], 0)

    def test_a_percentile_is_the_upper_bound_of_the_bucket_that_contains_it(self):
        store = ring()
        store.append(groups(requests=94, bucket=3), at=NOW - 300)   # the 50 ms bucket
        store.append(groups(requests=6, bucket=7), at=NOW - 600)    # the 250 ms bucket
        report = store.report(3600)
        self.assertEqual(report["api"]["p50Ms"], 50)
        self.assertEqual(report["api"]["p95Ms"], 250)

    def test_the_default_window_is_the_whole_ring(self):
        store = ring(max_intervals=2016)
        self.assertEqual(store.default_window(), int(2016 * 300.0))


class VerdictTests(unittest.TestCase):
    def test_met_needs_both_targets_over_the_minimum_sample(self):
        verdict = judge(requests=1000)
        self.assertEqual(verdict["state"], "met")
        self.assertEqual(verdict["reason"], None)
        self.assertEqual(verdict["failed"], [])
        self.assertEqual(verdict["denominator"], 1000)
        self.assertEqual(verdict["minSamples"], 100)

    def test_unmet_names_the_target_the_measured_value_and_the_denominator(self):
        verdict = judge(requests=1000, errors=20)
        self.assertEqual(verdict["state"], "unmet")
        self.assertEqual(verdict["reason"], "target_not_met")
        self.assertEqual(verdict["failed"], [{"target": "errorRate", "limit": 0.01,
                                             "measured": 0.02, "denominator": 1000}])

    def test_both_targets_can_fail_together(self):
        verdict = judge(requests=1000, errors=20, bucket=11)     # the 750 ms bucket
        self.assertEqual([row["target"] for row in verdict["failed"]], ["p95Ms", "errorRate"])
        self.assertEqual(verdict["failed"][0]["measured"], 750)
        self.assertEqual(verdict["failed"][0]["limit"], 300)

    def test_a_window_below_the_minimum_sample_is_unknown_and_keeps_its_denominator(self):
        verdict = judge(requests=99)
        self.assertEqual(verdict["state"], "unknown")
        self.assertEqual(verdict["reason"], "insufficient_samples")
        self.assertEqual(verdict["denominator"], 99)
        self.assertEqual(verdict["failed"], [])
        self.assertEqual(judge(requests=100)["state"], "met")

    def test_the_error_rate_target_is_strictly_below_one_percent(self):
        self.assertEqual(judge(requests=1000, errors=9)["state"], "met")
        self.assertEqual(judge(requests=1000, errors=10)["state"], "unmet")

    def test_the_p95_target_includes_the_bound(self):
        self.assertEqual(judge(requests=1000, bucket=8)["state"], "met")     # the 300 ms bucket
        self.assertEqual(judge(requests=1000, bucket=9)["state"], "unmet")    # the 400 ms bucket

    def test_the_minimum_sample_is_the_node_s_own_configuration(self):
        self.assertEqual(judge(requests=10, min_samples=10)["state"], "met")
        self.assertEqual(judge(requests=10, min_samples=11)["state"], "unknown")


class PrivacyTests(unittest.TestCase):
    def test_nothing_but_the_node_s_own_arithmetic_is_stored_or_answered(self):
        with tempfile.TemporaryDirectory() as temp:
            path = os.path.join(temp, "history.jsonl")
            store = ring(path)
            counters = metrics.Metrics()
            for label in ("/api/state", "PRIVATE_MARKER", "/api/workspaces/ws_" + "a" * 32, "static",
                          "/api/admin/workspaces/ws_" + "b" * 32 + "/suspend"):
                counters.record(label, 200, 12.0)
            store.append(counters.harvest(), at=NOW - 60)
            blob = Path(path).read_text(encoding="utf-8") + json.dumps(store.report(3600), ensure_ascii=False)
            for secret in ("PRIVATE_MARKER", "ws_", "/api/state", "static", "suspend", temp):
                self.assertNotIn(secret, blob)
            self.assertIn('"requests":5', blob)


class ConfigurationTests(unittest.TestCase):
    def test_the_file_sits_beside_the_database_by_default(self):
        store = history.MetricsHistory.from_env("/data/aerion/workspace.db", environment={})
        self.assertEqual(store.path, os.path.join("/data/aerion", history.FILE_NAME))
        self.assertEqual(store.interval, history.DEFAULT_INTERVAL)
        self.assertEqual(store.max_intervals, history.DEFAULT_MAX_INTERVALS)
        self.assertEqual(store.max_bytes, history.DEFAULT_MAX_BYTES)
        self.assertEqual(store.min_samples, history.DEFAULT_MIN_SAMPLES)

    def test_every_documented_variable_is_read(self):
        store = history.MetricsHistory.from_env(":memory:", environment={
            "AERION_METRICS_INTERVAL": "60",
            "AERION_METRICS_HISTORY_INTERVALS": "10",
            "AERION_METRICS_HISTORY_BYTES": "131072",
            "AERION_SLO_MIN_SAMPLES": "5",
        })
        self.assertIsNone(store.path)
        self.assertEqual(store.state()["reason"], "no_path")
        self.assertEqual(store.interval, 60.0)
        self.assertEqual(store.max_intervals, 10)
        self.assertEqual(store.max_bytes, 131072)
        self.assertEqual(store.min_samples, 5)

    def test_the_file_can_be_named_or_switched_off(self):
        named = history.MetricsHistory.from_env(":memory:",
                                                environment={"AERION_METRICS_HISTORY_FILE": "/tmp/aerion.jsonl"})
        self.assertEqual(named.path, "/tmp/aerion.jsonl")
        for value in ("0", "off", "false", "no"):
            off = history.MetricsHistory.from_env("/data/workspace.db",
                                                  environment={"AERION_METRICS_HISTORY": value})
            self.assertIsNone(off.path, value)
            self.assertEqual(off.state()["persisted"], False)

    def test_a_value_the_node_cannot_use_is_a_refusal(self):
        for environment in ({"AERION_METRICS_INTERVAL": "0"},
                            {"AERION_METRICS_INTERVAL": "many"},
                            {"AERION_METRICS_INTERVAL": "nan"},
                            {"AERION_METRICS_HISTORY_INTERVALS": "0"},
                            {"AERION_METRICS_HISTORY_INTERVALS": "1.5"},
                            {"AERION_METRICS_HISTORY_BYTES": "1024"},
                            {"AERION_SLO_MIN_SAMPLES": "0"}):
            with self.assertRaises(SystemExit, msg=str(environment)):
                history.MetricsHistory.from_env(":memory:", environment=environment)

    def test_a_window_the_node_cannot_answer_is_refused(self):
        self.assertEqual(history.parse_window("", 300.0), (None, None))
        self.assertEqual(history.parse_window(None, 300.0), (None, None))
        self.assertEqual(history.parse_window("  3600 ", 300.0), (3600, None))
        for raw in ("many", "1.5", "0", "1", "-60", str(history.MAX_WINDOW + 1)):
            seconds, problem = history.parse_window(raw, 300.0)
            self.assertIsNone(seconds, raw)
            self.assertIsInstance(problem, str)
        self.assertEqual(history.parse_window("300", 300.0), (300, None))


class ConcurrencyTests(unittest.TestCase):
    def test_appending_and_reporting_from_several_threads_lose_nothing(self):
        store = ring(max_intervals=100000)

        def work(offset):
            for index in range(200):
                store.append(groups(requests=1), at=NOW - offset * 1000 - index)
            store.report(3600)

        threads = [threading.Thread(target=work, args=(offset,)) for offset in range(4)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(store.state()["intervals"], 800)
        self.assertEqual(store.report(history.MAX_WINDOW)["api"]["requests"], 800)


if __name__ == "__main__":
    unittest.main()

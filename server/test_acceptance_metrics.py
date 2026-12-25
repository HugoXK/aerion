"""Tests for the acceptance metrics of docs/METRICS.md.

No network, no node: every record is built here.  The tests cover the status
rules (a measured zero needs a denominator, zero samples is unmeasured), the
onboarding window and its leg filter, the correction share, and the two
metrics that stay unmeasured until a source exists.
"""
import datetime as dt
import json
import unittest

import acceptance_metrics as metrics

NOW = dt.datetime(2026, 12, 24, 12, 0, tzinfo=dt.timezone.utc)
HOUR = dt.timedelta(hours=1)
DAY = dt.timedelta(days=1)


def leg(status="flown", experience=None, index=0):
    flight = {"id": "f%d" % index, "date": "2026-03-14", "from": "PVG", "to": "SFO", "status": status}
    if experience is not None:
        flight["experience"] = experience
    return flight


def archive(created=NOW - 10 * DAY, saves=(), merges=(), flights=(), restored=False, snapshots=()):
    text = lambda value: value.isoformat() if isinstance(value, dt.datetime) else value
    audit = [{"event": "state.saved", "created": text(stamp)} for stamp in saves]
    audit += [{"event": "sync.merged", "created": text(stamp)} for stamp in merges]
    return {"created_at": None if created is None else created.isoformat(),
            "restored_at": NOW.isoformat() if restored else None, "audit": audit,
            "state": {"flights": list(flights)}, "snapshots": list(snapshots)}


def ten(status="flown"):
    return [leg(status, index=index) for index in range(10)]


class StatusRuleTests(unittest.TestCase):
    def test_a_measured_zero_needs_a_real_denominator(self):
        created = NOW - 10 * DAY
        share = metrics.onboarding_activation([archive(created, saves=[created + HOUR], flights=ten()[:5])], NOW)
        self.assertEqual({key: share[key] for key in ("status", "value", "numerator", "denominator", "reason")},
                         {"status": "measured", "value": 0.0, "numerator": 0, "denominator": 1, "reason": None})

    def test_zero_samples_is_unmeasured_and_never_zero(self):
        for share in (metrics.onboarding_activation([], NOW), metrics.manual_corrections([{"changeSets": []}]),
                      metrics.offer_revalidation(), metrics.notification_precision()):
            self.assertEqual(share["status"], "unmeasured")
            self.assertIsNone(share["value"])
            self.assertIsNone(share["numerator"])
            self.assertIsNone(share["denominator"])
            self.assertTrue(share["reason"])
        with self.assertRaises(ValueError):
            metrics.measured(0, 0)
        with self.assertRaises(ValueError):
            metrics.unmeasured("  ")
        with self.assertRaises(ValueError):
            metrics.unknown("")

    def test_an_unknown_is_typed_and_never_a_number(self):
        self.assertEqual(metrics.unknown("not recorded"), {"status": "unknown", "value": None, "reason": "not recorded"})

    def test_a_measurement_carries_no_workspace_detail(self):
        created = NOW - 10 * DAY
        share = metrics.onboarding_activation([archive(created, saves=[created + HOUR], flights=ten())], NOW)
        self.assertEqual(sorted(share), ["denominator", "legs", "numerator", "reason", "status", "value"])
        self.assertEqual(share["legs"], {"confirmedOrEvidenced": 0, "flownUnconfirmed": 10, "excludedDisputed": 0,
                                         "confirmedNotFlown": 0})


class OnboardingActivationTests(unittest.TestCase):
    def test_ten_confirmed_or_flown_legs_inside_the_window_activate(self):
        created = NOW - 10 * DAY
        share = metrics.onboarding_activation(
            [archive(created, saves=[created + 2 * HOUR], flights=ten()),
             archive(created, saves=[created + 2 * HOUR], flights=ten()[:9])], NOW)
        self.assertEqual((share["value"], share["numerator"], share["denominator"]), (0.5, 1, 2))

    def test_only_confirmed_or_flown_legs_count(self):
        counted = [leg("flown"), leg("flown", "unconfirmed"), leg("scheduled", "evidenced"),
                   leg("cancelled", "confirmed_by_traveller"), leg("diverted", "evidenced")]
        not_counted = [leg("scheduled"), leg("cancelled"), leg("diverted"), leg("unknown"),
                       leg("scheduled", "unconfirmed"), leg("flown", "disputed"), leg("scheduled", "disputed"),
                       {"draft": True}, None]
        for flight in counted:
            self.assertTrue(metrics.counts_toward_activation(flight), flight)
        for flight in not_counted:
            self.assertFalse(metrics.counts_toward_activation(flight), flight)

    def test_the_leg_breakdown_separates_the_two_rules_and_the_open_points(self):
        flights = [leg("flown"), leg("flown", "confirmed_by_traveller"), leg("scheduled", "evidenced"),
                   leg("cancelled", "confirmed_by_traveller"), leg("flown", "disputed"), leg("scheduled")]
        self.assertEqual(metrics.leg_breakdown(flights), {
            "confirmedOrEvidenced": 3, "flownUnconfirmed": 1, "excludedDisputed": 1, "confirmedNotFlown": 2})

    def test_an_archive_without_a_creation_time_is_unmeasured(self):
        share = metrics.onboarding_activation([archive(None, saves=[NOW - DAY], flights=ten())], NOW)
        self.assertEqual(share["status"], "unmeasured")
        self.assertEqual(share["reason"], "archive creation time not recorded")
        self.assertIsNone(share["value"])

    def test_restored_open_and_unattempted_archives_are_in_neither_number(self):
        created = NOW - 10 * DAY
        excluded = [archive(NOW - 2 * HOUR, saves=[NOW - HOUR], flights=ten()),
                    archive(created, saves=[created + 30 * HOUR], flights=ten()),
                    archive(created, merges=[created + HOUR], flights=ten())]
        share = metrics.onboarding_activation(excluded, NOW)
        self.assertEqual(share["status"], "unmeasured")
        self.assertIn("no new empty archive made a save or import attempt", share["reason"])

    def test_a_restored_archive_is_unmeasured_and_never_counted_as_created_empty(self):
        created = NOW - 10 * DAY
        restored = archive(created, saves=[created + HOUR], flights=ten(), restored=True)
        share = metrics.onboarding_activation([restored], NOW)
        self.assertEqual((share["status"], share["value"]), ("unmeasured", None))
        self.assertEqual(share["reason"], "archive restored from a backup, so it is not counted as created empty")
        self.assertEqual(metrics.onboarding_activation([dict(restored, restored_at=None)], NOW)["value"], 1.0)
        neither = metrics.onboarding_activation([dict(restored, restored_at=None, created_at=None)], NOW)
        self.assertEqual(neither["reason"], "archive creation time not recorded")

    def test_legs_recorded_after_the_window_do_not_count(self):
        created = NOW - 10 * DAY
        after = created + 30 * HOUR
        late = archive(created, saves=[created + HOUR, after], flights=ten() + ten(),
                       snapshots=[{"id": 7, "created": after.isoformat(), "body": {"flights": ten()[:3]}}])
        self.assertEqual(metrics.activation_outcome(late, NOW), ("not_activated", None))

    def test_a_window_end_state_that_is_no_longer_retained_is_unmeasured(self):
        created = NOW - 10 * DAY
        many = archive(created, saves=[created + HOUR] + [created + 30 * HOUR + index * HOUR for index in range(21)],
                       flights=ten())
        share = metrics.onboarding_activation([many], NOW)
        self.assertEqual(share["status"], "unmeasured")
        self.assertIn("no longer retained", share["reason"])
        fewer = archive(created, saves=[created + HOUR, created + 30 * HOUR], flights=ten())
        self.assertEqual(metrics.activation_outcome(fewer, NOW)[0], "unknown")

    def test_the_window_closes_exactly_twenty_four_hours_after_creation(self):
        created = NOW - 10 * DAY
        edge = archive(created, saves=[created + metrics.ACTIVATION_WINDOW], flights=ten())
        self.assertEqual(metrics.activation_outcome(edge, NOW), ("excluded", None))
        inside = archive(created, saves=[created + metrics.ACTIVATION_WINDOW - dt.timedelta(seconds=1)], flights=ten())
        self.assertEqual(metrics.activation_outcome(inside, NOW), ("activated", None))


class ManualCorrectionTests(unittest.TestCase):
    def test_edited_and_rejected_changes_are_corrections(self):
        state = {"changeSets": [
            {"id": "a", "status": "applied", "items": [
                {"status": "proposed", "changes": [{"field": "seat", "edited": True}, {"field": "cabin"}, {"field": "note"}]},
                {"status": "rejected", "changes": [{"field": "date"}, {"field": "from"}]}]},
            {"id": "b", "status": "rejected", "items": [
                {"status": "proposed", "changes": [{"field": "seat"}, {"field": "cabin"}]},
                {"status": "proposed", "changes": [{"field": "note"}]}]},
            {"id": "c", "status": "proposed", "items": [{"changes": [{"field": "seat", "edited": True}]}]},
            {"id": "d", "status": "approved", "items": [{"changes": [{"field": "seat", "edited": True}]}]},
            {"id": "e", "status": "conflicted", "items": [{"changes": [{"field": "seat", "edited": True}]}]}]}
        share = metrics.manual_corrections([state, {"changeSets": []}, None])
        self.assertEqual((share["status"], share["numerator"], share["denominator"]), ("measured", 6, 8))
        self.assertEqual(share["value"], 0.75)

    def test_no_decided_change_is_unmeasured(self):
        share = metrics.manual_corrections([{"changeSets": [{"status": "proposed", "items": [{"changes": [{}]}]}]}])
        self.assertEqual(share["status"], "unmeasured")
        self.assertIsNone(share["value"])


class UnmeasuredUntilASourceExistsTests(unittest.TestCase):
    def test_offer_revalidation_and_notifications_stay_unmeasured(self):
        for share, words in ((metrics.offer_revalidation(), "offer provider"),
                             (metrics.notification_precision(), "#78")):
            self.assertEqual(share["status"], "unmeasured")
            self.assertIn(words, share["reason"])
            self.assertIsNone(share["value"])


class ReportReadingTests(unittest.TestCase):
    SHA = "a" * 64

    def verify_report(self, **changes):
        identity = {"named": 40, "correct": 39, "lowerBound": 0.9133, "matched": 38, "resolvable": 39}
        identity.update(changes.pop("identity", {}))
        report = {"format": "aerion-verify-cases-v1", "fixture": {"path": "bench/verify-cases.json", "sha256": self.SHA},
                  "shipped": {"identity": identity}}
        report.update(changes)
        return json.dumps(report)

    def perf_report(self, mobile="keep"):
        report = {"format": "aerion-perf-report-v1", "commit": "abc", "browser": "chromium 1",
                  "firstVisit": {"gzipBytes": 160558, "rawBytes": 524532, "files": 49, "budgetBytes": 204800},
                  "mobile": {"runs": 2, "profile": "cold-mobile", "viewport": "390x800", "cpuThrottlingRate": 4,
                             "network": {"name": "Slow 4G"}, "rawRuns": [{"fcpMs": 944, "atlasBuildMs": 843.4},
                                                                        {"fcpMs": 948, "atlasBuildMs": 832.6}],
                             "p75": {"fcpMs": 948, "atlasBuildMs": 843.4}, "target": None}}
        if mobile == "none":
            report["mobile"] = None
        elif isinstance(mobile, dict):
            report["mobile"].update(mobile)
        return json.dumps(report)

    def test_verification_precision_is_read_with_its_bound_and_coverage(self):
        share = metrics.verification_precision(self.verify_report(), self.SHA)
        self.assertEqual((share["status"], share["value"], share["numerator"], share["denominator"]),
                         ("measured", 0.975, 39, 40))
        self.assertEqual(share["lowerBound"], 0.9133)
        self.assertEqual(share["coverage"], {"status": "measured", "value": 0.9744, "numerator": 38,
                                             "denominator": 39, "reason": None})
        zero = metrics.verification_precision(self.verify_report(identity={"correct": 0}), self.SHA)
        self.assertEqual((zero["status"], zero["value"], zero["numerator"]), ("measured", 0.0, 0))
        none = metrics.verification_precision(self.verify_report(identity={"resolvable": 0, "matched": 0}), self.SHA)
        self.assertEqual(none["coverage"]["status"], "unmeasured")

    def test_a_missing_invalid_or_other_fixture_verification_report_is_unmeasured(self):
        cases = [None, "not json", json.dumps([]),
                 self.verify_report(fixture=None),
                 self.verify_report(fixture={"sha256": "b" * 64}),
                 self.verify_report(identity={"named": 0, "correct": 0}),
                 self.verify_report(identity={"lowerBound": None}),
                 self.verify_report(identity={"matched": 45})]
        for text in cases:
            share = metrics.verification_precision(text, self.SHA)
            self.assertEqual(share["status"], "unmeasured", text)
            self.assertIsNone(share["value"])
            self.assertIn(metrics.VERIFY_COMMAND, share["reason"])
        self.assertEqual(metrics.verification_precision(self.verify_report(), None)["status"], "unmeasured")

    def test_the_first_visit_bundle_is_a_number_and_mobile_needs_its_run(self):
        share = metrics.first_visit_and_mobile(self.perf_report())
        self.assertEqual((share["status"], share["value"]), ("measured", 160558))
        self.assertIsNone(share["numerator"])
        self.assertEqual(share["mobile"]["status"], "measured")
        self.assertEqual((share["mobile"]["value"], share["mobile"]["runs"]), (948, 2))
        without = metrics.first_visit_and_mobile(self.perf_report(mobile="none"))
        self.assertEqual((without["status"], without["value"]), ("measured", 160558))
        self.assertEqual(without["mobile"]["status"], "unmeasured")
        self.assertIn(metrics.PERF_COMMAND, without["mobile"]["reason"])
        self.assertIsNone(without["mobile"]["value"])

    def test_a_missing_or_invalid_performance_report_is_unmeasured(self):
        cases = [None, "not json", json.dumps({"format": "something-else", "firstVisit": {}}),
                 json.dumps({"format": "aerion-perf-report-v1", "firstVisit": {"gzipBytes": "160558"}}),
                 self.perf_report(mobile={"runs": 5}), self.perf_report(mobile={"rawRuns": []}),
                 self.perf_report(mobile={"p75": None})]
        for text in cases:
            share = metrics.first_visit_and_mobile(text)
            self.assertEqual(share["status"], "unmeasured", text)
            self.assertIsNone(share["value"])
            self.assertIn(metrics.PERF_COMMAND, share["reason"])
        missing_value = metrics.first_visit_and_mobile(self.perf_report(mobile={"rawRuns": [{"fcpMs": None, "atlasBuildMs": 832.6}, {"fcpMs": 948, "atlasBuildMs": 1}]}))
        self.assertEqual(missing_value["mobile"]["status"], "measured")


def usage(run="r1", task="t1", outcome="called", known=True, cost=25, currency="CNY", reason=None):
    return {"run_id": run, "task_key": task, "outcome": outcome, "cost_status": "known" if known else "unknown",
            "cost_minor": cost if known else None, "currency": currency, "reason": reason,
            "traveller": "traveller-secret", "workspace": "ws-secret"}


TERMINAL = {("r1", "t1"): "succeeded", ("r1", "t2"): "failed", ("r1", "t3"): "succeeded", ("r2", "t1"): "succeeded"}


class ProviderCostTests(unittest.TestCase):
    def test_a_numeric_figure_sums_every_included_task_in_one_currency(self):
        report = metrics.provider_cost([{"rows": [usage(task="t1"), usage(task="t1", cost=5), usage(task="t2", cost=10)],
                                         "tasks": TERMINAL}])
        cost = report["externalProviderCost"]
        self.assertEqual((cost["status"], cost["value"], cost["currency"], cost["tasks"]), ("measured", 40, "CNY", 2))
        self.assertEqual((cost["calls"], cost["pricedCalls"], cost["unpricedCalls"], cost["refusedCalls"]), (3, 3, 0, 0))
        self.assertEqual(report["window"], "all-time")

    def test_workspaces_in_different_currencies_leave_the_node_cost_unknown(self):
        report = metrics.provider_cost([{"rows": [usage(currency="EUR")], "tasks": TERMINAL},
                                        {"rows": [usage(currency="USD")], "tasks": TERMINAL}])
        node = report["externalProviderCost"]
        self.assertEqual((node["status"], node["value"], node["reason"]), ("unknown", None, "mixed_currencies"))
        self.assertEqual([figure["status"] for figure in report["workspaces"]], ["measured", "measured"])

    def test_the_four_buckets_sit_next_to_the_headline_with_their_counts(self):
        tasks = dict(TERMINAL)
        tasks[("r1", "t2")] = "pending"
        report = metrics.provider_cost(
            [{"rows": [usage(), usage(run="r9", task="missing"), usage(task=None), usage(task="t2")], "tasks": tasks}],
            carried_rows=[dict(usage(), source_workspace="gone")])
        self.assertEqual(sorted(report), ["buckets", "externalProviderCost", "window", "workspaces"])
        buckets = report["buckets"]
        self.assertEqual([buckets[name]["calls"] for name in ("unattributedCalls", "callsOutsideWorkflowTasks",
                                                              "excludedNonTerminalCalls")], [1, 1, 1])
        self.assertEqual(buckets["excludedNonTerminalCalls"]["pricedCalls"], 1)
        self.assertEqual((len(buckets["carriedFromDeletedWorkspaces"]),
                          buckets["carriedFromDeletedWorkspaces"][0]["calls"]), (1, 1))
        self.assertEqual(report["externalProviderCost"]["calls"], 1)

    def test_a_flown_leg_without_a_confirmed_experience_has_its_own_sub_count(self):
        legs = metrics.leg_breakdown([{"status": "flown"}, {"status": "flown", "experience": "unconfirmed"},
                                      {"status": "flown", "experience": "confirmed_by_traveller"}])
        self.assertEqual((legs["flownUnconfirmed"], legs["confirmedOrEvidenced"]), (2, 1))
        self.assertEqual(metrics.leg_class({"status": "scheduled"}), "unconfirmed")
        self.assertFalse(metrics.counts_toward_activation({"status": "scheduled"}))

    def test_an_unpriced_or_mixed_cost_is_unknown_and_never_zero(self):
        unpriced = metrics.provider_cost([{"rows": [usage(), usage(cost=None, known=False, currency=None,
                                                     reason="provider_price_unknown")], "tasks": TERMINAL}])
        cost = unpriced["externalProviderCost"]
        self.assertEqual((cost["status"], cost["value"], cost["reason"]), ("unknown", None, "provider_price_unknown"))
        self.assertEqual((cost["pricedCalls"], cost["unpricedCalls"]), (1, 1))
        mixed = metrics.provider_cost([{"rows": [usage(task="t1"), usage(task="t2", currency="USD")], "tasks": TERMINAL}])
        self.assertEqual((mixed["externalProviderCost"]["status"], mixed["externalProviderCost"]["reason"]), ("unknown", "mixed_currencies"))

    def test_no_included_task_is_unmeasured_and_a_refusal_only_task_is_unknown_or_zero(self):
        empty = metrics.provider_cost([{"rows": [usage(task="t1", outcome="refused", known=False, cost=None, currency=None)],
                                         "tasks": {("r1", "t1"): "pending"}}])
        self.assertEqual((empty["externalProviderCost"]["status"], empty["externalProviderCost"]["value"]), ("unmeasured", None))
        self.assertEqual(empty["externalProviderCost"]["reason"], metrics.NO_RECORDED_CALL)
        self.assertEqual(empty["buckets"]["excludedNonTerminalCalls"]["calls"], 1)
        unknown = metrics.provider_cost([{"rows": [usage(outcome="refused", known=False, cost=None, currency=None)], "tasks": TERMINAL}])
        self.assertEqual((unknown["externalProviderCost"]["status"], unknown["externalProviderCost"]["value"]), ("unknown", None))
        self.assertTrue(unknown["externalProviderCost"]["reason"])
        known = metrics.provider_cost([{"rows": [usage(outcome="refused", known=True, cost=0, currency=None)], "tasks": TERMINAL}])
        self.assertEqual((known["externalProviderCost"]["status"], known["externalProviderCost"]["value"]), ("measured", 0))
        mixed = metrics.provider_cost([{"rows": [usage(), usage(outcome="refused", known=False, cost=None, currency=None)], "tasks": TERMINAL}])
        self.assertEqual(mixed["externalProviderCost"]["status"], "measured")

    def test_rows_outside_an_included_task_keep_their_own_buckets(self):
        carried = [dict(usage(), source_workspace="gone-a"), dict(usage(), source_workspace="gone-b")]
        report = metrics.provider_cost([{"rows": [usage(run="r9", task="missing"), usage(("r1"), "t1") if False else usage(task=None)],
                                         "tasks": {("r1", "t1"): "weird", ("r2", "t1"): "succeeded"}}], carried)
        buckets = report["buckets"]
        self.assertEqual((buckets["unattributedCalls"]["calls"], buckets["callsOutsideWorkflowTasks"]["calls"]), (1, 1))
        self.assertEqual(buckets["tasksWithoutRecordedCalls"], {"tasks": 1})
        self.assertEqual([entry["workspaceState"] for entry in buckets["carriedFromDeletedWorkspaces"]], ["deleted", "deleted"])

    def test_the_node_figure_is_all_or_nothing(self):
        good = {"rows": [usage()], "tasks": TERMINAL}
        blocked = {"rows": [usage(known=False, cost=None, currency=None)], "tasks": TERMINAL}
        self.assertEqual(metrics.provider_cost([good])["externalProviderCost"]["value"], 25)
        self.assertEqual(metrics.provider_cost([good, blocked])["externalProviderCost"]["status"], "unknown")
        self.assertEqual(metrics.provider_cost([good, {"error": "source_unreadable"}])["externalProviderCost"]["status"], "unknown")
        self.assertEqual(metrics.provider_cost([])["externalProviderCost"]["status"], "unmeasured")

    def test_the_cost_report_names_no_workspace_traveller_run_or_task(self):
        report = metrics.provider_cost([{"rows": [usage()], "tasks": TERMINAL}], [dict(usage(), source_workspace="gone-a")])
        text = json.dumps(report)
        for secret in ("ws-secret", "traveller-secret", "gone-a", '"r1"', '"t1"'):
            self.assertNotIn(secret, text)


if __name__ == "__main__":
    unittest.main()

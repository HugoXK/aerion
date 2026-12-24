"""Tests for the acceptance metrics of docs/METRICS.md.

No network, no node: every record is built here.  The tests cover the status
rules (a measured zero needs a denominator, zero samples is unmeasured), the
onboarding window and its leg filter, the correction share, and the two
metrics that stay unmeasured until a source exists.
"""
import datetime as dt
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
    if restored:
        audit.append({"event": "workspace.restored", "created": NOW.isoformat()})
    return {"created_at": None if created is None else created.isoformat(), "audit": audit,
            "state": {"flights": list(flights)}, "snapshots": list(snapshots)}


def ten(status="flown"):
    return [leg(status, index=index) for index in range(10)]


class StatusRuleTests(unittest.TestCase):
    def test_a_measured_zero_needs_a_real_denominator(self):
        created = NOW - 10 * DAY
        share = metrics.onboarding_activation([archive(created, saves=[created + HOUR], flights=ten()[:5])], NOW)
        self.assertEqual(share, {"status": "measured", "value": 0.0, "numerator": 0, "denominator": 1, "reason": None})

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
        self.assertEqual(sorted(share), ["denominator", "numerator", "reason", "status", "value"])


class OnboardingActivationTests(unittest.TestCase):
    def test_ten_confirmed_or_flown_legs_inside_the_window_activate(self):
        created = NOW - 10 * DAY
        share = metrics.onboarding_activation(
            [archive(created, saves=[created + 2 * HOUR], flights=ten()),
             archive(created, saves=[created + 2 * HOUR], flights=ten()[:9])], NOW)
        self.assertEqual((share["value"], share["numerator"], share["denominator"]), (0.5, 1, 2))

    def test_only_confirmed_or_flown_legs_count(self):
        counted = [leg("flown"), leg("diverted"), leg("scheduled", "evidenced"), leg("cancelled", "confirmed_by_traveller")]
        not_counted = [leg("scheduled"), leg("cancelled"), leg("unknown"), leg("scheduled", "unconfirmed"),
                       leg("unknown", "disputed"), {"draft": True}, None]
        for flight in counted:
            self.assertTrue(metrics.counts_toward_activation(flight), flight)
        for flight in not_counted:
            self.assertFalse(metrics.counts_toward_activation(flight), flight)

    def test_an_archive_without_a_creation_time_is_unmeasured(self):
        share = metrics.onboarding_activation([archive(None, saves=[NOW - DAY], flights=ten())], NOW)
        self.assertEqual(share["status"], "unmeasured")
        self.assertEqual(share["reason"], "archive creation time not recorded")
        self.assertIsNone(share["value"])

    def test_restored_open_and_unattempted_archives_are_in_neither_number(self):
        created = NOW - 10 * DAY
        excluded = [archive(created, saves=[created + HOUR], flights=ten(), restored=True),
                    archive(NOW - 2 * HOUR, saves=[NOW - HOUR], flights=ten()),
                    archive(created, saves=[created + 30 * HOUR], flights=ten()),
                    archive(created, merges=[created + HOUR], flights=ten())]
        share = metrics.onboarding_activation(excluded, NOW)
        self.assertEqual(share["status"], "unmeasured")
        self.assertIn("no new empty archive made a save or import attempt", share["reason"])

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


if __name__ == "__main__":
    unittest.main()

"""Tests for Sentinel watches, notification policy and self-hosted Web Push.

Author: HugoXK. Python 3 standard library only. No network: the offer provider
exists only in this file, the push service is a recording opener, and the clock
is injected.
"""
import base64
import datetime as dt
import json
import socket
import sqlite3
import tempfile
import threading
import unittest
import unittest.mock
import urllib.error
from pathlib import Path

import sentinel
from aviation_tools import AviationToolRegistry
from sentinel import (DEFAULTS, PushError, SentinelError, SentinelService, WebPushSender,
                      b64u_decode, b64u_encode, encrypt_web_push, ensure_schema, ecdsa_verify,
                      generate_key_pair, vapid_authorization)
from service import Workspace, build_observations, build_observations_months
from test_goal_planner import FixtureOfferProvider, StubEgress

UTC = dt.timezone.utc
DAY = 86400


def at(day, hour=0, minute=0):
    return dt.datetime(2026, 12, day, hour, minute, tzinfo=UTC).timestamp()


NOW = at(18, 10, 0)


def resolver_for(*addresses):
    def resolve(host, port=None, type=None):
        return [(2, 1, 6, "", (address, port or 443)) for address in addresses]
    return resolve


class RecordingResponse:
    def __init__(self, status=201):
        self.status = status

    def getcode(self):
        return self.status

    def read(self, limit=None):
        return b""

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class RecordingOpener:
    def __init__(self, status=201, fail=None):
        self.status = status
        self.fail = fail
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if self.fail is not None:
            raise self.fail
        return RecordingResponse(self.status)


class Fixture:
    """Mutable offer provider answers; a fresh registry makes every call real."""

    def __init__(self, search=None, reprice=None):
        self.now = [NOW]
        self.search = search or {}
        self.reprice = reprice or {}

    def registry(self):
        egress = StubEgress()
        egress.answers = {"search_flight_offers": lambda tool: self.search,
                          "reprice_offer": lambda tool: self.reprice}
        registry = AviationToolRegistry(clock=lambda: self.now[0], now=lambda: self.now[0], egress=egress)
        registry.register(FixtureOfferProvider())
        registry.enable("local", "local", "fixture")
        return registry


def offer(offer_id="off_1", amount=980.0, currency="CNY", valid_until="2026-12-18T12:00:00+00:00"):
    return {"offerId": offer_id, "amount": amount, "currency": currency,
            "validUntil": valid_until, "cabin": "Y"}


class SentinelBase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "workspace.db"
        self.ws = Workspace(self.path)
        self.svc = self.ws.sentinel
        self.svc.timezone = UTC
        self.rows = [{"carrier": "UA", "origin": "JFK", "destination": "LHR",
                      "typeCode": "789", "variantId": "B789"},
                     {"carrier": "BA", "origin": "JFK", "destination": "LHR",
                      "typeCode": "789", "variantId": "B789"}]
        self.observations = {"available": True, "month": "2026-09", "rows": self.rows,
                             "dataset": {"id": "fixture", "semantics": "observed"}}
        self.real_observation_provider = self.svc.observation_provider
        self.svc.observation_provider = lambda watch_id, watch_type, filter_body: self.observations

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def watch(self, **body):
        body.setdefault("type", "new_carrier")
        body.setdefault("filter", {"origin": "JFK", "destination": "LHR"})
        return self.svc.create_watch(body, now=NOW)

    def subscription(self, endpoint="https://push.example/send/abc", now=NOW):
        _, public = generate_key_pair()
        return self.svc.register_subscription({
            "endpoint": endpoint,
            "keys": {"p256dh": b64u_encode(public), "auth": b64u_encode(b"a" * 16)}},
            now=now)


class CryptoTests(unittest.TestCase):
    def test_aes_128_block_matches_the_fips_197_vector(self):
        key = bytes.fromhex("000102030405060708090a0b0c0d0e0f")
        plaintext = bytes.fromhex("00112233445566778899aabbccddeeff")
        ciphertext = sentinel._aes_block(sentinel._aes_expand_key(key), plaintext)
        self.assertEqual(ciphertext.hex(), "69c4e0d86a7b0430d8cdb78070b4c55a")

    def test_web_push_encryption_matches_the_rfc_8291_vector(self):
        decode = b64u_decode
        expected = decode(
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLoc"
            "InmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLV"
            "WGNWQexSgSxsj_Qulcy4a-fN")
        user_public = decode("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4")
        auth = decode("BTBZMqHH6r4Tts7J_aSIgg")
        sender_private = int.from_bytes(decode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), "big")
        sender_public = decode("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8")
        salt = decode("DGv6ra1nlYgDCS1FRnbzlw")
        plaintext = b"When I grow up, I want to be a watermelon"
        body = encrypt_web_push(user_public, auth, plaintext, as_private=sender_private,
                                as_public=sender_public, salt=salt)
        self.assertEqual(body, expected)
        self.assertEqual(len(body), 144)

    def test_vapid_jwt_has_the_expected_claims_and_signature(self):
        private, public = generate_key_pair()
        header = vapid_authorization(private, public, "https://push.example/send/abc",
                                     "https://localhost", NOW)
        self.assertTrue(header.startswith("vapid t="))
        token = header.split("t=", 1)[1].split(",", 1)[0]
        key = header.split("k=", 1)[1]
        self.assertEqual(b64u_decode(key), public)
        first, second, signature = token.split(".")
        claims = json.loads(b64u_decode(second))
        self.assertEqual(claims["aud"], "https://push.example")
        self.assertGreater(claims["exp"], NOW)
        self.assertLessEqual(claims["exp"], NOW + 24 * 3600)
        self.assertEqual(claims["sub"], "https://localhost")
        digest = sentinel.hashlib.sha256((first + "." + second).encode()).digest()
        raw = b64u_decode(signature)
        self.assertEqual(len(raw), 64)
        self.assertTrue(ecdsa_verify(public, digest, int.from_bytes(raw[:32], "big"),
                                     int.from_bytes(raw[32:], "big")))

    def test_rejects_points_that_are_not_on_p256(self):
        with self.assertRaises(ValueError):
            sentinel.point_from_bytes(b"\x04" + b"\x01" * 64)
        with self.assertRaises(ValueError):
            sentinel.point_from_bytes(b"\x02" + b"\x00" * 64)


class WatchChangeDetectionTests(SentinelBase):
    def test_new_carrier_watch_baselines_then_fires_once_per_new_carrier(self):
        watch = self.watch()
        first = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(first["outcome"], "baseline")
        self.assertEqual(self.svc.list_notifications(), [])
        second = self.svc.run_watch(watch["id"], now=NOW + 60)
        self.assertEqual(second["outcome"], "unchanged")
        self.assertEqual(self.svc.list_notifications(), [])
        self.rows.append({"carrier": "DL", "origin": "JFK", "destination": "LHR",
                          "typeCode": "763", "variantId": "B763"})
        third = self.svc.run_watch(watch["id"], now=NOW + 120)
        self.assertEqual(third["outcome"], "changed")
        self.assertEqual(len(third["notifications"]), 1)
        notifications = self.svc.list_notifications()
        self.assertEqual(len(notifications), 1)
        self.assertEqual(notifications[0]["state"], "pending")
        self.assertEqual(notifications[0]["data"]["carrier"], "DL")
        # Repeated identical results never notify again.
        for offset in (180, 240, 300):
            again = self.svc.run_watch(watch["id"], now=NOW + offset)
            self.assertEqual(again["outcome"], "unchanged")
            self.assertEqual(len(again["notifications"]), 0)
            # The state-based detector emits no finding for an already-known carrier.
            self.assertEqual(again["suppressed"], 0)
        self.assertEqual(len(self.svc.list_notifications()), 1)
        # A different substantive change is a new finding.
        self.rows.append({"carrier": "AA", "origin": "JFK", "destination": "LHR",
                          "typeCode": "77W", "variantId": "B77W"})
        fourth = self.svc.run_watch(watch["id"], now=NOW + 360)
        self.assertEqual(fourth["outcome"], "changed")
        self.assertEqual(len(fourth["notifications"]), 1)
        self.assertEqual(len(self.svc.list_notifications()), 2)

    def test_aircraft_type_watch_matches_variant_or_type_code_and_deduplicates(self):
        watch = self.watch(type="aircraft_type",
                           filter={"airport": "JFK", "target": "B789"})
        first = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(first["outcome"], "changed")
        self.assertEqual(len(first["notifications"]), 1)
        self.assertEqual(self.svc.list_notifications()[0]["data"]["rows"], 2)
        second = self.svc.run_watch(watch["id"], now=NOW + 60)
        self.assertEqual(second["outcome"], "unchanged")
        self.assertEqual(len(self.svc.list_notifications()), 1)
        # A raw type code matches too and carries its own key.
        raw = self.watch(type="aircraft_type", filter={"origin": "JFK", "target": "789"})
        hit = self.svc.run_watch(raw["id"], now=NOW)
        self.assertEqual(hit["outcome"], "changed")

    def test_airport_watch_reads_both_directions_of_the_pack(self):
        self.rows.append({"carrier": "LH", "origin": "FRA", "destination": "JFK",
                          "typeCode": "343", "variantId": "A343"})
        watch = self.watch(filter={"airport": "JFK"})
        self.svc.run_watch(watch["id"], now=NOW)  # baseline: UA, BA, LH
        self.rows.append({"carrier": "SQ", "origin": "SIN", "destination": "JFK",
                          "typeCode": "359", "variantId": "A359"})
        result = self.svc.run_watch(watch["id"], now=NOW + 60)
        self.assertEqual(result["outcome"], "changed")
        self.assertEqual(self.svc.list_notifications()[0]["data"]["carrier"], "SQ")

    def test_observation_source_absent_is_recorded_not_invented(self):
        self.observations = {"available": False, "reason": "observation pack is not built"}
        watch = self.watch(type="aircraft_type", filter={"airport": "JFK", "target": "B789"})
        result = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(result["outcome"], "unavailable")
        self.assertEqual(self.svc.list_notifications(), [])
        detail = self.svc.get_watch(watch["id"], include_history=True)
        self.assertEqual(detail["lastStatus"], "ok")
        self.assertEqual(detail["runs"][0]["outcome"], "unavailable")

    def test_real_pack_observation_provider_reads_the_latest_month(self):
        provider = self.real_observation_provider
        if not provider(None, "new_carrier", {}).get("available"):
            self.skipTest("observation pack is not built")
        latest = build_observations_months()["months"][-1]["month"]
        sample = build_observations(latest, limit=1)["rows"][0]
        evidence = provider(None, "new_carrier", {
            "origin": sample["origin"], "destination": sample["destination"]})
        self.assertTrue(evidence["available"])
        self.assertEqual(evidence["month"], latest)
        self.assertGreater(len(evidence["rows"]), 0)
        self.assertTrue(all(row["origin"] == sample["origin"] and row["destination"] == sample["destination"]
                            for row in evidence["rows"]))


class NotificationPolicyTests(SentinelBase):
    def test_quiet_hours_hold_an_immediate_notification_until_the_quiet_end(self):
        self.rows.append({"carrier": "DL", "origin": "JFK", "destination": "LHR",
                          "typeCode": "763", "variantId": "B763"})
        watch = self.watch(type="aircraft_type", filter={"origin": "JFK", "destination": "LHR", "target": "B763"})
        late = at(18, 23, 0)
        queued = self.svc.run_watch(watch["id"], now=late)
        self.assertEqual(queued["outcome"], "changed")
        notification = self.svc.list_notifications()[0]
        self.assertEqual(notification["state"], "pending")
        self.assertEqual(notification["deliverAt"], "2026-12-19T08:00:00Z")
        self.subscription(now=late)
        self.svc.sender = RecordingSender()
        before = at(19, 7, 59)
        self.svc.tick(now=before)
        self.assertEqual(self.svc.list_notifications()[0]["state"], "pending")
        self.assertEqual(self.svc.sender.sent, [])
        self.svc.tick(now=at(19, 8, 0))
        self.assertEqual(self.svc.list_notifications()[0]["state"], "delivered")
        self.assertEqual(len(self.svc.sender.sent), 1)

    def test_quiet_hours_are_editable_and_disableable(self):
        self.rows.append({"carrier": "DL", "origin": "JFK", "destination": "LHR",
                          "typeCode": "763", "variantId": "B763"})
        updated = self.svc.update_settings({"quietHours": {"enabled": False, "start": "23:00", "end": "07:00"}})
        self.assertEqual(updated["quietHours"], {"enabled": False, "start": "23:00", "end": "07:00"})
        watch = self.watch(type="aircraft_type", filter={"origin": "JFK", "destination": "LHR", "target": "B763"})
        late = at(18, 23, 0)
        self.svc.run_watch(watch["id"], now=late)
        self.assertEqual(self.svc.list_notifications()[0]["deliverAt"], "2026-12-18T23:00:00Z")
        with self.assertRaises(SentinelError):
            self.svc.update_settings({"quietHours": {"start": "bad"}})
        with self.assertRaises(SentinelError):
            self.svc.update_settings({"quietHours": {"start": "08:00", "end": "08:00"}})

    def test_digest_batches_pending_changes_into_one_notification_at_nine_local(self):
        daily = self.watch(type="aircraft_type", mode="digest",
                           filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
        first = self.svc.run_watch(daily["id"], now=NOW)
        self.assertEqual(first["notifications"][0]["deliverAt"], "2026-12-19T09:00:00Z")
        # A second change on the same watch merges into the same 09:00 digest.
        self.svc.update_watch(daily["id"], {"filter": {"origin": "JFK", "destination": "LHR", "target": "789"}},
                              now=NOW + 60)
        second = self.svc.run_watch(daily["id"], now=NOW + 3600)
        self.assertEqual(second["notifications"][0]["deliverAt"], "2026-12-19T09:00:00Z")
        self.subscription(now=NOW)
        self.svc.sender = RecordingSender()
        self.svc.tick(now=at(19, 8, 59))
        self.assertEqual(self.svc.sender.sent, [])
        self.svc.tick(now=at(19, 9, 0))
        self.assertEqual(len(self.svc.sender.sent), 1)
        payload = self.svc.sender.sent[0]
        self.assertEqual(payload["kind"], "digest")
        self.assertEqual(payload["count"], 2)
        states = [row["state"] for row in self.svc.list_notifications(watch_id=daily["id"])]
        self.assertEqual(states, ["delivered", "delivered"])
        # A digest batch counts once against the daily budget.
        self.assertEqual(self.svc._budget_used(daily["id"], at(19, 9, 0)), 1)

    def test_digest_is_opt_in_and_immediate_is_the_default(self):
        watch = self.watch(type="aircraft_type", filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
        self.assertEqual(watch["mode"], "immediate")
        self.assertEqual(watch["policy"]["digest"]["enabled"], False)
        digest = self.watch(type="aircraft_type", mode="digest",
                            filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
        self.assertEqual(digest["policy"]["digest"]["enabled"], True)
        self.assertEqual(digest["policy"]["digest"]["time"], "09:00")

    def test_digest_time_is_editable_and_follows_local_timezone(self):
        self.svc.update_settings({"digest": {"time": "07:30"}})
        east = dt.timezone(dt.timedelta(hours=8))
        self.svc.timezone = east
        watch = self.watch(type="aircraft_type", mode="digest", quietHours={"enabled": False},
                           filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
        # 2026-12-18 10:00 UTC is 18:00 in UTC+8, so the next 07:30 is 23:30 UTC.
        self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(self.svc.list_notifications()[0]["deliverAt"], "2026-12-18T23:30:00Z")

    def test_ignore_mode_records_the_run_but_never_notifies(self):
        watch = self.watch(type="aircraft_type", mode="ignore",
                           filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
        result = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(result["outcome"], "ignored")
        self.assertEqual(self.svc.list_notifications(), [])
        self.assertEqual(self.svc.get_watch(watch["id"], include_history=True)["runs"][0]["status"], "ok")

    def test_cooldown_defers_a_second_immediate_notification(self):
        watch = self.watch(type="aircraft_type",
                           filter={"origin": "JFK", "destination": "LHR", "target": "B789"},
                           quietHours={"enabled": False}, cooldownSeconds=3600)
        self.svc.run_watch(watch["id"], now=NOW)
        self.subscription(now=NOW)
        self.svc.sender = RecordingSender()
        self.svc.tick(now=NOW)  # first delivered at 10:00
        self.assertEqual(len(self.svc.sender.sent), 1)
        self.svc.update_watch(watch["id"], {"filter": {"origin": "JFK", "destination": "LHR", "target": "789"}},
                              now=NOW + 10)
        second = self.svc.run_watch(watch["id"], now=NOW + 20)
        self.assertEqual(second["notifications"][0]["deliverAt"], "2026-12-18T11:00:00Z")
        self.svc.tick(now=NOW + 1800)
        self.assertEqual(len(self.svc.sender.sent), 1)
        self.svc.tick(now=NOW + 3600)
        self.assertEqual(len(self.svc.sender.sent), 2)

    def test_changes_during_cooldown_coalesce_into_the_next_notification(self):
        watch = self.watch(type="new_carrier",
                           filter={"origin": "JFK", "destination": "LHR"},
                           quietHours={"enabled": False}, cooldownSeconds=3600)
        self.svc.run_watch(watch["id"], now=NOW)  # baseline
        self.rows.append({"carrier": "DL", "origin": "JFK", "destination": "LHR",
                          "typeCode": "763", "variantId": "B763"})
        first = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(first["outcome"], "changed")
        self.subscription(now=NOW)
        self.svc.sender = RecordingSender()
        self.svc.tick(now=NOW)  # first delivered at 10:00
        self.assertEqual(len(self.svc.sender.sent), 1)
        self.rows.append({"carrier": "AA", "origin": "JFK", "destination": "LHR",
                          "typeCode": "77W", "variantId": "B77W"})
        second = self.svc.run_watch(watch["id"], now=NOW + 10)
        self.rows.append({"carrier": "LX", "origin": "JFK", "destination": "LHR",
                          "typeCode": "359", "variantId": "A359"})
        third = self.svc.run_watch(watch["id"], now=NOW + 20)
        self.assertEqual(second["notifications"][0]["deliverAt"], "2026-12-18T11:00:00Z")
        self.assertEqual(third["notifications"][0]["deliverAt"], "2026-12-18T11:00:00Z")
        self.svc.tick(now=NOW + 1800)
        self.assertEqual(len(self.svc.sender.sent), 1)
        self.svc.tick(now=NOW + 3600)
        self.assertEqual(len(self.svc.sender.sent), 2)
        self.assertEqual(self.svc.sender.sent[1]["count"], 2)
        states = [row["state"] for row in self.svc.list_notifications(watch_id=watch["id"])]
        self.assertEqual(states.count("delivered"), 3)
        # Nothing else is delivered later from the coalesced changes.
        self.svc.tick(now=NOW + 7200)
        self.assertEqual(len(self.svc.sender.sent), 2)

    def test_ttl_drops_a_notification_held_past_its_expiry(self):
        watch = self.watch(type="aircraft_type",
                           filter={"origin": "JFK", "destination": "LHR", "target": "B789"},
                           ttlSeconds=60)
        late = at(18, 23, 0)
        self.svc.run_watch(watch["id"], now=late)
        self.subscription(now=late)
        self.svc.sender = RecordingSender()
        self.svc.tick(now=late + 61)
        self.assertEqual(self.svc.list_notifications()[0]["state"], "expired")
        self.assertEqual(self.svc.sender.sent, [])

    def test_budget_is_three_per_watch_per_local_day_and_resets_at_midnight(self):
        watch = self.watch(type="aircraft_type",
                           filter={"origin": "JFK", "destination": "LHR", "target": "B789"},
                           quietHours={"enabled": False}, cooldownSeconds=0,
                           budget={"notifications": 3})
        self.subscription(now=NOW)
        self.svc.sender = RecordingSender()
        # Four distinct findings on the same watch within one day.
        for index, target in enumerate(("789", "788", "77W", "359")):
            self.rows.append({"carrier": "XX", "origin": "JFK", "destination": "LHR",
                              "typeCode": target, "variantId": target})
            self.svc.update_watch(watch["id"], {"filter": {
                "origin": "JFK", "destination": "LHR", "target": target}}, now=NOW + index)
            self.svc.run_watch(watch["id"], now=NOW + index)
        for _ in range(4):
            self.svc.tick(now=NOW + 100)
        self.assertEqual(len(self.svc.sender.sent), 3)
        pending = [row for row in self.svc.list_notifications(watch_id=watch["id"]) if row["state"] == "pending"]
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["deliverAt"], "2026-12-19T00:00:00Z")
        self.svc.tick(now=at(19, 0, 1))
        self.assertEqual(len(self.svc.sender.sent), 4)
        self.assertEqual(self.svc.list_notifications(watch_id=watch["id"])[0]["state"], "delivered")

    def test_end_condition_disables_the_watch(self):
        watch = self.watch(type="aircraft_type",
                           filter={"origin": "JFK", "destination": "LHR", "target": "A388"},
                           endAt="2026-12-18T11:00:00+00:00")
        self.svc.tick(now=NOW)
        self.assertTrue(self.svc.get_watch(watch["id"])["enabled"])
        self.svc.tick(now=at(18, 11, 1))
        ended = self.svc.get_watch(watch["id"])
        self.assertFalse(ended["enabled"])
        self.assertEqual(ended["lastStatus"], "ended")
        self.assertEqual(self.svc.list_notifications(), [])


class OfferWatchTests(SentinelBase):
    def setUp(self):
        super().setUp()
        self.fixture = Fixture(
            search={"offers": [offer()]},
            reprice={"offerId": "off_1", "amount": 980.0, "currency": "CNY",
                     "validUntil": "2026-12-18T12:00:00+00:00", "stillAvailable": True})
        self.svc.registry_provider = self.fixture.registry

    def offer_watch(self, **extra):
        body = {"type": "offer", "filter": {"origin": "CLT", "destination": "LHR",
                                            "dateFrom": "2026-09-01", "dateTo": "2026-09-30"},
                "quietHours": {"enabled": False}}
        body.update(extra)
        return self.svc.create_watch(body, now=NOW)

    def test_expired_or_unavailable_offers_are_never_notified(self):
        self.fixture.reprice = {"offerId": "off_1", "amount": 980.0, "currency": "CNY",
                                "validUntil": "2026-12-18T09:00:00+00:00", "stillAvailable": True}
        watch = self.offer_watch()
        expired = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(expired["outcome"], "empty")
        self.assertEqual(self.svc.list_notifications(), [])
        self.fixture.reprice = {"offerId": "off_1", "amount": 980.0, "currency": "CNY",
                                "validUntil": "2026-12-18T12:00:00+00:00", "stillAvailable": False}
        unavailable = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(unavailable["outcome"], "empty")
        self.assertEqual(self.svc.list_notifications(), [])
        self.fixture.reprice = {"offerId": "off_1", "amount": 980.0, "currency": "CNY",
                                "validUntil": "2026-12-18T12:00:00+00:00", "stillAvailable": True}
        valid = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(valid["outcome"], "changed")
        self.assertEqual(len(self.svc.list_notifications()), 1)

    def test_offer_notification_drops_when_the_quote_expires_before_delivery(self):
        watch = self.offer_watch()
        self.svc.run_watch(watch["id"], now=NOW)
        notification = self.svc.list_notifications()[0]
        self.assertEqual(notification["expiresAt"], "2026-12-18T12:00:00Z")
        self.subscription(now=NOW)
        self.svc.sender = RecordingSender()
        self.svc.tick(now=at(18, 12, 0))
        self.assertEqual(self.svc.list_notifications()[0]["state"], "expired")
        self.assertEqual(self.svc.sender.sent, [])

    def test_offer_is_revalidated_again_at_delivery_and_dropped_if_stale(self):
        watch = self.offer_watch(quietHours={"enabled": True, "start": "22:00", "end": "08:00"})
        late = at(18, 23, 0)
        self.fixture.now[0] = late
        self.fixture.reprice = {"offerId": "off_1", "amount": 980.0, "currency": "CNY",
                                "validUntil": "2026-12-20T12:00:00+00:00", "stillAvailable": True}
        self.svc.run_watch(watch["id"], now=late)
        self.assertEqual(self.svc.list_notifications()[0]["state"], "pending")
        self.subscription(now=late)
        self.svc.sender = RecordingSender()
        # Before the 08:00 release the provider says the offer is gone.
        self.fixture.now[0] = at(19, 8, 0)
        self.fixture.reprice = {"offerId": "off_1", "amount": 980.0, "currency": "CNY",
                                "validUntil": "2026-12-20T12:00:00+00:00", "stillAvailable": False}
        self.svc.tick(now=at(19, 8, 0))
        self.assertEqual(self.svc.list_notifications()[0]["state"], "dropped")
        self.assertEqual(self.svc.sender.sent, [])

    def test_price_change_is_a_new_substantive_change(self):
        watch = self.offer_watch()
        self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(len(self.svc.list_notifications()), 1)
        # Identical revalidated price: no second notification.
        self.svc.run_watch(watch["id"], now=NOW + 60)
        self.assertEqual(len(self.svc.list_notifications()), 1)
        self.fixture.search = {"offers": [offer(amount=1050.0)]}
        self.fixture.reprice = {"offerId": "off_1", "amount": 1050.0, "currency": "CNY",
                                "validUntil": "2026-12-18T12:00:00+00:00", "stillAvailable": True}
        self.svc.run_watch(watch["id"], now=NOW + 120)
        self.assertEqual(len(self.svc.list_notifications()), 2)

    def test_no_offer_provider_is_honest_and_never_egresses(self):
        self.svc.registry_provider = lambda: None
        watch = self.offer_watch()
        result = self.svc.run_watch(watch["id"], now=NOW)
        self.assertEqual(result["outcome"], "not_configured")
        self.assertEqual(self.svc.list_notifications(), [])


class RecordingSender:
    def __init__(self, fail=None):
        self.sent = []
        self.fail = fail

    def send(self, subscription, payload, private, public, subject, now=None):
        if self.fail is not None:
            raise self.fail
        self.sent.append(json.loads(payload.decode("utf-8")))
        return {"ok": True, "status": 201}


class PushDeliveryTests(SentinelBase):
    def setUp(self):
        super().setUp()
        self.rows.append({"carrier": "DL", "origin": "JFK", "destination": "LHR",
                          "typeCode": "763", "variantId": "B763"})
        self.watch = self.watch(type="aircraft_type",
                                filter={"origin": "JFK", "destination": "LHR", "target": "B763"},
                                quietHours={"enabled": False})

    def test_push_sender_posts_encrypted_vapid_request_to_the_subscription_endpoint(self):
        subscription = {"endpoint": "https://push.example/send/abc", "p256dh": "", "auth": ""}
        _, user_public = generate_key_pair()
        subscription["p256dh"] = b64u_encode(user_public)
        subscription["auth"] = b64u_encode(b"b" * 16)
        vapid_private, vapid_public = generate_key_pair()
        opener = RecordingOpener(201)
        sender = WebPushSender(clock=lambda: NOW, resolver=resolver_for("93.184.216.34"), opener=opener)
        result = sender.send(subscription, json.dumps({"title": "hello"}).encode(),
                             vapid_private, vapid_public, "https://localhost", now=NOW)
        self.assertEqual(result, {"ok": True, "status": 201})
        self.assertEqual(len(opener.requests), 1)
        request = opener.requests[0]
        self.assertEqual(request.full_url, "https://push.example/send/abc")
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.get_header("Content-encoding"), "aes128gcm")
        authorization = request.get_header("Authorization")
        self.assertTrue(authorization.startswith("vapid t="))
        body = request.data
        self.assertEqual(len(body), 86 + len(json.dumps({"title": "hello"})) + 1 + 16)
        self.assertEqual(int.from_bytes(body[16:20], "big"), 4096)
        self.assertEqual(body[20], 65)
        self.assertEqual(body[21], 4)

    def test_push_sender_uses_getaddrinfo_for_a_real_shaped_hostname_by_default(self):
        subscription = {"endpoint": "https://fcm.googleapis.com/fcm/send/abc", "p256dh": "", "auth": ""}
        _, user_public = generate_key_pair()
        subscription["p256dh"] = b64u_encode(user_public)
        subscription["auth"] = b64u_encode(b"b" * 16)
        vapid_private, vapid_public = generate_key_pair()
        opener = RecordingOpener(201)
        sender = WebPushSender(clock=lambda: NOW, opener=opener)
        answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]
        with unittest.mock.patch.object(sentinel.socket, "getaddrinfo", return_value=answers) as lookup:
            result = sender.send(subscription, json.dumps({"title": "hello"}).encode(),
                                 vapid_private, vapid_public, "https://localhost", now=NOW)
        self.assertEqual(result, {"ok": True, "status": 201})
        lookup.assert_called_once_with("fcm.googleapis.com", 443, type=socket.SOCK_STREAM)
        self.assertEqual(opener.requests[0].full_url, "https://fcm.googleapis.com/fcm/send/abc")

    def test_vapid_subject_validation_fails_closed(self):
        for bad in ("http://example.com", "https://", "mailto:no-at-sign",
                    "https://user:pass@example.com", "https://example.com/#frag",
                    "https://example.com/" + "a" * 200, "https://example.com/ with space"):
            with self.assertRaises(SentinelError):
                SentinelService(self.ws.db, vapid_subject=bad)
        self.assertEqual(sentinel.validate_vapid_subject(""), "https://localhost")
        self.assertEqual(sentinel.validate_vapid_subject("mailto:ops@example.org"),
                         "mailto:ops@example.org")

    def test_network_send_happens_outside_the_workspace_lock_and_is_bounded(self):
        svc = self.svc
        observed = {}

        def probe():
            acquired = svc.lock.acquire(timeout=0.2)
            observed["acquired"] = acquired
            if acquired:
                svc.lock.release()

        class ProbeSender:
            def __init__(self):
                self.calls = 0

            def send(self, *args, **kwargs):
                self.calls += 1
                thread = threading.Thread(target=probe)
                thread.start()
                thread.join()
                return {"ok": True, "status": 201}

        sender = ProbeSender()
        svc.sender = sender
        self.subscription(endpoint="https://push.example/send/1", now=NOW)
        self.subscription(endpoint="https://push.example/send/2", now=NOW)
        self.subscription(endpoint="https://push.example/send/3", now=NOW)
        svc.run_watch(self.watch["id"], now=NOW)
        svc.max_push_send_attempts_per_tick = 2
        svc.tick(now=NOW)
        self.assertTrue(observed.get("acquired"))
        self.assertEqual(sender.calls, 2)
        self.assertEqual(svc.list_notifications()[0]["state"], "delivered")

    def test_invalid_endpoint_response_removes_the_subscription_immediately(self):
        subscription = self.subscription()
        self.svc.sender = WebPushSender(clock=lambda: NOW, resolver=resolver_for("93.184.216.34"),
                                        opener=RecordingOpener(fail=urllib.error.HTTPError(
                                            "https://push.example/send/abc", 410, "Gone", {}, None)))
        self.svc.run_watch(self.watch["id"], now=NOW)
        self.svc.tick(now=NOW + 1)
        self.assertEqual(self.svc.list_subscriptions(), [])
        pending = self.svc.list_notifications()[0]
        self.assertEqual(pending["state"], "pending")
        self.assertEqual(pending["attempts"], 1)
        self.assertIn("no push subscription", pending["lastError"] or "")

    def test_delivery_without_any_subscription_waits_for_one(self):
        self.svc.run_watch(self.watch["id"], now=NOW)
        self.svc.tick(now=NOW + 1)
        pending = self.svc.list_notifications()[0]
        self.assertEqual(pending["state"], "pending")
        self.assertEqual(pending["attempts"], 1)
        self.assertEqual(pending["lastError"], "no push subscription")
        self.subscription(now=NOW + 2)
        self.svc.sender = RecordingSender()
        self.svc.tick(now=NOW + 10)
        self.assertEqual(self.svc.list_notifications()[0]["state"], "delivered")
        self.assertEqual(len(self.svc.sender.sent), 1)

    def test_subscriptions_are_metadata_only_and_user_removable(self):
        created = self.subscription()
        self.assertEqual(set(created), {"id", "created", "lastSuccessAt", "lastFailureAt", "failureCount"})
        listed = self.svc.list_subscriptions()
        self.assertEqual(len(listed), 1)
        self.assertNotIn("endpoint", json.dumps(listed))
        removed = self.svc.remove_subscription(created["id"])
        self.assertTrue(removed["removed"])
        self.assertEqual(self.svc.list_subscriptions(), [])
        with self.assertRaises(SentinelError) as error:
            self.svc.remove_subscription(created["id"])
        self.assertEqual(error.exception.status, 404)

    def test_subscriptions_idle_for_ninety_days_are_cleaned_up(self):
        old = self.subscription(endpoint="https://push.example/old", now=NOW)
        recent = self.subscription(endpoint="https://push.example/recent", now=NOW)
        self.ws.db.execute("UPDATE sentinel_push_subscriptions SET last_success_at=? WHERE id=?",
                           (NOW + 90 * DAY - 10, recent["id"]))
        self.svc.sender = RecordingSender()
        self.svc.tick(now=NOW + 90 * DAY + 1)
        ids = [row["id"] for row in self.svc.list_subscriptions()]
        self.assertEqual(ids, [recent["id"]])
        self.assertNotIn(old["id"], ids)

    def test_push_failure_retries_with_backoff_and_keeps_the_subscription(self):
        self.subscription()
        self.svc.run_watch(self.watch["id"], now=NOW)
        self.svc.sender = RecordingSender(fail=PushError("push service unavailable", kind="failed"))
        self.svc.tick(now=NOW + 1)
        pending = self.svc.list_notifications()[0]
        self.assertEqual(pending["state"], "pending")
        self.assertEqual(pending["attempts"], 1)
        self.assertGreaterEqual(pending["deliverAt"], "2026-12-18T10:00:06Z")
        details = self.svc.list_subscriptions()[0]
        self.assertEqual(details["failureCount"], 1)
        self.svc.sender = RecordingSender()
        self.svc.tick(now=NOW + 10)
        self.assertEqual(self.svc.list_notifications()[0]["state"], "delivered")
        details = self.svc.list_subscriptions()[0]
        self.assertEqual(details["failureCount"], 0)
        self.assertIsNotNone(details["lastSuccessAt"])

    def test_subscription_registration_validates_keys_and_endpoint(self):
        _, public = generate_key_pair()
        with self.assertRaises(SentinelError) as error:
            self.svc.register_subscription({"endpoint": "http://push.example/x",
                                            "keys": {"p256dh": b64u_encode(public), "auth": b64u_encode(b"a" * 16)}})
        self.assertEqual(error.exception.status, 400)
        with self.assertRaises(SentinelError):
            self.svc.register_subscription({"endpoint": "https://127.0.0.1/x",
                                            "keys": {"p256dh": b64u_encode(public), "auth": b64u_encode(b"a" * 16)}})
        with self.assertRaises(SentinelError):
            self.svc.register_subscription({"endpoint": "https://push.example/x",
                                            "keys": {"p256dh": b64u_encode(b"not-a-point"), "auth": b64u_encode(b"a" * 16)}})
        with self.assertRaises(SentinelError):
            self.svc.register_subscription({"endpoint": "https://push.example/x",
                                            "keys": {"p256dh": b64u_encode(public), "auth": b64u_encode(b"short")}})


class SchedulerAndBackoffTests(SentinelBase):
    def test_failure_backoff_is_bounded_and_records_the_run(self):
        def failing(*args):
            raise RuntimeError("pack broke")
        self.svc.observation_provider = failing
        watch = self.watch(type="aircraft_type", filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
        self.svc.tick(now=NOW)
        first = self.svc.get_watch(watch["id"], include_history=True)
        self.assertEqual(first["lastStatus"], "failed")
        self.assertEqual(first["failureCount"], 1)
        self.assertEqual(first["nextRunAt"], "2026-12-18T10:00:05Z")
        self.assertEqual(first["runs"][0]["outcome"], "error")
        self.assertFalse(self.svc.tick(now=NOW + 4))
        self.svc.tick(now=NOW + 5)
        second = self.svc.get_watch(watch["id"])
        self.assertEqual(second["failureCount"], 2)
        self.assertEqual(second["nextRunAt"], "2026-12-18T10:00:25Z")
        self.assertEqual(self.svc.list_notifications(), [])

    def test_lease_and_fence_skip_a_watch_that_is_already_running(self):
        watch = self.watch(type="aircraft_type", filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
        self.ws.db.execute("UPDATE watch_specs SET lease=? WHERE id=?", (NOW + 60, watch["id"]))
        self.assertFalse(self.svc.tick(now=NOW))
        self.assertEqual(self.svc.list_notifications(), [])
        # Once the lease is stale the watch is recovered on a later tick.
        self.svc.tick(now=NOW + 60 + sentinel.LEASE_SECONDS + 1)
        self.assertEqual(len(self.svc.list_notifications()), 1)

    def test_tick_runs_a_bounded_number_of_watches(self):
        watches = [self.watch(type="aircraft_type",
                              filter={"origin": "JFK", "destination": "LHR", "target": "B789"})
                   for _ in range(3)]
        self.svc.max_runs_per_tick = 2
        self.svc.tick(now=NOW)
        states = [self.svc.get_watch(watch["id"])["lastStatus"] for watch in watches]
        self.assertEqual(states.count("ok"), 2)
        self.assertEqual(states.count(None), 1)
        self.svc.tick(now=NOW)
        states = [self.svc.get_watch(watch["id"])["lastStatus"] for watch in watches]
        self.assertEqual(states.count("ok"), 3)

    def test_watch_rejects_unknown_fields_and_bad_filters(self):
        with self.assertRaises(SentinelError):
            self.svc.create_watch({"type": "new_carrier", "filter": {"origin": "JFK"}, "surprise": 1})
        with self.assertRaises(SentinelError):
            self.svc.create_watch({"type": "new_carrier", "filter": {"origin": "JFK", "destination": "LHR"},
                                   "frequencySeconds": 10})
        with self.assertRaises(SentinelError):
            self.svc.create_watch({"type": "aircraft_type", "filter": {"airport": "JFK"}})
        with self.assertRaises(SentinelError):
            self.svc.create_watch({"type": "offer", "filter": {"origin": "CLT", "destination": "LHR",
                                                               "dateFrom": "2026-09-30", "dateTo": "2026-09-01"}})
        with self.assertRaises(SentinelError):
            self.svc.create_watch({"type": "new_carrier", "filter": {"airport": "JFK", "origin": "JFK"}})
        with self.assertRaises(SentinelError):
            self.svc.create_watch({"type": "retirement", "filter": {"airport": "JFK"}})

    def test_watch_crud_and_events(self):
        watch = self.watch(type="aircraft_type", name="787 into JFK",
                           filter={"airport": "JFK", "target": "B789"})
        self.assertEqual(watch["frequencySeconds"], 21600)
        self.assertEqual(watch["policy"]["quietHours"], DEFAULTS["quietHours"])
        listed = self.svc.list_watches()
        self.assertEqual([item["id"] for item in listed], [watch["id"]])
        updated = self.svc.update_watch(watch["id"], {"enabled": False, "name": "paused"}, now=NOW + 1)
        self.assertFalse(updated["enabled"])
        self.assertEqual(updated["name"], "paused")
        self.svc.tick(now=NOW + 1000)
        self.assertIsNone(self.svc.get_watch(watch["id"])["lastRunAt"])
        deleted = self.svc.delete_watch(watch["id"])
        self.assertTrue(deleted["removed"])
        with self.assertRaises(SentinelError) as error:
            self.svc.get_watch(watch["id"])
        self.assertEqual(error.exception.status, 404)

    def test_additive_migration_upgrades_an_existing_workspace(self):
        self.ws.close()
        connection = sqlite3.connect(self.path)
        for table in ("sentinel_settings", "watch_specs", "watch_runs", "watch_events",
                      "sentinel_notifications", "sentinel_push_subscriptions", "sentinel_vapid"):
            connection.execute("DROP TABLE IF EXISTS " + table)
        connection.commit()
        connection.close()
        reopened = Workspace(self.path)
        try:
            names = {row["name"] for row in reopened.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            for table in ("watch_specs", "watch_runs", "watch_events", "sentinel_notifications",
                          "sentinel_push_subscriptions", "sentinel_vapid", "sentinel_settings"):
                self.assertIn(table, names)
            self.assertEqual(reopened.sentinel.settings()["cooldownSeconds"], 21600)
            self.assertTrue(reopened.state()["state"] is not None)
        finally:
            reopened.close()

    def test_vapid_key_is_generated_node_side_and_stable(self):
        empty = Workspace(Path(self.temp.name) / "vapid.db")
        try:
            first = empty.sentinel.vapid_key()
            self.assertEqual(first["algorithm"], "ES256")
            raw = b64u_decode(first["publicKey"])
            self.assertEqual(len(raw), 65)
            self.assertEqual(raw[0], 4)
            sentinel.point_from_bytes(raw)
            second = empty.sentinel.vapid_key()
            self.assertEqual(first["publicKey"], second["publicKey"])
            row = empty.db.execute("SELECT private_key FROM sentinel_vapid WHERE id=1").fetchone()
            private = int.from_bytes(b64u_decode(row["private_key"]), "big")
            self.assertEqual(sentinel.point_bytes(sentinel._scalar_mult(private, sentinel._G)), raw)
        finally:
            empty.close()


class SentinelRouteTests(unittest.TestCase):
    def setUp(self):
        from test_tool_routes import Node
        self.node = Node(self)
        self.token = self.node.local_token()

    def test_sentinel_routes_require_the_local_token(self):
        for method, path in (("GET", "/api/sentinel/settings"), ("GET", "/api/sentinel/watches"),
                             ("GET", "/api/sentinel/push/key"),
                             ("GET", "/api/sentinel/push/subscriptions")):
            self.assertEqual(self.node.call(method, path).status, 401)

    def test_settings_defaults_and_editing(self):
        response = self.node.call("GET", "/api/sentinel/settings", token=self.token)
        self.assertEqual(response.status, 200)
        payload = response.json()
        self.assertEqual(payload["quietHours"], {"enabled": True, "start": "22:00", "end": "08:00"})
        self.assertEqual(payload["digest"], {"enabled": False, "time": "09:00"})
        self.assertEqual(payload["minimumIntervalSeconds"], 3600)
        self.assertEqual(payload["defaultIntervalSeconds"], 21600)
        self.assertEqual(payload["budget"]["notifications"], 3)
        self.assertEqual(payload["cooldownSeconds"], 21600)
        self.assertEqual(payload["ttlSeconds"], 86400)
        updated = self.node.call("POST", "/api/sentinel/settings",
                                 body={"quietHours": {"enabled": False}}, token=self.token)
        self.assertEqual(updated.status, 200)
        self.assertFalse(updated.json()["quietHours"]["enabled"])
        bad = self.node.call("POST", "/api/sentinel/settings", body={"cooldownSeconds": -1}, token=self.token)
        self.assertEqual(bad.status, 400)
        # Approved minimum interval is one hour; shorter values are rejected.
        for value in (60, 3599):
            short = self.node.call("POST", "/api/sentinel/settings",
                                   body={"minimumIntervalSeconds": value}, token=self.token)
            self.assertEqual(short.status, 400)
        short_default = self.node.call("POST", "/api/sentinel/settings",
                                       body={"defaultIntervalSeconds": 1800}, token=self.token)
        self.assertEqual(short_default.status, 400)
        raised = self.node.call("POST", "/api/sentinel/settings",
                                body={"minimumIntervalSeconds": 7200, "defaultIntervalSeconds": 10800},
                                token=self.token)
        self.assertEqual(raised.status, 200)
        self.assertEqual(raised.json()["minimumIntervalSeconds"], 7200)

    def test_push_key_and_subscription_lifecycle(self):
        key = self.node.call("GET", "/api/sentinel/push/key", token=self.token)
        self.assertEqual(key.status, 200)
        payload = key.json()
        public = b64u_decode(payload["publicKey"])
        self.assertEqual(len(public), 65)
        sentinel.point_from_bytes(public)
        _, user_public = generate_key_pair()
        registered = self.node.call("POST", "/api/sentinel/push/subscriptions", token=self.token, body={
            "endpoint": "https://push.example/send/abc",
            "keys": {"p256dh": b64u_encode(user_public), "auth": b64u_encode(b"c" * 16)}})
        self.assertEqual(registered.status, 201)
        subscription = registered.json()
        self.assertEqual(set(subscription), {"id", "created", "lastSuccessAt", "lastFailureAt", "failureCount"})
        listed = self.node.call("GET", "/api/sentinel/push/subscriptions", token=self.token).json()
        self.assertEqual([row["id"] for row in listed["subscriptions"]], [subscription["id"]])
        removed = self.node.call("POST", "/api/sentinel/push/subscriptions/%s/delete" % subscription["id"],
                                 token=self.token, body={})
        self.assertEqual(removed.status, 200)
        self.assertEqual(self.node.call("GET", "/api/sentinel/push/subscriptions", token=self.token)
                         .json()["subscriptions"], [])
        bad = self.node.call("POST", "/api/sentinel/push/subscriptions", token=self.token, body={
            "endpoint": "http://push.example/send/abc",
            "keys": {"p256dh": b64u_encode(user_public), "auth": b64u_encode(b"c" * 16)}})
        self.assertEqual(bad.status, 400)

    def test_watch_lifecycle_and_manual_run(self):
        latest = build_observations_months()["months"][-1]["month"]
        rows = build_observations(latest, limit=50)["rows"]
        sample = next(row for row in rows if row["variantId"] or row["typeCode"])
        target = sample["variantId"] or sample["typeCode"]
        created = self.node.call("POST", "/api/sentinel/watches", token=self.token, body={
            "type": "aircraft_type", "enabled": False,
            "filter": {"origin": sample["origin"], "destination": sample["destination"],
                       "target": target}})
        self.assertEqual(created.status, 201)
        watch = created.json()
        self.assertEqual(watch["mode"], "immediate")
        self.assertEqual(watch["policy"]["quietHours"]["start"], "22:00")
        listed = self.node.call("GET", "/api/sentinel/watches", token=self.token).json()
        self.assertEqual([row["id"] for row in listed["watches"]], [watch["id"]])
        ran = self.node.call("POST", "/api/sentinel/watches/%s/run" % watch["id"], token=self.token, body={})
        self.assertEqual(ran.status, 200)
        self.assertEqual(ran.json()["outcome"], "changed")
        notifications = self.node.call("GET", "/api/sentinel/notifications", token=self.token).json()
        self.assertEqual(len(notifications["notifications"]), 1)
        self.assertEqual(notifications["notifications"][0]["state"], "pending")
        updated = self.node.call("POST", "/api/sentinel/watches/%s/update" % watch["id"],
                                 token=self.token, body={"enabled": True})
        self.assertEqual(updated.status, 200)
        self.assertTrue(updated.json()["enabled"])
        deleted = self.node.call("POST", "/api/sentinel/watches/%s/delete" % watch["id"],
                                 token=self.token, body={})
        self.assertEqual(deleted.status, 200)
        self.assertEqual(self.node.call("GET", "/api/sentinel/watches", token=self.token)
                         .json()["watches"], [])

    def test_invalid_watch_is_refused_with_400(self):
        response = self.node.call("POST", "/api/sentinel/watches", token=self.token, body={
            "type": "offer", "filter": {"origin": "CLT", "destination": "LHR",
                                        "dateFrom": "2026-09-01", "dateTo": "2026-09-30"},
            "mode": "digest", "digest": {"enabled": False}})
        self.assertEqual(response.status, 400)


if __name__ == "__main__":
    unittest.main()

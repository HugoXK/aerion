import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

import ed25519
from circle import CircleError, FOLLOW_KEYS, LOGBOOK_KEYS, PASSPORT_KEYS, _sign
from schema_runtime import SCHEMA_VERSION
from service import Workspace


def archive(flights):
    return {"version": SCHEMA_VERSION, "flights": flights, "missions": [], "audit": []}


def leg(ident="f1", note="outbound", **extra):
    row = {"id": ident, "date": "2025-03-01", "from": "SFO", "to": "PVG",
           "status": "flown", "marketingCarrier": "MU", "flightNumber": "MU588",
           "aircraftActual": "B77W", "seat": "12A", "registration": "B-2022",
           "note": note}
    row.update(extra)
    return row


def public_snapshot(flights=1):
    payload = {
        "snapshotVersion": 3,
        "kind": "aerion-public",
        "generatedAt": "2026-01-01T00:00:00.000Z",
        "taxonomyVersion": "2026.12.1",
        "aggregates": {"flights": flights, "airports": 2, "airlines": 1,
                       "aircraft": 1, "km": 10000},
        "coverage": {"airlines": {"seen": 1, "total": 100},
                     "aircraft": {"seen": 1, "total": 100},
                     "families": {"seen": 1, "total": 20}},
        "airlines": [["MU", flights]] if flights else [],
        "aircraft": [["B77W", flights]] if flights else [],
        "revokedAt": None,
    }
    payload["signature"] = Workspace._snapshot_signature(payload)
    return payload


class CircleTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.counter = 0

    def workspace(self, name=None):
        self.counter += 1
        path = Path(self.directory.name) / (name or ("w%d.db" % self.counter))
        workspace = Workspace(str(path))
        self.addCleanup(lambda: workspace.close())
        return workspace

    def save(self, workspace, flights, revision=0):
        return workspace.save(archive(flights), revision)

    def publish(self, workspace, handle, name=None, tone="signal"):
        workspace.circle.set_identity(handle, name or handle.title(), tone)
        return workspace.circle_publish(public_snapshot(len(workspace.state()["state"]["flights"])))

    def pair(self):
        left, right = self.workspace("left.db"), self.workspace("right.db")
        self.save(left, [leg("left")])
        self.save(right, [leg("right", note="right outbound")])
        self.publish(left, "northwind", "North Wind")
        self.publish(right, "southstar", "South Star")
        left.circle_import_passport(right.circle.passport_document(), confirm_pin=True)
        request = left.circle_follow_request(right.circle.passport_id)
        right.circle_follow_import(request)
        accept = right.circle_follow_accept(left.circle.passport_id)
        left.circle_follow_import(accept)
        return left, right

    def forged_v4_revocation(self, attacker, victim_document,
                             revoked_at="2099-01-01T00:00:00+00:00"):
        key = attacker.circle._own_key()
        forged = copy.deepcopy(victim_document)
        forged["issuer"] = {"keyId": key["keyId"], "algorithm": "Ed25519",
                            "publicKey": key["publicKey"]}
        forged["revokedAt"] = revoked_at
        forged["signature"] = ed25519.sign(
            bytes.fromhex(key["seed"]),
            attacker.circle._passport_payload(forged)).hex()
        return forged

    def forged_v3_revocation(self, victim_document,
                             revoked_at="2099-01-01T00:00:00+00:00"):
        forged = copy.deepcopy(victim_document)
        forged["format"] = "aerion-passport-v3"
        forged["passportVersion"] = 3
        forged.pop("issuer", None)
        forged["revokedAt"] = revoked_at
        forged["signature"] = hashlib.sha256(json.dumps(
            {key: forged[key] for key in PASSPORT_KEYS},
            ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        return forged

    # ------------------------------------------------------------ passport
    def test_identity_and_passport_are_local_until_published(self):
        workspace = self.workspace()
        self.save(workspace, [leg()])
        status = workspace.circle_status()
        self.assertRegex(status["identity"]["passportId"], r"^pp_[a-f0-9]{32}$")
        self.assertFalse(status["identity"]["published"])
        workspace.circle.set_identity("northwind", "North Wind", "sky")
        self.assertEqual(workspace.circle_status()["identity"]["avatar"],
                         {"initials": "NW", "tone": "sky"})
        result = self.publish(workspace, "northwind", "North Wind", "sky")
        passport = result["passport"]
        self.assertEqual(passport["format"], "aerion-passport-v4")
        self.assertEqual(passport["passportVersion"], 4)
        self.assertEqual(passport["handle"], "northwind")
        self.assertEqual(passport["displayName"], "North Wind")
        self.assertEqual(passport["avatar"], {"initials": "NW", "tone": "sky"})
        self.assertEqual(passport["months"], [{"month": "2025-03", "flights": 1, "km": 9877}])
        self.assertRegex(passport["signature"], r"^[0-9a-f]{128}$")
        self.assertEqual(passport["issuer"]["algorithm"], "Ed25519")
        self.assertRegex(passport["issuer"]["keyId"], r"^pk_[0-9a-f]{32}$")
        self.assertRegex(passport["issuer"]["publicKey"], r"^[0-9a-f]{64}$")
        self.assertTrue(result["identity"]["signed"])
        self.assertEqual(result["identity"]["key"]["keyId"], passport["issuer"]["keyId"])
        self.assertNotIn("seed", json.dumps(passport))
        self.assertNotIn("seed", json.dumps(result["identity"]))
        self.assertTrue(ed25519.verify(
            bytes.fromhex(passport["issuer"]["publicKey"]),
            workspace.circle._passport_payload(passport),
            bytes.fromhex(passport["signature"])))
        self.assertEqual(workspace.circle_passport()["signature"], passport["signature"])
        self.assertFalse(workspace.circle_status()["monthsStale"])
        self.save(workspace, [leg(), leg("f2", date="2025-04-02")], revision=1)
        self.assertTrue(workspace.circle_status()["monthsStale"])
        self.publish(workspace, "northwind", "North Wind", "sky")
        self.assertFalse(workspace.circle_status()["monthsStale"])

    def test_passport_months_only_aggregate_dates_and_ignore_unflown_legs(self):
        workspace = self.workspace()
        self.save(workspace, [
            leg("a", date="2025-01-05"),
            leg("b", date="2025-01-20"),
            leg("c", date="2025-02-02"),
            leg("d", date="2025-03-02", status="scheduled"),
            leg("e", date="2025-03-03", status="cancelled"),
            leg("f", date="2025-03-04", status="unknown"),
        ])
        self.publish(workspace, "months")
        months = workspace.circle_passport()["months"]
        self.assertEqual([row["month"] for row in months], ["2025-01", "2025-02"])
        self.assertEqual(months[0]["flights"], 2)
        self.assertEqual(months[1]["flights"], 1)
        self.assertNotIn("2025-03", json.dumps(months))

    def test_handle_and_avatar_validation_rejects_abuse(self):
        workspace = self.workspace()
        for handle in ("ab", "1abc", "<script>", "aerion", "admin", "a" * 25):
            with self.assertRaises(CircleError):
                workspace.circle.set_identity(handle, "Name", "signal")
        with self.assertRaises(CircleError):
            workspace.circle.set_identity("valid-handle", "Name", "rainbow")
        with self.assertRaises(CircleError):
            workspace.circle.set_identity("valid-handle", "x" * 61, "signal")
        with self.assertRaises(CircleError):
            workspace.circle.set_identity("valid-handle", "bad\x00name", "signal")

    def test_passport_import_verifies_signature_version_and_allow_list(self):
        left, right = self.workspace(), self.workspace()
        self.publish(right, "southstar", "South Star")
        good = right.circle_passport()
        changed = copy.deepcopy(good)
        changed["handle"] = "impostor"
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(changed)
        self.assertEqual(caught.exception.code, "tampered_content")
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(changed, confirm_pin=True)
        self.assertEqual(caught.exception.code, "tampered_content")
        tampered_snapshot = copy.deepcopy(good)
        tampered_snapshot["snapshot"]["aggregates"]["flights"] = 99
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(tampered_snapshot, confirm_pin=True)
        self.assertEqual(caught.exception.code, "tampered_content")
        extra = copy.deepcopy(good)
        extra["email"] = "leak@example.com"
        with self.assertRaises(CircleError):
            left.circle_import_passport(extra)
        wrong = copy.deepcopy(good)
        wrong["passportVersion"] = 2
        with self.assertRaises(CircleError):
            left.circle_import_passport(wrong)
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(good)
        self.assertEqual(caught.exception.code, "unknown_issuer")
        self.assertEqual(caught.exception.status, 409)
        self.assertTrue(caught.exception.details["requiresConfirmation"])
        self.assertEqual(caught.exception.details["fingerprint"],
                         ed25519.fingerprint(bytes.fromhex(good["issuer"]["publicKey"])))
        self.assertEqual(caught.exception.details["keyId"], good["issuer"]["keyId"])
        self.assertFalse(caught.exception.details["rotation"])
        self.assertEqual(left.circle.passports(), [])
        self.assertEqual(left.circle.key_pins(), [])
        imported = left.circle_import_passport(good, confirm_pin=True)
        self.assertTrue(imported["imported"])
        self.assertEqual(imported["passport"]["handle"], "southstar")
        self.assertTrue(imported["passport"]["signed"])
        self.assertEqual(len(left.circle.key_pins()), 1)
        # The pinned key is trusted on the next import without a new prompt.
        again = left.circle_import_passport(good)
        self.assertTrue(again["imported"])

    def test_revoked_passport_is_rejected_and_invalidates_existing_follows(self):
        left, right = self.pair()
        share = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        revoked = right.circle_revoke_passport()["passport"]
        self.assertIsNotNone(revoked["revokedAt"])
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(revoked)
        self.assertEqual(caught.exception.status, 410)
        self.assertEqual(caught.exception.code, "revoked_passport")
        states = {row["direction"]: row["state"] for row in left.circle_follows()["follows"]}
        self.assertEqual(states, {"out": "revoked"})
        with self.assertRaises(CircleError):
            left.circle_share([left.state()["state"]["flights"][0]["id"]])
        revoked_share = right.circle_shares()["shares"][0]
        self.assertIsNotNone(revoked_share["revokedAt"])
        with self.assertRaises(CircleError) as caught:
            left.circle_import_share(share)
        self.assertIn(caught.exception.status, (403, 410))

    def test_v4_rotation_requires_explicit_confirmation_and_resigns(self):
        left, right = self.pair()
        old = right.circle_passport()
        old_key = old["issuer"]["keyId"]
        rotated = right.circle_rotate_key()
        new = rotated["passport"]
        self.assertNotEqual(new["issuer"]["keyId"], old_key)
        self.assertNotEqual(ed25519.fingerprint(bytes.fromhex(new["issuer"]["publicKey"])),
                            ed25519.fingerprint(bytes.fromhex(old["issuer"]["publicKey"])))
        self.assertEqual(new["snapshot"], old["snapshot"])
        self.assertTrue(ed25519.verify(
            bytes.fromhex(new["issuer"]["publicKey"]),
            right.circle._passport_payload(new),
            bytes.fromhex(new["signature"])))
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(new)
        self.assertEqual(caught.exception.code, "unknown_issuer")
        self.assertTrue(caught.exception.details["rotation"])
        self.assertEqual(caught.exception.details["keyId"], new["issuer"]["keyId"])
        self.assertEqual(left.circle.passports()[0]["issuer"]["keyId"], old_key)
        imported = left.circle_import_passport(new, confirm_pin=True)
        self.assertEqual(imported["passport"]["issuer"]["keyId"], new["issuer"]["keyId"])
        pins = {pin["keyId"] for pin in left.circle.key_pins()}
        self.assertEqual(pins, {old_key, new["issuer"]["keyId"]})

    def test_v4_revocation_is_signed_by_the_key_holder_and_tampering_is_typed(self):
        left, right = self.pair()
        good = right.circle_passport()
        forged = copy.deepcopy(good)
        forged["revokedAt"] = "2026-01-02T00:00:00+00:00"
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(forged, confirm_pin=True)
        self.assertEqual(caught.exception.code, "tampered_content")
        revoked = right.circle_revoke_passport()["passport"]
        self.assertTrue(ed25519.verify(
            bytes.fromhex(revoked["issuer"]["publicKey"]),
            right.circle._passport_payload(revoked),
            bytes.fromhex(revoked["signature"])))
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(revoked)
        self.assertEqual(caught.exception.status, 410)
        self.assertEqual(caught.exception.code, "revoked_passport")
        self.assertIsNotNone(left.circle_passports()["passports"][0]["revokedAt"])
        failed = copy.deepcopy(revoked)
        failed["signature"] = ("1" if failed["signature"][0] == "0" else "0") + failed["signature"][1:]
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(failed)
        self.assertEqual(caught.exception.code, "tampered_content")

    def test_v3_passport_is_accepted_as_unsigned_and_can_be_republished_signed(self):
        peer = self.workspace()
        self.publish(peer, "legacy")
        legacy = copy.deepcopy(peer.circle_passport())
        legacy["format"] = "aerion-passport-v3"
        legacy["passportVersion"] = 3
        legacy.pop("issuer")
        legacy["signature"] = hashlib.sha256(json.dumps(
            {key: legacy[key] for key in PASSPORT_KEYS},
            ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        left = self.workspace()
        imported = left.circle_import_passport(legacy)
        self.assertFalse(imported["passport"]["signed"])
        self.assertEqual(imported["passport"]["format"], "aerion-passport-v3")
        self.assertEqual(left.circle.key_pins(), [])
        # An existing own v3 document stays readable, then publish upgrades it.
        own = self.workspace()
        self.publish(own, "upgrader")
        v3_doc = copy.deepcopy(own.circle_passport())
        v3_doc["format"] = "aerion-passport-v3"
        v3_doc["passportVersion"] = 3
        v3_doc.pop("issuer")
        v3_doc["signature"] = hashlib.sha256(json.dumps(
            {key: v3_doc[key] for key in PASSPORT_KEYS},
            ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        own.db.execute("UPDATE circle_passports SET document=? WHERE passport_id=? AND imported=0",
                       (json.dumps(v3_doc, ensure_ascii=False), own.circle.passport_id))
        identity = own.circle_status()["identity"]
        self.assertTrue(identity["published"])
        self.assertFalse(identity["signed"])
        self.assertEqual(identity["format"], "aerion-passport-v3")
        upgraded = own.circle_publish(public_snapshot(1))
        self.assertTrue(upgraded["identity"]["signed"])
        self.assertEqual(upgraded["passport"]["format"], "aerion-passport-v4")
        self.assertTrue(ed25519.verify(
            bytes.fromhex(upgraded["passport"]["issuer"]["publicKey"]),
            own.circle._passport_payload(upgraded["passport"]),
            bytes.fromhex(upgraded["passport"]["signature"])))
        self.assertNotIn("issuer", v3_doc)

    def test_pinned_issuer_is_not_downgraded_or_replaced_by_v3_or_embedded_documents(self):
        left, right = self.pair()
        pins = left.circle.key_pins()
        pinned_key = pins[0]["keyId"]
        good = right.circle_passport()
        legacy = copy.deepcopy(good)
        legacy["format"] = "aerion-passport-v3"
        legacy["passportVersion"] = 3
        legacy.pop("issuer")
        legacy["signature"] = hashlib.sha256(json.dumps(
            {key: legacy[key] for key in PASSPORT_KEYS},
            ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()
        for confirm in (False, True):
            with self.assertRaises(CircleError) as caught:
                left.circle_import_passport(legacy, confirm_pin=confirm)
            self.assertEqual(caught.exception.code, "invalid_passport")
            self.assertEqual(caught.exception.status, 409)
        self.assertEqual(left.circle.key_pins(), pins)
        peer = left.circle_passports()["passports"][0]
        self.assertTrue(peer["signed"])
        self.assertEqual(peer["format"], "aerion-passport-v4")
        self.assertEqual(peer["issuer"]["keyId"], pinned_key)

        # An attacker key claiming B's passport id is rejected on follow and
        # share imports just as it is on direct passport import.
        third = self.workspace("third.db")
        self.publish(third, "thirdparty")
        third.circle_import_passport(left.circle_passport(), confirm_pin=True)
        attacker = third.circle._own_key()
        forged_sender = copy.deepcopy(good)
        forged_sender["issuer"] = {"keyId": attacker["keyId"], "algorithm": "Ed25519",
                                   "publicKey": attacker["publicKey"]}
        forged_sender["signature"] = ed25519.sign(
            bytes.fromhex(attacker["seed"]),
            third.circle._passport_payload(forged_sender)).hex()
        request = third.circle_follow_request(left.circle.passport_id)
        forged_request = copy.deepcopy(request)
        forged_request["fromPassport"] = forged_sender
        forged_request["signature"] = _sign({key: forged_request.get(key) for key in FOLLOW_KEYS})
        with self.assertRaises(CircleError) as caught:
            left.circle_follow_import(forged_request)
        self.assertEqual(caught.exception.code, "unknown_issuer")
        self.assertEqual(caught.exception.status, 409)
        states = {(row["peerId"], row["direction"]): row["state"]
                  for row in left.circle_follows()["follows"]}
        self.assertNotIn((right.circle.passport_id, "in"), states)
        self.assertEqual(left.circle_passports()["passports"][0]["issuer"]["keyId"], pinned_key)

        share = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        forged_share = copy.deepcopy(share)
        forged_share["fromPassport"] = forged_sender
        forged_share["signature"] = _sign({key: forged_share.get(key) for key in LOGBOOK_KEYS})
        with self.assertRaises(CircleError) as caught:
            left.circle_import_share(forged_share)
        self.assertEqual(caught.exception.code, "unknown_issuer")
        self.assertEqual(caught.exception.status, 409)
        self.assertEqual([row for row in left.circle_shares()["shares"]
                          if row["direction"] == "in"], [])
        self.assertEqual(left.circle_passports()["passports"][0]["issuer"]["keyId"], pinned_key)
        self.assertEqual(left.circle.key_pins(), pins)

    def test_revocation_cannot_be_undone_by_replaying_an_older_document(self):
        left, right = self.pair()
        old = right.circle_passport()
        revoked = right.circle_revoke_passport()["passport"]
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(revoked)
        self.assertEqual(caught.exception.code, "revoked_passport")
        self.assertIsNotNone(left.circle_passports()["passports"][0]["revokedAt"])
        pins = left.circle.key_pins()
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(old)
        self.assertEqual(caught.exception.code, "revoked_passport")
        self.assertEqual(caught.exception.status, 410)
        self.assertIsNotNone(left.circle_passports()["passports"][0]["revokedAt"])
        self.assertEqual(left.circle.key_pins(), pins)
        # Delisting removes the peer row but keeps both the pin history and
        # the revocation memory, so the same old document stays unacceptable.
        left.circle_delist_passport(right.circle.passport_id)
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(old, confirm_pin=True)
        self.assertEqual(caught.exception.code, "revoked_passport")
        self.assertEqual(left.circle_passports()["passports"], [])
        # A later signed re-publish (newer publishedAt) is accepted.
        republished = right.circle_publish(public_snapshot(1))["passport"]
        self.assertIsNone(republished["revokedAt"])
        imported = left.circle_import_passport(republished)
        self.assertTrue(imported["imported"])
        self.assertIsNone(imported["passport"]["revokedAt"])
        self.assertEqual(imported["passport"]["issuer"]["keyId"], pins[0]["keyId"])

    def test_forged_revoked_document_from_unknown_key_does_not_poison_fresh_node(self):
        left, right, attacker = self.workspace("a.db"), self.workspace("b.db"), self.workspace("c.db")
        self.publish(left, "northwind")
        self.publish(right, "southstar")
        self.publish(attacker, "thirdparty")
        forged = self.forged_v4_revocation(attacker, right.circle_passport())
        for confirm in (False, True):
            with self.assertRaises(CircleError) as caught:
                left.circle_import_passport(forged, confirm_pin=confirm)
            self.assertEqual(caught.exception.code, "revoked_passport")
            self.assertEqual(caught.exception.status, 410)
        self.assertEqual(left.circle.key_pins(), [])
        self.assertIsNone(left.circle._revocation(right.circle.passport_id))
        self.assertEqual(left.circle_passports()["passports"], [])
        genuine = left.circle_import_passport(right.circle_passport(), confirm_pin=True)
        self.assertTrue(genuine["imported"])
        self.assertIsNone(genuine["passport"]["revokedAt"])

    def test_forged_revoked_document_does_not_corrupt_unpinned_follow_or_share(self):
        left, right, attacker = self.workspace("a.db"), self.workspace("b.db"), self.workspace("c.db")
        self.save(left, [leg("left")])
        self.save(right, [leg("right", note="right outbound")])
        self.publish(left, "northwind")
        self.publish(right, "southstar")
        self.publish(attacker, "thirdparty")
        right.circle_import_passport(left.circle_passport(), confirm_pin=True)
        request = right.circle_follow_request(left.circle.passport_id)
        left.circle_follow_import(request)
        accept = left.circle_follow_accept(right.circle.passport_id)
        right.circle_follow_import(accept)
        share = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        left.circle_import_share(share)
        self.assertEqual(left.circle.key_pins(), [])
        peer_before = copy.deepcopy(left.circle_passports()["passports"])
        follows_before = copy.deepcopy(left.circle_follows()["follows"])
        shares_before = copy.deepcopy(left.circle_shares()["shares"])
        forged = self.forged_v4_revocation(attacker, right.circle_passport())
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(forged, confirm_pin=True)
        self.assertEqual(caught.exception.code, "revoked_passport")
        self.assertEqual(caught.exception.status, 410)
        self.assertEqual(left.circle.key_pins(), [])
        self.assertIsNone(left.circle._revocation(right.circle.passport_id))
        self.assertEqual(left.circle_passports()["passports"], peer_before)
        self.assertEqual(left.circle_follows()["follows"], follows_before)
        self.assertEqual(left.circle_shares()["shares"], shares_before)
        genuine = left.circle_import_passport(right.circle_passport(), confirm_pin=True)
        self.assertTrue(genuine["imported"])
        self.assertIsNone(genuine["passport"]["revokedAt"])

    def test_forged_revoked_v3_document_does_not_corrupt_unpinned_peer(self):
        left, right, attacker = self.workspace("a.db"), self.workspace("b.db"), self.workspace("c.db")
        self.publish(left, "northwind")
        self.publish(right, "southstar")
        self.publish(attacker, "thirdparty")
        right.circle_import_passport(left.circle_passport(), confirm_pin=True)
        request = right.circle_follow_request(left.circle.passport_id)
        left.circle_follow_import(request)
        peer_before = copy.deepcopy(left.circle_passports()["passports"])
        follows_before = copy.deepcopy(left.circle_follows()["follows"])
        forged = self.forged_v3_revocation(right.circle_passport())
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(forged, confirm_pin=True)
        self.assertEqual(caught.exception.code, "revoked_passport")
        self.assertEqual(caught.exception.status, 410)
        self.assertEqual(left.circle.key_pins(), [])
        self.assertIsNone(left.circle._revocation(right.circle.passport_id))
        self.assertEqual(left.circle_passports()["passports"], peer_before)
        self.assertEqual(left.circle_follows()["follows"], follows_before)
        genuine = left.circle_import_passport(self.forged_v3_revocation(
            right.circle_passport(), revoked_at=None))
        self.assertTrue(genuine["imported"])
        self.assertIsNone(genuine["passport"]["revokedAt"])

    def test_revoked_rotated_document_returns_revoked_without_pinning(self):
        left, right = self.pair()
        pins = left.circle.key_pins()
        right.circle_rotate_key()
        revoked = right.circle_revoke_passport()["passport"]
        with self.assertRaises(CircleError) as caught:
            left.circle_import_passport(revoked, confirm_pin=True)
        self.assertEqual(caught.exception.code, "revoked_passport")
        self.assertEqual(caught.exception.status, 410)
        self.assertEqual(left.circle.key_pins(), pins)
        self.assertEqual(left.circle_passports()["passports"][0]["issuer"]["keyId"],
                         pins[0]["keyId"])

    def test_delist_removes_a_peer_without_forging_a_revocation(self):
        left, right = self.pair()
        peer = left.circle_passports()["passports"][0]
        removed = left.circle_delist_passport(peer["passportId"])
        self.assertTrue(removed["delisted"])
        self.assertEqual(left.circle_passports()["passports"], [])
        self.assertEqual(left.circle_follows()["follows"], [])
        # The peer's own document is unchanged and still verifies; delisting
        # never writes a revoked document in the holder's name.
        original = right.circle_passport()
        self.assertIsNone(original["revokedAt"])
        again = left.circle_import_passport(original)
        self.assertTrue(again["imported"])
        self.assertIsNone(again["passport"]["revokedAt"])

    def test_own_passport_cannot_be_imported(self):
        workspace = self.workspace()
        self.publish(workspace, "northwind")
        with self.assertRaises(CircleError):
            workspace.circle_import_passport(workspace.circle_passport())

    def test_abuse_corpus_is_rejected(self):
        workspace = self.workspace()
        self.save(workspace, [leg()])
        corpus = [
            lambda: workspace.circle.set_identity("admin", "Admin", "signal"),
            lambda: workspace.circle.set_identity("okhandle", "x" * 61, "signal"),
            lambda: workspace.circle.set_identity("okhandle", "Name", "rainbow"),
            lambda: workspace.circle_import_passport({}),
            lambda: workspace.circle_follow_import({"format": "aerion-follow-v1"}),
            lambda: workspace.circle_import_share({"format": "aerion-logbook-v1"}),
            lambda: workspace.circle_report({"peerId": "pp_" + "0" * 32, "reason": "spam"}),
            lambda: workspace.circle_block({"peerId": "pp_" + "0" * 32}),
            lambda: workspace.circle_import_passport({"format": "aerion-passport-v3"}),
        ]
        for call in corpus:
            with self.assertRaises(CircleError):
                call()

    # ------------------------------------------------------------- follows
    def test_follow_requires_both_sides_and_acceptance(self):
        left, right = self.pair()
        left_rows = {row["direction"]: row for row in left.circle_follows()["follows"]}
        right_rows = {row["direction"]: row for row in right.circle_follows()["follows"]}
        self.assertEqual(left_rows["out"]["state"], "accepted")
        self.assertEqual(right_rows["in"]["state"], "accepted")
        self.assertEqual(set(left_rows), {"out"})
        self.assertEqual(set(right_rows), {"in"})

    def test_pending_follow_does_not_grant_sharing(self):
        left, right = self.workspace(), self.workspace()
        self.save(left, [leg("left")])
        self.save(right, [leg("right")])
        self.publish(left, "northwind")
        self.publish(right, "southstar")
        left.circle_import_passport(right.circle_passport(), confirm_pin=True)
        request = left.circle_follow_request(right.circle.passport_id)
        right.circle_follow_import(request)
        self.assertEqual({row["direction"]: row["state"] for row in right.circle_follows()["follows"]},
                         {"in": "pending"})
        with self.assertRaises(CircleError):
            left.circle_share([left.state()["state"]["flights"][0]["id"]])
        accept = right.circle_follow_accept(left.circle.passport_id)
        left.circle_follow_import(accept)
        self.assertEqual({row["direction"]: row["state"] for row in left.circle_follows()["follows"]},
                         {"out": "accepted"})

    def test_follow_documents_reject_tampering_and_wrong_target(self):
        left, right, third = self.workspace(), self.workspace(), self.workspace()
        self.save(left, [leg("left")])
        self.save(right, [leg("right")])
        self.publish(left, "northwind")
        self.publish(right, "southstar")
        self.publish(third, "thirdparty")
        left.circle_import_passport(right.circle_passport(), confirm_pin=True)
        request = left.circle_follow_request(right.circle.passport_id)
        tampered = copy.deepcopy(request)
        tampered["nonce"] = "flw_" + "0" * 32
        with self.assertRaises(CircleError):
            right.circle_follow_import(tampered)
        with self.assertRaises(CircleError):
            third.circle_follow_import(request)

    def test_acceptance_must_reference_the_waiting_request(self):
        left, right = self.workspace(), self.workspace()
        self.save(left, [leg("left")])
        self.save(right, [leg("right")])
        self.publish(left, "northwind")
        self.publish(right, "southstar")
        left.circle_import_passport(right.circle_passport(), confirm_pin=True)
        request = left.circle_follow_request(right.circle.passport_id)
        right.circle_follow_import(request)
        accept = right.circle_follow_accept(left.circle.passport_id)
        forged = copy.deepcopy(accept)
        forged["request"] = "flw_" + "f" * 32
        forged["signature"] = _sign({key: forged.get(key) for key in FOLLOW_KEYS})
        with self.assertRaises(CircleError):
            left.circle_follow_import(forged)

    def test_revoking_a_follow_stops_comparison(self):
        left, right = self.pair()
        right.circle_follow_revoke(left.circle.passport_id)
        self.assertEqual(right.circle_follows()["follows"], [])
        self.assertEqual(right.circle_twins()["twins"], [])

    # -------------------------------------------------------------- safety
    def test_block_removes_follows_and_hides_existing_material(self):
        left, right = self.pair()
        right.circle_share([right.state()["state"]["flights"][0]["id"]])
        share = right.circle.share([right.state()["state"]["flights"][0]["id"]], right.state()["state"])
        left.circle_import_share(share)
        left.circle_block({"peerId": right.circle.passport_id, "reason": "incoming block"})
        self.assertIsNotNone(left.circle_shares()["shares"][0]["revokedAt"])
        left.circle_unblock(right.circle.passport_id)
        right.circle_block({"peerId": left.circle.passport_id, "reason": "test block"})
        self.assertEqual(left.circle.passports()[0]["blocked"], False)
        self.assertEqual(right.circle_status()["counts"]["blocks"], 1)
        with self.assertRaises(CircleError):
            right.circle_import_passport(left.circle.passport_document(), confirm_pin=True)
        right.circle_unblock(left.circle.passport_id)
        right.circle_import_passport(left.circle.passport_document(), confirm_pin=True)
        self.assertEqual(right.circle_status()["counts"]["blocks"], 0)
        self.assertEqual(right.circle_shares()["shares"][0]["revokedAt"] is not None, True)

    def test_reports_feed_the_local_moderation_queue(self):
        left, right = self.pair()
        report = left.circle_report({"peerId": right.circle.passport_id, "reason": "spam", "detail": "unsolicited share"})
        self.assertEqual(report["status"], "open")
        self.assertEqual(left.circle_moderation()["open"], 1)
        resolved = left.circle_resolve_report(report["id"], "dismiss")
        self.assertEqual(resolved["status"], "dismissed")
        with self.assertRaises(CircleError):
            left.circle_resolve_report(report["id"], "dismiss")
        with self.assertRaises(CircleError):
            left.circle_report({"peerId": right.circle.passport_id, "reason": "not-a-reason", "detail": ""})
        with self.assertRaises(CircleError):
            left.circle_report({"peerId": right.circle.passport_id, "reason": "other", "detail": "bad\x00detail"})

    def test_remove_blocks_the_reported_passport(self):
        left, right = self.pair()
        report = left.circle_report({"peerId": right.circle.passport_id, "reason": "harassment", "detail": "repeat request"})
        left.circle_resolve_report(report["id"], "remove")
        self.assertEqual(left.circle_status()["counts"]["blocks"], 1)
        with self.assertRaises(CircleError):
            left.circle_import_passport(right.circle_passport(), confirm_pin=True)

    # ---------------------------------------------------------- logbooks
    def test_share_contains_only_the_allow_list_and_explicit_trip(self):
        left, right = self.pair()
        flight = right.state()["state"]["flights"][0]
        right.circle_save_trip({"flightId": flight["id"], "title": "First leg", "body": "A quiet morning\ntwo hours late."})
        document = right.circle_share([flight["id"]])
        payload = document["flights"][0]
        allowed = {"date", "from", "to", "marketingCarrier", "operatingCarrier",
                   "flightNumber", "aircraftActual", "status", "flightKey"}
        self.assertTrue(set(payload) - {"trip"} <= allowed)
        self.assertNotIn("note", payload)
        self.assertNotIn("seat", payload)
        self.assertNotIn("registration", payload)
        self.assertEqual(payload["trip"]["title"], "First leg")
        self.assertIn("two hours late", payload["trip"]["body"])
        self.assertEqual(document["audience"] if "audience" in document else len(document["to"]), 1)

    def test_importing_a_share_never_touches_the_ledger(self):
        left, right = self.pair()
        before = left.state()
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        result = left.circle_import_share(document)
        self.assertTrue(result["imported"])
        after = left.state()
        self.assertEqual(before, after)
        self.assertEqual(left.circle_status()["counts"]["trips"], 0)
        replay = left.circle_import_share(document)
        self.assertFalse(replay["imported"])

    def test_share_rejects_private_fields_and_forged_identity(self):
        left, right = self.pair()
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        payload = copy.deepcopy(document)
        payload["flights"][0]["note"] = "leaked"
        payload["signature"] = _sign({key: payload.get(key) for key in LOGBOOK_KEYS})
        with self.assertRaises(CircleError):
            left.circle_import_share(payload)
        payload = copy.deepcopy(document)
        payload["flights"][0]["flightKey"] = "FORGED|KEY"
        payload["signature"] = _sign({key: payload.get(key) for key in LOGBOOK_KEYS})
        with self.assertRaises(CircleError):
            left.circle_import_share(payload)
        payload = copy.deepcopy(document)
        payload["flights"][0]["date"] = "2025-02-31"
        payload["flights"][0]["flightKey"] = "2025-02-31|SFO|PVG|MU|MU588"
        payload["signature"] = _sign({key: payload.get(key) for key in LOGBOOK_KEYS})
        with self.assertRaises(CircleError):
            left.circle_import_share(payload)

    def test_share_requires_an_accepted_follow_and_matching_audience(self):
        left, right, third = self.workspace(), self.workspace(), self.workspace()
        for workspace in (left, right, third):
            self.save(workspace, [leg(workspace.path)])
        self.publish(left, "northwind")
        self.publish(right, "southstar")
        self.publish(third, "thirdparty")
        with self.assertRaises(CircleError):
            right.circle_share([right.state()["state"]["flights"][0]["id"]])
        left.circle_import_passport(right.circle_passport(), confirm_pin=True)
        request = left.circle_follow_request(right.circle.passport_id)
        right.circle_follow_import(request)
        accept = right.circle_follow_accept(left.circle.passport_id)
        left.circle_follow_import(accept)
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        with self.assertRaises(CircleError):
            third.circle_import_share(document)

    def test_revoked_share_is_rejected(self):
        left, right = self.pair()
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        revoked = right.circle_revoke_share(document["shareId"])
        with self.assertRaises(CircleError) as caught:
            left.circle_import_share(revoked)
        self.assertEqual(caught.exception.status, 410)

    def test_twins_match_flight_identity_not_a_leaderboard(self):
        left, right = self.pair()
        mine = left.state()["state"]["flights"][0]
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        left.circle_import_share(document)
        twins = left.circle_twins()["twins"]
        self.assertEqual(len(twins), 1)
        self.assertEqual(twins[0]["flightKey"],
                         "2025-03-01|SFO|PVG|MU|MU588")
        self.assertEqual(twins[0]["handle"], "southstar")
        self.assertNotIn("note", twins[0])
        self.assertEqual(mine["note"], "outbound")

    def test_blocked_sender_disappears_from_twins(self):
        left, right = self.pair()
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        left.circle_import_share(document)
        self.assertEqual(len(left.circle_twins()["twins"]), 1)
        left.circle_block({"peerId": right.circle.passport_id})
        self.assertEqual(left.circle_twins()["twins"], [])

    # -------------------------------------------------------------- trips
    def test_trip_reports_are_validated_and_local(self):
        workspace = self.workspace()
        self.save(workspace, [leg(), leg("scheduled", date="2025-04-01", flightNumber="MU999", status="scheduled")])
        trip = workspace.circle_save_trip({"flightId": "f1", "title": "Window seat", "body": "Clear sky over the Pacific."})
        self.assertEqual(trip["flightId"], "f1")
        updated = workspace.circle_save_trip({"flightId": "f1", "title": "Window seat", "body": "Updated body"})
        self.assertEqual(updated["id"], trip["id"])
        self.assertEqual(len(workspace.circle_trips()["trips"]), 1)
        with self.assertRaises(CircleError):
            workspace.circle_save_trip({"flightId": "scheduled", "title": "No", "body": "Not flown"})
        with self.assertRaises(CircleError):
            workspace.circle_save_trip({"flightId": "f1", "title": "", "body": "Body"})
        with self.assertRaises(CircleError):
            workspace.circle_save_trip({"flightId": "f1", "title": "Title", "body": "bad\x00body"})
        workspace.circle_delete_trip(trip["id"])
        self.assertEqual(workspace.circle_trips()["trips"], [])

    def test_passport_requires_a_handle_and_a_valid_snapshot(self):
        workspace = self.workspace()
        with self.assertRaises(CircleError):
            workspace.circle_publish(public_snapshot())
        workspace.circle.set_identity("northwind", "North Wind", "signal")
        broken = public_snapshot()
        broken["aggregates"]["flights"] = 99
        with self.assertRaises(Exception):
            workspace.circle_publish(broken)
        self.assertFalse(workspace.circle_status()["identity"]["published"])

    def test_status_counts_are_bounded_views(self):
        left, right = self.pair()
        document = right.circle_share([right.state()["state"]["flights"][0]["id"]])
        left.circle_import_share(document)
        status = left.circle_status()
        self.assertEqual(status["counts"]["passports"], 1)
        self.assertEqual(status["counts"]["accepted"], 1)
        self.assertEqual(status["counts"]["shares"], 1)
        self.assertEqual(status["counts"]["twins"], 1)
        self.assertNotIn("reports", status)
        self.assertNotIn("note", json.dumps(status))


if __name__ == "__main__":
    unittest.main()

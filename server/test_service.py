import concurrent.futures
import datetime
import uuid
import json
import sqlite3
import tempfile
import time
import unittest
import unittest.mock
from pathlib import Path
from service import (Workspace, DomainError, EMPTY, RESTORE_MARKER, write_export, refuse_incomplete_restore,
                     refresh_targets, build_aircraft_intelligence, build_airline_intelligence,
                     build_airport_intelligence, build_coverage, build_domain, build_entities_summary,
                     build_identity_resolution, build_observation_coverage, build_observation_metrics,
                     build_observed_atlas, build_temporal_verdicts, build_observations, build_observations_months)
from schema_runtime import SchemaError, SCHEMA_VERSION
from mission import (MissionError, compile_mission, candidate_verdict, compare_replan, constraint_checks,
                       explain_blocker)
from agent_result import validate_agent_result
from service import AIRPORTS, km

class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.path=Path(self.temp.name)/"test.db"
        self.ws=Workspace(self.path)
    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()
    def create(self):
        return self.ws.enqueue({"title":"Explore new airports","origins":["PVG"],"maxKm":2000,"notes":"Window seat preferred"})
    def test_enqueue_requires_initial_event_before_job_is_visible(self):
        self.ws.db.execute("""CREATE TEMP TRIGGER interrupt_enqueue
            BEFORE INSERT ON research_events WHEN NEW.kind='research.enqueued'
            BEGIN SELECT RAISE(ABORT, 'event unavailable'); END""")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "event unavailable"):
            self.create()
        self.assertEqual(self.ws.list_research(), [])
        self.assertFalse(self.ws.db.in_transaction)
        self.ws.db.execute("DROP TRIGGER interrupt_enqueue")
        job = self.create()
        self.assertEqual([(event["seq"], event["kind"]) for event in self.ws._events(job["id"])],
                         [(1, "research.enqueued")])

    def test_workspace_close_serializes_with_background_reads(self):
        import threading
        entered = threading.Event()
        lock = self.ws.lock
        class ObservableLock:
            def __enter__(self):
                entered.set()
                return lock.__enter__()
            def __exit__(self, *args):
                return lock.__exit__(*args)
        self.ws.lock = ObservableLock()
        with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
            with lock:
                closing = pool.submit(self.ws.close)
                self.assertTrue(entered.wait(5))
                self.assertFalse(closing.done())
                self.assertEqual(self.ws.flight_revision(), 0)
            closing.result(timeout=5)
        with self.assertRaises(sqlite3.ProgrammingError):
            self.ws.flight_revision()

    def test_persistence_and_conflict(self):
        self.ws.save(EMPTY,0)
        with self.assertRaises(DomainError) as error:self.ws.save(EMPTY,0)
        self.assertEqual(error.exception.status,409)
        self.ws.close();self.ws=Workspace(self.path)
        self.assertEqual(self.ws.state()["revision"],1)
    def test_confirmation_survives_parallel_writers_restart_and_worker(self):
        rid = str(uuid.uuid4())
        brief = {"title": "Route review", "origins": ["PVG"], "submissionId": rid}
        other = Workspace(self.path)
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                jobs = list(pool.map(lambda ws: ws.enqueue(brief), (self.ws, other)))
            self.assertEqual([job["id"] for job in jobs], [rid, rid])
            self.assertEqual(len(self.ws.list_research()), 1)
            self.assertEqual(len(self.ws.events(rid)), 1)
        finally:
            other.close()
        self.ws.tick()
        original = self.ws.get(rid)
        self.ws.close()
        self.ws = Workspace(self.path)
        self.assertEqual(self.ws.enqueue(brief), original)
        self.assertNotIn("ledger", original["request"])
        for change in ({"title": "Other"}, {"maxAttempts": 1}, {"destination": "HKG"},
                       {"targetVariant": "A359"}, {"notes": "Changed"}):
            with self.assertRaises(DomainError) as conflict:
                self.ws.enqueue({**brief, **change})
            self.assertEqual(conflict.exception.status, 409)
        self.assertEqual(self.ws.get(rid), original)
        with tempfile.TemporaryDirectory() as directory:
            separate = Workspace(Path(directory) / "other.db")
            try:
                self.assertEqual(separate.enqueue({**brief, "title": "Other"})["status"], "queued")
            finally:
                separate.close()

    def test_confirmation_rejects_malformed_ids_and_rolls_back_missing_event(self):
        brief = {"title": "Route review", "origins": ["PVG"]}
        for bad in ("", None, 1, {}, "a/b", str(uuid.uuid1())):
            with self.assertRaises(DomainError) as error:
                self.ws.enqueue({**brief, "submissionId": bad})
            self.assertEqual(error.exception.status, 400)
        self.ws.db.execute("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON research_events "
                           "BEGIN SELECT RAISE(ABORT, 'event unavailable'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.ws.enqueue(brief)
        self.assertEqual(self.ws.list_research(), [])
        self.ws.db.execute("DROP TRIGGER fail_event")
        self.assertNotEqual(self.ws.enqueue(brief)["id"], self.ws.enqueue(brief)["id"])

    def test_research_report_preserves_unknowns(self):
        job=self.create();self.assertEqual(job["status"],"queued")
        self.ws.tick();job=self.ws.get(job["id"])
        self.assertEqual(job["status"],"ready")
        self.assertTrue(job["result"]["candidates"])
        self.assertTrue(all(x["aircraft"]=="unknown" for x in job["result"]["candidates"]))
        self.assertEqual(len(job["result"]["requestHash"]),64)
        self.assertNotIn("ledger",job["request"])
    def test_cancel_retry_and_invalid_transition(self):
        job=self.create()
        self.ws.action(job["id"],{"action":"cancel"})
        self.assertFalse(self.ws.tick())
        self.ws.action(job["id"],{"action":"retry"});self.ws.tick()
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"retry"})
    def test_selection_review_requires_confirmed_flight_after_creation(self):
        job=self.create();self.ws.tick();job=self.ws.get(job["id"])
        code=job["result"]["candidates"][0]["code"]
        self.ws.action(job["id"],{"action":"select","airport":code})
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"review","review":"Great"})
        today=datetime.date.today().isoformat()
        old=self.ws.state()
        self.ws.save({"version":1,"missions":[],"flights":[{"id":"f1","date":"2020-01-01","from":"PVG","to":code,"status":"flown"}]},old["revision"])
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"review","review":"Too early"})
        old=self.ws.state()
        self.ws.save({"version":1,"missions":[],"flights":[{"id":"f1","date":today,"from":"PVG","to":code,"status":"scheduled"}]},old["revision"])
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"review","review":"Not flown"})
        old=self.ws.state()
        self.ws.save({"version":1,"missions":[],"flights":[{"id":"f1","date":today,"from":"PVG","to":code,"status":"flown"}]},old["revision"])
        self.assertEqual(self.ws.action(job["id"],{"action":"review","review":"Great"})["status"],"reviewed")
    def test_targets_are_validated_and_stored(self):
        for payload in ({"targetVariant":"b!"},{"targetAirline":"TOOLONG"},{"cabin":"X"}):
            with self.assertRaises(DomainError):
                self.ws.enqueue({"title":"Bad target","origins":["PVG"],"maxKm":2000,**payload})
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA","cabin":"J"})
        self.assertEqual(job["request"]["targets"],{"variant":"B78X","airline":"BA","cabin":"J"})
    def test_observation_evidence_targets_a_variant(self):
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA"})
        self.ws.tick();job=self.ws.get(job["id"])
        observed=job["result"]["observed"]
        self.assertTrue(observed["available"])
        self.assertTrue(observed["routes"])
        self.assertTrue(all(row["variantId"]=="B78X" and row["carrier"]=="BA" for row in observed["routes"]))
        self.assertTrue(observed["originsObserved"])
        self.assertIn("US-touching",observed["scope"])
        self.assertIn("observation.match",[step["tool"] for step in job["result"]["steps"]])
    def test_adaptive_research_keeps_the_recent_window_when_it_hits(self):
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA"})
        self.ws.tick();job=self.ws.get(job["id"])
        adaptive=job["result"]["observed"]["adaptive"]
        self.assertTrue(adaptive["enabled"])
        self.assertFalse(adaptive["widened"])
        self.assertEqual(adaptive["stop"],"target_evidence")
        self.assertEqual(len(adaptive["attempts"]),1)
        self.assertEqual(adaptive["attempts"][0]["months"],6)
        self.assertGreater(adaptive["attempts"][0]["targetDestinations"],0)
        self.assertIn("observation.adapt",[step["tool"] for step in job["result"]["steps"]])
        self.assertIn("recent window hit",next(step["outcome"] for step in job["result"]["steps"] if step["tool"]=="observation.adapt"))

    def test_adaptive_research_widens_once_for_older_only_evidence(self):
        job=self.ws.enqueue({"title":"Older 747 evidence","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B744"})
        self.ws.tick();job=self.ws.get(job["id"])
        adaptive=job["result"]["observed"]["adaptive"]
        self.assertTrue(adaptive["enabled"])
        self.assertTrue(adaptive["widened"])
        self.assertEqual(adaptive["stop"],"target_evidence")
        self.assertEqual([attempt["months"] for attempt in adaptive["attempts"]],[6,12])
        self.assertEqual(adaptive["attempts"][0]["targetDestinations"],0)
        self.assertGreater(adaptive["attempts"][1]["targetDestinations"],0)
        self.assertTrue(job["result"]["observed"]["routes"])
        self.assertIn("widened to 12 months",next(step["outcome"] for step in job["result"]["steps"] if step["tool"]=="observation.adapt"))

    def test_adaptive_research_stops_after_one_widening(self):
        job=self.ws.enqueue({"title":"No such aircraft","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"ZZZZ"})
        self.ws.tick();job=self.ws.get(job["id"])
        adaptive=job["result"]["observed"]["adaptive"]
        self.assertTrue(adaptive["widened"])
        self.assertEqual(adaptive["stop"],"no_target_evidence")
        self.assertEqual(len(adaptive["attempts"]),2)
        self.assertEqual({attempt["targetDestinations"] for attempt in adaptive["attempts"]},{0})
        self.assertEqual(job["result"]["observed"]["routes"],[])
        plain=self.ws.enqueue({"title":"No target","origins":["JFK"],"maxKm":20000})
        self.ws.tick();plain=self.ws.get(plain["id"])
        self.assertFalse(plain["result"]["observed"]["adaptive"]["enabled"])
        self.assertEqual(plain["result"]["observed"]["adaptive"]["stop"],"no_target")

    def test_observed_claims_span_every_summed_month(self):
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA"})
        self.ws.tick();job=self.ws.get(job["id"])
        buckets={candidate["code"]:candidate["observed"]
                 for candidate in job["result"]["candidates"]
                 if (candidate.get("observed") or {}).get("targetSegments")}
        claims=[claim for claim in job["result"]["claims"] if claim["verdict"]=="historical"]
        self.assertTrue(claims)
        for claim in claims:
            bucket=buckets[claim["subject"]["id"]]
            self.assertEqual(claim["value"],bucket["targetDepartures"])
            self.assertEqual(claim["validFrom"],bucket["firstMonth"])
            self.assertEqual(claim["validTo"],bucket["lastMonth"])
            self.assertEqual(claim["observedAt"],bucket["lastMonth"])
            self.assertEqual(bucket["months"],bucket["months"][-3:])
            self.assertLessEqual(bucket["firstMonth"],min(bucket["months"]))
            self.assertLessEqual(claim["validFrom"],claim["validTo"])

    def test_research_result_exposes_mission_plan_and_claims(self):
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA"})
        self.ws.tick();job=self.ws.get(job["id"])
        self.assertEqual(job["status"],"ready")
        result=job["result"]
        self.assertEqual(result["mission"]["kind"],"missing_aircraft_variant")
        self.assertEqual(result["plan"]["status"],"planned")
        self.assertEqual(result["policy"]["maxToolCalls"],24)
        self.assertEqual(result["observed"]["eligibility"]["passengerOnly"],True)
        self.assertTrue(all("constraints" in candidate and "claims" in candidate for candidate in result["candidates"]))
        self.assertTrue(all("verdict" in candidate for candidate in result["candidates"]))
        self.assertNotIn("eligible",{candidate["verdict"]["verdict"] for candidate in result["candidates"] if not candidate.get("observed")})
        verdicts={claim["verdict"] for claim in result["claims"]}
        self.assertTrue(verdicts)
        self.assertNotIn("source_verified",verdicts)
        self.assertNotIn("inferred",verdicts)
        self.assertTrue(all("verification" in claim for claim in result["claims"]))
    def test_research_result_carries_availability_and_groups_by_evidence_level(self):
        # A local research run replayed through the job queue. The stored
        # observation holds no row with two Asian endpoints, so an Asian
        # origin gives exploration-only suggestions that are never described
        # as routes.
        from mission import AVAILABILITY_LEVELS
        job=self.ws.enqueue({"title":"Nearby airports","origins":["PVG"],"maxKm":400})
        self.ws.tick();job=self.ws.get(job["id"])
        self.assertEqual(job["status"],"ready")
        result=job["result"]
        levels=[candidate["availability"]["level"] for candidate in result["candidates"]]
        order=[AVAILABILITY_LEVELS.index(level) for level in levels]
        self.assertEqual(order,sorted(order))
        for candidate in result["candidates"]:
            availability=candidate["availability"]
            self.assertEqual(availability["version"],1)
            self.assertEqual(availability["direction"],"PVG->"+candidate["code"])
            self.assertEqual(availability["explorationOnly"],availability["level"]=="geographic_candidate")
            self.assertEqual((availability["service"],availability["currentService"]),("unknown","unknown"))
        # PVG / SHA stays inspectable and is not described as a direct flight.
        pair=next(candidate for candidate in result["candidates"] if (candidate["origin"],candidate["code"])==("PVG","SHA"))
        self.assertEqual(pair["availability"]["evidence"],"not_covered")
        self.assertEqual(pair["verdict"]["verdict"],"eligible")
    def test_only_a_pair_the_pack_could_hold_is_in_scope(self):
        # Measured on the 2026-09 pack: its own country columns give every row
        # exactly one US endpoint, and the pack lists San Juan as the United
        # States. A pair with two US endpoints by those columns (a domestic
        # pair, or a mainland-to-territory pair) cannot appear in it, and an
        # airport it has never listed is unknown: no row of this pack speaks
        # for either, so a missing row is never read as no operation.
        import service
        from service import observation_evidence, pair_in_observation_scope
        from mission import availability_assessment
        dataset = observation_evidence(origins=["JFK"], candidates=["LHR"])["dataset"]
        scope = lambda origin, code: pair_in_observation_scope({"origin": origin, "code": code}, dataset)
        for origin, destination in (("JFK", "BDL"), ("JFK", "SJU"), ("SJU", "JFK"), ("PVG", "SHA")):
            self.assertFalse(scope(origin, destination), origin + "->" + destination)
        for origin, destination in (("JFK", "LHR"), ("ELP", "CJS"), ("SJU", "EIS")):
            self.assertTrue(scope(origin, destination), origin + "->" + destination)
        unlisted = next(code for code in sorted(service.AIRPORTS)
                        if service.AIRPORTS[code][4] != "US" and code not in service.pack_countries(dataset))
        self.assertFalse(scope("JFK", unlisted), unlisted)
        # A dataset that is not the pack on this node states nothing.
        self.assertFalse(pair_in_observation_scope({"origin": "JFK", "code": "LHR"}, {"id": "another-pack"}))
        # A valid row that is present is evidence, whatever the pair's scope.
        row = {"kind": "historical_observation", "direction": "SJU->EIS", "source": {"kind": "open_dataset",
               "id": "bts-t100-intl", "semantics": "observed", "scope": "US-touching international segments"},
               "window": {"first": "2026-01", "last": "2026-06"}, "operators": ["B6"],
               "passenger": True, "operated": True}
        assessment = availability_assessment({"code": "EIS", "origin": "SJU", "km": 300}, scoped=[row],
                                             coverage={"available": True, "originsCovered": [], "months": [], "pairInScope": False})
        self.assertEqual((assessment["level"], assessment["evidence"]), ("historical_observation", "observed_in_window"))

    def test_the_pack_countries_are_read_once_from_every_month(self):
        import service
        from unittest import mock
        columns = ["carrier", "origin", "originCountry", "destination", "destinationCountry", "typeCode", "config",
                   "serviceClass", "departuresScheduled", "departuresPerformed", "seats", "passengers", "distanceMiles", "variantId"]
        index = {"datasetId": "bts-t100-intl", "semantics": "observed", "columns": columns,
                 "months": [{"month": "2098-12", "sha256": "a"}, {"month": "2099-01", "sha256": "b"}]}
        rows = {"2098-12": [["UA", "JFK", "US", "LHR", "GB"] + [0] * 9],
                "2099-01": [["UA", "SJU", "US", "EIS", "VG"] + [0] * 9, ["UA", "BDL", "US", "XXX", "US"] + [0] * 9]}
        dataset = {"id": "bts-t100-intl"}
        with mock.patch.object(service, "_observation_index", return_value=index), \
                mock.patch.object(service, "_observation_part", side_effect=lambda entry, columns: {"rows": rows[entry["month"]]}) as part:
            self.assertEqual(service.pack_countries(dataset),
                             {"JFK": "US", "LHR": "GB", "SJU": "US", "EIS": "VG", "BDL": "US", "XXX": "US"})
            scope = lambda origin, code: service.pair_in_observation_scope({"origin": origin, "code": code}, dataset)
            self.assertTrue(scope("JFK", "EIS"))
            self.assertFalse(scope("JFK", "BDL"))
            self.assertFalse(scope("JFK", "PVG"))
            # Every month is read once; later candidates share the map.
            self.assertEqual(part.call_count, 2)
            self.assertTrue(scope("LHR", "JFK"))
            self.assertEqual(part.call_count, 2)

    def availability_on_the_pack(self, origin, code, km, airline="B6", queried=None):
        """The assessment the production steps derive for one pair.

        ``airline`` is the research target, as a research request states it;
        ``queried`` is the set of airports the lookup was asked about.
        """
        from service import attach_observation, observation_coverage, observation_evidence
        from mission import availability_assessment, scoped_observations
        candidate = {"code": code, "origin": origin, "km": km}
        evidence = observation_evidence(origins=[origin], candidates=[code], airline=airline)
        self.assertIn(origin, evidence["originsCovered"])
        attach_observation(candidate, evidence["candidateEvidence"].get(code))
        return availability_assessment(
            candidate, scoped=scoped_observations(candidate, evidence["dataset"]),
            coverage=observation_coverage(candidate, evidence, bool(airline), [code] if queried is None else queried),
            requested={"date": None, "dateEnd": None, "airline": None})

    def test_a_pair_the_pack_lists_as_us_foreign_is_read_on_its_rows(self):
        # By the pack's own country columns SJU is the United States and EIS
        # is VG, so SJU->EIS is a pair the pack could hold. With no row in the
        # window it is read as not operated in the window; a row is evidence.
        import service
        from unittest import mock
        from mission import eligibility
        self.assertEqual(eligibility("F", 100)["verdict"], "eligible")
        columns = ["carrier", "origin", "originCountry", "destination", "destinationCountry", "typeCode", "config",
                   "serviceClass", "departuresScheduled", "departuresPerformed", "seats", "passengers", "distanceMiles", "variantId"]
        index = {"datasetId": "bts-t100-intl", "semantics": "observed", "columns": columns,
                 "months": [{"month": "2097-06", "sha256": "c"}]}
        rows = [["B6", "SJU", "US", "PUJ", "DO", "T", "C", "F", 10, 10, 100, 80, 0, None],
                ["B6", "STT", "US", "EIS", "VG", "T", "C", "F", 10, 10, 100, 80, 0, None]]
        with mock.patch.object(service, "_observation_index", return_value=index), \
                mock.patch.object(service, "_observation_part", side_effect=lambda entry, columns: {"rows": rows}):
            availability = self.availability_on_the_pack("SJU", "EIS", 71)
            self.assertEqual((availability["level"], availability["evidence"]), ("geographic_candidate", "no_operation_observed"))
            rows.append(["B6", "SJU", "US", "EIS", "VG", "T", "C", "F", 10, 10, 100, 80, 0, None])
            availability = self.availability_on_the_pack("SJU", "EIS", 71)
            self.assertEqual((availability["level"], availability["evidence"]), ("historical_observation", "observed_in_window"))

    def test_a_research_without_a_target_never_reads_a_pair_as_not_operated(self):
        # Without a variant or an airline the lookup fills no candidate bucket,
        # so an absent bucket is not an absent row. The pack here holds the
        # row SJU -> EIS: a research without a target still reports the pair
        # as not covered, and its reason claims no check of the window.
        import service
        from unittest import mock
        columns = ["carrier", "origin", "originCountry", "destination", "destinationCountry", "typeCode", "config",
                   "serviceClass", "departuresScheduled", "departuresPerformed", "seats", "passengers", "distanceMiles", "variantId"]
        index = {"datasetId": "bts-t100-intl", "semantics": "observed", "columns": columns,
                 "months": [{"month": "2097-06", "sha256": "c"}]}
        rows = [["B6", "SJU", "US", "EIS", "VG", "T", "C", "F", 10, 10, 100, 80, 0, None]]
        with mock.patch.object(service, "_observation_index", return_value=index), \
                mock.patch.object(service, "_observation_part", side_effect=lambda entry, columns: {"rows": rows}):
            self.assertEqual(self.availability_on_the_pack("SJU", "EIS", 71)["evidence"], "observed_in_window")
            untargeted = self.availability_on_the_pack("SJU", "EIS", 71, airline=None)
        self.assertEqual((untargeted["level"], untargeted["evidence"]), ("geographic_candidate", "not_covered"))
        self.assertEqual((untargeted["service"], untargeted["currentService"]), ("unknown", "unknown"))
        self.assertTrue(any("no observation of SJU->EIS supports a route for this research" in reason for reason in untargeted["reasons"]))
        self.assertFalse(any("was observed" in reason for reason in untargeted["reasons"]))

    def test_a_candidate_the_lookup_was_not_asked_about_is_never_read_as_not_operated(self):
        # The lookup is asked about 60 airports and the ranking assesses the
        # first 40 after a sort, so an assessed candidate need not be one of
        # them. ELP -> CJS has no row in the window: asked about, it is read as
        # not operated; not asked about, an absent bucket is not an absent
        # row and the pair is not covered.
        asked = self.availability_on_the_pack("ELP", "CJS", 20)
        self.assertEqual(asked["evidence"], "no_operation_observed")
        unasked = self.availability_on_the_pack("ELP", "CJS", 20, queried=["LHR"])
        self.assertEqual((unasked["level"], unasked["evidence"]), ("geographic_candidate", "not_covered"))
        self.assertEqual((unasked["service"], unasked["currentService"]), ("unknown", "unknown"))
        self.assertTrue(any("no observation of ELP->CJS supports a route for this research" in reason for reason in unasked["reasons"]))
        self.assertFalse(any("was observed" in reason for reason in unasked["reasons"]))

    def test_a_lookup_bringing_its_own_queried_set_leaves_out_an_earlier_airport(self):
        # A resumed run asks the pack again and keeps the new answer. The
        # airports it asked about come back beside that answer, so a code in
        # the record that this lookup did not ask about is not in the set:
        # the pair reads as not covered, never as not operated.
        from service import attach_observation, observation_coverage, observation_lookup
        from mission import availability_assessment, scoped_observations
        origins = ["JFK"]
        earlier, earlier_queried = observation_lookup(origins, ["ELP", "CJS"], airline="B6")
        current, queried = observation_lookup(origins, ["ELP"], airline="B6")
        self.assertEqual(earlier_queried, {"ELP", "CJS"})
        self.assertEqual(queried, {"ELP"})
        self.assertIn("JFK", current["originsCovered"])
        candidate = {"code": "CJS", "origin": "JFK", "km": 20}
        attach_observation(candidate, current["candidateEvidence"].get("CJS"))
        self.assertNotIn("observed", candidate)
        availability = availability_assessment(
            candidate, scoped=scoped_observations(candidate, current["dataset"]),
            coverage=observation_coverage(candidate, current, True, queried),
            requested={"date": None, "dateEnd": None, "airline": None})
        self.assertEqual((availability["level"], availability["evidence"]), ("geographic_candidate", "not_covered"))
        self.assertEqual((availability["service"], availability["currentService"]), ("unknown", "unknown"))

    def test_a_resumed_run_asks_the_pack_again_and_keeps_only_what_it_asked(self):
        # The record of an interrupted run names CJS among the airports its
        # lookup was asked about, while CJS sits past the 60 airports the run
        # asks about. The run asks the pack again, the answer comes back with
        # the airports that lookup asked about, CJS is not one of them, and
        # the pair is not covered. The checkpoint the run writes names that
        # same set.
        import json
        import service
        from unittest import mock
        asked = [code for code in sorted(service.AIRPORTS) if code not in ("CJS", "ELP", "LHR")][:59] + ["LHR"]
        record = {"stage": "evidence",
                  "adaptive": {"enabled": True, "widened": False, "attempts": [], "stop": "no_target"},
                  "windows": [3, 6], "windowIndex": 0, "queried": asked + ["CJS"], "window": 3,
                  "evidence": {"available": True}, "terminal": False,
                  "candidates": [{"code": code, "origin": "ELP", "km": 30 if code == "LHR" else 5000} for code in asked]
                  + [{"code": "CJS", "origin": "ELP", "km": 20}]}
        job = self.ws.enqueue({"title": "Resumed lookup", "origins": ["ELP"], "targetAirline": "B6"})
        self.ws.db.execute("UPDATE research SET checkpoint=? WHERE id=?", (json.dumps(record), job["id"]))
        with mock.patch.object(self.ws, "_checkpoint", wraps=self.ws._checkpoint) as wrote:
            self.ws.tick()
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready", job.get("error"))
        stale = next(candidate for candidate in job["result"]["candidates"] if candidate["code"] == "CJS")
        self.assertEqual((stale["availability"]["level"], stale["availability"]["evidence"]),
                         ("geographic_candidate", "not_covered"))
        self.assertEqual((stale["availability"]["service"], stale["availability"]["currentService"]), ("unknown", "unknown"))
        # The run states the airline and the origin is covered: an airport the
        # lookup was asked about, in scope and without a row, is read as not
        # operated. The stale airport differs only by not having been asked.
        asked_about = next(candidate for candidate in job["result"]["candidates"] if candidate["code"] == "LHR")
        self.assertEqual(asked_about["availability"]["evidence"], "no_operation_observed")
        written = wrote.call_args_list[-1].args[3]
        self.assertEqual(written["queried"], sorted(asked))
        self.assertEqual(written["window"], 6)

    def test_a_blocked_candidate_carries_its_explanation_and_an_eligible_one_none(self):
        # The report computes the explanation once, when it ranks the
        # candidates. A candidate beyond the distance limit is named together
        # with the smallest limit at which it would pass; a candidate inside
        # the limit carries no explanation at all (#230).
        import json
        record = {"stage": "evidence",
                  "adaptive": {"enabled": True, "widened": False, "attempts": [], "stop": "no_target"},
                  "windows": [3, 6], "windowIndex": 0, "queried": ["LHR", "CJS"], "window": 3,
                  "evidence": {"available": False}, "terminal": False,
                  "candidates": [{"code": "LHR", "origin": "ELP", "km": 30},
                                 {"code": "CJS", "origin": "ELP", "km": 5200.4}]}
        job = self.ws.enqueue({"title": "Near miss", "origins": ["ELP"]})
        self.ws.db.execute("UPDATE research SET checkpoint=? WHERE id=?", (json.dumps(record), job["id"]))
        self.ws.tick()
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready", job.get("error"))
        by_code = {candidate["code"]: candidate for candidate in job["result"]["candidates"]}
        self.assertEqual(set(by_code), {"LHR", "CJS"})
        self.assertEqual(by_code["LHR"]["verdict"]["verdict"], "eligible")
        self.assertNotIn("explanation", by_code["LHR"])
        explanation = by_code["CJS"]["explanation"]
        self.assertEqual((explanation["verdict"], explanation["blocker"]["constraintId"]), ("ineligible", "distance"))
        self.assertEqual(explanation["blocker"]["adjustment"]["to"], 5201)
        # The proposal is built from the brief the report archives.
        brief = job["result"]["agentResult"]["brief"]
        self.assertEqual(explanation["proposedBrief"], dict(brief, maxKm=5201))
        self.assertEqual(explanation["blocker"]["adjustment"]["from"], brief["maxKm"])
        self.assertIsNone(explanation["conflict"])

    def test_an_observation_of_another_airline_is_not_described_as_unread(self):
        # The research asks about airline B6. A candidate the lookup was not
        # asked about carries a bucket of rows other airlines flew: that
        # observation was read, but it does not apply to the requested
        # airline and supports no route for this research. The pair stays not
        # covered, and no reason says the pair was not read.
        from service import attach_observation, observation_coverage, observation_evidence
        from mission import availability_assessment, scoped_observations
        evidence = observation_evidence(origins=["ELP"], candidates=["LHR"], airline="B6")
        self.assertIn("ELP", evidence["originsCovered"])
        candidate = {"code": "CJS", "origin": "ELP", "km": 20}
        attach_observation(candidate, {"segments": 3, "departuresPerformed": 12, "targetSegments": 0,
                                       "targetDepartures": 0, "months": ["2097-05", "2097-06"],
                                       "carriers": ["AA"], "variants": []})
        availability = availability_assessment(
            candidate, scoped=scoped_observations(candidate, evidence["dataset"]),
            coverage=observation_coverage(candidate, evidence, True, {"LHR"}),
            requested={"date": None, "dateEnd": None, "airline": "B6"})
        self.assertEqual((availability["level"], availability["evidence"]), ("geographic_candidate", "not_covered"))
        self.assertTrue(any("does not apply to airline B6" in reason for reason in availability["reasons"]))
        self.assertTrue(any("no observation of ELP->CJS supports a route for this research" in reason
                            for reason in availability["reasons"]))
        self.assertFalse(any("was read" in reason for reason in availability["reasons"]))
        self.assertFalse(any("was observed" in reason for reason in availability["reasons"]))

    def test_a_domestic_pair_is_never_read_as_no_operation(self):
        # A covered US origin and a domestic candidate airport: no row can
        # exist, so the pair is not covered and the service stays unknown.
        availability = self.availability_on_the_pack("JFK", "BDL", 171)
        self.assertEqual((availability["level"], availability["evidence"]), ("geographic_candidate", "not_covered"))
        self.assertEqual((availability["service"], availability["currentService"]), ("unknown", "unknown"))
        self.assertTrue(any("no observation of JFK->BDL supports a route for this research" in reason for reason in availability["reasons"]))

    def test_a_us_foreign_pair_without_a_segment_is_read_as_not_operated(self):
        # ELP -> CJS: both airports are in the pack with one US endpoint by its
        # own columns, and the window holds no row in either direction.
        availability = self.availability_on_the_pack("ELP", "CJS", 20)
        self.assertEqual((availability["level"], availability["evidence"]), ("geographic_candidate", "no_operation_observed"))
        self.assertEqual((availability["service"], availability["currentService"]), ("unknown", "unknown"))
        self.assertRegex(availability["reasons"][-1], r"^origin ELP is covered and no passenger segment to CJS was observed in \d{4}-\d{2} to \d{4}-\d{2}$")

    def test_agent_result_is_the_render_contract(self):
        from agent_result import AgentResultError, validate_agent_result
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA"})
        self.ws.tick();job=self.ws.get(job["id"])
        agent=job["result"]["agentResult"]
        self.assertIs(validate_agent_result(agent),agent)
        self.assertEqual(agent["missionId"],job["result"]["mission"]["missionId"])
        self.assertEqual(agent["runId"],job["id"])
        self.assertEqual(agent["executionStatus"]["state"],job["status"])
        self.assertEqual(agent["mapLayers"][0]["id"],"research-candidates")
        self.assertTrue(agent["mapLayers"][0]["points"])
        self.assertTrue(all(point["semantics"]=="inferred" for point in agent["mapLayers"][0]["points"]))
        for candidate in agent["candidates"]:
            self.assertEqual(candidate["selectable"],candidate["verdict"]["verdict"]=="eligible")
            if candidate["verdict"]["verdict"]!="eligible":
                self.assertFalse(candidate["selectable"])
        self.assertTrue(all(check["candidateCode"] for check in agent["constraintChecks"]))
        self.assertTrue(agent["unresolvedQuestions"])
        broken=json.loads(json.dumps(agent));broken["candidates"][0]["selectable"]=not broken["candidates"][0]["selectable"]
        with self.assertRaises(AgentResultError):
            validate_agent_result(broken)

    def test_candidate_ranking_prefers_target_evidence(self):
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA"})
        self.ws.tick();job=self.ws.get(job["id"])
        first=job["result"]["candidates"][0]
        self.assertEqual(first["verdict"]["verdict"],"eligible")
        self.assertTrue(first["observed"]["targetSegments"])
    def test_visited_ignores_scheduled_cancelled_and_unknown_legs(self):
        job=self.ws.enqueue({"title":"Short hops","origins":["JFK"],"maxKm":320})
        self.ws.db.execute("UPDATE research SET request=? WHERE id=?",(json.dumps({
            "origins":["JFK"],"maxKm":320,"notes":"","targets":{"variant":None,"airline":None,"cabin":None},
            "ledger":[{"from":"JFK","to":"BOS","status":"scheduled"},
                      {"from":"JFK","to":"BWI","status":"unknown"},
                      {"from":"JFK","to":"PHL","status":"flown"}],
        }),job["id"]))
        self.ws.tick();job=self.ws.get(job["id"])
        codes={candidate["code"] for candidate in job["result"]["candidates"]}
        self.assertIn("BOS",codes)
        self.assertIn("BWI",codes)
        self.assertNotIn("PHL",codes)
    def test_observation_evidence_records_passenger_exclusions(self):
        from service import observation_evidence
        evidence=observation_evidence(variant="B78X",airline="BA",origins=["JFK"],
                                       candidates=["LHR"],months_limit=6)
        self.assertTrue(evidence["available"])
        eligibility=evidence["eligibility"]
        self.assertGreater(eligibility["counts"]["ineligible"],0)
        self.assertTrue(eligibility["excludedReasons"])
        self.assertIn("first-class",eligibility["note"])
    def test_coverage_gap_is_explicit_for_asia_origins(self):
        job=self.ws.enqueue({"title":"Shanghai research","origins":["PVG"],"maxKm":2000,"targetVariant":"B78X"})
        self.ws.tick();job=self.ws.get(job["id"])
        # PVG appears as an observed departure point only towards the U.S.;
        # short-haul Asian candidates have no directional evidence at all.
        self.assertTrue(job["result"]["observed"]["originsObserved"])
        self.assertTrue(job["result"]["candidates"])
        self.assertFalse(any("observed" in candidate for candidate in job["result"]["candidates"]))
    def test_review_requires_target_aircraft_and_airline(self):
        job=self.ws.enqueue({"title":"Target 787-10","origins":["JFK"],"maxKm":20000,
                             "targetVariant":"B78X","targetAirline":"BA"})
        self.ws.tick();job=self.ws.get(job["id"])
        code=job["result"]["candidates"][0]["code"]
        self.ws.action(job["id"],{"action":"select","airport":code})
        today=datetime.date.today().isoformat()
        old=self.ws.state()
        self.ws.save({"version":1,"missions":[],"flights":[{"id":"f1","date":today,"from":"JFK","to":code,"status":"flown"}]},old["revision"])
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"review","review":"Aircraft unknown"})
        old=self.ws.state()
        self.ws.save({"version":1,"missions":[],"flights":[{"id":"f1","date":today,"from":"JFK","to":code,"status":"flown","aircraftActual":"B78X","marketingCarrier":"AA"}]},old["revision"])
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"review","review":"Wrong airline"})
        old=self.ws.state()
        self.ws.save({"version":1,"missions":[],"flights":[{"id":"f1","date":today,"from":"JFK","to":code,"status":"flown","aircraftActual":"B78X","marketingCarrier":"BA"}]},old["revision"])
        self.assertEqual(self.ws.action(job["id"],{"action":"review","review":"Confirmed"})["status"],"reviewed")
    def test_evidence_and_export(self):
        job=self.create()
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"evidence","url":"javascript:x","claim":"bad"})
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"evidence","url":"https://127.0.0.1/source","claim":"private"})
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"evidence","url":"https://169.254.169.254/latest/meta-data","claim":"metadata"})
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"evidence","url":"https://localhost/source","claim":"loopback"})
        updated=self.ws.action(job["id"],{"action":"evidence","url":"https://example.com/source","claim":"User note"})
        self.assertEqual(updated["evidence"][0]["status"],"user-supplied")
        self.assertEqual(self.ws.backup()["format"],"aerion-workspace-v1")
    def test_lease_recovers(self):
        job=self.create()
        self.ws.db.execute("UPDATE research SET status='running',lease=0 WHERE id=?",(job["id"],))
        self.ws.tick()
        self.assertEqual(self.ws.get(job["id"])["status"],"ready")
    def test_workspace_restore_roundtrip_and_rejection(self):
        job=self.create();self.ws.tick()
        archive=self.ws.backup()
        self.ws.action(job["id"],{"action":"select","airport":archive["research"][0]["result"]["candidates"][0]["code"]})
        self.ws.restore_backup(archive,0)
        self.assertEqual(self.ws.get(job["id"])["status"],"ready")
        self.assertEqual(self.ws.state()["revision"],1)
        self.assertTrue(list(self.path.parent.glob("before-restore-*.private.json")))
        bad=dict(archive,research=[{"id":"bad"}])
        with self.assertRaises(DomainError):self.ws.restore_backup(bad,1)
        self.assertEqual(len(self.ws.list_research()),1)
    def test_bad_input_preserves_state(self):
        with self.assertRaises(DomainError):self.ws.save({"version":1,"flights":[{}],"missions":[]},0)
        self.assertEqual(self.ws.state()["revision"],0)
    def legacy(self,path,version,state):
        db=sqlite3.connect(path)
        db.executescript("""
        CREATE TABLE IF NOT EXISTS schema_version(version INTEGER PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,body TEXT NOT NULL);
        """)
        db.execute("INSERT INTO schema_version VALUES(?)",(version,))
        db.execute("INSERT INTO state VALUES(1,0,?)",(json.dumps(state),))
        db.commit();db.close()
    def test_save_migrates_v1_archive(self):
        saved=self.ws.save({"version":1,"missions":[],"flights":[
            {"id":"f1","date":"2020-01-01","from":"PVG","to":"SFO","airline":"MU","aircraft":"B789","number":"MU1"}
        ]},0)["state"]
        self.assertEqual(saved["version"],SCHEMA_VERSION)
        self.assertEqual(saved["flights"][0]["marketingCarrier"],"MU")
        self.assertEqual(saved["flights"][0]["aircraftActual"],"B789")
        self.assertEqual(saved["flights"][0]["status"],"flown")
    def test_boot_migrates_legacy_database(self):
        path=Path(self.temp.name)/"legacy.db"
        self.legacy(path,1,{"version":1,"missions":[],"flights":[
            {"id":"f1","date":"2020-01-01","from":"PVG","to":"SFO","airline":"MU","aircraft":"B789","number":"MU1"}
        ]})
        workspace=Workspace(path)
        try:
            data=workspace.state()
            self.assertEqual(data["state"]["version"],SCHEMA_VERSION)
            self.assertEqual(data["state"]["flights"][0]["marketingCarrier"],"MU")
            self.assertEqual(data["revision"],1)
            self.assertEqual(workspace.db.execute("SELECT MAX(version) FROM schema_version").fetchone()[0],SCHEMA_VERSION)
        finally:
            workspace.close()
    def test_save_persists_memory_and_time_versioned_entity_facts(self):
        saved=self.ws.save({"version":8,"missions":[],"flights":[],
            "memory":[{"id":"m1","kind":"home_airport","value":"PVG","source":{"kind":"user","ref":"settings"},"updatedAt":"2026-12-18T10:00:00Z"}],
            "entityFacts":[{"id":"f1","kind":"airline","entity":"QT","field":"alliance","value":"SkyTeam",
                "validFrom":"2010-01-01","validTo":"2019-12-31","source":{"kind":"evidence","ref":"https://example.test/fact"}}]
        },0)
        state=saved["state"]
        self.assertEqual(state["version"],SCHEMA_VERSION)
        self.assertEqual(state["memory"][0]["kind"],"home_airport")
        self.assertEqual(state["memory"][0]["source"],{"kind":"user","ref":"settings"})
        self.assertEqual(state["memory"][0]["updatedAt"],"2026-12-18T10:00:00Z")
        fact=state["entityFacts"][0]
        self.assertEqual((fact["validFrom"],fact["validTo"]),( "2010-01-01","2019-12-31"))
        self.assertEqual(fact["source"]["kind"],"evidence")
        reloaded=Workspace(self.path)
        try:
            again=reloaded.state()["state"]
            self.assertEqual(again["memory"],state["memory"])
            self.assertEqual(again["entityFacts"],state["entityFacts"])
        finally:
            reloaded.close()
        revision=self.ws.state()["revision"]
        with self.assertRaises(DomainError) as error:
            self.ws.save({"version":8,"missions":[],"flights":[],
                "memory":[{"id":"m2","kind":"budget","value":"5000","source":{"kind":"user"}}]},revision)
        self.assertIn("updatedAt",str(error.exception))
        with self.assertRaises(DomainError) as facts_error:
            self.ws.save({"version":8,"missions":[],"flights":[],
                "entityFacts":[{"id":"f2","kind":"airline","entity":"QT","field":"alliance","value":"X",
                    "validFrom":"2020-01-01","validTo":"2019-01-01","source":{"kind":"user"}}]},revision)
        self.assertIn("validTo",str(facts_error.exception))
        self.assertEqual(self.ws.state()["state"]["memory"],state["memory"])
        self.assertEqual(self.ws.state()["revision"],revision)

    def test_v7_archive_without_memory_migrates_to_empty_collections(self):
        saved=self.ws.save({"version":7,"missions":[],"flights":[]},0)["state"]
        self.assertEqual(saved["version"],SCHEMA_VERSION)
        self.assertEqual(saved["memory"],[])
        self.assertEqual(saved["entityFacts"],[])

    def test_coverage_matrix_from_manifests(self):
        with tempfile.TemporaryDirectory() as directory:
            def write(name, payload): (Path(directory) / name).write_text(json.dumps(payload))
            write("a.json", {"id": "entities", "version": "1", "contentSha256": "a" * 64,
                             "lastSuccessAt": "2026-12-10T00:00:00.000Z",
                             "coverage": [{"region": "global", "capabilities": ["entities"]}]})
            write("b.json", {"id": "routes", "version": "2", "contentSha256": "b" * 64,
                             "lastSuccessAt": "2026-12-10T00:00:00.000Z",
                             "coverage": [{"region": "asia", "capabilities": [
                                 {"capability": "observed", "status": "covered"},
                                 {"capability": "scheduled", "status": "unknown"}]},
                                 {"region": "global", "capabilities": [
                                 {"capability": "observed", "status": "unknown"}]}]})
            full = build_coverage(directory, "2026-12-31T00:00:00.000Z")
            self.assertEqual(full["capabilities"], ["entities", "observed", "scheduled", "price"])
            asia = next(region for region in full["regions"] if region["region"] == "asia")
            self.assertEqual(asia["cells"]["observed"]["status"], "covered")
            self.assertEqual(asia["cells"]["scheduled"]["status"], "unknown")
            self.assertEqual(asia["cells"]["price"], {"status": "not_covered"})
            (Path(directory) / "a.json").unlink()
            without = build_coverage(directory, "2026-12-31T00:00:00.000Z")
            global_region = next(region for region in without["regions"] if region["region"] == "global")
            self.assertEqual(global_region["cells"]["entities"], {"status": "not_covered"})

    def test_coverage_console_reports_summary_and_dataset_ledger(self):
        with tempfile.TemporaryDirectory() as directory:
            def write(name, payload): (Path(directory) / name).write_text(json.dumps(payload))
            write("a.json", {"id": "reference", "version": "1", "licence": "CC0-1.0",
                             "sourceUrl": "https://example.com", "refreshCadence": "weekly",
                             "rowCount": 2, "coverage": []})
            write("b.json", {"id": "entities", "version": "2", "licence": "CC0-1.0",
                             "sourceUrl": "https://example.com/e", "refreshCadence": "weekly",
                             "rowCount": 10, "coverage": [{"region": "global", "capabilities": ["entities"]}]})
            write("c.json", {"id": "routes", "version": "3", "licence": "Public domain",
                             "sourceUrl": "https://example.com/r", "refreshCadence": "monthly",
                             "rowCount": 20, "coverage": [{"region": "asia", "capabilities": [
                                 {"capability": "observed", "status": "covered"},
                                 {"capability": "scheduled", "status": "unknown"}]}]})
            report = build_coverage(directory, "2026-12-31T00:00:00.000Z")
            self.assertEqual(report["summary"], {"regions": 2, "capabilities": 4, "cells": 8,
                                                 "covered": 2, "unknown": 1, "notCovered": 5,
                                                 "datasets": 3})
            self.assertEqual([row["capability"] for row in report["capabilityCoverage"]],
                             ["entities", "observed", "scheduled", "price"])
            self.assertEqual(next(row for row in report["capabilityCoverage"] if row["capability"] == "scheduled"),
                             {"capability": "scheduled", "covered": 0, "unknown": 1, "notCovered": 1})
            self.assertEqual([row["id"] for row in report["datasets"]], ["entities", "reference", "routes"])
            reference = next(row for row in report["datasets"] if row["id"] == "reference")
            self.assertEqual(reference["coverage"], [])
            self.assertEqual(reference["licence"], "CC0-1.0")
            routes = next(row for row in report["datasets"] if row["id"] == "routes")
            self.assertEqual(routes["coverage"], [{"region": "asia", "capabilities": [
                {"capability": "observed", "status": "covered"},
                {"capability": "scheduled", "status": "unknown"}]}])

    def test_entities_summary_keeps_ambiguous_and_unmapped_rows(self):
        summary=build_entities_summary()
        self.assertGreater(summary["counts"]["total"],1000)
        self.assertEqual(summary["labelCoverage"]["zh"],summary["counts"]["total"])
        self.assertEqual(summary["source"],"wikidata-entities")
        self.assertEqual(summary["licence"],"CC0-1.0")
        self.assertTrue(summary["attribution"])
        self.assertEqual(summary["summary"]["variants"],34)
        self.assertEqual(len(summary["rows"]),34)
        for row in summary["rows"]:
            self.assertEqual(set(row),{"icao8643","iataType","name","status","wikidata","matchedOn","candidates","familyCandidates","reason"})
            self.assertIn(row["status"],("mapped","ambiguous","unmapped"))
            if row["status"]!="mapped":self.assertIsNone(row["wikidata"])

    def test_entities_summary_tolerates_a_missing_crosswalk(self):
        summary=build_entities_summary(crosswalk_path=Path(self.temp.name)/"missing-crosswalk.json")
        self.assertIsNone(summary["summary"])
        self.assertEqual(summary["rows"],[])

    def test_identity_resolution_prefers_codes_and_reports_the_match(self):
        airline=build_identity_resolution("airline","BUC")
        self.assertEqual(airline["status"],"resolved")
        self.assertEqual(airline["canonicalId"],"Q1003679")
        self.assertEqual(airline["matchedOn"],"icao")
        self.assertEqual(airline["entity"]["names"]["en"],"European Air Charter")
        self.assertEqual(airline["entity"]["wikidata"],"https://www.wikidata.org/wiki/Q1003679")
        self.assertEqual(build_identity_resolution("airline","buc")["canonicalId"],"Q1003679")
        self.assertEqual(build_identity_resolution("airline","european air charter")["canonicalId"],"Q1003679")
        airport=build_identity_resolution("airport","JGS")
        self.assertEqual(airport["canonicalId"],"Q1000018")
        self.assertEqual(airport["matchedOn"],"iata")

    def test_identity_resolution_is_kind_scoped_and_keeps_ambiguity(self):
        self.assertNotEqual(build_identity_resolution("airline","BUC")["canonicalId"],
                            build_identity_resolution("airport","BUC")["canonicalId"])
        ambiguous=build_identity_resolution("airline","avianca")
        self.assertEqual(ambiguous["status"],"ambiguous")
        self.assertIsNone(ambiguous["canonicalId"])
        self.assertGreater(len(ambiguous["candidates"]),1)
        self.assertEqual(ambiguous["reason"],"multiple_canonical_entities")
        for candidate in ambiguous["candidates"]:
            self.assertTrue(candidate["id"].startswith("Q"))

    def test_identity_resolution_never_invents_a_bts_code_match(self):
        unmapped=build_identity_resolution("airline","02Q")
        self.assertEqual(unmapped["status"],"unmapped")
        self.assertIsNone(unmapped["canonicalId"])
        self.assertEqual(unmapped["candidates"],[])
        self.assertIn("BTS DOT carrier codes",unmapped["note"])
        plain=build_identity_resolution("airline","ZZZZ")
        self.assertEqual(plain["status"],"unmapped")
        self.assertEqual(plain["note"],"")

    def test_identity_resolution_validates_input(self):
        for kind in ("carrier","","AIRLINEX"):
            with self.assertRaises(DomainError) as error:
                build_identity_resolution(kind,"BUC")
            self.assertEqual(error.exception.status,400)
        for code in ("","   " ,"A"*101):
            with self.assertRaises(DomainError) as error:
                build_identity_resolution("airline",code)
            self.assertEqual(error.exception.status,400)

    def test_domain_airline_reconciles_with_observation_filters(self):
        latest=build_observations_months()["months"][-1]["month"]
        domain=build_domain("airline","UA")
        self.assertEqual(domain["format"],"aerion-domain-v1")
        self.assertEqual(domain["month"],latest)
        self.assertEqual(domain["kind"],"airline")
        self.assertEqual(domain["groups"]["by"],"route")
        rows=build_observations(latest,carrier="UA")
        month=domain["monthObservation"]
        self.assertEqual(month["candidates"],rows["totals"]["candidates"])
        self.assertEqual(month["observations"],rows["totals"]["observations"])
        self.assertEqual(month["departuresPerformed"],rows["totals"]["departuresPerformed"])
        self.assertEqual(month["seats"],rows["totals"]["seats"])
        self.assertEqual(month["passengers"],rows["totals"]["passengers"])
        self.assertEqual(month["groups"],rows["totals"]["routes"])
        self.assertEqual(domain["groups"]["total"],rows["totals"]["routes"])
        self.assertTrue(domain["groups"]["truncated"])
        self.assertEqual(len(domain["groups"]["rows"]),20)
        for group in domain["groups"]["rows"]:
            self.assertIn("-",group["key"])
            self.assertGreaterEqual(group["share"],0)
            self.assertLessEqual(group["share"],1)
        self.assertLessEqual(sum(group["observations"] for group in domain["groups"]["rows"]),month["observations"])

    def test_domain_airport_counts_both_directions(self):
        latest=build_observations_months()["months"][-1]["month"]
        domain=build_domain("airport","JFK")
        origin=build_observations(latest,origin="JFK")
        destination=build_observations(latest,destination="JFK")
        month=domain["monthObservation"]
        self.assertEqual(month["observations"],origin["totals"]["observations"]+destination["totals"]["observations"])
        self.assertEqual(month["departuresPerformed"],origin["totals"]["departuresPerformed"]+destination["totals"]["departuresPerformed"])
        self.assertEqual(domain["groups"]["by"],"counterpart")
        self.assertGreater(domain["groups"]["total"],0)
        self.assertLessEqual(sum(group["observations"] for group in domain["groups"]["rows"]),month["observations"])
        self.assertIn(latest,domain["coveredMonths"])

    def test_domain_aircraft_matches_mapped_variants_and_raw_codes(self):
        latest=build_observations_months()["months"][-1]["month"]
        sample=build_observations(latest,limit=1)["rows"][0]
        mapped=build_domain("aircraft",sample["variantId"])
        rows=build_observations(latest,variant=sample["variantId"])
        self.assertEqual(mapped["groups"]["by"],"carrier")
        self.assertEqual(mapped["monthObservation"]["observations"],rows["totals"]["observations"])
        self.assertEqual(mapped["monthObservation"]["departuresPerformed"],rows["totals"]["departuresPerformed"])
        unknown=[row for row in build_observations(latest,limit=500)["rows"] if not row["variantId"]]
        self.assertTrue(unknown)
        raw=build_domain("aircraft",unknown[0]["typeCode"])
        self.assertGreater(raw["monthObservation"]["observations"],0)
        self.assertEqual(raw["groups"]["by"],"carrier")

    def test_domain_keeps_gaps_and_passenger_exclusion_explicit(self):
        domain=build_domain("airline","UA",passenger=True)
        month=domain["monthObservation"]
        self.assertGreater(month["candidates"],month["observations"])
        self.assertEqual(month["excluded"],month["candidates"]-month["observations"])
        self.assertEqual(month["excluded"],month["candidates"]-month["eligible"])
        self.assertEqual(domain["coveredMonths"],[entry["month"] for entry in domain["series"]])
        self.assertEqual(domain["missingMonths"],[month for month in build_observations_months()["months"] if month["month"] not in domain["coveredMonths"]])
        absent=build_domain("airport","ZZZ")
        self.assertIsNone(absent["monthObservation"])
        self.assertEqual(absent["coveredMonths"],[])
        self.assertIsNone(absent["earliestMonth"])
        self.assertIsNone(absent["latestMonth"])

    def test_domain_validates_input(self):
        for kind in ("carrier","","airportx"):
            with self.assertRaises(DomainError) as error:
                build_domain(kind,"JFK")
            self.assertEqual(error.exception.status,400)
        for code in ("","   ","A"*101):
            with self.assertRaises(DomainError) as error:
                build_domain("airport",code)
            self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_domain("airport","JFK",month="2026-13")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_domain("airport","JFK",month="1999-01")
        self.assertEqual(error.exception.status,404)
        with self.assertRaises(DomainError) as error:
            build_domain("airport","JFK",passenger="maybe")
        self.assertEqual(error.exception.status,400)

    def test_aircraft_intelligence_reconciles_and_keeps_ratios(self):
        latest=build_observations_months()["months"][-1]["month"]
        report=build_aircraft_intelligence("A21N")
        self.assertEqual(report["format"],"aerion-aircraft-intelligence-v1")
        self.assertEqual(report["month"],latest)
        self.assertEqual(report["taxonomy"]["variant"]["name"],"A321neo")
        self.assertEqual(report["taxonomy"]["family"],"A320neo")
        domain=build_domain("aircraft","A21N")
        summary=report["summary"]
        self.assertEqual(summary["observations"],domain["monthObservation"]["observations"])
        self.assertEqual(summary["departuresPerformed"],domain["monthObservation"]["departuresPerformed"])
        self.assertEqual(summary["seats"],domain["monthObservation"]["seats"])
        self.assertEqual(summary["passengers"],domain["monthObservation"]["passengers"])
        self.assertGreater(summary["availableSeatMiles"],summary["passengerMiles"])
        self.assertGreater(summary["averageStageMiles"],0)

    def test_aircraft_intelligence_groups_reconcile_with_the_summary(self):
        report=build_aircraft_intelligence("A21N")
        summary=report["summary"]
        for name in ("operators","routes"):
            rows=report[name]["rows"]
            self.assertGreater(report[name]["total"],0)
            self.assertLessEqual(sum(item["observations"] for item in rows),summary["observations"])
            self.assertLessEqual(sum(item["departuresPerformed"] for item in rows),summary["departuresPerformed"])
            for item in rows:
                self.assertEqual(round(item["share"],6),round(item["departuresPerformed"]/summary["departuresPerformed"],6))
        self.assertEqual(report["operators"]["rows"][0]["key"],"B6")

    def test_aircraft_intelligence_family_comparison_is_month_bound(self):
        report=build_aircraft_intelligence("A21N")
        family=report["family"]
        self.assertEqual(family["total"],2)
        self.assertEqual(family["observed"],2)
        rows={item["key"]:item for item in family["rows"]}
        self.assertEqual(set(rows),{"A20N","A21N"})
        self.assertGreater(rows["A20N"]["observations"],0)
        self.assertEqual(rows["A21N"]["observations"],report["summary"]["observations"])
        self.assertEqual(round(sum(item["share"] for item in family["rows"]),6),1.0)
        self.assertEqual(family["departuresPerformed"],sum(item["departuresPerformed"] for item in family["rows"]))
        self.assertGreater(family["departuresPerformed"],report["summary"]["departuresPerformed"])

    def test_aircraft_intelligence_reports_unknown_equipment_without_attribution(self):
        report=build_aircraft_intelligence("A21N")
        self.assertGreater(report["unknownEquipment"]["observations"],0)
        self.assertNotIn("685",{item["key"] for item in report["operators"]["rows"]})
        absent=build_aircraft_intelligence("A321")
        self.assertEqual(absent["summary"]["observations"],0)
        self.assertEqual(absent["operators"]["total"],0)
        self.assertIsNone(absent["earliestMonth"])
        self.assertEqual(absent["coveredMonths"],[])
        self.assertGreaterEqual(absent["family"]["observed"],1)

    def test_aircraft_intelligence_validates_input(self):
        for code in ("","   ","A"*21):
            with self.assertRaises(DomainError) as error:
                build_aircraft_intelligence(code)
            self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_aircraft_intelligence("A21N",month="2026-13")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_aircraft_intelligence("A21N",month="1999-01")
        self.assertEqual(error.exception.status,404)

    def test_airline_intelligence_reconciles_with_the_domain_query(self):
        latest=build_observations_months()["months"][-1]["month"]
        report=build_airline_intelligence("UA")
        self.assertEqual(report["format"],"aerion-airline-intelligence-v1")
        self.assertEqual(report["month"],latest)
        domain=build_domain("airline","UA")
        summary=report["summary"]
        self.assertEqual(summary["observations"],domain["monthObservation"]["observations"])
        self.assertEqual(summary["departuresPerformed"],domain["monthObservation"]["departuresPerformed"])
        self.assertEqual(summary["seats"],domain["monthObservation"]["seats"])
        self.assertEqual(summary["passengers"],domain["monthObservation"]["passengers"])
        self.assertEqual(report["identity"]["status"],"ambiguous")
        self.assertGreater(summary["availableSeatMiles"],summary["passengerMiles"])

    def test_airline_intelligence_groups_reconcile_and_keep_raw_codes(self):
        report=build_airline_intelligence("UA")
        summary=report["summary"]
        type_observations=sum(item["observations"] for item in report["types"]["rows"])
        self.assertLessEqual(type_observations,summary["observations"])
        self.assertTrue(any(item["key"].isdigit() for item in report["types"]["rows"]))
        self.assertEqual(report["routes"]["total"],build_domain("airline","UA")["groups"]["total"])
        self.assertEqual(report["airports"]["rows"][0]["key"],"EWR")
        self.assertEqual(round(sum(item["share"] for item in report["routes"]["rows"]),6),round(sum(item["departuresPerformed"] for item in report["routes"]["rows"])/summary["departuresPerformed"],6))
        self.assertGreater(report["airports"]["rows"][0]["departuresPerformed"],0)

    def test_airline_intelligence_handles_absent_and_invalid_codes(self):
        absent=build_airline_intelligence("ZZ")
        self.assertEqual(absent["summary"]["observations"],0)
        self.assertEqual(absent["types"]["total"],0)
        self.assertEqual(absent["coveredMonths"],[])
        self.assertIsNone(absent["earliestMonth"])
        for code in ("","   ","A"*21):
            with self.assertRaises(DomainError) as error:
                build_airline_intelligence(code)
            self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_airline_intelligence("UA",month="2026-13")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_airline_intelligence("UA",month="1999-01")
        self.assertEqual(error.exception.status,404)

    def test_airport_intelligence_reconciles_with_the_domain_query(self):
        latest=build_observations_months()["months"][-1]["month"]
        report=build_airport_intelligence("JFK")
        self.assertEqual(report["format"],"aerion-airport-intelligence-v1")
        self.assertEqual(report["month"],latest)
        domain=build_domain("airport","JFK")
        summary=report["summary"]
        self.assertEqual(summary["observations"],domain["monthObservation"]["observations"])
        self.assertEqual(summary["departuresPerformed"],domain["monthObservation"]["departuresPerformed"])
        self.assertEqual(summary["seats"],domain["monthObservation"]["seats"])
        self.assertEqual(summary["passengers"],domain["monthObservation"]["passengers"])
        self.assertEqual(report["identity"]["canonicalId"],"Q8685")
        self.assertGreater(summary["availableSeatMiles"],summary["passengerMiles"])

    def test_airport_intelligence_groups_reconcile_with_the_summary(self):
        report=build_airport_intelligence("JFK")
        summary=report["summary"]
        self.assertEqual(report["carriers"]["rows"][0]["key"],"DL")
        self.assertEqual(report["destinations"]["rows"][0]["key"],"LHR")
        self.assertEqual(report["routes"]["rows"][0]["key"],"LHR-JFK")
        self.assertEqual(report["destinations"]["total"],build_domain("airport","JFK")["groups"]["total"])
        self.assertGreaterEqual(report["routes"]["total"],report["destinations"]["total"])
        for name in ("carriers","destinations","routes","types"):
            rows=report[name]["rows"]
            self.assertLessEqual(sum(item["observations"] for item in rows),summary["observations"])
            for item in rows:
                self.assertEqual(round(item["share"],6),round(item["departuresPerformed"]/summary["departuresPerformed"],6))

    def test_airport_intelligence_handles_absent_and_invalid_codes(self):
        absent=build_airport_intelligence("ZZZ")
        self.assertEqual(absent["summary"]["observations"],0)
        self.assertEqual(absent["carriers"]["total"],0)
        self.assertEqual(absent["coveredMonths"],[])
        self.assertIsNone(absent["latestMonth"])
        for code in ("","   ","A"*21):
            with self.assertRaises(DomainError) as error:
                build_airport_intelligence(code)
            self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_airport_intelligence("JFK",month="2026-13")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_airport_intelligence("JFK",month="1999-01")
        self.assertEqual(error.exception.status,404)

    def test_observed_atlas_reconciles_and_merges_directions(self):
        latest=build_observations_months()["months"][-1]["month"]
        atlas=build_observed_atlas()
        totals=build_observations(latest,limit=1)["totals"]
        self.assertEqual(atlas["format"],"aerion-observed-atlas-v1")
        self.assertEqual(atlas["month"],latest)
        self.assertEqual(atlas["summary"]["observations"],totals["observations"])
        self.assertEqual(atlas["summary"]["departuresPerformed"],totals["departuresPerformed"])
        self.assertEqual(atlas["summary"]["seats"],totals["seats"])
        self.assertEqual(atlas["summary"]["passengers"],totals["passengers"])
        self.assertEqual(round(atlas["summary"]["loadFactor"],6),round(totals["loadFactor"],6))
        self.assertLess(atlas["summary"]["routes"],totals["routes"])
        outbound=build_observations(latest,origin="JFK",destination="LHR",limit=1)["totals"]["observations"]
        inbound=build_observations(latest,origin="LHR",destination="JFK",limit=1)["totals"]["observations"]
        self.assertGreater(outbound,0)
        self.assertGreater(inbound,0)
        row=next(item for item in build_observed_atlas(limit=100)["routes"] if item["key"]=="JFK-LHR")
        self.assertEqual(row["from"],"JFK")
        self.assertEqual(row["to"],"LHR")
        self.assertEqual(row["observations"],outbound+inbound)
        self.assertTrue(row["mapped"])
        self.assertGreater(row["km"],4000)

    def test_observed_atlas_limits_and_coordinates(self):
        atlas=build_observed_atlas(limit=5)
        self.assertEqual(len(atlas["routes"]),5)
        self.assertEqual(atlas["returned"],5)
        self.assertEqual(atlas["summary"]["mappedRoutes"]+atlas["summary"]["unmappedRoutes"],atlas["summary"]["routes"])
        departures=[item["departuresPerformed"] for item in atlas["routes"]]
        self.assertEqual(departures,sorted(departures,reverse=True))
        for item in atlas["routes"]:
            if item["mapped"]:
                self.assertEqual(len(item["fromPoint"]),2)
                self.assertTrue(-180<=item["fromPoint"][0]<=180)
                self.assertTrue(-90<=item["fromPoint"][1]<=90)
            else:
                self.assertIsNone(item["fromPoint"])

    def test_observed_atlas_validates_input(self):
        for limit in (0,-1,"x"):
            with self.assertRaises(DomainError) as error:
                build_observed_atlas(limit=limit)
            self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_observed_atlas(month="2026-13")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_observed_atlas(month="1999-01")
        self.assertEqual(error.exception.status,404)

    def test_temporal_verdicts_classify_relative_to_pack_latest(self):
        latest=build_observations_months()["months"][-1]["month"]
        report=build_temporal_verdicts()
        self.assertEqual(report["format"],"aerion-temporal-verdict-v1")
        self.assertEqual(report["reference"],{"month":latest,"source":"pack_latest"})
        self.assertEqual(report["latestMonth"],latest)
        self.assertEqual(report["totalMonths"],len(report["months"]))
        self.assertIsNone(report["selected"])
        rows=report["months"]
        self.assertEqual(rows[-1]["month"],latest)
        self.assertEqual(rows[-1]["ageMonths"],0)
        self.assertEqual(rows[-1]["verdict"],"current")
        self.assertEqual(rows[-2]["ageMonths"],1)
        self.assertEqual(rows[-2]["verdict"],"recent")
        self.assertEqual(rows[-5]["ageMonths"],4)
        self.assertEqual(rows[-5]["verdict"],"historical")
        self.assertTrue(all(row["ageMonths"]>=0 for row in rows))
        self.assertEqual(report["sourceLag"]["months"],3)
        self.assertEqual(report["sourceLag"]["status"],"delayed")
        self.assertIn("after the latest available month",report["sourceLag"]["reason"])

    def test_temporal_verdicts_respect_an_explicit_reference(self):
        latest=build_observations_months()["months"][-1]["month"]
        earliest=build_observations_months()["months"][0]["month"]
        future=build_temporal_verdicts(as_of="2027-01")
        self.assertEqual(future["reference"],{"month":"2027-01","source":"explicit"})
        by_month={row["month"]:row for row in future["months"]}
        self.assertEqual(by_month[latest]["ageMonths"],4)
        self.assertEqual(by_month[latest]["verdict"],"historical")
        early=build_temporal_verdicts(as_of=earliest)
        self.assertEqual({row["month"]:row for row in early["months"]}[earliest]["verdict"],"current")
        selected=build_temporal_verdicts(month=latest,as_of=latest)
        self.assertEqual(selected["selected"]["month"],latest)
        self.assertEqual(selected["selected"]["verdict"],"current")
        self.assertEqual(selected["selected"]["observations"],build_observations(latest,limit=1)["totals"]["observations"])

    def test_temporal_verdicts_validate_input(self):
        for value in ("2026-13","2026-1","x"):
            with self.assertRaises(DomainError) as error:
                build_temporal_verdicts(as_of=value)
            self.assertEqual(error.exception.status,400)
            with self.assertRaises(DomainError) as error:
                build_temporal_verdicts(month=value)
            self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_temporal_verdicts(month="1999-01")
        self.assertEqual(error.exception.status,404)

    def test_observation_months_and_rows_keep_the_month(self):
        months=build_observations_months()
        self.assertEqual(months["dataset"]["id"],"bts-t100-intl")
        self.assertEqual(months["dataset"]["semantics"],"observed")
        self.assertGreaterEqual(len(months["months"]),12)
        self.assertEqual(months["totals"]["rows"],sum(entry["rows"] for entry in months["months"]))
        latest=months["months"][-1]["month"]
        data=build_observations(latest,limit=50)
        self.assertEqual(data["dataset"]["month"],latest)
        self.assertEqual(len(data["rows"]),50)
        self.assertTrue(data["truncated"])
        self.assertEqual(data["totals"]["observations"],months["months"][-1]["rows"])
        self.assertEqual(data["totals"]["mapped"]+data["totals"]["unknown"],data["totals"]["observations"])
        for row in data["rows"]:
            self.assertEqual(row["observedMonth"],latest)
            self.assertGreater(row["departuresPerformed"],0)
            self.assertTrue(row["originCountry"]=="US" or row["destinationCountry"]=="US")
            self.assertEqual(row["equipmentStatus"],"mapped" if row["variantId"] else "unknown_equipment")
            self.assertEqual(row["distanceKm"],round(row["distanceMiles"]*1.609344))
        self.assertAlmostEqual(data["totals"]["loadFactor"],data["totals"]["passengers"]/data["totals"]["seats"])

    def test_observation_filters_and_unknown_equipment_are_explicit(self):
        latest=build_observations_months()["months"][-1]["month"]
        unknown=build_observations(latest,variant="UNKNOWN",limit=10)
        self.assertGreater(unknown["totals"]["observations"],0)
        self.assertEqual(unknown["totals"]["mapped"],0)
        self.assertTrue(all(row["variantId"] is None for row in unknown["rows"]))
        self.assertTrue(all(row["equipmentStatus"]=="unknown_equipment" for row in unknown["rows"]))
        filtered=build_observations(latest,origin="ANC",service_class="L",limit=10)
        self.assertTrue(all(row["origin"]=="ANC" and row["serviceClass"]=="L" for row in filtered["rows"]))
        self.assertEqual(filtered["filters"]["origin"],"ANC")
        self.assertEqual(filtered["filters"]["class"],"L")

    def test_observation_rows_carry_explicit_passenger_eligibility(self):
        latest=build_observations_months()["months"][-1]["month"]
        data=build_observations(latest,limit=50)
        totals=data["totals"]
        self.assertEqual(sum(totals["eligibility"].values()),totals["candidates"])
        self.assertEqual(totals["candidates"],totals["observations"])
        for row in data["rows"]:
            verdict=row["eligibility"]
            self.assertIn(verdict["verdict"],("eligible","needs_verification","ineligible"))
            self.assertEqual(verdict["serviceClass"],row["serviceClass"])
            self.assertEqual(set(verdict),{"verdict","scheduled","passengerCapable","serviceClass","reasons"})
            self.assertIsInstance(verdict["reasons"],list)
            if row["serviceClass"] in ("G","P") or row["seats"]<=0:
                self.assertEqual(verdict["verdict"],"ineligible")
            if verdict["verdict"]=="eligible":
                self.assertTrue(verdict["scheduled"] and verdict["passengerCapable"])

    def test_passenger_filter_excludes_non_candidates_and_reports_why(self):
        latest=build_observations_months()["months"][-1]["month"]
        data=build_observations(latest,passenger="true",limit=50)
        totals=data["totals"]
        self.assertTrue(data["passengerFilter"]["enabled"])
        self.assertTrue(all(row["eligibility"]["verdict"]=="eligible" for row in data["rows"]))
        self.assertEqual(totals["observations"],totals["eligibility"]["eligible"])
        self.assertEqual(totals["excluded"],totals["candidates"]-totals["observations"])
        self.assertEqual(totals["excluded"],
                         sum(totals["excludedReasons"].values()))
        self.assertEqual(data["passengerFilter"]["excluded"],totals["excluded"])
        cargo=build_observations(latest,service_class="G",passenger=True,limit=50)
        self.assertEqual(cargo["rows"],[])
        self.assertGreater(cargo["totals"]["excluded"],0)
        self.assertEqual(cargo["totals"]["eligibility"]["eligible"],0)

    def test_passenger_flag_rejects_ambiguous_values(self):
        latest=build_observations_months()["months"][-1]["month"]
        with self.assertRaises(DomainError) as error:
            build_observations(latest,passenger="maybe")
        self.assertEqual(error.exception.status,400)

    def test_observation_metrics_reconcile_with_observations(self):
        latest=build_observations_months()["months"][-1]["month"]
        rows=build_observations(latest,limit=1)
        metrics=build_observation_metrics(latest)
        for key in ("candidates","observations","departuresPerformed","seats","passengers","mapped","unknown"):
            self.assertEqual(metrics["totals"][key],rows["totals"][key],key)
        self.assertEqual(metrics["totals"]["eligibility"],rows["totals"]["eligibility"])
        totals=metrics["totals"]
        self.assertAlmostEqual(totals["loadFactor"],totals["passengers"]/totals["seats"])
        self.assertAlmostEqual(totals["seatsPerDeparture"],totals["seats"]/totals["departuresPerformed"])
        self.assertAlmostEqual(totals["passengersPerDeparture"],totals["passengers"]/totals["departuresPerformed"])
        self.assertEqual(metrics["groupBy"],"carrier")
        self.assertEqual(metrics["groupCount"],totals["carriers"])
        groups=metrics["groups"]
        self.assertEqual(len(groups),10)
        self.assertGreaterEqual(groups[0]["departuresPerformed"],groups[-1]["departuresPerformed"])
        self.assertAlmostEqual(groups[0]["loadFactor"],groups[0]["passengers"]/groups[0]["seats"])
        self.assertAlmostEqual(groups[0]["departuresShare"],groups[0]["departuresPerformed"]/totals["departuresPerformed"])
        self.assertEqual(metrics["dataset"]["month"],latest)
        self.assertEqual(metrics["dataset"]["semantics"],"observed")
        self.assertEqual(len(metrics["series"]),len(build_observations_months()["months"]))
        self.assertTrue(all(item["month"] for item in metrics["series"]))
        self.assertIn("not a booking or revenue measure",metrics["definitions"]["loadFactor"])

    def test_observation_metrics_group_by_route_and_aircraft(self):
        latest=build_observations_months()["months"][-1]["month"]
        sample=build_observations(latest,limit=1)["rows"][0]
        route=build_observation_metrics(latest,origin=sample["origin"],destination=sample["destination"],group_by="route")
        self.assertEqual(len(route["groups"]),1)
        self.assertEqual(route["groups"][0]["key"],sample["origin"]+"-"+sample["destination"])
        self.assertEqual(route["groups"][0]["observations"],route["totals"]["observations"])
        unknown=build_observation_metrics(latest,variant="UNKNOWN",group_by="aircraft")
        self.assertEqual([item["key"] for item in unknown["groups"]],["UNKNOWN"])
        self.assertTrue(all(item["equipmentRate"]==0 for item in unknown["groups"]))
        self.assertEqual(unknown["totals"]["mapped"],0)

    def test_observation_metrics_passenger_filter_keeps_candidate_totals(self):
        latest=build_observations_months()["months"][-1]["month"]
        metrics=build_observation_metrics(latest,passenger=True)
        totals=metrics["totals"]
        self.assertTrue(metrics["filters"]["passenger"])
        self.assertEqual(totals["observations"],totals["eligibility"]["eligible"])
        self.assertEqual(totals["excluded"],totals["candidates"]-totals["observations"])
        self.assertGreater(totals["excluded"],0)

    def test_observation_metrics_reject_bad_parameters(self):
        latest=build_observations_months()["months"][-1]["month"]
        with self.assertRaises(DomainError) as error:
            build_observation_metrics(latest,group_by="airline")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_observation_metrics(latest,limit="many")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_observation_metrics(latest,passenger="maybe")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_observation_metrics("2026-99")
        self.assertEqual(error.exception.status,400)
        self.assertEqual(build_observation_metrics(latest,limit=999)["limit"],50)

    def test_observation_coverage_index_reconciles_and_names_gaps(self):
        months=build_observations_months()
        all_months=[item["month"] for item in months["months"]]
        coverage=build_observation_coverage()
        self.assertEqual(coverage["coveredMonths"],all_months)
        self.assertEqual(coverage["missingMonths"],[])
        self.assertEqual(coverage["totalMonths"],len(all_months))
        self.assertEqual(coverage["earliestMonth"],all_months[0])
        self.assertEqual(coverage["latestMonth"],all_months[-1])
        self.assertEqual(sum(item["candidates"] for item in coverage["months"]),months["totals"]["rows"])
        absent=build_observation_coverage(origin="ZZZ")
        self.assertEqual(absent["coveredMonths"],[])
        self.assertEqual(absent["missingMonths"],all_months)
        self.assertIsNone(absent["earliestMonth"])
        self.assertIsNone(absent["latestMonth"])

    def test_observation_coverage_reconciles_with_the_month_query(self):
        latest=build_observations_months()["months"][-1]["month"]
        sample=build_observations(latest,limit=1)["rows"][0]
        coverage=build_observation_coverage(carrier=sample["carrier"],origin=sample["origin"],destination=sample["destination"])
        self.assertIn(latest,coverage["coveredMonths"])
        entry=next(item for item in coverage["months"] if item["month"]==latest)
        rows=build_observations(latest,carrier=sample["carrier"],origin=sample["origin"],destination=sample["destination"])
        self.assertEqual(entry["candidates"],rows["totals"]["candidates"])
        self.assertEqual(entry["observations"],rows["totals"]["observations"])
        self.assertEqual(entry["departuresPerformed"],rows["totals"]["departuresPerformed"])
        self.assertEqual(entry["seats"],rows["totals"]["seats"])
        self.assertEqual(entry["passengers"],rows["totals"]["passengers"])
        passenger=build_observation_coverage(carrier=sample["carrier"],origin=sample["origin"],destination=sample["destination"],passenger=True)
        passenger_entry=next(item for item in passenger["months"] if item["month"]==latest)
        filtered=build_observations(latest,carrier=sample["carrier"],origin=sample["origin"],destination=sample["destination"],passenger=True)
        self.assertEqual(passenger_entry["observations"],filtered["totals"]["observations"])
        self.assertEqual(passenger_entry["excluded"],filtered["totals"]["excluded"])
        self.assertEqual(passenger["passengerFilter"]["excluded"],sum(item["excluded"] for item in passenger["months"]))

    def test_observation_coverage_validates_filters(self):
        for parameter,value in (("carrier","A"),("origin","ANCX"),("destination","1"),("service_class","X"),("variant","A-1")):
            with self.assertRaises(DomainError) as error:
                build_observation_coverage(**{parameter:value})
            self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error:
            build_observation_coverage(passenger="maybe")
        self.assertEqual(error.exception.status,400)

    def test_observation_month_is_required_and_must_be_covered(self):
        with self.assertRaises(DomainError) as error: build_observations("")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error: build_observations("2026-13")
        self.assertEqual(error.exception.status,400)
        with self.assertRaises(DomainError) as error: build_observations("2020-01")
        self.assertEqual(error.exception.status,404)
        with self.assertRaises(DomainError) as error: build_observations(build_observations_months()["months"][-1]["month"],variant="TOOLONG")
        self.assertEqual(error.exception.status,400)
        latest=build_observations_months()["months"][-1]["month"]
        for parameter,value in (("carrier","A"),("origin","ANCX"),("destination","1"),("service_class","X"),("variant","A-1")):
            with self.assertRaises(DomainError) as error: build_observations(latest,**{parameter:value})
            self.assertEqual(error.exception.status,400)

    def test_public_profile_publish_and_revoke_roundtrip(self):
        # Content-consistency hashes come from src/profile-schema.mjs sealSnapshot;
        # the Python service must accept exactly the same canonical bytes.
        snapshot={"snapshotVersion":3,"kind":"aerion-public","generatedAt":"2026-12-12T00:00:00.000Z",
                  "taxonomyVersion":"2026.12.1","aggregates":{"flights":1,"airports":2,"airlines":1,"aircraft":1,"km":100},
                  "coverage":{"airlines":{"seen":1,"total":2},"aircraft":{"seen":1,"total":3},"families":{"seen":1,"total":2}},
                  "airlines":[["MU",1]],"aircraft":[["B789",1]],"revokedAt":None,
                  "signature":"176cd62bd2242db2c453ec49b8bcb95c50f884162b57bc631970e317ef60d4b2"}
        self.assertEqual(self.ws.profile_state(),{"published":False})
        with self.assertRaises(DomainError):self.ws.profile_snapshot()
        with self.assertRaises(DomainError):self.ws.publish_profile(dict(snapshot,flights=[]))
        with self.assertRaises(DomainError):self.ws.publish_profile(dict(snapshot,signature="short"))
        with self.assertRaises(DomainError):self.ws.publish_profile(dict(snapshot,coverage={"airlines":{"seen":2,"total":1},"aircraft":{"seen":1,"total":3},"families":{"seen":1,"total":2}}))
        tampered=dict(snapshot,aggregates=dict(snapshot["aggregates"],flights=2))
        with self.assertRaises(DomainError):self.ws.publish_profile(tampered)
        published=self.ws.publish_profile(snapshot)
        self.assertEqual(published["signature"],snapshot["signature"])
        self.assertTrue(self.ws.profile_state()["published"])
        self.assertEqual(self.ws.profile_snapshot(),snapshot)
        revoked=dict(snapshot,revokedAt="2026-12-13T00:00:00.000Z",
                     signature="ed8c3595f289c879df646897c69d84da258e289b9b1e17b879ad46e72ee5a8f0")
        self.ws.publish_profile(revoked)
        self.assertEqual(self.ws.profile_state()["revokedAt"],"2026-12-13T00:00:00.000Z")
        self.assertEqual(self.ws.profile_snapshot()["revokedAt"],"2026-12-13T00:00:00.000Z")

    def test_mission_codes_are_not_silently_truncated(self):
        with self.assertRaises(MissionError) as error:
            compile_mission({"title":"Long variant","origins":["JFK"],"targetVariant":"boeing"})
        self.assertEqual(error.exception.code,"invalid_aircraft")
        with self.assertRaises(MissionError) as error:
            compile_mission({"title":"Long airline","origins":["JFK"],"targetAirline":"british"})
        self.assertEqual(error.exception.code,"invalid_airline")

    def test_future_database_version_is_typed_error(self):
        path=Path(self.temp.name)/"future.db"
        self.legacy(path,SCHEMA_VERSION+1,EMPTY)
        with self.assertRaises(SchemaError) as error:
            Workspace(path)
        self.assertEqual(error.exception.code,"unsupported_future_version")

class FakeInstance:
    def __init__(self, ident):
        self.id = ident


class FakeRegistry:
    """The registry calls the background worker makes."""

    def __init__(self, live):
        self.live = set(live)
        self.opened = {}
        self.closes = 0
        self.failing = set()

    def live_workspaces(self):
        return [{"id": ident} for ident in sorted(self.live)]

    def open(self, ident):
        if ident in self.failing:
            raise RuntimeError("cannot open")
        return self.opened.setdefault(ident, FakeInstance(ident))

    def close(self, ident):
        self.closes += 1
        self.opened.pop(ident, None)


class HostedRecoveryTests(unittest.TestCase):
    """The pieces a hosted node's deletion and recovery path is built from."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.dir = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_an_export_is_private_complete_and_leaves_no_temporary_file(self):
        archive = {"version": 3, "flights": [{"id": "f1", "note": "座位 12A"}], "count": 2}
        target = write_export(self.dir, "workspace-ws_a-20260101T000000000000Z.private.json", archive)
        self.assertEqual(target.stat().st_mode & 0o777, 0o600)
        self.assertEqual(json.loads(target.read_text(encoding="utf-8")), archive)
        self.assertEqual([item.name for item in self.dir.iterdir()], [target.name])

    def test_an_export_that_fails_or_would_overwrite_writes_nothing(self):
        with self.assertRaises(TypeError):
            write_export(self.dir, "broken.json", {"bad": object()})
        self.assertEqual(list(self.dir.iterdir()), [], "a failed export leaves no file, temporary or final")
        first = write_export(self.dir, "same.json", {"which": "first"})
        with self.assertRaises(FileExistsError):
            write_export(self.dir, "same.json", {"which": "second"})
        self.assertEqual(json.loads(first.read_text(encoding="utf-8")), {"which": "first"})
        self.assertEqual([item.name for item in self.dir.iterdir()], ["same.json"])

    def test_a_directory_with_an_unfinished_restore_is_never_served(self):
        database = self.dir / "data" / "workspace.db"
        database.parent.mkdir()
        refuse_incomplete_restore(database)
        (database.parent / RESTORE_MARKER).write_text("", encoding="utf-8")
        with self.assertRaises(SystemExit) as refused:
            refuse_incomplete_restore(database)
        self.assertIn(RESTORE_MARKER, str(refused.exception))

    def test_the_worker_ticks_every_live_workspace_and_nothing_else(self):
        registry = FakeRegistry(["ws_a", "ws_b"])
        lines = []
        record = lambda event, **fields: lines.append((event, fields))
        targets = refresh_targets(registry, record)
        self.assertEqual(sorted(target.id for target in targets), ["ws_a", "ws_b"])
        first = registry.opened["ws_a"]
        # A suspension is noticed on the next tick: the workspace is not ticked.
        registry.live = {"ws_a"}
        targets = refresh_targets(registry, record)
        self.assertEqual([target.id for target in targets], ["ws_a"])
        # A resumed workspace is ticked again, and its instance was never closed.
        registry.live = {"ws_a", "ws_b"}
        targets = refresh_targets(registry, record)
        self.assertEqual(sorted(target.id for target in targets), ["ws_a", "ws_b"])
        self.assertIs(registry.opened["ws_a"], first, "an open workspace is not opened twice")
        self.assertEqual(registry.closes, 0, "the worker never closes an instance a request may hold")
        # A workspace that cannot be opened is reported and left out.
        registry.live = {"ws_a", "ws_b", "ws_c"}
        registry.failing = {"ws_c"}
        targets = refresh_targets(registry, record)
        self.assertEqual(sorted(target.id for target in targets), ["ws_a", "ws_b"])
        self.assertEqual(lines, [("worker.error", {"code": "workspace_open_failed"})])


class ReplanTests(unittest.TestCase):
    """Re-plan after consent (#230): one consent event, one preview job, and the source report as it was."""
    LIMIT = 100

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.ws = Workspace(Path(self.temp.name) / "test.db")

    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()

    def source(self):
        """A ready report with one distance-blocked candidate whose explanation carries a proposal.

        A fresh run never holds a candidate beyond the distance limit (#230, P2),
        so the candidate is added to the stored report as a fixture.
        """
        job = self.ws.enqueue({"title": "Explore new airports", "origins": ["PVG"], "maxKm": self.LIMIT,
                               "notes": "Window seat preferred"})
        self.ws.tick()
        job = self.ws.get(job["id"])
        self.assertEqual(job["status"], "ready")
        mission = job["request"]["mission"]
        airport = min((item for item in AIRPORTS.values() if item[0] != "PVG" and len(item) > 5
                       and item[5] == "large_airport" and km(AIRPORTS["PVG"], item) > self.LIMIT),
                      key=lambda item: km(AIRPORTS["PVG"], item))
        candidate = {"code": airport[0], "origin": "PVG", "km": km(AIRPORTS["PVG"], airport)}
        checks = constraint_checks(mission, candidate)
        brief = {"title": job["title"], "origins": ["PVG"], "maxKm": self.LIMIT, "targetVariant": None,
                 "targetAirline": None, "cabin": None, "notes": "Window seat preferred"}
        explanation = explain_blocker(mission, checks, candidate, brief)
        self.assertIsNotNone(explanation["proposedBrief"], "the fixture must carry a proposal")
        record = {"code": airport[0], "name": airport[1], "country": airport[4], "origin": "PVG",
                  "km": candidate["km"], "constraints": checks, "verdict": candidate_verdict(mission, checks),
                  "claims": [], "selectable": False, "evidenceBadge": {"status": "not_covered", "label": "未覆盖"},
                  "explanation": explanation}
        result = job["result"]
        result["candidates"].append(record)
        agent = result["agentResult"]
        agent["candidates"].append(json.loads(json.dumps(record)))
        agent["constraintChecks"].extend(dict(check, candidateCode=airport[0]) for check in checks)
        validate_agent_result(agent)
        self.ws.db.execute("UPDATE research SET result=? WHERE id=?", (json.dumps(result), job["id"]))
        return self.ws.get(job["id"])

    def consent(self, job, brief=None):
        """The replan request for the one explained candidate of a report."""
        record = next(item for item in job["result"]["agentResult"]["candidates"] if item.get("explanation"))
        explanation = record["explanation"]
        return {"action": "replan", "candidate": record["code"],
                "constraint": explanation["blocker"]["constraintId"],
                "brief": json.loads(json.dumps(brief if brief is not None else explanation["proposedBrief"])),
                "missionRevision": job["result"]["mission"]["revision"], "runId": job["result"]["run"]["runId"]}

    def consents(self, source_id):
        return [event for event in self.ws.events(source_id, 200) if event["kind"] == "replan.consent"]

    def row(self, rid):
        return dict(self.ws.db.execute("SELECT * FROM research WHERE id=?", (rid,)).fetchone())

    def hidden(self):
        """The jobs the list leaves out: the re-plan previews."""
        listed = {job["id"] for job in self.ws.list_research()}
        return [row[0] for row in self.ws.db.execute("SELECT id FROM research") if row[0] not in listed]

    def test_one_consent_starts_one_preview_job_and_the_source_report_is_not_written(self):
        source = self.source()
        before = self.row(source["id"])
        request = self.consent(source)
        preview = self.ws.action(source["id"], request)
        self.assertEqual([job["id"] for job in self.ws.list_research()], [source["id"]])
        self.assertEqual(self.hidden(), [preview["id"]])
        self.assertEqual(preview["status"], "queued")
        self.assertIs(preview["request"]["preview"], True)
        derived = preview["request"]["derivedFrom"]
        self.assertEqual((derived["researchId"], derived["runId"], derived["missionRevision"]),
                         (source["id"], source["result"]["run"]["runId"], source["result"]["mission"]["revision"]))
        self.assertEqual((derived["candidateCode"], derived["constraintId"]), (request["candidate"], "distance"))
        self.assertEqual(derived["blocked"]["status"], "violated")
        self.assertEqual((preview["schedule"]["enabled"], preview["schedule"]["intervalSeconds"]), (False, None))
        self.assertEqual(preview["maxAttempts"], source["maxAttempts"])
        [consent] = self.consents(source["id"])
        self.assertEqual(consent["seq"], derived["consentEventId"])
        self.assertEqual((consent["payload"]["previewId"], consent["payload"]["runId"]),
                         (preview["id"], source["result"]["run"]["runId"]))
        self.assertEqual(json.loads(consent["payload"]["canonicalBrief"]), request["brief"])
        self.assertEqual([change["constraintId"] for change in consent["payload"]["mutations"]], ["distance"])
        self.assertEqual(self.row(source["id"]), before)
        # A public request cannot take the preview's place through its confirmation id.
        with self.assertRaises(DomainError) as error:
            self.ws.enqueue({"title": "Explore new airports", "origins": ["PVG"], "maxKm": self.LIMIT,
                             "submissionId": preview["id"]})
        self.assertEqual(error.exception.status, 409)

        self.ws.tick()
        preview = self.ws.get(preview["id"])
        self.assertEqual(preview["status"], "ready")
        report = preview["result"]["agentResult"]
        code = derived["blocked"]["candidateCode"]
        checks = [dict(check, candidateCode=code) for item in report["candidates"] if item["code"] == code
                  for check in item["constraints"]]
        candidates = report["candidates"]
        expected = dict(compare_replan(derived["blocked"], checks, code), total=len(candidates),
                        eligible=sum(1 for item in candidates if item["verdict"]["verdict"] == "eligible"))
        self.assertEqual(report["replanComparison"], expected)
        self.assertEqual((report["replanComparison"]["outcome"], report["replanComparison"]["after"]["status"]),
                         ("qualifies", "satisfied"))
        # The report of a re-plan carries no suggestion of its own.
        self.assertFalse(any("explanation" in item for item in candidates))
        self.assertEqual(self.row(source["id"]), before)

    def test_refusals_name_their_reason_and_leave_nothing_behind(self):
        source = self.source()
        request = self.consent(source)
        for change, status, fragment in (
                ({"runId": "another-run"}, 409, "stale_report"),
                ({"missionRevision": 99}, 409, "stale_report"),
                ({"candidate": "XXX"}, 422, "no re-plan"),
                ({"constraint": "origin"}, 422, "no re-plan"),
                ({"brief": dict(request["brief"], budget=1000)}, 422, "holds exactly"),
                ({"brief": {key: value for key, value in request["brief"].items() if key != "notes"}}, 422, "holds exactly"),
                ({"brief": "Explore"}, 422, "holds exactly"),
                ({"brief": dict(request["brief"], maxKm=99)}, 422, "Invalid re-plan brief"),
                ({"brief": dict(request["brief"], maxKm="6120")}, 422, "Invalid re-plan brief"),
                ({"brief": dict(request["brief"], origins=["ZZZ"])}, 422, "Invalid re-plan brief"),
                ({"brief": dict(request["brief"], notes="n" * 1001)}, 422, "Invalid re-plan brief")):
            with self.subTest(change=change):
                with self.assertRaises(DomainError) as error:
                    self.ws.action(source["id"], dict(request, **change))
                self.assertEqual((error.exception.status, error.exception.details), (status, {}))
                self.assertIn(fragment, str(error.exception))
        # Without a proposal the report offers no re-plan, whichever the client's button says.
        stored = json.loads(self.ws.db.execute("SELECT result FROM research WHERE id=?", (source["id"],)).fetchone()[0])
        explanation = stored["agentResult"]["candidates"][-1]["explanation"]
        explanation["blocker"]["adjustment"] = None
        explanation["proposedBrief"] = None
        explanation["changed"] = None
        self.ws.db.execute("UPDATE research SET result=? WHERE id=?", (json.dumps(stored), source["id"]))
        with self.assertRaises(DomainError) as error:
            self.ws.action(source["id"], request)
        self.assertEqual((error.exception.status, str(error.exception)), (422, "The report offers no re-plan for this blocker"))
        # A report that is not ready or selected offers none either.
        self.ws.db.execute("UPDATE research SET status='queued' WHERE id=?", (source["id"],))
        with self.assertRaises(DomainError) as error:
            self.ws.action(source["id"], request)
        self.assertEqual(error.exception.status, 409)
        self.assertEqual((self.consents(source["id"]), self.hidden()), ([], []))

    def test_a_repeated_click_returns_the_live_preview_and_other_text_is_refused(self):
        source = self.source()
        first = self.ws.action(source["id"], self.consent(source))
        again = self.ws.action(source["id"], self.consent(source))
        self.assertEqual(again["id"], first["id"])
        self.assertEqual((len(self.consents(source["id"])), self.hidden(), self.ws.get(first["id"])["runCount"]),
                         (1, [first["id"]], 0))
        with self.assertRaises(DomainError) as error:
            self.ws.action(source["id"], self.consent(source, dict(self.consent(source)["brief"], notes="Aisle seat")))
        self.assertEqual((error.exception.status, error.exception.details), (409, {"previewId": first["id"]}))
        self.assertEqual(len(self.consents(source["id"])), 1)

    def test_a_ready_preview_is_returned_for_the_same_text_and_blocks_other_text(self):
        source = self.source()
        request = self.consent(source)
        preview = self.ws.action(source["id"], request)
        self.ws.tick()
        self.assertEqual(self.ws.action(source["id"], request)["id"], preview["id"])
        other = self.consent(source, dict(request["brief"], notes="Aisle seat"))
        with self.assertRaises(DomainError) as error:
            self.ws.action(source["id"], other)
        self.assertEqual((error.exception.status, error.exception.details), (409, {"previewId": preview["id"]}))
        # Discarded: the same text is not planned twice. Retry continues the stopped preview.
        self.ws.action(preview["id"], {"action": "cancel"})
        with self.assertRaises(DomainError) as error:
            self.ws.action(source["id"], request)
        self.assertEqual((error.exception.status, error.exception.details), (409, {"previewId": preview["id"]}))
        # After a cancel a re-plan with other text starts. The cancelled preview keeps
        # claiming its own text until it is retried, before and after a submit.
        second = self.ws.action(source["id"], other)
        self.ws.tick()
        self.ws.action(second["id"], {"action": "submit"})
        third = self.ws.action(source["id"], other)
        self.ws.tick()
        self.assertNotEqual(third["id"], second["id"])
        # While another preview of this report is unfinished, the refusal names that
        # preview: retrying the cancelled one must not start a second unfinished one.
        with self.assertRaises(DomainError) as error:
            self.ws.action(source["id"], request)
        self.assertEqual(error.exception.details, {"previewId": third["id"]})
        self.ws.action(third["id"], {"action": "submit"})
        # With no preview unfinished, the cancelled one claims its own text again.
        with self.assertRaises(DomainError) as error:
            self.ws.action(source["id"], request)
        self.assertEqual(error.exception.details, {"previewId": preview["id"]})
        self.assertEqual(self.hidden(), [preview["id"]])
        self.assertEqual(len(self.consents(source["id"])), 3)

    def test_each_run_of_a_preview_has_exactly_one_consent_event(self):
        source = self.source()
        preview = self.ws.action(source["id"], self.consent(source))
        self.ws.tick()
        self.assertEqual([event["runId"] for event in self.consents(source["id"])], [source["result"]["run"]["runId"]])
        # Retry only queues the preview again; the new run's consent is written when that run starts.
        self.ws.action(preview["id"], {"action": "cancel"})
        self.ws.action(preview["id"], {"action": "retry"})
        self.assertEqual(len(self.consents(source["id"])), 1)
        self.ws.tick()
        events = self.consents(source["id"])
        newest = self.ws.get(preview["id"])["runs"][0]["id"]
        self.assertEqual([event["runId"] for event in events], [source["result"]["run"]["runId"], newest])
        self.assertEqual((events[1]["payload"]["runId"], events[1]["payload"]["briefSha256"], events[1]["payload"]["canonicalBrief"]),
                         (newest, events[0]["payload"]["briefSha256"], events[0]["payload"]["canonicalBrief"]))
        # An automatic retry belongs to the same consent.
        self.ws.db.execute("UPDATE research SET status='queued',attempts=1 WHERE id=?", (preview["id"],))
        self.ws.tick()
        self.assertEqual(self.ws.get(preview["id"])["runCount"], 3)
        self.assertEqual(len(self.consents(source["id"])), 2)
        # A scheduled run after submit is not a re-plan consent either, and a tick with nothing to run writes none.
        self.ws.action(preview["id"], {"action": "submit"})
        self.ws.action(preview["id"], {"action": "schedule", "enabled": True, "intervalSeconds": 60})
        later = time.time() + 120
        self.ws.tick(now_epoch=later)
        self.ws.tick(now_epoch=later)
        self.assertEqual(self.ws.get(preview["id"])["runCount"], 4)
        self.assertEqual(len(self.consents(source["id"])), 2)

    def test_a_request_body_cannot_set_what_only_the_server_writes(self):
        brief = {"title": "Route review", "origins": ["PVG"]}
        for key in ("preview", "derivedFrom", "blocked", "briefSha256"):
            with self.subTest(key):
                with self.assertRaises(DomainError) as error:
                    self.ws.enqueue({**brief, key: True if key == "preview" else {"researchId": "other"}})
                self.assertEqual(error.exception.status, 422)
        self.assertEqual(self.ws.list_research(), [])

    def test_a_preview_takes_only_cancel_retry_and_submit_until_it_is_submitted(self):
        source = self.source()
        before = self.row(source["id"])
        preview = self.ws.action(source["id"], self.consent(source))
        for body in ({"action": "select", "airport": "PVG"}, {"action": "review", "review": "Great"},
                     {"action": "evidence", "url": "https://example.com/a", "claim": "A claim"},
                     {"action": "schedule", "enabled": True}, {"action": "submit"}):
            with self.subTest(body):
                with self.assertRaises(DomainError) as error:
                    self.ws.action(preview["id"], body)
                self.assertEqual(error.exception.status, 409)
        self.ws.tick()
        self.ws.action(preview["id"], {"action": "submit"})
        job = self.ws.get(preview["id"])
        self.assertIs(job["request"]["preview"], False)
        self.assertEqual([event["kind"] for event in job["events"] if event["kind"].startswith("replan.")],
                         ["replan.submitted"])
        self.assertIn(preview["id"], [item["id"] for item in self.ws.list_research()])
        code = job["result"]["candidates"][0]["code"]
        self.assertEqual(self.ws.action(preview["id"], {"action": "select", "airport": code})["status"], "selected")
        self.assertEqual((job["schedule"]["enabled"], job["schedule"]["intervalSeconds"]), (False, None))
        self.assertEqual(self.row(source["id"]), before)
        # A preview is not a report to plan from: it is submitted or cancelled first.
        other = self.ws.action(source["id"], self.consent(source, dict(self.consent(source)["brief"], notes="Aisle seat")))
        with self.assertRaises(DomainError) as error:
            self.ws.action(other["id"], self.consent(source))
        self.assertEqual(error.exception.status, 409)

    def test_the_source_report_stays_as_it_was_however_the_preview_ends(self):
        source = self.source()
        before = self.row(source["id"])
        events_before = self.ws.events(source["id"])
        preview = self.ws.action(source["id"], self.consent(source))
        self.ws.action(preview["id"], {"action": "cancel"})
        self.assertEqual(self.row(source["id"]), before)
        self.ws.action(preview["id"], {"action": "retry"})
        with unittest.mock.patch("service.build_coverage", side_effect=RuntimeError("injected tool failure")):
            for step in range(3):
                self.ws.tick(now_epoch=time.time() + 86400 * step)
        self.assertEqual(self.ws.get(preview["id"])["status"], "failed")
        self.assertEqual(self.row(source["id"]), before)
        self.ws.action(preview["id"], {"action": "retry"})
        stopped = {"status": "budget_exhausted", "steps": [],
                   "reasons": ["the plan needs more tool calls than the mission budget allows"]}
        with unittest.mock.patch("service.plan_mission", return_value=stopped):
            self.ws.tick()
        self.assertEqual(self.ws.get(preview["id"])["status"], "budget_exhausted")
        self.assertEqual(self.row(source["id"]), before)
        self.ws.action(preview["id"], {"action": "retry"})
        self.ws.tick()
        self.ws.action(preview["id"], {"action": "submit"})
        self.assertEqual(self.row(source["id"]), before)
        self.assertEqual([event for event in self.ws.events(source["id"], 200) if event["kind"] != "replan.consent"],
                         events_before)

    def test_approvals_of_the_source_report_do_not_reach_the_preview(self):
        source = self.source()
        self.ws.db.execute("INSERT INTO research_approvals(id,research_id,run_id,action,scope,approved,note,created) "
                           "VALUES('approval-1',?,?,'airport.filter','scope',1,'','2027-01-02T00:00:00+00:00')",
                           (source["id"], source["result"]["run"]["runId"]))
        preview = self.ws.action(source["id"], self.consent(source))
        self.ws.tick()
        self.assertEqual(self.ws.get(preview["id"])["approvals"], [])
        self.assertEqual(len(self.ws.get(source["id"])["approvals"]), 1)

    def test_the_comparison_and_the_repeated_click_survive_the_event_limit_of_the_source(self):
        source = self.source()
        request = self.consent(source)
        preview = self.ws.action(source["id"], request)
        for index in range(200):
            self.ws._append_event(source["id"], "tool", {"index": index})
        self.assertEqual(self.consents(source["id"]), [])
        self.assertEqual(self.ws.action(source["id"], request)["id"], preview["id"])
        self.ws.tick()
        self.assertEqual(self.ws.get(preview["id"])["result"]["agentResult"]["replanComparison"]["constraintId"], "distance")

    def test_a_job_created_by_a_replan_carries_no_suggestion_in_any_later_run(self):
        source = self.source()
        preview = self.ws.action(source["id"], self.consent(source))
        self.ws.tick()
        self.ws.action(preview["id"], {"action": "submit"})
        # A resumed run may name airports beyond the limit. Its blocked candidates get no suggestion.
        beyond = {"code": "LHR", "origin": "PVG", "km": km(AIRPORTS["PVG"], AIRPORTS["LHR"])}
        self.ws.db.execute("UPDATE research SET status='queued',checkpoint=? WHERE id=?",
                           (json.dumps({"stage": "evidence", "candidates": [beyond]}), preview["id"]))
        self.ws.tick()
        job = self.ws.get(preview["id"])
        self.assertEqual(job["status"], "ready")
        candidates = job["result"]["agentResult"]["candidates"]
        self.assertEqual([item["verdict"]["verdict"] for item in candidates], ["ineligible"])
        self.assertFalse(any("explanation" in item for item in candidates))
        self.assertEqual(job["result"]["agentResult"]["replanComparison"]["outcome"], "not_in_new_plan")


if __name__=="__main__":unittest.main()

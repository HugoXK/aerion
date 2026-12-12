import json
import sqlite3
import tempfile
import unittest
from pathlib import Path
from service import Workspace, DomainError, EMPTY, build_coverage, build_entities_summary, build_observations, build_observations_months
from schema_runtime import SchemaError, SCHEMA_VERSION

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
    def test_persistence_and_conflict(self):
        self.ws.save(EMPTY,0)
        with self.assertRaises(DomainError) as error:self.ws.save(EMPTY,0)
        self.assertEqual(error.exception.status,409)
        self.ws.close();self.ws=Workspace(self.path)
        self.assertEqual(self.ws.state()["revision"],1)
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
    def test_selection_review_requires_actual_flight(self):
        job=self.create();self.ws.tick();job=self.ws.get(job["id"])
        code=job["result"]["candidates"][0]["code"]
        self.ws.action(job["id"],{"action":"select","airport":code})
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"review","review":"Great"})
        self.ws.save({"version":1,"missions":[],"flights":[{"id":"f1","date":"2026-01-01","from":"PVG","to":code}]},0)
        self.assertEqual(self.ws.action(job["id"],{"action":"review","review":"Great"})["status"],"reviewed")
    def test_evidence_and_export(self):
        job=self.create()
        with self.assertRaises(DomainError):self.ws.action(job["id"],{"action":"evidence","url":"javascript:x","claim":"bad"})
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

    def test_future_database_version_is_typed_error(self):
        path=Path(self.temp.name)/"future.db"
        self.legacy(path,SCHEMA_VERSION+1,EMPTY)
        with self.assertRaises(SchemaError) as error:
            Workspace(path)
        self.assertEqual(error.exception.code,"unsupported_future_version")

if __name__=="__main__":unittest.main()

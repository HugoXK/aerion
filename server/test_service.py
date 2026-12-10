import tempfile
import unittest
from pathlib import Path
from service import Workspace, DomainError, EMPTY

class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.path=Path(self.temp.name)/"test.db"
        self.ws=Workspace(self.path)
    def tearDown(self):
        self.ws.close()
        self.temp.cleanup()
    def create(self):
        return self.ws.enqueue({"title":"Explore new airports","origins":["PVG"],"maxKm":2000,"aircraft":"A350"})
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

if __name__=="__main__":unittest.main()

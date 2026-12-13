import json
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from local_model import LocalModel, LocalModelError, normalize_draft
from service import DomainError, Workspace


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        self.server.headers.append(dict(self.headers))
        try:
            self.server.requests.append(json.loads(raw.decode("utf-8")))
        except ValueError:
            self.server.requests.append(raw)
        config = self.server.config
        if config.get("delay"):
            time.sleep(config["delay"])
        if config.get("redirect"):
            self.send_response(302)
            self.send_header("Location", config["redirect"])
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = config.get("body")
        if body is None:
            body = json.dumps({"choices": [{"message": {"content": json.dumps(config.get("draft", {}))}}]})
        payload = body.encode("utf-8") if isinstance(body, str) else body
        self.send_response(config.get("status", 200))
        self.send_header("Content-Type", config.get("content_type", "application/json"))
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        try:
            self.wfile.write(payload)
        except BrokenPipeError:
            pass

    def log_message(self, *args):
        pass


class FakeEndpoint:
    def __init__(self, **config):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.config = config
        self.server.requests = []
        self.server.headers = []
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    @property
    def url(self):
        return "http://127.0.0.1:%d/v1/chat/completions" % self.server.server_address[1]

    @property
    def requests(self):
        return self.server.requests


class EndpointValidationTests(unittest.TestCase):
    def test_only_loopback_http_chat_endpoints_are_accepted(self):
        for raw in ("http://10.0.0.1:11434/v1/chat/completions",
                    "http://example.com/v1/chat/completions",
                    "https://127.0.0.1:11434/v1/chat/completions",
                    "http://user:pass@127.0.0.1:11434/v1/chat/completions",
                    "http://127.0.0.1:99999/v1/chat/completions",
                    "http://[::1/v1/chat/completions",
                    "http://127.0.0.1:11434/v1beta/chat/completions",
                    "http://127.0.0.1:11434/evil/chat/completions",
                    "http://127.0.0.1:11434/other"):
            model = LocalModel(raw)
            self.assertFalse(model.enabled, raw)
            self.assertTrue(model.configured)
            self.assertTrue(model.status()["reason"])

    def test_localhost_is_rewritten_to_numeric_loopback(self):
        model = LocalModel("http://localhost:11434/v1")
        self.assertTrue(model.enabled)
        self.assertEqual(model.endpoint, "http://127.0.0.1:11434/v1/chat/completions")
        self.assertEqual(model.status()["endpoint"], "127.0.0.1:11434")

    def test_disabled_by_default(self):
        model = LocalModel.from_env({})
        self.assertFalse(model.enabled)
        self.assertFalse(model.configured)
        self.assertIsNone(model.status()["model"])
        with self.assertRaises(LocalModelError) as error:
            model.draft({"title": "No model"})
        self.assertEqual(error.exception.code, "disabled")


class DraftContractTests(unittest.TestCase):
    def test_draft_rejects_unknown_keys_and_bad_codes(self):
        with self.assertRaises(LocalModelError):
            normalize_draft({"origins": ["JFK"], "evidence": [{"value": 1}]})
        with self.assertRaises(LocalModelError):
            normalize_draft({"targetVariant": "BOEING"})
        with self.assertRaises(LocalModelError):
            normalize_draft({"origins": ["JFK"], "unknowns": ["x"] * 11})

    def test_valid_draft_fills_only_missing_fields(self):
        draft = {"category": "aircraft", "origins": ["LAX"], "maxKm": 1000,
                 "targetVariant": "b78x", "targetAirline": "ba", "cabin": "j",
                 "text": "Find a BA 787-10", "unknowns": ["schedule", "price"],
                 "confidence": 0.8}
        with FakeEndpoint(draft=draft) as endpoint:
            model = LocalModel(endpoint.url, model="smoke-local")
            with tempfile.TemporaryDirectory() as directory:
                workspace = Workspace(str(Path(directory) / "draft.db"))
                try:
                    result = workspace.draft({
                        "title": "Next wide-body", "origins": ["JFK"], "maxKm": 20000,
                        "notes": "Cathay Pacific 787-10 business class, schedule unknown",
                    }, model)
                    self.assertEqual(result["source"], "model")
                    self.assertEqual(result["model"], "smoke-local")
                    self.assertEqual(result["draft"]["origins"], ["JFK"])
                    self.assertEqual(result["draft"]["maxKm"], 20000)
                    self.assertEqual(result["draft"]["targetVariant"], "B78X")
                    self.assertEqual(result["draft"]["targetAirline"], "BA")
                    self.assertEqual(result["draft"]["cabin"], "J")
                    self.assertIn("schedule", result["unknowns"])
                    self.assertNotIn("claims", result)
                    self.assertNotIn("evidence", result)
                    self.assertEqual(workspace.db.execute("SELECT COUNT(*) FROM research").fetchone()[0], 0)
                finally:
                    workspace.close()

    def test_model_request_never_contains_the_private_ledger(self):
        draft = {"targetVariant": "B78X", "unknowns": []}
        with FakeEndpoint(draft=draft) as endpoint:
            model = LocalModel(endpoint.url)
            with tempfile.TemporaryDirectory() as directory:
                workspace = Workspace(str(Path(directory) / "draft.db"))
                try:
                    workspace.save({"version": 1, "missions": [], "flights": [
                        {"id": "private", "date": "2025-01-01", "from": "PVG", "to": "HND",
                         "status": "flown", "flight": "MU575", "note": "private"}]}, 0)
                    workspace.draft({"title": "Target", "origins": ["JFK"],
                                     "maxKm": 20000, "notes": "window seat preferred"}, model)
                    self.assertEqual(len(endpoint.requests), 1)
                    body = endpoint.requests[0]
                    self.assertNotIn("ledger", body["messages"][1]["content"])
                    self.assertNotIn("MU575", body["messages"][1]["content"])
                    self.assertNotIn("private", body["messages"][1]["content"])
                finally:
                    workspace.close()

    def test_malformed_or_out_of_scope_model_output_falls_back(self):
        cases = [
            {"draft": {"targetVariant": "BOEING"}},
            {"draft": {"destination": ["ZZZ"]}},
            {"draft": {"targetVariant": "B78X", "evidence": []}},
            {"body": "not json"},
            {"body": json.dumps({"choices": [{"message": {"content": "not json"}}]})},
            {"body": json.dumps({"choices": []})},
            {"status": 500},
            {"redirect": "http://example.com/"},
            {"draft": {"targetVariant": "B78X"}, "delay": 0.4},
        ]
        for config in cases:
            with FakeEndpoint(**config) as endpoint:
                timeout = 0.15 if config.get("delay") else 2
                model = LocalModel(endpoint.url, timeout=timeout)
                with tempfile.TemporaryDirectory() as directory:
                    workspace = Workspace(str(Path(directory) / "draft.db"))
                    try:
                        result = workspace.draft({"title": "Target", "origins": ["JFK"],
                                                  "maxKm": 20000}, model)
                        self.assertEqual(result["source"], "deterministic", config)
                        self.assertEqual(result["draft"]["targetVariant"], "", config)
                        self.assertTrue(result["reason"], config)
                    finally:
                        workspace.close()

    def test_explicit_scope_is_never_rewritten_by_the_model(self):
        draft = {"origins": ["LAX"], "maxKm": 1000, "targetVariant": "A359",
                 "targetAirline": "QF", "cabin": "F", "text": "Rewrite"}
        with FakeEndpoint(draft=draft) as endpoint:
            model = LocalModel(endpoint.url)
            with tempfile.TemporaryDirectory() as directory:
                workspace = Workspace(str(Path(directory) / "draft.db"))
                try:
                    result = workspace.draft({"title": "Fixed scope", "origins": ["JFK"],
                                              "maxKm": 20000, "targetVariant": "B78X",
                                              "targetAirline": "BA", "cabin": "J"}, model)
                    self.assertEqual(result["source"], "model")
                    self.assertEqual(result["draft"]["origins"], ["JFK"])
                    self.assertEqual(result["draft"]["maxKm"], 20000)
                    self.assertEqual(result["draft"]["targetVariant"], "B78X")
                    self.assertEqual(result["draft"]["targetAirline"], "BA")
                    self.assertEqual(result["draft"]["cabin"], "J")
                    self.assertEqual(set(result["ignored"]),
                                     {"origins", "maxKm", "targetVariant", "targetAirline", "cabin"})
                finally:
                    workspace.close()

    def test_oversized_response_is_refused(self):
        huge = json.dumps({"choices": [{"message": {"content": "{" + "x" * 70000 + "}"}}]})
        with FakeEndpoint(body=huge) as endpoint:
            model = LocalModel(endpoint.url, max_response_bytes=1024)
            with self.assertRaises(LocalModelError) as error:
                model.draft({"title": "Target", "origins": ["JFK"]})
            self.assertEqual(error.exception.code, "too_large")


    def test_model_key_is_sent_as_bearer_and_a_rejection_is_typed(self):
        draft = {"category": "route", "origins": ["JFK"], "maxKm": 1000,
                 "text": "Keyed draft", "unknowns": [], "confidence": 0.5}
        with FakeEndpoint(draft=draft) as endpoint:
            model = LocalModel(endpoint.url)
            model.draft({"title": "Keyed", "origins": ["JFK"]}, key="local-key-0123456789")
            self.assertEqual(endpoint.server.headers[-1].get("Authorization"),
                             "Bearer local-key-0123456789")
        with FakeEndpoint(status=401) as endpoint:
            model = LocalModel(endpoint.url)
            with self.assertRaises(LocalModelError) as error:
                model.draft({"title": "Keyed", "origins": ["JFK"]}, key="wrong-key-0123456789")
            self.assertEqual(error.exception.code, "unauthorized")


if __name__ == "__main__":
    unittest.main()

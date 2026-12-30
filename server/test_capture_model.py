import base64
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from capture_model import document, extract
from local_model import LocalModel, LocalModelError
from test_local_model import FakeEndpoint
from test_tool_routes import Node


class CaptureTests(unittest.TestCase):
    def test_bound_route_and_ephemeral_content(self):
        with FakeEndpoint(draft={"legs": [{"from": "pvg", "to": "hkg", "flightNumber": "CX 367",
                                          "status": "flown", "name": "private"}]}) as endpoint:
            with patch.dict(os.environ, AERION_LOCAL_MODEL_URL=endpoint.url):
                node = Node(self)
            path = "/api/capture/extract"
            body = {"text": "PVG to HKG CX 367"}
            self.assertEqual(node.call("POST", path, body).status, 401)
            self.assertFalse(endpoint.requests)
            token = node.local_token()
            before = node.call("GET", "/api/state", token=token).json()
            result = node.call("POST", path, body, token)
            self.assertEqual(result.status, 200)
            self.assertEqual(result.json(), {"legs": [{"from": "PVG", "to": "HKG", "flightNumber": "CX367"}]})
            self.assertEqual(endpoint.requests[0]["messages"][1]["content"], body["text"])
            self.assertEqual(node.call("GET", "/api/state", token=token).json(), before)
            self.assertNotIn(body["text"], json.dumps(node.records))

    @patch.dict(os.environ, AERION_CAPTURE_PDF_RENDER="0")
    def test_multimodal_payload_and_no_redirect(self):
        with FakeEndpoint(draft={"legs": []}) as endpoint:
            for mime, data, kind in [("image/png", b"\x89PNG\r\n\x1a\n", "image_url"),
                                     ("application/pdf", b"%PDF-1.4", "file")]:
                body = {"data": "data:" + mime + ";base64," + base64.b64encode(data).decode()}
                self.assertEqual(extract(LocalModel(endpoint.url), body), {"legs": []})
                part = endpoint.requests[-1]["messages"][1]["content"][0]
                self.assertEqual(part["type"], kind)
                self.assertIn(body["data"], json.dumps(part))
            endpoint.server.config["redirect"] = endpoint.url
            with self.assertRaises(LocalModelError):
                extract(LocalModel(endpoint.url), {"text": "PVG"})

    @patch.dict(os.environ, AERION_CAPTURE_PDF_RENDER="1")
    def test_renderer_caps_pages_and_removes_private_files(self):
        created = []

        def render(command, **options):
            self.assertIn("--as=536870912", command)
            self.assertEqual(options["input"], b"%PDF-1.4")
            self.assertNotIn("AERION_LOCAL_MODEL_URL", options["env"])
            tmp = Path(options["cwd"])
            created.append(tmp)
            for i in range(page_count):
                (tmp / f"page-{i}.jpg").write_bytes(bytes([i]))

        with patch("capture_model.subprocess.run", side_effect=render):
            body = {"data": "data:application/pdf;base64,JVBERi0xLjQ="}
            page_count = 2
            self.assertEqual(len(document(body)), 2)
            page_count = 4
            with self.assertRaises(LocalModelError) as error:
                document(body)
            self.assertEqual(error.exception.code, "pdf_pages")
        self.assertTrue(all(not path.exists() for path in created))

    def test_unsupported_guesses_stay_blank(self):
        leg = {"from": "PVG", "to": "ZZZ", "date": "2025-05-01", "seat": "14C", "flightNumber": "CX367"}
        with FakeEndpoint(draft={"legs": [leg, leg]}) as endpoint:
            result = extract(LocalModel(endpoint.url), {"text": "PVG CX-367 114C"}, airports={"PVG"})
            self.assertEqual(result, {"legs": [{"from": "PVG", "flightNumber": "CX367"}]})

    def test_fields_must_be_present_on_their_own_leg(self):
        rows = [
            {"flightNumber": "MU5101", "date": "2025-05-01", "seat": "14C",
             "from": "PVG", "to": "HKG", "departureTime": "12:00", "arrivalTime": "12:00"},
            {"flightNumber": "CX367", "date": "2025-05-01", "seat": "14C", "departureTime": "08:45"},
        ]
        with FakeEndpoint(draft={"legs": rows}) as endpoint:
            body = {"text": "2025-03-01 MU5101 PVG → PEK\n2025年5月1日 CX367 PVG → HKG 8:45 座位 14C"}
            legs = extract(LocalModel(endpoint.url), body)["legs"]
            self.assertEqual(legs[0], {"from": "PVG", "flightNumber": "MU5101"})
            self.assertEqual(legs[1], rows[1])
            self.assertEqual(endpoint.requests[0]["response_format"]["type"], "json_schema")

    def test_multiple_routes_on_one_line(self):
        rows = [{"flightNumber": "MU5101", "from": "PVG", "to": "PEK", "seat": "14C"},
                {"flightNumber": "CX367", "from": "PVG", "to": "HKG", "seat": "14C"}]
        with FakeEndpoint(draft={"legs": rows}) as endpoint:
            for separator in ["；", " / "]:
                body = {"text": "MU5101 PVG → PEK" + separator + "CX367 PVG → HKG 14C"}
                legs = extract(LocalModel(endpoint.url), body)["legs"]
                self.assertNotIn("seat", legs[0])
                self.assertEqual(legs[1]["to"], "HKG")
                self.assertEqual(legs[1].get("seat"), "14C" if separator == "；" else None)

    def test_reject_untrusted_content(self):
        for body in [{"text": " "}, {"text": "x"*20001}, {"data": "https://example.invalid"},
                     {"data": "data:image/png;base64,AAAA"}, {"text": "x", "data": "x"}]:
            with self.assertRaises(LocalModelError):
                document(body)
        with FakeEndpoint() as endpoint:
            for legs in [None, [{}], [{"from": "PVG", "to": "PVG"}], [{"flightNumber": "1234"}],
                         [{"date": "2025-02-29", "to": "HKG"}], [{"from": "PVG"}]*17]:
                endpoint.server.config["draft"] = {"legs": legs}
                with self.assertRaises(LocalModelError):
                    extract(LocalModel(endpoint.url), {"text": "PVG"})

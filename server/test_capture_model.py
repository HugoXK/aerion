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

    def recognize(self, text, *rows):
        from unittest.mock import Mock
        model = Mock(enabled=True)
        model.complete.return_value = {"legs": list(rows)}
        return extract(model, {"text": text}, review=True)

    def test_cabin_must_be_named_in_the_same_flight(self):
        for label, code in [('商务舱', 'J'), ('公務艙', 'J'), ('First class', 'F'), ('Cabin: Business', 'J'),
                            ('Premium Economy', 'W'), ('超級經濟艙', 'W'), ('经济舱', 'Y')]:
            leg = dict(flightNumber="CX367", cabin=code)
            self.assertEqual(self.recognize("CX367 PVG HKG " + label, leg), {"legs": [leg]})
        for label, code in [('Premium economy', 'Y'), ('Premium\nEconomy', 'Y'), ('超级经济舱', 'Y'), ('Fare J', 'J'),
                            ('Business trip', 'J'), ('Economy / Business Class', 'J'),
                            ('升舱至头等舱', 'F'), ('Business class lounge', 'J'),
                            ('\nMU5101 PVG PEK 商务舱', 'J'), ('商务舱 MU5101', 'J')]:
            answer = self.recognize("CX367 PVG HKG " + label, dict(flightNumber="CX367", cabin=code))
            self.assertEqual(answer["legs"], [{"flightNumber":"CX367"}])
            self.assertEqual(answer["review"], [["cabin"]])

    def test_multimodal_cabin_is_a_reviewable_code_only(self):
        with FakeEndpoint(draft={"legs":[{"flightNumber":"CX367","cabin":"j","status":"flown"},
                                        {"flightNumber":"CX368","cabin":"Z"}]}) as endpoint:
            body = {"data":"data:application/pdf;base64," + base64.b64encode(b"%PDF-1.4").decode()}
            with patch.dict(os.environ, AERION_CAPTURE_PDF_RENDER="0"):
                result = extract(LocalModel(endpoint.url), body, review=True)
            self.assertEqual(result["legs"], [{"flightNumber":"CX367","cabin":"J"},{"flightNumber":"CX368"}])
            self.assertEqual(result["review"], [[], ["cabin"]])

    def test_missing_prediction_cannot_lend_fields(self):
        result = self.recognize("MU5101 PVG PEK\nCX367 PVG HKG 14C 09:00",
                                dict(flightNumber="MU5101", to="HKG", seat="14C", departureTime="09:00"))
        self.assertEqual(result["legs"], [{"flightNumber": "MU5101"}])
        self.assertEqual(set(result["review"][0]), {"seat", "to", "departureTime"})

    def test_chinese_multiline_and_wrong_roles(self):
        result = self.recognize("ＣＸ－３６７\n上海浦东国际机场 → 香港国际机场\n起飞 08:00 到达 10:30 座位 14C\nMU5101 PVG PEK",
                                dict(flightNumber="CX367", **{"from": "PVG"}, to="HKG", seat="14C",
                                     departureTime="10:30", arrivalTime="08:00"))
        self.assertEqual(result["legs"], [{"flightNumber": "CX367", "from": "PVG", "to": "HKG", "seat": "14C"}])

    def test_arrival_date_needs_local_evidence(self):
        row = dict(flightNumber="CX881", date="2026-12-31", arrivalDate="2027-01-01")
        for label in ("到达日期：2027年1月1日", "Arrival date: 2027-01-01", "Arr 1 Jan 2027", "抵達 2027/1/1"):
            self.assertEqual(self.recognize("CX881 2026-12-31 " + label, row)["legs"], [row])
        for extra in ("+1", "2027-01-01", "Arr 01/02/2027", "到达 1月1日", "\nCX880 Arrival 2027-01-01"):
            result = self.recognize("CX881 2026-12-31 " + extra, row)
            self.assertEqual(result["review"], [["arrivalDate"]])

    def test_date_roles_cannot_be_swapped(self):
        for label in ("出票日期", "Issued on", "Booking date", "Arrival", "抵达"):
            result = self.recognize("CX881 " + label + ": 2026-12-31",
                                    dict(flightNumber="CX881", date="2026-12-31", arrivalDate="2026-02-30"))
            self.assertEqual(result["legs"], [{"flightNumber": "CX881"}])
            self.assertEqual(result["review"], [["date", "arrivalDate"]])

    def test_repeated_number_needs_unique_day(self):
        text = "CX367 2026-05-01 12A\nCX367 2026-05-03 14C"
        result = self.recognize(text, dict(flightNumber="CX367", date="2026-05-01", seat="14C"),
                                dict(flightNumber="CX367", date="2026-05-03", seat="14C"))
        self.assertNotIn("seat", result["legs"][0])
        self.assertEqual(result["legs"][1]["seat"], "14C")
        self.assertEqual(self.recognize(text, dict(flightNumber="CX367", seat="14C"))["legs"],
                         [{"flightNumber": "CX367"}])

    def test_bad_rows_and_unprinted_airport_do_not_sink_valid_leg(self):
        result = self.recognize("CX367 上海 到 香港", None, {"flightNumber": "1234"},
                                dict(flightNumber="CX367", to="HKG"))
        self.assertEqual(result, {"legs": [{"flightNumber": "CX367"}], "review": [["to"]], "skipped": 2})

    def test_heading_and_gate_are_not_a_second_flight_or_seat(self):
        result = self.recognize("2026年5月1日\nCX 367 PVG HKG\n登机口：14C",
                                dict(flightNumber="CX367", date="2026-05-01", seat="14C"))
        self.assertEqual(result["legs"], [{"flightNumber": "CX367", "date": "2026-05-01"}])
        result = self.recognize("CX367 PVG HKG 2026-05-01 08:00", dict(
            flightNumber="CX367", date="2026-05-01", departureTime="08:00", arrivalTime="08:00"))
        self.assertEqual(result["legs"], [{"flightNumber": "CX367", "date": "2026-05-01"}])

    def test_english_meridiem_requires_the_correct_24_hour_value(self):
        for printed, departure, arrival in [
                ("Departs 12:05 AM Arrives 12:50 PM", "00:05", "12:50"),
                ("Departure time: 8:05 p.m. Arrival: 11:30 pm", "20:05", "23:30"),
                ("起飞 下午 2:30 抵达 晚上8:10", "14:30", "20:10"),
                ("到達時間: 10:30 起飛時間: 08:05", "08:05", "10:30")]:
            row = dict(flightNumber="CX367", departureTime=departure, arrivalTime=arrival)
            with self.subTest(printed=printed):
                self.assertEqual(self.recognize("CX367 " + printed, row)["legs"], [row])
        result = self.recognize("CX367 Departure 8:05 PM", dict(flightNumber="CX367", departureTime="08:05"))
        self.assertEqual(result["legs"], [{"flightNumber": "CX367"}])

    def test_boarding_gate_and_checkin_times_are_not_departures(self):
        for prefix in ("Boarding time:", "Gate closes at", "Check-in closes", "登机时间：", "登機門關閉", "值机"):
            with self.subTest(prefix=prefix):
                result = self.recognize("CX367 " + prefix + " 08:05 Arrival 10:20",
                                        dict(flightNumber="CX367", departureTime="08:05", arrivalTime="10:20"))
                self.assertEqual(result["legs"], [{"flightNumber": "CX367", "arrivalTime": "10:20"}])
                self.assertEqual(result["review"], [["departureTime"]])
        text = "CX367 Boarding 08:05 Departure 08:30 Gate closes 08:20 Arrival 10:20"
        row = dict(flightNumber="CX367", departureTime="08:30", arrivalTime="10:20")
        self.assertEqual(self.recognize(text, row)["legs"], [row])

    def test_ambiguous_times_and_reversed_roles_are_withheld(self):
        row = dict(flightNumber="CX367", departureTime="08:10", arrivalTime="10:05")
        for text in ("08:10 09:00 10:05", "Departure 08:10 Departure 09:00", "Arr 08:10 Dep 10:05"):
            with self.subTest(text=text):
                self.assertEqual(self.recognize("CX367 " + text, row)["legs"], [{"flightNumber":"CX367"}])
        self.assertEqual(self.recognize("CX367 Dep 08:10 Arr 10:05", {"flightNumber":"CX367"})["legs"],
                         [{"flightNumber":"CX367"}])

    def test_number_padding_does_not_mix_evidence_or_rewrite_printed_codes(self):
        for source, suggestion in (("ＣＸ－０３６７", "CX367"), ("9C 0012", "9C12"), ("B6012", "B612")):
            with self.subTest(source=source):
                result = self.recognize(source + " Dep 8:10 PM", dict(flightNumber=suggestion, departureTime="20:10"))
                self.assertEqual(result["legs"][0]["flightNumber"],
                                 {"CX367":"CX0367", "9C12":"9C0012", "B612":"B6012"}[suggestion])
                self.assertEqual(result["legs"][0]["departureTime"], "20:10")
        source = "CX0367 2025-05-01 12A\nCX367 2025-05-04 16B"
        result = self.recognize(source, dict(flightNumber="CX367", date="2025-05-01", seat="16B"))
        self.assertEqual(result["legs"], [{"flightNumber":"CX0367","date":"2025-05-01"}])
        with self.assertRaises(LocalModelError):
            self.recognize("CX1367 PVG HKG", dict(flightNumber="CX367", to="HKG"))

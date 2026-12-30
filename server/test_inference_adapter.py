"""Tests for the optional local inference adapter.

Author: HugoXK. Python standard library only.
"""
import json
import socket
import unittest
import urllib.error

from inference_adapter import ENABLE_VARIABLE, InferenceAdapter, AdapterError
from local_model import LocalModel
from research_runtime import TOOL_SPECS

URL = "http://127.0.0.1:11434/v1/chat/completions"
CATALOG = dict(TOOL_SPECS, **{"note.write": {"kind": "write", "label": "Write a note"}})
VALID = {"steps": [{"tool": "ledger.read", "reason": "start from the captured ledger"}]}


class FakeResponse:
    status = 200

    def __init__(self, body, content_type="application/json"):
        self.body = body
        self.headers = {"Content-Type": content_type}

    def read(self, limit=-1):
        return self.body if limit is None or limit <= 0 else self.body[:limit]

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


class FakeEndpoint:
    """Stands in for the loopback HTTP endpoint and records every request."""

    def __init__(self, content=VALID, raw=None, error=None):
        self.content, self.raw, self.error = content, raw, error
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if self.error is not None:
            raise self.error
        message = self.raw if self.raw is not None else json.dumps(self.content)
        envelope = {"choices": [{"message": {"content": message}}]}
        return FakeResponse(json.dumps(envelope).encode("utf-8"))


def adapter(endpoint, **options):
    model = LocalModel(url=URL, model="test-model", opener=endpoint)
    ticks = iter([10.0, 10.25])
    return InferenceAdapter(model, enabled=True, clock=lambda: next(ticks, 10.25), **options)


class InferenceAdapterEnvTests(unittest.TestCase):
    def test_nothing_configured_keeps_the_adapter_off(self):
        adapter = InferenceAdapter.from_env({})
        self.assertEqual(adapter.reason, "adapter_disabled")
        self.assertEqual(adapter.status(), {"enabled": False, "reason": "adapter_disabled", "detail": None,
                                            "model": None, "endpoint": None, "maxSteps": 12})
        with self.assertRaises(AdapterError) as raised:
            adapter.propose("a brief", CATALOG)
        self.assertEqual(raised.exception.code, "adapter_disabled")

    def test_the_switch_accepts_only_1(self):
        env = {"AERION_LOCAL_MODEL_URL": URL, "AERION_LOCAL_MODEL_NAME": "mistral"}
        for value in ("", "0", "true", "yes", "1x"):
            self.assertEqual(InferenceAdapter.from_env(dict(env, **{ENABLE_VARIABLE: value})).reason,
                             "adapter_disabled", value)
        self.assertIsNone(InferenceAdapter.from_env(dict(env, **{ENABLE_VARIABLE: "1"})).reason)

    def test_an_enabled_adapter_shares_the_capture_model_endpoint(self):
        env = {"AERION_LOCAL_MODEL_URL": URL, "AERION_LOCAL_MODEL_NAME": "mistral",
               "AERION_AGENT_ADAPTER": "1"}
        adapter = InferenceAdapter.from_env(env)
        self.assertIsNone(adapter.reason)
        self.assertEqual(adapter.model.endpoint, LocalModel.from_env(env).endpoint)
        self.assertEqual((adapter.status()["model"], adapter.status()["endpoint"]),
                         ("mistral", "127.0.0.1:11434"))

    def test_switch_on_without_a_usable_model_is_off(self):
        self.assertEqual(InferenceAdapter.from_env({ENABLE_VARIABLE: "1"}).reason, "model_not_configured")
        remote = {"AERION_LOCAL_MODEL_URL": "http://example.com/v1/chat/completions", ENABLE_VARIABLE: "1"}
        self.assertEqual(InferenceAdapter.from_env(remote).reason, "model_config_error")

    def test_a_non_loopback_host_never_receives_a_request(self):
        endpoint = FakeEndpoint()
        model = LocalModel(url="http://192.168.1.20:11434/v1/chat/completions", opener=endpoint)
        adapter = InferenceAdapter(model, enabled=True)
        self.assertEqual(adapter.reason, "model_config_error")
        self.assertIn("loopback", adapter.status()["detail"].lower())
        with self.assertRaises(AdapterError) as raised:
            adapter.propose("a brief", CATALOG)
        self.assertEqual(raised.exception.code, "model_config_error")
        self.assertEqual(endpoint.requests, [])


class InferenceAdapterPlanTests(unittest.TestCase):
    def test_a_call_sends_only_the_brief_and_the_read_only_tool_names(self):
        endpoint = FakeEndpoint()
        result = adapter(endpoint).propose("Flights from SIN", CATALOG)
        sent = json.loads(endpoint.requests[0].data.decode("utf-8"))
        self.assertEqual(sorted(sent), ["max_tokens", "messages", "model", "stream", "temperature"])
        self.assertEqual(sent["model"], "test-model")
        user = json.loads(sent["messages"][1]["content"])
        self.assertEqual(user["request"], "Flights from SIN")
        self.assertEqual([tool["tool"] for tool in user["tools"]], sorted(TOOL_SPECS))
        self.assertNotIn("note.write", endpoint.requests[0].data.decode("utf-8"))

    def test_a_valid_plan_is_returned_with_its_provenance(self):
        result = adapter(FakeEndpoint()).propose("Flights from SIN", CATALOG)
        self.assertEqual(result["steps"], [{"tool": "ledger.read", "reason": "start from the captured ledger"}])
        self.assertEqual(result["output"], '{"steps": [{"tool": "ledger.read", "reason": "start from the captured ledger"}]}')
        self.assertEqual((result["model"], result["endpoint"], result["durationMs"]), ("test-model", "127.0.0.1:11434", 250))
        self.assertEqual((result["briefChars"], result["toolCount"]), (16, len(TOOL_SPECS)))

    def test_every_plan_is_checked_against_the_catalog(self):
        cases = [
            ({"steps": [{"tool": "note.write"}]}, "non_read_tool"),
            ({"steps": [{"tool": "missile.launch"}]}, "unknown_tool"),
            ({"steps": ["ledger.read"]}, "unknown_tool"),
            ({"steps": []}, "empty_plan"),
            ({"steps": [{"tool": "ledger.read"}, {"tool": "ledger.read"}]}, "duplicate_tool"),
            ({"steps": [{"tool": "t%d" % index} for index in range(13)]}, "too_many_steps"),
            ([{"tool": "ledger.read"}], "invalid_response"),
            ({"plan": []}, "invalid_response"),
        ]
        for content, code in cases:
            with self.subTest(code=code):
                with self.assertRaises(AdapterError) as raised:
                    adapter(FakeEndpoint(content=content)).propose("a brief", CATALOG)
                self.assertEqual(raised.exception.code, code)
                self.assertTrue(raised.exception.output)

    def test_the_step_limit_can_be_lowered_but_not_raised_past_fifty(self):
        single = adapter(FakeEndpoint(), max_steps=1).propose("a brief", CATALOG)
        self.assertEqual(single["steps"], VALID["steps"])
        with self.assertRaises(AdapterError) as raised:
            adapter(FakeEndpoint({"steps": [{"tool": "ledger.read"}, {"tool": "coverage.read"}]}),
                    max_steps=1).propose("a brief", CATALOG)
        self.assertEqual(raised.exception.code, "too_many_steps")
        self.assertEqual(adapter(FakeEndpoint(), max_steps=500).max_steps, 50)

    def test_transport_failures_keep_their_code(self):
        cases = [
            (FakeEndpoint(error=socket.timeout("timed out")), "timeout", True),
            (FakeEndpoint(error=urllib.error.URLError(ConnectionRefusedError())), "unreachable", True),
            (FakeEndpoint(raw="{not json"), "invalid_response", False),
        ]
        for endpoint, code, retryable in cases:
            with self.subTest(code=code):
                with self.assertRaises(AdapterError) as raised:
                    adapter(endpoint).propose("a brief", CATALOG)
                self.assertEqual((raised.exception.code, raised.exception.retryable), (code, retryable))

    def test_an_oversized_brief_is_refused_before_any_request(self):
        endpoint = FakeEndpoint()
        with self.assertRaises(AdapterError) as raised:
            adapter(endpoint).propose("x" * 2001, CATALOG)
        self.assertEqual(raised.exception.code, "brief_too_large")
        self.assertEqual(endpoint.requests, [])


if __name__ == "__main__":
    unittest.main()

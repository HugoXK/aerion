import json
import socket
import unittest
import urllib.error
from urllib.parse import parse_qs, urlsplit

from github_auth import (AUTHORIZE_URL, CALLBACK_PATH, STATE, STATE_TTL, TOKEN_URL, USER_AGENT, USER_URL,
                         GitHubAuth, GitHubError, StateStore, challenge_for, normalize_public_origin)
from net_guard import UnsafeURLError

CLIENT_ID = "Iv1.0000000000000000"
SECRET = "placeholder-client-secret-0123456789"
CODE = "abcdef0123456789abcd"
VERIFIER = "v" * 43
TOKEN = "gho_" + "a" * 36


def resolver_for(*addresses):
    def resolve(host, port, type=None):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port)) for address in addresses]
    return resolve


class FakeResponse:
    def __init__(self, body=b"{}", status=200):
        self.body = body if isinstance(body, bytes) else json.dumps(body).encode("utf-8")
        self.status = status

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self, size=-1):
        return self.body if size < 0 else self.body[:size]


class FakeOpener:
    def __init__(self, *responses):
        self.responses = list(responses)
        self.requests = []

    def open(self, request, timeout=None):
        self.requests.append(request)
        if not self.responses:
            raise AssertionError("no canned response left for %s" % request.full_url)
        item = self.responses.pop(0)
        if isinstance(item, Exception):
            raise item
        return item


def header(request, name):
    for key, value in request.headers.items():
        if key.lower() == name.lower():
            return value
    return None


def auth(client_id=CLIENT_ID, secret=SECRET, **kwargs):
    kwargs.setdefault("loopback_origin", "http://127.0.0.1:4174")
    kwargs.setdefault("resolver", resolver_for("140.82.121.6"))
    return GitHubAuth(client_id, secret, **kwargs)


def token_response(**extra):
    return FakeResponse(dict({"access_token": TOKEN, "token_type": "bearer", "scope": "read:user"}, **extra))


class ConfigurationTests(unittest.TestCase):
    def test_both_halves_are_required(self):
        self.assertTrue(auth().configured)
        self.assertIsNone(auth().reason)
        self.assertFalse(auth(client_id="").configured)
        self.assertIn("together", auth(client_id="").reason)
        self.assertFalse(auth(secret="").configured)
        self.assertIn("together", auth(secret="").reason)

    def test_client_id_and_secret_shapes_are_checked(self):
        self.assertIn("client id", auth(client_id="short").reason)
        self.assertIn("client secret", auth(secret="short").reason)
        self.assertIn("client secret", auth(secret="has space in it 0123456789").reason)

    def test_public_origin_must_be_an_https_origin(self):
        for raw in ("http://aerion.example", "https://aerion.example/app", "https://aerion.example?x=1",
                    "https://aerion.example#x", "https://user:pass@aerion.example", "https://localhost",
                    "https://aerion.local", "https://127.0.0.1:8443", "https://192.168.0.10",
                    "https://[::1]", "not a url", "https://aerion.example:abc", "https://aerion.example /x"):
            with self.assertRaises(ValueError, msg=raw):
                normalize_public_origin(raw)
        self.assertIsNone(normalize_public_origin(""))
        self.assertIsNone(normalize_public_origin(None))
        self.assertEqual(normalize_public_origin("https://Aerion.Example"), "https://aerion.example")
        self.assertEqual(normalize_public_origin("https://aerion.example:443/"), "https://aerion.example")
        self.assertEqual(normalize_public_origin("https://aerion.example:8443"), "https://aerion.example:8443")

    def test_from_env_reads_the_three_variables(self):
        node = GitHubAuth.from_env({"AERION_GITHUB_CLIENT_ID": CLIENT_ID,
                                    "AERION_GITHUB_CLIENT_SECRET": SECRET,
                                    "AERION_PUBLIC_ORIGIN": "https://aerion.example"},
                                   resolver=resolver_for("140.82.121.6"))
        self.assertTrue(node.configured)
        self.assertEqual(node.redirect_uri, "https://aerion.example" + CALLBACK_PATH)
        self.assertEqual(node.public_netloc, "aerion.example")
        with self.assertRaises(ValueError):
            GitHubAuth.from_env({"AERION_PUBLIC_ORIGIN": "http://aerion.example"})

    def test_loopback_callback_is_used_without_a_public_origin(self):
        node = auth()
        self.assertEqual(node.redirect_uri, "http://127.0.0.1:4174" + CALLBACK_PATH)
        self.assertIsNone(node.public_netloc)
        without_origin = GitHubAuth(CLIENT_ID, SECRET, resolver=resolver_for("140.82.121.6"))
        self.assertFalse(without_origin.configured)
        self.assertIn("origin", without_origin.reason)

    def test_status_never_carries_the_secret(self):
        node = auth()
        status = node.status()
        self.assertEqual(status["clientId"], CLIENT_ID)
        self.assertEqual(status["scope"], "read:user")
        self.assertNotIn(SECRET, json.dumps(status))
        self.assertEqual(set(status), {"configured", "clientId", "startPath", "callbackPath", "scope", "reason"})


class StateStoreTests(unittest.TestCase):
    def test_a_state_is_single_use_and_bound_to_its_nonce(self):
        store = StateStore()
        state, record = store.issue(intent="signin")
        self.assertTrue(STATE.match(state))
        self.assertIsNone(store.consume(state, "wrong-nonce-wrong-nonce"))
        state, record = store.issue(intent="signin")
        self.assertEqual(store.consume(state, record["nonce"])["intent"], "signin")
        self.assertIsNone(store.consume(state, record["nonce"]), "a state is consumed exactly once")
        self.assertIsNone(store.consume("unknown-state-value-000000", record["nonce"]))
        self.assertEqual(store.pending(), 0)

    def test_a_state_expires(self):
        now = [0.0]
        store = StateStore(clock=lambda: now[0])
        state, record = store.issue(intent="signin")
        now[0] = STATE_TTL - 1
        self.assertIsNotNone(store.consume(state, record["nonce"]))
        state, record = store.issue(intent="signin")
        now[0] = 2 * STATE_TTL + 1
        self.assertIsNone(store.consume(state, record["nonce"]))

    def test_expired_states_free_capacity(self):
        now = [0.0]
        store = StateStore(clock=lambda: now[0], capacity=2)
        store.issue(intent="signin")
        store.issue(intent="signin")
        now[0] = STATE_TTL + 1
        store.issue(intent="signin")
        self.assertEqual(store.pending(), 1)

    def test_a_client_can_hold_only_a_few_pending_states(self):
        store = StateStore(capacity=8, owner_capacity=2)
        store.issue(owner="203.0.113.7", intent="signin")
        store.issue(owner="203.0.113.7", intent="signin")
        with self.assertRaises(GitHubError) as error:
            store.issue(owner="203.0.113.7", intent="signin")
        self.assertEqual(error.exception.code, "too_many_pending")
        self.assertEqual(error.exception.status, 429)
        self.assertEqual(store.pending(), 2)
        store.issue(owner="198.51.100.4", intent="signin")
        self.assertEqual(store.pending(), 3, "another client has its own allowance")

    def test_the_oldest_state_loses_its_place_at_capacity(self):
        store = StateStore(capacity=2)
        first, first_record = store.issue(owner="a", intent="signin")
        second, second_record = store.issue(owner="b", intent="signin")
        third, third_record = store.issue(owner="c", intent="signin")
        self.assertEqual(store.pending(), 2)
        self.assertIsNone(store.consume(first, first_record["nonce"]))
        self.assertIsNotNone(store.consume(second, second_record["nonce"]))
        self.assertIsNotNone(store.consume(third, third_record["nonce"]))
        self.assertEqual(store.pending(), 0)

    def test_the_challenge_is_the_s256_of_the_verifier(self):
        _, record = StateStore().issue(intent="signin")
        self.assertEqual(record["challenge"], challenge_for(record["verifier"]))
        self.assertRegex(record["verifier"], r"^[A-Za-z0-9_-]{43,128}$")
        self.assertRegex(record["challenge"], r"^[A-Za-z0-9_-]{43}$")
        self.assertNotIn("=", record["challenge"])
        self.assertNotEqual(record["verifier"], record["challenge"])
        self.assertNotEqual(record["nonce"], record["verifier"])


class AuthorizeTests(unittest.TestCase):
    def test_authorize_url_carries_state_pkce_scope_and_the_callback(self):
        node = auth()
        state, record = node.states.issue(intent="signin")
        url = node.authorize_url(state, record["challenge"])
        parts = urlsplit(url)
        self.assertEqual("%s://%s%s" % (parts.scheme, parts.netloc, parts.path), AUTHORIZE_URL)
        query = parse_qs(parts.query)
        self.assertEqual(query["client_id"], [CLIENT_ID])
        self.assertEqual(query["redirect_uri"], [node.redirect_uri])
        self.assertEqual(query["scope"], ["read:user"])
        self.assertEqual(query["state"], [state])
        self.assertEqual(query["code_challenge"], [record["challenge"]])
        self.assertEqual(query["code_challenge_method"], ["S256"])
        self.assertNotIn(SECRET, url)


class ExchangeTests(unittest.TestCase):
    def test_exchange_posts_the_code_verifier_and_returns_the_token(self):
        opener = FakeOpener(token_response())
        node = auth(opener=opener)
        _, record = node.states.issue(intent="signin")
        self.assertEqual(node.exchange(CODE, record["verifier"]), TOKEN)
        request = opener.requests[0]
        self.assertEqual(request.full_url, TOKEN_URL)
        self.assertEqual(request.get_method(), "POST")
        body = parse_qs(request.data.decode("ascii"))
        self.assertEqual(body["code"], [CODE])
        self.assertEqual(body["code_verifier"], [record["verifier"]])
        self.assertEqual(body["redirect_uri"], [node.redirect_uri])
        self.assertEqual(body["client_id"], [CLIENT_ID])
        self.assertEqual(body["client_secret"], [SECRET])
        self.assertEqual(header(request, "Accept"), "application/json")
        self.assertEqual(header(request, "Content-Type"), "application/x-www-form-urlencoded")
        self.assertEqual(header(request, "User-Agent"), USER_AGENT)

    def test_an_error_payload_or_a_bad_token_is_typed(self):
        for payload in ({"error": "bad_verification_code", "error_description": "nope"},
                        {"access_token": ""}, {"access_token": 7}, {"access_token": "has space"},
                        {"access_token": "gho_" + "a" * 300}, {"access_token": TOKEN, "token_type": "mac"},
                        [1, 2, 3]):
            node = auth(opener=FakeOpener(FakeResponse(payload)))
            with self.assertRaises(GitHubError) as error:
                node.exchange(CODE, VERIFIER)
            self.assertEqual(error.exception.code, "token_exchange", payload)
            self.assertEqual(error.exception.status, 502)
            self.assertNotIn(TOKEN, str(error.exception))

    def test_the_code_is_validated_before_any_request(self):
        opener = FakeOpener()
        node = auth(opener=opener)
        for code in ("", "short", "has space", "x" * 129):
            with self.assertRaises(GitHubError) as error:
                node.exchange(code, VERIFIER)
            self.assertEqual(error.exception.code, "invalid_request")
        self.assertEqual(opener.requests, [])

    def test_transport_failures_are_typed(self):
        cases = [
            (urllib.error.HTTPError(TOKEN_URL, 500, "boom", {}, None), "http"),
            (urllib.error.URLError("offline"), "unreachable"),
            (TimeoutError(), "timeout"),
            (ConnectionResetError(), "unreachable"),
            (GitHubError("redirect", "GitHub must not redirect"), "redirect"),
        ]
        for failure, code in cases:
            node = auth(opener=FakeOpener(failure))
            with self.assertRaises(GitHubError) as error:
                node.exchange(CODE, VERIFIER)
            self.assertEqual(error.exception.code, code)

    def test_a_non_json_oversized_or_unexpected_response_is_refused(self):
        node = auth(opener=FakeOpener(FakeResponse(b"<html>nope</html>")))
        with self.assertRaises(GitHubError) as error:
            node.exchange(CODE, VERIFIER)
        self.assertEqual(error.exception.code, "invalid_response")
        node = auth(opener=FakeOpener(FakeResponse(b"{" + b"a" * 70000 + b"}")))
        with self.assertRaises(GitHubError) as error:
            node.exchange(CODE, VERIFIER)
        self.assertEqual(error.exception.code, "too_large")
        node = auth(opener=FakeOpener(FakeResponse({"access_token": TOKEN}, status=201)))
        with self.assertRaises(GitHubError) as error:
            node.exchange(CODE, VERIFIER)
        self.assertEqual(error.exception.code, "http")

    def test_an_unconfigured_node_never_calls_out(self):
        opener = FakeOpener()
        node = auth(client_id="", secret="", opener=opener)
        with self.assertRaises(GitHubError) as error:
            node.exchange(CODE, VERIFIER)
        self.assertEqual(error.exception.code, "unconfigured")
        with self.assertRaises(GitHubError):
            node.profile(TOKEN)
        self.assertEqual(opener.requests, [])


class ProfileTests(unittest.TestCase):
    def test_profile_returns_the_numeric_subject_and_login(self):
        opener = FakeOpener(FakeResponse({"id": 1234567, "login": "Hugo-XK", "name": "Hugo",
                                          "email": "x@example.com", "private_gists": 3}))
        node = auth(opener=opener)
        self.assertEqual(node.profile(TOKEN), {"subject": "1234567", "login": "Hugo-XK"})
        request = opener.requests[0]
        self.assertEqual(request.full_url, USER_URL)
        self.assertEqual(request.get_method(), "GET")
        self.assertIsNone(request.data)
        self.assertEqual(header(request, "Authorization"), "Bearer " + TOKEN)
        self.assertEqual(header(request, "Accept"), "application/vnd.github+json")
        self.assertEqual(header(request, "X-GitHub-Api-Version"), "2022-11-28")
        self.assertEqual(header(request, "User-Agent"), USER_AGENT)

    def test_a_profile_without_a_numeric_id_or_a_valid_login_is_refused(self):
        for payload in ({"login": "hugo"}, {"id": "123", "login": "hugo"}, {"id": True, "login": "hugo"},
                        {"id": 0, "login": "hugo"}, {"id": -5, "login": "hugo"}, {"id": 12},
                        {"id": 12, "login": "bad login"}, {"id": 12, "login": "-hugo"},
                        {"id": 12, "login": "h" * 40}, {"id": 12, "login": 7}, [1]):
            node = auth(opener=FakeOpener(FakeResponse(payload)))
            with self.assertRaises(GitHubError) as error:
                node.profile(TOKEN)
            self.assertEqual(error.exception.code, "profile", payload)


class AllowListTests(unittest.TestCase):
    def test_only_the_two_github_hosts_can_be_reached(self):
        asked = []

        def spy(host, port, type=None):
            asked.append(host)
            return resolver_for("140.82.121.6")(host, port, type)

        opener = FakeOpener()
        node = auth(opener=opener, resolver=spy)
        for url in ("https://evil.example/user", "https://api.github.com.evil.example/user",
                    "https://api.github.com@evil.example/user", "http://api.github.com/user"):
            with self.assertRaises(UnsafeURLError):
                node._json(url)
        self.assertEqual(opener.requests, [])
        self.assertEqual(asked, [], "a host outside the allow-list must never reach the resolver")

    def test_both_endpoints_must_resolve_to_public_addresses(self):
        asked = []

        def spy(host, port, type=None):
            asked.append(host)
            return resolver_for("140.82.121.6", "127.0.0.1")(host, port, type)

        node = auth(opener=FakeOpener(), resolver=spy)
        with self.assertRaises(UnsafeURLError):
            node.exchange(CODE, VERIFIER)
        with self.assertRaises(UnsafeURLError):
            node.profile(TOKEN)
        self.assertEqual(asked, ["github.com", "api.github.com"])


if __name__ == "__main__":
    unittest.main()

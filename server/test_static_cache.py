"""HTTP tests for the shell's revalidation headers: a real service on loopback.

A sub-resource of the built shell is answered with `Last-Modified`, an `ETag`
and a `Cache-Control` a browser may reuse for ten minutes, and a conditional
request for one is a 304 with no body. An HTML document is answered exactly as
it has always been — `no-store`, no validator, never a 304 — because the entry
document's policy is a gate: `npm run check:go-live` requires `no-store`, and
that check is not this change's to move. Every answer that depends on a
session, a cookie or a workspace stays `no-store`, and so does every refusal.

The document root is a fixture written into a temporary directory, so this file
measures the node's answers without needing `npm run build` to have run.

Author: HugoXK. Python standard library only.
"""
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import service
from test_github_routes import Node
from test_reports import REPORT
from test_uploads import raw_call

ADMIN = "admin-" + "0123456789abcdef" * 2
MARKER = b"private-artefact-marker"
SUBRESOURCE = "public, max-age=600, must-revalidate"
HTTP_DATE = r"^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$"
ETAG = r'^"[0-9a-f]{64}"$'

# One file of every static type the node already serves, plus the two documents
# a deploy ships. A sub-resource is `SUBRESOURCE`; an HTML document is `no-store`
# and carries no validator at all.
SHELL = {
    "index.html": b"<!doctype html><html lang=\"zh-CN\"><head><title>Aerion</title></head><body></body></html>",
    "admin.html": b"<!doctype html><html lang=\"zh-CN\"><head><title>Aerion admin</title></head><body></body></html>",
    "core.mjs": b"export const shell = 1;\n",
    "app.js": b"console.log(1);\n",
    "style.css": b":root{color-scheme:light}\n",
    "manifest.webmanifest": b"{\"name\":\"Aerion\"}\n",
    "data/airports.json": b"{\"rows\":[]}\n",
    "ATTRIBUTION.md": b"# Attribution\n",
    "assets/logo.svg": b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
    "assets/cover.png": b"\x89PNG\r\n\x1a\n",
    "assets/photo.webp": b"RIFF\x00\x00\x00\x00WEBP",
    "favicon.ico": b"\x00\x00\x01\x00",
    "assets/font.woff2": b"wOF2",
    "robots.txt": b"User-agent: *\n",
}
DOCUMENTS = (("/", "index.html"), ("/index.html", "index.html"), ("/admin.html", "admin.html"))


class StaticCacheTests(unittest.TestCase):
    """A loopback node whose document root is the fixture above."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        # Resolved, because the node resolves the document root it serves from.
        self.root = Path(self.temp.name).resolve()
        for name, body in SHELL.items():
            target = self.root / "dist" / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(body)
        # A file outside the document root: a path that climbs out of `dist/`
        # must never be answered, and never be stored.
        (self.root / "outside.txt").write_bytes(b"outside the document root")
        patcher = mock.patch.object(service, "ROOT", self.root)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.node = Node(self, tenancy=False)
        self.token = self.node.call("GET", "/api/session").json()["token"]

    def test_gzip_representation_has_its_own_validator_and_head_length(self):
        import gzip
        payload = b"export const rows = [" + b"123," * 2000 + b"];"
        (self.root / "dist" / "large.mjs").write_bytes(payload)
        def get(accept, method="GET", **extra):
            return self.node.call(method, "/large.mjs", headers={"Accept-Encoding": accept, **extra})
        plain = get("identity")
        self.assertEqual(plain.header("Vary"), "Accept-Encoding")
        for accept in ("br", "gzip;q=0, *;q=1", "gzip;q=bogus", "gzip;q=0.000"):
            self.assertEqual(get(accept).raw, payload)
        encoded = get("br, GZip;q=0.7")
        self.assertEqual(encoded.header("Content-Encoding"), "gzip")
        self.assertEqual(gzip.decompress(encoded.raw), payload)
        self.assertLess(len(encoded.raw), len(payload))
        tag = encoded.header("ETag")
        self.assertNotEqual(tag, plain.header("ETag"))
        head = get("gzip", "HEAD")
        self.assertEqual(head.header("ETag"), tag)
        self.assertEqual(int(head.header("Content-Length")), len(encoded.raw))
        self.assertEqual(head.raw, b"")
        cached = get("gzip", **{"If-None-Match": tag})
        self.assertEqual(cached.status, 304)
        self.assertEqual(cached.header("Vary"), "Accept-Encoding")
        self.assertEqual(get("identity", **{"If-None-Match": tag}).raw, payload)
        for path in ("/", "/api/session", "/healthz"):
            response = self.node.call("GET", path, headers={"Accept-Encoding": "gzip"})
            self.assertIsNone(response.header("Content-Encoding"))
            self.assertEqual(response.header("Cache-Control"), "no-store")

    def test_a_sub_resource_carries_both_validators_and_a_reusable_policy(self):
        for name in SHELL:
            if name.endswith(".html"):
                continue
            response = self.node.call("GET", "/" + name)
            self.assertEqual(response.status, 200, name)
            self.assertEqual(response.raw, SHELL[name], name)
            self.assertEqual(response.header("Cache-Control"), SUBRESOURCE, name)
            self.assertRegex(response.header("ETag"), ETAG, name)
            self.assertRegex(response.header("Last-Modified"), HTTP_DATE, name)
            # The headers the node sends on every answer are untouched.
            self.assertEqual(response.header("X-Content-Type-Options"), "nosniff", name)
            self.assertEqual(response.header("Referrer-Policy"), "no-referrer", name)
            self.assertIsNotNone(response.header("Content-Security-Policy"), name)
            self.assertRegex(response.header("X-Request-Id"), r"^[0-9a-f]{16}$", name)

    def test_a_conditional_get_is_answered_304_with_the_validators_and_no_body(self):
        first = self.node.call("GET", "/core.mjs")
        etag, modified = first.header("ETag"), first.header("Last-Modified")
        for headers in ({"If-None-Match": etag},
                        {"If-None-Match": "W/" + etag},
                        {"If-None-Match": '"0123456789abcdef", ' + etag},
                        {"If-None-Match": "*"},
                        {"If-Modified-Since": modified},
                        {"If-None-Match": etag, "If-Modified-Since": "Thu, 01 Jan 1970 00:00:00 GMT"}):
            answer = self.node.call("GET", "/core.mjs", headers=headers)
            self.assertEqual(answer.status, 304, headers)
            self.assertEqual(answer.raw, b"", headers)
            self.assertEqual(answer.header("ETag"), etag, headers)
            self.assertEqual(answer.header("Last-Modified"), modified, headers)
            self.assertEqual(answer.header("Cache-Control"), SUBRESOURCE, headers)
            self.assertIsNone(answer.header("Content-Length"), headers)
        # A validator the node does not hold is not a reason to refuse the file,
        # and a tag that does not match decides the answer whatever the date says.
        for headers in ({"If-None-Match": '"0123456789abcdef"'},
                        {"If-Modified-Since": "Thu, 01 Jan 1970 00:00:00 GMT"},
                        {"If-Modified-Since": "not a date"},
                        {"If-None-Match": '"0123456789abcdef"', "If-Modified-Since": modified}):
            answer = self.node.call("GET", "/core.mjs", headers=headers)
            self.assertEqual(answer.status, 200, headers)
            self.assertEqual(answer.raw, SHELL["core.mjs"], headers)

    def test_a_file_that_changed_has_a_tag_that_changed(self):
        target = self.root / "dist" / "core.mjs"
        stamp = target.stat().st_mtime
        first = self.node.call("GET", "/core.mjs")
        etag, modified = first.header("ETag"), first.header("Last-Modified")
        # Same length, same timestamp, different bytes: only a tag made from the
        # bytes can tell the two apart.
        target.write_bytes(b"export const shell = 2;\n")
        os.utime(target, (stamp, stamp))
        second = self.node.call("GET", "/core.mjs", headers={"If-None-Match": etag})
        self.assertEqual(second.status, 200)
        self.assertEqual(second.raw, b"export const shell = 2;\n")
        self.assertNotEqual(second.header("ETag"), etag)
        self.assertEqual(second.header("Last-Modified"), modified)

    def test_an_html_document_answers_no_store_and_carries_no_validator(self):
        # The entry document is what `npm run check:go-live` probes, and its
        # policy is unchanged: `no-store`, and no validator a client could hold.
        for path, name in DOCUMENTS:
            response = self.node.call("GET", path)
            self.assertEqual(response.status, 200, path)
            self.assertEqual(response.raw, SHELL[name], path)
            self.assertEqual(response.header("Cache-Control"), "no-store", path)
            self.assertEqual(response.header("Content-Type"), "text/html; charset=utf-8", path)
            self.assertIsNone(response.header("ETag"), path)
            self.assertIsNone(response.header("Last-Modified"), path)
            # The headers the node sends on every answer are untouched.
            self.assertEqual(response.header("X-Content-Type-Options"), "nosniff", path)
            self.assertEqual(response.header("Referrer-Policy"), "no-referrer", path)
            self.assertIsNotNone(response.header("Content-Security-Policy"), path)
            self.assertRegex(response.header("X-Request-Id"), r"^[0-9a-f]{16}$", path)

    def test_a_conditional_request_for_an_html_document_still_answers_the_whole_file(self):
        # A validator a browser happens to hold is not a reason to withhold a
        # document: `*` and a date in the future would both make a sub-resource
        # a 304, and an HTML document is still answered in full.
        for path, name in DOCUMENTS:
            for headers in ({"If-None-Match": "*"},
                            {"If-None-Match": '"0123456789abcdef"'},
                            {"If-Modified-Since": "Fri, 01 Jan 2100 00:00:00 GMT"},
                            {"If-None-Match": "*", "If-Modified-Since": "Fri, 01 Jan 2100 00:00:00 GMT"}):
                answer = self.node.call("GET", path, headers=headers)
                self.assertEqual(answer.status, 200, (path, headers))
                self.assertEqual(answer.raw, SHELL[name], (path, headers))
                self.assertEqual(answer.header("Cache-Control"), "no-store", (path, headers))
                self.assertIsNone(answer.header("ETag"), (path, headers))
                self.assertIsNone(answer.header("Last-Modified"), (path, headers))
        # The same request against a sub-resource is a 304, so the two answers
        # above are this change's choice and not the node's default.
        subresource = self.node.call("GET", "/core.mjs", headers={"If-None-Match": "*"})
        self.assertEqual(subresource.status, 304)
        self.assertEqual(subresource.raw, b"")

    def test_a_head_on_a_shell_file_is_the_get_without_a_body(self):
        get = self.node.call("GET", "/core.mjs")
        head = self.node.call("HEAD", "/core.mjs")
        self.assertEqual(head.status, 200)
        self.assertEqual(head.raw, b"")
        for name in ("Content-Type", "Content-Length", "Cache-Control", "ETag", "Last-Modified"):
            self.assertEqual(head.header(name), get.header(name), name)
        conditional = self.node.call("HEAD", "/core.mjs", headers={"If-None-Match": get.header("ETag")})
        self.assertEqual(conditional.status, 304)
        self.assertEqual(conditional.raw, b"")
        self.assertEqual(conditional.header("ETag"), get.header("ETag"))
        missing = self.node.call("HEAD", "/missing.mjs")
        self.assertEqual(missing.status, 404)
        self.assertEqual(missing.raw, b"")
        self.assertEqual(missing.header("Cache-Control"), "no-store")
        # An HTML document answers a HEAD as it answers a GET: `no-store`, and
        # no validator for a client to hold.
        document = self.node.call("HEAD", "/")
        self.assertEqual(document.status, 200)
        self.assertEqual(document.raw, b"")
        self.assertEqual(document.header("Cache-Control"), "no-store")
        self.assertEqual(document.header("Content-Type"), "text/html; charset=utf-8")
        self.assertIsNone(document.header("ETag"))
        self.assertIsNone(document.header("Last-Modified"))

    def test_every_private_answer_of_a_session_stays_no_store(self):
        session = self.node.call("GET", "/api/session")
        state = self.node.call("GET", "/api/state", token=self.token)
        billing = self.node.call("GET", "/api/billing/status", token=self.token)
        uploaded = raw_call(self.node, "POST", "/api/uploads?kind=text&retention=workspace", body=MARKER,
                            headers={"Content-Type": "text/plain; charset=utf-8"}, token=self.token)
        self.assertEqual(uploaded.status, 200, uploaded.raw)
        download = raw_call(self.node, "GET", "/api/uploads/%s/content" % uploaded.json()["artifact"]["id"],
                            token=self.token)
        for name, response in (("session", session), ("state", state), ("billing", billing),
                               ("upload download", download)):
            self.assertEqual(response.status, 200, name)
            self.assertEqual(response.header("Cache-Control"), "no-store", name)
            self.assertIsNone(response.header("ETag"), name)
            self.assertIsNone(response.header("Last-Modified"), name)
        self.assertEqual(download.raw, MARKER)

    def test_the_operator_and_report_routes_stay_no_store(self):
        operator = Node(self, environment={"AERION_ADMIN_TOKEN": ADMIN})
        claimed = operator.call("POST", "/api/session/claim",
                                body=dict(name="Hugo", email="owner@example.com", workspaceName="主档案"))
        self.assertEqual(claimed.status, 200, claimed.raw)
        overview = operator.call("GET", "/api/admin/overview", token=ADMIN)
        filed = operator.call("POST", "/api/reports", body=REPORT, token=claimed.json()["token"])
        self.assertEqual(overview.status, 200, overview.raw)
        self.assertEqual(filed.status, 201, filed.raw)
        for name, response in (("admin", overview), ("report", filed)):
            self.assertEqual(response.header("Cache-Control"), "no-store", name)
            self.assertIsNone(response.header("ETag"), name)
            self.assertIsNone(response.header("Last-Modified"), name)

    def test_a_404_a_403_and_a_redirect_stay_no_store(self):
        for path in ("/missing.mjs", "/api/nope", "/../outside.txt", "/assets/../../outside.txt"):
            response = self.node.call("GET", path, token=self.token)
            self.assertEqual(response.status, 404, path)
            self.assertEqual(response.header("Cache-Control"), "no-store", path)
            self.assertIsNone(response.header("ETag"), path)
            self.assertIsNone(response.header("Last-Modified"), path)
        # A method the document root does not serve is still a plain 404, and a
        # HEAD on a path a route owns is still the refusal it has always been.
        posted = self.node.call("POST", "/core.mjs", body={})
        self.assertEqual(posted.status, 404)
        self.assertEqual(posted.header("Cache-Control"), "no-store")
        refused = self.node.call("HEAD", "/api/state", token=self.token)
        self.assertEqual(refused.status, 405)
        self.assertEqual(refused.header("Allow"), "GET, POST")
        self.assertEqual(refused.header("Cache-Control"), "no-store")
        for name, response in (("host", self.node.call("GET", "/core.mjs", host="evil.example")),
                               ("cross-site", self.node.call("GET", "/api/session",
                                                             headers={"Sec-Fetch-Site": "cross-site"}))):
            self.assertEqual(response.status, 403, name)
            self.assertEqual(response.header("Cache-Control"), "no-store", name)
            self.assertIsNone(response.header("ETag"), name)
        redirect = self.node.call("GET", "/classic.html")
        self.assertEqual(redirect.status, 302)
        self.assertEqual(redirect.header("Location"), "/")
        self.assertEqual(redirect.header("Cache-Control"), "no-store")


if __name__ == "__main__":
    unittest.main()

import base64
from email.message import EmailMessage
import unittest

from itinerary_mail import preview
from test_tool_routes import Node


def body(data, kind="email"):
    return {"kind": kind, "content": base64.b64encode(data).decode()}


class TicketTests(unittest.TestCase):
    def test_alternatives_and_attachments(self):
        msg = EmailMessage()
        msg["Subject"] = "private"
        msg["From"] = "private@example.invalid"
        msg.set_content("上海 → 香港\nCX367", cte="base64")
        msg.add_alternative("<p>Other</p>", subtype="html")
        msg.add_attachment(b"Private", maintype="text", subtype="plain", filename="private.txt")
        self.assertEqual(preview(body(msg.as_bytes())), {"text": "上海 → 香港\nCX367"})

    def test_html_only_and_tables(self):
        html = ('<head>secret</head><script>secret</script><style>hidden</style>'
                '<tr><td>CX367</td><td>PVG &rarr; HKG</td></tr><img src="https://example.invalid">')
        msg = EmailMessage()
        msg.set_content(html, subtype="html", cte="quoted-printable")
        for data in [body(msg.as_bytes()), body(html.encode(), "html")]:
            self.assertEqual(preview(data), {"text": "CX367 PVG → HKG"})

    def test_invalid_and_oversized(self):
        for data in [body(b"x"), body(b"x"*20001, "html"), body(b"--x\n"*161),
                     body(b"<script>ignored</script>", "html"), body(b"x", "pdf"),
                     {"kind": "email", "content": "!!"}]:
            with self.assertRaises(ValueError):
                preview(data)

    def test_preview_is_authenticated_ephemeral_and_independent_of_model(self):
        node = Node(self)
        path = "/api/capture/preview"
        data = body(b"<p>private marker</p>", "html")
        self.assertEqual(node.call("POST", path, data).status, 401)
        token = node.local_token()
        before = node.call("GET", "/api/state", token=token).json()
        self.assertEqual(node.call("POST", path, data, token).json(), {"text": "private marker"})
        self.assertEqual(node.call("POST", path, body(b"x"), token).status, 400)
        self.assertEqual(node.call("GET", "/api/state", token=token).json(), before)
        self.assertNotIn("private marker", str(node.records))

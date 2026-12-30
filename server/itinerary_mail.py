"""Bounded extraction of inert text from an explicitly supplied ticket or email."""
import base64
from email import policy
from email.parser import BytesParser
from html.parser import HTMLParser
import re


class TicketText(HTMLParser):
    # Do not load resources or expose URLs, headers, tracking pixels or form values.
    hidden = {"script", "style", "head", "svg", "template", "noscript", "iframe", "object"}
    breaks = {"br", "p", "div", "tr", "li", "hr", "section", "h1", "h2", "h3"}

    def __init__(self):
        super().__init__()
        self.skip = None
        self.parts = []

    def handle_starttag(self, tag, attrs):
        if self.skip:
            return
        if tag in self.hidden:
            self.skip = tag
        elif tag in self.breaks:
            self.parts.append("\n")
        elif tag in ("td", "th"):
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if self.skip == tag:
            self.skip = None
        elif tag in self.breaks and not self.skip:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


def preview(body):
    if set(body) != {"kind", "content"} or body["kind"] not in ("email", "html"):
        raise ValueError()
    encoded = body["content"]
    if not isinstance(encoded, str) or len(encoded) > 2_800_000:
        raise ValueError()
    payload = base64.b64decode(encoded, validate=True)
    if not payload or len(payload) > 2 * 1024 * 1024:
        raise ValueError()
    html = body["kind"] == "html"
    if html:
        text = payload.decode("utf-8-sig")
    else:
        # Bound multipart fanout before constructing a MIME tree. Never recurse
        # into forwarded messages or treat arbitrary attachments as the body.
        if len(re.findall(rb"(?im)^(?:--|content-type:)", payload)) > 160:
            raise ValueError()
        mail = BytesParser(policy=policy.default).parsebytes(payload)
        if not mail.keys() or mail.get_content_maintype() == "message":
            raise ValueError()
        part = mail.get_body(preferencelist=("plain", "html"))
        if part is None or part.get_filename() or part.get_content_type() not in ("text/plain", "text/html"):
            raise ValueError()
        text = part.get_payload(decode=True).decode(part.get_content_charset() or "utf-8")
        html = part.get_content_type() == "text/html"
    if html:
        reader = TicketText()
        reader.feed(text)
        reader.close()
        text = "".join(reader.parts)
    lines = [" ".join(line.split()) for line in text.splitlines()]
    text = "\n".join(line for line in lines if line)
    if not text or "\0" in text or len(text) > 20000:
        raise ValueError()
    return {"text": text}

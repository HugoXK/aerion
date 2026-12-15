import socket
import unittest

from net_guard import (RateLimiter, UnsafeURLError, is_public_ip, resolve_public,
                       validate_allowed_url, validate_https_url, validate_redirect_chain)


def resolver_for(*addresses):
    def resolve(host, port, type=None):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port)) for address in addresses]
    return resolve


class AddressTests(unittest.TestCase):
    def test_public_addresses_are_allowed(self):
        for address in ("8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"):
            self.assertTrue(is_public_ip(address), address)

    def test_private_and_metadata_addresses_are_rejected(self):
        for address in ("127.0.0.1", "127.1.2.3", "10.1.2.3", "172.16.0.1", "192.168.1.1",
                        "169.254.169.254", "0.0.0.0", "224.0.0.1", "::1", "fc00::1", "fe80::1"):
            self.assertFalse(is_public_ip(address), address)

    def test_mixed_public_and_private_answers_fail_closed(self):
        with self.assertRaises(UnsafeURLError):
            resolve_public("rebind.example", resolver=resolver_for("8.8.8.8", "127.0.0.1"))

    def test_dns_failure_is_explicit(self):
        def broken(host, port, type=None):
            raise socket.gaierror("no such host")
        with self.assertRaises(UnsafeURLError):
            resolve_public("missing.example", resolver=broken)


class URLTests(unittest.TestCase):
    def test_public_https_url_is_accepted(self):
        url = "https://example.com/announcement?id=1"
        self.assertEqual(validate_https_url(url, resolver=resolver_for("93.184.216.34")), url)

    def test_loopback_and_metadata_literals_are_rejected(self):
        for url in ("https://127.0.0.1/a", "https://169.254.169.254/latest/meta-data",
                    "https://[::1]/a", "https://10.0.0.5/a"):
            with self.assertRaises(UnsafeURLError):
                validate_https_url(url, resolver=resolver_for("8.8.8.8"))

    def test_local_names_are_rejected_before_dns(self):
        for url in ("https://localhost/a", "https://api.internal/a", "https://printer.local/a"):
            with self.assertRaises(UnsafeURLError):
                validate_https_url(url, resolver=resolver_for("8.8.8.8"))

    def test_scheme_credentials_and_port_are_restricted(self):
        for url in ("http://example.com/a", "https://user:pass@example.com/a",
                    "https://example.com:8443/a", "ftp://example.com/a"):
            with self.assertRaises(UnsafeURLError):
                validate_https_url(url, resolver=resolver_for("93.184.216.34"))

    def test_resolved_private_host_is_rejected(self):
        with self.assertRaises(UnsafeURLError):
            validate_https_url("https://intranet.example/a", resolver=resolver_for("192.168.0.10"))

    def test_redirect_chain_revalidates_every_hop(self):
        chain = ["https://example.com/a", "https://cdn.example.net/b",
                 "https://127.0.0.1/internal"]
        with self.assertRaises(UnsafeURLError):
            validate_redirect_chain(chain, resolver=resolver_for("93.184.216.34"))

    def test_redirect_chain_accepts_public_hops(self):
        chain = ["https://example.com/a", "/b", "https://cdn.example.net/c"]
        self.assertEqual(validate_redirect_chain(chain, resolver=resolver_for("93.184.216.34")),
                         ["https://example.com/a", "https://example.com/b", "https://cdn.example.net/c"])

    def test_too_many_redirects_are_rejected(self):
        with self.assertRaises(UnsafeURLError):
            validate_redirect_chain(["https://example.com/%d" % index for index in range(7)],
                                    resolver=resolver_for("93.184.216.34"))


class AllowedURLTests(unittest.TestCase):
    HOSTS = ("github.com", "api.github.com")

    def test_allow_listed_hosts_are_accepted(self):
        for url in ("https://github.com/login/oauth/access_token", "https://api.github.com/user"):
            self.assertEqual(validate_allowed_url(url, self.HOSTS, resolver=resolver_for("140.82.121.6")), url)

    def test_host_match_ignores_case_and_one_trailing_dot(self):
        for url in ("https://GitHub.COM/login/oauth/access_token", "https://api.github.com./user"):
            self.assertEqual(validate_allowed_url(url, self.HOSTS, resolver=resolver_for("140.82.121.6")), url)

    def test_other_hosts_are_rejected_before_any_dns_lookup(self):
        asked = []

        def spy(host, port, type=None):
            asked.append(host)
            return resolver_for("8.8.8.8")(host, port, type)

        for url in ("https://github.com.evil.example/login/oauth/access_token",
                    "https://evil.example/user", "https://api.github.com@evil.example/user",
                    "https://raw.githubusercontent.com/user", "https://gist.github.com/user"):
            with self.assertRaises(UnsafeURLError):
                validate_allowed_url(url, self.HOSTS, resolver=spy)
        self.assertEqual(asked, [], "a host outside the allow-list must never reach the resolver")

    def test_credentials_scheme_and_port_still_apply(self):
        for url in ("http://github.com/login/oauth/access_token", "https://user:pass@api.github.com/user",
                    "https://api.github.com:8443/user", "https://github.com:abc/login/oauth/access_token",
                    "ftp://github.com/x", ""):
            with self.assertRaises(UnsafeURLError):
                validate_allowed_url(url, self.HOSTS, resolver=resolver_for("140.82.121.6"))

    def test_rebinding_and_private_answers_are_rejected(self):
        for addresses in (("140.82.121.6", "127.0.0.1"), ("192.168.0.10",), ("169.254.169.254",)):
            with self.assertRaises(UnsafeURLError):
                validate_allowed_url("https://api.github.com/user", self.HOSTS, resolver=resolver_for(*addresses))

    def test_an_empty_allow_list_allows_nothing(self):
        with self.assertRaises(UnsafeURLError):
            validate_allowed_url("https://api.github.com/user", (), resolver=resolver_for("140.82.121.6"))


class RateLimiterTests(unittest.TestCase):
    def test_window_expiry_and_limit(self):
        now = [0.0]
        limiter = RateLimiter(limit=2, window=10, clock=lambda: now[0])
        self.assertTrue(limiter.allow("127.0.0.1"))
        self.assertTrue(limiter.allow("127.0.0.1"))
        self.assertFalse(limiter.allow("127.0.0.1"))
        self.assertTrue(limiter.allow("127.0.0.2"))
        now[0] = 11.0
        self.assertTrue(limiter.allow("127.0.0.1"))


if __name__ == "__main__":
    unittest.main()

"""Pure-Python Ed25519 for signed passports.

The node runtime is stdlib-only, so signed passports use this small RFC 8032
implementation instead of the `cryptography` package. It covers the two
operations the node needs: signing with the traveller's device key and
verifying a peer's signature. Nothing here is a general-purpose crypto
library; it only exposes the Ed25519 primitives pinned by RFC 8032.
"""
import hashlib
import os

P = 2 ** 255 - 19
L = 2 ** 252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
I = pow(2, (P - 1) // 4, P)


def _inv(value):
    return pow(value, P - 2, P)


def _xrecover(y):
    xx = (y * y - 1) * _inv(D * y * y + 1) % P
    x = pow(xx, (P + 3) // 8, P)
    if (x * x - xx) % P != 0:
        x = x * I % P
    if x % 2 != 0:
        x = P - x
    return x


_BY = 4 * _inv(5) % P
_BX = _xrecover(_BY)
_BASE = (_BX, _BY, 1, _BX * _BY % P)
_IDENTITY = (0, 1, 1, 0)


def _add(left, right):
    a = (left[1] - left[0]) * (right[1] - right[0]) % P
    b = (left[1] + left[0]) * (right[1] + right[0]) % P
    c = 2 * left[3] * right[3] * D % P
    d = 2 * left[2] * right[2] % P
    e = b - a
    f = d - c
    g = d + c
    h = b + a
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _scalar_mult(point, scalar):
    result = _IDENTITY
    while scalar:
        if scalar & 1:
            result = _add(result, point)
        point = _add(point, point)
        scalar >>= 1
    return result


def _encode_point(point):
    zinv = _inv(point[2])
    x = point[0] * zinv % P
    y = point[1] * zinv % P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


def _decode_point(data):
    if not isinstance(data, (bytes, bytearray)) or len(data) != 32:
        raise ValueError("Ed25519 point must be 32 bytes")
    raw = int.from_bytes(data, "little")
    sign = raw >> 255
    y = raw & ((1 << 255) - 1)
    if y >= P:
        raise ValueError("Ed25519 point is not canonical")
    xx = (y * y - 1) * _inv(D * y * y + 1) % P
    x = pow(xx, (P + 3) // 8, P)
    if (x * x - xx) % P != 0:
        x = x * I % P
    if (x * x - xx) % P != 0:
        raise ValueError("Ed25519 point is not on the curve")
    if x & 1 != sign:
        x = P - x
    if x == 0 and sign:
        raise ValueError("Ed25519 point has a non-canonical sign")
    return (x, y, 1, x * y % P)


def _secret_scalar(seed):
    digest = hashlib.sha512(seed).digest()
    scalar = int.from_bytes(bytearray(digest[:32]), "little")
    scalar &= (1 << 254) - 8
    scalar |= 1 << 254
    return scalar, digest[32:]


def public_key(seed):
    """Return the 32-byte public key for a 32-byte device seed."""
    if not isinstance(seed, (bytes, bytearray)) or len(seed) != 32:
        raise ValueError("Ed25519 seed must be 32 bytes")
    scalar, _ = _secret_scalar(bytes(seed))
    return _encode_point(_scalar_mult(_BASE, scalar))


def generate_seed():
    return os.urandom(32)


def sign(seed, message):
    """Sign bytes with a 32-byte device seed and return 64 signature bytes."""
    if not isinstance(seed, (bytes, bytearray)) or len(seed) != 32:
        raise ValueError("Ed25519 seed must be 32 bytes")
    if not isinstance(message, (bytes, bytearray)):
        raise ValueError("Ed25519 message must be bytes")
    scalar, prefix = _secret_scalar(bytes(seed))
    public = _encode_point(_scalar_mult(_BASE, scalar))
    nonce = int.from_bytes(hashlib.sha512(prefix + bytes(message)).digest(), "little") % L
    r = _encode_point(_scalar_mult(_BASE, nonce))
    challenge = int.from_bytes(hashlib.sha512(r + public + bytes(message)).digest(), "little") % L
    s = (nonce + challenge * scalar) % L
    return r + s.to_bytes(32, "little")


def _is_small_order(point):
    # The eight torsion points satisfy 8*P = identity. Rejecting them rejects
    # identity-key/identity-R signatures (S=0) that otherwise verify any message.
    return _encode_point(_scalar_mult(point, 8)) == b"\x01" + b"\x00" * 31


def verify(public, message, signature):
    """Verify a 64-byte Ed25519 signature; return True only when valid."""
    if not isinstance(public, (bytes, bytearray)) or len(public) != 32:
        return False
    if not isinstance(signature, (bytes, bytearray)) or len(signature) != 64:
        return False
    if not isinstance(message, (bytes, bytearray)):
        return False
    try:
        a_point = _decode_point(bytes(public))
        r_point = _decode_point(bytes(signature[:32]))
    except ValueError:
        return False
    if _is_small_order(a_point) or _is_small_order(r_point):
        return False
    s = int.from_bytes(bytes(signature[32:]), "little")
    if s >= L:
        return False
    challenge = int.from_bytes(hashlib.sha512(bytes(signature[:32]) + bytes(public) + bytes(message)).digest(), "little") % L
    left = _scalar_mult(_BASE, s)
    right = _add(r_point, _scalar_mult(a_point, challenge))
    return _encode_point(left) == _encode_point(right)


def fingerprint(public):
    """The pin fingerprint of a public key: hex SHA-256 of its 32 raw bytes."""
    if not isinstance(public, (bytes, bytearray)) or len(public) != 32:
        raise ValueError("Ed25519 public key must be 32 bytes")
    return hashlib.sha256(bytes(public)).hexdigest()


def key_id(public):
    """Stable key id derived from the public-key fingerprint."""
    return "pk_" + fingerprint(public)[:32]


def _main(argv):
    if len(argv) < 3:
        raise SystemExit("usage: ed25519.py <generate|public|sign|verify> ...")
    mode = argv[1]
    if mode == "generate":
        seed = generate_seed()
        print(seed.hex())
        return
    if mode == "public":
        print(public_key(bytes.fromhex(argv[2])).hex())
        return
    if mode == "sign":
        seed = bytes.fromhex(argv[2])
        message = bytes.fromhex(argv[3]) if len(argv) > 3 else b""
        print(sign(seed, message).hex())
        return
    if mode == "verify":
        public = bytes.fromhex(argv[2])
        message = bytes.fromhex(argv[3]) if len(argv) > 3 else b""
        signature = bytes.fromhex(argv[4]) if len(argv) > 4 else b""
        print("ok" if verify(public, message, signature) else "bad")
        return
    raise SystemExit("unknown mode: %s" % mode)


if __name__ == "__main__":
    import sys
    _main(sys.argv)

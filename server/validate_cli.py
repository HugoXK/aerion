"""Validate an archive through the Python runtime. Used by differential tests."""
import json
import sys
from pathlib import Path

from schema_runtime import SchemaError, normalize_archive

ROOT = Path(__file__).resolve().parents[1]


def main(path):
    airports = {row[0]: row for row in json.loads((ROOT / "data/airports.json").read_text())}
    try:
        payload = json.loads(Path(path).read_text())
        archive = payload.get("archive", payload) if isinstance(payload, dict) else payload
        state = normalize_archive(archive, airports)
    except SchemaError as error:
        print(json.dumps({"ok": False, "code": error.code, "message": str(error)}, ensure_ascii=False))
        return 1
    except Exception as error:
        print(json.dumps({"ok": False, "code": "unexpected", "message": str(error)}, ensure_ascii=False))
        return 1
    print(json.dumps({"ok": True, "state": state}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: python3 server/validate_cli.py <archive.json>")
    raise SystemExit(main(sys.argv[1]))

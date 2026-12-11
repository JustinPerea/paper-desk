"""The bundle's file hashes, written by the validate stage into the folder only that stage can write.

usage: seal.py <paper folder> <extraction uid>
Walks <paper folder>/out by listing.py's rules (no link followed, every name matched, every entry owned by the
extraction uid, every file with one link), and hashes this stage's own validation_report.md and verdict.json in
check/ by the same rules (owned by this stage's uid), then writes check/bundle-hashes.json:
  {"ok": true, "out": {"<path>": {"bytes": n, "sha256": "<hex>"}}, "check": {"validation_report.md": {...},
   "verdict.json": {...}}}
or {"ok": false, "refused": "<reason>"} and exits 1. The server uses a file only when its listing and this manifest
name the same files and the bytes it reads hash to this entry.
"""
import json, os, sys

# listing.py sits beside this file, in the jail's own read-only folder; -I keeps that folder off sys.path
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import listing  # noqa: E402

CHECK_FILES = ("validation_report.md", "verdict.json")


def manifest(paper, extract_uid):
    try:
        out = listing.walk(os.path.join(paper, "out"), extract_uid, digest=True)
        own = {e["path"]: e for e in listing.walk(os.path.join(paper, "check"), os.getuid(), digest=True) if e["type"] == "f"}
        missing = [n for n in CHECK_FILES if n not in own]
        if missing:
            return {"ok": False, "refused": f"check/{missing[0]} is missing"}
        return {
            "ok": True,
            "out": {e["path"]: {"bytes": e["bytes"], "sha256": e["sha256"]} for e in out if e["type"] == "f"},
            "check": {n: {"bytes": own[n]["bytes"], "sha256": own[n]["sha256"]} for n in CHECK_FILES},
        }
    except listing.Refused as e:
        return {"ok": False, "refused": str(e)}
    except OSError as e:
        return {"ok": False, "refused": f"{type(e).__name__} errno {e.errno}"}


def main(argv):
    if len(argv) != 3 or not argv[2].isdigit():
        print("usage: seal.py <paper folder> <extraction uid>", file=sys.stderr)
        return 2
    result = manifest(argv[1], int(argv[2]))
    out = os.path.join(argv[1], "check", "bundle-hashes.json")
    tmp = out + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as fh:
        json.dump(result, fh, indent=1, sort_keys=True, ensure_ascii=True)
        fh.write("\n")
    os.replace(tmp, out)
    if not result["ok"]:
        print(f"seal: {result['refused']}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

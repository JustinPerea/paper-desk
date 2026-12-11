"""For test/figure-output.test.ts: how the harness reads backslash escapes in a figure file.
Reads JSON on stdin, {"transcriptions": [{"md": <figure file text>, "lines": [<printed line>, ...]}, ...]}, and prints
JSON: "escape_class", the characters c among code points 0 to 255 for which prose_rules' _ESCAPE reads backslash + c
as c; "shared", whether meaning.py imports that pattern rather than defining its own; "found", for each transcription, meaning.py's
figure-text verdict for each line ("verbatim", "in_order" or null). Usage: python3 -I -B figure_lines.py <harness dir>
"""
import json
import re
import sys
import types

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; figure_line_finder uses neither
sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import prose_rules  # noqa: E402

# re.compile caches patterns, so a copy in meaning.py with the same text would be the very object prose_rules holds.
# Before meaning.py loads, prose_rules' pattern is swapped for one that reads the same (a regex comment added) but
# that no other re.compile call returns; only an import binds meaning.py to it
_shared = re.compile(prose_rules._ESCAPE.pattern + "(?#imported by meaning.py)")
assert _shared is not prose_rules._ESCAPE
prose_rules._ESCAPE = _shared
import meaning  # noqa: E402

d = json.load(sys.stdin)
cls = [chr(c) for c in range(256) if prose_rules._ESCAPE.sub(r"\1", "\\" + chr(c)) == chr(c)]
found = []
for t in d.get("transcriptions", []):
    f = meaning.figure_line_finder(t["md"])
    found.append([f(line) for line in t["lines"]])
print(json.dumps({"escape_class": cls, "shared": meaning._ESCAPE is _shared, "found": found}))

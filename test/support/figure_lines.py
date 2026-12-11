"""For test/figure-output.test.ts: how the harness reads backslash escapes in a figure file.
Reads JSON on stdin, {"transcriptions": [{"md": <figure file text>, "lines": [<printed line>, ...]}, ...]}, and prints
JSON: "escape_class", the characters c among code points 0 to 255 for which meaning.py's own _MARKUP, the pattern its
figure-text check applies, reads backslash + c as c; "shared", whether meaning.py imports prose_rules' _ESCAPE rather
than defining its own; "markup_derived", whether _MARKUP is built from that imported pattern; "found", for each
transcription, meaning.py's figure-text verdict for each line ("verbatim", "in_order" or null).
Usage: python3 -I -B figure_lines.py <harness dir>
"""
import json
import re
import sys
import types

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; figure_line_finder uses neither
_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules.setdefault("pymupdf", types.SimpleNamespace(TOOLS=_TOOLS))
import prose_rules  # noqa: E402

# re.compile caches patterns, so a copy in meaning.py with the same text would be the very object prose_rules holds.
# Before meaning.py loads, prose_rules' pattern is swapped for one that reads the same (a regex comment added) but
# that no other re.compile call returns; only an import binds meaning.py to it
_shared = re.compile(prose_rules._ESCAPE.pattern + "(?#imported by meaning.py)")
assert _shared is not prose_rules._ESCAPE
prose_rules._ESCAPE = _shared
import meaning  # noqa: E402

d = json.load(sys.stdin)
cls = [chr(c) for c in range(256) if meaning._MARKUP.sub(lambda m: m.group(1) or "", "\\" + chr(c)) == chr(c)]
found = []
for t in d.get("transcriptions", []):
    f = meaning.figure_line_finder(t["md"])
    found.append([f(line) for line in t["lines"]])
print(json.dumps({"escape_class": cls, "shared": meaning._ESCAPE is _shared,
                  "markup_derived": meaning._MARKUP.pattern.startswith(_shared.pattern), "found": found}))

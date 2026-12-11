"""For test/figure-output.test.ts: how the harness reads backslash escapes in a figure file.
Reads JSON on stdin, {"transcriptions": [{"md": <figure file text>, "lines": [<printed line>, ...]}, ...]}, and prints
JSON: "escape_class", the characters c among code points 0 to 255 for which prose_rules' _ESCAPE reads backslash + c
as c; "shared", whether meaning.py uses that same pattern object; "found", for each transcription, meaning.py's
figure-text verdict for each line ("verbatim", "in_order" or null). Usage: python3 -I -B figure_lines.py <harness dir>
"""
import json
import sys
import types

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; figure_line_finder uses neither
sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import meaning  # noqa: E402
import prose_rules  # noqa: E402

d = json.load(sys.stdin)
cls = [chr(c) for c in range(256) if prose_rules._ESCAPE.sub(r"\1", "\\" + chr(c)) == chr(c)]
found = []
for t in d.get("transcriptions", []):
    f = meaning.figure_line_finder(t["md"])
    found.append([f(line) for line in t["lines"]])
print(json.dumps({"escape_class": cls, "shared": meaning._ESCAPE is prose_rules._ESCAPE, "found": found}))

"""For test/figure-output.test.ts: the table row meaning.py's points check reads for each name in a points file.
Reads JSON on stdin, {"md": <figure file text>, "names": [<point name>, ...]}, and prints JSON: for each name, the row
meaning.points_row finds (null for none). Usage: python3 -I -B figure_points.py <harness dir>
"""
import json
import sys
import types

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; points_row uses neither
_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules.setdefault("pymupdf", types.SimpleNamespace(TOOLS=_TOOLS))
import meaning  # noqa: E402

d = json.load(sys.stdin)
print(json.dumps([meaning.points_row(d["md"], n) for n in d["names"]]))

"""For test/figure-output.test.ts: how meaning.py's points check reads a figure file's rows and cells.
Reads JSON on stdin, {"md": <figure file text>, "names": [<point name>, ...], "cells": [<table row>, ...]}, and prints
JSON: "rows", for each name the row meaning.points_row finds (null for none), with the text read as meaning.py reads
the file (read_text: \r\n and \r become \n); "cells", meaning.points_cell of each row given; "space", the code points
Python's str.isspace() is true for. Usage: python3 -I -B figure_points.py <harness dir>
"""
import io
import json
import sys
import types

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; points_row uses neither
sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import meaning  # noqa: E402

d = json.load(sys.stdin)
tr = io.TextIOWrapper(io.BytesIO(d["md"].encode("utf-8")), encoding="utf-8").read()
print(json.dumps({
    "rows": [meaning.points_row(tr, n) for n in d["names"]],
    "cells": [meaning.points_cell(r) for r in d.get("cells", [])],
    "space": [c for c in range(0x110000) if chr(c).isspace()],
}))

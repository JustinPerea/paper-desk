"""Runs the vendored harness's table grid (harness/table_grid.py) on recorded cases, without PyMuPDF.

Usage: python3 -I -B table-grid.py <harness dir> <fixture json>. The fixture (test/support/table-grid-gen.py writes
it) holds cases, each a layout table dict ("t"), the page's words near it, its text lines' fonts and directions
("line_info", keyed "block,line"), its horizontal rules and "known": the words the paper prints that a line-end
hyphen in the table could join into. Cell lines are joined with assemble_pdf.join_lines, read from the harness's
source and run with "known" as the paper's word counts, so the test joins as the harness does. Prints JSON: each
case's rows (after merge_wrapped, as table_block writes them, with each cell's lines joined by a space) and column
starts, and for a case with "lines", what join_lines makes of each list of lines.
"""
import ast
import json
import re
import sys
from collections import Counter

sys.path.insert(0, sys.argv[1])
import table_grid  # noqa: E402

src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
join_src = next(n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name == "join_lines")
fx = json.load(open(sys.argv[2], encoding="utf-8"))
out = {}
for c in fx["cases"]:
    ns = {"re": re, "all_words": Counter(c["known"])}
    exec(compile(ast.Module(body=[join_src], type_ignores=[]), "assemble_pdf.py", "exec"), ns)
    join = ns["join_lines"]
    words = [tuple(w) for w in c["words"]]
    info = {tuple(int(x) for x in k.split(",")): v for k, v in c["line_info"].items()}
    rows, starts = table_grid.grid(c["t"], words, join, info, [tuple(r) for r in c["rules"]])
    width = max((len(r) for r in rows), default=0)
    rows = table_grid.merge_wrapped([[" ".join((x or "").split()) for x in r] + [""] * (width - len(r)) for r in rows])
    out[c["name"]] = {"rows": rows, "starts": [round(s, 1) for s in starts or []],
                      **({"joined": [join(ls) for ls in c["lines"]]} if c.get("lines") else {})}
print(json.dumps(out, ensure_ascii=False))

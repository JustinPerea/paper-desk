"""The PDF route's handling of a box the layout model labels page-header or page-footer and furniture.py says is not
page furniture (assemble_pdf.returned_class, join_footnote_pieces), loaded from assemble_pdf.py without running it.
usage: furniture-writer.py <harness dir> <request JSON on stdin>; prints JSON.
  classes: [[text, label], ...]                     -> returned_class(text, label) for each
  pieces:  [[page, x0, y0, cls, returned, lines], ...] -> the items join_footnote_pieces keeps, as [cls, lines]"""
import ast, json, re, sys
from types import SimpleNamespace

src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
WANT = {"returned_class", "join_footnote_pieces", "EQ_TAG", "NUMBERED_HEADING"}
A = {"re": re}
exec(compile(ast.Module(body=[n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in WANT
                              or isinstance(n, ast.Assign) and any(getattr(x, "id", None) in WANT for x in n.targets)],
                        type_ignores=[]), "assemble_pdf.py", "exec"), A)
req = json.load(sys.stdin)
out = {"classes": [A["returned_class"](t, label) for t, label in req.get("classes", [])]}
items = [{"page": p, "rect": SimpleNamespace(x0=x0, y0=y0), "cls": cls, "lines": lines, **({"returned": r} if r else {})}
         for p, x0, y0, cls, r, lines in req.get("pieces", [])]
kept, _ = A["join_footnote_pieces"](items, lambda p: 306)
out["pieces"] = [[it["cls"], it["lines"]] for it in kept]
print(json.dumps(out, ensure_ascii=False))

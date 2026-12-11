"""assemble_pdf.line_spans, loaded from assemble_pdf.py without running it, on a page given as JSON on stdin:
  raw:   [[text, [x0, y0, x1, y1]], ...]   the PDF's own spans (what raw_spans reads with pdftext.text_dict)
  lines: [[text, [x0, y0, x1, y1]], ...]   the layout model's lines, each one span, in the order line_spans meets them
usage: line-spans.py <harness dir>; prints [[source, text], ...] per line: "pdf" when line_spans took the PDF's spans,
"layout" when it kept the layout model's."""
import ast, json, sys, unicodedata
from collections import Counter
from types import SimpleNamespace

sys.path.insert(0, sys.argv[1])
import pdftext


class Rect(tuple):
    """What line_spans uses of pymupdf.Rect: a box plus (dx0, dy0, dx1, dy1), and whether it holds a point (x0 <= x < x1,
    y0 <= y < y1, as PyMuPDF counts)."""
    def __new__(cls, b):
        return super().__new__(cls, tuple(b))

    def __add__(self, d):
        return Rect(a + b for a, b in zip(self, d))

    def contains(self, p):
        return self[0] <= p[0] < self[2] and self[1] <= p[1] < self[3]


pymupdf = SimpleNamespace(Rect=Rect, Point=lambda x, y: (x, y))

src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
WANT = {"line_spans", "fold_accents", "_PLAIN_CAPS"}
req = json.load(sys.stdin)
RAW = [{"text": t, "bbox": tuple(b), "used": False} for t, b in req["raw"]]
A = {"unicodedata": unicodedata, "Counter": Counter, "pymupdf": pymupdf, "ACCENTS": pdftext.ACCENTS,
     "CALLIGRAPHIC": pdftext.CALLIGRAPHIC, "DOUBLE_STRUCK": pdftext.DOUBLE_STRUCK, "_line_cache": {},
     "raw_spans": lambda pno: RAW}
exec(compile(ast.Module(body=[n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in WANT
                              or isinstance(n, ast.Assign) and any(getattr(x, "id", None) in WANT for x in n.targets)],
                        type_ignores=[]), "assemble_pdf.py", "exec"), A)
out = []
for t, b in req["lines"]:
    l = {"bbox": tuple(b), "spans": [{"text": t, "bbox": tuple(b), "layout": True}]}
    sp = A["line_spans"](l, 0)
    out.append(["layout" if any(s.get("layout") for s in sp) else "pdf", "".join(s["text"] for s in sp)])
print(json.dumps(out, ensure_ascii=False))

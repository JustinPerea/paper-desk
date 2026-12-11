"""Runs assemble_pdf.numbered_headings, which finds section headings the layout model labelled list-item or text, and
assemble_pdf.indented_headings, which finds section-header blocks that are lines of an indented passage, on made-up
pages.

Usage: python3 -I -B heading-cases.py <harness dir>, with a JSON object on stdin:
  papers: [[{cls, text, page?, x?, x1?, lines?, spans: [[text, font, size, x0?, x1?], ...], owned?}, ...]]   one
          paper's blocks in reading order; lines defaults to [text], x (the block's left edge) to 70.9, x1 (its right
          edge) to x + 220, and a span without x0 and x1 starts where the span before it ends (the first at x) and is
          half its size wide per character
Prints {"promoted": [[text, ...]], "demoted": [[text, ...]]}: per paper, the blocks numbered_headings would make
headings and the ones indented_headings would make text. The functions are
read from assemble_pdf.py's source (ast), as assemble_pdf.py is a script that opens a paper when imported; the
layout model's line_spans is stood in for by one that returns the block's spans. None of it needs PyMuPDF.
"""
import ast, json, re, sys, types
from collections import Counter

sys.modules.setdefault("pymupdf", types.SimpleNamespace())
sys.path.insert(0, sys.argv[1])
import hyphenation as hy

req = json.load(sys.stdin)
src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
WANT = {"join_lines", "sec_number", "_next_part", "follows", "_spans", "_style", "span_style", "body_style",
        "contents_line", "numbered_headings", "column_ends", "indented_headings", "SECNUM", "TOC_LEADERS", "REFHEAD"}
A = {"re": re, "Counter": Counter, "hyphenation": hy, "EVIDENCE": hy.Evidence(), "line_spans": lambda l, pno: l["spans"]}
exec(compile(ast.Module(body=[n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in WANT
                              or isinstance(n, ast.Assign) and any(getattr(t, "id", None) in WANT for t in n.targets)],
                        type_ignores=[]), "assemble_pdf.py", "exec"), A)
missing = WANT - set(A)
assert not missing, f"not found in assemble_pdf.py: {sorted(missing)}"

def spans(b):
    out, x = [], b.get("x", 70.9)
    for t, f, z, *at in b["spans"]:
        x0, x1 = at if at else (x, x + len(t) * z / 2)
        out.append({"text": t, "font": f, "size": z, "bbox": [x0, 0, x1, z]})
        x = x1
    return out


out, demoted = [], []
for paper in req.get("papers", []):
    items = [{"cls": b["cls"], "page": b.get("page", 1), "lines": b.get("lines", [b["text"]]),
              "rect": types.SimpleNamespace(x0=b.get("x", 70.9), x1=b.get("x1", b.get("x", 70.9) + 220)),
              **({"owned": True} if b.get("owned") else {}),
              "box": types.SimpleNamespace(textlines=[{"spans": spans(b)}])}
             for b in paper]
    ids = A["numbered_headings"](items)
    out.append([" ".join(it["lines"]) for it in items if id(it) in ids])
    low = A["indented_headings"](items)
    demoted.append([" ".join(it["lines"]) for it in items if id(it) in low])
print(json.dumps({"promoted": out, "demoted": demoted}, ensure_ascii=False))

"""The PDF route's reading of displays in real PDFs: eqlayout's layout of each box, the box's glyph string, and the
glyph check of renderings against it.

Usage: <the harness's Python> -I -B display-pdf.py <harness dir> <request json>. The request is a list of
{"pdf": path, "page": 1-based, "box": [x0, y0, x1, y1], "renderings": [text, ...]}. Prints a JSON list, one entry per
request: {"layout", "glyphs", "checks": [[ok, missing, extra] for the layout, then for each rendering]}. The glyph
string is built as assemble_pdf builds it: the text lines of pdftext.text_dict(accents=True) more than half inside the
box (grown by a point), each span cleaned of cmex codes. It needs PyMuPDF, so it runs with the harness's interpreter.
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import pymupdf  # noqa: E402
import eqlayout  # noqa: E402
import meaning  # noqa: E402
import pdftext  # noqa: E402

out = []
for req in json.loads(sys.argv[2]):
    page = pymupdf.open(req["pdf"])[req["page"] - 1]
    rect = pymupdf.Rect(*req["box"])
    box = rect + (-1, -1, 1, 1)
    lines = [l for b in pdftext.text_dict(page, accents=True, respace=False)["blocks"] for l in b.get("lines", [])
             if (pymupdf.Rect(l["bbox"]) & box).get_area() > 0.5 * pymupdf.Rect(l["bbox"]).get_area()]
    glyphs = " ".join(" ".join("".join(eqlayout.cmex_clean(s["text"], s["font"]) for s in l["spans"])
                               for l in lines).split())
    layout = eqlayout.layout(page, rect)
    out.append({"layout": layout, "glyphs": glyphs,
                "checks": [list(meaning.glyph_check(r, glyphs)) for r in (layout, *req.get("renderings", []))]})
print(json.dumps(out, ensure_ascii=False))

"""Characters in equations, on both routes, from the vendored harness without PyMuPDF.

Usage: python3 -I -B equation-chars.py <harness dir>. Prints JSON:
  pdf_sum_sigma  eqlayout's layout of a display printing a cmex sum (code "X") and a covariance Σ (CMR10)
  pdf_glyphs     the same glyphs as assemble_pdf's glyph string maps them (cmex_text with the big operators)
  tex_sum_sigma  texmath.tex_to_text of the same formula in LaTeX
  pdf_log_sum    eqlayout's layout of "log ∑_y x" with a thin space before the sum
  pdf_macron     eqlayout's layout of a display printing ¯ over c (two spans, the bar first, as TeX writes \\bar{c})
  text_macron    pdftext.text_dict(accents=True) of that line: the spans' texts
The stand-ins below are the few PyMuPDF types eqlayout.atoms_of uses.
"""
import json, sys, types


class Rect:
    def __init__(self, *a):
        self.x0, self.y0, self.x1, self.y1 = a[0] if len(a) == 1 else a

    def intersect(self, o):
        return Rect(max(self.x0, o.x0), max(self.y0, o.y0), min(self.x1, o.x1), min(self.y1, o.y1))

    def get_area(self):
        return max(0.0, self.x1 - self.x0) * max(0.0, self.y1 - self.y0)

    def contains(self, p):
        return self.x0 <= p.x <= self.x1 and self.y0 <= p.y <= self.y1


class Point:
    def __init__(self, x, y):
        self.x, self.y = x, y


class Page:
    def __init__(self, blocks):
        self.blocks = blocks

    def get_text(self, kind, clip=None):
        assert kind == "rawdict"
        return {"blocks": json.loads(json.dumps(self.blocks))}


_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules["pymupdf"] = types.SimpleNamespace(Rect=Rect, Point=Point, TOOLS=_TOOLS)
sys.path.insert(0, sys.argv[1])
import eqlayout, pdftext, texmath  # noqa: E402


def span(font, size, chars, base):
    """chars: (text, x0, x1) at one baseline; boxes run from 0.8 size above it to 0.2 below."""
    return {"font": font, "size": size, "flags": 0,
            "chars": [{"c": c, "bbox": (x0, base - 0.8 * size, x1, base + 0.2 * size), "origin": (x0, base)}
                      for c, x0, x1 in chars]}


def page(*spans):
    return Page([{"lines": [{"spans": list(spans), "bbox": (0, 0, 200, 40)}]}])


# ∑_i Σ_{ii} x_i: the display sum from cmex10, its limit i below it, then a covariance entry Σ_{ii} and x_i
sum_sigma = page(
    span("CMEX10", 10.9, [("X", 10, 25)], 24),
    span("CMMI8", 8, [("i", 15, 18)], 33),
    span("CMR10", 10.9, [("Σ", 27, 35)], 20),
    span("CMMI8", 8, [("i", 35, 38), ("i", 38, 41)], 22),
    span("CMMI10", 10.9, [("x", 42, 48)], 20),
    span("CMMI8", 8, [("i", 48, 51)], 22),
)
# c-bar_W: the bar (CMR10) drawn over the c (CMMI10), from 2611.33402v1's Eq. (1)
macron = page(
    span("CMR10", 10.9, [("¯", 431.2, 436.6)], 474.1),
    span("CMMI10", 10.9, [("c", 430.9, 435.6)], 474.1),
    span("CMSY8", 8, [("W", 435.6, 444.0)], 475.9),
)
# log ∑_y: TeX's thin space after \log (the text layer prints a space) is narrower than eqlayout's gap test
log_sum = page(
    span("CMR10", 10, [("l", 10, 12.8), ("o", 12.8, 17.8), ("g", 17.8, 22.8), (" ", 22.8, 24.4)], 20),
    span("CMEX10", 10, [("P", 24.4, 34.4)], 20),
    span("CMMI7", 7, [("y", 27.6, 31.2)], 25),
    span("CMMI10", 10, [("x", 35.0, 40.7)], 20),
)
area = Rect(0, 0, 600, 600)
atoms = eqlayout.atoms_of(sum_sigma, area, eqlayout.cmex_clean)
out = {
    "pdf_sum_sigma": eqlayout.group(atoms, []),
    "pdf_glyphs": " ".join(eqlayout.cmex_text("".join(c["c"] for c in s["chars"]), s["font"])
                           for s in sum_sigma.blocks[0]["lines"][0]["spans"]),
    "tex_sum_sigma": texmath.tex_to_text(r"\sum_{i} \Sigma_{ii} x_i"),
    "pdf_log_sum": eqlayout.group(eqlayout.atoms_of(log_sum, area, eqlayout.cmex_clean), []),
    "pdf_macron": eqlayout.group(eqlayout.atoms_of(macron, area, eqlayout.cmex_clean), []),
    "text_macron": [s["text"] for b in pdftext.text_dict(macron, accents=True)["blocks"]
                    for l in b["lines"] for s in l["spans"]],
    "text_macron_raw": [s["text"] for b in pdftext.text_dict(macron)["blocks"] for l in b["lines"] for s in l["spans"]],
}
print(json.dumps(out, ensure_ascii=False))

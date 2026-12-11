"""Characters in equations, on both routes, from the vendored harness without PyMuPDF.

Usage: python3 -I -B equation-chars.py <harness dir>. Prints JSON:
  pdf_sum_sigma  eqlayout's layout of a display printing a cmex sum (code "X") and a covariance Σ (CMR10)
  pdf_glyphs     the same glyphs as assemble_pdf's glyph string maps them (cmex_text with the big operators)
  tex_sum_sigma  texmath.tex_to_text of the same formula in LaTeX
  pdf_log_sum    eqlayout's layout of "log ∑_y x" with a thin space before the sum
  pdf_macron     eqlayout's layout of a display printing ¯ over c (two spans, the bar first, as TeX writes \\bar{c})
  text_macron    pdftext.text_dict(accents=True) of that line: the spans' texts
  pdf_alphabets  eqlayout's layout of a display printing E in msbm and D, L in cmsy (𝔼_{x∼𝒟}[ℒ])
  tex_alphabets  texmath.tex_to_text of the same formula in LaTeX (\\mathbb, \\mathcal), and tex_vs_pdf, the glyph
                 check of that rendering against the PDF's layout: [ok, missing, extra]
  glyph_alphabets  meaning.glyph_check of renderings against printed glyphs: [rendering, printed, ok, missing]
  spacing        eqlayout's layout of displays whose upright letters the text layer prints with or without a space
                 between them: "log Z(x)" (2305.18290's), a word split over two text-layer lines, two spans with no
                 space, a limit under "lim" before a printed space, and a denominator holding spaces
The stand-ins below are the few PyMuPDF types eqlayout.atoms_of uses.
"""
import json, sys, types


class Rect:
    def __init__(self, *a):
        a = a[0] if len(a) == 1 else a
        self.x0, self.y0, self.x1, self.y1 = (a.x0, a.y0, a.x1, a.y1) if isinstance(a, Rect) else a

    def __add__(self, d):
        return Rect(self.x0 + d[0], self.y0 + d[1], self.x1 + d[2], self.y1 + d[3])

    # older harness copies (before eqlayout read through pdftext.as_printed) call these; in place, as PyMuPDF's is
    def intersect(self, o):
        self.x0, self.y0, self.x1, self.y1 = max(self.x0, o.x0), max(self.y0, o.y0), min(self.x1, o.x1), min(self.y1, o.y1)
        return self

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


sys.modules["pymupdf"] = types.SimpleNamespace(Rect=Rect, Point=Point)
sys.path.insert(0, sys.argv[1])
import eqlayout, meaning, pdftext, texmath  # noqa: E402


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
# 𝔼_{x∼𝒟}[ℒ]: TeX's msbm and cmsy fonts hold the double-struck and calligraphic capitals in the A-Z slots
alphabets = page(
    span("MSBM10", 10, [("E", 10, 17)], 20),
    span("CMMI7", 7, [("x", 17, 21)], 22.5),
    span("CMSY7", 7, [("∼", 21, 27), ("D", 27, 32)], 22.5),
    span("CMR10", 10, [("[", 33, 36)], 20),
    span("CMSY10", 10, [("L", 36, 43)], 20),
    span("CMR10", 10, [("]", 43, 46)], 20),
)
# log ∑_y: TeX's thin space after \log (the text layer prints a space) is narrower than eqlayout's gap test
log_sum = page(
    span("CMR10", 10, [("l", 10, 12.8), ("o", 12.8, 17.8), ("g", 17.8, 22.8), (" ", 22.8, 24.4)], 20),
    span("CMEX10", 10, [("P", 24.4, 34.4)], 20),
    span("CMMI7", 7, [("y", 27.6, 31.2)], 25),
    span("CMMI10", 10, [("x", 35.0, 40.7)], 20),
)
# log Z(x), as 2305.18290 prints it: "log" in CMR10, then a span in CMMI10 that opens with the space before Z
log_z = page(
    span("CMR10", 10, [("l", 10, 12.7), ("o", 12.7, 17.7), ("g", 17.7, 22.7)], 20),
    span("CMMI10", 10, [(" ", 22.7, 24.5), ("Z", 24.5, 31.3)], 20),
    span("CMR10", 10, [("(", 31.9, 35.8)], 20),
    span("CMMI10", 10, [("x", 35.8, 41.5)], 20),
    span("CMR10", 10, [(")", 41.5, 45.4)], 20),
)
# exp(x) with "ex" and "p" on two text-layer lines: a line start is not a printed space
split_word = Page([{"lines": [
    {"spans": [span("CMR10", 10, [("e", 10, 14.4), ("x", 14.4, 19.7)], 20)], "bbox": (10, 12, 19.7, 22)},
    {"spans": [span("CMR10", 10, [("p", 19.7, 25.2)], 20), span("CMR10", 10, [("(", 25.6, 29.5)], 20),
               span("CMMI10", 10, [("x", 29.5, 35.2)], 20), span("CMR10", 10, [(")", 35.2, 39.1)], 20)],
     "bbox": (19.7, 12, 39.1, 22)}]}])
# softmax in two spans with no space between them
no_space = page(span("CMR10", 10, [("s", 10, 13.9), ("o", 13.9, 18.9), ("f", 18.9, 21.9), ("t", 21.9, 25.8)], 20),
                span("CMR10", 10, [("m", 25.8, 34.1), ("a", 34.1, 39.1), ("x", 39.1, 44.4)], 20))
# lim_{ε→1} u(C), as 2611.34234 prints it: the limit under "lim", then a space and u
lim = page(
    span("CMR10", 10, [("l", 10, 12.8), ("i", 12.8, 15.6), ("m", 15.6, 23.9)], 20),
    span("CMMI7", 7, [("ε", 11, 14.5)], 29), span("CMSY7", 7, [("→", 14.5, 21)], 29), span("CMR7", 7, [("1", 21, 23.5)], 29),
    span("CMMI10", 10, [(" ", 23.9, 25.6), ("u", 25.6, 31.3)], 20),
    span("CMR10", 10, [("(", 31.3, 35.2)], 20),
    span("CMMI10", 10, [("C", 35.2, 42.3)], 20),
    span("CMR10", 10, [(")", 42.3, 46.2)], 20),
)
# 1 over "d log P": spaces in a denominator make it a group, written in parentheses
frac = page(
    span("CMR10", 10, [("1", 22, 27)], 16),
    span("CMR10", 10, [("d", 10, 15.5), (" ", 15.5, 17.2), ("l", 17.2, 20), ("o", 20, 25), ("g", 25, 30), (" ", 30, 31.7)], 29),
    span("CMMI10", 10, [("P", 31.7, 39.5)], 29),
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
    "pdf_alphabets": eqlayout.group(eqlayout.atoms_of(alphabets, area, eqlayout.cmex_clean), []),
    "tex_alphabets": texmath.tex_to_text(r"\mathbb{E}_{x\sim\mathcal{D}}[\mathcal{L}]"),
    "tex_vs_pdf": meaning.glyph_check(texmath.tex_to_text(r"\mathbb{E}_{x\sim\mathcal{D}}[\mathcal{L}]"),
                                      eqlayout.group(eqlayout.atoms_of(alphabets, area, eqlayout.cmex_clean), [])),
    "glyph_alphabets": [[r, g, *meaning.glyph_check(r, g)[:2]] for r, g in (
        ("D = {x}", "𝒟 = {x}"), ("E_x[L]", "𝔼x[ℒ]"), ("R^d", "ℝ𝑑"),     # the plain letter where the PDF prints another
        ("𝔼_x[ℒ]", "𝔼x[ℒ]"), ("s + t", "𝑠 + 𝑡"), ("𝓓", "𝒟"))],          # the same letter; math italic; bold script
    "spacing": {k: eqlayout.group(eqlayout.atoms_of(pg, area, eqlayout.cmex_clean), bars) for k, pg, bars in (
        ("log_z", log_z, []), ("split_word", split_word, []), ("no_space", no_space, []), ("lim", lim, []),
        ("frac", frac, [(10, 39.5, 20)]))},
}
print(json.dumps(out, ensure_ascii=False))

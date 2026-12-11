"""Runs the vendored harness's equation layout on recorded glyphs, without PyMuPDF.

Usage: python3 -I -B cmex-layout.py <harness dir> <fixture json>. Prints JSON: the cmex big-operator table, each
equation's layout, and meaning.glyph_check of the expected rendering against the glyphs the PDF prints. The fixture
holds PyMuPDF's rawdict glyphs inside each display's box and the display's fraction bars, so only the few PyMuPDF
geometry types atoms_of uses are stood in for here.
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
    """The recorded glyphs are already the ones PyMuPDF's clip to the display's box keeps, so any clip gives them all.
    Each call returns a fresh copy, as PyMuPDF does (atoms_of changes what it reads)."""
    def __init__(self, blocks):
        self.blocks = blocks

    def get_text(self, kind, clip=None):
        assert kind == "rawdict"
        return json.loads(json.dumps({"blocks": self.blocks}))


sys.modules["pymupdf"] = types.SimpleNamespace(Rect=Rect, Point=Point)
sys.path.insert(0, sys.argv[1])
import eqlayout, meaning  # noqa: E402

# Older harness copies (main before this change) have neither name: fall back to what they did, so a test run
# against one fails on the output itself, not on a missing attribute.
big_ops = getattr(eqlayout, "CMEX_BIG_OPS", {"P": "Σ", "Q": "Π", "Z": "∫"})
cmex_text = getattr(eqlayout, "cmex_text", lambda t, font: t)

fixture = json.load(open(sys.argv[2], encoding="utf-8"))
out = {"big_ops": big_ops, "equations": [], "two_sums": eqlayout.cmex_clean("XX", "CMEX10"),
       "clean": {f: eqlayout.cmex_clean("X", f) for f in ("CMEX10", "LMMathExtension10-Regular", "CMR10", "LMRoman10-Regular")},
       "big_delims": "".join(eqlayout.cmex_clean(c, "CMEX10") for c in "hijklmno")}
for e in fixture["equations"]:
    page, rect = Page(e["blocks"]), Rect(*e["rect"])
    atoms = eqlayout.atoms_of(page, rect, eqlayout.cmex_clean)
    raw = " ".join(a["t"] for a in eqlayout.atoms_of(page, rect))
    out["equations"].append({"number": e["number"], "layout": eqlayout.group(atoms, [tuple(b) for b in e["bars"]]),
                             "raw": raw})
# glyph text as assemble_pdf.clean_text gives it: a cmex code mapped by font, a letter in any other font left alone
cmex = (("Σ_{i} x_i", ("X", "CMEX10"), " i x i"), ("Σ_{i} x_i", ("P", "CMEX10"), " i x i"),
        ("∫ f", ("R", "LMMathExtension10-Regular"), " f"), ("Π_{k} a", ("Y", "CMEX10"), " k a"))
out["glyph_check_cmex"] = [meaning.glyph_check(r, cmex_text(*g) + rest) for r, g, rest in cmex]
out["glyph_check_roman"] = [meaning.glyph_check(r, cmex_text(g[0], "CMMI10") + rest) for r, g, rest in cmex]
# a display ⨁ (code M): a rendering that keeps it passes, one that drops it fails, and so does dropping any operator
oplus = cmex_text("M", "CMEX10") + " k V k"
out["oplus"] = [meaning.glyph_check("⨁_{k} V_k", oplus)[0], meaning.glyph_check("{}_{k} V_k", oplus)[0]]
out["dropped"] = {c: meaning.glyph_check("x", cmex_text(c, "CMEX10") + " x")[0] for c in big_ops}
print(json.dumps(out, ensure_ascii=False))

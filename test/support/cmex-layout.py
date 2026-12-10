"""Runs the vendored harness's equation layout on recorded glyphs, without PyMuPDF.

Usage: python3 -I -B cmex-layout.py <harness dir> <fixture json>. Prints JSON: the cmex big-operator table, each
equation's layout, and meaning.glyph_check of the expected rendering against the glyphs the PDF prints. The fixture
holds PyMuPDF's rawdict glyphs inside each display's box and the display's fraction bars, so only the few PyMuPDF
geometry types atoms_of uses are stood in for here.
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
        return {"blocks": self.blocks}


sys.modules["pymupdf"] = types.SimpleNamespace(Rect=Rect, Point=Point)
sys.path.insert(0, sys.argv[1])
import eqlayout, meaning  # noqa: E402

fixture = json.load(open(sys.argv[2], encoding="utf-8"))
out = {"big_ops": eqlayout.CMEX_BIG_OPS, "equations": [],
       "clean": {f: eqlayout.cmex_clean("X", f) for f in ("CMEX10", "LMMathExtension10-Regular", "CMR10", "LMRoman10-Regular")},
       "big_delims": "".join(eqlayout.cmex_clean(c, "CMEX10") for c in "hijklmno")}
for e in fixture["equations"]:
    page, rect = Page(e["blocks"]), Rect(*e["rect"])
    atoms = eqlayout.atoms_of(page, rect, eqlayout.cmex_clean)
    raw = " ".join(a["t"] for a in eqlayout.atoms_of(page, rect))
    out["equations"].append({"number": e["number"], "layout": eqlayout.group(atoms, [tuple(b) for b in e["bars"]]),
                             "raw": raw})
out["glyph_check"] = [meaning.glyph_check(r, g) for r, g in (("Σ_{i} x_i", "X i x i"), ("Σ_{i} x_i", "P i x i"),
                                                              ("∫ f", "Z f"), ("Π_{k} a", "Y k a"))]
print(json.dumps(out, ensure_ascii=False))

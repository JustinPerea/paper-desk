"""Which neighbouring letters eqlayout joins into one word, on invented display pages.

Usage: python3 -I -B operator-words.py <harness dir>. Draws each case with PyMuPDF's standard fonts (Times-Roman,
Times-Italic, Helvetica, Helvetica-Oblique), each letter run where the case puts it, and prints JSON: per case the
layout eqlayout.layout gives and whether the text layer marks each font italic.
"""
import json, pathlib, sys

H = pathlib.Path(sys.argv[1]).resolve()
sys.path.insert(0, str(H))
import pymupdf  # noqa: E402
import eqlayout  # noqa: E402

FS = 10.0                       # the display's size
BASE = 100.0
ROMAN, ITALIC, SANS, OBLIQUE = "tiro", "tiit", "helv", "heit"


def width(t, font, size=FS):
    return pymupdf.get_text_length(t, fontname=font, fontsize=size)


def display(runs, under=None):
    """runs: [(text, font, gap before it in sizes)], on one baseline from x 50. under: (text, index of the run it sits
    under, or a pair of indices it is centred under), at 0.7 of the size, 0.5 size below the baseline. Returns the
    layout."""
    doc = pymupdf.open()
    pg = doc.new_page(width=300, height=200)
    x, spans = 50.0, []
    for t, font, gap in runs:
        x += gap * FS
        pg.insert_text((x, BASE), t, fontname=font, fontsize=FS)
        spans.append((x, x + width(t, font)))
        x += width(t, font)
    if under:
        t, at = under
        a, b = (spans[at][0], spans[at][1]) if isinstance(at, int) else (spans[at[0]][0], spans[at[1]][1])
        w = width(t, ITALIC, 0.7 * FS)
        pg.insert_text(((a + b) / 2 - w / 2, BASE + 0.5 * FS + 0.7 * FS * 0.7), t, fontname=ITALIC, fontsize=0.7 * FS)
    return eqlayout.layout(pg, pymupdf.Rect(40, BASE - 2 * FS, x + 10, BASE + 2 * FS))


def italic_flags():
    doc = pymupdf.open()
    pg = doc.new_page()
    for k, f in enumerate((ROMAN, ITALIC, SANS, OBLIQUE)):
        pg.insert_text((50, 50 + 20 * k), "x", fontname=f, fontsize=FS)
    return [bool(s["flags"] & pymupdf.TEXT_FONT_ITALIC) for b in pg.get_text("dict")["blocks"] for l in b["lines"] for s in l["spans"]]


THIN = 1 / 6                    # TeX's thin space after an operator name, in sizes: under the 0.2 of the joining rule
out = {
    "italic flags": italic_flags(),
    # 2611.33402v1's (3): an upright max, its limit i under it, then an italic d a thin space later
    "max_i d": display([("max", ROMAN, 0), ("d", ITALIC, THIN)], ("i", 0)),
    "lim_n u": display([("lim", ROMAN, 0), ("u", ITALIC, THIN)], ("n", 0)),
    # the same letters, all upright: one word, as before (the gap is under 0.2 of the size)
    "max d upright": display([("max", ROMAN, 0), ("d", ROMAN, THIN)], ("i", 0)),
    # an upright word whose ff comes from a second upright font: still one word, its limit under the whole of it
    "diff, ff from another font": display([("di", ROMAN, 0), ("ff", SANS, 0), ("x", ROMAN, 0)], ("t", (0, 2))),
    # two italic fonts: one word
    "two italic fonts": display([("ab", ITALIC, 0), ("c", OBLIQUE, 0)], ("k", (0, 1))),
}
print(json.dumps(out, ensure_ascii=False, indent=1))

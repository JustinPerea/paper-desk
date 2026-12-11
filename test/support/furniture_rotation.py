"""Cases for test/verifier-references.test.ts: the furniture rules, the footnote marks and page 1's venue lines on one
synthetic paper (made here with PyMuPDF, invented text) with its pages turned by /Rotate 0, 90, 180 or 270, every page
or only pages 3 and 4 (as a package that sets single pages landscape does). Each verdict must be the same at all of
them: the text boxes are on the unrotated page whatever /Rotate says.
Usage: <harness python> furniture_rotation.py <harness dir>. Prints JSON {variant: verdicts}.

The paper: six US Letter pages, a running head on pages 2-6, a page number at each foot, a sentence printed on pages 5
and 6 at 73% of the page height, a note with its number set apart under a footnote rule on page 3 and one in the
bottom band on page 4, and on page 1 a copyright line at the foot and a line at 63% of the height.
"""
import json
import sys
import tempfile

sys.path.insert(0, sys.argv[1])
import pymupdf  # noqa: E402
import furniture  # noqa: E402
from pdftext import footnote_marks  # noqa: E402
from views import venue_lines  # noqa: E402

HEAD = "Widget Letters"
LOW = "We restate the main result for each widget list here."
BODY = ("Each volunteer sorted the widget lists by adjacent swaps and counted the merges they needed, "
        "then the lists were ranked again in a second round.")


def paper():
    doc = pymupdf.open()
    for p in range(1, 7):
        page = doc.new_page(width=612, height=792)
        if p > 1:
            page.insert_text((250, 40), HEAD, fontsize=10, fontname="helv")
        for k in range(24):
            page.insert_text((72, 130 + 14 * k), BODY[:88] if k % 2 else BODY[:84], fontsize=10, fontname="helv")
        if p in (5, 6):
            page.insert_text((72, 578), LOW, fontsize=10, fontname="helv")
        if p in (3, 4):
            y = 619.5 if p == 3 else 699.5
            if p == 3:
                page.draw_line((72, y - 10), (250, y - 10), width=0.4)
            page.insert_text((72, y), str(p + 2), fontsize=6, fontname="helv")
            page.insert_text((84.6, y + 1.5), "Widget counts are listed in the appendix.", fontsize=8.5, fontname="helv")
        if p == 1:
            page.insert_text((72, 500), "Preprint under review at the Widget Society.", fontsize=10, fontname="helv")
            page.insert_text((72, 740), "Copyright 2026 the Widget Society.", fontsize=8, fontname="helv")
        page.insert_text((303, 750), str(p), fontsize=10, fontname="helv")
    return doc


def verdicts(doc):
    pages = [furniture.page_input(pg, k) for k, pg in enumerate(doc, 1)]
    out = furniture.read(pages)
    lines = [[pg["page"], t, r] for pg, rs in zip(pages, out) for (t, _), r in zip(pg["lines"], rs)
             if r or t in (LOW,)]
    marks = {}
    for pno, keys in sorted(footnote_marks(doc).items()):
        d = doc[pno].get_text("dict")["blocks"]
        marks[str(pno + 1)] = sorted(d[bi]["lines"][li]["spans"][k]["text"] for bi, li, k in keys)
    return {"lines": lines, "marks": marks}


OUT = {}
for rot in (0, 90, 180, 270):
    for which, pnos in (("every page", range(6)), ("pages 3 and 4", (2, 3))):
        if rot == 0 and which != "every page":
            continue
        doc = paper()
        for k in pnos:
            doc[k].set_rotation(rot)
        doc = pymupdf.open("pdf", doc.tobytes())
        v = verdicts(doc)
        with tempfile.NamedTemporaryFile(suffix=".pdf") as f:      # venue_lines opens a file
            f.write(doc.tobytes())
            f.flush()
            v["venue"] = venue_lines(f.name)
        OUT[f"/Rotate {rot}, {which}"] = v
print(json.dumps(OUT))

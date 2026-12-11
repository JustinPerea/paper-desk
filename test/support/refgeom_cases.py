"""Cases for test/verifier-references.test.ts: refgeom.py on small PDFs made here with PyMuPDF (invented text, no
paper's licence), and its comparison with paper.md snippets.
Usage: <harness python> refgeom_cases.py <harness dir> <scratch dir>. Prints one JSON object.
"""
import json
import sys
from pathlib import Path

HARNESS, ROOT = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
sys.path.insert(0, str(HARNESS))
import pymupdf  # noqa: E402
import refgeom  # noqa: E402

ROOT.mkdir(parents=True, exist_ok=True)
X0, X1 = 72, 540        # the text column; justified lines end at X1
FILL = ("Widget scores were collected in rounds and each round sorted the list by adjacent swaps until no pair "
        "was out of order, then the volunteers merged the sorted lists and counted the swaps that the merge "
        "needed. ") * 4


def pdf(name, draw):
    """A one-page PDF: a justified paragraph (its lines end at the column edge X1), then what draw() adds."""
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_textbox(pymupdf.Rect(X0, 72, X1, 250), FILL, fontsize=10, fontname="helv",
                        align=pymupdf.TEXT_ALIGN_JUSTIFY)
    draw(page)
    path = ROOT / f"{name}.pdf"
    doc.save(path)
    return refgeom.read_pdf(path)


def at_right(page, text, right, y, size=10):
    """text set so that it ends at x = right."""
    page.insert_text((right - pymupdf.get_text_length(text, fontname="helv", fontsize=size), y), text,
                     fontsize=size, fontname="helv")


def lines(*texts):
    def draw(page):
        for k, t in enumerate(texts):
            page.insert_text((X0, 300 + 16 * k), t, fontsize=10, fontname="helv")
    return draw


OUT = {}

# captions: a caption line, sentences that start with a figure reference, and other label forms
caps = pdf("captions", lines(
    "Figure 1. Widget scores by round of review.",
    "Figure 3 shows the widget scores rising with each round.",
    "Figure 4, left, shows the merge step.",
    "Figure 5 (right) shows the swap step.",
    "Fig. 2. continued from the previous page.",
    "TABLE II. Widget counts by group.",
    "Supplementary Table 3. Further widget counts.",
    "Table B.1: Widget counts in the appendix."))
OUT["captions"] = {k: sorted(caps[k]) for k in ("figure", "table")}


def tags(page):
    # displays whose number ends 0 and 2 pt short of the column edge, and one 6 pt short
    for y, eq, tag, right in ((300, "score = rank + swap", "(1)", X1), (330, "merge = swap + pass", "(2)", X1 - 2),
                              (360, "count = merge + 1", "(3)", X1 - 6)):
        page.insert_text((250, y), eq, fontsize=10, fontname="helv")
        at_right(page, tag, right, y)
    # a table row whose last cell is a number in parentheses, in a column away from the edge
    page.insert_text((X0, 400), "Widget A", fontsize=10, fontname="helv")
    page.insert_text((250, 400), "12.5", fontsize=10, fontname="helv")
    at_right(page, "(100)", 400, 400)
    # "(4)" at the column edge, but set right after the text before it
    w = pymupdf.get_text_length("(4)", fontname="helv", fontsize=10)
    at_right(page, "the widget rank after the last round", X1 - w - 3, 430)
    at_right(page, "(4)", X1, 430)


OUT["tags"] = sorted(pdf("tags", tags)["equation"])

# Roman table numbers and lettered parts, against paper.md snippets
roman = pdf("roman", lines("TABLE I. Widget counts by group."))["table"]
OUT["Table I against paper.md"] = {md: refgeom.missing(roman, refgeom.paper_md(md)["table"])
                                   for md in ("**Table 1.** Widget counts.", "**Table I.** Widget counts.",
                                              "**Table 2.** Widget counts.")}
parts = pdf("parts", lines("Supplementary Table S2. Widget models by group."))["table"]
OUT["Table S2 against paper.md"] = {md: refgeom.missing(parts, refgeom.paper_md(md)["table"])
                                    for md in ("**Table S2a.** Models.\n\n**Table S2b.** Models.",
                                               "**Table S3.** Models.")}


def refs(entries, later=()):
    def draw(page):
        page.insert_text((X0, 300), "References", fontsize=12, fontname="helv")
        for k, t in enumerate(entries):
            page.insert_text((X0, 320 + 14 * k), t, fontsize=9, fontname="helv")
        for k, t in enumerate(later):
            page.insert_text((X0, 500 + 14 * k), t, fontsize=10, fontname="helv")
    return draw


ENTRY = "{} A. Widget. Stable widget ordering. Widget Journal, 2021."
OUT["a numbered list"] = pdf("refs", refs([ENTRY.format(f"[{n}]") for n in (1, 2, 3)]))["references"]
OUT["a numbered list with a gap"] = pdf("refs-gap", refs([ENTRY.format(f"[{n}]") for n in (1, 2, 4, 5)]))["references"]
OUT["a numbered list, then a line that starts with a citation"] = pdf("refs-cited", refs(
    [ENTRY.format(f"[{n}]") for n in (1, 2, 3)], ["[2] and the widget survey give the same order."]))["references"]
blank = pymupdf.open()
blank.new_page(width=612, height=792).draw_rect(pymupdf.Rect(100, 100, 300, 300), fill=(0, 0, 0))
blank.save(ROOT / "blank.pdf")
OUT["text layer: a page of text, a page with only a drawing"] = [refgeom.read_pdf(ROOT / "captions.pdf")["text"],
                                                                 refgeom.read_pdf(ROOT / "blank.pdf")["text"]]
for k in ("a numbered list", "a numbered list with a gap", "a numbered list, then a line that starts with a citation"):
    OUT[k] = {"numbered": OUT[k]["numbered"], "entries": OUT[k]["entries"], "heading": bool(OUT[k]["heading"])}
print(json.dumps(OUT))

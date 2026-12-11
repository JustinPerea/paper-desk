"""Cases for test/verifier-references.test.ts: a passing bundle, then one change at a time, each graded by the
real validate.py; and footnote_marks on a page with a note number set as a line of its own.
Usage: <harness python> verifier_references.py <harness dir> <scratch dir>
Prints JSON {case: {"rc", "verdict", "failures", "nominations", "stderr"}, "marks": [mark texts]}.

The paper is synthetic (made here with PyMuPDF; it carries no paper's licence): six US Letter pages with a page number
at the foot of each, a running head on pages 2-6, arXiv's stamp in page 1's left margin, a line in page 3's top band,
a note in page 2's bottom band, a passage printed on pages 4 and 5, an arXiv-style reference in page 6's text, a number
printed in page 4's right margin, and "3" in page 3's last sentence. The base paper.md holds every printed line but
the page numbers, the running head and the stamp, and the manifest's furniture list names those as the layout model
would. Each other case leaves one printed line, or part of one, out of paper.md; some also add a furniture entry that
names it.

A second synthetic paper, four pages, prints a figure with its caption ("Figure 1. ..."), a display with its number
"(1)" at the text column's right edge, and a References heading over entries [1] to [3]. Its base bundle has each
as paper.md writes them; each other case writes one of them another way, with the manifest to match, so the text
is all still in paper.md.
"""
import json
import random
import re
import shutil
import subprocess
import sys
from pathlib import Path

HARNESS, ROOT = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
sys.path.insert(0, str(HARNESS))
import pymupdf  # noqa: E402
from views import Views  # noqa: E402

TITLE = "A Synthetic Study of Widget Ranking"
STAMP = "arXiv:2611.99999v1 [cs.LG] 30 Nov 2026"
WORDS = ("widget ranking order score swap merge stable adjacent pair list method result table survey volunteer "
         "measure count group sample batch review round pass sort rule test case value error model input output "
         "benchmark baseline variant setting step run trial figure section study design weight label prior signal "
         "noise range limit bound share mean median spread sum product ratio rate change trend gain loss cost").split()
rng = random.Random(20261211)


def sentence(n=12):
    w = [rng.choice(WORDS) for _ in range(n)]
    return " ".join(w).capitalize() + "."


# per page: the body lines in order, each about 80 characters (under 450 pt at 10 pt)
PAGES = {p: [sentence(7) + " " + sentence(5) for _ in range(10)] for p in range(1, 7)}
TOP3 = "Table rows were then sorted by the widget score in four passes."           # page 3, top band
NOTE2 = "Widget scores were collected by volunteers in the spring."                # page 2, bottom band
TWICE = ["Proposition. Every widget ranking that is stable under swaps is also",
         "stable under merges of adjacent widgets, whatever the starting order."]   # pages 4 and 5
REF6 = "The baseline follows the widget survey " + STAMP + " in its setup."         # page 6
MARGIN4 = "42"                                                                     # page 4, right margin
LAST3 = "The scores settled after 3 rounds of review."                            # page 3, last body line
PAGES[3].append(LAST3)
PAGES[4][4:4] = TWICE
PAGES[5][2:2] = TWICE          # paper.md's paragraphs: index 4 is page 5
PAGES[6][6:6] = [REF6]


def page_lines(p):
    """Page p's paper text in reading order: (x, y, text, font size)."""
    out = [(72, 120, TITLE, 16)] if p == 1 else []
    if p == 3:
        out.append((72, 98, TOP3, 10))
    if p == 4:
        out.append((560, 150, MARGIN4, 10))
    out += [(72, 160 + 14 * k, line, 10) for k, line in enumerate(PAGES[p])]
    if p == 2:
        out.append((72, 712, NOTE2, 8))
    return out


def make_pdf(path):
    doc = pymupdf.open()
    for p in range(1, 7):
        page = doc.new_page(width=612, height=792)
        if p > 1:
            page.insert_text((200, 40), TITLE, fontsize=10, fontname="helv")
        else:
            page.insert_text((30, 600), STAMP, fontsize=10, fontname="helv", rotate=90)
        for x, y, text, size in page_lines(p):
            page.insert_text((x, y), text, fontsize=size, fontname="helv")
        page.insert_text((303, 750), str(p), fontsize=10, fontname="helv")
    doc.save(path)


def paper_md():
    """paper.md's body: every printed line but the furniture, one paragraph per page (page 1's title is the H1)."""
    return [" ".join(t for _, _, t, _ in page_lines(p) if t != TITLE) for p in range(1, 7)]


def manifest():
    fur = [{"page": 1, "kind": "page-header", "text": STAMP}]
    for p in range(1, 7):
        if p > 1:
            fur.append({"page": p, "kind": "page-header", "text": TITLE})
        fur.append({"page": p, "kind": "page-footer", "text": str(p)})
    return {"route": "pdf", "text_pdf": "raw/paper.pdf", "ocr": None, "glyph_repair": {"unmapped": 0},
            "broken_math_glyphs": 0, "src_root": "work/figsrc", "labels": {}, "bibliography": [], "prompts": [],
            "source_comments": [], "abstract": None, "figures": [], "tables": [], "equations": [], "furniture": fur,
            "equation_engine": "not installed", "title_block": {"source_text": TITLE}, "references_source": {}}


def bundle(d, paras, man, pdf="paper.pdf", title=TITLE):
    shutil.rmtree(d, ignore_errors=True)
    for sub in ("raw", "work", "out"):
        (d / sub).mkdir(parents=True)
    shutil.copy(ROOT / pdf, d / "raw/paper.pdf")
    (d / "raw/no_tex_source").write_text("")
    (d / "work/manifest.json").write_text(json.dumps(man))
    meta = {"title": title, "id": "2611.99999"}
    Views(d / "out", meta, man).write(f"# {title}\n\n" + "\n\n".join(paras) + "\n")


def validate(d):
    # started as the harness starts its stages (no -I, -E or -S), so the offline runner's sitecustomize reaches it
    r = subprocess.run([sys.executable, "-B", str(HARNESS / "validate.py"), str(d)], cwd=HARNESS,
                       capture_output=True, text=True, timeout=600)
    rep = (d / "out/validation_report.md").read_text() if (d / "out/validation_report.md").exists() else ""
    m = re.search(r"\*\*Verdict: (PASS|FAIL)\*\*(?: \(failures: ([^)]*)\))?", rep)
    noms = rep.split("Layout-model furniture nominations:", 1)[1].split("\n\n", 2) if "Layout-model furniture" in rep else []
    return {"rc": r.returncode, "verdict": m.group(1) if m else None,
            "nominations": ("Layout-model furniture nominations:" + noms[0] + "\n" + (noms[1] if len(noms) > 1 else "")) if noms else "",
            "failures": [f.strip() for f in (m.group(2) or "").split(",") if f.strip()] if m else [],
            "stderr": r.stderr[-400:] if r.returncode not in (0, 1) else ""}


def case(name, edit_paras=None, edit_man=None):
    paras, man = paper_md(), manifest()
    if edit_paras:
        paras = edit_paras(paras)
    if edit_man:
        edit_man(man)
    d = ROOT / re.sub(r"\W+", "-", name)
    bundle(d, paras, man)
    return validate(d)


def drop(text):
    """paper.md without text, wherever it stands between spaces."""
    rx = re.compile(r"(?<!\S)" + re.escape(text) + r"(?!\S)")
    return lambda paras: [" ".join(rx.sub(" ", p).split()) for p in paras]


ROOT.mkdir(parents=True, exist_ok=True)
make_pdf(ROOT / "paper.pdf")
OUT = {"base": case("base")}
# a line in the top band, left out and named a page header
OUT["a page-header entry naming a body line in the top band"] = case(
    "header", drop(TOP3), lambda m: m["furniture"].append({"page": 3, "kind": "page-header", "text": TOP3}))
# a note in the bottom band, left out and named a page footer
OUT["a page-footer entry naming a note in the bottom band"] = case(
    "footer", drop(NOTE2), lambda m: m["furniture"].append({"page": 2, "kind": "page-footer", "text": NOTE2}))
# the second printing of a passage, left out and named a repeated table header
OUT["a repeated-table-header entry naming one copy of a passage printed twice"] = case(
    "twice", lambda ps: ps[:4] + [" ".join(ps[4].replace(" ".join(TWICE), " ").split())] + ps[5:],
    lambda m: m["furniture"].append({"page": 5, "kind": "repeated table header", "text": " ".join(TWICE)}))
# an arXiv-style reference in the body text, left out
OUT["an arXiv-style reference in a body line left out"] = case("reference", drop(STAMP))
# a number printed in the right margin, left out
OUT["a number in the page margin left out"] = case("margin", drop(MARGIN4))
# the page's own number in a body sentence, left out (the page-footer entry for that page stays as it was)
OUT["the page's number in a body sentence left out"] = case(
    "number", lambda ps: [p.replace("after 3 rounds", "after rounds") for p in ps])


# ---------- the second paper: a figure, a numbered display and a numbered reference list ----------
C_TITLE = "Counting Widgets in Stable Orders"
C_BODY = {p: [sentence(60), sentence(50)] for p in range(1, 5)}
C_CAP = "Widget scores rise with each round of review."
C_EQ = "score = rank + swap"
C_REFS = ["[1] A. Widget. Stable widget ordering. Widget Journal, 2021.",
          "[2] B. Sorter. Adjacent swaps in practice. Sorting Letters, 2022.",
          "[3] C. Merger. Merging ranked lists. Widget Review, 2023."]


def c_make_pdf(path):
    """Justified paragraphs (their lines end at the column edge, x = 540), the figure and its caption on page 2,
    the display on page 3 with "(1)" ending at the edge, the reference list on page 4, page numbers at the foot."""
    doc = pymupdf.open()
    for p in range(1, 5):
        page = doc.new_page(width=612, height=792)
        y = 72
        if p == 1:
            page.insert_text((72, y + 16), C_TITLE, fontsize=16, fontname="helv")
            y += 40
        for k, t in enumerate(C_BODY[p]):
            left = page.insert_textbox(pymupdf.Rect(72, y, 540, y + 150), t, fontsize=10, fontname="helv",
                                       align=pymupdf.TEXT_ALIGN_JUSTIFY)
            y += 150 - left + 12
            if p == 2 and k == 0:
                page.draw_rect(pymupdf.Rect(200, y, 400, y + 120), color=(0, 0, 0), fill=(0.8, 0.8, 0.8))
                page.insert_text((72, y + 135), "Figure 1. " + C_CAP, fontsize=9, fontname="helv")
                y += 155
            if p == 3 and k == 0:
                w = pymupdf.get_text_length(C_EQ, fontname="helv", fontsize=10)
                page.insert_text((306 - w / 2, y + 10), C_EQ, fontsize=10, fontname="helv")
                page.insert_text((540 - pymupdf.get_text_length("(1)", fontname="helv", fontsize=10), y + 10), "(1)",
                                 fontsize=10, fontname="helv")
                y += 30
        if p == 4:
            page.insert_text((72, y + 12), "References", fontsize=12, fontname="helv")
            for k, t in enumerate(C_REFS):
                page.insert_text((72, y + 30 + 13 * k), t, fontsize=9, fontname="helv")
        page.insert_text((303, 750), str(p), fontsize=10, fontname="helv")
    doc.save(path)


def c_paper_md(figure="**Figure 1.** " + C_CAP, equation=f"**Eq. (1).**\n\n```text\n{C_EQ} (1)\n```",
               references="## References\n\n" + "\n".join("- " + r for r in C_REFS)):
    out = []
    for p in range(1, 5):
        out.append(C_BODY[p][0])
        out += [figure] if p == 2 else [equation] if p == 3 else []
        out.append(C_BODY[p][1])
    return out + [references]


def c_manifest(figures=({"id": "fig1", "number": "1", "page": "2", "caption": C_CAP},),
               equations=({"id": "eq1", "number": "1", "numbers": ["1"], "page": "3", "glyphs": C_EQ, "latex": None,
                           "glyphs_checked": C_EQ, "glyphs_unmapped": 0},)):
    man = manifest()
    man.update(figures=list(figures), equations=list(equations), title_block={"source_text": C_TITLE},
               furniture=[{"page": p, "kind": "page-footer", "text": str(p)} for p in range(1, 5)])
    return man


def c_case(name, paras=None, man=None):
    d = ROOT / ("counts-" + re.sub(r"\W+", "-", name))
    bundle(d, paras or c_paper_md(), man or c_manifest(), pdf="counts.pdf", title=C_TITLE)
    return validate(d)


c_make_pdf(ROOT / "counts.pdf")
OUT["counts: base"] = c_case("base")
# the figure left out of the manifest and paper.md, its caption kept as a paragraph of text
OUT["counts: a figure left out, its caption kept as text"] = c_case(
    "figure-text", c_paper_md(figure="Figure 1. " + C_CAP), c_manifest(figures=()))
# the figure written as an unnumbered one
OUT["counts: a figure written as Figure (unnumbered)"] = c_case(
    "figure-unnumbered", c_paper_md(figure="**Figure (unnumbered).** Figure 1. " + C_CAP),
    c_manifest(figures=({"id": "fig1", "number": None, "page": "2", "caption": "Figure 1. " + C_CAP},)))
# the display left inline in a paragraph, with no equation in the manifest
OUT["counts: an equation left inline in a paragraph"] = c_case(
    "equation-inline", c_paper_md(equation=f"Then {C_EQ} (1) holds."), c_manifest(equations=()))
# the reference list without its heading, its entries in a paragraph
OUT["counts: the references heading left out, its entries in a paragraph"] = c_case(
    "references-paragraph", c_paper_md(references="References " + " ".join(C_REFS)))
# entry [2] joined to the end of entry [1]
OUT["counts: a numbered entry joined to the one before"] = c_case(
    "references-joined", c_paper_md(references="## References\n\n- " + C_REFS[0] + " " + C_REFS[1] + "\n- " + C_REFS[2]))

def lone_note_mark():
    """footnote_marks on a page whose note number is a line of its own at the left of the note: the number is a mark;
    a small number in the middle of a body line beside larger text is not."""
    from pdftext import footnote_marks
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    for k in range(30):
        page.insert_text((72, 100 + 14 * k), sentence(7) + " " + sentence(5), fontsize=10, fontname="helv")
    # a paragraph whose middle line ends in a small "1" set apart from the words after it
    page.insert_text((72, 527), "the first line of the paragraph runs across the whole column", fontsize=10, fontname="helv")
    page.insert_text((72, 541), "widgets per round once the order is stable", fontsize=10, fontname="helv")
    page.insert_text((290, 538.5), "1", fontsize=7, fontname="helv")
    page.insert_text((302, 541), "(Table 2). Then", fontsize=10, fontname="helv")
    page.insert_text((72, 555), "the last line of the paragraph runs across the whole column too", fontsize=10, fontname="helv")
    # a note whose number is a line of its own, raised and set a little apart from the note's text
    page.insert_text((72, 699.5), "5", fontsize=7, fontname="helv")
    page.insert_text((84.6, 701), "https://widgets.example.org/data", fontsize=10, fontname="helv")
    d = page.get_text("dict")["blocks"]
    marks = footnote_marks(doc).get(0, set())
    return sorted(d[bi]["lines"][li]["spans"][k]["text"] for bi, li, k in marks)


OUT["marks"] = lone_note_mark()
print(json.dumps(OUT))

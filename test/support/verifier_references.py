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
names it. Two cases add an agent overview that cites a number. A second paper prints ten lines of text on each page
over a running foot of 13 words (9% of its words) or 6 (4%). A third prints two lines of text on each of 150 or 151
pages.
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


def case(name, edit_paras=None, edit_man=None, agent=None):
    paras, man = paper_md(), manifest()
    if edit_paras:
        paras = edit_paras(paras)
    if edit_man:
        edit_man(man)
    d = ROOT / re.sub(r"\W+", "-", name)
    bundle(d, paras, man)
    for rel, text in (agent or {}).items():     # files the extraction's agent wrote, as agent/<rel>
        (d / "agent").mkdir(exist_ok=True)
        (d / "agent" / rel).write_text(text)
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

# an overview whose number the paper prints in a body sentence ("after 3 rounds"), and one whose number the paper
# prints only as a page number
OUT["an overview with a number printed in the text"] = case(
    "overview-3", agent={"overview.md": "The widget scores settled after 3 rounds of review.\n"})
OUT["an overview with a number printed only as a page number"] = case(
    "overview-5", agent={"overview.md": "The widget scores settled after 5 rounds of review.\n"})

# a second paper: ten lines of text on each page over a one-line running foot, long or short
SHORT = {p: [sentence(7) + " " + sentence(5) for _ in range(10)] for p in range(1, 7)}
FEET = {"long": "Widget Letters, the quarterly of the widget ranking society, volume nine, spring.",
        "short": "Widget Letters, volume nine, spring."}


def make_footed(path, foot):
    doc = pymupdf.open()
    for p in range(1, 7):
        page = doc.new_page(width=612, height=792)
        if p == 1:
            page.insert_text((72, 120), TITLE, fontsize=16, fontname="helv")
        for k, line in enumerate(SHORT[p]):
            page.insert_text((72, 160 + 14 * k), line, fontsize=10, fontname="helv")
        page.insert_text((72, 740), foot, fontsize=8, fontname="helv")
    doc.save(path)


for _k, _foot in FEET.items():
    make_footed(ROOT / f"footed-{_k}.pdf", _foot)
    _m = manifest()
    _m["furniture"] = []
    bundle(ROOT / f"footed-{_k}", [" ".join(SHORT[p]) for p in range(1, 7)], _m, pdf=f"footed-{_k}.pdf")
    OUT[f"a paper whose running foot is {_k}"] = validate(ROOT / f"footed-{_k}")


# a third paper: two lines of text on each of 150 or 151 pages, the most pages the verifier reads and one more
LONG = {p: [sentence(7), sentence(7)] for p in range(1, 152)}


def make_long(path, n):
    doc = pymupdf.open()
    for p in range(1, n + 1):
        page = doc.new_page(width=612, height=792)
        if p == 1:
            page.insert_text((72, 120), TITLE, fontsize=16, fontname="helv")
        for k, line in enumerate(LONG[p]):
            page.insert_text((72, 160 + 14 * k), line, fontsize=10, fontname="helv")
    doc.save(path)


for _n in (150, 151):
    make_long(ROOT / f"long-{_n}.pdf", _n)
    _m = manifest()
    _m["furniture"] = []
    bundle(ROOT / f"long-{_n}", [" ".join(LONG[p]) for p in range(1, _n + 1)], _m, pdf=f"long-{_n}.pdf")
    OUT[f"a paper of {_n} pages"] = validate(ROOT / f"long-{_n}")


def lone_note_mark():
    """footnote_marks on pages whose note number is a line of its own at the left of the note. Per page, the mark
    texts. Page 1: a note in the bottom band (a mark), and a small number in the middle of a body line beside larger
    text (not one). Page 2: a note above the band right under a footnote rule (a mark). Page 3: the same note with no
    rule (not one). Page 4: a small "37" alone at the left of a line in the bottom band, beside text in the body
    size (not one)."""
    from pdftext import footnote_marks
    doc = pymupdf.open()
    for n in range(4):
        page = doc.new_page(width=612, height=792)
        for k in range(30):
            page.insert_text((72, 100 + 14 * k), sentence(7) + " " + sentence(5), fontsize=10, fontname="helv")
        if n == 0:
            # a paragraph whose middle line ends in a small "1" set apart from the words after it
            page.insert_text((72, 527), "the first line of the paragraph runs across the whole column", fontsize=10, fontname="helv")
            page.insert_text((72, 541), "widgets per round once the order is stable", fontsize=10, fontname="helv")
            page.insert_text((290, 538.5), "1", fontsize=7, fontname="helv")
            page.insert_text((302, 541), "(Table 2). Then", fontsize=10, fontname="helv")
            page.insert_text((72, 555), "the last line of the paragraph runs across the whole column too", fontsize=10, fontname="helv")
        if n < 3:
            # a note whose number is a line of its own, raised and set a little apart from the note's smaller text
            y = 699.5 if n == 0 else 619.5
            if n == 1:
                page.draw_line((72, y - 10), (250, y - 10), width=0.4)
            page.insert_text((72, y), "5", fontsize=6, fontname="helv")
            page.insert_text((84.6, y + 1.5), "https://widgets.example.org/data", fontsize=8.5, fontname="helv")
        else:
            page.insert_text((100, 709.5), "37", fontsize=7, fontname="helv")
            page.insert_text((116.5, 711), "widgets were left over after the last round", fontsize=10, fontname="helv")
    out = {}
    for pno, keys in sorted(footnote_marks(doc).items()):
        d = doc[pno].get_text("dict")["blocks"]
        out[f"page {pno + 1}"] = sorted(d[bi]["lines"][li]["spans"][k]["text"] for bi, li, k in keys)
    return out


OUT["marks"] = lone_note_mark()
print(json.dumps(OUT))

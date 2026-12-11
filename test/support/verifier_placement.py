"""Cases for test/verifier-placement.test.ts: the page the verifier finds for each figure, table and equation.
Usage: <harness python> verifier_placement.py <harness dir> <scratch dir>
Prints JSON {"captions": {case: [pages]}, "tags": {...}, "ties": {...}, "boxes": {case: bool}, "place": {case: {entry:
page}}, "stated": {case: {where: count}}, "graded": {case: {"rc", "verdict", "failures", "line", "report"}}}.

"captions", "tags" and "ties" ask placement.Paper about made-up text lines, one list of blocks per page. "boxes" asks
meaning.display_in_box about a display drawn on a synthetic two-page paper (made here with PyMuPDF; it carries no
paper's licence), "place" and "stated" ask placement.place and placement.stated_pages about a bundle of that paper
with one thing changed, and "graded" runs the real validate.py on it.
"""
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

HARNESS, ROOT = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
sys.path.insert(0, str(HARNESS))
import pymupdf  # noqa: E402
import meaning  # noqa: E402
import placement  # noqa: E402
from pdftext import text_dict  # noqa: E402
from views import Views  # noqa: E402


# ---------- placement.Paper on made-up lines ----------
def L(t, x1=300.0):
    return (t, (72.0, 0.0, float(x1), 10.0))


def paper(*pages, dests=None):
    """pages: for each page, its blocks, each a list of lines (L(...) or plain text)."""
    lines = [(612.0, [[x if isinstance(x, tuple) else L(x) for x in bl] for bl in blocks]) for blocks in pages]
    return placement.Paper(lines, dests or {})


def cap(kind, n, *pages):
    return sorted(paper(*pages).float_pages(kind, n))


CAPTIONS = {
    # the shape after the number
    "colon": cap("Figure", "3", [["Figure 3: Results by group"]]),
    "period": cap("Figure", "3", [["Figure 3. Results by group"]]),
    "end of line": cap("Figure", "3", [["Figure 3"]]),
    "bar": cap("Figure", "3", [["FIGURE 3 | Results"]]),
    "em dash": cap("Figure", "3", [["Fig. 3 — Results"]]),
    "space and a capital": cap("Figure", "3", [["Fig. 3 Results by group"]]),
    "space and a digit": cap("Figure", "3", [["Fig. 3 2024 Marriage Probabilities by Income"]]),
    "space and a lowercase word": cap("Figure", "3", [["Figure 3 shows the results"]]),
    "a longer number": cap("Figure", "3", [["Figure 3.5 shows the results"]]),
    "another number": cap("Figure", "3", [["Figure 31: Results"]]),
    "another kind": cap("Figure", "3", [["Table 3: Results"]]),
    "an algorithm": cap("Algorithm", "1", [["Algorithm 1 Training"]]),
    # the line above, in the same block
    "after a line ending in a lowercase word": cap("Table", "2", [["the scores of each group are shown in", "Table 2. The next run"]]),
    "after a line ending in a comma": cap("Table", "2", [["and the remaining rows of the baseline,", "Table 2. Other runs"]]),
    "after a line ending in a hyphen": cap("Table", "2", [["the scores of the next hyper-", "Table 2. Values of the run"]]),
    "after a line ending in a digit": cap("Figure", "4", [["1 430 862", "Figure 4. Network of groups"]]),
    "after a line ending in a capital": cap("Figure", "1", [["PARSECS", "Figure 1. Velocity and distance"]]),
    "a wrapped mention with a digit after it": cap("Figure", "3", [["as we see in", "Figure 3 2 shows the trend"]]),
    "a block start after a lowercase line of another block": cap("Table", "2", [["the scores are shown in"], ["Table 2. Scores"]]),
    # a list of supplementary items (each entry after the page number of the one before) and the real caption
    "a list entry and the real caption": cap(
        "Figure", "S2",
        [["Supplementary Figures and Tables", "Supplementary Figure S1. Time-calibrated phylogeny of the groups",
          "31", "Supplementary Figure S2. Associations between genome size and rate", "32"]],
        [["Supplementary Figure S2. Associations between genome size and rate"]]),
    "list entries that start their blocks and the real caption": cap(
        "Figure", "1", [["List of Figures"], ["Figure 1: Widget scores by group 3"], ["Figure 2: Widget counts 4"]],
        [], [["Figure 1: Widget scores by group."]]),
    "two captions after lines": cap("Figure", "4", [["1 430 862", "Figure 4. Network"]], [["498 978", "Figure 4. Network"]]),
    # the conventions
    "a Roman table number": cap("Table", "2", [["TABLE II. Scores by group"]]),
    "a Roman and an arabic table number": cap("Table", "2", [["TABLE II. Scores by group"]], [["Table 2: Scores"]]),
    "Sk as Supplementary Figure k": cap("Figure", "S1", [["Supplementary Figure 1: Phylogeny"]]),
    "Sk as Supplementary Figure Sk": cap("Figure", "S1", [["Supplementary Figure S1: Phylogeny"]]),
    "Sk as Figure Sk": cap("Figure", "S1", [["Figure S1: Phylogeny"]]),
    "k against Supplementary Figure k": cap("Figure", "1", [["Supplementary Figure 1: Phylogeny"]]),
    "a subfigure printed as 2a": cap("Figure", "2a", [["Figure 2a: Left panel"]], [["Figure 2: Both panels"]]),
    "a subfigure printed as 2(a)": cap("Figure", "2a", [["Figure 2(a) Left panel"]]),
    "a subfigure through its parent": cap("Figure", "2a", [["Figure 2: Both panels"]]),
    "a subfigure whose parent is on two pages": cap("Figure", "2a", [["Figure 2: Both panels"]], [["Figure 2: Again"]]),
    "B2a through B2": cap("Figure", "B2a", [["Figure B2: Appendix panels"]]),
    "S1a through Supplementary Figure 1": cap("Figure", "S1a", [["Supplementary Figure 1: Panels"]]),
    # a supplementary subfigure's own caption, though a list of supplementary items prints its parent's on another page
    "S2a as Supplementary Table S2a": cap("Table", "S2a", [["Supplementary Tables"], ["Supplementary Table S2. Models by group", "35"]],
                                          [["Supplementary Table S2a. Models by group"]]),
    "S2a as Supplementary Table 2(a)": cap("Table", "S2a", [["Supplementary Table 2(a): Models"]]),
    "12ab has no parent": cap("Figure", "12ab", [["Figure 12: Panels"]]),
}

# an equation's tag: alone on its line, at a right end that three long lines of the page share
LONG = ["Widget ranking order score swap merge stable adjacent pair list method result",
        "Volunteer measure count group sample batch review pass sort rule test case value",
        "Model input output benchmark baseline variant setting step run trial section study",
        "Weight prior signal noise limit bound share median spread sum product ratio trend"]
EDGE = [[L(t, 540) for t in LONG[:3]]]
TAGS = {
    "at the column edge": sorted(paper(EDGE + [[L("(1)", 540)]]).tag_pages("1")),
    "off the column edge": sorted(paper(EDGE + [[L("(1)", 400)]]).tag_pages("1")),
    "with two long lines at the edge": sorted(paper([[L(t, 540) for t in LONG[:2]], [L("(1)", 540)]]).tag_pages("1")),
    "sharing its line": sorted(paper(EDGE + [[L("x = a + b (1)", 540)]]).tag_pages("1")),
    "a letter tag": sorted(paper(EDGE + [[L("(3a)", 540)]]).tag_pages("3a")),
}


def tie(dests, n_pages=2):
    """Figure 1 is on page 1 alone; Figure 3's caption starts on pages 1 and 2. The pages place() would give them."""
    p = paper([["Figure 1: Widget scores"], ["Figure 3: Widget counts"]], [["Figure 3: Widget counts again"]],
              dests=dests)
    objs = [{"family": "figure", "n": n, "pages": p.float_pages("Figure", n)} for n in ("1", "3")]
    p.resolve(objs)
    return [o["page"] for o in objs]


TIES = {
    "no destinations": tie({}),
    "destinations that agree": tie({"figure.1": 1, "figure.3": 2}),
    "a family shifted by one": tie({"figure.1": 2, "figure.3": 2}),
    "another family's destination": tie({"table.3": 2, "table.1": 1}),
    "a destination on neither candidate page": tie({"figure.1": 1, "figure.3": 3}),
}


# ---------- a synthetic two-page paper ----------
R = 540


def right(page, y, t):
    page.insert_text((R - pymupdf.get_text_length(t, "helv", 10), y), t, fontsize=10, fontname="helv")


def make_pdf(path):
    doc = pymupdf.open()
    p = doc.new_page(width=612, height=792)
    p.insert_text((72, 72), "Widget Ranking in Small Groups", fontsize=16, fontname="helv")
    y = 110
    for t in LONG:
        right(p, y, t)
        y += 14
    p.insert_text((250, 199), "x = a + b", fontsize=10, fontname="helv")
    right(p, 199, "(1)")
    p.insert_text((250, 239), "y = c × d", fontsize=10, fontname="helv")
    p.insert_text((72, 253), "where the swap count stays below the bound for every group.", fontsize=10, fontname="helv")
    p.insert_text((250, 293), "u = v + w", fontsize=10, fontname="helv")
    p.insert_text((262, 306), "+ z", fontsize=10, fontname="helv")
    p.draw_rect(pymupdf.Rect(150, 340, 450, 460), color=(0, 0, 0))
    p.insert_text((72, 486), "Figure 1: Widget scores by group.", fontsize=10, fontname="helv")
    p2 = doc.new_page(width=612, height=792)
    p2.insert_text((72, 90), "Table 1: Widget counts by group.", fontsize=10, fontname="helv")
    for k, row in enumerate([["group", "count"], ["alpha", "7"], ["beta", "9"]]):
        for j, cell in enumerate(row):
            p2.insert_text((150 + 90 * j, 110 + 14 * k), cell, fontsize=10, fontname="helv")
    doc.save(path)


ROOT.mkdir(parents=True, exist_ok=True)
PDF = ROOT / "paper.pdf"
make_pdf(PDF)
DOC = pymupdf.open(PDF)
# the boxes of the displays, from the page's own lines
_lines = {"".join(s["text"] for s in l["spans"]): l["bbox"] for b in text_dict(DOC[0])["blocks"] if b["type"] == 0
          for l in b["lines"]}
BOX = {"x": list(_lines["x = a + b"]), "y": list(_lines["y = c × d"]),
       "u": list(pymupdf.Rect(_lines["u = v + w"]) | pymupdf.Rect(_lines["+ z"])), "u row": list(_lines["u = v + w"]),
       "prose": list(_lines["where the swap count stays below the bound for every group."])}
BOX["y and prose"] = list(pymupdf.Rect(BOX["y"]) | pymupdf.Rect(BOX["prose"]))

BOXES = {
    "the display in its box": meaning.display_in_box("y = c × d", DOC[0], BOX["y"]),
    "a box grown over a prose line": meaning.display_in_box("y = c × d", DOC[0], BOX["y and prose"]),
    "a two-row display in its box": meaning.display_in_box("u = v + w + z", DOC[0], BOX["u"]),
    "a box that leaves out a row": meaning.display_in_box("u = v + w + z", DOC[0], BOX["u row"]),
    "a display with a glyph left out": meaning.display_in_box("y = c d", DOC[0], BOX["y"]),
    "a display with a glyph added": meaning.display_in_box("y = c × d + e", DOC[0], BOX["y"]),
    "the right box on the other page": meaning.display_in_box("y = c × d", DOC[1], BOX["y"]),
}


def manifest(**extra):
    return {"route": "pdf", "text_pdf": "raw/paper.pdf", "ocr": None, "glyph_repair": {"unmapped": 0},
            "broken_math_glyphs": 0, "src_root": "work/figsrc", "labels": {}, "bibliography": [], "prompts": [],
            "source_comments": [], "abstract": None, "furniture": [], "equation_engine": "not installed",
            "title_block": {"source_text": "Widget Ranking in Small Groups"},
            "figures": [{"id": "fig1", "number": "1", "page": "1", "caption": "Widget scores by group.",
                         "label": "fig:widgets"}],
            "tables": [{"id": "table01", "number": "1", "page": "2", "pages": ["2"],
                        "caption": "Widget counts by group.", "source_text": "group count alpha 7 beta 9"}],
            "equations": [
                {"id": "eq1", "number": "1", "numbers": ["1"], "page": "1", "bbox": BOX["x"], "glyphs": "x = a + b"},
                {"id": "eq2", "number": None, "numbers": [], "page": "1", "bbox": BOX["y"], "glyphs": "y = c × d"},
                {"id": "eq3", "number": None, "numbers": [], "page": "1", "bbox": BOX["u"], "glyphs": "u = v + w + z"}],
            **extra}


SECTIONS = {
    "body": "## Paper\n\n" + " ".join(LONG),
    "eq1": "**Eq. (1).**\n\n```text\nx = a + b (1)\n```",
    "eq2": "**Unnumbered equation (eq2).**\n\n```text\ny = c × d\n```",
    "eq3": "**Unnumbered equation (eq3).**\n\n```text\nu = v + w + z\n```",
    "prose": "where the swap count stays below the bound for every group.",
    "fig1": "**Figure 1.** Widget scores by group.\n\n*Image: `figures/fig1.png` (page 1 of the PDF, cropped).*",
    "table01": "**Table 1.** Widget counts by group.\n\n| group | count |\n|---|---|\n| alpha | 7 |\n| beta | 9 |",
}


def bundle(name, man=None, sections=None, edit=None, published=None, files=None):
    """A bundle of the synthetic paper in ROOT/name, with man, paper.md's sections and out/equations.json changed as
    given. Returns its folder."""
    P = ROOT / name
    shutil.rmtree(P, ignore_errors=True)
    for sub in ("raw", "work", "out/figures"):
        (P / sub).mkdir(parents=True)
    shutil.copy(PDF, P / "raw/paper.pdf")
    (P / "raw/no_tex_source").write_text("")
    man = man or manifest()
    (P / "work/manifest.json").write_text(json.dumps(man))
    O = P / "out"
    pub = published if published is not None else [
        {k: e[k] for k in ("id", "number", "numbers", "page", "bbox", "glyphs")} for e in man["equations"]]
    (O / "equations.json").write_text(json.dumps(pub))
    (O / "references.json").write_text("[]\n")
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 4, 4), 0)
    pix.save(O / "figures/fig1.png")
    for rel, text in (files or {}).items():
        (O / rel).parent.mkdir(parents=True, exist_ok=True)
        (O / rel).write_text(text)
    s = dict(SECTIONS, **(sections or {}))
    md = "\n\n".join(["# Widget Ranking in Small Groups"] + [v for v in s.values() if v]) + "\n"
    if edit:
        md = edit(md)
    Views(O, {"title": "Widget Ranking in Small Groups", "id": "2611.99996"}, man).write(md)
    return P


def placed(P):
    man = json.loads((P / "work/manifest.json").read_text())
    md = (P / "out/paper.md").read_text()
    doc = pymupdf.open(P / "raw/paper.pdf")
    lines = placement.page_lines([pg.rect.width for pg in doc], [text_dict(pg)["blocks"] for pg in doc],
                                 lambda l: "".join(s["text"] for s in l["spans"]))
    pages, counts = placement.place(md, man, P / "out", doc, lines)
    ids = {}
    for (k, i), v in sorted(pages.items()):
        key = f"{k}:{man[k][i].get('id')}"
        ids[key if key not in ids else f"{key}#{i}"] = v
    return ids, dict(placement.stated_pages(md, man, P / "out", pages))


def with_eq(i, **changes):
    m = manifest()
    m["equations"][i].update(changes)
    return m


m_pages = manifest()
m_pages["figures"][0]["page"], m_pages["tables"][0]["page"], m_pages["tables"][0]["pages"] = "2", "1", ["1"]
for e in m_pages["equations"]:
    e["page"] = "2"
m_label = manifest()
m_label["figures"][0]["label"] = "tab:widgets"
m_two = manifest()
m_two["figures"].append(dict(m_two["figures"][0], id="fig2"))
m_eqtwo = manifest()
# a second entry with eq1's number and no box of its own (a shared box would be refused as overlapping)
m_eqtwo["equations"].append(dict(m_eqtwo["equations"][0], id="eq4", page=None, bbox=None))
m_tex = manifest(route="tex")
m_unnumbered_fig = manifest()
m_unnumbered_fig["figures"].append({"id": "unnumbered1", "number": None, "page": "1", "caption": "Widget scores."})

PLACE_CASES = {
    "base": {},
    "manifest pages changed": {"man": m_pages, "published": "base"},
    "a figure entry with a table's label": {"man": m_label},
    "the figure's title not shown": {"sections": {"fig1": SECTIONS["fig1"].replace("**Figure 1.**", "**Scheme 1.**")}},
    "the figure's title shown twice": {"sections": {"fig1b": SECTIONS["fig1"].split("\n\n")[0]}},
    "two entries claim the figure's title": {"man": m_two},
    "two entries claim an equation number": {"man": m_eqtwo},
    "a box grown over a prose line": {"man": with_eq(1, bbox=BOX["y and prose"])},
    "a box that leaves out a row": {"man": with_eq(2, bbox=BOX["u row"])},
    "a display with a glyph left out": {"sections": {"eq2": SECTIONS["eq2"].replace("c × d", "c d")}},
    "a display with a glyph added": {"sections": {"eq2": SECTIONS["eq2"].replace("c × d", "c × d + e")}},
    "the right box on the other page": {"man": with_eq(1, page="2")},
    "no page or box": {"man": with_eq(1, page=None, bbox=None)},
    "boxes that overlap": {"man": with_eq(2, bbox=list(pymupdf.Rect(BOX["u"]) | pymupdf.Rect(BOX["y"][0], BOX["y"][3] - 2,
                                                                                          BOX["y"][2], BOX["y"][3])))},
    "the TeX route": {"man": m_tex},
    # stated pages
    "paper.md states another page": {"sections": {"fig1": SECTIONS["fig1"].replace("(page 1 of", "(page 2 of")}},
    "a page stated under a section heading": {"sections": {"notes": "## Notes\n\nThe plot is on the first page (page 1 of the PDF)."}},
    "an unnumbered figure with a stated page": {"man": m_unnumbered_fig, "sections": {
        "unnumbered1": "**Figure (unnumbered).** Widget scores.\n\n*Image: `figures/unnumbered1.png` (page 1 of the PDF, cropped).*"}},
    "equations.json states another page": {"published": "eq1 page 2"},
    "a table file states another page": {"files": {"tables/table01.json": json.dumps({"number": "1", "page": "1"})}},
    "a table file states its page": {"files": {"tables/table01.json": json.dumps({"number": "1", "page": "2"})}},
    "a page field elsewhere in out": {"files": {"figures/fig1.json": json.dumps({"page": "1"})}},
}
PLACE, STATED = {}, {}
for name, kw in PLACE_CASES.items():
    pub = None
    if kw.get("published"):        # the base manifest's equations, as the writers publish them
        pub = [{k: e[k] for k in ("id", "number", "numbers", "page", "bbox", "glyphs")} for e in manifest()["equations"]]
    if kw.get("published") == "eq1 page 2":
        pub[0]["page"] = "2"
    P = bundle(re.sub(r"\W+", "-", name), man=kw.get("man"), sections=kw.get("sections"), published=pub,
               files=kw.get("files"))
    PLACE[name], STATED[name] = placed(P)


# ---------- the real validate.py ----------
def graded(P):
    # started as the harness starts its stages (no -I, -E or -S), so the offline runner's sitecustomize reaches it
    r = subprocess.run([sys.executable, "-B", str(HARNESS / "validate.py"), str(P)], cwd=HARNESS,
                       capture_output=True, text=True, timeout=600)
    rep = (P / "out/validation_report.md").read_text() if (P / "out/validation_report.md").exists() else ""
    m = re.search(r"\*\*Verdict: (PASS|FAIL)\*\*(?: \(failures: ([^)]*)\))?", rep)
    line = re.search(r"^- pages stated for a figure, table or equation[^\n]*$", rep, re.M)
    return {"rc": r.returncode, "verdict": m.group(1) if m else None,
            "failures": [f.strip() for f in (m.group(2) or "").split(",") if f.strip()] if m else [],
            "line": line.group(0) if line else None, "report": rep,
            "stderr": r.stderr[-600:] if r.returncode not in (0, 1) else ""}


GRADED = {
    "base": graded(ROOT / "base"),
    "manifest pages changed": graded(ROOT / "manifest-pages-changed"),
    "paper.md states another page": graded(ROOT / "paper-md-states-another-page"),
    "equations.json states another page": graded(ROOT / "equations-json-states-another-page"),
}
print(json.dumps({"captions": CAPTIONS, "tags": TAGS, "ties": TIES, "boxes": BOXES, "place": PLACE, "stated": STATED,
                  "graded": GRADED}, ensure_ascii=False))

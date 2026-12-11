"""Cases for test/verifier-narrowings.test.ts: a passing bundle, then one change at a time, each graded by the real
validate.py.
Usage: <harness python> verifier_narrowings.py <harness dir> <scratch dir>
Prints JSON {case: {"rc", "verdict", "failures", "stderr"}}.

The paper is synthetic (made here with PyMuPDF; it carries no paper's licence): three US Letter pages with no page
numbers or running heads. Page 1 prints a decimal and a signed number in its text. Page 2 prints Table 1 (a header row
and two rows of decimals) and Figure 1, whose four labels are printed inside the figure. Page 3 ends with a
reference list of three entries. The base paper.md holds every printed line: the table as a Markdown table with its
CSV named under it, the figure's labels in the figure's section, and the reference list, which parts/references.md
holds too. The manifest names the table, the figure and the list as the writer would.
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

TITLE = "Widget Ranking in Small Groups"
WORDS = ("widget ranking order score swap merge stable adjacent pair list method result survey volunteer measure "
         "count group sample batch review pass sort rule test case value error model input output benchmark baseline "
         "variant setting step run trial section study design weight prior signal noise limit bound share median "
         "spread sum product ratio trend gain loss cost").split()
rng = random.Random(20261211)


def sentence(n):
    return " ".join(rng.choice(WORDS) for _ in range(n)).capitalize() + "."


DEC1 = "The mean score rose to 12.5 in the final trial."                   # page 1
NEG1 = "The cost changed by -3.5 over the study."                          # page 1
BODY = {p: [sentence(7) + " " + sentence(5) for _ in range(8)] for p in range(1, 4)}
BODY[1][3:3] = [DEC1, NEG1]
TABLE_CAPTION = "Table 1: Widget scores by group."
TABLE = [["group", "score", "count"], ["alpha", "4.25", "7"], ["beta", "3.75", "9"]]
FIG_CAPTION = "Figure 1: Widget ranks by round."
LABELS = ["round", "rank", "alpha", "gamma"]
REFS = ["[1] Ada Quill. Ranking widgets by score. Journal of Widget Studies, 12:1-9, 2024.",
        "[2] Bram Sorter. Stable merges of adjacent pairs. Widget Letters, 3:44-51, 2025.",
        "[3] Cleo Vance. A survey of widget volunteers. Proceedings of the Widget Conference, 2023."]


def make_pdf(path):
    doc = pymupdf.open()
    for p in range(1, 4):
        page = doc.new_page(width=612, height=792)
        y = 90
        if p == 1:
            page.insert_text((72, y), TITLE, fontsize=16, fontname="helv")
            y += 30
        lines = BODY[p] if p != 2 else BODY[p][:4]
        for line in lines:
            page.insert_text((72, y), line, fontsize=10, fontname="helv")
            y += 14
        if p == 2:
            y += 10
            page.insert_text((72, y), TABLE_CAPTION, fontsize=10, fontname="helv")
            for row in TABLE:
                y += 14
                for k, cell in enumerate(row):
                    page.insert_text((150 + 90 * k, y), cell, fontsize=10, fontname="helv")
            y += 30
            page.draw_rect(pymupdf.Rect(150, y, 450, y + 120), color=(0, 0, 0), width=0.5)
            for k, lab in enumerate(LABELS):      # the labels inside the figure's frame
                page.insert_text((170 + 70 * k, y + 30 + 20 * (k % 2)), lab, fontsize=8, fontname="helv")
            y += 140
            page.insert_text((72, y), FIG_CAPTION, fontsize=10, fontname="helv")
            y += 24
            for line in BODY[p][4:]:
                page.insert_text((72, y), line, fontsize=10, fontname="helv")
                y += 14
        if p == 3:
            y += 14
            page.insert_text((72, y), "References", fontsize=12, fontname="helv")
            for r in REFS:
                y += 16
                page.insert_text((72, y), r, fontsize=9, fontname="helv")
    doc.save(path)


def table_md(rows):
    return "\n".join(["| " + " | ".join(rows[0]) + " |", "|" + "---|" * len(rows[0])]
                     + ["| " + " | ".join(r) + " |" for r in rows[1:]])


def manifest():
    return {"route": "pdf", "text_pdf": "raw/paper.pdf", "ocr": None, "glyph_repair": {"unmapped": 0},
            "broken_math_glyphs": 0, "src_root": "work/figsrc", "labels": {}, "bibliography": [], "prompts": [],
            "source_comments": [], "abstract": None, "equations": [], "furniture": [],
            "figures": [{"id": "fig1", "number": "1", "page": "2", "caption": FIG_CAPTION.split(": ", 1)[1],
                         "source_text": " ".join(LABELS)}],
            "tables": [{"id": "table01", "number": "1", "page": "2", "pages": ["2"],
                        "caption": TABLE_CAPTION.split(": ", 1)[1],
                        "source_text": " ".join(" ".join(r) for r in TABLE)}],
            "equation_engine": "not installed", "title_block": {"source_text": TITLE},
            "references_source": {"3": "References\n" + "\n".join(REFS)}}


class Paper:
    """The pieces paper.md is written from; a case changes some of them before the bundle is written."""

    def __init__(self):
        self.p1 = " ".join(BODY[1])
        self.p2a = " ".join(BODY[2][:4])
        self.table_rows = [list(r) for r in TABLE]
        self.table_data = "*Data: `tables/table01.csv`*"
        self.labels = list(LABELS)
        self.p2b = " ".join(BODY[2][4:])
        self.p3 = " ".join(BODY[3])
        self.refs = list(REFS)
        self.after_refs = ""          # a paragraph after the reference list
        self.files = {"tables/table01.csv": "\n".join(",".join(r) for r in TABLE) + "\n"}   # out/<path> -> text
        self.ref_part = None          # parts/references.md as written over Views' own; "" removes it

    def write(self, d, man):
        V = Views(d / "out", {"title": TITLE, "id": "2611.99998"}, man)
        refs = V.part("references", "\n".join(f"- {r}" for r in self.refs), f"reference list ({len(self.refs)} entries)")
        doc = "\n\n".join(x for x in [
            f"# {TITLE}", "## Paper", self.p1, self.p2a,
            f"**Table 1.** {TABLE_CAPTION.split(': ', 1)[1]}", table_md(self.table_rows), self.table_data,
            f"**Figure 1.** {FIG_CAPTION.split(': ', 1)[1]}", ", ".join(self.labels) + ".",
            self.p2b, self.p3, "## References", refs, self.after_refs] if x) + "\n"
        for rel, text in self.files.items():
            (d / "out" / rel).parent.mkdir(parents=True, exist_ok=True)
            (d / "out" / rel).write_text(text)
        V.write(doc)
        if self.ref_part is not None:
            rp = d / "out/parts/references.md"
            if self.ref_part == "":
                rp.unlink()
            else:
                rp.write_text(self.ref_part)
            # the slim view gives the list itself, so it still expands to paper.md
            slim = d / "out/paper.slim.md"
            slim.write_text(re.sub(r"(?m)^> \*\*Slim view:\*\* .*?→ `parts/references\.md`.*$",
                                   lambda m: "\n".join(f"- {r}" for r in self.refs), slim.read_text()))


def validate(d):
    # started as the harness starts its stages (no -I, -E or -S), so the offline runner's sitecustomize reaches it
    r = subprocess.run([sys.executable, "-B", str(HARNESS / "validate.py"), str(d)], cwd=HARNESS,
                       capture_output=True, text=True, timeout=600)
    rep = (d / "out/validation_report.md").read_text() if (d / "out/validation_report.md").exists() else ""
    m = re.search(r"\*\*Verdict: (PASS|FAIL)\*\*(?: \(failures: ([^)]*)\))?", rep)
    return {"rc": r.returncode, "verdict": m.group(1) if m else None,
            "failures": [f.strip() for f in (m.group(2) or "").split(",") if f.strip()] if m else [],
            "stderr": r.stderr[-400:] if r.returncode not in (0, 1) else ""}


def case(name, edit=None, edit_man=None):
    paper, man = Paper(), manifest()
    if edit:
        edit(paper)
    if edit_man:
        edit_man(man)
    d = ROOT / re.sub(r"\W+", "-", name)
    shutil.rmtree(d, ignore_errors=True)
    for sub in ("raw", "work", "out"):
        (d / sub).mkdir(parents=True)
    shutil.copy(ROOT / "paper.pdf", d / "raw/paper.pdf")
    (d / "raw/no_tex_source").write_text("")
    (d / "work/manifest.json").write_text(json.dumps(man))
    paper.write(d, man)
    return validate(d)


def edit(**changes):
    """A case that sets some of Paper's fields; a callable value gets the field's old value."""
    def apply(paper):
        for k, v in changes.items():
            setattr(paper, k, v(getattr(paper, k)) if callable(v) else v)
    return apply


def add_file(rel, text):
    return lambda files: {**files, rel: text}


# the words of reference [2] in another order, as one paragraph
REF2_WORDS = re.findall(r"[A-Za-z0-9]+", REFS[1])
SHUFFLED_REF2 = " ".join(REF2_WORDS[::-1]) + "."
TWO_NUMBERS = lambda t: t.replace("12.5", "12 5")              # page 1's decimal written as two numbers
NO_SIGN = lambda t: t.replace("-3.5", "3.5")                   # page 1's signed number written without its sign

ROOT.mkdir(parents=True, exist_ok=True)
make_pdf(ROOT / "paper.pdf")
OUT = {"base": case("base")}

# reference list: one entry left out of the list, its words given after the list in another order
OUT["no parts/references.md, and one entry's words after the list in another order"] = case(
    "refs-no-part", edit(refs=lambda r: [r[0], r[2]], after_refs=SHUFFLED_REF2, ref_part=""))
OUT["a parts/references.md that paper.md holds only its first line of, and one entry's words after the list"] = case(
    "refs-first-line", edit(refs=lambda r: [r[0], r[2]], after_refs=SHUFFLED_REF2,
                            ref_part="\n".join(["- " + REFS[0], "- [2] Entry two.", "- [3] Entry three.", "- [4] Entry four."])))

# figure: a label printed inside the figure given only in the figure's JSON file
OUT["a figure label given only in the figure's JSON file"] = case(
    "figure-json", edit(labels=lambda ls: [x for x in ls if x != "gamma"],
                        files=add_file("figures/fig1.json", json.dumps({"labels": ["gamma"]}))))

# numbers: a decimal or a signed number that paper.md does not give, held by a data file
OUT["a decimal from page 1 given in full only by a CSV that paper.md does not name"] = case(
    "num-unnamed", edit(p1=TWO_NUMBERS, files=add_file("tables/extra.csv", "value\n12.5\n")))
OUT["a decimal from page 1 given in full only by the named CSV of the table on page 2"] = case(
    "num-other-page", edit(p1=TWO_NUMBERS, files=add_file("tables/table01.csv",
                                                         "\n".join(",".join(r) for r in TABLE) + "\ndelta,12.5,1\n")))
OUT["a signed number from page 1 given with its sign only by a CSV that paper.md does not name"] = case(
    "neg-unnamed", edit(p1=NO_SIGN, files=add_file("tables/extra.csv", "value\n-3.5\n")))
OUT["a signed number from page 1 given with its sign only by the named CSV of the table on page 2"] = case(
    "neg-other-page", edit(p1=NO_SIGN, files=add_file("tables/table01.csv",
                                                      "\n".join(",".join(r) for r in TABLE) + "\ndelta,-3.5,1\n")))
OUT["a decimal from Table 1 given in full by the table's named CSV"] = case(
    "num-table-named", edit(table_rows=lambda rows: [r if r[0] != "alpha" else ["alpha", "4 25", "7"] for r in rows]))
OUT["a decimal from Table 1 given in full by the table's CSV, which paper.md does not name"] = case(
    "num-table-unnamed", edit(table_rows=lambda rows: [r if r[0] != "alpha" else ["alpha", "4 25", "7"] for r in rows],
                              table_data=""))
print(json.dumps(OUT))

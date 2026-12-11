"""Cases for test/verifier-slim.test.ts: the slim view's pointer lines.
Usage: <harness python> verifier_slim.py <harness dir> <scratch dir>
Prints JSON {"lines": {case: accepted?}, "graded": {case: {"rc", "verdict", "failures", "stderr"}}}.

"lines": a bundle written by views.Views with every kind of part the writers make (a table with its CSV, on the PDF
route's form and on the TeX route's with the CSV's first line; table text in a fence; an agent's figure transcription
with its data files; figure text; a figure's pgfplots data, alone and beside a transcription; a verbatim prompt; the
reference list). Each case changes one pointer line or one file and asks views.slim_part whether the line is the one
the writers write for its part.

"graded": a synthetic one-page paper (made here with PyMuPDF; it carries no paper's licence), graded by the real
validate.py as written and with one pointer line changed.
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
import views  # noqa: E402
from views import Views  # noqa: E402

META = {"title": "Widget Ranking in Small Groups", "id": "2611.99997"}
TABLE = [["group", "score", "count"], ["alpha", "4.25", "7"], ["beta", "3.75", "9"]]
REFS = ["[1] Ada Quill. Ranking widgets by score. Journal of Widget Studies, 12:1-9, 2024.",
        "[2] Bram Sorter. Stable merges of adjacent pairs. Widget Letters, 3:44-51, 2025."]


def table_md(rows):
    return "\n".join(["| " + " | ".join(rows[0]) + " |", "|" + "---|" * len(rows[0])]
                     + ["| " + " | ".join(r) + " |" for r in rows[1:]])


def csv_text(rows):
    return "\n".join(",".join(r) for r in rows) + "\n"


def manifest(**extra):
    return {"route": "pdf", "text_pdf": "raw/paper.pdf", "ocr": None, "glyph_repair": {"unmapped": 0},
            "broken_math_glyphs": 0, "src_root": "work/figsrc", "labels": {}, "bibliography": [], "prompts": [],
            "source_comments": [], "abstract": None, "equations": [], "furniture": [], "figures": [], "tables": [],
            "equation_engine": "not installed", "title_block": {"source_text": META["title"]}, **extra}


# ---------- every kind of part, and the lines views.slim_part accepts ----------

def write_kinds(P):
    """A bundle holding one part of each kind the writers make. Returns {key: pointer line}."""
    shutil.rmtree(P, ignore_errors=True)
    for sub in ("agent/figures", "agent/data", "out/tables", "out/figures"):
        (P / sub).mkdir(parents=True)
    A, O = P / "agent", P / "out"
    (A / "figures/fig1.md").write_text("The widget ranks rise for three rounds, then hold.\n")
    (A / "figures/fig4.md").write_text("Two curves of widget rank against round.\n")
    for name, v in (("fig1.json", {"x": [1, 2]}), ("fig1_a.json", {"x": [3]}), ("fig4.json", {"x": [4]})):
        (A / "data" / name).write_text(json.dumps(v))
        (O / "figures" / name).write_text(json.dumps(v))           # the writers copy agent/data into figures/
    (O / "figures/fig3.json").write_text(json.dumps({"source": "pgfplots", "x": [5]}))
    (O / "tables/table01.csv").write_text(csv_text(TABLE))
    (O / "tables/table03.csv").write_text(csv_text(TABLE))
    (O / "references.json").write_text("[]\n")
    V = Views(O, META, manifest())
    md, tex = table_md(TABLE), (O / "tables/table01.csv").read_text()
    body = [
        "# " + META["title"],
        V.part("table01", md, views.table_what(md), views.table_extra("table01")),
        V.part("table03", md, views.table_what(md), views.table_extra("table03", tex)),
        V.part("table02", views.FENCE_OPEN + "group score\nalpha 4.25" + views.FENCE_CLOSE, views.TABLE_TEXT),
        V.part("fig1", (A / "figures/fig1.md").read_text().strip(), views.FIGURE_TRANSCRIPTION,
               views.figure_data_files(A, "fig1")),
        V.part("fig2", "Text printed inside the figure:\n\n- round\n- rank", views.FIGURE_TEXT),
        V.part("fig3", "| round | rank |\n|---|---|\n| 1 | 2 |", views.FIGURE_DATA, views.figure_data_extra(A, "fig3")),
        V.part("fig4", (A / "figures/fig4.md").read_text().strip(), views.FIGURE_TRANSCRIPTION,
               views.figure_data_files(A, "fig4")),
        V.part("fig4_pgfplots", "| round | rank |\n|---|---|\n| 4 | 1 |", views.FIGURE_DATA,
               views.figure_data_extra(A, "fig4_pgfplots")),
        V.part("prompt1", views.FENCE_OPEN + "Rank the widgets by score." + views.FENCE_CLOSE,
               views.prompt_what(views.FENCE_OPEN + "Rank the widgets by score." + views.FENCE_CLOSE)),
        V.part("references", "\n".join(f"- {r}" for r in REFS), views.references_what("\n".join(f"- {r}" for r in REFS)),
               views.REFERENCES_DATA),
    ]
    V.write("\n\n".join(body) + "\n")
    lines = (O / "paper.slim.md").read_text().split("\n")
    return {re.search(r"`parts/([\w.]+)\.md`", l).group(1): l for l in lines if l.startswith("> **Slim view:**")}


def accepted(P, line):
    return views.slim_part(P, line) is not None


KINDS = ROOT / "kinds"
LINES = {}


def line_case(name, key, change=None, files=None):
    """Write the bundle, change one file (files: callable on the bundle) or the pointer line of <key>, and ask."""
    ptr = write_kinds(KINDS)
    if files:
        files(KINDS)
    line = change(ptr[key]) if change else ptr[key]
    LINES[name] = accepted(KINDS, line)


ptr = write_kinds(KINDS)
LINES["base: every pointer line the writers wrote"] = all(accepted(KINDS, l) for l in ptr.values())
LINES["base: pointer kinds"] = sorted(ptr)
# what a table pointer says it omits: the table has a header row, a rule and two rows of cells
LINES["base: table01 description"] = [ptr["table01"].split(" omitted ")[0]]
# the data file a pgfplots part names: its own, and none beside a transcription whose agent wrote the figure's data
LINES["base: pgfplots data named"] = [ptr[k].split(".md`", 1)[1] for k in ("fig3", "fig4_pgfplots")]
# a line the writers do not write
line_case("text appended after the part's path", "fig2", lambda l: l + " (read with the appendix)")
line_case("text appended after a table's columns", "table03", lambda l: l + ", total")
line_case("text before the arrow", "fig2", lambda l: l.replace(" → ", " and its summary → "))
line_case("a wrong row count", "table01", lambda l: l.replace("table (2 rows)", "table (3 rows)"))
line_case("a wrong token count", "fig2", lambda l: re.sub(r"\((\d+) tokens\)", lambda m: f"({int(m.group(1)) + 1} tokens)", l))
line_case("a wrong entry count", "references", lambda l: l.replace("(2 entries)", "(3 entries)"))
line_case("a wrong word count", "prompt1", lambda l: l.replace("(5 words)", "(6 words)"))
line_case("another table's CSV", "table01", lambda l: l.replace("tables/table01.csv", "tables/table03.csv"))
line_case("a part file that does not exist", "fig2", lambda l: l.replace("parts/fig2.md", "parts/fig9.md"))
line_case("the table's CSV missing", "table01", files=lambda P: (P / "out/tables/table01.csv").unlink())
line_case("references.json missing", "references", files=lambda P: (P / "out/references.json").unlink())
line_case("a data file of the transcription missing", "fig1", files=lambda P: (P / "out/figures/fig1_a.json").unlink())
line_case("the pgfplots data file missing", "fig3", files=lambda P: (P / "out/figures/fig3.json").unlink())
line_case("another row as the columns", "table03", lambda l: l.replace("columns: group,score,count", "columns: alpha,4.25,7"))
line_case("a data file the transcription does not name", "fig1", lambda l: l + " · data: `figures/fig3.json`")
line_case("another figure's data file", "fig3", lambda l: l.replace("figures/fig3.json", "figures/fig4.json"))
line_case("a data file beside a transcription whose agent wrote it", "fig4_pgfplots",
          lambda l: l + " · data: `figures/fig4.json`")
line_case("a transcription that is not the agent's file", "fig1",
          files=lambda P: (P / "agent/figures/fig1.md").write_text("The widget ranks fall.\n"))
line_case("figure text where the agent wrote a transcription", "fig1",
          lambda l: l.replace("figure transcription", "figure text").split(" · data:")[0])
line_case("a format character in the line", "fig2", lambda l: l.replace("figure text", "figure​text"))
line_case("a format character in the CSV's first line", "table03",
          lambda l: l.replace("group,score", "group​,score"),
          files=lambda P: (P / "out/tables/table03.csv").write_text(csv_text(TABLE).replace("group,", "group​,", 1)))
line_case("an HTML comment in the CSV's first line", "table03",
          lambda l: l.replace("group,score", "group<!-- x -->,score"),
          files=lambda P: (P / "out/tables/table03.csv").write_text(csv_text(TABLE).replace("group,", "group<!-- x -->,", 1)))


# ---------- the real validate.py on a one-page paper ----------

BODY = ["Widget ranking order score swap merge stable adjacent pair list method result survey.",
        "Volunteer measure count group sample batch review pass sort rule test case value error.",
        "Model input output benchmark baseline variant setting step run trial section study design.",
        "Weight prior signal noise limit bound share median spread sum product ratio trend gain."]
CAPTION = "Table 1: Widget scores by group."


def make_pdf(path):
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    y = 90
    page.insert_text((72, y), META["title"], fontsize=16, fontname="helv")
    y += 30
    for line in BODY:
        page.insert_text((72, y), line, fontsize=10, fontname="helv")
        y += 14
    y += 10
    page.insert_text((72, y), CAPTION, fontsize=10, fontname="helv")
    for row in TABLE:
        y += 14
        for k, cell in enumerate(row):
            page.insert_text((150 + 90 * k, y), cell, fontsize=10, fontname="helv")
    y += 30
    page.insert_text((72, y), "References", fontsize=12, fontname="helv")
    for r in REFS:
        y += 16
        page.insert_text((72, y), r, fontsize=9, fontname="helv")
    doc.save(path)


def paper(P, slim_edit=None):
    shutil.rmtree(P, ignore_errors=True)
    for sub in ("raw", "work", "out/tables"):
        (P / sub).mkdir(parents=True)
    shutil.copy(ROOT / "paper.pdf", P / "raw/paper.pdf")
    (P / "raw/no_tex_source").write_text("")
    man = manifest(tables=[{"id": "table01", "number": "1", "page": "1", "pages": ["1"],
                            "caption": CAPTION.split(": ", 1)[1], "source_text": " ".join(" ".join(r) for r in TABLE)}],
                   references_source={"1": "References\n" + "\n".join(REFS)})
    (P / "work/manifest.json").write_text(json.dumps(man))
    O = P / "out"
    (O / "tables/table01.csv").write_text(csv_text(TABLE))
    (O / "references.json").write_text("[]\n")
    V = Views(O, META, man)
    md, refs = table_md(TABLE), "\n".join(f"- {r}" for r in REFS)
    V.write("\n\n".join([
        f"# {META['title']}", "## Paper", " ".join(BODY), f"**Table 1.** {CAPTION.split(': ', 1)[1]}",
        V.part("table01", md, views.table_what(md), views.table_extra("table01")), "*Data: `tables/table01.csv`*",
        "## References", V.part("references", refs, views.references_what(refs), views.REFERENCES_DATA)]) + "\n")
    if slim_edit:
        s = O / "paper.slim.md"
        s.write_text(slim_edit(s.read_text()))
    # started as the harness starts its stages (no -I, -E or -S), so the offline runner's sitecustomize reaches it
    r = subprocess.run([sys.executable, "-B", str(HARNESS / "validate.py"), str(P)], cwd=HARNESS,
                       capture_output=True, text=True, timeout=600)
    rep = (O / "validation_report.md").read_text() if (O / "validation_report.md").exists() else ""
    m = re.search(r"\*\*Verdict: (PASS|FAIL)\*\*(?: \(failures: ([^)]*)\))?", rep)
    line = re.search(r"^- pointer lines in paper\.slim\.md[^\n]*$", rep, re.M)
    return {"rc": r.returncode, "verdict": m.group(1) if m else None,
            "failures": [f.strip() for f in (m.group(2) or "").split(",") if f.strip()] if m else [],
            "pointer_line": line.group(0) if line else None,
            "stderr": r.stderr[-400:] if r.returncode not in (0, 1) else ""}


ROOT.mkdir(parents=True, exist_ok=True)
make_pdf(ROOT / "paper.pdf")
GRADED = {
    "base": paper(ROOT / "base"),
    "text appended to a pointer line": paper(
        ROOT / "appended", lambda s: re.sub(r"(?m)^(> \*\*Slim view:\*\* reference list.*)$", r"\1 · see the appendix", s)),
}
print(json.dumps({"lines": LINES, "graded": GRADED}))

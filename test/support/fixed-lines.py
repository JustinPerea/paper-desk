"""The fixed lines the harness writes around figures, tables and displays, and which paper.md lines validate.py
excuses as one.

Usage: python3 -I -B fixed-lines.py <harness dir>. Prints JSON with four parts.

- "writers": for a set of inputs, whether fixed_notes' functions give the text the PDF route and latex_tables wrote
  before they called them (the old format strings are copied below).
- "mirror": each line of assemble.py's (the TeX route's) own writers that fixed_notes mirrors, and whether
  assemble.py still holds it word for word.
- "lines": fixed_notes.excused and head_of on lines in a bundle made here (out/ with files, a manifest).
- "real": draws a one-page paper with a display, a captioned picture with text inside it, a ruled table and a picture
  with no caption; writes an agent transcription for the uncaptioned picture and an agent equation file; runs
  assemble_pdf.py and validate.py on it as the harness runs them; then writes each form below in place of the line
  assemble_pdf wrote, in paper.md and paper.slim.md, and runs validate.py again. Per form: the verdict's failures,
  the paper.md lines the report counts as inserted, and how many more prose tokens section 1b grades than as written.
The scripts are started without -I, so that they import their siblings and stay offline (test/support/offline-python).
"""
import json, os, pathlib, re, subprocess, sys, tempfile

H = pathlib.Path(sys.argv[1]).resolve()
sys.path.insert(0, str(H))
import pymupdf  # noqa: E402
import fixed_notes as F  # noqa: E402

TRANSCRIBED = "The transcription below was written during extraction; it is not text from the paper."

# ---------- the writers, against the format strings they replaced ----------


def old_figure(n, rest, label, images, page):
    shots = ", ".join(f"`{i}`" for i in images) or "none (no picture found for this caption)"
    return (f"**Figure {n}.** {rest}".rstrip() + f"\n\n*Printed label: \"{label}\". Image: {shots} (page {page} of "
            f"the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*")


def old_table(num, rest, label, pages):
    span = f" Printed across pages {pages[0]}–{pages[-1]}; the header row repeated on later pages is given once." \
        if len(pages) > 1 else ""
    return f"**Table {num}.** {rest}".rstrip() + f"\n\n*Printed label: \"{label}\".{span}*"


def old_uncaptioned(what, name, page, transcribed):
    if transcribed:
        return (f"**{what} (unnumbered).**\n\n*Image: `figures/{name}.png` (page {page} of the PDF, cropped; "
                f"no caption found). The transcription below was written during extraction; it is not text from the paper.*")
    return f"**{what} (unnumbered).**\n\n*Image: `figures/{name}.png` (page {page} of the PDF, cropped; no caption found).*"


def old_eq(tags, eid):
    return (f"**Eq. ({tags[0]}).**" if len(tags) == 1 else f"**Eq. ({tags[0]}) to ({tags[-1]}).**" if tags
            else f"**Unnumbered equation ({eid}).**")


def old_latex_title(t):
    title = f"Table {t['number']}" + (f", part {t['part']}" if t.get("part") else "") if t["number"] else "Table (unnumbered)"
    return f"**{title}.** {t['caption']}".rstrip()


writers = []
for n, rest, label, images, page in (("1", "Widget counts.", "Figure 1", ["figures/fig1.png"], 3),
                                     ("S4", "", "Supplementary Figure 4", [], "12"),
                                     ("2b", "Two panels.", "FIG. 2b", ["figures/fig2b.png", "figures/fig2b_2.png"], 1)):
    writers.append(F.head("Figure", n, rest) + "\n\n" + F.figure_label(label, images, page)
                   == old_figure(n, rest, label, images, page))
for num, rest, label, pages in (("1", "Totals.", "Table 1", [4]), ("3", "", "TABLE III", [2, 3, 5]),
                                ("S2a", "Wide.", "Supplementary Table S2a", [7, 8])):
    writers.append(F.head("Table", num, rest) + "\n\n" + F.table_label(label, pages) == old_table(num, rest, label, pages))
for what in ("Figure", "Table"):
    for t in (True, False):
        writers.append(F.head(what, None) + "\n\n" + F.uncaptioned("unnumbered3", 9, t)
                       == old_uncaptioned(what, "unnumbered3", 9, t))
for tags, eid in ((["1"], "eq1"), (["2", "3", "4"], "eq2"), ([], "eq9")):
    writers.append(F.equation_head(tags, eid) == old_eq(tags, eid))
for t in ({"number": "2", "caption": "Bins."}, {"number": "2", "part": "2", "caption": "Bins, continued."},
          {"number": None, "caption": "Unnamed."}, {"number": "4", "caption": ""}):
    writers.append(F.head("Table", t["number"], t["caption"], t.get("part")) == old_latex_title(t))
writers.append(F.data("table01") == "*Data: `tables/table01.csv`*")
writers.append(F.crop("equations/eq3.png") == "*Crop of the printed display: `equations/eq3.png`.*")

# ---------- assemble.py's own lines, which fixed_notes mirrors ----------
asm = (H / "assemble.py").read_text(encoding="utf-8")
MIRROR = [
    'return ("Text printed inside the figure, machine-extracted from the vector PDF in block order "\n'
    '            "(positions and meaning not interpreted; raised and lowered characters are marked ^{…} and _{…}):\\n\\n"',
    'where = f"page {f[\'page\']} of the PDF" if f.get("page") else "page not labelled in the source"',
    'shots = ", ".join(f"`{i}`" for i in images) or "none (no image file in the source)"',
    'kind = "Image" if len(images) <= 1 else "Images"',
    'kind, where = "Image (whole PDF page; the figure is drawn in LaTeX)", where',
    'kind = "Image (the figure is drawn in LaTeX; cropped from the PDF, vector copy `work/figsrc/" + fid + ".pdf`)"',
    'title = f"**Figure {n}.**" if n else "**Figure (unnumbered).**"',
    'return (f"{title} {f[\'caption\']}".rstrip() + f"\\n\\n*{kind}: {shots} ({where}). The transcription below was written "\n'
    '            f"during extraction; it is not text from the paper.*\\n\\n{body}")',
    'f"\\n\\n*Data: `tables/{key}.csv`*")',
    'head = ((f"**Eq. ({nums[0]}).**\\n\\n" if len(nums) == 1 else f"**Eq. ({nums[0]}) to ({nums[-1]}).**\\n\\n") if nums\n'
    '            else f"**Unnumbered equation ({e[\'id\']}).**\\n\\n")',
]
mirror = {m.split("\n")[0][:60]: m in asm for m in MIRROR}
# the mirror's values: what those lines write, from fixed_notes
mirror_values = [
    F.TEX_PRINTED_INSIDE == ("Text printed inside the figure, machine-extracted from the vector PDF in block order "
                             "(positions and meaning not interpreted; raised and lowered characters are marked ^{…} and _{…}):"),
    F.TEX_NO_IMAGE == "none (no image file in the source)",
    F.TEX_KINDS == ("Image", "Images", "Image (whole PDF page; the figure is drawn in LaTeX)",
                    "Image (the figure is drawn in LaTeX; cropped from the PDF, vector copy `work/figsrc/{fid}.pdf`)"),
    F.TEX_PLACES == ("page {page} of the PDF", "page not labelled in the source"),
    F.tex_figure("Images", ["figures/fig2.png", "figures/fig2_2.png"], "page 4 of the PDF")
    == f"*Images: `figures/fig2.png`, `figures/fig2_2.png` (page 4 of the PDF). {TRANSCRIBED}*",
]

# ---------- fixed_notes.excused and head_of on a bundle made here ----------
MAN = {"figures": [{"id": "fig1", "number": "1"}, {"id": "fig2b", "number": "2b"}, {"id": "figU1", "number": None},
                   {"id": "figS4", "number": "S4"}],
       "tables": [{"id": "table01", "number": "1"}, {"id": "table02", "number": "2", "part": "2"},
                  {"id": "tableU1", "number": None}],
       "equations": [{"id": "eq1", "number": "1", "numbers": ["1"]}, {"id": "eq2", "number": "2", "numbers": ["2", "3"]},
                     {"id": "eq3", "number": None, "numbers": []}, {"id": "eq4", "number": "B.1", "numbers": ["B.1"]}]}
EXCUSED = {
    "figure label": F.figure_label("Figure 1", ["figures/fig1.png"], 3),
    "figure label, two images": F.figure_label("Fig. 2b", ["figures/fig2b.png", "figures/fig2b_2.png"], 3),
    "figure label, no picture": F.figure_label("Supplementary Figure 4", [], 12),
    "figure label, roman table label": F.table_label("TABLE III", [2]),
    "table label across pages": F.table_label("Table 1", [2, 3]),
    "uncaptioned": F.uncaptioned("unnumbered1", 5, False),
    "uncaptioned, transcribed": F.uncaptioned("unnumbered1", 5, True),
    "data": F.data("table01"),
    "crop": F.crop("equations/eq1.png"),
    "text printed inside": F.PRINTED_INSIDE,
    "text printed inside, TeX": F.TEX_PRINTED_INSIDE,
    "table printed with the figure": F.LEGEND_TABLE,
    "TeX figure": F.tex_figure("Image", ["figures/fig1.png"], "page 3 of the PDF"),
    "TeX figure, page not labelled": F.tex_figure("Images", ["figures/fig2b.png", "figures/fig2b_2.png"],
                                                  "page not labelled in the source"),
    "TeX figure, no image": F.tex_figure("Image", [], "page not labelled in the source"),
    "TeX figure, whole page": F.tex_figure("Image (whole PDF page; the figure is drawn in LaTeX)",
                                           ["figures/fig1_page3.png"], "page 3 of the PDF"),
    "TeX figure, vector copy": F.tex_figure(F.TEX_KINDS[3].format(fid="fig1"), ["figures/fig1.png"], "page 3 of the PDF"),
    "head alone": F.head("Figure", None),
    "head alone, numbered": F.head("Figure", "1"),
    "equation": F.equation_head(["1"], "eq1"),
    "equation range": F.equation_head(["2", "3"], "eq2"),
    "equation, appendix tag": F.equation_head(["B.1"], "eq4"),
    "unnumbered equation": F.equation_head([], "eq3"),
}
NOT_EXCUSED = {
    "a sentence after": F.data("table01") + " Checked by hand.",
    "a sentence before": "Checked by hand. " + F.data("table01"),
    "a word changed": F.figure_label("Figure 1", ["figures/fig1.png"], 3).replace("cropped", "trimmed"),
    "a label with words": F.figure_label("Figure 1 as checked", ["figures/fig1.png"], 3),
    "a label outside the set": F.figure_label("Chart 1", ["figures/fig1.png"], 3),
    "a page in words": F.figure_label("Figure 1", ["figures/fig1.png"], "three"),
    "a page in Arabic-Indic digits": F.figure_label("Figure 1", ["figures/fig1.png"], "٣"),
    "an image not in the bundle": F.figure_label("Figure 1", ["figures/fig7.png"], 3),
    "an image a folder": F.figure_label("Figure 1", ["figures/fig8.png"], 3),
    "an image a link": F.figure_label("Figure 1", ["figures/fig9.png"], 3),
    "an image with words in its name": F.figure_label("Figure 1", ["figures/fig1-checked-by-hand.png"], 3),
    "an image outside figures/": F.figure_label("Figure 1", ["tables/fig1.png"], 3),
    "one of two images not in the bundle": F.figure_label("Fig. 2b", ["figures/fig2b.png", "figures/fig2b_3.png"], 3),
    "a CSV not in the bundle": F.data("table09"),
    "a CSV with words in its name": F.data("table01_checked"),
    "a crop not in the bundle": F.crop("equations/eq7.png"),
    "a vector copy not in the bundle": F.tex_figure(F.TEX_KINDS[3].format(fid="fig2b"), ["figures/fig1.png"],
                                                    "page 3 of the PDF"),
    "a TeX kind outside the set": F.tex_figure("Image (redrawn by hand)", ["figures/fig1.png"], "page 3 of the PDF"),
    "an equation tag the manifest lacks": F.equation_head(["7"], "eq7"),
    "an equation range the manifest lacks": F.equation_head(["2", "4"], "eq2"),
    "an equation tag with a space": F.equation_head(["1 checked"], "eq1"),
    "an unnumbered equation the manifest numbers": F.equation_head([], "eq1"),
    "a head the manifest lacks": F.head("Figure", "7"),
    "a head with a caption": F.head("Figure", "1", "Widget counts."),
}
HEADS = {
    "figure": (F.head("Figure", "1", "Widget counts."), "**Figure 1.**"),
    "figure with panel letter": (F.head("Figure", "2b", "Two panels."), "**Figure 2b.**"),
    "supplementary figure": (F.head("Figure", "S4", "More."), "**Figure S4.**"),
    "unnumbered figure": (F.head("Figure", None, "(a) Left."), "**Figure (unnumbered).**"),
    "table": (F.head("Table", "1", "Totals."), "**Table 1.**"),
    "table part": (F.head("Table", "2", "Continued.", "2"), "**Table 2, part 2.**"),
    "unnumbered table": (F.head("Table", None, "Totals."), "**Table (unnumbered).**"),
    "a number the manifest lacks": (F.head("Figure", "7", "Widget counts."), None),
    "a part the manifest lacks": (F.head("Table", "2", "Continued.", "3"), None),
    "table 2 without its part": (F.head("Table", "2", "Continued."), None),
    "no space after the head": ("**Figure 1.**Widget counts.", None),
    "a number with words": ("**Figure 1 as checked.** Widget counts.", None),
}
with tempfile.TemporaryDirectory() as tmp:
    out = pathlib.Path(tmp) / "paper/out"
    for d in ("figures", "tables", "equations"):
        (out / d).mkdir(parents=True)
    (out.parent / "work/figsrc").mkdir(parents=True)
    for f in ("figures/fig1.png", "figures/fig2b.png", "figures/fig2b_2.png", "figures/fig1_page3.png",
              "figures/unnumbered1.png", "figures/fig1-checked-by-hand.png", "tables/table01.csv",
              "tables/table01_checked.csv", "tables/fig1.png", "equations/eq1.png", "equations/eq7.png"):
        (out / f).write_bytes(b"x")
    (out.parent / "work/figsrc/fig1.pdf").write_bytes(b"x")
    (out / "equations/eq7.png").unlink()
    (out / "figures/fig8.png").mkdir()
    (pathlib.Path(tmp) / "fig9.png").write_bytes(b"x")
    (out / "figures/fig9.png").symlink_to(pathlib.Path(tmp) / "fig9.png")
    lines = {"excused": {k: F.excused(v, out, MAN) for k, v in EXCUSED.items()},
             "not excused": {k: F.excused(v, out, MAN) for k, v in NOT_EXCUSED.items()},
             "heads": {k: F.head_of(line, MAN) == want for k, (line, want) in HEADS.items()},
             "no manifest": {k: F.excused(EXCUSED[k], out, None) for k in ("equation", "head alone", "data")}}

# ---------- the real harness on a one-page paper ----------
PARA = ("Widgets are counted by the sorter and each count is kept for the night report. The sorter runs every hour "
        "and writes one line per bin, so a missing bin shows up at once. We define the total as follows.")
# words the paper does not print, more than half of any line they are added to
SENT = ("Calibration drifted badly during storms, invalidating these readings entirely, according to maintenance "
        "logs kept offsite.")


def paper(p):
    (p / "raw").mkdir(parents=True)
    doc = pymupdf.open()
    pg = doc.new_page(width=612, height=792)
    pg.insert_text((200, 80), "Counting Widgets", fontsize=18, fontname="tibo")
    pg.insert_text((260, 105), "A. Person", fontsize=11, fontname="tiro")
    pg.insert_text((72, 150), "1  Introduction", fontsize=12, fontname="tibo")
    pg.insert_textbox(pymupdf.Rect(72, 160, 540, 230), PARA, fontsize=10, fontname="tiro")
    pg.insert_text((250, 250), "x = a + b", fontsize=11, fontname="tiit")
    pg.insert_text((520, 250), "(1)", fontsize=10, fontname="tiro")
    pg.insert_textbox(pymupdf.Rect(72, 268, 540, 300), "where a and b are the two bins counted by the sorter.",
                      fontsize=10, fontname="tiro")
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 200, 120), False)
    pix.set_rect(pix.irect, (200, 220, 240))
    pix.set_rect(pymupdf.IRect(20, 20, 90, 100), (40, 80, 160))
    pg.insert_image(pymupdf.Rect(180, 310, 430, 430), pixmap=pix)
    pg.insert_text((200, 425), "north", fontsize=8, fontname="helv")
    pg.insert_textbox(pymupdf.Rect(72, 440, 540, 470), "Figure 1: Widget counts per bin over one night of sorting.",
                      fontsize=9, fontname="tiro")
    pg.insert_textbox(pymupdf.Rect(72, 495, 540, 515), "Table 1: Bin totals for the first night.", fontsize=9,
                      fontname="tiro")
    x0, x1, ys = 150, 460, [520, 540, 560, 580]
    for y in ys:
        pg.draw_line((x0, y), (x1, y), width=0.6)
    for k, row in enumerate([("Bin", "Count"), ("north", "412"), ("south", "388")]):
        pg.insert_text((x0 + 10, ys[k] + 14), row[0], fontsize=9, fontname="tiro")
        pg.insert_text((330, ys[k] + 14), row[1], fontsize=9, fontname="tiro")
    pg.insert_textbox(pymupdf.Rect(72, 600, 540, 650), PARA, fontsize=10, fontname="tiro")
    pg.insert_image(pymupdf.Rect(250, 660, 360, 740), pixmap=pix)
    doc.save(p / "raw/paper.pdf")
    (p / "raw/metadata.json").write_text(json.dumps({"id": "test", "title": "Counting Widgets",
                                                     "authors": ["A. Person"], "abstract": ""}))
    (p / "agent/figures").mkdir(parents=True)
    (p / "agent/equations").mkdir(parents=True)
    (p / "agent/figures/unnumbered1.md").write_text("A blue block on a pale field.\n")
    (p / "agent/equations/eq1.md").write_text("**Eq. (1).**\n\n```text\nx = a + b (1)\n```\n")


def harness(script, p):
    r = subprocess.run([sys.executable, "-B", str(H / script), str(p)], cwd=H, capture_output=True, text=True)
    return r.returncode, r.stdout + r.stderr


def verdict(p, base=None):
    report = (p / "out/validation_report.md").read_text(encoding="utf-8")
    failures = re.search(r"\*\*Verdict: \w+\*\*(?: \(failures: ([^)]*)\))?", report).group(1) or ""
    graded = int(re.search(r"\((\d+)/(\d+) prose tokens\)", report).group(2))
    v = {"failures": [f for f in failures.split(", ") if f],
         "inserted lines": sorted({int(m) for m in re.findall(r"^  - L(\d+): `", report, re.M)})}
    return {**v, "graded": graded} if base is None else {**v, "more graded": graded - base}


real = {}
with tempfile.TemporaryDirectory() as tmp:
    p = pathlib.Path(tmp) / "paper"
    paper(p)
    real["assemble_pdf"], log = harness("assemble_pdf.py", p)
    md = (p / "out/paper.md").read_text(encoding="utf-8")
    slim = (p / "out/paper.slim.md").read_text(encoding="utf-8")
    md_lines = md.splitlines()
    starts = {"figure head": "**Figure 1.**", "figure label": "*Printed label: \"Figure 1\"",
              "text printed inside": "Text printed inside", "table head": "**Table 1.**",
              "table label": "*Printed label: \"Table 1\"", "data": "*Data:", "crop": "*Crop of the printed display:",
              "uncaptioned head": "**Figure (unnumbered).**", "uncaptioned": "*Image: `figures/unnumbered1.png`"}
    found = {k: next((l for l in md_lines if l.startswith(s)), None) for k, s in starts.items()}
    real["written"] = {k: v is not None for k, v in found.items()}
    real["validate"], _ = harness("validate.py", p)
    real["as written"] = verdict(p)
    base = real["as written"]["graded"]
    real["line"] = {k: md_lines.index(v) + 1 for k, v in found.items() if v is not None}
    (p / "out/tables/table01-checked-by-hand.csv").write_text("x\n")
    forms = {}
    for k, line in found.items():
        if line is None:
            continue
        forms[f"{k}: a sentence after"] = (line, f"{line} {SENT}")
        forms[f"{k}: a sentence before"] = (line, f"{SENT} {line}")
    forms["figure head: the caption replaced"] = (found["figure head"], f"**Figure 1.** {SENT}")
    forms["figure head: a number the manifest lacks"] = (found["figure head"],
                                                        found["figure head"].replace("**Figure 1.**", "**Figure 9.**"))
    forms["figure label: an image not in the bundle"] = (found["figure label"],
                                                        found["figure label"].replace("fig1.png", "fig7.png"))
    forms["data: a CSV with words in its name"] = (found["data"], "*Data: `tables/table01-checked-by-hand.csv`*")
    forms["data: a CSV not in the bundle"] = (found["data"], "*Data: `tables/table09.csv`*")
    forms["crop: a crop not in the bundle"] = (found["crop"], "*Crop of the printed display: `equations/eq7.png`.*")
    for name, (old, new) in forms.items():
        (p / "out/paper.md").write_text(md.replace(old, new, 1), encoding="utf-8")
        (p / "out/paper.slim.md").write_text(slim.replace(old, new, 1), encoding="utf-8")
        harness("validate.py", p)
        real[name] = verdict(p, base)
    (p / "out/paper.md").write_text(md, encoding="utf-8")
    (p / "out/paper.slim.md").write_text(slim, encoding="utf-8")
    harness("validate.py", p)
    real["restored"] = verdict(p, base)
print(json.dumps({"writers": writers, "mirror": mirror, "mirror values": mirror_values, "lines": lines, "real": real},
                 ensure_ascii=False, indent=1))

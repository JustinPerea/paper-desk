"""Writes the table-grid fixtures: test/fixtures/table-grid-synthetic.pdf (invented tables, one per page) and
test/fixtures/table-grid.json (what the harness's table grid reads for each case).

Usage, with the harness's Python (PyMuPDF and pymupdf4llm, as pinned in its pyproject.toml):
    python table-grid-gen.py <harness dir> [<folder holding the six papers' arXiv PDFs, named <id>.pdf>]

Each synthetic case records the layout model's table box for its page (layout "model") or, where the model reads
the synthetic table correctly, cells written here in the shape of the model's mistake on a real paper (layout
"hand"); the page's words (pdftext.script_words), each PDF text line's font and direction (table_grid.line_info),
its horizontal rules (table_grid.hrules) and the counts of the paper's words and hyphenated pairs that a line break
in the table could look up (hyphenation.Evidence, as assemble_pdf builds it). With the papers' folder, the cases on the six CC BY papers are recorded too:
their layout boxes, cut to the words and rules near each table. The PDF itself is kept for reference; the tests
read only the JSON, so they run without PyMuPDF.
"""
import json
import random
import re
import sys
from pathlib import Path

import pymupdf

ROOT = Path(__file__).resolve().parents[2]
PDF = ROOT / "test/fixtures/table-grid-synthetic.pdf"
OUT = ROOT / "test/fixtures/table-grid.json"
F = pymupdf.Font("tiro")
SIZE = 8
ASC, DESC = F.ascender * SIZE, -F.descender * SIZE       # a word's box: baseline - ASC to baseline + DESC
H = ASC + DESC


def width(text, font="tiro"):
    return pymupdf.get_text_length(text, fontname=font, fontsize=SIZE)


def put(page, x, y, text, font="tiro", rotate=0):
    page.insert_text((x, y), text, fontname=font, fontsize=SIZE, rotate=rotate)


def words_at(page, x, y, words, gaps, font="tiro"):
    """Words written one by one from x, gaps[i] points between word i and i + 1: a justified or math-spaced line."""
    for i, w in enumerate(words):
        put(page, x, y, w, font)
        x += width(w, font) + (gaps[i] if i < len(gaps) else 0)


def right(page, x1, y, text, font="tiro"):
    put(page, x1 - width(text, font), y, text, font)


def centre(page, xc, y, text, font="tiro"):
    put(page, xc - width(text, font) / 2, y, text, font)


def rule(page, x0, x1, y, w=0.4):
    page.draw_line((x0, y), (x1, y), width=w)


def caption(page, text, y=80):
    page.insert_text((72, y), text, fontname="tiro", fontsize=9)


def band(*baselines):
    """A layout row's y-extent covering the printed lines at these baselines."""
    return [min(baselines) - ASC - 0.5, max(baselines) + DESC + 0.5]


def hand(xs, rows):
    """Layout cells written by hand: column starts xs (the last item is the right edge) and row bands."""
    return {"cells": [[[xs[j], r[0], xs[j + 1], r[1]] for j in range(len(xs) - 1)] for r in rows],
            "extract": [[""] * (len(xs) - 1) for _ in rows]}


CASES = []


def case(name, cause, page, layout="model", t=None, **extra):
    CASES.append({"name": name, "cause": cause, "page": page.number + 1, "layout": layout, "t": t, **extra})


# --- pages -----------------------------------------------------------------------------------------------------

def blank_column(doc):
    """A Notes column with its own header and gutter, empty in every data row. Model layout: must stay. Hand
    layout with a boundary through the first column's words: the columns are fitted again, Notes kept."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 1: Scores with a notes column left blank.")
    x = [100, 220, 290, 380, 450]
    rule(page, 96, 500, 92, 0.8)
    for c, s in zip(x, ["Model", "Score", "Rank", "Notes", "Total"]):
        put(page, c, 104, s)
    rule(page, 96, 500, 108)
    rows = [("Alpha", "0.71", "2", "13.4"), ("Beta", "0.64", "3", "11.9"), ("Gamma", "0.80", "1", "15.2"),
            ("Delta", "0.52", "4", "9.8")]
    for i, (m, s, r, t) in enumerate(rows):
        for c, v in zip([x[0], x[1], x[2], x[4]], [m, s, r, t]):
            put(page, c, 120 + 12 * i, v)
    rule(page, 96, 500, 164, 0.8)
    case("blank-column", "guard: a column empty in every data row keeps its own header and gutter", page)
    xs = [96, 112, 200, 270, 360, 430, 470]       # a boundary at 112 runs through every first-column word
    case("blank-column-refit", "columns: a layout boundary through words is fitted again; the blank column stays",
         page, "hand", hand(xs, [band(104)] + [band(120 + 12 * i) for i in range(4)]))


def two_level(doc):
    """Group headers over pairs of sub-columns, with \\cmidrule under each. Model layout: must stay. Hand layout
    with one boundary missing (q_L and q_W in one column): fitted again, the group header still over both."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 2: Quality and cost per subtask.")
    rule(page, 96, 520, 92, 0.8)
    centre(page, 275, 104, "Quality")
    centre(page, 425, 104, "Cost")
    rule(page, 220, 330, 108)
    rule(page, 370, 480, 108)
    x = [100, 225, 285, 375, 435]
    for c, s in zip(x, ["Subtask", "q_L", "q_W", "Lead", "Worker"]):
        put(page, c, 120, s)
    rule(page, 96, 520, 124)
    rows = [("Planning", "8.2", "6.4", ".038", ".005"), ("Scaffold", "7.6", "6.0", ".041", ".007"),
            ("Backend", "7.1", "5.2", ".052", ".009"), ("Styling", "7.2", "7.2", ".030", ".004")]
    for i, vals in enumerate(rows):
        for c, v in zip(x, vals):
            put(page, c, 136 + 12 * i, v)
    rule(page, 96, 520, 180, 0.8)
    case("two-level", "guard: a two-level header keeps its sub-columns", page)
    xs = [96, 179, 340, 413, 500]                   # no boundary between q_L and q_W
    case("two-level-refit", "columns: a missing boundary between two sub-columns is fitted again", page, "hand",
         hand(xs, [band(104), band(120)] + [band(136 + 12 * i) for i in range(4)]))


def section_label(doc):
    """Label rows ("Baselines", "Ours", in italic) with empty cells after them. Model layout: must stay. Hand
    layout that puts each label in one row with the data row under it: the label is a row of its own."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 3: Accuracy by method family.")
    x = [100, 260, 340, 420]
    rule(page, 96, 470, 92, 0.8)
    for c, s in zip(x, ["Method", "Easy", "Medium", "Hard"]):
        put(page, c, 104, s)
    rule(page, 96, 470, 108)
    y, ys = 120, []
    for label, rows in [("Baselines", [("Greedy search", "61.2", "44.0", "20.3"), ("Beam search", "63.5", "45.1", "22.8")]),
                        ("Ours", [("Guided search", "70.4", "52.6", "31.0"), ("Guided search + replay", "72.9", "55.3", "33.4")])]:
        put(page, x[0], y, label, "tiit")
        ys.append([y])
        y += 12
        for k, vals in enumerate(rows):
            for c, v in zip(x, vals):
                put(page, c, y, v)
            if k == 0:
                ys[-1].append(y)
            else:
                ys.append([y])
            y += 12
    rule(page, 96, 470, y - 6, 0.8)
    case("section-label", "guard: a section label row stays a row of its own", page)
    case("label-row-font", "rows: a label line in its own font, in one layout row with the data row under it",
         page, "hand", hand([96, 240, 320, 400, 470], [band(104)] + [band(*b) for b in ys]))


def header_run_on(doc):
    """A group header whose relation is set wider than its word spaces ("Tier at q ="), over three narrow
    columns, on one PDF line with the header "Saving"; the second header line ("(%)", ".10") is written after the
    whole first one. Geometry and layout boundaries copied from 2611.33402v1 Table 2."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 4: Tier chosen at each threshold.")
    rule(page, 78, 284, 88, 0.8)
    put(page, 158.2, 100, "Quality")
    put(page, 206.4, 100, "Saving")
    words_at(page, 236.8, 100, ["Tier", "at", "q", "="], [0.29 * H, 0.29 * H, 0.36 * H])
    rule(page, 141, 201, 104)
    rule(page, 236, 280, 104)
    for c, s in [(80.3, "Subtask"), (150.6, "q_L"), (181.6, "q_W")]:
        put(page, c, 116, s)
    right(page, 231.1, 116, "(%)")
    for c, s in [(236.1, ".10"), (252.3, ".40"), (268.5, ".75")]:
        put(page, c, 116, s)
    rule(page, 78, 284, 120)
    rows = [("Planning", "8.2", "6.4", "87", "K", "K", "K"), ("Scaffold", "7.6", "6.0", "84", "c", "D", "D"),
            ("Backend", "7.1", "5.2", "77", "K", "c", "D")]
    for i, (s, a, b, sv, t1, t2, t3) in enumerate(rows):
        y = 132 + 12 * i
        for c, v in [(80.3, s), (147, a), (179, b), (238.5, t1), (254.7, t2), (270.9, t3)]:
            put(page, c, y, v)
        right(page, 231.1, y, sv)
    rule(page, 78, 284, 164, 0.8)
    xs = [80.3, 139.4, 171.7, 203.9, 234.1, 250.4, 267.5, 282]
    case("header-run-on", "cells: a header set wider than a word space runs on across column boundaries", page,
         "hand", hand(xs, [band(100), band(116)] + [band(132 + 12 * i) for i in range(3)]))


def wrapped_label(doc):
    """A row label wrapped onto a second line, its values on the first; TeX writes the label's two lines before
    the row's other cells. The layout model gives the second line a row of its own."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 5: Documents and their scores.")
    x = [100, 220, 300, 360, 420]
    rule(page, 96, 470, 92, 0.8)
    for c, s in zip(x, ["Document", "Challenge", "A", "B", "Mean"]):
        put(page, c, 104, s)
    rule(page, 96, 470, 108)
    y = 120
    for name, more, vals in [("Water loss audit", "02", ("Diagrams", "50", "20", "33")),
                             ("Time location", "chart 02", ("Long pages", "57", "78", "37")),
                             ("Wireline log 01", None, ("Long pages", "98", "7", "42"))]:
        put(page, x[0], y, name)
        if more:
            put(page, x[0], y + 11, more)
        for c, v in zip(x[1:], vals):
            put(page, c, y, v)
        y += 23 if more else 12
    rule(page, 96, 470, y - 6, 0.8)
    case("wrapped-label", "rows: a wrapped label's second line comes next in content order and joins its cell", page)


def group_span(doc, rules):
    """Group headers centred over three sub-columns each, narrower than one; a fourth column with a header of its
    own on the first line ("Final" over "Rank"). With \\cmidrule under each group, or with none."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table %d: Accuracy and cost by difficulty." % (6 if rules else 7))
    x = [100, 190, 236, 290, 350, 396, 450, 510]     # "Mid" sits left of its group's centre
    rule(page, 96, 540, 92, 0.8)
    centre(page, (190 + 290 + width("Hard")) / 2, 104, "Accuracy")
    centre(page, (350 + 450 + width("Hard")) / 2, 104, "Cost")
    put(page, 510, 104, "Final")
    if rules:
        rule(page, 188, 312, 108)
        rule(page, 348, 472, 108)
    for c, s in zip(x, ["Model", "Easy", "Mid", "Hard", "Easy", "Mid", "Hard", "Rank"]):
        put(page, c, 116, s)
    rule(page, 96, 540, 120)
    for i, vals in enumerate([("Alpha", "61", "44", "20", "1.2", "2.4", "3.9", "2"),
                              ("Beta", "70", "52", "31", "1.5", "2.8", "4.4", "1")]):
        for c, v in zip(x, vals):
            put(page, c, 132 + 12 * i, v)
    rule(page, 96, 540, 150, 0.8)
    if rules:
        case("group-span-rule", "cells: a group header goes to the leftmost column of the \\cmidrule under it", page)
    else:
        case("group-span-centre", "cells: with no rule, a group header centred over three columns goes to the first",
             page)


def row_split(doc, column_major=False):
    """Three data rows. Row major (as TeX writes a table): a hand layout that puts the first two in one row; the
    content order splits them. Column major (each column top to bottom): the model's own rows, which must stay."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table %d: Calls by role." % (9 if column_major else 8))
    x = [100, 250, 330]
    rows = [("Setting", "Planner", "Executor"), ("Calls per task", "12", "40"), ("Calls per step", "3", "9"),
            ("Retries", "2", "2")]
    rule(page, 96, 400, 92, 0.8)
    rule(page, 96, 400, 108)
    rule(page, 96, 400, 152, 0.8)
    ys = [104, 120, 132, 144]
    if column_major:
        for j in range(3):
            for i, r in enumerate(rows):
                put(page, x[j], ys[i], r[j])
        case("column-major", "guard: a table written column by column keeps the layout's rows", page)
    else:
        for i, r in enumerate(rows):
            for j in range(3):
                put(page, x[j], ys[i], r[j])
        case("row-split", "rows: one layout row holding two printed rows is split by content order", page, "hand",
             hand([96, 240, 320, 400], [band(104), band(120, 132), band(144)]))


def wrapped_cells(doc):
    """Text cells wrapped onto two lines (p columns), each cell's lines written together, and a header cell
    wrapped the same way. The layout model gives each printed line a row of its own."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 10: What each check verifies.")
    rule(page, 96, 500, 92, 0.8)
    put(page, 100, 104, "Check")
    put(page, 170, 104, "What it verifies")
    put(page, 360, 104, "Typical")
    put(page, 360, 115, "gap")
    rule(page, 96, 500, 120)
    y = 132
    for name, a, b in [("Schema", ["Every call returns an object", "that matches the declared schema"],
                        ["Provider enforcement", "differs between SDKs"]),
                       ("Latency", ["Each response arrives within", "the stated budget"], ["Cold starts"])]:
        put(page, 100, y, name)
        for k, ln in enumerate(a):
            put(page, 170, y + 11 * k, ln)
        for k, ln in enumerate(b):
            put(page, 360, y + 11 * k, ln)
        y += 11 * max(len(a), len(b)) + 4
    rule(page, 96, 500, y - 6, 0.8)
    case("wrapped-cells", "rows: a printed row spread over several layout rows joins by content order", page)


def multirow_label(doc, shuffled=False):
    """Model labels set across their rows (\\multirow): two lines centred over four method rows ("Model A" / "7B"),
    and two lines level with a block's two rows ("Model C" / "1B"), each written before its block's first row. In
    the middle block the last two columns hold a note centred over both ("context" / "too long"), written after the
    first row's last value. Set as TeX sets an l l c c c c table whose method column is no wider than its widest
    name, "Floodgates", which ends 2.4 pt before the widest number after it. Hand layout: one row per printed row,
    so each label line falls in the row it is level with. With shuffled=True the same page is written in a shuffled
    order, as a producer that does not write row by row might."""
    page = doc.new_page(width=612, height=792)
    writes = []

    def put(x, y, text):            # queued, so the shuffled page can write them in another order
        writes.append((x, y, text))

    caption(page, "Table %d: Speed-up by model and method." % (15 if shuffled else 11))
    blocks = [(["Model A", "7B"], "centre", [("Draft", "2.51 (3.1)", "2.10 (2.8)", "2.60 (3.2)", "2.34 (3.0)"),
                                             ("Tree", "2.77 (3.5)", "2.40 (3.3)", "2.81 (3.5)", "2.53 (3.4)"),
                                             ("Wave", "2.34 (3.1)", "1.85 (2.4)", "2.47 (3.2)", "2.10 (2.7)"),
                                             ("Floodgates", "5.04 (7.5)", "4.16 (6.3)", "4.69 (7.0)", "4.41 (6.7)")]),
              (["Model B", "13B"], "centre", [("Draft", "3.92 (7.7)", "3.47 (7.2)", None, None),
                                              ("Tree", "5.79 (12.6)", "4.95 (12.4)", None, None),
                                              ("Wave", "4.20 (7.6)", "3.06 (5.5)", None, None),
                                              ("Floodgates", "6.73 (22.2)", "4.01 (8.1)", None, None)]),
              (["Model C", "1B"], "level", [("Draft", "5.38", "5.03", "5.68", "5.41"),
                                            ("Floodgates", "5.04 (20.4)", "3.28 (7.6)", "6.97 (28.5)", "4.66 (11.0)")])]
    gutter = 12                     # 2 x \tabcolsep
    left = [100, 170]
    edges = [(100, 100 + max(width(t) for b in blocks for t in b[0])), (170, 170 + width("Floodgates"))]
    x0 = 170 + width("Floodgates") + 2.4
    for c in range(4):
        w = max(width(r[c + 1]) for b in blocks for r in b[2] if r[c + 1])
        edges.append((x0, x0 + w))
        x0 += w + gutter
    mid = [(e[0] + e[1]) / 2 for e in edges]
    right = edges[-1][1] + 4
    rule(page, 96, right, 92, 0.8)
    for c, t in enumerate(["Model", "Method", "A1", "A2", "B1", "B2"]):
        put(left[c] if c < 2 else mid[c] - width(t) / 2, 104, t)
    rule(page, 96, right, 108)
    ys, y = [104], 120
    for label, how, rows in blocks:
        rows_y = [y + 11 * i for i in range(len(rows))]
        centre_y = (rows_y[0] + rows_y[-1]) / 2
        label_y = [centre_y - 4.5, centre_y + 4.5] if how == "centre" else rows_y[:2]
        for ly, t in zip(label_y, label):
            put(left[0], ly, t)
        for i, (ry, (m, *vals)) in enumerate(zip(rows_y, rows)):
            put(left[1], ry, m)
            for c, v in enumerate(vals):
                if v:
                    put(mid[c + 2] - width(v) / 2, ry, v)
            if i == 0 and rows[0][3] is None:
                for ly, t in zip(label_y, ["context", "too long"]):
                    put((edges[4][0] + edges[5][1]) / 2 - width(t) / 2, ly, t)
        ys += rows_y
        y = rows_y[-1] + 15
    rule(page, 96, right, y - 9, 0.8)
    if shuffled:
        random.Random(15).shuffle(writes)
    for wx, wy, text in writes:
        page.insert_text((wx, wy), text, fontname="tiro", fontsize=SIZE)
    cuts = [(a + b) / 2 for a, b in zip(ys, ys[1:])]
    bands = [[lo, hi] for lo, hi in zip([ys[0] - ASC - 1] + cuts, cuts + [ys[-1] + DESC + 1])]
    bounds = [96] + [(p[1] + q[0]) / 2 for p, q in zip(edges, edges[1:])] + [right]
    if shuffled:
        case("shuffled-order", "guard: a PDF that writes its cells in another order: content order moves nothing",
             page, "hand", hand(bounds, bands))
    else:
        case("multirow-label", "rows: a cell set across several rows goes to the first row of its span", page,
             "hand", hand(bounds, bands))


def misplaced_order(doc):
    """A table written row by row, except that its last row's label ("Mean") and two column names ("Rate", "k") come
    right after its title, as an OCR text layer can write them. Hand layout: one row per printed row."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 16: Lots and their rates.")
    x = [100, 170, 230, 290, 350]
    rule(page, 96, 400, 92, 0.8)
    ys = [104, 118, 132, 146, 160, 174]
    put(page, x[0], ys[0], "LOTS WHOSE RATES ARE MEASURED")
    put(page, x[0], ys[5], "Mean")
    put(page, x[2], ys[1], "Rate")
    put(page, x[3], ys[1], "k")
    for c in (0, 1, 4):
        put(page, x[c], ys[1], ["Lot", "t", "", "", "g"][c])
    rows = [("112", "+340", "-48", "0.86", "14.2"), ("357", "-12", "-31", "0.27", "13.5"),
            ("731", "+960", "+52", "2.18", "12.9")]
    for ry, vals in zip(ys[2:5], rows):
        for c, v in zip(x, vals):
            put(page, c, ry, v)
    put(page, x[4], ys[5], "13.1")
    rule(page, 96, 400, ys[5] + 6, 0.8)
    cuts = [(a + b) / 2 for a, b in zip(ys, ys[1:])]
    bands = [[lo, hi] for lo, hi in zip([ys[0] - ASC - 1] + cuts, cuts + [ys[-1] + DESC + 1])]
    case("misplaced-order", "guard: pieces an OCR layer writes out of place in a row-by-row table stay where printed",
         page, "hand", hand([96, 160, 220, 280, 340, 400], bands))


def label_row_span(doc):
    """A label row in the data's font running across the columns, its spaces stretched (justified)."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 12: Draft length by sampling setting.")
    x = [100, 200, 250, 310, 370]
    rule(page, 96, 420, 92, 0.8)
    for c, s in zip(x, ["Model", "E", "Task A", "Task B", "Task C"]):
        put(page, c, 104, s)
    rule(page, 96, 420, 108)
    words = ["Sampling", "at", "temperature", "1", "and", "top-p", "0.7"]
    words_at(page, 100, 120, words, [0.24 * H, 0.24 * H, 0.34 * H, 0.24 * H, 0.24 * H, 0.34 * H])
    for i, vals in enumerate([("Model X", "0", "5.0", "4.7", "4.8"), ("", "1", "3.8", "2.9", "3.4")]):
        for c, v in zip(x, vals):
            if v:
                put(page, c, 132 + 12 * i, v)
    rule(page, 96, 420, 150, 0.8)
    case("label-row-span", "cells: a label row run on across columns with stretched spaces is one cell", page)


def rotated(doc):
    """Column names set rotated under two group headers with \\cmidrule under each, over two upright headers."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 13: Field accuracy by system.")
    rule(page, 96, 470, 92, 0.8)
    names = ["Tool One Fast", "Tool One Deep", "Tool Two", "Agent A Max", "Agent A", "Agent B"]
    xs = [230 + 30 * j for j in range(6)]
    centre(page, (xs[0] + xs[2] + SIZE) / 2, 104, "Extraction tools")
    centre(page, (xs[3] + xs[5] + SIZE) / 2, 104, "Agents")
    rule(page, xs[0] - 4, xs[2] + SIZE + 4, 108)
    rule(page, xs[3] - 4, xs[5] + SIZE + 4, 108)
    put(page, 100, 166, "Document")
    put(page, 170, 166, "Kind")
    for c, n in zip(xs, names):
        put(page, c + SIZE - DESC, 168, n, rotate=90)
    rule(page, 96, 470, 172)
    for i, vals in enumerate([("Audit report", "Diagrams", "50", "20", "25", "76", "100", "15"),
                              ("Rate sheet", "Tables", "57", "78", "2", "99", "96", "0")]):
        y = 184 + 12 * i
        put(page, 100, y, vals[0])
        put(page, 170, y, vals[1])
        for c, v in zip(xs, vals[2:]):
            centre(page, c + SIZE / 2, y, v)
    rule(page, 96, 470, 202, 0.8)
    case("rotated", "cells: each rotated column name is one cell, under its group header's first column", page)


def cell_joins(doc):
    """Cells wrapped at a hyphen: a compound ("Model-card-" / "based"), a word the paper prints whole elsewhere
    ("descrip-" / "tions"), one it doesn't, which the word list joins ("coer-" / "cion"), and a capitalised compound
    ("Terminal-" / "Bench")."""
    page = doc.new_page(width=612, height=792)
    page.insert_text((72, 70), "The descriptions below come from the routing study.", fontname="tiro", fontsize=9)
    caption(page, "Table 14: Routing approaches.", 84)
    x = [100, 200, 280]
    rule(page, 96, 420, 92, 0.8)
    for c, s in zip(x, ["Approach", "Routing", "Notes"]):
        put(page, c, 104, s)
    rule(page, 96, 420, 108)
    for i, (a, b, c) in enumerate([(["Model-card-", "based"], "Static", ["descrip-", "tions only"]),
                                   (["Terminal-", "Bench"], "Dynamic", ["coer-", "cion checks"])]):
        y = 120 + 26 * i
        for k, ln in enumerate(a):
            put(page, x[0], y + 11 * k, ln)
        put(page, x[1], y, b)
        for k, ln in enumerate(c):
            put(page, x[2], y + 11 * k, ln)
    rule(page, 96, 420, 162, 0.8)
    case("cell-joins", "cells: a cell's lines join as the paper's paragraphs do", page,
         lines=[["Model-card-", "based"], ["descrip-", "tions only"], ["Terminal-", "Bench"], ["coer-", "cion checks"]])


def bands_of(ys):
    """Layout rows, one per printed line, meeting halfway between lines."""
    cuts = [(a + b) / 2 for a, b in zip(ys, ys[1:])]
    return [[lo, hi] for lo, hi in zip([ys[0] - ASC - 1] + cuts, cuts + [ys[-1] + DESC + 1])]


def margin_anchor(doc):
    """A first block whose names are centred across three columns ("method" over them, as \\multicolumn sets it),
    then a line naming only the two middle columns, over rows that fill all four. That line heads the table: the
    margins before its first name and after its last are gaps over the first and last gutters."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 17: Error on the held-out split.")
    rule(page, 96, 300, 88, 0.8)
    centre(page, 170, 100, "method")
    put(page, 262, 100, "error (%)")
    rule(page, 96, 300, 104)
    ys = [100]
    for i, (m, e) in enumerate([("Prior A [3]", "9.38"), ("Prior B [7]", "8.81"), ("Prior C [9]", "8.22")]):
        centre(page, 170, 116 + 12 * i, m)
        put(page, 262, 116 + 12 * i, e)
        ys.append(116 + 12 * i)
    rule(page, 96, 300, 148)
    centre(page, 191, 160, "# blocks")
    centre(page, 234, 160, "# weights")
    ys.append(160)
    rule(page, 96, 300, 164)
    rows = [("Wide [11]", "19", "2.5M", "8.39"), ("Gated [12]", "19", "2.3M", "7.54"), ("Gated [12]", "32", "1.25M", "8.80"),
            ("Ours", "20", "0.27M", "8.75"), ("Ours", "32", "0.46M", "7.51"), ("Ours", "44", "0.66M", "7.17")]
    for i, (m, b, w, e) in enumerate(rows):
        y = 176 + 12 * i
        centre(page, 133, y, m)
        centre(page, 191, y, b)
        centre(page, 234, y, w)
        put(page, 262, y, e)
        ys.append(y)
    rule(page, 96, 300, ys[-1] + 6, 0.8)
    case("margin-anchor", "columns: a line naming only the middle columns heads the table through its margins", page,
         "hand", hand([96, 172, 211.5, 256, 300], bands_of(ys)))


def gap_two_gutters(doc):
    """A three-line header in which one column ("testing") is named only on the middle line: the top line's gap
    over it spans two gutters, and the layout model has a boundary in each."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 18: Location error by test setting.")
    rule(page, 96, 380, 88, 0.8)
    x = [100, 146, 192, 222, 266, 312]
    for c, s in zip(x, ["Loc", "Loc", "", "Loc error", "search", "top-5 loc error"]):
        if s:
            put(page, c, 100, s)
    put(page, x[2], 105, "testing")
    for c, s in zip(x, ["method", "network", "", "on true class", "network", "on guessed class"]):
        if s:
            put(page, c, 110, s)
    rule(page, 96, 380, 114)
    rows = [("Prior [4]", "Net-16", "1-crop", "33.1 [4]", "", ""), ("Ours", "Net-101", "1-crop", "13.3", "", ""),
            ("Ours", "Net-101", "dense", "11.7", "", ""), ("Ours", "Net-101", "dense", "", "Net-101", "14.4"),
            ("Ours+R", "Net-101", "dense", "", "Net-101", "10.6"), ("Ours+R", "ensemble", "dense", "", "ensemble", "8.9")]
    ys = []
    for i, vals in enumerate(rows):
        y = 126 + 12 * i
        for c, v in zip(x, vals):
            if v:
                put(page, c, y, v)
        ys.append(y)
    rule(page, 96, 380, ys[-1] + 6, 0.8)
    case("gap-two-gutters", "columns: a header gap over two gutters keeps the boundary in each that the layout has",
         page, "hand", hand([96, 142, 188, 218, 262, 308, 380], [band(100, 110)] + bands_of(ys)))


def narrow_columns(doc):
    """Four narrow columns of numbers, each named in the header, with gutters no wider than a word space; a
    layout boundary through a header word sets the columns to be fitted again."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 19: Parameters of each run.")
    x = [100, 140, 159, 178, 197, 230, 262, 290]
    w = width("0.00")
    rule(page, 96, 320, 88, 0.8)
    for c, s in zip(x[1:], ["a", "b", "c", "d", "Total", "Low", "k"]):
        centre(page, c + w / 2, 100, s)
    rule(page, 96, 320, 104)
    rows = [("R-1", "0.00", "0.30", "0.00", "0.05", "1.37", "0.00", "3.55"), ("R-2", "0.30", "0.00", "0.10", "0.00", "1.39", "0.12", "2.69"),
            ("R-3", "0.80", "0.00", "0.00", "0.20", "1.37", "0.13", "2.21"), ("R-4", "0.90", "0.60", "0.00", "0.00", "1.34", "0.16", "1.83")]
    ys = [100]
    for i, vals in enumerate(rows):
        y = 116 + 12 * i
        for c, v in zip(x, vals):
            put(page, c, y, v)
        ys.append(y)
    rule(page, 96, 320, ys[-1] + 6, 0.8)
    # the layout has every boundary but the one between "Low" and "k"
    case("narrow-columns", "columns: a refit keeps the layout's boundaries between narrow named columns", page, "hand",
         hand([96, 138.5, 157.5, 176.5, 195.5, 220, 254, 320], bands_of(ys)))


def stretched_label(doc):
    """A first column of long labels, one set with stretched spaces and wrapped ("Integration setup cost (vendor"
    / "quote)"): its spaces open a gutter of their own, and a layout boundary through a label sets the columns to be
    fitted again."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 20: Inputs to the cost model.")
    rule(page, 96, 470, 88, 0.8)
    for x, s in [(100, "Variable"), (300, "Value"), (348, "Min"), (390, "Max"), (430, "Source")]:
        put(page, x, 100, s)
    rule(page, 96, 470, 104)
    rows = [("Missed calls in one year", "23 228", "18 582", "32 519", "Survey"),
            ("Share of repeat demand removed (%)", "30 %", "21 %", "39 %", "Estimate"),
            ("Cost of sending one reminder", "1 $", "0.7 $", "1.3 $", "Estimate"),
            (None, "11 550 $", "8 085 $", "15 015 $", "Vendor"),
            ("Operator licence", "420 $", "294 $", "546 $", "Vendor"),
            ("Unattended runner", "1 380 $", "966 $", "1 794 $", "Vendor"),
            ("Support team", "1 930 $", "1 351 $", "2 509 $", "Vendor")]
    ys, y = [100], 116
    for vals in rows:
        if vals[0] is None:
            words_at(page, 100, y, ["Integration", "setup", "cost", "(vendor"], [9.0, 9.0, 9.0])
            put(page, 100, y + 10, "quote)")
        else:
            put(page, 100, y, vals[0])
        for xc, v in zip([312, 356, 400], vals[1:4]):
            centre(page, xc, y, v)
        put(page, 430, y, vals[4])
        ys.append(y)
        y += 22 if vals[0] is None else 12
    rule(page, 96, 470, y - 6, 0.8)
    bands = [band(100)] + [band(v, v + 10) if v == ys[4] else band(v) for v in ys[1:]]
    case("stretched-label", "columns: a gutter opened by a label's stretched spaces holds only its wrapped end", page,
         "hand", hand([96, 190, 288, 334, 378, 426, 470], bands))


def accent_space(doc):
    """A group header whose label ends in a symbol the PDF splits into pieces under a tenth of the text height
    apart ("(" and the hatted letter); a layout boundary between its first two words."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 21: Change in revenue by scenario.")
    rule(page, 96, 420, 88, 0.8)
    put(page, 196, 100, "Elastic")
    words_at(page, 300, 100, ["Fixed", "share"], [3.0])
    x = 300 + width("Fixed") + 3.0 + width("share") + 2.4
    for piece in ["(", "c", "s)"]:
        put(page, x, 100, piece)
        x += width(piece)
        page.insert_text((x, 100), " ", fontname="tiro", fontsize=1)    # a hair space: a word break 0.25 pt wide
        x += 0.25
    rule(page, 186, 286, 104)
    rule(page, 296, 416, 104)
    x = [100, 190, 240, 300, 350]
    for c, s in zip(x, ["Scenario", "Spend", "Base", "Spend", "Base"]):
        put(page, c, 112, s)
    rule(page, 96, 420, 116)
    rows = [("Low", "0.02", "0.14", "-0.42", "0.16"), ("Middle", "0.02", "0.16", "-0.49", "0.18"),
            ("High", "0.01", "0.17", "-0.56", "0.20")]
    ys = [100, 112]
    for i, vals in enumerate(rows):
        y = 128 + 12 * i
        for c, v in zip(x, vals):
            put(page, c, y, v)
        ys.append(y)
    rule(page, 96, 420, ys[-1] + 6, 0.8)
    case("accent-space", "cells: pieces of one symbol split by the PDF are no word space for a run-on header", page,
         "hand", hand([96, 186, 236, 296, 323.5, 420], bands_of(ys)))


def centred_label(doc):
    """Section labels centred on the table and running across its gutters, under a two-level header. The second,
    below the first data row, has a word space over a word space of the names above it, and the layout boundary
    after the names cuts one of its words."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 22: Results on the reading benchmark.")
    rule(page, 96, 300, 88, 0.8)
    put(page, 150, 100, "System")
    centre(page, 218, 100, "Dev")
    centre(page, 260, 100, "Test")
    rule(page, 196, 240, 104)
    rule(page, 242, 284, 104)
    for xc, s in [(207, "EM"), (229, "F1"), (251, "EM"), (273, "F1")]:
        centre(page, xc, 112, s)
    rule(page, 96, 300, 116)
    ys = [100, 112]
    y = 128
    for label, rows in [("Top systems on the board (May 2020)", [("Human", "86.3", "89.0", "86.9", "89.5"),
                                                                 ("#1 Single big model - Rx-2", "-", "-", "74.8", "78.0"),
                                                                 ("#2 Single big model - Pn-1", "-", "-", "74.2", "77.1")]),
                        ("Published | systems on this public board", [("Base reader", "78.7", "81.9", "-", "-"),
                                               ("Large reader", "80.8", "84.1", "80.5", "83.1")])]:
        if label.startswith("Top"):
            centre(page, 190, y, label)
        else:       # below the first data row; a word space over the names' space at 169.1 to 171.1
            left, right = label.split(" | ")
            ws = left.split()
            words_at(page, 169.1 - sum(width(w) for w in ws) - 2 * (len(ws) - 1), y, ws, [2] * (len(ws) - 1))
            put(page, 171.1, y, right)
            assert abs((169.1 - sum(width(w) for w in ws) - 2 * (len(ws) - 1) + 171.1 + width(right)) - (96 + 300)) < 2 * H
        ys.append(y)
        y += 12
        for vals in rows:
            head, _, tail = vals[0].partition(" - ")
            if tail:        # the name's word space after "-" lies under a word space of the label above
                ws = (head + " -").split()
                gap = (169.1 - 100 - sum(width(w) for w in ws)) / (len(ws) - 1)
                assert 1.5 < gap < 3, gap
                words_at(page, 100, y, ws, [gap] * (len(ws) - 1))
                put(page, 171.1, y, tail)
                assert 171.1 + width(tail) < 194
            else:
                put(page, 100, y, vals[0])
            for xc, v in zip([207, 229, 251, 273], vals[1:]):
                centre(page, xc, y, v)
            ys.append(y)
            y += 12
    rule(page, 96, 300, y - 6, 0.8)
    case("centred-label", "columns: a label centred across the table is left out of the gutters, as one at its left",
         page, "hand", hand([96, 196.5, 218, 240.5, 262, 300], bands_of(ys)))


def math_order(doc):
    """A column of formulas whose exponents are raised onto PDF lines of their own, written after their base: in a
    table written row by row, each cell reads in the order the PDF writes it."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 23: Fitted forms.")
    rule(page, 96, 360, 88, 0.8)
    for x, s in [(100, "Size"), (150, "Data"), (200, "Steps"), (250, "Form")]:
        put(page, x, 100, s)
    rule(page, 96, 360, 104)
    ys = [100]
    for i, (n, d, s, base, exp, tail) in enumerate([("N", "inf", "inf", "L(N) = (a/N)", "k", ""),
                                                   ("inf", "D", "stop", "L(D) = (b/D)", "m", " (fit)"),
                                                   ("N", "D", "stop", "L(N, D) = (a/N)", "k/m", " + b/D")]):
        y = 118 + 16 * i
        for x, v in zip([100, 150, 200], [n, d, s]):
            put(page, x, y, v)
        put(page, 250, y, base)
        xe = 250 + width(base)
        put(page, xe + 0.5, y - 9, exp)
        if tail:
            put(page, xe + 1 + width(exp), y, tail.strip())
        ys.append(y)
    rule(page, 96, 360, ys[-1] + 6, 0.8)
    case("math-order", "cells: raised pieces of a formula read in content order in a table written row by row", page,
         "hand", hand([96, 146, 196, 246, 360], [band(100)] + [band(y - 9, y) for y in ys[1:]]))


def label_row_wrap(doc):
    """Model label rows run across the table, the last wrapped onto a second line at the left edge ("... ratio" /
    "number"), each over rows of estimates."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 24: Estimates per model.")
    x = [100, 250, 300, 350, 400]
    rule(page, 96, 460, 88, 0.8)
    for c, s in zip(x, ["Predictor", "Estimate", "SE", "Z", "P value"]):
        put(page, c, 100, s)
    rule(page, 96, 460, 104)
    ys, y = [100], 116
    for label, rows in [("Model 1: Share of loops % + pool size + slot number", [("Intercept", "-1.244", "2.246", "-0.554", "0.5798"),
                                                                                  ("Pool size", "-1.504", "0.864", "-1.741", "0.0817")]),
                        ("Model 2: Share of branches and leaves % + mean pool size + slot", [("Intercept", "-1.557", "2.899", "-0.537", "0.5911"),
                                                                                               ("Slot number", "0.027", "0.853", "0.031", "0.9750")])]:
        put(page, x[0], y, label)
        ys.append(y)
        if label.endswith("slot"):
            y += 10
            put(page, x[0], y, "number")
            ys.append(y)
        y += 12
        for vals in rows:
            for c, v in zip(x, vals):
                put(page, c, y, v)
            ys.append(y)
            y += 12
    rule(page, 96, 460, y - 6, 0.8)
    k = ys.index(next(v for v, w in zip(ys, ys[1:]) if w - v == 10))
    bands = bands_of(ys)
    bands[k:k + 2] = [[bands[k][0], bands[k + 1][1]]]
    case("label-row-wrap", "rows: a label row's wrapped end at the left edge joins the label", page, "hand",
         hand([96, 246, 296, 346, 396, 460], bands))


def header_lines(doc):
    """Column names wrapped onto a second header line ("train" / "steps"), none spanning two columns: one header
    row. Then a grouped header: labels over pairs of columns with a rule under each, a lone column name wrapped
    ("Score" / "(0-100)") and the first column named on the upper line: two rows, the wrapped name joined below."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 25: Variants of the base model.")
    x = [100, 140, 180, 220, 260, 300]
    rule(page, 96, 340, 88, 0.8)
    for c, s in zip(x, ["", "N", "d", "train", "PPL", "BLEU"]):
        if s:
            put(page, c, 100, s)
    for c, s in zip(x, ["", "", "", "steps", "(dev)", "(dev)"]):
        if s:
            put(page, c, 110, s)
    rule(page, 96, 340, 114)
    rows = [("base", "6", "512", "100K", "4.92", "25.8"), ("small", "2", "256", "100K", "6.11", "23.7"),
            ("big", "6", "1024", "300K", "4.33", "26.4")]
    ys = []
    for i, vals in enumerate(rows):
        y = 126 + 12 * i
        for c, v in zip(x, vals):
            put(page, c, y, v)
        ys.append(y)
    rule(page, 96, 340, ys[-1] + 6, 0.8)
    case("header-wrapped", "rows: column names wrapped onto a second header line are one header row", page, "hand",
         hand([96, 136, 176, 216, 256, 296, 340], [band(100, 110)] + bands_of(ys)))
    caption(page, "Table 26: Cost by method.", 250)
    x = [100, 170, 220, 280, 330, 390]
    rule(page, 96, 440, 258, 0.8)
    put(page, 100, 270, "Model")
    centre(page, 197, 270, "Plain")
    centre(page, 307, 270, "Tuned")
    put(page, 390, 270, "Score")
    rule(page, 166, 250, 274)
    rule(page, 276, 360, 274)
    for c, s in zip(x[1:], ["Tokens", "Share", "Tokens", "Share", "(0-100)"]):
        put(page, c, 282, s)
    rule(page, 96, 440, 286)
    rows = [("alpha-small", "162.6M", "49.1%", "88.8M", "47.9%", "61"), ("alpha-large", "168.7M", "50.9%", "96.4M", "52.1%", "74")]
    ys = []
    for i, vals in enumerate(rows):
        y = 298 + 12 * i
        for c, v in zip(x, vals):
            put(page, c, y, v)
        ys.append(y)
    rule(page, 96, 440, ys[-1] + 6, 0.8)
    case("header-grouped", "guard: a grouped header stays two rows; a lone wrapped name joins in the lower row", page,
         "hand", hand([96, 166, 214, 276, 324, 384, 440], [band(270, 282)] + bands_of(ys)))


def text_beside(doc):
    """A small table set beside running text (a wrapped figure), the layout model's box taking in the text: its
    lines are justified, one wraps a word at a hyphen, and one has a sentence space as wide as a gutter."""
    page = doc.new_page(width=612, height=792)
    caption(page, "Table 27: Win rate of the two policies against the reference.", 340)
    text = ["To check the two methods under a change of input, we run the pol-",
            "icies from our summary task on a news set, using the best sampling",
            "settings from that task. The results are in Table 27. We score each",
            "summary against the reference summaries in the news set, using the",
            "same judge as before, and count the cases where the model wins."]
    lx0, lx1 = 100, 330
    ys = []
    for i, line in enumerate(text):
        ws, y = line.split(), 104 + 11 * i
        natural = sum(width(w) for w in ws)
        assert natural + 2 * (len(ws) - 1) < lx1 - lx0, line
        gaps = [(lx1 - lx0 - natural) / (len(ws) - 1) if i < len(text) - 1 else 2.0] * (len(ws) - 1)
        if "27." in ws:     # a sentence space, wider than a gutter, taken from the line's other spaces
            k = ws.index("27.")
            extra = 6.5 - gaps[k]
            gaps = [g - extra / (len(gaps) - 1) for g in gaps]
            gaps[k] = 6.5
        words_at(page, lx0, y, ws, gaps)
        ys.append(y)
    centre(page, 430, 98.5, "Win rate")     # the table's lines fall between the text's
    for xc, s in [(355, "Alg."), (405, "Temp 0"), (455, "Temp 1")]:
        centre(page, xc, 109.5, s)
    for i, (a, b, c) in enumerate([("Ours", "0.36", "0.31"), ("Base", "0.26", "0.23")]):
        for xc, v in zip([355, 405, 455], [a, b, c]):
            centre(page, xc, 120.5 + 11 * i, v)
    case("text-beside", "columns: a sentence space in running text inside the box is no gutter", page, "hand",
         hand([96, 337, 380, 430, 480], bands_of(sorted(ys + [98.5, 109.5, 120.5, 131.5]))))


def build():
    doc = pymupdf.open()
    blank_column(doc)
    two_level(doc)
    section_label(doc)
    header_run_on(doc)
    wrapped_label(doc)
    group_span(doc, True)
    group_span(doc, False)
    row_split(doc)
    row_split(doc, column_major=True)
    wrapped_cells(doc)
    multirow_label(doc)
    label_row_span(doc)
    rotated(doc)
    cell_joins(doc)
    multirow_label(doc, shuffled=True)
    misplaced_order(doc)
    margin_anchor(doc)
    gap_two_gutters(doc)
    narrow_columns(doc)
    stretched_label(doc)
    accent_space(doc)
    centred_label(doc)
    math_order(doc)
    label_row_wrap(doc)
    header_lines(doc)
    text_beside(doc)
    doc.set_metadata({"producer": "test/support/table-grid-gen.py", "creator": "test/support/table-grid-gen.py"})
    doc.save(PDF, garbage=4, deflate=True, no_new_id=True)


# --- recording -------------------------------------------------------------------------------------------------

# Cases on the six papers (CC BY 4.0; see test/fixtures/README.md): paper, page, which table box on the page.
PAPERS = [
    ("2611.26897v1", 7, 1, "Table 1"), ("2611.27106v1", 5, 1, "Table 1"), ("2611.27106v1", 10, 1, "Table 6"),
    ("2611.27139v1", 7, 2, "Table 3"), ("2611.27139v1", 23, 1, "Table 13"), ("2611.27139v1", 6, 1, "Table 1"),
    ("2611.33402v1", 2, 1, "Table 1"), ("2611.33402v1", 5, 1, "Table 2"), ("2611.33402v1", 11, 1, "Table 5"),
    ("2611.33402v1", 13, 1, "Table 8"), ("2611.33791v1", 3, 1, "Table 1"), ("2611.33791v1", 7, 1, "Table 3"),
    ("2611.33791v1", 8, 1, "Table 4"), ("2611.33791v1", 26, 1, "Table 5"), ("2611.33791v1", 30, 1, "Table 9"),
    ("2611.33896v1", 6, 1, "Table 1"), ("2611.33896v1", 7, 1, "Table 2"), ("2611.33896v1", 21, 1, "Table 8"),
    ("2611.33896v1", 21, 2, "Table 9"), ("2611.33896v1", 23, 1, "Table 12"),
]


def lookups(toks):
    """The keys hyphenation.join_lines can read from a document's Evidence when a line of a table ends in one of
    these tokens and the next starts with another: for "a-" then b, the words a, b, ab and a plus b's leading letters,
    and the pairs a-b and a-(those letters); for a token ending in a digit (a URL), its last word joined to b.
    Lower case, as Evidence counts them."""
    import hyphenation as hy
    ends = {e[1] for tk in toks if (e := hy.hyphen_end(tk))}
    starts = {m.group(0) for tk in toks if (m := re.match(hy.WORD, tk))}
    heads = {m.group(0) for b in starts if (m := re.match(r"[^\W\d_]+", b))}
    tails = {m.group(0) for tk in toks if tk[-1:].isdigit() and (m := re.search(r"[^\W_]+$", tk))}
    words = ends | starts | {a + b for a in ends | tails for b in starts | heads}
    pairs = {f"{a}-{b}" for a in ends for b in starts | heads}
    return {w.lower() for w in words}, {p.lower() for p in pairs}


def record(doc, page_no, t, ev):
    """The words, line info and rules a table grid reads near the table's box, and the counts of the paper's words
    and hyphenated pairs (ev, its hyphenation.Evidence) that a line break in the table could look up."""
    import table_grid
    from pdftext import script_words
    page = doc[page_no - 1]
    geo = [c for r in t["cells"] for c in r if c]
    x0, y0 = min(c[0] for c in geo), min(c[1] for c in geo)
    x1, y1 = max(c[2] for c in geo), max(c[3] for c in geo)
    m = 30
    ws = [w for w in script_words(page) if x0 - m <= (w[0] + w[2]) / 2 <= x1 + m and y0 - m <= (w[1] + w[3]) / 2 <= y1 + m]
    keys = {(w[5], w[6]) for w in ws}
    info = {f"{b},{l}": v for (b, l), v in table_grid.line_info(page.get_text("rawdict")).items() if (b, l) in keys}
    rules = [r for r in table_grid.hrules(page.get_drawings()) if y0 - m <= r[2] <= y1 + m and r[1] >= x0 - m and r[0] <= x1 + m]
    words, pairs = lookups([w[4] for w in ws])
    evidence = {"words": {k: ev.words[k] for k in sorted(words) if ev.words[k]},
                "pairs": {k: ev.pairs[k] for k in sorted(pairs) if ev.pairs[k]}}
    return {"words": [[round(v, 3) for v in w[:4]] + [w[4], w[5], w[6], w[7]] for w in ws],
            "line_info": info, "rules": [[round(v, 3) for v in r] for r in rules], "evidence": evidence}


def layout_of(path):
    """The layout model's pages, and the Evidence the harness builds from them (assemble_pdf's EVIDENCE)."""
    import hyphenation
    from pymupdf4llm.helpers.document_layout import parse_document
    lay = parse_document(str(path), use_ocr=False, force_text=True)
    ev = hyphenation.Evidence()
    for pg in lay.pages:
        for b in pg.boxes:
            ev.add_block([" ".join(s["text"] for s in ln["spans"]) for ln in b.textlines or []])
    return lay, ev


def table_dict(t):
    return {"cells": [[[round(v, 3) for v in c] if c else None for c in r] for r in t.get("cells") or []],
            "extract": [list(r) for r in t.get("extract") or []]}


def main():
    sys.path.insert(0, sys.argv[1])
    build()
    out = []
    doc = pymupdf.open(PDF)
    lay, ev = layout_of(PDF)
    for c in CASES:
        if c["layout"] == "model":
            boxes = [b for b in lay.pages[c["page"] - 1].boxes if b.boxclass == "table"]
            assert len(boxes) == 1, (c["name"], len(boxes))
            c["t"] = table_dict(boxes[0].table)
        out.append({"source": "synthetic", **c, **record(doc, c["page"], c["t"], ev)})
    if len(sys.argv) > 2:
        cur = None
        for pid, page_no, k, label in PAPERS:
            if not cur or cur[0] != pid:
                path = Path(sys.argv[2]) / f"{pid}.pdf"
                cur = (pid, pymupdf.open(path), *layout_of(path))
            _, pdoc, play, pev = cur
            boxes = [b for b in play.pages[page_no - 1].boxes if b.boxclass == "table"]
            t = table_dict(boxes[k - 1].table)
            out.append({"source": pid, "name": f"{pid} {label}", "page": page_no, "layout": "model", "t": t,
                        **record(pdoc, page_no, t, pev)})
    OUT.write_text(json.dumps({"cases": out}, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(len(out), "cases ->", OUT)


if __name__ == "__main__":
    main()

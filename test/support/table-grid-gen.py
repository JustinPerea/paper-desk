"""Writes the table-grid fixtures: test/fixtures/table-grid-synthetic.pdf (invented tables, one per page) and
test/fixtures/table-grid.json (what the harness's table grid reads for each case).

Usage, with the harness's Python (PyMuPDF and pymupdf4llm, as pinned in its pyproject.toml):
    python table-grid-gen.py <harness dir> [<folder holding the six papers' arXiv PDFs, named <id>.pdf>]

Each synthetic case records the layout model's table box for its page (layout "model") or, where the model reads
the synthetic table correctly, cells written here in the shape of the model's mistake on a real paper (layout
"hand"); the page's words (pdftext.script_words), each PDF text line's font and direction (table_grid.line_info),
its horizontal rules (table_grid.hrules) and the words the paper prints elsewhere that a line-end hyphen could
join into (the harness's all_words). With the papers' folder, the cases on the six CC BY papers are recorded too:
their layout boxes, cut to the words and rules near each table. The PDF itself is kept for reference; the tests
read only the JSON, so they run without PyMuPDF.
"""
import json
import random
import re
import sys
from collections import Counter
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
    ("descrip-" / "tions"), one it doesn't ("coer-" / "cion"), and a capitalised compound ("Terminal-" / "Bench")."""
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


def record(doc, page_no, t, all_words):
    """The words, line info and rules a table grid reads near the table's box, and the words a line-end hyphen in
    it could join into that the paper prints elsewhere."""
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
    ends = {g.group(1) for w in ws if (g := re.search(r"([A-Za-z0-9]+)-$", w[4]))}
    starts = {g.group(1) for w in ws if (g := re.match(r"([a-z0-9]+|[A-Z][A-Za-z0-9]*)", w[4]))}
    known = sorted({(a + b).lower() for a in ends for b in starts if all_words[(a + b).lower()] > 0})
    return {"words": [[round(v, 3) for v in w[:4]] + [w[4], w[5], w[6], w[7]] for w in ws],
            "line_info": info, "rules": [[round(v, 3) for v in r] for r in rules], "known": known}


def layout_of(path):
    """The layout model's pages, and the word counts the harness builds from them (assemble_pdf's all_words)."""
    from pymupdf4llm.helpers.document_layout import parse_document
    lay = parse_document(str(path), use_ocr=False, force_text=True)
    all_words = Counter()
    for pg in lay.pages:
        for b in pg.boxes:
            for ln in b.textlines or []:
                all_words.update(w.lower() for w in re.findall(r"[A-Za-z0-9]+", " ".join(s["text"] for s in ln["spans"])))
    return lay, all_words


def table_dict(t):
    return {"cells": [[[round(v, 3) for v in c] if c else None for c in r] for r in t.get("cells") or []],
            "extract": [list(r) for r in t.get("extract") or []]}


def main():
    sys.path.insert(0, sys.argv[1])
    build()
    out = []
    doc = pymupdf.open(PDF)
    lay, all_words = layout_of(PDF)
    for c in CASES:
        if c["layout"] == "model":
            boxes = [b for b in lay.pages[c["page"] - 1].boxes if b.boxclass == "table"]
            assert len(boxes) == 1, (c["name"], len(boxes))
            c["t"] = table_dict(boxes[0].table)
        out.append({"source": "synthetic", **c, **record(doc, c["page"], c["t"], all_words)})
    if len(sys.argv) > 2:
        cur = None
        for pid, page_no, k, label in PAPERS:
            if not cur or cur[0] != pid:
                path = Path(sys.argv[2]) / f"{pid}.pdf"
                cur = (pid, pymupdf.open(path), *layout_of(path))
            _, pdoc, play, pwords = cur
            boxes = [b for b in play.pages[page_no - 1].boxes if b.boxclass == "table"]
            t = table_dict(boxes[k - 1].table)
            out.append({"source": pid, "name": f"{pid} {label}", "page": page_no, "layout": "model", "t": t,
                        **record(pdoc, page_no, t, pwords)})
    OUT.write_text(json.dumps({"cases": out}, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(len(out), "cases ->", OUT)


if __name__ == "__main__":
    main()

"""Table grids on the PDF route: cell text rebuilt from the PDF's own words on the layout model's cell geometry.

The layout model's geometry is checked against the words before it is used. Where its column boundaries contradict
the printed words (a boundary through words, two boundaries in one gutter, a gutter with no boundary), the columns
are fitted again from the gutters the words leave. Where one layout row holds two printed rows, or one printed row
is spread over two layout rows, the PDF's content order decides: a table's cells are written one after another, row
by row, so a printed row's words are contiguous in that order.

Pure functions over words and the layout's table dict, so they run without PyMuPDF (test/support/table-grid.py). A
word is a tuple (x0, y0, x1, y1, text, block, line, word) as pdftext.script_words gives it; (block, line, word) is
its place in the PDF's content order. A table dict has "extract" (rows of cell text) and "cells" (rows of
[x0, y0, x1, y1] boxes, None for a cell the layout model has no box for). The optional line_info maps a PDF text
line (block, line) to {"font": name of its first span's font, "rotated": True for text not set left to right}.
"""
import re
from statistics import median

NUMERIC_CELL = re.compile(r"[\d\s.,:/%€$£±+\-–−()]*\d[\d\s.,:/%€$£±+\-–−()]*")      # 0.670, 8:10, +94/ − 18


def _xc(w):
    return (w[0] + w[2]) / 2


def _yc(w):
    return (w[1] + w[3]) / 2


def _order(w):
    return (w[5], w[6], w[7])


def line_info(rawdict):
    """Each PDF text line's first font and direction, from page.get_text("rawdict"), keyed (block, line) as
    pdftext.script_words numbers its words."""
    info = {}
    for bi, b in enumerate(rawdict["blocks"]):
        for li, l in enumerate(b.get("lines", [])):
            sp = [s for s in l["spans"] if "".join(c["c"] for c in s["chars"]).strip()]
            info[(bi, li)] = {"font": sp[0]["font"] if sp else None, "rotated": l.get("dir", (1, 0))[1] != 0}
    return info


def _info(line_info, w):
    return (line_info or {}).get((w[5], w[6])) or {}


def lines_of(words, h):
    """Printed lines, top to bottom, each left to right: words whose vertical centres lie within 0.35 h of the
    line's first word (a multirow label set between two rows is its own line)."""
    out = []
    for w in sorted(words, key=lambda w: (_yc(w), w[0])):
        if out and abs(out[-1][0] - _yc(w)) < 0.35 * h:
            out[-1][1].append(w)
        else:
            out.append([_yc(w), [w]])
    return [sorted(ws, key=lambda w: w[0]) for _, ws in out]


def runs(line, gap):
    """A line's runs: its words split wherever the space between two words is at least gap."""
    out = []
    for w in line:
        if out and w[0] - out[-1][-1][2] < gap:
            out[-1].append(w)
        else:
            out.append([w])
    return out


def rivers(lines):
    """The x-intervals between the leftmost and rightmost word of these lines that no word covers."""
    iv = sorted((w[0], w[2]) for ln in lines for w in ln)
    cover = []
    for a, b in iv:
        if cover and a <= cover[-1][1]:
            cover[-1][1] = max(cover[-1][1], b)
        else:
            cover.append([a, b])
    return [(p[1], q[0]) for p, q in zip(cover, cover[1:])]


def _overlap(a, b):
    return min(a[1], b[1]) - max(a[0], b[0])


def _boundaries(cells):
    """The layout's column boundaries: each column's right edge, the median over the rows with a box for every cell."""
    geo = [r for r in cells if r and all(r)]
    k = max((len(r) for r in geo), default=0)
    geo = [r for r in geo if len(r) == k]
    if k < 2:
        return []
    return [median(r[j][2] for r in geo) for j in range(k - 1)]


def fit_columns(words, cells):
    """Column extents [(x0, x1), ...] fitted to the printed words, or None to keep the layout model's columns.

    The table's lines split into a header line, the anchor, and the body below it. A gutter is a river, an interval
    no body word covers; label lines (one run starting at the table's left edge: "Task-level routing", or centred on
    the table: a section label printed across all its columns) are left out of the rivers, since they run across
    gutters. A wide river that more of those lines run across (a word over its middle) than counted lines have words
    on both sides of is no gutter: running text set beside the table, inside its box, is such lines, and a sentence
    space in the one line of it that is counted would be a river. The anchor is the one of the first five lines with the most gaps (at least
    half a word height) that meet a wide river below it, less the rivers one of its words spans: a group header
    ("Vanilla" over three columns) spans its sub-columns' gutters, so the line of sub-column names below it wins.
    The empty margin before a line's first word or after its last counts as a gap: a line of column names over all
    but the first column ("size  weight" below a "part" label printed across three columns) heads the gutter between
    that column and the next. On a tie, the line with more runs (words split at those gaps), then the upper
    one: a header wider than its values heads the rows below as well as the first row does.

    The layout's columns are kept when they agree with the words: no boundary runs through body words, every wide
    river (at least half a word height) holds a boundary, no river or anchor gap holds more boundaries than the
    anchor has gaps there, and no boundary cuts an anchor word where the anchor has a gap of its own to put it in
    (a centred header wider than its column: "Dynamic" over a column of ticks). Otherwise the columns are
    fitted. Each anchor gap takes one boundary, in the wide river it overlaps (in no river, the layout's boundary in
    the gap, as under a note that spans two columns); where several overlap it, the one the
    most body lines align to (a word starting at its right edge or ending at its left edge), since a justified cell
    ("every     10 / steps") opens a river of its own inside a column; another river under the gap that the layout
    model also put a boundary in, and that most body lines align to, is a boundary too (a column whose label is on
    another header line, under a gap of the line above). A wide river under no anchor gap is a boundary
    too. An anchor gap that no wide river reaches takes the widest narrow river in it: a table whose gutters are no
    wider than its word spaces (2611.33896v1 Table 9), where only the header shows which gaps are columns.

    A layout boundary the fit left out comes back when no body word crosses it, one line has a label (a word with a
    letter) on each side of it and no word across it, and most body lines have words on both sides: narrow columns
    of numbers, each named in the header, whose gutters are no wider than a word space ("1.0 0.5 0.2" under
    "a  b  c")."""
    geo = [r for r in cells if r and all(r)]
    if not geo:
        return None
    lo, hi = min(r[0][0] for r in geo), max(r[-1][2] for r in geo)
    top, bot = min(c[1] for r in geo for c in r), max(c[3] for r in geo for c in r)
    ws = [w for w in words if lo - 1 <= _xc(w) <= hi + 1 and top <= _yc(w) <= bot]
    if len(ws) < 4:
        return None
    h = median(w[3] - w[1] for w in ws)
    wide = 0.5 * h
    lines = lines_of(ws, h)
    if len(lines) < 3:
        return None
    def below(i):
        body = lines[i + 1:]
        left = min(ln[0][0] for ln in body)
        label = [len(runs(ln, wide)) == 1 and (
            ln[0][0] <= left + 1 or abs((ln[0][0] + ln[-1][2]) - (lo + hi)) <= 2 * h) for ln in body]
        counted = [ln for ln, lab in zip(body, label) if not lab]
        riv = rivers(counted)
        # a river that more label lines run across than counted lines have words on both sides of is a gap in a
        # line or two of running text set beside the table (a sentence space), not a gutter
        across = [ln for ln, lab in zip(body, label) if lab]
        return counted, riv, [r for r in riv if r[1] - r[0] >= wide and
                              sum(1 for ln in across if any(w[0] < (r[0] + r[1]) / 2 < w[2] for w in ln)) <=
                              sum(1 for ln in counted if ln[0][0] <= r[0] + 1 and ln[-1][2] >= r[1] - 1)]

    def gaps_of(line):
        return [(p[2], q[0]) for p, q in zip(line, line[1:]) if q[0] - p[2] >= wide]

    def fits(i):
        """How well line i heads the lines below it: its gaps that meet a wide river below, less the wide rivers one
        of its words spans (a group header over sub-columns). A gap counts once however many rivers it meets: a
        line with one wide gap over six gutters ("Benchmark ... Grounding") heads them less well than the line of
        column names that has a gap at each."""
        _, _, strong = below(i)
        ln = lines[i]
        edge = [g for g in ((lo, ln[0][0]), (ln[-1][2], hi)) if g[1] - g[0] >= wide]
        return sum(1 for g in gaps_of(lines[i]) + edge if any(_overlap(g, r) > 0 for r in strong)) - \
            sum(1 for r in strong if any(w[0] < r[0] + 1 and w[2] > r[1] - 1 for w in lines[i]))

    a = max(range(min(5, len(lines) - 2)), key=lambda i: (fits(i), len(runs(lines[i], wide)), -i))
    anchor = lines[a]
    counted, riv, strong = below(a)
    if len(counted) < 2:
        return None
    gaps = gaps_of(anchor)
    bounds = _boundaries(cells)

    def cut(b):
        return sum(1 for ln in counted if any(w[0] < b - 1 and w[2] > b + 1 for w in ln))

    def inside(b, r):
        return r[0] - 1 <= b <= r[1] + 1

    def zone(g):
        return [r for r in riv if _overlap(g, r) > 0] + [g]

    tol = len(counted) // 10
    agree = bool(bounds) and all(cut(b) <= tol for b in bounds) \
        and all(any(inside(b, r) for b in bounds) for r in strong) \
        and all(sum(inside(b, r) for b in bounds) <= max(1, sum(_overlap(g, r) > 0 for g in gaps)) for r in riv) \
        and all(sum(any(inside(b, z) for z in zone(g)) for b in bounds) <= 1 for g in gaps) \
        and not any(any(w[0] < b - 1 and w[2] > b + 1 for w in anchor) and
                    not any(inside(b, r) and not any(_overlap(g, r) > 0 for g in gaps) for r in strong)
                    for b in bounds)
    if agree:
        return None

    def support(r):
        starts = sum(1 for ln in counted if any(abs(w[0] - r[1]) <= 1.5 for w in ln))
        ends = sum(1 for ln in counted if any(abs(w[2] - r[0]) <= 1.5 for w in ln))
        return max(starts, ends)

    fitted = []
    for r in strong:
        if not any(_overlap(g, r) > 0 for g in gaps):
            fitted.append((r[0] + r[1]) / 2)
    for g in gaps:
        over = [r for r in strong if _overlap(g, r) > 0]
        if not over:
            over = [r for r in riv if _overlap(g, r) > 0]
            if not over:
                # body text spans this gap ("max context length" under two columns): the layout's boundary, if any
                fitted += [b for b in bounds if g[0] - 1 <= b <= g[1] + 1][:1]
                continue
            mid = (g[0] + g[1]) / 2
            r = max(over, key=lambda r: (round(r[1] - r[0], 1), -abs((r[0] + r[1]) / 2 - mid)))
        else:
            r = max(over, key=lambda r: (support(r), _overlap(g, r)))
            fitted += [(max(g[0], o[0]) + min(g[1], o[1])) / 2 for o in over if o is not r and
                       2 * support(o) >= max(len(counted), 2 * support(r)) and any(inside(b, o) for b in bounds)]
        fitted.append((max(g[0], r[0]) + min(g[1], r[1])) / 2)
    fitted = sorted(set(round(x, 2) for x in fitted))

    def has(ln, a, z, label=False):
        return any(a - 1 <= w[0] and w[2] <= z + 1 and (not label or re.search(r"[^\W\d_]", w[4])) for w in ln)
    for b in bounds:
        r = next((r for r in riv if inside(b, r)), None)
        if cut(b) or any(abs(b - x) <= 3 for x in fitted) or r and any(inside(x, r) for x in fitted):
            continue
        left = max([lo] + [x for x in fitted if x < b])
        right = min([hi] + [x for x in fitted if x > b])
        labelled = any(has(ln, left, b, True) and has(ln, b, right, True) and
                       not any(w[0] < b - 1 and w[2] > b + 1 for w in ln) for ln in lines)
        full = sum(1 for ln in counted if has(ln, left, b) and has(ln, b, right))
        if labelled and 2 * full >= len(counted):
            fitted = sorted(fitted + [round(b, 2)])
    if not fitted:
        return None
    edges = [lo] + fitted + [hi]
    return [(p, q) for p, q in zip(edges, edges[1:])]


def _home(ws, cols):
    """Each word's column (the one holding its centre) and the columns it lies across (more than a quarter of its
    width in each)."""
    home, hits = [], []
    for w in ws:
        wd = max(w[2] - w[0], 1e-6)
        hit = [i for i, c in enumerate(cols) if min(w[2], c[1]) - max(w[0], c[0]) > 0.25 * wd]
        mid = _xc(w)
        own = next((i for i, c in enumerate(cols) if c[0] <= mid <= c[1]), hit[0] if hit else 0)
        home.append(own)
        hits.append(hit)
    return home, hits


def _gutters(lines_home, ncol):
    """For each boundary between columns j and j+1, the median space between the last word left of it and the first
    word right of it, over the printed lines that have words on both sides."""
    gaps = [[] for _ in range(ncol - 1)]
    for items in lines_home:
        for j in range(ncol - 1):
            l = [w for w, i in items if i == j]
            r = [w for w, i in items if i == j + 1]
            if l and r:
                gaps[j].append(min(w[0] for w in r) - max(w[2] for w in l))
    return [median(g) if g else None for g in gaps]


def _run_on(a, b, space, gutter, strict=False):
    """True when b follows a on one printed line with a word space across a column boundary: at most half again the
    line's own word space (math sets a relation with a wider space: "Tier at δ ="), and well under the gutter the
    other lines leave there ("Approx. MDE (quality)").
    With no gutter or no word space to compare, only a space under 0.3 of the text height. On a strict line (mostly
    numbers, one cell per column), only a space under that and narrower than the line's word space: a word's box
    height is a font's ascender and descender, 0.9 em in Latin Modern and 1.3 em in Times, so 0.3 of it can be
    wider than a word space ("Floodgates" 3.3 pt before "6.73" in a row whose word space is 2.5 pt)."""
    gap = b[0] - a[2]
    if abs(_yc(a) - _yc(b)) > 0.3 * max(a[3] - a[1], b[3] - b[1]):
        return False        # one PDF text line, two baselines: a multirow label and the next cell ("Rec. TinyLlama")
    if strict:
        return 0 <= gap < min(0.3 * min(a[3] - a[1], b[3] - b[1]), space or float("inf"))
    if gutter is None or space is None:
        return 0 <= gap < 0.3 * min(a[3] - a[1], b[3] - b[1])
    return 0 <= gap <= 1.5 * space and gap < 0.6 * gutter


def _space(items, same=lambda i, j: i == j):
    """A printed line's word space: the median gap between neighbouring words of one cell, None with no such pair
    (a header line of one word per column). A gap under a tenth of the text height is no word space but one word the
    PDF splits at an accent or a font change ("(" and a hatted letter)."""
    own = [b[0] - a[2] for (a, ia), (b, ib) in zip(items, items[1:])
           if same(ia, ib) and b[0] - a[2] >= 0.1 * min(a[3] - a[1], b[3] - b[1])]
    return median(own) if own else None


def plain_join(lines):
    """The default line join: a space between lines, none after a line-end hyphen or slash set against a word. The
    harness passes its paragraph join (assemble_pdf.join_lines) in its place."""
    text = ""
    for ln in lines:
        text = text + ln if not text or re.search(r"\S[-/]$", text) else text + " " + ln
    return text


def _join(cell, ln, join):
    """Append a text line to a cell's lines, joined as the paper's paragraphs are: join (the harness passes
    assemble_pdf.join_lines) decides whether a line-end hyphen is a word split ("descrip-" / "tions") or stays
    ("Model-card-" / "based"). Where it joins the two lines with a plain space they stay two lines of the cell, so
    a header row printed again above a continuation page's first row can still be told apart."""
    if cell:
        j = join([cell[-1], ln])
        if j != cell[-1] + " " + ln:
            cell[-1] = j
            return
    cell.append(ln)


def _merge(a, b, join):
    """Cell text b continuing cell text a on the next line."""
    cell = a.split("\n") if a else []
    for ln in b.split("\n"):
        _join(cell, ln, join)
    return "\n".join(cell)


def _text(ws, join, ordered=False):
    """A cell's text. In a table written row by row (ordered), its PDF text lines in content order, as the PDF writes
    them: a formula set as several text lines (a fraction, an exponent above its base) reads in the order it is
    written. Otherwise one line per printed line, top to bottom: each PDF text line keeps its words in content order,
    and PDF text lines on one baseline are one printed line, read left to right, so a PDF that writes a printed line
    in pieces, in any order, still reads as printed."""
    lines = {}
    for w in sorted(ws, key=_order):
        lines.setdefault((w[5], w[6]), []).append(w)
    if ordered:
        cell, last = [], None
        for ln in lines.values():
            text = " ".join(w[4] for w in ln)
            a = ln[0]
            if last and ln[0][0] >= last[-1][2] and \
                    abs(_yc(a) - _yc(last[0])) <= 0.3 * max(a[3] - a[1], last[0][3] - last[0][1]):
                cell[-1] += " " + text      # the rest of the printed line, written as a text line of its own
            else:
                _join(cell, text, join)
            last = ln
        return "\n".join(cell)
    printed = []
    for ln in lines.values():
        a = ln[0]
        for p in printed:
            b = p[0][0]
            if abs(_yc(a) - _yc(b)) <= 0.3 * max(a[3] - a[1], b[3] - b[1]):
                p.append(ln)
                break
        else:
            printed.append([ln])
    cell = []
    for p in sorted(printed, key=lambda p: _yc(p[0][0])):
        _join(cell, " ".join(w[4] for ln in sorted(p, key=lambda ln: ln[0][0]) for w in ln), join)
    return "\n".join(cell)


def _cells(ws, home, hits, ncol, join, gutters, line_info, ordered=False):
    """One printed row's cells. A word that lies across a column boundary ("HoMe" centred over two columns) makes
    those cells one spanning cell, its text in the first; so does a PDF text line that runs on across a boundary
    with a word space (_run_on). Rotated words never span: their box is the line's height, not their own width."""
    group = list(range(ncol))

    def root(i):
        while group[i] != i:
            i = group[i]
        return i
    for w, i, hit in zip(ws, home, hits):
        if not _info(line_info, w).get("rotated"):
            for j in hit:
                group[root(j)] = root(i)
    flat = [(w, i) for w, i in zip(ws, home) if not _info(line_info, w).get("rotated")]
    # a printed line with words in every column, or all but one, holds one cell per column: only a space under 0.3
    # of the text height joins two of them. So does a line whose cells are mostly numbers, with a space narrower
    # than its own word space as well ("Floodgates 6.73 (22.2) 4.01 (8.1)" is set as tight as that, with the
    # TinyLlama rows' last two columns empty). A label with numbers in it ("Sampling at temperature 1 and top-p
    # 0.7") runs on, and so do a group header's labels, which can fill as many columns ("Minutes per document").
    # Read on the printed line, which a PDF may write as one text line or several.
    strict = {}
    if flat:
        h = median(w[3] - w[1] for w, _ in flat)
        col = {id(w): i for w, i in flat}
        for ln in lines_of([w for w, _ in flat], h):
            texts = {}
            for w in sorted(ln, key=lambda w: w[0]):
                texts.setdefault(root(col[id(w)]), []).append(w[4])
            numbers = sum(1 for t in texts.values() if NUMERIC_CELL.fullmatch(" ".join(t)))
            kind = "numbers" if numbers >= 2 and 2 * numbers > len(texts) else \
                "full" if len({col[id(w)] for w in ln}) >= max(2, ncol - 1) else None
            strict.update((id(w), kind) for w in ln)
    on_line = {}
    for w, i in flat:
        on_line.setdefault((w[5], w[6]), []).append((w, i))
    for items in on_line.values():
        items.sort(key=lambda p: p[0][0])
        kind = strict.get(id(items[0][0]))
        space = None if kind == "full" else _space(items, lambda i, j: root(i) == root(j))
        for (a, ia), (b, ib) in zip(items, items[1:]):
            if root(ia) != root(ib) and \
                    _run_on(a, b, space, gutters[min(ia, ib)] if abs(ia - ib) == 1 else None, kind == "numbers"):
                group[root(ib)] = root(ia)
    by = {}
    for w, i in zip(ws, home):
        by.setdefault(root(i), []).append(w)
    row = [""] * ncol
    for g, gw in by.items():
        row[min(i for i in range(ncol) if root(i) == g)] = _text(gw, join, ordered)
    return row


def _visual_lines(idx, ws, h, line_info):
    """Printed lines of one layout row as lists of word indices, top to bottom. A rotated PDF line (a column name set
    bottom to top) counts as one unit on the printed line its foot stands on."""
    units, rot = [], {}
    for k in idx:
        if _info(line_info, ws[k]).get("rotated"):
            rot.setdefault((ws[k][5], ws[k][6]), []).append(k)
        else:
            units.append(([k], _yc(ws[k]), ws[k][0]))
    for ks in rot.values():
        units.append((ks, max(ws[k][3] for k in ks) - h / 2, min(ws[k][0] for k in ks)))
    out = []
    for ks, y, x in sorted(units, key=lambda u: (u[1], u[2])):
        if out and abs(out[-1][0] - y) < 0.35 * h:
            out[-1][1].extend(ks)
        else:
            out.append([y, list(ks)])
    return [sorted(ks, key=lambda k: ws[k][0]) for _, ks in out]


def _label_line(ks, rest, ws, home, gutters, left, ncol, line_info, h):
    """True when the top printed line of a layout row is a label row of its own ("Subtask routing" over the rows it
    groups, "Sampling at temperature 1 and top-p 0.7"): one run of words starting at the table's left edge, either
    set in a font no other word of the layout row uses, or running on across column boundaries (_run_on) without
    reaching the last column."""
    line = [ws[k] for k in ks]
    if any(_info(line_info, w).get("rotated") for w in line) or line[0][0] > left + 1:
        return False
    if len(runs(line, 0.5 * h)) != 1 or not rest:
        return False
    fonts = {_info(line_info, w).get("font") for w in line}
    if len(fonts) == 1 and None not in fonts and \
            all(_info(line_info, ws[k]).get("font") not in fonts for k in rest):
        return True
    cols = [home[k] for k in ks]
    if len(set(cols)) < 2 or max(cols) >= ncol - 1:
        return False
    items = sorted(((ws[k], home[k]) for k in ks), key=lambda p: p[0][0])
    space = _space(items)
    return all(ia == ib or (ib == ia + 1 and _run_on(a, b, space, gutters[ia]))
               for (a, ia), (b, ib) in zip(items, items[1:]))


def printed_rows(ws, home, h, gutters=None, left=None, ncol=0, line_info=None):
    """The printed rows inside one layout row: lists of word indices, each with a flag for a label row. A layout row
    can hold two printed rows ("0 1 | 3.90 (5.9) 2.19 (4.1)"): a line with words in two or more columns starts a new
    printed row when all its words come after all words of the full lines above it in content order. A row whose
    cells wrap onto a second line does not split, since its first cell's second line comes before its second cell.
    Lines with words in one column only (a wrapped cell's end, a multirow label) go to the printed row whose content
    they fall in. A label line at the top (_label_line) is a printed row of its own."""
    if not ws:
        return []
    idx = list(range(len(ws)))
    lines = _visual_lines(idx, ws, h, line_info)
    out = []
    if len(lines) > 1 and left is not None and \
            _label_line(lines[0], [k for ln in lines[1:] for k in ln], ws, home, gutters or [], left, ncol,
                        line_info, h):
        label, lines = list(lines[0]), lines[1:]
        # the label's wrapped end ("... + chromosome" / "number"): one run in the first column at the left edge,
        # written after the label
        while lines and {home[k] for k in lines[0]} == {0} and ws[lines[0][0]][0] <= left + 1 and \
                len(runs([ws[k] for k in lines[0]], 0.5 * h)) == 1 and \
                min(_order(ws[k]) for k in lines[0]) > max(_order(ws[k]) for k in label):
            label += lines[0]
            lines = lines[1:]
        out.append((sorted(label, key=lambda k: _order(ws[k])), True))
    full = [ks for ks in lines if len({home[k] for k in ks}) >= 2]
    starts, seen = [], None
    for ks in full:
        lo_o, hi_o = min(_order(ws[k]) for k in ks), max(_order(ws[k]) for k in ks)
        if seen is None or lo_o > seen:
            starts.append(lo_o)
        seen = hi_o if seen is None else max(seen, hi_o)
    if len(starts) < 2:
        return out + [(sorted((k for ks in lines for k in ks), key=lambda k: _order(ws[k])), False)]
    segs = [[] for _ in starts]
    for ks in lines:
        o = min(_order(ws[k]) for k in ks)
        segs[max([n for n, st in enumerate(starts) if st <= o] or [0])] += ks
    return out + [(sorted(ks, key=lambda k: _order(ws[k])), False) for ks in segs if ks]


def _continues(prev, cur):
    """True when printed row cur is the rest of printed row prev, which the layout model put in two rows ("Water loss
    audit" / "02"): prev fills at least two columns, cur fills only columns prev fills, and each of cur's cells comes
    in content order after prev's cell in that column and before prev's next cell. A section label row after a data
    row ("Baselines") comes after all of the row above and stays its own row."""
    pf = {c for c, ws in prev.items() if ws}
    cf = {c for c, ws in cur.items() if ws}
    if len(pf) < 2 or not cf or not cf <= pf:
        return False
    for c in cf:
        start = min(_order(w) for w in cur[c])
        if start < max(_order(w) for w in prev[c]):
            return False
        nxt = [min(_order(w) for w in prev[d]) for d in pf if d > c]
        if nxt and start > min(nxt):
            return False
    return True


def _row_major(rows):
    """True when the PDF writes this table row by row, so its content order can split and join rows. Read in content
    order, a table written row by row changes column from one cell (a PDF text line's words in one column) to the
    next, except where a cell's text wraps onto its next line, and goes left to right within each row. One written
    column by column stays in each column through all its rows; one written in another order (by font, shuffled,
    right to left) goes back and forth within rows. Row by row when at least a third of the steps change column and
    at most a quarter of the pairs of cells in one row come right to left (a multirow label written with the row
    above its place is one such pair). Pairs of rows alone prove nothing: a wrapped row's second line interleaves
    with its first as a column-major table does."""
    first = {}
    for n, by in enumerate(rows):
        for c, ws in (by or {}).items():
            for w in ws:
                k = (w[5], w[6], c, n)
                first[k] = min(first.get(k, _order(w)), _order(w))
    seq = sorted(first, key=first.get)
    steps = len(seq) - 1
    if steps < 2:
        return True
    turns = sum(p[2] != q[2] for p, q in zip(seq, seq[1:]))
    pairs = back = 0
    for n in {k[3] for k in seq}:
        cols = [k[2] for k in seq if k[3] == n]
        for i, ci in enumerate(cols):
            for cj in cols[i + 1:]:
                if ci != cj:
                    pairs += 1
                    back += cj < ci
    return 3 * turns >= steps and 4 * back <= pairs


def _ext(ws):
    return min(w[0] for w in ws), max(w[2] for w in ws)


def hrules(drawings):
    """Horizontal rules from page.get_drawings(): (x0, x1, y) for each horizontal line and each filled bar under
    1.5 pt high."""
    out = []
    for d in drawings:
        for it in d["items"]:
            if it[0] == "l" and abs(it[1].y - it[2].y) < 0.5:
                out.append((min(it[1].x, it[2].x), max(it[1].x, it[2].x), (it[1].y + it[2].y) / 2))
            elif it[0] == "re" and it[1].height < 1.5 and it[1].width > 3 * it[1].height:
                out.append((it[1].x0, it[1].x1, (it[1].y0 + it[1].y1) / 2))
    return out


def _anchor_spans(built, rules, h):
    """A group label over several columns ("Vanilla" over "Ctrl", "Adv", "Shift") belongs to its span's leftmost
    column, as \\multicolumn and colspan place it. The span is read from the rule drawn under the label (booktabs'
    \\cmidrule): the columns whose names in the next row lie along it. With no rule there, the label moves only when
    one run of those columns has its middle within 1 pt of the label's and no other run comes within 3 pt, while
    its own column's middle is at least 3 pt away. A label over a single column, or one with a cell beside it
    filled, stays. Returns the (row, column) of each label found to span two or more columns, after the move."""
    spanning = set()
    for n, ((a, ac, al), (b, bc, bl)) in enumerate(zip(built, built[1:])):
        if ac is None or bc is None or al or bl:
            continue
        for k in [c for c in range(len(a)) if a[c]]:
            m = k + 1
            while m < len(a) and not a[m]:
                m += 1
            # the cell's words: a word across a boundary or a run-on line puts them right of its text's column
            lab = [w for c in range(k, m) for w in ac.get(c, [])]
            if not lab or not any(bc.get(c) for c in range(k, m)) or not bc.get(k):
                continue
            x0, x1 = _ext(lab)
            mid, y1 = (x0 + x1) / 2, max(w[3] for w in lab)
            lo = k
            while lo > 0 and not a[lo - 1] and bc.get(lo - 1):
                lo -= 1
            hi = k
            while hi < len(a) - 1 and not a[hi + 1] and bc.get(hi + 1):
                hi += 1
            under = [r for r in rules if y1 - 1 <= r[2] <= y1 + 0.8 * h and r[0] - 1 <= mid <= r[1] + 1
                     and r[1] - r[0] >= x1 - x0 - 2 and r[2] < min(_yc(w) for w in bc[k])
                     and not any(q is not r and abs(q[0] - r[0]) < 0.5 and abs(q[1] - r[1]) < 0.5
                                 and 0 < abs(q[2] - r[2]) < 3 * h for q in rules)]     # a box's edge, not a rule
            every = [c for c in bc if bc[c]]
            under = [r for r in under if not all(r[0] - 1 <= sum(_ext(bc[c])) / 2 <= r[1] + 1 for c in every)]
            # its words lie in more than one column, or across the names of two or more columns in the next row
            wide = any(ac.get(c) for c in range(k + 1, m)) or sum(
                1 for c in range(lo, hi + 1) if bc.get(c) and min(x1, _ext(bc[c])[1]) - max(x0, _ext(bc[c])[0]) > 1) >= 2
            if under:
                r = min(under, key=lambda r: r[2])
                span = [c for c in range(lo, hi + 1) if r[0] - 1 <= sum(_ext(bc[c])) / 2 <= r[1] + 1]
                i = min(span) if span and k in span else k
                wide = wide or len(span) > 1
            else:
                spans = [(i, j) for i in range(lo, k + 1) for j in range(k, hi + 1)]
                off = {s: abs(sum(_ext([w for c in range(s[0], s[1] + 1) for w in bc[c]])) / 2 - mid) for s in spans}
                best = min(spans, key=lambda s: off[s])
                near = [s for s in spans if s != best and s[0] != s[1] and off[s] <= 3]
                centred = off[best] <= 1 and not near and off[(k, k)] >= 3
                i = best[0] if centred else k
                # moved or not, a label whose middle is far nearer a run of columns than its own column spans it
                wide = wide or centred or best[0] != best[1] and 2 * off[best] < off[(k, k)]
            if wide:
                spanning.add((n, i))
            if i < k:
                a[i], a[k] = a[k], ""
                for c in range(k, m):
                    ac.setdefault(i, []).extend(ac.pop(c, []))
    return spanning


def _header_lines(built, src, spanning, rules, h, join):
    """A header printed on two lines that the layout model keeps as one row and the PDF writes line by line, which
    printed_rows splits. With no label on the upper line spanning two or more columns (_anchor_spans: a rule under it,
    centred over a run of columns, or its words across a boundary), each column's label wraps onto the lower line
    ("train" / "steps"): the two lines are one header row, joined per column. With a spanning label they are a group
    header and the row of names under it, two rows; a single-column label on the upper line with a name under it is
    that column's label wrapped ("Score" / "(0-100)"), joined into the lower row, so that no column's label is split
    across rows. Only lines from one layout row, within the table's first three, above any number (a range in
    parentheses names a scale) and any rule across the table, whose columns' words stay apart."""
    n = next((i for i, b in enumerate(built) if b[1] is not None and not b[2]), None)
    every = [w for b in built if b[1] for ws in b[1].values() for w in ws]
    if n is None or not every:
        return
    width = max(w[2] for w in every) - min(w[0] for w in every)
    last = src[n] + 2       # a header is the table's first few layout rows at most
    while n + 1 < len(built):
        (u, uc, ul), (l, lc, ll) = built[n], built[n + 1]
        if ul or ll or uc is None or lc is None or src[n + 1] > last:
            return
        if any(NUMERIC_CELL.fullmatch(c.strip()) and not re.fullmatch(r"\(.*\)", c.strip()) for c in u + l if c.strip()):
            return      # a number: the data starts (a range in parentheses, "(0-100)", is a column's scale)
        uw, lw = [w for ws in uc.values() for w in ws], [w for ws in lc.values() for w in ws]
        if not uw or not lw:
            return
        first = min(_yc(w) for w in uw)       # the upper line, without a label centred on both lines below it
        top, bottom = max(w[3] for w in uw if _yc(w) <= first + 0.3 * h), min(w[1] for w in lw)
        if any(top - 1 <= r[2] <= bottom + 1 and r[1] - r[0] >= 0.5 * width for r in rules):
            return      # a rule under the upper line: the header ends there
        if src[n] != src[n + 1]:
            n += 1      # two layout rows: the layout model reads two rows there
            continue
        # wrapped labels keep to their columns: the words of one column, both lines, clear every other column's
        # (running text set inside the box reads across them)
        ext = sorted(_ext(uc.get(c, []) + lc.get(c, [])) for c in set(uc) | set(lc)
                     if (n, c) not in spanning and uc.get(c, []) + lc.get(c, []))
        if any(q[0] < p[1] - 1 for p, q in zip(ext, ext[1:])):
            return
        u, l = list(u), list(l)
        if any((n, c) in spanning for c in range(len(u))):
            for c in range(len(u)):
                # the first column labels each header row ("Group" / "Name"); its line joins the next only where the
                # next reads on from it (lower case, or an opening parenthesis)
                if u[c] and l[c] and (n, c) not in spanning and (c or l[c][:1] == "(" or l[c][:1].islower()):
                    l[c], u[c] = _merge(u[c], l[c], join), ""
                    lc[c] = uc.pop(c, []) + lc.get(c, [])
            built[n], built[n + 1] = (u, uc, False), (l, lc, False)
            n += 1
            continue
        built[n] = ([_merge(a, b, join) if a and b else a or b for a, b in zip(u, l)],
                    {c: uc.get(c, []) + lc.get(c, []) for c in set(uc) | set(lc)}, False)
        del built[n + 1], src[n + 1]
        for i, c in sorted(spanning):
            if i > n:
                spanning.discard((i, c))
                spanning.add((i - 1, c))


def _content_rows(items, h):
    """Each word's content row: the table's PDF text lines in content order, cut wherever a line starts left of the
    line before it, or at the same column when either line holds more than one run of words (a full row). A cell's
    lines start at one column ("Recurrent" / "TinyLlama"), so they stay in one content row, and a cell after the last
    one of a row ("prompts exceed" after "4.38 (8.9)") stays in that row. items: (word, column) pairs."""
    lines = {}
    for w, c in items:
        lines.setdefault((w[5], w[6]), []).append((w, c))
    out, n, prev = {}, 0, None
    for key in sorted(lines):
        ln = sorted(lines[key], key=lambda p: p[0][0])
        start, one = min(c for _, c in ln), len(runs([w for w, _ in ln], 0.5 * h)) == 1
        if prev and not (start > prev[0] or start == prev[0] and one and prev[1]):
            n += 1
        prev = (start, one)
        out.update((_order(w), n) for w, _ in ln)
    return out


def _anchor_multirow(segs, h, flat):
    """A cell set across several rows (\\multirow, rowspan: "Ouro" / "1.4B" beside seven method rows, "prompts
    exceed" / "max context length" under two columns) goes to the first row of its span, where the PDF writes it.
    The layout model puts its lines in the rows they are level with. A part of a printed row that belongs to another
    content row (_content_rows), and is not the biggest part of that one, moves to the printed row it is written
    next to: the row holding the word just before or just after it in content order, when the columns stay in order
    (that row's words written before it lie in its first column or left of it, those written after it in its last
    column or right of it) and its columns there are empty or hold the cell it continues. Only parts cut off from the
    rest of their printed row move: a row of its own ("Baselines", a wrapped cell's last line) stays. A piece moves
    only up, to the first row of a span whose rows leave its columns empty, and only when each of its lines is one
    run of words, as one cell's lines are, and never into a cell when either is a number (numbers do not wrap): an
    OCR text layer that writes a table's last row ("Mean", "13.1") or two column names ("Rate", "k") out of place
    moves nothing.
    segs: printed rows as [layout row, words, columns, hits, label row], changed in place; flat(word) is False for a
    rotated word, which stays where it is."""
    live = [s for s in segs if s[1] and not s[4]]
    items = [(w, c) for s in segs if s[1] for w, c in zip(s[1], s[2]) if flat(w)]
    if not live or not items:
        return
    cr = _content_rows(items, h)
    rank = {o: n for n, o in enumerate(sorted(cr))}
    order = {n: o for o, n in rank.items()}
    where = {_order(w): n for n, s in enumerate(live) for w in s[1] if _order(w) in cr}
    size, parts = {}, []
    for n, s in enumerate(live):
        by = {}
        for w, c in zip(s[1], s[2]):
            if _order(w) in cr:
                by.setdefault(cr[_order(w)], []).append((w, c))
        rs = sorted(rank[_order(w)] for wc in by.values() for w, _ in wc)
        cut = len(by) > 1 or bool(rs) and rs[-1] - rs[0] + 1 != len(rs)
        for row, wc in by.items():
            key = (len({c for _, c in wc}), len(wc))
            if row not in size or key > size[row][0]:
                size[row] = (key, n)
            parts.append((n, row, wc, cut))
    pieces = []     # [content row, first rank, last rank, [(word, column, printed row)]], next to each other in order
    for n, row, wc, cut in parts:
        if cut and size[row][1] != n:
            pieces += [[row, rank[_order(w)], rank[_order(w)], [(w, c, n)]] for w, c in wc]
    pieces.sort(key=lambda p: p[1])
    joined = []
    for p in pieces:
        if joined and joined[-1][0] == p[0] and joined[-1][2] == p[1] - 1:
            joined[-1][2] = p[2]
            joined[-1][3] += p[3]
        else:
            joined.append(p)
    for row, lo, hi, wcs in joined:
        own = {m for _, _, m in wcs}
        lo_c, hi_c = min(c for _, c, _ in wcs), max(c for _, c, _ in wcs)
        mine = {id(w) for w, _, _ in wcs}
        if any(len(runs(ln, 0.5 * h)) > 1 for ln in lines_of([w for w, _, _ in wcs], h)):
            continue        # two cells ("Rate" and "k" across a gutter), not the lines of one
        targets = set()
        for r in (lo - 1, hi + 1):
            o = order.get(r)
            n = where.get(o)
            if n is None or n in own or cr[o] != row:
                continue
            # the first row of the span is above the piece, and the rows down to it leave its columns empty
            if n > min(own) or any(lo_c <= c <= hi_c and id(w) not in mine
                                   for m in range(n + 1, max(own) + 1) for w, c in zip(live[m][1], live[m][2])):
                continue
            ts = [(rank[_order(w)], c) for w, c in zip(live[n][1], live[n][2]) if _order(w) in rank]
            beside = {q for q, c in ts if lo_c <= c <= hi_c}
            # a number is a cell of its own row: it never continues a cell, nor does a cell continue it
            there = " ".join(w[4] for w, c in sorted(zip(live[n][1], live[n][2]), key=lambda p: p[0][0])
                             if lo_c <= c <= hi_c)
            if there and (NUMERIC_CELL.fullmatch(there) or
                          NUMERIC_CELL.fullmatch(" ".join(w[4] for w, _, _ in sorted(wcs, key=lambda p: p[0][0])))):
                continue
            cell = set(range(lo, hi + 1))       # the cell it continues: that row's words in its columns, next to it
            while min(cell) - 1 in beside:
                cell.add(min(cell) - 1)
            while max(cell) + 1 in beside:
                cell.add(max(cell) + 1)
            if all(q in cell or not (lo_c <= c <= hi_c or q < lo and c > lo_c or q > hi and c < hi_c)
                   for q, c in ts):
                targets.add(n)
        if len(targets) != 1:
            continue
        t = targets.pop()
        for w, c, n in wcs:
            s = live[n]
            k = next(i for i, x in enumerate(s[1]) if x is w)
            for f in (1, 2, 3):
                live[t][f].append(s[f].pop(k))
            where[_order(w)] = t


def regrid(t, words, join=plain_join, line_info=None, rules=(), columns=None):
    """Rows of cell text for one layout table. Returns (rows, columns): columns are the fitted (x0, x1) extents (or
    the columns given), or None when the layout model's own geometry was used."""
    rows, cells = [list(r) for r in (t.get("extract") or [])], t.get("cells") or []
    if not cells or len(cells) != len(rows):
        return rows, None
    flat = [w for w in words if not _info(line_info, w).get("rotated")]
    fit = columns or fit_columns(flat, cells)
    plan = []
    for r, geo in zip(rows, cells):
        boxes = [c for c in geo if c]
        if len(boxes) != len(geo) or not boxes:
            plan.append((r, None))
            continue
        y0, y1 = min(c[1] for c in boxes), max(c[3] for c in boxes)
        cols = list(fit) if fit else [(c[0], c[2]) for c in boxes]
        x0, x1 = cols[0][0], cols[-1][1]
        ws = [w for w in words if y0 <= _yc(w) <= y1 and x0 - 1 <= _xc(w) <= x1 + 1]
        plan.append((r, (ws, cols) if ws else None))     # no words (text drawn as paths): the layout model's text
    ncol = max((len(p[1][1]) for p in plan if p[1]), default=0)
    homes = {k: _home(*p[1]) for k, p in enumerate(plan) if p[1]}
    full = [k for k in homes if len(plan[k][1][1]) == ncol]
    every = [w for k in full for w in plan[k][1][0] if not _info(line_info, w).get("rotated")]
    left = min((w[0] for w in every), default=None)
    gutters = [None] * max(ncol - 1, 0)
    if ncol > 1 and every:
        h = median(w[3] - w[1] for w in every)
        where = {id(w): i for k in full for w, i in zip(plan[k][1][0], homes[k][0])}
        gutters = _gutters([[(w, where[id(w)]) for w in ln] for ln in lines_of(every, h)], ncol)
    segs = []        # printed rows: [layout row, words, columns, hits, label row]; words None for no words
    for k, (r, p) in enumerate(plan):
        if not p:
            segs.append([k, None, None, None, False])
            continue
        ws, cols = p
        home, hits = homes[k]
        flat_ws = [w for w in ws if not _info(line_info, w).get("rotated")] or ws
        h = median(w[3] - w[1] for w in flat_ws)
        g = gutters if len(cols) == ncol else [None] * (len(cols) - 1)
        for seg, label in printed_rows(ws, home, h, g, left if len(cols) == ncol else None, len(cols), line_info):
            segs.append([k, [ws[i] for i in seg], [home[i] for i in seg], [hits[i] for i in seg], label])
    wide = [s for s in segs if s[1] and len(plan[s[0]][1][1]) == ncol]

    def by_cols(s):
        by = {}
        for w, i in zip(s[1], s[2]):
            by.setdefault(i, []).append(w)
        return by
    ordered = bool(every) and _row_major([by_cols(s) if not s[4] else None for s in wide])
    if ordered:
        _anchor_multirow(wide, median(w[3] - w[1] for w in every), lambda w: not _info(line_info, w).get("rotated"))
    built, src = [], []      # (row text, {column: words} or None, label row); the layout row of each
    for k, sw, sh, shit, label in segs:
        if sw is None:
            built.append((plan[k][0], None, False))
            src.append(k)
            continue
        if not sw:
            continue        # every word went to another printed row (_anchor_multirow)
        src.append(k)
        cols = plan[k][1][1]
        g = gutters if len(cols) == ncol else [None] * (len(cols) - 1)
        if label:
            built.append(([_text(sw, join, ordered)] + [""] * (len(cols) - 1), {0: sw}, True))
            continue
        built.append((_cells(sw, sh, shit, len(cols), join, g, line_info, ordered), by_cols([k, sw, sh]), False))
    tw = [w for _, by, _ in built if by for ws in by.values() for w in ws if not _info(line_info, w).get("rotated")]
    th = median(w[3] - w[1] for w in tw) if tw else 0
    _header_lines(built, src, _anchor_spans(built, rules, th), rules, th, join)
    joins = _row_major([b[1] if not b[2] else None for b in built])
    out, prev = [], None
    for text, by_col, label in built:
        text = list(text)
        if joins and by_col is not None and prev is not None and not label:
            if _continues(prev, by_col):
                for c in sorted(c for c, ws in by_col.items() if ws):
                    out[-1][c] = _merge(out[-1][c], text[c], join)
                    prev.setdefault(c, []).extend(by_col[c])
                continue
        out.append(text)
        prev = {c: list(ws) for c, ws in by_col.items()} if by_col is not None and not label else None
    return out, fit


def split_columns(raw):
    """Columns holding only the wrapped ends of the column to their left ("Unanswered callbacks in one | year"):
    empty in the first row, and every filled cell lower case next to a filled cell."""
    if not raw or len(raw[0]) < 3:
        return []
    out = []
    for j in range(1, len(raw[0])):
        col = [(r[j] if j < len(r) else "") or "" for r in raw]
        left = [(r[j - 1] if j - 1 < len(r) else "") or "" for r in raw]
        if col[0].strip() or not any(c.strip() for c in col):
            continue
        if all(not c.strip() or (re.match(r"^[a-z(]", c.strip()) and l.strip()) for c, l in zip(col, left)):
            out.append(j)
    return out


def merged_geometry(t, cols):
    """The layout model's table with each column in cols joined to the one on its left."""
    t = dict(t)
    ext, geo = [list(r) for r in t.get("extract") or []], [list(r) for r in t.get("cells") or []]
    for j in sorted(cols, reverse=True):
        for r in ext:
            if j < len(r):
                r[j - 1:j + 1] = [" ".join(x for x in r[j - 1:j + 1] if x)]
        for r in geo:
            if j < len(r):
                a, b = r[j - 1], r[j]
                r[j - 1:j + 1] = [[min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3])] if a and b else a or b]
    t["extract"], t["cells"] = ext, geo
    return t


def grid(t, words, join=plain_join, line_info=None, rules=()):
    """A layout table's rows of cell text and its column starts (for rows read from words below the table). The
    columns are the fitted ones when the layout's disagree with the words, otherwise the layout's; either way a
    column that holds only the wrapped ends of the one on its left is joined to it (a fit can take a wide word space
    in a justified cell for a gutter, as the layout model can)."""
    raw, fit = regrid(t, words, join, line_info, rules)
    if fit:
        cols = split_columns(raw)
        if cols:
            fit = list(fit)
            for j in sorted(cols, reverse=True):
                fit[j - 1:j + 1] = [(fit[j - 1][0], fit[j][1])]
            raw, fit = regrid(t, words, join, line_info, rules, fit)
        return raw, [a for a, _ in fit]
    cols = split_columns(raw)
    if cols:
        t = merged_geometry(t, cols)
        raw, fit = regrid(t, words, join, line_info, rules)
        if fit:
            return raw, [a for a, _ in fit]
    geo = next((g for g in t.get("cells") or [] if g and all(g)), None)
    return raw, [g[0] for g in geo] if geo else None


def merge_wrapped(rows):
    """A row that only continues text cells of the row above (a label wrapped onto a second line, its values left
    blank) joins that row, never the first row. Lower case alone is no evidence (row labels like "baseline …" or
    "ensemble"): the row above must hold at least two numeric values that this row leaves empty, and this row no
    numbers, or the row above must end inside an open parenthesis."""
    out = []
    for r in rows:
        prev = out[-1] if len(out) > 1 else None
        filled = [i for i, c in enumerate(r) if c.strip()]
        ok = prev and filled and re.match(r"^[a-z(]", r[filled[0]].strip()) and all(prev[i].strip() for i in filled)
        if ok:
            nums = [i for i, c in enumerate(prev) if NUMERIC_CELL.fullmatch(c.strip())]
            values = len(nums) >= 2 and not set(nums) & set(filled) and \
                not any(NUMERIC_CELL.fullmatch(r[i].strip()) for i in filled)
            ok = values or any(prev[i].count("(") > prev[i].count(")") for i in filled)
        if ok:
            out[-1] = [p + (" " + c if c.strip() else "") for p, c in zip(prev, r)]
        else:
            out.append(list(r))
    return out

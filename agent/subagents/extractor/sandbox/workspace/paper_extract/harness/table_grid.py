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
    no body word covers; label lines (one run starting at the table's left edge: "Task-level routing") are left out
    of the rivers, since they run across gutters. The anchor is the one of the first five lines whose gaps (at least
    half a word height) meet the most wide rivers below it, less the rivers one of its words spans: a group header
    ("Vanilla" over three columns) spans its sub-columns' gutters, so the line of sub-column names below it wins.
    On a tie, the line with more runs (words split at those gaps), then the upper one: a header wider than its
    values heads the rows below as well as the first row does.

    The layout's columns are kept when they agree with the words: no boundary runs through body words, every wide
    river (at least half a word height) holds a boundary, no river or anchor gap holds more boundaries than the
    anchor has gaps there, and no boundary cuts an anchor word where the anchor has a gap of its own to put it in
    (a centred header wider than its column: "Dynamic" over a column of ticks). Otherwise the columns are
    fitted. Each anchor gap takes one boundary, in the wide river it overlaps (in no river, the layout's boundary in
    the gap, as under a note that spans two columns); where several overlap it, the one the
    most body lines align to (a word starting at its right edge or ending at its left edge), since a justified cell
    ("every     10 / steps") opens a river of its own inside a column. A wide river under no anchor gap is a boundary
    too. An anchor gap that no wide river reaches takes the widest narrow river in it: a table whose gutters are no
    wider than its word spaces (2611.33896v1 Table 9), where only the header shows which gaps are columns."""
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
        counted = [ln for ln in body if not (len(runs(ln, wide)) == 1 and ln[0][0] <= left + 1)]
        riv = rivers(counted)
        return counted, riv, [r for r in riv if r[1] - r[0] >= wide]

    def gaps_of(line):
        return [(p[2], q[0]) for p, q in zip(line, line[1:]) if q[0] - p[2] >= wide]

    def fits(i):
        """How well line i heads the lines below it: wide rivers below that meet one of its gaps, less those one of
        its words spans (a group header over sub-columns)."""
        _, _, strong = below(i)
        g = gaps_of(lines[i])
        return sum(1 for r in strong if any(_overlap(x, r) > 0 for x in g)) - \
            sum(1 for r in strong if any(w[0] < r[0] and w[2] > r[1] for w in lines[i]))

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
        fitted.append((max(g[0], r[0]) + min(g[1], r[1])) / 2)
    fitted = sorted(set(round(x, 2) for x in fitted))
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


def _run_on(a, b, space, gutter):
    """True when b follows a on one printed line with a word space across a column boundary: at most half again the
    line's own word space (math sets a relation with a wider space: "Tier at δ ="), and well under the gutter the
    other lines leave there ("Approx. MDE (quality)").
    With no gutter or no word space to compare, only a space under 0.3 of the text height."""
    gap = b[0] - a[2]
    if gutter is None or space is None:
        return 0 <= gap < 0.3 * min(a[3] - a[1], b[3] - b[1])
    return 0 <= gap <= 1.5 * space and gap < 0.6 * gutter


def _space(items, same=lambda i, j: i == j):
    """A printed line's word space: the median gap between neighbouring words of one cell, None with no such pair
    (a header line of one word per column)."""
    own = [b[0] - a[2] for (a, ia), (b, ib) in zip(items, items[1:]) if same(ia, ib) and b[0] >= a[2]]
    return median(own) if own else None


def _join(cell, ln, known):
    """Append a text line to a cell's lines as assemble_pdf.join_lines joins a paragraph's lines: a line-end hyphen
    is a word split when the joined word occurs elsewhere in the paper ("descrip- tions"); otherwise the hyphen stays
    and the lines join without a space ("Model-card-" / "based", "Terminal-" / "Bench"), as after a slash set
    against a word ("Informed/" / "tuned"). A slash standing alone ("truth /" / "silent") keeps its space."""
    last = cell[-1] if cell else ""
    m = re.search(r"([A-Za-z0-9]+)-$", last)
    n = re.match(r"([a-z0-9]+|[A-Z][A-Za-z0-9]*)", ln)
    if m and n and known(m.group(1) + n.group(1)) and (
            n.group(1).islower() or m.group(1).isupper() or re.search(r"[a-z][A-Z]|[A-Za-z]\d", m.group(1) + n.group(1))):
        cell[-1] = last[:-1] + ln
    elif cell and re.search(r"\S[-/]$", last):
        cell[-1] = last + ln
    else:
        cell.append(ln)


def _merge(a, b, known):
    """Cell text b continuing cell text a on the next line."""
    cell = a.split("\n") if a else []
    for ln in b.split("\n"):
        _join(cell, ln, known)
    return "\n".join(cell)


def _text(ws, known):
    """Words in content order, one line per PDF text line."""
    lines = {}
    for w in sorted(ws, key=_order):
        lines.setdefault((w[5], w[6]), []).append(w[4])
    cell = []
    for ln in (" ".join(v) for v in lines.values()):
        _join(cell, ln, known)
    return "\n".join(cell)


def _cells(ws, home, hits, ncol, known, gutters, line_info):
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
    filled = {}         # a word's printed line: how many columns it puts words in
    if flat:
        h = median(w[3] - w[1] for w, _ in flat)
        col = {id(w): i for w, i in flat}
        for ln in lines_of([w for w, _ in flat], h):
            n = len({col[id(w)] for w in ln})
            filled.update((id(w), n) for w in ln)
    on_line = {}
    for w, i in flat:
        on_line.setdefault((w[5], w[6]), []).append((w, i))
    for items in on_line.values():
        items.sort(key=lambda p: p[0][0])
        # a printed line with words in every column, or all but one, holds one cell per column: only a space
        # narrower than a word space joins two of them ("Floodgates 5.04 (20.4) 3.28 (7.6)" is set as tight as that)
        space = _space(items, lambda i, j: root(i) == root(j)) \
            if filled.get(id(items[0][0]), 0) < max(2, ncol - 1) else None
        for (a, ia), (b, ib) in zip(items, items[1:]):
            if root(ia) != root(ib) and _run_on(a, b, space, gutters[min(ia, ib)] if abs(ia - ib) == 1 else None):
                group[root(ib)] = root(ia)
    by = {}
    for w, i in zip(ws, home):
        by.setdefault(root(i), []).append(w)
    row = [""] * ncol
    for g, gw in by.items():
        row[min(i for i in range(ncol) if root(i) == g)] = _text(gw, known)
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
        out.append((sorted(lines[0], key=lambda k: _order(ws[k])), True))
        lines = lines[1:]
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
    """True when the PDF writes this table row by row: for most pairs of consecutive rows that fill two or more
    columns, the lower row's first cell comes after the upper row's last cell in content order. A PDF that writes
    it column by column puts each column's cells next to each other, which the row joins would misread."""
    pairs = ok = 0
    for a, b in zip(rows, rows[1:]):
        if a is None or b is None:
            continue
        fa = sorted(c for c, ws in a.items() if ws)
        fb = sorted(c for c, ws in b.items() if ws)
        if len(fa) < 2 or len(fb) < 2:
            continue
        pairs += 1
        ok += min(_order(w) for w in b[fb[0]]) > min(_order(w) for w in a[fa[-1]])
    return pairs == 0 or ok >= 0.6 * pairs


def regrid(t, words, known=lambda w: False, line_info=None):
    """Rows of cell text for one layout table. Returns (rows, columns): columns are the fitted (x0, x1) extents, or
    None when the layout model's own geometry was used."""
    rows, cells = [list(r) for r in (t.get("extract") or [])], t.get("cells") or []
    if not cells or len(cells) != len(rows):
        return rows, None
    flat = [w for w in words if not _info(line_info, w).get("rotated")]
    fit = fit_columns(flat, cells)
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
    built = []       # (row text, {column: words} or None, label row)
    for k, (r, p) in enumerate(plan):
        if not p:
            built.append((r, None, False))
            continue
        ws, cols = p
        home, hits = homes[k]
        flat_ws = [w for w in ws if not _info(line_info, w).get("rotated")] or ws
        h = median(w[3] - w[1] for w in flat_ws)
        g = gutters if len(cols) == ncol else [None] * (len(cols) - 1)
        for seg, label in printed_rows(ws, home, h, g, left if len(cols) == ncol else None, len(cols), line_info):
            sw = [ws[i] for i in seg]
            if label:
                text = [_text(sw, known)] + [""] * (len(cols) - 1)
                built.append((text, {0: sw}, True))
                continue
            sh, shit = [home[i] for i in seg], [hits[i] for i in seg]
            by_col = {}
            for w, i in zip(sw, sh):
                by_col.setdefault(i, []).append(w)
            built.append((_cells(sw, sh, shit, len(cols), known, g, line_info), by_col, False))
    joins = _row_major([b[1] if not b[2] else None for b in built])
    rank = {}
    if joins:
        every_w = sorted({_order(w) for _, by, _ in built if by for ws in by.values() for w in ws})
        rank = {o: n for n, o in enumerate(every_w)}
    out, prev = [], None
    for text, by_col, label in built:
        text = list(text)
        if joins and by_col is not None and prev is not None and not label:
            if _continues(prev, by_col):
                for c in sorted(c for c, ws in by_col.items() if ws):
                    out[-1][c] = _merge(out[-1][c], text[c], known)
                    prev.setdefault(c, []).extend(by_col[c])
                continue
            if sum(1 for ws in prev.values() if ws) >= 2:
                for c in sorted(c for c, ws in by_col.items() if ws):
                    if prev.get(c) and rank[min(_order(w) for w in by_col[c])] == \
                            rank[max(_order(w) for w in prev[c])] + 1:
                        # a multirow label ("Ouro" / "1.4B") the layout model split between two rows: its next line
                        # comes right after its first in content order, before any other cell
                        out[-1][c] = _merge(out[-1][c], text[c], known)
                        prev[c] = prev[c] + by_col.pop(c)
                        text[c] = ""
                if not any(by_col.values()):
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


def grid(t, words, known=lambda w: False, line_info=None):
    """A layout table's rows of cell text and its column starts (for rows read from words below the table). The
    columns are the fitted ones when the layout's disagree with the words; otherwise the layout's, with a column that
    holds only the wrapped ends of the one on its left joined to it."""
    raw, fit = regrid(t, words, known, line_info)
    if fit:
        return raw, [a for a, _ in fit]
    cols = split_columns(raw)
    if cols:
        t = merged_geometry(t, cols)
        raw, fit = regrid(t, words, known, line_info)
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

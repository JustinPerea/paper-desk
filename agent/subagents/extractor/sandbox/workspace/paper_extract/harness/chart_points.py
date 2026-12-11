#!/usr/bin/env python3
"""Stage 4: recover data from vector (PDF) charts — no OCR, no pixel guessing.

For each figure PDF: read tick labels + tick/grid line positions, fit a linear axis map
(residual reported), then convert every marker shape (circle/diamond/square paths) and
every curve/arrow path endpoint into data coordinates. Solid straight segments and filled boxes are
listed with colour, effective opacity (including alpha set outside Form XObjects) and the nearest word,
for figures that encode values that way (attention maps). Also dumps all text blocks so an agent can
label diagrams with exact strings.

usage: chart_points.py <figure.pdf> [--out file.json]
       chart_points.py --paper <paper_dir>   (every PDF figure in work/manifest.json -> work/charts/<stem>.json)
Output is evidence for an agent to interpret; semantic labels (which marker is which series)
are assigned by nearest text and must be checked against the rendered image.
"""
import collections, itertools, json, math, os, re, sys, tempfile
from collections import Counter
import numpy as np
import pymupdf
import safe_exec
import marker_shapes
from pdftext import script_words


def _verts(d):
    """A path's vertices in drawing order: the start point of each line item."""
    return [(it[1].x, it[1].y) for it in d["items"] if it[0] == "l"]


def _marker(d, tol=1.5):
    """marker_shapes.classify for a drawing: (shape, (x, y) anchor) or None."""
    r = d["rect"]
    return marker_shapes.classify("".join(it[0] for it in d["items"]), _verts(d), (r.x0, r.y0, r.x1, r.y1), tol)


def parse_num(s):
    m = re.fullmatch(r"([-−]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)([kKmM%]?)", s.strip())
    if not m:
        return None
    v = float(m.group(1).replace("−", "-").replace(",", ""))
    return v * {"k": 1e3, "K": 1e3, "m": 1e6, "M": 1e6}.get(m.group(2), 1)


def lines(page):
    H, V = [], []
    for d in page.get_drawings():
        for it in d["items"]:
            if it[0] in ("re", "qu") and d["type"] in ("s", "fs"):     # a stroked frame: its sides are spines
                q = it[1].quad if it[0] == "re" else it[1]
                rr = q.rect
                axis_aligned = all(min(abs(p.x - rr.x0), abs(p.x - rr.x1)) < 0.1 and min(abs(p.y - rr.y0), abs(p.y - rr.y1)) < 0.1
                                   for p in (q.ul, q.ur, q.ll, q.lr))      # is_rectangular is False for a flipped quad
                if axis_aligned and rr.width > 20 and rr.height > 20:
                    H += [(rr.y0, rr.x0, rr.x1), (rr.y1, rr.x0, rr.x1)]
                    V += [(rr.x0, rr.y0, rr.y1), (rr.x1, rr.y0, rr.y1)]
            if it[0] == "l":
                a, b = it[1], it[2]
                if abs(a.y - b.y) < 0.01 and abs(a.x - b.x) > 1:
                    H.append((a.y, min(a.x, b.x), max(a.x, b.x)))
                if abs(a.x - b.x) < 0.01 and abs(a.y - b.y) > 1:
                    V.append((a.x, min(a.y, b.y), max(a.y, b.y)))
    return H, V


def drawn_with_opacity(page):
    """Drawings with their effective opacity. Alpha set in a graphics state outside a Form XObject reaches
    get_drawings() only as a transparency group (extended mode), so multiply the opacities of the groups
    that enclose each drawing."""
    out, stack = [], []          # stack of (level, opacity) for open groups
    for e in page.get_drawings(extended=True):
        lvl = e.get("level", 0)
        while stack and stack[-1][0] >= lvl:
            stack.pop()
        if e["type"] == "group":
            stack.append((lvl, e.get("opacity", 1.0)))
            continue
        if e["type"] == "clip":
            continue
        own = e.get("stroke_opacity") if e["type"] == "s" else e.get("fill_opacity")
        eff = float(np.prod([o for _, o in stack])) * (own if own is not None else 1.0)
        out.append((e, eff))
    return out


def _dist_to_rect(x, y, b):
    dx = max(b[0] - x, 0, x - b[2]); dy = max(b[1] - y, 0, y - b[3])
    return (dx * dx + dy * dy) ** 0.5


def segments_and_boxes(page, words, is_marker, plot_areas=()):
    """Solid straight-line segments and filled boxes, with colour, effective opacity and the nearest word.
    Figures such as attention maps encode their data this way (line or box opacity = weight)."""
    def near(x, y):
        """Nearest word and its 1-based position in its row (words whose vertical extents overlap it by
        more than half, ordered left to right), so repeated words such as "the" stay distinguishable."""
        if not words:
            return None, None
        w = min(words, key=lambda w: _dist_to_rect(x, y, w[:4]))
        ov = lambda v: min(w[3], v[3]) - max(w[1], v[1]) > 0.5 * min(w[3] - w[1], v[3] - v[1])
        row = sorted((v for v in words if ov(v)), key=lambda v: (v[0] + v[2]) / 2)
        return w[4], next(i for i, v in enumerate(row, 1) if v is w)
    rnd = lambda c: [round(v, 3) for v in c] if c else None
    segs, boxes = [], []
    for d, op in drawn_with_opacity(page):
        kinds = "".join(it[0] for it in d["items"])
        if d["type"] == "s" and kinds and set(kinds) == {"l"} and d.get("dashes") in (None, "[] 0"):
            its, closed, run = d["items"], set(), []
            near_ = lambda p, q: abs(p.x - q.x) < 0.05 and abs(p.y - q.y) < 0.05
            for k in range(len(its) + 1):        # item indices of each connected run; a closed run is an outline
                if k < len(its) and run and near_(its[run[-1]][2], its[k][1]):
                    run.append(k)
                    continue
                if len(run) >= 3 and near_(its[run[0]][1], its[run[-1]][2]):
                    closed.update(run)
                run = [k]
            for k, it in enumerate(its):
                a, b = it[1], it[2]
                if abs(a.x - b.x) < 0.01 or abs(a.y - b.y) < 0.01:
                    # axis, tick and grid lines (handled by the axis fit) and box outlines; a lone vertical or
                    # horizontal stroke outside every plot area is kept (an arrow, a line to the word below)
                    mid = pymupdf.Point((a.x + b.x) / 2, (a.y + b.y) / 2)
                    if any(r.contains(mid) for r in plot_areas) or k in closed:
                        continue
                (st, sp), (et, ep) = near(a.x, a.y), near(b.x, b.y)
                segs.append({"start_pt": [round(a.x, 1), round(a.y, 1)], "end_pt": [round(b.x, 1), round(b.y, 1)],
                             "stroke": rnd(d.get("color")), "width": round(d.get("width") or 0, 2),
                             "opacity": round(op, 4), "start_text": st, "start_pos": sp, "end_text": et, "end_pos": ep})
        elif d["type"] == "f" and kinds == "re" and not is_marker(d) and op > 0.001:
            r = d["rect"]
            boxes.append({"bbox_pt": [round(r.x0, 1), round(r.y0, 1), round(r.x1, 1), round(r.y1, 1)],
                          "fill": rnd(d.get("fill")), "opacity": round(op, 4),
                          "nearest_text": near((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2)[0]})
    return segs, boxes

# A tick label snaps to its own drawn mark (fit_axis). Measured on the 44 test bundles' charts as main wrote them
# (2026-12-11, 9,531 tick labels on both routes):
# - MARK_WINDOW_PT: along the axis, a label's own mark lies within this of the label's centre. The largest offset of a
#   mark the axis's labels agree on is 7.6 pt: the "10" of four 10^k labels whose exponents are words of their own
#   (2001.08361's ComputeEfficientFrontierWithAdjustment; one value at four places, so that axis falls back to every
#   label). On axes whose snapped values all differ it is 5.0 pt (2611.34867); the median is 0.07 pt.
# - MARK_BAND_PT: across the axis, the mark starts within this of the label's edge, on the side away from the label.
#   Agreed marks start up to 7.9 pt away, and 17.6 pt on one axis (2611.32139 Figure 3, grid lines starting at a plot
#   edge set apart from its labels). Strokes the vote turns down start at every distance from 0 pt on, so the band
#   does not separate them; the shared offset does. Which mark each label gets is the same for every band from 18 pt
#   to 45 pt, the largest measured.
# - MARK_INTO_LABEL: a mark may end inside its label's word box, by up to this share of the box's extent across the
#   axis: the box is the font's, taller than the glyphs, and a major tick often reaches into it while the minor tick
#   beside it does not (matplotlib's log axes). Agreed marks reach at most 0.13 of the extent in; the marks each label
#   gets are the same for every share from 0.14 up to no limit, and at 0.10 they change on 153 axes: 93 snap nothing
#   and 49 snap to marks farther from their labels.
# - SNAP_AGREE_PT: one axis's marks agree on their offset from their labels and on where they end, to within this.
MARK_WINDOW_PT = 8.0
MARK_BAND_PT = 24.0
MARK_INTO_LABEL = 0.25
SNAP_AGREE_PT = 0.5


def _merge_collinear(segs):
    """[pos, lo, hi] pieces on one line that touch end to end, as one piece (a tick drawn there and back, A to B to A,
    is one stroke)."""
    out = []
    for s in sorted(segs):
        if out and abs(out[-1][0] - s[0]) < 0.05 and s[1] <= out[-1][2] + 0.05:
            out[-1][2] = max(out[-1][2], s[2])
        else:
            out.append(list(s))
    return out


def axis_marks(page):
    """The strokes a tick label can snap to: (H, V), horizontal pieces as (y, x0, x1) and vertical as (x, y0, y1).
    A piece is a straight line of a stroked path, with the pieces it continues in a straight line merged. A filled path
    never counts (a glyph drawn as an outline, a bar, an area), and neither does a piece that another piece of its path
    meets at an angle: it belongs to a polyline (a data curve, an arrow, a box with rounded corners). A grid line counts
    like a tick: on an axis with grid lines and no tick marks, the grid line is the label's mark."""
    H, V = [], []
    key = lambda x, y: (round(x * 20), round(y * 20))
    for d in page.get_drawings():
        if d["type"] not in ("s", "fs"):
            continue
        hs, vs, ends = [], [], set()
        for it in d["items"]:
            if it[0] == "l":
                a, b = it[1], it[2]
                if abs(a.x - b.x) < 1e-6 and abs(a.y - b.y) < 1e-6:
                    continue
                if abs(a.y - b.y) < 0.05:
                    hs.append([(a.y + b.y) / 2, min(a.x, b.x), max(a.x, b.x)])
                elif abs(a.x - b.x) < 0.05:
                    vs.append([(a.x + b.x) / 2, min(a.y, b.y), max(a.y, b.y)])
                else:
                    ends |= {key(a.x, a.y), key(b.x, b.y)}
            elif it[0] == "c":
                ends |= {key(it[1].x, it[1].y), key(it[4].x, it[4].y)}
            elif it[0] in ("re", "qu"):
                q = it[1].quad if it[0] == "re" else it[1]
                ends |= {key(c.x, c.y) for c in (q.ul, q.ur, q.ll, q.lr)}
        hs, vs = _merge_collinear(hs), _merge_collinear(vs)
        h_ends = {key(x, s[0]) for s in hs for x in (s[1], s[2])}
        v_ends = {key(s[0], y) for s in vs for y in (s[1], s[2])}
        meets = lambda pts, other: any((k[0] + i, k[1] + j) in other for k in pts for i in (-1, 0, 1) for j in (-1, 0, 1))
        H += [tuple(s) for s in hs if not meets([key(s[1], s[0]), key(s[2], s[0])], ends | v_ends)]
        V += [tuple(s) for s in vs if not meets([key(s[0], s[1]), key(s[0], s[2])], ends | h_ends)]
    return H, V


def _own_marks(labels, marks, along):
    """For each of one axis's tick labels [(value, word box)], the position along the axis of its own mark, or None.
    A label's candidate marks are the strokes of axis_marks perpendicular to the axis, within MARK_WINDOW_PT of its
    centre along the axis and starting within MARK_BAND_PT of its edge across it, or inside its box by at most
    MARK_INTO_LABEL of the box's extent across the axis. Each label votes once, with its
    nearest candidate, for that mark's offset from the label's centre and for where the mark ends (either end: ticks
    drawn outward share the end at the spine, ticks drawn inward and grid lines the end nearest the labels). A vote's
    support is the labels with a candidate on the same side at that offset and that end, each to within SNAP_AGREE_PT.
    The best-supported vote wins if at least two labels and more than half the axis's labels support it, and if no
    other vote with as much support places some label elsewhere (a tie snaps none). Each supporting label snaps to its
    candidate there, which need not be its nearest: on a log axis a minor tick can be nearer a label than its own.
    A label with no candidate there keeps its centre."""
    segs = marks[0] if along == "y" else marks[1]
    cands = []
    for _, w in labels:
        c = (w[1] + w[3]) / 2 if along == "y" else (w[0] + w[2]) / 2
        a0, a1 = (w[0], w[2]) if along == "y" else (w[1], w[3])
        into = MARK_INTO_LABEL * (a1 - a0)
        cs = []
        for pos, lo, hi in segs:
            if abs(pos - c) >= MARK_WINDOW_PT:
                continue
            if a1 - into <= lo <= a1 + MARK_BAND_PT:       # (side, offset, near end, far end, position, gap)
                cs.append((1, pos - c, lo, hi, pos, lo - a1))
            elif a0 - MARK_BAND_PT <= hi <= a0 + into:
                cs.append((-1, pos - c, hi, lo, pos, a0 - hi))
        cands.append(cs)
    votes = set()
    for cs in cands:
        if cs:
            side, off, near, far, _, _ = min(cs, key=lambda m: (abs(m[1]), m[5]))
            votes |= {(side, off, 2, near), (side, off, 3, far)}
    tally = []
    for side, off, e, end in votes:
        got = {}
        for i, cs in enumerate(cands):
            ok = [m for m in cs if m[0] == side and abs(m[1] - off) <= SNAP_AGREE_PT and abs(m[e] - end) <= SNAP_AGREE_PT]
            if ok:
                got[i] = min(ok, key=lambda m: abs(m[1] - off) + abs(m[e] - end))[4]
        tally.append(got)
    top = max((len(g) for g in tally), default=0)
    placed = {tuple(sorted((i, round(p, 2)) for i, p in g.items())) for g in tally if len(g) == top}
    if top < 2 or 2 * top <= len(labels) or len(placed) > 1:
        return [None] * len(labels)
    win = next(g for g in tally if len(g) == top)
    return [win.get(i) for i in range(len(labels))]


def _line(xs, ys):
    """ys = m * xs + c by least squares, and the farthest point from the line, in pt along the axis."""
    m, c = np.polyfit(xs, ys, 1)
    return float(m), float(c), float(np.abs(m * xs + c - ys).max() / abs(m)) if m else float("inf")


def fit_axis(labels, marks, along):
    """labels: [(value, word box)] of one axis; marks: axis_marks(page). Each label snaps to its own drawn mark
    (_own_marks); one without stays at its box's centre.

    With two or more labels snapped, the line goes through the snapped ticks alone: a drawn tick mark or grid line is
    where its value is, while a label's centre is only near it, by an amount that depends on the font and on how glyph
    boxes are measured. With three or more, the scale is read from them too: linear or log10, whichever line they lie
    on, within SNAP_AGREE_PT; a log axis spanning less than a decade is found this way. If they lie on neither, or two
    snap to one place, the axis is fitted through every label as with fewer than two snapped, and says so in
    "snapped_disagree_pt" (None for two on one place) for the run log. Otherwise the scale is log10 when the labels
    span a decade or more and lie on a log line and not on a straight one."""
    pts = []
    if len(labels) < 2 or len({v for v, _ in labels}) < 2:   # equal "ticks" are subscripts in a diagram, not an axis
        return None
    centre = (lambda w: (w[1] + w[3]) / 2) if along == "y" else (lambda w: (w[0] + w[2]) / 2)
    for (v, w), p in zip(labels, _own_marks(labels, marks, along)):
        pts.append((v, centre(w) if p is None else p, p is not None))
    x = np.array([p[1] for p in pts]); v = np.array([p[0] for p in pts])
    snapped = [k for k, p in enumerate(pts) if p[2]]
    sx, sv = x[snapped], v[snapped]
    out, scale, m = {}, None, None
    if len(snapped) >= 2:
        if np.ptp(sx) < 1 or len(set(sv)) < len(sv):
            out["snapped_disagree_pt"] = None
        elif len(snapped) >= 3:
            fits = {"linear": _line(sx, sv)}
            if np.all(sv > 0):
                fits["log10"] = _line(sx, np.log10(sv))
            good = {k: f for k, f in fits.items() if f[2] <= SNAP_AGREE_PT}
            if good:
                scale = min(good, key=lambda k: (good[k][2], k != "linear"))
                m, c = good[scale][:2]
            else:
                out["snapped_disagree_pt"] = round(min(f[2] for f in fits.values()), 2)
    if scale is None:            # the scale from every label, as before
        mm, cc = np.polyfit(x, v, 1)
        resid = float(np.abs(mm * x + cc - v).max())
        span = float(v.max() - v.min())
        scale = "linear"
        if len(pts) >= 3 and np.all(v > 0) and float(v.max() / v.min()) >= 10.0 and span > 0 and resid > 0.02 * span:
            lv = np.log10(v)
            lm, lc = np.polyfit(x, lv, 1)
            lspan = float(lv.max() - lv.min())
            if lspan > 0 and float(np.abs(lm * x + lc - lv).max()) <= 0.02 * lspan:
                scale = "log10"
        if len(snapped) >= 2 and "snapped_disagree_pt" not in out:
            m, c = np.polyfit(sx, np.log10(sv) if scale == "log10" else sv, 1)
    y = np.log10(v) if scale == "log10" else v
    if m is None:
        m, c = np.polyfit(x, y, 1)
    return {"axis": along, **({"scale": "log10"} if scale == "log10" else {}), "slope": float(m), "intercept": float(c),
            "max_residual": float(np.abs(m * x + c - y).max()), "snapped_to_lines": len(snapped), "n_ticks": len(pts),
            **out, "ticks": [{"value": p[0], "pos": round(p[1], 2)} for p in pts]}


def _clusters(items, key, tol):
    """Groups of items whose key values lie within tol of a neighbour."""
    out = []
    for it in sorted(items, key=key):
        if out and key(it) - key(out[-1][-1]) <= tol:
            out[-1].append(it)
        else:
            out.append([it])
    return out


def tick_runs(nums, axis, H, V):
    """Runs of numeric tick labels: one column (shared right edge, values falling down the page) for a y axis, one
    row (shared baseline, values rising to the right) for an x axis. A column or row is split where the values turn
    back (the next panel starts), and a run whose labels are not evenly spaced for their values is split at its
    widest gap until each part is (a linear axis; 0, 5, 10, 20 with 20 twice as far is one run). A run must be
    drawn as an axis: a spine along it, or tick marks lined up with at least two of its labels (labels of different
    panels can share an edge or a baseline by chance)."""
    if axis == "y":
        groups, pos = _clusters(nums, lambda n: n[1][2], 2.5), lambda n: (n[1][1] + n[1][3]) / 2
    else:
        groups, pos = _clusters(nums, lambda n: n[1][3], 2.0), lambda n: (n[1][0] + n[1][2]) / 2
    sign = -1 if axis == "y" else 1
    runs = []
    for g in groups:
        g = sorted(g, key=pos)
        cur = g[:1]
        for a, b in zip(g, g[1:]):
            if sign * (b[0] - a[0]) <= 0 or pos(b) - pos(a) < 1:
                runs.append(cur)
                cur = []
            cur.append(b)
        runs.append(cur)

    def linear(r):
        if len(r) < 3:
            return True
        p = np.array([pos(n) for n in r]); v = np.array([n[0] for n in r])
        m, c = np.polyfit(p, v, 1)
        if np.abs(m * p + c - v).max() <= 0.02 * (v.max() - v.min()):
            return True
        if np.all(v > 0) and float(v.max() / v.min()) >= 10.0:
            lv = np.log10(v)
            lm, lc = np.polyfit(p, lv, 1)
            return np.abs(lm * p + lc - lv).max() <= 0.02 * (lv.max() - lv.min())
        return False

    def drawn(r):
        ws = [w for _, w in r]
        if axis == "y":
            x1, lo, hi = max(w[2] for w in ws), min(pos(n) for n in r), max(pos(n) for n in r)
            if any(x1 - 1 <= l[0] <= x1 + 15 and l[1] <= lo + 2 and l[2] >= hi - 2 for l in V):
                return True
            return sum(any(abs(l[0] - pos(n)) < 2.5 and x1 - 1 <= l[1] <= x1 + 15 for l in H) for n in r) >= 2
        y0, lo, hi = min(w[1] for w in ws), min(pos(n) for n in r), max(pos(n) for n in r)
        if any(y0 - 15 <= l[0] <= y0 + 1 and l[1] <= lo + 2 and l[2] >= hi - 2 for l in H):
            return True
        return sum(any(abs(l[0] - pos(n)) < 2.5 and y0 - 15 <= l[2] <= y0 + 1 for l in V) for n in r) >= 2

    keep = []
    while runs:
        r = runs.pop()
        if len(r) < 2:
            continue
        if linear(r):
            if drawn(r):
                keep.append(r)
            continue
        k = max(range(1, len(r)), key=lambda i: pos(r[i]) - pos(r[i - 1]))
        runs += [r[:k], r[k:]]
    return sorted(keep, key=lambda r: (pos(r[0]), r[0][1][0]))


def _subpaths(items):
    """The points of each connected run of line items (a path can hold several pieces, e.g. all grid lines)."""
    out = []
    for it in items:
        a, b = it[1], it[2]
        if out and abs(out[-1][-1].x - a.x) < 0.01 and abs(out[-1][-1].y - a.y) < 0.01:
            out[-1].append(b)
        else:
            out.append([a, b])
    return out


def _words_in(words, x0, y0, x1, y1):
    return [w for w in words if x0 <= (w[0] + w[2]) / 2 <= x1 and y0 <= (w[1] + w[3]) / 2 <= y1]


VERTICAL = []     # (bbox, direction) of the text lines of the page being analysed that are not set left to right


def _vertical(page):
    VERTICAL.clear()
    for b in page.get_text("dict")["blocks"]:
        for l in b.get("lines", []):
            if abs(l["dir"][0]) < 0.5:
                VERTICAL.append((pymupdf.Rect(l["bbox"]), l["dir"]))


def _dir(w):
    c = pymupdf.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2)
    return next((d for r, d in VERTICAL if r.contains(c)), None)


def _line_text(ws):
    dirs = [_dir(w) for w in ws]
    if ws and dirs and all(dirs):                       # a label set vertically: read along its direction
        up = dirs[0][1] < 0
        return " ".join(w[4] for w in sorted(ws, key=lambda w: (round(w[0]), -w[3] if up else w[1])))
    return " ".join(w[4] for w in sorted(ws, key=lambda w: (round(w[3]), w[0]))) or None


def _text_blocks(page):
    """Text blocks with the words of each horizontal line in left-to-right order (a text layer can store them out of
    order, e.g. token rows in a diagram); vertical lines keep their stored order. "text" is the text layer as stored
    (10^8 reads "108"); where scripts occur, "text_marked" has them marked (10^{8}, 10^{−8} with a drawn minus)."""
    def rows_of(words):
        lines_ = {}
        for w in words:
            lines_.setdefault((w[5], w[6]), []).append(w)
        rows = {}
        for (bn, ln), ws in sorted(lines_.items()):
            flat = max(w[3] for w in ws) - min(w[1] for w in ws) < 2 * max(w[3] - w[1] for w in ws) and all(_upright(w) for w in ws)
            rows.setdefault(bn, []).append(" ".join(w[4] for w in (sorted(ws, key=lambda w: w[0]) if flat else ws)))
        return rows
    words = page.get_text("words", sort=False)
    plain = rows_of(words)
    # script_words reads rawdict, whose image blocks split the text blocks differently: each marked word takes the
    # block and line of the stored word it overlaps most
    def home(m):
        r = pymupdf.Rect(m[:4])
        best = max(words, key=lambda w: (r & pymupdf.Rect(w[:4])).get_area(), default=None)
        return (best[5], best[6]) if best and (r & pymupdf.Rect(best[:4])).get_area() > 0 else (-1, 0)
    marked = rows_of([(*m[:5], *home(m), m[7]) for m in script_words(page)])
    out = []
    for b in page.get_text("blocks"):
        if b[6] != 0:
            continue
        text = "\n".join(plain[b[5]]) if b[5] in plain else b[4].strip()
        blk = {"bbox": [round(b[0]), round(b[1]), round(b[2]), round(b[3])], "text": text.strip()}
        m = "\n".join(marked.get(b[5], [])).strip()
        if m and m != blk["text"] and re.search(r"[_^]\{", m):
            blk["text_marked"] = m
        out.append(blk)
    return out


def _upright(w):
    """Rotated words (category labels set vertically) are taller than wide, or sit on a line with a vertical direction."""
    if _dir(w):
        return False
    return (w[3] - w[1]) <= 1.5 * (w[2] - w[0]) or len(w[4]) < 3


def _parse_pow10(s):
    """Parse '0' or '[+-]?10^{exp}' from script_words; returns ('zero', 0) or ('pow10', sign, exp) or None."""
    t = s.replace("−", "-").replace("–", "-").strip()
    if t in ("0", "0.0"):
        return ("zero", 0)
    m = re.fullmatch(r"([+-])?10\^\{([+-]?\d+)\}", t)
    if m:
        return ("pow10", -1 if m.group(1) == "-" else 1, int(m.group(2)))
    return None


def _fit_script_log_x(swords, region, marks):
    """Fit a log10 or symmetric-log (symlog) x-axis from script_words below region when linear tick_runs found none."""
    xl, right, bot = region.x0, region.x1 - 2, region.y1 - 2
    cand = [w for w in swords if bot - 6 <= w[1] <= bot + 25 and xl - 20 <= (w[0] + w[2]) / 2 <= right + 20
            and _parse_pow10(w[4]) is not None]
    if len(cand) < 3:
        return None
    rows = _clusters(cand, lambda w: w[3], 3.0)
    row = max(rows, key=len)
    row = sorted(row, key=lambda w: (w[0] + w[2]) / 2)
    own = _own_marks([(None, w) for w in row], marks, "x")      # each label at its own mark, as in fit_axis
    parsed = [(_parse_pow10(w[4]), (w[0] + w[2]) / 2 if p is None else p, p is not None) for w, p in zip(row, own)]
    zeros = [i for i, (p, _, _) in enumerate(parsed) if p[0] == "zero"]
    # Case 1: symlog — a single 0 flanked by decreasing powers of 10 on the left and increasing powers on the right
    if len(zeros) == 1:
        zi = zeros[0]
        left = [(p[2], pos, sn) for p, pos, sn in parsed[:zi] if p[0] == "pow10"]
        right_ = [(p[2], pos, sn) for p, pos, sn in parsed[zi + 1:] if p[0] == "pow10"]
        zpos, zsn = parsed[zi][1], parsed[zi][2]
        if len(left) >= 2 and len(right_) >= 2 \
                and all(a[0] > b[0] for a, b in zip(left, left[1:])) \
                and all(a[0] < b[0] for a, b in zip(right_, right_[1:])):
            e_lin = min(left[-1][0], right_[0][0])
            # Fit log10(|v|) = m * pos + c on strictly logarithmic outer ticks (>= e_lin + 1 if available, else all)
            l_outer = [t for t in left if t[0] > e_lin] if sum(t[0] > e_lin for t in left) >= 2 else left
            r_outer = [t for t in right_ if t[0] > e_lin] if sum(t[0] > e_lin for t in right_) >= 2 else right_
            ml, cl = np.polyfit([t[1] for t in l_outer], [t[0] for t in l_outer], 1)
            mr, cr = np.polyfit([t[1] for t in r_outer], [t[0] for t in r_outer], 1)
            res_l = float(max(abs(ml * t[1] + cl - t[0]) for t in l_outer))
            res_r = float(max(abs(mr * t[1] + cr - t[0]) for t in r_outer))
            if max(res_l, res_r) <= 0.05 and ml < 0 and mr > 0:
                linthresh = 10.0 ** e_lin
                neg_thresh = 10.0 ** left[-1][0]
                pos_thresh = 10.0 ** right_[0][0]
                pos_neg = left[-1][1]
                pos_pos = right_[0][1]
                ticks = ([{"value": -(10.0 ** e), "pos": round(p, 2)} for e, p, _ in left]
                         + [{"value": 0.0, "pos": round(zpos, 2)}]
                         + [{"value": 10.0 ** e, "pos": round(p, 2)} for e, p, _ in right_])
                return {
                    "axis": "x", "scale": "symlog", "linthresh": linthresh,
                    "neg_thresh": neg_thresh, "pos_thresh": pos_thresh,
                    "zero_pos": round(zpos, 2), "neg_thresh_pos": round(pos_neg, 2), "pos_thresh_pos": round(pos_pos, 2),
                    "neg_slope": float(ml), "neg_intercept": float(cl),
                    "pos_slope": float(mr), "pos_intercept": float(cr),
                    "max_residual": max(res_l, res_r),
                    "snapped_to_lines": sum(t[2] for t in left) + int(zsn) + sum(t[2] for t in right_),
                    "n_ticks": len(ticks), "ticks": ticks,
                }
    # Case 2: pure log10 — 3+ monotonic powers of 10 with no zero
    if not zeros and all(p[0] == "pow10" and p[1] == 1 for p, _, _ in parsed):
        exps = [p[2] for p, _, _ in parsed]
        poss = [pos for _, pos, _ in parsed]
        if len(exps) >= 3 and (all(a < b for a, b in zip(exps, exps[1:])) or all(a > b for a, b in zip(exps, exps[1:]))):
            m, c = np.polyfit(poss, exps, 1)
            resid = float(max(abs(m * p + c - e) for p, e in zip(poss, exps)))
            if resid <= 0.05:
                return {
                    "axis": "x", "scale": "log10", "slope": float(m), "intercept": float(c),
                    "max_residual": resid, "snapped_to_lines": sum(sn for _, _, sn in parsed),
                    "n_ticks": len(exps),
                    "ticks": [{"value": 10.0 ** e, "pos": round(p, 2)} for e, p in zip(exps, poss)],
                }
    return None


def _map_x(fit, px):
    if fit is None:
        return None
    sc = fit.get("scale", "linear")
    if sc == "symlog":
        lt = fit["linthresh"]
        nt = fit.get("neg_thresh", lt)
        pt = fit.get("pos_thresh", lt)
        zp, pn, pp = fit["zero_pos"], fit["neg_thresh_pos"], fit["pos_thresh_pos"]
        if px >= pp:
            val = 10.0 ** (fit["pos_slope"] * px + fit["pos_intercept"])
        elif px <= pn:
            val = -(10.0 ** (fit["neg_slope"] * px + fit["neg_intercept"]))
        elif px >= zp:
            val = pt * (px - zp) / max(pp - zp, 1e-9)
        else:
            val = -nt * (zp - px) / max(zp - pn, 1e-9)
        return float(f"{val:.6g}") if abs(val) >= 1e5 or (0 < abs(val) < 1e-3) else round(val, 6)
    if sc == "log10":
        val = 10.0 ** (fit["slope"] * px + fit["intercept"])
        return float(f"{val:.6g}")
    return round(fit["slope"] * px + fit["intercept"], 6)

def _axes(page, ycols, xrows, H, V):
    """The plot area of each y-axis tick column, with the x-axis tick row printed just below it if there is one."""
    found = []
    for yc in ycols:
        yx0, yx1 = min(w[0] for _, w in yc), max(w[2] for _, w in yc)
        ys = [(w[1] + w[3]) / 2 for _, w in yc]
        top, bot = min(ys), max(ys)
        spine = [l for l in V if yx1 - 1 <= l[0] <= yx1 + 15 and l[1] <= top + 2 and l[2] >= bot - 2]
        left = min(spine, key=lambda l: l[0]) if spine else None
        if left:
            top, bot = min(top, left[1]), max(bot, left[2])
        xl = left[0] if left else yx1 + 2
        cand = [r for r in xrows if bot - 6 <= min(w[1] for _, w in r) <= bot + 25
                and xl - 15 <= (r[0][1][0] + r[0][1][2]) / 2 <= xl + 0.6 * page.rect.width]
        xr = min(cand, key=lambda r: (min(w[1] for _, w in r) - bot, (r[0][1][0] + r[0][1][2]) / 2 - xl), default=None)
        base = [l for l in H if abs(l[0] - bot) < 3 and l[1] <= xl + 3 and l[2] > xl + 10]
        if base:
            right = max(l[2] for l in base)
        elif xr:
            cs = [(w[0] + w[2]) / 2 for _, w in xr]
            right = cs[-1] + 0.5 * (cs[-1] - cs[0]) / max(len(cs) - 1, 1)
        else:
            nxt = [min(w[0] for _, w in c) for c in ycols if c is not yc and min(w[0] for _, w in c) > yx1 + 10
                   and min((w[1] + w[3]) / 2 for _, w in c) < bot and max((w[1] + w[3]) / 2 for _, w in c) > top]
            right = min(nxt) - 5 if nxt else page.rect.width
        found.append((yc, xr, yx0, pymupdf.Rect(xl, top - 2, right + 2, bot + 2)))
    return found


def _line_swatches(drawings, words):
    """Legend line samples and vertical strokes. Returns (swatches, vbars, legend_words): swatches (x, y, colour, dashes,
    label) are short horizontal strokes with words starting just right of them, at the stroke's middle; vbars
    (x, y_top, y_bottom, colour) are vertical strokes (error bars); legend_words the ids of the swatches' label words."""
    swatches, vbars = [], []
    legend_words = set()
    for d in drawings:
        if d["type"] != "s" or {it[0] for it in d["items"]} != {"l"}:
            continue
        col = tuple(round(v, 3) for v in d.get("color") or [])
        for it in d["items"]:
            a, b = it[1], it[2]
            if abs(a.x - b.x) < 0.05 and abs(a.y - b.y) > 0.5:
                vbars.append(((a.x + b.x) / 2, min(a.y, b.y), max(a.y, b.y), col))
        subs = _subpaths(d["items"])
        if len(subs) == 1 and all(abs(p.y - subs[0][0].y) < 0.05 for p in subs[0]):
            a, b = min(subs[0], key=lambda p: p.x), max(subs[0], key=lambda p: p.x)
            if 5 <= abs(a.x - b.x) <= 40:
                x1 = max(a.x, b.x)
                row = sorted((w for w in words if abs((w[1] + w[3]) / 2 - a.y) < 4 and 0 <= w[0] - x1 < 12), key=lambda w: w[0])
                if row:
                    lab, last = [], row[0][0]
                    for w in sorted((w for w in words if abs((w[1] + w[3]) / 2 - a.y) < 4 and w[0] >= x1), key=lambda w: w[0]):
                        if w[0] - last > 8:
                            break
                        lab.append(w)
                        last = w[2]
                    legend_words |= {id(w) for w in lab}
                    swatches.append(((a.x + b.x) / 2, a.y, col, d.get("dashes"), " ".join(w[4] for w in lab) or None))
    return swatches, vbars, legend_words


def panels(page, words, H, V, owners=None):
    """Every axis pair in the figure, found from its tick labels: a y-axis tick column, with the x-axis tick row
    printed just below it (or no x row: a categorical axis, as in bar charts). Each panel gets its own linear fits
    and the marks inside its plot area in data units: markers (2-15 pt), bars (filled rectangles standing on a
    common baseline, with the category word printed under them and the legend entry of their colour), lines
    (stroked polylines) and, for marks under 2 pt (scatter clouds), only their count and range. A panel with both
    axes but no vector marks is kept (its data is an embedded image: measure it with the fits). owners, if given,
    gets each tick label's panel: {id(word): index in the list returned}."""
    nums = [(v, w) for w in words if (v := parse_num(w[4])) is not None]
    # an x-axis "0" printed under the y-axis "0" can join that column: words of x rows of 3+ labels are not y ticks;
    # two y labels of side-by-side panels can sit on one baseline: an x row using a y column's words is dropped
    xrows = tick_runs(nums, "x", H, V)
    on_x = {id(w) for r in xrows if len(r) >= 3 for _, w in r}
    ycols = tick_runs([n for n in nums if id(n[1]) not in on_x], "y", H, V)
    on_y = {id(w) for c in ycols for _, w in c}
    xrows = [r for r in xrows if not any(id(w) in on_y for _, w in r)]
    plain = [w for w in words if parse_num(w[4]) is None]
    drawings = page.get_drawings()
    images = [pymupdf.Rect(i["bbox"]) for i in page.get_image_info()]
    page_area = page.rect.get_area()
    clips = [pymupdf.Rect(d["scissor"]) for d in page.get_drawings(extended=True)
             if d["type"] == "clip" and d.get("scissor") and pymupdf.Rect(d["scissor"]).get_area() < 0.9 * page_area]

    def plot_box(r):
        """The plot area a line is clipped to: the largest clip rectangle holding the line (matplotlib, MATLAB and
        pgfplots clip curves to the axes box; MATLAB adds a clip per line inside it)."""
        hold = [c for c in clips if c.x0 - 0.5 <= r.x0 and c.y0 - 0.5 <= r.y0 and r.x1 <= c.x1 + 0.5 and r.y1 <= c.y1 + 0.5
                and min(abs(c.x0 - r.x0), abs(c.y0 - r.y0), abs(c.x1 - r.x1), abs(c.y1 - r.y1)) < 0.3]
        return max(hold, key=lambda c: c.get_area()) if hold else None
    swords = script_words(page)
    marks = axis_marks(page)
    found = _axes(page, ycols, xrows, H, V)
    regions = [f[3] for f in found]
    swatches, vbars, legend_words = _line_swatches(drawings, words)
    # a line of words between two panels is the x-axis label of the panel above (measured from its tick labels) or
    # the title of the panel below, whichever it is closer to
    role = {}
    cat_rows = set()                     # the category labels under a bar chart are neither a title nor a label
    for yc, xr, _, r in found:
        if xr is None:
            below = [w for w in plain if r.x0 <= (w[0] + w[2]) / 2 <= r.x1 and r.y1 - 2 <= w[1] <= r.y1 + 20]
            top_line = min((w[1] for w in below), default=0)
            cat_rows |= {id(w) for w in below if w[1] <= top_line + 8}
    for w in plain:
        if not _upright(w) or id(w) in cat_rows or id(w) in legend_words \
                or any(r.contains(pymupdf.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2)) for r in regions):
            continue
        cx, cy, opts = (w[0] + w[2]) / 2, (w[1] + w[3]) / 2, []
        for yc, xr, _, r in found:
            if r.x0 <= cx <= r.x1:
                if 0 <= r.y0 - cy <= 25:
                    opts.append((r.y0 - cy, "title", id(r)))
                if xr and 0 <= cy - max(v[3] for _, v in xr) <= 25:
                    opts.append((cy - max(v[3] for _, v in xr), "x_label", id(r)))
        if opts:
            # a tie (one frame found twice: 2611.33402v1 Figures 1 and 3) gives the word to every tied panel; picking
            # one by id() made the owner depend on memory addresses from run to run
            d, kind = min(o[:2] for o in opts)
            role[id(w)] = (kind, {o[2] for o in opts if o[:2] == (d, kind)})
    out = []
    for yc, xr, yx0, region in found:
        others = [r for r in regions if r is not region]
        inside_other = lambda w: any(r.contains(pymupdf.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2)) for r in others)
        mine = lambda kind: [w for w in plain if (rl := role.get(id(w))) and rl[0] == kind and id(region) in rl[1]]
        xl, top, right, bot = region.x0, region.y0 + 2, region.x1 - 2, region.y1 - 2
        yfit = fit_axis(yc, marks, "y")              # each tick label snaps to its own mark: see fit_axis
        xfit = fit_axis(xr, marks, "x") if xr else _fit_script_log_x(swords, region, marks)
        tx = (lambda px: _map_x(xfit, px)) if xfit else (lambda px: None)
        ty = (lambda py: _map_x(yfit, py)) if yfit else (lambda py: None)
        markers, boxes, lines_, cloud, bands = [], [], [], [], []
        for d in drawings:
            r = d["rect"]
            cx, cy = (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2
            if not region.contains(pymupdf.Point(cx, cy)):
                continue
            kinds = "".join(it[0] for it in d["items"])
            if r.width < 2 and r.height < 2 and d["type"] in ("f", "fs"):
                if max(r.width, r.height) >= 0.3:      # smaller fills are drawing dust, not data
                    cloud.append((cx, cy))
            elif d["type"] in ("f", "fs") and kinds == "re" and r.width >= 0.8 and r.width < 0.8 * region.width \
                    and r.height < 0.98 * region.height:
                boxes.append(d)                  # a bar, a legend swatch or a square marker: decided below
            elif 2 <= r.width < 15 and 2 <= r.height < 15 and d["type"] in ("f", "fs") \
                    and kinds != "re" and (mk := _marker(d)):
                shape, (cx, cy) = mk             # the anchor: see marker_shapes
                markers.append({"shape": shape, "size_pt": round(r.width, 2), "x": tx(cx), "y": ty(cy),
                                "center_pt": [round(cx, 1), round(cy, 1)], "fill": d.get("fill")})
            elif d["type"] in ("f", "fs") and d.get("fill") is not None and r.width >= 15 and len(d["items"]) >= 5 \
                    and set(kinds) <= {"l", "c"} and not all(c > 0.95 for c in d["fill"]):
                # Shaded uncertainty band / CI ribbon (e.g. fill_between): collect vertices and pair upper/lower y at each x
                vpts = []
                for it in d["items"]:
                    if it[0] == "l":
                        vpts.extend([it[1], it[2]])
                    elif it[0] == "c":
                        vpts.extend([it[1], it[4]])
                # Cluster vertices by x within 0.5 pt
                vpts.sort(key=lambda p: p.x)
                cols = []
                for p in vpts:
                    if cols and abs(p.x - cols[-1][0]) <= 0.5:
                        cols[-1][1].append(p.y)
                    else:
                        cols.append([p.x, [p.y]])
                env = []
                for px, pys in cols:
                    if len(pys) >= 2 and (max(pys) - min(pys)) >= 0.3:
                        env.append({"x": tx(px), "lo": ty(max(pys)), "hi": ty(min(pys))})
                if len(env) >= 3:
                    bands.append({
                        "fill": [round(c, 3) for c in d["fill"]],
                        "fill_opacity": round(d.get("fill_opacity") if d.get("fill_opacity") is not None else 1.0, 3),
                        "points": env,
                    })
            elif 2 <= r.width < 15 and abs(r.width - r.height) < 1.5 and d["type"] == "s" and set(kinds) == {"c"}:
                markers.append({"shape": "open_circle", "size_pt": round(r.width, 2), "x": tx(cx), "y": ty(cy),
                                "center_pt": [round(cx, 1), round(cy, 1)], "stroke": d.get("color")})
            elif d["type"] == "s" and set(kinds) == {"l"}:
                subs = _subpaths(d["items"])
                small = 2 <= r.width < 15 and 2 <= r.height < 15 and abs(r.width - r.height) < 1.5
                if small and len(subs) == 2 and all(len(s) == 2 for s in subs):
                    markers.append({"shape": "cross", "size_pt": round(r.width, 2), "x": tx(cx), "y": ty(cy),
                                    "center_pt": [round(cx, 1), round(cy, 1)], "stroke": d.get("color")})
                    continue
                if small and len(subs) == 1 and len(subs[0]) in (4, 5) and subs[0][0] == subs[0][-1]:
                    vx = subs[0][:-1]          # a closed outline: its anchor follows the filled shape's (marker_shapes)
                    mk = marker_shapes.classify("l" * len(vx), [(p.x, p.y) for p in vx], (r.x0, r.y0, r.x1, r.y1))
                    gx, gy = mk[1] if mk else ((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2)
                    markers.append({"shape": "open_triangle" if len(vx) == 3 else "open_square_or_diamond",
                                    "size_pt": round(r.width, 2), "x": tx(gx), "y": ty(gy),
                                    "center_pt": [round(gx, 1), round(gy, 1)], "stroke": d.get("color")})
                    continue
                for pts in subs:
                    if all(abs(p.x - pts[0].x) < 0.5 for p in pts) or all(abs(p.y - pts[0].y) < 0.5 for p in pts):
                        continue                 # grid, tick and axis lines
                    ln = {"stroke": d.get("color"), "width": round(d.get("width") or 0, 2),
                          "dashes": d.get("dashes"), "points": [[tx(p.x), ty(p.y)] for p in pts], "_pts": pts}
                    box = plot_box(r)
                    edge = [k for k, p in enumerate(pts) if box is not None and (
                        min(abs(p.x - box.x0), abs(p.x - box.x1)) < 0.3 or min(abs(p.y - box.y0), abs(p.y - box.y1)) < 0.3)]
                    if edge:
                        # the curve leaves the plot area here and is cut at its edge: these vertices are the axis
                        # limit, not data values
                        ln["clipped_vertices"] = edge
                    lines_.append(ln)
        # a small square box centred on a vertex of a drawn line is that line's marker, not a bar: square markers
        # placed at one height share their top and bottom edges, which the baseline test below would read as bars
        # standing on a common baseline (2611.33791v1 Figure 14b: 16 squares of the Mean Value F1 line)
        vertices = [(p.x, p.y) for l in lines_ for p in l["_pts"]]
        def on_vertex(b):
            r = b["rect"]
            cx, cy = (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2
            return 2 <= r.width < 15 and abs(r.width - r.height) < 1.5 and \
                any(abs(x - cx) <= 1.0 and abs(y - cy) <= 1.0 for x, y in vertices)
        for b in [b for b in boxes if on_vertex(b)]:
            r = b["rect"]
            markers.append({"shape": "square", "size_pt": round(r.width, 2), "x": tx((r.x0 + r.x1) / 2),
                            "y": ty((r.y0 + r.y1) / 2), "center_pt": [round((r.x0 + r.x1) / 2, 1),
                            round((r.y0 + r.y1) / 2, 1)], "fill": b.get("fill")})
        boxes = [b for b in boxes if not on_vertex(b)]
        for l in lines_:                         # a vertex under a data marker is a plotted value, not a cut
            if l.get("clipped_vertices"):
                keep = [k for k in l["clipped_vertices"] if not any(
                    abs(m["center_pt"][0] - l["_pts"][k].x) <= 1.5 and abs(m["center_pt"][1] - l["_pts"][k].y) <= 1.5
                    for m in markers)]
                if keep:
                    l["clipped_vertices"] = keep
                else:
                    del l["clipped_vertices"]
        # the outline of a filled marker, drawn as its own path: same centre and same size. A smaller ring on a filled
        # marker is another series' point (2611.33402v1 Figure 2: an Oracle router point on the MiniMax M3 square)
        filled = {(*m["center_pt"], m["size_pt"]) for m in markers if m["shape"] != "open_circle"}
        markers = [m for m in markers if m["shape"] != "open_circle" or not any(
            abs(m["center_pt"][0] - a) <= 0.3 and abs(m["center_pt"][1] - b) <= 0.3 and abs(m["size_pt"] - s) <= 0.5
            for a, b, s in filled)]
        # a line's series: the legend swatch of its colour (a short horizontal stroke with words to its right), preferring
        # one inside this panel; an error bar: a vertical stroke of the line's colour through a vertex
        key = lambda c: tuple(round(v, 3) for v in c or [])
        for l in lines_:
            sw = [s for s in swatches if s[2] == key(l["stroke"]) and s[3] == l["dashes"]] or \
                 [s for s in swatches if s[2] == key(l["stroke"])]
            sw.sort(key=lambda s: not region.contains(pymupdf.Point(s[0], s[1])))
            l["series"] = sw[0][4] if sw else None
            bars_ = [v for v in vbars if v[3] == key(l["stroke"]) and region.contains(pymupdf.Point(v[0], (v[1] + v[2]) / 2))
                     and v[2] - v[1] < 0.9 * region.height]
            eb = []
            for p in l.pop("_pts"):
                hit = [v for v in bars_ if abs(v[0] - p.x) < 0.6 and v[1] - 0.5 <= p.y <= v[2] + 0.5]
                if hit:
                    v = min(hit, key=lambda v: abs((v[1] + v[2]) / 2 - p.y))
                    eb.append({"x": tx(p.x), "y": ty(p.y), "lo": ty(v[2]), "hi": ty(v[1])})
            if eb:
                l["error_bars"] = eb
        bars, legend, swatch_boxes = [], {}, []
        def label_row(r):
            return sorted((w for w in plain if abs((w[1] + w[3]) / 2 - (r.y0 + r.y1) / 2) < 4 and w[0] >= r.x1),
                          key=lambda w: w[0])
        # a small square with a label starting just right of it is a legend swatch, even where the swatches of one
        # legend row share their edges and would make a baseline (2611.33402v1 Figure 3)
        sw_sq = {id(b) for b in boxes if 2 <= b["rect"].width < 15 and abs(b["rect"].width - b["rect"].height) < 1.5
                 and (row := label_row(b["rect"])) and row[0][0] - b["rect"].x1 < 12}
        edges = Counter(round(b["rect"].y1 * 2) / 2 for b in boxes if id(b) not in sw_sq) + \
            Counter(round(b["rect"].y0 * 2) / 2 for b in boxes if id(b) not in sw_sq)
        baseline = edges.most_common(1)[0][0] if edges and edges.most_common(1)[0][1] >= 2 else None
        if baseline is not None:
            baseline = float(np.median([e for b in boxes if id(b) not in sw_sq for e in (b["rect"].y0, b["rect"].y1)
                                        if abs(e - baseline) < 0.6]))
        swatch_x = [b["rect"].x0 for b in boxes]
        below = [w for w in plain if region.y1 - 2 <= w[1] <= region.y1 + 20]
        band = [w for w in below if w[1] <= min((v[1] for v in below), default=0) + 8]
        for b in boxes:
            r = b["rect"]
            on = id(b) not in sw_sq and baseline is not None and (abs(r.y1 - baseline) < 0.6 or abs(r.y0 - baseline) < 0.6)
            if not on:
                row = label_row(r)
                if row and row[0][0] - r.x1 < 12 and r.width <= 25 and r.height <= 12:   # a legend swatch
                    stop = min((x for x in swatch_x if x > r.x1), default=1e9)
                    lab, last = [], row[0][0]
                    for w in row:
                        if w[0] >= stop or w[0] - last > 8:
                            break
                        lab.append(w)
                        last = w[2]
                    legend[tuple(round(c, 3) for c in b.get("fill") or [])] = " ".join(w[4] for w in lab) or None
                    if 2 <= r.width < 15 and abs(r.width - r.height) < 1.5:
                        swatch_boxes.append({"shape": "square", "size_pt": round(r.width, 2), "fill": b.get("fill"),
                                             "center_pt": [round((r.x0 + r.x1) / 2, 1), round((r.y0 + r.y1) / 2, 1)]})
                elif 2 <= r.width < 15 and abs(r.width - r.height) < 1.5:
                    markers.append({"shape": "square", "size_pt": round(r.width, 2), "x": tx((r.x0 + r.x1) / 2),
                                    "y": ty((r.y0 + r.y1) / 2), "center_pt": [round((r.x0 + r.x1) / 2, 1),
                                    round((r.y0 + r.y1) / 2, 1)], "fill": b.get("fill")})
                continue
            bars.append({"x_center_pt": round((r.x0 + r.x1) / 2, 1), "width_pt": round(r.width, 2), "_x": (r.x0, r.x1),
                         "value": ty(r.y0 if abs(r.y1 - baseline) < 0.6 else r.y1), "baseline_value": ty(baseline),
                         "fill": [round(c, 3) for c in b.get("fill") or []]})
        # bars side by side (touching) form one category; category words are matched to the groups left to right
        # when their counts agree (rotated labels are anchored off-centre), else by nearest centre
        bars.sort(key=lambda b: b["_x"][0])
        groups = []
        for b in bars:
            if groups and b["_x"][0] - groups[-1][-1]["_x"][1] < max(0.3, 0.05 * (b["_x"][1] - b["_x"][0])):
                groups[-1].append(b)
            else:
                groups.append([b])
        cats = sorted(band, key=lambda w: (w[0] + w[2]) / 2)
        for i, g in enumerate(groups):
            gx = (g[0]["_x"][0] + g[-1]["_x"][1]) / 2
            cat = cats[i] if len(cats) == len(groups) else min(cats, key=lambda w: abs((w[0] + w[2]) / 2 - gx), default=None)
            for b in g:
                b["category_word"] = cat[4] if cat else None
                b["series"] = legend.get(tuple(b["fill"]))
                del b["_x"]
        under = [i for i in images if (i & region).get_area() > 0.25 * region.get_area()]
        for bd in bands:
            sw = [s for s in swatches if s[2] == tuple(bd["fill"])]
            sw.sort(key=lambda s: not region.contains(pymupdf.Point(s[0], s[1])))
            bd["series"] = sw[0][4] if sw else legend.get(tuple(bd["fill"]))
        markers, marker_legend = marker_shapes.split_legend(markers, plain, swatch_boxes, [(s[0], s[1], s[4]) for s in swatches],
                                                            [w for w in words if parse_num(w[4]) is not None],
                                                            [bd["fill"] for bd in bands] + [b["fill"] for b in bars])
        # a labelled square that split_legend leaves is never put back as a data point: a band's swatch, a legend for
        # bars in another panel, or one with wrapped labels would get an invented value. A named lone square point is
        # lost instead (no witness rather than a false one)
        if not (markers or bars or lines_ or cloud or bands or (xfit and under)):
            continue                                  # a colour bar or a tick column with nothing to its right
        p = {"bbox_pt": [round(v, 1) for v in region], "x_axis": xfit, "y_axis": yfit, "x_categorical": xfit is None,
             "title": _line_text(mine("title")), "x_label": _line_text(mine("x_label")),
             "y_label": _line_text(_words_in([w for w in plain if not inside_other(w)], yx0 - 30, region.y0, yx0 - 1,
                                             region.y1)),
             "markers": markers, "bars": bars, "lines": lines_}
        if marker_legend:
            p["marker_legend"] = marker_legend
        if bands:
            p["bands"] = bands
        if cloud:
            xs, ys2 = [c[0] for c in cloud], [c[1] for c in cloud]
            g5 = lambda v: float(f"{v:.5g}") if v is not None else None
            p["point_cloud"] = {"n": len(cloud), "x_range": [tx(min(xs)), tx(max(xs))] if xfit else None,
                                "y_range": [ty(max(ys2)), ty(min(ys2))],
                                "points": [[g5(tx(cx)), g5(ty(cy))] for cx, cy in cloud]}
        if under and not (markers or bars or lines_ or cloud):
            p["image_only"] = "the data is an embedded image; measure positions in figure points and convert with the fits"
        if owners is not None:
            for _, w in list(yc) + list(xr or []):
                owners[id(w)] = len(out)
        out.append(p)
    return out



def _tesseract():
    exe = safe_exec.which("tesseract") or "tesseract"
    return exe if os.path.exists(exe) else None


def _dark(c):
    return c is not None and max(c) < 0.55


def _dark_hv(page):
    """Dark horizontal and vertical segments from both stroked paths and thin filled rectangles (outlined strokes)."""
    H, V = [], []
    W, Hh = page.rect.width, page.rect.height
    for d in page.get_drawings():
        r = d["rect"]
        if r.x1 < -2 or r.x0 > W + 2 or r.y1 < -2 or r.y0 > Hh + 2:
            continue
        t = d["type"]
        if t in ("f", "fs") and _dark(d.get("fill")):
            if r.height <= 2.0 and r.width > 0.8:
                H.append(((r.y0 + r.y1) / 2, max(0.0, r.x0), min(W, r.x1)))
            elif r.width <= 2.0 and r.height > 0.8:
                V.append(((r.x0 + r.x1) / 2, max(0.0, r.y0), min(Hh, r.y1)))
        if t in ("s", "fs") and _dark(d.get("color")):
            for it in d["items"]:
                if it[0] in ("re", "qu"):
                    rr = it[1].rect if it[0] == "qu" else it[1]
                    if rr.width > 10 and rr.height > 10:
                        H += [(rr.y0, rr.x0, rr.x1), (rr.y1, rr.x0, rr.x1)]
                        V += [(rr.x0, rr.y0, rr.y1), (rr.x1, rr.y0, rr.y1)]
                elif it[0] == "l":
                    a, b = it[1], it[2]
                    if abs(a.y - b.y) < 0.1 and abs(a.x - b.x) > 0.8:
                        H.append((a.y, min(a.x, b.x), max(a.x, b.x)))
                    elif abs(a.x - b.x) < 0.1 and abs(a.y - b.y) > 0.8:
                        V.append((a.x, min(a.y, b.y), max(a.y, b.y)))
    return H, V


def _merge_1d(segs, tol_pos=0.8, tol_gap=1.5):
    if not segs:
        return []
    groups = []
    for p, a, b in sorted(segs):
        if groups and abs(p - groups[-1][0]) <= tol_pos:
            groups[-1][1].append((a, b))
        else:
            groups.append([p, [(a, b)]])
    out = []
    for p, spans in groups:
        spans.sort()
        ca, cb = spans[0]
        for a, b in spans[1:]:
            if a <= cb + tol_gap:
                cb = max(cb, b)
            else:
                out.append((p, ca, cb))
                ca, cb = a, b
        out.append((p, ca, cb))
    return out


def _span_coverage(segs, pos, a, b, tol=1.5):
    iv = sorted((max(a, s[1]), min(b, s[2])) for s in segs if abs(s[0] - pos) <= tol and s[2] > a and s[1] < b)
    if not iv:
        return 0.0
    tot, ca, cb = 0.0, iv[0][0], iv[0][1]
    for x0, x1 in iv[1:]:
        if x0 <= cb:
            cb = max(cb, x1)
        else:
            tot += cb - ca
            ca, cb = x0, x1
    tot += cb - ca
    return tot / max(1e-6, b - a)


def _major_ticks(tks, tol=1.0):
    """Deduplicate ticks and keep major ticks (longest tick length appearing >= 3 times when > 12 ticks)."""
    out = []
    for p, ln in sorted(tks):
        if not out or p - out[-1][0] > tol:
            out.append([p, ln])
        else:
            out[-1] = [(out[-1][0] + p) / 2, max(out[-1][1], ln)]
    if len(out) > 12:
        counts = collections.Counter(round(ln, 1) for _, ln in out)
        cand = [l for l, c in counts.items() if c >= 3]
        if cand:
            maj_len = max(cand)
            maj = [t for t in out if abs(t[1] - maj_len) <= 0.35]
            if len(maj) >= 3:
                out = maj
    return [round(p, 2) for p, _ in out]


def _find_plot_frames(page):
    """Dark rectangular plot frames with tick marks, handling both stroked frames and outlined-stroke fills."""
    H, V = _dark_hv(page)
    W, Hh = page.rect.width, page.rect.height
    longH = [s for s in _merge_1d([s for s in H if s[2] - s[1] > 10]) if s[2] - s[1] >= 40]
    longV = [s for s in _merge_1d([s for s in V if s[2] - s[1] > 10]) if s[2] - s[1] >= 25]
    boxes = []
    for x0, vy0, vy1 in longV:
        hs = sorted({round(y, 2) for y, hx0, hx1 in longH
                     if hx0 <= x0 + 2.0 and hx1 >= x0 + 40 and vy0 - 2.0 <= y <= vy1 + 2.0})
        uhs = []
        for v in hs:
            if not uhs or v - uhs[-1] > 1.5:
                uhs.append(v)
        for i, y0 in enumerate(uhs):
            for y1 in uhs[i + 1:]:
                if y1 - y0 < 25:
                    continue
                cand_x1 = [hx1 for y, hx0, hx1 in longH
                           if (abs(y - y0) <= 1.5 or abs(y - y1) <= 1.5) and abs(hx0 - x0) <= 2.5 and hx1 - x0 >= 40]
                if not cand_x1:
                    continue
                x1 = max(cand_x1)
                cov_l = _span_coverage(V, x0, y0, y1)
                cov_r = 1.0 if W - x1 <= 2.0 else _span_coverage(V, x1, y0, y1)
                cov_t = _span_coverage(H, y0, x0, x1)
                cov_b = _span_coverage(H, y1, x0, x1)
                if cov_l < 0.85 or cov_r < 0.85 or cov_t < 0.80 or cov_b < 0.70:
                    continue
                if any(y0 + 4 < y < y1 - 4 and _span_coverage(H, y, x0, x1) > 0.85 for y in uhs):
                    continue
                xt = _major_ticks([(x, ty1 - ty0) for x, ty0, ty1 in V if 0.8 <= ty1 - ty0 <= 8.5
                                   and x0 - 1 <= x <= x1 + 1 and (abs(ty0 - y1) <= 2.0 or abs(ty1 - y1) <= 2.0)])
                yt = _major_ticks([(y, tx1 - tx0) for y, tx0, tx1 in H if 0.8 <= tx1 - tx0 <= 8.5
                                   and y0 - 1 <= y <= y1 + 1 and (abs(tx0 - x0) <= 2.0 or abs(tx1 - x0) <= 2.0)])
                y2t = _major_ticks([(y, tx1 - tx0) for y, tx0, tx1 in H if 0.8 <= tx1 - tx0 <= 8.5
                                    and y0 - 1 <= y <= y1 + 1 and (abs(tx0 - x1) <= 2.0 or abs(tx1 - x1) <= 2.0)])
                if len(xt) >= 2 or len(yt) >= 2:
                    boxes.append({"rect": (round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)),
                                  "xt": xt, "yt": yt, "y2t": y2t})
    uniq = []
    for b in boxes:
        r = pymupdf.Rect(b["rect"])
        if any(abs(r.x0 - o["rect"][0]) < 2 and abs(r.y0 - o["rect"][1]) < 2
               and abs(r.x1 - o["rect"][2]) < 2 and abs(r.y1 - o["rect"][3]) < 2 for o in uniq):
            continue
        uniq.append(b)
    keep = []
    for b in uniq:
        r = pymupdf.Rect(b["rect"])
        if not any(o is not b and (r & pymupdf.Rect(o["rect"])).get_area() > 0.9 * r.get_area()
                   and pymupdf.Rect(o["rect"]).get_area() > 1.2 * r.get_area() for o in uniq):
            keep.append(b)
    keep.sort(key=lambda b: (round(b["rect"][1] / 20), b["rect"][0]))
    return keep


def _tess_line(exe, crop, wl="0123456789.-+"):
    h, w = crop.shape[:2]
    if h < 4 or w < 4:
        return ""
    pad = 16
    img = np.full((h + 2 * pad, w + 2 * pad, 3), 255, np.uint8)
    img[pad:-pad, pad:-pad] = crop
    pix = pymupdf.Pixmap(pymupdf.csRGB, img.shape[1], img.shape[0], np.ascontiguousarray(img).tobytes(), 0)
    with tempfile.TemporaryDirectory() as d:
        f = os.path.realpath(f"{d}/c.png")
        pix.save(f)
        args = [exe, f, "stdout", "--psm", "7"]
        if wl:
            args += ["-c", f"tessedit_char_whitelist={wl}"]
        return safe_exec.run(args, capture_output=True, text=True, stdin=safe_exec.DEVNULL).stdout.strip()


def _read_tick_crop(exe, arr, scale, x0, y0, x1, y1, side="left"):
    """Read one tick label next to a spine via Tesseract; splits raised 10^{exp} superscripts."""
    H, W = arr.shape[:2]
    ix0, iy0 = max(0, int(round(x0 * scale))), max(0, int(round(y0 * scale)))
    ix1, iy1 = min(W, int(round(x1 * scale))), min(H, int(round(y1 * scale)))
    if ix1 - ix0 < 4 or iy1 - iy0 < 4:
        return None
    sub = arr[iy0:iy1, ix0:ix1]
    ink = sub.min(2) < 180
    if ink.sum() < 8:
        return None
    cols = np.nonzero(ink.any(0))[0]
    if not len(cols):
        return None
    gap_px = max(8, int(round(3.8 * scale)))
    groups = np.split(cols, np.where(np.diff(cols) > gap_px)[0] + 1)
    sh = sub.shape[0]
    valid = []
    for g in groups:
        sub_g = ink[:, g[0]:g[-1] + 1]
        rs = np.nonzero(sub_g.any(1))[0]
        if rs[0] == 0 and rs[-1] == sh - 1:
            continue
        if side in ("left", "right") and (rs[0] == 0 or rs[-1] == sh - 1) and (rs[-1] - rs[0] + 1) > 0.78 * sh:
            continue
        valid.append((g, rs[0], rs[-1] + 1))
    if not valid:
        return None
    if side == "left":
        valid.sort(key=lambda t: t[0][-1], reverse=True)
    elif side == "right":
        valid.sort(key=lambda t: t[0][0])
    else:
        mid = sub.shape[1] / 2
        valid.sort(key=lambda t: abs((t[0][0] + t[0][-1]) / 2 - mid))
    g0, ry0, ry1 = valid[0]
    if side == "left" and (sub.shape[1] - g0[-1]) > 10 * scale:
        return None
    if side == "right" and g0[0] > 10 * scale:
        return None
    crop = sub[ry0:ry1, g0[0]:g0[-1] + 1]
    ink_c = crop.min(2) < 180
    ch, cw = crop.shape[:2]
    col_bot = np.array([np.nonzero(ink_c[:, c])[0][-1] if ink_c[:, c].any() else -1 for c in range(cw)])
    base_bot = np.percentile(col_bot[col_bot >= 0], 90)
    base_cols = np.nonzero(col_bot >= base_bot - 0.22 * ch)[0]
    if len(base_cols):
        last_base = base_cols[-1]
        if last_base < cw - max(4, int(0.16 * cw)):
            rb = col_bot[last_base + 1:]
            rb = rb[rb >= 0]
            if len(rb) >= 3 and np.max(rb) < base_bot - 0.22 * ch:
                base_txt = _tess_line(exe, crop[:, :last_base + 1], "0123456789.-")
                sup_txt = _tess_line(exe, crop[:, last_base + 1:], "0123456789-+")
                if base_txt == "10" and re.fullmatch(r"[-+]?\d{1,2}", sup_txt):
                    return 10.0 ** int(sup_txt)
    txt = _tess_line(exe, crop, "0123456789.-+")
    if re.fullmatch(r"[-+]?\d+(?:\.\d+)?", txt):
        return float(txt)
    return None


def _fit_lin_or_log(pairs, along):
    """Best consistent linear or log10 axis fit from [(value, pos), ...], dropping OCR outliers or axis-break ticks."""
    if len(pairs) < 3:
        return None
    want_sign = -1 if along == "y" else 1

    def try_fit(pts, log=False):
        xs = np.array([p[1] for p in pts], float)
        vs = np.array([p[0] for p in pts], float)
        if np.ptp(xs) < 1 or np.ptp(vs) == 0:
            return None
        if log:
            if not np.all(vs > 0):
                return None
            ys = np.log10(vs)
        else:
            ys = vs
        a, b = np.polyfit(xs, ys, 1)
        if want_sign * a <= 0:
            return None
        span = float(np.ptp(ys))
        res = float(np.max(np.abs(a * xs + b - ys)))
        if span > 0 and res <= 0.015 * span:
            return {"axis": along, "scale": "log10" if log else "linear", "slope": float(a), "intercept": float(b),
                    "max_residual": round(res, 6), "snapped_to_lines": len(pts), "n_ticks": len(pts),
                    "ticks": [{"value": v, "pos": round(p, 2)} for v, p in pts]}
        return None

    for log in (False, True):
        f = try_fit(pairs, log)
        if f:
            return f
    best = None
    for log in (False, True):
        valid = [p for p in pairs if not log or p[0] > 0]
        if len(valid) < 3:
            continue
        ys_all = [math.log10(v) if log else v for v, _ in valid]
        span = max(ys_all) - min(ys_all)
        if span == 0:
            continue
        for p1, p2 in itertools.combinations(valid, 2):
            if abs(p2[1] - p1[1]) < 1 or p1[0] == p2[0]:
                continue
            y1, y2 = (math.log10(p1[0]), math.log10(p2[0])) if log else (p1[0], p2[0])
            a = (y2 - y1) / (p2[1] - p1[1])
            if want_sign * a <= 0:
                continue
            b = y1 - a * p1[1]
            inl = [q for q in valid if abs(a * q[1] + b - (math.log10(q[0]) if log else q[0])) <= 0.015 * span]
            if len(inl) >= 3 and (best is None or len(inl) > len(best["ticks"])):
                f = try_fit(inl, log)
                if f:
                    best = f
    return best


def _axis_val(pos, ax):
    if ax is None:
        return None
    y = ax["slope"] * pos + ax["intercept"]
    v = 10.0 ** y if ax.get("scale") == "log10" else y
    if ax.get("scale") == "log10" or (v != 0 and abs(v) < 1e-3):
        return float(f"{v:.6g}")
    return round(v, 6)


def _sample_bezier(p0, p1, p2, p3, n=4):
    pts = []
    for i in range(n + 1):
        t = i / n
        u = 1.0 - t
        x = u**3 * p0.x + 3 * u**2 * t * p1.x + 3 * u * t**2 * p2.x + t**3 * p3.x
        y = u**3 * p0.y + 3 * u**2 * t * p1.y + 3 * u * t**2 * p2.y + t**3 * p3.y
        pts.append(pymupdf.Point(x, y))
    return pts


def _outlined_curve_pts(items, region):
    """Extract midline samples and exact top/bottom extrema from an Illustrator-outlined stroke fill."""
    pts = []
    for it in items:
        if it[0] == "l":
            pts += [it[1], it[2]]
        elif it[0] == "c":
            pts += [it[1], it[4]]
    inside = [(p.x, p.y) for p in pts if region.x0 - 1 <= p.x <= region.x1 + 1 and region.y0 - 1 <= p.y <= region.y1 + 1]
    if len(inside) < 6:
        return [], None, None
    xs = np.array([p[0] for p in inside])
    ys = np.array([p[1] for p in inside])
    x0, x1 = float(xs.min()), float(xs.max())
    if x1 - x0 < 5:
        return [], None, None
    # Exact peak (min PDF y) and trough (max PDF y): average only apex vertices (within 0.25 pt x and 2.5 pt y)
    # so stroke half-width cancels without pulling in steep flanks of a sharp spike
    i_top = int(np.argmin(ys))
    near_top = ys[(np.abs(xs - xs[i_top]) <= 0.25) & (ys - ys[i_top] <= 2.5)]
    peak_top = (float(xs[i_top]), float(0.5 * (near_top.min() + near_top.max()))) if len(near_top) else (float(xs[i_top]), float(ys[i_top]))
    i_bot = int(np.argmax(ys))
    near_bot = ys[(np.abs(xs - xs[i_bot]) <= 0.25) & (ys[i_bot] - ys <= 2.5)]
    peak_bot = (float(xs[i_bot]), float(0.5 * (near_bot.min() + near_bot.max()))) if len(near_bot) else (float(xs[i_bot]), float(ys[i_bot]))
    nbins = min(160, max(40, int(round(x1 - x0))))
    edges = np.linspace(x0, x1, nbins + 1)
    mid = []
    for k in range(nbins):
        m = (xs >= edges[k]) & (xs <= edges[k + 1])
        if m.any():
            mid.append((float(0.5 * (edges[k] + edges[k + 1])), float(0.5 * (ys[m].min() + ys[m].max()))))
    return mid, peak_top, peak_bot


def _header_strip_ocr(exe, arr, scale, x0, y0, x1, y1, xfit):
    """OCR labels in a header strip (e.g. significance scale bars) with their x positions in data units."""
    H, W = arr.shape[:2]
    ix0, iy0 = max(0, int(round(x0 * scale))), max(0, int(round(y0 * scale)))
    ix1, iy1 = min(W, int(round(x1 * scale))), min(H, int(round(y1 * scale)))
    if ix1 - ix0 < 10 or iy1 - iy0 < 6:
        return []
    sub = arr[iy0:iy1, ix0:ix1]
    pad = 12
    img = np.full((sub.shape[0] + 2 * pad, sub.shape[1] + 2 * pad, 3), 255, np.uint8)
    img[pad:-pad, pad:-pad] = sub
    pix = pymupdf.Pixmap(pymupdf.csRGB, img.shape[1], img.shape[0], np.ascontiguousarray(img).tobytes(), 0)
    with tempfile.TemporaryDirectory() as d:
        f = os.path.realpath(f"{d}/strip.png")
        pix.save(f)
        r = safe_exec.run([exe, f, "stdout", "--psm", "6", "tsv"], capture_output=True, text=True, stdin=safe_exec.DEVNULL)
    labels = []
    for line in r.stdout.splitlines()[1:]:
        c = line.split("\t")
        if len(c) < 12 or not c[11].strip():
            continue
        cx = (int(c[6]) + int(c[8]) / 2 - pad) / scale + x0
        labels.append({"text": c[11].strip(), "x": _axis_val(cx, xfit), "x_pt": round(cx, 1)})
    return labels


def _outlined_panels(page):
    """Fallback panel/data recovery for vector figures whose text is drawn as outlines (no PDF text layer):
    detects dark vector plot frames and tick marks, reads tick labels via Tesseract on cropped renders, fits linear
    or log10 axes (including shared grid axes and secondary right y2 axes), and calibrates vector polylines, Bezier
    curves, outlined-stroke waveforms, markers and aligned header strips."""
    exe = _tesseract()
    if not exe:
        return []
    frames = _find_plot_frames(page)
    if not frames:
        return []
    dpi = min(400, int(4500 * 72 / max(page.rect.width, page.rect.height, 1)))
    dpi = max(200, dpi)
    pix = page.get_pixmap(dpi=dpi)
    sc = dpi / 72.0
    arr = np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width, pix.n)[:, :, :3].copy()
    raw_fits = []
    for fr in frames:
        x0, y0, x1, y1 = fr["rect"]
        has_below = any(o is not fr and o["rect"][0] < x1 and o["rect"][2] > x0 and 0 <= o["rect"][1] - y1 < 15 for o in frames)
        has_left = any(o is not fr and o["rect"][1] < y1 and o["rect"][3] > y0 and 0 <= x0 - o["rect"][2] < 15 for o in frames)
        has_right = any(o is not fr and o["rect"][1] < y1 and o["rect"][3] > y0 and 0 <= o["rect"][0] - x1 < 15 for o in frames)
        y_cand = sorted(set(fr["yt"])) if not has_left else []
        y2_cand = sorted(set(fr["y2t"] + [y1])) if not has_right else []
        x_cand = sorted(set(fr["xt"])) if not has_below else []
        y_pairs = [(v, ty) for ty in y_cand if (v := _read_tick_crop(exe, arr, sc, max(0, x0 - 38), ty - 6, x0 - 1.5, ty + 6, "left")) is not None]
        y2_pairs = [(v, ty) for ty in y2_cand if (v := _read_tick_crop(exe, arr, sc, x1 + 1.5, ty - 6, min(page.rect.width, x1 + 24), ty + 6, "right")) is not None]
        x_pairs = [(v, tx) for tx in x_cand if (v := _read_tick_crop(exe, arr, sc, tx - 14, y1 + 1.5, tx + 14, min(page.rect.height, y1 + 13), "bottom")) is not None]
        raw_fits.append([fr, _fit_lin_or_log(x_pairs, "x"), _fit_lin_or_log(y_pairs, "y"), _fit_lin_or_log(y2_pairs, "y")])
    # Propagate shared x-axes down/up a column and shared y-axes across a row
    for entry in raw_fits:
        x0, y0, x1, y1 = entry[0]["rect"]
        if entry[1] is None:
            cands = [o[1] for o in raw_fits if o[1] and abs(o[0]["rect"][0] - x0) < 2 and abs(o[0]["rect"][2] - x1) < 2]
            if cands:
                entry[1] = dict(max(cands, key=lambda c: len(c["ticks"])), shared=True)
        if entry[2] is None:
            cands = [o[2] for o in raw_fits if o[2] and abs(o[0]["rect"][1] - y0) < 2 and abs(o[0]["rect"][3] - y1) < 2]
            if cands:
                entry[2] = dict(max(cands, key=lambda c: len(c["ticks"])), shared=True)
    if not any(e[1] or e[2] for e in raw_fits):
        return []
    drawings = page.get_drawings()
    images = [pymupdf.Rect(i["bbox"]) for i in page.get_image_info()]
    rnd = lambda c: [round(v, 3) for v in c] if c else None
    out = []
    for fr, xfit, yfit, y2fit in raw_fits:
        if not (xfit or yfit):
            continue
        region = pymupdf.Rect(fr["rect"])
        inner = region + (1.0, 1.0, -1.0, -1.0)
        tx = lambda px, xf=xfit: _axis_val(px, xf)
        ty = lambda py, yf=yfit: _axis_val(py, yf)
        ty2 = lambda py, yf=y2fit: _axis_val(py, yf)
        # Interior framed legend boxes (white fill inside plot area, smaller than plot)
        leg_boxes = []
        for d in drawings:
            r = d["rect"]
            if d["type"] in ("f", "fs") and d.get("fill") and min(d["fill"]) > 0.96 \
                    and region.contains(r) and 15 <= r.width < 0.75 * region.width and 10 <= r.height < 0.65 * region.height:
                leg_boxes.append(r)
        in_leg = lambda cx, cy: any(lb.contains(pymupdf.Point(cx, cy)) for lb in leg_boxes)
        markers, lines_ = [], []
        for d in drawings:
            r = d["rect"]
            if (r & region).get_area() <= 0:
                continue
            cx, cy = (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2
            kinds = "".join(it[0] for it in d["items"])
            # Markers (excluding legend swatches inside interior legend boxes)
            if 2 <= r.width < 15 and 2 <= r.height < 15 and not in_leg(cx, cy):
                if d["type"] in ("f", "fs") and (mk := _marker(d, tol=2.0)):
                    shape, (cx, cy) = mk         # the anchor: see marker_shapes
                    if region.contains(pymupdf.Point(cx, cy)):
                        markers.append({"shape": shape, "size_pt": round(max(r.width, r.height), 2),
                                        "x": tx(cx), "y": ty(cy), "center_pt": [round(cx, 1), round(cy, 1)],
                                        "fill": rnd(d.get("fill"))})
                    continue
                if d["type"] == "s" and set(kinds) == {"c"} and abs(r.width - r.height) < 2.0 \
                        and region.contains(pymupdf.Point(cx, cy)):
                    markers.append({"shape": "open_circle", "size_pt": round(r.width, 2), "x": tx(cx), "y": ty(cy),
                                    "center_pt": [round(cx, 1), round(cy, 1)], "stroke": rnd(d.get("color"))})
                    continue
            # Stroked polylines and Bezier curves
            if d["type"] == "s" and kinds and set(kinds) <= {"l", "c"}:
                if set(kinds) == {"l"}:
                    subs = _subpaths(d["items"])
                else:
                    pts = []
                    for it in d["items"]:
                        if it[0] == "l":
                            pts += [it[1], it[2]]
                        elif it[0] == "c":
                            pts += _sample_bezier(it[1], it[2], it[3], it[4], 4)
                    subs = [pts] if pts else []
                for pts in subs:
                    in_pts = [p for p in pts if region.x0 - 1 <= p.x <= region.x1 + 1 and region.y0 - 1 <= p.y <= region.y1 + 1]
                    if len(in_pts) < 2:
                        continue
                    if all(abs(p.x - in_pts[0].x) < 0.5 for p in in_pts) or all(abs(p.y - in_pts[0].y) < 0.5 for p in in_pts):
                        continue
                    if max(p.x for p in in_pts) - min(p.x for p in in_pts) < 3 and max(p.y for p in in_pts) - min(p.y for p in in_pts) < 3:
                        continue
                    if all(in_leg(p.x, p.y) for p in in_pts):
                        continue
                    data_pts = [[tx(p.x), ty(p.y)] for p in in_pts]
                    p_top = min(in_pts, key=lambda p: p.y)
                    p_bot = max(in_pts, key=lambda p: p.y)
                    ln = {"stroke": rnd(d.get("color")), "width": round(d.get("width") or 0, 2),
                          "dashes": d.get("dashes"), "kind": "bezier" if "c" in kinds else "polyline",
                          "start": data_pts[0], "end": data_pts[-1],
                          "y_max": [tx(p_top.x), ty(p_top.y)], "y_min": [tx(p_bot.x), ty(p_bot.y)],
                          "points": data_pts}
                    if y2fit:
                        data_y2 = [[tx(p.x), ty2(p.y)] for p in in_pts]
                        ln["start_y2"], ln["end_y2"] = data_y2[0], data_y2[-1]
                        ln["y2_max"] = [tx(p_top.x), ty2(p_top.y)]
                        ln["y2_min"] = [tx(p_bot.x), ty2(p_bot.y)]
                        ln["points_y2"] = data_y2
                    lines_.append(ln)
                continue
            # Outlined-stroke curves (Illustrator "Outline Stroke": filled ribbons spanning >= 12% of panel width)
            if d["type"] == "f" and d.get("fill") and len(d["items"]) >= 20 \
                    and r.width >= 0.12 * region.width and r.height >= 2.0 and not in_leg(cx, cy):
                fill = d["fill"]
                sat = max(fill) - min(fill)
                if min(fill) >= 0.85 or (sat < 0.12 and min(fill) > 0.30):
                    continue   # skip white backgrounds, light grey gridlines and light/medium grey shaded bands
                if sat < 0.12 and (r.height < 8.0 or r.width < 0.30 * region.width):
                    continue   # skip dark outlined text annotations (e.g. "GW150914")
                mid, p_top, p_bot = _outlined_curve_pts(d["items"], region)
                if len(mid) >= 5:
                    data_pts = [[tx(x), ty(y)] for x, y in mid]
                    ln = {"fill": rnd(fill), "kind": "outlined_stroke",
                          "start": data_pts[0], "end": data_pts[-1],
                          "y_max": [tx(p_top[0]), ty(p_top[1])], "y_min": [tx(p_bot[0]), ty(p_bot[1])],
                          "points": data_pts}
                    if y2fit:
                        data_y2 = [[tx(x), ty2(y)] for x, y in mid]
                        ln["start_y2"], ln["end_y2"] = data_y2[0], data_y2[-1]
                        ln["y2_max"] = [tx(p_top[0]), ty2(p_top[1])]
                        ln["y2_min"] = [tx(p_bot[0]), ty2(p_bot[1])]
                        ln["points_y2"] = data_y2
                    lines_.append(ln)
        # Aligned header strips directly above the panel (e.g. significance scale bars), outside any other panel
        header_bars = []
        if xfit:
            other_rects = [pymupdf.Rect(o[0]["rect"]) for o in raw_fits if o[0] is not fr]
            in_other = lambda r: any((r & o).get_area() > 0.1 * r.get_area() for o in other_rects)
            strip_rects = [d for d in drawings if d["type"] in ("f", "fs") and d.get("fill") and min(d["fill"]) < 0.97
                           and 4.0 <= d["rect"].height <= 20.0 and d["rect"].width >= 1.5
                           and d["rect"].x0 >= region.x0 - 1.5 and d["rect"].x1 <= region.x1 + 1.5
                           and max(0.0, region.y0 - 30.0) <= d["rect"].y0 and d["rect"].y1 <= region.y0 + 1.5
                           and max(d["fill"]) > 0.30 and not in_other(d["rect"])]
            rows = {}
            for d in strip_rects:
                r = d["rect"]
                key = (round(r.y0, 1), round(r.y1, 1))
                rows.setdefault(key, []).append(d)
            for (sy0, sy1), ds in sorted(rows.items()):
                ds.sort(key=lambda d: d["rect"].x0)
                segs = [{"x0": tx(d["rect"].x0), "x1": tx(d["rect"].x1), "fill": rnd(d["fill"])} for d in ds]
                labs = _header_strip_ocr(exe, arr, sc, region.x0, sy0, region.x1, sy1, xfit)
                header_bars.append({"y_pt": [sy0, sy1], "segments": segs, "labels": labs})
        under = [i for i in images if (i & region).get_area() > 0.25 * region.get_area()]
        p = {"bbox_pt": [round(v, 1) for v in region], "x_axis": xfit, "y_axis": yfit,
             "x_categorical": xfit is None, "title": None, "x_label": None, "y_label": None,
             "markers": markers, "bars": [], "lines": lines_}
        if y2fit:
            p["y2_axis"] = y2fit
        if header_bars:
            p["header_bars"] = header_bars
        if under and not (markers or lines_):
            p["image_only"] = "the data is an embedded image; measure positions in figure points and convert with the fits"
        out.append(p)
    return out

def _baseline_rows(page, nums):
    """Numeric words [(value, word)] in rows by the baseline the PDF prints them on: the origin of the horizontal span
    holding the word's centre (its box's bottom if none does). A row's baselines lie within 0.2 of the words' median
    height of the next; glyph boxes differ by font and by glyph (5% and 25% printed on one line can have bottoms 0.03
    pt apart on either side of a rounding step)."""
    spans = [s for b in page.get_text("dict")["blocks"] for l in b.get("lines", []) if abs(l["dir"][1]) < 1e-3
             for s in l["spans"]]
    def base(w):
        cx, cy = (w[0] + w[2]) / 2, (w[1] + w[3]) / 2
        s = next((s for s in spans if s["bbox"][0] <= cx <= s["bbox"][2] and s["bbox"][1] <= cy <= s["bbox"][3]), None)
        return s["origin"][1] if s else w[3]
    if not nums:
        return []
    tol = 0.2 * float(np.median([w[3] - w[1] for _, w in nums]))
    rows = []
    for b, v, w in sorted(((base(w), v, w) for v, w in nums), key=lambda q: q[0]):
        if rows and b - rows[-1][0] <= tol:
            rows[-1][0] = b
            rows[-1][1].append((v, w))
        else:
            rows.append([b, [(v, w)]])
    return [sorted(r, key=lambda q: q[1][0]) for _, r in rows]


def analyse(path):
    page = pymupdf.open(path)[0]
    _vertical(page)
    words = page.get_text("words")
    W, Hh = page.rect.width, page.rect.height
    nums = [(parse_num(w[4]), w) for w in words if parse_num(w[4]) is not None]
    # x tick labels: the longest row of numeric words on one baseline in the lower part
    xrow = max((r for r in _baseline_rows(page, nums) if r[0][1][3] > Hh * 0.6), key=len, default=[])
    cols = {}
    for v, w in nums:
        if (v, w) in xrow:
            continue
        cols.setdefault(round(w[2]), []).append((v, w))
    ycol = max((c for c in cols.values() if c[0][1][2] < W * 0.4), key=len, default=[])
    H, V = lines(page)
    marks = axis_marks(page)
    xfit = fit_axis(xrow, marks, "x")
    yfit = fit_axis(ycol, marks, "y")
    # a row or column whose tick labels belong to two or more panels is no axis of the figure: each panel has its own
    # (in "panels"), and one fit across them maps every point by the wrong scale somewhere
    owners = {}
    pans = panels(page, words, H, V, owners)
    split = lambda labels: len({owners[id(w)] for _, w in labels if id(w) in owners}) > 1
    if xfit and split(xrow):
        xfit = None
    if yfit and split(ycol):
        yfit = None
    tx = (lambda px: _map_x(xfit, px)) if xfit else (lambda px: None)    # log-aware, as in panels
    ty = (lambda py: _map_x(yfit, py)) if yfit else (lambda py: None)
    label_words = [w for w in words if parse_num(w[4]) is None]

    def nearest_text(cx, cy, k=2):
        ds = sorted(label_words, key=lambda w: (cx - (w[0] + w[2]) / 2) ** 2 + (cy - (w[1] + w[3]) / 2) ** 2)
        return [w[4] for w in ds[:k]]

    markers, paths = [], []
    for d in page.get_drawings():
        r = d["rect"]; kinds = "".join(it[0] for it in d["items"])
        small = 2 < r.width < 40 and 2 < r.height < 40
        square = small and abs(r.width - r.height) < 1.5
        if small and (kinds == "cccc" or set(kinds) != {"c"}) and (mk := _marker(d)):
            shape, (cx, cy) = mk                 # the anchor: see marker_shapes
            markers.append({"shape": shape, "size_pt": round(r.width, 2), "center_pt": [round(cx, 2), round(cy, 2)],
                            "x": tx(cx), "y": ty(cy), "fill": d.get("fill"), "stroke": d.get("color"),
                            "nearest_text": nearest_text(cx, cy)})
        elif d.get("type") == "s" and "c" in kinds and not square:
            pts = [p for it in d["items"] for p in (it[1], it[-1])]
            paths.append({"kind": "curve", "start_pt": [round(pts[0].x, 1), round(pts[0].y, 1)],
                          "end_pt": [round(pts[-1].x, 1), round(pts[-1].y, 1)], "stroke": d.get("color"),
                          "dashes": d.get("dashes")})
        elif d.get("type") == "s" and kinds.startswith("l") and d.get("dashes") not in (None, "[] 0"):
            pts = [p for it in d["items"] for p in (it[1], it[-1])]
            paths.append({"kind": "dashed_polyline", "points_data": [[tx(p.x), ty(p.y)] for p in pts[::2] + [pts[-1]]],
                          "stroke": d.get("color"), "dashes": d.get("dashes")})
    marker_like = lambda d: 2 < d["rect"].width < 40 and abs(d["rect"].width - d["rect"].height) < 1.5
    markers, marker_legend = marker_shapes.split_legend(markers, label_words, (),
                                             [(s[0], s[1], s[4]) for s in _line_swatches(page.get_drawings(), words)[0]],
                                             [w for w in words if parse_num(w[4]) is not None])
    axis_cal = None
    if not xfit and not yfit and not pans and len(nums) < 4:
        pans = _outlined_panels(page)
        if pans:
            axis_cal = "ocr_vector"
    segments, boxes = segments_and_boxes(page, words, marker_like, [pymupdf.Rect(p["bbox_pt"]) for p in pans])
    res = {"file": path, "page_size_pt": [W, Hh], "x_axis": xfit, "y_axis": yfit,
           "markers": markers, "paths": paths, "segments": segments, "filled_boxes": boxes,
           "panels": pans,
           "text_blocks": _text_blocks(page)}
    if marker_legend:
        res["marker_legend"] = marker_legend
    if axis_cal:
        res["axis_calibration"] = axis_cal
    return res


FLOAT_CAPTION = re.compile(r"(?:Figure|Fig\.|Table|Algorithm)\s+\d+[A-Za-z]?(?:\s*[:.|]|\s|$)")


def drawn_region(page, number):
    """The area of a figure drawn in LaTeX (TikZ, pgfplots), found from its caption: the drawings and figure-sized
    text lines above the "Figure N:" line, in the caption's column, up to the first line of body text, another
    float's caption or a gap.

    Another float's caption is a line that opens "Figure N", "Fig. N", "Table N" or "Algorithm N" at this caption's
    font size, with the lines after it in its text block. Captions are often set smaller than body text, so without
    this stop the crop of a figure drawn under another one climbs over the upper figure's caption."""
    blocks = [b for b in page.get_text("dict")["blocks"] if b["type"] == 0]
    lines_ = [(l, b) for b in blocks for l in b["lines"]]
    txt = lambda l: "".join(s["text"] for s in l["spans"]).strip()
    size = lambda l: max(s["size"] for s in l["spans"])
    hit = next(((l, b) for l, b in lines_ if re.match(rf"Figure\s+{re.escape(str(number))}\s*[:.|]", txt(l))), None)
    if hit is None:
        return None
    cap, block = pymupdf.Rect(hit[0]["bbox"]), pymupdf.Rect(hit[1]["bbox"])
    other_caption = set()                       # id() of each line of another float's caption, from its opening line on
    for b in blocks:
        opened = False
        for l in b["lines"]:
            opened = opened or (l is not hit[0] and FLOAT_CAPTION.match(txt(l)) is not None
                                and abs(size(l) - size(hit[0])) <= 0.5)
            if opened:
                other_caption.add(id(l))
    sizes = Counter()
    for l, _ in lines_:
        for s in l["spans"]:
            sizes[round(s["size"], 1)] += len(s["text"])
    body = sizes.most_common(1)[0][0]
    W = page.rect.width
    x0, x1 = (0, W) if block.width > 0.55 * W else (block.x0 - 15, block.x1 + 15)
    inside = lambda r: x0 <= (r.x0 + r.x1) / 2 <= x1 and r.y1 <= cap.y0 + 1
    items = [(d["rect"], False) for d in page.get_drawings() if inside(d["rect"]) and d["rect"].height < 0.8 * page.rect.height]
    for l, _ in lines_:
        r = pymupdf.Rect(l["bbox"])
        if inside(r) and r != cap:
            items.append((r, size(l) >= body - 0.3 and r.width > 0.5 * block.width or id(l) in other_caption))
    region, top = None, cap.y0
    for r, body_line in sorted(items, key=lambda it: -it[0].y1):
        if body_line or r.y1 < top - (14 if region is not None else 24):     # LaTeX's skip above a caption is wider
            break
        region = pymupdf.Rect(r) if region is None else region | r
        top = min(top, r.y0)
    return region


def crop_drawn(P, f, out_pdf):
    """Copy the printed area of a LaTeX-drawn figure out of raw/paper.pdf into its own one-page PDF (vector)."""
    src = pymupdf.open(P / "raw/paper.pdf")
    pg = int(f["page"]) if str(f.get("page") or "").isdigit() else 0
    order = ([pg - 1] if 1 <= pg <= len(src) else []) + list(range(len(src)))
    for pno in dict.fromkeys(order):
        reg = drawn_region(src[pno], f["number"])
        if reg is None or reg.is_empty:
            continue
        reg = (reg + (-4, -4, 4, 4)) & src[pno].rect
        doc = pymupdf.open()
        doc.new_page(width=reg.width, height=reg.height).show_pdf_page(pymupdf.Rect(0, 0, reg.width, reg.height), src, pno, clip=reg)
        out_pdf.parent.mkdir(parents=True, exist_ok=True)
        doc.save(out_pdf)
        return {"pdf": "raw/paper.pdf", "page": pno + 1, "bbox_pt": [round(v, 1) for v in reg]}
    return None


def _disagreeing_axes(res):
    """The axes of an analysis whose snapped ticks fit_axis did not trust, as (where, axis): see fit_axis."""
    out = []
    def walk(o, where):
        if isinstance(o, dict):
            if "snapped_disagree_pt" in o and "slope" in o:
                out.append((where, o))
            for k, v in o.items():
                walk(v, f"{where}.{k}" if where else k)
        elif isinstance(o, list):
            for i, v in enumerate(o):
                walk(v, f"{where}[{i}]")
    walk(res, "")
    return out


def _warn_disagreeing(name, res):
    for where, ax in _disagreeing_axes(res):
        d = ax["snapped_disagree_pt"]
        print(f"WARNING chart_points {name}: {where}: the ticks that snapped to their marks lie on no straight or log "
              f"line ({'two at one place' if d is None else f'{d} pt off the best'}); fitted through every tick label")


def paper_mode(paper):
    from pathlib import Path
    P = Path(paper)
    man = json.loads((P / "work/manifest.json").read_text())
    out_dir = P / "work/charts"
    out_dir.mkdir(parents=True, exist_ok=True)
    done = set()
    for f in man["figures"]:
        for s in f.get("sources") or []:
            if not s.lower().endswith(".pdf") or s in done:
                continue
            done.add(s)
            try:
                res = analyse(str(P / man.get("src_root", "raw/src") / s))
            except Exception as e:  # one odd figure must not stop the run
                print(f"WARNING chart_points {s}: {e}")
                continue
            _warn_disagreeing(s, res)
            (out_dir / f"{Path(s).stem}.json").write_text(json.dumps(
                res, indent=1, ensure_ascii=False, default=lambda o: list(o) if hasattr(o, "__iter__") else str(o)))
    # a figure drawn in the LaTeX itself (TikZ, pgfplots) has no figure file: its printed area is cropped from the PDF
    drawn = 0
    for f in man["figures"]:
        if not f.get("drawn_in_tex") or any(s.lower().endswith(".pdf") for s in f.get("sources") or []) or not f.get("number"):
            continue
        crop = P / "work/figsrc" / f"{f['id']}.pdf"
        try:
            where = crop_drawn(P, f, crop)
            if where is None:
                print(f"WARNING chart_points {f['id']}: caption \"Figure {f['number']}:\" not found in raw/paper.pdf")
                continue
            res = analyse(str(crop))
        except Exception as e:
            print(f"WARNING chart_points {f['id']}: {e}")
            continue
        _warn_disagreeing(f["id"], res)
        res["file"] = f"work/figsrc/{f['id']}.pdf"
        res["crop_of"] = where
        (out_dir / f"{f['id']}.json").write_text(json.dumps(
            res, indent=1, ensure_ascii=False, default=lambda o: list(o) if hasattr(o, "__iter__") else str(o)))
        drawn += 1
    print(f"chart_points: {len(done)} vector figures" + (f", {drawn} drawn in the LaTeX (cropped from raw/paper.pdf)" if drawn else ""))


if __name__ == "__main__":
    if sys.argv[1] == "--paper":
        paper_mode(sys.argv[2])
        sys.exit(0)
    res = analyse(sys.argv[1])
    out = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else None
    s = json.dumps(res, indent=1, ensure_ascii=False, default=lambda o: list(o) if hasattr(o, "__iter__") else str(o))
    if out:
        open(out, "w").write(s)
    else:
        print(s)

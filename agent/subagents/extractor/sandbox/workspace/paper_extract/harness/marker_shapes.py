"""Which small closed path is a chart marker, and where its plotted point (anchor) is.

Plain Python with no numpy or PyMuPDF, so the rules can be tested on recorded vertices. chart_points.py calls
classify() for every filled path and closed outline small enough to be a marker, and split_legend() to take a chart's
legend swatches out of its data markers.

The anchor depends on how the plotting tool draws the shape:
- matplotlib's triangles ('^', 'v', '<', '>') have the vertices (0, 1), (-1, -1), (1, -1): a square box centred on
  the point, so the box centre is the anchor and the vertex mean sits a third of the half-height off it. On
  2611.33791v1 Figure 4 the vertex mean put every triangle 0.48 below the value Table 3 prints (58.52 for 59.0);
- an equilateral triangle (pgfplots' triangle mark) is inscribed in a circle around the point, so the vertex mean is
  the anchor and the box is not square (width/height = 2/sqrt(3));
- a star (matplotlib '*', ten vertices alternating between two radii) and a filled plus or x (matplotlib 'P', 'X',
  twelve vertices) are symmetric about the point: the vertex mean is the anchor. A star's box is not centred on it
  (its top point reaches further than its bottom two);
- circles, squares and diamonds are symmetric both ways: the box centre is the anchor. A diamond can be taller than
  it is wide (pgfplots' diamond mark is 3:4; 2611.33402v1's Partial routing points), so a four-sided path whose
  corners sit on the middles of its box's edges is a diamond at any aspect from 1:2 to 2:1.

Every other shape must have a near-square box (width and height within `tol` pt): a path of the same kinds with an
elongated box is a glyph, an icon or a piece of a diagram.
"""
import math

SQUARE_BOX = 0.05   # a triangle box with |w - h| within this share of its size is matplotlib's


def _mean(verts):
    return sum(x for x, _ in verts) / len(verts), sum(y for _, y in verts) / len(verts)


def _edges(verts):
    return [(verts[i], verts[(i + 1) % len(verts)]) for i in range(len(verts))]


def _is_star(verts):
    """Ten vertices alternating between an outer and an inner radius around their mean."""
    cx, cy = _mean(verts)
    r = [math.hypot(x - cx, y - cy) for x, y in verts]
    outer, inner = r[0::2], r[1::2]
    if min(outer) < max(inner):
        outer, inner = inner, outer
    if not inner or min(inner) <= 0:
        return False
    spread = lambda v: (max(v) - min(v)) / max(v)
    return min(outer) / max(inner) >= 1.4 and spread(outer) <= 0.1 and spread(inner) <= 0.1


def _axis_aligned(verts, tol=0.05):
    return all(abs(a[0] - b[0]) <= tol or abs(a[1] - b[1]) <= tol for a, b in _edges(verts))


def _diagonal(verts, tol=0.1):
    return all(abs(abs(a[0] - b[0]) - abs(a[1] - b[1])) <= tol * max(abs(a[0] - b[0]), abs(a[1] - b[1]), 1e-9)
               for a, b in _edges(verts))


def _fourfold(verts, tol=0.06):
    """A quarter turn about the vertex mean maps every vertex onto another (within tol of the shape's radius): four
    equal arms, as in matplotlib's 'P' and 'X'. An outlined H, E or I-beam (an error-bar cap drawn as one polygon) has
    axis-aligned or diagonal edges too, but turns into a different shape."""
    cx, cy = _mean(verts)
    r = max(math.hypot(x - cx, y - cy) for x, y in verts)
    return r > 0 and all(any(math.hypot(cx - (y - cy) - u, cy + (x - cx) - v) <= tol * r for u, v in verts)
                         for x, y in verts)


def _rhombus(verts, rect, tol=0.12):
    """Four corners at the middles of the box's four edges."""
    x0, y0, x1, y1 = rect
    w, h = x1 - x0, y1 - y0
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    mids = [(cx, y0), (x1, cy), (cx, y1), (x0, cy)]
    return all(any(abs(x - mx) <= tol * w and abs(y - my) <= tol * h for x, y in verts) for mx, my in mids)


def classify(kinds, verts, rect, tol=1.5):
    """(shape, (x, y) anchor) for a marker path, else None.

    kinds: the path's item types joined ("lll" for three line items, "cccc" for a circle of four curves, "re" or
    "qu" for a rectangle item); verts: the path's vertices in drawing order (the start point of each line item; may
    be empty for curves and rectangles); rect: the path's box (x0, y0, x1, y1); tol: how far width and height may
    differ (pt) for a shape that must have a square box. The caller checks the size and whether the path is filled
    or stroked.
    """
    x0, y0, x1, y1 = rect
    w, h = x1 - x0, y1 - y0
    box = ((x0 + x1) / 2, (y0 + y1) / 2)
    if kinds == "llll" and len(verts) == 4 and min(w, h) > 0 and 0.5 <= w / h <= 2 and _rhombus(verts, rect):
        return "diamond", box
    if abs(w - h) >= tol:
        return None
    if kinds and set(kinds) == {"c"}:
        return "circle", box
    if kinds in ("re", "qu"):
        return "square", box
    if kinds == "llll":
        if len(verts) == 4 and _axis_aligned(verts):
            return "square", box
        return "diamond_or_square", box
    if kinds == "lll" and len(verts) == 3:
        square = abs(w - h) <= SQUARE_BOX * max(w, h)
        return "triangle", box if square else _mean(verts)
    if kinds == "l" * 10 and len(verts) == 10 and _is_star(verts):
        return "star", _mean(verts)
    if kinds == "l" * 12 and len(verts) == 12 and _fourfold(verts):
        if _axis_aligned(verts):
            return "plus", _mean(verts)
        if _diagonal(verts):
            return "x", _mean(verts)
    return None


def _columns(items, key, tol):
    """Groups of items whose key values lie within tol of a neighbour."""
    out = []
    for it in sorted(items, key=key):
        if out and key(it) - key(out[-1][-1]) <= tol:
            out[-1].append(it)
        else:
            out.append([it])
    return out


def split_legend(markers, words, swatch_boxes=(), line_swatches=(), numbers=(), area_fills=()):
    """Split markers into data points and legend swatches.

    A legend draws each entry's marker followed by its label, in a column at one x with rows evenly and closely
    spaced. Same-size swatches were read as data points (2611.33402v1 Figures 2 to 5, 2611.33896v1 Figure 4). A
    column of two or more markers (x within 1 pt), each with a label starting under 12 pt right of it, with equal
    gaps (within 1 pt) of at most 15 pt, labels starting at one x (within 1.5 pt) and no two entries alike (shape,
    size and fill: a legend shows each series once; two points of one series at one x are data) is a legend. So is a
    marker with such a label on one of its rows within 120 pt of the column (a second legend column). A lone point with
    its name printed beside it stays a data point.

    markers: dicts with shape, size_pt, center_pt [x, y] and fill or stroke. words: (x0, y0, x1, y1, text, ...) of the
    figure's non-numeric words. numbers: its numeric words, which can continue a label ("Recurrent Llama 3.2",
    2611.33896v1 Figure 4) but never start one, so a value printed beside a data point does not make it a legend entry.
    area_fills: the fills (rounded to 3 places) of the panel's bands and bars. A labelled marker of one of those fills
    is that area's legend swatch (a "95% CI" band's square), never a data point; its label may start with a number. swatch_boxes: rectangles already taken as legend swatches, in marker form; they count
    towards a column. line_swatches: (x, y, label) at the middles of legend line samples; a marker drawn there is that
    entry's marker (2611.33791v1 Figure 14b's "Perfect"). Returns (data markers, legend entries as {shape, size_pt,
    fill, stroke, label, center_pt}).
    """
    def label(m, stops, number_start=False):
        cx, cy = m["center_pt"]
        x = cx + m["size_pt"] / 2
        row = sorted((w for w in list(words) + list(numbers) if abs((w[1] + w[3]) / 2 - cy) < 4 and w[0] >= x - 0.5),
                     key=lambda w: w[0])
        if not row or row[0][0] - x >= 12 or (not number_start and any(row[0] is n for n in numbers)):
            return None
        stop = min((sx for sx, sy in stops if sx > x + 1 and abs(sy - cy) < 4), default=1e9)
        lab, last = [], row[0][0]
        for w in row:
            if w[0] >= stop or w[0] - last > 8:
                break
            lab.append(w[4])
            last = w[2]
        return " ".join(lab), row[0][0]

    def style(m):
        return m["shape"], round(m["size_pt"]), tuple(round(c, 2) for c in m.get("fill") or m.get("stroke") or [])

    every = list(markers) + list(swatch_boxes)
    stops = [(m["center_pt"][0] - m["size_pt"] / 2, m["center_pt"][1]) for m in every]
    named = {}
    for m in every:
        t = label(m, stops)
        if t:
            named[id(m)] = (m, t[0], t[1])
    rows = []                                    # (y, column x) of each legend row
    for col in _columns([v[0] for v in named.values()], lambda m: m["center_pt"][0], 1.0):
        ys = sorted(m["center_pt"][1] for m in col)
        gaps = [b - a for a, b in zip(ys, ys[1:])]
        lx = [named[id(m)][2] for m in col]
        if len(col) >= 2 and max(gaps) <= 15 and max(gaps) - min(gaps) <= 1 and max(lx) - min(lx) <= 1.5 \
                and len({style(m) for m in col}) == len(col):
            rows += [(y, col[0]["center_pt"][0]) for y in ys]
    legend = {}
    for m, text, _ in named.values():
        x, y = m["center_pt"]
        if any(abs(y - ry) < 1 and abs(x - rx) <= 120 for ry, rx in rows):
            legend[id(m)] = (m, text)
    fills = set(map(tuple, area_fills))
    for m in markers:                            # the fill is the evidence here, so "95% CI" may start with a number
        if tuple(round(c, 3) for c in m.get("fill") or []) in fills and (t := label(m, stops, number_start=True)):
            legend[id(m)] = (m, t[0])
    for m in markers:
        for sx, sy, text in line_swatches:
            if abs(m["center_pt"][0] - sx) <= 1 and abs(m["center_pt"][1] - sy) <= 1:
                legend[id(m)] = (m, text or "")
    if not any(id(m) in legend for m in markers):
        return list(markers), []
    entries = [{"shape": m["shape"], "size_pt": m["size_pt"], "fill": m.get("fill"), "stroke": m.get("stroke"),
                "label": text, "center_pt": m["center_pt"]} for m, text in legend.values()]
    return [m for m in markers if id(m) not in legend], [{k: v for k, v in e.items() if v is not None} for e in entries]

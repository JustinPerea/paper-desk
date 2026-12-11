"""PDF route: which caption owns which picture or table block.

assemble_pdf.py collects the page blocks in reading order (`items`: dicts with "cls", "page", "rect", "lines") and
calls pair(items, CAPTION). pair() marks captions ("caption": the regex match, "kind": "figure" or "table") and
sets "objs" (the blocks a caption owns), "owned", "legends", "lead", "continued" and "absorbed" on the blocks.

Only the rect's x0, y0, x1, y1, width and height are read, so the tests run this on recorded layout items with a
stand-in rect and no PyMuPDF.
"""
import re


def _index(items, o):
    """Position of block o in items, by identity (two blocks can hold equal fields)."""
    k = next((i for i, x in enumerate(items) if x is o), None)
    if k is None:
        raise ValueError("block is not in items")
    return k


def _punct(m):
    return bool(re.search(r"[.:|]", m.group("sep")))


def figure_caption_start(it, m, items, CAPTION):
    """Whether text block it, whose first line matches the caption pattern (m), starts the way this paper's figure
    captions start, for the drawings rule below, which has no picture block to back it. The separator after the
    number must be the one most of the paper's caption-class figure captions use ("Figure 2." or "Figure 2 …"; with
    none to compare, a punctuation mark). A body sentence is rejected by how it starts: a lowercase letter right after
    the number and separator ("Figure 5 results are"), or a comma or opening parenthesis straight after the number
    with no separator ("Figure 3, left, shows", "Figure 2 (right) shows"). Anything else is left to the separator
    style, so "Figure 1. (a) Overview", "Figure 2. 3D …", "Figure 4. "Quoted" …", "Figure 5. $k$-means …" and a
    first line that is only "Figure 3:" (the text on the next line) are captions. These are heuristics fitted to the
    six test papers, like drawn_above's thresholds; the acceptance checks on those papers are the regression gate."""
    rest = it["lines"][0][m.end():]
    if rest and (rest[0].islower() or (not _punct(m) and rest[0] in ",(")):
        return False
    votes = [_punct(c) for c in (CAPTION.match(o["lines"][0]) for o in items
                                 if o is not it and o["cls"] == "caption" and o["lines"]) if c and c.group("fn")]
    style = votes.count(True) >= votes.count(False) if votes else True
    return _punct(m) == style


def caption_of(it, items, CAPTION, drawn=None):
    if it["cls"] not in ("caption", "text", "section-header") or not it["lines"]:
        return None
    m = CAPTION.match(it["lines"][0])
    if not m:
        return None
    if it["cls"] != "caption" and not any(o["page"] == it["page"] and o["cls"] in ("picture", "table") for o in items) \
            and not (m.group("fn") and drawn and figure_caption_start(it, m, items, CAPTION)
                     and drawn_above(it["rect"], *drawn(it["page"]))):
        return None
    if it["cls"] == "section-header" and not re.search(r"[.:|]", m.group("sep")):
        return None      # "Supplementary Table 4. Within-type …" classed as a heading is a caption; "Table 2" alone is not
    if it["cls"] == "text" and not re.search(r"[.:|]", m.group("sep")) and \
            re.match(r"[a-z]", it["lines"][0][m.end():]):
        return None      # "Table 2 summarizes our results": a sentence that starts with a reference, not a caption
    return m


ADJ = 40      # pt, a heuristic: the widest caption-to-grid gap in the six test papers is about 28


def table_cuts(table, captions, rows, words=(), min_band=4.0):
    """Where one table block is cut into several because table captions lie inside it (2611.27106v1 page 12: one layout
    box round Tables 9 and 10, with "Table 9: …" printed inside it, between the two grids).

    table: the block's (x0, y0, x1, y1); captions: the (x0, y0, x1, y1) of the table captions on its page; rows: each
    row's (y0, y1) from the layout model's cell geometry, or None for a row it gave no full geometry. A caption that
    overlaps the block (at least half the caption's width across) splits its rows at the caption's band, so a caption
    reaching into the block's top or bottom edge takes its band out of the rows there. Captions whose bands overlap take
    out one band. words: the (x0, y0, x1, y1) of the words whose centres lie in the block. Returns [] when nothing is
    cut: fewer than two parts keep rows; a row has no geometry, since then the rows cannot be placed; or a word in a
    caption's band lies beside the caption, since the band is taken out across the block's whole width and that word
    would land in no part (a word whose centre lies within 1 pt above or below the band counts as in it). Else one (y0,
    y1, [(row index, y0, y1)]) per part from top to bottom. A row inside a part is kept as it is. A row a caption
    overlaps is clipped to the part it reaches into, and kept there only if at least min_band of it lies in the part,
    since a thinner band holds no printed line: the row that holds Table 9's caption also holds Table 10's header below
    it. The caller drops a clipped row that holds no words. min_band and the 1 pt allowed on each side of a caption are
    heuristics; the acceptance checks on the six test papers are the regression gate."""
    x0, y0, x1, y1 = table
    inner = sorted((c for c in captions if c[1] < y1 and c[3] > y0
                    and min(x1, c[2]) - max(x0, c[0]) >= 0.5 * (c[2] - c[0])), key=lambda c: c[1])
    if not inner or any(r is None for r in rows):
        return []
    if any(c[1] - 1 <= (w[1] + w[3]) / 2 <= c[3] + 1 and not c[0] - 1 <= (w[0] + w[2]) / 2 <= c[2] + 1
           for c in inner for w in words):
        return []        # a word beside a caption, in its band (1 pt allowed): cutting the band out would drop it
    bands = []
    for c in inner:      # top to bottom; a caption overlapping the band above widens it
        if bands and c[1] <= bands[-1][1]:
            bands[-1][1] = max(bands[-1][1], c[3])
        else:
            bands.append([c[1], c[3]])
    edges = [y0] + [v for b in bands for v in b] + [y1]
    parts = []
    for a, b in zip(edges[0::2], edges[1::2]):
        kept = []
        for i, (r0, r1) in enumerate(rows):
            k0, k1 = max(r0, a), min(r1, b)
            if k1 > k0 and ((k0, k1) == (r0, r1) or k1 - k0 >= min_band):
                kept.append((i, k0, k1))
        if kept:
            parts.append((min(k[1] for k in kept), max(k[2] for k in kept), kept))
    return parts if len(parts) > 1 else []


def wrap_table(block, label, words, rules, stops=()):
    """A ruled table printed in one column of a text block that the layout model read as text (2611.33896 page 8:
    Table 3 at the right of the page, body text wrapped round it on the left, all of it one text block whose lines
    join the two sides). block: the block's (x0, y0, x1, y1); label: the box of a span in the block that starts with
    a table caption's label ("Table 3"); words: the boxes of the page's words inside the block; rules: the page's
    horizontal rules. The label must be inset from the block's left edge by at least a quarter of its width; at least
    two rules at least 60% as wide as the column right of the label must lie below the label, in that column and
    within the block; no word may cross the gutter just left of the label between the label's top and the lowest of
    those rules; and words must lie between the first and last rule (one rule alone has nothing between, so the
    two-rule test only says so first). The table's rules run from the first one below the label down to the last one
    before another table. They stop at a rule followed, before the next rule, by another caption's label (stops: the
    boxes of the block's other caption labels); by a stretch with no printed line in the column taller than the
    median distance between its printed lines (the line pitch) when no line lies between the two rules, since inside
    a table every pair of rules holds a row or is a double rule; or by such a stretch more than 2.5 times the pitch
    when lines lie between them. Else they run to the lowest rule. Returns the caption's box (the label's top down to
    the first rule) and the grid's (first rule to last), both from the gutter to the block's right edge, else None. A
    rule counts when it lies in the column within 2 pt (left of the gutter, right of the block's edge, below the
    block's foot) and starts no more than 1 pt above the label's foot; a word crosses the gutter when it reaches more
    than 0.5 pt to either side. These thresholds are heuristics measured on 2611.33896's page 8; the acceptance checks on
    the six test papers are the regression gate."""
    x0, y0, x1, y1 = block
    if label[0] - x0 < 0.25 * (x1 - x0):
        return None      # a line that starts with "Table 3" at the column's edge is a sentence, not a wrap table
    g = label[0] - 1
    rs = sorted((r for r in rules if r[1] > label[3] - 1 and r[3] <= y1 + 2 and r[0] >= g - 2 and r[2] <= x1 + 2
                 and r[2] - r[0] >= 0.6 * (x1 - g)), key=lambda r: r[1])
    if not rs:
        return None      # (one rule alone is refused below, once the run is cut at the next table)
    lines = []           # centres of the printed lines in the column, words within 3 pt of each other as one line
    for y in sorted((w[1] + w[3]) / 2 for w in words if w[0] >= g and rs[0][1] <= (w[1] + w[3]) / 2 <= rs[-1][3]):
        if not lines or y - lines[-1] >= 3:
            lines.append(y)
    gaps = sorted(q - p for p, q in zip(lines, lines[1:]))
    pitch = gaps[len(gaps) // 2] if gaps else None
    end = 0
    for k in range(1, len(rs)):
        a, b = rs[k - 1][3], rs[k][1]
        if any(s[0] >= g - 2 and a < (s[1] + s[3]) / 2 < b for s in stops):
            break        # another caption between the rules: the table above it ends at the rule above
        inside = [y for y in lines if a < y < b]
        blank = max(q - p for p, q in zip([a] + inside, inside + [b]))
        if pitch and blank > (2.5 * pitch if inside else pitch):
            break        # the space between two tables: the table ended at the rule above it
        end = k
    rs = rs[:end + 1]
    if len(rs) < 2:
        return None
    top, bottom = rs[0][1], rs[-1][3]
    if any(w[0] < g - 0.5 and w[2] > g + 0.5 and label[1] <= (w[1] + w[3]) / 2 <= bottom for w in words):
        return None      # text runs across the gutter: not two sides of a page
    if not any(w[0] >= g and top <= (w[1] + w[3]) / 2 <= bottom for w in words):
        return None
    return (g, label[1], x1, top), (g, top, x1, bottom)


MAX_WRAP_TABLES = 8     # wrapped tables kept per text block; a heuristic bound, far above any page seen


def _overlap(a, b):
    """Whether two (x0, y0, x1, y1) boxes share area (touching edges do not)."""
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def wrap_tables(block, labels, words, rules, most=MAX_WRAP_TABLES):
    """Every ruled table wrapped in one text block (wrap_table), in label order. Each caption label is tried with the
    block's other labels as stops, so the run of rules under one caption ends before the next caption, and the second
    of two tables in a column is found from its own label. A table whose caption or grid overlaps a kept one is
    skipped (a label inside a kept table gives such a table); its words stay with that table or the body (wrap_part).
    At most `most` tables; later labels stay body text. Returns [(caption box, grid box)] as wrap_table gives them."""
    kept = []
    for lb in labels:
        if len(kept) >= most:
            break
        t = wrap_table(block, lb, words, rules, [s for s in labels if s is not lb])
        if t and not any(_overlap(a, b) for a in t for k in kept for b in k):
            kept.append(t)
    return kept


def wrap_part(tables, point):
    """The part of a block split by wrap_tables that holds a point (a span's or word's centre): ("grid", k) or
    ("caption", k) for the first table k whose grid, then caption, contains it (edges included), else None for the
    body text. Every span and word goes through this one rule, so each lands in exactly one part; a point on the
    rule between a caption and its grid goes to the grid, as grid_cells counts it there."""
    x, y = point
    for k, (cap, grid) in enumerate(tables):
        for kind, b in (("grid", grid), ("caption", cap)):
            if b[0] <= x <= b[2] and b[1] <= y <= b[3]:
                return kind, k
    return None


def grid_cells(region, words, gap=0.3):
    """Cell boxes for a ruled grid the layout model did not find, from the words inside region (x0, y0, x1, y1): one
    row per printed line (word centres within 3 pt of each other), split halfway between the lines, and one column per
    run of x the words cover, split halfway across each gap no word of any row crosses that is at least gap times the
    median word height wide (a header usually spans the space inside a cell such as "2.55 (2.9)", but the rows below
    it must not split there either). Returns rows of [x0, y0, x1, y1], or [] for fewer than two rows or columns. The
    3 pt and 0.3 are heuristics measured on 2611.33896's Table 3."""
    rx0, ry0, rx1, ry1 = region
    ws = sorted((w for w in words if rx0 <= (w[0] + w[2]) / 2 <= rx1 and ry0 <= (w[1] + w[3]) / 2 <= ry1),
                key=lambda w: ((w[1] + w[3]) / 2, w[0]))
    if not ws:
        return []
    lines = []
    for w in ws:
        yc = (w[1] + w[3]) / 2
        if lines and abs(lines[-1][-1] - yc) < 3:
            lines[-1].append(yc)
        else:
            lines.append([yc])
    hs = sorted(w[3] - w[1] for w in ws)
    runs = []
    for a, b in sorted((w[0], w[2]) for w in ws):
        if runs and a - runs[-1][1] < gap * hs[len(hs) // 2]:
            runs[-1][1] = max(runs[-1][1], b)
        else:
            runs.append([a, b])
    if len(lines) < 2 or len(runs) < 2:
        return []
    xs = [rx0] + [(p[1] + q[0]) / 2 for p, q in zip(runs, runs[1:])] + [rx1]
    ys = [ry0] + [(sum(p) / len(p) + sum(q) / len(q)) / 2 for p, q in zip(lines, lines[1:])] + [ry1]
    return [[[xs[j], ys[i], xs[j + 1], ys[i + 1]] for j in range(len(runs))] for i in range(len(lines))]


def cut_tables(items, CAPTION, rows_of, words_of):
    """items with each table block that a table caption lies inside replaced by its parts (table_cuts), in place, top
    to bottom. A part is a copy of the block with its own rect and "cut": [(row index, y0, y1)], the rows of the layout
    model's grid it keeps, clipped. rows_of(block) gives each row's (y0, y1), None for a row without full geometry, or
    None when the block has no grid; words_of(block) gives the (x0, y0, x1, y1) of the words whose centres lie in the
    block. A clipped row with no words in it is dropped (the sliver of a row a caption cuts), and so is a part left
    with no rows. A row the cut does not clip is kept even without words: it is the layout model's, as it gave it."""
    out = []
    for it in items:
        parts = []
        if it["cls"] == "table":
            caps = [(o["rect"].x0, o["rect"].y0, o["rect"].x1, o["rect"].y1) for o in items
                    if o is not it and o["page"] == it["page"] and (m := caption_of(o, items, CAPTION)) and m.group("tn")]
            rows = rows_of(it) if caps else None
            if rows:
                r, ws = it["rect"], words_of(it)
                parts = table_cuts((r.x0, r.y0, r.x1, r.y1), caps, rows, ws)
        if not parts:
            out.append(it)
            continue
        for _y0, _y1, kept in parts:
            kept = [(i, a, b) for i, a, b in kept
                    if (a, b) == tuple(rows[i]) or any(a <= (w[1] + w[3]) / 2 <= b for w in ws)]
            if kept:
                rect = type(it["rect"])(it["rect"].x0, min(a for _, a, _ in kept), it["rect"].x1, max(b for _, _, b in kept))
                out.append(dict(it, rect=rect, cut=kept))
    return out


def row_band(cells):
    """A grid row's (y0, y1) from its cell boxes, or None when a cell has no box."""
    cols = [c for c in cells or [] if c]
    return (min(c[1] for c in cols), max(c[3] for c in cols)) if cols and len(cols) == len(cells) else None


def table_rows(table):
    """Each row's (y0, y1) of the layout model's table dict, or None when it has no grid of cell boxes."""
    cells = (table or {}).get("cells") or []
    return [row_band(g) for g in cells] if cells and len(cells) == len((table or {}).get("extract") or []) else None


def part_table(table, cut, bbox):
    """The layout model's table dict for one part of a cut block (cut_tables' "cut": [(row index, y0, y1)]): only
    that part's rows, each row's cells clipped to its band, and a clipped row's cell text emptied, to be read again
    from its words (regrid), since the layout model's text for that row spans the caption."""
    return {**table, "row_count": len(cut), "markdown": None, "bbox": list(bbox),
            "cells": [[[c[0], a, c[2], b] if c else c for c in table["cells"][i]] for i, a, b in cut],
            "extract": [["" for _ in table["extract"][i]] if (a, b) != row_band(table["cells"][i])
                        else list(table["extract"][i]) for i, a, b in cut]}


def _overlap_x(a, b):
    return min(a.x1, b.x1) - max(a.x0, b.x0)


def _same_column(a, b):
    return _overlap_x(a, b) >= 0.5 * min(a.width, b.width)


def _blocks_between(o):
    """A block that separates a caption from a grid: anything but a one- or two-line heading or label."""
    return o["cls"] in ("picture", "table", "formula") or bool(o.get("caption")) or len(o["lines"]) > 2


def adjacent(items, c, t):
    """Where caption c is printed relative to block t when they are next to each other: "above" (c directly above
    t), "below" (directly below), else None. Next to each other: same page, same column, at most ADJ apart, and
    nothing but short headings between them."""
    if c["page"] != t["page"] or not _same_column(c["rect"], t["rect"]):
        return None
    for side, top, bottom in (("above", c, t), ("below", t, c)):
        g = bottom["rect"].y0 - top["rect"].y1
        if -5 <= g <= ADJ and not any(
                _blocks_between(o) for o in items
                if o is not top and o is not bottom and o["page"] == c["page"]
                and o["rect"].y0 >= top["rect"].y1 - 2 and o["rect"].y1 <= bottom["rect"].y0 + 2
                and _overlap_x(o["rect"], c["rect"]) > 0 and _overlap_x(o["rect"], t["rect"]) > 0):
            return side
    return None


def _covers(t, c):
    """Block t's box holds caption c (the layout model drew one box round two grids and the caption between)."""
    r, q = t["rect"], c["rect"]
    return t["page"] == c["page"] and r.y0 < q.y0 and q.y1 < r.y1 and _overlap_x(r, q) > 0.5 * q.width


def _gap(c, t):
    return c["rect"].y0 - t["rect"].y1 if c["rect"].y0 >= t["rect"].y1 - 5 else t["rect"].y0 - c["rect"].y1


def _column(cap, page_width):
    return (0, page_width) if cap.width > 0.55 * page_width else (cap.x0 - 15, cap.x1 + 15)


def drawn_above(cap, drawings, page_width):
    """A vector figure drawn right above a caption that has no picture block: at least 10 drawings in the caption's
    column whose lowest one ends within 24 pt of the caption (the layout model can miss a chart drawn as paths and
    fold its labels into the text beside it, as on 2611.33896v1's page 1). The thresholds (10 drawings, within 24 pt,
    looked for up to 400 pt above) are heuristics measured on the six test papers, where only that caption passes
    them; the acceptance checks on those papers are the regression gate, and a new layout may need them changed."""
    x0, x1 = _column(cap, page_width)
    near = [d for d in drawings if x0 <= (d.x0 + d.x1) / 2 <= x1 and d.y1 <= cap.y0 + 1 and d.y0 >= cap.y0 - 400]
    return len(near) >= 10 and max(d.y1 for d in near) >= cap.y0 - 24


def grow_to_frames(region, cap, drawings, page_width):
    """The crop of a chart the layout model read as a table: its box (region, (x0, y0, x1, y1)) can stop inside the
    frames and bars the chart draws, so it grows to the drawings the box cuts through. A drawing counts when it
    overlaps the box by more than a touch (frames are often four lines, boxes with no area, so a line counts when it
    runs through the box's inside, not along its edge) and is at most 1.2 times the original box in each direction.
    Growth repeats until no drawing is added, so the result does not depend on the drawings' order, and the box stays
    in the caption's column (widened to the original box) and does not grow past the caption's top edge. Returns (x0, y0, x1, y1)."""
    c0, c1 = _column(cap, page_width)
    lo, hi = min(c0, region[0]), max(c1, region[2])
    w, h = region[2] - region[0], region[3] - region[1]
    bottom = max(cap.y0, region[3])      # the original box can reach a few points into the caption's line
    clamp = lambda r: (max(r[0], lo), r[1], min(r[2], hi), min(r[3], bottom))
    r = clamp(region)
    left = [d for d in drawings if d.width <= 1.2 * w and d.height <= 1.2 * h]
    while True:
        cut = [d for d in left if d.x0 < r[2] and d.x1 > r[0] and d.y0 < r[3] and d.y1 > r[1]]
        if not cut:
            return r
        gone = {id(d) for d in cut}
        left = [d for d in left if id(d) not in gone]
        r = clamp((min([r[0]] + [d.x0 for d in cut]), min([r[1]] + [d.y0 for d in cut]),
                   max([r[2]] + [d.x1 for d in cut]), max([r[3]] + [d.y1 for d in cut])))


def drawn_region(cap, drawings, lines, stops, page_width, page_height):
    """The area of a figure with no picture or table block, found from its caption: the drawings and the small text
    lines above the caption, in its column, up to a line of body-size text, another caption, picture or table (stops),
    or a gap. lines are (rect, font size, characters) for the page's text lines. Returns (x0, y0, x1, y1), or None
    when no drawing is found. As chart_points.drawn_region does for LaTeX-drawn figures."""
    sizes = {}
    for r, size, n in lines:
        sizes[round(size, 1)] = sizes.get(round(size, 1), 0) + n
    body = max(sizes, key=sizes.get) if sizes else 0
    x0, x1 = _column(cap, page_width)
    inside = lambda r: x0 <= (r.x0 + r.x1) / 2 <= x1 and r.y1 <= cap.y0 + 1
    stopped = lambda r: any(q.x0 <= (r.x0 + r.x1) / 2 <= q.x1 and q.y0 <= (r.y0 + r.y1) / 2 <= q.y1 for q in stops)
    cand = [(d, False, True) for d in drawings if inside(d) and d.height < 0.8 * page_height]
    cand += [(r, size >= body - 0.3 and r.width > 0.5 * cap.width or stopped(r), False) for r, size, n in lines
             if inside(r) and not (cap.y0 - 1 <= (r.y0 + r.y1) / 2 <= cap.y1 + 1)]
    region, top, drew = None, cap.y0, False
    for r, stop, is_drawing in sorted(cand, key=lambda c: -c[0].y1):
        if stop or r.y1 < top - (14 if region is not None else 24):
            break
        region = (r.x0, r.y0, r.x1, r.y1) if region is None else (
            min(region[0], r.x0), min(region[1], r.y0), max(region[2], r.x1), max(region[3], r.y1))
        top, drew = min(top, r.y0), drew or is_drawing
    return region if drew else None


def recover_front_captions(items, blocks, front, CAPTION, skipped=None):
    """A figure or table caption printed on page 1 before the Abstract heading is collected into the author block
    (front) with everything else there (2611.26897v1's "Figure 1. PROBEAGENT overview. …"). blocks are the page-1
    blocks that went to front, as items. One whose first line is a caption ("Figure 1." with its punctuation) and that
    sits directly below a picture (a table, for a table caption) becomes an item again, after that block, and its
    lines leave front. One that sits below the right block but whose lines are not found in front stays where it is,
    and is added to skipped (a list, when given) as {"page", "first_line"}, for the run log. Returns the items."""
    for b in blocks:
        m = CAPTION.match(b["lines"][0]) if b["lines"] else None
        if not m or not re.search(r"[.:|]", m.group("sep")):
            continue
        want = "picture" if m.group("fn") else "table"
        above = [o for o in items if o["cls"] == want and adjacent(items, b, o) == "below"]
        n = len(b["lines"])
        at = next((i for i in range(len(front) - n + 1) if front[i:i + n] == b["lines"]), None)
        if above and at is None and skipped is not None:
            skipped.append({"page": b["page"], "first_line": b["lines"][0]})
        if not above or at is None:
            continue
        del front[at:at + n]
        k = max(_index(items, o) for o in above)
        items.insert(k + 1, b)
    return items


def pair(items, CAPTION, drawn=None):
    """Marks captions and gives each its blocks. drawn(page) returns the page's drawing rects and its width; it is
    called only for a figure caption on a page with no picture or table block."""
    for it in items:
        m = caption_of(it, items, CAPTION, drawn)
        if m:
            it["caption"] = m
            it["kind"] = "figure" if m.group("fn") else "table"
    # a table printed between a figure's picture and the figure's caption (a colour legend with values) belongs to the figure
    for it in items:
        if it["cls"] != "table":
            continue
        pics = [p for p in items if p["cls"] == "picture" and p["page"] == it["page"] and p["rect"].y1 <= it["rect"].y0 + 5]
        fcaps = [c for c in items if c.get("kind") == "figure" and c["page"] == it["page"] and c["rect"].y0 >= it["rect"].y1 - 5]
        if not pics or not fcaps:
            continue
        pic, cap = max(pics, key=lambda p: p["rect"].y1), min(fcaps, key=lambda c: c["rect"].y0)
        between = [o for o in items if o["page"] == it["page"] and o is not it and o is not pic and o is not cap
                   and o["rect"].y0 >= pic["rect"].y1 - 2 and o["rect"].y1 <= cap["rect"].y0 + 2]
        if not between:
            cap.setdefault("legends", []).append(it)
            it["owned"] = True

    # A table caption and the grid printed right next to it, above or below, go together. Papers differ on the side
    # (2611.33791 and 2611.27106 print table captions below their grids), so the side is not assumed: a caption next
    # to one grid only takes it, which can leave a caption between two grids with one; the rest follow the side most
    # captions of this paper are printed on.
    tcaps = [c for c in items if c.get("kind") == "table"]
    caps_all = [c for c in items if c.get("caption")]
    grids = [t for t in items if t["cls"] == "table" and not t.get("owned") and not any(_covers(t, c) for c in caps_all)]
    near = {id(c): {id(t): (t, s) for t in grids if (s := adjacent(items, c, t))} for c in tcaps}
    votes = [next(iter(n.values()))[1] for n in near.values() if len(n) == 1]
    conv = "below" if votes.count("below") > votes.count("above") else "above"
    claimed, done = set(), set()

    def claim(c, t):
        c["objs"] = [t]
        t["owned"] = c["adjacent"] = True
        claimed.add(id(t))
        done.add(id(c))
    while True:
        open_ = [(c, [(t, s) for i, (t, s) in near[id(c)].items() if i not in claimed]) for c in tcaps if id(c) not in done]
        open_ = [(c, a) for c, a in open_ if a]
        if not open_:
            break
        single = [(c, a[0]) for c, a in open_ if len(a) == 1]
        if single:
            by_grid = {}
            for c, (t, s) in single:
                by_grid.setdefault(id(t), []).append((c, t, s))
            for group in by_grid.values():
                # two captions next to the same grid and nothing else: the one on this paper's side takes it
                c, t, s = min(group, key=lambda g: (g[2] != conv, abs(_gap(g[0], g[1]))))
                claim(c, t)
            continue
        c, a = open_[0]
        t, s = min(a, key=lambda ts: (ts[1] != conv, abs(_gap(c, ts[0]))))
        claim(c, t)

    groups = {}

    def picture_group(c):
        """The pictures right above figure caption c and those stacked or set beside them, each within ADJ of the
        next (short panel labels between them count as links). One set beside a member is joined only when it is
        not itself directly above another figure caption, so the figure in the next column at the same height stays
        that caption's. A picture further away (a logo in the author block) is not part of the figure."""
        if id(c) not in groups:
            nodes = [p for p in items if p["page"] == c["page"] and not p.get("owned") and not p.get("caption") and (
                p["cls"] == "picture" or p["cls"] in ("text", "section-header") and len(p["lines"]) <= 2)]
            g = [p for p in nodes if p["cls"] == "picture" and adjacent(items, c, p) == "below"]
            grow = bool(g)
            while grow:
                grow = False
                for p in nodes:
                    if not any(p is x for x in g) and any(
                            _overlap_x(p["rect"], q["rect"]) > 0
                            and -5 <= max(p["rect"].y0 - q["rect"].y1, q["rect"].y0 - p["rect"].y1) <= ADJ
                            # side by side: level with a member, at most ADJ to its side, not another figure's
                            or p["rect"].y0 < q["rect"].y1 and q["rect"].y0 < p["rect"].y1
                            and -_overlap_x(p["rect"], q["rect"]) <= ADJ and not any(
                                o is not c and o.get("kind") == "figure" and adjacent(items, o, p) == "below"
                                for o in items)
                            for q in g):
                        g.append(p)
                        grow = True
            groups[id(c)] = [p for p in g if p["cls"] == "picture"]
        return groups[id(c)]

    def first_on_page(it):
        """No block above it on its page (a table continued from the previous page starts there)."""
        return not any(o["page"] == it["page"] and o is not it and o["rect"].y1 <= it["rect"].y0 + 2 for o in items)

    def continued_from(it):
        """The table caption this table continues, if any: reading back, a caption that already has a table on the
        previous page, with no heading or other caption in between."""
        for o in reversed(items[:_index(items, it)]):
            if o["page"] < it["page"] - 1 or o["cls"] == "section-header" and not o.get("caption"):
                return None
            if o.get("caption"):
                return o if o.get("kind") == "table" and o.get("objs") and o["objs"][-1]["page"] == it["page"] - 1 else None
        return None

    for it in items:
        if it["cls"] not in ("picture", "table") or it.get("owned"):
            continue
        want = "figure" if it["cls"] == "picture" else "table"
        caps = [c for c in items if c.get("kind") == want and c["page"] == it["page"]
                # a caption that has the grid next to it takes another only beside that one (a table in two halves)
                and not (c.get("adjacent") and not any(o["rect"].y0 < it["rect"].y1 and it["rect"].y0 < o["rect"].y1
                                                       for o in c["objs"]))
                # a caption with a picture right above it takes only the pictures joined to that one
                and not (want == "figure" and (g := picture_group(c)) and not any(it is p for p in g))]

        # figure captions sit below the picture, table captions on this paper's side of the table: prefer that side
        def gap(c):
            below = c["rect"].y0 - it["rect"].y1
            above = it["rect"].y0 - c["rect"].y1
            pref = below if want == "figure" or conv == "below" else above
            return (0 if pref >= -5 else 1, abs(pref))
        if want == "table" and first_on_page(it) and not any(gap(c)[0] == 0 for c in caps):
            k = _index(items, it)
            prev = items[k - 1] if k else None
            if prev and prev.get("kind") == "table" and not prev.get("objs") and prev["page"] == it["page"] - 1:
                prev["objs"] = [it]           # caption printed at the foot of the previous page
                it["owned"] = True
                continue
            if continued_from(it):
                continue                      # the rest of a table from the previous page (joined below)
        if not caps:
            continue
        inner = [c for c in caps if _covers(it, c)]
        if want == "table" and conv == "below" and inner:
            # one box round two grids and the caption printed between them: with captions below their grids, the
            # caption inside labels the box's first grid (the box cannot be split here; it goes where its first rows
            # belong, as it does with captions above)
            best = min(inner, key=lambda c: c["rect"].y0)
        else:
            best = min(caps, key=gap)
        best.setdefault("objs", []).append(it)
        it["owned"] = True

    # a caption with objects on its own side (figures above, tables on this paper's side) does not also take one from
    # the other side
    for c in items:
        objs = c.get("objs") or []

        def side(o):
            return (c["rect"].y0 - o["rect"].y1 if c["kind"] == "figure" or conv == "below"
                    else o["rect"].y0 - c["rect"].y1) >= -5
        if any(side(o) for o in objs) and not all(side(o) for o in objs):
            for o in objs:
                if not side(o):
                    o["owned"] = False
            c["objs"] = [o for o in objs if side(o)]

    def held_loosely(t):
        """The table caption that took grid t only because it was the caption on t's page, if any. A table caption
        holds a grid firmly when the grid is next to it, is the caption's nearest grid on its page (on this paper's
        side first), or is level with that one (a table in two halves); a further grid it collected by default is
        held loosely."""
        for c in tcaps:
            objs = c.get("objs") or []
            if not any(o is t for o in objs):
                continue
            if c.get("adjacent"):
                return None
            same = [o for o in objs if o["page"] == c["page"] and o["cls"] == "table"]
            pref = lambda o: o["rect"].y0 - c["rect"].y1 if conv == "above" else c["rect"].y0 - o["rect"].y1
            first = min(same, key=lambda o: (0 if pref(o) >= -5 else 1, abs(pref(o))), default=None)
            if first is None or t is first or t["rect"].y0 < first["rect"].y1 and first["rect"].y0 < t["rect"].y1:
                return None
            return c
        return None

    # A figure the layout model read as a table (bar charts with their values printed): an uncaptioned "table" right
    # above a figure caption is that figure. This runs after the table captions have taken their grids (adjacent or
    # not, on either side, in either column), so a figure caption takes only a grid no table caption holds firmly
    # (held_loosely). Short labels stacked directly above it in its width (panel titles such as "(a) Category
    # breakdown") are part of the figure too. A table continued from the previous page is joined after this, so it
    # cannot take such a grid.
    for c in items:
        if c.get("kind") != "figure":
            continue
        for t in items:
            if t["cls"] != "table" or adjacent(items, c, t) != "below":
                continue
            if any(adjacent(items, tc, t) for tc in tcaps):
                continue      # a grid next to any table caption is that table's, owned or not
            if t.get("owned"):
                holder = held_loosely(t)
                if holder is None:
                    continue
                holder["objs"] = [o for o in holder["objs"] if o is not t]
            c.setdefault("objs", []).append(t)
            t["owned"] = True
            top, labels = t["rect"].y0, []
            while True:
                up = [o for o in items if o["page"] == t["page"] and not o.get("owned") and not o.get("caption")
                      and o["cls"] in ("section-header", "text") and len(o["lines"]) <= 2
                      and o["rect"].width <= 0.7 * t["rect"].width
                      and o["rect"].x0 >= t["rect"].x0 - 5 and o["rect"].x1 <= t["rect"].x1 + 5
                      and -2 <= top - o["rect"].y1 <= 12]
                if not up:
                    break
                for o in up:
                    o["owned"] = True
                labels += up
                top = min(o["rect"].y0 for o in up)
            c["objs"] += sorted(labels, key=lambda o: (o["rect"].y0, o["rect"].x0))

    # one-line headings printed between a table caption and its table ("Whole-brain MERFISH") lead the table
    for c in items:
        if c.get("kind") != "table" or not c.get("objs"):
            continue
        first = min((o for o in c["objs"] if o["page"] == c["page"]), key=lambda o: o["rect"].y0, default=None)
        if first is None:
            continue
        lead = [it for it in items if it["page"] == c["page"] and it["cls"] in ("section-header", "text") and not it.get("caption")
                and len(it["lines"]) == 1 and it["rect"].y0 >= c["rect"].y1 - 2 and it["rect"].y1 <= first["rect"].y0 + 2
                # in the table's column: a heading of the next column's text at the same height is not part of it
                and min(it["rect"].x1, first["rect"].x1) - max(it["rect"].x0, first["rect"].x0) >= 0.5 * it["rect"].width]
        for it in lead:
            it["owned"] = True
        c["lead"] = [it["lines"][0] for it in sorted(lead, key=lambda it: it["rect"].y0)]

    # an uncaptioned table on the page after a captioned one, with no heading or caption between them, continues it
    last_cap = None
    for it in items:
        if it.get("owned") and it["cls"] != "table":
            continue
        if it.get("kind") == "table":
            last_cap = it
        elif it["cls"] == "section-header" or it.get("caption"):
            last_cap = None
        elif it["cls"] == "table" and not it.get("owned") and last_cap and last_cap.get("objs"):
            if it["page"] - last_cap["objs"][-1]["page"] in (0, 1):
                last_cap["objs"].append(it)
                it["owned"] = it["continued"] = True

    # rows of a table the layout model read as paragraphs: blocks side by side (columns) printed between two parts of
    # the same table, below the first part
    for c in items:
        objs = c.get("objs") or []
        for a, b in zip(objs, objs[1:]):
            mid = [o for o in items[_index(items, a) + 1:_index(items, b)] if not o.get("owned")]
            if not mid or any(o["cls"] not in ("text", "list-item") or o["page"] != a["page"]
                              or o["rect"].y0 < a["rect"].y1 - 2 for o in mid):
                continue
            if min(o["rect"].x0 for o in mid) < a["rect"].x0 - 5 or max(o["rect"].x1 for o in mid) > a["rect"].x1 + 30:
                continue
            if any(p is not q and p["rect"].y0 < q["rect"].y1 and q["rect"].y0 < p["rect"].y1
                   and abs(p["rect"].x0 - q["rect"].x0) > 20 for p in mid for q in mid):
                a["absorbed"] = mid
                for o in mid:
                    o["owned"] = True

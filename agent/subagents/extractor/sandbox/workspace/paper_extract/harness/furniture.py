"""Page furniture: the closed set of printed lines that are not paper content.

validate.py leaves these lines out of the text accounting, and the PDF route's writer can leave them out of paper.md
by the same rules. Each reads the page's own text lines (page_input) and calls read(), so each decides from what it
reads itself. A line is in the top or bottom band when its whole box lies in the top or bottom BAND of the page height.

1. page number: a band line that is only the page's printed number, where its segment prints it. A segment is one
   band line (whitespace collapsed, case ignored, one printed number masked: "#", "041207-#", "page # of 22")
   printed at one height (both edges within Y_TOL) with number = page + offset, on at least SEGMENT_MIN pages and
   on half the pages of its run or more. A page that prints one such line more than COPIES_MAX times in a band gives
   none of those copies to this rule. At most MAX_SEGMENTS per paper, so a supplement that numbers its pages from 1
   again is a second segment. A page outside every segment has no printed number.
2. running head or foot: a band line printed again at the same height (both edges within Y_TOL) in the same band, on
   at least 2 pages and a quarter of the paper's pages. Lines are compared case-insensitively with whitespace
   collapsed, and with the page's printed number masked or kept at each place it appears as a whole digit run
   ("041207-3" and "page 3 of 15" repeat; "12 MARCH 2021" on page 12 still matches the other pages' date).
3. arXiv stamp: the arXiv identifier and version, a category from arXiv's list (ARXIV_CATEGORIES) and a date (day,
   month as Jan to Dec, year), alone on a line in the left or right SIDE margin.
4. repeated table header: the topmost rows of a page (REPEAT_ROWS at most), at least REPEAT_MIN lines with nothing above them but other
   furniture and at least one row of two or more lines (cells side by side), that the page before prints with the
   same text (runs of whitespace as one space) at the same x positions and the same spacing, every line matched,
   where the copy on the page before opens a table: the nearest table caption above it (TABLE_CAPTION: "Table 3.",
   "Supplementary Table 5:", "Table S1 Japan") with no row of two or more lines between them. Or the
   copy is a repeated header itself, when a table runs on over several pages. That is a table that continues on the
   next page and prints its header again; a body row printed again (a "Total" row) has the header row between it and
   the caption. The copy on the page before stays paper text.

A page number or running line also has nothing but other furniture nearer the page edge: no text line, drawn
path or image whose vertical centre lies nearer the edge than the line's own centre, by more than CENTRE_TOL of the
line's height (a table's top rule, a figure's frame, a line whose box overlaps it from above). That keeps out a table
header, or a figure label printed at the same height at the top of several pages. Nothing else is furniture, whatever the
layout model calls it. Known limits: a line that opens enough pages at the same height with nothing above it is
furniture by rule 2 even when it is paper text printed again; lines that open a page as the page before prints them,
at the same x and spacing, are furniture by rule 4 even when they are not a table header.
"""
import heapq
import math
import re
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict

from pdftext import page_size, text_dict

BAND = 0.14          # top and bottom bands, as a fraction of the page height
SIDE = 0.14          # left and right margins (the arXiv stamp), as a fraction of the page width
Y_TOL = 0.006        # same height: both edges within this fraction of the page height
RUN_SHARE = 4        # a running line repeats on at least 2 pages and 1/RUN_SHARE of the paper's pages
SEGMENT_MIN = 3      # numbered pages a page-number segment needs (fewer in a paper of fewer pages, never under 2)
MAX_SEGMENTS = 3
COPIES_MAX = 8       # copies of one numbered band line on one page that can be its page number (a page prints it once)
REPEAT_MIN = 2       # lines in a repeated header block
REPEAT_ROWS = 10     # rows in a repeated header block at most: the rows past them stay paper text
X_TOL = 0.5          # points: the same x position (rule 4)
ROW_TOL = 1.0        # points: one row; and the one vertical shift between a header and its copy (rule 4)
CENTRE_TOL = 0.25    # nothing beyond: a centre nearer the edge by more than this share of the line's height
# a table caption's label: "Table 3", "TABLE II", "Supplementary Table 5", then ".", ":" or "|", the end of the line, or
# a word that starts with a capital ("Table S1 Japan, ..."); "Table 1 lists ..." and "Table 1, left," are sentences
TABLE_CAPTION = re.compile(r"\s*(?i:(?:supplementary\s+)?table\s+(?:[a-z]?\d+|[ivxlc]+))(?:\s*[.:|]|\s*$|\s+[A-Z])")
# arXiv's category ids, as its category taxonomy lists them (https://arxiv.org/category_taxonomy, read 2026-12-11). The
# stamp prints the paper's primary category. Codes the taxonomy does not list (astro-ph alone, which older stamps
# print) are not in it, so such a stamp stays paper text.
ARXIV_CATEGORIES = frozenset(
    [f"cs.{c}" for c in "AI AR CC CE CG CL CR CV CY DB DC DL DM DS ET FL GL GR GT HC IR IT LG LO MA MM MS NA NE NI OH "
                        "OS PF PL RO SC SD SE SI SY".split()]
    + [f"econ.{c}" for c in "EM GN TH".split()]
    + [f"eess.{c}" for c in "AS IV SP SY".split()]
    + [f"math.{c}" for c in "AC AG AP AT CA CO CT CV DG DS FA GM GN GR GT HO IT KT LO MG MP NA NT OA OC PR QA RA RT "
                            "SG SP ST".split()]
    + [f"astro-ph.{c}" for c in "CO EP GA HE IM SR".split()]
    + [f"cond-mat.{c}" for c in "dis-nn mes-hall mtrl-sci other quant-gas soft stat-mech str-el supr-con".split()]
    + "gr-qc hep-ex hep-lat hep-ph hep-th math-ph nucl-ex nucl-th quant-ph".split()
    + [f"nlin.{c}" for c in "AO CD CG PS SI".split()]
    + [f"physics.{c}" for c in "acc-ph ao-ph app-ph atm-clus atom-ph bio-ph chem-ph class-ph comp-ph data-an ed-ph "
                               "flu-dyn gen-ph geo-ph hist-ph ins-det med-ph optics plasm-ph pop-ph soc-ph "
                               "space-ph".split()]
    + [f"q-bio.{c}" for c in "BM CB GN MN NC OT PE QM SC TO".split()]
    + [f"q-fin.{c}" for c in "CP EC GN MF PM PR RM ST TR".split()]
    + [f"stat.{c}" for c in "AP CO ME ML OT TH".split()])
MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
# the stamp: identifier and version, [category], day month year, and nothing else on the line
STAMP = re.compile(r"arXiv:(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*/\d{7})v\d+\s*\[(?P<cat>[A-Za-z.-]{2,20})\]\s*"
                   r"(?:[1-9]|[12]\d|3[01])\s+(?:" + "|".join(MONTHS) + r")\s+(?:19|20)\d\d")
PAGE_NUMBER, RUNNING, ARXIV, REPEAT = "page number", "running head", "arXiv stamp", "repeated table header"


def _band(box, h):
    if box[3] <= BAND * h:
        return "top"
    if box[1] >= (1 - BAND) * h:
        return "bottom"
    return None


def _edges(box, h, band):
    """A line's outer and inner edge, as fractions of the page height (top band: top, bottom; bottom band: bottom,
    top)."""
    return (box[1] / h, box[3] / h) if band == "top" else (box[3] / h, box[1] / h)


def _same(e, f):
    return abs(e[0] - f[0]) <= Y_TOL and abs(e[1] - f[1]) <= Y_TOL


# grid cells for finding what lies within Y_TOL: a little wider than Y_TOL, so two edges within Y_TOL fall in the same
# cell or neighbouring ones whatever the rounding
_CELL = Y_TOL * 1.001


def _cell(e):
    return math.floor(e[0] / _CELL), math.floor(e[1] / _CELL)


def _around(c):
    return [(c[0] + i, c[1] + j) for i in (-1, 0, 1) for j in (-1, 0, 1)]


def _norm(text):
    return " ".join(text.split()).lower()


# a printed number: 1-4 digits, no leading zero, not part of a longer number or a decimal ("90.4", "6,094")
_RUN = re.compile(r"(?<!\d)(?<!\d[.,])[1-9]\d{0,3}(?!\d)(?![.,]\d)")


def _places(hits):
    """hits [(edges, page index, line index)] split into places, taken in turn: the next place is centred on the hit
    with the most hits not yet placed within Y_TOL (both edges) of it, the first in hits' order among hits with as
    many, and holds those hits. Returns [(the centre's edges, members in hits' order)].

    Hits with the same edges are counted together. Each edges' heap entry holds a number at least its count: first
    the hits not yet placed in the grid cells around it, then, once popped, its count taken again. A popped entry
    whose count, taken again, still comes before every other entry (more hits, or as many and an earlier first hit)
    is the next centre; otherwise it goes back with that count. So the count is taken only for the edges that might
    be next, and a crowd of hits within Y_TOL of each other is placed after one count."""
    at = {}                             # edges -> indices of its hits, in order
    for i, h in enumerate(hits):
        at.setdefault(h[0], []).append(i)
    grid, total = defaultdict(set), Counter()       # cell -> edges not yet placed in it, and their hits
    for e, ix in at.items():
        grid[_cell(e)].add(e)
        total[_cell(e)] += len(ix)
    heap = [(-sum(total[c] for c in _around(_cell(e))), at[e][0], e) for e in at]
    heapq.heapify(heap)
    out = []
    while heap:
        _, first, e = heapq.heappop(heap)
        if e not in grid[_cell(e)]:
            continue                    # placed already
        near = [f for c in _around(_cell(e)) for f in grid.get(c, ()) if _same(e, f)]
        n = sum(len(at[f]) for f in near)
        while heap and heap[0][2] not in grid[_cell(heap[0][2])]:
            heapq.heappop(heap)
        if heap and (-n, first) > heap[0][:2]:
            heapq.heappush(heap, (-n, first, e))
            continue
        for f in near:
            grid[_cell(f)].discard(f)
            total[_cell(f)] -= len(at[f])
        out.append((e, [hits[i] for i in sorted(i for f in near for i in at[f])]))
    return out


def page_numbers(pages):
    """Rule 1's segments. Returns (numbers, segments): per page its printed number or None, and per segment
    (offset, first page index, last page index, numbered pages, [(band, masked line, edges)] where it prints them).

    A segment is one line (whitespace collapsed, lower case, one printed number masked: a bare "#", "061102-#",
    "page # of 22") printed at one place (band and both edges within Y_TOL) with number = page + offset, on at least
    SEGMENT_MIN pages and on at least half the pages of its run, no page in between printing that line there with a
    number that does not fit. Two offsets for the same pages, equally supported, give neither."""
    hits = defaultdict(list)            # (band, offset, masked line) -> [(edges, page index, line index)]
    for pi, pg in enumerate(pages):
        for li, (text, box) in enumerate(pg["lines"]):
            band = _band(box, pg["height"])
            if not band:
                continue
            t, e = _norm(text), _edges(box, pg["height"], band)
            for m in _RUN.finditer(t):
                hits[(band, int(m.group(0)) - pg["page"], t[:m.start()] + "#" + t[m.end():])].append((e, pi, li))
    # a page that prints one numbered line more than COPIES_MAX times in a band numbers no page with it: none of those
    # copies is a candidate, and each breaks that line's runs as a number that does not fit would
    crowded = set()
    for g, hs in hits.items():
        crowded |= {(g, pi) for pi, n in Counter(pi for _, pi, _ in hs).items() if n > COPIES_MAX}
    by_line = defaultdict(lambda: defaultdict(list))    # (band, masked line) -> grid cell -> [(page, edges, offset, crowded)]
    for (band, d, key), hs in hits.items():
        for e, pi, _ in hs:
            by_line[(band, key)][_cell(e)].append((pi, e, d, ((band, d, key), pi) in crowded))
    for g in hits:
        hits[g] = [h for h in hits[g] if (g, h[1]) not in crowded]
    for cells in by_line.values():
        for c in cells:
            cells[c].sort(key=lambda x: x[0])
            cells[c] = ([x[0] for x in cells[c]], cells[c])
    need = max(2, min(SEGMENT_MIN, len(pages)))
    segs = []
    for (band, d, key), hs in hits.items():
        if len({pi for _, pi, _ in hs}) < need:     # an empty list included
            continue                    # no place in it can number enough pages
        for centre, members in _places(hs):
            numbered = sorted({pi for _, pi, _ in members})
            if len(numbered) < need:
                continue
            near = [by_line[(band, key)][c] for c in _around(_cell(centre)) if c in by_line[(band, key)]]

            def breaks(a, b):           # a page between a and b prints this line here with a number that does not fit
                for qs, xs in near:
                    for k in range(bisect_right(qs, a), bisect_left(qs, b)):
                        if (xs[k][2] != d or xs[k][3]) and _same(xs[k][1], centre):
                            return True
                return False
            runs, run = [], [numbered[0]]
            for a, b in zip(numbered, numbered[1:]):
                if breaks(a, b):
                    runs.append(run)
                    run = []
                run.append(b)
            runs.append(run)
            for r in runs:
                if len(r) >= need and 2 * len(r) >= r[-1] - r[0] + 1:
                    segs.append((d, r[0], r[-1], len(r), [(band, key, centre)]))
    segs.sort(key=lambda s: (-s[3], s[1]))
    over = lambda s, k: s[1] <= k[2] and k[1] <= s[2]
    kept = []
    for s in segs:
        if any(k is not s and k[0] != s[0] and k[3] == s[3] and over(s, k) for k in segs):
            continue                    # a tie: neither offset
        if any(k[0] != s[0] and over(s, k) for k in kept):
            continue
        same = next((i for i, k in enumerate(kept) if k[0] == s[0] and over(s, k)), None)
        if same is None:
            kept.append(s)
        else:                           # the same numbering printed at a second place (alternating corners)
            k = kept[same]
            kept[same] = (k[0], min(k[1], s[1]), max(k[2], s[2]), k[3], k[4] + s[4])
    kept = kept[:MAX_SEGMENTS]
    numbers = [None] * len(pages)
    for d, a, b, n, _ in kept:
        for pi in range(a, b + 1):      # at least 1: a segment's first page prints a number, and the pages ascend
            numbers[pi] = pages[pi]["page"] + d
    return numbers, kept


def _variants(text, number):
    """The line's comparison keys: whitespace collapsed, lower case, and the page's printed number masked or kept at
    each place it appears as a printed number (all places or none past three)."""
    t = _norm(text)
    at = [m for m in _RUN.finditer(t)] if number is not None else []
    at = [m for m in at if int(m.group(0)) == number]
    if not at:
        return {t}
    choices = [0, (1 << len(at)) - 1] if len(at) > 3 else range(1 << len(at))
    out = set()
    for bits in choices:
        parts, pos = [], 0
        for i, m in enumerate(at):
            if bits >> i & 1:
                parts += [t[pos:m.start()], "#"]
                pos = m.end()
        out.add("".join(parts) + t[pos:])
    return out


def page_input(page, number, td=None):
    """read()'s entry for a PyMuPDF page (1-based number): every text line as pdftext.text_dict gives it (td, if the
    caller has it already), spans joined, in block and line order, and the rectangles PyMuPDF's bbox log gives for
    the page's drawn paths, shadings and images."""
    td = td or text_dict(page)
    lines = [("".join(s["text"] for s in l["spans"]), tuple(l["bbox"]))
             for b in td["blocks"] if b["type"] == 0 for l in b["lines"]]
    obstacles = [tuple(r) for kind, r in page.get_bboxlog()
                 if not kind.endswith("-text") and not kind.startswith(("clip", "ignore"))]
    w, h = page_size(td)          # the unrotated page, as the boxes are
    return {"page": number, "width": w, "height": h, "lines": lines, "obstacles": obstacles}


def read(pages):
    """pages: [{"page": 1-based number, "width": w, "height": h, "lines": [(text, (x0, y0, x1, y1)), ...],
    "obstacles": [(x0, y0, x1, y1), ...] (optional: drawings and images)}], every text line of each page.
    Returns, per page in the same order, one entry per line: None (body text) or the reason it is furniture."""
    numbers, segs = page_numbers(pages)
    place = defaultdict(list)            # page index -> [(band, masked line, edges)] where its segment prints numbers
    for d, a, b, n, where in segs:
        for pi in range(a, b + 1):
            place[pi] += where
    run_min = max(2, math.ceil(len(pages) / RUN_SHARE))
    out = [[None] * len(pg["lines"]) for pg in pages]
    cand = {}                            # (page index, line index) -> reason, before the outer-edge test
    groups = defaultdict(list)           # (band, key) -> [(edges, page index, line index)]
    keys = {}                            # (page index, line index) -> (band, edges, its keys)
    for pi, pg in enumerate(pages):
        h, w, number = pg["height"], pg["width"], numbers[pi]
        for li, (text, box) in enumerate(pg["lines"]):
            t = " ".join(text.split())
            st = STAMP.fullmatch(t)
            if (box[2] <= SIDE * w or box[0] >= (1 - SIDE) * w) and st and st.group("cat") in ARXIV_CATEGORIES:
                out[pi][li] = ARXIV
                continue
            band = _band(box, h)
            if not band or not t:
                continue
            e = _edges(box, h, band)
            if number is not None and t == str(number) and any(pb == band and k == "#" and _same(c, e)
                                                               for pb, k, c in place[pi]):
                cand[(pi, li)] = PAGE_NUMBER
                continue
            keys[(pi, li)] = (band, e, _variants(t, number))
            for k in keys[(pi, li)][2]:
                groups[(band, k)].append((e, pi, li))
    for (band, key), hs in groups.items():
        # each line joins the first place whose first line is within Y_TOL of it, or opens a new place. Two places'
        # first lines are never within Y_TOL, so only a few lie in the cells around a line.
        places, grid = [], defaultdict(list)
        for e, pi, li in sorted(hs):
            k = min((k for c in _around(_cell(e)) for k in grid.get(c, ()) if _same(places[k][0], e)), default=None)
            if k is None:
                grid[_cell(e)].append(len(places))
                places.append((e, [(pi, li)]))
            else:
                places[k][1].append((pi, li))
        for e, members in places:
            if len({pi for pi, _ in members}) >= run_min:
                for pi, li in members:
                    cand[(pi, li)] = RUNNING
    # nothing but furniture nearer the page edge than a candidate, outermost first (see _beyond_clear)
    by_page = defaultdict(dict)
    for (pi, li), why in cand.items():
        by_page[pi][li] = why
    for pi, mine in by_page.items():
        for li in _beyond_clear(pages[pi], mine, out[pi]):
            out[pi][li] = mine[li]
    for pi in range(1, len(pages)):
        for li in _repeated_rows(pages[pi - 1], out[pi - 1], pages[pi], out[pi]):
            out[pi][li] = REPEAT
    return out


def _beyond_clear(pg, mine, out):
    """The candidates (line index -> reason) of one page with nothing but other furniture nearer the page edge: no
    text line, drawn path or image whose vertical centre lies nearer the edge (the top edge for a top-band line, the
    bottom edge for a bottom-band one) than the candidate's centre, by more than CENTRE_TOL of the candidate's
    height. A line that overlaps the candidate from above, or a rule drawn through the top of its box, is nearer;
    a line set beside it on the same baseline, in another size, is not. Each band is walked from its edge inwards,
    so a candidate is decided after everything nearer the edge than it."""
    h, w, lines = pg["height"], pg["width"], pg["lines"]
    # drawings clipped to the page: a path with no bounds (PyMuPDF gives it an infinite box) covers the whole page
    drawn = [(max(b[0], 0), max(b[1], 0), min(b[2], w), min(b[3], h)) for b in pg.get("obstacles") or ()]
    drawn = [b for b in drawn if b[0] <= b[2] and b[1] <= b[3]]
    kept = set()
    for band in ("top", "bottom"):
        dist = (lambda b: (b[1] + b[3]) / 2) if band == "top" else (lambda b: h - (b[1] + b[3]) / 2)
        items = [(dist(b), 1, None) for b in drawn]
        for li, (t, b) in enumerate(lines):
            if not t.strip() or out[li] == ARXIV:
                continue
            items.append((dist(b), 0, li))
        items.sort(key=lambda it: (it[0], it[1]))
        nearest = math.inf        # the distance of the nearest line or object that is not furniture
        for d, _, li in items:
            if li is not None and li in mine and _band(lines[li][1], h) == band:
                b = lines[li][1]
                if nearest < d - CENTRE_TOL * (b[3] - b[1]):
                    nearest = min(nearest, d)
                else:
                    kept.add(li)
            elif li is None or li not in kept:
                nearest = min(nearest, d)
    return kept


def _rows(lines):
    """(y0, x0, ...) tuples sorted by y0, x0, grouped into rows: a line within ROW_TOL of its row's first line's y0
    joins that row."""
    rows = []
    for line in lines:
        if rows and line[0] - rows[-1][0][0] <= ROW_TOL:
            rows[-1].append(line)
        else:
            rows.append([line])
    return rows


def _table_tops(prev, prev_out):
    """A test of whether a line at height cy on prev opens a table: a table caption line on prev lies above it, and
    between the nearest such caption and cy no row holds two lines or more (a caption's further lines, a one-line
    subtitle or a lone header line may lie between; a table row may not). The lines between are one a row exactly
    when no two of them, in order, start within ROW_TOL of each other; a running count of such pairs answers each
    cy in one look."""
    caps = sorted(box[1] for k, (text, box) in enumerate(prev["lines"])
                  if prev_out[k] is None and TABLE_CAPTION.match(text))
    ys = [y for y, _ in sorted((box[1], box[0]) for k, (text, box) in enumerate(prev["lines"])
                               if prev_out[k] is None and text.strip())]
    close = [0]                         # close[i]: pairs (j, j + 1) with j < i that start within ROW_TOL
    for a, b in zip(ys, ys[1:]):
        close.append(close[-1] + (b - a <= ROW_TOL))

    def opens(cy):
        k = bisect_left(caps, cy - ROW_TOL)
        if not k:
            return False
        lo, hi = bisect_right(ys, caps[k - 1] + ROW_TOL), bisect_left(ys, cy - ROW_TOL)
        return hi - lo < 2 or close[hi - 1] == close[lo]
    return opens


def _repeated_rows(prev, prev_out, cur, cur_out):
    """Rule 4: the lines of cur's topmost rows (not furniture) that prev prints with the same text (runs of whitespace
    taken as one space), the same x and the same spacing: one block of at least REPEAT_MIN lines, every line of it
    matched, holding a row of two or more lines. The copies on prev must be paper text or a repeated header themselves, and the block's first copy must
    open a table on prev (_table_tops) or be a repeated header. Only the first REPEAT_ROWS rows are compared."""
    body = sorted((box[1], box[0], li, " ".join(text.split()))
                  for li, (text, box) in enumerate(cur["lines"]) if cur_out[li] is None and text.strip())
    if len(body) < REPEAT_MIN:
        return []
    copies = defaultdict(list)          # text -> [(x0, y0)] of prev's lines that are paper text or a repeated header
    at = defaultdict(list)              # (text, x cell, y cell) -> the same, by position
    xc, yc = X_TOL * 1.001, ROW_TOL * 1.001
    for k, (text, box) in enumerate(prev["lines"]):
        if prev_out[k] in (None, REPEAT) and text.strip():
            t = " ".join(text.split())
            copies[t].append((box[0], box[1]))
            at[(t, math.floor(box[0] / xc), math.floor(box[1] / yc))].append((box[0], box[1]))

    def copied(t, x, y):                # prev prints t within X_TOL of x and ROW_TOL of y
        i, j = math.floor(x / xc), math.floor(y / yc)
        return any(abs(cx2 - x) <= X_TOL and abs(y - cy2) <= ROW_TOL
                   for a in (i - 1, i, i + 1) for b in (j - 1, j, j + 1) for cx2, cy2 in at.get((t, a, b), ()))
    repeated = {(round(box[0], 1), round(box[1], 1)) for k, (_, box) in enumerate(prev["lines"]) if prev_out[k] == REPEAT}
    opens = _table_tops(prev, prev_out)
    rows = _rows(body)[:REPEAT_ROWS]
    y0, x0, _, t = rows[0][0]
    best = []
    for cx, cy in copies.get(t, ()):
        if abs(cx - x0) > X_TOL or not ((round(cx, 1), round(cy, 1)) in repeated or opens(cy)):
            continue
        dy, block, cells = y0 - cy, [], False
        for row in rows:
            if not all(copied(t2, x, y - dy) for y, x, _, t2 in row):
                break
            block += [li for _, _, li, _ in row]
            cells = cells or len(row) >= 2
        # a table's header: at least one row of two or more cells side by side (a passage of prose is one line a row)
        if cells and len(block) > len(best):
            best = block
    return best if len(best) >= REPEAT_MIN else []

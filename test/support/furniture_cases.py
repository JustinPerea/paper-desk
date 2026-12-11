"""Cases for test/verifier-references.test.ts: what furniture.read() calls page furniture on synthetic pages. Prints
JSON {case: [[page, line text, reason or null], ...]} for the lines each case asks about, and the page numbers for
the cases that check rule 1's segments. Usage: python3 furniture_cases.py <harness dir>

Pages are US Letter (612 x 792 pt). Text lines are (text, (x0, y0, x1, y1)); x1 is estimated from the text.
"""
import json
import sys

sys.path.insert(0, sys.argv[1])
import furniture  # noqa: E402

W, H = 612.0, 792.0


def ln(text, x0, y0, h=10.0, x1=None):
    return (text, (x0, y0, x1 if x1 is not None else x0 + 5.0 * max(len(text), 1), y0 + h))


def body(n):
    """A few body lines in the middle of page n, different on every page."""
    return [ln(f"Body text of page {n}, line {k}, about widgets and their ranking.", 72, 200 + 14 * k) for k in range(6)]


def pages(n, extra, obstacles=None):
    """n pages of body text plus extra(page number) lines; obstacles(page number) drawn rectangles."""
    return [{"page": p, "width": W, "height": H, "lines": body(p) + extra(p),
             "obstacles": obstacles(p) if obstacles else []} for p in range(1, n + 1)]


def foot(p, text=None, y=745.0):
    t = str(p) if text is None else text
    return ln(t, 306 - 2.5 * len(t), y)


def reasons(pgs, want=lambda t: True, page=None):
    """[page, text, reason] for the lines of pgs (of one page, if given) that are not body text and that want."""
    out = furniture.read(pgs)
    return [[pg["page"], t, r] for pg, rs in zip(pgs, out) for (t, _), r in zip(pg["lines"], rs)
            if not t.startswith("Body text") and want(t) and page in (None, pg["page"])]


C = {}

# 1. page numbers: every page prints its number at the foot
C["page numbers at the foot"] = reasons(pages(12, lambda p: [foot(p)]))

# a supplement numbers its pages from 1 again: two segments, both excluded
sup = pages(12, lambda p: [foot(p if p <= 8 else p - 8)])
C["a supplement numbered from 1 again"] = reasons(sup)
nums, segs = furniture.page_numbers(sup)
C["a supplement numbered from 1 again: numbers"] = nums
C["a supplement numbered from 1 again: offsets"] = [s[0] for s in segs]

# a three-page paper whose numbers print a few points higher or lower on each page: the place centred on the middle
# height holds all three
C["page numbers a few points apart: numbers"] = furniture.page_numbers(
    pages(3, lambda p: [ln(str(p), 300, {1: 746.1, 2: 742.8, 3: 740.8}[p])]))[0]

# four pages whose numbers print at four heights: the heights of pages 1 and 2 each have three of the numbers within
# reach, and the place is centred on page 1's, the first printed
C["page numbers with two equally good centres: numbers"] = furniture.page_numbers(
    pages(4, lambda p: [ln(str(p), 300, {1: 745.9, 2: 748.7, 3: 742.5, 4: 751.7}[p])]))[0]

# figure ticks 1, 2, 3 on three consecutive pages, each at its own height: not a segment, not page numbers
C["figure ticks 1, 2, 3 at different heights"] = reasons(pages(9, lambda p: [ln(str(p - 3), 200, {4: 700, 5: 716, 6: 732}[p])] if p in (4, 5, 6) else []))
C["figure ticks 1, 2, 3 at different heights: numbers"] = furniture.page_numbers(
    pages(9, lambda p: [ln(str(p - 3), 200, {4: 700, 5: 716, 6: 732}[p])] if p in (4, 5, 6) else []))[0]

# an offset of -1 (the title page unnumbered): no page is number 0
C["offset -1: numbers"] = furniture.page_numbers(pages(10, lambda p: [foot(p - 1)] if p > 1 else []))[0]

# a number inside a decimal is no printed page number
C["table values 90.4, 91.2, 92.7 at one height: numbers"] = furniture.page_numbers(
    pages(9, lambda p: [ln(f"{84 + p}.{p % 7}", 300, 100)] if p in (6, 7, 8) else []))[0]

# two figure ticks 1, 2 at one height on two consecutive pages of nine: too few pages for a segment
C["figure ticks 1, 2 at one height on two pages: numbers"] = furniture.page_numbers(
    pages(9, lambda p: [ln(str(p - 3), 200, 700)] if p in (4, 5) else []))[0]

# page numbers printed on pages 1, 5 and 9 only: fewer than half the pages of their run
C["page numbers on pages 1, 5 and 9: numbers"] = furniture.page_numbers(pages(9, lambda p: [foot(p)] if p in (1, 5, 9) else []))[0]

# values 3.6, 3.7, 3.8 and 6.5, 7.5, 8.5 on pages 6 to 8: neither the digit after the point nor the one before it is a
# printed number
C["table values 3.6, 3.7, 3.8 at one height: numbers"] = furniture.page_numbers(
    pages(9, lambda p: [ln(f"3.{p}", 300, 100)] if p in (6, 7, 8) else []))[0]
C["table values 6.5, 7.5, 8.5 at one height: numbers"] = furniture.page_numbers(
    pages(9, lambda p: [ln(f"{p}.5", 300, 100)] if p in (6, 7, 8) else []))[0]

# pages 3 to 5 print their number at the foot and the number after it at the top: two offsets equally supported
C["two numberings on the same pages: numbers"] = furniture.page_numbers(
    pages(9, lambda p: [foot(p), ln(str(p + 1), 300, 40)] if p in (3, 4, 5) else []))[0]

# page 7 prints "Table 7" at the page number's height, and page 8 a bare 8 higher in the bottom band
C["the page's number in other band lines"] = reasons(
    pages(12, lambda p: [foot(p)] + ([ln("Table 7", 72, 745.0)] if p == 7 else [ln("8", 200, 700)] if p == 8 else [])),
    lambda t: t in ("7", "8", "Table 7"))
# a running foot that holds the page's number, and on page 7 the bare number beside it at its height
C["a bare number beside a running foot that holds it"] = reasons(
    pages(12, lambda p: [ln(f"041207-{p}", 280, 745)] + ([ln("7", 500, 745)] if p == 7 else [])), page=7)

# page 5 of 9 prints its number ten times along the foot: none of them is a page number, and page 5 has none
crowd = pages(9, lambda p: [foot(p)] + ([ln("5", 80 + 50 * i, 745.0) for i in range(9)] if p == 5 else []))
C["a page that prints its number ten times at the foot"] = reasons(crowd, page=5)
C["a page that prints its number ten times at the foot: numbers"] = furniture.page_numbers(crowd)[0]

# 2. running feet with the page number inside them
C["041207-N feet"] = reasons(pages(12, lambda p: [ln(f"041207-{p}", 280, 745)]))
C["page N of 15"] = reasons(pages(15, lambda p: [ln(f"Widget Journal, page {p} of 15", 400, 745)]))
# the page's number also printed as part of the date: page 12 still matches the other pages' date
C["a date that holds page 12's number"] = reasons(pages(14, lambda p: [ln("12 MARCH 2021", 440, 40), foot(p)]),
                                                     lambda t: "MARCH" in t)

# a numeric table row in the bottom band, on 2 of 12 pages: fewer than a quarter of the pages
C["a table row repeated on 2 of 12 pages"] = reasons(pages(12, lambda p: [foot(p)] + ([ln("0.91 0.88 0.93", 200, 700)] if p in (3, 7) else [])),
                                                     lambda t: t.startswith("0.91"))
# the same row on 6 pages, with its table's bottom rule drawn under it
C["a table row repeated on 6 pages above its table's rule"] = reasons(
    pages(12, lambda p: [foot(p)] + ([ln("0.91 0.88 0.93", 200, 700)] if p % 2 else []),
          lambda p: [(190, 713, 420, 714)] if p % 2 else []), lambda t: t.startswith("0.91"))

# body lines at the top of one page: an equation, a heading
C["an equation line at the top of a page"] = reasons(pages(28, lambda p: [foot(p)] + ([ln("N = 4 groups x 5 rounds x 20 widgets (2)", 150, 98)] if p == 9 else [])),
                                                    lambda t: t.startswith("N ="))
C["a heading at the top of a page"] = reasons(pages(33, lambda p: [foot(p)] + ([ln("B.3.2 Sorting rules", 72, 74)] if p == 13 else [])),
                                              lambda t: t.startswith("B.3.2"))

# the title on page 1 starts at the head's height but is set taller: it stays paper text
TITLE_HEAD = "WidgetRank: Stable Ordering of Widget Lists"
C["the title at the running head's height"] = reasons(pages(28, lambda p: [foot(p)] + (
    [ln("WidgetRank: Stable Ordering of Widget", 62, 56.0, h=34.0, x1=496)] if p == 1 else [ln(TITLE_HEAD, 172, 53.3, h=11.0, x1=423)])),
    lambda t: t.startswith("WidgetRank"))

# a figure label at the same place on 2 of 30 pages; the running head on every page
C["a figure label on 2 of 30 pages"] = reasons(pages(30, lambda p: [ln("Widget Ordering in Practice", 250, 40), foot(p)] + ([ln("N", 300, 100)] if p in (8, 11) else [])),
                                               lambda t: t in ("N", "Widget Ordering in Practice"))

# a section's own head on 8 of 40 pages: fewer than a quarter, so it stays paper text
C["a section head on 8 of 40 pages"] = reasons(pages(40, lambda p: [ln("Widget Ranking", 72, 40), foot(p)] + ([ln("Appendix B: Proofs", 400, 40)] if 31 <= p <= 38 else [])),
                                               lambda t: t.startswith("Appendix"))

# nothing beyond: a table header under a drawn rule at the top of 6 pages; a banner above page 1's head
C["a table header under its top rule"] = reasons(pages(12, lambda p: [foot(p)] + ([ln("Method Score Rank", 150, 60)] if p % 2 else []),
                                                       lambda p: [(140, 55, 450, 56)] if p % 2 else []),
                                                 lambda t: t.startswith("Method"))
C["a head under a banner on page 1"] = reasons(pages(12, lambda p: [ln("Widget Letters", 250, 40), foot(p)] + ([ln("Chosen for a Widget Feature", 230, 20)] if p == 1 else [])),
                                               lambda t: t in ("Widget Letters", "Chosen for a Widget Feature"))

# nothing beyond, by vertical centre: a line on pages 2 and 3 of 6 with another line just above it whose box overlaps
# its own by 1.8 pt; the same line with a rule drawn across the top of its box; a head with a one-off line beside it
# on the same baseline, set larger
REPEATED = "The widget survey asked each volunteer twice."
C["a line under another that overlaps it"] = reasons(pages(6, lambda p: [foot(p)] + (
    [ln({2: "Volunteers sorted the first lists.", 3: "Each merge was counted by hand."}[p], 72, 60.0, h=11.8),
     ln(REPEATED, 72, 70.0, h=11.8)] if p in (2, 3) else [])),
    lambda t: t == REPEATED)
C["a line with a rule drawn across the top of its box"] = reasons(pages(6, lambda p: [foot(p)] + (
    [ln(REPEATED, 72, 70.0, h=11.8)] if p in (2, 3) else []), lambda p: [(72, 70.5, 300, 71.0)] if p in (2, 3) else []),
    lambda t: t == REPEATED)
C["a head with a larger line beside it on page 1"] = reasons(pages(12, lambda p: [ln("Widget Letters", 250, 40), foot(p)] + (
    [ln("Preprint", 450, 38.0, h=12.0)] if p == 1 else [])), lambda t: t == "Widget Letters", page=1)

# 3. the arXiv stamp: alone in the left margin, and the same text set in a body line
STAMP = "arXiv:2611.99999v1 [cs.LG] 30 Nov 2026"
C["the arXiv stamp"] = reasons(pages(4, lambda p: [foot(p)] + ([(STAMP, (12, 250, 32, 600)), ln(STAMP, 100, 400),
                                                                 ("arXiv:2611.99999v1", (12, 620, 32, 700))] if p == 1 else [])),
                               lambda t: t.startswith("arXiv"))

# stamp forms, each alone in the left margin of page 1: categories on arXiv's list (lowercase after the dot included);
# a sentence, a code not on the list, a month that is no month
STAMPS = ["arXiv:2611.99999v1 [cond-mat.str-el] 30 Nov 2026", "arXiv:2611.99999v2 [physics.optics] 1 Dec 2026",
          "arXiv:2611.99999v1 [The treatment group lost 40 percent more weight than control] 30 Nov 2026",
          "arXiv:2611.99999v1 [cs.XX] 30 Nov 2026", "arXiv:2611.99999v1 [cs.LG] 30 Nev 2026"]
C["stamp forms"] = reasons(pages(4, lambda p: [foot(p)] + ([(t, (12, 60 + 140 * k, 32, 190 + 140 * k)) for k, t in enumerate(STAMPS)] if p == 1 else [])),
                           lambda t: t.startswith("arXiv"))

# line numbers in the left margin are not furniture (no paper in the corpus prints them)
C["a column of numbers in the left margin"] = reasons(pages(12, lambda p: [foot(p)] + ([ln(str(k), 40, 200 + 14 * k, x1=50) for k in range(1, 21)] if p == 5 else [])),
                                                      lambda t: t.isdigit(), page=5)

# alternating heads, each on half the pages
C["alternating heads"] = reasons(pages(6, lambda p: [ln("JOURN. W. S." if p % 2 else "VOL. 9, 1931", 250, 60), ln(str(40 + p), 100 if p % 2 else 500, 60)]),
                                 lambda t: not t.isdigit())

# 4. a table header row printed again at the top of the next page(s)
def table(p, caption=True, shift_cell=False):
    row = lambda y, dx=0: [ln("Method", 100, y), ln("Accuracy", 250 + dx, y), ln("F1", 350, y)]
    if p == 5:
        return ([ln("Table 2: Results on the widget benchmark.", 100, 480)] if caption else []) + row(500) + [ln("Ours 0.91 0.88", 100, 515)]
    if p in (6, 7):
        return row(90, 7 if (shift_cell and p == 6) else 0) + [ln(f"Base{p} 0.8{p} 0.7{p}", 100, 105)]
    return []
C["a table header repeated on the next two pages"] = reasons(pages(9, lambda p: [foot(p)] + table(p)),
                                                             lambda t: t in ("Method", "Accuracy", "F1"))
C["the same rows without a table caption"] = reasons(pages(9, lambda p: [foot(p)] + table(p, caption=False)),
                                                     lambda t: t in ("Method", "Accuracy", "F1"))
C["the same rows with one cell moved"] = reasons(pages(9, lambda p: [foot(p)] + table(p, shift_cell=True)),
                                                 lambda t: t in ("Method", "Accuracy", "F1"))

# a body row printed again at the top of the next page: the table's header row lies between it and the caption
def total(p):
    if p == 5:
        return ([ln("Table 2: Results on the widget benchmark.", 100, 480)] + [ln("Method", 100, 500), ln("Accuracy", 250, 500)]
                + [ln("Base 0.81", 100, 515), ln("Total", 100, 530), ln("0.91", 250, 530)])
    if p == 6:
        return [ln("Total", 100, 90), ln("0.91", 250, 90), ln("Ours 0.95", 100, 105)]
    return []
C["a body row printed again at the next page's top"] = reasons(pages(9, lambda p: [foot(p)] + total(p)),
                                                               lambda t: t in ("Total", "0.91"))
# one value line at the top of the next page, printed right under the caption on the page before
C["one line printed again at the next page's top"] = reasons(
    pages(9, lambda p: [foot(p)] + ([ln("Table 2: Widget counts.", 100, 480), ln("0.91", 250, 500), ln("Base 0.81", 100, 515)] if p == 5 else
                                     [ln("0.91", 250, 90), ln("Ours 0.95", 100, 105)] if p == 6 else [])),
    lambda t: t == "0.91")

# a passage of prose under a line that starts "Table 1", printed again at the top of the next two pages (below the band)
PASSAGE = ["Each volunteer sorted the widget lists by hand and", "counted the swaps the merge step needed."]
def passage(p, lead):
    if p == 4:
        return [ln(lead, 72, 480)] + [ln(t, 72, 500 + 15 * k) for k, t in enumerate(PASSAGE)]
    if p in (5, 6):
        return [ln(t, 72, 120 + 15 * k) for k, t in enumerate(PASSAGE)] + [ln(f"Round {p} ended early.", 72, 155)]
    return []
for lead in ("Table 1 lists the widget scores for each round.", "Table 1. Widget scores for each round.",
             "Table 1 Lists the widget scores for each round."):
    C[f"a passage printed again under: {lead}"] = reasons(pages(8, lambda p: [foot(p)] + passage(p, lead)),
                                                         lambda t: t in PASSAGE)

# a header row under a sentence that starts "Table 2", printed again at the top of the next page
C["a header row printed again under a sentence that starts with a table label"] = reasons(pages(9, lambda p: [foot(p)] + (
    [ln("Table 2 lists the results on the widget benchmark.", 100, 480)] + table(5, caption=False)[0:] if p == 5 else
    table(p) if p == 6 else [])), lambda t: t in ("Method", "Accuracy", "F1"), page=6)

# a caption with no full stop after its label ("Table S1 Japan, ..."), its header row printed again on the next page
def label_caption(p):
    row = lambda y: [ln("Year", 100, y), ln("Births", 200, y), ln("Women", 300, y)]
    if p == 5:
        return [ln("Table S1 Widget counts, every year from 2040.", 100, 470)] + row(500) + [ln("2040 1.2 3.4", 100, 515)]
    if p == 6:
        return row(90) + [ln("2041 1.1 3.3", 100, 105)]
    return []
C["a header under a caption with no full stop after its label"] = reasons(pages(8, lambda p: [foot(p)] + label_caption(p)),
                                                                         lambda t: t in ("Year", "Births", "Women"), page=6)

# a three-row header whose second row differs on the next page: the rows after it stay paper text
def broken(p):
    rows = lambda y, mid: ([ln("Method", 100, y), ln("Accuracy", 250, y)] + [ln(mid, 100, y + 15)]
                           + [ln("(top-1)", 100, y + 30), ln("(top-5)", 250, y + 30)])
    if p == 5:
        return [ln("Table 2: Results on the widget benchmark.", 100, 470)] + rows(500, "on the full set") + [ln("Ours 0.91", 100, 550)]
    if p == 6:
        return rows(90, "on the held-out set") + [ln("Base 0.81", 100, 140)]
    return []
C["a header whose middle row differs on the next page"] = reasons(pages(8, lambda p: [foot(p)] + broken(p)),
                                                                  lambda t: t in ("Method", "Accuracy", "(top-1)", "(top-5)"), page=6)

# a header of twelve rows of two cells printed again on the next page: only its first REPEAT_ROWS rows are furniture
def tall(p):
    rows = lambda y: [cell for k in range(12) for cell in (ln(f"Group {k + 1}", 100, y + 7 * k, h=6), ln(f"n{k + 1}", 250, y + 7 * k, h=6))]
    if p == 4:
        return [ln("Table 2: Widget groups.", 100, 300)] + rows(320) + [ln("Ours 0.91", 100, 420)]
    if p == 5:
        return rows(115) + [ln("Base 0.81", 100, 300)]
    return []
C["a header of twelve rows printed again"] = reasons(pages(8, lambda p: [foot(p)] + tall(p)),
                                                     lambda t: t.startswith(("Group", "n")), page=5)

# known limit: a short paper whose passage opens two pages at the same height, nothing above it
C["known limit: a passage opening 2 of 6 pages"] = reasons(pages(6, lambda p: [foot(p)] + ([ln("We restate the main result here.", 72, 60)] if p in (3, 4) else [])),
                                                           lambda t: t.startswith("We restate"))

# cost: how many line-to-line comparisons (furniture._same) read() makes on k and 2k lines, for shapes that put many
# lines in one band; twice the lines should take about twice the comparisons
def spread(k, text):            # k copies a page, each at its own height in the top band
    return [{"page": p, "width": W, "height": H, "obstacles": [],
             "lines": [(text(p), (72, 10 + 90 * i / k, 300, 18 + 90 * i / k)) for i in range(k)]} for p in range(1, 5)]
SHAPES = {
    "a numbered line copied at its own heights": lambda k: spread(k, lambda p: f"Widget Letters {p + 11}"),
    "a line copied at its own heights": lambda k: spread(k, lambda p: "Widget Letters"),
    "a numbered line copied at one height": lambda k: [{"page": p, "width": W, "height": H, "obstacles": [],
                                                       "lines": [(f"Widget Letters {p + 11}", (72, 40, 300, 48))] * k} for p in range(1, 5)],
    "every page numbered": lambda k: pages(k // 4, lambda p: [foot(p)]),
    "bare numbers through a band": lambda k: [{"page": p, "width": W, "height": H, "obstacles": [], "lines": [
        (str(1 + i), (72 + (i % 40) * 12, 690 + 90 * i / k, 80 + (i % 40) * 12, 698 + 90 * i / k)) for i in range(k)]} for p in range(1, 5)],
}
_same, calls = furniture._same, [0]
def counted(e, f):
    calls[0] += 1
    return _same(e, f)
furniture._same = counted
C["comparisons"], C["furniture in the copied numbered line"] = {}, None
for name, make in SHAPES.items():
    n = []
    for k in (2000, 4000):
        calls[0] = 0
        out = furniture.read(make(k))
        n.append(calls[0])
        if name == "a numbered line copied at its own heights" and k == 4000:
            C["furniture in the copied numbered line"] = sorted({r for page in out for r in page if r})
    C["comparisons"][name] = n
furniture._same = _same

print(json.dumps(C))

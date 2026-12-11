"""Runs the vendored harness's chart_points.drawn_region on synthetic pages, without PyMuPDF or numpy.

Usage: python3 -I -B drawn-region.py <harness dir>. Prints JSON: for each case, the region found for each figure
number asked for ([x0, y0, x1, y1], or null). The pages are invented: a two-column US Letter page with body text at
10.9 pt, captions at 10 pt and figure labels at 7 pt, the sizes of 2611.33402v1's page 6, where two pgfplots figures
are drawn one above the other in the left column. drawn_region reads only a page's text lines, its drawings and its
size, so stand-ins for PyMuPDF's Rect and page give it those; chart_points imports numpy and PyMuPDF at the top but
drawn_region uses neither, so both are replaced by empty stand-ins.
"""
import json, sys, types


class Rect:
    def __init__(self, *a):
        if len(a) == 1:
            a = (a[0].x0, a[0].y0, a[0].x1, a[0].y1) if isinstance(a[0], Rect) else tuple(a[0])
        self.x0, self.y0, self.x1, self.y1 = (float(v) for v in a)

    width = property(lambda self: self.x1 - self.x0)
    height = property(lambda self: self.y1 - self.y0)

    def __or__(self, o):
        return Rect(min(self.x0, o.x0), min(self.y0, o.y0), max(self.x1, o.x1), max(self.y1, o.y1))

    def __eq__(self, o):
        return isinstance(o, Rect) and (self.x0, self.y0, self.x1, self.y1) == (o.x0, o.y0, o.x1, o.y1)

    def __ne__(self, o):
        return not self == o

    __hash__ = None


class Page:
    def __init__(self, lines, drawings):
        """lines: (block number, (x0, y0, x1, y1), size, text); drawings: (x0, y0, x1, y1)."""
        blocks = {}
        for b, box, size, text in lines:
            blocks.setdefault(b, []).append({"bbox": box, "spans": [{"text": text, "size": size}]})
        box = lambda ls: [min(l["bbox"][0] for l in ls), min(l["bbox"][1] for l in ls),
                          max(l["bbox"][2] for l in ls), max(l["bbox"][3] for l in ls)]
        self.blocks = [{"type": 0, "bbox": box(ls), "lines": ls} for _, ls in sorted(blocks.items())]
        self.drawings = [{"rect": Rect(d)} for d in drawings]
        self.rect = Rect(0, 0, 612, 792)

    def get_text(self, kind):
        assert kind == "dict"
        return {"blocks": self.blocks}

    def get_drawings(self):
        return self.drawings


sys.modules["numpy"] = types.ModuleType("numpy")
_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules["pymupdf"] = types.SimpleNamespace(Rect=Rect, TOOLS=_TOOLS)
sys.path.insert(0, sys.argv[1])
import chart_points  # noqa: E402

BODY, CAPTION, LABEL = 10.9, 10.0, 7.0
# the right column and the foot of the left column hold body text, so 10.9 pt is the page's most common size
body_text = [(100 + i, (318, 72 + 12 * i, 540, 82 + 12 * i), BODY, "body text of the paper set in the main font " * 2)
             for i in range(50)]
body_text += [(200, (71, 490, 289, 500.9), BODY, "Body text below both figures, set in the main font of the paper.")]


def upper(opening="Figure 1: Cost and quality on the held-out tasks,"):
    """The upper figure: a frame with gridlines, its labels, and a three-line caption opening with `opening`."""
    lines = [(1, (150, 100, 190, 107), LABEL, "Model A"), (2, (95, 203, 105, 210), LABEL, "0.5"),
             (3, (150, 212, 200, 221), 9.0, "Cost ($)"),
             (4, (71, 233, 289, 243), CAPTION, opening),
             (4, (71, 245, 289, 255), CAPTION, "mean of three runs. Higher scores and lower"),
             (4, (71, 257, 150, 267), CAPTION, "costs are better.")]
    return lines, [(80, 70, 280, 200), (80, 120, 280, 121), (80, 160, 280, 161)]


def lower(extra=()):
    """The lower figure: gridlines and axes with no frame round them, its labels, and its caption. Its top gridline is
    13 pt below the upper caption's last line, closer than the 14 pt gap that ends a figure (on 2611.33402v1's page 6
    the gap is 13.3 pt)."""
    lines = [(11, (150, 290, 190, 297), LABEL, "Model B"), (12, (95, 423, 105, 430), LABEL, "1.0"),
             (13, (150, 433, 200, 442), 9.0, "Pass rate"),
             (14, (71, 455, 289, 465), CAPTION, "Figure 2: Pass rate on the held-out tasks.")] + list(extra)
    return lines, [(85, 280, 280, 281), (85, 330, 280, 331), (85, 380, 280, 381), (85, 420, 280, 421), (85, 280, 86, 420)]


def case(*parts, numbers=(1, 2)):
    lines, drawings = list(body_text), []
    for ls, ds in parts:
        lines += ls
        drawings += ds
    page = Page(lines, drawings)
    out = {}
    for n in numbers:
        r = chart_points.drawn_region(page, n)
        out[str(n)] = [round(v, 1) for v in (r.x0, r.y0, r.x1, r.y1)] if r is not None else None
    return out


print(json.dumps({
    "stacked": case(upper(), lower()),
    "table-above": case(upper("Table 1: Cost and quality on the held-out tasks,"), lower()),
    "algorithm-above": case(upper("Algorithm 1: The router, run once per task,"), lower()),
    "fig-dot-above": case(upper("Fig. 1. Cost and quality on the held-out tasks,"), lower()),
    # a label inside the lower figure that reads like a caption opening, at label size, is part of the figure
    "label-like-caption": case(upper(), lower([(15, (150, 271, 210, 278), LABEL, "Table 3 results")])),
    "alone": case(lower(), numbers=(2,)),
}))

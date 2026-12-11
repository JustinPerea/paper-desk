"""Runs the vendored harness's chart_points.fit_axis and chart_points._ring on invented inputs.

Usage: <harness python> -I -B axis-fit.py <harness dir>. Needs the harness's own Python (numpy, PyMuPDF): the fit is
numpy's, and the rings are drawn on a PyMuPDF page and read back with get_drawings, as chart_points reads a figure.
Prints JSON: for each fit case, the axis fit_axis returned plus the position it puts each asked-for value at; for
each drawing, whether _ring takes it for an open marker.
"""
import contextlib, io, json, math, sys

sys.path.insert(0, sys.argv[1])
import chart_points as cp  # noqa: E402
import pymupdf  # noqa: E402


def where(fit, value):
    """The page position fit puts value at, in the axis's own scale."""
    if fit is None:
        return None
    y = math.log10(value) if fit.get("scale") == "log10" else value
    return round((y - fit["intercept"]) / fit["slope"], 4)


def case(labels, lines, ask, along="y"):
    fit = cp.fit_axis(labels, lines, along)
    return {"fit": fit, "at": {f"{v:g}": where(fit, v) for v in ask}}


out = {
    # 2612.07908 Figure 2's right panel, as the PDF route measures it: 100 and 50 have grid lines at 161.26 and
    # 190.57, 75 has none within 8 pt and its label's centre is 176.85. The axis is linear, so 75 is midway: 175.915.
    "two snapped, one not": case([(100.0, 161.9), (75.0, 176.85), (50.0, 191.2)], [161.26, 190.57], [75.0, 100.0, 50.0]),
    # a log axis: 1, 10 and 100 on drawn lines 40 pt apart; 1000's label has no line, its centre 0.9 pt off 80
    "log, three snapped": case([(1.0, 200.4), (10.0, 160.3), (100.0, 120.5), (1000.0, 80.9)], [200.0, 160.0, 120.0],
                               [1000.0, 10.0]),
    "log, two snapped": case([(1.0, 200.4), (10.0, 160.3), (100.0, 121.0), (1000.0, 80.9)], [200.0, 160.0],
                             [100.0, 1000.0]),
    # 0, 10 and 20 snap to lines 0.4 pt above their labels' centres, but the lines are not evenly spaced (20 pt, then
    # 23): they are not on one line of a linear axis, so every label decides, as before
    "snapped ticks off one line": case([(0.0, 100.4), (10.0, 120.4), (20.0, 143.4), (30.0, 160.5)],
                                       [100.0, 120.0, 143.0], [30.0]),
    # 2001.08361 Figure 7's left panel, as fit_axis sees it: 5.4 and 4.2 snap to edges of their own glyph outlines,
    # 0.84 and 2.22 pt below their centres (the drawn tick marks, under 1 pt long, are not lines it snaps to)
    "snapped lines at different distances from their labels": case([(5.4, 27.56), (4.8, 40.41), (4.2, 54.6)],
                                                                   [28.4, 56.82], [4.8]),
    # 0 and 10 both snap to the one line at 100: no line goes through them
    "two on one line": case([(0.0, 99.0), (10.0, 104.0), (20.0, 120.0)], [100.0], [20.0]),
    # one snapped tick is no line: every label decides
    "one snapped": case([(0.0, 100.4), (10.0, 120.6)], [100.0], [10.0]),
    "all snapped": case([(0.0, 100.4), (10.0, 120.6), (20.0, 140.2)], [100.0, 120.0, 140.0], [20.0], along="x"),
}

# the run log: an axis whose snapped ticks disagree is named, once, wherever it sits in the analysis
log = io.StringIO()
with contextlib.redirect_stdout(log):
    cp._warn_disagreeing("fig7.pdf", {"panels": [{"x_axis": out["all snapped"]["fit"],
                                                  "y_axis": out["snapped lines at different distances from their labels"]["fit"]}]})
out["run log"] = log.getvalue().splitlines()

doc = pymupdf.open()
page = doc.new_page(width=200, height=200)
page.draw_circle((30, 30), 3, color=(0, 0, 0), width=0.5)                     # a ring, as a figure's open marker
page.draw_bezier((60, 30), (62, 25), (66, 24), (70, 27), color=(1, 0, 0))   # one curve: an arrow's bent shaft
sh = page.new_shape()                                                         # three quarters of a circle, not closed
r = 3
k = 0.5523 * r
sh.draw_bezier((100 + r, 30), (100 + r, 30 + k), (100 + k, 30 + r), (100, 30 + r))
sh.draw_bezier((100, 30 + r), (100 - k, 30 + r), (100 - r, 30 + k), (100 - r, 30))
sh.draw_bezier((100 - r, 30), (100 - r, 30 - k), (100 - k, 30 - r), (100, 30 - r))
sh.finish(color=(0, 0, 1), width=0.5, closePath=False)
sh.commit()
drawn = sorted(page.get_drawings(), key=lambda d: d["rect"].x0)
out["rings"] = {name: cp._ring(d) for name, d in zip(("circle", "one curve", "open curves"), drawn)}
out["ring items"] = ["".join(it[0] for it in d["items"]) for d in drawn]
print(json.dumps(out))

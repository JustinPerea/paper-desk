"""Tick labels snapping to their own marks (chart_points.fit_axis, axis_marks) on invented chart pages.

Usage: python3 -I -B axis-snap.py <harness dir>. Draws each case's page with PyMuPDF (tick labels as text, marks as
strokes or fills), reads its words and marks as the harness does, and fits the x axis. Prints JSON: for each fit case
the scale, how many labels snapped, the tick positions, slope, intercept and "snapped_disagree_pt" when present; for
the "figure" cases what analyse() gives for the figure's axes, its panels' axes and its markers.
"""
import json, math, pathlib, sys, tempfile

H = pathlib.Path(sys.argv[1]).resolve()
sys.path.insert(0, str(H))
import pymupdf  # noqa: E402
import chart_points as cp  # noqa: E402

FS = 8.0                       # label font size
Y0, YT = 200.0, 211.0          # the x axis's spine, and its labels' baseline under it
XS = [60.0, 110.0, 160.0, 210.0, 260.0]
DX = 0.8                       # labels are centred 0.8 pt right of their marks: a label sits on its tick only roughly
VALS = ["0", "1", "2", "3", "4"]


def page(width=320):
    doc = pymupdf.open()
    return doc, doc.new_page(width=width, height=240)


def label(pg, text, cx, base=YT, size=FS):
    """A label centred at cx on the baseline."""
    w = pymupdf.get_text_length(text, fontname="helv", fontsize=size)
    pg.insert_text((cx - w / 2, base), text, fontname="helv", fontsize=size)


def stroke(pg, *pts, width=0.6):
    """One stroked path through pts: two points a line, more a polyline (or there and back)."""
    sh = pg.new_shape()
    for a, b in zip(pts, pts[1:]):
        sh.draw_line(a, b)
    sh.finish(color=(0, 0, 0), width=width, closePath=False)
    sh.commit()


def labels(pg, vals=VALS, xs=XS, dx=DX):
    stroke(pg, (40, Y0), (300, Y0))
    for v, x, d in zip(vals, xs, dx if isinstance(dx, list) else [dx] * len(xs)):
        label(pg, v, x + d)


def ticks(pg, xs=XS, down=3.0):
    for x in xs:
        stroke(pg, (x, Y0), (x, Y0 + down))


def box():
    """A label's word box on the baseline: its top, and its extent across the axis."""
    doc, pg = page()
    label(pg, "0", 100)
    w = pg.get_text("words")[0]
    return w[1], w[3] - w[1]


TOP, EXT = box()


def fit(pg):
    words = [w for w in pg.get_text("words") if w[1] > Y0 and cp.parse_num(w[4]) is not None]
    labs = sorted([(cp.parse_num(w[4]), w) for w in words], key=lambda q: q[1][0])
    f = cp.fit_axis(labs, cp.axis_marks(pg), "x")
    if f is None:
        return None
    return {"scale": f.get("scale", "linear"), "snapped": f["snapped_to_lines"], "n": f["n_ticks"],
            "pos": [t["pos"] for t in f["ticks"]], "slope": f["slope"], "intercept": f["intercept"],
            **({"disagree": f["snapped_disagree_pt"]} if "snapped_disagree_pt" in f else {})}


out = {}

# what a label snaps to
doc, pg = page(); labels(pg); ticks(pg)
out["ticks"] = fit(pg)
doc, pg = page(); labels(pg)
for x in XS:
    stroke(pg, (x, Y0), (x, 30))                       # grid lines up from the spine, no tick marks
out["grid only"] = fit(pg)
doc, pg = page(); labels(pg)
for x in XS:
    stroke(pg, (x, Y0), (x, Y0 + 3), (x, Y0))          # one path, down and back up
out["there and back"] = fit(pg)
doc, pg = page(); labels(pg)
for x in XS:
    pg.draw_rect(pymupdf.Rect(x - 0.3, Y0, x + 0.3, Y0 + 3), color=None, fill=(0, 0, 0))
out["filled ticks"] = fit(pg)
# a data curve whose drop to the spine passes 0.2 pt right of the "1" label's centre, nearer than its tick (0.8 left)
doc, pg = page(); labels(pg); ticks(pg)
stroke(pg, (80, 120), (XS[1] + DX + 0.2, 120), (XS[1] + DX + 0.2, Y0 + 1), (150, Y0 + 1), (170, 90))
out["data curve"] = fit(pg)
# the "2" label's tick missing, and a step of a data line where it would be: a vertical piece at the label's offset,
# ending where the ticks end, joined at right angles to the step's flat pieces
doc, pg = page(); labels(pg); ticks(pg, XS[:2] + XS[3:])
stroke(pg, (150, Y0 + 3), (XS[2], Y0 + 3), (XS[2], 150), (170, 150))
out["a step of a data line"] = fit(pg)
# a line through the "0" label, 0.2 pt right of its centre (another panel's spine, a rule)
doc, pg = page(); labels(pg); ticks(pg)
stroke(pg, (XS[0] + DX + 0.2, Y0 + 0.5), (XS[0] + DX + 0.2, 236))
out["a line through a label"] = fit(pg)


def log_axis(pg, shift10=0.0, extra=None):
    """Majors 1, 10, 100, 1000 at 60, 120, 180, 240, 4 pt long, reaching into the labels' boxes; minor ticks 2..9
    between, 2 pt long, short of the boxes."""
    stroke(pg, (40, Y0), (300, Y0))
    for k, x in enumerate([60.0, 120.0, 180.0, 240.0]):
        label(pg, ["1", "10", "100", "1000"][k], x + DX + (shift10 if k == 1 else 0.0))
        stroke(pg, (x, Y0), (x, Y0 + 4))
        if k < 3:
            for m in range(2, 10):
                stroke(pg, (x + 60 * math.log10(m), Y0), (x + 60 * math.log10(m), Y0 + 2))
    if extra is not None:
        stroke(pg, (extra, Y0), (extra, Y0 + 2))


doc, pg = page(); log_axis(pg)
out["log with minor ticks"] = fit(pg)
# the "10" label drawn 4 pt left of its major: its nearest mark is the minor tick for 9, 0.5 pt from its centre, and
# its own major is 3.2 pt off where the others' are: it keeps its centre, and the line goes through the other three
doc, pg = page(); log_axis(pg, shift10=-4.0)
out["log, a label nearer a minor tick"] = fit(pg)
# an extra short tick 0.3 pt right of the "10" label's centre: nearer than its major, which is where the others' are
doc, pg = page(); log_axis(pg, extra=120 + DX + 0.3)
out["log, a short tick nearer than the label's own"] = fit(pg)

# the bounds: every label's mark drawn the same way, so each case snaps all five labels or none
for k, d in (("7.5", 7.5), ("8.5", 8.5)):          # along the axis, from the label's centre (MARK_WINDOW_PT 8)
    doc, pg = page(); labels(pg, dx=d); ticks(pg)
    out[f"window {k}"] = fit(pg)
for k, g in (("23", 23.0), ("25", 25.0)):          # across the axis, from the label's box (MARK_BAND_PT 24)
    doc, pg = page(); labels(pg)
    for x in XS:
        stroke(pg, (x, TOP - g - 6), (x, TOP - g))
    out[f"band {k}"] = fit(pg)
for k, f in (("0.2", 0.2), ("0.3", 0.3)):          # into the label's box (MARK_INTO_LABEL 0.25)
    doc, pg = page(); labels(pg); ticks(pg, down=TOP + f * EXT - Y0)
    out[f"into {k}"] = fit(pg)
for k, d in (("0.4", 0.4), ("0.6", 0.6)):          # two labels' marks off the others' by d (SNAP_AGREE_PT 0.5)
    doc, pg = page(); labels(pg, dx=[DX, DX - d, DX, DX - d, DX]); ticks(pg)
    out[f"agree {k}"] = fit(pg)
for n in (3, 2):                                   # n of five labels with a mark: more than half needed
    doc, pg = page(); labels(pg); ticks(pg, XS[:n])
    out[f"{n} of five"] = fit(pg)
doc, pg = page(); labels(pg, VALS[:4], XS[:4]); ticks(pg, XS[:2])        # half is not enough
out["2 of four"] = fit(pg)
# the "2" label's tick missing, and a line where it would be (0.8 pt left of the label) that ends 12 pt above the
# label, not at the spine: the offset agrees and the end does not, so the label keeps its centre
doc, pg = page(); labels(pg); ticks(pg, XS[:2] + XS[3:])
stroke(pg, (XS[2], 150), (XS[2], TOP - 12))
out["end elsewhere"] = fit(pg)
# two labels a tick 1 pt left, two a tick 1 pt right: neither offset has more than half
doc, pg = page(); labels(pg, VALS[:4], XS[:4], dx=0.0)
for x, d in zip(XS, (-1, -1, 1, 1)):
    stroke(pg, (x + d, Y0), (x + d, Y0 + 3))
out["two and two"] = fit(pg)
# every label a tick 1 pt left and one 1 pt right: two offsets with all the labels, placing them differently, a tie
doc, pg = page(); labels(pg, dx=0.0)
for x in XS:
    for d in (-1, 1):
        stroke(pg, (x + d, Y0), (x + d, Y0 + 3))
out["a tie"] = fit(pg)
# a stray "5" in the row between 1 and 2, with no mark of its own
doc, pg = page(); labels(pg); ticks(pg); label(pg, "5", 135)
out["a stray number"] = fit(pg)

# the scale, from the snapped ticks
doc, pg = page(); labels(pg, ["100", "110", "120"], XS[:3]); ticks(pg, XS[:3])
out["100 110 120"] = fit(pg)
xs = [60 + 150 * math.log10(v / 2) / math.log10(2.5) for v in (2, 3, 5)]
doc, pg = page(); labels(pg, ["2", "3", "5"], xs); ticks(pg, xs)
out["2 3 5 on a log axis"] = fit(pg)
doc, pg = page(); labels(pg, VALS[:4], [60, 110, 175, 210]); ticks(pg, [60, 110, 175, 210])
out["ticks on no line"] = fit(pg)
# a value printed twice (0, 1, 1, 2, 3): no line through the snapped ticks gives one value two places
doc, pg = page(); labels(pg, ["0", "1", "1", "2", "3"]); ticks(pg)
out["a value twice"] = fit(pg)


def analyse(doc):
    with tempfile.TemporaryDirectory() as d:
        f = pathlib.Path(d) / "fig.pdf"
        doc.save(f)
        return cp.analyse(str(f))


def y_axis(pg, x):
    """A y spine at x with 0..4 at 180..60 pt, ticks pointing left."""
    stroke(pg, (x, Y0), (x, 40))
    for k, y in enumerate([180.0, 150.0, 120.0, 90.0, 60.0]):
        w = pymupdf.get_text_length(VALS[k], fontname="helv", fontsize=FS)
        pg.insert_text((x - 4 - w, y + 0.8 + FS * 0.35), VALS[k], fontname="helv", fontsize=FS)
        stroke(pg, (x - 3, y), (x, y))


scale = lambda a: a and a.get("scale", "linear")
# one plot, x a log axis 1..1000 at 60..240, y 0..4, a marker at (150, 120) pt: x = 10 ** 1.5, y = 2
doc, pg = page()
stroke(pg, (40, Y0), (300, Y0)); y_axis(pg, 40)
for k, x in enumerate([60.0, 120.0, 180.0, 240.0]):
    label(pg, ["1", "10", "100", "1000"][k], x + DX)
    stroke(pg, (x, Y0), (x, Y0 + 3))
pg.draw_circle((150, 120), 2.5, color=(0, 0, 0), fill=(0, 0, 1))
res = analyse(doc)
out["figure log x"] = {"x": scale(res["x_axis"]), "y": scale(res["y_axis"]),
                       "markers": [[m["x"], m["y"]] for m in res["markers"]]}
# one row of x labels on one baseline, "0" and "1" at 8 pt and the rest at 8.6 pt, the baseline placed so that their
# boxes end either side of a half point
doc, pg = page()
stroke(pg, (40, Y0), (300, Y0)); y_axis(pg, 40); ticks(pg)
size = {v: (FS if v in "01" else 8.6) for v in VALS}
probe = pymupdf.open().new_page()
below = []                                         # how far each size's box ends below its baseline
for k, s in enumerate((FS, 8.6)):
    probe.insert_text((10 + 40 * k, 100), "0", fontname="helv", fontsize=s)
below = [w[3] - 100 for w in sorted(probe.get_text("words"), key=lambda w: w[0])]
base = 212.5 - (below[0] + below[1]) / 2
for v, x in zip(VALS, XS):
    label(pg, v, x + DX, base, size[v])
res = analyse(doc)
out["figure row of two sizes"] = {"n": res["x_axis"] and res["x_axis"]["n_ticks"],
                                  "bottoms": sorted({round(w[3], 2) for w in pg.get_text("words") if w[1] > Y0})}
# two panels side by side, each with y 0..4, x 0..4 and a marker at (2, 2): the figure's one row of x labels runs
# across both (a panel with nothing drawn in it is not a panel)
doc, pg = page(480)
for x0 in (40.0, 260.0):
    stroke(pg, (x0, Y0), (x0 + 180, Y0)); y_axis(pg, x0)
    for k, v in enumerate(VALS):
        x = x0 + 20 + 40 * k
        label(pg, v, x + DX)
        stroke(pg, (x, Y0), (x, Y0 + 3))
    pg.draw_circle((x0 + 100, 120), 2.5, color=(0, 0, 0), fill=(0, 0, 1))
res = analyse(doc)
out["figure two panels"] = {"x": res["x_axis"] and res["x_axis"]["n_ticks"], "y": res["y_axis"] and res["y_axis"]["n_ticks"],
                            "panels": [[p["x_axis"]["n_ticks"], p["x_axis"]["slope"], p["x_axis"]["intercept"]]
                                       for p in res["panels"] if p["x_axis"]]}

print(json.dumps(out, indent=1))

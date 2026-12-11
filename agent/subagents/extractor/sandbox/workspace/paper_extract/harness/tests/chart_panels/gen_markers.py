"""Writes markers.pdf (chart panels with known marker values and legends) and markers_truth.json for check.py.
Needs matplotlib (markers.pdf was made with 3.10.3). Each marker rule has a panel it must read and a case it must leave
alone."""
from pathlib import Path
import json, matplotlib
matplotlib.use("pdf")
import matplotlib.pyplot as plt

HERE = Path(__file__).resolve().parent
truth = {}
fig, ax = plt.subplots(3, 2, figsize=(7, 8))


def series(a, title, specs, legend=None):
    """specs: (marker, xs, ys, label, linestyle). Returns the truth for the panel."""
    out = []
    for mk, xs, ys, lab, ls in specs:
        a.plot(xs, ys, marker=mk, linestyle=ls, markersize=6, label=lab)
        out += [[{"^": "triangle", "v": "triangle", "*": "star", "P": "plus", "X": "x", "s": "square", "D": "diamond",
                  "o": "circle"}[mk], x, y] for x, y in zip(xs, ys)]
    a.set_title(title)
    if legend:
        a.legend(loc=legend)
    return out


truth["Triangles"] = {"shaped": series(ax[0, 0], "Triangles", [
    ("^", [1, 2, 3, 4], [10.5, 22.0, 17.25, 31.0], None, "none"),
    ("v", [1.5, 2.5, 3.5], [5.0, 12.75, 26.5], None, "none")])}
truth["Stars and crosses"] = {"shaped": series(ax[0, 1], "Stars and crosses", [
    ("*", [0.2, 0.4, 0.6], [3.1, 4.4, 2.2], None, "none"),
    ("P", [0.3, 0.5, 0.7], [1.5, 3.8, 4.9], None, "none"),
    ("X", [0.25, 0.55, 0.85], [2.6, 1.1, 4.1], None, "none")])}
truth["Squares on lines"] = {"shaped": series(ax[1, 0], "Squares on lines", [
    ("s", [0, 10, 20, 30, 40], [0.12, 0.35, 0.41, 0.66, 0.70], None, "-"),
    ("D", [0, 10, 20, 30, 40], [0.05, 0.18, 0.30, 0.38, 0.52], None, "--")]), "bars": 0}
truth["Legend column"] = {"shaped": series(ax[1, 1], "Legend column", [
    ("o", [1, 2, 3, 4, 5], [2.0, 3.5, 3.0, 4.5, 6.0], "Alpha", "-"),
    ("s", [1, 2, 3, 4, 5], [1.0, 1.5, 2.5, 2.0, 3.0], "Beta", "-"),
    ("^", [1, 2, 3, 4, 5], [5.5, 5.0, 6.5, 7.0, 7.5], "Gamma", "-")], legend="upper left"),
    "legend": ["Alpha", "Beta", "Gamma"]}
# must not fire: two points of one series at one x, each named beside it, rows 9 pt apart
a = ax[2, 0]
a.plot([5, 5, 8], [50, 57, 30], "o", markersize=6, color="k")
for y, name in ((50, "Alpha"), (57, "Beta")):
    a.annotate(name, (5, y), xytext=(6, 0), textcoords="offset points", va="center", fontsize=8)
a.set_xlim(0, 10); a.set_ylim(0, 100); a.set_title("Named points")
truth["Named points"] = {"shaped": [["circle", 5, 50], ["circle", 5, 57], ["circle", 8, 30]], "legend": []}
# must not fire: three styles at one x, named beside them, unequal gaps
a = ax[2, 1]
for mk, y, name in (("o", 40, "One"), ("s", 47, "Two"), ("^", 60, "Three")):
    a.plot([5], [y], mk, markersize=6)
    a.annotate(name, (5, y), xytext=(6, 0), textcoords="offset points", va="center", fontsize=8)
a.set_xlim(0, 10); a.set_ylim(0, 100); a.set_title("Uneven names")
truth["Uneven names"] = {"shaped": [["circle", 5, 40], ["square", 5, 47], ["triangle", 5, 60]], "legend": []}
fig.tight_layout()
fig.savefig(str(HERE / "markers.pdf"), metadata={"CreationDate": None, "Creator": None, "Producer": None})
json.dump(truth, open(HERE / "markers_truth.json", "w"), indent=1)

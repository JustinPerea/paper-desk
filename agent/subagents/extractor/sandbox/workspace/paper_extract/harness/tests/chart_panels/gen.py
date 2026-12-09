"""Writes synth.pdf (six chart panels with known values) and truth.json for check.py. Needs matplotlib."""
from pathlib import Path
import json, matplotlib
matplotlib.use("pdf")
import matplotlib.pyplot as plt
import numpy as np
rng = np.random.default_rng(3)
HERE = Path(__file__).resolve().parent
truth = {}
fig, ax = plt.subplots(4, 2, figsize=(7, 10.5))
cats, vals = ["alpha", "beta", "gamma", "delta"], [3.2, -1.5, 4.7, 2.0]
ax[0, 0].bar(cats, vals, color="#4477aa"); ax[0, 0].set_title("Simple bars"); ax[0, 0].set_ylabel("score")
truth["Simple bars"] = {"bars": dict(zip(cats, vals))}
groups, s1, s2 = ["prop", "pcc", "cos"], [0.62, 0.81, 0.47], [0.55, 0.33, 0.91]
x = np.arange(3)
ax[0, 1].bar(x - 0.2, s1, 0.4, label="SCATTER", color="#cc3311"); ax[0, 1].bar(x + 0.2, s2, 0.4, label="PANDA", color="#009988")
ax[0, 1].set_xticks(x, groups); ax[0, 1].legend(); ax[0, 1].set_title("Grouped bars")
truth["Grouped bars"] = {"bars": {**{f"SCATTER/{g}": v for g, v in zip(groups, s1)}, **{f"PANDA/{g}": v for g, v in zip(groups, s2)}}}
px, py = [1.5, 2.25, 3.1, 4.4, 5.0, 6.75, 7.2, 8.6], [12.0, 30.5, 18.25, 44.0, 27.0, 51.5, 39.0, 60.25]
ax[1, 0].plot(px, py, "o", markersize=6, color="k"); ax[1, 0].set_title("Marker scatter"); ax[1, 0].set_xlabel("dose")
truth["Marker scatter"] = {"markers": list(zip(px, py))}
lx = [0, 10, 20, 30, 40, 50]; l1 = [0.9, 0.7, 0.55, 0.42, 0.35, 0.31]; l2 = [0.95, 0.8, 0.62, 0.5, 0.47, 0.45]
ax[1, 1].plot(lx, l1, "-", color="#ee7733"); ax[1, 1].plot(lx, l2, "--", color="#0077bb"); ax[1, 1].set_title("Two lines")
truth["Two lines"] = {"lines": [list(zip(lx, l1)), list(zip(lx, l2))]}
cx, cy = rng.normal(0, 1, 300), rng.normal(5, 2, 300)
ax[2, 0].scatter(cx, cy, s=0.5, color="grey"); ax[2, 0].set_title("Cloud")
truth["Cloud"] = {"n": 300, "x_range": [float(cx.min()), float(cx.max())], "y_range": [float(cy.min()), float(cy.max())]}
ax[2, 1].bar(["a1", "a2", "a3"], [120, 340, 275], color="#aa3377"); ax[2, 1].set_title("Second bars")
truth["Second bars"] = {"bars": {"a1": 120, "a2": 340, "a3": 275}}
ox, oy = [-0.3, 0.15, 0.62], [0.44, 0.9, 0.05]
ax[3, 0].scatter(ox, oy, s=30, facecolors="none", edgecolors="k"); ax[3, 0].plot([-0.4, 1], [-0.4, 1], "--", color="grey")
ax[3, 0].set_title("Open circles")
truth["Open circles"] = {"markers": list(zip(ox, oy)), "diagonal": [[-0.4, -0.4], [1, 1]]}
ax[3, 1].axis("off")
fig.tight_layout()
fig.savefig(str(HERE / "synth.pdf"))
json.dump(truth, open(HERE / "truth.json", "w"), indent=1)

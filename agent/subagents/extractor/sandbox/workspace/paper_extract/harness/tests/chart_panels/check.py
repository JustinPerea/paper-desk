"""Checks chart_points panels against charts with known values.

synth.pdf and truth.json come from gen.py (needs matplotlib, which the harness venv does not have);
they are kept here so this check runs with the harness venv alone:
    .venv/bin/python harness/tests/chart_panels/check.py
Exits 1 if a panel is missing or any value is off by more than 0.5% of its axis span.
"""
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1]))
from chart_points import analyse  # noqa: E402

TOL = 0.005


def main():
    res = analyse(str(HERE / "synth.pdf"))
    truth = json.loads((HERE / "truth.json").read_text())
    worst = {}
    for p in res["panels"]:
        t = truth.get(p["title"])
        if t is None:
            continue
        ys = p["y_axis"]["ticks"]
        span = abs(ys[-1]["value"] - ys[0]["value"])
        errs = []
        if "bars" in t:
            for b in p["bars"]:
                key = (b["series"] + "/" if b.get("series") else "") + (b["category_word"] or "?")
                exp = t["bars"].get(key)
                errs.append(abs(b["value"] - exp) / span if exp is not None else 9)
            if len(p["bars"]) != len(t["bars"]):
                errs.append(9)
        if "markers" in t:
            got = sorted((m["x"], m["y"]) for m in p["markers"])
            xs = p["x_axis"]["ticks"]
            xspan = abs(xs[-1]["value"] - xs[0]["value"])
            for (gx, gy), (ex, ey) in zip(got, sorted(t["markers"])):
                errs.append(max(abs(gx - ex) / xspan, abs(gy - ey) / span))
            if len(got) != len(t["markers"]):
                errs.append(9)
        if "lines" in t:
            data = [l for l in p["lines"] if len(l["points"]) == len(t["lines"][0])]
            if len(data) != len(t["lines"]):
                errs.append(9)
            for l, tl in zip(sorted(data, key=lambda l: l["points"][-1][1]), sorted(t["lines"], key=lambda l: l[-1][1])):
                for (gx, gy), (ex, ey) in zip(l["points"], tl):
                    errs.append(max(abs(gx - ex) / 50, abs(gy - ey) / span))
        if "diagonal" in t:
            two = [l["points"] for l in p["lines"] if len(l["points"]) == 2]
            errs.append(max((abs(a - b) / span for gp, tp in zip(two[0], t["diagonal"]) for a, b in zip(gp, tp)), default=9)
                        if len(two) == 1 else 9)
        if "n" in t:
            pc = p.get("point_cloud") or {}
            errs.append(0 if pc.get("n") == t["n"] else 9)
            if pc.get("x_range"):
                errs.append(max(abs(a - b) for a, b in zip(pc["x_range"], t["x_range"])) / 4)
        worst[p["title"]] = max(errs) if errs else 9
    missing = sorted(set(truth) - set(worst))
    for k, v in worst.items():
        print(f"{'ok ' if v <= TOL else 'BAD'} {k}: worst error {v:.5f} of axis span")
    for k in missing:
        print(f"BAD {k}: panel not found")
    ok = not missing and all(v <= TOL for v in worst.values())
    print("PASS" if ok else "FAIL")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()

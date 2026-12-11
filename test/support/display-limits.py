"""A limit the PDF layout model cut off its display, and the rule that puts it back (eqlayout.limit_boxes).

Usage: python3 -I -B display-limits.py <harness dir> <page pdf>. Runs assemble_pdf.py on the page as a one-page paper
and prints its equations.json, then runs limit_boxes on invented glyph boxes: a display "g = max(0)" at size 10 and a
script "i" placed under or over "max", or under the "g", at the sizes, offsets and gaps each case names. Prints JSON:
"page" (the equations) and "cases" (case name: the index of the display each box joins, or null). The harness script
is started without -I, so that it imports its siblings and stays offline (test/support/offline-python).
"""
import json, pathlib, shutil, subprocess, sys, tempfile

H = pathlib.Path(sys.argv[1]).resolve()
sys.path.insert(0, str(H))
from eqlayout import limit_boxes  # noqa: E402

out = {}
with tempfile.TemporaryDirectory() as tmp:
    p = pathlib.Path(tmp) / "paper"
    (p / "raw").mkdir(parents=True)
    shutil.copy(sys.argv[2], p / "raw/paper.pdf")
    (p / "raw/metadata.json").write_text(json.dumps({"id": "test", "title": "Partial Routing", "authors": [],
                                                     "abstract": ""}))
    r = subprocess.run([sys.executable, "-B", str(H / "assemble_pdf.py"), str(p)], cwd=H, capture_output=True,
                       text=True)
    out["assemble_pdf"] = r.returncode
    out["page"] = [{k: e[k] for k in ("id", "numbers", "bbox", "glyphs")}
                   for e in json.loads((p / "out/equations.json").read_text(encoding="utf-8"))] if r.returncode == 0 else r.stderr[-2000:]


def atom(t, x0, x1, base, size):
    """A glyph as eqlayout.atoms_of gives it; its box runs from 0.75 of its size above the baseline to 0.25 below."""
    return {"t": t, "x0": x0, "x1": x1, "y0": base - 0.75 * size, "y1": base + 0.25 * size, "base": base,
            "size": size, "sp": True, "ox": x0}


BS, BASE = 10.0, 100.0          # the display's size and baseline: its glyph boxes run from y 92.5 to 102.5


def display(dy=0.0):
    return [atom("g", 100, 105, BASE + dy, BS), atom("=", 110, 118, BASE + dy, BS), atom("m", 125, 133, BASE + dy, BS),
            atom("a", 133, 138, BASE + dy, BS), atom("x", 138, 144, BASE + dy, BS), atom("(", 146, 150, BASE + dy, BS),
            atom("0", 150, 155, BASE + dy, BS), atom(")", 156, 160, BASE + dy, BS)]


HOST = (125, 144, 92.5, 102.5)  # "max": x0, x1, y0, y1


def script(cx, top=None, bottom=None, size=7.0, t="i"):
    """A one-glyph box 3 pt wide centred at cx, its glyph box starting at top or ending at bottom."""
    base = top + 0.75 * size if top is not None else bottom - 0.25 * size
    return [atom(t, cx - 1.5, cx + 1.5, base, size)]


mid = (HOST[0] + HOST[1]) / 2
CASES = {
    "under max, 0.3 base sizes below": [display(), script(mid, top=HOST[3] + 3)],
    "over max, 0.3 base sizes above": [display(), script(mid, bottom=HOST[2] - 3)],
    "under max, 0.95 base sizes below": [display(), script(mid, top=HOST[3] + 9.5)],
    "under max, 1.1 base sizes below": [display(), script(mid, top=HOST[3] + 11)],
    "a script at 0.85 of the size": [display(), script(mid, top=HOST[3] + 3, size=8.5)],
    "a script at 0.9 of the size": [display(), script(mid, top=HOST[3] + 3, size=9.0)],
    "centre 0.4 pt right of max": [display(), script(HOST[1] + 0.4, top=HOST[3] + 3)],
    "centre 0.6 pt right of max": [display(), script(HOST[1] + 0.6, top=HOST[3] + 3)],
    "under the single letter g": [display(), script(102.5, top=HOST[3] + 3)],
    # the box sits 0.6 base sizes under the first display's max and 0.2 over the second's: the second is nearer
    "between two displays": [display(), script(mid, top=HOST[3] + 6), display(dy=25.0)],
    # "lim" at size 7 under max, and an n at size 5 under lim: both belong to the display
    "a limit of a limit": [display(), [atom("l", 129, 131, 108.25, 7), atom("i", 131, 133, 108.25, 7),
                                       atom("m", 133, 140, 108.25, 7)], script(134.5, top=110.5, size=5, t="n")],
}
# a glyph whose size is not a number, its box where a limit's would be: a NaN fails every comparison, so it would pass
# for script size
nan_script = script(mid, top=HOST[3] + 3)
nan_script[0]["size"] = float("nan")
CASES["a glyph size that is not a number"] = [display(), nan_script]
out["cases"] = {name: limit_boxes(boxes) for name, boxes in CASES.items()}
print(json.dumps(out, ensure_ascii=False, indent=1))

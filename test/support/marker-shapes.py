"""Runs the vendored harness's marker rules (marker_shapes.py) on recorded drawings and on synthetic shapes.

Usage: python3 -I -B marker-shapes.py <harness dir> <fixture json>. Prints JSON: for each recorded shape its
classification, box centre and vertex mean; the same for synthetic shapes built here; and for each recorded or
synthetic legend case, the labels split_legend took as legend entries and the centres of the markers it left as data;
and meaning.py's segment check on a chart whose legend swatch is in marker_legend. marker_shapes.py needs neither
numpy nor PyMuPDF; meaning.py imports PyMuPDF, which the segment check does not use, so an empty stand-in replaces it.
"""
import json, math, sys, tempfile, types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import marker_shapes  # noqa: E402

_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules["pymupdf"] = types.SimpleNamespace(TOOLS=_TOOLS)       # meaning.py's segment check uses none of it
import meaning  # noqa: E402
import prose_rules  # noqa: E402

fx = json.load(open(sys.argv[2]))


def shape(kinds, verts, rect):
    got = marker_shapes.classify(kinds, verts, rect)
    x0, y0, x1, y1 = rect
    return {"shape": got[0] if got else None, "anchor": [round(v, 3) for v in got[1]] if got else None,
            "box_centre": [round((x0 + x1) / 2, 3), round((y0 + y1) / 2, 3)],
            "vertex_mean": [round(sum(x for x, _ in verts) / len(verts), 3), round(sum(y for _, y in verts) / len(verts), 3)]
            if verts else None}


def poly(points):
    xs, ys = [x for x, _ in points], [y for _, y in points]
    return points, (min(xs), min(ys), max(xs), max(ys))


def regular(n, r_out, r_in=None, cx=50.0, cy=50.0):
    pts = []
    for i in range(n):
        r = r_out if r_in is None or i % 2 == 0 else r_in
        a = -math.pi / 2 + 2 * math.pi * i / n
        pts.append((cx + r * math.cos(a), cy + r * math.sin(a)))
    return poly(pts)


def plus_or_x(arm, half, diagonal):
    pts = [(-half, -arm), (half, -arm), (half, -half), (arm, -half), (arm, half), (half, half), (half, arm),
           (-half, arm), (-half, half), (-arm, half), (-arm, -half), (-half, -half)]
    if diagonal:
        c = math.sqrt(0.5)
        pts = [((x - y) * c, (x + y) * c) for x, y in pts]
    return poly([(50 + x, 50 + y) for x, y in pts])


def thick_thin_x(arm, thick, thin):
    """A plus with a thick vertical and a thin horizontal stroke, turned 45 degrees: all edges diagonal."""
    pts = [(-thick, -arm), (thick, -arm), (thick, -thin), (arm, -thin), (arm, thin), (thick, thin), (thick, arm),
           (-thick, arm), (-thick, thin), (-arm, thin), (-arm, -thin), (-thick, -thin)]
    c = math.sqrt(0.5)
    return poly([(50 + (x - y) * c, 50 + (x + y) * c) for x, y in pts])


synthetic = {
    "matplotlib X (filled x)": ("l" * 12, *plus_or_x(4.0, 1.2, True)),
    "matplotlib v (square box)": ("lll", *poly([(46, 46), (54, 46), (50, 54)])),
    "axis-aligned square drawn as lines": ("llll", *poly([(46, 46), (54, 46), (54, 54), (46, 54)])),
    "regular decagon (not a star)": ("l" * 10, *regular(10, 5.0)),
    "elongated triangle (a glyph, not a marker)": ("lll", *poly([(40, 50), (52, 50), (46, 47)])),
    "elongated rectangle drawn as lines": ("llll", *poly([(40, 48), (52, 48), (52, 53), (40, 53)])),
    "flat rhombus past 2:1": ("llll", *poly([(40, 50), (46, 48.5), (52, 50), (46, 51.5)])),
    "circle": ("cccc", [], (46, 46, 54, 54)),
    # 12-sided outlines with axis-aligned or diagonal edges that are not markers: no quarter-turn symmetry
    "outlined H": ("l" * 12, *poly([(46.5, 46.5), (48.5, 46.5), (48.5, 49.5), (51.5, 49.5), (51.5, 46.5), (53.5, 46.5),
                                    (53.5, 53.5), (51.5, 53.5), (51.5, 50.5), (48.5, 50.5), (48.5, 53.5), (46.5, 53.5)])),
    "outlined E": ("l" * 12, *poly([(46.5, 46.5), (53.5, 46.5), (53.5, 48), (48, 48), (48, 49.25), (52.5, 49.25),
                                    (52.5, 50.75), (48, 50.75), (48, 52), (53.5, 52), (53.5, 53.5), (46.5, 53.5)])),
    "I-beam error-bar cap": ("l" * 12, *poly([(46.5, 46.5), (53.5, 46.5), (53.5, 47.5), (50.5, 47.5), (50.5, 52.5),
                                              (53.5, 52.5), (53.5, 53.5), (46.5, 53.5), (46.5, 52.5), (49.5, 52.5),
                                              (49.5, 47.5), (46.5, 47.5)])),
    # a font's X: every edge diagonal, but a thick and a thin stroke, so a quarter turn swaps them
    "outlined X glyph": ("l" * 12, *thick_thin_x(4.0, 1.4, 0.7)),
}


def m(shape_, x, y, size=5.0, fill=(0.2, 0.4, 0.6)):
    return {"shape": shape_, "size_pt": size, "center_pt": [x, y], "fill": list(fill)}


def word(x0, y, text):
    return [x0, y - 3, x0 + 5 * len(text), y + 3, text]


legend_synthetic = {
    # two points of one series at one x, each with its name printed beside it: data, not a legend
    "two labelled points of one series at one x": (
        [m("circle", 100, 50), m("circle", 100, 59)], [word(106, 50, "Alpha"), word(106, 59, "Beta")], [], []),
    # a legend column; a labelled data point level with its first row but 200 pt away stays data
    "legend column, and a labelled point far along one of its rows": (
        [m("circle", 100, 50, fill=(1, 0, 0)), m("square", 100, 59, fill=(0, 1, 0)), m("triangle", 100, 68, fill=(0, 0, 1)),
         m("circle", 300, 50, fill=(0.5, 0.5, 0.5))],
        [word(106, 50, "Red"), word(106, 59, "Green"), word(106, 68, "Blue"), word(306, 50, "Far")], [], []),
    # unequal gaps: two labelled points that happen to share an x are not a legend column
    "three labelled points at one x with unequal gaps": (
        [m("circle", 100, 50, fill=(1, 0, 0)), m("square", 100, 59, fill=(0, 1, 0)), m("triangle", 100, 75, fill=(0, 0, 1))],
        [word(106, 50, "A"), word(106, 59, "B"), word(106, 75, "C")], [], []),
    # values printed beside points (a number never starts a label): data, even in a legend-like column
    "points with their values printed beside them": (
        [m("circle", 100, 50, fill=(1, 0, 0)), m("square", 100, 59, fill=(0, 1, 0))], [], [], [],
        [word(106, 50, "41.5"), word(106, 59, "37.2")]),
    # a band's legend swatch: a labelled marker of the band's fill; its label may start with a number
    "a band's swatch labelled 95% CI": (
        [m("square", 100, 50, fill=(0, 0.467, 0.733))], [word(124, 50, "CI")], [], [], [word(106, 50, "95%")],
        [(0, 0.467, 0.733)]),
    # a point of the band's colour with no label beside it stays data
    "an unlabelled point of a band's colour": (
        [m("circle", 100, 50, fill=(0, 0.467, 0.733))], [], [], [], [], [(0, 0.467, 0.733)]),
}


def split(markers, words, boxes, lines, numbers=(), area_fills=()):
    data, legend = marker_shapes.split_legend(markers, words, boxes, lines, numbers, area_fills)
    return {"legend": sorted(e["label"] for e in legend), "data": sorted(m_["center_pt"] for m_ in data)}


def segment_head_from_legend():
    """meaning._check_segments on a chart whose one swatch chart_points put in marker_legend: the head number still
    finds the swatch drawn in the line's colour."""
    with tempfile.TemporaryDirectory() as d:
        P = Path(d)
        (P / "work/charts").mkdir(parents=True)
        (P / "agent/figures").mkdir(parents=True)
        # the chart lookup takes only the figure's own files, as listed in the manifest
        (P / "work/manifest.json").write_text(json.dumps({"figures": [{"id": "fig1", "number": "1", "sources": ["figsrc/fig1.pdf"]}]}))
        (P / "work/charts/fig1.json").write_text(json.dumps({
            "segments": [{"start_text": "cat", "start_pos": 1, "end_text": "sat", "end_pos": 2, "stroke": [1, 0, 0],
                          "opacity": 0.5}],
            "markers": [],
            "marker_legend": [{"shape": "square", "size_pt": 5, "fill": [1, 0, 0], "label": "Head 1", "center_pt": [10, 10]}]}))
        (P / "agent/figures/fig1.md").write_text("| panel | head | from | to | weight |\n| 1 | 1 | cat (1) | sat (2) | 0.5000 |\n")
        data = {"panels": [{"source_file": "figsrc/fig1.pdf", "segments": [
            {"from": "cat", "from_pos": 1, "to": "sat", "to_pos": 2, "stroke": [1, 0, 0], "weight": 0.5, "head": 1}]}]}
        line, ok = meaning._check_segments(P, 1, "fig1", data)
        return {"ok": ok, "line": line}


def chart_witnesses_take_data_only():
    """prose_rules.chart_witnesses on a chart_points file with markers, a marker legend and a panel: only the markers'
    and the panel's x and y vouch for a number. Positions, sizes, colours and the digits of a legend label do not."""
    with tempfile.TemporaryDirectory() as d:
        P = Path(d)
        (P / "work/charts").mkdir(parents=True)
        geometry = {"center_pt": [101.5, 202.5], "size_pt": 5.6, "fill": [0.3, 0.6, 0.9], "stroke": None}
        (P / "work/charts/fig1.json").write_text(json.dumps({
            "markers": [{"shape": "triangle", "x": 12.0, "y": 34.0, **geometry}],
            "marker_legend": [{"shape": "square", "label": "Llama 3.2 (95% CI)", **geometry}],
            "panels": [{"bbox_pt": [27.0, 14.0, 202.4, 143.2], "title": "Panel 7", "x_label": "Cost per task ($)",
                        "markers": [{"shape": "star", "x": 56.0, "y": 78.0, **geometry}],
                        "marker_legend": [{"shape": "plus", "label": "Run 4", **geometry}]}],
        }))
        vals = prose_rules.chart_witnesses(P, {"id": "fig1"})
        return sorted(vals)


print(json.dumps({
    "shapes": [{"source": c["source"], **shape(c["kinds"], [tuple(v) for v in c["verts"]], tuple(c["rect"]))}
               for c in fx["shapes"]],
    "synthetic": {k: shape(kinds, verts, rect) for k, (kinds, verts, rect) in synthetic.items()},
    "legends": {c["source"]: split(c["markers"], c["words"], c["swatch_boxes"], c["line_swatches"], c["numbers"])
                for c in fx["legends"]},
    "legend_synthetic": {k: split(*v) for k, v in legend_synthetic.items()},
    "segment_head": segment_head_from_legend(),
    "chart_witnesses": chart_witnesses_take_data_only(),
}))

"""Runs the vendored meaning._check_segments on a made-up attention figure whose PDF is trimmed (\\includegraphics
with trim=..., clip). prepare_tex copies the printed part to work/pages/<stem>_t<l-b-r-t>.pdf, so the chart JSON is
named after that copy, while the agent's data names the original file. A chart of another figure (fig4's) must not
be reachable from fig3's data, even when it exists on disk. The manifest's name for a TeX copy counts only when code
took it from the manifest, matches the copy pattern whole and is a regular file in this paper's own work/pages.
Prints the report lines and the lookups as JSON.

usage: meaning-segments.py <harness dir> <scratch dir>
meaning imports pymupdf at the top; _check_segments never calls it, so an empty stand-in module is enough."""
import json
import pathlib
import sys

harness, scratch = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
stub = scratch / "stub"
stub.mkdir(parents=True)
(stub / "pymupdf.py").write_text("")
sys.path[:0] = [str(stub), str(harness)]
import meaning  # noqa: E402

P = scratch / "paper"
(P / "work/charts").mkdir(parents=True)
(P / "agent/figures").mkdir(parents=True)
(P / "work/manifest.json").write_text(json.dumps({"figures": [
    {"id": "fig3", "number": "3", "source_file": "../../work/pages/attn_t0-0-0-36.pdf",
     "sources": ["../../work/pages/attn_t0-0-0-36.pdf"]},
    {"id": "fig4", "number": "4", "source_file": "vis/foreign.pdf", "sources": ["vis/foreign.pdf"]}]}))
(P / "work/pages").mkdir(parents=True)
(P / "work/pages/attn_t0-0-0-36.pdf").write_text("%PDF-1.4\n")
(P / "work/charts/attn_t0-0-0-36.json").write_text(json.dumps({
    "segments": [{"start_text": "The", "start_pos": 1, "end_text": "law", "end_pos": 2, "stroke": [1, 0, 0], "opacity": 0.5}],
    "markers": [{"fill": [1, 0, 0], "center_pt": [10, 10]}]}))
(P / "work/charts/foreign.json").write_text((P / "work/charts/attn_t0-0-0-36.json").read_text())
(P / "agent/figures/fig3.md").write_text("| panel | head | from | to | weight |\n|---|---|---|---|---|\n| 1 | 1 | The (1) | law (2) | 0.5000 |\n")
seg = {"from": "The", "from_pos": 1, "to": "law", "to_pos": 2, "stroke": [1, 0, 0], "weight": 0.5, "head": 1}
trimmed = meaning._check_segments(P, 3, "fig3", {"panels": [{"source_file": "vis/attn.pdf", "segments": [seg]}]})
missing = meaning._check_segments(P, 3, "fig3", {"panels": [{"source_file": "vis/other.pdf", "segments": [seg]}]})
foreign = meaning._check_segments(P, 3, "fig3", {"panels": [{"source_file": "vis/foreign.pdf", "segments": [seg]}]})
refused = [meaning._check_segments(P, 3, "fig3", {"panels": [{"source_file": name, "segments": [seg]}]})
           for name in ("vis\\attn.pdf", "../vis/attn.pdf", "/vis/attn.pdf")]

# the lookup itself, by where the name came from (from_manifest: code took it from the figure's manifest entry)
chart = (P / "work/charts/attn_t0-0-0-36.json").read_text()
copy, escape = "../../work/pages/attn_t0-0-0-36.pdf", "../../work/pages/../../../etc/passwd"
f3 = {"id": "fig3", "number": "3", "source_file": copy, "sources": [copy]}
other = scratch / "2611.00000/work/pages"          # another paper beside this one, with a copy of the same name
other.mkdir(parents=True)
(other / "attn_t0-0-0-36.pdf").write_text("%PDF-1.4\n")
far = "../../../2611.00000/work/pages/attn_t0-0-0-36.pdf"
outside = scratch / "outside.pdf"
outside.write_text("%PDF-1.4\n")
(P / "work/pages/link_t1.pdf").symlink_to(outside)      # a copy that is a symlink out of work/pages
(P / "work/charts/link_t1.json").write_text(chart)
(P / "work/charts/gone_t1.json").write_text(chart)     # a chart whose copy is not in work/pages
(P / "work/pages/other_t1.pdf").write_text("%PDF-1.4\n")   # fig5's copy, not fig3's
(P / "work/charts/other_t1.json").write_text(chart)
one = lambda name: {"id": "fig9", "number": "9", "source_file": name, "sources": [name]}
lookups = {
    "manifest copy": meaning._panel_chart(P, f3, copy, True),
    "agent naming the copy": meaning._panel_chart(P, f3, copy),
    "agent naming the file": meaning._panel_chart(P, f3, "vis/attn.pdf"),
    "agent escape": meaning._panel_chart(P, f3, escape),
    "manifest escape": meaning._panel_chart(P, one(escape), escape, True),
    "manifest other paper": meaning._panel_chart(P, one(far), far, True),
    "manifest symlink out": meaning._panel_chart(P, one("../../work/pages/link_t1.pdf"), "../../work/pages/link_t1.pdf", True),
    "manifest missing copy": meaning._panel_chart(P, one("../../work/pages/gone_t1.pdf"), "../../work/pages/gone_t1.pdf", True),
    "another figure's copy": meaning._panel_chart(P, f3, "../../work/pages/other_t1.pdf", True),
    "agent naming another figure's file": meaning._panel_chart(P, f3, "vis/other.pdf"),
}
print(json.dumps({"trimmed": trimmed, "missing": missing, "foreign": foreign, "refused": refused,
                  "lookups": {k: v is not None for k, v in lookups.items()}}))

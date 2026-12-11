"""Cases for test/model-text-markers.test.ts: the model_text markers an agent file and paper.md may hold. Prints JSON.
usage: model_text_cases.py <harness dir> <scratch dir>"""
import json
import sys
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
# prose_rules imports nothing that renders, but its helpers' modules may; none of these cases needs pymupdf
sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import prose_rules as R  # noqa: E402

D = Path(sys.argv[2])
O, C = R._MODEL["open"], R._MODEL["close"]
FIG = "agent/figures/fig1.md"


def line(pre, text="A bar chart"):
    return f"{pre}{O}{text}{C}"


# the agent-file side: hidden_markup's kinds for a figure transcription holding each line
lines = {
    "type": line("Type: "),
    "read": line("- Read: "),
    "reading": line("**Reading.** "),
    "all three, with other lines": "\n".join([line("Type: "), "", "Labels read off the image:", line("- Read: "),
                                              line("- Read: ", "Value"), "", line("**Reading.** ")]) + "\n",
    "empty text": line("Type: ", ""),
    "a bare tag inside": line("Type: ", "a <b>b</b>"),
    "text before the prefix": "x " + line("Type: "),
    "a space before the prefix": " " + line("Type: "),
    "text after close": line("Type: ") + " x",
    "a space after close": line("Type: ") + " ",
    "another prefix": line("Kind: "),
    "no prefix": line(""),
    "open inside": line("Type: ", f"a {O} b"),
    "close inside": line("Type: ", f"a {C} b"),
    "comment open inside": line("Type: ", "a <!-- b"),
    "comment close inside": line("Type: ", "a --> b"),
    "two blocks on a line": line("Type: ") + f"{O}b{C}",
    "carriage return": line("Type: ") + "\r\n",
    "markers spelled otherwise": "Type: <!--model text-->a<!--end model text-->",
    "open only": f"Type: {O}a",
    "close only": f"Type: a{C}",
    "a tag with attributes inside": line("Type: ", '<span title="x">a</span>'),
}
out = {"figure file": {k: R.hidden_markup(t, FIG) for k, t in lines.items()}}
# the same line in any other file
paths = ["agent/overview.md", "agent/figures/sub/fig1.md", "agent/figures/fig1.md.txt", "agent/data/fig1.md",
         "agent/fig1.md", "paper.md", "figures/fig1.md"]
out["other paths"] = {p: R.hidden_markup(line("Type: "), p) for p in paths}
# only the two marker strings are blanked; the text between them is read by every other rule
out["spans"] = R.declared_pair_spans(line("Type: ", "abc") + "\n", FIG)
out["lengths"] = [len(O), len(C)]

# the paper.md side: figure_blocks finds each transcription's copy itself
T1 = "\n".join([line("Type: "), "", "**Text printed in the figure**", "", "- alpha", "", line("**Reading.** ", "Rises.")])
U1 = "\n".join([line("Type: ", "A photograph"), "", line("- Read: ", "Cost")])
FIGURES = [{"id": "fig1", "number": "1"}, {"id": "fig2", "number": "2"}, {"id": "unnumbered1", "number": None},
           {"id": "unnumbered2", "number": None}]


def head(n):
    return f"**Figure {n}.** A caption.\n\n*Printed label: \"Figure {n}\". Image: `figures/fig{n}.png` (page 1).*\n\n"


def unnumbered(name):
    return f"**Figure (unnumbered).**\n\n*Image: `figures/{name}.png` (page 2 of the PDF, cropped; no caption found).*\n\n"


def paper(files):
    P = D / f"p{len(list(D.iterdir()))}"
    (P / "agent/figures").mkdir(parents=True)
    for name, text in files.items():
        (P / f"agent/figures/{name}.md").write_text(text + "\n")
    return P


FILES = {"fig1": T1, "fig2": "Labels read off the image: beta", "unnumbered1": U1}
OK_MD = ("# A paper\n\n" + head(1) + T1 + "\n\n" + head(2) + "Labels read off the image: beta\n\n" + unnumbered("unnumbered2")
         + "- gamma\n\n" + unnumbered("unnumbered1") + U1 + "\n\n## Results\n\nText.\n")


def place(md, fid):
    """index.json's object range for a figure's copy, as views.Views.write computes it."""
    f = next(x for x in FIGURES if x["id"] == fid)
    a = md.find(f"**Figure {f['number']}.**")
    b = md.find(FILES[fid]) + len(FILES[fid])
    return {"kind": "figure", "number": f["number"], "part": f"parts/{fid}.md", "byte_start": len(md[:a].encode()),
            "byte_end": len(md[:b].encode())}


def blocks(md, files=FILES, index=None):
    spans, problems = R.figure_blocks(md, paper(files), FIGURES, index)
    left = R.without_spans(md, spans)
    return {"problems": problems, "spans": len(spans), "comments left": left.count("<!--")}


wide = place(OK_MD, "fig1") | {"byte_end": len(OK_MD.encode())}
out["blocks"] = {
    "in place": blocks(OK_MD),
    "in place, index.json agrees": blocks(OK_MD, index={"objects": [place(OK_MD, "fig1")]}),
    "no index.json": blocks(OK_MD, index=None),
    "index.json widens the range": blocks(OK_MD, index={"objects": [wide]}),
    "index.json moves the start": blocks(OK_MD, index={"objects": [place(OK_MD, "fig1") | {"byte_start": 0}]}),
    "not copied": blocks(OK_MD.replace(T1, "")),
    "copied in part": blocks(OK_MD.replace(T1, T1.rsplit("\n", 1)[0])),
    "copied twice": blocks(OK_MD + "\n" + T1 + "\n"),
    "at another figure": blocks(OK_MD.replace(head(1) + T1 + "\n\n" + head(2), head(1) + head(2) + T1 + "\n\n")),
    "before its heading": blocks(OK_MD.replace(head(1) + T1, T1 + "\n\n" + head(1))),
    "after a section heading": blocks(OK_MD.replace(head(1) + T1, head(1) + "## Methods\n\n" + T1)),
    "at another unnumbered figure": blocks(OK_MD.replace(unnumbered("unnumbered2") + "- gamma\n\n" + unnumbered("unnumbered1") + U1,
                                                         unnumbered("unnumbered2") + U1 + "\n\n" + unnumbered("unnumbered1"))),
    "a marker line elsewhere in paper.md": blocks(OK_MD + "\n" + line("Type: ", "hidden") + "\n"),
    "a file that names no figure": blocks(OK_MD, files=FILES | {"figX": line("Type: ", "x")}),
    "a file without model text, not copied": blocks(OK_MD.replace("Labels read off the image: beta", "")),
    "a line in the copy not in marker form": blocks(
        OK_MD.replace(T1, T1 + "\n" + line("Type: ") + " x"), files=FILES | {"fig1": T1 + "\n" + line("Type: ") + " x"}),
}
print(json.dumps(out))

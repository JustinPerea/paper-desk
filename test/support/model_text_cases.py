"""Cases for test/model-text-markers.test.ts: the model_text markers an agent file and paper.md may hold. Prints JSON.
usage: model_text_cases.py <harness dir> <scratch dir>"""
import json
import sys
import time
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
    # the text may not open what a marker's own < or > could end, so such a line is no model_text line
    "a declaration opener inside": line("Type: ", "visible <!DOCTYPE hidden words"),
    "a processing instruction opener inside": line("Type: ", "a <?x"),
    # what text opened before a model_text line, a marker's > ends, as in a viewer: the markers read as stand-ins
    "a declaration ended by the open marker": "Some text <!DOCTYPE hidden\n" + line("Type: "),
    "a comment ended by a marker": "Some text <!-- hidden\n" + line("Type: "),
}
out = {"figure file": {k: R.hidden_markup(t, FIG) for k, t in lines.items()}}
# the same line in any other file
paths = ["agent/overview.md", "agent/figures/sub/fig1.md", "agent/figures/fig1.md.txt", "agent/data/fig1.md",
         "agent/fig1.md", "paper.md", "figures/fig1.md"]
out["other paths"] = {p: R.hidden_markup(line("Type: "), p) for p in paths}
# only the two marker strings are blanked; the text between them is read by every other rule
out["spans"] = R.declared_pair_spans(line("Type: ", "abc") + "\n", FIG)
out["lengths"] = [len(O), len(C)]
out["stand-ins"] = R.stand_ins(line("Type: ", "abc"), out["spans"])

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


def place(md, fid, **o):
    """index.json's object for a numbered figure, as views.Views.write writes it: from its heading to its copy's end."""
    f = next(x for x in FIGURES if x["id"] == fid)
    a = md.find(f"**Figure {f['number']}.**")
    b = md.find(FILES[fid]) + len(FILES[fid])
    return {"kind": "figure", "number": f["number"], "part": f"parts/{fid}.md", "byte_start": len(md[:a].encode()),
            "byte_end": len(md[:b].encode())} | o


def blocks(md, files=FILES, index=None, figures=FIGURES):
    """figure_blocks on md, and what validate.py's scan of paper.md (paper_hidden_html) then finds."""
    spans, problems, index_problems = R.figure_blocks(md, paper(files), figures, index)
    return {"problems": problems, "index": index_problems, "spans": len(spans),
            "hidden": R.paper_hidden_html(md, spans)}


wide = place(OK_MD, "fig1", byte_end=len(OK_MD.encode()))
fig2 = {"kind": "figure", "number": "2", "part": "parts/fig2.md", "byte_start": 0, "byte_end": 1}
out["blocks"] = {
    "in place": blocks(OK_MD),
    "in place, index.json agrees": blocks(OK_MD, index={"objects": [place(OK_MD, "fig1"), fig2]}),
    "no index.json": blocks(OK_MD, index=None),
    "index.json widens the range": blocks(OK_MD, index={"objects": [wide]}),
    "index.json moves the start": blocks(OK_MD, index={"objects": [place(OK_MD, "fig1", byte_start=0)]}),
    "not copied": blocks(OK_MD.replace(T1, "")),
    "copied in part": blocks(OK_MD.replace(T1, T1.rsplit("\n", 1)[0])),
    "copied twice": blocks(OK_MD + "\n" + T1 + "\n"),
    "text before the copy's first line": blocks(OK_MD.replace(T1, "x " + T1)),
    "text after the copy's last line": blocks(OK_MD.replace(T1, T1 + " x")),
    "at another figure": blocks(OK_MD.replace(head(1) + T1 + "\n\n" + head(2), head(1) + head(2) + T1 + "\n\n")),
    "before its heading": blocks(OK_MD.replace(head(1) + T1, T1 + "\n\n" + head(1))),
    "after a section heading": blocks(OK_MD.replace(head(1) + T1, head(1) + "## Methods\n\n" + T1)),
    "at another unnumbered figure": blocks(OK_MD.replace(unnumbered("unnumbered2") + "- gamma\n\n" + unnumbered("unnumbered1") + U1,
                                                         unnumbered("unnumbered2") + U1 + "\n\n" + unnumbered("unnumbered1"))),
    "a marker line elsewhere in paper.md": blocks(OK_MD + "\n" + line("Type: ", "hidden") + "\n"),
    "a file that names no figure": blocks(OK_MD, files=FILES | {"figX": line("Type: ", "x")}),
    "a file without model text, not copied": blocks(OK_MD.replace("Labels read off the image: beta", "")),
    # two figures at one place: two numbered 1, or two unnumbered named on one image line; and two copies sharing
    # lines, at two figures whose places overlap (a heading that is no figure or table heading does not end a place)
    "two figures numbered 1": blocks(OK_MD, files={"fig1": T1, "fig2": T1},
                                     figures=[{"id": "fig1", "number": "1"}, {"id": "fig2", "number": "1"}]),
    "two unnumbered figures on one image line": blocks(
        OK_MD.replace("`figures/unnumbered1.png`", "`figures/unnumbered1.png` `figures/unnumbered3.png`"),
        files={"unnumbered1": U1, "unnumbered3": U1},
        figures=[{"id": "unnumbered1", "number": None}, {"id": "unnumbered3", "number": None}]),
    "two copies sharing lines": blocks(OK_MD.replace(head(1) + T1, head(1) + "**Figure S-1.** A caption.\n\n" + T1),
                                       files={"fig1": T1, "figS1": T1},
                                       figures=[{"id": "fig1", "number": "1"}, {"id": "figS1", "number": "S-1"}]),
    # a figure's place is at the first heading for it: a copy under a second heading for the same figure is not
    "under a second heading for its number": blocks(OK_MD.replace(head(1) + T1, head(1) + head(1) + T1)),
    "under a second heading naming its image": blocks(OK_MD.replace(unnumbered("unnumbered1") + U1,
                                                                    unnumbered("unnumbered1") + unnumbered("unnumbered1") + U1)),
    "a line in the copy not in marker form": blocks(
        OK_MD.replace(T1, T1 + "\n" + line("Type: ") + " x"), files=FILES | {"fig1": T1 + "\n" + line("Type: ") + " x"}),
}
# index.json's objects, each paired with a figure by its number and an exact part
out["index"] = {k: {x: blocks(OK_MD, index=i)[x] for x in ("problems", "index")} for k, i in {
    "a part in another form": {"objects": [place(OK_MD, "fig1"), fig2 | {"part": "./parts/fig2.md"}]},
    "a part in another form, for a transcribed figure": {"objects": [place(OK_MD, "fig1", part="./parts/fig1.md",
                                                                           byte_start=0, byte_end=10 ** 6)]},
    "a figure object that pairs with no figure": {"objects": [fig2 | {"number": "9", "part": None}]},
    "a figure object with no number": {"objects": [fig2 | {"number": None}]},
    "a figure object whose part is another figure's": {"objects": [fig2 | {"part": "parts/fig1.md"}]},
    "another kind with a transcribed figure's part": {"objects": [{"kind": "table", "number": "1", "part": "parts/fig1.md"}]},
    "another kind with another part": {"objects": [{"kind": "table", "number": "1", "part": "parts/table01.md"}]},
    "an object that is not an object": {"objects": [place(OK_MD, "fig1"), 3]},
    "no list of objects": {"objects": {}},
}.items()}
# validate.py's scan of paper.md: every comment, processing instruction, declaration and CDATA section, and each
# opener of one left unclosed, in code or not; only the markers figure_blocks lets stand are read as stand-ins
CAPTION = "**Figure 1.** A caption."
out["paper scan"] = {k: blocks(md)["hidden"] for k, md in {
    "an unclosed comment opener before the copy": OK_MD.replace(head(1) + T1, head(1) + "<!--\n\n" + T1),
    "an unclosed comment opener after the title": OK_MD.replace("# A paper\n\n", "# A paper\n\n<!--\n\n"),
    "an unclosed comment opener in a caption": OK_MD.replace(CAPTION, CAPTION + " Caption tail <!-- hidden inline"),
    "a comment in a fenced block": OK_MD + "\n```\n<!-- x -->\n```\n",
    "a comment in a code span": OK_MD + "\nSee `<!-- x -->`.\n",
    "a comment between backticks across paragraphs": OK_MD + "\nIntro ```\n\n<!-- hidden -->\n\nmore ```\n",
    "a declaration ended by a marker's >": OK_MD.replace(head(1) + T1, head(1) + "<!DOCTYPE hidden\n" + T1),
    "closed ones": OK_MD + "\n<?x y?> <!DOCTYPE z> <![CDATA[w]]>\n",
    "an unclosed processing instruction": OK_MD + "\n<?x y\n",
    "an unclosed declaration": OK_MD + "\n<!DOCTYPE z\n",
    "an unclosed CDATA section": OK_MD + "\n<![CDATA[w\n",
    "an escaped comment": OK_MD + "\n\\<!-- shown -->\n",
}.items()}
# time: 800 transcribed figures over 200,000 lines of paper.md, with index.json giving each its range
N, PER = 800, 250
figs, parts, files, objs, at = [], [], {}, [], 0
for k in range(1, N + 1):
    t = "\n".join([line("Type: ", f"Chart {k}"), "", f"- label {k}", "", line("**Reading.** ", f"Rises {k}.")])
    figs.append({"id": f"fig{k}", "number": str(k)})
    files[f"fig{k}"] = t
    chunk = f"**Figure {k}.** Caption {k}.\n\n{t}\n\n" + "".join(f"Body line {k}.{j}.\n" for j in range(PER - 8))
    objs.append({"kind": "figure", "number": str(k), "part": f"parts/fig{k}.md", "byte_start": at,
                 "byte_end": at + len(f"**Figure {k}.** Caption {k}.\n\n{t}".encode())})
    at += len(chunk.encode())
    parts.append(chunk)
big = "".join(parts)
P = paper(files)
t0 = time.perf_counter()
spans, problems, index_problems = R.figure_blocks(big, P, figs, {"objects": objs})
hidden = R.paper_hidden_html(big, spans)
out["time"] = {"lines": big.count("\n"), "figures": N, "problems": problems, "index": index_problems, "spans": len(spans),
               "hidden": hidden, "seconds": round(time.perf_counter() - t0, 2)}


def best(f, small, big, rounds=5, budget=2.0):
    """The fastest of rounds calls on each input, small and big in turn, in ms of CPU time; no round starts after
    budget seconds once each has one, so code gone quadratic fails after one slow call."""
    s = b = float("inf")
    t0 = time.process_time()
    for _ in range(rounds):
        if b < float("inf") and time.process_time() - t0 > budget:
            break
        a = time.process_time()
        f(small)
        s = min(s, time.process_time() - a)
        a = time.process_time()
        f(big)
        b = min(b, time.process_time() - a)
    return [s * 1000, b * 1000]


def headings(h, n):
    """paper.md of h unnumbered figure headings, each naming another image, and n transcribed figures, half numbered
    and half unnumbered, none of which has a place: every heading is tried for every figure."""
    md = "# A paper\n\n" + "".join(unnumbered(f"other{k}") + f"Text {k}.\n\n" for k in range(h))
    figs = [{"id": f"fig{k}", "number": str(k)} if k % 2 else {"id": f"unnumbered{k}", "number": None} for k in range(n)]
    return md, paper({f["id"]: line("Type: ", f"x {k}") for k, f in enumerate(figs)}), figs


small, big = headings(500, 12), headings(2000, 48)
out["scaling"] = {"ms": best(lambda x: R.figure_blocks(*x), small, big),
                  "problems": [len(R.figure_blocks(*x)[1]) for x in (small, big)]}
print(json.dumps(out))

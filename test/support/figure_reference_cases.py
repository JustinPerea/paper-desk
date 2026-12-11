"""Cases for test/figure-reference.test.ts: what a figure with no printed line can be checked against
(meaning.figure_reference), the figure-text failure for a transcription of one with nothing, check/figure_reference.json,
and the worklist that asks for no such transcription. Prints JSON.
Usage: python3 figure_reference_cases.py <harness dir> <scratch dir>

OCR is stubbed (STUB_OCR), and so is the image (STUB_IMAGE) unless the case names a real PDF page. With pymupdf
installed (the harness's own Python), the "real" cases render a page and box of a one-page PDF; without it they are
left out and the output says so.
"""
import json
import os
import sys
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
try:
    import pymupdf
    REAL = True
except ImportError:
    sys.modules["pymupdf"] = types.ModuleType("pymupdf")
    REAL = False
import cli  # noqa: E402
import meaning  # noqa: E402

D = Path(sys.argv[2])
VOCAB = {"accuracy", "loss", "validation"}
STUB_OCR = {}      # paper name -> what _ocr_words returns
STUB_IMAGE = {}    # paper name -> what _raster_image returns, or an exception to raise
real_raster = meaning._raster_image
meaning._paper_vocab = lambda P, man: VOCAB
meaning._ocr_words = lambda img, cache=None: STUB_OCR[img.parent.name if img.name == "fig.png" else img.name]


def raster(P, man, f, vector=False):
    if P.name in STUB_IMAGE:
        v = STUB_IMAGE[P.name]
        if isinstance(v, Exception):
            raise v
        return v
    img = real_raster(P, man, f, vector)
    if img is None:
        return None
    # a render goes to a new temporary folder: move it beside the paper, so the OCR stub knows the case
    dest = D / "renders" / P.name / "fig.png"
    dest.parent.mkdir(parents=True, exist_ok=True)
    os.replace(img, dest)
    return dest


meaning._raster_image = raster


def paper(name, figures, transcriptions=None, charts=None, pngs=()):
    P = D / name
    for d in ("agent/figures", "work/charts", "out/figures", "raw"):
        (P / d).mkdir(parents=True, exist_ok=True)
    man = {"route": "pdf", "figures": figures, "equations": [], "text_pdf": "raw/paper.pdf"}
    (P / "work/manifest.json").write_text(json.dumps(man))
    for fid, text in (transcriptions or {}).items():
        (P / "agent/figures" / f"{fid}.md").write_text(text)
    for stem, lines in (charts or {}).items():
        (P / "work/charts" / f"{stem}.json").write_text(json.dumps({"text_blocks": [{"text": "\n".join(lines)}]}))
    for fid in pngs:
        (P / "out/figures" / f"{fid}.png").write_bytes(b"")
    return P, man


def image(name):
    """A stand-in image path whose folder names the case, for the OCR stub."""
    p = D / "images" / name / "fig.png"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(b"")
    return p


def run(P, man):
    """Everything a validate run and a worklist read about the paper's figures."""
    ref_lines, ref_fails = meaning.write_figure_reference(P, man, P / "cache/ocr")
    rep, fails = meaning.check_figure_text(P, P / "out", man)
    written = P / "check/figure_reference.json"
    return {"refs": {meaning.figure_id(f): meaning.figure_reference(P, man, f) for f in man["figures"]},
            "file": json.loads(written.read_text()) if written.is_file() and not (P / "check").is_symlink() else None,
            "ref_lines": ref_lines, "ref_fails": ref_fails, "fails": fails,
            "report": [l for l in rep if l.startswith("- Figure")],
            "unchecked": sorted(cli._unchecked_figures(P)),
            "missing": [m for m in cli._find_missing_agent_files(P) if m.startswith("agent/figures/")],
            "worklist": [i["target"] for i in cli.build_worklist(P)["items"] if i["kind"] == "figure"]}


ICON = {"id": "unnumbered1", "number": None, "caption": "", "page": "1", "bbox": [10, 10, 20, 19]}
out = {"real": REAL}

# an icon-sized figure with no caption, no chart file and nothing OCR reads: a one-line transcription fails, and the
# worklist asks for none
P, man = paper("icon", [ICON], {"unnumbered1": "A small logo, read off the image."}, pngs=["unnumbered1"])
STUB_IMAGE["icon"], STUB_OCR["icon"] = image("icon"), {}
out["icon"] = run(P, man)
# the same with no transcription: nothing fails, and nothing is asked for
P, man = paper("icon_none", [ICON], pngs=["unnumbered1"])
STUB_IMAGE["icon_none"], STUB_OCR["icon_none"] = image("icon_none"), {}
out["icon_none"] = run(P, man)
# OCR reads a word the paper prints, at fail confidence: the figure has a reference, and is checked by it
P, man = paper("words", [ICON], {"unnumbered1": "Labels read off the image: Accuracy."}, pngs=["unnumbered1"])
STUB_IMAGE["words"], STUB_OCR["words"] = image("words"), {"accuracy": 96.0, "zebra": 97.0, "loss": 70.0}
out["words"] = run(P, man)
P, man = paper("words_none", [ICON], pngs=["unnumbered1"])
STUB_IMAGE["words_none"], STUB_OCR["words_none"] = image("words_none"), {"accuracy": 96.0}
out["words_none"] = run(P, man)
# only words below fail confidence, or words the paper prints nowhere: nothing to check by
P, man = paper("weak", [ICON], {"unnumbered1": "Labels read off the image: Loss."}, pngs=["unnumbered1"])
STUB_IMAGE["weak"], STUB_OCR["weak"] = image("weak"), {"loss": 79.9, "zebra": 99.0}
out["weak"] = run(P, man)
# OCR did not run (no tesseract): nothing to check by either
P, man = paper("no_ocr", [ICON], {"unnumbered1": "Labels read off the image: Accuracy."}, pngs=["unnumbered1"])
STUB_IMAGE["no_ocr"], STUB_OCR["no_ocr"] = image("no_ocr"), None
out["no_ocr"] = run(P, man)
# no image, and an image that can't be made (a page or box the PDF doesn't have): fail closed, per figure
for name, img in (("no_image", None), ("bad_page", IndexError("page not in document")),
                  ("bad_box", ValueError("bad rect"))):
    P, man = paper(name, [ICON, {"id": "fig2", "number": 2, "caption": "Loss.", "source_file": "fig2.pdf"}],
                   {"unnumbered1": "Labels read off the image: Accuracy.", "fig2": "Loss\nAccuracy"},
                   charts={"fig2": ["Loss", "Accuracy"]}, pngs=["unnumbered1"])
    STUB_IMAGE[name] = img
    out[name] = run(P, man)
# figures with printed lines get no entry; an id two figures share gets none; ids follow figure_id
P, man = paper("ids", [{"id": "fig3", "number": 3, "caption": "A.", "page": "1", "bbox": [0, 0, 5, 5]},
                       {"id": "fig3", "number": 4, "caption": "B.", "page": "1", "bbox": [0, 0, 5, 5]},
                       {"id": "", "number": 5, "caption": "C.", "page": "1", "bbox": [0, 0, 5, 5]},
                       {"id": 6, "number": 6, "caption": "D.", "page": "1", "bbox": [0, 0, 5, 5]}])
STUB_IMAGE["ids"], STUB_OCR["ids"] = image("ids"), {}
out["ids"] = run(P, man)
# check/ that is not the validator's own: the file is not written, the run fails, and the worklist reads nothing there
P, man = paper("symlink", [ICON], pngs=["unnumbered1"])
(D / "elsewhere").mkdir()
(P / "check").symlink_to(D / "elsewhere")
STUB_IMAGE["symlink"], STUB_OCR["symlink"] = image("symlink"), {}
out["symlink"] = run(P, man)
out["symlink_target"] = sorted(os.listdir(D / "elsewhere"))
P, man = paper("shared", [ICON], pngs=["unnumbered1"])
(P / "check").mkdir()
os.chmod(P / "check", 0o777)
STUB_IMAGE["shared"], STUB_OCR["shared"] = image("shared"), {}
out["shared"] = run(P, man)
# a file already there is replaced by this run's
P, man = paper("stale", [ICON], pngs=["unnumbered1"])
(P / "check").mkdir(mode=0o700)
(P / "check/figure_reference.json").write_text('{"version": 1, "figures": {"fig9": {"printed_lines": 0, "ocr_words": 0}}}')
STUB_IMAGE["stale"], STUB_OCR["stale"] = image("stale"), {"accuracy": 96.0}
out["stale"] = run(P, man)
# the worklist reads only the shape the validator writes
shapes = {}
for name, body in {
    "as written": {"version": 1, "figures": {"a": {"printed_lines": 0, "ocr_words": 0}, "b": {"printed_lines": 0, "ocr_words": None},
                                             "c": {"printed_lines": 0, "ocr_words": 2}}},
    "another version": {"version": 2, "figures": {"a": {"printed_lines": 0, "ocr_words": 0}}},
    "false for zero": {"version": 1, "figures": {"a": {"printed_lines": 0, "ocr_words": False}}},
    "a float": {"version": 1, "figures": {"a": {"printed_lines": 0.0, "ocr_words": 0}}},
    "a key missing": {"version": 1, "figures": {"a": {"printed_lines": 0}}},
    "a key more": {"version": 1, "figures": {"a": {"printed_lines": 0, "ocr_words": 0, "note": "x"}}},
    "printed lines": {"version": 1, "figures": {"a": {"printed_lines": 3, "ocr_words": 0}}},
}.items():
    P = D / "shapes" / name.replace(" ", "_")
    (P / "check").mkdir(parents=True, mode=0o700)
    (P / "check/figure_reference.json").write_text(json.dumps(body))
    shapes[name] = sorted(cli._unchecked_figures(P))
out["shapes"] = shapes

if REAL:
    # a real one-page PDF: a page it lacks and a box that is no box both read as no image, and a real icon-sized box
    # renders (the OCR stub reads nothing in it)
    pdf = D / "real.pdf"
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), "Accuracy and loss")
    doc.save(pdf)
    for name, f in (("real_page", {**ICON, "page": "9"}), ("real_box", {**ICON, "bbox": "x"}),
                    ("real_icon", ICON)):
        P, man = paper(name, [f], {"unnumbered1": "Labels read off the image: Accuracy."}, pngs=["unnumbered1"])
        (P / "raw/paper.pdf").write_bytes(pdf.read_bytes())
        STUB_OCR[name] = {}
        out[name] = run(P, man)
print(json.dumps(out, default=str))

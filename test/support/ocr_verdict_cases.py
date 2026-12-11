"""Cases for test/ocr-words.test.ts: agent/ocr_misreads.json excuses nothing, and a file of another shape fails.
Prints JSON. Usage: python3 ocr_verdict_cases.py <harness dir> <scratch dir>"""
import json
import sys
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; _misreads, _ocr_verdict and excuse_counts use neither
sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import meaning  # noqa: E402

D = Path(sys.argv[2])
MAN = {"figures": [{"id": "fig1", "number": 1}]}
# what OCR read in the figure (word: confidence) and what the transcription holds
WORDS, HAVE = {"accuracy": 96.0, "validation": 91.0, "noise": 70.0}, {"validation"}
out = {"verdict": meaning._ocr_verdict(WORDS, HAVE)}


def paper(name, text):
    P = D / name
    (P / "agent").mkdir(parents=True)
    if text is not None:
        (P / "agent/ocr_misreads.json").write_text(text)
    return P


# a file listing both missing words: they stay a failure and a warning, and the report counts the entries
P = paper("listed", json.dumps({"fig1": ["accuracy", "noise", "<!-- hidden -->", "acc\nuracy"]}))
out["listed"] = {k: sorted(v) for k, v in meaning._misreads(P).items()}
out["listed_counts"] = meaning.excuse_counts(P, MAN)
out["note"] = meaning._listed(len(meaning._misreads(P)["fig1"]))
# files of another shape read as nothing and fail, like a measure disputes file of another shape
for name, text in [("missing", None), ("empty", "{}"), ("list", '["accuracy"]'), ("not_a_list", '{"fig1": "accuracy"}'),
                   ("number", '{"fig1": [1]}'), ("nested", '{"fig1": [["accuracy"]]}'), ("not_json", "{fig1: accuracy}"),
                   ("duplicate_key", '{"fig1": ["a"], "fig1": ["b"]}')]:
    P = paper(name, text)
    out[name] = {"read": {k: sorted(v) for k, v in meaning._misreads(P).items()}, "fails": meaning.excuse_counts(P, MAN)[1]}

# check_figure_text itself, through both places it asks _ocr_verdict for a figure's missing words: a raster figure
# (no text layer) and a vector figure's render (words drawn as outlines). OCR, the image and the paper's vocabulary
# are stubbed; the misreads file lists both missing words, and they stay a failure and a warning.
OCR = {"accuracy": 96.0, "noise": 70.0}
meaning._figure_ocr = lambda P, man, f, cache: ("raster", dict(OCR))
meaning.figure_reference = lambda P, man, f, cache=None: {"printed_lines": 0, "ocr_words": len(OCR)}
meaning._ocr_words = lambda img, cache=None: dict(OCR)
meaning._paper_vocab = lambda P, man: {"accuracy", "noise", "validation"}
meaning._drawn_src = lambda P, f: None
meaning._fig_pdf = lambda P, man, s: P / "raw/fig1.pdf"
page = types.SimpleNamespace(get_pixmap=lambda dpi: types.SimpleNamespace(save=lambda path: None))
meaning.pymupdf = types.SimpleNamespace(open=lambda path: [page])
out["call sites"] = {}
for kind in ("raster", "vector"):
    P = paper(f"site_{kind}", json.dumps({"fig1": ["accuracy", "noise"]}))
    (P / "agent/figures").mkdir()
    (P / "raw").mkdir()
    (P / "raw/fig1.pdf").write_bytes(b"%PDF-1.4\n")
    if kind == "raster":
        meaning._chart_files = lambda P, f: []
        (P / "agent/figures/fig1.md").write_text("Labels read off the image: validation\n")
    else:
        (P / "work").mkdir()
        (P / "work/fig1.json").write_text(json.dumps({"text_blocks": [{"text": "Validation"}]}))
        meaning._chart_files = lambda P, f: [P / "work/fig1.json"]
        (P / "agent/figures/fig1.md").write_text("Validation\n")
    meaning.WARNINGS.clear()
    rep, fails = meaning.check_figure_text(P, None, {"figures": [{"id": "fig1", "number": 1, "sources": ["fig1.pdf"]}]})
    out["call sites"][kind] = {"fails": fails, "warned": [w for w in meaning.WARNINGS if "noise" in w] != []}
print(json.dumps(out))

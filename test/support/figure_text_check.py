"""For test/figure-output.test.ts: meaning.py's figure-text check, whole, on a paper folder built here.
Reads JSON on stdin, {"figures": [{"lines": [<printed line>, ...], "transcription": <figure file text>}, ...]}, and
prints JSON {"report": [<report lines>], "fails": [...]}. Each figure's source is a PDF, so the check also runs its OCR
of the render; PyMuPDF and the OCR call are stand-ins (OCR reads no word). Everything it writes, the render's
folder included, is in one temporary folder that is deleted before it exits. Usage:
python3 -I -B figure_text_check.py <harness dir>
"""
import json
import sys
import tempfile
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])


class _Page:
    def get_pixmap(self, dpi=72):
        return types.SimpleNamespace(save=lambda p: Path(p).write_bytes(b"png"))

    def get_text(self):
        return "words the paper prints elsewhere"


# a path for a figure's source, the bytes for the paper's own PDF (stream=, filetype=)
sys.modules["pymupdf"] = types.SimpleNamespace(open=lambda *a, **k: [_Page()])
import meaning  # noqa: E402

meaning._ocr_words = lambda img, cache=None: {}
d = json.load(sys.stdin)
_tmp = tempfile.TemporaryDirectory()
tempfile.tempdir = _tmp.name          # meaning.py's render folder lands here too
P = Path(tempfile.mkdtemp())
for sub in ("raw/src", "work/charts", "agent/figures", "out"):
    (P / sub).mkdir(parents=True)
PDF = b"%PDF"
(P / "raw/paper.pdf").write_bytes(PDF)
man = {"figures": []}
for k, f in enumerate(d["figures"], 1):
    man["figures"].append({"number": k, "id": f"fig{k}", "sources": [f"fig{k}.pdf"]})
    (P / "raw/src" / f"fig{k}.pdf").write_bytes(b"%PDF")
    (P / "work/charts" / f"fig{k}.json").write_text(json.dumps({"text_blocks": [{"text": "\n".join(f["lines"])}]}))
    (P / "agent/figures" / f"fig{k}.md").write_text(f["transcription"])
try:
    report, fails = meaning.check_figure_text(P, P / "out", man, PDF)   # the bytes validate.py graded
finally:
    tempfile.tempdir = None
    _tmp.cleanup()
print(json.dumps({"report": report, "fails": fails}))

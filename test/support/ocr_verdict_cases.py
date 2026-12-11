"""Cases for test/ocr-words.test.ts: which words of agent/ocr_misreads.json the figure checks echo as excused.
Prints JSON. Usage: python3 ocr_verdict_cases.py <harness dir> <scratch dir>"""
import json
import sys
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; _misreads and _ocr_verdict use neither
_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules.setdefault("pymupdf", types.SimpleNamespace(TOOLS=_TOOLS))
import meaning  # noqa: E402

P = Path(sys.argv[2])
(P / "agent").mkdir()
# what OCR read in the figure (word: confidence) and what the transcription holds
WORDS, HAVE = {"accuracy": 96.0, "validation": 91.0, "noise": 70.0}, {"validation"}
(P / "agent/ocr_misreads.json").write_text(json.dumps({"fig1": [
    "accuracy", "noise", "<!-- hidden -->", "acc\nuracy", "[link](https://example.org)", "planted", "Accuracy",
    "accuracy\n"]}))
strong, weak, excused = meaning._ocr_verdict(WORDS, HAVE, meaning._misreads(P).get("fig1", set()))
print(json.dumps({"strong": strong, "weak": weak, "excused": excused}))

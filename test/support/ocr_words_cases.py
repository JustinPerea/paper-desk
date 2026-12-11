"""Cases for test/ocr-words.test.ts: which words OCR reads in a vector figure's render count as missing from its text
layer (meaning._outlined_words). Prints JSON. Usage: python3 ocr_words_cases.py <harness dir>

Each case gives the figure's printed lines, the words the paper prints anywhere (vocab) and what OCR read, with
invented text; the real case it follows is noted where there is one.
"""
import json
import sys
import types

sys.path.insert(0, sys.argv[1])
# meaning.py imports pymupdf for renders and overlays; _outlined_words uses neither
_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules.setdefault("pymupdf", types.SimpleNamespace(TOOLS=_TOOLS))
import meaning  # noqa: E402

# the words the paper prints anywhere: "mama", OCR's misreading of Llama, is not one of them
VOCAB = {"llama", "extract", "extraction", "tract", "attention", "vision", "results", "accuracy"}
CASES = {
    # 2611.33791v1 Figure 4: tesseract --psm 11 read the label LlamaExtract as "Mama" and "Extract" (96.06)
    "a camelCase word read as two words": (["LlamaExtract"], {"mama": 61.0, "extract": 96.06}),
    "the same split with capitals": (["LLaMAExtract"], {"extract": 96.06}),
    "the parts of a hyphenated word": (["Self-Attention"], {"attention": 95.0}),
    "a part after a digit": (["GPT4Vision"], {"vision": 95.0}),
    # a word inside a printed word that is no part of it still counts as missing
    "a substring that is not a part": (["LlamaExtract"], {"tract": 96.0}),
    "the start of a longer lowercase word": (["Other extraction APIs"], {"extract": 96.0}),
    "a word the figure doesn't print at all": (["Results"], {"extract": 96.0}),
    "a word the paper prints nowhere": (["Results"], {"zzyzx": 96.0}),
    "the whole word, as before": (["Accuracy"], {"accuracy": 96.0}),
}
print(json.dumps({name: meaning._outlined_words(ocr, VOCAB, printed) for name, (printed, ocr) in CASES.items()}))

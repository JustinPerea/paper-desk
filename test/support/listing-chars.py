"""Runs assemble_pdf.py's code-listing test (letter_widths, monospaced) on a PDF PyMuPDF writes, through the same
reading of the text layer the PDF route uses (text_dict, raw_spans, line_spans), so a change in what that reading
keeps cannot leave the test passing on made-up characters. Needs the harness's Python environment (PyMuPDF).

Usage: python -I -B listing-chars.py <harness dir>. Prints {"mono": [true | false | null, ...]}, one per line below.
"""
import ast, json, re, sys, types, unicodedata
from collections import Counter

sys.path.insert(0, sys.argv[1])
import pymupdf
from pdftext import ACCENTS, text_dict

LINES = [("cour", "make bench MODE=warm --all --pilot --wait"),
         ("helv", "The runner writes each completed row before the next call, with new ids.")]
doc = pymupdf.open()
page = doc.new_page()
for k, (font, text) in enumerate(LINES):
    page.insert_text((72, 100 + 30 * k), text, fontname=font, fontsize=10)
doc = pymupdf.open("pdf", doc.tobytes())

src = open(sys.argv[1] + "/assemble_pdf.py", encoding="utf-8").read()
WANT = {"page_chars", "letter_widths", "monospaced", "_spans", "line_spans", "raw_spans", "fold_accents",
        "NARROW_LETTERS", "WIDE_LETTERS", "_chars", "_raw", "_line_cache"}
A = {"re": re, "Counter": Counter, "unicodedata": unicodedata, "pymupdf": pymupdf, "doc": doc,
     "text_dict": text_dict, "ACCENTS": ACCENTS}
exec(compile(ast.Module(body=[n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in WANT
                              or isinstance(n, ast.Assign) and any(getattr(t, "id", None) in WANT
                                                                   or isinstance(t, ast.Tuple) and any(getattr(e, "id", None) in WANT for e in t.elts)
                                                                   for t in n.targets)],
                        type_ignores=[]), "assemble_pdf.py", "exec"), A)
missing = WANT - set(A) - {"_spans"}      # _spans is read only by an older letter_widths
assert not missing, f"not found in assemble_pdf.py: {sorted(missing)}"

# each block as the layout model gives it: its line's box and the line's text as spans
mono = []
for blk in text_dict(doc[0])["blocks"]:
    for l in blk.get("lines", []):
        line = {"bbox": l["bbox"], "spans": [{k: s[k] for k in ("text", "font", "size", "bbox")} for s in l["spans"]]}
        it = {"page": 1, "rect": pymupdf.Rect(l["bbox"]), "box": types.SimpleNamespace(textlines=[line])}
        mono.append(A["monospaced"](*A["letter_widths"](it)))
print(json.dumps({"mono": mono}))

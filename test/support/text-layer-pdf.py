"""The PDF route's reading of a real PDF's text layer: each line of pdftext.text_dict(page, accents=True), page by page.

Usage: <the harness's Python> -I -B text-layer-pdf.py <harness dir> <pdf>... Prints JSON {file name: [[line, ...] per
page]}. It needs PyMuPDF, so it runs with the harness's own interpreter.
"""
import json
import pathlib
import sys

sys.path.insert(0, sys.argv[1])
import pymupdf  # noqa: E402
import pdftext  # noqa: E402

out = {}
for path in sys.argv[2:]:
    doc = pymupdf.open(path)
    out[pathlib.Path(path).name] = [["".join(s["text"] for s in l["spans"])
                                     for b in pdftext.text_dict(page, accents=True)["blocks"] for l in b.get("lines", [])]
                                    for page in doc]
print(json.dumps(out, ensure_ascii=False))

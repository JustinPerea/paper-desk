"""Text-layer cases for test/verifier-own-pdf.test.ts.

usage: text_layer_cases.py paper <out.pdf>     writes a one-page paper of plain prose (Helvetica, no hyphens)
       text_layer_cases.py <paper_dir> <case>  on the folder the harness made from that PDF:
  own       the manifest names raw/paper.pdf, as the harness writes it
  ocr       work/ocr.pdf, a copy of raw/paper.pdf, is the manifest's text layer
  dropped   work/text.pdf is raw/paper.pdf with one body line taken out, the manifest names it, and paper.md and its
            slim view lack that line; prints the line
"""
import json
import pathlib
import re
import shutil
import sys

import pymupdf

PARAGRAPHS = [
    "We study how quiet rivers carry fine sand across wide plains during the long dry season and why some banks "
    "keep their shape while others slowly wear away under the steady flow of water.",
    "Our field notes cover twelve sites along three rivers where we walked each bank at dawn and marked the edge "
    "with small wooden stakes that we checked again at the end of every month.",
    "Banks lined with grass and low shrubs held their edge far better than bare banks, and the gap grew larger "
    "where the river bent sharply or ran over loose gravel beds.",
    "These results suggest that planting along the outer side of each bend is a simple and cheap way to slow the "
    "loss of farm land near the water.",
]

if sys.argv[1] == "paper":
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_textbox(pymupdf.Rect(72, 72, 540, 110), "How River Banks Keep Their Shape", fontsize=18, fontname="hebo")
    y = 130
    for para in PARAGRAPHS:
        rect = pymupdf.Rect(72, y, 540, y + 120)
        left = page.insert_textbox(rect, para, fontsize=11, fontname="helv")
        y += 120 - left + 14
    doc.save(sys.argv[2])
    sys.exit(0)

P, case = pathlib.Path(sys.argv[1]), sys.argv[2]
manifest = P / "work/manifest.json"
man = json.loads(manifest.read_text())
for name in ("ocr.pdf", "text.pdf"):
    (P / "work" / name).unlink(missing_ok=True)


def name_text_layer(rel):
    man["text_pdf"] = rel
    manifest.write_text(json.dumps(man, indent=1))


if case == "own":
    name_text_layer("raw/paper.pdf")
elif case == "ocr":
    shutil.copyfile(P / "raw/paper.pdf", P / "work/ocr.pdf")
    name_text_layer("work/ocr.pdf")
elif case == "dropped":
    md_path = P / "out/paper.md"
    md = md_path.read_text()
    doc = pymupdf.open(P / "raw/paper.pdf")
    # the longest printed line whose words paper.md holds once, in order (paper.md joins a paragraph's lines)
    lines = []
    for page in doc:
        for block in page.get_text("dict")["blocks"]:
            for line in block.get("lines", []):
                text = "".join(s["text"] for s in line["spans"]).strip()
                words = re.compile(r"\s+".join(map(re.escape, text.split())))
                if len(text.split()) >= 5 and len(words.findall(md)) == 1:
                    lines.append((len(text), page.number, pymupdf.Rect(line["bbox"]), text, words))
    if not lines:
        sys.exit("no printed line of five or more words appears once in paper.md")
    _, pno, rect, text, words = max(lines, key=lambda x: (x[0], x[1]))
    page = doc[pno]
    page.add_redact_annot(rect)
    page.apply_redactions()
    doc.save(P / "work/text.pdf")
    name_text_layer("work/text.pdf")
    md_path.write_text(words.sub(" ", md, count=1))
    slim = P / "out/paper.slim.md"
    if slim.exists():
        slim.write_text(words.sub(" ", slim.read_text(), count=1))
    print(text)
else:
    sys.exit(f"unknown case {case!r}")

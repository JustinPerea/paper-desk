"""Cases for test/figure-credit.test.ts: a figure's crop grown over text the PDF prints elsewhere. Prints JSON.
Usage: <harness python> figure_credit.py <paper_extract dir> <work dir>

Builds a two-page synthetic PDF (body paragraphs, numbered headings, footnotes, the harness's own synthetic chart as
Figure 1 with its caption, Table 1 with its caption and grid), runs the harness's PDF route on it, and reports the
clean bundle's accounting. Then, for each class of text, it moves one passage out of paper.md and forges the figure's
inputs the way a grown crop and a model's figure file would hold it, in three arms:
  crop+file: the passage added to the figure's crop text (manifest source_text and the chart's text_blocks) and to
             out/figures/fig1.json;
  file:      only out/figures/fig1.json holds it;
  crop:      only the crop text holds it.
Each arm runs validate.py alone on a fresh copy of the clean bundle and reports how many of the passage's words are
listed as missing under "Unaccounted runs" on the passage's page.
"""
import ast
import json
import re
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pymupdf

ROOT, WORK = Path(sys.argv[1]), Path(sys.argv[2])
HARNESS = ROOT / "harness"
ID = "2601.00001"
W, H, L, R = 612, 792, 72, 540

P1 = [
    "Synthetic widgets travel through a pipeline of sorting stations before any counter sees them. Each station holds "
    "a queue that grows when the sorter upstream releases a batch faster than the station downstream can absorb it, and "
    "the queue drains again when the batch has passed. We describe a simple model of this flow that predicts the "
    "length of every queue from the release schedule alone, and we check its predictions against counts collected by "
    "hand on a small production floor over several ordinary working weeks.",
    "The model treats each station as a buffer with a fixed service rate and a finite capacity. A batch that arrives at "
    "a full buffer waits upstream, which couples neighbouring stations and lets congestion travel backwards along the "
    "line. Our measurements show that this backward travel explains most of the delay observed at the last station, "
    "while the service rates themselves vary much less than operators expected.",
    "Throughput is recorded at the exit of the final station once per minute. A counter that misses a widget is "
    "corrected at the end of each shift from the packing slips, so the recorded series has no gaps. The comparison "
    "below uses three pipelines that differ only in the order of their sorting stations and in the size of the buffers "
    "placed between them, all other settings being held fixed for the whole period.",
]
FIG_CAPTION = "Throughput of the three synthetic pipelines per minute, with the buffer sizes chosen by the operators."
TABLE_CAPTION = ("Mean queue length at each station for the three pipelines, measured over all recorded shifts of the "
                 "study period, with each shift weighted by the number of widgets its first sorter released.")
TABLE_CAPTION_LINE2 = "weighted by the number of widgets its first sorter released."   # the caption's wrapped line
TABLE_ROW = "| Long buffers | 4.5 | 6.125 | 9.375 |"
HEADING = "3 Results for the Three Pipelines on the Floor"
SC_HEADING = "4 Discussion of Buffer Sizes Across the Floor"
BODY = ("The figure shows that the pipeline with the largest buffers keeps the highest throughput throughout the "
        "period, and that the ordering of the stations matters less once the buffers are large enough to absorb a batch.")
NOTE = ("A full week of counts covers fifteen shifts across the three pipelines on the floor, counted",
        "by the same two teams of operators who counted the shifts reported in the first section.")


def para(page, y, text, size=10.0, h=200.0):
    left = page.insert_textbox(pymupdf.Rect(L, y, R, y + h), text, fontsize=size, fontname="tiro", lineheight=1.2)
    return y + h - left + 6


def marked(page, y, text, mark):
    """A body line that ends in a raised footnote mark."""
    page.insert_text((L, y), text, fontsize=10, fontname="tiro")
    page.insert_text((L + pymupdf.get_text_length(text, "tiro", 10) + 1, y - 4), mark, fontsize=6, fontname="tiro")


def small_caps(page, y, text):
    """A numbered heading in small capitals: the number and each capitalised word's initial at 12 pt, the rest in
    capitals at 9.6 pt (ICLR's style); the body is 10 pt."""
    x = L
    for k, word in enumerate(text.split()):
        big = word if k == 0 else word[0] if word[0].isupper() else ""
        for part, size in ((big, 12.0), (word[len(big):].upper(), 9.6)):
            if part:
                page.insert_text((x, y), part, fontsize=size, fontname="tiro")
                x += pymupdf.get_text_length(part, "tiro", size)
        x += pymupdf.get_text_length(" ", "tiro", 12.0)


def build_pdf(out):
    doc = pymupdf.open()
    p = doc.new_page(width=W, height=H)
    p.insert_text((L, 80), "Queue Lengths in Synthetic Widget Pipelines", fontsize=16, fontname="tibo")
    p.insert_text((L, 112), "1 Introduction to Widget Queue Flow", fontsize=12, fontname="tibo")
    y = para(p, para(p, 122, P1[0]), P1[1])
    p.insert_text((L, y + 12), "2 Measuring the Throughput of Every Station", fontsize=12, fontname="tibo")
    y = para(p, y + 22, P1[2])
    marked(p, y + 10, "Counts were checked twice by separate teams of operators on the production floor", "1")
    p.insert_text((L, y + 22), "and the two tallies agreed on every shift that we report in the tables and figures here.",
                  fontsize=10, fontname="tiro")
    p.draw_line((L, 700), (L + 150, 700), width=0.4)
    p.insert_text((L, 714), "1", fontsize=5, fontname="tiro")
    p.insert_text((L + 4, 717), "The second team counted from video recordings made at the exit of the final station.",
                  fontsize=8, fontname="tiro")

    p2 = doc.new_page(width=W, height=H)
    chart = pymupdf.open(HARNESS / "tests/chart_panels/synth.pdf")
    fh = (R - L) * 756 / 504 * 0.38
    p2.show_pdf_page(pymupdf.Rect(L, 50, R, 50 + fh), chart, 0, clip=pymupdf.Rect(0, 0, 504, 756 * 0.38))
    y = para(p2, 50 + fh + 8, f"Figure 1: {FIG_CAPTION}", size=9, h=40)
    p2.insert_text((L, y + 14), HEADING, fontsize=12, fontname="tibo")
    y = para(p2, y + 24, BODY)
    marked(p2, y + 8, "Operators preferred the long buffers once they had seen a full week of counts", "2")
    p2.insert_text((L, y + 20), "from the floor, and kept them for the rest of the measurement period described here.",
                   fontsize=10, fontname="tiro")
    # the label set bold with no punctuation after its number (as Springer's "Fig. 1 Linear ..."), then two lines
    p2.insert_text((L, y + 40), "Table 1", fontsize=9, fontname="tibo")
    cut = TABLE_CAPTION.index("each shift weighted")
    p2.insert_text((L + pymupdf.get_text_length("Table 1 ", "tibo", 9), y + 40), TABLE_CAPTION[:cut].strip(), fontsize=9, fontname="tiro")
    p2.insert_text((L, y + 51), TABLE_CAPTION[cut:], fontsize=9, fontname="tiro")
    y += 58
    rows = [["Pipeline", "Station A", "Station B", "Station C"], ["Short buffers", "12.5", "18.25", "31.75"],
            ["Long buffers", "4.5", "6.125", "9.375"], ["Reordered", "7.25", "11.5", "14.625"]]
    p2.draw_line((L, y), (R, y), width=0.6)
    for r, row in enumerate(rows):
        for c, cell in enumerate(row):
            p2.insert_text((L + 4 + c * 115, y + 14 + r * 16), cell, fontsize=9, fontname="tiro")
    p2.draw_line((L, y + 18), (R, y + 18), width=0.4)
    y += 14 + len(rows) * 16
    p2.draw_line((L, y - 8), (R, y - 8), width=0.6)
    small_caps(p2, y + 12, SC_HEADING)
    para(p2, y + 20, "Across the three pipelines the reordered line sits between the other two at every station, which "
                    "matches the prediction of the buffer model without any fitted parameter beyond the measured service rates.")
    p2.draw_line((L, 640), (L + 150, 640), width=0.4)
    p2.insert_text((L, 652), "2", fontsize=5, fontname="tiro")
    p2.insert_text((L + 4, 655), NOTE[0], fontsize=8, fontname="tiro")
    p2.insert_text((L, 665), NOTE[1], fontsize=8, fontname="tiro")
    doc.save(out)


def toks(t):
    return re.findall(r"[a-z0-9]+", t.lower())


def report(bundle):
    """(verdict, figure credit, unaccounted runs as (page, missing Counter))."""
    rep = (bundle / "out/validation_report.md").read_text()
    verdict = re.search(r"\*\*Verdict: (\w+)\*\*", rep).group(1)
    fig = int(re.search(r"^\| figure text → transcription / figure JSON \| (\d+) \|", rep, re.M).group(1))
    runs = [(int(m.group(1)), Counter(ast.literal_eval(m.group(2))))
            for m in re.finditer(r"^- p(\d+): .*? — missing: (\{[^}]*\})", rep, re.M)]
    return verdict, fig, runs


# class -> (page, passage as paper.md holds it)
CLASSES = {
    "body": (2, BODY),
    "other caption": (2, TABLE_CAPTION),
    "other caption, wrapped line": (2, TABLE_CAPTION_LINE2),
    "heading": (2, HEADING),
    "small-capitals heading": (2, SC_HEADING.upper()),   # paper.md holds it as printed, in capitals
    "footnote": (2, f"{NOTE[0]} {NOTE[1]}"),
    "own caption": (2, FIG_CAPTION),
    "table cells": (2, TABLE_ROW),
}


def forge(bundle, passage, arm):
    md_path = bundle / "out/paper.md"
    md = md_path.read_text()
    assert md.count(passage) == 1, (passage, md.count(passage))
    md_path.write_text(md.replace(passage, ""))
    if arm in ("crop+file", "crop"):
        man_path = bundle / "work/manifest.json"
        man = json.loads(man_path.read_text())
        fig = next(f for f in man["figures"] if f["id"] == "fig1")
        fig["source_text"] += "\n" + passage
        man_path.write_text(json.dumps(man))
        cj = bundle / "work/charts/fig1.json"
        c = json.loads(cj.read_text())
        c["text_blocks"].append({"bbox": [0, 0, 1, 1], "text": passage})
        cj.write_text(json.dumps(c))
    if arm in ("crop+file", "file"):
        (bundle / "out/figures/fig1.json").write_text(json.dumps({"text": passage}))


def main():
    WORK.mkdir(parents=True, exist_ok=True)
    pdf = WORK / f"{ID}.pdf"
    build_pdf(pdf)
    run = subprocess.run([sys.executable, "-c", "import sys; sys.path.insert(0, sys.argv[1]); "
                          "sys.argv = ['paper-extract', 'run', sys.argv[2], '--route', 'pdf', '--out', sys.argv[3]]; "
                          "from harness.cli import main; sys.exit(main())", str(ROOT), str(pdf), str(WORK / "out")],
                         capture_output=True, text=True)
    clean = WORK / "out" / ID
    if run.returncode != 0:
        print(json.dumps({"error": run.stdout[-3000:] + run.stderr[-3000:]}))
        return
    verdict, fig, runs = report(clean)
    md = (clean / "out/paper.md").read_text()
    result = {"clean": {"verdict": verdict, "figure_credit": fig, "unaccounted": len(runs),
                        "passages_in_md": {k: md.count(v) for k, (_, v) in CLASSES.items()}}, "cases": {}}
    for name, (page, passage) in CLASSES.items():
        for arm in ("crop+file", "file", "crop"):
            b = WORK / "cases" / f"{name.replace(' ', '-')}-{arm.replace('+', '-')}"
            shutil.copytree(clean, b)
            forge(b, passage, arm)
            v = subprocess.run([sys.executable, str(HARNESS / "validate.py"), str(b)], capture_output=True, text=True)
            if not (b / "out/validation_report.md").exists():
                result["cases"][f"{name}/{arm}"] = {"error": v.stderr[-2000:]}
                continue
            _, fig, runs = report(b)
            moved = Counter(toks(passage))
            missing = sum((c for pg, c in runs if pg == page), Counter())
            result["cases"][f"{name}/{arm}"] = {"moved": sum(moved.values()), "listed": sum((missing & moved).values()),
                                                "figure_credit": fig}
            shutil.rmtree(b)
    print(json.dumps(result, indent=1))


main()

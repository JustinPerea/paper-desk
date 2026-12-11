"""What the figure check takes as its reference from a paper folder's work/, as JSON on stdout.

usage: rerun_snapshot.py <paper folder>

- figures: work/manifest.json's figure entries, whole;
- charts: every work/charts file, parsed, with "file" (a path chart_points writes) cut to its base name;
- figsrc: per work/figsrc PDF, each page's size, text and drawing count. The verifier renders these for a vector
  figure; their bytes change on every run (the PDF writer's own ids), so the pages are compared, not the bytes.
"""
import json
import os
import sys
from pathlib import Path

import pymupdf

P = Path(sys.argv[1])
W = P / "work"


def chart(path):
    d = json.loads(path.read_text())
    if isinstance(d, dict) and isinstance(d.get("file"), str):
        d["file"] = os.path.basename(d["file"])
    return d


def pages(path):
    with pymupdf.open(path) as doc:
        return [{"rect": [round(v, 2) for v in p.rect], "text": p.get_text("text"), "drawings": len(p.get_drawings())}
                for p in doc]


charts_dir, figsrc_dir = W / "charts", W / "figsrc"
print(json.dumps({
    "figures": json.loads((W / "manifest.json").read_text())["figures"],
    "charts": {c.name: chart(c) for c in sorted(charts_dir.glob("*.json"))} if charts_dir.is_dir() else {},
    "figsrc": {f.name: pages(f) for f in sorted(figsrc_dir.glob("*.pdf"))} if figsrc_dir.is_dir() else {},
}, sort_keys=True, ensure_ascii=False))

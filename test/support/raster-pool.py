"""Runs raster_chart.measure_paper, stage 4b's worker processes, with a stand-in worker whose measuring is scripted by
each image's file name (test/support/raster_pool_work.py), and prints what happened as JSON.

usage: raster-pool.py <harness dir>
Each image is a PNG header giving its size, or a file whose size can't be read. The test Python has neither numpy nor
PyMuPDF and these cases use neither, so empty stand-ins take their place when they are missing. run_figure, which the
stage falls back to, is replaced by one that records the figure, so nothing here decodes or measures an image.
"""
import contextlib
import io
import json
import os
import shutil
import struct
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
TMP = Path(tempfile.mkdtemp(prefix="raster-pool-"))
sys.path.insert(0, sys.argv[1])
try:
    import numpy  # noqa: F401
    import pymupdf  # noqa: F401
except ImportError:
    for m in ("numpy", "pymupdf"):
        (TMP / "stubs" / m).mkdir(parents=True)
        (TMP / "stubs" / m / "__init__.py").write_text("")
    sys.path.insert(0, str(TMP / "stubs"))
import raster_chart as rc  # noqa: E402

WORKER = [sys.executable, str(HERE / "raster_pool_work.py")]


def png(w, h):
    return b"\x89PNG\r\n\x1a\n" + struct.pack(">I", 13) + b"IHDR" + struct.pack(">II", w, h) + b"\x08\x02\x00\x00\x00"


def jpeg(w, h, dht_first=False):
    app0 = b"\xff\xe0" + struct.pack(">H", 16) + b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    dht = b"\xff\xc4" + struct.pack(">H", 5) + b"\x00\x00\x00"
    sof = b"\xff\xc0" + struct.pack(">HBHHB", 17, 8, h, w, 3) + b"\x01\x22\x00\x02\x11\x01\x03\x11\x01"
    return b"\xff\xd8" + app0 + (dht if dht_first else b"") + sof


def paper(name, figures):
    """A paper directory with TeX-route figures: figures maps an id to [(file name, bytes)]."""
    P = TMP / name
    (P / "raw/src").mkdir(parents=True)
    for files in figures.values():
        for f, data in files:
            (P / "raw/src" / f).write_bytes(data)
    man = {"figures": [{"id": fid, "sources": [f for f, _ in files]} for fid, files in figures.items()]}
    return P, man


def run(P, man, **kw):
    """measure_paper on every figure: the rows it yields, the images placed in work/charts in order, the files there
    afterwards, the figures run_figure was called for, what the workers logged and what was printed."""
    log = TMP / f"{P.name}.log"
    log.write_text("")
    os.environ["RASTER_POOL_LOG"] = str(log)
    placed, by_hand, folders, left = [], [], [], []
    place = rc._place

    def recorded_place(P, d, name, row):
        placed.append(name)
        folders.append(d)
        place(P, d, name, row)

    def run_figure(P, man, fig, doc, want=(), keep_empty=True):
        by_hand.append(fig["id"])
        return [(fig["id"] + " in this process", 1, 0, 0)]

    rc._place, rc.run_figure = recorded_place, run_figure
    out, err = io.StringIO(), io.StringIO()
    rows = []
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        for fig, got, msg in rc.measure_paper(P, man, None, man["figures"], command=WORKER, **kw):
            rows.append([fig["id"], [list(r) for r in got], msg])
            left += [str(d) for d in folders if d.exists()]    # a figure's job folders are gone once it is written
    rc._place = place
    charts = P / "work/charts"
    files = {f.name: f.read_bytes().decode() for f in sorted(charts.iterdir())} if charts.exists() else {}
    ran = [json.loads(line) for line in log.read_text().splitlines()]
    return {"rows": rows, "placed": placed, "files": files, "by_hand": by_hand, "ran": ran,
            "stdout": out.getvalue(), "stderr": err.getvalue(), "folders_left": left}


def mb(px):
    return rc.WORKER_BASE_MB + rc.WORKER_MB_PER_MPX * px / 1e6


def refuse(*a, **kw):
    raise OSError("no processes")


out = {}

# Figures finish out of order (the first image is the slowest), with a failing measurement, an undecodable image, an
# image with no panel whose stale files are removed, and worker output printed only for images run_figure measures.
P, man = paper("order", {
    "f1": [("a-ok-1.5.png", png(100, 100)), ("b-ok-0.05.png", png(100, 100))],
    "f2": [("c-noisy-0.05.png", png(100, 100))],
    "f3": [("x-ok-0.05.png", png(100, 100)), ("y-analyse-0.05.png", png(100, 100)), ("z-noisy-0.05.png", png(100, 100))],
    "f4": [("p-noisy-0.05.png", png(100, 100)), ("q-load-0.05.png", png(100, 100))],
    "f5": [("e-empty-0.05.png", png(100, 100))],
})
(P / "work/charts").mkdir(parents=True)
(P / "work/charts/f5_raster.json").write_text("from an earlier run")
(P / "work/charts/f5_raster.png").write_text("from an earlier run")
out["order"] = run(P, man, workers=3, budget_mb=10_000)

# Memory: 2 Mpx images can't run two at once under a 1,000 MB budget; a 4 Mpx one is over it alone and runs by itself.
P, man = paper("memory", {
    "g1": [("big1-ok-0.3.png", png(2000, 1000)), ("big2-ok-0.3.png", png(2000, 1000)),
           ("s1-ok-0.3.png", png(300, 300)), ("s2-ok-0.3.png", png(300, 300))],
    "g2": [("huge-ok-0.3.png", png(2000, 2000)), ("s3-ok-0.3.png", png(300, 300)), ("s4-ok-0.3.png", png(300, 300))],
})
out["memory"] = run(P, man, workers=4, budget_mb=1000)
out["memory"]["estimates"] = {"big1": mb(2e6), "big2": mb(2e6), "s1": mb(9e4), "s2": mb(9e4), "huge": mb(4e6),
                              "s3": mb(9e4), "s4": mb(9e4)}
out["memory"]["budget"] = 1000

# A worker dies: h2's image has no readable size, so it runs alone, after h1 is written; h2 and h3 go to run_figure.
P, man = paper("dies", {
    "h1": [("h1a-ok-0.05.png", png(100, 100))],
    "h2": [("h2a-die-0.2.png", b"not an image")],
    "h3": [("h3a-ok-0.05.png", png(100, 100))],
})
out["dies"] = run(P, man, workers=2, budget_mb=1000)

# A worker stopped by a signal with no other beside it (n2's size is unreadable, so it runs alone): the image fails its
# figure, and the other figures are still measured by workers.
P, man = paper("killed_alone", {
    "n1": [("n1a-ok-0.05.png", png(100, 100))],
    "n2": [("n2a-kill-0.1.png", b"not an image")],
    "n3": [("n3a-ok-0.05.png", png(100, 100))],
})
out["killed_alone"] = run(P, man, workers=2, budget_mb=1000)

# A worker stopped by a signal while another ran beside it may have been short of memory because of the other: the
# figures not yet written go to run_figure.
P, man = paper("killed_beside", {
    "o1": [("o1a-kill-0.3.png", png(100, 100)), ("o1b-ok-0.6.png", png(100, 100))],
    "o2": [("o2a-ok-0.05.png", png(100, 100))],
})
out["killed_beside"] = run(P, man, workers=2, budget_mb=1000)

# Listing a PDF-route figure decodes its embedded image in the stage: r2's decode (400 MB, a stand-in for
# _decode_mb) waits until r1's 2 Mpx worker (750 MB) is done, under a 1,000 MB budget.
P, man = paper("decode", {"r1": [("r1a-ok-0.6.png", png(2000, 1000))], "r2": [("r2a-ok-0.05.png", png(100, 100))]})
real_decode, real_jobs, listed_at = rc._decode_mb, rc.figure_jobs, {}


def figure_jobs(P, man, fig, doc):
    listed_at[fig["id"]] = time.time()
    return real_jobs(P, man, fig, doc)


rc._decode_mb = lambda doc, fig: 400.0 if fig["id"] == "r2" else 0.0
rc.figure_jobs = figure_jobs
try:
    out["decode"] = run(P, man, workers=2, budget_mb=1000)
finally:
    rc._decode_mb, rc.figure_jobs = real_decode, real_jobs
out["decode"]["listed_at"] = listed_at

# One CPU: no workers, every figure by run_figure.
P, man = paper("one_cpu", {"k1": [("k1a-ok-0.05.png", png(100, 100))], "k2": [("k2a-ok-0.05.png", png(100, 100))]})
out["one_cpu"] = run(P, man, workers=1, budget_mb=1000)

# No worker process can start.
real_run = rc.safe_exec.run
rc.safe_exec.run = refuse
try:
    P, man = paper("cant_start", {"m1": [("m1a-ok-0.05.png", png(100, 100))], "m2": [("m2a-ok-0.05.png", png(100, 100))]})
    out["cant_start"] = run(P, man, workers=2, budget_mb=1000)
finally:
    rc.safe_exec.run = real_run

out["parent_omp"] = os.environ.get("OMP_THREAD_LIMIT")
src = TMP / "sizes"
src.mkdir()
cases = {"png": png(300, 200), "jpeg": jpeg(640, 480), "jpeg_dht_first": jpeg(64, 48, True),
         "truncated_jpeg": jpeg(640, 480)[:25], "jpeg_height_later": jpeg(640, 0), "png_no_width": png(0, 10),
         "text": b"hello"}
for k, data in cases.items():
    (src / k).write_bytes(data)
out["pixels"] = {k: rc.source_pixels(("file", str(src / k))) for k in cases}
out["pixels"]["missing"] = rc.source_pixels(("file", str(src / "nothing here")))
out["budget_mb"] = rc.memory_budget_mb()
out["cpus"] = rc.cpus()
shutil.rmtree(TMP)
print(json.dumps(out))

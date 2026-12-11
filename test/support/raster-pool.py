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
import signal
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
TMP = Path(tempfile.mkdtemp(prefix="raster-pool-"))
# no __pycache__ in the harness from the workers and stages started here. Under npm test the offline runner already
# sets this; it is set again for a run of this script by hand, where -B alone would not reach a child.
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"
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
# a worker that runs the real measure_job (test/support/raster_pool_measure.py), with the stand-in modules if any
MEASURE = [sys.executable, str(HERE / "raster_pool_measure.py"), sys.argv[1], str(TMP / "stubs")]
RUN_FIGURE = rc.run_figure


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
    (P / "work").mkdir()    # as a run has it: the manifest stage 4b reads is there
    for files in figures.values():
        for f, data in files:
            (P / "raw/src" / f).write_bytes(data)
    man = {"figures": [{"id": fid, "sources": [f for f, _ in files]} for fid, files in figures.items()]}
    return P, man


# "stage": stage 4b's process on its own, measuring a paper's figures with the stand-in worker, as a test stops it.
# argv: HARNESS stage PAPER MANIFEST_JSON WORKERS
if len(sys.argv) > 2 and sys.argv[2] == "stage":
    for _ in rc.measure_paper(Path(sys.argv[3]), json.loads(Path(sys.argv[4]).read_text()), None,
                              json.loads(Path(sys.argv[4]).read_text())["figures"], command=WORKER,
                              workers=int(sys.argv[5]), budget_mb=10_000):
        pass
    sys.exit(0)


def gone(pid, wait=5.0):
    """True once pid has exited (a zombie waiting for its new parent to reap it counts as exited)."""
    end = time.monotonic() + wait
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        try:
            if Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z":
                return True
        except OSError:
            pass
        time.sleep(0.05)
    return False


def stopped_stage(name, sig, n=3):
    """The stage measuring n images, each worker with a tesseract child, stopped as the harness stops a stage: sig to
    its whole process group (the extract tool's timeout, the TeX route's budget). Which of them are still running."""
    P, man = paper(name, {f"{name}{i}": [(f"{name}{i}a-hang-0.png", png(100, 100))] for i in range(n)})
    (TMP / f"{name}.json").write_text(json.dumps(man))
    pids = TMP / f"{name}-pids"
    pids.mkdir()
    env = dict(os.environ, RASTER_POOL_LOG=str(TMP / f"{name}.log"), RASTER_POOL_PIDS=str(pids),
               PYTHONDONTWRITEBYTECODE="1")
    stage = subprocess.Popen([sys.executable, __file__, sys.argv[1], "stage", str(P), str(TMP / f"{name}.json"), str(n)],
                             env=env, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    end = time.monotonic() + 30
    while len(list(pids.glob("*-worker.pid"))) < n and time.monotonic() < end:
        time.sleep(0.05)
    time.sleep(0.2)
    os.killpg(stage.pid, sig)
    try:
        rc_ = stage.wait(15)
    except subprocess.TimeoutExpired:
        stage.kill()
        rc_ = "still running"
    started = {f.stem: int(f.read_text()) for f in pids.glob("*.pid")}
    left = sorted(k for k, pid in started.items() if not gone(pid))
    for k in left:  # leave nothing running after the test
        with contextlib.suppress(ProcessLookupError):
            os.kill(started[k], signal.SIGKILL)
    # the stage had no chance to remove its job folders: they are left in the paper's work folder, which the next run
    # empties, and not in the system's temporary folder
    return {"started": sorted(started), "left": left, "returncode": rc_,
            "work_left": sorted(p.name[:len("raster-chart-")] for p in (P / "work").iterdir())}


def run(P, man, command=WORKER, **kw):
    """measure_paper on every figure: the rows it yields, the images placed in work/charts in order, the files there
    afterwards, the figures run_figure was called for, what the workers logged and what was printed."""
    log = TMP / f"{P.name}.log"
    log.write_text("")
    os.environ["RASTER_POOL_LOG"] = str(log)
    running = TMP / f"{P.name}-running"
    running.mkdir()
    os.environ["RASTER_POOL_RUNNING"] = str(running)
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
        for fig, got, msg in rc.measure_paper(P, man, None, man["figures"], command=command, **kw):
            rows.append([fig["id"], [list(r) for r in got], msg])
            left += [str(d) for d in folders if d.exists()]    # a figure's job folders are gone once it is written
    rc._place = place
    del os.environ["RASTER_POOL_RUNNING"]
    charts = P / "work/charts"
    files = {f.name: f.read_bytes().decode() for f in sorted(charts.iterdir())} if charts.exists() else {}
    ran = [json.loads(line) for line in log.read_text().splitlines()]
    # where the job folders were made: the paper's work folder, not the system's temporary folder
    roots = sorted({str(d.parent.parent.relative_to(P)) if d.is_relative_to(P) else "outside the paper" for d in folders})
    return {"rows": rows, "placed": placed, "files": files, "by_hand": by_hand, "ran": ran,
            "stdout": out.getvalue(), "stderr": err.getvalue(), "folders_left": left, "job_roots": roots,
            "work_left": sorted(p.name for p in (P / "work").iterdir() if p.name != "charts")}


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

# Memory: two 2 Mpx images can't run at once under the budget, though one can beside a small image; a 16 Mpx image is
# over the budget alone and runs by itself.
budget = 2 * mb(2e6) - 100
assert mb(2e6) + mb(9e4) <= budget < mb(16e6)
P, man = paper("memory", {
    "g1": [("big1-ok-0.3.png", png(2000, 1000)), ("big2-ok-0.3.png", png(2000, 1000)),
           ("s1-ok-0.3.png", png(300, 300)), ("s2-ok-0.3.png", png(300, 300))],
    "g2": [("huge-ok-0.3.png", png(4000, 4000)), ("s3-ok-0.3.png", png(300, 300)), ("s4-ok-0.3.png", png(300, 300))],
})
out["memory"] = run(P, man, workers=4, budget_mb=budget)
out["memory"]["estimates"] = {"big1": mb(2e6), "big2": mb(2e6), "s1": mb(9e4), "s2": mb(9e4), "huge": mb(16e6),
                              "s3": mb(9e4), "s4": mb(9e4)}
out["memory"]["budget"] = budget

# A worker dies: h2's image has no readable size, so it runs alone, after h1 is written; h2 and h3 go to run_figure.
P, man = paper("dies", {
    "h1": [("h1a-ok-0.05.png", png(100, 100))],
    "h2": [("h2a-die-0.2.png", b"not an image")],
    "h3": [("h3a-ok-0.05.png", png(100, 100))],
})
out["dies"] = run(P, man, workers=2, budget_mb=10_000)

# A worker stopped by a signal with no other beside it (n2's size is unreadable, so it runs alone): the image fails its
# figure, and the other figures are still measured by workers.
P, man = paper("killed_alone", {
    "n1": [("n1a-ok-0.05.png", png(100, 100))],
    "n2": [("n2a-kill-0.1.png", b"not an image")],
    "n3": [("n3a-ok-0.05.png", png(100, 100))],
})
out["killed_alone"] = run(P, man, workers=2, budget_mb=10_000)

# A worker stopped by a signal while another ran beside it may have been short of memory because of the other: its
# image is measured again with no other worker running, and its figure fails only if that run is stopped too. Each
# paper runs with its figures in both orders, so different images run beside the one that is stopped.
for name, figures in (
    # o1a is stopped every time it runs, beside o1b (one order) or o2a (the other), then alone
    ("again_dies", {"o1": [("o1a-kill-0.3.png", png(100, 100)), ("o1b-ok-0.6.png", png(100, 100))],
                    "o2": [("o2a-ok-0.05.png", png(100, 100))]}),
    # q1a is stopped only while another worker runs, so its run alone measures it
    ("again_ok", {"q1": [("q1a-killbeside-0.5.png", png(100, 100))],
                  "q2": [("q2a-ok-1.5.png", png(100, 100))], "q3": [("q3a-ok-0.05.png", png(100, 100))]}),
):
    for order in ("ab", "ba"):
        ids = list(figures) if order == "ab" else list(reversed(figures))
        P, man = paper(f"{name}_{order}", {k: figures[k] for k in ids})
        out[f"{name}_{order}"] = run(P, man, workers=2, budget_mb=10_000)

# Listing a PDF-route figure decodes its embedded image in the stage: r2's decode (400 MB, a stand-in for
# _decode_mb) waits until r1's 2 Mpx worker is done, under a budget 200 MB over that worker's estimate.
P, man = paper("decode", {"r1": [("r1a-ok-0.6.png", png(2000, 1000))], "r2": [("r2a-ok-0.05.png", png(100, 100))]})
real_decode, real_jobs, listed_at = rc._decode_mb, rc.figure_jobs, {}


def figure_jobs(P, man, fig, doc):
    listed_at[fig["id"]] = time.time()
    return real_jobs(P, man, fig, doc)


rc._decode_mb = lambda doc, fig: 400.0 if fig["id"] == "r2" else 0.0
rc.figure_jobs = figure_jobs
try:
    out["decode"] = run(P, man, workers=2, budget_mb=mb(2e6) + 200)
finally:
    rc._decode_mb, rc.figure_jobs = real_decode, real_jobs
out["decode"]["listed_at"] = listed_at

# The size limit. b1 (PNG) and b2 (JPEG) are headers only, claiming 30000 x 30000 and 20000 x 20000 pixels, and e1 is
# a PDF-route figure whose page lists a 40000 x 30000 embedded image. Each fails its figure with the limit's message,
# through real workers and in this process, and nothing is decoded: here PyMuPDF's Pixmap is replaced by one that
# counts, and the workers get stand-in modules whose Pixmap raises.
BOMB = TMP / "bomb-stubs"
for m, body in (("numpy", ""), ("pymupdf", "def Pixmap(*a, **k):\n    raise AssertionError('decoded')\n")):
    (BOMB / m).mkdir(parents=True)
    (BOMB / m / "__init__.py").write_text(body)


class Rect:
    """As much of PyMuPDF's Rect as figure_image and _decode_mb use before the limit, when the stand-in has none."""

    def __init__(self, r):
        self.x0, self.y0, self.x1, self.y1 = r

    def __and__(self, o):
        return Rect((max(self.x0, o.x0), max(self.y0, o.y0), min(self.x1, o.x1), min(self.y1, o.y1)))

    def get_area(self):
        return max(0, self.x1 - self.x0) * max(0, self.y1 - self.y0)


class Page:
    def get_image_info(self, xrefs=False):
        return [{"xref": 7, "bbox": (0, 0, 100, 100), "width": 40000, "height": 30000}]


def too_large(w, h):
    try:
        rc.too_large(w, h)
    except rc.ImageTooLarge as e:
        return str(e)
    return None


decoded, real = [], {k: getattr(rc.pymupdf, k, None) for k in ("Pixmap", "Rect")}
rc.pymupdf.Pixmap = lambda *a, **k: decoded.append(a)
rc.pymupdf.Rect = real["Rect"] or Rect
pythonpath, rc.run_figure = os.environ.get("PYTHONPATH"), RUN_FIGURE
os.environ["PYTHONPATH"] = os.pathsep.join(p for p in (str(BOMB), pythonpath) if p)
cap = out["cap"] = {"max_image_px": rc.MAX_IMAGE_PX, "sandbox_mb": rc.SANDBOX_MB, "at_limit": too_large(rc.MAX_IMAGE_PX, 1),
                    "over_limit": too_large(rc.MAX_IMAGE_PX + 1, 1)}
try:
    P, man = paper("cap", {"b1": [("b1.png", png(30000, 30000))], "b2": [("b2.jpg", jpeg(20000, 20000))]})
    E = TMP / "cap-pdf"
    (E / "work").mkdir(parents=True)
    for key, P, man, doc in (("files", P, man, None),
                             ("embedded", E, {"figures": [{"id": "e1", "page": 1, "bbox": [0, 0, 100, 100]}]}, [Page()])):
        for how, kw in (("workers", {"workers": 2, "budget_mb": 10_000}), ("one_by_one", {"workers": 1})):
            printed = io.StringIO()
            with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(printed):
                cap[f"{key}_{how}"] = [[f["id"], [list(r) for r in got], msg]
                                       for f, got, msg in rc.measure_paper(P, man, doc, man["figures"], **kw)]
            cap[f"{key}_{how}_printed"] = printed.getvalue()
finally:
    for k, v in real.items():
        if v is None:
            delattr(rc.pymupdf, k)
        else:
            setattr(rc.pymupdf, k, v)
    if pythonpath is None:
        del os.environ["PYTHONPATH"]
    else:
        os.environ["PYTHONPATH"] = pythonpath
cap["decoded"] = len(decoded)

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

# Job folders a stopped stage left in the paper's work folder: a folder (holding a link out of the paper), a file and a
# link of that name. The stage removes them before it measures, with workers and without, and follows no link.
out["leftovers"] = {}
for how, kw in (("workers", {"workers": 2, "budget_mb": 10_000}), ("one_by_one", {"workers": 1, "budget_mb": 1000})):
    P, man = paper(f"left_{how}", {"l1": [("l1a-ok-0.05.png", png(100, 100))]})
    outside = TMP / f"left_{how}-outside"
    outside.mkdir()
    (outside / "keep.txt").write_text("kept")
    old = P / "work/raster-chart-old"
    old.mkdir()
    (old / "job.json").write_text("{}")
    (old / "image.npy").write_bytes(b"left")
    (old / "out").symlink_to(outside, target_is_directory=True)
    (P / "work/raster-chart-file").write_text("left")
    (P / "work/raster-chart-link").symlink_to(outside, target_is_directory=True)
    (P / "work/other").mkdir()      # not a job folder
    r = run(P, man, **kw)
    out["leftovers"][how] = {"rows": r["rows"], "work_left": r["work_left"], "outside": sorted(os.listdir(outside))}

# A worker stopped by SIGKILL while the tesseract it started runs, beside another worker: when its image is measured
# again on its own, that tesseract has gone too. Linux's parent-death signal does it; other systems have none.
if sys.platform.startswith("linux"):
    pids = TMP / "tess-pids"
    pids.mkdir()
    os.environ["RASTER_POOL_PIDS"] = str(pids)
    P, man = paper("tess", {"t1": [("t1a-tess-0.png", png(100, 100))], "t2": [("t2a-ok-2.png", png(100, 100))]})
    r = run(P, man, command=MEASURE, workers=2, budget_mb=10_000)
    del os.environ["RASTER_POOL_PIDS"]
    tess = pids / "t1a-tesseract.pid"
    again = pids / "t1a-again.json"
    if tess.exists() and not gone(int(tess.read_text()), 0.5):   # leave nothing running after the test
        with contextlib.suppress(ProcessLookupError):
            os.kill(int(tess.read_text()), signal.SIGKILL)
    out["tesseract"] = {"rows": r["rows"], "stdout": r["stdout"], "started": tess.exists(),
                        "again": json.loads(again.read_text()) if again.exists() else None}
else:
    out["tesseract"] = None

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
out["stopped_term"] = stopped_stage("st", signal.SIGTERM)
out["stopped_kill"] = stopped_stage("sk", signal.SIGKILL)
shutil.rmtree(TMP)
print(json.dumps(out))

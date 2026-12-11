"""A worker for test/support/raster-pool.py that runs the real `raster_chart.measure_job`, with decoding, measuring and
writing replaced, so the programs it starts are started as a real worker starts them.

usage: raster_pool_measure.py <harness dir> <stand-in modules dir> <job folder>
The image's file name says what measuring it does: "<label>-<what>-<seconds>". "tess" starts a stand-in tesseract
through safe_exec.run; the stand-in writes its process id to RASTER_POOL_PIDS/<label>-tesseract.pid, stops the worker
with SIGKILL, as the kernel stops one out of memory, and sleeps. Measured again, the image first records in
RASTER_POOL_PIDS/<label>-again.json whether that stand-in was still running when this worker started, then succeeds.
"ok" sleeps <seconds> and succeeds.
"""
import json
import os
import sys
import time
from pathlib import Path

d = Path(sys.argv[3])
job = json.loads((d / "job.json").read_text())
label, what, secs = Path(job["source"][1]).stem.split("-")
pids = Path(os.environ["RASTER_POOL_PIDS"])
first = pids / f"{label}-tesseract.pid"


def running(pid):
    """Is pid running? A process that has ended and waits for its parent to collect it is not."""
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] not in ("Z", "X")
    except OSError:
        return False


# before anything else this worker does: was the first run's tesseract still there when it started?
if what == "tess" and first.exists():
    (pids / f"{label}-again.json").write_text(json.dumps({"tesseract_running": running(int(first.read_text()))}))

sys.path.insert(0, sys.argv[1])
if Path(sys.argv[2]).is_dir():
    sys.path.insert(0, sys.argv[2])
import raster_chart as rc  # noqa: E402
import safe_exec  # noqa: E402

TESSERACT = ("import os, pathlib, signal, sys, time; pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); "
             "os.kill(os.getppid(), signal.SIGKILL); time.sleep(60)")


class Image:
    shape = (100, 100)


def load_source(src):
    return Image()


def analyse(arr, tol, want):
    if what == "tess" and not first.exists():
        # its output captured, as raster_chart runs tesseract: it holds none of the worker's own pipes to the stage
        safe_exec.run([sys.executable, "-c", TESSERACT, str(first)], capture_output=True)
    else:
        time.sleep(float(secs))
    return "", None


def write_image(d, fig, name, where, shape, out, overlay, keep_empty):
    charts = d / "work/charts"
    charts.mkdir(parents=True)
    (charts / f"{name}_raster.json").write_text(json.dumps({"figure": fig["id"], "image": label}))
    (charts / f"{name}_raster.png").write_bytes(label.encode())
    return [name, 1, 0, 0]


rc.load_source, rc.analyse, rc.write_image = load_source, analyse, write_image
rc.measure_job(d)

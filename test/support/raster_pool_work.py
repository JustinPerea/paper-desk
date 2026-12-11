"""A stand-in for `raster_chart.py --measure <job folder>` in test/support/raster-pool.py.

The image's file name says what measuring it does. A name is "<label>-<what>-<seconds>"; after sleeping that long:
"ok" writes the image's files into the job folder and returns a row, "noisy" does the same and prints a line to
stderr, "empty" writes none (an image with no panel), "load" and "analyse" report those failures, "die" exits
without a result, "kill" is stopped by SIGKILL, as the kernel stops a process out of memory, "killbeside" is stopped
that way only when another worker is running (one short of memory because of the others) and otherwise does what
"ok" does, and "hang" starts a child standing in for tesseract, writes both process ids into RASTER_POOL_PIDS and
waits to be stopped. While it runs, a worker keeps a file named for its process id in RASTER_POOL_RUNNING, if set. Each run that
returns a result appends a line to RASTER_POOL_LOG saying when it ran, in which process and with which
OMP_THREAD_LIMIT.
"""
import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

d = Path(sys.argv[1])
job = json.loads((d / "job.json").read_text())
label, what, secs = Path(job["source"][1]).stem.split("-")
running = Path(os.environ["RASTER_POOL_RUNNING"]) if os.environ.get("RASTER_POOL_RUNNING") else None
me = running / str(os.getpid()) if running else None
if me:
    me.write_text(label)
start = time.time()
time.sleep(float(secs))
others = [p for p in running.iterdir() if p != me] if running else []
if me and what != "hang":
    me.unlink()
if what == "die":
    sys.exit(3)
if what == "kill" or (what == "killbeside" and others):
    os.kill(os.getpid(), signal.SIGKILL)
if what == "hang":
    pids = Path(os.environ["RASTER_POOL_PIDS"])
    tess = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    (pids / f"{label}-tesseract.pid").write_text(str(tess.pid))
    (pids / f"{label}-worker.pid").write_text(str(os.getpid()))
    time.sleep(120)
with open(os.environ["RASTER_POOL_LOG"], "a") as f:
    f.write(json.dumps({"image": label, "start": start, "end": time.time(), "pid": os.getpid(),
                        "omp": os.environ.get("OMP_THREAD_LIMIT")}) + "\n")
if what == "load":
    res = {"status": "load", "message": f"cannot decode {label}"}
elif what == "analyse":
    res = {"status": "analyse", "message": f"no axes in {label}"}
elif what == "empty":
    res = {"status": "ok", "row": None}
else:
    charts = d / "work/charts"
    charts.mkdir(parents=True)
    (charts / f"{job['name']}_raster.json").write_text(json.dumps({"figure": job["figure"], "image": label}))
    (charts / f"{job['name']}_raster.png").write_bytes(label.encode())
    res = {"status": "ok", "row": [job["name"], 1, 0, 0]}
    if what == "noisy":
        print(f"tesseract complained about {label}", file=sys.stderr)
(d / "result.json").write_text(json.dumps(res))

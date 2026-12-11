"""Runs one harness stage script the way safe_exec starts it (the script's directory first on sys.path), inside
run.py's offline guard. Under -I Python does not put the script's directory on sys.path, so this does. With
RUN_STAGE_CPU_FILE set, it writes there the CPU seconds (user and system) that this process and the children it waited
for used, however the stage ended: a test can time the stage without counting the stretches a loaded machine kept the
CPU from it.

usage: run-stage.py <harness dir> <stage.py> [args...]"""
import os
import pathlib
import resource
import runpy
import sys

harness = pathlib.Path(sys.argv[1]).resolve()
script = harness / sys.argv[2]
if script.parent != harness or not script.is_file():
    sys.exit(f"run-stage.py: no stage {sys.argv[2]!r} in the harness")
sys.path.insert(0, str(harness))
sys.argv = [str(script), *sys.argv[3:]]
cpu_file = os.environ.get("RUN_STAGE_CPU_FILE")
try:
    runpy.run_path(str(script), run_name="__main__")
finally:
    if cpu_file:
        own, kids = resource.getrusage(resource.RUSAGE_SELF), resource.getrusage(resource.RUSAGE_CHILDREN)
        pathlib.Path(cpu_file).write_text(repr(own.ru_utime + own.ru_stime + kids.ru_utime + kids.ru_stime))

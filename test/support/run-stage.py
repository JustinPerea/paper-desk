"""Runs one harness stage script the way safe_exec starts it (the script's directory first on sys.path), inside
run.py's offline guard. Under -I Python does not put the script's directory on sys.path, so this does.

usage: run-stage.py <harness dir> <stage.py> [args...]"""
import pathlib
import runpy
import sys

harness = pathlib.Path(sys.argv[1]).resolve()
script = harness / sys.argv[2]
if script.parent != harness or not script.is_file():
    sys.exit(f"run-stage.py: no stage {sys.argv[2]!r} in the harness")
sys.path.insert(0, str(harness))
sys.argv = [str(script), *sys.argv[3:]]
runpy.run_path(str(script), run_name="__main__")

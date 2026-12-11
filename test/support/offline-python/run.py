"""Runs Python code with no network, for npm test and the harness checks.

Usage: python3 -I -B run.py (-c <code> | -m <module> | <script.py>) [args...]

It installs paper_desk_offline in this process, then runs the target the way python itself would: sys.argv is
["-c", args...], [<module path>, args...] or [<script>, args...]. It puts this directory first on PYTHONPATH, so
Python children started without -I, -E or -S load sitecustomize.py from here and are offline too, and it sets
PYTHONDONTWRITEBYTECODE for them. Start it with -I, so the caller's PYTHONPATH, the user site and the current
directory don't decide what gets imported.
"""
import os
import runpy
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

sys.path.insert(0, HERE)
import paper_desk_offline  # noqa: E402

paper_desk_offline.install()
sys.path.remove(HERE)

os.environ["PYTHONPATH"] = HERE + (os.pathsep + os.environ["PYTHONPATH"] if os.environ.get("PYTHONPATH") else "")
# Children write no __pycache__ either (into this directory or the extractor's workspace), as -B does here.
os.environ["PYTHONDONTWRITEBYTECODE"] = "1"


def main(argv):
    if not argv:
        sys.exit("usage: run.py (-c <code> | -m <module> | <script.py>) [args...]")
    if argv[0] == "-c":
        if len(argv) < 2:
            sys.exit("run.py: -c needs code")
        sys.argv = ["-c", *argv[2:]]
        exec(compile(argv[1], "<string>", "exec"), {"__name__": "__main__", "__builtins__": __builtins__})
    elif argv[0] == "-m":
        if len(argv) < 2:
            sys.exit("run.py: -m needs a module")
        sys.argv = [argv[1], *argv[2:]]
        runpy.run_module(argv[1], run_name="__main__", alter_sys=True)
    else:
        sys.argv = list(argv)
        runpy.run_path(argv[0], run_name="__main__")


main(sys.argv[1:])

#!/usr/bin/env python3
"""A crop_read.py reader that runs Claude via the Claude Code CLI (Claude subscription login, read-only).

crop_read.py passes the prompt as the last argument, in the packet directory. The prompt names its image files
by absolute path; Claude reads them via its Read tool and prints one JSON object to stdout for crop_read.py.
usage: PAPER_EXTRACT_READER='<python> harness/claude_reader.py [--model sonnet]'
"""
import shutil, subprocess, sys, pathlib

args = sys.argv[1:]
model = None
if "--model" in args:
    i = args.index("--model")
    model = args[i + 1]
    del args[i : i + 2]
prompt = args[-1]
exe = shutil.which("claude") or str(pathlib.Path.home() / ".local/bin/claude")
cmd = [exe, "-p", "--allowed-tools", "Read"]
if model:
    cmd += ["--model", model]
r = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=300)
if r.returncode != 0 or not r.stdout.strip():
    sys.stderr.write(r.stderr[-2000:] or r.stdout[-2000:])
    sys.exit(r.returncode or 1)
if r.stderr:
    sys.stderr.write(r.stderr[-4000:])
sys.stdout.write(r.stdout)

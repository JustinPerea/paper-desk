#!/usr/bin/env python3
"""A crop_read.py reader that runs an OpenAI model through the Codex CLI (ChatGPT login, no API key).

crop_read.py passes the prompt as the last argument, in the packet directory. The prompt names its image files by
absolute path; they are attached with `codex exec -i`, so the model sees them as images instead of having to open
them. The model's last message is printed for crop_read.py to parse. Codex runs read-only and keeps no session.
usage: PAPER_EXTRACT_READER_2='<python> harness/codex_reader.py [--model gpt-6.2-sol] [--effort medium]'
"""
import os, pathlib, re, subprocess, sys, tempfile

args = sys.argv[1:]
opt = {"--model": None, "--effort": None}
for k in opt:
    if k in args:
        i = args.index(k)
        opt[k] = args[i + 1]
        del args[i:i + 2]
model = opt["--model"]
prompt = args[-1]
cwd_root = pathlib.Path.cwd().resolve()
images = []
for p in dict.fromkeys(re.findall(r"(/\S+?\.(?:png|jpe?g))", prompt)):
    rp = pathlib.Path(p).resolve()
    if rp.is_file() and rp.is_relative_to(cwd_root):
        images.append(str(rp))
with tempfile.TemporaryDirectory() as d:
    last = os.path.join(d, "last.txt")
    cmd = ["codex", "exec", "--skip-git-repo-check", "--ephemeral", "-s", "read-only",
           "--color", "never", "-o", last]
    if model:
        cmd += ["-m", model]
    if opt["--effort"]:
        cmd += ["-c", f"model_reasoning_effort={opt['--effort']}"]
    for p in images:
        cmd += ["-i", p]
    r = subprocess.run(cmd + ["--", prompt], capture_output=True, text=True, stdin=subprocess.DEVNULL, timeout=300)
    if r.returncode != 0 or not os.path.exists(last):
        sys.stderr.write(r.stderr[-2000:] or r.stdout[-2000:])
        sys.exit(r.returncode or 1)
    # Codex can run commands (it measures pixels with Python): its transcript goes to stderr, which crop_read.py
    # keeps in the run's meta.json, so what it opened can be checked
    sys.stderr.write(r.stderr[-6000:])
    sys.stdout.write(open(last).read())

"""prepare_tex.py on papers whose source holds one very long run of spaces or digits where prepare_tex reads it with a
pattern: after a TikZ setup command in a figure, inside the author block, and in an equation number the .aux gives;
and texmath's cell and math converters on long snippets (test/build-tex.test.ts). Each case runs in a process of its
own, with a folder of its own, and reports its exit, its seconds and what came out. Prints one JSON object.

The lengths separate reading a run once from reading it again at every step: a second or so against many minutes.

The paper's TeX controls all three: the source text, and the .aux through \\tag or a hand-written \\newlabel.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile
import time

HARNESS = pathlib.Path(sys.argv[1]) / "harness"
N = int(sys.argv[2]) if len(sys.argv) > 2 else 1_000_000
TMP = pathlib.Path(tempfile.mkdtemp(prefix="long-runs-"))
# PYTHONPATH keeps the offline runner's sitecustomize, so the stage runs offline too
env = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "TMPDIR", "LANG", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE", "TIKTOKEN_CACHE_DIR")}

BODY = r"""\documentclass{article}
\usepackage{tikz}
\title{T}
\author{AUTHOR}
\begin{document}
\maketitle
\section{Intro}
\begin{figure}\centering SETUP\caption{Drawing.}\label{fig:a}\end{figure}
Text before.
\begin{equation}x = 1\label{eq:a}\end{equation}
Text after.
\end{document}
"""
CASES = {
    "plain": {"AUTHOR": "Ann Bo", "SETUP": "", "NUMBER": "1"},
    "drawing_setup": {"AUTHOR": "Ann Bo", "SETUP": r"\tikzset" + " " * N + "x", "NUMBER": "1"},
    "author_block": {"AUTHOR": "Ann" + " " * N + "Bo", "SETUP": "", "NUMBER": "1"},
    "aux_number": {"AUTHOR": "Ann Bo", "SETUP": "", "NUMBER": "7" * N + "a"},
}


def run(name, case):
    P = TMP / name
    (P / "raw/src").mkdir(parents=True)
    (P / "build").mkdir()
    (P / "raw/metadata.json").write_text(json.dumps({"title": "T", "authors": ["Ann Bo"], "arxiv_id": "0000.00000"}))
    tex = BODY
    for k, v in case.items():
        tex = tex.replace(k, v) if k != "NUMBER" else tex
    (P / "raw/src/main.tex").write_text(tex)
    (P / "build/main.aux").write_text("\n".join([r"\relax", r"\newlabel{eq:a}{{" + case["NUMBER"] + r"}{1}{}{equation.1}{}}", ""]))
    t = time.monotonic()
    try:
        r = subprocess.run([sys.executable, "-B", str(HARNESS / "prepare_tex.py"), str(P)], capture_output=True, text=True,
                           env=env, timeout=120)
        rc, err = r.returncode, r.stderr[-1500:]
    except subprocess.TimeoutExpired:
        rc, err = None, "timed out after 120 s"
    seconds = round(time.monotonic() - t, 2)
    man_f, body_f = P / "work/manifest.json", P / "work/body.tex"
    man = json.loads(man_f.read_text()) if man_f.exists() else {}
    body = body_f.read_text() if body_f.exists() else ""
    eq = man.get("equations") or [{}]
    return {"rc": rc, "seconds": seconds, "err": err if rc else "",
            "equation_number": (eq[0].get("number") or "")[:8] + f"…({len(eq[0].get('number') or '')})",
            "tikzset_left": "tikzset" in body, "runs_left": " " * 1000 in body,
            "author_text": " ".join(json.dumps(man.get("title_block", man.get("authors", "")), ensure_ascii=False).split())[:200]}


TEXMATH = r'''
import json, sys, time
sys.path.insert(0, sys.argv[1])
import texmath
n = int(sys.argv[2])
out = {}
for name, s in (("spaces", "a" + " " * n + "b"), ("commands", "\\alpha " * (n // 7)), ("opens", "\\(" * (n // 2))):
    for f in (texmath.cell_to_text, texmath.tex_to_text):
        t = time.monotonic(); r = f(s); out[f"{f.__name__} {name}"] = [round(time.monotonic() - t, 2), len(r)]
print(json.dumps(out))
'''


def texmath_case():
    t = time.monotonic()
    try:
        r = subprocess.run([sys.executable, "-B", "-c", TEXMATH, str(HARNESS), str(4 * N)], capture_output=True, text=True,
                           env=env, timeout=120)
        rc, err, res = r.returncode, r.stderr[-1500:], json.loads(r.stdout) if r.returncode == 0 else {}
    except subprocess.TimeoutExpired:
        rc, err, res = None, "timed out after 120 s", {}
    return {"rc": rc, "seconds": round(time.monotonic() - t, 2), "err": err if rc else "", "calls": res}


out = {name: run(name, case) for name, case in CASES.items()}
out["texmath"] = texmath_case()
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))

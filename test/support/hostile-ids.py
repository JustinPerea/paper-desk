"""prepare_tex.py on a paper whose .aux gives floats path-like numbers and pages, and the checks in latex_tables.py and
assemble.py on a manifest whose ids or pages could name a path (test/build-tex.test.ts). Prints one JSON object.

The paper's TeX controls the .aux (\\renewcommand\\thefigure{../../x}, or a hand-written \\newlabel), so these are
numbers and pages an author can produce.
"""
import json
import os
import pathlib
import shutil
import subprocess
import sys
import tempfile

HARNESS = pathlib.Path(sys.argv[1]) / "harness"
TMP = pathlib.Path(tempfile.mkdtemp(prefix="hostile-ids-"))
P = TMP / "paper"
(P / "raw/src").mkdir(parents=True)
(P / "build").mkdir()
(P / "raw/metadata.json").write_text(json.dumps({"title": "T", "authors": ["A"], "arxiv_id": "0000.00000"}))
(P / "raw/src/main.tex").write_text(r"""\documentclass{article}
\begin{document}
\section{Intro}
See page \pageref{fig:dots} and Figure~\ref{fig:dots}.
\begin{figure}\centering\fbox{A}\caption{Dots.}\label{fig:dots}\end{figure}
\begin{figure}\centering\fbox{B}\caption{Superscript.}\label{fig:sup}\end{figure}
\begin{figure}\centering\fbox{C}\caption{Long.}\label{fig:long}\end{figure}
\begin{figure}\centering\fbox{D}\caption{Plain.}\label{fig:ok}\end{figure}
\begin{table}\caption{Slash.}\label{tab:slash}\begin{tabular}{ll}a & b\\ c & d\\\end{tabular}\end{table}
\begin{table}\caption{Plain.}\label{tab:ok}\begin{tabular}{ll}a & b\\ c & d\\\end{tabular}\end{table}
\end{document}
""")
(P / "build/main.aux").write_text("\n".join([
    r"\relax",
    r"\newlabel{fig:dots}{{../../x}{../../y}{}{figure.caption.1}{}}",
    "\\newlabel{fig:sup}{{\u00b2}{iv}{}{figure.caption.2}{}}",
    r"\newlabel{fig:long}{{" + "9" * 5000 + r"}{3}{}{figure.caption.3}{}}",
    r"\newlabel{fig:ok}{{4}{5}{}{figure.caption.4}{}}",
    r"\newlabel{tab:slash}{{1/../../z}{1/../../p}{}{table.caption.5}{}}",
    r"\newlabel{tab:ok}{{2}{6}{}{table.caption.6}{}}",
    "",
]))
# PYTHONPATH keeps the offline runner's sitecustomize, so the stages run offline too
env = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "TMPDIR", "LANG", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE", "TIKTOKEN_CACHE_DIR")}
r = subprocess.run([sys.executable, "-B", str(HARNESS / "prepare_tex.py"), str(P)], capture_output=True, text=True, env=env,
                   timeout=120)
man = json.loads((P / "work/manifest.json").read_text()) if (P / "work/manifest.json").exists() else None
out = {
    "prepare_rc": r.returncode,
    "prepare_err": r.stderr[-2000:],
    "figures": [{"id": f["id"], "number": f["number"][:12], "page": f["page"]} for f in man["figures"]] if man else None,
    "tables": [{"id": t["id"], "number": t["number"][:12], "page": t["page"]} for t in man["tables"]] if man else None,
    "body_pageref": "../../y" in (P / "work/body.tex").read_text() if (P / "work/body.tex").exists() else None,
    "work_pages": sorted(p.name for p in (P / "work").iterdir()) if (P / "work").exists() else [],
}


def stage(script, manifest):
    """Run a later stage on a manifest written by hand; report its exit and whether anything appeared outside P."""
    (P / "work/manifest.json").write_text(json.dumps(manifest))
    before = sorted(str(p) for p in TMP.rglob("*") if not p.is_relative_to(P))
    r = subprocess.run([sys.executable, "-B", str(HARNESS / script), str(P)], capture_output=True, text=True, env=env,
                       timeout=120)
    after = sorted(str(p) for p in TMP.rglob("*") if not p.is_relative_to(P))
    return {"rc": r.returncode, "err": r.stderr.strip().splitlines()[-1:] if r.stderr.strip() else [],
            "outside": [a for a in after if a not in before]}


if man:
    table = dict(man["tables"][-1], id="../../escaped")
    out["tables_bad_id"] = stage("latex_tables.py", dict(man, tables=[table]))
    fig = dict(man["figures"][-1], id="../escaped")
    out["assemble_bad_id"] = stage("assemble.py", dict(man, figures=[fig]))
    fig = dict(man["figures"][-1], page="1/../../escaped")
    out["assemble_bad_page"] = stage("assemble.py", dict(man, figures=[fig]))
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))

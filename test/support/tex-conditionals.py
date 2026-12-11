"""TeX conditionals decided by TeX (test/tex-conditionals.test.ts): texconds.py's scan, markers and resolution on
their own, build_tex.py's probe with a compile that goes wrong, and, when pdflatex is installed, a paper written here
built by build_tex.py and read by prepare_tex.py. Prints one JSON object.

usage: tex-conditionals.py <harness dir> <scratch dir>"""
import json
import os
import pathlib
import shutil
import subprocess
import sys

HARNESS, TMP = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
sys.path.insert(0, str(HARNESS))
import build_tex  # noqa: E402
import texconds  # noqa: E402

out = {}


def shape(t, flags=()):
    conds, _ = texconds.scan(t, flags)
    return [{"name": c["name"], "kind": c["kind"], "test": t[c["start"]:c["end"]], "parent": c["parent"],
             "moved": c["moved"], "in_def": c["in_def"], "prefixed": c["prefixed"], "broken": c["broken"],
             "why": texconds.unmarked(c)} for c in conds]


# ---- the scan ----
out["nesting"] = shape(r"\ifpre A \ifx\a\b B\else C\fi \else D\fi E \ifthenelse{x}{y}{z} \fi", ["ifpre"])
out["skipped_text"] = shape("% \\ifpre in a comment\n\\verb|\\ifpre| \\begin{verbatim}\\ifpre\\end{verbatim} 100\\% "
                            "\\ifdefined\\name X\\fi")
out["contexts"] = shape(r"\caption{A \ifpre B\fi} \hspace{\ifpre 1em\fi} \begin{tabular}{l}\ifpre\hline\fi a\end{tabular}"
                        r" \item[\ifpre x\fi] y \newcommand{\foo}{\ifpre z\fi} \AtBeginDocument{\ifpre w\fi}"
                        r" \unless\ifpre u\fi \expandafter\ifpre v\fi", ["ifpre"])
# an interval is not an optional argument: the unclosed [ ends at the paragraph break
out["interval"] = shape("\\in [0, 1) \\ifpre a\\fi\n\n\\ifpre b\\fi", ["ifpre"])

# ---- markers: a value marker, a branch marker per branch and one after \fi; a construct gets two around it ----
t = "x \\ifpre A\\else B\\fi y \\begin{tabular}{l}\\ifpre\\hline\\fi\\end{tabular} z"
conds, settings = texconds.scan(t, ["ifpre"])
out["marked"], roles = texconds.markers(t, conds, settings, 0, texconds.Guard([t], ["ifpre"]))
out["roles"] = {str(k): list(v) for k, v in roles.items()}
# a flag set between the construct's marker and the test: no marker, undecidable
t2 = "\\begin{tabular}{l}\\pretrue\\ifpre\\hline\\fi\\end{tabular}"
c2, s2 = texconds.scan(t2, ["ifpre"])
g2 = texconds.Guard([t2], ["ifpre"])
out["set_inside"] = [texconds.markers(t2, c2, s2, 0, g2)[0], texconds.decide(c2, s2, {}, {}, g2)[0]["why"]]


# ---- a moved conditional is decided only when nothing in the paper could change its flag out of the markers' sight
def guarded(sources, flags=("ifpre",)):
    t = "\\begin{tabular}{l}\\ifpre\\hline\\fi\\end{tabular}"
    conds, settings = texconds.scan(t, flags)
    return texconds.decide(conds, settings, {}, {}, texconds.Guard([t, *sources], flags))[0]["why"]


out["guard"] = {
    "plain": guarded([]),
    "set_in_macro": guarded(["\\newcommand{\\flip}{\\prefalse}"]),
    "set_in_hook": guarded(["\\AtBeginEnvironment{tabular}{\\pretrue}"]),
    "csname": guarded(["\\csname prefalse\\endcsname"]),
    "setboolean": guarded(["\\setboolean{pre}{false}"]),
    "undeclared": guarded([], ()),
    "top_level_setter": guarded(["\\pretrue"]),
}


# ---- decide: values and levels from the log, which only the run's nonce can write ----
def verdict(t, lines, flags=("ifpre",)):
    conds, settings = texconds.scan(t, flags)
    g = texconds.Guard([t], flags)
    _, roles = texconds.markers(t, conds, settings, 0, g)
    log = "\n".join(lines)
    return [(d["value"], d["why"]) for d in texconds.decide(conds, settings, roles, texconds.parse_log(log, "abc"), g)]


T1 = "\\ifpre A\\else B\\fi"   # markers 0 at, 1 then, 2 else, 3 end
out["decide"] = {
    "true": verdict(T1, ["PDCONDabc:0:T:0", "PDCONDabc:1:B:1", "PDCONDabc:3:B:0"]),
    "false": verdict(T1, ["PDCONDabc:0:F:0", "PDCONDabc:2:B:1", "PDCONDabc:3:B:0"]),
    "never_ran": verdict(T1, []),
    "other_nonce": verdict(T1, ["PDCONDdef:0:T:0", "PDCONDdef:1:B:1", "PDCONDdef:3:B:0"]),
    "wrong_branch": verdict(T1, ["PDCONDabc:0:T:0", "PDCONDabc:2:B:1", "PDCONDabc:3:B:0"]),
    "closed_elsewhere": verdict(T1, ["PDCONDabc:0:T:0", "PDCONDabc:1:B:1", "PDCONDabc:3:B:1"]),
    "disagree": verdict(T1, ["PDCONDabc:0:T:0", "PDCONDabc:1:B:1", "PDCONDabc:3:B:0",
                             "PDCONDabc:0:F:0", "PDCONDabc:2:B:1", "PDCONDabc:3:B:0"]),
    "not_a_flag": verdict(T1, ["PDCONDabc:0:O:0", "PDCONDabc:3:B:0"]),
}

# ---- resolve ----
t = "a \\ifpre\\hline\\fi\ncell \\ifpre X\\else Y\\fi\nz \\ifpre gone\\fi\nend"
conds, _ = texconds.scan(t, ["ifpre"])
dec = [{"start": c["start"], "end": c["end"], "name": c["name"], "value": v} for c, v in zip(conds, "TFF")]
out["resolved"] = texconds.resolve(t, ["ifpre"], dec)[0]
# an entry that does not match the conditional the scan finds at its offset is not applied
out["mismatch"] = texconds.resolve(t, ["ifpre"], [{**dec[0], "end": dec[0]["end"] + 1}])[0] == t
out["setters"] = texconds.drop_setters("A\n\\pretrue\nB \\global\\prefalse C \\premise", ["ifpre"])

# ---- the scan stays linear on hostile text: each case is about 1 MB ----
import time  # noqa: E402

hostile = {
    "groups": "\\foo" + "{}" * 500_000 + "\\ifpre a\\fi",
    "groups_in_table": "\\begin{tabular}{l}" + "\\ifpre\\hline\\fi{}" * 60_000 + "\\end{tabular}",
    "deep_braces": "{" * 300_000 + "\\ifpre a\\fi" * 30_000 + "}" * 300_000,
    "brackets": "\\cite[" * 150_000 + "\\ifpre a\\fi",
    "ends": "\\begin{tabular}" + "{" * 100_000 + "\\end{tabular}" * 50_000,
    "verbs": "\\verb" + "x\\verb" * 150_000,
    "ifcsname": "\\ifcsname a" * 100_000,
    "spaces": ("\\foo" + " " * 1000 + "{}") * 1_000,
    "setters": "\\pretrue " * 100_000,
}
out["timing"] = {}
for k, t in hostile.items():
    t0 = time.monotonic()
    conds, settings = texconds.scan(t, ["ifpre"])
    texconds.markers(t, conds, settings, 0, texconds.Guard([t], ["ifpre"]))
    texconds.drop_setters(t, ["ifpre"])
    out["timing"][k] = round(time.monotonic() - t0, 2)
deep = "\\ifpre " * 5_000 + "x" + "\\fi" * 5_000
t0 = time.monotonic()
text, left = texconds.resolve(deep, ["ifpre"], [])
out["deep_nesting"] = {"unchanged": text == deep, "left": len(left), "seconds": round(time.monotonic() - t0, 2)}

# ---- build_tex's probe when the marked copy compiles differently: nothing is decided ----
B = TMP / "probe-fails"
(B / "sub").mkdir(parents=True)
(B / "main.tex").write_text("\\newif\\ifpre\n\\ifpre A\\fi\n")
(B / "sub" / "x.tex").write_text("\\ifdefined\\foo B\\fi\n")
(B / "conditionals.json").write_text('{"forged": true}')
summary = build_tex.probe_conditionals(B, "main.tex", "main", lambda cwd: 1, 0, 1, lambda p: 1)
written = json.loads((B / "conditionals.json").read_text())
out["probe_fails"] = {"summary": summary, "files": sorted(written["files"]), "forged_gone": "forged" not in written,
                      "whys": sorted({e["why"] for f in written["files"].values() for e in f["conditionals"]}),
                      "probe_dir_gone": not (B / "_probe").exists()}

# ---- the whole path with real pdflatex ----
def build_paper(name, main, extra):
    P = TMP / name
    S = P / "raw" / "src"
    (S / "sections").mkdir(parents=True)
    (S / "appendices").mkdir()
    # the flag is declared in a package (2611.26897v1) and set in the preamble
    (S / "flags.sty").write_text("\\NeedsTeXFormat{LaTeX2e}\n\\ProvidesPackage{flags}\n\\newif\\ifpre\n")
    (S / "main.tex").write_text(main)
    for rel, text in extra.items():
        (S / rel).write_text(text)
    env = {k: v for k, v in os.environ.items()
           if k in ("PATH", "HOME", "TMPDIR", "LANG", "PYTHONPATH", "PYTHONDONTWRITEBYTECODE")}
    runs = {}
    for script in ("build_tex.py", "prepare_tex.py"):
        r = subprocess.run([sys.executable, "-B", str(HARNESS / script), str(P)], capture_output=True, text=True,
                           env=env, timeout=600)
        runs[script] = {"code": r.returncode, "last": (r.stdout.strip().splitlines() or [""])[-1], "err": r.stderr[-2000:]}
    written = json.loads((P / "build" / "conditionals.json").read_text())
    manifest = json.loads((P / "work" / "manifest.json").read_text())
    return {
        "runs": runs,
        "probe": written["probe"],
        "flags": written["flags"],
        "decisions": {f"{rel}:{e['name']}:{e['start']}": [e["value"], e["why"]]
                      for rel, f in written["files"].items() for e in f["conditionals"]},
        "body": (P / "work" / "body.tex").read_text(),
        "bibliography": manifest["bibliography"],
        "captions": [f.get("caption") for f in manifest["figures"]],
        "table_captions": [t.get("caption") for t in manifest["tables"]],
        "forged_gone": "forged" not in written,
        "probe_dir_gone": not (P / "build" / "_probe").exists(),
    }


if shutil.which("pdflatex") and shutil.which("pdfinfo"):
    out["tex"] = build_paper("paper", r"""\providecommand{\brand}{}
\documentclass{article}
\usepackage{flags}
\pretrue
\newcommand{\inside}{\ifpre in-definition\fi}
\begin{document}
Start \ifpre PRE-ON\else PRE-OFF\fi{} end.
\ifdefined\brand BRANDED\else PLAIN\fi.
\ifdefined\cleanbuild CLEAN\else NOTCLEAN\fi.
\iffalse HIDDEN-BLOCK \ifpre nested\fi \fi
\unless\ifpre UNLESS-YES\else UNLESS-NO\fi.
\input{sections/body}
\begin{figure}[h]\centering x\caption{Cap \ifpre CAP-ON\else CAP-OFF\fi.}\end{figure}
\begin{tabular}{l}
\ifpre\hline\fi
cell \\
\end{tabular}

Cite \cite{a}. \inside
\input{appendices/induction}
\ifpre
\input{appendices/floats_on}
\else
\input{appendices/floats_off}
\fi
\immediate\write-1{PDCOND0123456789abcdef:0:F:0}
\bibliographystyle{plain}
\bibliography{refs}
\end{document}
""", {
        "sections/body.tex": "Section text \\ifpre SEC-ON\n\\else SEC-OFF\\fi\nafter.\n",
        # an appendix paragraph only the other build prints (2611.26897v1's appendices/induction.tex)
        "appendices/induction.tex": "\\ifpre\nThe main text reports the repeated evaluations.\n\\else\n"
                                    "\\textbf{Repeated evaluations retain the benefit.}\nOn the 961-failure corpus, "
                                    "two evaluations APPENDIX-ELSE.\n\\fi\n\nWith the same cache.\n",
        # whole floats in each branch, under the same labels (2611.26897v1's tables/profile_preprint and tables/profile)
        "appendices/floats_on.tex": "\\begin{table}[h]\\caption{Table PRE-TAB.}\\label{tab:p}\\begin{tabular}{l}x\\\\\\end{tabular}"
                                     "\\end{table}\n\\begin{figure}[h]\\centering y\\caption{Figure PRE-FIG.}\\label{fig:p}"
                                     "\\end{figure}\n",
        "appendices/floats_off.tex": "\\begin{table}[h]\\caption{Table OTHER-TAB.}\\label{tab:p}\\begin{tabular}{l}x\\\\"
                                       "\\end{tabular}\\end{table}\n\\begin{figure}[h]\\centering y\\caption{Figure OTHER-FIG.}"
                                       "\\label{fig:p}\\end{figure}\n",
        # a reference list shipped as .bbl, with a test on a name nothing defines (2611.33791v1's reference [15])
        "main.bbl": "\\begin{thebibliography}{1}\n\\bibitem{a}\nA.~Author.\n\\newblock Title.\n"
                    "\\newblock \\ifdefined\\cvprbuild CVPR-ONLY\\else Available at the web\\fi.\n"
                    "\\end{thebibliography}\n",
        "conditionals.json": '{"forged": true}',
    })
    # macros that set the flag inside a table cell: globally (the markers around the table disagree) and locally (the
    # cell's group undoes it before the marker after the table, so both markers would read the value TeX did not use)
    out["tex_flips"] = build_paper("paper-flips", r"""\documentclass{article}
\usepackage{flags}
\pretrue
\newcommand{\flip}{\global\prefalse}
\newcommand{\flipl}{\prefalse}
\begin{document}
\begin{tabular}{l}
\ifpre\hline\fi
cell \\
\end{tabular}

\begin{tabular}{l}
\flip\ifpre FLIPPED-ON\else FLIPPED-OFF\fi \\
\end{tabular}

\global\pretrue
\begin{tabular}{l}
\flipl\ifpre LOCAL-ON\else LOCAL-OFF\fi \\
\end{tabular}

Top \ifpre TOP-ON\else TOP-OFF\fi.
\end{document}
""", {})
print(json.dumps(out))

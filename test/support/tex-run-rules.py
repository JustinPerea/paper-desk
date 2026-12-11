"""The TeX route's run rules, with hostile sources and settings (test/build-tex.test.ts). Prints one JSON object.

Stand-in programs named like the TeX tools sit first on PATH: each records the argv, the whole environment and the
limits it starts with, then writes what the next stage reads. safe_exec is the real one, so every case goes through
its checks. Where pdflatex, kpsewhich or biber are installed, a few cases also run the real programs.
"""
import atexit
import contextlib
import io
import json
import os
import pathlib
import resource
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HARNESS = os.path.join(sys.argv[1], "harness")
sys.path.insert(0, HARNESS)
import build_tex  # noqa: E402
import safe_exec  # noqa: E402
import texmath  # noqa: E402

REAL_PATH = os.environ.get("PATH", "")
REAL = {name: shutil.which(name, path=REAL_PATH) for name in ("pdflatex", "kpsewhich", "biber")}
if REAL["biber"] and subprocess.run([REAL["biber"], "--version"], env={"PATH": REAL_PATH, "HOME": os.environ.get("HOME", "/")},
                                    capture_output=True, timeout=120).returncode != 0:
    REAL["biber"] = None  # installed but cannot start here (on some Macs its universal binary fails to unpack)
TMP = pathlib.Path(tempfile.mkdtemp(prefix="tex-run-rules-"))
atexit.register(shutil.rmtree, TMP, True)  # also when a case raises
BIN, RECORDS, OUTSIDE = TMP / "bin", TMP / "records", TMP / "outside"
# The offline guard (test/support/offline-python). safe_exec gives a TeX program only the route's environment, with no
# PYTHONPATH, so the stand-ins install the guard themselves and hand its folder to the Python they start.
OFFLINE = str(pathlib.Path(__file__).resolve().parent / "offline-python")
for d in (BIN, RECORDS, OUTSIDE):
    d.mkdir()

# Each stand-in records itself, then acts as its program would for build_tex: an engine pass writes main.aux (asking
# for bibtex), main.log and main.pdf; pdfinfo prints a page count. TEXRR_PLANT in a file "plant" in the working folder
# makes the first pass leave a link or a format file behind; "hang:<tag>" makes it start a child that ignores SIGTERM
# and wait, each writing its pid to <tag>-pass.pid and <tag>-child.pid in OUTSIDE; "pdflink" replaces main.pdf with a
# link out of the build, "loglink" leaves l1.log as one. "<what>@<n>" does it on the n-th engine pass.
STANDIN = f"""#!{sys.executable} -I
import json, os, pathlib, resource, sys
sys.dont_write_bytecode = True  # safe_exec passes no PYTHONDONTWRITEBYTECODE
sys.path.insert(0, {OFFLINE!r})
import paper_desk_offline
paper_desk_offline.install()
sys.path.remove({OFFLINE!r})
name = os.path.basename(sys.argv[0])
lim = {{k: resource.getrlimit(getattr(resource, k))[0] for k in ("RLIMIT_FSIZE", "RLIMIT_AS")}}
pdeathsig = None  # Linux's parent-death signal, read back with PR_GET_PDEATHSIG; None where there is none
if sys.platform.startswith("linux"):
    import ctypes
    _sig = ctypes.c_int(-1)
    if ctypes.CDLL(None).prctl(2, ctypes.byref(_sig), 0, 0, 0) == 0:
        pdeathsig = _sig.value
rec = pathlib.Path({str(RECORDS)!r})
n = len(list(rec.iterdir()))
(rec / f"{{n:03d}}-{{name}}.json").write_text(json.dumps({{"argv": [name] + sys.argv[1:], "env": dict(os.environ),
                                                           "cwd": os.getcwd(), "limits": lim,
                                                           "pdeathsig": pdeathsig}}))
if name in ("pdflatex", "xelatex"):
    pathlib.Path("main.aux").write_text("\\\\relax\\n\\\\bibdata{{refs}}\\n")
    pathlib.Path("main.log").write_text("")
    pathlib.Path("main.pdf").write_bytes(b"%PDF-1.7\\n")
    plant = pathlib.Path("plant")
    what, _, at = plant.read_text().partition("@") if plant.exists() else ("", "", "")
    passes = sum(1 for f in rec.iterdir() if f.name.endswith(("-pdflatex.json", "-xelatex.json")))
    if what and passes == int(at or 1):
        plant.unlink()
        if what == "pdflink":
            os.unlink("main.pdf")
            os.symlink({str(OUTSIDE / "elsewhere.pdf")!r}, "main.pdf")
        elif what == "loglink":
            os.symlink({str(OUTSIDE / "victim.txt")!r}, "l1.log")
        elif what.startswith("hang:"):
            import subprocess, time
            tag = pathlib.Path({str(OUTSIDE)!r}) / what[5:]
            subprocess.Popen([sys.executable, "-c", "import os, pathlib, signal, sys, time; "
                              "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                              "pathlib.Path(sys.argv[1]).write_text(str(os.getpid())); time.sleep(120)",
                              str(tag) + "-child.pid"],
                             env={{**os.environ, "PYTHONPATH": {OFFLINE!r}, "PYTHONDONTWRITEBYTECODE": "1"}})
            while not pathlib.Path(str(tag) + "-child.pid").exists():
                time.sleep(0.01)
            pathlib.Path(str(tag) + "-pass.pid").write_text(str(os.getpid()))
            time.sleep(120)
        elif what == "link":
            os.symlink("main.tex", "planted.sty")
        else:
            pathlib.Path("planted.fmt").write_bytes(b"x")
elif name == "pdfinfo":
    print("Pages:          1")
"""
for name in ("pdflatex", "xelatex", "lualatex", "bibtex", "biber", "pandoc", "pdfinfo", "latexmk", "arara"):
    (BIN / name).write_text(STANDIN)
    (BIN / name).chmod(0o755)

HOSTILE = {"openin_any": "a", "openout_any": "a", "shell_escape": "t", "shell_escape_commands": "sh",
           "TEXINPUTS": str(OUTSIDE) + "//:", "TEXFORMATS": ".", "TEXMFCNF": str(OUTSIDE), "TEXMFHOME": str(OUTSIDE),
           "TEXMFVAR": str(OUTSIDE), "TEXMFCONFIG": str(OUTSIDE), "BIBINPUTS": "/", "BSTINPUTS": "/",
           "LD_PRELOAD": str(OUTSIDE / "x.so"),
           "PERL5OPT": "-Mstrict", "PERL5LIB": str(OUTSIDE), "HOME": str(OUTSIDE), "XDG_DATA_HOME": str(OUTSIDE),
           "PANDOC_DATA_DIR": str(OUTSIDE)}
os.environ.update(HOSTILE)
os.environ["PATH"] = str(BIN)
out = {"platform": sys.platform}


def records():
    got = [json.loads(f.read_text()) for f in sorted(RECORDS.iterdir())]
    for f in RECORDS.iterdir():
        f.unlink()
    return got


def attempt(fn):
    """None when fn ran, else the error's type and message; plus what the stand-ins recorded."""
    try:
        fn()
        err = None
    except Exception as e:  # noqa: BLE001
        err = f"{type(e).__name__}: {e}"
    return {"error": err, "ran": [r["argv"][0] for r in records()]}


# ---- safe_exec on its own ----
def in_dir(path, fn):
    """fn() with this process's working folder at path."""
    here = os.getcwd()
    os.chdir(path)
    try:
        return fn()
    finally:
        os.chdir(here)



build = TMP / "direct/build"
build.mkdir(parents=True)
env = build_tex._tex_env(build)
good = safe_exec.engine_argv("pdflatex", "main.tex")
out["direct"] = {
    "good": attempt(lambda: safe_exec.run(good, cwd=build, env=env)),
    "no_env": attempt(lambda: safe_exec.run(good, cwd=build)),
    "openin_any_a": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "openin_any": "a"})),
    "extra_key": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXINPUTS": "/:"})),
    "texformats_dot": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXFORMATS": "."})),
    "no_home_tree": attempt(lambda: safe_exec.run(good, cwd=build, env={k: v for k, v in env.items() if k != "TEXMFHOME"})),
    "no_parse_first_line_missing": attempt(lambda: safe_exec.run([g for g in good if g != "-no-parse-first-line"],
                                                                 cwd=build, env=env)),
    "shell_escape_added": attempt(lambda: safe_exec.run(good[:1] + ["-shell-escape"] + good[1:], cwd=build, env=env)),
    "other_format": attempt(lambda: safe_exec.run([g.replace("-fmt=pdflatex", "-fmt=evil") for g in good], cwd=build,
                                                  env=env)),
    "file_like_flag": attempt(lambda: safe_exec.run(safe_exec.engine_argv("pdflatex", "-ini"), cwd=build, env=env)),
    "lualatex": attempt(lambda: safe_exec.run(["lualatex", *good[1:]], cwd=build, env=env)),
    "latexmk": attempt(lambda: safe_exec.run(["latexmk", "main.tex"], cwd=build, env=env)),
    "biber_good": attempt(lambda: safe_exec.run(["biber", *safe_exec.BIBER_FLAGS, "--output-file=main.bbl", "--",
                                                 "main"], cwd=build, env=env)),
    "biber_conf": attempt(lambda: safe_exec.run(["biber", "--input-directory=.", "--output-file=main.bbl", "--",
                                                 "main"], cwd=build, env=env)),
    "bibtex_flag": attempt(lambda: safe_exec.run(["bibtex", "-min-crossrefs=1", "main"], cwd=build, env=env)),
    "biber_out_elsewhere": attempt(lambda: safe_exec.run(["biber", *safe_exec.BIBER_FLAGS, f"--output-file={OUTSIDE}/main.bbl",
                                                          "--", "main"], cwd=build, env=env)),
    "biber_other_stem": attempt(lambda: safe_exec.run(["biber", *safe_exec.BIBER_FLAGS, "--output-file=other.bbl", "--",
                                                       "main"], cwd=build, env=env)),
    "biber_folder": attempt(lambda: safe_exec.run(["biber", *safe_exec.BIBER_FLAGS, "--output-file=sub/main.bbl", "--",
                                                   "sub/main"], cwd=build, env=env)),
    "bibtex_folder": attempt(lambda: safe_exec.run(["bibtex", "sub/main"], cwd=build, env=env)),
    # HOME and the per-user trees: absolute folders under the working folder's _texmf, with no kpathsea syntax
    "tree_tilde": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFHOME": "~/texmf"})),
    "tree_outside": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFVAR": str(OUTSIDE)})),
    "home_outside": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "HOME": str(OUTSIDE)})),
    "no_home": attempt(lambda: safe_exec.run(good, cwd=build, env={k: v for k, v in env.items() if k != "HOME"})),
    # each of these is refused by one rule alone: a relative path (from inside the build, where it would land in
    # _texmf), "..", "//" inside or in front, a list, braces, a variable
    "tree_relative": attempt(lambda: in_dir(build, lambda: safe_exec.run(good, cwd=build, env={
        **env, "TEXMFCONFIG": str(pathlib.Path(env["TEXMFCONFIG"]).relative_to(build))}))),
    "tree_dotdot": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFHOME": env["TEXMFHOME"] + "/../config"})),
    "tree_double_slash": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFHOME": env["TEXMFHOME"] + "//"})),
    "tree_leading_slashes": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFHOME": "/" + env["TEXMFHOME"]})),
    "tree_list": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFHOME": env["TEXMFHOME"] + ":" + str(OUTSIDE)})),
    "tree_braces": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFHOME": env["TEXMFHOME"] + "/{a,b}"})),
    "tree_variable": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFVAR": env["TEXMFVAR"] + "/$HOME"})),
    "tree_bangs": attempt(lambda: safe_exec.run(good, cwd=build, env={**env, "TEXMFVAR": "!!" + env["TEXMFVAR"]})),
    "no_cwd": attempt(lambda: safe_exec.run(good, env=env)),
    "other_cwd": attempt(lambda: safe_exec.run(good, cwd=OUTSIDE, env=env)),
    "until_no_env": attempt(lambda: safe_exec.run_until(good, 1e12, cwd=build)),
    "pandoc_good": attempt(lambda: safe_exec.run(safe_exec.pandoc_argv("in.tex", "out.md"), cwd=build,
                                                 env={"PATH": str(BIN), "HOME": str(build)})),
    # pandoc's argv is exactly pandoc_argv's: nothing after it (turning --sandbox off, in full or as a prefix; ending
    # the runtime's options; a defaults file; a filter), no option ahead of --sandbox, no file name read as an option
    **{name: attempt(lambda argv=argv: safe_exec.run(argv, cwd=build, env={"PATH": str(BIN), "HOME": str(build)}))
       for name, argv in {
           "pandoc_sandbox_off": safe_exec.pandoc_argv("in.tex", "out.md") + ["--sandbox=false"],
           "pandoc_sandbox_prefix": safe_exec.pandoc_argv("in.tex", "out.md") + ["--sand=false"],
           "pandoc_dash_rts": safe_exec.pandoc_argv("in.tex", "out.md") + ["--RTS"],
           "pandoc_defaults": safe_exec.pandoc_argv("in.tex", "out.md") + ["-d", "x.yaml"],
           "pandoc_filter": safe_exec.pandoc_argv("in.tex", "out.md") + ["--filter", "x"],
           "pandoc_option_first": ["pandoc", *safe_exec.PANDOC_RTS, "--metadata", "--sandbox", "in.tex", "-f", "latex",
                                   "-t", "gfm", "--wrap=none", "--shift-heading-level-by=1", "-o", "out.md"],
           "pandoc_src_rts": safe_exec.pandoc_argv("+RTS", "out.md"),
           "pandoc_dest_option": safe_exec.pandoc_argv("in.tex", "--filter=x"),
       }.items()},
    "pandoc_no_rts": attempt(lambda: safe_exec.run(["pandoc", "--sandbox", "in.tex"], cwd=build,
                                                   env={"PATH": str(BIN), "HOME": str(build)})),
    "pandoc_second_rts": attempt(lambda: safe_exec.run(["pandoc", *safe_exec.PANDOC_RTS, "--sandbox", "+RTS", "-M64g",
                                                        "-RTS"], cwd=build, env={"PATH": str(BIN)})),
    "pandoc_no_sandbox": attempt(lambda: safe_exec.run(["pandoc", *safe_exec.PANDOC_RTS, "in.tex"], cwd=build,
                                                       env={"PATH": str(BIN)})),
    "pandoc_inherits": attempt(lambda: safe_exec.run(safe_exec.pandoc_argv("in.tex", "out.md"), cwd=build)),
    "pandoc_data_dir": attempt(lambda: safe_exec.run(safe_exec.pandoc_argv("in.tex", "out.md"), cwd=build,
                                                     env={"PATH": str(BIN), "XDG_DATA_HOME": "/"})),
}
saved = safe_exec.TEX_LIMITS
safe_exec.TEX_LIMITS = ((-12345, 1),)  # a limit that cannot be set: the program must not start
out["direct"]["limit_not_set"] = attempt(lambda: safe_exec.run(good, cwd=build, env=env))
safe_exec.TEX_LIMITS = saved


# ---- build_tex.main, with the stand-ins and the hostile environment above ----
def paper(name, files, links=(), fifo=None, src_link=False, raw_link=False):
    P = TMP / name
    src = P / "raw/src"
    if src_link or raw_link:
        real = TMP / (name + "-real")
        (real / "src").mkdir(parents=True)
        (P / ("raw" if src_link else "")).mkdir(parents=True, exist_ok=True)
        if raw_link:
            (P / "raw").symlink_to(real)
        else:
            src.symlink_to(real / "src")
        src = real / "src"
    else:
        src.mkdir(parents=True)
    for rel, text in files.items():
        (src / rel).parent.mkdir(parents=True, exist_ok=True)
        (src / rel).write_text(text)
    for rel, target in links:
        (src / rel).symlink_to(target)
    if fifo:
        os.mkfifo(src / fifo)
    return P


ARTICLE = "\\documentclass{article}\n\\begin{document}\nHi \\cite{a}\n\\bibliography{refs}\n\\end{document}\n"
BASE = {"main.tex": ARTICLE, "refs.bib": "@misc{a, title={A}}\n"}


def _hung(signum, frame):
    raise TimeoutError("still running after 60 s")


signal.signal(signal.SIGALRM, _hung)  # a case that blocks (a FIFO opened for reading) fails instead of hanging


def build(P):
    signal.alarm(60)
    try:
        with contextlib.redirect_stdout(io.StringIO()) as so:
            code = build_tex.main(str(P))
        err = None
    except SystemExit as e:
        code, err, so = 1, str(e), None
    except TimeoutError as e:
        code, err, so = "hung", str(e), None
    finally:
        signal.alarm(0)
    recs = records()
    return {"code": code, "error": err, "programs": [r["argv"][0] for r in recs], "records": recs,
            "build_line": json.loads(so.getvalue().splitlines()[0]) if so and so.getvalue() else None}


r = build(paper("benign", BASE))
B = (TMP / "benign/build").resolve()
out["benign"] = {
    "code": r["code"], "error": r["error"], "programs": r["programs"],
    "argvs": [x["argv"] for x in r["records"] if x["argv"][0] != "pdfinfo"],
    "env_keys": sorted({k for x in r["records"] if x["argv"][0] != "pdfinfo" for k in x["env"]}),
    "env_fixed": [json.loads(v) for v in sorted({json.dumps({k: x["env"].get(k) for k in safe_exec.TEX_ENV})
                                                   for x in r["records"] if x["argv"][0] != "pdfinfo"})],
    "home_in_build": all(pathlib.Path(x["env"]["HOME"]).resolve().is_relative_to(B) for x in r["records"]
                         if x["argv"][0] != "pdfinfo"),
    "trees_in_build": all(pathlib.Path(x["env"][k]).resolve().is_relative_to(B) for x in r["records"]
                          if x["argv"][0] != "pdfinfo" for k in safe_exec.TEX_TREES),
    # as strings: an unlimited value does not fit a JavaScript number
    "limits": sorted({json.dumps({k: str(v) for k, v in x["limits"].items()}) for x in r["records"]
                      if x["argv"][0] != "pdfinfo"}),
}
out["expected_limits"] = json.dumps({"RLIMIT_FSIZE": str(2 << 30), "RLIMIT_AS": str(
    (4 << 30) if sys.platform != "darwin" else resource.getrlimit(resource.RLIMIT_AS)[0])})
out["parent_locale_keys"] = sorted(k for k in ("TMPDIR", "LANG", "LC_ALL", "LC_CTYPE") if k in os.environ)

# the source and the build hold only plain files and folders, and no format file
TREE_CASES = {
    "link_inside": dict(links=[("alias.tex", "main.tex")]),
    "link_outside": dict(links=[("secret.tex", str(OUTSIDE / "secret.tex"))]),
    "folder_link": dict(links=[("sub", ".")]),
    "fifo": dict(fifo="pipe.tex"),
    "fmt": dict(files={"PDFLATEX.FMT": "x"}),
    "pool": dict(files={"deep/er/tex.pool": "x"}),
    "base": dict(files={"plain.base": "x"}),
    "mem": dict(files={"mpost.mem": "x"}),
    "src_is_link": dict(src_link=True),
    "raw_is_link": dict(raw_link=True),
}
(OUTSIDE / "secret.tex").write_text("secret\n")
for name, kw in TREE_CASES.items():
    files = {**BASE, **kw.pop("files", {})}
    r = build(paper("tree_" + name, files, **kw))
    out["tree_" + name] = {"code": r["code"], "error": r["error"], "programs": r["programs"]}
for what in ("link", "fmt"):
    r = build(paper("planted_" + what, {**BASE, "plant": what}))
    out["planted_" + what] = {"code": r["code"], "error": r["error"], "programs": r["programs"]}
# the extraction jail's shape: the paper folder read-only and build/ already there, with an earlier build in it. The
# build empties build/ and fills it, never removing or re-creating it.
if os.geteuid() != 0:  # root ignores the folder's mode
    P = paper("build_in_place", BASE)
    (P / "build/old").mkdir(parents=True)
    (P / "build/old/stale.aux").write_text("x")
    (P / "build/stale.txt").write_text("x")
    P.chmod(0o555)
    try:
        r = build(P)
    finally:
        P.chmod(0o755)
    out["build_in_place"] = {"code": r["code"], "error": r["error"], "programs": r["programs"],
                             "stale": sorted(f.name for f in (P / "build").rglob("stale*"))}
# a link the last pass leaves in place of the PDF: pdfinfo never reads it; a link where the pass's log goes: nothing is
# written through it
(OUTSIDE / "elsewhere.pdf").write_bytes(b"%PDF-1.7\n")
r = build(paper("planted_pdf_link", {**BASE, "plant": "pdflink@3"}))
out["planted_pdf_link"] = {"code": r["code"], "error": r["error"], "programs": r["programs"]}
(OUTSIDE / "victim.txt").write_text("victim\n")
r = build(paper("planted_log_link", {**BASE, "plant": "loglink"}))
out["planted_log_link"] = {"code": r["code"], "error": r["error"], "programs": r["programs"],
                           "victim": (OUTSIDE / "victim.txt").read_text()}


def stopped(tag):
    """For a "hang:<tag>" pass: whether the pass and the child that ignores SIGTERM are gone (None: never started).
    Whatever is still running is killed afterwards, so a failing case leaves nothing behind."""
    got = {}
    for who in ("pass", "child"):
        f = OUTSIDE / f"{tag}-{who}.pid"
        if not f.exists():
            got[who] = None
            continue
        pid, end = int(f.read_text()), time.monotonic() + 3
        got[who] = False
        while time.monotonic() < end and not got[who]:
            try:
                os.kill(pid, 0)
                time.sleep(0.05)
            except ProcessLookupError:
                got[who] = True
        if not got[who]:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
    return got


# a pass past its timeout: its whole group stops (the child that ignores SIGTERM too), and the build goes on
saved = build_tex.TEX_TIMEOUT, safe_exec.GRACE_S
build_tex.TEX_TIMEOUT, safe_exec.GRACE_S = 1, 1.0
t0 = time.monotonic()
try:
    r = build(paper("pass_timeout", {**BASE, "plant": "hang:pass_timeout"}))
finally:
    build_tex.TEX_TIMEOUT, safe_exec.GRACE_S = saved
logs = [f.read_text() for f in sorted((TMP / "pass_timeout/build").glob("*.log"))]
out["pass_timeout"] = {"code": r["code"], "error": r["error"], "seconds": round(time.monotonic() - t0, 1),
                       "stopped": stopped("pass_timeout"), "timeout_logged": any("[TIMEOUT after 1s]" in x for x in logs)}
records()

# stage 1b stopped mid-pass, as cli.py stops a stage past the budget: the pass's group goes before build_tex does
P = paper("stage_stopped", {**BASE, "plant": "hang:stage_stopped"})
t0 = time.monotonic()
try:
    safe_exec.run_until([sys.executable, build_tex.__file__, str(P)], time.monotonic() + 5, capture_output=True,
                        env={**os.environ, "PYTHONDONTWRITEBYTECODE": "1"})  # no __pycache__ in the harness
    err = None
except safe_exec.TimeoutExpired:
    err = "TimeoutExpired"
out["stage_stopped"] = {"error": err, "seconds": round(time.monotonic() - t0, 1), "stopped": stopped("stage_stopped")}
records()

# prepare_tex refuses a build with a link in it before reading anything
P = paper("prepare_link", BASE)
(P / "build").mkdir()
(P / "build/main.aux").symlink_to(OUTSIDE / "secret.tex")
saved_argv = sys.argv
sys.argv = [os.path.join(HARNESS, "prepare_tex.py"), str(P)]
try:
    runpy.run_path(os.path.join(HARNESS, "prepare_tex.py"), run_name="__main__")
    out["prepare_link"] = None
except SystemExit as e:
    out["prepare_link"] = str(e)
finally:
    sys.argv = saved_argv
out["prepare_link_work"] = (P / "work").exists()

# the engine: 00README.json's compiler when it is exactly pdflatex or xelatex, else the packages; never a magic
# comment, latexmkrc or arara line
README = lambda compiler: json.dumps({"process": {"compiler": compiler}, "sources": [{"usage": "toplevel",
                                                                                      "filename": "main.tex"}]})
ENGINE_CASES = {
    "magic_lualatex": {"main.tex": "% !TEX program = lualatex\n" + ARTICLE},
    "magic_xelatex": {"main.tex": "% !TEX TS-program = xelatex\n" + ARTICLE},
    "latexmkrc_arara": {"main.tex": "% arara: lualatex\n% arara: latexmk\n" + ARTICLE,
                        "latexmkrc": "$pdflatex = 'lualatex %O %S';\n$pdf_mode = 4;\n",
                        ".latexmkrc": "$pdflatex = 'lualatex %O %S';\n"},
    "readme_xelatex": {"main.tex": ARTICLE, "00README.json": README("xelatex")},
    "readme_lualatex": {"main.tex": ARTICLE, "00README.json": README("lualatex")},
    "readme_list": {"main.tex": ARTICLE, "00README.json": README(["xelatex"])},
    "readme_flags": {"main.tex": ARTICLE, "00README.json": README("xelatex -shell-escape")},
    "readme_case": {"main.tex": ARTICLE, "00README.json": README("XeLaTeX")},
    "readme_garbage": {"main.tex": ARTICLE, "00README.json": "{not json"},
    "readme_array": {"main.tex": ARTICLE, "00README.json": "[1, 2]"},
    # a valid 00README.json that names xelatex, one byte over the size that is read: not read, so the engine is detected
    "readme_huge": {"main.tex": ARTICLE, "00README.json": (lambda s: s[:-1] + " " * (texmath.README_MAX_BYTES + 1
                                                                                     - len(s)) + "}")(README("xelatex"))},
    "fontspec": {"main.tex": ARTICLE.replace("\\begin{document}", "\\usepackage{fontspec}\n\\begin{document}")},
}
for name, files in ENGINE_CASES.items():
    r = build(paper("engine_" + name, {**files, "refs.bib": BASE["refs.bib"]}))
    out["engine_" + name] = {"code": r["code"], "error": r["error"], "programs": r["programs"],
                             "engine": (r["build_line"] or {}).get("engine")}

# ---- real programs, where installed ----
os.environ["PATH"] = REAL_PATH
records()
real = {}
if REAL["kpsewhich"]:
    b = (TMP / "real_kpse/build")
    b.mkdir(parents=True)
    e = build_tex._tex_env(b)
    for engine, prog in (("pdftex", "pdflatex"), ("xetex", "xelatex")):
        sp = subprocess.run([REAL["kpsewhich"], f"-engine={engine}", f"-progname={prog}", "-show-path=fmt"], env=e,
                            cwd=b, capture_output=True, text=True, timeout=60).stdout.strip()
        found = subprocess.run([REAL["kpsewhich"], f"-engine={engine}", f"-progname={prog}", f"{prog}.fmt"], env=e,
                               cwd=b, capture_output=True, text=True, timeout=60).stdout.strip()
        parts = [x.lstrip("!") for x in sp.split(os.pathsep) if x]
        real[f"fmt_path_{prog}"] = {
            "entries": len(parts),
            "dot_or_relative": [x for x in parts if not os.path.isabs(x)],
            "in_build": [x for x in parts if pathlib.Path(x).resolve().is_relative_to(b.resolve())],
            "found_outside_build": bool(found) and not pathlib.Path(found).resolve().is_relative_to(b.resolve()),
        }
if REAL["pdflatex"]:
    # a format the folder ships, named by the engine and by the file's first line: never loaded
    b = (TMP / "real_fmt/build")
    b.mkdir(parents=True)
    (b / "main.tex").write_text("%&evil\n\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n")
    for f in ("pdflatex.fmt", "evil.fmt"):
        (b / f).write_bytes(b"not a format\n" * 64)
    e = build_tex._tex_env(b)
    p = safe_exec.run(safe_exec.engine_argv("pdflatex", "main.tex"), cwd=b, env=e, capture_output=True, text=True,
                      errors="replace", stdin=safe_exec.DEVNULL, timeout=120)
    real["planted_format"] = {"code": p.returncode, "pdf": (b / "main.pdf").is_file(),
                              "format_error": "format file" in p.stdout.lower()}
if REAL["pdflatex"] and REAL["biber"] and REAL["kpsewhich"] and subprocess.run(
        [REAL["kpsewhich"], "biblatex.sty"], env={"PATH": REAL_PATH}, capture_output=True, text=True).stdout.strip():
    # a configuration file the source ships, naming a folder outside the build for biber's output: never read
    away = TMP / "biber_away"
    away.mkdir()
    conf = f"<config>\n  <output_directory>{away}</output_directory>\n</config>\n"
    P = paper("real_biber", {"main.tex": "\\documentclass{article}\n\\usepackage[backend=biber]{biblatex}\n"
                                         "\\addbibresource{refs.bib}\n\\begin{document}\nHi \\cite{a}\n"
                                         "\\printbibliography\n\\end{document}\n",
                             "refs.bib": "@misc{a, title={A title}, author={Ann Author}, year={2020}}\n",
                             "biber.conf": conf, ".biber.conf": conf})
    with contextlib.redirect_stdout(io.StringIO()) as so:
        try:
            code = build_tex.main(str(P))
        except SystemExit as ex:
            code = str(ex)
    line = [x for x in so.getvalue().splitlines() if x.startswith("{")]
    real["biber_conf"] = {"code": code, "bibliography": json.loads(line[0]).get("bibliography") if line else None,
                          "stdout": [x for x in so.getvalue().splitlines() if not x.startswith("{")],
                          "bbl_in_build": (P / "build/main.bbl").is_file(),
                          "away_files": sorted(x.name for x in away.iterdir())}
out["real"] = real

# ---- after kill_children_on_exit(): one setup in the child, a TeX program's limits and then the parent-death signal ----
# Last, since it changes this process for good: from here on every program safe_exec starts ends when this one does.
def started(fn):
    fn()
    return [{"name": r["argv"][0], "limits": {k: str(v) for k, v in r["limits"].items()}, "pdeathsig": r["pdeathsig"]}
            for r in records()]


os.environ["PATH"] = str(BIN)  # the stand-ins again: the section above put the real TeX tools on PATH
records()
after = TMP / "after/build"
after.mkdir(parents=True)
after_env = build_tex._tex_env(after)
pass_argv = safe_exec.engine_argv("pdflatex", "main.tex")
out["after_kill_children"] = {
    "set": safe_exec.kill_children_on_exit(),
    "tex": started(lambda: safe_exec.run(pass_argv, cwd=after, env=after_env)),
    "tex_until": started(lambda: safe_exec.run_until(pass_argv, time.monotonic() + 60, cwd=after, env=after_env)),
    "tool": started(lambda: safe_exec.run(["pdfinfo", "main.pdf"], cwd=after, capture_output=True)),
    "parent_limits": {k: str(resource.getrlimit(getattr(resource, k))[0]) for k in ("RLIMIT_FSIZE", "RLIMIT_AS")},
}
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))

"""cli.run_pipeline running the route it is told, and safe_exec.run_until, with stand-in stages (test/tex-fallback.test.ts).

Each stage of both routes is replaced by STAGE below, started through safe_exec like the real ones. What a stage does
comes from spec.json beside the paper folder (outside it, so a run's clean slate leaves it): by default it writes
out/<route>_<stage>.txt and work/<route>_<stage>.txt and exits 0. Prints one JSON object of results.
"""
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
import time

VENDOR = sys.argv[1]
sys.path.insert(0, VENDOR)
from harness import cli  # noqa: E402

safe_exec = cli.safe_exec  # the module cli.py itself imported
safe_exec.GRACE_S = 1.0

STAGE_SRC = r'''
import json, os, pathlib, signal, subprocess, sys, time

def report_head(verdict, failures=""):
    """The fixed head validate.py writes: lines 1 to 7, then the failure names on line 8 of a FAIL."""
    return "\n".join(["# Validation report", "", "**Verdict: " + verdict + "**", "Route: PDF text layer (the PDF route was requested).",
                      "Exact 8-gram coverage: 99.75%", "Accounted for: 100.00%", "PDF words: 12345",
                      ("Failures: " + failures) if failures else "", ""])

route, label, P = sys.argv[1], sys.argv[2], pathlib.Path(sys.argv[3])
spec = json.loads((P.parent / "spec.json").read_text())
action = spec.get(route + ":" + label, "ok")
name = route + "_" + label.split()[0]
for d in ("out", "work"):
    (P / d).mkdir(parents=True, exist_ok=True)
    (P / d / (name + ".txt")).write_text(label)
(P / "work" / (name + ".env")).write_text(json.dumps({k: os.environ.get(k) for k in ("PAPER_ROUTE", "PAPER_ROUTE_REASON")}))
if label == "1b build TeX":
    (P / "build/_texmf/var").mkdir(parents=True, exist_ok=True)
    (P / "build/l1.log").write_text("the LaTeX log\n")
    (P / "build/main.pdf").write_bytes(b"%PDF-1.7\n")
# what a stage that reads agent/ sees: a file there holding 999.99, a number the paper does not print
agent_files = [f for f in (P / "agent").rglob("*") if f.is_file()] if (P / "agent").is_dir() else []
bad_agent = any("999.99" in f.read_text(errors="replace") for f in agent_files)
if action == "fail" or (action == "fail_if_agent" and agent_files):
    print(label + " stand-in failed")
    sys.exit(3)
if action == "term_writes":  # on SIGTERM, writes a file and exits: a stage that stops cleanly when it is asked to
    def on_term(signum, frame):
        (P.parent / "term.txt").write_text("written on SIGTERM\n")
        os._exit(0)
    signal.signal(signal.SIGTERM, on_term)
    (P.parent / "ready.txt").write_text("ready\n")
    time.sleep(120)
if action in ("plant_links", "plant_fifo"):  # a stage that plants a link or a FIFO where the run writes its record
    t = P.parent / "outside_target.txt"
    t.write_text("outside\n")
    for rel in ("work/route.json", "work/stopped_before_validate.json", "work/stopped_before_validate.json.tmp"):
        (P / rel).unlink(missing_ok=True)
        os.symlink(t, P / rel) if action == "plant_links" else os.mkfifo(P / rel)
    sys.exit(0)
if action == "agentcheck":  # validate: PASS unless an agent file fails the agent-text check
    if bad_agent:
        (P / "out/validation_report.md").write_text(report_head("FAIL", "agent text: numbers not in the paper"))
        sys.exit(1)
    (P / "out/validation_report.md").write_text(report_head("PASS"))
    sys.exit(0)
if action.startswith("report:"):
    _, verdict, rc = action.split(":")
    if verdict == "PASS":
        (P / "out/validation_report.md").write_text(report_head("PASS"))
    elif verdict == "FAIL":
        (P / "out/validation_report.md").write_text(report_head("FAIL", "unaccounted text"))
    elif verdict != "none":
        (P / "out/validation_report.md").write_text(report_head(verdict))
    sys.exit(int(rc))
if action.startswith("hang"):
    (P.parent / "stage.pid").write_text(str(os.getpid()))
    code = "import signal, time\n"
    if action == "hang_ignore_term":
        code += "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
    code += "time.sleep(120)\n"
    child = subprocess.Popen([sys.executable, "-c", code])  # keeps the stage's stdout and stderr open
    (P.parent / "grandchild.pid").write_text(str(child.pid))
    time.sleep(120)
'''
PDF_LABELS = ["1c OCR check", "2 PDF route", "4 chart points", "4b raster charts", "4c chart readings", "6 validate"]
TEX_LABELS = ["1b build TeX", "2 prepare TeX", "3 tables", "4 chart points", "4b raster charts", "4c chart readings",
              "5 assemble", "6 validate"]

# "stage": writes the stand-in stage to STAGE_PATH and exits (test/route-plan.test.ts starts it as validate).
# argv: VENDOR stage STAGE_PATH
if len(sys.argv) > 3 and sys.argv[2] == "stage":
    pathlib.Path(sys.argv[3]).write_text(STAGE_SRC)
    sys.exit(0)
# "drive": `paper-extract run` as production starts it (no --json, its output to a file), with these stand-in stages.
# argv: VENDOR drive STAGE_PATH run ...
DRIVE = len(sys.argv) > 3 and sys.argv[2] == "drive"
if DRIVE:
    STAGE = pathlib.Path(sys.argv[3])
else:
    TMP = pathlib.Path(tempfile.mkdtemp(prefix="tex-fallback-"))
    STAGE = TMP / "stage.py"
    STAGE.write_text(STAGE_SRC)
PIDS = []


def fake_stages(P, ocr):
    mk = lambda route, labels: [(label, [sys.executable, str(STAGE), route, label, str(P)]) for label in labels]
    return mk("pdf", PDF_LABELS), mk("tex", TEX_LABELS)


cli._stages = fake_stages
if DRIVE:
    sys.exit(cli.main(sys.argv[4:]))


def paper(name, src=True):
    P = TMP / name / "paper"
    (P / "raw").mkdir(parents=True)
    (P / "raw/paper.pdf").write_bytes(b"%PDF-1.7\n")
    if src:
        (P / "raw/src").mkdir()
        (P / "raw/src/main.tex").write_text("\\documentclass{article}\n")
    return P


def gone(pid, wait=3.0):
    """True once pid has exited (a zombie waiting for its new parent to reap it counts as exited)."""
    end = time.monotonic() + wait
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        try:
            if pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z":
                return True
        except OSError:
            pass
        time.sleep(0.05)
    return False


def pids(P):
    out = {}
    for name in ("stage", "grandchild"):
        f = P.parent / f"{name}.pid"
        if f.exists():
            out[name] = int(f.read_text())
            PIDS.append(out[name])
            f.unlink()
    return out


def run(P, spec, source=None, **kw):
    """source: what run_pipeline is given to fetch (with paper_dir=P), instead of the paper folder itself."""
    (P.parent / "spec.json").write_text(json.dumps(spec))
    t0 = time.monotonic()
    res = err = None
    try:
        res = cli.run_pipeline(source, paper_dir=str(P), quiet=True, **kw) if source else cli.run_pipeline(str(P), quiet=True, **kw)
    except SystemExit as e:
        err = str(e)
    except Exception as e:  # noqa: BLE001  (a case that crashes is that case's failure, not the whole file's)
        err = f"{type(e).__name__}: {e}"
    secs = time.monotonic() - t0
    started = pids(P)
    files = sorted(p.relative_to(P).as_posix() for p in P.rglob("*") if p.is_file() and not p.is_symlink()
                   and p.relative_to(P).parts[0] != "raw")
    read = lambda rel: json.loads((P / rel).read_text()) if (P / rel).is_file() else None  # not a FIFO's: that blocks
    keys = ("route", "route_reason", "fallback_from_tex", "exit_code", "verdict")
    return {
        "summary": {k: res[k] for k in keys} if res else None,
        "error": err,
        "seconds": round(secs, 2),
        "files": files,
        "route_json": read("work/route.json"),
        "env": {p.stem: json.loads(p.read_text()) for p in sorted(P.glob("work/*.env"))},
        "gone": {k: gone(v) for k, v in started.items()},
    }


PASS = {"tex:6 validate": "report:PASS:0", "pdf:6 validate": "report:PASS:0"}
out = {}

# one route runs, the one the caller names, and nothing falls back
out["tex_passed"] = run(paper("tex_passed"), PASS, route="tex")
out["tex_fail_verdict"] = run(paper("tex_fail_verdict"), {**PASS, "tex:6 validate": "report:FAIL:1"}, route="tex")
out["tex_stage"] = run(paper("tex_stage"), {**PASS, "tex:3 tables": "fail"}, route="tex")
out["tex_build_stage"] = run(paper("tex_build_stage"), {**PASS, "tex:1b build TeX": "fail"}, route="tex")
out["pdf_default"] = run(paper("pdf_default"), PASS)
out["pdf_source_present"] = run(paper("pdf_source_present"), PASS, route="pdf")
for reason in cli.PDF_ROUTE_REASONS:
    out["pdf_reason_" + reason] = run(paper("pdf_reason_" + reason), PASS, route="pdf", route_reason=reason)
out["pdf_no_source"] = run(paper("pdf_no_source", src=False), PASS, route="pdf", route_reason="no_tex_source")
os.environ["PAPER_ROUTE"] = "tex"  # an inherited setting applies only when no route is given
out["env_tex"] = run(paper("env_tex"), PASS)
out["env_tex_explicit_pdf"] = run(paper("env_tex_explicit_pdf"), PASS, route="pdf")
os.environ["PAPER_ROUTE"] = "auto"  # not a route a run takes: the default
out["env_auto"] = run(paper("env_auto"), PASS)
del os.environ["PAPER_ROUTE"]
out["pdf_stage_fails"] = run(paper("pdf_stage_fails"), {**PASS, "pdf:2 PDF route": "fail"}, route="pdf")
out["auto_refused"] = run(paper("auto_refused"), PASS, route="auto")
out["reason_with_tex"] = run(paper("reason_with_tex"), PASS, route="tex", route_reason="tex_verdict")
out["reason_unknown"] = run(paper("reason_unknown"), PASS, route="pdf", route_reason="tex_built")
out["reason_no_route"] = run(paper("reason_no_route"), PASS, route_reason="tex_verdict")
# a TeX route without TeX source is refused, whatever raw/ says
out["tex_no_source"] = run(paper("tex_no_source", src=False), PASS, route="tex")
P = paper("tex_source_marked_absent")
(P / "raw/no_tex_source").write_text("arXiv /src returned the PDF\n")
out["tex_source_marked_absent"] = run(P, PASS, route="tex")

# The clean slate removes whatever is at out/, work/ and build/ without following a link: a link to a folder outside is
# removed (the folder is untouched), a file where a folder belongs is removed, and a FIFO or socket inside is removed
# (and the run does not hang on it).
import socket


def clean_case(name, setup, spec=PASS, **kw):
    P = paper(name)
    outside = TMP / name / "elsewhere"
    outside.mkdir()
    (outside / "keep.txt").write_text("kept\n")
    setup(P, outside)
    r = run(P, spec, route="pdf", **kw)
    r["outside"] = sorted(p.name for p in outside.iterdir())
    r["kept"] = (outside / "keep.txt").read_text() if (outside / "keep.txt").exists() else None
    r["real_dirs"] = {d: (P / d).is_dir() and not (P / d).is_symlink() for d in cli.OUTPUTS}
    r["leftovers"] = sorted(p.relative_to(P).as_posix() for p in P.rglob("*") if p.is_symlink() or p.is_fifo() or p.is_socket())
    return r


def fifo_in(d):
    def setup(P, outside):
        (P / d).mkdir()
        os.mkfifo(P / d / "pipe")
    return setup


def socket_in(d):
    def setup(P, outside):
        (P / d).mkdir()
        cwd = os.getcwd()
        os.chdir(P / d)  # a relative name keeps the socket's path short
        try:
            socket.socket(socket.AF_UNIX).bind("sock")
        finally:
            os.chdir(cwd)
    return setup


out["clean_out_link"] = clean_case("clean_out_link", lambda P, o: (P / "out").symlink_to(o, target_is_directory=True))
out["clean_work_link"] = clean_case("clean_work_link", lambda P, o: (P / "work").symlink_to(o, target_is_directory=True))
out["clean_build_link"] = clean_case("clean_build_link", lambda P, o: (P / "build").symlink_to(o, target_is_directory=True))
out["clean_out_file"] = clean_case("clean_out_file", lambda P, o: (P / "out").write_text("not a folder\n"))
out["clean_work_file"] = clean_case("clean_work_file", lambda P, o: (P / "work").write_text("not a folder\n"))
out["clean_work_fifo"] = clean_case("clean_work_fifo", fifo_in("work"))
out["clean_out_fifo"] = clean_case("clean_out_fifo", fifo_in("out"))
out["clean_build_fifo"] = clean_case("clean_build_fifo", fifo_in("build"))
out["clean_work_socket"] = clean_case("clean_work_socket", socket_in("work"))
# links inside the three folders to a file and a folder outside: removed, never followed
def links_in(P, outside):
    for d in cli.OUTPUTS:
        (P / d).mkdir()
        (P / d / "f").symlink_to(outside / "keep.txt")
        (P / d / "d").symlink_to(outside, target_is_directory=True)


out["clean_inner_links"] = clean_case("clean_inner_links", links_in)
# a link or a special file anywhere under agent/ stops the run before any stage starts (validate and meaning.py read
# agent/ files directly), on either route
secret = TMP / "agent_secret.md"
secret.write_text("OUTSIDE: not the paper's\n")


def agent_case(name, setup, route="tex"):
    """a run on a kept route"""
    P = paper(name)
    (P / "agent/figures").mkdir(parents=True)
    (P / "agent/figures/fig2.md").write_text("A figure.\n")
    setup(P)
    r = run(P, PASS, route=route)
    r["outside_in_bundle"] = any("OUTSIDE" in f.read_text(errors="replace") for f in P.rglob("*")
                                 if f.is_file() and not f.is_symlink() and f.relative_to(P).parts[0] in ("out", "work"))
    return r


out["agent_file_link"] = agent_case("agent_file_link", lambda P: (P / "agent/figures/fig1.md").symlink_to(secret))
out["agent_file_link_pdf"] = agent_case("agent_file_link_pdf", lambda P: (P / "agent/figures/fig1.md").symlink_to(secret),
                                        route="pdf")
out["agent_folder_link"] = agent_case("agent_folder_link", lambda P: (P / "agent/data").symlink_to(TMP, target_is_directory=True))
out["agent_fifo"] = agent_case("agent_fifo", lambda P: os.mkfifo(P / "agent/claims.json"))


def agent_is_link(P):
    real = TMP / "agent_is_link_real"
    shutil.move(str(P / "agent"), str(real))
    (P / "agent").symlink_to(real, target_is_directory=True)


out["agent_is_link"] = agent_case("agent_is_link", agent_is_link)

# Runs in one folder: each starts from raw/ and agent/ only, and leaves agent/, scratch/ and a symlinked folder's
# target alone.
P = paper("rerun")
(P / "agent").mkdir()
(P / "scratch").mkdir()
(P / "scratch/x.txt").write_text("kept\n")
outside = TMP / "rerun" / "elsewhere"
outside.mkdir()
(outside / "keep.txt").write_text("kept\n")
(P / "build").symlink_to(outside, target_is_directory=True)
out["rerun_1_tex"] = run(P, PASS, route="tex")
(P / "agent/note.md").write_text("kept\n")
out["rerun_2_tex"] = run(P, PASS, route="tex")
out["rerun_3_pdf"] = run(P, PASS, route="pdf")
out["rerun_kept"] = {"agent": (P / "agent/note.md").exists(), "scratch": (P / "scratch/x.txt").exists(),
                     "symlink_target": (outside / "keep.txt").exists(), "raw": (P / "raw/src/main.tex").exists()}

# The extraction jail: the paper folder is read-only, and out/, work/ and build/ exist and only their contents can
# change. A run there empties them, writes inside them, and sets a TeX attempt aside within work/.
def jailed(name, spec, **kw):
    P = paper(name)
    for d in cli.OUTPUTS:
        (P / d / "old").mkdir(parents=True)
        (P / d / "old/stale.txt").write_text("from an earlier run\n")
    mode = P.stat().st_mode
    P.chmod(0o555)
    try:
        return run(P, spec, **kw)
    finally:
        P.chmod(mode)


if os.geteuid() != 0:  # root ignores the folder's mode
    out["jail_tex"] = jailed("jail_tex", PASS, route="tex")
    out["jail_pdf"] = jailed("jail_pdf", PASS, route="pdf")

# --stop-before-validate: every stage but validate runs, and the marker is the last thing the run writes.
def marker(P):
    m = P / cli.STOP_MARKER
    if not m.is_file():
        return None
    written = [p.stat().st_mtime_ns for p in P.rglob("*") if p.is_file() and p != m and p.relative_to(P).parts[0] in cli.OUTPUTS]
    return {"content": json.loads(m.read_text()), "last": all(t <= m.stat().st_mtime_ns for t in written),
            "tmp_left": (P / (cli.STOP_MARKER + ".tmp")).exists()}


def stopped(P, spec, **kw):
    r = run(P, spec, stop_before_validate=True, **kw)
    r["marker"] = marker(P)
    return r


# a stage plants a link, or a FIFO, at the record's paths: the record is written over it, never through it
for kind in ("plant_links", "plant_fifo"):
    for stop in (False, True):
        name = f"record_{kind}{'_stop' if stop else ''}"
        P = paper(name)
        r = stopped(P, {**PASS, "pdf:2 PDF route": kind}, route="pdf") if stop else run(P, {**PASS, "pdf:2 PDF route": kind}, route="pdf")
        t = P.parent / "outside_target.txt"
        r["target"] = t.read_text() if t.exists() else None
        r["record_is_file"] = {rel: (P / rel).is_file() and not (P / rel).is_symlink()
                               for rel in ("work/route.json", cli.STOP_MARKER)}
        r["tmp_left"] = os.path.lexists(P / (cli.STOP_MARKER + ".tmp"))
        out[name] = r

out["stop_tex"] = stopped(paper("stop_tex"), PASS, route="tex")
out["stop_tex_stage_failed"] = stopped(paper("stop_tex_stage_failed"), {**PASS, "tex:3 tables": "fail"}, route="tex")
out["stop_pdf"] = stopped(paper("stop_pdf"), PASS, route="pdf")
for reason in cli.PDF_ROUTE_REASONS:
    out["stop_pdf_" + reason] = stopped(paper("stop_pdf_" + reason), PASS, route="pdf", route_reason=reason)
out["stop_pdf_fails"] = stopped(paper("stop_pdf_fails"), {**PASS, "pdf:2 PDF route": "fail"}, route="pdf")
out["pdf_reasons"] = list(cli.PDF_ROUTE_REASONS)
out["fallback_reasons"] = list(cli.FALLBACK_REASONS)

# safe_exec.run_until on its own
until = {}
far = lambda: time.monotonic() + 30


def refused(cmd, **kw):
    try:
        safe_exec.run_until(cmd, far(), capture_output=True, **kw)
    except PermissionError as e:
        return str(e)
    return None


until["refused"] = [
    refused([sys.executable, "-c", "pass"], shell=True),
    refused([sys.executable, "-c", "pass"], executable="/bin/sh"),
    refused([sys.executable, "-c", "pass"], preexec_fn=print),
    refused([sys.executable, "-c", "pass"], start_new_session=False),
    refused([sys.executable, "-c", "pass"], process_group=0),
    refused(["sh", "-c", "true"]),
]
cp = safe_exec.run_until([sys.executable, "-c", "import sys; print('out'); sys.exit(4)"], far(), capture_output=True, text=True)
until["finished"] = {"returncode": cp.returncode, "stdout": cp.stdout}

# A program that exits in time, leaving a process behind in its group
left = TMP / "left.pid"
code = ("import pathlib, subprocess, sys\n"
        "c = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(120)'], stdout=subprocess.DEVNULL, "
        "stderr=subprocess.DEVNULL)\n"
        "pathlib.Path(sys.argv[1]).write_text(str(c.pid))\n")
t0 = time.monotonic()
cp = safe_exec.run_until([sys.executable, "-c", code, str(left)], far())
pid = int(left.read_text())
PIDS.append(pid)
until["left_behind"] = {"returncode": cp.returncode, "seconds": round(time.monotonic() - t0, 2), "gone": gone(pid)}

# The deadline gives a program that stops when it is asked to its grace before SIGKILL: SIGTERM first, and the file
# the program writes on SIGTERM is there
P = paper("grace")
(P.parent / "spec.json").write_text(json.dumps({"tex:4b raster charts": "term_writes"}))
t0 = time.monotonic()
try:
    safe_exec.run_until([sys.executable, str(STAGE), "tex", "4b raster charts", str(P)], time.monotonic() + 4.0,
                        capture_output=True, text=True)
    raised = None
except safe_exec.TimeoutExpired as e:
    raised = type(e).__name__
until["grace"] = {"raised": raised, "seconds": round(time.monotonic() - t0, 2),
                  "ready": (P.parent / "ready.txt").exists(),
                  "term": (P.parent / "term.txt").read_text() if (P.parent / "term.txt").exists() else None}

# The deadline, with a grandchild that ignores SIGTERM and holds the captured pipes
P = paper("deadline")
(P.parent / "spec.json").write_text(json.dumps({"tex:4b raster charts": "hang_ignore_term"}))
t0 = time.monotonic()
try:
    safe_exec.run_until([sys.executable, str(STAGE), "tex", "4b raster charts", str(P)], time.monotonic() + 1.0,
                        capture_output=True, text=True)
    raised = None
except safe_exec.TimeoutExpired as e:
    raised = type(e).__name__
started = pids(P)
until["deadline"] = {"raised": raised, "seconds": round(time.monotonic() - t0, 2),
                     "gone": {k: gone(v) for k, v in started.items()}}

# Production's shape: `paper-extract run <paper>` with no --json, stdout and stderr to a log file, PAPER_ROUTE unset
def drive(P, spec, extra=(), term_after_grandchild=False):
    (P.parent / "spec.json").write_text(json.dumps(spec))
    # no __pycache__ in the harness from this run (npm test starts this script with -B, which a child does not inherit)
    env = {k: v for k, v in os.environ.items() if k != "PAPER_ROUTE"} | {"PYTHONDONTWRITEBYTECODE": "1"}
    log = P.parent / "run.log"
    t0 = time.monotonic()
    with open(log, "w") as fh:
        proc = subprocess.Popen([sys.executable, __file__, VENDOR, "drive", str(STAGE), "run", str(P), *extra],
                                stdout=fh, stderr=subprocess.STDOUT, env=env)
        if term_after_grandchild:
            end = time.monotonic() + 15
            while not (P.parent / "grandchild.pid").exists() and time.monotonic() < end:
                time.sleep(0.05)
            time.sleep(0.2)
            proc.send_signal(signal.SIGTERM)  # what `timeout` sends cli.py at its limit
        try:
            rc = proc.wait(30)
        except subprocess.TimeoutExpired:
            proc.kill()
            rc = "still running"
    started = pids(P)
    read = lambda rel: json.loads((P / rel).read_text()) if (P / rel).exists() else None
    return {"returncode": rc, "seconds": round(time.monotonic() - t0, 2), "log": log.read_text(),
            "route_json": read("work/route.json"), "gone": {k: gone(v) for k, v in started.items()}}


# paper-extract run's exit codes
STOP = ("--stop-before-validate",)
out["exit_stopped_tex"] = drive(paper("exit_stopped_tex"), PASS, ("--route", "tex", *STOP))
out["exit_stopped_pdf"] = drive(paper("exit_stopped_pdf"), PASS, ("--route", "pdf", *STOP))
out["exit_tex_stage_fails"] = drive(paper("exit_tex_stage_fails"), {**PASS, "tex:3 tables": "fail"}, ("--route", "tex", *STOP))
out["exit_pdf_stage_fails"] = drive(paper("exit_pdf_stage_fails"), {**PASS, "pdf:2 PDF route": "fail"}, ("--route", "pdf", *STOP))
out["exit_reason_tex"] = drive(paper("exit_reason_tex"), PASS, ("--route", "tex", "--route-reason", "tex_verdict"))
out["exit_reason_unknown"] = drive(paper("exit_reason_unknown"), PASS, ("--route", "pdf", "--route-reason", "tex_built"))
out["exit_auto"] = drive(paper("exit_auto"), PASS, ("--route", "auto"))
out["exit_pass_tex"] = drive(paper("exit_pass_tex"), PASS, ("--route", "tex"))
out["exit_pass_pdf"] = drive(paper("exit_pass_pdf"), PASS)
# validate wrote a PASS report and exited non-zero: the run is a failure (exit 1), not a pass
out["exit_pass_report_validate_fails"] = drive(paper("exit_pass_report_validate_fails"), {**PASS, "pdf:6 validate": "report:PASS:1"})
out["exit_pass_report_validate_fails_tex"] = drive(paper("exit_pass_report_validate_fails_tex"), {**PASS, "tex:6 validate": "report:PASS:1"}, ("--route", "tex"))
out["exit_fail"] = drive(paper("exit_fail"), {**PASS, "pdf:6 validate": "report:FAIL:1"})

# This process told to stop while run_until waits: the group is stopped first
P = paper("parent_term")
(P.parent / "spec.json").write_text(json.dumps({"tex:4b raster charts": "hang"}))
parent_code = (
    "import sys, time\n"
    "sys.path.insert(0, sys.argv[1])\n"
    "from harness import safe_exec\n"
    "safe_exec.GRACE_S = 1.0\n"
    "safe_exec.run_until([sys.executable, sys.argv[2], 'tex', '4b raster charts', sys.argv[3]], time.monotonic() + 60,\n"
    "                    capture_output=True, text=True)\n"
)
parent = subprocess.Popen([sys.executable, "-B", "-c", parent_code, VENDOR, str(STAGE), str(P)])
end = time.monotonic() + 15
while not (P.parent / "grandchild.pid").exists() and time.monotonic() < end:
    time.sleep(0.05)
time.sleep(0.2)
parent.send_signal(signal.SIGTERM)
try:
    rc = parent.wait(15)
except subprocess.TimeoutExpired:
    parent.kill()
    rc = "still running"
started = pids(P)
until["parent_term"] = {"parent_returncode": rc, "gone": {k: gone(v) for k, v in started.items()}}
out["until"] = until

# a kept route with agent files: the verdict reads them, and a FAIL stays a FAIL on that route
def with_agent(name, text="The figure shows 12 points.\n", src=True):
    P = paper(name, src=src)
    (P / "agent/figures").mkdir(parents=True)
    (P / "agent/figures/fig1.md").write_text(text)
    return P


BAD_AGENT = "The figure shows 999.99 points.\n"
AGENT_PASS = {"tex:6 validate": "agentcheck", "pdf:6 validate": "agentcheck"}
out["kept_tex_agent_fail"] = run(with_agent("kept_tex_agent_fail", BAD_AGENT), AGENT_PASS, route="tex")
out["kept_tex_agent_pass"] = run(with_agent("kept_tex_agent_pass"), AGENT_PASS, route="tex")
out["kept_pdf_agent_fail"] = run(with_agent("kept_pdf_agent_fail", BAD_AGENT), AGENT_PASS, route="pdf")
# a stage that reads agent/ fails: the run stops, with no PDF route
out["kept_tex_stage_fails"] = run(with_agent("kept_tex_stage_fails"), {**PASS, "tex:3 tables": "fail_if_agent"}, route="tex")
# Nothing in work/, out/ or agent/ chooses the route: a folder holding an earlier run's record, marker and bundle that
# all say otherwise, and an agent file naming a route, runs the route it is given.
def report_head(verdict, failures=""):
    """The fixed head validate.py writes: lines 1 to 7, then the failure names on line 8 of a FAIL."""
    return "\n".join(["# Validation report", "", "**Verdict: " + verdict + "**", "Route: PDF text layer (the PDF route was requested).",
                      "Exact 8-gram coverage: 99.75%", "Accounted for: 100.00%", "PDF words: 12345",
                      ("Failures: " + failures) if failures else "", ""])


def seeded(name, claim):
    P = paper(name)
    (P / "work").mkdir()
    rec = {"route": claim[0], "route_reason": claim[1], "fallback_from_tex": False}
    (P / "work/route.json").write_text(json.dumps(rec))
    (P / cli.STOP_MARKER).write_text(json.dumps(rec))
    (P / "out").mkdir()
    (P / "out/validation_report.md").write_text(report_head("PASS"))
    (P / "agent").mkdir()
    (P / "agent/route.json").write_text(json.dumps({"route": claim[0]}))
    return P


out["seeded_tex"] = run(seeded("seeded_tex", ("pdf", "route_forced_pdf")), PASS, route="tex")
out["seeded_pdf"] = stopped(seeded("seeded_pdf", ("tex", "route_forced_tex")), PASS, route="pdf")
out["exit_kept_tex_fail"] = drive(with_agent("exit_kept_tex_fail", BAD_AGENT), AGENT_PASS, ("--route", "tex"))

for pid in PIDS:  # nothing a failed case left running outlives the test
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))

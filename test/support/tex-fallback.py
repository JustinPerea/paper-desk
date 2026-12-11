"""cli.run_pipeline's choice of route, and safe_exec.run_until, with stand-in stages (test/tex-fallback.test.ts).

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
route, label, P = sys.argv[1], sys.argv[2], pathlib.Path(sys.argv[3])
spec = json.loads((P.parent / "spec.json").read_text())
action = spec.get(route + ":" + label, "ok")
name = route + "_" + label.split()[0]
for d in ("out", "work"):
    (P / d).mkdir(parents=True, exist_ok=True)
    (P / d / (name + ".txt")).write_text(label)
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
if action == "agentcheck":  # validate: PASS unless an agent file fails the agent-text check
    if bad_agent:
        (P / "out/validation_report.md").write_text("**Verdict: FAIL** (failures: agent text: numbers not in the paper)\n")
        sys.exit(1)
    (P / "out/validation_report.md").write_text("**Verdict: PASS**\n")
    sys.exit(0)
if action.startswith("report:"):
    _, verdict, rc = action.split(":")
    if verdict == "PASS":
        (P / "out/validation_report.md").write_text("**Verdict: PASS**\n")
    elif verdict == "FAIL":
        (P / "out/validation_report.md").write_text("**Verdict: FAIL** (failures: unaccounted text)\n")
    elif verdict != "none":
        (P / "out/validation_report.md").write_text("**Verdict: " + verdict + "**\n")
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
    read = lambda rel: json.loads((P / rel).read_text()) if (P / rel).exists() else None
    keys = ("route", "route_reason", "fallback_from_tex", "tex_attempt", "exit_code", "verdict")
    return {
        "summary": {k: res[k] for k in keys} if res else None,
        "error": err,
        "seconds": round(secs, 2),
        "files": files,
        "route_json": read("work/route.json"),
        "tex_fallback": read("work/tex_fallback.json"),
        "gone": {k: gone(v) for k, v in started.items()},
    }


PASS = {"tex:6 validate": "report:PASS:0", "pdf:6 validate": "report:PASS:0"}
out = {}

out["tex_passed"] = run(paper("tex_passed"), PASS)
out["stage_failed"] = run(paper("stage_failed"), {**PASS, "tex:3 tables": "fail"})
out["build_failed"] = run(paper("build_failed"), {**PASS, "tex:1b build TeX": "fail"})
out["verdict_fail"] = run(paper("verdict_fail"), {**PASS, "tex:6 validate": "report:FAIL:1"})
out["pass_but_exit_1"] = run(paper("pass_but_exit_1"), {**PASS, "tex:6 validate": "report:PASS:1"})
out["no_report"] = run(paper("no_report"), {**PASS, "tex:6 validate": "report:none:0"})
# 4 s: the hanging stage starts after four stand-in stages, and on a loaded machine a shorter budget could stop it
# before it records its own process and its child
out["over_budget"] = run(paper("over_budget"), {**PASS, "tex:4b raster charts": "hang"}, tex_budget=4)
out["over_budget_term_ignored"] = run(paper("over_budget_term_ignored"),
                                      {**PASS, "tex:4b raster charts": "hang_ignore_term"}, tex_budget=4)
# a fetch that takes 4 s of a run whose limit leaves 9 s for fetch and the TeX route: the route gets what is left, not
# its own 100 s
real_stage, real_limit = cli._run_stage, cli.HARNESS_LIMIT_S


def slow_fetch(cmd, *a, **kw):
    if os.path.basename(str(cmd[1])) == "fetch.py":
        time.sleep(4)
        return 0, ""
    return real_stage(cmd, *a, **kw)


cli._run_stage, cli.HARNESS_LIMIT_S = slow_fetch, cli.PDF_ROUTE_WORST_S + cli.STOP_S + cli.MARGIN_S + 9
try:
    out["slow_fetch"] = run(paper("slow_fetch"), {**PASS, "tex:4b raster charts": "hang"}, source="2611.00001v1",
                            tex_budget=100)
finally:
    cli._run_stage, cli.HARNESS_LIMIT_S = real_stage, real_limit
out["forced_pdf"] = run(paper("forced_pdf"), PASS, route="pdf")
out["no_source"] = run(paper("no_source", src=False), PASS)
out["forced_tex_fail"] = run(paper("forced_tex_fail"), {**PASS, "tex:6 validate": "report:FAIL:1"}, route="tex")
out["forced_tex_stage"] = run(paper("forced_tex_stage"), {**PASS, "tex:3 tables": "fail"}, route="tex")
out["forced_tex_no_budget"] = run(paper("forced_tex_no_budget"), PASS, route="tex", tex_budget=0.001)
# a word in the TeX report's verdict line that validate.py never writes reaches neither the record nor the line the PDF
# route's report gets
out["odd_verdict"] = run(paper("odd_verdict"), {**PASS, "tex:6 validate": "report:AGENTTEXT:1"})
os.environ["PAPER_ROUTE"] = "tex"  # an inherited setting: it applies only when no route is given
out["env_tex"] = run(paper("env_tex"), {**PASS, "tex:6 validate": "report:FAIL:1"})
out["env_tex_explicit_auto"] = run(paper("env_tex_explicit_auto"), {**PASS, "tex:6 validate": "report:FAIL:1"}, route="auto")
del os.environ["PAPER_ROUTE"]
out["fallback_stage_fails"] = run(paper("fallback_stage_fails"),
                                  {**PASS, "tex:3 tables": "fail", "pdf:2 PDF route": "fail"})

# a link or a special file anywhere under agent/ stops the run before any stage starts (validate and meaning.py read
# agent/ files directly), on either route
secret = TMP / "agent_secret.md"
secret.write_text("OUTSIDE: not the paper's\n")


def agent_case(name, setup, route="tex"):
    """route: auto refuses any agent/ before this check, so these run on a kept route"""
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
out["agent_file_link_auto"] = agent_case("agent_file_link_auto", lambda P: (P / "agent/figures/fig1.md").symlink_to(secret),
                                         route=None)

# Runs in one folder: each starts from raw/ and agent/ only, and leaves agent/, scratch/ and a symlinked folder's
# target alone. The first, under auto, has an empty agent/ (as the extraction jail stages it); the agent file comes
# after, and the runs that follow are given a route.
P = paper("rerun")
(P / "agent").mkdir()
(P / "scratch").mkdir()
(P / "scratch/x.txt").write_text("kept\n")
outside = TMP / "rerun" / "elsewhere"
outside.mkdir()
(outside / "keep.txt").write_text("kept\n")
(P / "build").symlink_to(outside, target_is_directory=True)
out["rerun_1_fallback"] = run(P, {**PASS, "tex:3 tables": "fail"})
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
    out["jail_fallback"] = jailed("jail_fallback", {**PASS, "tex:3 tables": "fail"})
    out["jail_tex_passed"] = jailed("jail_tex_passed", PASS)

# --stop-before-validate: every stage but validate runs, on whichever route makes the bundle, and the marker is the
# last thing the run writes. --fallback-reason then sets aside the TeX bundle such a run left, which the caller
# validated on its own and which did not pass, and only such a bundle.
def marker(P):
    m = P / cli.STOP_MARKER
    if not m.exists():
        return None
    written = [p.stat().st_mtime_ns for p in P.rglob("*") if p.is_file() and p != m and p.relative_to(P).parts[0] in cli.OUTPUTS]
    return {"content": json.loads(m.read_text()), "last": all(t <= m.stat().st_mtime_ns for t in written),
            "tmp_left": (P / (cli.STOP_MARKER + ".tmp")).exists()}


def stopped(P, spec, **kw):
    r = run(P, spec, stop_before_validate=True, **kw)
    r["marker"] = marker(P)
    return r


def tree(P):
    return {p.relative_to(P).as_posix(): p.read_bytes() if p.is_file() else None for p in sorted(P.rglob("*"))}


def refusal(P, **kw):
    before = tree(P)
    r = run(P, PASS, **kw)
    r["unchanged"] = tree(P) == before
    return r


out["stop_tex"] = stopped(paper("stop_tex"), PASS)
out["stop_stage_failed"] = stopped(paper("stop_stage_failed"), {**PASS, "tex:3 tables": "fail"})
out["stop_over_budget"] = stopped(paper("stop_over_budget"), {**PASS, "tex:4b raster charts": "hang"}, tex_budget=4)
out["stop_no_source"] = stopped(paper("stop_no_source", src=False), PASS)
out["stop_forced_pdf"] = stopped(paper("stop_forced_pdf"), PASS, route="pdf")
out["stop_forced_tex"] = stopped(paper("stop_forced_tex"), PASS, route="tex")
out["stop_pdf_fails"] = stopped(paper("stop_pdf_fails"), {**PASS, "tex:3 tables": "fail", "pdf:2 PDF route": "fail"})
# the deadline under auto, and with validate run apart
out["auto_deadline"] = run(paper("auto_deadline"), PASS)
P = paper("caller")
out["caller_first"] = stopped(P, PASS)
out["caller_refused_no_stop"] = refusal(P, route="pdf", fallback_reason="tex_verdict")
out["caller_refused_auto"] = refusal(P, stop_before_validate=True, fallback_reason="tex_verdict")
out["caller_refused_reason"] = refusal(P, route="pdf", stop_before_validate=True, fallback_reason="tex_stage_failed")
out["caller_fallback"] = stopped(P, PASS, route="pdf", fallback_reason="tex_verdict")
# once more: the folder now holds the PDF route's bundle
out["caller_refused_again"] = refusal(P, route="pdf", stop_before_validate=True, fallback_reason="tex_verdict")
out["caller_refused_fresh"] = refusal(paper("caller_fresh"), route="pdf", stop_before_validate=True,
                                      fallback_reason="tex_verdict")
P = TMP / "stop_stage_failed/paper"
out["caller_refused_pdf_bundle"] = refusal(P, route="pdf", stop_before_validate=True, fallback_reason="tex_verdict")
P = paper("caller_mismatch")
stopped(P, PASS)
rec = json.loads((P / "work/route.json").read_text())
(P / "work/route.json").write_text(json.dumps({**rec, "route": "pdf", "route_reason": "no_tex_source"}))
out["caller_refused_mismatch"] = refusal(P, route="pdf", stop_before_validate=True, fallback_reason="tex_verdict")
out["stopped_reasons"] = list(cli.STOPPED_REASONS)
out["caller_fallback_reasons"] = list(cli.CALLER_FALLBACK_REASONS)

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


out["prod_over_budget"] = drive(paper("prod_over_budget"), {**PASS, "tex:4b raster charts": "hang"},
                                ("--tex-budget", "4"))
out["prod_term"] = drive(paper("prod_term"), {**PASS, "tex:4b raster charts": "hang"}, term_after_grandchild=True)
# paper-extract run's exit codes with --stop-before-validate
STOP = ("--stop-before-validate",)
out["exit_stopped"] = drive(paper("exit_stopped"), PASS, STOP)
out["exit_stopped_fallback"] = drive(paper("exit_stopped_fallback"), {**PASS, "tex:3 tables": "fail"}, STOP)
out["exit_stopped_pdf_fails"] = drive(paper("exit_stopped_pdf_fails"),
                                      {**PASS, "tex:3 tables": "fail", "pdf:2 PDF route": "fail"}, STOP)
out["exit_reason_unknown"] = drive(paper("exit_reason_unknown"), PASS,
                                   ("--route", "pdf", *STOP, "--fallback-reason", "tex_stage_failed"))
out["exit_reason_no_bundle"] = drive(paper("exit_reason_no_bundle"), PASS,
                                     ("--route", "pdf", *STOP, "--fallback-reason", "tex_verdict"))
out["exit_pass"] = drive(paper("exit_pass"), PASS)
out["exit_fail"] = drive(paper("exit_fail"), {**PASS, "tex:6 validate": "report:FAIL:1", "pdf:6 validate": "report:FAIL:1"})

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

# The route is decided once, by an extraction's first run (auto), before any agent file exists, and every later run is
# given the kept route. auto refuses a folder whose agent/ holds anything, before any stage, and changes nothing.
def with_agent(name, text="The figure shows 12 points.\n", src=True):
    P = paper(name, src=src)
    (P / "agent/figures").mkdir(parents=True)
    (P / "agent/figures/fig1.md").write_text(text)
    return P


BAD_AGENT = "The figure shows 999.99 points.\n"
AGENT_PASS = {"tex:6 validate": "agentcheck", "pdf:6 validate": "agentcheck"}
out["auto_agent"] = refusal(with_agent("auto_agent"))
out["auto_agent_explicit"] = refusal(with_agent("auto_agent_explicit"), route="auto")
out["auto_agent_stopped"] = refusal(with_agent("auto_agent_stopped"), stop_before_validate=True)
P = paper("auto_agent_is_file")
(P / "agent").write_text("not a folder\n")
out["auto_agent_is_file"] = refusal(P)
P = paper("auto_agent_empty_folder")
(P / "agent/figures").mkdir(parents=True)
out["auto_agent_empty_folder"] = refusal(P)
P = paper("auto_agent_empty")
(P / "agent").mkdir()
out["auto_agent_empty"] = run(P, PASS)
P = paper("stop_auto_agent_empty")
(P / "agent").mkdir()
out["stop_auto_agent_empty"] = stopped(P, PASS)
# --route tex never becomes the PDF route: without TeX source it is refused, and so is a source fetch said is not there
out["tex_no_source"] = refusal(paper("tex_no_source", src=False), route="tex")
out["stop_tex_no_source"] = refusal(paper("stop_tex_no_source", src=False), route="tex", stop_before_validate=True)
P = paper("tex_source_marked_absent")
(P / "raw/no_tex_source").write_text("arXiv /src returned the PDF\n")
out["tex_source_marked_absent"] = refusal(P, route="tex")
out["auto_source_marked_absent"] = run(P, PASS)
# a kept route with agent files: the verdict reads them, and a FAIL stays a FAIL on that route
out["kept_tex_agent_fail"] = run(with_agent("kept_tex_agent_fail", BAD_AGENT), AGENT_PASS, route="tex")
out["kept_tex_agent_pass"] = run(with_agent("kept_tex_agent_pass"), AGENT_PASS, route="tex")
out["kept_pdf_agent_fail"] = run(with_agent("kept_pdf_agent_fail", BAD_AGENT), AGENT_PASS, route="pdf")
out["stop_kept_tex_agent"] = stopped(with_agent("stop_kept_tex_agent", BAD_AGENT), AGENT_PASS, route="tex")
# a stage that reads agent/ fails, or the run's own deadline comes: the run stops, with no PDF route
out["kept_tex_stage_fails"] = run(with_agent("kept_tex_stage_fails"), {**PASS, "tex:3 tables": "fail_if_agent"}, route="tex")
# 4 s before the deadline, as the budget cases above: started that much less than the limit leaves ago
kept_after = {False: cli.STOP_S, True: max(cli.STOP_S, cli.KEPT_TEX_JAIL_STARTS * cli.JAIL_START_S + cli.TEX_VALIDATE_WORST_S)}
for apart in (False, True):
    name = "stop_kept_tex_deadline" if apart else "kept_tex_deadline"
    P = with_agent(name)
    started = time.monotonic() - (cli.HARNESS_LIMIT_S - cli.MARGIN_S - kept_after[apart] - 4)
    out[name] = run(P, {**PASS, "tex:4b raster charts": "hang"}, route="tex", started=started, stop_before_validate=apart)
    out[name]["marker"] = marker(P)
# Nothing in work/, out/ or agent/ chooses the route: a folder holding an earlier run's record, marker and bundle that
# all say otherwise, and an agent file naming a route, runs the route it is given, or under auto decides afresh.
def seeded(name, claim, agent=True):
    P = paper(name)
    (P / "work").mkdir()
    (P / "work/route.json").write_text(json.dumps({"route": claim[0], "route_reason": claim[1], "fallback_from_tex": False,
                                                   "tex_attempt": None}))
    (P / cli.STOP_MARKER).write_text(json.dumps({"route": claim[0], "route_reason": claim[1], "fallback_from_tex": False,
                                                 "seconds_left": 500}))
    (P / "out").mkdir()
    (P / "out/validation_report.md").write_text("**Verdict: PASS**\n")
    (P / "agent").mkdir()
    if agent:
        (P / "agent/route.json").write_text(json.dumps({"route": claim[0]}))
    return P


out["seeded_kept_tex"] = run(seeded("seeded_kept_tex", ("pdf", "route_forced_pdf")), PASS, route="tex")
out["seeded_kept_pdf"] = stopped(seeded("seeded_kept_pdf", ("tex", "tex_built")), PASS, route="pdf")
out["seeded_auto"] = run(seeded("seeded_auto", ("tex", "tex_passed"), agent=False), {**PASS, "tex:3 tables": "fail"})
# as production starts it: exit 1 and the reason in the log
out["exit_auto_agent"] = drive(with_agent("exit_auto_agent"), PASS)
out["exit_kept_tex_fail"] = drive(with_agent("exit_kept_tex_fail", BAD_AGENT), AGENT_PASS, ("--route", "tex"))
out["kept_tex_deadline_s"] = {"inside": cli.HARNESS_LIMIT_S - cli.MARGIN_S - kept_after[False],
                              "apart": cli.HARNESS_LIMIT_S - cli.MARGIN_S - kept_after[True]}

for pid in PIDS:  # nothing a failed case left running outlives the test
    try:
        os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
out["tex_budget_s"] = cli.TEX_BUDGET_S
shutil.rmtree(TMP, ignore_errors=True)
print(json.dumps(out))

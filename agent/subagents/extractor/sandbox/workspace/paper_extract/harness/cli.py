#!/usr/bin/env python3
"""Turnkey CLI for paper-extract: ingest, validate, inspect worklists, and read verified bundles.

Subcommands:
  paper-extract run <arxiv_id | url | local.pdf> [--out DIR] [--dir DIR] [--route auto|pdf|tex] [--tex-budget SECONDS]
                    [--json]
  paper-extract worklist <paper_dir> [--json]
  paper-extract read <paper_dir> [--status | --index | --slim | --part ID | --section QUERY |
                                  --figure ID | --table ID | --equation ID | --search PATTERN] [--json]
"""
import argparse
import json
import os
import pathlib
import re
import shutil
import sys
import time

HARNESS = pathlib.Path(__file__).resolve().parent
REPO = HARNESS.parent
DEFAULT_PAPERS = REPO / "papers"
try:
    import pymupdf as _pymupdf  # noqa: F401
    PY = sys.executable
except ImportError:
    PY = str(REPO / ".venv/bin/python") if (REPO / ".venv/bin/python").exists() else sys.executable

sys.path.insert(0, str(HARNESS))
import agent_files  # noqa: E402
import fetch as fetch_mod  # noqa: E402
import prose_rules  # noqa: E402
import safe_exec  # noqa: E402


def _parse_report(P):
    """Parse key metrics, failures, warnings, and missing agent files from out/validation_report.md."""
    rep_path = P / "out/validation_report.md"
    if not rep_path.exists():
        return {
            "verdict": "MISSING",
            "accounted": None,
            "exact": None,
            "pdf_words": None,
            "failures": ["validation_report.md missing"],
            "warnings": [],
            "missing_agent_files": [],
        }
    txt = rep_path.read_text()
    m_v = re.search(r"\*\*Verdict:\s*(\w+)\*\*", txt)
    m_acc = re.search(r"Accounted for:\s*\*\*([\d.]+)%\*\*", txt)
    m_ex = re.search(r"Exact 8-gram coverage[^*]*\*\*([\d.]+)%\*\*", txt)
    m_w = re.search(r"PDF words:\s*(\d+)", txt)

    failures = []
    m_vfail = re.search(r"\*\*Verdict:\s*FAIL\*\*\s*\(failures?:\s*([^)]+)\)", txt)
    if m_vfail:
        failures = [f.strip() for f in m_vfail.group(1).split(",") if f.strip()]
    else:
        m_fail = re.search(r"failures:\s*(\[.*?\])", txt)
        if m_fail:
            try:
                failures = json.loads(m_fail.group(1).replace("'", '"'))
            except Exception:
                failures = [m_fail.group(1)]

    warnings = []
    in_warn = False
    seen_warn_item = False
    for line in txt.splitlines():
        if line.startswith("## ") or line.startswith("### "):
            in_warn = "warning" in line.lower()
            seen_warn_item = False
            continue
        if line.startswith("**Warnings**"):
            in_warn = True
            seen_warn_item = False
            continue
        if in_warn:
            if line.startswith("- "):
                warnings.append(line[2:].strip())
                seen_warn_item = True
                continue
            if line.strip() == "":
                if seen_warn_item:
                    in_warn = False
                continue
            in_warn = False
        if line.startswith("- Warning:") or line.startswith("> **Warning"):
            warnings.append(line.strip())

    missing_agent = _find_missing_agent_files(P)
    return {
        "verdict": m_v.group(1) if m_v else "UNKNOWN",
        "accounted": float(m_acc.group(1)) if m_acc else None,
        "exact": float(m_ex.group(1)) if m_ex else None,
        "pdf_words": int(m_w.group(1)) if m_w else None,
        "failures": failures,
        "warnings": warnings,
        "missing_agent_files": missing_agent,
    }


def _find_missing_agent_files(P):
    """Determine which agent/ files are still missing for a paper based on work/manifest.json."""
    man_path = P / "work/manifest.json"
    if not man_path.exists():
        return []
    man = json.loads(man_path.read_text())
    A = P / "agent"
    missing = []
    if not (A / "header.md").exists():
        missing.append("agent/header.md")
    if not (A / "overview.md").exists():
        missing.append("agent/overview.md")
    for f in man.get("figures", []):
        fid = f.get("id") or f"fig{f.get('number')}"
        # Skip uncaptioned/unrendered layout artifacts (e.g. publisher logo on page 1)
        if f.get("number") is None and not f.get("caption") and not (P / "out/figures" / f"{fid}.png").exists():
            continue
        if not (A / "figures" / f"{fid}.md").exists():
            missing.append(f"agent/figures/{fid}.md")
    # PDF-route equations whose proposal did not match (or had unmapped glyphs) benefit from agent/equations/<id>.md
    is_pdf = man.get("route") == "pdf" or (P / "raw/no_tex_source").exists()
    for e in man.get("equations", []):
        eid = e["id"]
        if is_pdf:
            st = (e.get("proposal_check") or {}).get("status")
            if st in ("mismatch", "unverifiable", None) and not (A / "equations" / f"{eid}.md").exists():
                missing.append(f"agent/equations/{eid}.md")
        else:
            if not (A / "equations" / f"{eid}.md").exists():
                missing.append(f"agent/equations/{eid}.md")
    if (P / "work/glyphs/unmapped.json").exists():
        ug = json.loads((P / "work/glyphs/unmapped.json").read_text()).get("glyphs", [])
        unlabelled = [g for g in ug if not g.get("label")]
        if unlabelled and not (A / "glyphs.json").exists():
            missing.append("agent/glyphs.json")
    return missing


# The TeX route's wall-clock budget under `--route auto`. When it runs out, the route's process group is stopped and
# the PDF route makes the bundle, all inside the extract tool's limit on the whole run (`timeout -k 30 600`,
# HARNESS_TIME_LIMIT in agent/lib/extract-core.ts). Production runs `--route pdf` today (extractCommand in
# extract-core.ts); the budget applies once route selection (TeX infra piece 6) passes auto. The budget is what that limit leaves after the slowest PDF route
# measured, the longest a stopped stage can take to go (run_until: SIGTERM, a grace period, SIGKILL, a grace period,
# then one more for its pipes) and a margin.
HARNESS_LIMIT_S = 600
# The slowest PDF route measured, of 26 papers (the six and the corpus, each alone in a 4-CPU container on Apple
# silicon, 2026-12-11), timed as the extraction jail runs it, extraction then validate: 101.7 s and 8.6 s, both
# 2611.34798 (117 s as one run). Each bound is about twice that, for the sandbox's slower vCPUs; their sum is the whole
# PDF route, as auto runs it.
PDF_EXTRACT_WORST_S = 220
PDF_VALIDATE_WORST_S = 20
PDF_ROUTE_WORST_S = PDF_EXTRACT_WORST_S + PDF_VALIDATE_WORST_S
STOP_S = 3 * safe_exec.GRACE_S
MARGIN_S = 60
TEX_BUDGET_S = float(HARNESS_LIMIT_S - PDF_ROUTE_WORST_S - STOP_S - MARGIN_S)
# With --stop-before-validate, validate runs after the run, in its own jail, inside the same limit: the TeX route's
# stages stop this much sooner, so the TeX attempt as a whole (its stages, then validate) ends when it would under
# auto. The slowest validate of a TeX bundle measured: 17.6 s (2611.33896, this repo's six, unjailed, 2026-12-11);
# 40 leaves twice that, as PDF_ROUTE_WORST_S does.
TEX_VALIDATE_WORST_S = 40
# With --stop-before-validate, each stage starts in a jail, and the longest path holds four starts: this extraction,
# validate of its bundle, the caller's PDF rerun and validate of that. One start measured 0.1-0.2 s (paper-jail, 4
# vCPUs, 2026-12-11); 0.5 leaves more than twice that. The stages stop four starts sooner, so the margin holds none.
JAIL_START_S = 0.5
JAIL_STARTS = 4
# --route tex (the route the caller kept) has no PDF route after it: its stages run until the limit leaves the margin
# and what follows them. That is either the stop of a stage still running at the deadline, after which the run ends
# without validate, or, with --stop-before-validate, the validate jail's start and validate itself; never both. The
# run's own jail start comes before `started` and is counted too: 600 - 60 - max(15, 2 * 0.5 + 40) = 499 s, or
# 600 - 60 - 15 = 525 s with validate inside the run.
KEPT_TEX_JAIL_STARTS = 2


def _tex_deadline(started, t0, budget, validate_apart=False):
    """When the TeX route must stop (a time.monotonic() value): `budget` seconds after it starts at t0, and no later
    than the run's own limit leaves for the PDF route after it (and, validate_apart, for a validate of the TeX bundle
    run after this run). That limit counts from `started`, when the run began, so fetch and everything else before
    the route use it up too. budget None (--route tex): only the run's limit, less what follows a kept TeX route."""
    if budget is None:
        after = max(STOP_S, KEPT_TEX_JAIL_STARTS * JAIL_START_S + TEX_VALIDATE_WORST_S) if validate_apart else STOP_S
        return started + HARNESS_LIMIT_S - MARGIN_S - after
    reserve = TEX_VALIDATE_WORST_S + JAIL_STARTS * JAIL_START_S if validate_apart else 0
    return min(t0 + budget, started + HARNESS_LIMIT_S - PDF_ROUTE_WORST_S - STOP_S - MARGIN_S - reserve)
# What a run writes into the paper folder (fetch writes raw/; agent/ and anything else there is left alone). Every
# run starts with them empty, so no file from an earlier run, on either route, ends up in this run's bundle. The run
# writes only inside them, never the folders themselves: in the extraction jail only their contents are writable.
OUTPUTS = ("out", "work", "build")
# Where a TeX attempt's OUTPUTS go when the PDF route makes the bundle instead: inside work/, which is never part of
# the bundle
TEX_ATTEMPT = "work/tex_attempt"
# where TEX_ATTEMPT was before; an older run's copy is removed with the rest
OLD_TEX_ATTEMPT = "tex_attempt"
# route_reason values when the TeX route ran and the PDF route made the bundle
FALLBACK_REASONS = ("tex_stage_failed", "tex_over_budget", "tex_verdict")
# The reasons a caller that validates on its own may give with --fallback-reason, when it reruns the PDF route over a
# TeX bundle that `run --stop-before-validate` left: the bundle did not pass validation
CALLER_FALLBACK_REASONS = ("tex_verdict",)
# The route_reason a run stopped before validate records (STOP_MARKER, work/route.json): "tex_built", the TeX
# route ran its extraction to the end (validation happens elsewhere), or why the PDF route made the bundle
STOPPED_REASONS = ("tex_built", "route_forced_tex", "no_tex_source", "route_forced_pdf") + FALLBACK_REASONS
# `paper-extract run`'s exit codes, all of them:
#   0  the bundle passed: validate exited 0 with verdict PASS
#   1  anything else that ends the run: the bundle did not pass, fetch or a stage failed, or the input or the paper
#      folder was refused (the message says which)
#   2  the command line was refused (argparse)
#   3  --stop-before-validate: every stage before validate passed and the run stopped there, as asked. STOP_MARKER,
#      written last, says which route made out/ and why. A caller takes the bundle to validation only with both: 3
#      without the marker, or the marker with any other code, is a failure.
# A run stopped by a signal ends with that signal; `timeout` itself then exits 124, or 137 after its SIGKILL.
EXIT_PASS, EXIT_FAIL, EXIT_USAGE, EXIT_STOPPED = 0, 1, 2, 3
STOP_MARKER = "work/stopped_before_validate.json"
# the verdicts validate.py writes and _parse_report gives; the record and the PDF route's report name no other word
VERDICTS = ("PASS", "FAIL", "MISSING")


def _run_stage(cmd, cwd, env, quiet=False, deadline=None):
    """Runs one stage; with a deadline (time.monotonic()), safe_exec.run_until stops it and everything it started, and
    TimeoutExpired is raised."""
    if deadline is None:
        cp = safe_exec.run(cmd, cwd=cwd, env=env, capture_output=quiet, text=True)
    else:
        cp = safe_exec.run_until(cmd, deadline, cwd=cwd, env=env, capture_output=quiet, text=True)
    if cp.returncode != 0:
        if quiet:
            if cp.stdout:
                sys.stderr.write(cp.stdout)
            if cp.stderr:
                sys.stderr.write(cp.stderr)
        return cp.returncode, (cp.stdout or "") + (cp.stderr or "")
    return 0, (cp.stdout or "")


def _stages(P, ocr):
    """(PDF-route stages, TeX-route stages): (label, argv) pairs, run in order."""
    ocr_cmd = [PY, str(HARNESS / "ocr_pdf.py"), str(P)] + (["--force"] if ocr == "force" else [])
    pdf_stages = ([] if ocr == "off" else [("1c OCR check", ocr_cmd)]) + [
        ("2 PDF route", [PY, str(HARNESS / "assemble_pdf.py"), str(P)]),
        ("4 chart points", [PY, str(HARNESS / "chart_points.py"), "--paper", str(P)]),
        ("4b raster charts", [PY, str(HARNESS / "raster_chart.py"), "--paper", str(P)]),
        ("4c chart readings", [PY, str(HARNESS / "crop_read.py"), "--paper", str(P)]),
        ("6 validate", [PY, str(HARNESS / "validate.py"), str(P)]),
    ]
    tex_stages = [
        ("1b build TeX", [PY, str(HARNESS / "build_tex.py"), str(P)]),
        ("2 prepare TeX", [PY, str(HARNESS / "prepare_tex.py"), str(P)]),
        ("3 tables", [PY, str(HARNESS / "latex_tables.py"), str(P)]),
        ("4 chart points", [PY, str(HARNESS / "chart_points.py"), "--paper", str(P)]),
        ("4b raster charts", [PY, str(HARNESS / "raster_chart.py"), "--paper", str(P)]),
        ("4c chart readings", [PY, str(HARNESS / "crop_read.py"), "--paper", str(P)]),
        ("5 assemble", [PY, str(HARNESS / "assemble.py"), str(P)]),
        ("6 validate", [PY, str(HARNESS / "validate.py"), str(P)]),
    ]
    return pdf_stages, tex_stages


def _remove(path):
    """Removes a file, a symlink (not what it points to) or a directory tree."""
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.is_dir():
        shutil.rmtree(path)


def _empty(path):
    """Removes what is in the folder at path and keeps the folder; anything else at path (a link, a file) is removed."""
    if path.is_dir() and not path.is_symlink():
        for entry in list(path.iterdir()):
            _remove(entry)
    else:
        _remove(path)


def _agent_present(P):
    """Anything at agent/ but an empty folder (the extraction jail stages an empty one): a link, a file, any entry."""
    A = P / "agent"
    if not os.path.lexists(A):
        return False
    return A.is_symlink() or not A.is_dir() or next(A.iterdir(), None) is not None


def _set_aside(P):
    """Moves the TeX attempt into TEX_ATTEMPT and leaves out/, work/ and build/ in place, empty: work/'s files and
    out/'s go to TEX_ATTEMPT/work and TEX_ATTEMPT/out; of build/, only the logs at its top (build_tex's and LaTeX's)
    go to TEX_ATTEMPT/build, and the rest (the TeX tree, the compiled PDF) is removed. In the extraction jail the three
    folders are separate mounts, so a move out of out/ or build/ is a copy."""
    T = P / TEX_ATTEMPT
    T.mkdir(parents=True)
    for name in OUTPUTS:
        src = P / name
        if not src.is_dir() or src.is_symlink():
            continue
        (T / name).mkdir()
        for entry in list(src.iterdir()):
            if entry == T:
                continue
            if name == "build" and not (entry.suffix == ".log" and entry.is_file() and not entry.is_symlink()):
                _remove(entry)
            else:
                shutil.move(str(entry), str(T / name / entry.name))


def _run_pdf(stages, env, quiet, fallback):
    """Runs the PDF route; returns validate's exit code. Any other stage that fails stops the run."""
    val_rc = None
    for label, cmd in stages:
        if not quiet:
            print(f"== {label}")
        rc, _ = _run_stage(cmd, HARNESS, env, quiet=quiet)
        if label == "6 validate":
            val_rc = rc
        elif rc != 0:
            raise SystemExit(f"{'fallback stage' if fallback else 'stage'} {label!r} failed (exit {rc})")
    return val_rc


def _run_tex(P, stages, env, quiet, budget, started, validate=True):
    """Runs the TeX route. Returns (route_reason, tex_attempt record, validate's exit code or None).

    budget None (--route tex, the route the caller kept): never a fallback. A failing stage or the run's own deadline
    (_tex_deadline) stops the run, and the bundle is kept whatever its verdict.
    Otherwise the route has `budget` seconds of wall clock, or less when the run's own limit leaves less (_tex_deadline;
    the record's deadline_s), and its result names why the PDF route takes over, if it does: a stage that failed, the
    time run out, or a verdict other than PASS from a validate that exited 0. validate False (--stop-before-validate):
    `stages` has no validate, and a route that gets through them all is "tex_built" (or "route_forced_tex")."""
    t0 = time.monotonic()
    deadline = _tex_deadline(started, t0, budget, validate_apart=not validate)
    attempt = {"stage": None, "exit_code": None, "verdict": None, "failures": [], "seconds": None, "budget_s": budget,
               "deadline_s": round(max(0.0, deadline - t0), 1), "log": None}
    reason = val_rc = None
    for label, cmd in stages:
        if not quiet:
            print(f"== {label}")
        try:
            rc, out = _run_stage(cmd, HARNESS, env, quiet=quiet, deadline=deadline)
        except safe_exec.TimeoutExpired:
            if budget is None:
                raise SystemExit(f"the TeX route ran past its {attempt['deadline_s']:g} s deadline during stage {label!r}")
            attempt["stage"], reason = label, "tex_over_budget"
            break
        if label == "6 validate":
            val_rc = rc
        elif rc != 0:
            if budget is None:
                raise SystemExit(f"stage {label!r} failed (exit {rc})")
            attempt.update(stage=label, exit_code=rc)
            reason = "tex_stage_failed"
            if label == "1b build TeX" and (P / "build/l1.log").exists():
                attempt["log"] = f"{TEX_ATTEMPT}/build/l1.log"
            elif out:
                (P / "work").mkdir(parents=True, exist_ok=True)
                (P / "work/failed_stage.log").write_text(out)
                attempt["log"] = f"{TEX_ATTEMPT}/work/failed_stage.log"
            break
    attempt["seconds"] = round(time.monotonic() - t0, 1)
    if reason is None and not validate:
        reason = "route_forced_tex" if budget is None else "tex_built"
    elif reason is None:
        rep = _parse_report(P)
        attempt.update(exit_code=val_rc, verdict=rep["verdict"] if rep["verdict"] in VERDICTS else "UNKNOWN",
                       failures=rep["failures"])
        if budget is None:
            reason = "route_forced_tex"
        elif rep["verdict"] == "PASS" and val_rc == 0:
            reason = "tex_passed"
        else:
            attempt["stage"], reason = "6 validate", "tex_verdict"
            if (P / "out/validation_report.md").exists():
                attempt["log"] = f"{TEX_ATTEMPT}/out/validation_report.md"
    return reason, attempt, val_rc


def _fallback_why(reason, a):
    """One line for the record and the PDF route's report, from a fixed stage name, numbers and a verdict word only."""
    if reason == "tex_stage_failed":
        return f"TeX stage {a['stage']!r} failed (exit {a['exit_code']})"
    if reason == "tex_over_budget":
        return f"the TeX route ran past its {a['deadline_s']:g} s budget during stage {a['stage']!r}"
    if a["verdict"] is None:  # validated on its own (--fallback-reason): the caller holds the verdict
        return "the TeX route's bundle did not pass validation"
    return f"the TeX route's verdict was {a['verdict']}" + (f" and validate exited {a['exit_code']}" if a["exit_code"] else "")


def _stopped_tex_attempt(P):
    """The TeX attempt record of a `run --stop-before-validate` that left a TeX bundle in P (its marker says route tex,
    tex_built); SystemExit for anything else, so --fallback-reason sets aside only such a bundle."""
    try:
        marker = json.loads((P / STOP_MARKER).read_text())
        record = json.loads((P / "work/route.json").read_text())
    except (OSError, ValueError) as ex:
        raise SystemExit(f"--fallback-reason: no TeX bundle stopped before validate in {P} ({type(ex).__name__})")
    if not (isinstance(marker, dict) and isinstance(record, dict) and marker.get("route") == "tex"
            and marker.get("route_reason") == "tex_built" and record.get("route_reason") == "tex_built"
            and isinstance(record.get("tex_attempt"), dict)):
        raise SystemExit(f"--fallback-reason: the bundle in {P} is not a TeX bundle stopped before validate")
    return record["tex_attempt"]


def _write_marker(P, record, started):
    """STOP_MARKER, whole or not at all (a temporary file in work/, then renamed over it within work/)."""
    marker = {"route": record["route"], "route_reason": record["route_reason"],
              "fallback_from_tex": record["fallback_from_tex"],
              "seconds_left": round(started + HARNESS_LIMIT_S - time.monotonic(), 1)}
    tmp = P / (STOP_MARKER + ".tmp")
    tmp.write_text(json.dumps(marker, indent=1) + "\n")
    os.replace(tmp, P / STOP_MARKER)


def run_pipeline(spec, out_root=None, paper_dir=None, route=None, ocr="auto", quiet=False, tex_budget=TEX_BUDGET_S,
                 started=None, stop_before_validate=False, fallback_reason=None):
    """Run all deterministic stages for <spec> (arXiv ID, URL, local PDF, or existing paper dir).

    route "auto" runs the TeX route when raw/src exists and keeps its bundle only when it passes within tex_budget
    seconds; otherwise the PDF route makes the bundle. auto is refused when agent/ holds anything: it decides the route
    on a paper's first extraction, and every later run is given the route kept from it. "pdf" and "tex" run only that
    route, with no fallback ("tex" refused without TeX source, and stopped at the run's own deadline, never a budget).
    None takes PAPER_ROUTE (pdf or tex) from the environment, else auto; a route given here always wins, and
    under auto the stages do not see PAPER_ROUTE. The summary says which route made the bundle and why (route,
    route_reason, tex_attempt); so does work/route.json. `started` is when the run began (time.monotonic(); main()
    records it first), from which the run's limit counts; None means now.

    stop_before_validate: every stage but validate runs, on whichever route makes the bundle; a TeX route that gets
    through them all is "tex_built", and STOP_MARKER is written last. fallback_reason (one of
    CALLER_FALLBACK_REASONS, with route "pdf" and stop_before_validate): the folder holds such a TeX bundle, which a
    caller validated on its own and which did not pass; it is set aside as auto sets one aside, and the PDF route makes
    the bundle, with that reason in the record."""
    if fallback_reason is not None and (fallback_reason not in CALLER_FALLBACK_REASONS or route != "pdf"
                                        or not stop_before_validate):
        raise SystemExit(f"--fallback-reason {fallback_reason!r} needs --route pdf and --stop-before-validate, and one "
                         f"of {', '.join(CALLER_FALLBACK_REASONS)}")
    started = time.monotonic() if started is None else started
    spec_path = pathlib.Path(spec).expanduser()
    if paper_dir:
        P = pathlib.Path(paper_dir).expanduser().resolve()
    elif spec_path.is_dir() and (spec_path / "raw/paper.pdf").exists():
        P = spec_path.resolve()
    else:
        info = fetch_mod.resolve_input(spec)
        root = pathlib.Path(out_root).expanduser().resolve() if out_root else DEFAULT_PAPERS
        root.mkdir(parents=True, exist_ok=True)
        P = root / info["slug"]

    env = dict(os.environ)
    mode = route or (env.get("PAPER_ROUTE") if env.get("PAPER_ROUTE") in ("pdf", "tex") else "auto")
    if mode == "auto":
        env.pop("PAPER_ROUTE", None)
    else:
        env["PAPER_ROUTE"] = mode
    # auto decides the route once, on the paper's first extraction, before any agent file exists; whoever calls this
    # keeps that route and passes it as --route tex|pdf from then on. Nothing in the folder can choose the route.
    if mode == "auto" and _agent_present(P):
        raise SystemExit("auto chooses the route without agent files; pass --route tex|pdf")

    # Stage 1: fetch (skip if caller passed an already-populated paper_dir)
    if not (spec_path.is_dir() and (spec_path / "raw/paper.pdf").exists()):
        src_arg = str(spec_path.resolve()) if spec_path.is_file() else str(spec)
        if not quiet:
            print("== 1 fetch")
        rc, out = _run_stage([PY, str(HARNESS / "fetch.py"), src_arg, str(P)], HARNESS, env, quiet=quiet)
        if rc != 0:
            raise SystemExit(f"fetch failed (exit {rc})")
    has_tex = (P / "raw/src").is_dir() and not (P / "raw/no_tex_source").exists()
    # a kept TeX route never becomes the PDF route, not even for want of source
    if mode == "tex" and not has_tex:
        raise SystemExit("--route tex needs the paper's TeX source in raw/src, and this paper has none")

    if fallback_reason is not None:
        prior = _stopped_tex_attempt(P)  # before anything in the folder changes
    else:
        for name in OUTPUTS:
            _empty(P / name)
        _remove(P / OLD_TEX_ATTEMPT)
    # the stages read agent/ files as they are; a link or a special file there stops the run before any stage starts
    agent_files.check_tree(P / "agent")
    pdf_stages, tex_stages = _stages(P, ocr)
    if stop_before_validate:
        pdf_stages, tex_stages = ([s for s in stages if s[0] != "6 validate"] for stages in (pdf_stages, tex_stages))
    tex_attempt = None
    if fallback_reason is not None:
        reason, tex_attempt = fallback_reason, {**prior, "stage": "6 validate"}
        why = _fallback_why(reason, tex_attempt)
        _set_aside(P)
        (P / "work/tex_fallback.json").write_text(json.dumps(
            {"stage": "6 validate", "exit_code": None, "log": "the TeX bundle's validation report", "reason": reason,
             "why": why}, indent=1))
        if not quiet:
            print(f"WARNING: {why}; falling back to the PDF route")
        route_used = "pdf"
        val_rc = _run_pdf(pdf_stages, env, quiet, fallback=True)
    elif mode == "pdf" or not has_tex:
        route_used, reason = "pdf", ("route_forced_pdf" if mode == "pdf" else "no_tex_source")
        val_rc = _run_pdf(pdf_stages, env, quiet, fallback=False)
    else:
        reason, tex_attempt, val_rc = _run_tex(P, tex_stages, env, quiet, None if mode == "tex" else tex_budget, started,
                                               validate=not stop_before_validate)
        route_used = "tex"
        if reason in FALLBACK_REASONS:
            why = _fallback_why(reason, tex_attempt)
            _set_aside(P)
            # validate.py writes the PDF route's reason into the report from this file
            (P / "work/tex_fallback.json").write_text(json.dumps(
                {"stage": tex_attempt["stage"], "exit_code": tex_attempt["exit_code"],
                 "log": tex_attempt["log"] or "the run's output", "reason": reason, "why": why}, indent=1))
            if not quiet:
                print(f"WARNING: {why}; falling back automatically to the PDF route")
            route_used = "pdf"
            val_rc = _run_pdf(pdf_stages, env, quiet, fallback=True)

    record = {"route": route_used, "route_reason": reason, "fallback_from_tex": reason in FALLBACK_REASONS,
              "tex_attempt": tex_attempt}
    (P / "work").mkdir(exist_ok=True)
    (P / "work/route.json").write_text(json.dumps(record, indent=1) + "\n")
    if stop_before_validate:
        _write_marker(P, record, started)  # the last thing the run writes

    rep = _parse_report(P)
    idx_path = P / "out/index.json"
    tokens = {}
    if idx_path.exists():
        idx = json.loads(idx_path.read_text())
        tokens = {k: v.get("tokens") for k, v in idx.get("files", {}).items()}
    summary = {
        "paper_dir": str(P),
        **record,
        "exit_code": val_rc,
        "stopped_before_validate": stop_before_validate,
        **rep,
        "tokens": tokens,
        "bundle": {
            "paper_slim": str(P / "out/paper.slim.md"),
            "paper_full": str(P / "out/paper.md"),
            "index": str(P / "out/index.json"),
            "validation_report": str(P / "out/validation_report.md"),
        },
    }
    return summary


# what every agent file is held to, whichever item it answers (validate.py section 6)
AGENT_TEXT_RULES = [
    "HTML: only these tags may stand, bare: " + ", ".join(f"<{t}>" for t in prose_rules.BARE_TAGS) + ". No comments, "
    "processing instructions, declarations or CDATA, and no Markdown line may begin with HTML, since a viewer hides "
    "what those hold or shows them as nothing. A < right before a letter starts a tag: write a literal token such as "
    "<EOS> as \\<EOS> (with white space before it when it follows a URL, which may hold the backslash), and a "
    "comparison with a space after the < (a < b).",
]


def build_worklist(P):
    """Build a structured worklist describing every missing agent/ file and validation issue."""
    P = pathlib.Path(P).resolve()
    rep = _parse_report(P)
    man = json.loads((P / "work/manifest.json").read_text()) if (P / "work/manifest.json").exists() else {}
    A = P / "agent"
    items = []

    if not (A / "header.md").exists():
        ev_h = [str(p) for p in (P / "raw/metadata.json", P / "out/paper.md") if p.exists()]
        items.append({
            "target": "agent/header.md",
            "kind": "header",
            "evidence": ev_h,
            "instructions": (
                "Write the canonical title-block header (title, authors, affiliations, contact emails as printed, "
                "arXiv/venue metadata, code URL, and license) matching the title page."
            ),
        })

    if not (A / "overview.md").exists():
        items.append({
            "target": "agent/overview.md",
            "kind": "overview",
            "evidence": [str(P / "out/paper.md"), str(P / "out/index.json")],
            "instructions": (
                "Write a concise reading guide: paper map, 1-paragraph summary, key numbers table with exact "
                "locations, notation/abbreviations, and any internal inconsistencies."
            ),
        })

    for f in man.get("figures", []):
        fid = f.get("id") or f"fig{f.get('number')}"
        target = f"agent/figures/{fid}.md"
        if (A / "figures" / f"{fid}.md").exists():
            continue
        ev = []
        for s in (f.get("sources") or [f.get("source_file")]):
            if s:
                cj = P / "work/charts" / f"{pathlib.Path(s).stem}.json"
                if cj.exists():
                    ev.append(str(cj))
        for cand in [
            P / f"work/charts/{fid}.json",
            P / f"work/charts/{fid}_raster.json",
            P / f"work/charts/{fid}_reading.json",
            P / f"work/figures_hires/{fid}.png",
            P / f"out/figures/{fid}.png",
        ]:
            if cand.exists() and str(cand) not in ev:
                ev.append(str(cand))
        items.append({
            "target": target,
            "kind": "figure",
            "figure_id": fid,
            "number": f.get("number"),
            "caption": (f.get("caption") or "")[:300],
            "evidence": ev,
            "instructions": (
                "Transcribe every printed label verbatim, describe axes/panels/series, and report calibrated values "
                "from work/charts/*.json (never eyeball when calibrated vector or reading JSON exists). For raster "
                "or outlined-text figures with no text layer, explicitly note that labels were 'read off the image'."
            ),
        })

    is_pdf = man.get("route") == "pdf" or (P / "raw/no_tex_source").exists()
    for e in man.get("equations", []):
        eid = e["id"]
        target = f"agent/equations/{eid}.md"
        if (A / "equations" / f"{eid}.md").exists():
            continue
        st = (e.get("proposal_check") or {}).get("status")
        if is_pdf and st not in ("mismatch", "unverifiable", None):
            continue
        ev = [str(P / "out/equations.json")]
        crop = P / f"out/equations/{eid}.png"
        if crop.exists():
            ev.append(str(crop))
        items.append({
            "target": target,
            "kind": "equation",
            "equation_id": eid,
            "number": e.get("number"),
            "status": st,
            "evidence": ev,
            "instructions": (
                "Write the display equation in clear Unicode inside a fenced code block plus a brief "
                "'Explanation added during extraction (not paper text)' defining each symbol."
            ),
        })

    if (P / "work/glyphs/unmapped.json").exists():
        ug = json.loads((P / "work/glyphs/unmapped.json").read_text()).get("glyphs", [])
        unlabelled = [g for g in ug if not g.get("label")]
        if unlabelled and not (A / "glyphs.json").exists():
            ev = [str(P / "work/glyphs/unmapped.json")]
            for sh in sorted((P / "work/glyphs").glob("*.png")):
                ev.append(str(sh))
            items.append({
                "target": "agent/glyphs.json",
                "kind": "glyphs",
                "count": len(unlabelled),
                "evidence": ev,
                "instructions": "Label each unmapped glyph ID from the contact sheet PNGs.",
            })

    omitted_figs = _omitted_plot_figures(P, man, rep["warnings"])
    return {
        "paper_dir": str(P),
        "verdict": rep["verdict"],
        "accounted": rep["accounted"],
        "failures": rep["failures"],
        "warnings": rep["warnings"],
        "rules": AGENT_TEXT_RULES,
        "missing_count": len(items),
        "items": items,
        "omitted_plot_figures": omitted_figs,
    }


def _omitted_plot_figures(P, man, warnings):
    """Return figures flagged by omitted-plot warnings along with any generated crop_read evidence."""
    figs = man.get("figures") or []
    by_num = {str(f.get("number")): f for f in figs if f.get("number") is not None}
    by_id = {(f.get("id") or f"fig{f.get('number')}"): f for f in figs}
    out, seen = [], set()
    for w in warnings or []:
        m = re.match(r"^Figure\s+([^:]+):\s+transcription states plotted values were omitted", w)
        if not m:
            continue
        key = m.group(1).strip()
        f = by_num.get(key) or by_id.get(key) or by_id.get(f"fig{key}")
        fid = (f.get("id") or f"fig{f.get('number')}") if f else (key if key.startswith("fig") else f"fig{key}")
        if fid in seen:
            continue
        seen.add(fid)
        ev = []
        for cand in (
            P / f"work/charts/{fid}_reading.json",
            P / f"work/reading/{fid}",
            P / f"work/figures_hires/{fid}.png",
            P / f"out/figures/{fid}.png",
        ):
            if cand.exists():
                ev.append(str(cand))
        out.append({
            "figure_id": fid,
            "number": f.get("number") if f else key,
            "target": f"agent/figures/{fid}.md",
            "evidence": ev,
        })
    return out


def cmd_run(args):
    res = run_pipeline(args.input, out_root=args.out, paper_dir=args.dir, route=args.route, ocr=getattr(args, "ocr", "auto"),
                       quiet=args.json, tex_budget=args.tex_budget, started=args.started,
                       stop_before_validate=args.stop_before_validate, fallback_reason=args.fallback_reason)
    if args.json:
        print(json.dumps(res, indent=2, ensure_ascii=False))
    elif res["stopped_before_validate"]:
        print(f"\nSummary: stopped before validate | route={res['route']} ({res['route_reason']}) | "
              f"bundle={res['bundle']['paper_slim']}")
    else:
        print(
            f"\nSummary: {res['verdict']} | accounted={res['accounted']}% exact={res['exact']}% | "
            f"route={res['route']} ({res['route_reason']}) | missing_agent_files={len(res['missing_agent_files'])} | "
            f"bundle={res['bundle']['paper_slim']}"
        )
    if res["stopped_before_validate"]:
        return EXIT_STOPPED
    return EXIT_PASS if res["verdict"] == "PASS" and res["exit_code"] == 0 else EXIT_FAIL


def cmd_worklist(args):
    wl = build_worklist(args.paper_dir)
    if args.json:
        print(json.dumps(wl, indent=2, ensure_ascii=False))
    else:
        print(f"Paper: {wl['paper_dir']}")
        print(f"Verdict: {wl['verdict']} (accounted={wl['accounted']}%)")
        print(f"Failures ({len(wl['failures'])}): {wl['failures']}")
        print(f"Warnings ({len(wl['warnings'])}):")
        for w in wl["warnings"][:15]:
            print(f"  - {w}")
        print("Rules for every agent file:")
        for r in wl["rules"]:
            print(f"  - {r}")
        print(f"Missing agent files ({wl['missing_count']}):")
        for it in wl["items"]:
            print(f"  - {it['target']} ({it['kind']}) -> evidence: {', '.join(it['evidence'][:4])}")
    return 0


def cmd_read(args):
    P = pathlib.Path(args.paper_dir).resolve()
    O = P / "out"
    if not (O / "index.json").exists():
        raise SystemExit(f"read: {P} has no out/index.json (run `paper-extract run` first)")
    idx = json.loads((O / "index.json").read_text())
    rep = _parse_report(P)

    if args.status:
        payload = {
            "paper": idx.get("paper"),
            "id": idx.get("arxiv_id"),
            "verdict": rep["verdict"],
            "accounted": rep["accounted"],
            "exact": rep["exact"],
            "pdf_words": rep["pdf_words"],
            "missing_agent_files": rep["missing_agent_files"],
            "files": idx.get("files"),
            "counts": {
                "sections": len(idx.get("sections", [])),
                "figures": sum(1 for o in idx.get("objects", []) if o["kind"] == "figure"),
                "tables": sum(1 for o in idx.get("objects", []) if o["kind"] == "table"),
                "equations": sum(1 for o in idx.get("objects", []) if o["kind"] == "equation"),
                "parts": len(idx.get("parts", {})),
            },
        }
        if args.json:
            print(json.dumps(payload, indent=2, ensure_ascii=False))
        else:
            print(f"{payload['paper']} ({payload['id']})")
            print(f"Verdict: {payload['verdict']} | accounted={payload['accounted']}% | exact={payload['exact']}% | words={payload['pdf_words']}")
            finfo = payload["files"] or {}
            print(
                f"Tokens: full={finfo.get('paper.md', {}).get('tokens')} | "
                f"slim={finfo.get('paper.slim.md', {}).get('tokens')} | "
                f"counts={payload['counts']}"
            )
            if payload["missing_agent_files"]:
                print(f"Missing agent files ({len(payload['missing_agent_files'])}): {payload['missing_agent_files'][:8]}")
        return 0

    if args.slim:
        print((O / "paper.slim.md").read_text())
        return 0

    def _confined(base, name):
        if "/" in name or "\\" in name or ".." in name:
            raise SystemExit(f"read: invalid identifier {name!r}")
        p = (base / name).resolve()
        if not p.is_relative_to(base.resolve()):
            raise SystemExit(f"read: identifier escapes {base}: {name!r}")
        return p

    if args.part:
        key = args.part.removesuffix(".md")
        pf = _confined(O / "parts", f"{key}.md")
        if not pf.exists():
            avail = sorted(p.stem for p in (O / "parts").glob("*.md"))
            raise SystemExit(f"part {args.part!r} not found. Available: {avail}")
        print(pf.read_text())
        return 0

    if args.figure:
        key = args.figure if args.figure.startswith("fig") else f"fig{args.figure}"
        pf = _confined(O / "parts", f"{key}.md")
        if pf.exists():
            print(pf.read_text())
        jf = _confined(O / "figures", f"{key}.json")
        if jf.exists():
            print(f"\n--- sidecar: {jf} ---\n" + jf.read_text())
        if not pf.exists() and not jf.exists():
            raise SystemExit(f"figure {args.figure!r} not found in {O}")
        return 0

    if args.table:
        raw_t = args.table
        if "/" in raw_t or "\\" in raw_t or ".." in raw_t:
            raise SystemExit(f"read: invalid table identifier {raw_t!r}")
        cands = [raw_t]
        if raw_t.isdigit():
            cands.append(f"table{int(raw_t):02d}")
        elif not raw_t.startswith("table"):
            cands += [f"table{raw_t}", f"table_{raw_t}"]
        hit = next((p for c in cands if (p := _confined(O / "parts", f"{c}.md")).exists()), None)
        csv_hit = next((p for c in cands if (p := _confined(O / "tables", f"{c}.csv")).exists()), None)
        if hit:
            print(hit.read_text())
        if csv_hit:
            print(f"\n--- sidecar CSV: {csv_hit} ---\n" + csv_hit.read_text())
        if not hit and not csv_hit:
            raise SystemExit(f"table {args.table!r} not found in {O}")
        return 0

    if args.equation:
        eqs = json.loads((O / "equations.json").read_text()) if (O / "equations.json").exists() else []
        q = args.equation.strip()
        hit = next((e for e in eqs if e.get("id") == q or str(e.get("number")) == q), None)
        if not hit:
            raise SystemExit(f"equation {q!r} not found (ids: {[e.get('id') for e in eqs[:15]]})")
        print(json.dumps(hit, indent=2, ensure_ascii=False))
        return 0

    if args.section:
        q = args.section.lower()
        secs = [s for s in idx.get("sections", []) if q in s["title"].lower()]
        if not secs:
            raise SystemExit(f"no section matching {args.section!r}")
        s = secs[0]
        lines = (O / "paper.md").read_text().splitlines()
        print("\n".join(lines[s["line_start"] - 1 : s["line_end"]]))
        return 0

    if args.search:
        try:
            rx = re.compile(args.search, re.I)
        except re.error as ex:
            raise SystemExit(f"read: invalid --search regex {args.search!r}: {ex}")
        lines = (O / "paper.md").read_text().splitlines()
        secs = idx.get("sections", [])
        hits = []
        for i, line in enumerate(lines, 1):
            if rx.search(line):
                sec = next((s["title"] for s in reversed(secs) if s["line_start"] <= i <= s["line_end"]), None)
                hits.append({"line": i, "section": sec, "text": line})
        if args.json:
            print(json.dumps(hits[:50], indent=2, ensure_ascii=False))
        else:
            for h in hits[:40]:
                print(f"L{h['line']} [{h['section'] or '-'}]: {h['text']}")
            if len(hits) > 40:
                print(f"... ({len(hits) - 40} more matches)")
        return 0

    # Default / --index: compact map of sections & objects
    if args.json:
        print(json.dumps(idx, indent=2, ensure_ascii=False))
    else:
        print(f"# {idx.get('paper')} ({idx.get('arxiv_id')}) | Verdict: {rep['verdict']} ({rep['accounted']}%)")
        print("## Sections")
        for s in idx.get("sections", []):
            indent = "  " * max(0, s["level"] - 1)
            print(f"{indent}- {s['title']} (L{s['line_start']}-L{s['line_end']}, {s['tokens']} tok)")
        print("\n## Objects")
        for o in idx.get("objects", []):
            part = f" -> {o['part']}" if o.get("part") else ""
            side = f" sidecars={o['sidecars']}" if o.get("sidecars") else ""
            print(f"- {o['kind']} {o.get('number') or o.get('id')} (L{o['line_start']}-L{o['line_end']}, {o['tokens']} tok){part}{side}")
    return 0


def _seconds(text):
    v = float(text)
    if not v > 0 or v == float("inf"):
        raise argparse.ArgumentTypeError(f"not a positive number of seconds: {text!r}")
    return v


def main(argv=None):
    started = time.monotonic()   # the run's limit counts from here, fetch included (_tex_deadline)
    # run.log is a file: without line buffering, the lines printed before `timeout` stops this process are lost
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(line_buffering=True)
    ap = argparse.ArgumentParser(prog="paper-extract", description="Verified research paper extraction CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run", help="Run deterministic extraction + validation on any paper")
    p_run.add_argument("input", help="arXiv ID, arXiv URL, direct PDF URL, local PDF path, or paper dir")
    p_run.add_argument("--out", help="Papers root directory (default: ./papers)")
    p_run.add_argument("--dir", help="Explicit output paper directory")
    p_run.add_argument("--route", choices=("auto", "pdf", "tex"),
                       help="auto: the TeX route when the paper has TeX source, kept only if it passes within "
                            "--tex-budget, else the PDF route; refused when agent/ holds anything. pdf, tex: only "
                            "that route, the one kept from a first extraction (no fallback; tex needs TeX source and "
                            "stops at the run's own deadline). Default: "
                            "PAPER_ROUTE from the environment if it is pdf or tex, else auto")
    p_run.add_argument("--tex-budget", type=_seconds, default=TEX_BUDGET_S, metavar="SECONDS",
                       help=f"wall-clock seconds the TeX route may take under --route auto (default {TEX_BUDGET_S:g})")
    p_run.add_argument("--ocr", choices=("auto", "force", "off"), default="auto",
                       help="OCR pre-pass mode (auto: image-only scans; force: re-OCR scan images; off: skip)")
    p_run.add_argument("--stop-before-validate", action="store_true",
                       help="run every stage but validate, then exit 3 with work/stopped_before_validate.json; "
                            "validation runs on its own")
    p_run.add_argument("--fallback-reason", choices=CALLER_FALLBACK_REASONS,
                       help="with --route pdf --stop-before-validate: the TeX bundle a --stop-before-validate run left "
                            "here did not pass validation; set it aside and let the PDF route make the bundle")
    p_run.add_argument("--json", action="store_true", help="Print machine-readable JSON summary")
    p_run.set_defaults(func=cmd_run)

    p_wl = sub.add_parser("worklist", help="List remaining agent/ files and validation issues for a paper")
    p_wl.add_argument("paper_dir", help="Path to paper directory")
    p_wl.add_argument("--json", action="store_true")
    p_wl.set_defaults(func=cmd_worklist)

    p_rd = sub.add_parser("read", help="Agent-friendly reader for verified paper bundles")
    p_rd.add_argument("paper_dir", help="Path to extracted paper directory")
    p_rd.add_argument("--status", action="store_true", help="Show verdict, accounting %%, token counts")
    p_rd.add_argument("--index", action="store_true", help="Show section and object index (default)")
    p_rd.add_argument("--slim", action="store_true", help="Print paper.slim.md")
    p_rd.add_argument("--part", help="Print parts/<id>.md")
    p_rd.add_argument("--figure", help="Print figure transcription and JSON sidecar")
    p_rd.add_argument("--table", help="Print table Markdown and CSV sidecar")
    p_rd.add_argument("--equation", help="Print equation JSON entry by id or number")
    p_rd.add_argument("--section", help="Print first section whose heading matches query")
    p_rd.add_argument("--search", help="Regex search across paper.md with section labels")
    p_rd.add_argument("--json", action="store_true")
    p_rd.set_defaults(func=cmd_read)

    args = ap.parse_args(argv)
    args.started = started
    raise SystemExit(args.func(args))


if __name__ == "__main__":
    main()

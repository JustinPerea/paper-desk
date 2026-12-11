#!/usr/bin/env python3
"""Turnkey CLI for paper-extract: ingest, validate, inspect worklists, and read verified bundles.

Subcommands:
  paper-extract run <arxiv_id | url | local.pdf> [--out DIR] [--dir DIR] [--route pdf|tex] [--route-reason R]
                    [--stop-before-validate] [--json]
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
import stat
import sys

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
import route_reasons  # noqa: E402
import safe_exec  # noqa: E402


ROUTE_LINES = {route_reasons.TEX_ROUTE_LINE} | {route_reasons.route_line("pdf", r) for r in route_reasons.SENTENCES}
_SHARE = r"([0-9]{1,3}\.[0-9]{2})%"


def parse_report_head(txt):
    """The verdict and shares from the first eight lines of validation_report.md, read by position and whole line, or None.

    Line 1 is "# Validation report", line 2 is empty, lines 3 to 7 are the bold verdict, the route's fixed line, the
    exact 8-gram share, the accounted-for share and the PDF word count, in that order, and line 8 is empty on a PASS and
    starts "Failures: " on a FAIL (its names are not read here). validate.py writes them from
    numbers and fixed words only. Nothing else in the report is searched, so a line elsewhere that looks like one of
    these (the report carries text from the paper in its warnings, bullets and quoted contexts) changes nothing; a
    head that is missing, out of order, duplicated or malformed gives None, and every caller treats None as not PASS."""
    lines = txt.split("\n")
    if len(lines) < 8 or lines[0] != "# Validation report" or lines[1] != "":
        return None
    m_v = re.fullmatch(r"\*\*Verdict: (PASS|FAIL)\*\*", lines[2])
    m_ex = re.fullmatch(r"Exact 8-gram coverage: " + _SHARE, lines[4])
    m_acc = re.fullmatch(r"Accounted for: " + _SHARE, lines[5])
    m_w = re.fullmatch(r"PDF words: (0|[1-9][0-9]*)", lines[6])
    if not (m_v and lines[3] in ROUTE_LINES and m_ex and m_acc and m_w):
        return None
    if (lines[7] != "") if m_v.group(1) == "PASS" else not lines[7].startswith("Failures: "):
        return None
    exact, accounted = float(m_ex.group(1)), float(m_acc.group(1))
    if exact > 100 or accounted > 100:
        return None
    return {"verdict": m_v.group(1), "exact": exact, "accounted": accounted, "pdf_words": int(m_w.group(1))}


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
    # bytes, decoded with no newline translation: read_text() would turn a \r before a newline into the newline itself,
    # and the head must be the same lines extract-core.ts's parseReport sees
    txt = rep_path.read_bytes().decode("utf-8", errors="replace")
    head = parse_report_head(txt)
    # a report whose head is not the fixed block is read as not PASS; the failure names sit on line 8, only to be printed
    lines = txt.split("\n")
    names = lambda line: [f.strip() for f in line[len("Failures: "):].split(",") if f.strip()]
    failures = []
    if head is None:
        # validate's short report for a route it was not given (no shares computed) names its failure on line 4; the
        # verdict stays UNKNOWN either way
        short = len(lines) > 3 and lines[2] == "**Verdict: FAIL**" and lines[3].startswith("Failures: ")
        failures = names(lines[3]) if short else ["validation_report.md head malformed"]
    elif head["verdict"] == "FAIL" and len(lines) > 7 and lines[7].startswith("Failures: "):
        failures = names(lines[7])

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
        "verdict": head["verdict"] if head else "UNKNOWN",
        "accounted": head["accounted"] if head else None,
        "exact": head["exact"] if head else None,
        "pdf_words": head["pdf_words"] if head else None,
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


# What a run writes into the paper folder (fetch writes raw/; agent/ and anything else there is left alone). Every
# run starts with them empty, so no file from an earlier run, on either route, ends up in this run's bundle. The run
# writes only inside them, never the folders themselves: in the extraction jail only their contents are writable.
OUTPUTS = ("out", "work", "build")
# The routes a run may be told: the caller (route-plan.ts) chooses; cli.py runs exactly that route and never falls back.
ROUTES = ("pdf", "tex")
# why the PDF route makes a bundle, as the caller says (--route-reason): it was asked for, the paper has no TeX source,
# or the TeX route was tried and the caller moved on (the last three: FALLBACK_REASONS)
PDF_ROUTE_REASONS = ("route_forced_pdf", "no_tex_source", "tex_stage_failed", "tex_over_budget", "tex_verdict")
FALLBACK_REASONS = ("tex_stage_failed", "tex_over_budget", "tex_verdict")
# `paper-extract run`'s exit codes, all of them:
#   0  the bundle passed: validate exited 0 with verdict PASS
#   1  anything else that ends the run: the bundle did not pass, fetch or a stage failed, or the input or the paper
#      folder was refused (the message says which)
#   2  the command line was refused (argparse)
#   3  --stop-before-validate: every stage before validate passed and the run stopped there, as asked. STOP_MARKER,
#      written last, says which route made out/ and why. A caller takes the bundle to validation only with both: 3
#      without the marker, or the marker with any other code, is a failure. A TeX stage that fails ends the run with 1.
# A run stopped by a signal ends with that signal; `timeout` itself then exits 124, or 137 after its SIGKILL.
EXIT_PASS, EXIT_FAIL, EXIT_USAGE, EXIT_STOPPED = 0, 1, 2, 3
STOP_MARKER = "work/stopped_before_validate.json"


def _run_stage(cmd, cwd, env, quiet=False):
    """Runs one stage; returns (exit code, its output)."""
    cp = safe_exec.run(cmd, cwd=cwd, env=env, capture_output=quiet, text=True)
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
    """Removes whatever is at path and never follows a link: a real directory with its contents (rmtree), anything else
    (a file, a symbolic link, a FIFO, a socket, a device) with os.unlink. Nothing there is not an error."""
    try:
        mode = os.lstat(path).st_mode
    except FileNotFoundError:
        return
    if stat.S_ISDIR(mode):
        shutil.rmtree(path)
    else:
        os.unlink(path)


def _empty(path):
    """Removes what is in the folder at path and keeps the folder; anything else at path (a link, a file, a FIFO) is
    removed, for a stage to create the folder again."""
    if os.path.lexists(path) and stat.S_ISDIR(os.lstat(path).st_mode):
        for entry in list(path.iterdir()):
            _remove(entry)
    else:
        _remove(path)


def _write_new(path, text):
    """Writes text to a file that did not exist before: whatever is at path is removed first, then the file is created
    with O_EXCL and O_NOFOLLOW, so a link or special file a stage planted there is never written through. A stage runs
    before this and can plant one; a link as work/ itself stops the write."""
    parent = path.parent
    if stat.S_ISLNK(os.lstat(parent).st_mode):
        raise SystemExit(f"{parent.name}/ is a symbolic link")
    _remove(path)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, "w") as fh:
        fh.write(text)


def _run_route(stages, env, quiet):
    """Runs one route's stages in order; returns validate's exit code (None when the stages have none). Any other
    stage that fails ends the run."""
    val_rc = None
    for label, cmd in stages:
        if not quiet:
            print(f"== {label}")
        rc, _ = _run_stage(cmd, HARNESS, env, quiet=quiet)
        if label == "6 validate":
            val_rc = rc
        elif rc != 0:
            raise SystemExit(f"stage {label!r} failed (exit {rc})")
    return val_rc


def _write_marker(P, record):
    """STOP_MARKER, whole or not at all (a temporary file in work/, then renamed over it within work/)."""
    marker = {"route": record["route"], "route_reason": record["route_reason"],
              "fallback_from_tex": record["fallback_from_tex"]}
    tmp = P / (STOP_MARKER + ".tmp")
    _write_new(tmp, json.dumps(marker, indent=1) + "\n")
    os.replace(tmp, P / STOP_MARKER)


def run_pipeline(spec, out_root=None, paper_dir=None, route=None, ocr="auto", quiet=False, stop_before_validate=False,
                 route_reason=None):
    """Run all deterministic stages for <spec> (arXiv ID, URL, local PDF, or existing paper dir), on the route the
    caller names, and no other: "pdf" or "tex" (None takes PAPER_ROUTE from the environment when it is pdf or tex, else
    pdf; a route given here always wins). There is no fallback and no time limit here: the caller (agent/lib/route-plan.ts)
    chooses the route and the reason, holds the time, and runs the PDF route itself when the TeX one did not make a
    bundle. "tex" is refused without TeX source in raw/src. A failing stage ends the run (SystemExit, exit 1).

    route_reason (--route-reason, only with route "pdf"): one of PDF_ROUTE_REASONS, default route_forced_pdf; the caller's
    word for why the PDF route makes this bundle. The record (work/route.json, the summary, STOP_MARKER) holds only what
    the run was told: route, route_reason (None for tex) and fallback_from_tex (the reason is in FALLBACK_REASONS).

    stop_before_validate: every stage but validate runs, and STOP_MARKER is written last."""
    env = dict(os.environ)
    mode = route or (env.get("PAPER_ROUTE") if env.get("PAPER_ROUTE") in ROUTES else "pdf")
    if mode not in ROUTES:
        raise SystemExit("--route must be pdf or tex")
    if route_reason is not None and (mode != "pdf" or route_reason not in PDF_ROUTE_REASONS):
        raise SystemExit(f"--route-reason needs --route pdf and one of {', '.join(PDF_ROUTE_REASONS)}")
    reason = (route_reason or "route_forced_pdf") if mode == "pdf" else None
    env["PAPER_ROUTE"] = mode
    env.pop("PAPER_ROUTE_REASON", None)
    if reason:
        env["PAPER_ROUTE_REASON"] = reason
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

    # Stage 1: fetch (skip if caller passed an already-populated paper_dir)
    if not (spec_path.is_dir() and (spec_path / "raw/paper.pdf").exists()):
        src_arg = str(spec_path.resolve()) if spec_path.is_file() else str(spec)
        if not quiet:
            print("== 1 fetch")
        rc, out = _run_stage([PY, str(HARNESS / "fetch.py"), src_arg, str(P)], HARNESS, env, quiet=quiet)
        if rc != 0:
            raise SystemExit(f"fetch failed (exit {rc})")
    has_tex = (P / "raw/src").is_dir() and not (P / "raw/no_tex_source").exists()
    if mode == "tex" and not has_tex:
        raise SystemExit("--route tex needs the paper's TeX source in raw/src, and this paper has none")

    for name in OUTPUTS:
        _empty(P / name)
    # the stages read agent/ files as they are; a link or a special file there stops the run before any stage starts
    agent_files.check_tree(P / "agent")
    pdf_stages, tex_stages = _stages(P, ocr)
    stages = pdf_stages if mode == "pdf" else tex_stages
    if stop_before_validate:
        stages = [s for s in stages if s[0] != "6 validate"]
    val_rc = _run_route(stages, env, quiet)

    record = {"route": mode, "route_reason": reason, "fallback_from_tex": reason in FALLBACK_REASONS}
    (P / "work").mkdir(exist_ok=True)
    _write_new(P / "work/route.json", json.dumps(record, indent=1) + "\n")
    if stop_before_validate:
        _write_marker(P, record)  # the last thing the run writes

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


def _route_text(res):
    return f"route={res['route']}" + (f" ({res['route_reason']})" if res["route_reason"] else "")


def cmd_run(args):
    res = run_pipeline(args.input, out_root=args.out, paper_dir=args.dir, route=args.route, ocr=getattr(args, "ocr", "auto"),
                       quiet=args.json, stop_before_validate=args.stop_before_validate, route_reason=args.route_reason)
    if args.json:
        print(json.dumps(res, indent=2, ensure_ascii=False))
    elif res["stopped_before_validate"]:
        print(f"\nSummary: stopped before validate | {_route_text(res)} | "
              f"bundle={res['bundle']['paper_slim']}")
    else:
        print(
            f"\nSummary: {res['verdict']} | accounted={res['accounted']}% exact={res['exact']}% | "
            f"{_route_text(res)} | missing_agent_files={len(res['missing_agent_files'])} | "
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


def main(argv=None):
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
    p_run.add_argument("--route", choices=ROUTES,
                       help="the route to run, and no other: the caller chooses it (pdf, or tex, which needs TeX "
                            "source). Default: PAPER_ROUTE from the environment if it is pdf or tex, else pdf")
    p_run.add_argument("--ocr", choices=("auto", "force", "off"), default="auto",
                       help="OCR pre-pass mode (auto: image-only scans; force: re-OCR scan images; off: skip)")
    p_run.add_argument("--stop-before-validate", action="store_true",
                       help="run every stage but validate, then exit 3 with work/stopped_before_validate.json; "
                            "validation runs on its own")
    p_run.add_argument("--route-reason", choices=PDF_ROUTE_REASONS,
                       help="with --route pdf: why the caller chose the PDF route (default route_forced_pdf); "
                            "recorded and written into the bundle's route line")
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
    raise SystemExit(args.func(args))


if __name__ == "__main__":
    main()

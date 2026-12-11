#!/usr/bin/env python3
"""Turnkey CLI for paper-extract: ingest, validate, inspect worklists, and read verified bundles.

Subcommands:
  paper-extract run <arxiv_id | url | local.pdf> [--out DIR] [--dir DIR] [--route auto|pdf] [--json]
  paper-extract worklist <paper_dir> [--json]
  paper-extract read <paper_dir> [--status | --index | --slim | --part ID | --section QUERY |
                                  --figure ID | --table ID | --equation ID | --search PATTERN] [--json]
"""
import argparse
import json
import os
import pathlib
import re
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
import claims_check  # noqa: E402
import fetch as fetch_mod  # noqa: E402
import owned  # noqa: E402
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


def _unchecked_figures(P):
    """The ids of the figures check/figure_reference.json gives as having nothing a transcription could be checked
    against: no printed line, and no OCR word at fail confidence (or no OCR run). The worklist asks for no
    transcription of them, and validate.py fails one. The validator writes the file on every run; it is read only from
    a check/ folder and file of the validator's own (owned), and only in the shape it is written in. It decides what
    the worklist asks for and nothing else: validate.py works each figure out again."""
    fd = owned.folder(P / "check", create=False)
    if fd is None:
        return set()
    try:
        d = owned.read_json(fd, "figure_reference.json")
    finally:
        os.close(fd)
    if not (isinstance(d, dict) and d.get("version") == 1 and isinstance(d.get("figures"), dict)):
        return set()
    return {k for k, v in d["figures"].items() if isinstance(v, dict) and set(v) == {"printed_lines", "ocr_words"}
            and type(v["printed_lines"]) is int and v["printed_lines"] == 0
            and (v["ocr_words"] is None or (type(v["ocr_words"]) is int and v["ocr_words"] == 0))}


def _reference_id(f):
    """A figure's id as check/figure_reference.json writes it (meaning.figure_id)."""
    i = f.get("id")
    return i if isinstance(i, str) and i else f"fig{f.get('number')}"


def _STRS(v):
    return isinstance(v, list) and all(isinstance(x, str) for x in v)


# The worklist's instructions for agent/overview.md. Section 6 fails Extraction notes that word a disagreement as the
# authors' error (prose_rules.BLAME), so these say how to word both things the notes hold, and pass that check
# themselves (test/claims-check.test.ts).
OVERVIEW_INSTRUCTIONS = (
    "Write a concise reading guide: paper map, 1-paragraph summary, key numbers table with exact locations, "
    "notation/abbreviations, and Extraction notes: where the printed values disagree, say so in those words (\"the "
    "printed values disagree: <expr> gives X, the paper prints Y\"), without blaming the authors. List spellings "
    "the paper prints as kept as printed, without calling them errors."
)


# each verdict's record in check/claim_verdicts.json, as claims_check.verdict writes it: its keys and their test
_CLAIM_RECORDS = {
    "OK": {},
    "ERROR": {"why": lambda v: isinstance(v, str)},
    "UNPRINTED": {"numbers": _STRS},
    **{v: {"expr": _STRS, "op": _STRS, "gives": _STRS, "prints": _STRS} for v in ("DIFF", "PAPER", "STALE")},
    "UNDECIDED": {"why": lambda v: v in (claims_check.MEASURED_ONLY, claims_check.ACROSS), "expr": _STRS, "op": _STRS,
                  "gives": _STRS, "prints": _STRS},
}


def _claim_verdicts(P):
    """Each claim's record from check/claim_verdicts.json, in claims.json's order, or [] when the file is absent or
    of another shape. validate.py writes it on every run, from a check/ folder of its own (owned), as for
    check/figure_reference.json; it decides what the worklist says and nothing else."""
    fd = owned.folder(P / "check", create=False)
    if fd is None:
        return []
    try:
        d = owned.read_json(fd, "claim_verdicts.json")
    finally:
        os.close(fd)
    if not (isinstance(d, dict) and set(d) == {"version", "claims"} and d["version"] == 1
            and isinstance(d["claims"], list)):
        return []
    for r in d["claims"]:
        ok = isinstance(r, dict) and isinstance(r.get("verdict"), str)
        keys = _CLAIM_RECORDS.get(r["verdict"]) if ok else None
        if keys is None or set(r) != {"verdict", *keys} or not all(t(r[k]) for k, t in keys.items()):
            return []
        if "gives" in r and not (len(r["op"]) == len(r["gives"]) == len(r["prints"]) and r["expr"]):
            return []
    return d["claims"]


def _claim_says(r):
    """What a claim's expr gives against what the paper prints, as the worklist words it."""
    prints = [p if o == "==" else f"{o} {p}" for o, p in zip(r["op"], r["prints"])]
    verb = "prints" if set(r["op"]) == {"=="} else "states"
    if len(r["expr"]) == len(r["gives"]):
        return "; ".join(f"`{e}` gives {g}, the paper {verb} {p}" for e, g, p in zip(r["expr"], r["gives"], prints))
    return f"`{r['expr'][0]}` gives {', '.join(r['gives'])}, the paper {verb} {', '.join(prints)}"


def claim_items(P):
    """The worklist's line for each claim that is not OK, from check/claim_verdicts.json."""
    out = []
    for i, r in enumerate(_claim_verdicts(P), 1):
        v = r["verdict"]
        if v == "OK":
            continue
        if v == "PAPER":
            text = (f"Claim {i}: the printed values disagree: {_claim_says(r)}. Where overview.md's Extraction notes "
                    "mention it, word it this way, as values the paper prints that disagree, without blaming the "
                    "authors.")
        elif v == "DIFF":
            text = (f"Claim {i} does not check: {_claim_says(r)}. Correct expr or stated; a value the paper prints "
                    "rounded is compared through round() (round(41/97*100) == 42 for a percentage printed as 42%, "
                    "round(3**1.25) == 4 for a power printed as 4); if the printed values themselves disagree, set "
                    "expect to mismatch.")
        elif v == "STALE":
            text = f"Claim {i} has expect mismatch, but the printed values agree: {_claim_says(r)}. Remove expect."
        elif v == "UNDECIDED" and r["why"] == claims_check.MEASURED_ONLY:
            text = (f"Claim {i} rests on a value only a figure measurement gives: {_claim_says(r)}. A value measured "
                    "in a figure decides no claim; base the claim on numbers the paper prints, or remove it.")
        elif v == "UNDECIDED":
            text = (f"Claim {i} is undecided: {_claim_says(r)}, and over every value the printed numbers stand for "
                    "the result prints as the stated value only in part. Where the paper prints the result rounded, "
                    "compare through round() (round(41/97*100) == 42); if the printed numbers cannot settle it, "
                    "remove the claim.")
        elif v == "UNPRINTED":
            text = (f"Claim {i} uses numbers the paper does not print as written: {', '.join(r['numbers'])}. Write "
                    "each number in expr as the paper prints it, with no more digits than it prints, and convert "
                    "there with 0, 1, 2, 12, 24, 60, 365, 3600, 1024 or a power of ten (61.7/100 for 61.7%, "
                    "43.9*1000 for 43.9K, 3.3*1e9 for 3.3 × 10^9; no other e-notation in expr); a stated value must "
                    "be printed, and is written in e-notation (3.3e9) only for a number the paper prints in "
                    "scientific notation.")
        else:
            text = f"Claim {i} cannot be evaluated: {r['why']}."
        out.append({"claim": i, "verdict": v, "instructions": text})
    return out


def _find_missing_agent_files(P):
    """Determine which agent/ files are still missing for a paper based on work/manifest.json."""
    man_path = P / "work/manifest.json"
    if not man_path.exists():
        return []
    man = json.loads(man_path.read_text())
    A = P / "agent"
    missing, unchecked = [], _unchecked_figures(P)
    if not (A / "header.md").exists():
        missing.append("agent/header.md")
    if not (A / "overview.md").exists():
        missing.append("agent/overview.md")
    for f in man.get("figures", []):
        fid = f.get("id") or f"fig{f.get('number')}"
        # Skip uncaptioned/unrendered layout artifacts (e.g. publisher logo on page 1)
        if f.get("number") is None and not f.get("caption") and not (P / "out/figures" / f"{fid}.png").exists():
            continue
        # nothing to check a transcription against: none is asked for
        if _reference_id(f) in unchecked:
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


def _run_stage(cmd, cwd, env, quiet=False):
    cp = safe_exec.run(cmd, cwd=cwd, env=env, capture_output=quiet, text=True)
    if cp.returncode != 0:
        if quiet:
            if cp.stdout:
                sys.stderr.write(cp.stdout)
            if cp.stderr:
                sys.stderr.write(cp.stderr)
        return cp.returncode, (cp.stdout or "") + (cp.stderr or "")
    return 0, (cp.stdout or "")


def run_pipeline(spec, out_root=None, paper_dir=None, route="auto", ocr="auto", quiet=False):
    """Run all deterministic stages for <spec> (arXiv ID, URL, local PDF, or existing paper dir)."""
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
    if route == "pdf":
        env["PAPER_ROUTE"] = "pdf"
    elif route == "tex":
        env["PAPER_ROUTE"] = "tex"

    # Stage 1: fetch (skip if caller passed an already-populated paper_dir)
    if not (spec_path.is_dir() and (spec_path / "raw/paper.pdf").exists()):
        src_arg = str(spec_path.resolve()) if spec_path.is_file() else str(spec)
        if not quiet:
            print("== 1 fetch")
        rc, out = _run_stage([PY, str(HARNESS / "fetch.py"), src_arg, str(P)], HARNESS, env, quiet=quiet)
        if rc != 0:
            raise SystemExit(f"fetch failed (exit {rc})")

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

    use_pdf_route = (not (P / "raw/src").exists()) or (env.get("PAPER_ROUTE") == "pdf")
    fb_file = P / "work/tex_fallback.json"
    if not use_pdf_route and fb_file.exists():
        fb_file.unlink()
    fallback_from_tex = False
    val_rc = 0
    stages = pdf_stages if use_pdf_route else tex_stages
    for label, cmd in stages:
        if not quiet:
            print(f"== {label}")
        rc, _ = _run_stage(cmd, HARNESS, env, quiet=quiet)
        if label == "6 validate":
            val_rc = rc
        elif rc != 0:
            if not use_pdf_route and route == "auto" and label in ("1b build TeX", "2 prepare TeX"):
                fallback_from_tex = True
                use_pdf_route = True
                fb_file.parent.mkdir(parents=True, exist_ok=True)
                fb_file.write_text(json.dumps({"stage": label, "exit_code": rc, "log": "build/l1.log"}, indent=1))
                if not quiet:
                    print(f"WARNING: TeX stage {label!r} failed (exit {rc}); falling back automatically to the PDF route")
                for plabel, pcmd in pdf_stages:
                    if not quiet:
                        print(f"== {plabel}")
                    prc, _ = _run_stage(pcmd, HARNESS, env, quiet=quiet)
                    if plabel == "6 validate":
                        val_rc = prc
                    elif prc != 0:
                        raise SystemExit(f"fallback stage {plabel!r} failed (exit {prc})")
                break
            raise SystemExit(f"stage {label!r} failed (exit {rc})")

    rep = _parse_report(P)
    idx_path = P / "out/index.json"
    tokens = {}
    if idx_path.exists():
        idx = json.loads(idx_path.read_text())
        tokens = {k: v.get("tokens") for k, v in idx.get("files", {}).items()}
    summary = {
        "paper_dir": str(P),
        "route": "pdf" if use_pdf_route else "tex",
        "fallback_from_tex": fallback_from_tex,
        "exit_code": val_rc,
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
            "instructions": OVERVIEW_INSTRUCTIONS,
        })

    unchecked = _unchecked_figures(P)
    for f in man.get("figures", []):
        fid = f.get("id") or f"fig{f.get('number')}"
        target = f"agent/figures/{fid}.md"
        if (A / "figures" / f"{fid}.md").exists() or _reference_id(f) in unchecked:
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
        "claims": claim_items(P),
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
    res = run_pipeline(args.input, out_root=args.out, paper_dir=args.dir, route=args.route, ocr=getattr(args, "ocr", "auto"), quiet=args.json)
    if args.json:
        print(json.dumps(res, indent=2, ensure_ascii=False))
    else:
        print(
            f"\nSummary: {res['verdict']} | accounted={res['accounted']}% exact={res['exact']}% | "
            f"route={res['route']} | missing_agent_files={len(res['missing_agent_files'])} | "
            f"bundle={res['bundle']['paper_slim']}"
        )
    return 0 if res["verdict"] == "PASS" and res["exit_code"] == 0 else 1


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
        if wl["claims"]:
            print(f"Claims in agent/claims.json ({len(wl['claims'])}):")
            for c in wl["claims"]:
                print(f"  - {c['instructions']}")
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
    ap = argparse.ArgumentParser(prog="paper-extract", description="Verified research paper extraction CLI")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_run = sub.add_parser("run", help="Run deterministic extraction + validation on any paper")
    p_run.add_argument("input", help="arXiv ID, arXiv URL, direct PDF URL, local PDF path, or paper dir")
    p_run.add_argument("--out", help="Papers root directory (default: ./papers)")
    p_run.add_argument("--dir", help="Explicit output paper directory")
    p_run.add_argument("--route", choices=("auto", "pdf", "tex"), default="auto")
    p_run.add_argument("--ocr", choices=("auto", "force", "off"), default="auto",
                       help="OCR pre-pass mode (auto: image-only scans; force: re-OCR scan images; off: skip)")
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

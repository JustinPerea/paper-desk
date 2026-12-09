#!/usr/bin/env python3
"""Turnkey CLI for paper-extract: ingest, decompose, validate, inspect worklists, and read verified bundles.

Subcommands:
  paper-extract run <arxiv_id | url | local.pdf> [--out DIR] [--dir DIR] [--route auto|pdf] [--json]
  paper-extract worklist <paper_dir> [--json]
  paper-extract decompose <arxiv_id | url | local.pdf> [--out DIR] [--dir DIR] [--route auto|pdf]
                          [--max-rounds 3] [--agent-cmd CMD] [--model MODEL] [--skip-agent]
                          [--audit] [--audit-focus figures,tables,claims] [--audit-agent NAME] [--audit-model MODEL] [--json]
  paper-extract read <paper_dir> [--status | --index | --slim | --part ID | --section QUERY |
                                  --figure ID | --table ID | --equation ID | --search PATTERN] [--json]
  paper-extract extract <paper_dir> [...] (--schema FILE | --cols "Name:Desc") [--out-dir DIR]
                        [--model MODEL] [--bundle slim|full] [--strict] [--json]
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import shlex
import shutil
import subprocess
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
import fetch as fetch_mod  # noqa: E402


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


def _run_stage(cmd, cwd, env, quiet=False):
    cp = subprocess.run(cmd, cwd=cwd, env=env, capture_output=quiet, text=True)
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


def _report_diagnostics(P):
    """Extract structured failing and warning detail lines from out/validation_report.md for round 2+ prompts."""
    rpt = P / "out/validation_report.md"
    if not rpt.exists():
        return []
    out = []
    def add(line):
        if line and not line.startswith("**Verdict") and line not in out:
            out.append(line)

    section = ""
    capture_bullets = False
    unaccounted_budget = 0
    for ln in rpt.read_text().splitlines():
        s = ln.strip()
        if s.startswith("## ") or s.startswith("### "):
            section = s.lower()
            capture_bullets = False
            unaccounted_budget = 0
            continue
        if s.startswith("**Warnings**"):
            capture_bullets = True
            continue
        m_unacc = re.match(r"^Unaccounted runs \((\d+)\):$", s)
        if m_unacc:
            unaccounted_budget = min(int(m_unacc.group(1)), 10)
            continue
        if unaccounted_budget > 0:
            if s.startswith("- "):
                add(s)
                unaccounted_budget -= 1
                continue
            elif s:
                unaccounted_budget = 0
        if capture_bullets:
            if s.startswith("- "):
                add(s)
                continue
            elif s:
                capture_bullets = False
        if "1b." in section or "precision" in section:
            if s.startswith("- ") and any(k in s.lower() for k in ("fail", "inserted", "unmatched", "negation", "precision")):
                add(s)
                continue
        if "2." in section and "number" in section:
            if s.startswith("- ") and any(k in s.lower() for k in ("missing", "sign", "fail")):
                add(s)
                continue
        if any(k in s for k in (
            "FAIL", "MISMATCH", "ERROR", "unsafe", "sidecar", "glyph label error:",
            "missing words", "missing symbols", "missing:", "peak/endpoint",
            "mismatch", "exceeds", "omitted/not digitized",
        )):
            add(s)
    return out[:40]


def _write_decompose_prompt(P, wl, round_num):
    readme = HARNESS / "README.md"
    lines = [
        f"You are completing the agent-authored extraction files for the paper bundle at `{P}` (round {round_num}).",
        "",
        "## Hard rules",
        f"- Write ONLY inside `{P}/agent/` (create subdirectories like `figures/`, `equations/`, `data/` as needed).",
        "- NEVER edit `raw/`, `work/`, `out/`, or any file outside this paper directory.",
        f"- Read `{readme}` only if you need format reminders; every required evidence file is listed below.",
        "- For every vector chart with a `work/charts/*.json` file, transcribe ALL printed text labels verbatim from its `texts` array AND report exact calibrated axis ranges, series trends, and peak/endpoint values from its `series` data (do not eyeball from the PNG).",
        "- For every figure whose text has no text layer (raster or outlined vector text), explicitly state that labels were `read off the image` and include all printed words so OCR checks pass.",
        "- Do NOT omit plotted values for quantitative charts: use `work/charts/*_reading.json` or panel crops in `work/reading/` when available, or carefully transcribe key series/bar/peak values from the high-res image.",
        "- For every `agent/equations/eqN.md`, keep every symbol from `out/equations.json` in the fenced Unicode equation block and define each symbol under `Explanation added during extraction (not paper text)`.",
        "- Mark all interpretation clearly (e.g. `Explanation added during extraction (not paper text)`).",
        "",
        f"## Current status: Verdict = {wl['verdict']} (accounted = {wl['accounted']}%)",
    ]
    if wl["failures"]:
        lines += ["", "### Validation failures to fix", *[f"- {f}" for f in wl["failures"]]]
    diags = _report_diagnostics(P)
    if diags:
        lines += ["", "### Detailed diagnostics from validation_report.md", *[f"- {d}" for d in diags]]
    if wl["warnings"]:
        lines += ["", "### Validation warnings to inspect", *[f"- {w}" for w in wl["warnings"][:15]]]
    if wl.get("omitted_plot_figures"):
        lines += ["", f"### Omitted-plot figures to digitize ({len(wl['omitted_plot_figures'])})"]
        for of in wl["omitted_plot_figures"]:
            ev_s = ", ".join(f"`{e}`" for e in of["evidence"]) if of.get("evidence") else "(see figure image)"
            lines.append(
                f"- **`{of['target']}`** (Figure {of['number']}): replace omitted-value placeholders with digitized "
                f"series/panel values (using `*_reading.json` if present, otherwise panel crops). Evidence: {ev_s}"
            )
    if wl["items"]:
        lines += ["", f"### Missing agent files ({len(wl['items'])})"]
        for it in wl["items"]:
            lines.append(f"- **`{it['target']}`** ({it['kind']}): {it['instructions']}")
            if it.get("caption"):
                lines.append(f"  - Caption: {it['caption']}")
            if it.get("evidence"):
                lines.append("  - Evidence: " + ", ".join(f"`{e}`" for e in it["evidence"]))
    lines += [
        "",
        f"When finished writing all files in `{P}/agent/`, summarize which files you created or updated.",
    ]
    pf = P / "work/decompose_prompt.md"
    pf.parent.mkdir(parents=True, exist_ok=True)
    pf.write_text("\n".join(lines) + "\n")
    return pf


AUDIT_FOCUSES = ("figures", "tables", "claims")

AUDIT_SPECS = {
    "figures": {
        "title": "Figure & Chart Coverage Audit",
        "checklist": [
            "Compare every `agent/figures/*.md` against `work/manifest.json`, `work/charts/*.json` / `*_raster.json` / `*_reading.json`, and `out/figures/*.png`.",
            "Confirm every printed label (axis titles, tick labels, legend series, panel headers, in-plot annotations) is transcribed verbatim.",
            "Confirm no quantitative chart leaves placeholder text ('omitted', 'not digitized', 'shown visually'): calibrated values from `work/charts/*.json` or `*_reading.json` must match reported extrema, endpoints, and trends (never eyeballed when calibrated JSON exists).",
            "Confirm raster or outlined-text figures with no text layer explicitly state labels were `read off the image`.",
            "Confirm no figure transcription contradicts its caption or nearby prose in `out/paper.md`.",
        ],
    },
    "tables": {
        "title": "Tables, Equations & Sign-Convention Audit",
        "checklist": [
            "Cross-check every table reference and numeric comparison in `agent/overview.md` and `agent/figures/*.md` against `out/tables/*.csv` and `out/parts/table*.md`.",
            "Verify sign conventions (`-` / `−`, negative deltas/gains/losses, error bars, confidence intervals, bold/best markers) match the source tables verbatim with no dropped minus signs or column shifts.",
            "Verify units and scale multipliers (`×10^-3`, `%`, `log10`, `ms` vs `s`) are preserved accurately everywhere.",
            "Verify every `agent/equations/*.md` retains all symbols from `out/equations.json` in its fenced Unicode equation block and defines each symbol under `Explanation added during extraction (not paper text)`.",
        ],
    },
    "claims": {
        "title": "Claims, Header & Provenance Audit",
        "checklist": [
            "Verify `agent/header.md` matches the title page verbatim: title, full author list, affiliations, contact emails as printed, arXiv/venue/DOI metadata, code/data URLs, and license.",
            "Verify every headline number in `agent/overview.md` (summary and key numbers table) cites an exact verifiable location (section, table, figure, or equation) and matches `out/paper.md` verbatim.",
            "Verify every agent-added explanation or interpretation is explicitly tagged (`Explanation added during extraction (not paper text)` or similar provenance label) so prose precision and human readers distinguish paper text from agent notes.",
            "If `agent/claims.json` exists, audit every formula, source reference, and expected value against the bundle; if absent and the paper reports derived ratios/totals from tables, consider adding pure-arithmetic checks in `agent/claims.json`.",
        ],
    },
}


def _parse_audit_focuses(audit=False, audit_focus=None):
    """Resolve --audit / --audit-focus into an ordered list of validated focus names (empty if disabled)."""
    if not audit and not audit_focus:
        return []
    if not audit_focus or str(audit_focus).strip().lower() == "all":
        return list(AUDIT_FOCUSES)
    raw = [tok.strip().lower() for tok in str(audit_focus).split(",") if tok.strip()]
    if "all" in raw:
        return list(AUDIT_FOCUSES)
    invalid = [tok for tok in raw if tok not in AUDIT_SPECS]
    if invalid:
        raise SystemExit(
            f"decompose: invalid --audit-focus {invalid!r}; valid values are: all, {', '.join(AUDIT_FOCUSES)}"
        )
    out = []
    for tok in raw:
        if tok not in out:
            out.append(tok)
    return out


def _audit_evidence_files(P, focus):
    """Collect concrete existing evidence paths relevant to a focused audit pass."""
    ev = []
    def add(p):
        if p.exists():
            s = str(p)
            if s not in ev:
                ev.append(s)

    if focus == "figures":
        add(P / "work/manifest.json")
        add(P / "out/validation_report.md")
        for pat in ("agent/figures/*.md", "work/charts/*.json", "out/figures/*.png"):
            for p in sorted(P.glob(pat))[:30]:
                add(p)
    elif focus == "tables":
        add(P / "agent/overview.md")
        add(P / "out/equations.json")
        add(P / "out/validation_report.md")
        for pat in ("out/tables/*.csv", "out/parts/table*.md", "agent/equations/*.md"):
            for p in sorted(P.glob(pat))[:30]:
                add(p)
    elif focus == "claims":
        for rel in (
            "agent/header.md",
            "agent/overview.md",
            "agent/claims.json",
            "raw/metadata.json",
            "out/index.json",
            "out/validation_report.md",
            "out/paper.slim.md",
        ):
            add(P / rel)
    return ev


def _write_audit_prompt(P, focus, wl):
    """Write a narrow, independent reviewer prompt for one audit focus."""
    spec = AUDIT_SPECS[focus]
    ev = _audit_evidence_files(P, focus)
    lines = [
        f"You are an INDEPENDENT REVIEWER running a focused audit pass (`focus={focus}`: {spec['title']}) "
        f"on the verified paper bundle at `{P}`.",
        "",
        "## Hard rules",
        f"- Write ONLY inside `{P}/agent/` if you find a genuine defect.",
        "- NEVER edit `raw/`, `work/`, `out/`, or any file outside this paper directory.",
        "- Stay strictly within this focus checklist. Do not rewrite stylistic phrasing that is already accurate.",
        "- If every item on the checklist below is already accurate and complete, make NO file edits and reply with `AUDIT_OK`.",
        "- If you fix a defect, keep every edit grounded in the source bundle and mark any added commentary as `Explanation added during extraction (not paper text)`.",
        "",
        f"## Current bundle status: Verdict = {wl['verdict']} (accounted = {wl['accounted']}%)",
        "",
        f"## Focused checklist ({spec['title']})",
        *[f"- {item}" for item in spec["checklist"]],
    ]
    if wl.get("warnings"):
        lines += ["", "### Current validation warnings", *[f"- {w}" for w in wl["warnings"][:15]]]
    if ev:
        lines += ["", f"### Evidence files for `{focus}` audit ({len(ev)})", *[f"- `{p}`" for p in ev]]
    lines += [
        "",
        "When finished, summarize either `AUDIT_OK` (no defects found) or the exact `agent/` files updated and defects fixed.",
    ]
    pf = P / f"work/audit_prompt_{focus}.md"
    pf.parent.mkdir(parents=True, exist_ok=True)
    pf.write_text("\n".join(lines) + "\n")
    return pf


def _build_builtin_worker(name, P, prompt_file, model=None):
    """Return (cmd, stdin_text) for a built-in headless CLI worker, or None if unavailable."""
    m = model or os.environ.get("PAPER_EXTRACT_AGENT_MODEL")
    if name == "droid":
        exe = shutil.which("droid") or str(pathlib.Path.home() / ".local/bin/droid")
        if not pathlib.Path(exe).exists():
            return None
        cmd = [exe, "exec", "--auto", "medium", "--cwd", str(P), "-f", str(prompt_file)]
        if m:
            cmd += ["-m", m]
        return cmd, None
    if name == "claude":
        exe = shutil.which("claude") or str(pathlib.Path.home() / ".local/bin/claude")
        if not pathlib.Path(exe).exists():
            return None
        cmd = [
            exe, "-p", "--permission-mode", "acceptEdits",
            "--allowed-tools", "Read", "Write", "Edit", "Glob", "Grep",
        ]
        if m:
            cmd += ["--model", m]
        return cmd, prompt_file.read_text()
    if name == "codex":
        exe = shutil.which("codex")
        if not exe:
            return None
        cmd = [exe, "exec", "--full-auto", "--skip-git-repo-check", "-C", str(P), "-"]
        if m:
            cmd += ["-m", m]
        return cmd, prompt_file.read_text()
    return None


def _run_agent_worker(P, prompt_file, agent="auto", agent_cmd=None, model=None, quiet=False):
    tpl = agent_cmd or os.environ.get("PAPER_EXTRACT_AGENT")
    if tpl:
        tokens = shlex.split(tpl)
        if "{prompt_file}" in tpl or "{paper_dir}" in tpl:
            cmd = [t.replace("{prompt_file}", str(prompt_file)).replace("{paper_dir}", str(P)) for t in tokens]
        else:
            cmd = tokens + [prompt_file.read_text()]
        if not quiet:
            print(f"== agent worker: {' '.join(cmd[:6])} ...")
        cp = subprocess.run(cmd, cwd=str(P), stdout=sys.stderr if quiet else None)
        return cp.returncode

    order = ["droid", "claude", "codex"] if agent == "auto" else [agent]
    candidates = []
    for name in order:
        spec = _build_builtin_worker(name, P, prompt_file, model=model)
        if spec:
            candidates.append((name, spec[0], spec[1]))
    if not candidates:
        raise SystemExit(
            f"decompose: no headless agent CLI found for --agent {agent} (checked: {', '.join(order)}). "
            "Set PAPER_EXTRACT_AGENT or pass --agent-cmd."
        )

    last_rc = 1
    for i, (name, cmd, stdin_text) in enumerate(candidates):
        before = _agent_snapshot(P)
        if not quiet:
            print(f"== agent worker ({name}): {' '.join(cmd[:6])} ...")
        cp = subprocess.run(
            cmd,
            cwd=str(P),
            input=stdin_text,
            text=stdin_text is not None,
            stdout=sys.stderr if quiet else None,
        )
        last_rc = cp.returncode
        after = _agent_snapshot(P)
        if last_rc == 0 or after != before:
            return last_rc
        if i + 1 < len(candidates) and not quiet:
            print(f"warning: `{name}` exited {last_rc} without writing to agent/; trying `{candidates[i + 1][0]}`")
    return last_rc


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
        print(f"Missing agent files ({wl['missing_count']}):")
        for it in wl["items"]:
            print(f"  - {it['target']} ({it['kind']}) -> evidence: {', '.join(it['evidence'][:4])}")
    return 0


def _agent_snapshot(P):
    A = P / "agent"
    if not A.exists():
        return {}
    return {str(f.relative_to(A)): (f.stat().st_size, _file_sha256(f)) for f in A.rglob("*") if f.is_file()}


def _file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _protected_snapshot(P):
    """Snapshot read-only directories (raw/, work/, out/) excluding CLI-generated prompt files."""
    snap = {}
    for top in ("raw", "work", "out"):
        root = P / top
        if not root.exists():
            continue
        for f in root.rglob("*"):
            if not f.is_file():
                continue
            rel = str(f.relative_to(P))
            if rel == "work/decompose_prompt.md" or (rel.startswith("work/audit_prompt_") and rel.endswith(".md")):
                continue
            snap[rel] = (f.stat().st_size, _file_sha256(f))
    return snap


def _diff_protected_snapshots(before, after):
    """Return sorted violation strings when a worker created, modified, or deleted protected files."""
    violations = []
    for k in sorted(set(before) | set(after)):
        if k not in before:
            violations.append(f"added: {k}")
        elif k not in after:
            violations.append(f"deleted: {k}")
        elif before[k] != after[k]:
            violations.append(f"modified: {k}")
    return violations


def _auto_reader_env(base_env=None):
    """Build env with PAPER_EXTRACT_READER(_2) auto-populated from installed vision-capable CLIs."""
    env = dict(base_env or os.environ)
    if env.get("PAPER_EXTRACT_READER"):
        return env
    readers = []
    if shutil.which("claude") or (pathlib.Path.home() / ".local/bin/claude").exists():
        readers.append(f"{shlex.quote(PY)} {shlex.quote(str(HARNESS / 'claude_reader.py'))}")
    if shutil.which("codex"):
        readers.append(f"{shlex.quote(PY)} {shlex.quote(str(HARNESS / 'codex_reader.py'))}")
    if readers:
        env["PAPER_EXTRACT_READER"] = readers[0]
        if len(readers) >= 2 and not env.get("PAPER_EXTRACT_READER_2"):
            env["PAPER_EXTRACT_READER_2"] = readers[1]
    return env


def _maybe_run_auto_readers(P, quiet=False, include_omitted=False):
    """Run dual-model crop_read.py --tiebreak on pending raster charts (and omitted-plot figures when requested)."""
    charts_dir = P / "work/charts"
    pending_raster = (
        [
            f.name[:-len("_raster.json")]
            for f in sorted(charts_dir.glob("*_raster.json"))
            if not (charts_dir / (f.name[:-len("_raster.json")] + "_reading.json")).exists()
        ]
        if charts_dir.is_dir()
        else []
    )
    pending_omitted = []
    if include_omitted and (P / "work/manifest.json").exists():
        import crop_read as crop_read_mod  # local import
        man = json.loads((P / "work/manifest.json").read_text())
        pending_omitted = crop_read_mod.find_omitted_plot_figures(P, man)
    pending = sorted(set(pending_raster) | set(pending_omitted))
    if not pending:
        return False
    env = _auto_reader_env()
    if not env.get("PAPER_EXTRACT_READER"):
        return False
    before_readings = {f.name for f in charts_dir.glob("*_reading.json")} if charts_dir.is_dir() else set()
    if not quiet:
        r2 = " + reader2" if env.get("PAPER_EXTRACT_READER_2") else ""
        extra = " + omitted-plot fallback" if pending_omitted else ""
        print(f"\n== 4c auto chart readers ({len(pending)} chart(s); reader1{r2}{extra}, tiebreak enabled)")
    cmd = [PY, str(HARNESS / "crop_read.py"), "--paper", str(P), "--tiebreak"]
    if pending_omitted:
        cmd.append("--omitted")
    rc, _ = _run_stage(cmd, HARNESS, env, quiet=quiet)
    after_readings = {f.name for f in charts_dir.glob("*_reading.json")} if charts_dir.is_dir() else set()
    return rc == 0 and bool(after_readings - before_readings)


def cmd_decompose(args):
    audit_focuses = _parse_audit_focuses(
        audit=getattr(args, "audit", False),
        audit_focus=getattr(args, "audit_focus", None),
    )
    ocr_mode = getattr(args, "ocr", "auto")
    res = run_pipeline(args.input, out_root=args.out, paper_dir=args.dir, route=args.route, ocr=ocr_mode, quiet=args.json)
    P = pathlib.Path(res["paper_dir"])
    if args.skip_agent:
        if args.json:
            print(json.dumps(res, indent=2, ensure_ascii=False))
        return 0 if res["verdict"] == "PASS" else 1
    if not getattr(args, "no_auto_readers", False):
        _maybe_run_auto_readers(P, quiet=args.json, include_omitted=True)

    rounds = 0
    worker_error = None
    integrity_violations = []
    new_readings_pending = False
    while rounds < args.max_rounds:
        wl = build_worklist(P)
        if wl["verdict"] == "PASS" and wl["missing_count"] == 0 and not wl["failures"] and not new_readings_pending:
            break
        new_readings_pending = False
        rounds += 1
        if not args.json:
            print(
                f"\n== decompose round {rounds}/{args.max_rounds}: "
                f"verdict={wl['verdict']}, missing_agent={wl['missing_count']}, failures={len(wl['failures'])}"
            )
        pf = _write_decompose_prompt(P, wl, rounds)
        before = _agent_snapshot(P)
        prot_before = _protected_snapshot(P)
        rc = _run_agent_worker(P, pf, agent=args.agent, agent_cmd=args.agent_cmd, model=args.model, quiet=args.json)
        after = _agent_snapshot(P)
        prot_after = _protected_snapshot(P)
        violations = _diff_protected_snapshots(prot_before, prot_after)
        if violations:
            integrity_violations = violations
            worker_error = (
                f"agent worker modified protected files outside {P / 'agent'}: "
                + ", ".join(violations[:10])
                + (f" (+{len(violations) - 10} more)" if len(violations) > 10 else "")
            )
            if not args.json:
                print(f"error: {worker_error}", file=sys.stderr)
            break
        if rc != 0 and before == after:
            worker_error = (
                f"agent worker exited {rc} without writing to {P / 'agent'}. "
                f"Prompt saved at {pf}; check authentication (e.g. FACTORY_API_KEY) or set PAPER_EXTRACT_AGENT."
            )
            if not args.json:
                print(f"error: {worker_error}", file=sys.stderr)
            break
        if rc != 0 and not args.json:
            print(f"warning: agent worker exited with code {rc}; re-validating bundle anyway")
        res = run_pipeline(str(P), paper_dir=str(P), route=args.route, quiet=args.json)
        if not getattr(args, "no_auto_readers", False) and rounds < args.max_rounds:
            new_readings_pending = _maybe_run_auto_readers(P, quiet=args.json, include_omitted=True)

    audit_passes = []
    if audit_focuses and res["verdict"] == "PASS" and not res["missing_agent_files"] and not worker_error:
        audit_agent = getattr(args, "audit_agent", None) or args.agent
        audit_model = getattr(args, "audit_model", None) or args.model
        for focus in audit_focuses:
            wl_a = build_worklist(P)
            if not args.json:
                print(f"\n== independent audit pass ({focus}: {AUDIT_SPECS[focus]['title']})")
            pf = _write_audit_prompt(P, focus, wl_a)
            before = _agent_snapshot(P)
            prot_before = _protected_snapshot(P)
            rc = _run_agent_worker(
                P, pf, agent=audit_agent, agent_cmd=args.agent_cmd, model=audit_model, quiet=args.json
            )
            after = _agent_snapshot(P)
            prot_after = _protected_snapshot(P)
            violations = _diff_protected_snapshots(prot_before, prot_after)
            if violations:
                integrity_violations = violations
                worker_error = (
                    f"audit reviewer ({focus}) modified protected files outside {P / 'agent'}: "
                    + ", ".join(violations[:10])
                    + (f" (+{len(violations) - 10} more)" if len(violations) > 10 else "")
                )
                audit_passes.append({
                    "focus": focus,
                    "status": "integrity_violation",
                    "changed_files": [],
                    "integrity_violations": violations,
                })
                if not args.json:
                    print(f"error: {worker_error}", file=sys.stderr)
                break
            changed = sorted(k for k in set(before) | set(after) if before.get(k) != after.get(k))
            if rc != 0 and not changed:
                worker_error = (
                    f"audit reviewer ({focus}) exited {rc} without writing to {P / 'agent'}. "
                    f"Prompt saved at {pf}."
                )
                audit_passes.append({"focus": focus, "status": "worker_error", "changed_files": []})
                if not args.json:
                    print(f"error: {worker_error}", file=sys.stderr)
                break
            if changed:
                if rc != 0 and not args.json:
                    print(f"warning: audit reviewer ({focus}) exited {rc}; re-validating updated bundle")
                res = run_pipeline(str(P), paper_dir=str(P), route=args.route, quiet=args.json)
                st = "updated_pass" if res["verdict"] == "PASS" else "updated_fail"
                audit_passes.append({
                    "focus": focus,
                    "status": st,
                    "changed_files": changed,
                    "verdict_after": res["verdict"],
                    "accounted_after": res["accounted"],
                })
                if res["verdict"] != "PASS":
                    break
            else:
                audit_passes.append({
                    "focus": focus,
                    "status": "clean",
                    "changed_files": [],
                    "verdict_after": res["verdict"],
                    "accounted_after": res["accounted"],
                })

    res["decompose_rounds"] = rounds
    if audit_passes:
        res["audit_passes"] = audit_passes
    if worker_error:
        res["worker_error"] = worker_error
    if integrity_violations:
        res["integrity_violations"] = integrity_violations
    if args.json:
        print(json.dumps(res, indent=2, ensure_ascii=False))
    else:
        aud_s = f", {len(audit_passes)} audit pass(es)" if audit_passes else ""
        print(
            f"\nDecompose finished ({rounds} agent round(s){aud_s}): {res['verdict']} | "
            f"accounted={res['accounted']}% | missing_agent_files={len(res['missing_agent_files'])} | "
            f"slim={res['bundle']['paper_slim']}"
        )
    return 0 if res["verdict"] == "PASS" and not res["missing_agent_files"] and not worker_error else 1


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

    p_dec = sub.add_parser("decompose", help="End-to-end extraction + headless agent authoring + validation loop")
    p_dec.add_argument("input", help="arXiv ID, arXiv URL, direct PDF URL, local PDF path, or paper dir")
    p_dec.add_argument("--out", help="Papers root directory (default: ./papers)")
    p_dec.add_argument("--dir", help="Explicit output paper directory")
    p_dec.add_argument("--route", choices=("auto", "pdf", "tex"), default="auto")
    p_dec.add_argument("--ocr", choices=("auto", "force", "off"), default="auto",
                       help="OCR pre-pass mode (auto: image-only scans; force: re-OCR scan images; off: skip)")
    p_dec.add_argument("--max-rounds", type=int, default=3, help="Max agent authoring/fix rounds (default: 3)")
    p_dec.add_argument("--agent", choices=("auto", "droid", "claude", "codex"), default="auto",
                       help="Headless agent CLI to use (default: auto: tries droid, claude, codex)")
    p_dec.add_argument("--agent-cmd", help="Override headless agent command (supports {prompt_file}, {paper_dir})")
    p_dec.add_argument("--model", help="Optional model ID passed to the headless agent CLI")
    p_dec.add_argument("--no-auto-readers", action="store_true", help="Do not auto-run dual-model raster chart readers before authoring")
    p_dec.add_argument("--skip-agent", action="store_true", help="Run deterministic stages only")
    p_dec.add_argument("--audit", action="store_true",
                       help="Run focused independent reviewer passes (figures, tables, claims) after PASS")
    p_dec.add_argument("--audit-focus", default=None,
                       help="Comma-separated subset of audit focuses (figures,tables,claims or all); implies --audit")
    p_dec.add_argument("--audit-agent", choices=("auto", "droid", "claude", "codex"), default=None,
                       help="Optional independent headless agent CLI for audit passes (defaults to --agent)")
    p_dec.add_argument("--audit-model", default=None,
                       help="Optional model ID for audit passes (defaults to --model)")
    p_dec.add_argument("--json", action="store_true")
    p_dec.set_defaults(func=cmd_decompose)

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

    import extract_table as extract_table_mod  # noqa: E402
    p_ext = sub.add_parser(
        "extract",
        help="Multi-paper schema extraction over verified bundles with deterministic verbatim-quote verification",
    )
    extract_table_mod.add_extract_args(p_ext)
    p_ext.set_defaults(func=extract_table_mod.run_cli)

    args = ap.parse_args(argv)
    raise SystemExit(args.func(args))


if __name__ == "__main__":
    main()

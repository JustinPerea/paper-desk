#!/usr/bin/env python3
"""Stage 1b: compile the arXiv TeX source so prepare_tex.py can read .aux/.bbl.

The .aux file gives ground-truth numbers for sections, figures, tables and equations, and the
.bbl file gives formatted references and author-year labels. Compiling ourselves is more
reliable than re-implementing LaTeX numbering or natbib/biblatex formatting.

Supports pdflatex, xelatex, and lualatex (auto-detected from magic comments / packages, with
automatic retry on fontspec/XeTeX/LuaTeX errors) as well as bibtex and biber (biblatex).
Copies raw/src to <paper_dir>/build, runs engine -> bibtex/biber -> engine x2, then compares
the page count with raw/paper.pdf. Skips work if build/<stem>.aux already exists unless --force.
usage: build_tex.py <paper_dir> [--force]
"""
import json, os, pathlib, re, secrets, shutil, sys
import xml.etree.ElementTree as ET
import safe_exec
import texconds

TEX_TIMEOUT = 120
_SAFE_ENV_KEYS = ("PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE")
# The per-user TeX trees, each a fresh empty folder under build/_texmf: TeX, BibTeX and biber find the distribution's
# files and the paper's own, never a file in someone's ~/texmf. TEXMFVAR is where mktexpk and luaotfload write
# (TEXMFCACHE stays the distribution's default, $TEXMFSYSVAR;$TEXMFVAR, so a system font cache is still read).
# TEXMFCNF and every other TEXMF setting come from the distribution's texmf.cnf, never from the environment.
TEXMF_TREES = {"TEXMFHOME": "home", "TEXMFCONFIG": "config", "TEXMFVAR": "var"}


def _tex_env(build):
    """Scrubbed environment that disables shell-escape, confines TeX/BibTeX/Biber file I/O to cwd, and points the
    per-user TeX trees at empty folders under build/_texmf (made here; a _texmf the paper ships is removed)."""
    env = {k: os.environ[k] for k in _SAFE_ENV_KEYS if k in os.environ}
    root = pathlib.Path(build) / "_texmf"
    if root.is_symlink() or root.is_file():
        root.unlink()
    elif root.exists():
        shutil.rmtree(root)
    for var, sub in TEXMF_TREES.items():
        (root / sub).mkdir(parents=True)
        env[var] = str(root / sub)
    env["openin_any"] = "p"
    env["openout_any"] = "p"
    env["shell_escape"] = "f"
    env["shell_escape_commands"] = ""
    return env


# lualatex can't run under openout_any=p: luaotfload must write its font cache and is refused (exit 255, even for an
# empty article), so a paper that needs it stops here with this reason and the run falls back to the PDF route
LUALATEX_REFUSED = ("lualatex is not run: under openout_any=p luaotfload cannot write its font cache, "
                    "so the TeX route cannot build this paper")


def detect_engine(main_src):
    """Choose pdflatex, xelatex, or lualatex from TeX magic comments or Unicode/font packages."""
    m = re.search(r"^\s*%\s*!TEX\s+(?:TS-)?program\s*=\s*(pdflatex|xelatex|lualatex)\b", main_src[:1024], re.I | re.M)
    if m and safe_exec.which(m.group(1).lower()):
        return m.group(1).lower()
    # Strip commented lines before inspecting \usepackage
    active = re.sub(r"(?m)(?<!\\)%.*$", "", main_src)
    if re.search(r"\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(?:luacode|luatexbase|luatextra)\b", active) and safe_exec.which("lualatex"):
        return "lualatex"
    if re.search(r"\\usepackage(?:\[[^\]]*\])?\{[^}]*\b(?:fontspec|unicode-math|xeCJK|polyglossia|xltxtra|xunicode)\b", active):
        if safe_exec.which("xelatex"):
            return "xelatex"
        if safe_exec.which("lualatex"):
            return "lualatex"
    return "pdflatex"


# The biber options biblatex writes into the .bcf (biblatex.sty, "BIBER OPTIONS"); biber applies any option a .bcf names
BIBER_BCF_OPTIONS = frozenset({"output_encoding", "input_encoding", "debug", "mincrossrefs", "minxrefs", "sortcase",
                               "sortupper"})
BCF_MAX_BYTES = 8 << 20
BCF_NS = "{https://sourceforge.net/projects/biblatex}"
BCF_DATASOURCE_ATTRS = frozenset({"type", "datatype", "glob", "encoding"})
# biber with no config file, its data files looked up in the build
BIBER_ARGS = ["--noconf", "--input-directory=."]


def bcf_problem(bcf, build_root):
    """Why biber must not run on this .bcf, or None. Allowed: biblatex's own biber options, and
    datasources of type file and datatype bibtex whose names are relative ASCII paths to regular files inside the build
    folder, with no symbolic link on the way. The file must have the shape biblatex writes: UTF-8, every element in the
    bcf namespace, and nothing but text inside a datasource or an option key."""
    try:
        if bcf.is_symlink() or bcf.stat().st_size > BCF_MAX_BYTES:
            return "the .bcf is a link or too large"
        text = bcf.read_bytes().decode("utf-8")
    except (OSError, UnicodeDecodeError):
        return "the .bcf cannot be read as UTF-8"
    if re.search(r"<!DOCTYPE|<!ENTITY|xinclude", text, re.I):
        return "the .bcf declares a document type, entities or XInclude"
    decl = re.match(r"\s*<\?xml\b[^>]*?\bencoding\s*=\s*[\"']([^\"']*)[\"']", text)
    if text.startswith("\ufeff") or (decl and decl.group(1).lower().replace("-", "") != "utf8"):
        return "the .bcf is not plain UTF-8"
    try:
        root = ET.fromstring(text, parser=ET.XMLParser(target=ET.TreeBuilder(insert_comments=True, insert_pis=True)))
    except ET.ParseError:
        return "the .bcf is not well-formed XML"
    for el in root.iter():
        if not isinstance(el.tag, str):  # a comment or processing instruction, where biblatex puts them
            continue
        if not el.tag.startswith(BCF_NS) or any(k.startswith("{") for k in el.attrib):
            return "the .bcf has an element or attribute outside the bcf namespace"
        if el.tag == BCF_NS + "options" and el.get("component") not in ("biber", "biblatex"):
            return f"the .bcf has options for the component {el.get('component')!r}"
        if el.tag == BCF_NS + "options" and el.get("component") == "biber":
            for key in el.iter(BCF_NS + "key"):
                if len(key) or (key.text or "") not in BIBER_BCF_OPTIONS:
                    return f"the .bcf sets the biber option {key.text!r}"
        if el.tag != BCF_NS + "datasource":
            continue
        name = el.text or ""
        if (len(el) or set(el.attrib) - BCF_DATASOURCE_ATTRS or el.get("type") != "file"
                or el.get("datatype") != "bibtex" or el.get("glob", "false") != "false"):
            return "a .bcf datasource is not a plain BibTeX file"
        rel = pathlib.PurePosixPath(name)
        if (not name or not name.isascii() or name != name.strip() or rel.is_absolute() or ".." in rel.parts
                or "\\" in name or re.search(r"[\x00-\x1f\x7f~*?\[\]{}]|://|^-", name)):
            return f"the .bcf datasource {name!r} is not a plain relative path"
        cur = build_root
        for part in rel.parts:
            cur = cur / part
            if cur.is_symlink():
                return f"the .bcf datasource {name!r} goes through a symbolic link"
        if not cur.resolve().is_relative_to(build_root) or not cur.is_file():
            return f"the .bcf datasource {name!r} is not a file in the build folder"
    return None


def _uses_biblatex(main_src):
    active = re.sub(r"(?m)(?<!\\)%.*$", "", main_src)
    return bool(re.search(r"\\usepackage(?:\[[^\]]*\])?\{[^}]*\bbiblatex\b|\\addbibresource\b|\\printbibliography\b", active))


PROBE_DIR = "_probe"
CONDITIONALS = "conditionals.json"


def _clear(path):
    """Remove a file, link or folder the paper's source or its TeX may have put where the harness writes."""
    if path.is_symlink() or path.is_file():
        path.unlink()
    elif path.exists():
        shutil.rmtree(path)


def _probe_files(build, main_rel, stem):
    """(files prepare_tex resolves, files that may declare flags): every .tex file, the main file and <stem>.bbl;
    and those with every .sty and .cls. Regular files only, as paths relative to the build: a link's target is listed
    under its own name, and _texmf and _probe are skipped."""
    targets, sources = [], []
    for root, dirs, files in os.walk(build):
        here = pathlib.Path(root)
        dirs[:] = sorted(d for d in dirs if not (here == build and d in ("_texmf", PROBE_DIR))
                         and not (here / d).is_symlink())
        for name in sorted(files):
            f = here / name
            if f.is_symlink() or not f.is_file():
                continue
            rel = f.relative_to(build).as_posix()
            if f.suffix in (".tex", ".sty", ".cls", ".bbl", ".ltx"):
                sources.append(rel)
            if f.suffix == ".tex" or rel in (main_rel, f"{stem}.bbl"):
                targets.append(rel)
    return targets, sources


def probe_conditionals(build, main_rel, stem, compile_in, main_code, main_pages, pages):
    """Decide the paper's conditionals with TeX (texconds.py): compile a marked copy of the build once in
    build/_probe with the same engine, flags and environment, and write build/conditionals.json, which prepare_tex.py
    reads. The file is always rewritten, so one the paper's TeX wrote is never read. The probe is trusted only when it
    exits as the last build compile did and typesets the same number of pages. Returns a summary for the build line."""
    targets, sources = _probe_files(build, main_rel, stem)
    texts = [texconds.read(build / rel) for rel in sources]
    flags = texconds.newifs(texts)
    guard = texconds.Guard(texts, flags)
    plan, idx = {}, 0
    for rel in targets:
        t = texconds.read(build / rel)
        found, settings = texconds.scan(t, flags)
        if not found:
            continue
        marked, roles = texconds.markers(t, found, settings, idx, guard)
        idx += len(roles)
        plan[rel] = (t, found, settings, marked, roles)
    probe_dir = build / PROBE_DIR
    _clear(probe_dir)
    _clear(build / "probe.log")
    values, failed = {}, None
    if idx:
        nonce = secrets.token_hex(8)
        shutil.copytree(build, probe_dir, symlinks=True,
                        ignore=lambda d, names: [x for x in names if pathlib.Path(d) == build
                                                 and x in ("_texmf", PROBE_DIR, f"{stem}.pdf")])
        for rel, (_, _, _, marked, _) in plan.items():
            if rel == main_rel:
                marked = texconds.add_definitions(marked, nonce)
            (probe_dir / rel).unlink()
            (probe_dir / rel).write_bytes(marked.encode("latin-1"))
        if main_rel not in plan:
            t = texconds.read(build / main_rel)
            (probe_dir / main_rel).unlink()
            (probe_dir / main_rel).write_bytes(texconds.add_definitions(t, nonce).encode("latin-1"))
        code = compile_in(probe_dir)
        log = probe_dir / f"{stem}.log"
        got = pages(probe_dir / f"{stem}.pdf")
        if code != main_code or got != main_pages:
            failed = (f"the marked copy did not compile like the build (exit {code}, {got} pages; "
                      f"the build: exit {main_code}, {main_pages} pages)")
        elif not log.is_file():
            failed = "the marked copy wrote no log"
        else:
            values = texconds.parse_log(log.read_bytes().decode("latin-1"), nonce)
        if (probe_dir / "probe.log").is_file():
            shutil.copy(probe_dir / "probe.log", build / "probe.log")
        shutil.rmtree(probe_dir)
    files, decided, left = {}, 0, 0
    for rel, (t, found, settings, _, roles) in plan.items():
        entries = texconds.decide(found, settings, roles, values, guard, failed)
        files[rel] = {"sha256": texconds.sha256(t), "conditionals": entries}
        decided += sum(e["value"] is not None for e in entries)
        left += sum(e["value"] is None and e["kind"] != "primitive" for e in entries)
    out = build / CONDITIONALS
    _clear(out)
    out.write_text(json.dumps({"version": 1, "flags": flags, "probe": {"ran": bool(idx), "failed": failed},
                               "files": files}, indent=1))
    return {"probed": bool(idx), "decided": decided, "undecided": left, "probe_failed": failed}


def main(paper_dir, force=False):
    P = pathlib.Path(paper_dir).resolve()
    SRC, BUILD = P / "raw/src", P / "build"

    sys.path.insert(0, str(pathlib.Path(__file__).parent))
    from texmath import find_main

    main_name = find_main(SRC)
    main_rel = pathlib.Path(main_name)
    if main_rel.is_absolute() or ".." in main_rel.parts or main_name.startswith("-"):
        sys.exit(f"unsafe main TeX path: {main_name!r}")
    stem = main_rel.stem

    if (BUILD / f"{stem}.aux").exists() and not force:
        print(f"build exists ({BUILD}); use --force to rebuild")
        return 0
    if BUILD.exists():
        shutil.rmtree(BUILD)
    shutil.copytree(SRC, BUILD, symlinks=True)
    # Remove any symlink inside BUILD that points outside BUILD before invoking TeX
    build_root = BUILD.resolve()
    for p in list(BUILD.rglob("*")):
        if p.is_symlink():
            try:
                if not p.resolve().is_relative_to(build_root):
                    p.unlink()
            except OSError:
                p.unlink()
    if not (BUILD / main_rel).resolve().is_relative_to(build_root):
        sys.exit(f"main TeX file escapes build dir: {main_name!r}")

    env = _tex_env(BUILD)

    def run(cmd, log, timeout=TEX_TIMEOUT, cwd=BUILD):
        try:
            r = safe_exec.run(cmd, cwd=cwd, env=env, capture_output=True, text=True,
                               errors="replace", stdin=safe_exec.DEVNULL, timeout=timeout)
            (cwd / log).write_text(r.stdout + r.stderr)
            return r.returncode
        except safe_exec.TimeoutExpired as ex:
            out = (ex.stdout or "") + (ex.stderr or "")
            if isinstance(out, bytes):
                out = out.decode("utf-8", "replace")
            (cwd / log).write_text(out + f"\n[TIMEOUT after {timeout}s]\n")
            return 124

    main_src = (BUILD / main_rel).read_text(errors="ignore")
    engine = detect_engine(main_src)
    if engine == "lualatex":
        sys.exit(LUALATEX_REFUSED)
    is_biblatex = _uses_biblatex(main_src)

    bibs = [b.strip() for m in re.finditer(r"^[^%\n]*\\(?:bibliography|addbibresource)\{([^}]*)\}", main_src, re.M)
            for b in m.group(1).split(",") if b.strip()]
    def _bib_inside(b):
        p = BUILD / (b if b.endswith(".bib") else b + ".bib")
        return p.resolve().is_relative_to(build_root) and p.is_file()
    have_bib = bool(bibs) and all(_bib_inside(b) for b in bibs)

    def _bbl_entries(f):
        t = f.read_text(errors="ignore")
        return t.count("\\bibitem") + t.count("\\entry{")

    shipped = sorted(BUILD.glob("*.bbl"), key=lambda f: -_bbl_entries(f))
    use_shipped = bool(bibs) and not have_bib and bool(shipped) and _bbl_entries(shipped[0]) > 0
    if use_shipped and shipped[0].name != f"{stem}.bbl":
        # arXiv sources often ship the .bbl under the .bib's name, sometimes next to a stale empty <main>.bbl
        shutil.copy(shipped[0], BUILD / f"{stem}.bbl")

    def compile_cmd(eng):
        return [eng, "-no-shell-escape", "-interaction=nonstopmode", "-halt-on-error", "--", main_name]

    codes = [run(compile_cmd(engine), "l1.log")]
    # If pdflatex failed because an included package/class requires XeTeX or LuaTeX, retry automatically
    if codes[0] != 0 and engine == "pdflatex":
        log1 = (BUILD / "l1.log").read_text(errors="ignore")
        retry_eng = None
        if re.search(r"LuaTeX is required|requires LuaTeX", log1, re.I) and safe_exec.which("lualatex"):
            retry_eng = "lualatex"
        elif re.search(r"fontspec|XeTeX is required|requires XeTeX|XeTeX or LuaTeX", log1, re.I):
            retry_eng = "xelatex" if safe_exec.which("xelatex") else ("lualatex" if safe_exec.which("lualatex") else None)
        if retry_eng == "lualatex":
            sys.exit(LUALATEX_REFUSED)
        if retry_eng:
            engine = retry_eng
            codes = [run(compile_cmd(engine), "l1.log")]

    aux = (BUILD / f"{stem}.aux").read_text(errors="ignore") if (BUILD / f"{stem}.aux").exists() else ""
    bib_mode = "shipped .bbl" if use_shipped else "inline/none"
    bcf = BUILD / f"{stem}.bcf"
    if (is_biblatex or bcf.exists()) and not use_shipped:
        if bcf.exists() and safe_exec.which("biber"):
            why = bcf_problem(bcf, build_root)
            if why:
                sys.exit(f"biber not run: {why}")
            brc = run(["biber", *BIBER_ARGS, f"--output-file={stem}.bbl", "--", stem], "b.log")
            codes.append(brc)
            if brc == 0:
                bib_mode = "biber"
            elif shipped and _bbl_entries(shipped[0]) > 0:
                shutil.copy(shipped[0], BUILD / f"{stem}.bbl")
                bib_mode = "shipped .bbl"
                print("WARNING: biber failed (see build/b.log); using shipped .bbl")
            else:
                print(f"WARNING: biber failed (exit {brc}; see build/b.log)")
                bib_mode = "biber-failed"
        elif "\\bibdata" in aux:
            codes.append(run(["bibtex", stem], "b.log"))
            bib_mode = "bibtex"
    elif "\\bibdata" in aux and not use_shipped:
        codes.append(run(["bibtex", stem], "b.log"))
        bib_mode = "bibtex"

    codes += [run(compile_cmd(engine), "l2.log"), run(compile_cmd(engine), "l3.log")]

    pdf = BUILD / f"{stem}.pdf"
    if not pdf.exists():
        sys.exit(f"compile failed (engine={engine}, exit codes {codes}); see {BUILD}/l1.log")

    def pages(path):
        if not path.exists():
            return None
        out = safe_exec.run(["pdfinfo", "--", str(path)], capture_output=True, text=True, timeout=30).stdout
        m = re.search(r"Pages:\s+(\d+)", out)
        return int(m.group(1)) if m else None

    ours, theirs = pages(pdf), pages(P / "raw/paper.pdf")
    conds = probe_conditionals(BUILD, main_rel.as_posix(), stem, lambda cwd: run(compile_cmd(engine), "probe.log",
                                                                                 cwd=cwd),
                               codes[-1], ours, pages)
    undefined = len(re.findall(r"undefined", (BUILD / f"{stem}.log").read_text(errors="ignore")))
    print(json.dumps({"main": main_name, "engine": engine, "bibliography": bib_mode,
                      "exit_codes": codes, "pages_built": ours, "pages_arxiv": theirs, "undefined_warnings": undefined,
                      "conditionals": conds}))
    if theirs is not None and ours != theirs:
        print("WARNING: page count differs from the arXiv PDF; numbering may still be fine, "
              "but check that the build used the same packages/fonts")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1], force="--force" in sys.argv[2:]))

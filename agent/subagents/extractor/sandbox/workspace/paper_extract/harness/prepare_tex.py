#!/usr/bin/env python3
"""Stage 2: prepare LaTeX for pandoc and pull non-prose objects into a manifest.

Inputs : <paper_dir>/raw/src (arXiv source), <paper_dir>/build (compiled .aux/.bbl)
Outputs: <paper_dir>/work/body.tex      prose with citations/refs resolved and placeholders
         <paper_dir>/work/manifest.json figures, tables, equations, prompts, labels, citations,
                                        bibliography, abstract, source comments
"""
import json, locale, os, re, sys, pathlib
from collections import Counter
from texmath import find_group, brace_ends, cell_to_text, find_main
import texconds
import texmath

P = pathlib.Path(sys.argv[1]).resolve()
SRC, BUILD, WORK = P / "raw/src", P / "build", P / "work"
WORK.mkdir(exist_ok=True)

main_name = find_main(SRC)
stem = pathlib.Path(main_name).stem


# ---------- conditionals TeX decided (build/conditionals.json, from build_tex.py's probe) ----------
def _conditionals():
    f = BUILD / "conditionals.json"
    try:
        d = json.loads(f.read_text()) if f.is_file() and not f.is_symlink() else {}
    except (OSError, ValueError):
        d = {}
    d = d if isinstance(d, dict) else {}
    flags = [x for x in d.get("flags", []) if isinstance(x, str)] if isinstance(d.get("flags"), list) else []
    files = d.get("files") if isinstance(d.get("files"), dict) else {}
    return flags, files


COND_FLAGS, COND_FILES = _conditionals()
COND_DONE = {}     # rel -> (conditionals resolved, conditionals left), or None when the file changed


def read_source(f, rel):
    """A source file's text as read_text(errors="ignore") gives it, with every conditional TeX decided for this file
    (rel: its path under raw/src and build) replaced by the branch TeX took. A file whose bytes differ from the ones
    the probe marked is read as it is."""
    entry = COND_FILES.get(rel)
    if not (isinstance(entry, dict) and isinstance(entry.get("conditionals"), list)):
        return f.read_text(errors="ignore")
    t = f.read_bytes().decode("latin-1")
    if entry.get("sha256") != texconds.sha256(t):
        COND_DONE[rel] = None
        return f.read_text(errors="ignore")
    t, left = texconds.resolve(t, COND_FLAGS, entry["conditionals"])
    COND_DONE[rel] = (sum(1 for e in entry["conditionals"] if isinstance(e, dict) and e.get("value") in ("T", "F")),
                      len(left))
    # the cuts fall next to ASCII bytes, so no UTF-8 sequence is split; read_text's newline translation follows
    text = t.encode("latin-1").decode(locale.getpreferredencoding(False), "ignore")
    return text.replace("\r\n", "\n").replace("\r", "\n")


# ---------- comments ----------
def strip_comments(tex):
    kept, comments, block, block_start = [], [], [], None
    for n, line in enumerate(tex.split("\n"), 1):
        m = re.search(r"(?:^|[^\\])(?:\\\\)*(%)", line)
        if m:
            body, com = line[:m.start(1)], line[m.start(1) + 1:]
            if body.strip() == "" and com.strip():
                if block_start is None:
                    block_start = n
                block.append(com)
            elif block:
                comments.append({"start_line": block_start, "text": "\n".join(block)})
                block, block_start = [], None
            if body.strip() == "":
                if not com.strip() and not block:
                    kept.append("")
                elif body == "" and com.strip() == "":
                    kept.append("")
                # whole-line comment: drop line entirely so paragraphs are not split
                continue
            kept.append(body)
        else:
            if block:
                comments.append({"start_line": block_start, "text": "\n".join(block)})
                block, block_start = [], None
            kept.append(line)
    if block:
        comments.append({"start_line": block_start, "text": "\n".join(block)})
    return "\n".join(kept), comments


# ---------- multi-file sources: inline \input / \include after stripping each file's comments ----------
comments = []


SRC_ROOT = SRC.resolve()


def _safe_under(root, cand):
    try:
        r = cand.resolve()
        return r if r.is_relative_to(root) else None
    except OSError:
        return None


def load(name, depth=0):
    f = _safe_under(SRC_ROOT, SRC / name)
    if not (f and f.is_file()):
        f = _safe_under(SRC_ROOT, SRC / (name + ".tex"))
    if not (f and f.is_file()) or depth > 20:
        print(f"WARNING missing or unsafe input file {name}")
        return ""
    rel = f.relative_to(SRC_ROOT).as_posix()
    text, com = strip_comments(read_source(f, rel))
    comments.extend({"file": rel, **c} for c in com)
    return re.sub(r"\\(?:input|include)\s*\{([^}]+)\}", lambda m: load(m.group(1).strip(), depth + 1), text)


tex = texconds.drop_setters(load(main_name), COND_FLAGS)


def _preamble_with_styles(preamble):
    """The preamble with each class or package file the source ships put in at the line that loads it (once each),
    comments removed: the definitions in the order TeX reads them."""
    seen = set()

    def style(name, ext, depth):
        rel = name.strip() + ext
        if not name.strip() or rel in seen or depth > 4:
            return ""
        seen.add(rel)
        f = SRC_ROOT / rel
        if not (f.is_file() and not f.is_symlink() and f.resolve().is_relative_to(SRC_ROOT)):
            return ""
        return expand(strip_comments(read_source(f, pathlib.PurePath(rel).as_posix()))[0], depth + 1)

    def expand(t, depth):
        return re.sub(r"\\(documentclass|usepackage|RequirePackage|LoadClass)\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}",
                      lambda m: m.group(0) + "\n" + "\n".join(
                          style(n, ".cls" if m.group(1) in ("documentclass", "LoadClass") else ".sty", depth)
                          for n in m.group(2).split(",")), t)

    return expand(strip_comments(preamble)[0], 0)


# the preamble and the class and package files the source ships, before the paper's own definitions are removed below
STYLE_DEFS = _preamble_with_styles(tex.split("\\begin{document}")[0])
SUBSCRIPT_DIGITS = str.maketrans("0123456789", "₀₁₂₃₄₅₆₇₈₉")
SUPERSCRIPT_CHARGE = str.maketrans("0123456789+-", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻")


def _ce(m):
    """mhchem \\ce{H2O}, \\ce{OH+}, \\ce{Fe^{2+}} as printed: subscript counts and a raised charge."""
    f = m.group(1).strip()
    mc = re.fullmatch(r"(.*?)((?:\^?\{?\d*[+-]+\}?)?)", f)
    body, charge = mc.group(1), re.sub(r"[\^{}]", "", mc.group(2) or "")
    body = re.sub(r"(?<=[A-Za-z)\]])(\d+)", lambda d: d.group(1).translate(SUBSCRIPT_DIGITS), body)
    return body + charge.translate(SUPERSCRIPT_CHARGE)


tex = re.sub(r"\\ce\s*\{([^{}]*)\}", _ce, tex)
# A&A's acknowledgements environment is a run-in paragraph; acmart's acks is an unnumbered section
tex = re.sub(r"\\begin\{acknowledgements?\}", r"\\paragraph{Acknowledgements.}", tex)
tex = re.sub(r"\\end\{acknowledgements?\}", "", tex)
tex = re.sub(r"\\begin\{acks\}", r"\\section*{Acknowledgments}", tex)
tex = re.sub(r"\\end\{acks\}", "", tex)


# ---------- macros ----------
# the reference list's own commands: the bibliography step reads them, so no definition may expand them first
# (2611.33402v1's acl.sty defines \newblock as \hskip glue, which left "hskip .11em plus .33em minus -.07em" in its
# references and merged each entry's blocks)
BBL_STRUCTURE = {"newblock", "bibitem", "etalchar", "bibinfo", "bibfield", "bibnamefont", "bibfnamefont",
                 "citenamefont", "url", "doi", "showarticletitle", "shownote", "showURL", "showeprint"}


def collect_macros(text, package=False):
    """name -> (number of args, body, default for an optional first arg or None).

    From .sty files only new user-level macros are taken: redefinitions and @-internals (\\maketitle and
    friends) are class/package machinery, not paper notation."""
    macros = {}
    ends = brace_ends(text)

    def body_at(m):
        """The braced body that starts at the end of m, or None when its braces never close: a definition that
        changes catcodes or opens a conditional (\\def\\x{\\iffalse}\\fi) is skipped, not fatal. Read from one brace
        table, so a file full of unclosed definitions is still read in one pass."""
        k = m.end() - 1
        e = ends.get(k, -1)
        return text[k + 1:e - 1] if e != -1 else None

    for m in re.finditer(r"\\(re|provide)?newcommand\*?\s*\{?\\([A-Za-z]+)\}?\s*(?:\[(\d)\])?\s*(\[[^\]]*\])?\s*\{", text):
        if (body := body_at(m)) is None:
            continue
        if package and (m.group(1) == "re" or "@" in body):
            continue
        if re.fullmatch(r"label(?:enum|item)i{1,4}", m.group(2)):   # list labels: explicit_items reads them
            continue
        body = body.replace("\\xspace", "")  # the source keeps its own spaces once the macro is substituted
        macros[m.group(2)] = (int(m.group(3) or 0), body, m.group(4)[1:-1] if m.group(4) else None)
    for m in re.finditer(r"\\DeclareRobustCommand\*?\s*\{?\\([A-Za-z]+)\}?\s*(?:\[(\d)\])?\s*\{", text):
        if (body := body_at(m)) is None or (package and "@" in body):
            continue
        macros[m.group(1)] = (int(m.group(2) or 0), body, None)
    for m in re.finditer(r"\\def\\([A-Za-z]+)\s*\{", text):
        if (body := body_at(m)) is None or (package and "@" in body):
            continue
        macros.setdefault(m.group(1), (0, body, None))
    for m in re.finditer(r"\\DeclareMathOperator(\*?)\s*\{\\([A-Za-z]+)\}\s*\{", text):
        if (op := body_at(m)) is None:
            continue
        macros[m.group(2)] = (0, "\\operatorname" + m.group(1) + "{" + op + "}", None)
    # \url and \doi are also body commands a paper may define for itself; the rest exist only in a reference list
    return {k: v for k, v in macros.items() if k not in BBL_STRUCTURE - {"url", "doi"}}


def remove_definitions(text):
    """Drop macro/environment definitions with brace matching (bodies may span lines)."""
    # list labels set in the body (\renewcommand{\labelenumi}{..} inside an enumerate) are kept for explicit_items
    head = re.compile(r"\\(?:(?:re|provide)?newcommand\*?\s*(?!\{?\\label(?:enum|item)i{1,4}\b)(?:\{\\[A-Za-z@]+\}|\\[A-Za-z@]+)\s*(?:\[\d\])?\s*(?:\[[^\]]*\])?"
                      r"|def\s*\\[A-Za-z@]+[^{]*"
                      r"|(?:re)?newenvironment\*?\s*\{[^}]*\}\s*(?:\[\d\])?\s*(?:\[[^\]]*\])?"
                      r"|DeclareMathOperator\*?\s*\{\\[A-Za-z]+\}"
                      r"|newtheorem\*?\s*\{[^}]*\}\s*(?:\[[^\]]*\])?"
                      r"|newcolumntype\s*\{[^}]*\}\s*(?:\[\d\])?)\s*\{")
    out, pos = [], 0
    while (m := head.search(text, pos)):
        _, end = find_group(text, m.end() - 1)
        if m.group(0).startswith("\\renewenvironment") or m.group(0).startswith("\\newenvironment"):
            j = end
            while j < len(text) and text[j] in " \t\n":
                j += 1
            if j < len(text) and text[j] == "{":
                _, end = find_group(text, j)
        tail = re.match(r"[ \t]*(?:\[[^\]]*\])?[ \t]*\n?", text[end:])  # \newtheorem{x}{X}[section] and the line end
        out.append(text[pos:m.start()])
        pos = end + (tail.end() if tail else 0)
    out.append(text[pos:])
    text = "".join(out)
    return re.sub(r"\\let\s*\\[A-Za-z@]+\s*=?\s*\\[A-Za-z@]+|\\makeat(?:letter|other)\b", "", text)


macros = {}
for sty in SRC.glob("*.sty"):
    # comments first: a package's change log quotes code with unbalanced braces (fancyhdr's
    # "\\renewcommand{\\headrulewidth}{\\iffloatpage...")
    macros.update(collect_macros(strip_comments(sty.read_text(errors="ignore"))[0], package=True))
PAPER_MACROS = collect_macros(tex)
macros.update(PAPER_MACROS)
# astronomy's plain-TeX "less/greater than about" macros (\halign boxes) print as ≲ and ≳
for _n, _sym in (("la", "\\lesssim"), ("ga", "\\gtrsim"), ("lsim", "\\lesssim"), ("gsim", "\\gtrsim")):
    if _n in macros and re.search(r"\\(?:halign|lower|raise|vcenter|offinterlineskip)", macros[_n][1]):
        macros[_n] = (0, _sym, None)
def simple_environments(text):
    """Zero-argument \\newenvironment{name}{begin}{end} definitions (theorem-like wrappers, proof sketches)."""
    envs = {}
    for m in re.finditer(r"\\(?:re)?newenvironment\*?\s*\{(\w+)\}\s*\{", text):
        begin, j = find_group(text, m.end() - 1)
        while j < len(text) and text[j] in " \t\n":
            j += 1
        if j < len(text) and text[j] == "{" and "@" not in begin:
            envs[m.group(1)] = (begin, find_group(text, j)[0])
    return envs

user_envs = simple_environments(tex)
theorems = {m.group(1): m.group(2) for m in re.finditer(r"\\newtheorem\*?\{(\w+)\}(?:\[\w+\])?\{([^}]*)\}", tex)}
tex = remove_definitions(tex)
for name in sorted(macros, key=len, reverse=True):
    nargs, body, _ = macros[name]
    if nargs == 0:
        pat = re.compile(r"\\" + name + r"(?![A-Za-z])(\{\})?")
        tex = pat.sub(body.rstrip("~").replace("\\", "\\\\"), tex)
# CVPR/ICCV styles end \eg, \vs, \etal with \onedot: a period unless one follows (its @-body is never collected)
if "onedot" not in macros:
    tex = re.sub(r"\\onedot(?![A-Za-z])(\{\})?(\.)?", ".", tex)


def expand_arg_macros(text):
    """Substitute macros that take arguments (\\name{a}{b} -> body with #1, #2)."""
    for name in sorted((n for n in macros if macros[n][0] > 0), key=len, reverse=True):
        nargs, body, default = macros[name]
        pat, pos, guard = re.compile(r"\\" + name + r"(?![A-Za-z])"), 0, 0
        while (m := pat.search(text, pos)) and guard < 20000:
            guard += 1
            i, args = m.end(), []
            if default is not None:
                j = i
                while j < len(text) and text[j] in " \t":
                    j += 1
                if j < len(text) and text[j] == "[":
                    close = text.index("]", j)
                    args.append(text[j + 1:close])
                    i = close + 1
                else:
                    args.append(default)
            while len(args) < nargs:
                j = i
                while j < len(text) and text[j] in " \t\n" and text[j:j + 2] != "\n\n":
                    j += 1
                if j < len(text) and text[j] == "{":
                    a, i = find_group(text, j)
                    args.append(a)
                elif j < len(text) and text[j] == "\\":
                    cw = re.match(r"\\([A-Za-z]+|.)", text[j:])
                    args.append(cw.group(0))
                    i = j + len(cw.group(0))
                elif j < len(text) and not text[j].isspace() and text[j] not in "}[]":
                    args.append(text[j])
                    i = j + 1
                else:
                    break
            if len(args) < nargs:  # the definition itself, or a malformed use
                pos = m.end()
                continue
            rep = re.sub(r"#([1-9])", lambda pm: args[int(pm.group(1)) - 1] if int(pm.group(1)) <= len(args) else pm.group(0), body)
            text = text[:m.start()] + rep + text[i:]
            pos = m.start()
    return text


# ---------- aux: labels and citations ----------
aux = (BUILD / f"{stem}.aux").read_text(errors="ignore")
# The .aux is written by the paper's TeX, so a number or page in it is whatever the author made it. A float number
# names a file (fig12, table03) only when it is 1 to 4 ASCII digits; a page is kept only as ASCII digits.
FLOAT_NUM = re.compile(r"[0-9]{1,4}")
PAGE_NUM = re.compile(r"[0-9]{1,5}")
labels = {}
# \newlabel{key}{{number}{page}...}; a \tag'd number is braced once more ({{{HAM1}}{5}...})
for m in re.finditer(r"\\newlabel\{([^}]*)\}\{\{\{?([^{}]*)\}?\}\{([^}]*)\}", aux):
    if not m.group(1).endswith("@cref"):
        labels[m.group(1)] = {"number": m.group(2), "page": m.group(3) if PAGE_NUM.fullmatch(m.group(3)) else None,
                              "printed_page": m.group(3)}
for m in re.finditer(r"\\newlabel\{([^}]*)\}\{\{([^}]*)\}\{([^}]*)\}", aux):
    if not m.group(1).endswith("@cref") and m.group(1) not in labels:
        labels[m.group(1)] = {"number": m.group(2), "page": m.group(3) if PAGE_NUM.fullmatch(m.group(3)) else None,
                              "printed_page": m.group(3)}
# a label defined twice points wherever LaTeX last put it; it cannot confirm a number
for _k, _c in Counter(re.findall(r"\\newlabel\{([^}]*)\}", aux)).items():
    if _c > 1 and _k in labels:
        labels[_k]["duplicate"] = True
# hyperref anchors ("table.caption.3", "section.2") say what kind of object a label points to
# .aux pages are printed page numbers, which restart in many appendices; the anchor's named destination
# in the compiled PDF gives the physical page.
try:
    import pymupdf
    _dests = pymupdf.open(BUILD / f"{stem}.pdf").resolve_names()
except Exception:
    _dests = {}
for m in re.finditer(r"\\newlabel\{([^}]*)\}.*\{(([A-Za-z@]+)\.[^{}]*)\}\{[^{}]*\}\}\s*$", aux, re.M):
    if m.group(1) in labels:
        lab = labels[m.group(1)]
        lab["kind"] = m.group(3)
        if m.group(2) in _dests:
            lab["page"] = str(_dests[m.group(2)]["page"] + 1)
# cleveref writes \newlabel{key@cref}{{[type][...]...}...}, giving the exact counter type for custom boxes/theorems
for m in re.finditer(r"\\newlabel\{([^}]*)@cref\}\{\{\[([^\]]+)\]", aux):
    if m.group(1) in labels:
        labels[m.group(1)]["cref_type"] = m.group(2)
cites = {}
for m in re.finditer(r"\\bibcite\{([^}]*)\}\{", aux):
    key = m.group(1)
    raw, _ = find_group(aux, m.end() - 1)
    # natbib author-year format: {{num}{year}{{short_author}}{{long_author}}}
    if raw.startswith("{"):
        p = 0
        fields = []
        while p < len(raw) and len(fields) < 4:
            while p < len(raw) and raw[p] in " \t\n":
                p += 1
            if p < len(raw) and raw[p] == "{":
                grp, p = find_group(raw, p)
                fields.append(grp)
            else:
                break
        if len(fields) >= 3 and re.fullmatch(r"[0-9]{1,6}", fields[0].strip()) and fields[2].startswith("{"):
            short_raw, _ = find_group(fields[2], 0)
            year = re.sub(r"[{}]", "", fields[1]).strip()
            label = cell_to_text(short_raw.replace("~", " "), bold_markdown=False).strip()
            if label:
                cites[key] = {"n": int(fields[0].strip()), "year": year, "label": label, "style": "author-year"}
                continue
    # plain/numeric styles: \bibcite{key}{12}, natbib numeric: {{12}{}{{}}{{}}}
    n = find_group(raw, 0)[0] if raw.startswith("{") else raw
    # alpha styles: RWC{\etalchar{+}}19 or RWC{$^{+}$}19 prints RWC+19
    n = re.sub(r"\\etalchar\s*\{([^{}]*)\}", r"\1", n)
    n = re.sub(r"\$\^\{?([^{}$]*)\}?\$", r"\1", n).replace("{", "").replace("}", "").strip()
    cites[key] = {"n": int(n) if re.fullmatch(r"[0-9]{1,6}", n) else n, "year": "", "label": n, "style": "numeric"}
_DOC_CLS_M = re.search(r"\\documentclass\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}", tex)
_CLASS_OPTS = (_DOC_CLS_M.group(1) or "") if _DOC_CLS_M else ""
_CLASS = _DOC_CLS_M.group(2) if _DOC_CLS_M else ""
natbib_opts = ",".join(x for tup in re.findall(r"\\PassOptionsToPackage\{([^}]*)\}\{natbib\}|\\usepackage\[([^\]]*)\]\{natbib\}"
                                               r"|\\setcitestyle\{([^}]*)\}", tex) for x in tup if x)
_acmart_numeric = (_CLASS == "acmart"
                   and not re.search(r"\bauthoryear\b", _CLASS_OPTS)
                   and not re.search(r"\\citestyle\{acmauthoryear\}", tex))
if re.search(r"\bnumbers\b|\bsuper\b", natbib_opts) or _acmart_numeric:  # natbib still writes author-year labels to the .aux
    for c in cites.values():
        c["style"] = "numeric"
sort_cites = "sort" in natbib_opts or _acmart_numeric
compress_cites = "compress" in natbib_opts or _acmart_numeric
style = "numeric" if cites and all(c["style"] == "numeric" for c in cites.values()) else "author-year"


def cite_text(keys, cmd, notes):
    ks = [k.strip() for k in keys.split(",") if k.strip()]
    pre, post = (notes + [None, None])[:2] if len(notes) == 2 else (None, notes[0] if notes else None)
    if style == "numeric" or (ks and all(cites.get(k, {}).get("style") == "numeric" for k in ks)):
        known = [cites[k] for k in ks if k in cites]
        named = lambda c: c["label"] if c["label"] != str(c["n"]) else None
        if cmd == "author" and all(named(c) for c in known):
            return ", ".join(named(c) for c in known)
        if cmd == "t" and all(named(c) for c in known):
            return "; ".join(f"{named(c)} [{c['n']}]" for c in known)
        nums = [cites[k]["n"] if k in cites else f"UNRESOLVED CITATION {k}" for k in ks]
        if sort_cites and all(isinstance(n, int) for n in nums):
            nums = sorted(nums)
        if compress_cites and all(isinstance(n, int) for n in nums):
            runs = []
            for n in nums:
                if runs and n == runs[-1][-1] + 1:
                    runs[-1].append(n)
                else:
                    runs.append([n])
            nums = [f"{r[0]}–{r[-1]}" if len(r) >= 3 else ", ".join(map(str, r)) for r in runs]
        return "[" + (f"{pre} " if pre else "") + ", ".join(map(str, nums)) + (f", {post}" if post else "") + "]"
    if sort_cites and len(ks) > 1 and all(k in cites and isinstance(cites[k].get("n"), int) for k in ks):
        ks = sorted(ks, key=lambda k: cites[k]["n"])
    if compress_cites and cmd not in ("t", "author", "year") and len(ks) > 1 and all(k in cites for k in ks):
        grouped = []
        for k in ks:
            c = cites[k]
            if grouped and grouped[-1][0] == c["label"]:
                grouped[-1][1].append(c["year"])
            else:
                grouped.append((c["label"], [c["year"]]))
        parts = []
        for lab, yrs in grouped:
            y_out = []
            for y in yrs:
                if y_out and len(y) == 5 and len(y_out[-1]) >= 5 and y[:4] == y_out[-1][:4] and y[4].isalpha():
                    y_out[-1] = f"{y_out[-1]},{y[4]}"
                else:
                    y_out.append(y)
            parts.append(f"{lab}, {', '.join(y_out)}")
    else:
        parts = []
        for k in ks:
            c = cites.get(k)
            if not c:
                parts.append(f"[UNRESOLVED CITATION {k}]")
            elif cmd in ("t", "author"):
                parts.append(c["label"] + ("" if cmd == "author" else f" ({c['year']})"))
            elif cmd == "year":
                parts.append(c["year"])
            else:
                parts.append(f"{c['label']}, {c['year']}")
    body = ("; " if cmd != "author" else ", ").join(parts)
    if cmd in ("t", "author", "year", "alp"):
        return body + (f", {post}" if post and cmd == "alp" else "")
    return "(" + (f"{pre} " if pre else "") + body + (f", {post}" if post else "") + ")"


# If biblatex was used, .aux has \abx@aux@cite instead of \bibcite; pre-populate cites from biblatex .bbl entries
_bbl_pre = read_source(BUILD / f"{stem}.bbl", f"{stem}.bbl") if (BUILD / f"{stem}.bbl").exists() else ""
_biblatex_entries = []
if not cites and "\\entry{" in _bbl_pre:
    _is_num_bl = bool(re.search(r"\\usepackage\[[^\]]*style=(?:numeric|ieee|nature|science)", tex))
    _pos_bl = 0
    while (em := re.search(r"\\entry\{([^}]*)\}\{([^}]*)\}", _bbl_pre[_pos_bl:])):
        ekey = em.group(1)
        ebody_start = _pos_bl + em.end()
        ebody_end = _bbl_pre.find("\\endentry", ebody_start)
        if ebody_end == -1:
            break
        ebody = _bbl_pre[ebody_start:ebody_end]
        _pos_bl = ebody_end + len("\\endentry")
        # Extract authors from \name{author}{N}{}{...} (family={X}, given={Y})
        families = re.findall(r"family=\{((?:[^{}]|\{[^{}]*\})*)\}", ebody)
        givens = re.findall(r"given=\{((?:[^{}]|\{[^{}]*\})*)\}", ebody)
        def _bl_field(name):
            fm = re.search(r"\\field\{" + name + r"\}\s*\{", ebody)
            return cell_to_text(find_group(ebody, fm.end() - 1)[0], bold_markdown=False).strip() if fm else ""
        def _bl_verb(name):
            vm = re.search(r"\\verb\{" + name + r"\}\s*\n([^\n]+)", ebody)
            return vm.group(1).strip() if vm else ""
        title = _bl_field("title")
        year = _bl_field("year") or _bl_field("date")[:4]
        journal = _bl_field("journaltitle") or _bl_field("booktitle")
        vol, num_f, pgs = _bl_field("volume"), _bl_field("number"), _bl_field("pages")
        doi_v, url_v = _bl_verb("doi"), _bl_verb("url")
        auth_pairs = [f"{cell_to_text(g, False)} {cell_to_text(f, False)}".strip() for f, g in zip(families, givens)] or [cell_to_text(f, False) for f in families]
        authors = ", ".join(auth_pairs)
        short = (cell_to_text(families[0], False) + (" et al." if len(families) > 2 else f" and {cell_to_text(families[1], False)}" if len(families) == 2 else "")) if families else ekey
        n_idx = len(_biblatex_entries) + 1
        cites[ekey] = {"n": n_idx, "year": year, "label": str(n_idx) if _is_num_bl else short,
                       "style": "numeric" if _is_num_bl else "author-year"}
        venue_parts = [p for p in (journal, f"{vol}({num_f})" if vol and num_f else vol, pgs, f"({year})" if year else "", f"doi:{doi_v}" if doi_v else "", url_v) if p]
        printed = [p for p in (authors, title, " ".join(venue_parts)) if p]
        _biblatex_entries.append({
            "key": ekey, "label": str(n_idx) if _is_num_bl else f"{short}, {year}", "number": n_idx,
            "authors": authors, "title": title, "venue": " ".join(venue_parts),
            "urls": [u for u in (url_v, f"https://doi.org/{doi_v}" if doi_v else "") if u],
            "printed": printed,
        })
    style = "numeric" if cites and all(c["style"] == "numeric" for c in cites.values()) else "author-year"


def cite_sub(m):
    pre_cmd, post_cmd = m.group(2) or "", m.group(3) or ""
    if pre_cmd in ("paren", "auto", "foot", "full"):
        cmd = "p"
    elif pre_cmd == "text":
        cmd = "t"
    else:
        cmd = {"": "p", "p": "p", "t": "t", "author": "author", "year": "year", "alp": "alp", "alt": "t",
               "yearpar": "year"}.get(post_cmd, "p")
    notes = [n for n in re.findall(r"\[([^\]]*)\]", m.group(4) or "")]
    return (" " if m.group(1) else "") + cite_text(m.group(5), cmd, notes)


tex = re.sub(r"(~?)\\(paren|text|auto|foot|full|)cite(p|t|author|year|alp|alt|yearpar|)\*?((?:\[[^\]]*\]){0,2})\{([^}]*)\}", cite_sub, tex)
KIND_NAMES = {"section": "Section", "subsection": "Section", "subsubsection": "Section", "appendix": "Appendix",
              "table": "Table", "figure": "Figure", "equation": "Equation", "theorem": "Theorem", "lemma": "Lemma",
              "proposition": "Proposition", "corollary": "Corollary", "definition": "Definition", "algorithm": "Algorithm"}

# cleveref defaults + \crefname/\Crefname overrides, read with the class and package files the source ships (2611.33896v1's
# class loads cleveref with noabbrev)
_pre_cref = STYLE_DEFS
_cref_opts = set(re.findall(r"[A-Za-z]+", " ".join(re.findall(r"\\(?:usepackage|RequirePackage)\s*\[([^\]]*)\]\s*\{cleveref\}",
                                                               _pre_cref))))
_cref_noabbrev = "noabbrev" in _cref_opts
_cref_cap = ("capitalize" in _cref_opts) or ("capitalise" in _cref_opts)
CREF_LOWER = {
    "section": ("section", "sections"), "subsection": ("section", "sections"), "subsubsection": ("section", "sections"),
    # cleveref's English names: a section after \appendix is an appendix at every level
    "appendix": ("appendix", "appendices"), "subappendix": ("appendix", "appendices"),
    "subsubappendix": ("appendix", "appendices"),
    "table": ("table", "tables"),
    "figure": ("figure", "figures") if _cref_noabbrev else ("fig.", "figs."),
    "equation": ("equation", "equations") if _cref_noabbrev else ("eq.", "eqs."),
    "theorem": ("theorem", "theorems"), "lemma": ("lemma", "lemmas"),
    "proposition": ("proposition", "propositions"), "corollary": ("corollary", "corollaries"),
    "definition": ("definition", "definitions"), "algorithm": ("algorithm", "algorithms"),
}
CREF_UPPER = {
    "section": ("Section", "Sections"), "subsection": ("Section", "Sections"), "subsubsection": ("Section", "Sections"),
    "appendix": ("Appendix", "Appendices"), "subappendix": ("Appendix", "Appendices"),
    "subsubappendix": ("Appendix", "Appendices"),
    "table": ("Table", "Tables"),
    "figure": ("Figure", "Figures"), "equation": ("Equation", "Equations"),
    "theorem": ("Theorem", "Theorems"), "lemma": ("Lemma", "Lemmas"),
    "proposition": ("Proposition", "Propositions"), "corollary": ("Corollary", "Corollaries"),
    "definition": ("Definition", "Definitions"), "algorithm": ("Algorithm", "Algorithms"),
}
if _cref_cap:
    CREF_LOWER = {k: (s[0].upper() + s[1:], p[0].upper() + p[1:]) for k, (s, p) in CREF_LOWER.items()}
for _cm in re.finditer(r"\\(crefname|Crefname)\{([^}]*)\}\{([^}]*)\}\{([^}]*)\}", _pre_cref):
    (CREF_UPPER if _cm.group(1) == "Crefname" else CREF_LOWER)[_cm.group(2).strip()] = (
        cell_to_text(_cm.group(3), bold_markdown=False).strip(),
        cell_to_text(_cm.group(4), bold_markdown=False).strip(),
    )


def _join_and(items):
    if len(items) <= 1:
        return "".join(items)
    if len(items) == 2:
        return f"{items[0]} and {items[1]}"
    return ", ".join(items[:-1]) + f", and {items[-1]}"


def ref_sub(m):
    cmd = m.group(1)
    keys = [k.strip() for k in m.group(2).split(",")]
    if cmd in ("cref", "Cref"):
        table = CREF_UPPER if cmd == "Cref" else CREF_LOWER
        groups = []
        for k in keys:
            lab = labels.get(k)
            if not lab:
                groups.append((None, ["??"]))
                continue
            ctype = lab.get("cref_type") or lab.get("kind")
            num = f"({lab['number']})" if ctype == "equation" else lab["number"]
            if groups and groups[-1][0] == ctype:
                groups[-1][1].append(num)
            else:
                groups.append((ctype, [num]))
        parts = []
        for ctype, nums in groups:
            if ctype in table:
                sing, plur = table[ctype]
                parts.append(f"{plur if len(nums) > 1 else sing} {_join_and(nums)}")
            else:
                parts.append(_join_and(nums))
        return _join_and(parts)
    out = []
    for k in keys:
        lab = labels.get(k)
        if not lab:
            out.append("??")
            continue
        v = lab.get("printed_page", lab["page"]) if cmd == "pageref" else lab["number"]
        if cmd == "eqref":
            v = f"({v})"
        elif cmd == "autoref" and lab.get("kind") in KIND_NAMES:
            v = f"{KIND_NAMES[lab['kind']]} {v}"
        out.append(v)
    return ", ".join(out)


tex = re.sub(r"\\(ref|eqref|pageref|autoref|cref|Cref)\*?\{([^}]*)\}", ref_sub, tex)

# ---------- bibliography from .bbl (or an inline thebibliography) ----------
def _expand_bbl_cmd(s, cmd, nargs=1, keep=1):
    """Expand brace-matched .bbl tagging macros (\\bibfield{k}{v} -> v, \\showISSN{v} -> '', etc.)."""
    pat = re.compile(r"\\" + cmd + r"(?![A-Za-z])")
    out, pos = [], 0
    while (m := pat.search(s, pos)):
        i, args = m.end(), []
        while len(args) < nargs:
            while i < len(s) and s[i] in " \t\n":
                i += 1
            if i < len(s) and s[i] == "{":
                a, i = find_group(s, i)
                args.append(a)
            else:
                break
        if len(args) < nargs:
            out.append(s[pos:m.end()])
            pos = m.end()
            continue
        out.append(s[pos:m.start()] + (args[keep - 1] if keep else ""))
        pos = i
    out.append(s[pos:])
    return "".join(out)


bbl_f = BUILD / f"{stem}.bbl"
bbl = read_source(bbl_f, f"{stem}.bbl") if bbl_f.exists() else ""
# Strip BibTeX %\n line-wrap continuations (including inside wrapped \url{...}),
# then strip TeX % comments outside \url/\nolinkurl/\href so percent-encoded URLs (%20) survive.
bbl = re.sub(r"(?<!\\)%\r?\n[ \t]*", "", bbl)
bbl = re.sub(
    r"(\\(?:url|nolinkurl|href)\s*\{[^{}]*\})|(?<!\\)%[^\n]*\n[ \t]*",
    lambda m: m.group(1) if m.group(1) is not None else "",
    bbl,
)
# econ.bst / harvard: \harvarditem[short]{long}{year}{key} starts an entry as \bibitem{key} does
bbl = re.sub(r"\\harvarditem\s*(?:\[[^\]]*\])?\s*\{(?:[^{}]|\{[^{}]*\})*\}\s*\{[^{}]*\}\s*\{([^{}]*)\}", r"\\bibitem{\1}", bbl)
bbl = re.sub(r"\\bysame\b\s*", "——— ", bbl)
bbl = re.sub(r"\\urlstyle\{[^}]*\}\s*", "", bbl)
bbl = re.sub(r"\\nolinkurl\{([^}]*)\}", r"\1", bbl)
if "\\bibitem" not in bbl:
    m = re.search(r"\\begin\{thebibliography\}.*?\\end\{thebibliography\}", tex, re.S)
    bbl = m.group(0) if m else ""
# journal abbreviations (\apj, \mnras) are the paper's own zero-argument macros
for _name in sorted((n for n in PAPER_MACROS if PAPER_MACROS[n][0] == 0 and n not in BBL_STRUCTURE), key=len, reverse=True):
    bbl = re.sub(r"\\" + _name + r"(?![A-Za-z])(\{\})?", macros[_name][1].replace("\\", "\\\\"), bbl)
# backref: the pages citing each entry, printed after it
backrefs = {}
_brf = BUILD / f"{stem}.brf"
if _brf.exists() and re.search(r"\\usepackage\[[^\]]*\b(?:hyperpageref|pagebackref)\b[^\]]*\]\{(?:backref|hyperref)\}", tex):
    for bm in re.finditer(r"\\backcite\s*\{([^}]*)\}\{\{([^{}]*)\}", _brf.read_text(errors="ignore")):
        for k in bm.group(1).split(","):
            lst = backrefs.setdefault(k.strip(), [])
            if bm.group(2) not in lst:
                lst.append(bm.group(2))
bib = []
for m in re.finditer(r"\\bibitem(?:\[([^\]]*)\])?\s*\{([^}]*)\}(.*?)(?=\\bibitem|\\end\{thebibliography\})", bbl, re.S):
    key, body = m.group(2), m.group(3)
    # ACM-Reference-Format.bst macros: \urldef\tempurl\url{...}\showURL{\tempurl}, \bibfield, \bibinfo, \show*
    body = re.sub(r"\\urldef\\tempurl\s*", "", body)
    body = re.sub(r"\\showURL\s*\{\s*\\tempurl\s*\}", "", body)
    body = re.sub(r"\\showeprint\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}",
                  lambda em: f"{em.group(1) or 'arXiv'}:{em.group(2)}", body)
    for _sup in ("showCODEN", "showISBNx", "showISBNxiii", "showISSN", "showLCCN"):
        body = _expand_bbl_cmd(body, _sup, nargs=1, keep=0)
    for _two in ("bibfield", "bibinfo"):
        body = _expand_bbl_cmd(body, _two, nargs=2, keep=2)
    for _one in ("showarticletitle", "shownote", "showURL"):
        body = _expand_bbl_cmd(body, _one, nargs=1, keep=1)
    # natbib prints the a/b year suffix only in author-year mode
    body = re.sub(r"\\natexlab\{([^}]*)\}", "" if cites.get(key, {}).get("style") == "numeric" else r"\1", body)
    body = re.sub(r"\\doi\{([^}]*)\}", r"doi: \1", body)
    body = re.sub(r"\\burlalt\s*\{([^}]*)\}\s*\{[^}]*\}", r"\1", body)
    body = re.sub(r"\\urlprefix\b\s*", "URL ", body)
    body = re.sub(r"\\etalchar\s*\{([^{}]*)\}", r"\1", body)
    body = re.sub(r"\\url\{([^}]*)\}", r"\1", body)
    hrefs = re.findall(r"\\href\s*\{([^}]*)\}", body)
    body = re.sub(r"\\href\s*\{[^}]*\}\s*", "", body)          # \href{url}{text} prints only the text
    printed = [cell_to_text(b, bold_markdown=False).strip() for b in body.split("\\newblock")]
    printed = [b for b in printed if b] or [""]
    if backrefs.get(key):
        printed[-1] += " " + ", ".join(backrefs[key])
    blocks = [b.replace("URL ", "").strip() for b in printed]
    c = dict(cites.get(key, {}))
    if c.get("style") == "numeric" and m.group(1) is None:
        c["n"] = len(bib) + 1      # thebibliography counts its items; a key used twice still prints two numbers
    urls = list(dict.fromkeys(re.findall(r"https?://\S+", " ".join(blocks)) + hrefs))
    label = str(c.get("n")) if c.get("style") == "numeric" else f"{c.get('label')}, {c.get('year')}"
    bib.append({"key": key, "label": label, "number": c.get("n"),
                "authors": blocks[0].rstrip("."), "title": blocks[1].rstrip(".") if len(blocks) > 1 else "",
                "venue": " ".join(blocks[2:]), "urls": [u.rstrip(".,") for u in urls],
                "printed": printed})
if not bib and _biblatex_entries:
    bib = _biblatex_entries

# ---------- document body ----------
FNSYMBOL = ["∗", "†", "‡", "§", "¶", "‖", "∗∗", "††", "‡‡"]   # LaTeX \fnsymbol, used for title-block notes
SUPERSCRIPT = str.maketrans("0123456789,", "⁰¹²³⁴⁵⁶⁷⁸⁹,")


def _title_tex(raw):
    """Title-block markup the table/cell converter does not know: links, superscript marks, font switches."""
    raw = re.sub(r"\\href\s*\{[^{}]*\}\s*\{((?:[^{}]|\{[^{}]*\})*)\}", r"\1", raw)
    raw = re.sub(r"\\(?:nolinkurl|url|textnormal|textrm|textmd|textup)\s*\{([^{}]*)\}", r"\1", raw)
    # acmart \affiliation sub-fields (\institution, \department, \city, \state, \country, \postcode, \streetaddress)
    for _af in ("institution", "department", "streetaddress", "city", "state", "postcode", "country"):
        raw = re.sub(r"\\" + _af + r"\s*\{((?:[^{}]|\{[^{}]*\})*)\}", r" \1, ", raw)
    raw = re.sub(r",\s*,", ",", raw)
    raw = re.sub(r"\\corresponding\b", "∗", raw)
    raw = re.sub(r"\\(?:bfseries|mdseries|normalfont|rmfamily|itshape|upshape|tiny|scriptsize|footnotesize|small|"
                 r"normalsize|large|Large|LARGE|huge|Huge|rm|bf|it|sf)(?![A-Za-z])\s*", "", raw)
    raw = re.sub(r"\\textsuperscript\s*\{([^{}]*)\}",
                 lambda m: m.group(1).translate(SUPERSCRIPT) if re.fullmatch(r"[\d,]+", m.group(1)) else m.group(1), raw)
    raw = re.sub(r"\\footnotemark\s*\[(\d+)\]", lambda m: FNSYMBOL[(int(m.group(1)) - 1) % len(FNSYMBOL)], raw)
    raw = re.sub(r"\\inst\s*\{([^{}]*)\}", lambda m: m.group(1).translate(SUPERSCRIPT), raw)     # A&A affiliation marks
    raw = re.sub(r"\\(?:begin|end)\{(?:center|flushleft|flushright)\}|\\vskip\s*-?[\d.]+\s*\w+", " ", raw)
    raw = re.sub(r"\\(?:quad|qquad)(?![A-Za-z])|(?<!\\)\\ ", " ", raw)     # not the "\\ " of a line break
    # kerns between marks print no space ("Gomez\footnotemark[1] \hspace{1.7mm}\thanks{..}" is "Gomez∗†")
    raw = re.sub(r"(?<=[∗†‡§¶‖⁰¹²³⁴⁵⁶⁷⁸⁹])(?:\s*(?:\\[,;:!]|\\hspace\*?\{[^{}]*\}))*\s*(?=[∗†‡§¶‖⁰¹²³⁴⁵⁶⁷⁸⁹])", "", raw)
    raw = re.sub(r"(?<=[∗†‡§¶‖⁰¹²³⁴⁵⁶⁷⁸⁹])(?:\s*\\[,;:!])+\s*", "", raw)
    # a source line break is a space in TeX; only \\ and \And break author lines
    return re.sub(r"[ \t]*\n(?![ \t]*\n)[ \t]*", " ", raw)


def _depth(s, pos):
    """Brace depth at pos (escaped braces ignored)."""
    d = 0
    for m in re.finditer(r"(?<!\\)[{}]", s[:pos]):
        d += 1 if m.group(0) == "{" else -1
    return d


def title_block(t):
    """Title, author lines and \\thanks notes as printed on page 1 (from the LaTeX, not the PDF)."""
    out, thanks = {}, []
    has_corresponding = False
    for cmd in ("title", "author", "date"):
        m = re.search(r"\\" + cmd + r"\s*(?:\[[^\]]*\])?\s*\{", t)
        if not m:
            continue
        raw = find_group(t, m.end() - 1)[0]
        if cmd == "date" and re.fullmatch(r"\s*\\today\s*|\s*", raw):
            continue
        if cmd == "author" and re.search(r"\\(?:affiliation|affil)\s*(?:\[[^\]]*\])?\s*\{", t):
            # revtex/acmart (\affiliation) and authblk (\affil): collect all author/affiliation/email lines as one block
            end_tb = min([k for k in (t.find("\\maketitle"), t.find("\\begin{abstract}")) if k > 0] or [len(t)])
            # include \author/\affil in preamble even when \begin{abstract} precedes \begin{document}
            end_tb = max(end_tb, t.find("\\maketitle") if t.find("\\maketitle") > 0 else 0) or len(t)
            raw = "\\\\".join(find_group(t, am.end() - 1)[0] for am in re.finditer(
                r"\\(?:author|affiliation|altaffiliation|affil|email)\s*(?:\[[^\]]*\])?\s*\{", t[:end_tb]))
        if cmd == "author" and re.search(r"\\corresponding\b", raw):
            has_corresponding = True
        while (tm := re.search(r"\\thanks\s*\{", raw)):
            note, end = find_group(raw, tm.end() - 1)
            mark = FNSYMBOL[len(thanks) % len(FNSYMBOL)]
            thanks.append(f"{mark} {cell_to_text(_title_tex(note), bold_markdown=False)}")
            raw = raw[:tm.start()] + mark + raw[end:]
        raw = _title_tex(raw)
        raw = re.sub(r"\\(?:And|AND|and)\b", r"\n\n", raw)
        # a break inside a group (\textbf{A \\ B}) cannot split the group into two lines: it is a space there
        raw = re.sub(r"\\\\(?:\[[^\]]*\])?|\\newline\b",
                     lambda m: "\n" if _depth(raw, m.start()) == 0 else " ", raw)
        lines = [cell_to_text(l, bold_markdown=False).strip(" ,") for l in raw.split("\n")]
        out[cmd] = [l for l in lines if l] if cmd == "author" else " ".join(l for l in lines if l)
    for cmd in ("institute", "affiliations", "keywords", "correspondingauthor"):     # A&A / AAAI / class front matter
        m = re.search(r"\\" + cmd + r"\s*\{", t)
        if m:
            raw_v = re.sub(r"\\and\b", ";", find_group(t, m.end() - 1)[0])
            raw_v = re.sub(r"\\\\(?:\[[^\]]*\])?", "; ", raw_v)
            val = cell_to_text(_title_tex(raw_v), bold_markdown=False).strip(" ;,")
            key_out = "institute" if cmd == "affiliations" else cmd
            if val and not out.get(key_out):
                out[key_out] = val
    # unnumbered title-page footnote right after \maketitle (remove_definitions strips \let\thefootnote\relax)
    if (mk := re.search(r"\\maketitle\b", t)):
        after_mk = t[mk.end():mk.end() + 400]
        after_mk = re.split(r"\\(?:section|chapter|begin\{abstract\})", after_mk, maxsplit=1)[0]
        if (fnm := re.search(r"(?:\\let\s*\\thefootnote\s*\\relax\s*)?\\footnotetext\s*(?:\[[^\]]*\])?\s*\{", after_mk)):
            fn_raw, _ = find_group(after_mk, fnm.end() - 1)
            fn_txt = cell_to_text(_title_tex(fn_raw), bold_markdown=False).strip()
            if fn_txt:
                thanks.append(fn_txt)
    if has_corresponding:
        thanks.append("∗ Corresponding author.")
    out["thanks"] = thanks
    return out

doc = tex.split("\\begin{document}", 1)[1].split("\\end{document}", 1)[0]
doc = expand_arg_macros(doc)
# \numprint{N} as the paper's numprint style prints it (2611.33791v1's tables), after the paper's own macros that call it
NUMPRINT = texmath.numprint_style(tex.split("\\begin{document}", 1)[0], doc)
doc = texmath.expand_numprint(doc, NUMPRINT)
# scaling boxes print their content (in headings too, where pandoc would drop it)
doc = re.sub(r"\\scalebox\s*\{[^{}]*\}(?:\[[^\]]*\])?|\\resizebox\*?\s*\{[^{}]*\}\s*\{[^{}]*\}", r"\\mbox", doc)
doc = re.sub(r"\\addstackgap(?:\[[^\]]*\])?", "", doc)
def _amsthm(code):
    """amsthm's command forms: \\renewcommand{\\proofname}{X}\\proof ... \\endproof -> a proof environment titled X."""
    code = re.sub(r"\\renewcommand\{?\\proofname\}?\{([^}]*)\}\s*\\proof\b", r"\\begin{proof}[\1]", code)
    return re.sub(r"\\endproof\b", r"\\end{proof}", re.sub(r"\\proof\b", r"\\begin{proof}", code))


for _env, (_b, _e) in user_envs.items():
    _b, _e = _amsthm(_b), _amsthm(_e)
    if _env not in ("figure", "table", "abstract", "proof"):
        doc = doc.replace("\\begin{" + _env + "}", _b + " ").replace("\\end{" + _env + "}", " " + _e)
preamble = texmath.expand_numprint(expand_arg_macros(tex.split("\\begin{document}", 1)[0]), NUMPRINT)


def _expand_tcolorboxes(code, pre):
    """Expand custom \\newtcolorbox environments that define a title={...} so pandoc preserves printed box titles."""
    defs = {}
    pos = 0
    pat = re.compile(r"\\newtcolorbox(?:\s*\[[^\]]*\])?\s*\{([^}]+)\}\s*(?:\[(\d+)\])?\s*(?:\[([^\]]*)\])?\s*\{")
    while (m := pat.search(pre, pos)):
        name = m.group(1).strip()
        nargs = int(m.group(2)) if m.group(2) else 0
        has_opt = m.group(3) is not None
        opts_body, end = find_group(pre, m.end() - 1)
        pos = end
        tm = re.search(r"title\s*=\s*\{", opts_body)
        if tm:
            title_tpl, _ = find_group(opts_body, tm.end() - 1)
            defs[name] = (nargs, has_opt, title_tpl)
    if not defs:
        return code
    counters = Counter()
    for name, (nargs, has_opt, title_tpl) in defs.items():
        bpat = re.compile(r"\\begin\{" + re.escape(name) + r"\}")
        out, p = [], 0
        while (m := bpat.search(code, p)):
            out.append(code[p:m.start()])
            cur = m.end()
            while cur < len(code) and code[cur] in " \t\n":
                cur += 1
            opt_val = ""
            if has_opt and cur < len(code) and code[cur] == "[":
                # bracket-balanced optional argument (may contain nested braces like label={box:foo})
                depth, bdepth, j = 0, 0, cur + 1
                while j < len(code):
                    if code[j] == "\\":
                        j += 2
                        continue
                    if code[j] == "{":
                        bdepth += 1
                    elif code[j] == "}":
                        bdepth = max(0, bdepth - 1)
                    elif bdepth == 0:
                        if code[j] == "[":
                            depth += 1
                        elif code[j] == "]":
                            if depth == 0:
                                break
                            depth -= 1
                    j += 1
                opt_val = code[cur + 1:j]
                cur = j + 1
            req_n = max(0, nargs - (1 if has_opt else 0))
            args = [opt_val] if has_opt else []
            for _ in range(req_n):
                while cur < len(code) and code[cur] in " \t\n":
                    cur += 1
                if cur < len(code) and code[cur] == "{":
                    g, cur = find_group(code, cur)
                    args.append(g)
                else:
                    args.append("")
            depth_e, ep = 1, re.compile(r"\\(begin|end)\{" + re.escape(name) + r"\}")
            end_i = None
            for em in ep.finditer(code, cur):
                depth_e += 1 if em.group(1) == "begin" else -1
                if depth_e == 0:
                    end_i = em.start()
                    break
            if end_i is None:
                out.append(code[m.start():])
                p = len(code)
                break
            inner = code[cur:end_i]
            # resolve \thetcbcounter from label={...} in optional arg (or \label{...} inside), else sequential counter
            lm = re.search(r"label\s*=\s*(?:\{([^}]*)\}|([^,\]]+))", opt_val)
            lkey = (lm.group(1) or lm.group(2)).strip() if lm else None
            if not lkey and (lm2 := re.search(r"\\label\{([^}]*)\}", inner)):
                lkey = lm2.group(1).strip()
            counters[name] += 1
            num = labels[lkey]["number"] if (lkey and lkey in labels and not labels[lkey].get("duplicate")) else str(counters[name])
            title = re.sub(r"\\thetcbcounter\b", num, title_tpl)
            for idx, aval in enumerate(args, 1):
                title = title.replace(f"#{idx}", aval)
            out.append(f"\n\n\\noindent\\textbf{{{title.strip()}}}\n\n{inner.strip()}\n\n")
            p = end_i + len(f"\\end{{{name}}}")
        out.append(code[p:])
        code = "".join(out)
    return code


doc = _expand_tcolorboxes(doc, preamble)
front = title_block(preamble + doc)
doc = re.sub(r"\\fontsize\{[^}]*\}\{[^}]*\}\s*(\\selectfont\b)?\s*|\\selectfont\b\s*", "", doc)
def abstract_macro(defs):
    """The one-argument command the class keeps the abstract in: its name says abstract and its definition stores #1
    in a macro the title block prints (\\renewcommand{\\abstract}[1]{\\def\\abstracttext{#1}}). The last such one."""
    found = None
    for m in re.finditer(r"\\(?:(?:renew|new|provide)command\*?\s*\{?\\([A-Za-z@]+)\}?\s*\[1\]|(?:\\long\s*)?\\g?def\s*"
                         r"\\([A-Za-z@]+)\s*#1)\s*\{\s*(?:\\long\s*)?\\[gex]?def\s*\\[A-Za-z@]+\s*\{\s*#1\s*\}", defs):
        name = m.group(1) or m.group(2)
        if "abstract" in name.lower():
            found = name
    return found


def abstract_run_in(defs, stored=None):
    """The label the class prints in front of the abstract when it runs it into the text ("Abstract."), or None when
    the label is a heading of its own line, as in the standard classes. Read from the code that prints the abstract:
    before the stored macro (stored: its name) or at the start of the class's abstract environment."""
    if stored:
        sites = [m for m in re.finditer(r"\\" + re.escape(stored) + r"(?![A-Za-z@])", defs)
                 if not re.search(r"\\[gex]?def\s*$", defs[max(0, m.start() - 12):m.start()])]
        code = defs[max(0, sites[-1].start() - 400):sites[-1].start()] if sites else ""
    else:
        envs = list(re.finditer(r"\\(?:re)?newenvironment\*?\s*\{abstract\}\s*(?:\[\d\])?\s*\{", defs))
        code = find_group(defs, envs[-1].end() - 1)[0] if envs else ""
    labels = list(re.finditer(r"(?<![A-Za-z@\\])(Abstract|ABSTRACT)(?![A-Za-z])\s*(\.|:|---|--|—|–)?|\\abstractname(?![A-Za-z])"
                              r"\s*(\.|:|---|--|—|–)?", code))
    if not labels:
        return None
    after = code[labels[-1].end():]
    if re.search(r"\\par(?![A-Za-z])|\\\\|\\newline|\\linebreak|\\(?:v|med|big|small)skip|\\vspace|\n\s*\n|"
                 r"\\(?:begin|end)\{(?:center|flushleft|flushright|quotation|quote|list|trivlist|itemize|description)\}|"
                 r"\\section", after):
        return None
    if re.search(r"\\centerline\s*\{(?:[^{}]|\{[^{}]*\})*$", code[:labels[-1].start()]):
        return None             # a centred line of its own (\centerline{\bf Abstract})
    word = labels[-1].group(1) or "Abstract"
    punct = (labels[-1].group(2) or labels[-1].group(3) or "").replace("---", "—").replace("--", "–")
    return word + punct


def _last_call(name, t):
    calls = list(re.finditer(r"\\" + re.escape(name) + r"(?![A-Za-z@])\s*\{", t))
    return calls[-1] if calls else None


abstract, abstract_label = "", None
m = re.search(r"\\begin\{abstract\}(.*?)\\end\{abstract\}", doc, re.S)
if m:
    abstract = cell_to_text(m.group(1).strip())
    abstract_label = abstract_run_in(STYLE_DEFS)
    doc = doc[:m.start()] + doc[m.end():]
elif (m := re.search(r"\\begin\{abstract\}(.*?)\\end\{abstract\}", preamble, re.S)):
    # Classes such as googledeepmind, revtex, elsarticle, and acmart place abstract in the preamble before \begin{document}
    abstract = cell_to_text(m.group(1).strip())
    abstract_label = abstract_run_in(STYLE_DEFS)
elif (m := re.search(r"\\abstract\s*\{", doc)):
    # A&A: \abstract{context}{aims}{methods}{results}{conclusions}, printed with run-in labels
    parts, end = [], m.end() - 1
    while end < len(doc) and doc[end] == "{":
        g, end = find_group(doc, end)
        parts.append(cell_to_text(g.strip()))
        while end < len(doc) and doc[end] in " \t\n":
            end += 1
    names = ["Context", "Aims", "Methods", "Results", "Conclusions"] if len(parts) == 5 else [None] * len(parts)
    abstract = "\n\n".join((f"*{n}.* {p}" if n else p) for n, p in zip(names, parts) if p)
    doc = doc[:m.start()] + doc[end:]
elif (_store := abstract_macro(STYLE_DEFS)) and ((m := _last_call(_store, doc)) or (m := _last_call(_store, preamble))):
    # a class that takes the abstract as an argument and prints it in the title block (2611.33896v1's \abstract{..},
    # 2611.33791v1's \LIAbstract{..}): the paper's last call holds it
    _g, _end = find_group(m.string, m.end() - 1)
    abstract = cell_to_text(_g.strip())
    _stored = re.search(r"\\" + re.escape(_store) + r"\}?\s*\[1\]\s*\{\s*(?:\\long\s*)?\\[gex]?def\s*\\([A-Za-z@]+)", STYLE_DEFS) or \
        re.search(r"\\g?def\s*\\" + re.escape(_store) + r"\s*#1\s*\{\s*(?:\\long\s*)?\\[gex]?def\s*\\([A-Za-z@]+)", STYLE_DEFS)
    abstract_label = abstract_run_in(STYLE_DEFS, _stored.group(1)) if _stored else None
    if m.string is doc:
        doc = doc[:m.start()] + doc[_end:]
for _cmd in ("institute", "affiliations", "keywords", "date"):     # printed from the title block (front)
    if (_m := re.search(r"\\" + _cmd + r"\s*\{", doc)):
        doc = doc[:_m.start()] + doc[find_group(doc, _m.end() - 1)[1]:]


class _After:
    """s.find(token, start) for starts that only grow. Each stretch of s is searched once per token, and a token found
    missing stays missing, so a string full of openers that never close is still read in one pass. With unescaped=True
    a token preceded by an odd run of backslashes is passed over."""

    def __init__(self, s):
        self.s, self.last, self.esc = s, {}, {}

    def _escaped(self, p):
        if p not in self.esc:
            k = p
            while k > 0 and self.s[k - 1] == "\\":
                k -= 1
            self.esc[p] = (p - k) % 2 == 1
        return self.esc[p]

    def find(self, tok, start, unescaped=False):
        while True:
            p = self.last.get(tok)
            if p is None or (p != -1 and p < start):
                p = self.s.find(tok, start)
                self.last[tok] = p
            if p == -1 or not unescaped or not self._escaped(p):
                return p
            start = p + 1


# Math as pandoc reads it: $$..$$, $..$, \\(..\\), \\[..\\] and the display environments. \\text{} inside stays.
_MATH_ENVS = r"equation|align|alignat|flalign|xalignat|xxalignat|gather|multline|eqnarray|displaymath|math|dmath|dgroup|darray"
_MATH_ENV_RX = re.compile(r"\\begin\{(" + _MATH_ENVS + r")(\*?)\}")
_TEXT_RX = re.compile(r"\\text\s*\{")
_PROSE_STOP = re.compile(r"[\\$]")


def _math_end(s, i, limit, after):
    """The end of the math that starts at s[i] when it closes before limit, else None."""
    if s.startswith("$$", i):
        p = after.find("$$", i + 2, unescaped=True)
        return p + 2 if p != -1 and p + 2 <= limit else None
    if s[i] == "$":                       # $..$ holds at least one character, so s[i + 1] is not the closing $
        p = after.find("$", i + 1, unescaped=True)
        return p + 1 if p != -1 and p + 1 <= limit else None
    if s.startswith(("\\(", "\\["), i):
        tok = "\\)" if s[i + 1] == "(" else "\\]"
        p = after.find(tok, i + 2, unescaped=True)
        return p + 2 if p != -1 and p + 2 <= limit else None
    if (m := _MATH_ENV_RX.match(s, i)):
        tok = "\\end{" + m.group(1) + m.group(2) + "}"
        p = after.find(tok, m.end(), unescaped=True)
        return p + len(tok) if p != -1 and p + len(tok) <= limit else None
    return None


def _unwrap_prose_text(s):
    """Pandoc drops \\text{...} when authors write it outside math mode (prose); unwrap it there and keep it in math.
    The group is read by its braces, so inline math inside it (\\text{some $x$ text}) stays whole, and a display
    environment is skipped whole (\\text{if $v$ ...} in a cases block). Math inside a \\text group must close inside
    it. One pass over s with a stack of open groups, so deep nesting and unclosed groups cost no more than plain
    text."""
    ends, after, out, closes = brace_ends(s), _After(s), [], []
    i, n = 0, len(s)
    while i < n:
        limit = closes[-1] if closes else n
        if i == limit:                    # the closing brace of an unwrapped \text group
            closes.pop()
            i += 1
            continue
        m = _PROSE_STOP.search(s, i, limit)
        if not m:
            out.append(s[i:limit])
            i = limit
            continue
        out.append(s[i:m.start()])
        i = m.start()
        if (end := _math_end(s, i, limit, after)) is not None:
            out.append(s[i:end])
            i = end
        elif (t := _TEXT_RX.match(s, i)):
            e = ends.get(t.end() - 1, -1)
            if e != -1:
                closes.append(e - 1)
            else:                          # braces that never close: leave it for pandoc as written
                out.append(s[i:t.end()])
            i = t.end()
        elif s[i] == "\\":
            out.append(s[i:i + 2])
            i += 2
        else:
            out.append(s[i])
            i += 1
    return "".join(out)


doc = _unwrap_prose_text(doc)
TOCDEPTH = int((re.findall(r"\\setcounter\{tocdepth\}\{(-?\d)\}", tex) or ["3"])[-1])
TOC_LEVEL = {"part": 0, "chapter": 0, "section": 1, "subsection": 2, "subsubsection": 3, "paragraph": 4,
             "subparagraph": 5, "figure": 1, "table": 1}


def contents_list(ext, title):
    """\\tableofcontents and its kin as printed: the entries LaTeX wrote to the .toc/.lof/.lot file."""
    f = BUILD / f"{stem}.{ext}"
    if not f.exists():
        return ""
    src, rows = f.read_text(errors="ignore"), []
    for cm in re.finditer(r"\\contentsline\s*\{(\w+)\}\{", src):
        if TOC_LEVEL.get(cm.group(1), 9) > (TOCDEPTH if ext == "toc" else 1):
            continue
        entry, end = find_group(src, cm.end() - 1)
        page = re.match(r"\{([^{}]*)\}", src[end:])
        entry = re.sub(r"\\numberline\s*\{([^{}]*)\}", r"\1 ", entry).replace("\\ignorespaces", "")
        rows.append(f"{entry.strip()} {page.group(1) if page else ''}".strip())
    return "\n\n\\textbf{" + title + "}\n\n" + "\n\n".join(rows) + "\n\n" if rows else ""


doc = re.sub(r"\\tableofcontents(?:\{\})?", lambda m: contents_list("toc", "Contents"), doc)
doc = re.sub(r"\\listoffigures(?:\{\})?", lambda m: contents_list("lof", "List of Figures"), doc)
doc = re.sub(r"\\listoftables(?:\{\})?", lambda m: contents_list("lot", "List of Tables"), doc)
doc = re.sub(r"\\appendixpage\b", "\n\n\\\\section*{Appendices}\n\n", doc)
doc = re.sub(r"\\addappheadtotoc\b", "", doc)
doc = re.sub(r"\\maketitle|\\bibliographystyle\{[^}]*\}|\\setlength\{[^}]*\}\{[^}]*\}", "", doc)
doc = re.sub(r"\\bibliography\{[^}]*\}|\\printbibliography(?:\[[^\]]*\])?", "\n\nZZREFERENCESZZ\n\n", doc)
doc = re.sub(r"\\begin\{thebibliography\}.*?\\end\{thebibliography\}", "\n\nZZREFERENCESZZ\n\n", doc, flags=re.S)

manifest = {"main_tex": main_name, "citation_style": style, "natbib_options": natbib_opts, "title_block": front, "labels": labels, "citations": cites,
            "bibliography": bib, "abstract": abstract, "abstract_run_in": abstract_label, "source_comments": comments,
            "figures": [], "tables": [], "equations": [], "prompts": []}


def caption_label(env_body):
    caps = []
    # \caption[short]{long} or \captionof{table|figure}[short]{long}: only the long form is printed under the float
    for cm in re.finditer(r"\\(?:caption|captionof\s*\{(?:table|figure)\})\s*(?:\[(?:[^\[\]]|\[[^\]]*\])*\])?\s*\{", env_body):
        cap, end = find_group(env_body, cm.end() - 1)
        lm = re.search(r"\\label\{([^}]*)\}", cap) or re.search(r"\\label\{([^}]*)\}", env_body[end:end + 200])
        cap = re.sub(r"\\label\{[^}]*\}", "", cap)
        caps.append((cap, lm.group(1) if lm else None, cm.start()))
    if len(caps) == 1 and caps[0][1] is None:
        # Single-caption float where \caption is at the top and \label is at the bottom after \end{tabular} (>200 chars)
        lm = re.search(r"\\label\{([^}]*)\}", env_body)
        if lm:
            caps[0] = (caps[0][0], lm.group(1), caps[0][2])
    return caps


def env_end(text, start, name):
    """Index of the \\end{name} that closes the environment whose body starts at `start` (nesting-aware)."""
    depth, pat = 1, re.compile(r"\\(begin|end)\{" + re.escape(name) + r"\}")
    for m in pat.finditer(text, start):
        depth += 1 if m.group(1) == "begin" else -1
        if depth == 0:
            return m.start()
    raise ValueError(f"unclosed {name}")


ENV_AT = None   # (document, offset) of the environment a handler is converting


def replace_env(doc, envs, handler):
    pat = re.compile(r"\\begin\{(" + "|".join(re.escape(e) for e in envs) + r")\}")
    out, pos = [], 0
    while True:
        m = pat.search(doc, pos)
        if not m:
            out.append(doc[pos:])
            return "".join(out)
        env = m.group(1)
        end_tag = "\\end{" + env + "}"
        e = env_end(doc, m.end(), env)
        out.append(doc[pos:m.start()])
        global ENV_AT
        ENV_AT = (doc, m.start())
        out.append(handler(env, doc[m.end():e]))
        pos = e + len(end_tag)


IMG_EXT = (".pdf", ".png", ".jpg", ".jpeg", ".eps")
graphics_dirs = [d for g in re.findall(r"\\graphicspath\{((?:\{[^}]*\})+)\}", tex) for d in re.findall(r"\{([^}]*)\}", g)]


def resolve_image(name):
    for d in graphics_dirs + [""]:
        base = SRC / d / name.strip()
        for c in ([base] if base.suffix.lower() in IMG_EXT else []) + [base.with_name(base.name + e) for e in IMG_EXT]:
            rc = _safe_under(SRC_ROOT, c)
            if rc and rc.is_file():
                return str(rc.relative_to(SRC_ROOT))
    return None


def pgfplots(body):
    """Exact plotted data typed into a pgfplots axis (coordinates lists)."""
    axis = {}
    for key in ("title", "xlabel", "ylabel"):
        am = re.search(r"[,\[\s]" + key + r"\s*=\s*(\{(?:[^{}]|\{[^{}]*\})*\}|[^,\]\n]*)", body)
        if am:
            axis[key] = cell_to_text(am.group(1).strip().strip("{}").strip(), bold_markdown=False)
    series = []
    for sm in re.finditer(r"\\addplot\+?(?:\[[^\]]*\])?\s*(?:plot\s*)?coordinates\s*\{([^{}]*)\}\s*(?:\\closedcycle\s*)?;(.*?)(?=\\addplot|\\end\{axis\})", body, re.S):
        pts = [[a.strip(), b.strip()] for a, b in re.findall(r"\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*\)", sm.group(1))]
        lm = re.search(r"\\addlegendentry\{", sm.group(2))
        legend = cell_to_text(find_group(sm.group(2), lm.end() - 1)[0], bold_markdown=False) if lm else None
        series.append({"legend": legend, "points": pts})
    if not series:
        return None
    out = {"axis": axis, "series": series}
    n_axes = len(re.findall(r"\\begin\{axis\}", body))
    if n_axes > 1:
        out["n_axes"] = n_axes
    if re.search(r"stack\s+plots\s*=|[xy]bar\s+stacked\b", body):
        out["stacked"] = True
    return out


unnumbered = {"fig": 0, "table": 0}
float_counter = {"fig": 0, "table": 0}


def float_number(kind, cap, lab):
    """LaTeX numbers every \\caption in source order; the .aux confirms the labelled ones."""
    if cap is None:
        return None
    num = labels.get(lab, {}).get("number") if lab and not labels.get(lab, {}).get("duplicate") else None
    if num and FLOAT_NUM.fullmatch(num):
        float_counter[kind] = int(num)
        return num
    if num:
        return num
    float_counter[kind] += 1
    return str(float_counter[kind])


def float_id(kind, num):
    if num and FLOAT_NUM.fullmatch(num):
        return f"fig{num}" if kind == "fig" else f"table{int(num):02d}"
    unnumbered[kind] += 1
    return f"{kind}U{unnumbered[kind]}"


IMG_RX = r"\\includegraphics\s*(?:\[([^\]]*)\])?\s*\{([^}]*)\}"
_UNIT_BP = {"bp": 1, "pt": 72 / 72.27, "mm": 72 / 25.4, "cm": 72 / 2.54, "in": 72, "": 1}


def image_source(im):
    """The figure file an \\includegraphics match shows, relative to raw/src. A page of a multi-page PDF
    (page=N) or a clipped part of one (trim=l b r t, clip) is copied into its own one-page PDF under work/pages, so
    every later stage (chart text, rendering, checks) sees the part that is printed, not the file's first page."""
    opt, name = im.group(1) or "", im.group(2)
    rel = resolve_image(name)
    if not rel:
        # Never propagate an escaping or absolute path from TeX source into manifest.json
        p = pathlib.Path(name.strip())
        return None if (p.is_absolute() or ".." in p.parts) else name.strip()
    if not rel.lower().endswith(".pdf"):
        return rel
    pm = re.search(r"(?:^|,)\s*page\s*=\s*(\d+)", opt)
    tm = re.search(r"(?:^|,)\s*trim\s*=\s*\{?([^,}]+)\}?", opt) if re.search(r"(?:^|,)\s*clip\b", opt) else None
    page = int(pm.group(1)) if pm else 1
    trim = None
    if tm:
        vals = re.findall(r"(-?[\d.]+)\s*(bp|pt|mm|cm|in)?", tm.group(1))
        if len(vals) == 4:
            trim = [float(v) * _UNIT_BP[u] for v, u in vals]
    if page == 1 and not trim:
        return rel
    import pymupdf
    doc = pymupdf.open(SRC / rel)
    if not 1 <= page <= len(doc):
        return rel
    key = pathlib.Path(rel).stem + (f"_p{page}" if page > 1 or len(doc) > 1 else "") \
        + ("_t" + "-".join(f"{v:g}" for v in trim) if trim else "")
    out = WORK / "pages" / f"{key}.pdf"
    if not out.exists():
        one = pymupdf.open()
        one.insert_pdf(doc, from_page=page - 1, to_page=page - 1)
        if trim and any(trim):
            r = one[0].rect
            l, b, rt, t = trim
            box = pymupdf.Rect(r.x0 + l, r.y0 + t, r.x1 - rt, r.y1 - b) & r
            if not box.is_empty:
                one[0].set_cropbox(box)
        out.parent.mkdir(parents=True, exist_ok=True)
        one.save(out)
    return os.path.relpath(out, SRC)
FLOAT_PARTS = ("subfigure", "subtable", "tikzpicture", "tabularx", "tabular*", "tabular", "longtable")
# TikZ and PGF setup outside a tikzpicture: styles, keys, libraries, layers, macros computed for the drawing
# (\\tikzset{every node/.style=...}, \\pgfplotsset{compat=..}, \\usetikzlibrary{..}). Their key names read as words,
# but they print nothing. Commands that print (\\pgfmathprintnumber, \\pgfplotstabletypeset) are not in the list.
_DRAWING_SETUP = re.compile(r"\\(?:tikz(?:set|style|externalize|setnextfilename)"
                            r"|pgf(?:plotsset|keys|set[A-Za-z]*|declare[A-Za-z]*|math(?:set|truncate)[A-Za-z]*macro"
                            r"|plotstableread|plotscreateplotcyclelist)"
                            r"|use(?:tikz|pgf|pgfplots)library)(?![A-Za-z])")
_ARG_START = re.compile(r"[ \t]*\n?[ \t]*(?=[\[{=\\])")
_GROUP_BREAK = re.compile(r"\n(?:[ \t]*\n)+")
_CONTROL_SEQ = re.compile(r"\\(?:[A-Za-z@]+|.)")


def _drop_drawing_setup(t):
    """Remove each TikZ/PGF setup command with the [..], {..} and =[..] arguments that follow it on its line, and the
    macro a \\pgfmath...macro or \\pgfplotstableread sets when it is written bare, on the same line and in its own place.
    One pass over t: braces come from one table and each closing bracket from a search that never goes back."""
    ends, after, out, i = brace_ends(t), _After(t), [], 0
    for m in _DRAWING_SETUP.finditer(t):
        if m.start() < i:                 # inside the arguments of the command removed before it
            continue
        # where a bare macro may stand: \pgfmathsetmacro\x{2*3} (first argument), \pgfplotstableread{file}\t (second)
        cmd, j, nargs = m.group(0)[1:], m.end(), 0
        macro_at = 0 if cmd.startswith("pgfmath") else 1 if cmd == "pgfplotstableread" else None
        while (a := _ARG_START.match(t, j)):
            k = a.end()
            if t[k] == "=":
                j = k + 1
                continue
            if t[k] == "\\":
                if nargs != macro_at or "\n" in t[j:k] or not (cs := _CONTROL_SEQ.match(t, k)):
                    break
                j = cs.end()
            elif t[k] == "{":
                if (e := ends.get(k, -1)) == -1:
                    break
                j = e
            else:
                if (e := after.find("]", k)) == -1:
                    break
                j = e + 1
            nargs += 1
        out.append(t[i:m.start()] + " ")
        i = j
    out.append(t[i:])
    return "".join(out)


def _flatten_group_breaks(t):
    """A paragraph break inside a brace group becomes a line break. pandoc 3.7 stops on one inside \\mbox{..},
    \\textbf{..} or {\\begingroup ..}; in a float's leftover text it is where removed definitions stood."""
    out, depth, i = [], 0, 0
    while i < len(t):
        c = t[i]
        if c == "\\":
            out.append(t[i:i + 2])
            i += 2
            continue
        if c == "\n" and depth > 0 and (g := _GROUP_BREAK.match(t, i)):
            out.append("\n")
            i = g.end()
            continue
        depth += (c == "{") - (c == "}" and depth > 0)
        out.append(c)
        i += 1
    return "".join(out)


def float_notes(env, body):
    """Text a float prints besides its captions, images and tables (notes under a table or figure, source lines).
    Returned as LaTeX for the body converter; an empty string when nothing is left."""
    # placement: figure[ht], wrapfigure[lines]{r}{width}
    t = re.sub(r"^\s*(?:\[[^\]]*\])?" + (r"\s*\{[^{}]*\}\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}" if env.startswith("wrap") else ""), "", body)
    for envn in FLOAT_PARTS:
        while (m := re.search(r"\\begin\{" + re.escape(envn) + r"\}", t)):
            e = env_end(t, m.end(), envn)
            t = t[:m.start()] + " " + t[e + len("\\end{" + envn + "}"):]
    while (m := re.search(r"\\(?:caption|captionof\s*\{[^}]*\})\s*(?:\[(?:[^\[\]]|\[[^\]]*\])*\])?\s*\{", t)):
        _, e = find_group(t, m.end() - 1)
        t = t[:m.start()] + " " + t[e:]
    t = re.sub(r"\\caption\*\s*\{", "{", t)                    # an unnumbered caption is printed text
    t = re.sub(IMG_RX + r"|\\label\{[^}]*\}|\\(?:[vh]space|vskip|hskip)\*?\s*(?:\{[^}]*\}|-?[\d.]+\s*[a-z]{2})", " ", t)
    t = re.sub(r"\\(?:resizebox\*?\s*\{[^{}]*\}\s*\{[^{}]*\}|scalebox\s*\{[^{}]*\}|adjustbox\s*\{[^{}]*\}|setlength\s*\{[^{}]*\}\s*\{[^{}]*\}"
               r"|renewcommand\s*\{?\\arraystretch\}?\s*\{[^{}]*\}|captionsetup\s*(?:\[[^\]]*\])?\s*\{[^{}]*\}"
               r"|(?:provide|define)color\s*(?:\[[^\]]*\])?\{[^{}]*\}\s*\{[^{}]*\}\s*\{[^{}]*\}|colorlet\s*\{[^{}]*\}\s*\{[^{}]*\}"
               r"|mbox(?![A-Za-z]))", " ", t)
    t = re.sub(r"\\(?:begin|end)\{(?:center|flushleft|flushright|minipage|threeparttable|tablenotes|adjustbox|footnotesize|small)\}"
               r"(?:\s*\[[^\]]*\]|\s*\{[^{}]*\})*", " ", t)
    t = re.sub(r"\\item\s*\[([^\]]*)\]", r"\n\n\1 ", t)
    t = re.sub(r"\\item\b", "\n\n", t)
    t = re.sub(r"\\(?:centering|raggedright|raggedleft|noindent|footnotesize|small|scriptsize|tiny|normalsize|vfill|hfill|par"
               r"|medskip|smallskip|bigskip|newline|hline|toprule|midrule|bottomrule)(?![A-Za-z])|\\\\(?:\[[^\]]*\])?", " ", t)
    t = _drop_drawing_setup(t)
    t = re.sub(r"\\(?:begingroup|endgroup|frenchspacing|nonfrenchspacing)(?![A-Za-z])", " ", t)
    t = _flatten_group_breaks(t)
    words = re.sub(r"\\[A-Za-z]+\*?|[{}\[\]]", " ", t)
    return f"\n\n{t.strip()}\n\n" if re.search(r"[A-Za-z]{2,}|\d", words) else ""


def subfigure_handler(body, subs):
    """A figure of subfigure environments: the figure (its caption and number) and one entry per subfigure with its
    own caption, number (2a from the .aux, or the figure's number and its letter) and images."""
    imgs = [(im.start(), s) for im in re.finditer(IMG_RX, body) if (s := image_source(im))]
    inside = lambda pos: any(a <= pos < b for a, b in subs)
    caps = caption_label(body)
    top = [c for c in caps if not inside(c[2])]
    plab = next((lm.group(1) for lm in reversed(list(re.finditer(r"\\label\{([^}]*)\}", body))) if not inside(lm.start())), None)
    plab = (top[0][1] if top and top[0][1] else plab)
    pcap = top[0][0] if top else None
    num = float_number("fig", pcap, plab) if pcap is not None else None
    fid = float_id("fig", num)
    mine = [n for pos, n in imgs if not inside(pos)]
    page = labels.get(plab, {}).get("page") if plab else None
    manifest["figures"].append({"id": fid, "number": num, "label": plab, "caption": cell_to_text(pcap or ""),
                                "source_file": mine[0] if mine else None, "sources": mine, "drawn_in_tex": None,
                                "pgfplots": None, "page": page})
    ph = [f"\n\nZZFIGURE{fid}ZZ\n\n"]
    for k, (a, b) in enumerate(subs):
        scap = next((c for c in caps if a <= c[2] < b), None)
        slab = (scap[1] if scap and scap[1] else None) or next((lm.group(1) for lm in re.finditer(r"\\label\{([^}]*)\}", body[a:b])), None)
        known = slab and not labels.get(slab, {}).get("duplicate") and labels.get(slab, {}).get("number")
        letter = chr(97 + k)
        snum = labels[slab]["number"] if known else (f"{num}{letter}" if num else None)
        sid = float_id("fig", None)
        smine = [n for pos, n in imgs if a <= pos < b]
        manifest["figures"].append({"id": sid, "number": snum, "label": slab, "parent": fid,
                                    "caption": f"({letter}) " + cell_to_text(scap[0] if scap else ""),
                                    "source_file": smine[0] if smine else None, "sources": smine,
                                    "drawn_in_tex": "tikz" if "\\begin{tikzpicture}" in body[a:b] else None, "pgfplots": None,
                                    "page": (labels.get(slab, {}).get("page") if known else None) or page})
        ph.append(f"\n\nZZFIGURE{sid}ZZ\n\n")
    return "".join(ph)


def float_tabular_text(body):
    """Plain text of the tabulars typed in a figure float (labels set beside or over the image): printed, but part
    of the figure rather than of a table."""
    parts = []
    for m, e in top_level_tabulars(body):
        t = body[m.end():e]
        if m.group(1) in ("tabularx", "tabular*") and t.lstrip().startswith("{"):
            _, k = find_group(t, t.index("{"))
            t = t[k:]
        t = re.sub(r"^\s*(?:\[[^\]]*\])?\s*", "", t)
        if t.startswith("{"):
            _, k = find_group(t, 0)                      # column spec
            t = t[k:]
        t = re.sub(r"\\(?:hline|toprule|midrule|bottomrule|cline\{[^}]*\}|cmidrule(?:\([^)]*\))?\{[^}]*\})", " ", t)
        t = re.sub(IMG_RX + r"|\\(?:[vh]space|vskip|hskip)\*?\s*(?:\{[^}]*\}|-?[\d.]+\s*[a-z]{2})|\\vcenter\b", " ", t)
        t = re.sub(r"\\\\(?:\*?\s*\[[^\]]*\])?|&", " ", t)
        parts.append(" ".join(cell_to_text(t, bold_markdown=False).split()))
    return " ".join(p for p in parts if p)


FIG_DRAWING_RX = re.compile(IMG_RX + r"|\\begin\{(?:tikzpicture|picture|pspicture|overpic|forest)\}|\\includepdf"
                            r"|\\(?:input|include|import|subimport)\s*\{")


def fig_handler(env, body):
    if not caption_label(body) and not FIG_DRAWING_RX.search(body):
        # a float that only lays out what is in it, with no caption and nothing drawn (2611.33896v1 sets two algorithms
        # side by side in one): its content goes on as text, not as an unnumbered figure with no image
        body = re.sub(r"^\s*\[[^\]\n]*\]", "", body)          # the float's placement, [t!]
        return "\n\n" + re.sub(r"\\(?:begin|end)\{minipage\}(?:\[[^\]]*\])*(?:\{[^{}]*\})?|\\centering\b|\\hfill\b",
                               "\n", body) + "\n\n"
    # A figure float that also stacks a \captionof{table} + tabular inside it (e.g., to keep a figure and ablation table
    # together on one page): split out the table so both the figure and the table are extracted as first-class objects.
    extra_table = ""
    cm_tab = re.search(r"\\captionof\s*\{table\}\s*(?:\[(?:[^\[\]]|\[[^\]]*\])*\])?\s*\{", body)
    if cm_tab and top_level_tabulars(body):
        cap_txt, cap_end = find_group(body, cm_tab.end() - 1)
        lm = re.match(r"\s*\\label\{([^}]*)\}", body[cap_end:])
        cap_slice_end = cap_end + (lm.end() if lm else 0)
        cap_chunk = body[cm_tab.start():cap_slice_end]
        tabs = top_level_tabulars(body)
        # Collect the tabular(s) paired with this \captionof{table}
        tab_spans = [(tm.start(), e + len("\\end{" + tm.group(1) + "}")) for tm, e in tabs]
        tab_chunks = [body[a:b] for a, b in tab_spans]
        # Remove the table spans and \captionof{table} from the figure body (from back to front)
        cuts = sorted(tab_spans + [(cm_tab.start(), cap_slice_end)], reverse=True)
        fig_body = body
        for a, b in cuts:
            fig_body = fig_body[:a] + "\n" + fig_body[b:]
        tab_body = "\n".join(tab_chunks) + "\n" + cap_chunk
        body = fig_body
        extra_table = table_handler("table", tab_body)
    n0 = len(manifest["figures"])
    subs = [(m.start(), env_end(body, m.end(), "subfigure")) for m in re.finditer(r"\\begin\{subfigure\}", body)]
    # nested subfigures are part of their outer one
    subs = [s for s in subs if not any(o[0] < s[0] and s[1] <= o[1] for o in subs if o != s)]
    out = (subfigure_handler(body, subs) if subs else plain_fig_handler(env, body)) + float_notes(env, body)
    typed = float_tabular_text(body)
    if typed:
        for f in manifest["figures"][n0:]:
            if not f.get("parent"):
                f["source_text"] = (f.get("source_text", "") + " " + typed).strip()
    return out + extra_table


def plain_fig_handler(env, body):
    imgs = [(im.start(), s) for im in re.finditer(IMG_RX, body) if (s := image_source(im))]
    caps = caption_label(body) or [(None, None, len(body))]
    plot = pgfplots(body) if "\\begin{tikzpicture}" in body else None
    ph = []
    for k, (cap, lab, at) in enumerate(caps):
        # an image belongs to the first caption after it; images after the last caption go to the last one
        lo = caps[k - 1][2] if k else -1
        mine = [n for pos, n in imgs if lo < pos < at or (k == len(caps) - 1 and pos > at)]
        num = float_number("fig", cap, lab)
        fid = float_id("fig", num)
        # a bare \footnotemark in a caption takes its text from a \footnotetext after the float (float_caption_notes)
        cap = re.sub(r"\\footnotemark(?![\[A-Za-z])", r"\\footnote{}", cap) if cap else cap
        manifest["figures"].append({"id": fid, "number": num, "label": lab, "caption": cell_to_text(cap or ""),
                                    "source_file": mine[0] if mine else None, "sources": mine,
                                    "drawn_in_tex": "tikz" if "\\begin{tikzpicture}" in body else None,
                                    "pgfplots": plot, "page": labels.get(lab, {}).get("page") if lab else None})
        ph.append(f"\n\nZZFIGURE{fid}ZZ\n\n")
    return "".join(ph)


def top_level_tabulars(body):
    out, pos = [], 0
    pat = re.compile(r"\\begin\{(tabularx|tabular\*|tabular|longtable)\}")
    while (m := pat.search(body, pos)):
        e = env_end(body, m.end(), m.group(1))
        out.append((m, e))
        pos = e
    return out


def table_handler(env, body):
    caps = caption_label(body)
    tabs = top_level_tabulars(body)
    if not tabs:  # e.g. a table float holding an image: leave it to pandoc
        return "\n\n" + body + "\n\n"
    ph, num_shared = [], None
    for k, (tm, e) in enumerate(tabs):
        if len(caps) == len(tabs):
            cap, lab, part = caps[k][0], caps[k][1], ""
        elif caps:
            cap, lab, part = (caps[0][0], caps[0][1], "" if k == 0 else chr(97 + k))
        else:
            cap, lab, part = None, None, ""
        num = float_number("table", cap, lab) if not part else num_shared
        num_shared = num
        tid = float_id("table", num) + part if not part else f"table{int(num):02d}{part}" if num and FLOAT_NUM.fullmatch(num) else float_id("table", None)
        i = tm.end()
        if tm.group(1) in ("tabularx", "tabular*"):
            _, i = find_group(body, body.index("{", i))
        while body[i:].lstrip().startswith("["):
            i = body.index("]", i) + 1
        spec, i = find_group(body, body.index("{", i))
        manifest["tables"].append({"id": tid, "number": num, "part": part or None, "label": lab,
                                   "caption": cell_to_text(cap) if cap else "", "col_spec": spec,
                                   "tabular": body[i:e], "page": labels.get(lab, {}).get("page") if lab else None})
        ph.append(f"\n\nZZTABLE{tid}ZZ\n\n")
    return "".join(ph) + float_notes(env, body)


eq_counter = [0]
eq_scope = [None]
NESTED_MATH = r"\\begin\{(cases|array|matrix|pmatrix|bmatrix|vmatrix|aligned|split|gathered|subarray|smallmatrix)\}.*?\\end\{\1\}"
# How equations are numbered, read from \numberwithin and from the numbers the .aux gives labelled equations:
# per section (1.4), per appendix (A1 in revtex, A.1 in aa), or one count through the paper.
_eq_labels = {k for m in re.finditer(r"\\begin\{(equation|align|gather|multline|eqnarray|flalign)\}(.*?)\\end\{\1\}", doc, re.S)
              for k in re.findall(r"\\label\{([^}]*)\}", m.group(2))}
_eq_aux = [labels[k]["number"] for k in _eq_labels if k in labels and not labels[k].get("duplicate")]
EQ_WITHIN = bool(re.search(r"\\numberwithin\s*\{equation\}\s*\{section\}", tex)) or (
    bool(_eq_aux) and all(re.fullmatch(r"[A-Z\d]+\.\d+", n) for n in _eq_aux))
# _CLASS was parsed above alongside natbib_opts
EQ_APP_SEP = ("." if any(re.fullmatch(r"[A-Z]\.\d+", n) for n in _eq_aux) else
              "" if any(re.fullmatch(r"[A-Z]\d+", n) for n in _eq_aux) else
              "" if _CLASS.startswith("revtex") else "." if _CLASS == "aa" else None)
_sec_marks = {}


def section_at(doc, pos):
    """(section number as printed, in appendix) at `pos` of doc, counting numbered \\section commands."""
    if id(doc) not in _sec_marks:
        marks, n, app = [], 0, False
        for m in re.finditer(r"\\appendix\b|\\section\s*(?:\[[^\]]*\])?\{", doc):
            if m.group(0).startswith("\\appendix"):
                app, n = True, 0
            else:
                n += 1
            marks.append((m.start(), chr(64 + n) if app and n else str(n), app))
        _sec_marks.clear()
        _sec_marks[id(doc)] = marks
    cur = ("0", False)
    for p, s, app in _sec_marks[id(doc)]:
        if p >= pos:
            break
        cur = (s, app)
    return cur


def eq_prefix(doc, pos):
    """Printed prefix of the next equation number and the scope its count restarts in."""
    sec, app = section_at(doc, pos)
    if app and EQ_APP_SEP is not None:
        return sec + EQ_APP_SEP, sec
    if EQ_WITHIN:
        return sec + ".", sec
    return "", None


def eq_handler(env, body):
    lab = re.search(r"\\label\{([^}]*)\}", body)
    base = env.rstrip("*")
    if env.endswith("*"):
        rows_numbered = []
    elif base in ("equation", "multline"):
        rows_numbered = [True]
    else:  # align, gather, eqnarray, flalign: one number per row unless \nonumber / \notag
        flat = re.sub(NESTED_MATH, "", body, flags=re.S)
        rows = [r for r in re.split(r"\\\\(?:\[[^\]]*\])?", flat) if r.strip()]
        rows_numbered = [not re.search(r"\\(nonumber|notag)\b", r) for r in rows]
    nums = []
    prefix, scope = eq_prefix(*ENV_AT) if ENV_AT else ("", None)
    if scope != eq_scope[0]:
        eq_scope[0], eq_counter[0] = scope, 0
    tags = re.findall(r"\\tag\*?\{([^}]*)\}", body)
    if tags:  # a \tag replaces the number and does not step the counter
        nums = tags
    else:
        for r in rows_numbered:
            if r:
                eq_counter[0] += 1
                nums.append(prefix + str(eq_counter[0]))
        aux_n = labels.get(lab.group(1), {}) if lab else {}
        if len(nums) == 1 and aux_n.get("number") and not aux_n.get("duplicate") and aux_n["number"] != nums[0]:
            # the .aux number is what LaTeX printed (a counter the scheme above does not model); follow it
            print(f"NOTE equation {lab.group(1)}: computed {nums[0]}, using aux {aux_n['number']}")
            nums = [aux_n["number"]]
            tail = re.search(r"(\d+)$", aux_n["number"])
            if tail and aux_n["number"].startswith(prefix):
                eq_counter[0] = int(tail.group(1))
    num = ", ".join(nums) if nums else None
    if lab and lab.group(1) in labels and labels[lab.group(1)]["number"] not in nums:
        print(f"WARNING equation numbering mismatch {lab.group(1)}: computed {num}, aux {labels[lab.group(1)]['number']}")
    latex = re.sub(r"\\label\{[^}]*\}", "", body).strip()
    idx = len(manifest["equations"]) + 1
    manifest["equations"].append({"id": f"eq{idx}", "number": num, "numbers": nums,
                                  "label": lab.group(1) if lab else None, "env": env, "latex": latex})
    return f"\n\nZZEQUATION{idx}ZZ\n\n"


def prompt_handler(env, body):
    title, i = find_group(body, body.index("{"))
    content = body[i:]
    listings = []

    def keep_listing(m):
        listings.append(m.group(1).strip("\n"))
        return f"\nLISTING{len(listings) - 1}\n"
    content = re.sub(r"\\begin\{lstlisting\}(?:\[[^\]]*\])?(.*?)\\end\{lstlisting\}", keep_listing, content, flags=re.S)
    paras = [p for p in re.split(r"\n\s*\n", content) if p.strip()]
    out = []
    for p in paras:
        lines = [cell_to_text(l, bold_markdown=False) for l in re.split(r"\\\\", p)]
        out.append("\n".join(l for l in lines if l))
    text = "\n\n".join(out)
    for k, l in enumerate(listings):
        text = text.replace(f"LISTING{k}", l)
    idx = len(manifest["prompts"]) + 1
    manifest["prompts"].append({"id": f"prompt{idx}", "title": cell_to_text(title, False), "text": text})
    return f"\n\nZZPROMPT{idx}ZZ\n\n"


thm_counter = {}


def theorem_handler(env, body):
    if env == "proof":
        opt = re.match(r"\s*\[([^\]]*)\]", body)
        head = opt.group(1) if opt else "Proof"
        body = body[opt.end():] if opt else body
        return f"\n\n\\textit{{{head}.}} {body.strip()} ∎\n\n"
    opt = re.match(r"\s*\[([^\]]*)\]", body)
    body = body[opt.end():] if opt else body
    lab = re.search(r"\\label\{([^}]*)\}", body)
    thm_counter[env] = thm_counter.get(env, 0) + 1
    num = labels.get(lab.group(1), {}).get("number") if lab else None
    num = num or str(thm_counter[env])
    name = f" ({opt.group(1)})" if opt else ""
    return f"\n\n\\textbf{{{theorems[env]} {num}{name}.}} {body.strip()}\n\n"


def extract_captionof_tables(d):
    """Extract non-floating tables that pair \\captionof{table} with a tabular inside center/minipage or bare prose."""
    # Pass 1: center / minipage wrappers containing both \captionof{table} and a tabular
    for wrap in ("center", "minipage"):
        pat = re.compile(r"\\begin\{" + wrap + r"\}")
        out, pos = [], 0
        while (m := pat.search(d, pos)):
            e = env_end(d, m.end(), wrap)
            inner = d[m.end():e]
            if re.search(r"\\captionof\s*\{table\}", inner) and top_level_tabulars(inner):
                out.append(d[pos:m.start()] + table_handler("table", inner))
                pos = e + len("\\end{" + wrap + "}")
            else:
                out.append(d[pos:m.end()])
                pos = m.end()
        out.append(d[pos:])
        d = "".join(out)
    # Pass 2: bare \captionof{table} paired with a directly adjacent tabular (before or after)
    while (cm := re.search(r"\\captionof\s*\{table\}\s*(?:\[(?:[^\[\]]|\[[^\]]*\])*\])?\s*\{", d)):
        _, cap_end = find_group(d, cm.end() - 1)
        lm = re.match(r"\s*\\label\{([^}]*)\}", d[cap_end:])
        c_end = cap_end + (lm.end() if lm else 0)
        # Prefer a tabular immediately before or immediately after the captionof
        after_tabs = top_level_tabulars(d[c_end:c_end + 25000])
        before_win_start = max(0, cm.start() - 25000)
        before_tabs = top_level_tabulars(d[before_win_start:cm.start()])
        picked = None
        if before_tabs:
            tm, te = before_tabs[-1]
            t_start = before_win_start + tm.start()
            t_end = before_win_start + te + len("\\end{" + tm.group(1) + "}")
            if cm.start() - t_end <= 800 and not re.search(r"\\(?:section|subsection|end\{)", d[t_end:cm.start()]):
                picked = (t_start, c_end)
        if not picked and after_tabs:
            tm, te = after_tabs[0]
            t_start = c_end + tm.start()
            t_end = c_end + te + len("\\end{" + tm.group(1) + "}")
            if tm.start() <= 800 and not re.search(r"\\(?:section|subsection)", d[c_end:t_start]):
                picked = (cm.start(), t_end)
        if not picked:
            break
        a, b = picked
        d = d[:a] + table_handler("table", d[a:b]) + d[b:]
    return d


alg_counter = [0]


def _render_algorithmic(body):
    """Convert algorithmic / algpseudocode markup into clean LaTeX lines so Pandoc preserves every step and math."""
    numbered = bool(re.match(r"\s*\[\s*1\s*\]", body))
    body = re.sub(r"^\s*\[[^\]]*\]\s*", "", body)
    # Tokenize on algorithmic control keywords
    KW = re.compile(
        r"\\(REQUIRE|ENSURE|STATE|FORALL|FOR|ENDFOR|WHILE|ENDWHILE|ELSIF|ELSE|IF|ENDIF|REPEAT|UNTIL|RETURN|PRINT"
        r"|Require|Ensure|State|ForAll|For|EndFor|While|EndWhile|ElsIf|Else|If|EndIf|Repeat|Until|Return|Print)\b"
    )
    matches = list(KW.finditer(body))
    if not matches:
        return body.strip()
    lines, lineno, indent = [], 0, 0
    for idx, m in enumerate(matches):
        kw = m.group(1).upper()
        seg = body[m.end():matches[idx + 1].start() if idx + 1 < len(matches) else len(body)].strip()
        # Unwrap leading {arg} for block keywords (\FOR{...}, \IF{...}, \WHILE{...}, \UNTIL{...})
        arg = ""
        if kw in ("FOR", "FORALL", "WHILE", "IF", "ELSIF", "UNTIL") and seg.startswith("{"):
            arg, end_a = find_group(seg, 0)
            seg = seg[end_a:].strip()
        arg = re.sub(r"\\TO\b", r"\\textbf{to}", arg)
        arg = re.sub(r"\\DOWNTO\b", r"\\textbf{downto}", arg)
        seg = re.sub(r"\\COMMENT\s*\{((?:[^{}]|\{[^{}]*\})*)\}", r" // \1", seg, flags=re.I)
        if kw in ("ENDFOR", "ENDWHILE", "ENDIF", "UNTIL", "ELSE", "ELSIF"):
            indent = max(0, indent - 1)
        pad = ""
        if kw == "REQUIRE":
            lines.append(f"\\textbf{{Require:}} {seg}")
            continue
        if kw == "ENSURE":
            lines.append(f"\\textbf{{Ensure:}} {seg}")
            continue
        lineno += 1
        pfx = f"{lineno}: " if numbered else ""
        if kw == "STATE":
            txt = seg
        elif kw == "FOR":
            txt = f"\\textbf{{for}} {arg} \\textbf{{do}}" + (f" {seg}" if seg else "")
            indent += 1
        elif kw == "FORALL":
            txt = f"\\textbf{{for all}} {arg} \\textbf{{do}}" + (f" {seg}" if seg else "")
            indent += 1
        elif kw == "ENDFOR":
            txt = "\\textbf{end for}"
        elif kw == "WHILE":
            txt = f"\\textbf{{while}} {arg} \\textbf{{do}}" + (f" {seg}" if seg else "")
            indent += 1
        elif kw == "ENDWHILE":
            txt = "\\textbf{end while}"
        elif kw == "IF":
            txt = f"\\textbf{{if}} {arg} \\textbf{{then}}" + (f" {seg}" if seg else "")
            indent += 1
        elif kw == "ELSIF":
            txt = f"\\textbf{{else if}} {arg} \\textbf{{then}}" + (f" {seg}" if seg else "")
            indent += 1
        elif kw == "ELSE":
            txt = "\\textbf{else}" + (f" {seg}" if seg else "")
            indent += 1
        elif kw == "ENDIF":
            txt = "\\textbf{end if}"
        elif kw == "REPEAT":
            txt = "\\textbf{repeat}" + (f" {seg}" if seg else "")
            indent += 1
        elif kw == "UNTIL":
            txt = f"\\textbf{{until}} {arg}"
        elif kw == "RETURN":
            txt = f"\\textbf{{return}} {seg}"
        elif kw == "PRINT":
            txt = f"\\textbf{{print}} {seg}"
        else:
            txt = seg
        lines.append(f"{pad}{pfx}{txt}")
    return "\n\n".join(lines)


def algorithm_handler(env, body):
    caps = caption_label(body)
    cap, lab = (caps[0][0], caps[0][1]) if caps else (None, None)
    num = labels.get(lab, {}).get("number") if lab and not labels.get(lab, {}).get("duplicate") else None
    if num and FLOAT_NUM.fullmatch(num):
        alg_counter[0] = int(num)
    elif not num:
        alg_counter[0] += 1
        num = str(alg_counter[0])
    head = f"\\textbf{{Algorithm {num}:}} {cap.strip()}" if cap else f"\\textbf{{Algorithm {num}.}}"
    am = re.search(r"\\begin\{algorithmic\}", body)
    if am:
        ae = env_end(body, am.end(), "algorithmic")
        algo_body = _render_algorithmic(body[am.end():ae])
    else:
        algo_body = float_notes(env, body).strip()
    return f"\n\n{head}\n\n{algo_body}\n\n"


# algorithms first: one set inside a figure (two side by side in minipages) is numbered and captioned as an algorithm,
# not taken as the figure's own caption
doc = replace_env(doc, ["algorithm*", "algorithm"], algorithm_handler)
doc = replace_env(doc, ["figure*", "figure", "wrapfigure"], fig_handler)
def longtable_handler(env, body):
    """Standalone \\begin{longtable}[pos]{colspec}...\\end{longtable} (not wrapped in \\begin{table})."""
    i = 0
    while body[i:].lstrip().startswith("["):
        i = body.index("]", i) + 1
    spec, i = find_group(body, body.index("{", i))
    tab = body[i:]
    # drop continuation header (\endfirsthead ... \endhead) and repeated footers (\endfoot ... \endlastfoot)
    first_head = None
    if "\\endfirsthead" in tab and "\\endhead" in tab:
        a = tab.index("\\endfirsthead")
        b = tab.index("\\endhead", a) + len("\\endhead")
        first_head, tab = tab[:a], tab[:a] + "\n" + tab[b:]
    elif "\\endhead" in tab:
        tab = tab.replace("\\endhead", "")
    if "\\endfoot" in tab and "\\endlastfoot" in tab:
        a = tab.index("\\endfoot")
        b = tab.index("\\endlastfoot", a) + len("\\endlastfoot")
        tab = tab[:a] + "\n" + tab[b:]
    else:
        tab = tab.replace("\\endfoot", "").replace("\\endlastfoot", "")
    # extract caption and label from the longtable header (usually before \toprule)
    caps = caption_label(first_head if first_head is not None else tab)
    cap, lab = (caps[0][0], caps[0][1]) if caps else (None, None)
    # strip \caption[...]{...}, \label{...}, and the trailing \\ on the caption row from the tabular rows
    def _strip_lt_caption(s):
        while (cm := re.search(r"\\caption\*?\s*(?:\[(?:[^\[\]]|\[[^\]]*\])*\])?\s*\{", s)):
            _, end_c = find_group(s, cm.end() - 1)
            tail = re.match(r"\s*(?:\\label\{[^}]*\}\s*)*(?:\\\\(?:\*?\s*\[[^\]]*\])?)?", s[end_c:])
            s = s[:cm.start()] + "\n" + s[end_c + (tail.end() if tail else 0):]
        return re.sub(r"\\label\{[^}]*\}", "", s)
    tab = _strip_lt_caption(tab)
    num = float_number("table", cap, lab)
    tid = float_id("table", num)
    manifest["tables"].append({"id": tid, "number": num, "part": None, "label": lab,
                               "caption": cell_to_text(cap) if cap else "", "col_spec": spec,
                               "tabular": tab, "page": labels.get(lab, {}).get("page") if lab else None})
    return f"\n\nZZTABLE{tid}ZZ\n\n"


doc = replace_env(doc, ["table*", "table", "wraptable", "sidewaystable*", "sidewaystable"], table_handler)
doc = replace_env(doc, ["longtable"], longtable_handler)
doc = extract_captionof_tables(doc)


def float_caption_notes(doc):
    """LaTeX prints only the mark of a \\footnote inside a float caption and loses its text; a \\footnotetext after
    the float prints the text under that number. The note moves onto the float's placeholder line so pandoc numbers
    it in reading order, and assemble.py puts the reference where the mark was in the caption."""
    entries = {e["id"]: e for e in manifest["figures"] + manifest["tables"]}
    for m in list(re.finditer(r"ZZ(?:FIGURE|TABLE)(\w+?)ZZ", doc))[::-1]:
        e = entries.get(m.group(1))
        cap = (e or {}).get("caption", "")
        if cap.count(" [footnote: ") != 1:
            continue
        nxt = re.search(r"\\footnotetext\s*(?:\[[^\]]*\])?\s*\{|\\footnote\b|ZZ(?:FIGURE|TABLE)", doc[m.end():])
        if not nxt or not nxt.group(0).startswith("\\footnotetext"):
            continue
        start = m.end() + nxt.start()
        note, end = find_group(doc, m.end() + nxt.end() - 1)
        doc = doc[:m.end()] + "\\footnote{" + note + "}" + doc[m.end():start] + doc[end:]
        i, depth = cap.index(" [footnote: "), 0
        for j in range(i + 1, len(cap)):
            depth += {"[": 1, "]": -1}.get(cap[j], 0)
            if depth == 0:
                break
        e["caption"], e["caption_mark_after"] = cap[:i] + cap[j + 1:], cap[:i]
    return doc


doc = float_caption_notes(doc)
if theorems:
    doc = replace_env(doc, sorted(theorems, key=len, reverse=True), theorem_handler)
doc = replace_env(doc, ["proof"], theorem_handler)


def display_brackets(d):
    """\\[ ... \\] is an unnumbered display like equation*; inside a footnote it stays inline math."""
    out, pos = [], 0
    for fm in re.finditer(r"\\footnote\s*\{", d):
        if fm.start() < pos:
            continue
        note, end = find_group(d, fm.end() - 1)
        note = re.sub(r"(?<!\\)\\\[(.*?)(?<!\\)\\\]", lambda m: " $" + m.group(1).strip() + "$ ", note, flags=re.S)
        out.append(d[pos:fm.end() - 1] + "{" + note + "}")
        pos = end
    d = "".join(out) + d[pos:]
    return re.sub(r"(?<!\\)\\\[(.*?)(?<!\\)\\\]", lambda m: "\\begin{equation*}" + m.group(1) + "\\end{equation*}", d, flags=re.S)


doc = display_brackets(doc)
doc = replace_env(doc, ["equation*", "equation", "align*", "align", "multline*", "multline", "gather*", "gather",
                        "eqnarray*", "eqnarray", "flalign*", "flalign"], eq_handler)
doc = replace_env(doc, ["promptbox"], prompt_handler)


# ---------- enumerate with custom \arabic* labels -> itemize with explicit labels ----------
def relabel_enumerate(doc):
    out, pos = [], 0
    pat = re.compile(r"\\begin\{enumerate\}\[([^\]]*label=[^\]]*)\]")
    while True:
        m = pat.search(doc, pos)
        if not m:
            out.append(doc[pos:])
            return "".join(out)
        opts = m.group(1)
        lm = re.search(r"label=(\\textbf\{.*?\}|[^,]*)(?=,|$)", opts)
        tmpl = lm.group(1)
        e = doc.index("\\end{enumerate}", m.end())
        body = doc[m.end():e]
        parts = re.split(r"\\item\b", body)
        new = parts[0] + "".join(f"\\item {tmpl.replace(chr(92) + 'arabic*', str(k))} {p}" for k, p in enumerate(parts[1:], 1))
        out.append(doc[pos:m.start()] + "\\begin{itemize}" + new + "\\end{itemize}")
        pos = e + len("\\end{enumerate}")


doc = relabel_enumerate(doc)
doc = re.sub(r"\\begin\{enumerate\}\[[^\]]*\]", r"\\begin{enumerate}", doc)


def _roman(n):
    out = ""
    for v, s in ((10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i")):
        while n >= v:
            out, n = out + s, n - v
    return out


LABELENUMI_RX = re.compile(r"\\renewcommand\{?\\labelenumi\}?\{((?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*)\}")
# a preamble \renewcommand{\labelenumi} sets the labels of every first-level enumerate
_pre_lab = LABELENUMI_RX.search(tex.split("\\begin{document}", 1)[0])
PREAMBLE_LABELENUMI = _pre_lab.group(0) if _pre_lab else ""


def explicit_items(doc):
    """An enumerate whose labels the paper sets (\\renewcommand{\\labelenumi}{(\\roman{enumi})}, or \\item[x])
    -> itemize with the labels written out; pandoc would renumber them 1, 2, 3."""
    out, pos = [], 0
    while (m := re.search(r"\\begin\{enumerate\}", doc[pos:])):
        s = pos + m.start()
        e = env_end(doc, s + len(m.group(0)), "enumerate")
        body = doc[s + len(m.group(0)):e]
        inner = re.sub(r"\\begin\{(enumerate|itemize)\}.*?\\end\{\1\}", lambda x: " " * len(x.group(0)), body, flags=re.S)
        lab = LABELENUMI_RX.search(inner) or (PREAMBLE_LABELENUMI and LABELENUMI_RX.search(PREAMBLE_LABELENUMI))
        if not lab and not re.search(r"\\item\s*\[", inner):
            out.append(doc[pos:s + len(m.group(0))])
            pos = s + len(m.group(0))
            continue
        if lab and lab.string is inner:
            body = body[:lab.start()] + " " * (lab.end() - lab.start()) + body[lab.end():]
            inner = inner[:lab.start()] + " " * (lab.end() - lab.start()) + inner[lab.end():]
        cuts = [im.start() for im in re.finditer(r"\\item\b", inner)]
        parts = [body[:cuts[0]] if cuts else body] + [body[a:b] for a, b in zip(cuts, cuts[1:] + [len(body)])]
        items = []
        for k, p in enumerate(parts[1:], 1):
            p = p[len("\\item"):]
            om = re.match(r"\s*\[([^\]]*)\]", p)
            if om:
                label, p = om.group(1), p[om.end():]
            elif lab:
                label = (lab.group(1).replace("\\roman{enumi}", _roman(k)).replace("\\Roman{enumi}", _roman(k).upper())
                         .replace("\\arabic{enumi}", str(k)).replace("\\alph{enumi}", chr(96 + k)))
            else:
                label = f"{k}."
            items.append(f"\\item {label} {p}")
        out.append(doc[pos:s] + "\\begin{itemize}" + parts[0] + "".join(items) + "\\end{itemize}")
        pos = e + len("\\end{enumerate}")
    return "".join(out) + doc[pos:]


doc = explicit_items(doc)
doc = re.sub(r"\\renewcommand\s*\{?\\label(?:enum|item)i{1,4}\}?\s*\{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\}", "", doc)

# ---------- section numbering (verified against aux) ----------
counters, appendix = [0, 0, 0], False
# the numbers LaTeX printed, in order, from the contents entries in the .aux (revtex prints I, II, A, B)
TOC = [e for e in re.findall(r"\\contentsline\s*\{(section|subsection|subsubsection)\}\s*\{\s*\\numberline\s*\{([^{}]*)\}", aux)
       if e[1].strip()]     # revtex writes \numberline{} for starred sections
_numbered = re.findall(r"\\(section|subsection|subsubsection)\{", doc)
if [lv for lv, _ in TOC] != _numbered:
    TOC = []        # \addcontentsline entries or a different depth: keep the computed numbers
APPENDIX_WORD = _CLASS.startswith("revtex") or _CLASS == "aa"     # "Appendix A: Title"
out, pos = [], 0
for m in re.finditer(r"\\appendix\b|\\(section|subsection|subsubsection)(\*?)\{", doc):
    out.append(doc[pos:m.start()])
    if m.group(0).startswith("\\appendix"):
        appendix, counters = True, [0, 0, 0]
        pos = m.end()
        continue
    title, end = find_group(doc, m.end() - 1)
    level = ["section", "subsection", "subsubsection"].index(m.group(1))
    if m.group(2) == "*":
        out.append(f"\\{m.group(1)}*{{{title}}}")
    else:
        counters[level] += 1
        for k in range(level + 1, 3):
            counters[k] = 0
        first = chr(64 + counters[0]) if appendix else str(counters[0])
        num = ".".join([first] + [str(c) for c in counters[1:level + 1]])
        if TOC:
            num = TOC.pop(0)[1].replace("\\,", "").strip()
        lab = re.match(r"\s*\\label\{([^}]*)\}", doc[end:])
        aux_num = labels.get(lab.group(1), {}).get("number", "").replace("\\,", "") if lab else ""
        if aux_num and not aux_num.endswith(num):     # revtex refers to subsection B of III as "III B"
            print(f"WARNING section numbering mismatch {lab.group(1)}: computed {num}, aux {aux_num}")
        if appendix and level == 0 and APPENDIX_WORD:
            out.append(f"\\{m.group(1)}*{{Appendix {num}: {title}}}")
        else:
            out.append(f"\\{m.group(1)}*{{{num} {title}}}")
    pos = end
out.append(doc[pos:])
doc = "".join(out)


# ---------- \paragraph and \subparagraph: run in, as the class prints them ----------
def _runs_in(defs, cmd):
    """True unless the last definition of \\<cmd> sets it as a display heading: an \\@startsection whose after-skip is
    not negative, or a titlesec \\titleformat with a shape other than runin. The standard classes run it in."""
    runin = True
    for m in re.finditer(r"\\(?:def|gdef|(?:renew|new|provide)command\*?|DeclareRobustCommand\*?)\s*\{?\\" + cmd +
                         r"\}?\s*\{\s*\\@startsection\s*\{" + cmd + r"\}|\\titleformat\s*\{\\" + cmd +
                         r"\}\s*(?:\[([A-Za-z]*)\])?", defs):
        if m.group(0).startswith("\\titleformat"):
            runin = m.group(1) == "runin"
            continue
        i, groups = m.end(), []
        while len(groups) < 4:
            g = re.match(r"\s*\{", defs[i:])
            if not g:
                break
            content, i = find_group(defs, i + g.end() - 1)
            groups.append(content)
        if len(groups) == 4:            # {level}{indent}{beforeskip}{afterskip}
            runin = groups[3].strip().startswith("-")
    return runin


RUNS_IN = {c: _runs_in(STYLE_DEFS, c) for c in ("paragraph", "subparagraph")}
# LaTeX sets a run-in title on a line of its own when a list or a display comes next: then it prints as a heading
_DISPLAY_NEXT = re.compile(r"\s*(?:\\begin\{(?:itemize|enumerate|description|quote|quotation|verse|center|flushleft|"
                           r"flushright|verbatim|Verbatim|lstlisting|minted|tabbing|trivlist|list|equation|align|"
                           r"gather|multline|eqnarray|displaymath)\*?\}|\\\[|\$\$)")


def run_in_titles(d):
    out, pos = [], 0
    for m in re.finditer(r"\\(subparagraph|paragraph)(?![A-Za-z@])\*?\s*(?:\[(?:[^\[\]]|\[[^\]]*\])*\])?\s*\{", d):
        if m.start() < pos or not RUNS_IN[m.group(1)]:
            continue
        title, end = find_group(d, m.end() - 1)
        lab = re.match(r"(?:\s*\\label\{[^{}]*\})*", d[end:])
        after = end + lab.end()
        if _DISPLAY_NEXT.match(d, after):
            continue
        out.append(d[pos:m.start()])
        out.append(f"\n\n\\textbf{{{title.strip()}}}{lab.group(0).strip()} ")
        pos = after + re.match(r"\s*", d[after:]).end()
    out.append(d[pos:])
    return "".join(out)


doc = run_in_titles(doc)
doc = re.sub(r"\\label\{[^}]*\}", "", doc)
doc = re.sub(r"\\noindent\s*\$\\bullet\$\s*", "\n\nZZBULLETZZ ", doc)
doc = re.sub(r"\\noindent\s*", "", doc)
# spacing and page-break commands print nothing, but pandoc drops the brace group that follows them
# (\smallskip{\sf Case 1:} loses "Case 1:")
doc = re.sub(r"\\(?:small|med|big)(?:skip|break)(?![A-Za-z])|\\(?:goodbreak|filbreak|clearpage|newpage|pagebreak|indent|centering|raggedleft)"
             r"(?![A-Za-z])(?:\[\d\]|\[[^\]]*\])?[ \t]*", "", doc)
doc = doc.replace("~", " ")

(WORK / "body.tex").write_text(doc)
(WORK / "manifest.json").write_text(json.dumps(manifest, indent=1, ensure_ascii=False))
texmath.record_leaks(P, "2 prepare TeX")
print(f"main={main_name} citation_style={style} figures={len(manifest['figures'])} tables={len(manifest['tables'])} "
      f"equations={len(manifest['equations'])} prompts={len(manifest['prompts'])} citations={len(cites)} bib={len(bib)} "
      f"comments={len(comments)} labels={len(labels)}")
unres = re.findall(r"UNRESOLVED CITATION \S+|\?\?", doc)
print("unresolved:", unres)
print("conditionals TeX decided: " + ", ".join(
    f"{rel} {'changed since the probe' if v is None else f'{v[0]} resolved, {v[1]} left'}"
    for rel, v in sorted(COND_DONE.items())) if COND_DONE else "conditionals TeX decided: none")

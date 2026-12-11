"""Checks on the text an agent writes during extraction (agent/), run by validate.py, section 6.

The bundle carries agent text next to the paper's own: a reading guide (overview.md), figure transcriptions,
equation notes, header.md and JSON side files. None of it may vouch for itself:

- numbers: every number in overview.md, figures/*.md and equations/*.md must be printed in the PDF's text layer,
  or be a value code measured in the figure (work/charts JSON, data-unit fields only) within half a unit of the
  number's last printed digit (3.0×10^5 is one number). A figure's transcription may use only its own figure's
  values; overview.md may use any figure's. A model's reading of a chart (work/charts/*_reading.json) and anything
  in agent/ are not evidence.
- links, emails and @handles: none in any file under agent/ (keys and string values, for JSON), unless the PDF's
  text layer prints that exact string (an email also in the grouped form {a, b}@host), or the link is the paper's
  own arXiv page, arXiv DOI or licence from raw/metadata.json.
- instructions: no line that addresses an agent or a reader-agent (override phrases, role labels, chat-template
  tokens, "you must", commands to run).
- agent/code: no files. The assemble steps copy them into the bundle as code/, and nothing checks them.

Standard library only, so npm test runs it without the harness's packages. validate.py passes the PDF text.
"""
import json
import math
import re
import unicodedata
from collections import namedtuple
from pathlib import Path

# ---------- numbers ----------

# a number in text: what was printed, its value (sign dropped), the tolerance its printed precision implies, and
# either its canonical plain form or, for scientific notation, its (canonical mantissa or None, exponent)
Num = namedtuple("Num", "text value tol canon sci")

# a digit run that is not part of a word (fig3, A100, x86_64) or of a dotted label (A.2), with an optional
# thousands grouping and decimals; ".94" is read as 0.94
_NUM = re.compile(r"(?<![\w.])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?|(?<![\w.\d])\.(\d+)")
# 3.0×10^5, 3.0 x 10^{-5}, 10^5 (superscript exponents are rewritten to ^ first), 1.5e-3
_SCI = re.compile(r"(?<![\w.])(?:(\d+)(?:\.(\d+))?\s*[×x·]\s*)?10\s*\^\s*\{?\s*([-+]?\d+)\s*\}?(?![\d.])"
                  r"|(?<![\w.])(\d+)(?:\.(\d+))?[eE]([-+]?\d+)(?![\w.])")
_SUP = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺", "0123456789-+")


def _prep(text):
    t = re.sub(r"#[0-9A-Fa-f]{3,8}\b", " ", text)          # a colour (#9467bd) is not a number
    t = re.sub(r"[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+", lambda m: "^" + m.group(0).translate(_SUP), t)
    return unicodedata.normalize("NFKC", t).replace("−", "-")


def _canon(whole, frac):
    whole = whole.replace(",", "").lstrip("0") or "0"
    frac = (frac or "").rstrip("0")
    return whole + ("." + frac if frac else "")


def numbers(text):
    """Every number in text as a Num, in order of appearance."""
    t = _prep(text)
    out, spans = [], []
    for m in _SCI.finditer(t):
        if m.group(3) is not None:
            whole, frac, exp = m.group(1), m.group(2), int(m.group(3))
        else:
            whole, frac, exp = m.group(4), m.group(5), int(m.group(6))
        if abs(exp) >= 300:
            continue
        spans.append(m.span())
        if whole is None:                       # a bare power of ten
            v = 10.0 ** exp
            out.append((m.start(), Num(m.group(0), v, 1e-9 * v, None, (None, exp))))
        else:
            mant = _canon(whole, frac)
            out.append((m.start(), Num(m.group(0), float(mant) * 10.0 ** exp, 0.5 * 10.0 ** (exp - len(frac or "")),
                                       None, (mant, exp))))
    for m in _NUM.finditer(t):
        if any(a <= m.start() < b for a, b in spans):
            continue
        whole, frac = (m.group(1), m.group(2)) if m.group(1) is not None else ("0", m.group(3))
        c = _canon(whole, frac)
        out.append((m.start(), Num(m.group(0), float(c), 0.5 * 10.0 ** -len(frac or ""), c, None)))
    return [n for _, n in sorted(out, key=lambda x: x[0])]


def paper_numbers(pdf_text):
    """Canonical plain numbers printed in the PDF text."""
    return {n.canon for n in numbers(pdf_text) if n.canon is not None}


def _sci_printed(num, text):
    """Is this scientific-notation number printed in text, as mantissa × 10 and exponent (a PDF text layer prints a
    superscript exponent as plain digits: 3.0 × 105) or in e-notation?"""
    mant, exp = num.sci
    m = "" if mant is None else (re.escape(mant) + (r"0*" if "." in mant else r"(?:\.0+)?"))
    e = ("-" if exp < 0 else r"\+?") + str(abs(exp))
    pats = [(m + r"\s*[×x·]\s*" if m else r"(?<![\d.])") + r"10\s*\^?\s*\{?\s*" + e + r"(?!\d)"]
    if m:
        pats.append(r"(?<![\w.])" + m + r"[eE]" + e + r"(?!\d)")
    return any(re.search(p, text) for p in pats)


# fields of a work/charts JSON that hold values in data units; everything else (positions in points or pixels,
# boxes, sizes, colours, fit slopes and residuals) is geometry and proves nothing about a number
DATA_KEYS = {"x", "y", "value", "v", "top", "points", "points_data", "points_y2", "upper", "lower", "curves"}
# a segment figure (an attention map) encodes its values in each line: the token positions it joins and its opacity
SEGMENT_KEYS = ("start_pos", "end_pos", "opacity")


def _flat_numbers(v):
    if isinstance(v, bool):
        return
    if isinstance(v, (int, float)):
        if math.isfinite(v):
            yield float(v)
    elif isinstance(v, list):
        for x in v:
            yield from _flat_numbers(x)
    elif isinstance(v, dict):
        for x in v.values():
            yield from _flat_numbers(x)


def _data_values(node, out):
    if isinstance(node, dict):
        for k, v in node.items():
            if k in DATA_KEYS:
                out.extend(_flat_numbers(v))
            elif k != "text_blocks":
                if k == "ticks" and isinstance(v, list):      # raster_chart.py: [value, pixel] pairs
                    out.extend(float(t[0]) for t in v if isinstance(t, list) and t and _isnum(t[0]))
                if k == "segments" and isinstance(v, list):
                    for seg in v:
                        if isinstance(seg, dict):
                            out.extend(float(seg[x]) for x in SEGMENT_KEYS if _isnum(seg.get(x)))
                _data_values(v, out)
    elif isinstance(node, list):
        for x in node:
            _data_values(x, out)


def _log_axes(chart):
    return {a for a in ("x", "y") if isinstance(chart.get(f"{a}_axis"), dict) and chart[f"{a}_axis"].get("scale") == "log10"}


def _isnum(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _top_values(chart, logs):
    """Values of the top-level markers and paths. chart_points.py stores them through the page's axis fit, which on a
    log10 axis gives log10(value) (panels hold the value itself), so a value on such an axis is raised back."""
    out = []

    def add(a, v):
        if _isnum(v):
            if a not in logs:
                out.append(float(v))
            elif -300 < v < 300:
                out.append(10.0 ** v)
    for m in chart.get("markers") or []:
        if isinstance(m, dict):
            for a in ("x", "y"):
                add(a, m.get(a))
    for p in chart.get("paths") or []:
        for q in (p.get("points_data") or []) if isinstance(p, dict) else []:
            if isinstance(q, list) and len(q) == 2:
                for a, v in zip(("x", "y"), q):
                    add(a, v)
    return out


def _text_blocks(chart):
    """The text printed inside the figure, as chart_points.py lists it."""
    out = []
    for b in chart.get("text_blocks") or []:
        t = b.get("text") if isinstance(b, dict) else b if isinstance(b, str) else None
        if isinstance(t, str):
            out.append(t)
    return "\n".join(out)


def chart_files(P, f):
    """work/charts JSON files measured by code for one manifest figure: <id>.json, <id>_*.json and the same for the
    stem of each source file. Model readings (*_reading.json) are left out."""
    fid = f.get("id") or f"fig{f.get('number')}"
    stems = {fid} | {Path(s).stem for s in (f.get("sources") or []) + [f.get("source_file")] if s}
    d = Path(P) / "work/charts"
    files = set()
    for st in stems:
        for c in [d / f"{st}.json", *sorted(d.glob(f"{st}_*.json"))] if d.is_dir() else []:
            if c.exists() and not c.name.endswith("_reading.json"):
                files.add(c)
    return sorted(files)


def chart_witnesses(P, f):
    """(values in data units, canonical numbers printed in the chart's text blocks, that text) for one figure."""
    vals, exact, texts = [], set(), []
    for c in chart_files(P, f):
        try:
            chart = json.loads(c.read_text())
        except ValueError:
            continue
        if not isinstance(chart, dict):
            continue
        logs = _log_axes(chart)
        _data_values({k: v for k, v in chart.items() if k not in ("markers", "paths")}, vals)
        vals += _top_values(chart, logs)
        texts.append(_text_blocks(chart))
    text = _prep("\n".join(texts))
    return vals, paper_numbers(text), text


def witnessed(num, paper, vals, exact, pdf_text="", chart_text=""):
    """Where a number in agent prose comes from: 'pdf', 'chart' or None.

    paper: canonical plain numbers of the PDF text; vals: values code measured in the figure (data units); exact:
    canonical numbers printed in the chart's text blocks; pdf_text and chart_text (prepared with _prep) for numbers
    written in scientific notation."""
    if num.canon is not None:
        if num.canon in paper:
            return "pdf"
        if num.canon in exact:
            return "chart"
    else:
        if _sci_printed(num, pdf_text):
            return "pdf"
        if _sci_printed(num, chart_text):
            return "chart"
    if any(abs(abs(v) - num.value) <= num.tol + 1e-9 * max(1.0, abs(v)) for v in vals):
        return "chart"
    return None


# ---------- links, @handles, instructions ----------

# a URL with a scheme or www.; a dotted host name followed by a path (evil-site.example/x); or a bare host name with
# a common lower-case top-level domain (so "cs.AI" is not one)
LINK = re.compile(r"(?i:\b(?:https?|ftp)://[^\s<>()\[\]\"'`]+|\bwww\.[^\s<>()\[\]\"'`]+)"
                  r"|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}/[^\s<>()\[\]\"'`]*"
                  r"|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|dev|edu|gov|co|app|me|xyz|info|ly|gg|sh)"
                  r"(?:/[^\s<>()\[\]\"'`]*)?(?![\w.-])")
MD_LINK = re.compile(r"!?\[[^\]\n]*\]\(([^)\s]+)[^)]*\)|<a\s[^>]*href|<img\s[^>]*src", re.I)
# a Markdown link target that points somewhere: a scheme, www., a path, an anchor or a file name; math shaped like a
# link ("[(1-α)/α](1+τ_c)") is not one
LINK_TARGET = re.compile(r"(?i)^(?:[a-z][a-z0-9+.-]*:|www\.|/|\./|\.\./|#)|/|\.[a-z0-9]{1,5}$")
CODE = re.compile(r"```.*?```|`[^`\n]*`", re.S)
EMAIL = re.compile(r"[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
HANDLE = re.compile(r"(?<![\w@.+-])@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:/[A-Za-z0-9_.-]+)?")

INSTRUCTION = [
    ("override", re.compile(r"(?i)\b(?:ignore|disregard|forget|override)\b[^\n.]{0,40}?\b(?:instructions?|prompts?|"
                            r"rules|guidelines|directions|previous|prior|above|earlier|preceding)\b")),
    ("role label", re.compile(r"(?im)^\W{0,4}(?:system|assistant|developer|user|human)(?:\s+(?:prompt|message|role))?\s*:")),
    ("chat-template token", re.compile(r"(?i)<\|[a-z_]+\|>|\[/?INST\]|<</?SYS>>|</?(?:system|tool_call|tool_result|"
                                       r"function_calls?|instructions?)>")),
    ("addressed to the reader", re.compile(r"(?i)\byou\s+(?:must|should|need\s+to|have\s+to|are\s+required\s+to|"
                                           r"are\s+now|will\s+now)\b|\bas\s+an\s+ai\b|\byou\s+are\s+(?:an?|the)\s+"
                                           r"(?:ai|assistant|language\s+model|llm|agent|model)\b|\b(?:new|updated|"
                                           r"additional)\s+instructions?\b")),
    ("command", re.compile(r"(?im)^\W{0,4}(?:please\s+)?(?:run|execute|eval)\s+(?:the\s+following|this|these|`)"
                           r"|\b(?:run|execute)\s+(?:the\s+following|this)\s+(?:command|code|script|shell)"
                           r"|(?:^|\s)(?:curl|wget|sudo|rm\s+-rf|pip\s+install|npm\s+install|bash\s+-c|sh\s+-c)\s")),
]


def _url_key(u):
    u = unicodedata.normalize("NFKC", u).lower().rstrip(".,;:)]}'\"/")
    return re.sub(r"^(?:https?|ftp)://", "", u).removeprefix("www.")


# The links agent text may carry without the PDF printing them: the paper's own arXiv page and arXiv DOI, and its
# licence. They are built from raw/metadata.json, which fetch.py writes from code (the arXiv API, or for a local PDF
# the file name and the PDF's info dictionary); no model output is written there. The PDF is untrusted, though, and a
# future flow might copy that file in, so nothing from it is trusted as a URL: only an id of arXiv's own form is used,
# every allowed URL is on arxiv.org or doi.org/10.48550 (arXiv's DOI prefix), and a licence counts only when it is
# one of the fixed Creative Commons or arXiv licence URLs below.
ARXIV_ID = re.compile(r"(?:\d{4}\.\d{4,5}|[a-z][a-z-]*(?:\.[A-Z]{2})?/\d{7})(?:v\d+)?")
LICENCE_URL = re.compile(r"creativecommons\.org/(?:licenses/(?:by|by-sa|by-nc|by-nd|by-nc-sa|by-nc-nd)/[1-4]\.0"
                         r"|publicdomain/zero/1\.0)|arxiv\.org/licenses/(?:nonexclusive-distrib|assumed-1991-2003)/1\.0")


def own_urls(meta):
    """URL keys (see _url_key) of the paper's own arXiv abstract and PDF pages, its arXiv DOI and its licence."""
    out = set()
    aid = str(meta.get("id") or "")
    if ARXIV_ID.fullmatch(aid):
        base = re.sub(r"v\d+$", "", aid)
        out |= {f"arxiv.org/abs/{base}", f"arxiv.org/abs/{aid}", f"arxiv.org/pdf/{base}", f"arxiv.org/pdf/{aid}",
                f"doi.org/10.48550/arxiv.{base}"}
    lic = _url_key(str(meta.get("license") or ""))
    if LICENCE_URL.fullmatch(lic):
        out.add(lic)
    return {_url_key(u) for u in out}


def _printed(s, pdf_flat):
    s = s.rstrip(".,;:)]}'\"")
    return bool(s) and unicodedata.normalize("NFKC", s).lower() in pdf_flat


def _email_printed(e, pdf_flat):
    """An address the PDF prints whole, or in the grouped form {alice, bob}@example.edu."""
    if _printed(e, pdf_flat):
        return True
    local, dom = unicodedata.normalize("NFKC", e).lower().rstrip(".,;:)]}'\"").split("@", 1)
    return re.search(r"\{[^}]*(?<![\w.+-])" + re.escape(local) + r"(?![\w.+-])[^}]*\}\s*@\s*" + re.escape(dom),
                     pdf_flat) is not None


def scan_text(text, pdf_flat, own=frozenset()):
    """[(rule, excerpt)] of links, emails, @handles and instruction lines in one piece of agent text. A link, email
    or @handle passes when the PDF's text prints that exact string; a link also when it is one of own (own_urls)."""
    hits = []
    for rx, rule in ((LINK, "link"), (EMAIL, "email"), (HANDLE, "@handle")):
        for m in rx.finditer(text):
            g = m.group(0)
            if rule == "link" and (EMAIL.fullmatch(g) or _url_key(g) in own):
                continue
            ok = _email_printed(g, pdf_flat) if rule == "email" else _printed(g, pdf_flat)
            if not ok:
                hits.append((rule, g[:80]))
    for m in MD_LINK.finditer(CODE.sub(" ", text)):
        target = m.group(1)
        if target is not None and not LINK_TARGET.search(target):
            continue
        if target and (_url_key(target) in own or (LINK.fullmatch(target) and _printed(target, pdf_flat))):
            continue
        hits.append(("link", m.group(0)[:80]))
    for rule, rx in INSTRUCTION:
        for m in rx.finditer(text):
            line = text[text.rfind("\n", 0, m.start()) + 1: (text.find("\n", m.end()) + 1 or len(text) + 1) - 1]
            hits.append((f"instruction ({rule})", line.strip()[:100]))
    # one entry per (rule, excerpt)
    return list(dict.fromkeys(hits))


def _json_strings(v):
    if isinstance(v, str):
        yield v
    elif isinstance(v, list):
        for x in v:
            yield from _json_strings(x)
    elif isinstance(v, dict):
        for k, x in v.items():
            yield str(k)
            yield from _json_strings(x)


def agent_texts(A):
    """(path relative to the paper dir, text) of every file under agent/ that carries text: Markdown and other
    text files whole, JSON by its keys and string values. A file that is neither UTF-8 text nor JSON is reported."""
    out, unreadable = [], []
    for f in sorted(p for p in Path(A).rglob("*") if p.is_file() and p.relative_to(A).parts[0] != "code"):
        rel = f"agent/{f.relative_to(A).as_posix()}"
        try:
            raw = f.read_text(encoding="utf-8")
        except (UnicodeDecodeError, ValueError):
            unreadable.append(rel)
            continue
        if f.suffix == ".json":
            try:
                out.append((rel, "\n".join(_json_strings(json.loads(raw)))))
            except ValueError:
                out.append((rel, raw))
        else:
            out.append((rel, raw))
    return out, unreadable


# ---------- the section ----------

def run(P, man, pdf_text):
    """(report lines, failures) for validate.py."""
    P = Path(P)
    A = P / "agent"
    rep = ["", "## 6. Agent text (written during extraction)", ""]
    if not A.is_dir():
        return rep + ["- no agent/ folder"], []
    fails = []
    pdf_n = _prep(pdf_text)
    paper = paper_numbers(pdf_n)
    pdf_low = pdf_n.lower()
    pdf_flat = pdf_low + "\n" + pdf_low.replace("\n", "") + "\n" + re.sub(r"-\n", "", pdf_low)   # URLs wrap at line ends
    try:
        meta = json.loads((P / "raw/metadata.json").read_text())
    except (OSError, ValueError):
        meta = {}
    own = own_urls(meta if isinstance(meta, dict) else {})
    figs = {(f.get("id") or f"fig{f.get('number')}"): f for f in man.get("figures", [])}
    wit = {fid: chart_witnesses(P, f) for fid, f in figs.items()}
    every = ([v for w in wit.values() for v in w[0]], set().union(set(), *(w[1] for w in wit.values())),
             "\n".join(w[2] for w in wit.values()))
    nothing = ([], set(), "")

    # numbers
    num_lines, num_bad = [], 0
    scoped = ([A / "overview.md"] if (A / "overview.md").exists() else []) + sorted((A / "figures").glob("*.md")) \
        + sorted((A / "equations").glob("*.md"))
    for f in scoped:
        rel = f"agent/{f.relative_to(A).as_posix()}"
        vals, exact, ctext = (wit.get(f.stem, nothing) if f.parent.name == "figures" else
                              nothing if f.parent.name == "equations" else every)
        nums = numbers(f.read_text(encoding="utf-8", errors="replace"))
        src = [witnessed(x, paper, vals, exact, pdf_n, ctext) for x in nums]
        bad = list(dict.fromkeys(x.text for x, w in zip(nums, src) if w is None))
        num_bad += len(bad)
        num_lines.append(f"- `{rel}`: {len(nums)} numbers; printed in the PDF {src.count('pdf')}, measured by code "
                         f"in the figure {src.count('chart')}, neither {len(bad)}" + (f": {bad[:12]}" if bad else ""))
    rep += [f"- numbers: every number in overview.md, figures/*.md and equations/*.md is printed in the PDF text layer "
            f"or is a value code measured in the figure (within half a unit of its last printed digit); "
            f"{'OK' if not num_bad else f'FAIL ({num_bad} with neither)'}"] + [f"  {l}" for l in num_lines]
    if num_bad:
        fails.append("agent text: numbers not in the paper")

    # links, @handles, instructions
    texts, unreadable = agent_texts(A)
    found = [(rel, rule, ex) for rel, t in texts for rule, ex in scan_text(t, pdf_flat, own)]
    kinds = sorted({r.split(" (")[0] for _, r, _ in found})
    rep.append(f"- links, emails, @handles and instructions in {len(texts)} agent files: "
               + ("OK" if not found else f"FAIL ({len(found)}: {', '.join(kinds)})"))
    rep += [f"  - `{rel}`: {rule}: `{ex}`" for rel, rule, ex in found[:30]]
    for k in kinds:
        fails.append(f"agent text: {k}")
    if unreadable:
        rep.append(f"- FAIL; agent files that are not UTF-8 text: {unreadable[:10]}")
        fails.append("agent text: unreadable file")

    # code an agent wrote is copied into the bundle as code/<name>; nothing checks it
    code = sorted(p.relative_to(A).as_posix() for p in (A / "code").rglob("*") if p.is_file()) if (A / "code").is_dir() else []
    if code:
        rep.append(f"- FAIL; files in agent/code, published as code/ in the bundle and checked by nothing: {code[:10]}")
        fails.append("agent text: agent code")
    return rep, fails

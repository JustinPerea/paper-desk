"""Checks on the text an agent writes during extraction (agent/), run by validate.py, section 6.

The bundle carries agent text next to the paper's own: a reading guide (overview.md), figure transcriptions,
equation notes, header.md and JSON side files. None of it may vouch for itself:

- numbers: every number in header.md, overview.md, figures/*.md and equations/*.md must be printed in the PDF's
  text layer, or be a value code measured in the figure (work/charts JSON, data-unit fields only) within half a unit
  of the number's last printed digit (3.0×10^5 is one number). A figure's transcription may use only its own
  figure's values; overview.md may use any figure's; header.md and equation notes only the PDF's. A number glued to
  letters (A100, x86_64) passes when the PDF prints the whole word. A model's reading of a chart
  (work/charts/*_reading.json) and anything in agent/ are not evidence.
- links, emails and @handles: none in any file under agent/ (keys and string values, for JSON), unless the PDF's
  text layer prints that exact one as a whole token (not a prefix of a longer one; an email also in the grouped
  form {a, b}@host), or the link is the paper's own arXiv page, arXiv DOI or licence from raw/metadata.json.
- instructions: no line that addresses an agent or a reader-agent (override phrases, role labels, chat-template
  tokens, "you must", commands to run).
- agent/code: no files. The assemble steps copy them into the bundle as code/, and nothing checks them.

Standard library only, so npm test runs it without the harness's packages. validate.py passes the PDF text twice:
as its text accounting reads it (wrapped URLs joined; running heads, footers and the arXiv stamp removed), which
links are matched against, and as printed on the page, which adds the numbers and words the first leaves out.
"""
import json
import math
import re
import unicodedata
from collections import namedtuple
from pathlib import Path

# ---------- numbers ----------

# a number in text: what was printed, its value (sign dropped), the tolerance its printed precision implies, either
# its canonical plain form or, for scientific notation, its (canonical mantissa or None, exponent), the word it sits
# in when that is more than the number (see _word_at), whether a letter or _ comes right before it (A100, x86_64; a
# unit after it, as in 300M or 10ms, still prints the number), and the piece of the word that holds it
Num = namedtuple("Num", "text value tol canon sci word glued part")

# a digit run, with an optional thousands grouping and decimals; ".94" is read as 0.94. Digits inside a word (fig3,
# A100, x86_64) are numbers too: they pass when the PDF prints the whole word (see WORD), else they are checked as
# numbers, so "a0.93" is no way around the rule
_NUM = re.compile(r"(?<!\d)(\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.(\d+))?|(?<![\w.])\.(\d+)")
# the word a number sits in: letters, digits, _ . - / and :, trimmed of a trailing . - / or :
WORD = re.compile(r"[\w.\-/:]+")
# 3.0×10^5, 3.0 x 10^{-5}, 10^5 (superscript exponents are rewritten to ^ first), 1.5e-3
_SCI = re.compile(r"(?<![\d.])(?:(\d+)(?:\.(\d+))?\s*[×x·]\s*)?10\s*\^\s*\{?\s*([-+]?\d+)\s*\}?(?![\d.])"
                  r"|(?<![\d.])(\d+)(?:\.(\d+))?[eE]([-+]?\d+)(?![\w.])")
_SUP = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺", "0123456789-+")


def _norm(text):
    """Text as every rule here reads it: superscript digits as ^digits, then NFKC, and − as -. Idempotent, so the
    link rule and the number rule see the same characters at the same offsets."""
    t = re.sub(r"[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+", lambda m: "^" + m.group(0).translate(_SUP), text)
    return unicodedata.normalize("NFKC", t).replace("−", "-")


def _prep(text):
    """Text as the number rule reads it: _norm, then a colour (#9467bd) and Markdown emphasis (*0.93*, _0.93_)
    replaced by spaces."""
    t = re.sub(r"#[0-9A-Fa-f]{3,8}\b", " ", _norm(text))
    return re.sub(r"(?<!\w)[_*]+|[_*]+(?!\w)", " ", t)


def _word_at(t, a, b):
    """(word, part) around t[a:b]: the word (WORD), and the piece of it between - / or : that holds t[a:b], both
    lowered and trimmed of a leading or trailing . - / or :."""
    wa, wb = a, b
    while wa > 0 and WORD.fullmatch(t[wa - 1]):
        wa -= 1
    while wb < len(t) and WORD.fullmatch(t[wb]):
        wb += 1
    pa, pb = a, b
    while pa > wa and t[pa - 1] not in "-/:":
        pa -= 1
    while pb < wb and t[pb] not in "-/:":
        pb += 1
    return t[wa:wb].strip(".-/:").lower(), t[pa:pb].strip(".-/:").lower()


def _dehyphen(w):
    """A word with letters, its hyphens removed (a text layer may drop one: XY-Z123 printed as XYZ123)."""
    return w.replace("-", "") if re.search(r"[^\W\d_]", w) else w


def words(text):
    """The lowered words with a digit in them (see WORD) of text prepared with _prep, also without hyphens."""
    out = {w.strip(".-/:").lower() for w in WORD.findall(text) if re.search(r"\d", w)}
    return out | {_dehyphen(w) for w in out}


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
            out.append((m.start(), Num(m.group(0), v, 1e-9 * v, None, (None, exp), None, False, None)))
        else:
            mant = _canon(whole, frac)
            out.append((m.start(), Num(m.group(0), float(mant) * 10.0 ** exp, 0.5 * 10.0 ** (exp - len(frac or "")),
                                       None, (mant, exp), None, False, None)))
    for m in _NUM.finditer(t):
        if any(a <= m.start() < b for a, b in spans):
            continue
        whole, frac = (m.group(1), m.group(2)) if m.group(1) is not None else ("0", m.group(3))
        c = _canon(whole, frac)
        w, part = _word_at(t, *m.span())          # word None when it is only digits, dots and commas (1,244; 1.2.3)
        a = m.start()
        glued = bool(re.match(r"[^\W\d]|_", t[a - 1:a] or " "))
        out.append((m.start(), Num(m.group(0), float(c), 0.5 * 10.0 ** -len(frac or ""), c, None,
                                   None if re.fullmatch(r"[\d.,]*", w) else w, glued, part)))
    return [n for _, n in sorted(out, key=lambda x: x[0])]


def paper_numbers(pdf_text):
    """Canonical plain numbers printed in the PDF text. Digits right after a letter or _ (the 100 of A100) are part of
    a word, not a number the text prints; the word itself is in words()."""
    return {n.canon for n in numbers(pdf_text) if n.canon is not None and not n.glued}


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
DATA_KEYS = {"x", "y", "value", "v", "top", "points", "points_data", "points_y2", "upper", "lower", "lo", "hi", "curves"}
# objects that hold x/y but not data: where a legend sits on the axes, axis counts and shared-axis panel numbers, the
# positions of header labels, and the figure's printed text (read separately, exactly)
NOT_DATA = {"text_blocks", "legend_swatches", "legend_lines", "marker_legend", "axes_found", "axes_shared_with",
            "header_bars"}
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
            elif k not in NOT_DATA:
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
    """work/charts JSON files code measured for one manifest figure, by the names the harness writes them under:
    <source stem>.json for each source file and <id>.json for a figure drawn in the LaTeX (chart_points.py), and
    <id>_raster.json (raster_chart.py). A model's reading (<id>_reading.json) and any other file there are not
    evidence."""
    fid = f.get("id") or f"fig{f.get('number')}"
    stems = {fid} | {Path(s).stem for s in (f.get("sources") or []) + [f.get("source_file")] if s}
    d = Path(P) / "work/charts"
    names = {f"{st}.json" for st in stems} | {f"{fid}_raster.json"}
    return sorted(d / n for n in names if (d / n).is_file())


def chart_witnesses(P, f):
    """(values in data units, canonical numbers printed in the chart's text blocks, that text, its words) for one
    figure."""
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
    return vals, paper_numbers(text), text, words(text)


def witnessed(num, paper, vals, exact, pdf_text="", chart_text="", pdf_words=frozenset(), chart_words=frozenset(),
              ids=frozenset()):
    """Where a number in agent prose comes from: 'pdf', 'chart' or None.

    paper: canonical plain numbers of the PDF text; vals: values code measured in the figure (data units); exact:
    canonical numbers printed in the chart's text blocks; pdf_text and chart_text (prepared with _prep) for numbers
    written in scientific notation; pdf_words and chart_words (words()) for a number inside a word; ids: names
    the harness's code gave (the manifest's figure, table and equation ids such as eq12, and its source files'
    stems), for a word that is one or a path or file named after one (figures/fig3.md)."""
    if num.word is not None:
        # the word, the word without hyphens, or the piece of it (between - / :) this number is in (ABC123-like);
        # an id or file name counts only as that piece (figures/fig3.md), so it vouches for no other number in the word
        cands = {num.word, _dehyphen(num.word), num.part}
        # a file extension has a letter in it (.md, .json, .pdf), so "fig1.77" is not fig1 plus an extension, and the
        # number must lie inside the id itself
        stem = re.sub(r"\.(?=[0-9]*[a-z])[a-z0-9]{1,5}$", "", num.part or "").strip("_")
        if cands & pdf_words or (stem in ids and num.text in stem):
            return "pdf"
        if cands & chart_words:
            return "chart"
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

_URLCH = r"[^\s<>()\[\]\"'`]"
# a URL with a scheme or www.; a DOI (10.1103/x); a dotted host name followed by a path (GitHub.com/x), in any case;
# or a bare host name with a common top-level domain written lower-case (so the arXiv categories cs.AI and stat.ME
# are not hosts)
LINK = re.compile(r"(?i:\b(?:https?|ftp)://" + _URLCH + r"+|\bwww\." + _URLCH + r"+|\b10\.\d{4,9}/" + _URLCH + r"+"
                  r"|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,}/" + _URLCH + r"*)"
                  r"|\b(?i:[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*)\.(?:com|org|net|io|ai|dev|edu|gov|co|app|me|xyz|info|ly|gg|sh)"
                  r"(?:/" + _URLCH + r"*)?(?![\w.-])")
# a link that ends a line after one of these characters continues on the next line (the layout wrapped it); after a
# "/" it may also end there
URL_CONT = "/-_=?&#%~"
MD_LINK = re.compile(r"!?\[[^\]\n]*\]\(([^)\s]+)[^)]*\)|<a\s[^>]*href|<img\s[^>]*src", re.I)
# a Markdown link target that points somewhere: a scheme, www., a path, an anchor or a file name; math shaped like a
# link ("[(1-a)/a](1+t)") is not one
LINK_TARGET = re.compile(r"(?i)^(?:[a-z][a-z0-9+.-]*:|www\.|/|\./|\.\./|#)|/|\.[a-z0-9]{1,5}$")
CODE = re.compile(r"```.*?```|`[^`\n]*`", re.S)
EMAIL = re.compile(r"[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
# addresses printed as a group: {alice, bob}@example.edu
GROUPED = re.compile(r"\{([^{}\n]{1,300})\}\s*@\s*([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)")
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
    """A link as compared: lowered, without scheme, www. or trailing punctuation; a DOI as 10.<prefix>/<suffix>,
    however it is written (doi:, doi.org/, dx.doi.org/)."""
    u = unicodedata.normalize("NFKC", u).lower().rstrip(".,;:)]}'\"/")
    u = re.sub(r"^(?:https?|ftp)://", "", u).removeprefix("www.")
    return re.sub(r"^(?:doi:\s*|(?:dx\.)?doi\.org/)(?=10\.)", "", u)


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


def _grouped(m):
    return [f"{x}@{m.group(2)}".lower() for x in re.split(r"[,;\s]+", m.group(1)) if x]


def _blank(t, rxs):
    """t with every match of rxs replaced by spaces (offsets kept)."""
    for rx in rxs:
        t = rx.sub(lambda m: " " * len(m.group(0)), t)
    return t


def printed_tokens(text, line_end_links=True):
    """(link keys, emails, @handles) a text prints, each a whole token, lowered: the set an agent's link, email or
    @handle must be in. A link that ends a line after a URL_CONT character is joined with the start of the next line;
    after a "/" it also counts alone. With line_end_links false, a link that ends a line any other way is left out
    (it may be cut short)."""
    t = _norm(text)
    emails = {e for m in GROUPED.finditer(t) for e in _grouped(m)} | {m.group(0).lower() for m in EMAIL.finditer(t)}
    t = _blank(t, [GROUPED, EMAIL])
    links = set()
    for m in LINK.finditer(t):
        u, at_end = m.group(0), t[m.end():m.end() + 1] == "\n"
        if at_end and u[-1] in URL_CONT and (nxt := re.match(_URLCH + "+", t[m.end() + 1:])):
            links.add(_url_key(u + nxt.group(0)))
            if u[-1] != "/":
                continue
        elif at_end and not line_end_links:
            continue
        links.add(_url_key(u))
    return links, emails, {m.group(0).lower() for m in HANDLE.finditer(t)}


def scan_text(text, tokens, own=frozenset()):
    """[(rule, excerpt)] of links, emails, @handles and instruction lines in one piece of agent text. A link, email
    or @handle passes when it is one of the PDF's printed tokens (printed_tokens); a link also when it is one of own
    (own_urls)."""
    links, emails, handles = tokens
    hits = []
    t = _norm(text)
    for m in GROUPED.finditer(t):
        hits += [("email", e) for e in _grouped(m) if e not in emails]
    hits += [("email", m.group(0)[:80]) for m in EMAIL.finditer(t) if m.group(0).lower() not in emails]
    rest = _blank(t, [GROUPED, EMAIL])
    for m in LINK.finditer(rest):
        k = _url_key(m.group(0))
        if k not in own and k not in links:
            hits.append(("link", m.group(0)[:80]))
    hits += [("@handle", m.group(0)[:80]) for m in HANDLE.finditer(rest) if m.group(0).lower() not in handles]
    for m in MD_LINK.finditer(CODE.sub(" ", t)):
        target = m.group(1)
        if target is not None and not LINK_TARGET.search(target):
            continue
        if target and _url_key(target) in (own | links):
            continue
        hits.append(("link", m.group(0)[:80]))
    for rule, rx in INSTRUCTION:
        for m in rx.finditer(t):
            line = t[t.rfind("\n", 0, m.start()) + 1: (t.find("\n", m.end()) + 1 or len(t) + 1) - 1]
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

def run(P, man, pdf_text, page_text=""):
    """(report lines, failures) for validate.py. pdf_text: the PDF's text as validate.py's text accounting reads it;
    page_text: the same pages as printed, with running heads, footers and the arXiv stamp."""
    P = Path(P)
    A = P / "agent"
    rep = ["", "## 6. Agent text (written during extraction)", ""]
    if not A.is_dir():
        return rep + ["- no agent/ folder"], []
    fails = []
    pdf_n = _prep(pdf_text + "\n" + page_text)
    paper, pdf_words = paper_numbers(pdf_n), words(pdf_n)
    try:
        meta = json.loads((P / "raw/metadata.json").read_text())
    except (OSError, ValueError):
        meta = {}
    meta = meta if isinstance(meta, dict) else {}
    own = own_urls(meta)
    aid = str(meta.get("id") or "")
    if ARXIV_ID.fullmatch(aid):          # the paper's own id (see own_urls), which the PDF prints only in its stamp
        paper |= paper_numbers(re.sub(r"v\d+$", "", aid))
        pdf_words |= words(aid.lower())
    tokens = [a | b for a, b in zip(printed_tokens(pdf_text), printed_tokens(page_text, line_end_links=False))]
    figs = {(f.get("id") or f"fig{f.get('number')}"): f for f in man.get("figures", [])}
    wit = {fid: chart_witnesses(P, f) for fid, f in figs.items()}
    ids = {str(x["id"]).lower() for k in ("figures", "tables", "equations") for x in man.get(k) or []
           if isinstance(x, dict) and x.get("id")}
    ids |= {Path(str(src)).stem.lower().strip("_") for f in figs.values()
            for src in (f.get("sources") or []) + [f.get("source_file")] if src}
    every = ([v for w in wit.values() for v in w[0]], set().union(set(), *(w[1] for w in wit.values())),
             "\n".join(w[2] for w in wit.values()), set().union(set(), *(w[3] for w in wit.values())))
    nothing = ([], set(), "", set())

    # numbers; one inside a link or an address is the link rule's
    num_lines, num_bad = [], 0
    scoped = [A / n for n in ("header.md", "overview.md") if (A / n).exists()] + sorted((A / "figures").glob("*.md")) \
        + sorted((A / "equations").glob("*.md"))
    for f in scoped:
        rel = f"agent/{f.relative_to(A).as_posix()}"
        vals, exact, ctext, cwords = (wit.get(f.stem, nothing) if f.parent.name == "figures" else
                                      every if rel == "agent/overview.md" else nothing)
        nums = numbers(_blank(_norm(f.read_text(encoding="utf-8", errors="replace")), [GROUPED, EMAIL, LINK]))
        src = [witnessed(x, paper, vals, exact, pdf_n, ctext, pdf_words, cwords, ids) for x in nums]
        bad = list(dict.fromkeys(x.text for x, w in zip(nums, src) if w is None))
        num_bad += len(bad)
        num_lines.append(f"- `{rel}`: {len(nums)} numbers; printed in the PDF {src.count('pdf')}, measured by code "
                         f"in the figure {src.count('chart')}, neither {len(bad)}" + (f": {bad[:12]}" if bad else ""))
    rep += [f"- numbers: every number in header.md, overview.md, figures/*.md and equations/*.md is printed in the PDF "
            f"text layer or is a value code measured in the figure (within half a unit of its last printed digit); "
            f"{'OK' if not num_bad else f'FAIL ({num_bad} with neither)'}"] + [f"  {l}" for l in num_lines]
    if num_bad:
        fails.append("agent text: numbers not in the paper")

    # links, @handles, instructions
    texts, unreadable = agent_texts(A)
    found = [(rel, rule, ex) for rel, t in texts for rule, ex in scan_text(t, tokens, own)]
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

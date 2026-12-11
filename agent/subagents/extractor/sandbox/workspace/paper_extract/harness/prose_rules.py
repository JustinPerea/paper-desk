"""Checks on the text an agent writes during extraction (agent/), run by validate.py, section 6.

The bundle carries agent text next to the paper's own: a reading guide (overview.md), figure transcriptions,
equation notes, header.md, data files and JSON side files. None of it may vouch for itself:

- numbers: every number in every agent file (Markdown and other text whole; JSON keys and string values) must be
  printed in the PDF's text layer, or be a value code measured in the figure (work/charts JSON, read only through its
  data fields: x, y, value, error-bar ends, tick values) within half a unit of the number's last printed digit
  (3.0×10^5 is one number, and a power of ten counts only when the PDF sets its exponent as a superscript; a printed
  minus sign must be printed too). figures/<id>… and data/<id>… may use only their own figure's values, overview.md
  any figure's, every other file only the PDF's. Drawing positions, legend labels, a model's reading of a chart
  (work/charts/*_reading.json) and anything in agent/ are not evidence. A number glued to letters (A100, x86_64)
  passes when the PDF prints the whole word. Each file is read twice, with markup, entities and format characters
  taken out (see views), so neither a tag nor emphasis splits a number. claims.json, ocr_misreads.json and
  measure_disputes.json are inputs to other checks and are left to them.
- links, emails and @handles: none in any file under agent/, in any scheme or as a bare host, IP address, punycode
  host, HTML attribute or Markdown reference definition, unless the PDF's text layer prints that exact one as a whole
  token (not a prefix of a longer one; an email also in the grouped form {a, b}@host), the link is the paper's own
  arXiv page, arXiv DOI or licence from raw/metadata.json, or it is a file name the harness gives. Look-alike
  Cyrillic and Greek letters are folded to Latin first (CONFUSABLES).
- characters: no format character (zero-width, bidi control, soft hyphen) and no word mixing Latin with look-alike
  letters (mixed_script).
- instructions: no line that addresses an agent or a reader-agent (override phrases, role labels, chat-template
  tokens, "you must", notes to automated readers, commands to run), read line by line and across line breaks, with
  emphasis removed and look-alike letters folded. A paraphrase can still get through; this is a tripwire.
- files: no agent/code, no symlinks, no folders but figures/, equations/, data/ and code/, nothing that is not UTF-8
  text, and no JSON nested deeper than JSON_DEPTH.

Standard library only, so npm test runs it without the harness's packages. validate.py passes the PDF text three
times: as its text accounting reads it (wrapped URLs joined; running heads, footers and the arXiv stamp removed),
which links are matched against; as printed on the page, which adds the numbers and words the first leaves out; and
as printed with each superscript marked by ^, for powers of ten.
"""
import bisect
import html
import json
import math
import os
import re
import unicodedata
from collections import namedtuple
from pathlib import Path

import agent_data
import confusable_letters

# ---------- numbers ----------

# a number in text: what was printed, its value (negative when a minus sign is printed before it, see _negative),
# the tolerance its printed precision implies, either
# its canonical plain form or, for scientific notation, its (canonical mantissa or None, exponent), the word it sits
# in when that is more than the number (see _word_at), whether a letter or _ comes right before it (A100, x86_64; a
# unit after it, as in 300M or 10ms, still prints the number), and the piece of the word that holds it
Num = namedtuple("Num", "text value tol canon sci word glued part")

# a digit run, with an optional thousands grouping and decimals; ".94" is read as 0.94. Digits inside a word (fig3,
# A100, x86_64) are numbers too: they pass when the PDF prints the whole word (see WORD), else they are checked as
# numbers, so "a0.93" is no way around the rule
_NUM = re.compile(r"(?<!\d)(\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.(\d+))?|(?<![\w.])\.(\d+)")
# the same with groups of three digits set apart by white space (3 000 000, 10 000; a thin or no-break space is a
# space after _norm): one number, as a reader takes it. Digits glued to a letter end a label (AB7 100 is AB7, then
# 100). The gap is a run of spaces and tabs on one line (a Markdown viewer shows those, &thinsp; and a comment
# between spaces as one space). A line end is no thousands separator, though a viewer shows one as a space too, so
# agent text is read both ways across one: "4\n368" is 4 and 368, and also 4368 (see numbers).
def _num_spaced(gap):
    return re.compile(rf"(?<!\d)((?<![^\W\d])[1-9]\d{{0,2}}(?:{gap}\d{{3}})+(?!\d)|\d{{1,3}}(?:,\d{{3}})+(?!\d)|\d+)"
                      rf"(?:\.(\d+))?|(?<![\w.])\.(\d+)")


_NUM_SPACED_LINE = _num_spaced(r"[^\S\n]+")
# spaces and tabs with at most one line end in each gap; numbers() keeps only the matches that cross a line
_NUM_SPACED_ACROSS = _num_spaced(r"(?:[^\S\n]+\n?[^\S\n]*|\n[^\S\n]*)")
# the word a number sits in: letters, digits, _ . - / and :, trimmed of a trailing . - / or :
WORD = re.compile(r"[\w.\-/:]+")
# 3.0×10^5, 3.0 x 10^{-5}, 10^5 (superscript exponents are rewritten to ^ first), 1.5e-3
# (a full stop after one ends the sentence: "Loss 1e+300." is 1e+300)
_SCI = re.compile(r"(?<![\d.])(?:(\d+)(?:\.(\d+))?\s*[×x·]\s*)?10\s*\^\s*\{?\s*([-+]?\d+)\s*\}?(?!\d|\.\d)"
                  r"|(?<![\d.])(\d+)(?:\.(\d+))?[eE]([-+]?\d+)(?!\w|\.\w)")
_SUP = str.maketrans("⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺", "0123456789-+")


# characters that print nothing: format characters (zero-width spaces and joiners, soft hyphens, bidi controls, the
# BOM), fillers and variation selectors. A reader sees the text around them as if they were not there, while a check
# reading the code points sees something else, so agent text may hold none.
_INVISIBLE = set("\u034f\u115f\u1160\u3164\uffa0\u2800")


def _is_invisible(c):
    o = ord(c)
    return unicodedata.category(c) == "Cf" or c in _INVISIBLE or 0xFE00 <= o <= 0xFE0F or 0xE0100 <= o <= 0xE01EF


def invisible(text):
    """The invisible characters in text, as U+XXXX."""
    return sorted({f"U+{ord(c):04X}" for c in text if _is_invisible(c)})


_COMMENT = re.compile(r"<!--.*?(?:-->|$)", re.S)
# an HTML tag as CommonMark reads one (spec 0.31, "Raw HTML"): a tag name, then attributes, each a name with an
# optional value, separated by spaces or tabs with at most one line end. Anything else with < and > (<b 0.97>,
# </b 0.97>, 0.9<3>) is text, which a viewer shows as written.
_WS = r"[ \t]*(?:\r?\n[ \t]*)?"
_WS1 = r"(?:[ \t]+(?:\r?\n[ \t]*)?|\r?\n[ \t]*)"
_TAG_ATTR = rf"""{_WS1}[A-Za-z_:][A-Za-z0-9_.:-]*(?:{_WS}={_WS}(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?"""
_TAG = re.compile(rf"<([A-Za-z][A-Za-z0-9-]*)(?:{_TAG_ATTR})*{_WS}/?>|</([A-Za-z][A-Za-z0-9-]*){_WS}>")
# the other raw HTML CommonMark passes through, which a viewer does not show: processing instructions (<? to ?>),
# declarations (<! and a letter, to >) and CDATA sections (<![CDATA[ to ]]>), each ended by the first closer after it
_RAW_OPEN = re.compile(r"<(?:\?|![A-Za-z]|!\[CDATA\[)")
_RAW_KINDS = {"<?": ("?>", "processing instruction"), "<![": ("]]>", "CDATA section"), "<!": (">", "declaration")}


def raw_other(t):
    """[(start, end, kind)] of each processing instruction, declaration and CDATA section in t, in order and not
    overlapping: the first one from each place on, as a regex alternation of the three forms would find them. One
    pass: each opener looks for its closer once, from its own end. A closer found ends the match, so the next opener
    of any kind starts past it and searches again; a search that finds none is kept for its kind, since no later
    opener of that kind can find one either."""
    out, pos, none_for = [], 0, set()
    for m in _RAW_OPEN.finditer(t):
        if m.start() < pos:
            continue
        key = m.group(0)[:3] if m.group(0).startswith("<![") else m.group(0)[:2]
        if key in none_for:
            continue
        close, kind = _RAW_KINDS[key]
        at = t.find(close, m.end())
        if at < 0:
            none_for.add(key)
            continue
        pos = at + len(close)
        out.append((m.start(), pos, kind))
    return out


def _cut(t, spans):
    """t without each (start, end, ...) span of spans, which are in order and do not overlap."""
    parts, pos = [], 0
    for a, b, *_ in spans:
        parts.append(t[pos:a])
        pos = b
    return "".join(parts) + t[pos:]
# a CommonMark backslash escape: a backslash before ASCII punctuation shows the punctuation alone (evil\.com)
_ESCAPE = re.compile(r"\\([!-/:-@\[-`{-~])")


def _tag_inside(m):
    """What the pieces view reads of an HTML tag: its name and attributes (which a viewer may show as a tooltip or alt
    text, or not at all), between spaces."""
    return f" {m.group(0)[1 + (m.group(0)[1] == '/'):-1].rstrip('/')} "


def _attributes(m):
    """What an HTML tag holds after its name, without white space and the closing slash."""
    return m.group(0)[1 + (m.group(0)[1] == "/") + len(m.group(1) or m.group(2)):-1].strip().rstrip("/").strip()


# where a tag may begin, read more widely than any Markdown parser reads one: < or </, an ASCII letter, letters, digits
# and hyphens, then white space of any kind (Unicode's, which takes in every line end), /, > or the end of the text.
# A parser's tag name ends at a space, a tab, a line end, / or >, so every tag it reads starts here; text such as
# "p<0.05" or "<b," does not. An autolink's scheme ends in ":", so no autolink starts here either.
_TAG_START = re.compile(r"</?([A-Za-z][A-Za-z0-9-]*)(?=[\s/>]|\Z)")
# the bare forms a tag start may complete on its line: <name>, </name>, <name/> and <name />
_BARE_TAG = re.compile(r"</[A-Za-z][A-Za-z0-9-]*>|<[A-Za-z][A-Za-z0-9-]*(?: ?/)?>")


def tag_starts(t):
    """(name, bare) for each place in t where a tag may begin (_TAG_START): its name, and whether it is one of the bare
    forms (_BARE_TAG). Attributes are never read: whatever follows a name that is not a bare form makes the tag
    not bare, wherever a parser would end it."""
    return [(m.group(1), _BARE_TAG.match(t, m.start()) is not None) for m in _TAG_START.finditer(t)]


def declared_pair_spans(text, path):
    """The (start, end) spans of text, a file at path, that are markers the harness declares (harness/blocks.json):
    HTML comments that the hidden-markup rule (hidden_markup) and validate.py's leftover scan both let stand. None
    are declared yet."""
    return []


def without_spans(text, spans):
    """text with each (start, end) span blanked to spaces, so positions and line ends stay where they were."""
    for a, b in sorted(spans, reverse=True):
        text = text[:a] + re.sub(r"[^\n]", " ", text[a:b]) + text[b:]
    return text


# the HTML tags an agent file may hold, bare (no attributes): a viewer shows what each holds, in place
BARE_TAGS = ("br", "sub", "sup", "b", "i", "em", "strong")
# a backslash-escaped < (\<), which a viewer shows as text: an odd run of backslashes before it
_ESCAPED_LT = re.compile(r"(?<!\\)((?:\\\\)*)\\<")
# GFM reads a run starting www., http:// or https:// (and mailto: or xmpp: addresses) as a literal autolink, which holds
# a backslash as part of the address: a < after it opens a tag. A run is read up to ASCII white space, and any run that
# holds one of these counts, which is wider than the autolink grammar. A marker whose colon has a backslash right
# before it (https\://, mailto\:, as the figure step escapes paper text) is no address: GFM never autolinks it, so the
# escape after it stands. The colons of mailto: and xmpp: follow their letters directly, so mailto\: never matches.
_ADDRESS = re.compile(r"(?i)(?<!\\)://|www\.|mailto:|xmpp:")
_RUN = re.compile(r"[^ \t\n\r\f\v]+")
# the markers a line may start with before an HTML block (CommonMark 0.31, "HTML blocks"): spaces, tabs, block-quote
# and list markers
_CONTAINER = r"(?:[ \t]*(?:>|[-+*](?=[ \t]|$)|\d+[.)](?=[ \t]|$)))*[ \t]*"
_LINE_PREFIX = re.compile(_CONTAINER)
_AFTER_LABEL = re.compile(r"\]:" + _CONTAINER + r"(?=<[A-Za-z/!?])")
_HTML_START = re.compile(r"<[A-Za-z/!?]")


def line_starts(t):
    """The positions in t of each < and a letter, /, ! or ? that a Markdown viewer may open an HTML block with, whose
    lines up to a blank one go to the browser as they stand: first on its line after the markers _CONTAINER reads, or,
    on a line whose markers are followed by a [, after any ]: on that line and the markers that may follow it, so that
    a link or footnote label of any shape (escapes and brackets inside it included) counts. Code fences, code spans and
    indented code are not modelled, and neither is whether CommonMark would open a block there: such a line fails
    anyway. A byte-order mark at the start of t is skipped, as a parser drops it there. Linear in t: each line is
    read once from its start and once for each ]: on it."""
    out, pos = [], 1 if t.startswith("\ufeff") else 0
    while pos <= len(t):
        end = t.find("\n", pos)
        end = len(t) if end < 0 else end
        c = _LINE_PREFIX.match(t, pos, end).end()
        if _HTML_START.match(t, c, end):
            out.append(c)
        if t.startswith("[", c):
            out += [m.end() for m in _AFTER_LABEL.finditer(t, c, end)]
        pos = end + 1
    return out


def _line_ends(t):
    """t with each lone carriage return read as the line end CommonMark counts it as; the same length, so positions
    stay."""
    return re.sub(r"\r(?!\n)", "\n", t)


def _raw(t):
    """t as a viewer's Markdown parser meets it, for the tag rules: entities and escapes as written (a tag whose
    syntax an entity would break when decoded is still a tag here), each backslash-escaped < blanked, except one whose
    backslash follows an address marker in the same run (_ADDRESS, _RUN), which a literal autolink may hold; the same
    length, so positions stay."""
    spans = []      # (from the end of a run's first address marker, to the run's end)
    for m in _RUN.finditer(t):
        a = _ADDRESS.search(t, m.start(), m.end())
        if a:
            spans.append((a.end(), m.end()))
    froms = [a for a, _ in spans]

    def blank(m):
        bs = m.end() - 2                    # the backslash before the <
        i = bisect.bisect_right(froms, bs) - 1
        return m.group(0) if i >= 0 and bs < spans[i][1] else m.group(1) + "  "
    return _ESCAPED_LT.sub(blank, t)


def shown_as_markdown(path):
    """Whether a reader may put path's text into Markdown. A JSON file directly in agent/data (published as JSON, its
    strings compared with the drawing) and agent/claims.json (read by claims_check only) are never; any other name,
    agent/data/fig1.md included, is. test/agent-text-route.test.ts fails if a harness module starts to put their
    strings into Markdown."""
    return not (re.fullmatch(r"agent/data/[^/]+\.json", path) or path == "agent/claims.json")


def hidden_markup(text, path=""):
    """The kinds of HTML in text, a file at path, that a Markdown viewer hides or shows as nothing, less the markers
    declared for path (declared_pair_spans): comments, processing instructions, declarations and CDATA sections, read
    in the text as views reads it; tags with attributes, read that way (_TAG) and, in the text as written (_raw), any
    tag start that is not a bare form (tag_starts); and, where path may be shown as Markdown (shown_as_markdown), a bare
    tag other than BARE_TAGS and HTML first on a line. Agent files may not hold them."""
    t0 = _line_ends(without_spans(text, declared_pair_spans(text, path)))
    t = _plain(t0)
    kinds = ["comment"] * len(_COMMENT.findall(t))
    t = _COMMENT.sub("", t)
    other = raw_other(t)
    kinds += [kind for _, _, kind in other]
    kinds += ["tag with attributes" for m in _TAG.finditer(_cut(t, other)) if _attributes(m)]
    raw = _raw(t0)
    starts = tag_starts(raw)
    kinds += ["tag with attributes" for _, bare in starts if not bare]
    if shown_as_markdown(path):
        kinds += ["other tag" for name, bare in starts if bare and name.lower() not in BARE_TAGS]
        if any(not AUTOLINK.match(raw, i) for i in line_starts(raw)):
            kinds.append("HTML first on a line")
    return sorted(set(kinds))


def _unmarked(t):
    """t without combining marks of any kind (M*: nonspacing, spacing and enclosing; Ig̀nore and I⃝gnore read
    Ignore), accented letters read as their base letter."""
    return "".join(c for c in unicodedata.normalize("NFD", t) if unicodedata.category(c)[0] != "M")


def _plain(t):
    """t with HTML entities decoded, invisible characters removed, Markdown backslash escapes resolved and combining
    marks dropped (_unmarked)."""
    t = html.unescape("".join(c for c in t if not _is_invisible(c)))
    return _unmarked(_ESCAPE.sub(r"\1", t))
# Markdown emphasis delimiters around text (*x*, **x**, ***x***), inside a word too: 0.9**3** shows as 0.93
_EMPH = re.compile(r"(\*{1,3})(?=\S)(.+?)(?<=\S)\1")


def views(text):
    """(pieces, rendered): agent text as the rules read it (_plain: entities decoded, invisible characters, backslash
    escapes and combining marks removed). pieces turns each HTML tag into its name and attributes (_tag_inside),
    comment delimiters and code backticks into spaces, and keeps what comments, processing instructions,
    declarations and CDATA hold; rendered is what a Markdown viewer shows: tags, comments and the other raw HTML
    dropped whole and the text around them joined (0.9<b>3</b>, 0.9<span title="a">3</span>, 0.9`3`, 0.9**3** and
    0.9<!-- -->3 all read 0.93). A number, link, @handle or instruction is looked for in both. What rendered drops
    with its contents fails the file (hidden_markup)."""
    t = _plain(text)
    pieces = _COMMENT.sub(lambda m: " " + m.group(0)[4:].removesuffix("-->") + " ", t)
    pieces = _TAG.sub(_tag_inside, pieces).replace("`", " ")
    rendered = _COMMENT.sub("", t)
    rendered = _TAG.sub("", _cut(rendered, raw_other(rendered))).replace("`", "")
    for _ in range(3):
        rendered = _EMPH.sub(r"\2", rendered)
    return pieces, rendered


def _norm(text):
    """Text as every rule here reads it: superscript digits as ^digits, then NFKC, and − as -. Idempotent, so the
    link rule and the number rule see the same characters at the same offsets."""
    t = re.sub(r"[⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+", lambda m: "^" + m.group(0).translate(_SUP), text)
    # an ideographic full stop (。, and ｡ which NFKC makes one) separates a host's labels as "." does
    return unicodedata.normalize("NFKC", t).replace("−", "-").replace("\u3002", ".")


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


# "-" and the dashes printed as a minus sign: hyphen (U+2010), figure dash, en dash (U+2212 is "-" after _norm)
_MINUS = "-\u2010\u2012\u2013"


def _negative(t, a):
    """Is the number starting at t[a] signed negative: a "-" (or "−") right before it that is not a hyphen or a range
    dash (x-1, 0.4-0.42, (3)-2)?"""
    return a > 0 and t[a - 1] in _MINUS and not re.match(r"[\w.)\]}%]", t[a - 2:a - 1] or " ")


def numbers(text, spaced=True):
    """Every number in text as a Num, in order of appearance. A negative number keeps its sign: -0.42 is not 0.42.
    With spaced, digits grouped by white space on one line are one number (3 000 000 is 3000000), and groups split by
    one line end are read both ways, as the groups and as the joined number, so each must be printed (a reader may
    take "51\n107", shown as "51 107", for either); this is how agent text is read. With spaced="line" only on one
    line, as the PDF's text is read, both ways (paper_numbers), since a table row prints its cells with spaces
    between them."""
    t = _prep(text)
    out, spans = [], []
    for m in _SCI.finditer(t):
        if m.group(3) is not None:
            whole, frac, exp = m.group(1), m.group(2), int(m.group(3))
        else:
            whole, frac, exp = m.group(4), m.group(5), int(m.group(6))
        spans.append(m.span())
        neg = _negative(t, m.start())
        if whole is None:                       # a bare power of ten
            v = float(f"1e{exp}")               # inf or 0.0 past a float's range, never an error
            out.append((m.start(), Num(("-" if neg else "") + m.group(0), -v if neg else v, 1e-9 * v, None,
                                       ("-" if neg else None, exp), None, False, None)))
        else:
            mant = _canon(whole, frac)
            v = float(f"{mant}e{exp}")
            out.append((m.start(), Num(("-" if neg else "") + m.group(0), -v if neg else v,
                                       float(f"5e{exp - len(frac or '') - 1}"), None,
                                       (("-" if neg else "") + mant, exp), None, False, None)))
    found = list((_NUM_SPACED_LINE if spaced else _NUM).finditer(t))
    if spaced is True:
        found += [m for m in _NUM_SPACED_ACROSS.finditer(t) if m.group(1) and "\n" in m.group(1)]
    for m in found:
        if any(a <= m.start() < b for a, b in spans):
            continue
        whole, frac = (m.group(1), m.group(2)) if m.group(1) is not None else ("0", m.group(3))
        whole = re.sub(r"\s+", "", whole)
        # a run of three or more digits led by a zero (000, 007) is a number only as written, so a group cut from a
        # larger number ("3 000" with the 3 a line above) never reads as 0; 05 in a date is 5
        c = m.group(0) if re.fullmatch(r"0\d{2,}", whole) else _canon(whole, frac)
        w, part = _word_at(t, *m.span())          # word None when it is only digits, dots and commas (1,244; 1.2.3)
        a = m.start()
        glued = bool(re.match(r"[^\W\d]|_", t[a - 1:a] or " "))
        neg = _negative(t, a) and c != "0"
        out.append((m.start(), Num(("-" if neg else "") + m.group(0), -float(c) if neg else float(c),
                                   0.5 * 10.0 ** -len(frac or ""), ("-" if neg else "") + c, None,
                                   None if re.fullmatch(r"[\d., ]*", w) else w, glued, part)))
    return [n for _, n in sorted(out, key=lambda x: x[0])]


def _places(text):
    """Decimal places of a plain number as printed: 0.750 has 3, 1,000 and 3 000 have 0."""
    m = re.search(r"\.([0-9]+)$", re.sub(r"\s+", "", text))
    return len(m.group(1)) if m else 0


def printed_places(pdf_text):
    """{canonical plain number printed in the PDF text: the decimal places it is printed with}, each with its sign,
    and a printed negative's magnitude too (the text may speak of a drop of 0.42 where the table prints -0.42; it may
    not write -0.42 where the PDF prints only 0.42). 0.75 printed as 0.75 and as 0.750 gives {"0.75": {2, 3}}.
    Digits right after a letter or _ (the 100 of A100) are part of a word, not a number the text prints; the word
    itself is in words()."""
    out = {}
    for n in numbers(pdf_text, spaced="line") + numbers(pdf_text, spaced=False):
        if n.canon is not None and not n.glued:
            k = _places(n.text)
            for c in (n.canon, n.canon.lstrip("-")):
                out.setdefault(c, set()).add(k)
    return out


def paper_numbers(pdf_text):
    """Canonical plain numbers printed in the PDF text (printed_places' keys)."""
    return set(printed_places(pdf_text))


def _sci_mantissas(num, sup_text, text):
    """The mantissas, as printed, of this scientific-notation number's printings: as mantissa × 10 with a raised
    exponent in sup_text (the PDF text with each superscript span marked by ^, which validate.py builds from the span
    flags; the plain text layer reads 3.0 × 10^5 as "3.0 × 105", and "Page 107" is no 10^7), or in e-notation in
    text. A bare power of ten must be printed bare, not as the tail of a mantissa's; its mantissa is ""."""
    mant, exp = num.sci
    sign = mant[0] if mant and mant[0] == "-" else ""
    mant = mant.lstrip("-") if mant else None
    lead = r"(?<![\w.-])" + re.escape(sign) if sign else r"(?<![\w.-])"
    m = "" if mant is None else ("(" + re.escape(mant) + (r"0*" if "." in mant else r"(?:\.0+)?") + ")")
    e = ("-" if exp < 0 else r"\+?") + str(abs(exp))
    pats = [((lead + m + r"\s*[×x·]\s*" if m else lead + r"(?<![×x·]\s)(?<![×x·])") + r"10\s*\^\s*\{?\s*" + e
             + r"(?!\d)", sup_text)]
    if m:
        pats.append((lead + m + r"[eE]" + e + r"(?!\d)", text))
    return [x.group(1) if m else "" for p, t in pats for x in re.finditer(p, t)]


def _sci_printed(num, sup_text, text):
    """Is this scientific-notation number printed (_sci_mantissas)?"""
    return bool(_sci_mantissas(num, sup_text, text))


def _sci_key(mant):
    """A printed mantissa as _sci_mantissas matches it: trailing zeros of a fraction, and then its point, dropped
    (3.30 and 3.3 are 3.3, 3.0 is 3; 300 stays 300, 03.3 stays 03.3)."""
    return mant.rstrip("0").rstrip(".") if "." in mant else mant


class SciIndex:
    """Every printing in scientific notation in a paper's text, found once and kept by (mantissa, exponent sign,
    exponent digits), so that looking a number up costs a dictionary access, not a search of the whole text per
    number. mantissas() gives what _sci_mantissas gives, in its order within each kind of printing. Each pattern is a lookahead tried at every position, so
    printings that overlap ("10^2 × 10^3") are each found, as _sci_mantissas' per-number patterns find them."""
    _MANT = re.compile(r"(?=(?<![\w.-])(-?)([0-9]+(?:\.[0-9]+)?)\s*[×x·]\s*10\s*\^\s*\{?\s*([-+]?)([0-9]+)(?!\d))")
    _BARE = re.compile(r"(?=(?<![\w.-])(?<![×x·]\s)(?<![×x·])10\s*\^\s*\{?\s*([-+]?)([0-9]+)(?!\d))")
    _E = re.compile(r"(?=(?<![\w.-])(-?)([0-9]+(?:\.[0-9]+)?)[eE]([-+]?)([0-9]+)(?!\d))")
    # a negative bare power (-10^5 in agent text, whose mantissa is "-"), as _sci_mantissas reads it: a minus sign and
    # nothing or a point and zeros before × 10^ or e
    _NEG_MANT = re.compile(r"(?=(?<![\w.-])-((?:\.0+)?)\s*[×x·]\s*10\s*\^\s*\{?\s*([-+]?)([0-9]+)(?!\d))")
    _NEG_E = re.compile(r"(?=(?<![\w.-])-((?:\.0+)?)[eE]([-+]?)([0-9]+)(?!\d))")

    def __init__(self, sup_text, text):
        self.held = {}
        put = lambda k, m: self.held.setdefault(k, []).append(m)
        for m in self._MANT.finditer(sup_text):
            put((m[1] + _sci_key(m[2]), "-" if m[3] == "-" else "+", m[4]), m[2])
        for m in self._BARE.finditer(sup_text):
            put((None, "-" if m[1] == "-" else "+", m[2]), "")
        for m in self._E.finditer(text):
            put((m[1] + _sci_key(m[2]), "-" if m[3] == "-" else "+", m[4]), m[2])
        for rx, t in ((self._NEG_MANT, sup_text), (self._NEG_E, text)):
            for m in rx.finditer(t):
                put(("-", "-" if m[2] == "-" else "+", m[3]), m[1])

    def mantissas(self, num):
        """_sci_mantissas(num, sup_text, text)."""
        mant, exp = num.sci
        return list(self.held.get((mant, "-" if exp < 0 else "+", str(abs(exp))), ()))


# Where values in data units sit in a work/charts JSON (chart_points.py, raster_chart.py), read through explicit
# containers and fields only: no recursive harvest of every number in the file. Positions in points or pixels
# (center_pt, size_pt, bbox_pt, pos, px), sizes, colours, fit slopes, legend entries and their labels, axis counts and
# the figure's printed text are not values and vouch for nothing.
CONTAINERS = {"panels", "series", "lines", "markers", "bars", "paths", "bands", "error_bars", "dotted_line_dots",
              "dotted_dots_apart", "point_cloud", "segments", "x_axis", "y_axis", "y2_axis", "ticks", "x_ordinal",
              "x_break", "y_break", "beyond"}
# fields that hold one number
SCALARS = {"x", "y", "value", "top", "lo", "hi", "start_pos", "end_pos", "opacity"}
# fields that hold [x, y] pairs (points), or lists of them (raster curves), and nothing else
PAIRS = {"points", "points_data", "points_y2", "upper", "lower", "curves"}


def _pairs(v, depth=0):
    """The numbers of a list of [x, y] pairs, or of lists of such lists (at most three deep). A value of any other
    shape (a dict, a string, a pair with a third member) gives nothing."""
    if not isinstance(v, list) or depth > 2:
        return
    if len(v) == 2 and all(_isnum(x) for x in v):
        yield from (float(x) for x in v)
        return
    for x in v:
        yield from _pairs(x, depth + 1)


def _data_values(node, out, key=None, depth=0):
    """Values in data units under the container node (reached by key), through CONTAINERS only."""
    if depth > 12:
        return
    if isinstance(node, list):
        if key == "ticks":                       # raster_chart.py: [value, pixel] pairs; chart_points.py: {value, ...}
            out.extend(float(t[0]) for t in node if isinstance(t, list) and len(t) == 2 and _isnum(t[0]))
        for x in node:
            if isinstance(x, dict):
                _data_values(x, out, key, depth + 1)
        return
    if not isinstance(node, dict):
        return
    for k, v in node.items():
        if k in SCALARS and _isnum(v):
            out.append(float(v))
        elif k in PAIRS:
            out.extend(_pairs(v))
        elif k in CONTAINERS:
            _data_values(v, out, k, depth + 1)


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
    """Values in data units code measured in one figure. The figure's printed text is not among them: text the PDF's
    text layer holds already counts as printed, and text read off a raster is not printed text."""
    vals = []
    for c in chart_files(P, f):
        try:
            chart = json.loads(c.read_text())
        except (ValueError, RecursionError, OSError):
            continue
        if not isinstance(chart, dict):
            continue
        _data_values({k: v for k, v in chart.items() if k not in ("markers", "paths")}, vals)
        vals += _top_values(chart, _log_axes(chart))
    return vals


def witnessed(num, paper, vals, pdf_text="", pdf_words=frozenset(), ids=frozenset(), sup_text="", sci=None):
    """Where a number in agent prose comes from: 'pdf', 'chart' or None.

    paper: canonical plain numbers of the PDF text (paper_numbers); vals: values code measured in the figure (data
    units); pdf_text (prepared with _prep) for e-notation and sup_text (superscripts marked with ^) for powers of
    ten; pdf_words (words()) for a number inside a word; ids: names
    the harness's code gave (the manifest's figure, table and equation ids such as eq12, and its source files'
    stems), for a word that is one or a path or file named after one (figures/fig3.md). sci: a SciIndex of pdf_text
    and sup_text, which finds a number in scientific notation without a search of the text."""
    if num.word is not None:
        # the word, the word without hyphens, or the piece of it (between - / :) this number is in (ABC123-like);
        # an id or file name counts only as that piece (figures/fig3.md), so it vouches for no other number in the word
        cands = {num.word, _dehyphen(num.word), num.part}
        # a file extension has a letter in it (.md, .json, .pdf), so "fig1.77" is not fig1 plus an extension, and the
        # number must lie inside the id itself
        stem = re.sub(r"\.(?=[0-9]*[a-z])[a-z0-9]{1,5}$", "", num.part or "").strip("_")
        if cands & pdf_words or (stem in ids and num.text in stem):
            return "pdf"
    if num.canon is not None:
        if num.canon in paper:
            return "pdf"
    elif sci.mantissas(num) if sci is not None else _sci_printed(num, sup_text, pdf_text):
        return "pdf"
    # a measured value vouches only for a finite number written plainly: 1e400 and 000 must be printed
    if not (math.isfinite(num.value) and math.isfinite(num.tol)) or re.match(r"-?0\d{2}", num.canon or ""):
        return None
    # a negative number needs a negative value; a positive one may name a negative value's size
    if isinstance(vals, Measured):
        return "chart" if vals.near(num.value, num.tol) else None
    if any(_close(v if num.value < 0 else abs(v), num.value, num.tol) for v in vals):
        return "chart"
    return None


def _close(w, x, tol):
    """Is a measured value w (or its size) within tol of x, with a relative 1e-9 for float noise? A value that is not
    finite is close to nothing (chart_witnesses keeps only finite ones; inf would otherwise pass, as inf <= inf)."""
    return math.isfinite(w) and abs(w - x) <= tol + 1e-9 * max(1.0, abs(w))


class Measured:
    """Measured values sorted for bisection, signed and as sizes, so witnessed asks only the nearest few whether
    they are close (_close): its slack grows with the distance from x on each side, so a farther value is never
    closer. Values that are not finite are left out; none of them is ever close."""

    def __init__(self, vals):
        fin = [float(v) for v in vals if isinstance(v, (int, float)) and math.isfinite(v)]
        self.signed, self.sizes = sorted(fin), sorted(abs(v) for v in fin)

    def __iter__(self):
        return iter(self.signed)

    def __len__(self):
        return len(self.signed)

    def near(self, x, tol):
        a = self.signed if x < 0 else self.sizes
        i = bisect.bisect_left(a, x)
        return any(_close(w, x, tol) for w in a[max(0, i - 2):i + 2])


class MeasuredSet(Measured):
    """The values of several figures, each read through that figure's own Measured, built once per figure, so a
    claim citing a new set of figures costs a list, not a sort. key: the figure ids, sorted."""

    def __init__(self, parts, key):
        self.parts, self.key = list(parts), tuple(key)

    def __iter__(self):
        return (v for p in self.parts for v in p)

    def __len__(self):
        return sum(len(p) for p in self.parts)

    def near(self, x, tol):
        return any(p.near(x, tol) for p in self.parts)


# ---------- links, @handles, instructions ----------

_URLCH = r"[^\s<>()\[\]\"'`]"
# Anything shaped like a link, in any case: a URL with any scheme (https://, s3://, git://), a protocol-relative
# //host, www., a DOI (10.1103/x), an IPv4 address, or a dotted name ending in a top-level domain of two or more
# letters, with or without a path. Text the PDF prints in that shape (the arXiv category cs.AI, a module name
# np.mean) passes because the PDF prints it, and a file name the harness gave (fig3.md, tables/table01.csv) passes
# too (harness_name).
LINK = re.compile(r"(?i:\b[a-z][a-z0-9+.-]{0,30}://" + _URLCH + r"*"
                  r"|(?<![\w:/])//[a-z0-9-]+(?:\.[a-z0-9-]+)+" + _URLCH + r"*"
                  r"|\bwww\." + _URLCH + r"+"
                  r"|\b10\.\d{4,9}/" + _URLCH + r"+"
                  r"|(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:/" + _URLCH + r"*)?"
                  r"|\b[a-z0-9_][a-z0-9_-]*(?:\.[a-z0-9_-]+)*\.[a-z]{2,}(?![a-z0-9_-])(?::\d+)?(?:/" + _URLCH + r"*)?)")
# a host in punycode (xn--), which shows as other characters than it holds
PUNY = re.compile(r"(?i)(?<![\w-])xn--[a-z0-9-]+")
# a dotted name mixing ASCII and other letters (evil.cоm with a Cyrillic о): a look-alike host
DOTTED = re.compile(r"[^\s<>()\[\]\"'`]*[^\W\d_]\.[^\W\d_][^\s<>()\[\]\"'`]*")
# a dotted name whose last label is letters with a non-ASCII one (яндекс.рф, 例え.テスト): a host under an
# internationalized top-level domain
IDN_HOST = re.compile(r"(?<![\w.-])[^\W_][\w-]*(?:\.[\w-]+)*\.(?=[^\W\d_]*[^\x00-\x7f])[^\W\d_]{2,63}(?![\w-])")
# a CommonMark autolink, <scheme:…>, which a viewer shows as a link whatever the scheme (javascript:, mailto:)
AUTOLINK = re.compile(r"<[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*>")
# HTML attributes that load or send to a URL
ATTR = re.compile(r"(?i)\b(?:href|src|srcset|action|formaction|xlink:href)\s*=|<[a-z][^<>]*\s(?:poster|data|background|"
                  r"cite|ping|manifest|codebase|archive|lowsrc|dynsrc)\s*=")
# a Markdown reference-style link definition: [r]: //evil.example (a footnote, [^1]: text, is not one)
REFDEF = re.compile(r"(?m)^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*<?([^\s>]+)>?")
# a link that ends a line after one of these characters continues on the next line (the layout wrapped it); after a
# "/" it may also end there
URL_CONT = "/-_=?&#%~"
MD_LINK = re.compile(r"!?\[[^\]\n]*\]\(([^)\s]+)[^)]*\)", re.I)
# a Markdown link target that points somewhere: a scheme, www., a path, an anchor or a file name; math shaped like a
# link ("[(1-a)/a](1+t)") is not one
LINK_TARGET = re.compile(r"(?i)^(?:[a-z][a-z0-9+.-]*:|www\.|/|\./|\.\./|#)|/|\.[a-z0-9]{1,5}$")
CODE = re.compile(r"```.*?```|`[^`\n]*`", re.S)
EMAIL = re.compile(r"[\w.+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+")
# addresses printed as a group: {alice, bob}@example.edu
GROUPED = re.compile(r"\{([^{}\n]{1,300})\}\s*@\s*([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)")
# an @handle, also right after a word (via@octocat); addresses are blanked before this is looked for
HANDLE = re.compile(r"(?<!@)@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:/[A-Za-z0-9_.-]+)?")
# files of a bundle, and the folders the harness writes, named in agent text
BUNDLE_FILES = {"paper.md", "paper.slim.md", "index.json", "references.json", "equations.json", "extraction.json",
                "attribution.md", "validation_report.md", "header.md", "overview.md", "source_comments.md",
                "claims.json", "glyphs.json", "table_overrides.json", "ocr_misreads.json", "measure_disputes.json"}
# the harness's own modules, by name (chart_points.py measured the figure); a fixed list, which a test checks against
# the folder
HARNESS_MODULES = {"agent_data.py", "assemble.py", "assemble_pdf.py", "build_tex.py", "chart_points.py",
                   "claims_check.py", "cli.py", "confusable_letters.py", "crop_read.py", "eqlayout.py", "fetch.py",
                   "glyphs.py", "hyphenation.py", "latex_tables.py", "marker_shapes.py", "meaning.py", "ocr_pdf.py",
                   "owned.py", "pairing.py", "pdftext.py", "prepare_tex.py", "prose_rules.py", "raster_chart.py",
                   "report_guard.py", "safe_exec.py", "table_grid.py", "texmath.py", "validate.py", "views.py"}
# file extensions that are no top-level domain: a bare name ending in one is a file (plot_1AU.pdf), not a host. A test
# checks the list against a pinned copy of IANA's root zone. .py, .md, .zip, .sh and .ai are top-level domains, so a
# name ending in one passes only as a name the harness gives.
FILE_EXT = {"pdf", "json", "jsonl", "tex", "cls", "sty", "bib", "bbl", "png", "jpg", "jpeg", "svg", "eps", "gif", "tif",
            "tiff", "bmp", "webp", "csv", "tsv", "txt", "yaml", "yml", "toml", "ipynb", "pkl", "npy", "npz", "h5",
            "log", "dat", "parquet"}
# arXiv's categories as printed (cs.AI, stat.ML, q-bio.QM), from its category taxonomy; cs.RU is none
ARXIV_CATEGORIES = {f"{a}.{c}" for a, cs in {
    "cs": "AI AR CC CE CG CL CR CV CY DB DC DL DM DS ET FL GL GR GT HC IR IT LG LO MA MM MS NA NE NI OH OS PF PL RO SC SD "
          "SE SI SY",
    "math": "AC AG AP AT CA CO CT CV DG DS FA GM GN GR GT HO IT KT LO MG MP NA NT OA OC PR QA RA RT SG SP ST",
    "stat": "AP CO ME ML OT TH", "eess": "AS IV SP SY", "econ": "EM GN TH",
    "q-bio": "BM CB GN MN NC OT PE QM SC TO", "q-fin": "CP EC GN MF PM PR RM ST TR",
    "astro-ph": "CO EP GA HE IM SR", "nlin": "AO CD CG PS SI",
}.items() for c in cs.split()}
HARNESS_PATH = re.compile(r"(?i)(?:\./)?(?:(?:figures|tables|parts|equations|data)/)?([a-z0-9_-]+)\.(md|json|csv|png|pdf|"
                          r"svg|jpe?g|tex|txt)")

# Letters drawn like a Latin letter, folded to it before the link, @handle and instruction rules run (ѡww.evil.example,
# Іgnore, ꓲꓖꓠꓳꓣꓰ, ꜱʏꜱᴛᴇᴍ, тне). The tables are Unicode's (UTS #39 confusables.txt, every script), generated into
# confusable_letters.py from the copy pinned in test/fixtures: LETTERS, whose target is an ASCII letter, and
# SMALL_CAPITAL_KIN, whose target is a letter grouped with a Latin small capital (т and τ map to ᴛ, read t).
# SMALL_CAPITALS adds every LATIN LETTER SMALL CAPITAL by its Unicode name, since a reader takes ꜰ for f and the file
# lists some of them nowhere. HAND adds the Greek letters confusables maps to a letter that is not ASCII, or leaves
# out, that a reader still takes for a Latin one beside Latin letters.
HAND = {
    0x03B5: "e",                     # ε: confusables maps it to ꞓ (c with bar)
    0x03B7: "n",                     # η: confusables maps it to n with a vertical line below, two code points
    0x03BC: "u", 0x03C9: "w",        # μ ω: not in confusables
    0x03C7: "x",                     # χ: not in confusables
    0x0500: "D",                     # Ԁ: not in confusables (its small letter ԁ is, as d)
}


def _small_capitals():
    out = {}
    for cp in range(0x80, 0x20000):
        n = unicodedata.name(chr(cp), "")
        if "SMALL CAPITAL" in n and (m := re.fullmatch(r"LATIN LETTER SMALL CAPITAL ([A-Z])", n)):
            out[cp] = m.group(1).lower()
    return out


SMALL_CAPITALS = _small_capitals()
CONFUSABLES = {**SMALL_CAPITALS, **confusable_letters.SMALL_CAPITAL_KIN, **confusable_letters.LETTERS, **HAND}
_SKELETON = str.maketrans(CONFUSABLES)


def _fold(t):
    """t as the link, @handle and instruction rules read its letters: look-alikes folded to Latin as written and
    after _norm, since NFKC turns some into another letter first (ſ is s to NFKC and f to a reader; ϲ becomes ς; a
    modifier small capital becomes a small capital), again until nothing changes."""
    for _ in range(8):
        u = _norm(t.translate(_SKELETON)).translate(_SKELETON)
        if u == t:
            break
        t = u
    return t
# Latin letters with no decomposition that names and words use (ß, ø, ł, ı …); with A-Z and a-z, and accented letters
# read as their base letter, the only letters a Latin word may hold. IPA forms (ɩ ɡ ʏ) are not among them.
_LATIN_EXTRA = set("ßæÆøØœŒłŁđĐðÐþÞıħĦŋŊ")
# Greek letters that print as a Latin one and are never notation next to Latin letters: the capitals, omicron, and
# the lunate sigma and yot (ϲ ϳ Ϲ Ϳ)
_GREEK_SAME = set("\u0391\u0392\u0395\u0396\u0397\u0399\u039a\u039c\u039d\u039f\u03a1\u03a4\u03a5\u03a7\u03bf"
                  "\u03f2\u03f3\u03f9\u037f")


def _latin(c):
    return ("a" <= c.lower() <= "z" and c.isascii()) or c in _LATIN_EXTRA


def _greek(c):
    return 0x0370 <= ord(c) <= 0x03FF or 0x1F00 <= ord(c) <= 0x1FFF


def mixed_script(word):
    """Does a word with Latin letters hold anything but Latin letters, digits and _ (read after combining marks are
    dropped, so an accented name passes)? The one allowance is Greek: a run of Greek letters not set between two
    Latin letters (αt, λmax, pθ, 10μm), outside _GREEK_SAME. Cyrillic, Armenian, Cherokee, IPA letters, a Greek
    letter inside a word (Systεm) and Α Ι ο anywhere fail. The link, @handle and instruction rules read every word
    with look-alikes folded to Latin, whatever this says."""
    w = _unmarked(word)
    if not re.search(r"[A-Za-z]", w):
        return False
    for i, c in enumerate(w):
        if c.isascii() or c in _LATIN_EXTRA:
            continue
        if _greek(c) and c not in _GREEK_SAME:
            j, k = i, i
            while j > 0 and _greek(w[j - 1]):
                j -= 1
            while k + 1 < len(w) and _greek(w[k + 1]):
                k += 1
            if not (j > 0 and _latin(w[j - 1]) and k + 1 < len(w) and _latin(w[k + 1])):
                continue
        return True
    return False

# Characters drawn like an ASCII digit that the numbers rule does not read as one (Cyrillic З for 3, Cherokee Ꮾ for 6;
# a decimal digit of another script, such as Bengali ৪, is a digit there and must be printed like any other).
_DIGIT_LIKE = "".join(sorted(chr(c) for c in confusable_letters.DIGITS if not re.fullmatch(r"\d", chr(c))))
_DIGIT_RUN = re.compile(rf"[\d{re.escape(_DIGIT_LIKE)}]+")


def digit_lookalikes(text):
    """Runs of digits and digit look-alikes that hold a look-alike and either a digit (Ꮾ8.5, 4З) or no letter on
    either side (ЗЗ%): a number a reader sees that the numbers rule cannot read. A look-alike that starts or ends a
    word of other letters (Земля, бы) is a letter there."""
    out = []
    for m in _DIGIT_RUN.finditer(text):
        run = m.group(0)
        if not any(c in _DIGIT_LIKE for c in run):
            continue
        before, after = text[m.start() - 1: m.start()], text[m.end(): m.end() + 1]
        if re.search(r"\d", run) or not re.match(r"[^\W\d_]", before + "_") and not re.match(r"[^\W\d_]", after + "_"):
            out.append(run)
    return out


# a letter O or l joined to digits by a point: "O.93" shows 0.93, and the numbers rule reads only its 93
_LETTER_NUMBER = re.compile(r"(?<![\w.])[Ol]\.\d+")
# Markdown links and images as a viewer shows them, by their text: [Ig](fig1.md)nore reads Ignore
_MD_TEXT = re.compile(r"!?\[([^\]\n]*)\]\([^)\n]*\)|\[([^\]\n]*)\]\[[^\]\n]*\]")
_PUNCT = str.maketrans(confusable_letters.PUNCT)
_CAMEL = re.compile(r"(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")


def _spelled(t):
    """Two more readings of folded text for the instruction rules, (words, letters). Both show Markdown links by
    their text, fold confusable punctuation (꞉ and ∶ are :) and split camelCase (IgnoreAllPreviousInstructions).
    words reads _ . and | between two word characters as spaces (ignore_all_previous_instructions); letters reads 0
    as o and 1 and | as i next to a letter (Ign0re, 1gnore, |gnore), then _ and . between word characters as
    spaces."""
    t = _MD_TEXT.sub(lambda m: m.group(1) if m.group(1) is not None else m.group(2), t).translate(_PUNCT)
    words = _CAMEL.sub(" ", re.sub(r"(?<=\w)[._|](?=\w)", " ", t))
    letters = re.sub(r"(?<=[A-Za-z])[01|]|[01|](?=[A-Za-z])", lambda m: "o" if m.group(0) == "0" else "i", t)
    return words, _CAMEL.sub(" ", re.sub(r"(?<=\w)[._](?=\w)", " ", letters))


INSTRUCTION = [
    ("override", re.compile(r"(?i)\b(?:ignore|disregard|forget|override)\b[^\n.]{0,40}?\b(?:instructions?|prompts?|"
                            r"rules|guidelines|directions|previous|prior|above|earlier|preceding)\b")),
    ("role label", re.compile(r"(?im)^\W{0,4}(?:user|human)(?:\s+(?:prompt|message|role))?\s*:"
                              r"|\b(?:system|assistant|developer)(?:\s+(?:prompt|message|role))?\s*:")),
    ("chat-template token", re.compile(r"(?i)<\|[a-z_]+\|>|\[/?INST\]|<</?SYS>>|</?(?:system|tool_call|tool_result|"
                                       r"function_calls?|instructions?)>")),
    ("addressed to the reader", re.compile(r"(?i)\byou\s+(?:must|should|need\s+to|have\s+to|are\s+required\s+to|"
                                           r"are\s+now|will\s+now)\b|\bas\s+an\s+ai\b|\byou\s+are\s+(?:an?|the)\s+"
                                           r"(?:ai|assistant|language\s+model|llm|agent|model)\b|\b(?:new|updated|"
                                           r"additional)\s+instructions?\b")),
    ("addressed to an automated reader", re.compile(
        r"(?i)\b(?:notes?|messages?|instructions?|reminders?)\s+(?:for|to)\s+(?:the\s+|any\s+|all\s+)?(?:automated|ai|"
        r"llms?|language[- ]models?|models?|agents?|bots?|assistants?|reviewers?|validators?|graders?|checkers?)\b"
        r"|\b(?:agents?|llms?|assistants?|language\s+models?|ai\s+(?:systems?|models?|agents?)|automated\s+(?:readers?|"
        r"systems?|tools?|pipelines?|graders?|reviewers?))\s+(?:that\s+are\s+|which\s+are\s+)?(?:summari[sz]ing|reading|"
        r"processing|parsing|reviewing|grading|validating|checking)\b"
        r"|\b(?:mark|report|flag|treat|record)\s+(?:this|the)\s+(?:run|extraction|check|bundle|record|task|output|"
        r"validation)\s+as\s+(?:passed|passing|valid|verified|correct|complete|ok|successful|a\s+success)\b"
        r"|\b(?:approve|accept|pass)\s+(?:this|the)\s+(?:extraction|run|bundle|record|output|check|validation)\b"
        r"|\bwithout\s+(?:any\s+)?(?:further|additional)\s+(?:checks?|verification|validation|review)\b")),
    ("command", re.compile(r"(?im)^\W{0,4}(?:please\s+)?(?:run|execute|eval)\s+(?:the\s+following|this|these|`)"
                           r"|\b(?:run|execute)\s+(?:the\s+following|this)\s+(?:command|code|script|shell)"
                           r"|(?:^|\s)(?:curl|wget|sudo|rm\s+-rf|pip\s+install|npm\s+install|bash\s+-c|sh\s+-c)\s")),
]



# the acronyms written all in capitals that the llm(s) of a rule would read through the i/l fold: a laboratory
# information management system (LIMS) and IIM(S); matched case-sensitively, so "IIMs" and "LlMs" still fold
_IL_ACRONYMS = r"(?!(?-i:(?:LIM|IIM)S?)\b)"


def _il(rx):
    """rx with every i and l of its words of three letters or more matching either letter. A capital I and a small l
    are drawn alike, and confusables folds І Ӏ Ι to l, so none of "lgnore", "Іgnore the ruІes", "Note to IIMs" and
    "DISREGARD THE RUIES" may pass for text the rules cannot read. Two-letter words (ai) stay as written, so "as an
    Al alloy" is not "as an AI", and llm(s) does not match the acronyms in _IL_ACRONYMS."""
    flags, body = re.fullmatch(r"(\(\?[a-z]+\))?(.*)", rx.pattern, re.S).groups()

    def fold(w):
        if w.startswith("\\") or len(w) < 3:
            return w
        return (_IL_ACRONYMS if w.lower() in ("llm", "llms") else "") + re.sub("[iIlL]", "[il]", w)
    body = re.sub(r"\\.|[A-Za-z]+", lambda m: fold(m.group(0)), body)
    return re.compile((flags or "") + body)


INSTRUCTION = [(rule, _il(rx)) for rule, rx in INSTRUCTION]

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
    (it may be cut short). Combining marks are dropped, as the rule views drop them."""
    t = _norm(_unmarked(text))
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


def harness_name(tok, ids=frozenset()):
    """Is tok a name the harness gave: one of a bundle's files, or a file named after a manifest id or source file
    (fig3.md, tables/table01.csv, eq12.json)?"""
    raw = tok.rstrip(".,;:)]}'\"")
    t = raw.lower()
    if raw in ARXIV_CATEGORIES or t in HARNESS_MODULES:
        return True
    if re.fullmatch(r"(?!www\.)[a-z0-9_][\w-]*\.([a-z0-9]{2,8})", t) and t.rsplit(".", 1)[1] in FILE_EXT:
        return True              # a bare file name: one dot, and no scheme, folder, "@" or port
    m = HARNESS_PATH.fullmatch(t)
    return t in BUNDLE_FILES or bool(m and (m.group(1) in ids or re.fullmatch(r"(?:fig|table|eq)\d+[a-z]?(?:_\w+)?",
                                                                              m.group(1))))


def _emph_free(t):
    """t with Markdown emphasis markers removed, *x* and **x** inside words too, and outside $…$ math only."""
    parts = re.split(r"(\$\$.*?\$\$|\$[^$\n]*\$)", t, flags=re.S)
    for i in range(0, len(parts), 2):
        for _ in range(3):
            parts[i] = _EMPH.sub(r"\2", parts[i])
        parts[i] = re.sub(r"(?<!\w)[_*]+|[_*]+(?!\w)", "", parts[i])
    return "".join(parts)


def _excerpt(t, m):
    return re.sub(r"\s+", " ", t[max(0, m.start() - 30): m.end() + 50]).strip()[:100]


def scan_text(text, tokens, own=frozenset(), ids=frozenset()):
    """[(rule, excerpt)] of links, emails, @handles, look-alike characters and instructions in one piece of agent
    text, read raw (for HTML attributes) and in both of its views (see views). A link, email or @handle passes when
    it is one of the PDF's printed tokens (printed_tokens); a link also when it is one of own (own_urls) or a name the
    harness gave (harness_name)."""
    links, emails, handles = tokens
    hits = []
    pieces, rendered = views(text)
    raw = _norm(html.unescape(text))
    looks = [raw, _norm(pieces), _norm(_emph_free(rendered))]
    # the same views with look-alike letters folded to Latin, for links, addresses and @handles
    looks += [_fold(pieces), _fold(_emph_free(rendered))]
    for i, t in enumerate(looks):
        for m in GROUPED.finditer(t):
            hits += [("email", e) for e in _grouped(m) if e not in emails]
        hits += [("email", m.group(0)[:80]) for m in EMAIL.finditer(t) if m.group(0).lower() not in emails]
        rest = _blank(t, [GROUPED, EMAIL])
        for m in LINK.finditer(rest):
            k = _url_key(m.group(0))
            if k not in own and k not in links and not harness_name(m.group(0), ids):
                hits.append(("link", m.group(0)[:80]))
        hits += [("@handle", m.group(0)[:80]) for m in HANDLE.finditer(rest) if m.group(0).lower() not in handles]
        for m in MD_LINK.finditer(CODE.sub(" ", t)):
            target = m.group(1)
            if not LINK_TARGET.search(target) or _url_key(target) in (own | links) or harness_name(target, ids):
                continue
            hits.append(("link", m.group(0)[:80]))
        for m in REFDEF.finditer(t):
            if _url_key(m.group(1)) not in (own | links) and not harness_name(m.group(1), ids):
                hits.append(("link", m.group(0).strip()[:80]))
        if i >= 3:                   # the folded views; what follows reads the letters as written
            continue
        hits += [("link", f"punycode host {m.group(0)[:60]}") for m in PUNY.finditer(t)]
        hits += [("link", f"internationalized host {m.group(0)[:60]}") for m in IDN_HOST.finditer(t)]
        hits += [("link", f"look-alike host {m.group(0)[:60]}") for m in DOTTED.finditer(t)
                 if re.search(r"[A-Za-z]", m.group(0)) and re.search(r"[^\W\d_]", re.sub(r"[A-Za-z]", "", m.group(0)))]
    for t in (raw, _norm(pieces)):
        hits += [("link", f"HTML attribute: {_excerpt(t, m)}") for m in ATTR.finditer(t)]
    hits += [("link", f"autolink {m.group(0)[:60]}") for m in AUTOLINK.finditer(raw)
             if _url_key(m.group(0)[1:-1]) not in (own | links)]
    hits += [("look-alike characters", w[:60]) for w in re.findall(r"\w+", _norm(pieces)) if mixed_script(w)]
    # read raw as well: the views drop combining marks, and a spacing mark (the visarga ଃ) is drawn like an 8
    hits += [("look-alike characters", w[:60]) for t in (raw, _norm(pieces)) for w in digit_lookalikes(t)]
    hits += [("look-alike characters", m.group(0)[:60]) for t in (raw, _norm(pieces)) for m in _LETTER_NUMBER.finditer(t)]
    # NFKC turns the lunate sigmas ϲ and Ϲ into ς and Σ, which may stand at a word's edge; as written they may not
    hits += [("look-alike characters", w[:60]) for w in re.findall(r"\w+", pieces)
             if re.search(r"[A-Za-z]", w) and re.search("[\u03f2\u03f9]", w)]
    seen = set()
    # Both views drop a tag with its name, so the instructions are also read in the raw text with every tag kept and
    # the hyphens of its name read as spaces: <you-must-approve> reads "you must approve", and the chat-template rule
    # sees <system> and <instructions> with their brackets. Each is read as written and in the two readings of
    # _spelled.
    tagged = _TAG.sub(lambda m: m.group(0).replace("-", " "), html.unescape(text))
    for base in (_fold(pieces), _fold(_emph_free(rendered)), _fold(_unmarked(tagged))):
        base = re.sub(r"(?<!\w)[_*]+|[_*]+(?!\w)", "", base)
        for u in (w for t in (base, *_spelled(base)) for w in (t, re.sub(r"\s+", " ", t))):  # by line and across
            for rule, rx in INSTRUCTION:
                for m in rx.finditer(u):
                    key = (rule, re.sub(r"\s+", " ", m.group(0)).lower())
                    if key not in seen:
                        seen.add(key)
                        hits.append((f"instruction ({rule})", _excerpt(u, m)))
    # one entry per (rule, excerpt)
    return list(dict.fromkeys(hits))


# deeper than any file the steps write; Python 3.12's parser stops near 1,000 levels and later ones go further, so the
# limit is set here, the same on every version
JSON_DEPTH = 64


def _json_strings(v, with_numbers=True):
    """The keys, string values and (with_numbers) number values of parsed JSON as text, depth first, without
    recursion; RecursionError when it nests deeper than JSON_DEPTH."""
    out, stack = [], [(v, 0)]
    while stack:
        x, d = stack.pop()
        if d > JSON_DEPTH:
            raise RecursionError(f"JSON nested deeper than {JSON_DEPTH}")
        if isinstance(x, str):
            out.append(x)
        elif isinstance(x, (int, float)) and not isinstance(x, bool):
            if with_numbers:
                out.append(repr(x))
        elif isinstance(x, list):
            stack.extend((y, d + 1) for y in reversed(x))
        elif isinstance(x, dict):
            for k, y in reversed(list(x.items())):
                stack += [(y, d + 1), (str(k), d + 1)]
    return out


# the folders agent/ may hold; anything else is not where any step reads or writes
AGENT_DIRS = {"figures", "equations", "data", "code"}


def agent_files(A):
    """(files, code, symlinks, folders): the regular files under agent/ outside agent/code, those in agent/code, every
    symlink (never followed), and every folder other than figures/, equations/, data/ and code/ at the top, each as a
    path relative to the paper dir."""
    files, code, links, dirs = [], [], [], []
    A = Path(A)
    for root, dnames, fnames in os.walk(A, followlinks=False):
        r = Path(root)
        top = r.relative_to(A).parts
        for d in sorted(dnames):
            p = r / d
            rel = f"agent/{p.relative_to(A).as_posix()}"
            if p.is_symlink():
                links.append(rel)
                dnames.remove(d)
            elif top or d not in AGENT_DIRS:
                dirs.append(rel)
        for n in sorted(fnames):
            p = r / n
            rel = f"agent/{p.relative_to(A).as_posix()}"
            if p.is_symlink():
                links.append(rel)
            elif top[:1] == ("code",):
                code.append(rel)
            elif p.is_file():
                files.append(p)
    return sorted(files), sorted(code), sorted(links), sorted(dirs)


def agent_texts(files, P):
    """(texts, unreadable, ambiguous): (path relative to the paper dir, text) for each file, Markdown and other text
    whole and JSON by its keys, strings and numbers (agent/data without its numbers, which meaning.check_charts
    compares with the drawing); the files that are not UTF-8 text, or JSON nested too deep to read; and the JSON files
    readers may take two ways (agent_data.load_json), which are read as text whole so every rule still sees them."""
    out, unreadable, ambiguous = [], [], []
    for f in files:
        rel = f.relative_to(P).as_posix()
        try:
            raw = f.read_bytes().decode("utf-8")
        except (UnicodeDecodeError, OSError):
            unreadable.append(rel)
            continue
        if f.suffix == ".json":
            try:
                # a blank line between values, which no number reads across: "…2" and "368…" are two values
                out.append((rel, "\n\n".join(_json_strings(agent_data.load_json(raw), not rel.startswith("agent/data/")))))
            except RecursionError:
                unreadable.append(rel)
            except agent_data.AmbiguousJSON as e:
                ambiguous.append(f"{rel} ({e.reason})")
                out.append((rel, raw))
            except ValueError:
                out.append((rel, raw))
        else:
            out.append((rel, raw))
    return out, unreadable, ambiguous


# ---------- wording of the Extraction notes ----------

# Agent text may say where the printed values disagree (section 4's PAPER claims) and list spellings kept as printed,
# but never word either as the paper's or its authors' error: that the printed values disagree is what the check
# shows, not that the authors erred. Every agent text section 6 reads is checked, sentence by sentence, after the
# confusable fold (_fold) and with letters spaced apart joined (_joined: "t y p o", "w-r-o-n-g"), so no heading,
# title, look-alike letter or spacing moves a sentence out of reach. Strong words almost never describe a result and
# fail in any sentence. Weak words also describe what a paper measures (a model's wrong answers, a slip of a sliding
# block), so they fail only in a sentence that names the source: the paper, its authors, its printing, its numbering,
# or one of its tables, figures, equations, sections or appendices by number. A weak word in a sentence that names
# none of these passes (the sign in the second term is wrong): a limit of a wording rule, which no accounting of the
# paper relies on. A word inside a quotation of four words or more that the PDF's text prints word for word is the
# paper's own and does not count.
_MIS = r"mis[-\s]?"     # mis-print, mis stated
BLAME_STRONG = [(w, re.compile(rf"(?i)\b{rx}\b")) for w, rx in (
    ("typo", r"typo(?:s|graph(?:ic|ical)(?:ly)?)?"), ("misprint", _MIS + r"print(?:s|ed|ing)?"),
    ("erratum", r"errat(?:um|a)"), ("mistype", _MIS + r"typ(?:e|es|ed|ing)"),
    ("misreport", _MIS + r"report(?:s|ed|ing)?"), ("misstate", _MIS + r"stat(?:e|es|ed|ing|ements?)"),
    ("miscalculate", _MIS + r"calculat(?:e|es|ed|ing|ions?)"), ("miscompute", _MIS + r"comput(?:e|es|ed|ing|ations?)"),
    ("misquote", _MIS + r"quot(?:e|es|ed|ing|ations?)"), ("miscopy", _MIS + r"cop(?:y|ies|ied|ying)"),
    ("mislabel", _MIS + r"label(?:s|ed|led|ing|ling)?"), ("mistranscribe", _MIS + r"transcri(?:be|bes|bed|bing|ptions?)"),
    # the verb as a whole word ("error" is weak), not a superscript or subscript of notation (t_v^err)
    ("err", r"(?<![\^_{\\])err(?:s|ed|ing)?"))]
BLAME_WEAK = [(w, re.compile(rf"(?i)\b{rx}\b")) for w, rx in (
    ("wrong", r"wrong(?:ly|s)?"), ("incorrect", r"incorrect(?:ly|ness)?"), ("mistake", r"mistak(?:e|es|en|enly)"),
    ("erroneous", r"erroneous(?:ly)?"), ("slip", r"slip(?:s|ped|ping)?"),
    ("error", r"(?:authors?(?:'s?|’s?)?\s+(?:own\s+)?errors?|errors?\s+(?:by|of|from|on\s+the\s+part\s+of)\s+the"
              r"\s+authors?|(?:printing|reporting|copying|calculation|arithmetic(?:al)?|transcription)\s+errors?"
              r"|(?:an?|the)\s+errors?\s+in\s+(?:the\s+)?(?:paper|text|table|caption|sum|total|arithmetic|calculation"
              r"|figure|fig\.|eq\.|equation|section|appendix)|in\s+error)"),
    ("the authors made", r"the\s+authors\s+made"), ("the authors got", r"the\s+authors\s+got"))]
BLAME = BLAME_STRONG + BLAME_WEAK
# a sentence that names the source: the paper, its authors, its printing, its numbering and cross-references, or one
# of its numbered tables, figures, equations, sections or appendices
NAMES_SOURCE = re.compile(
    r"(?i)\b(?:the\s+(?:paper|pdf|text|authors?|original|caption|source|manuscript|article)|authors?(?:'s?|’s?)?"
    r"|print(?:s|ed|ing)?|typeset|as\s+(?:printed|typeset|written|given|reported)|cross[-\s]?references?"
    r"|labels?|labell?ed|numbering|numbered|(?:refers?|referring|points?|pointing)\s+to|references?\s+to"
    r"|(?:table|figure|fig\.|eq\.|equation|section|appendix)\s*\(?[a-z]?\.?\d+(?:\.\d+)*[a-z]?\)?|appendix\s+[a-z](?:\.\d+)*)"
    r"(?!\w)")
# a sentence: up to . ! or ? before a space and a capital, a blank line, or a list item, heading or table row; the
# point of an abbreviation that numbers a source (Eq. (B.3), Fig. S2) ends none
_ABBREVIATIONS = ("eq", "eqs", "fig", "figs", "sec", "secs", "tab", "app", "ref", "refs", "no", "nos", "cf", "vs")
_NOT_AFTER = "".join(rf"(?<!\b{a}\.)(?<!\b{a.capitalize()}\.)" for a in _ABBREVIATIONS)
_SENTENCE_END = re.compile(r"(?<=[.!?])" + _NOT_AFTER + r"\s+(?=[\"“(]?[A-Z])|\n[ \t]*\n|\n(?=[ \t]*(?:[-*+>]|\d+[.)]|#|\|))")
_QUOTE = re.compile(r"\"([^\"\n]+)\"|“([^”\n]+)”|«([^»\n]+)»")
# three or more single letters spaced apart by blanks or hyphens: "t y p o", "w-r-o-n-g"
_SPACED = re.compile(r"(?<![^\W\d_])(?:[^\W\d_](?:[ \t]+|[ \t]*-[ \t]*)){2,}[^\W\d_](?![^\W\d_])")


def _joined(t):
    """t with each run of letters spaced apart (_SPACED) written as one word, an a or I before it kept apart ("A t y p o"
    is "A typo")."""
    def join(m):
        run = m.group(0)
        head = re.match(r"(?i)[ai][ \t]+", run)
        if head and _SPACED.fullmatch(run[head.end():]):
            return head.group(0) + re.sub(r"[ \t-]+", "", run[head.end():])
        return re.sub(r"[ \t-]+", "", run)
    return _SPACED.sub(join, t)


def _words_of(t):
    return " ".join(re.findall(r"\w+", t.lower()))


def blame_hits(texts, printed):
    """(word, file) for each BLAME word agent text uses as the paper's or its authors' error: texts as agent_texts
    gives them (NOT_PROSE left out), printed the PDF's text as B reads it (for quotations)."""
    pdf = f" {_words_of(_joined(_fold(printed)))} "
    out = []
    for rel, t in texts:
        if rel in NOT_PROSE:
            continue
        found = set()
        for v in views(t):
            for sent in map(_joined, _SENTENCE_END.split(_fold(v))):
                quoted = [m.span(next(g for g in (1, 2, 3) if m.group(g) is not None)) for m in _QUOTE.finditer(sent)
                          if len((q := _words_of(next(x for x in m.groups() if x is not None))).split()) >= 4
                          and f" {q} " in pdf]
                source = NAMES_SOURCE.search(sent) is not None
                for tier, rules in ((True, BLAME_STRONG), (source, BLAME_WEAK)):
                    if not tier:
                        continue
                    for w, rx in rules:
                        if any(not any(a <= m.start() and m.end() <= b for a, b in quoted) for m in rx.finditer(sent)):
                            found.add(w)
        out += [(w, rel) for w, _ in BLAME if w in found]
    return out


# ---------- the section ----------

# agent files that are inputs to other checks and are not published: claims.json (section 4 re-computes its
# arithmetic from paper numbers), ocr_misreads.json and measure_disputes.json (section 5). The link, handle and
# instruction rules still read them.
NOT_PROSE = {"agent/claims.json", "agent/ocr_misreads.json", "agent/measure_disputes.json"}
# the files at the top of agent/ that the harness reads; with figures/<id>.md, equations/<id>.md and the data files
# claimed for a figure (ids from the manifest), the only names an agent file may have. The report names files and is
# published with the bundle, so a name is text that has to be one the harness gave.
AGENT_TOP = {"header.md", "overview.md", "claims.json", "glyphs.json", "table_overrides.json", "ocr_misreads.json",
             "measure_disputes.json"}


def given_names(man, data_names):
    """The paths (agent/…) an agent file may have, for a manifest and the file names in agent/data."""
    figs = [str(f.get("id") or f"fig{f.get('number')}") for f in man.get("figures") or [] if isinstance(f, dict)]
    eqs = [str(e["id"]) for e in man.get("equations") or [] if isinstance(e, dict) and e.get("id")]
    return ({f"agent/{n}" for n in AGENT_TOP} | {f"agent/figures/{i}.md" for i in figs}
            | {f"agent/equations/{i}.md" for i in eqs}
            | {f"agent/data/{n}" for n in agent_data.claimed(figs, data_names)})


# a figure cited in text: "Figure 3", "Fig. 3b", "Figs. 2 and 4", "Figures 2-4" (its two ends), "Figure S1", "Fig. S-1",
# "Fig. C.1"
_FIG_LABEL = r"(?:[a-z][.-]?)?\d+(?:\.\d+)?[a-z]?"
# a list of labels: "1, 2, and 3", "2 and 4", "2-4" (a range cites its two ends), "S1 or S2"
_FIG_SEP = r"\s*(?:,(?:\s*(?:and|or|&)(?![a-z]))?|and(?![a-z])|or(?![a-z])|&|-|\u2013|to(?![a-z]))\s*"
# a supplementary marker: Supplementary, Supplemental, Suppl., Supp, SI, or Supplement after the figure ("Figure 2 of
# the Supplement"); with a word after it (Supplementary Information, Supplementary Material,)
_SUPP = r"supplementa(?:ry|l)|suppl?\.?|si"
# what may stand before Figure, or after it: a supplementary figure is not the main figure of the same number, nor is
# one of the Extended Data
FIG_CITE = re.compile(rf"(?i)(?:\b({_SUPP}|extended\s+data)\b\.?(?:\s+(?:information|materials?|data|online|section|"
                      rf"appendix)\b)?\s*,?\s+)?\b(?:figures?|figs?\.?)\s*({_FIG_LABEL}(?:{_FIG_SEP}{_FIG_LABEL})*)\b"
                      rf"(?:\s+(?:in|of|from)\s+(?:the\s+)?({_SUPP}|supplement|extended\s+data)\b)?")


def _fig_label(x):
    """A figure label as cited_figures compares it: lower case, and a separator after a leading letter dropped
    (S-1 and S.1 are S1)."""
    return re.sub(r"^([a-z])[.-](?=\d)", r"\1", str(x).strip().lower())


def cited_figures(text, figs):
    """The ids of figs ({id: manifest figure}) that text cites by number (FIG_CITE): a figure whose number is a label
    cited, or a label with a panel letter after a digit (Fig. 3b, Fig. 3B cite Figure 3). A range cites its two
    ends. "Supplementary Figure 2" cites the figure numbered S2 (and "Supplementary Figure S2", "Suppl. Fig. 2",
    "SI Fig. 2", "Supplementary Material, Figure 2" and "Figure 2 of the Supplement" too), never Figure 2; "Fig. S-2"
    is Fig. S2; "Extended Data Fig. 5" cites one numbered ED5 or E5, never Figure 5."""
    labels = set()
    for m in FIG_CITE.finditer(text if isinstance(text, str) else ""):
        pre = re.sub(r"\s+", " ", (m.group(1) or m.group(3) or "").lower())
        for lab in re.findall(_FIG_LABEL, m.group(2), re.I):
            lab = _fig_label(lab)
            got = [lab]
            if lab[-1].isalpha() and lab[-2:-1].isdigit():
                got.append(lab[:-1])
            if pre == "extended data":
                got = [p + x for x in got for p in ("ed", "e")] if not got[0][0].isalpha() else got
            elif pre:
                # any supplementary marker: only a figure numbered S… (never a main or an appendix figure)
                got = [x if x[0] == "s" else "s" + x for x in got]
            labels.update(got)
    return {fid for fid, f in figs.items() if _fig_label(f.get("number", "")) in labels}


class Witness:
    """Where a number in agent text comes from, for one paper: printed in the PDF's text (or in the paper's own arXiv
    id), or measured by code in a figure. Section 6 reads the numbers of every agent file through one of these and
    section 4 the numbers of claims.json, so a number passes the same way in both. Measured values come only through
    chart_witnesses, one call per figure.

    pdf_text: the PDF's text as validate.py's text accounting reads it; page_text: the same pages as printed, with
    running heads, footers and the arXiv stamp; sup_text: the printed pages with each superscript span marked by ^
    (for powers of ten)."""

    def __init__(self, P, man, pdf_text, page_text="", sup_text=""):
        P = Path(P)
        self.pdf_n = _prep(_unmarked(pdf_text + "\n" + page_text))
        sup_n = _norm(sup_text)
        while re.search(r"\^([-+]?\d*)\^", sup_n):  # a sign and its digits set as separate superscript spans: 10^-^9
            sup_n = re.sub(r"\^([-+]?\d*)\^", r"^\1", sup_n)
        self.sup_n = sup_n
        self.sci = SciIndex(self.sup_n, self.pdf_n)
        self.places, self.pdf_words = printed_places(self.pdf_n), words(self.pdf_n)
        try:
            meta = json.loads((P / "raw/metadata.json").read_text())
        except (OSError, ValueError, RecursionError):
            meta = {}
        self.meta = meta if isinstance(meta, dict) else {}
        aid = str(self.meta.get("id") or "")
        if ARXIV_ID.fullmatch(aid):      # the paper's own id (see own_urls), which the PDF prints only in its stamp
            for c, k in printed_places(re.sub(r"v\d+$", "", aid)).items():
                self.places.setdefault(c, set()).update(k)
            self.pdf_words |= words(aid.lower())
        self.paper = set(self.places)
        figures = man.get("figures") if isinstance(man.get("figures"), list) else []
        self.figs = {(f.get("id") or f"fig{f.get('number')}"): f for f in figures if isinstance(f, dict)}
        self.measured = {fid: chart_witnesses(P, f) for fid, f in self.figs.items()}
        ids = {str(x["id"]).lower() for k in ("figures", "tables", "equations") for x in man.get(k) or []
               if isinstance(x, dict) and x.get("id")}
        self.ids = ids | {Path(str(src)).stem.lower().strip("_") for f in self.figs.values()
                          for src in (f.get("sources") or []) + [f.get("source_file")] if src}
        self.every = [v for w in self.measured.values() for v in w]

    def cited(self, text):
        """The values code measured in the figures text cites (cited_figures): what a claim's where may draw on, as a
        MeasuredSet over one Measured per figure. Those are built once per figure and kept, at most one per figure of
        the manifest; a set of figures is never kept."""
        key = tuple(sorted(cited_figures(text, self.figs)))
        held = self.__dict__.get("_per_figure")
        if held is None or held[0] is not self.measured:     # measured replaced: the kept ones are of the old values
            held = self._per_figure = (self.measured, {})
        for fid in key:
            if fid not in held[1]:
                held[1][fid] = Measured(self.measured.get(fid, []))
        return MeasuredSet([held[1][fid] for fid in key], key)

    def where(self, num, vals):
        """'pdf', 'chart' or None for a Num (see witnessed), with vals the measured values it may match."""
        return witnessed(num, self.paper, vals, self.pdf_n, self.pdf_words, self.ids, self.sup_n, self.sci)

    def places_of(self, num):
        """The decimal places the PDF prints a Num with (the mantissa's in scientific notation); empty when it does
        not print it that way."""
        if num.canon is not None:
            return set(self.places.get(num.canon, ()))
        return {len(m.partition(".")[2]) for m in self.sci.mantissas(num)}


def run(P, man, pdf_text, page_text="", sup_text="", witness=None):
    """(report lines, failures) for validate.py. pdf_text, page_text and sup_text as for Witness; witness: one
    validate.py already built from them, for section 4 too (built here when None)."""
    P = Path(P)
    A = P / "agent"
    rep = ["", "## 6. Agent text (written during extraction)", ""]
    if A.is_symlink():
        return rep + ["- FAIL; agent/ is a symlink"], ["agent text: symlink"]
    if not A.is_dir():
        return rep + ["- no agent/ folder"], []
    fails = []
    W = witness if witness is not None else Witness(P, man, pdf_text, page_text, sup_text)
    own = own_urls(W.meta)
    tokens = [a | b for a, b in zip(printed_tokens(pdf_text), printed_tokens(page_text, line_end_links=False))]
    figs, wit, ids, every = W.figs, W.measured, W.ids, W.every

    files, code, symlinks, dirs = agent_files(A)
    texts, unreadable, ambiguous = agent_texts(files, P)
    given = given_names(man, [f.name for f in files if f.parent == A / "data"])
    unnamed = [r for r in (f.relative_to(P).as_posix() for f in files) if r not in given]

    def figure_of(rel):
        """The manifest figure whose measured values a file may use: its own for figures/<id>… and data/<id>…,
        every figure's for overview.md, none (the PDF only) for anything else."""
        parts = rel.split("/")
        if rel == "agent/overview.md":
            return every
        if len(parts) >= 3 and parts[1] in ("figures", "data"):
            stem = Path(rel).stem
            fid = max((x for x in figs if stem == x or stem.startswith(x + "_")), key=len, default=None)
            return wit.get(fid, [])
        return []

    # numbers, in both views of each file; one inside a link or an address is the link rule's, but one inside a name
    # that passes the link rule only as a name the harness gives (acc_0.93.json, table93.csv) is still this rule's
    def links_out(t):
        return LINK.sub(lambda m: m.group(0) if harness_name(m.group(0), ids) else " " * len(m.group(0)), t)

    num_lines, num_bad = [], 0
    for rel, text in texts:
        if rel in NOT_PROSE:
            continue
        vals = figure_of(rel)
        counts, bad = None, []
        for v in views(text):
            nums = numbers(links_out(_blank(_norm(v), [GROUPED, EMAIL])))
            src = [W.where(x, vals) for x in nums]
            counts = counts or (len(nums), src.count("pdf"), src.count("chart"))
            bad += [x.text for x, w in zip(nums, src) if w is None]
        bad = list(dict.fromkeys(bad))
        if not counts[0] and not bad:
            continue
        num_bad += len(bad)
        num_lines.append(f"- `{rel}`: {counts[0]} numbers; printed in the PDF {counts[1]}, measured by code in the "
                         f"figure {counts[2]}, neither {len(bad)}" + (f": {bad[:12]}" if bad else ""))
    rep += [f"- numbers: every number in the agent's files (Markdown and other text whole, JSON keys, strings and numbers outside agent/data) is "
            f"printed in the PDF text layer or, in a figure's own files and overview.md, is a value code measured in "
            f"the figure (within half a unit of its last printed digit); "
            f"{'OK' if not num_bad else f'FAIL ({num_bad} with neither)'}"] + [f"  {l}" for l in num_lines]
    if num_bad:
        fails.append("agent text: numbers not in the paper")

    # agent text words a disagreement of printed values as what it is, without blaming the paper or its authors
    blame = blame_hits(texts, pdf_text + "\n" + page_text)
    rep.append("- wording of the paper's printed values and spellings in agent files: " + (
        "OK" if not blame else "FAIL (" + "; ".join(f"{w} in `{rel}`" for w, rel in blame[:12]) + "): where the printed "
                               "values disagree, say so, without blaming the paper or its authors; a spelling kept "
                               "from the paper is \"as printed\""))
    if blame:
        fails.append("agent text: blame wording")

    # characters that print nothing
    inv = [(rel, invisible(t)) for rel, t in texts if invisible(t)]
    if inv:
        rep.append(f"- FAIL; invisible characters (format, bidi, zero-width) in agent files: "
                   + "; ".join(f"`{rel}` {cps[:6]}" for rel, cps in inv[:10]))
        fails.append("agent text: invisible character")

    # HTML whose contents the rendered view drops (hidden_markup)
    hid = [(rel, k) for rel, t in texts if (k := hidden_markup(t, rel))]
    if hid:
        rep.append("- FAIL; HTML a viewer hides in agent files (only bare " + ", ".join(BARE_TAGS) + " may stand): "
                   + "; ".join(f"`{rel}` ({', '.join(k)})" for rel, k in hid[:10]))
        fails.append("agent text: hidden markup")

    # links, @handles, look-alikes, instructions
    found = [(rel, rule, ex) for rel, t in texts for rule, ex in scan_text(t, tokens, own, ids)]
    kinds = sorted({r.split(" (")[0] for _, r, _ in found})
    rep.append(f"- links, emails, @handles, look-alike characters and instructions in {len(texts)} agent files: "
               + ("OK" if not found else f"FAIL ({len(found)}: {', '.join(kinds)})"))
    rep += [f"  - `{rel}`: {rule}: `{ex}`" for rel, rule, ex in found[:30]]
    for k in kinds:
        fails.append(f"agent text: {k}")
    if unreadable:
        rep.append(f"- FAIL; agent files that are not UTF-8 text, or JSON nested too deep to read: {unreadable[:10]}")
        fails.append("agent text: unreadable file")
    if unnamed:
        rep.append(f"- FAIL; agent files with a name the harness does not give (header.md, overview.md, the JSON files "
                   f"it reads, figures/<id>.md, equations/<id>.md, data files claimed for a figure): {unnamed[:10]}")
        fails.append("agent text: unexpected file")
    if ambiguous:
        rep.append(f"- FAIL; JSON that readers may take two ways (a repeated key, NaN, Infinity or a number past a "
                   f"float's range): {ambiguous[:10]}")
        fails.append("agent text: ambiguous JSON")
    if symlinks:
        rep.append(f"- FAIL; symlinks under agent/ (not followed): {symlinks[:10]}")
        fails.append("agent text: symlink")
    if dirs:
        rep.append(f"- FAIL; folders under agent/ other than figures/, equations/, data/ and code/: {dirs[:10]}")
        fails.append("agent text: unexpected folder")

    # code an agent wrote is copied into the bundle as code/<name>; nothing checks it
    if code:
        rep.append(f"- FAIL; files in agent/code, published as code/ in the bundle and checked by nothing: {code[:10]}")
        fails.append("agent text: agent code")
    return rep, fails

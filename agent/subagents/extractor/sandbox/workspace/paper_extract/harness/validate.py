#!/usr/bin/env python3
"""Stage 6: check out/paper.md against the arXiv PDF and the manifest.

1. Text accounting: every PDF word must be explained by the output or by an explicit exclusion rule.
   a. exact: inside a word 8-gram that also occurs in paper.md
   b. reordered in place: the run's words all occur between the 8-grams that bracket it in paper.md
      (inline math, interleaved captions, footnote placement), not counting words an exact match already used for
      PDF text elsewhere (overview, transcriptions, explanations and "> **Extraction note:**" blockquotes are
      not evidence)
   c. figure / table / equation: words that belong to that object in the source AND occur in the
      object's output (transcription + JSON, Markdown table + CSV, equation block)
   d. excluded: matched by a rule in EXCLUDE (not paper content, e.g. arXiv's margin stamp)
   Anything else is listed in full as unaccounted and fails the run.
2. Numbers: every numeric token in the PDF must appear in paper.md (or a sidecar file).
3. Structure: object counts, leftover placeholders / LaTeX commands / unresolved refs.
4. Claims: arithmetic re-checks listed in agent/claims.json.
5. Meaning: agent-written equations, chart data and figure text against the source (meaning.py).
6. Agent text: every number in the header, overview, figure transcriptions and equation notes is printed in the
   PDF or measured by code in the figure; no links, emails, @handles or instructions in agent/; no agent/code
   (prose_rules.py).
Writes out/validation_report.md and exits non-zero on failures.
usage: validate.py <paper_dir>
"""
import bisect, functools, itertools, json, operator, pathlib, re, sys, unicodedata
import pymupdf
import claims_check
import meaning
import prose_rules
import report_guard
from pdftext import MATHFONT, footnote_marks, text_dict
from texmath import tex_to_text
from collections import Counter, defaultdict

P = pathlib.Path(sys.argv[1]).resolve()
O = P / "out"
# a report an earlier run left must not outlive this run: if anything below stops with an error, there is no report
(O / "validation_report.md").unlink(missing_ok=True)
man = json.loads((P / "work/manifest.json").read_text())
md = (O / "paper.md").read_text()
PDF = P / man.get("text_pdf", "raw/paper.pdf")   # PDF route on a scan: the OCRed copy
EXCLUDE = [("arXiv identifier stamp in the page margin", r"arXiv:\d{4}\.\d{4,5}v\d+\s*\[[^\]\n]+\]\s*\d{1,2}\s+\w{3}\s+\d{4}")]
# a glyph the PDF maps to no character prints as ⍰ (glyphs.py); the word it touches cannot be checked, so word pieces
# joined to one are taken out on both sides and counted
UNKNOWN_WORD = re.compile(r"[\w⍰]*⍰[\w⍰]*")
UNKNOWN_RULE = "word pieces joined to a glyph the PDF maps to no character (⍰)"

# PyMuPDF rather than pdftotext: pdftotext always removes line-end hyphens (turning real compounds
# like free-form into "freeform") and merges side-by-side captions; PyMuPDF keeps both as printed.

_doc = pymupdf.open(PDF)
_marks = footnote_marks(_doc)
n_marks = sum(len(v) for v in _marks.values())
sidecars = " ".join(p.read_text() for p in (O / "tables").glob("*.csv"))
sidecars += " ".join(p.read_text() for p in (O / "figures").glob("*.json"))


def plain(t):
    """Drop accents, including the spacing accents PDF text uses (Guti´errez → Gutierrez)."""
    t = re.sub(r"[\u00b4\u00a8\u02c6\u02dc\u00af\u02d8\u02c7\u00b8\u02da\u02d9]|(?<=[A-Za-z])\u0060(?=[A-Za-z])", "", t).replace("ı", "i")
    t = unicodedata.normalize("NFKD", t)
    return "".join(c for c in t if not unicodedata.combining(c))


SUB, SUP = r"(\{[^{}]*\}|\w+)", r"(\{[^{}]*\}|\(\w+\)|\w+)"
# a base can follow a one-letter script with no space: B_eC_{min}^{p_B}
STACKED = re.compile(rf"(?:\b|(?<=[_^]\w))(\w)(?:_{SUB}\^{SUP}|\^{SUP}_{SUB})")


def stack_parts(m):
    """(base, sub, sup) of a stacked script, whichever order it is written in."""
    sub, sup = (m.group(2), m.group(3)) if m.group(2) else (m.group(5), m.group(4))
    return m.group(1), sub.strip("{}"), sup.strip("{}")


def strip_md(t, stack_sep=" ", stack_lead=""):
    """Make Markdown/Unicode math tokenize the way the PDF text layer renders it."""
    t = UNKNOWN_WORD.sub(" ", plain(t))
    t = re.sub(r"(\S)\[\^(\d+)\](?!:)", r"\1", t)               # footnote marks are dropped on both sides
    t = re.sub(r"(?m)^\[\^(\d+)\]:\s*", "", t)
    # raised citation and affiliation numbers after a word (dataset^{14}, changes^{16,17}): dropped like the PDF's
    # raised marks; after a one-letter base (n^{2}) it is math and stays
    t = re.sub(r"(?<=[A-Za-z]{3})\^\{[\d,–\-*†‡ ]+\}", "", t)
    t = re.sub(r"\b10\.\d{4,9}/\S+|https?://\S+", lambda m: m.group(0).replace("_", " "), t)  # DOIs/URLs: _ is not a subscript
    # cmex prints the text-size sum as "P" and product as "Q", an upper limit glued on: ∑_{i=1}^{d_k} → "Pdk i 1",
    # ∏_{i=1}^j α → "Qj i=1 α". signs_as_printed has already rewritten a sign the PDF prints at display size or as
    # itself. The letters Σ and Π print as themselves ("density Σ", "rents Π") and stay.
    for op, code in (("∑", "P"), ("∏", "Q")):
        t = re.sub(rf"{op}(?=(?:_(?:\{{[^{{}}]*\}}|\w+))?\^)", code, t)
        t = t.replace(op, f" {code} ")
    # a script inside a braced script prints with it: σ_i^{C_{sw}} → σ_i^{Csw}, so the stacked rule below sees it
    while (t2 := re.sub(r"(\{[^{}]*?)[_^]\{([^{}]*)\}", r"\1\2", t)) != t:
        t = t2
    # stacked scripts print superscript first: t_v^{err} → "terr v", y_v^{(b)} → "y(b) v"
    t = STACKED.sub(lambda m: "{0}{4}{2}{3}{1}".format(*(re.sub(r"[_^{}]", "", x) for x in stack_parts(m)), stack_sep, stack_lead), t)
    while (t2 := re.sub(r"(\w)[_^]\{([^{}]*)\}", r"\1\2", t)) != t:  # braced scripts, inner first: ℝ^{d_{model}} → ℝdmodel
        t = t2
    t = re.sub(r"\b([A-Za-z])_([A-Za-z]\w*)", r"\1\2", t)       # single-letter base: k_semantic → ksemantic
    t = re.sub(r"\b(\w)[_^](\w{1,5})(?![\w_])", r"\1\2", t)     # short scripts: m_t → mt
    t = re.sub(r"(\d)\^(\d{1,3})\b", r"\1\2", t)                 # powers print as plain digits: 10^4 → 104
    t = re.sub(r"\b(log|exp|max|min|arg|sin|cos)_(\w{1,5})\b", r"\1\2", t)  # log_k → logk
    t = re.sub(r"\*\*(?=\w)|(?<=\w)\*\*", "", t)                 # bold inside a word: **B**idirectional
    t = re.sub(r"[*_`#>|]", " ", t)
    return t


word_count, hyphen_count = Counter(), Counter()  # filled from paper.md once it is tokenized


md_flat = ""  # paper.md, lowercased with collapsed spaces, for tie-breaks


def should_join(a, b, nxt=""):
    """A hyphen at a line end is either a word split (con-struction) or a real compound (query-stage,
    Fast R-CNN): join when the output uses the joined word more often than the hyphenated one. When it
    uses both, the form followed by the same next word in the output decides."""
    j, h = (a + b).lower(), (a + "-" + b).lower()
    if word_count[j] and hyphen_count[h] and nxt:
        joined_here, hyph_here = f"{j} {nxt.lower()}" in md_flat, f"{h} {nxt.lower()}" in md_flat
        if joined_here != hyph_here:
            return joined_here
    return word_count[j] > 0 and word_count[j] >= hyphen_count[h]


def norm(t, vocab=None):
    t = unicodedata.normalize("NFKC", plain(t))
    # a line-end hyphen after a digit is a range or a compound (pp. 439-\n458, 3-\nyear), never a split word
    t = re.sub(r"(\w+)-\n(\w+)(?=(\W{1,3}\w+)?)", lambda m: m.group(1) + m.group(2)
               if not m.group(1)[-1].isdigit()
               and (vocab is None or should_join(m.group(1), m.group(2), re.sub(r"\W", "", m.group(3) or "")))
               else m.group(1) + " " + m.group(2), t)
    t = t.replace("’", "'").replace("‘", "'").replace("“", '"').replace("”", '"')
    return re.findall(r"[a-z0-9]+", t.lower())


# A sum or product sign prints in the PDF's text layer in one of three ways: at text size, as cmex's P or Q with the
# upper limit glued on ("PK j=k", "Qj i=1"); at display size, as X or Y between its limits, the upper one first
# ("K Y k=1", "R X r=1"); or as itself (an OpenType math font, or a sign in a text font: "∑r∈𝒟"). The bundle writes ∑
# and ∏ in every case, so each sign in paper.md is read all three ways, and the reading with more of its word trigrams
# in the PDF wins, one sign at a time: a line may print several kinds. A sign left as it is goes to strip_md, which
# maps it to the text-size letter. SIGN_SEP takes the place of a sign printed as itself and stands between the pieces
# of a display-size reading: norm drops it, as it drops the printed sign, and it is not whitespace, so the line keeps
# its words (math_groups pairs them with their tokens).
SIGN_SEP = "\u2063"
DISPLAY = {"∑": "X", "∏": "Y"}


def _script(line, i):
    """The script at line[i:], after its _ or ^: the inside of a {…} group (braces in it kept), or one word.
    (text, end), or (None, i) when there is none."""
    if line[i:i + 1] == "{":
        depth = 0
        for j in range(i, len(line)):
            depth += {"{": 1, "}": -1}.get(line[j], 0)
            if not depth:
                return line[i + 1:j], j + 1
        return None, i
    m = re.match(r"\w+", line[i:])
    return (m.group(0), i + m.end()) if m else (None, i)


def _display(line, p):
    """The sign at line[p] read at display size: (its upper limit, X or Y, its lower limit; where the sign ends)."""
    lim, i = {}, p + 1
    while line[i:i + 1] in ("_", "^") and line[i] not in lim:
        g, j = _script(line, i + 1)
        if g is None:
            break
        lim[line[i]], i = g, j
    return SIGN_SEP.join(("", lim.get("^", ""), DISPLAY[line[p]], lim.get("_", ""), "")), i


SIGN_MAX, SIGN_BUDGET = 50, 2_000_000


def sign_budget():
    """A document's budget for signs_as_printed: the characters its search may still score ("left"), and how many
    lines kept the text-size reading with no search because they hold more than SIGN_MAX signs ("over_cap") or the
    budget had run out ("over_budget")."""
    return {"left": SIGN_BUDGET, "over_cap": 0, "over_budget": 0}


def sign_budget_warning(budget):
    """The report's warning when lines kept the text-size reading with no search (see signs_as_printed), else None."""
    cap, late = budget["over_cap"], budget["over_budget"]
    why = [f"{n} {w}" for n, w in ((cap, f"{'holds' if cap == 1 else 'hold'} more than {SIGN_MAX} signs"),
                                   (late, f"came after the search's budget of {SIGN_BUDGET:,} characters ran out"))
           if n]
    if not why:
        return None
    n = cap + late
    return (f"{n} paper.md {'line' if n == 1 else 'lines'} with ∑ or ∏ {'was' if n == 1 else 'were'} compared with "
            "every sign at text size, without the search for how the PDF prints each: " + "; ".join(why))


def signs_as_printed(line, grams, budget=None):
    """line with each ∑ and ∏ read the way the PDF prints it (see above). grams: the PDF's word trigrams.
    budget: from sign_budget(), shared by a document's lines and drawn down by each; without one the line gets a
    budget to itself.
    The search scores the whole line once for each reading it tries: 3^n readings for n ≤ 4 signs, 3n past that.
    A line with more than SIGN_MAX signs keeps the text-size reading with no search, and so does a line whose search
    would score more characters than the budget has left. SIGN_BUDGET is about 80 times the 25,140 characters the
    heaviest of 40 arXiv papers measured scores. Without the bounds a hostile PDF could print one line with
    thousands of signs (the search grows with the square of it) or many lines of a few. A line read at text size is
    compared the way a PDF in TeX's fonts prints running text, so a sign printed another way does not match."""
    pos = [m.start() for m in re.finditer("[∑∏]", line)] if grams else []
    if not pos:
        return line
    budget = sign_budget() if budget is None else budget
    if len(pos) > SIGN_MAX:
        budget["over_cap"] += 1
        return line
    cost = (3 ** len(pos) if len(pos) <= 4 else 3 * len(pos)) * len(line)
    if cost > budget["left"]:
        budget["over_budget"] += 1
        return line
    budget["left"] -= cost
    displayed = {p: _display(line, p) for p in pos}

    def variant(ways):                 # one per sign: 0 text size, 1 display size, 2 printed as itself
        out, at = [], 0
        for p, way in zip(pos, ways):
            if p < at:                 # within the limits of a display-size sign before it
                continue
            out.append(line[at:p])
            text, at = displayed[p] if way == 1 else (line[p] if way == 0 else SIGN_SEP, p + 1)
            out.append(text)
        return "".join(out) + line[at:]

    def key(ways):                     # a tie goes to the text size, as cmex prints a sign in running text
        w = norm(strip_md(variant(ways)))
        return sum(tuple(w[i:i + 3]) in grams for i in range(len(w) - 2)), -sum(ways)

    if len(pos) <= 4:
        return variant(max(itertools.product(range(3), repeat=len(pos)), key=key))
    ways = [0] * len(pos)              # more signs in one line: settled one at a time, left to right
    for k in range(len(pos)):
        ways[k] = max(range(3), key=lambda w: key(ways[:k] + [w] + ways[k + 1:]))
    return variant(ways)


SIGN_GRAMS = set()
if "∑" in md or "∏" in md:
    for _page in _doc:
        _w = norm(_page.get_text())
        SIGN_GRAMS.update(tuple(_w[i:i + 3]) for i in range(len(_w) - 2))

report, failures = ["# Validation report", ""], []

# ---------- 1. text accounting ----------
# Text written during extraction (overview, figure transcriptions, explanations) is not evidence that a paper
# word survived. Words printed inside a figure are credited through that figure's object (section c below).
overview = (P / "agent/overview.md").read_text().strip() if (P / "agent/overview.md").exists() else ""
evidence = md.replace(overview, "") if overview else md
transcriptions = sorted((P / "agent/figures").glob("*.md")) if (P / "agent/figures").is_dir() else []
for _tf in transcriptions:
    _body = _tf.read_text().strip("\n")
    if _body.strip():
        evidence = evidence.replace(_body, "\n" * _body.count("\n"))      # keeps paper.md line numbers
_h = evidence.find("\n## ")
# affiliation marks in the header (Xu¹, ¹Shanghai) are dropped like the PDF's raised marks
evidence = re.sub(r"(?<=\w)[¹²³⁴⁵⁶⁷⁸⁹⁰]+|[¹²³⁴⁵⁶⁷⁸⁹⁰]+(?=\w)", "", evidence[:_h]) + evidence[_h:]
evidence = re.sub(r"\*Explanation added during extraction \(not paper text\):\*\n+(?:[ \t]*-.*\n|[ \t]+\S.*\n)*", lambda m: "\n" * m.group(0).count("\n"), evidence)
# "> **Extraction note:** ..." blockquotes (agent table notes, assembler notes) are extraction text too: a note that
# quotes a footnote must not stand in for the footnote
evidence = re.sub(r"(?m)^> \*\*Extraction note:\*\*.*\n(?:>.*\n)*", lambda m: "\n" * m.group(0).count("\n"), evidence)
md_lines = evidence.split("\n")
_sign_budget = sign_budget()
# what is tokenized: the same words, each sign settled
md_tok_lines = [signs_as_printed(_l, SIGN_GRAMS, _sign_budget) for _l in md_lines]
mw, ml = [], []          # paper.md tokens and the line each comes from
for _k, _line in enumerate(md_tok_lines):
    _t = norm(strip_md(_line))
    mw += _t; ml += [_k] * len(_t)
vocab = set(mw)
word_count.update(mw)
md_flat = " ".join(re.sub(r"[^\w\s-]", " ", plain(evidence)).lower().split())
hyphen_count.update(f"{a}-{b}".lower() for a, b in re.findall(r"(\w+)-(\w+)", plain(evidence)))


def join_split_words(page_blocks):
    """A word hyphenated at the end of a text block whose rest starts a later block: a column or page
    break, often with a page number or footnotes in between (high- … way). Join it when the joined
    word is a word of the output; a wrong join only removes a word elsewhere, so it cannot hide text."""
    flat = [(p, b) for p, bl in enumerate(page_blocks) for b in range(len(bl))]
    joins = []
    for n, (p, b) in enumerate(flat):
        lines = page_blocks[p][b]
        m = re.search(r"([A-Za-z]+)-$", lines[-1].rstrip()) if lines else None
        if not m:
            continue
        for k, (p2, b2) in enumerate(flat[n + 1:]):
            if p2 > p + 1:
                break
            first = page_blocks[p2][b2][0].lstrip() if page_blocks[p2][b2] else ""
            y = re.match(r"[a-z]+", first)
            if y and should_join(plain(m.group(1)), y.group(0)):
                if k > 0:  # the next block itself is handled by the line-end rule in norm()
                    lines[-1] = lines[-1].rstrip()[:m.start()] + m.group(1) + y.group(0)
                    page_blocks[p2][b2][0] = first[y.end():]
                    joins.append(f"p{p + 1}: {m.group(1)}- … {y.group(0)} (p{p2 + 1})")
                break
    return joins


def running_heads(doc):
    """Lines in the top or bottom page margin whose text (digits ignored) recurs on several pages: the class's
    running heads and feet ("Article number, page 3 of 22", "A&A proofs: manuscript no. x"). A margin line on
    page 1 next to a line that shares three words with one of them is the first-page banner of the same class."""
    cand = {}
    for pno, page in enumerate(doc):
        H = page.rect.height
        for bi, b in enumerate(text_dict(page)["blocks"]):
            for li, l in enumerate(b.get("lines", [])):
                y0, y1 = l["bbox"][1], l["bbox"][3]
                if y1 < 0.1 * H or y0 > 0.9 * H:
                    t = " ".join("".join(s["text"] for s in l["spans"]).split())
                    if re.search(r"[A-Za-z]{2}", t):
                        cand[(pno, bi, li)] = (t, y0)
    key = lambda t: re.sub(r"\d+", "#", t.lower())
    pages_of = defaultdict(set)
    for (pno, _, _), (t, _) in cand.items():
        pages_of[key(t)].add(pno)
    need = max(3, len(doc) // 4)
    heads = {k for k, v in cand.items() if len(pages_of[key(v[0])]) >= need}
    grams = {tuple(g) for k in heads for w in [norm(cand[k][0])] for g in zip(w, w[1:], w[2:])}
    banner = [k for k, (t, y) in cand.items() if k[0] == 0 and k not in heads
              and any(g in grams for w in [norm(t)] for g in zip(w, w[1:], w[2:]))]
    for k in banner:
        y = cand[k][1]
        heads |= {k2 for k2, (t2, y2) in cand.items() if k2[0] == 0 and abs(y2 - y) < 15}
    return {k: cand[k][0] for k in heads}


RUNNING = running_heads(_doc) if man.get("route") != "pdf" else {}
running_words = sum(len(re.findall(r"[a-z0-9]+", plain(t).lower())) for t in RUNNING.values())
def join_spans(spans):
    """A line's spans, with a space where the gap between two spans is a word space the PDF stores no
    character for (math italic next to text: "units i and" would otherwise read "iand")."""
    out, prev = "", None
    for s in spans:
        if prev is not None and out and not out[-1].isspace() and not s["text"][:1].isspace() \
                and s["bbox"][0] - prev["bbox"][2] > 0.15 * max(s["size"], prev["size"]):
            out += " "
        out += s["text"]; prev = s
    return out


def _in_margin(page, bbox, frac=0.14):
    w, h = page.rect.width, page.rect.height
    return bbox[3] < frac * h or bbox[1] > (1 - frac) * h or bbox[2] < frac * w or bbox[0] > (1 - frac) * w


page_blocks = []
margin_text = {}   # 1-based page -> text printed in page margins (for independent furniture verification)
for pno, page in enumerate(_doc):
    blks, mlines = [], []
    for bi, b in enumerate(text_dict(page)["blocks"]):
        if b["type"] != 0:
            continue
        lines_out = []
        for li, l in enumerate(b["lines"]):
            if (pno, bi, li) in RUNNING:
                continue
            txt = join_spans([s for k, s in enumerate(l["spans"]) if (bi, li, k) not in _marks.get(pno, ())])
            if _in_margin(page, l["bbox"], frac=0.14):
                mlines.append(txt)
                # Strip standalone 1-3 digit page/line numbers ONLY in page margins (never in body/table text)
                if re.fullmatch(r"\s*\d{1,3}\s*", txt):
                    continue
            lines_out.append(txt)
        blks.append(lines_out)
    page_blocks.append(blks)
    margin_text[pno + 1] = " ".join(mlines)
split_joins = join_split_words(page_blocks)
_page_raw = {pno: "".join("\n".join(lines) + "\n" for lines in blocks) for pno, blocks in enumerate(page_blocks, 1)}
# the printed pages again with each superscript span (PyMuPDF span flag 1) marked by ^, for section 6: the plain text
# layer reads 3.0 × 10^5 as "3.0 × 105", and a page number 107 is no 10^7
_page_sup = "\n".join("".join(("^" if s["flags"] & 1 and s["text"].strip() else "") + s["text"] for s in l["spans"])
                      for page in _doc for b in text_dict(page)["blocks"] if b["type"] == 0 for l in b["lines"])


def _url_join(m):
    """A URL broken across lines, unless the next line is something else (the next footnote's URL)."""
    if re.match(r"https?:", m.group(2)) or m.group(1).endswith("."):
        return m.group(0)
    # the word the join creates must be one of the output's words (the rest of the URL may break again later)
    a = re.search(r"[a-z0-9]+$", plain(m.group(1)).lower())
    b = re.match(r"[a-z0-9]+", plain(m.group(2)).lower())
    return m.group(1) + m.group(2) if not (a and b) or (a.group(0) + b.group(0)) in vocab else m.group(0)


# PDF route: running headers/footers the layout model found, and table header rows printed again on a continuation
# page (given once in paper.md), are excluded only after independently verifying margin/repeat placement in the PDF
FURNITURE = {"repeated table header": "table header row repeated on a continuation page (listed in the report)"}
FURNITURE_DEFAULT = "page header/footer (layout model; listed in the report)"
furniture_seen = []
pages, excluded = [], Counter()
if running_words:
    excluded["running head/foot repeated in the page margin (listed in the report)"] = running_words
for pno, blocks in enumerate(page_blocks, 1):
    t = _page_raw[pno]
    m_norm = " ".join(re.findall(r"[a-z0-9]+", plain(margin_text[pno]).lower()))
    for fu in (x for x in man.get("furniture", []) if x["page"] == pno):
        clean_fu = re.sub(r"\[\^[^\]]*\]:?\s*", "", fu["text"])
        rx = r"\s*".join(re.escape(w) for w in re.findall(r"\S", clean_fu))
        # Independently verify furniture: headers/footers must sit in the page margin (or be a standalone page number);
        # repeated table headers must actually appear on another page of the PDF.
        fu_toks = re.findall(r"[a-z0-9]+", plain(clean_fu).lower())
        if fu["kind"] == "repeated table header":
            pat = r"(?<![A-Za-z0-9])" + rx + r"(?![A-Za-z0-9])" if rx else ""
            verified = bool(pat) and any(op != pno and re.search(pat, ot) for op, ot in _page_raw.items())
        else:
            verified = bool(re.fullmatch(r"\s*\d{1,4}\s*", clean_fu)) or (bool(fu_toks) and " ".join(fu_toks) in m_norm)
        # whole words only (a footer "7" is not the 7 in "37000"); footers are printed last, headers first
        hits = list(re.finditer(r"(?<![A-Za-z0-9])" + rx + r"(?![A-Za-z0-9])", t)) if (rx and verified) else []
        # A margin page number on its own PyMuPDF line was already stripped above while Docling may merge it
        # into the same page-header/footer text; retry the already margin-verified text without leading/trailing 1-3 digit page number.
        if not hits and verified and fu["kind"] != "repeated table header":
            trimmed = re.sub(r"^(?:\d{1,3}\s+)|(?:\s+\d{1,3})$", "", clean_fu.strip()).strip()
            if trimmed and trimmed != clean_fu.strip() and re.search(r"[A-Za-z]", trimmed):
                rx2 = r"\s*".join(re.escape(w) for w in re.findall(r"\S", trimmed))
                hits = list(re.finditer(r"(?<![A-Za-z0-9])" + rx2 + r"(?![A-Za-z0-9])", t))
        hit = (hits[-1] if fu["kind"] == "page-footer" else hits[0]) if hits else None
        if hit:
            excluded[FURNITURE.get(fu["kind"], FURNITURE_DEFAULT)] += len(re.findall(r"[a-z0-9]+", hit.group(0).lower()))
            t = t[:hit.start()] + " " + t[hit.end():]
        furniture_seen.append((pno, fu["kind"], fu["text"], bool(hit)))
    # URLs and DOIs broken over several lines, including right after "https:" (each pass joins one more line)
    while (t2 := re.sub(r"(https?:(?://)?\S*|\b10\.\d{4,9}/\S*)\n(\S+)", _url_join, t)) != t:
        t = t2
    for m in UNKNOWN_WORD.finditer(t):
        excluded[UNKNOWN_RULE] += len(norm(m.group(0)))
    t = UNKNOWN_WORD.sub(" ", t)
    for name, rx in EXCLUDE:
        for m in re.finditer(rx, t):
            excluded[name] += len(re.findall(r"[a-z0-9]+", m.group(0).lower()))
        t = re.sub(rx, " ", t)
    pages.append(t)
pdf = "\n".join(pages)
pw, pg = [], []
for p, t in enumerate(pages, 1):
    toks = norm(t, vocab)
    pw += toks; pg += [p] * len(toks)
N = 8
gram_pos = defaultdict(list)
for i in range(len(mw) - N + 1):
    gram_pos[tuple(mw[i:i + N])].append(i)
status = [None] * len(pw)
for i in range(len(pw) - N + 1):
    if tuple(pw[i:i + N]) in gram_pos:
        for k in range(i, i + N):
            status[k] = "exact"
# A passage the PDF prints twice matches twice against one copy in paper.md. Where the PDF has more copies of an
# 8-gram than paper.md, a copy keeps its exact status only if it also lines up with its neighbouring words in paper.md;
# the others go through the checks below like any other run (in place, break, objects), so a deleted copy is caught.
pdf_gram_pos = defaultdict(list)
for i in range(len(pw) - N + 1):
    pdf_gram_pos[tuple(pw[i:i + N])].append(i)
surplus = {g for g, ps in pdf_gram_pos.items() if g in gram_pos and len(ps) > len(gram_pos[g])}
md_join = " " + " ".join(mw) + " "
repeat_copies = []                       # (page, passage) copies of a repeated passage that did not line up
repeat_tok = set()                       # their tokens: only an in-place or break window can account for them
_starts = sorted(i for g in surplus for i in pdf_gram_pos[g])
_groups = []
for i in _starts:
    if _groups and i == _groups[-1][1] + 1:
        _groups[-1][1] = i
    else:
        _groups.append([i, i])
for a, b in _groups:
    ctx = " " + " ".join(pw[max(0, a - 4):b + N + 4]) + " "
    if ctx in md_join:
        continue
    for k in range(a, b + N):
        if not any(tuple(pw[s:s + N]) in gram_pos and tuple(pw[s:s + N]) not in surplus
                   for s in range(max(0, k - N + 1), min(k, len(pw) - N) + 1)):
            status[k] = None
            repeat_tok.add(k)
    repeat_copies.append((pg[a], " ".join(pw[a:b + N])))
exact_share = sum(s == "exact" for s in status) / len(pw)
# paper.md words an exact match used for PDF text elsewhere (8-grams printed once in paper.md): an in-place or break
# window for run [i, j) does not offer them, or a figure caption placed between two paragraphs vouches for words
# deleted next to it. Words matched by PDF text in or next to the run stay (math reordered within a derivation).
md_src = defaultdict(list)                  # paper.md token -> PDF starts of the 8-grams that matched it
for g, ps in gram_pos.items():
    if len(ps) == 1 and g in pdf_gram_pos:
        for k in range(ps[0], ps[0] + N):
            md_src[k] += pdf_gram_pos[g]


def free_bag(a, b, i, j):
    return Counter(mw[k] for k in range(max(0, a), min(b, len(mw)))
                   if not md_src.get(k) or any(p + N > i - N and p < j + N for p in md_src[k]))

runs, i = [], 0
while i < len(pw):
    if status[i]:
        i += 1; continue
    j = i
    while j < len(pw) and not status[j]:
        j += 1
    runs.append((i, j)); i = j


# A stacked x_s^p prints in TeX source order: "xp s" (p written first) or "xs p". paper.md uses one
# order, so a window that contains one rendering also accepts the other.
stacked = []
for m in STACKED.finditer(plain(md)):
    b, sub, sup = stack_parts(m)
    stacked.append((Counter(norm(f"{b}{sup} {sub}")), Counter(norm(f"{b}{sub}{sup}"))))


MATHCH = re.compile("[_^{}/=≈∝∼∈ℝℕℤΣ∑∏∫√×·∀∃≤≥≠→←↦∞∂∇⊤⊥\u0302\u0303\u0304\u0305\u0307\u20d7\u0370-\u03ff\U0001d400-\U0001d7ff]")


_line_tok0 = {}
for _k, _l in enumerate(ml):
    _line_tok0.setdefault(_l, _k)


@functools.lru_cache(maxsize=None)
def _word_tokens(li):
    """The paper.md token index at which each whitespace word of evidence line li starts (and one past the last)."""
    words, t0 = md_tok_lines[li].split(), _line_tok0.get(li, 0)
    return [t0 + len(norm(strip_md(" ".join(words[:w])))) for w in range(len(words) + 1)]


def math_groups(a, b, spans=False):
    """The inline math spans in the paper.md lines holding tokens [a, b): runs of words that hold a math character,
    with the one- and two-letter words between them. spans=True: (text, first token, end token) of each."""
    if not mw:
        return
    for li in range(ml[max(0, min(a, len(mw)) - 1)], ml[min(b, len(mw) - 1)] + 1):
        words, at = md_lines[li].split(), _word_tokens(li)
        group, has, w0 = [], False, 0
        for w, ch in enumerate(words + [None]):
            if ch is not None and (MATHCH.search(unicodedata.normalize("NFD", ch)) or len(ch.strip(".,;:()")) <= 2):
                w0 = w if not group else w0
                group.append(ch); has = has or bool(MATHCH.search(unicodedata.normalize("NFD", ch)))
                continue
            if has:
                yield (" ".join(group), at[w0], at[w]) if spans else " ".join(group)
            group, has = [], False


def math_variants(a, b):
    """Other tokenizations of the inline math at paper.md tokens [a, b): the PDF may print a script joined
    (rdmodel), split (w q i) or with no spaces (qiki). Only math spans that reach into [a, b) are added (a span
    of glyphs norm() drops, such as √, counts when it touches it), and without their words outside [a, b): the
    PDF text there matched them, so a word deleted inside cannot be found again in a twin next to it (1/2 Δt
    diffusion, 1/2 Δt settling)."""
    bag = Counter()
    for g, s, e in math_groups(a, b, spans=True):
        if s <= b and e >= a:
            bag += both(g) - Counter(mw[k] for k in range(s, e) if not a <= k < b)
    return bag


SUB_SUP_SWAP = re.compile(r"(_(?:\{[^{}]*\}|[^\W_]))(\^(?:\{[^{}]*\}|[^\W_]))")


def math_glued(a, b):
    """The inline math spans in the paper.md lines holding tokens [a, b), each as one run of letters and digits.
    The PDF splits and glues scripts by their print position (F^s Y_t → "F sYt", P_{Vi} → "PV i"), so a PDF word
    found inside one of these runs is that math, printed with other breaks."""
    # an operator glyph also prints glued to what follows it: √(2 n_s E/m) → "p2 nsE m"
    # stacked limits print superscript before subscript: LSE_{k=0}^{K_d-1} → "lsekd 1 k 0"
    res = []
    for g in math_groups(a, b):
        sw = SUB_SUP_SWAP.sub(r"\2\1", g)
        res.append(["".join(norm(strip_md(g))), "".join(norm(strip_md(sw))),
                    "".join(norm(re.sub(r"[_^{}]", "", cmex_uni(g))))]
                   + ["".join(norm(strip_md(g.replace(sym, gl)))) for sym, gls in CMEX_UNI.items() if sym in g for gl in gls.split()])
    # adjacent token pairs in the window (narrow inter-word space before italic math: "uses K" → "usesk"):
    # tagged as exact-join tuples ("join", a, b) so a substring inside a single word cannot falsely match
    lo, hi = max(0, a), min(len(mw), b)
    for k in range(lo, max(lo, hi - 1)):
        res.append([("join", mw[k], mw[k + 1])])
    return res


CAPTION_LINE = re.compile(r"\*\*(?:Figure|Table) [^*\n]*?\.\*\*")


win_glued = {}               # (i, j) -> math_glued() of the run's in-place window


def local_window(i, j):
    """Output tokens between the 8-grams that bracket PDF run [i, j)."""
    if i < N or j + N > len(pw):
        return None
    lefts = [s + N for s in gram_pos.get(tuple(pw[i - N:i]), [])]
    rights = gram_pos.get(tuple(pw[j:j + N]), [])
    cap = 6 * (j - i) + 600
    best = min(((r - l, l, r) for l in lefts for r in rights if 0 <= r - l <= cap), default=None)
    # in dense math the words next to a run are matched by 8-grams that reach past them, so the 8-gram just
    # before or after the run may not occur in paper.md: take the nearest one within 8 words instead
    if not best and i >= 2 * N and j + 2 * N <= len(pw):
        lefts = next((ls for d in range(N + 1) if (ls := [s + N for s in gram_pos.get(tuple(pw[i - N - d:i - d]), [])])), [])
        rights = next((rs for d in range(N + 1) if (rs := gram_pos.get(tuple(pw[j + d:j + d + N]), []))), [])
        best = min(((r - l, l, r) for l in lefts for r in rights if 0 <= r - l <= cap), default=None)
    if not best:
        return None
    # glued math is read from the window widened by one word: a glyph that norm() drops (√, ∫) leaves an empty
    # window (math_variants takes the spans that touch the window)
    lo, hi = max(0, best[1] - 1), min(len(mw), best[2] + 1)
    win = free_bag(best[1], best[2], i, j) | math_variants(best[1], best[2])
    win_glued[(i, j)] = math_glued(lo, hi)
    # a heading the PDF prints after a float's caption sits before the float in paper.md (and the reverse): when a
    # bracketing 8-gram lies in a caption line, the words just outside that caption belong to the window too
    k = (j - i) + 20
    if best[1] > 0 and CAPTION_LINE.match(md_lines[ml[best[1] - 1]]):
        s = ml.index(ml[best[1] - 1])
        win |= free_bag(s - k, s, i, j)
    if best[2] < len(mw) and CAPTION_LINE.match(md_lines[ml[best[2]]]):
        e = len(ml) - ml[::-1].index(ml[best[2]])
        win |= free_bag(e, e + k, i, j)
    for sup_first, sub_first in stacked:
        if not (sup_first - win):
            win |= win + sub_first
    return win


def split_window(i, j):
    """A run cut by a page, column or footnote break: its words continue the output right after the PDF
    text before it, and/or lead up to the output of the PDF text after it (footnotes sit at the end of
    paper.md). When those two contexts sit next to each other in paper.md, nothing was moved, so the run
    is missing text, not a break: None. Returns the bag of the two short stretches, or None."""
    lefts = [s + N for s in gram_pos.get(tuple(pw[i - N:i]), [])][:5] if i >= N else []
    rights = gram_pos.get(tuple(pw[j:j + N]), [])[:5] if j + N <= len(pw) else []
    cap = 6 * (j - i) + 600
    if any(0 <= r - l <= cap for l in lefts for r in rights) or not (lefts or rights):
        return None
    k = (j - i) + 20
    halves_l = []
    for l in lefts:
        b = free_bag(l, l + k, i, j) | math_variants(l, min(l + k, len(mw)))
        if l > 0 and CAPTION_LINE.match(md_lines[ml[l - 1]]):
            s = ml.index(ml[l - 1])
            b |= free_bag(s - k, s, i, j)
        halves_l.append(b)
    halves_l = halves_l or [Counter()]
    halves_r = []
    for r in rights:
        b = free_bag(r - k, r, i, j) | math_variants(max(0, r - k), r)
        if r < len(mw) and CAPTION_LINE.match(md_lines[ml[r]]):
            e = len(ml) - ml[::-1].index(ml[r])
            b |= free_bag(e, e + k, i, j)
        halves_r.append(b)
    halves_r = halves_r or [Counter()]
    need = Counter(pw[i:j])
    return min((a + b for a in halves_l for b in halves_r), key=lambda bag: sum((need - bag).values()))

def section(start, stops):
    lines = md.split("\n")
    a = next((k for k, l in enumerate(lines) if l.startswith(start)), None)
    if a is None:
        return ""
    # a figure or table ends at the next "**Figure N.**" / "**Table N.**" the assembler writes, not at an agent's
    # "**Figure N: title**" line inside a transcription
    obj = lambda l, s: re.match(r"\*\*(Figure|Table) [^*\n]*?\.\*\*", l) if s in ("**Figure ", "**Table ") else True
    b = next((k for k in range(a + 1, len(lines)) if any(lines[k].startswith(s) and obj(lines[k], s) for s in stops)),
             len(lines))
    return "\n".join(lines[a:b])


# Big operators and wide accents come from the cmex font, whose glyphs extract as letters: the text and display
# sizes of ∑ are "P" and "X", of ∫ "R" and "Z", of √ "p" to "t"; \widehat prints "b"-"d", \widetilde "e"-"g".
# newtx's txex prints ∑ as "Õ"/"Í" and ∏ as "Ö" (plain() makes them O and I).
# Tall extensible \sqrt in cmex10 draws top hook "v", repeated vertical stem "u", and bottom "t"
CMEX_UNI = {"∑": "P X O I", "Σ": "P X O I", "∫": "R Z", "∏": "Q Y O", "Π": "Q Y O", "√": "p q r s t u u u u v", "∮": "H I",
            "⋃": "S", "⋂": "T", "⨄": "U", "⋀": "V", "⋁": "W", "⨆": "F G", "⨁": "L M", "⨂": "N O", "⨀": "J K", "∐": "a"}
CMEX_TEX = {"sum": "P X O I", "int": "R Z", "iint": "R R Z Z", "iiint": "R R R Z Z Z", "prod": "Q Y O",
            "sqrt": "p q r s t u u u u v", "oint": "H I", "bigcup": "S", "bigcap": "T", "bigoplus": "L M",
            "bigotimes": "N O", "bigodot": "J K", "biguplus": "U", "bigwedge": "V", "bigvee": "W", "bigsqcup": "F G",
            "coprod": "a", "widehat": "b c d", "widetilde": "e f g"}


def cmex_uni(t, sep="", lead="", glue=False, size=0):
    t = unicodedata.normalize("NFD", t)
    for acc, glyph in (("\u0302", "bcd"[size]), ("\u0303", "efg"[size])):     # Ĉ_s → "bCs", ỹ_t → "eyt"; wider: "c", "d"
        t = re.sub(r"(\w)" + acc + r"((?:_|\^)(?:\{[^{}]*\}|\w))?",
                   lambda m: lead + glyph + sep + m.group(1) + re.sub(r"[_^{}]", "", m.group(2) or ""), t)
    # an upper limit prints glued to the operator glyph: Σ_{t'=0}^t → "It t'=0" (txex), "Pt" (cmex)
    # (or before it: Σ_{s=1}^S → "SX s=1"), and a radical bottom glyph glues to the first token inside it (√(N...) → "tN")
    if glue:
        t = re.sub(r"([∑Σ∫∏Π])(_(?:\{[^{}]*\}|\w))?\^(\{[^{}]*\}|\w)", lambda m: " " + " ".join(
            g + m.group(3).strip("{}") + " " + m.group(3).strip("{}") + g for g in CMEX_UNI[m.group(1)].split())
            + " " + (m.group(2) or "")[1:].strip("{}") + " ", t)
        t = re.sub(r"√\s*\(?\s*(\w+)", lambda m: " " + " ".join(
            g + m.group(1) for g in ("p", "q", "r", "s", "t")) + " u u u u v " + m.group(1) + " ", t)
    return "".join(f" {CMEX_UNI[c]} " if c in CMEX_UNI else c for c in t)


GREEK_SYMBOL = str.maketrans("αβγδεζηθικλμνξπρστυφχψωϕϵ", "abgdezhqiklmnxprstufcywfe")   # Symbol-font encoding: τ prints "t"


def both(t):
    """Scripts may extract joined (rv) or split (r v), and math prints no spaces (λ_u u_v → λuuv)."""
    flat = re.sub(r"[ \t·]+", "", strip_md(t))
    return (Counter(norm(strip_md(t))) | Counter(norm(t)) | Counter(norm(flat))
            | Counter(norm(re.sub(r"[_^{}]", "", t)))                # QK^T → QKT, as the PDF prints it
            | Counter(norm(strip_md(cmex_uni(t)))) | Counter(norm(re.sub(r"[_^{}\s]", "", cmex_uni(t))))
            | Counter(norm(strip_md(cmex_uni(t, " "))))
            | Counter(norm(strip_md(cmex_uni(t, "", " "))))      # the accent starts a new word: P_sĈ_s → "Ps bCs"
            | Counter(norm(strip_md(cmex_uni(t, " ", " ", size=1)))) | Counter(norm(strip_md(cmex_uni(t, " ", " ", size=2))))
            | Counter(norm(strip_md(cmex_uni(t, glue=True))))
            # a prime prints above the subscript and splits the base from it: a_i′y_1 → "a iy1"
            | Counter(norm(re.sub(r"[_^{}]", "", re.sub(r"(\w)_(\{[^{}]*\}|\w)[′']", r"\1 \2", t))))
            # no spaces except where a stacked script splits off its subscript: N ≈ 12 n_{layer} d_{model}^2 → "12nlayerd2 model"
            # ... or a tall superscript splits off from its base too: A_jK_j^{I_j} → "AjK Ij j"; read with TeX's
            # one-character scripts too (s_L^ss_E is s_L^s s_E → "ss LsE")
            | functools.reduce(operator.or_, (Counter(norm(re.sub(r"[ \t·]+", "", strip_md(x, stack_sep="\x01", stack_lead=lead)).replace("\x01", " ")))
                   for x in (t, re.sub(r"([_^])([^\W_])", r"\1{\2}", t)) for lead in ("", "\x01")))
            # the cmex \Big brackets extract as letters, the closing one glued to its exponent: [x]^{1/2} → "h x i1 2"
            | Counter(norm(strip_md(t.replace("[", " h ").replace("]", " i"))))
            # a coefficient sets apart from the letters it multiplies: (6 N B) → "6 NB"
            | Counter(norm(re.sub(r"(?<![\w.])(\d+(?:\.\d+)?)(?=[A-Za-z])", r"\1 ", flat)))
            # an operator name sets apart from its argument: logC̄ → "log C"
            | Counter(norm(strip_md(opsplit := re.sub(r"(?<![A-Za-z])(log|exp|ln|lim|max|min|sup|inf|det|sin|cos|tan)(?=[^\W\d_])", r"\1 ", t))))
            | Counter(norm(re.sub(r"[_^{}]", "", opsplit)))         # logA_KK_j → "log AKKj"
            # an accented letter sets apart from the letter before it: (C̄Ī) → "C I", and its script from it: C̄^2 → "C 2"
            | Counter(norm(strip_md(accsplit := re.sub(r"(?<=[\w\u0300-\u036f])(?=\w[\u0300-\u036f])", " ",
                                                         unicodedata.normalize("NFD", t)))))
            | Counter(norm(re.sub(r"[_^{}]", " ", accsplit)))
            # a subscript digit inside a formula prints lower and splits it: n_{H₂O} → "nH O"
            | Counter(norm(strip_md(re.sub("[\u2080-\u2089]+", " ", t))))
            | Counter(norm(strip_md(t.translate(GREEK_SYMBOL)))) | Counter(norm(re.sub(r"[ \t·]+", "", strip_md(t.translate(GREEK_SYMBOL))))))


def tex_tokens(tex):
    tex = re.sub(r"\\multi(?:column|row)\{[^}]*\}\{[^}]*\}", " ", tex)  # span and alignment arguments
    # \sqrt{N...} can glue the radical bottom glyph "t" onto the first identifier ("tN")
    cm = re.sub(r"\\sqrt\s*\{\s*([A-Za-z]+)", lambda m: f" p q r s t u u u u v t{m.group(1)} {m.group(1)} ", tex)
    cm = re.sub(r"\\(" + "|".join(sorted(CMEX_TEX, key=len, reverse=True)) + r")(?![A-Za-z])",
                lambda m: " " + CMEX_TEX[m.group(1)] + " ", cm)
    tex = re.sub(r"\\sum\b", " P ", tex)
    cm = re.sub(r"\\(?:left|[bB]igg?l?)\s*\[", " h ", re.sub(r"\\(?:right|[bB]igg?r?)\s*\]", " i", cm))   # \Big brackets: "h", "i"

    def common(x):
        x = re.sub(r"\\ell\b", "l", x)                       # ℓ, which NFKC maps to l
        x = re.sub(r"\\(log|exp|ln|lim|max|min|sup|inf|det|sin|cos|tan)\b", r" \1 ", x)   # operator names print as words
        x = re.sub(r"\{\s*\\(?:rm|it|bf|sf|tt|cal)\b\s*", "{", x)   # z_{\rm max} prints "zmax", not "z max"
        x = re.sub(r"\\(?:[a-zA-Z]+|[,;:!])", " ", x)
        return x.replace("{", "").replace("}", "")
    # scripts kept, so a stacked script prints superscript first: B_eC_{\rm min}^{p_B} → "BeCpB min"
    st = re.sub(r"\\(?:[a-zA-Z]+|[,;:!])", " ", re.sub(r"\{\s*\\(?:rm|it|bf|sf|tt|cal|mathrm)\b\s*", "{", tex))
    while (st2 := re.sub(r"\{\{([^{}]*)\}\}", r"{\1}", st)) != st:
        st = st2
    tex, cm = common(tex), common(cm)
    joined = re.sub(r"(\w)[_^](\w+)", r"\1\2", tex)
    return (Counter(norm(joined)) | Counter(norm(strip_md(st))) | Counter(norm(tex)) | Counter(norm(re.sub(r"\s+", "", joined)))
            | Counter(norm(cm)) | Counter(norm(re.sub(r"\s+", "", re.sub(r"(\w)[_^](\w+)", r"\1\2", cm)))))


objects = defaultdict(list)   # page -> [(kind, name, source bag, output bag)]
# A display's output may split or join words differently from the print (\arg\max renders "arg max", the PDF prints
# "argmax"); a word the display prints is accounted for when it occurs in the display's output with spaces removed.
eq_joined = {}                # id(output bag) -> the display's output as one run of normalized tokens


def eq_output(text):
    bag = both(text)
    sw = SUB_SUP_SWAP.sub(r"\2\1", text)
    eq_joined[id(bag)] = "".join(norm(strip_md(text))) + " " + "".join(norm(strip_md(sw)))
    return bag
def float_page(obj, bag):
    """Labelled floats have an .aux page; otherwise use the PDF page that shares the most words with the object."""
    if obj.get("page"):
        return int(obj["page"])
    return max(range(1, len(pages) + 1), key=lambda k: sum((Counter(norm(pages[k - 1])) & bag).values()))


def split_alnum(t):
    """Letters and digits written as one word (v0, a2) split apart: a figure's own file, its transcription and the
    paper's text layer can each glue or split a letter and its raised or lowered digit differently."""
    return re.sub(r"(?<=[^\W\d_])(?=\d)|(?<=\d)(?=[^\W\d_])", " ", t)


for f in man["figures"]:
    src = Counter()
    drawn = [f"{f['id']}.pdf"] if f.get("drawn_in_tex") and f.get("id") and not f.get("sources") else []
    for s in (f.get("sources") or ([f["source_file"]] if f.get("source_file") else [])) + drawn:
        cj = P / "work/charts" / f"{pathlib.Path(s).stem}.json"
        if cj.exists():
            ct = " ".join(b["text"] + " " + b.get("text_marked", "") for b in json.loads(cj.read_text())["text_blocks"])
            src += Counter(norm(ct)) | Counter(norm(ct, vocab=True)) | Counter(norm(split_alnum(ct)))
    if f.get("pgfplots"):
        pj = json.dumps(f["pgfplots"], ensure_ascii=False)
        src += tex_tokens(pj) | Counter(norm(pj))
        # pgfplots prints tick labels with a thousands separator: 1000 -> "1,000"
        src += Counter(norm(" ".join(f"{int(n):,}" for n in re.findall(r"(?<![\d.])\d{4,}(?![\d.])", pj))))
    title = f"Figure {f['number']}" if f["number"] else "Figure (unnumbered)"
    src += tex_tokens(f"{title}: " + f["caption"]) + Counter(norm(f.get("source_text", "")))
    out = section(f"**{title}.**", ["## ", "**Figure ", "**Table "])
    fj = O / "figures" / f"{f.get('id', 'fig' + str(f['number']))}.json"
    out += fj.read_text() if fj.exists() else ""
    # ... and a script printed apart from its base (10^5 drawn as "10" and a raised "5")
    out_bag = (Counter(norm(strip_md(out))) | Counter(norm(split_alnum(strip_md(out))))
               | Counter(norm(re.sub(r"[_^]", " ", out))))
    if out_bag["figure"]:          # revtex and others print the label as "FIG. 1"
        src["fig"] += 1; out_bag["fig"] += 1
    objects[float_page(f, src)].append(("figure", title, src, out_bag))
# paper.md words that an exact 8-gram of PDF text covers
md_cov = [False] * len(mw)
for _s in range(len(mw) - N + 1):
    if tuple(mw[_s:_s + N]) in pdf_gram_pos:
        for _k in range(_s, _s + N):
            md_cov[_k] = True


def section_tokens(start, stops):
    """The paper.md tokens of the section that section() returns, as indices into mw."""
    a = next((k for k, l in enumerate(md_lines) if l.startswith(start)), None)
    if a is None:
        return range(0)
    b = next((k for k in range(a + 1, len(md_lines)) if any(md_lines[k].startswith(s) and
              (s not in ("**Figure ", "**Table ") or re.match(r"\*\*(Figure|Table) [^*\n]*?\.\*\*", md_lines[k]))
              for s in stops)), len(md_lines))
    return range(bisect.bisect_left(ml, a), bisect.bisect_left(ml, b))


for t in man["tables"]:
    title = (f"Table {t['number']}" + (f", part {t['part']}" if t.get("part") else "")) if t["number"] else "Table (unnumbered)"
    # paper.md's own table, not the CSV (a row deleted from paper.md is still in the CSV), and only its words that no
    # exact 8-gram covers, each credited once: the copy of a number in the next row cannot stand in for a deleted cell
    out = Counter(mw[k] for k in section_tokens(f"**{title}.**", ["## ", "**Figure ", "**Table ", "*Data:"]) if not md_cov[k])
    src = (tex_tokens(t.get("tabular", "")) + tex_tokens(f"{title}: " + t.get("caption", ""))
           + Counter(norm(t.get("source_text", ""))))
    for tpg in ([int(p) for p in t["pages"]] if t.get("pages") else [float_page(t, src)]):   # PDF route: continued tables
        objects[tpg].append(("table", title, src, out))
eq_blocks = re.findall(r"```text\n(.*?)```", md, re.S)
header = md[:md.find("\n## ")]
if man.get("route") == "pdf":
    front_bag = Counter(norm(man["title_block"].get("source_text", "")))
else:
    tex_src = (P / "raw/src" / man.get("main_tex", "main.tex")).read_text()
    front_bag = tex_tokens(tex_src[tex_src.find("\\title"):tex_src.find("\\maketitle")])
    if man["title_block"].get("keywords"):      # the class prints the label ("Key words." or "Keywords:")
        front_bag += Counter(norm("key words keywords"))
    if man["title_block"].get("correspondingauthor") or any(
            "corresponding" in t.lower() for t in (man["title_block"].get("thanks") or ())):
        front_bag += Counter(norm("corresponding author s"))
    from views import venue_lines as _venue_lines
    _vl = _venue_lines(PDF)
    if _vl:
        front_bag += Counter(norm(" ".join(_vl)))
objects[1].append(("front matter", "title block", front_bag, Counter(norm(strip_md(header)))))
# PDF route: the reference list is an object too (an OCR layer can store a list's labels as one column block)
ref_part = O / "parts/references.md"
if man.get("references_source"):
    # The list's words in paper.md are body text too, matched in place where they can be. Only the ones no exact
    # 8-gram covers are left for this object, and every credit uses them up: the surviving copy of a journal name
    # printed in two entries cannot stand in for the deleted one.
    _rl = ref_part.read_text().strip("\n").split("\n") if ref_part.exists() else []
    _r0 = next((k for k, l in enumerate(md_lines) if _rl and l == _rl[0]), None)
    _rlines = set(range(_r0, _r0 + len(_rl))) if _r0 is not None else set(range(len(md_lines)))
    ref_out = Counter(mw[k] for k in range(len(mw)) if ml[k] in _rlines and not md_cov[k])
    for rpg, rtext in man["references_source"].items():
        objects[int(rpg)].append(("references", "reference list", Counter(norm(rtext)), ref_out))
# \underbrace/\overbrace draw their brace with cmex pieces, and the middle piece extracts as the letter "z"
brace_glyphs = Counter()   # page -> stray "z" tokens its displays print
BRACE = re.compile(r"\\(?:under|over)brace\b")
for e in man["equations"]:
    lab = man.get("labels", {}).get(e.get("label") or "", {}) or ({"page": e["page"]} if e.get("page") else {})
    # PDF route: the source of a display is the glyphs the PDF prints for it
    nums = [re.escape(n) for n in (e.get("numbers") or ([e["number"]] if e["number"] else []))]
    if not nums:  # unnumbered display: no tag to find, so use the page that shares the most words with it
        hm = re.search(r"(?m)^\*\*Unnumbered equation \(" + e["id"] + r"\)[^\n]*\n+```text\n(.*?)```", md, re.S)
        block = hm.group(1) if hm else ""
        bag = tex_tokens(e["latex"]) if e.get("latex") else both(e.get("glyphs", ""))
        if block and bag:
            objects[float_page({}, bag)].append(("equation", "unnumbered equation", bag, eq_output(block)))
            brace_glyphs[float_page({}, bag)] += len(BRACE.findall(e.get("latex") or ""))
        continue
    tag = "(?:" + "|".join(nums) + ")"
    # unlabeled equations have no .aux page: use the pages that print their "(N)" tag
    eq_pages = sorted({int(lab["page"])} if lab.get("page") else
                      {k for k, t in enumerate(pages, 1) if re.search(rf"(?m)^\({tag}\)$", t)})
    eq_out = eq_output("\n".join(b for b in eq_blocks if re.search(rf"\({tag}\)\s*$", b, re.M)))
    for pgno in eq_pages:
        tagged = " " + " ".join(f"({n})" for n in (e.get("numbers") or [e["number"]]))
        esrc = tex_tokens(e["latex"] + tagged) if e.get("latex") else both(e.get("glyphs", "") + tagged)
        objects[pgno].append(("equation", f"Eq. {e['number']}", esrc, eq_out))
    if eq_pages:
        brace_glyphs[eq_pages[0]] += len(BRACE.findall(e.get("latex") or ""))

# Body paragraphs: blocks of 2+ lines, mostly in the body font size, at least 30% of the page wide. A run found there
# with its neighbouring words is prose the PDF prints in a paragraph: a figure or table cannot account for it.
_sizes = Counter()
_dict_pages = [text_dict(page)["blocks"] for page in _doc]
for _bl in _dict_pages:
    for b in _bl:
        if b["type"] == 0:
            for l in b["lines"]:
                for s in l["spans"]:
                    _sizes[round(s["size"], 1)] += len(s["text"].strip())
BODY_SIZE = _sizes.most_common(1)[0][0] if _sizes else 0
prose_text = {}
for pno, _bl in enumerate(_dict_pages, 1):
    W_ = _doc[pno - 1].rect.width
    chunks = []
    for bi, b in enumerate(_bl):
        if b["type"] != 0 or len(b["lines"]) < 2 or b["bbox"][2] - b["bbox"][0] < 0.3 * W_:
            continue
        spans = [s for l in b["lines"] for s in l["spans"]]
        n_all = sum(len(s["text"].strip()) for s in spans)
        if n_all and sum(len(s["text"].strip()) for s in spans if abs(s["size"] - BODY_SIZE) <= 0.3) >= 0.8 * n_all:
            # without the marks dropped from the PDF text, so the paragraph reads like the run it is checked against
            chunks.append(" ".join(norm("\n".join(
                join_spans([s for k, s in enumerate(l["spans"]) if (bi, li, k) not in _marks.get(pno - 1, ())])
                for li, l in enumerate(b["lines"])), vocab)))
    prose_text[pno] = " " + " | ".join(chunks) + " "


def in_prose(i, j):
    """The run and the 3 words before or after it sit in one body paragraph (a run at a paragraph's start or end has
    context on one side only)."""
    t = prose_text.get(pg[i], "")
    return f" {' '.join(pw[max(0, i - 3):j])} " in t or f" {' '.join(pw[i:j + 3])} " in t


# Lines B's own reading of the PDF places in an object other than a figure's contents:
# - the caption of a float: a line that starts with a label (Figure 3:, Fig. 3., TABLE II.; or a bold label with no
#   punctuation), through the end of its block;
# - a numbered heading: the leading lines of a block, all set bold or larger than the body and none smaller (or in
#   small capitals with larger initials), that read as a section number and a capitalised title of at most 15 words
#   (the number and title can be separate lines);
# - a footnote: a line that starts with a note mark (pdftext.footnote_marks) whose text is set smaller than the body,
#   and reads as words (two or more), when the same mark is printed raised elsewhere on the page, and its following
#   lines in that size;
# - a body paragraph: the blocks prose_text reads as body text (2+ lines, 30% of the page wide, 80% of the characters
#   at the body size) whose lines hold 5+ words on average. in_prose refuses a run with its neighbouring words in one; this tag also covers a run that is a
#   whole paragraph, which has no neighbouring words inside it.
# Each PDF word is tagged by aligning the page's lines, read from text_dict, with the page's words. Only the PDF is read
# here, never the manifest, paper.md or a crop: a figure credits a word only when this reading does not place it
# elsewhere, so a crop that grows over another float's caption, a heading or a footnote earns nothing for it.
import difflib
FLOAT_LABEL = re.compile(r"\s*(?P<pre>Supplementary\s+|Extended\s+Data\s+)?(?P<kind>Figure|Fig\.?|FIG\.?|Table|TABLE|Tab\.?)"
                         r"\s*(?P<num>[A-Z]?\d+(?:\.\d+)*[a-z]?|[IVXLC]+)(?:\s*(?P<punct>[:.|])|\s|$)")
HEADING_NUM = re.compile(r"\s*(?:\d{1,2}(?:\.\d{1,2}){0,3}\.?|[A-H](?:\.\d{1,2}){1,3}\.?|[IVX]{1,5}\.|[A-H]\.)\s+[A-Z]")


def _text_spans(l):
    return [s for s in l["spans"] if s["text"].strip()]


def _caption_tag(l):
    spans = _text_spans(l)
    m = FLOAT_LABEL.match(join_spans(l["spans"])) if spans else None
    # punctuation after the number, a label set bold (Fig. 1 followed by the caption's words), or the label alone on its line
    if m and (m["punct"] or spans[0]["flags"] & 16 or not join_spans(l["spans"])[m.end():].strip()):
        # Supplementary Figure 1 is not Figure 1 (a supplementary number already written S1 stays S1)
        num = ("S" if m["pre"] and m["num"][0].isdigit() else "") + m["num"]
        return ("caption", "figure" if m["kind"][0] in "Ff" else "table", num)
    return None


def _heading_lines(b):
    """How many leading lines of block b form a numbered heading (0 if none)."""
    n = 0
    for l in b["lines"]:
        sp = _text_spans(l)
        letters = re.sub(r"[^A-Za-z]", "", "".join(s["text"] for s in sp))
        styled = sp and all((s["flags"] & 16 or s["size"] >= BODY_SIZE + 0.5) and s["size"] >= BODY_SIZE - 0.3 for s in sp)
        # small capitals: capital letters only, the first of each word larger than the body (I + NTRODUCTION)
        small_caps = (sp and letters and letters.isupper() and max(s["size"] for s in sp) >= BODY_SIZE + 0.5
                      and min(s["size"] for s in sp) >= 0.85 * BODY_SIZE)
        if not (styled or small_caps):
            break
        n += 1
    while n:
        txt = " ".join(join_spans(l["spans"]) for l in b["lines"][:n])
        if HEADING_NUM.match(txt) and len(txt.split()) <= 15:
            return n
        n -= 1
    return 0


def _page_width(pno):
    # must switch to page_size(_tds[pno - 1])[0] when the text dicts carry the unrotated page size, so a rotated page
    # agrees with text coordinates (as prose_text's width does)
    return _doc[pno - 1].rect.width


def _body_block(b, width):
    """The block is one prose_text reads as a body paragraph, and its lines read as running text (5+ words a line on
    average): on a page that is mostly a chart, the chart's font is the commonest size, and a column of tick or legend
    labels is a block of short lines in it."""
    if len(b["lines"]) < 2 or b["bbox"][2] - b["bbox"][0] < 0.3 * width:
        return False
    if sum(len(join_spans(l["spans"]).split()) for l in b["lines"]) < 5 * len(b["lines"]):
        return False
    spans = [s for l in b["lines"] for s in l["spans"]]
    n_all = sum(len(s["text"].strip()) for s in spans)
    return bool(n_all) and sum(len(s["text"].strip()) for s in spans if abs(s["size"] - BODY_SIZE) <= 0.3) >= 0.8 * n_all


def _small(l):
    sp = _text_spans(l)
    return bool(sp) and all(s["size"] <= BODY_SIZE - 0.5 for s in sp)


placed = {}    # PDF word index -> ("caption", kind, number) | ("heading",) | ("footnote",) | ("body",)
_pg_span = {}
for _k, _p in enumerate(pg):
    _pg_span[_p] = (_pg_span.get(_p, (_k,))[0], _k + 1)
for pno, _bl in enumerate(_dict_pages, 1):
    if pno not in _pg_span:
        continue
    pm = _marks.get(pno - 1, set())
    raised_here = {_bl[bi]["lines"][li]["spans"][k]["text"].strip() for bi, li, k in pm if k > 0}
    seg_toks, seg_tags = [], []
    for bi, b in enumerate(_bl):
        if b["type"] != 0:
            continue
        nh = _heading_lines(b)
        body = _body_block(b, _page_width(pno))
        segs, held = [], None        # [tag, lines]: consecutive lines with one tag
        for li, l in enumerate(b["lines"]):
            if (pno - 1, bi, li) in RUNNING:
                continue
            sp = l["spans"]
            note = ((bi, li, 0) in pm and len(_text_spans(l)) > 1 and sp[0]["text"].strip() in raised_here
                    and all(s["size"] <= BODY_SIZE - 0.5 for s in _text_spans(l)[1:])
                    and len(re.findall(r"[A-Za-z]{2,}", join_spans(sp[1:]))) >= 2)
            if (cap := _caption_tag(l)):
                held = cap
            elif note:
                held = ("footnote",)
            elif held == ("footnote",) and not _small(l):
                held = None
            tag = held or (("heading",) if li < nh else ("body",) if body else None)
            txt = join_spans([s for k, s in enumerate(sp) if (bi, li, k) not in pm])
            if segs and segs[-1][0] == tag:
                segs[-1][1].append(txt)
            else:
                segs.append([tag, [txt]])
        for tag, lines in segs:
            toks = norm("\n".join(lines), vocab)
            seg_toks += toks; seg_tags += [tag] * len(toks)
    a0, a1 = _pg_span[pno]
    for blk in difflib.SequenceMatcher(None, seg_toks, pw[a0:a1], autojunk=False).get_matching_blocks():
        for d in range(blk.size):
            if seg_tags[blk.a + d]:
                placed[a0 + blk.b + d] = seg_tags[blk.a + d]


def placed_elsewhere(k, kind, number):
    """B's reading puts PDF word k in an object other than this float (its own caption is its own)."""
    tag = placed.get(k)
    return tag is not None and not (tag[0] == "caption" and tag[1] == kind and tag[2] == str(number))

# A footnote shorter than an 8-gram (a bare URL) cannot match exactly, and it sits at the end of paper.md, far from
# its PDF neighbours: a run that is exactly one such footnote's words is that footnote, moved by the break.
short_notes = Counter(tuple(t) for l in md_lines if re.match(r"\[\^[^\]]+\]:", l)
                      for t in [norm(strip_md(l))] if 0 < len(t) < N)
unaccounted = []
for i, j in runs:
    need = Counter(pw[i:j])
    if short_notes[tuple(pw[i:j])] > 0:
        short_notes[tuple(pw[i:j])] -= 1
        for k in range(i, j):
            status[k] = "break"
        continue
    win = local_window(i, j)
    if win is not None and not (need - win):
        for k in range(i, j):
            status[k] = "reordered"
        continue
    brk = split_window(i, j)
    if brk is not None and not (need - brk):
        for k in range(i, j):
            status[k] = "break"
        continue
    left = Counter(need)
    credit = Counter()
    prose_run = in_prose(i, j)
    # a copy of a repeated passage whose other copy matched: the reference list's bag would count the surviving copy's
    # words a second time (figures legitimately print a sentence or the title again, so they keep their credit)
    repeat_run = any(k in repeat_tok for k in range(i, j))
    fig_used = Counter()          # the run's words figures have credited so far
    for kind, name, src, out in objects.get(pg[i], []) + (objects.get(pg[j - 1], []) if pg[j - 1] != pg[i] else []):
        if (prose_run and kind in ("figure", "table", "equation")) or (repeat_run and kind == "references"):
            continue
        joined = eq_joined.get(id(out), "")
        # a figure repeats labels across panels (shared axes, the same sentence in each panel) and a transcription
        # gives them once, so a figure word needs to be present, not present as often as printed
        have = (lambda w: src[w] if out[w] else 0) if kind == "figure" else \
            (lambda w: max(out[w], joined.count(w) if joined else 0))
        # a figure credits only the run's words B's reading of the PDF does not place in another object
        cap = (Counter(pw[k] for k in range(i, j) if not placed_elsewhere(k, "figure", name.split()[-1])) - fig_used
               if kind == "figure" else left)
        take = Counter({w: min(c, src[w], have(w), cap[w]) for w, c in left.items() if min(c, src[w], have(w), cap[w]) > 0})
        if kind == "figure":
            fig_used += take
        credit[kind] += sum(take.values())
        left -= take
        # an object prints each word as often as its source says, and no more: runs on its page share that budget,
        # so a deleted body passage cannot borrow words the figure or table prints
        for w, c in take.items():
            src[w] -= c
            if kind in ("references", "table"):
                out[w] -= c
    for p in dict.fromkeys((pg[i], pg[j - 1])):
        take = min(left["z"], brace_glyphs[p])
        if take > 0:
            credit["brace glyph"] += take; left["z"] -= take; brace_glyphs[p] -= take
    left = +left
    for kind, bag in (("reordered", win), ("break", brk)):
        if bag is not None:
            take = left & bag
            credit[kind] += sum(take.values())
            left -= take
    # a math word glued or split differently from the window's inline math; each occurrence credits once, and the
    # run's words already credited use up their own occurrence first (ipvi credited leaves no "pv" inside it)
    def _glued_match(w, v):
        if isinstance(v, tuple):
            _, lhs, rhs = v
            if not lhs or not rhs:
                return False
            joined = lhs + rhs
            # Must span the boundary between lhs and rhs (not sit wholly inside lhs or wholly inside rhs)
            pos = joined.find(w)
            return pos != -1 and pos < len(lhs) < pos + len(w)
        return w in v

    def _glued_consume(w, v):
        if isinstance(v, tuple):
            return ("join", "", "")
        return v.replace(w, " ", 1)

    glued = [list(g) for g in win_glued.get((i, j), [])]
    for w, c in (need - left).items():
        for _ in range(c if len(w) >= 2 else 0):
            k = next((n for n, g in enumerate(glued) if any(_glued_match(w, v) for v in g)), None)
            if k is None:
                break
            glued[k] = [_glued_consume(w, v) for v in glued[k]]
    for w in list(left):
        while left[w] > 0 and len(w) >= 2 and not w.isdigit():
            k = next((n for n, g in enumerate(glued) if any(_glued_match(w, v) for v in g)), None)
            if k is None:
                break
            glued[k] = [_glued_consume(w, v) for v in glued[k]]
            credit["reordered"] += 1
            left[w] -= 1
    # PDF font kerning can split one CamelCase/compound word into two adjacent tokens (e.g. "ProofWidgets" -> "Proof Widgets")
    if win is not None and left:
        win_rem = Counter(win)
        k_idx = i
        while k_idx + 1 < j:
            a, b = pw[k_idx], pw[k_idx + 1]
            if left[a] > 0 and left[b] > 0 and len(a) >= 2 and len(b) >= 2 and not a.isdigit() and not b.isdigit():
                joined_ab = a + b
                if win_rem[joined_ab] > 0:
                    win_rem[joined_ab] -= 1
                    left[a] -= 1
                    left[b] -= 1
                    credit["reordered"] += 2
                    k_idx += 2
                    continue
            k_idx += 1
    left = +left
    # assign statuses token by token, in the order the credits were earned
    pool = [k for k, n in credit.items() for _ in range(n)]
    rest = Counter(left)
    for k in range(i, j):
        if rest[pw[k]] > 0:
            rest[pw[k]] -= 1; status[k] = None
        else:
            status[k] = pool.pop(0) if pool else "reordered"
    if left:
        diag = ("in-place window: " + ("found" if win is not None else "none (no bracketing 8-grams within reach)")
                + "; objects on page: " + (", ".join(n for _, n, _, _ in objects.get(pg[i], [])) or "none"))
        unaccounted.append((pg[i], " ".join(pw[i:j]), dict(left), " ".join(pw[max(0, i - 8):i]), " ".join(pw[j:j + 8]), diag))

tot = len(pw) + sum(excluded.values())
cnt = Counter(s or "unaccounted" for s in status)
labels_ = [("exact", "exact 8-gram match"), ("reordered", "same words, reordered in place"),
           ("break", "same words, split at a page, column or footnote break"),
           ("brace glyph", "\\underbrace/\\overbrace pieces, which extract as \"z\""),
           ("figure", "figure text → transcription / figure JSON"), ("table", "table text → Markdown table"),
           ("equation", "equation glyphs → equation block"), ("front matter", "title block → header"),
           ("unaccounted", "unaccounted")]
acc = (tot - cnt["unaccounted"]) / tot
report += ["## 1. Text accounting", "",
           f"- PDF words: {tot} (of which {sum(excluded.values())} excluded by rule); paper.md words used as evidence: {len(mw)} "
           "(overview, figure transcriptions, extraction explanations and extraction notes not counted)",
           f"- Footnote/affiliation marks dropped from the PDF text before matching: {n_marks} (raised digits/symbols in "
           "the text font, note numbers that start footnote lines, and raised note letters); paper.md's `[^N]` marks are dropped too",
           f"- Words hyphenated across a column, page or footnote break, joined: {len(split_joins)}"
           + (f" ({'; '.join(split_joins)})" if split_joins else ""),
           f"- Passages the PDF prints more often than paper.md holds them: {len(repeat_copies)} cop"
           f"{'y' if len(repeat_copies) == 1 else 'ies'} not lined up with their neighbouring words, checked like any other run",
           f"- Exact 8-gram coverage (strictest view): **{exact_share:.2%}**",
           f"- Accounted for: **{acc:.2%}**", "", "| Status | Words | Share |", "|---|---:|---:|"]
for key, lab in labels_:
    report.append(f"| {lab} | {cnt[key]} | {cnt[key] / tot:.2%} |")
for name, n in excluded.items():
    report.append(f"| excluded: {name} | {n} | {n / tot:.2%} |")


def unreadable_type0_fonts(doc):
    """Type0 fonts in the graded PDF whose glyphs glyphs.py cannot check: (report lines, failures). A Type0 font's
    DescendantFonts must be a one-element array holding its CIDFont dictionary, in place or by reference (ISO 32000-1,
    Table 121); glyphs.py reads both. With anything else, which glyph a code draws is unknown, and a glyph the text
    layer maps to no character extracts as a control code, a private-use character or the code's own letter. paper.md
    is built from that same text layer, so the text accounting cannot see it, and the run fails instead. The PDF is
    read here, with MuPDF's own object API; glyph_repair.fonts_unchecked, which the harness writes, is not."""
    mu, pdf, bad = pymupdf.mupdf, pymupdf.mupdf.pdf_specifics(doc.this), {}
    for page in doc:
        for xref, _, typ, base, *_ in page.get_fonts(full=True):
            if typ != "Type0" or xref in bad:
                continue
            arr = mu.pdf_dict_gets(mu.pdf_load_object(pdf, xref), "DescendantFonts")
            cid = mu.pdf_array_get(arr, 0) if mu.pdf_is_array(arr) and mu.pdf_array_len(arr) == 1 else None
            if cid is None or not mu.pdf_is_dict(cid) or \
                    mu.pdf_to_name(mu.pdf_dict_gets(cid, "Subtype")) not in ("CIDFontType0", "CIDFontType2"):
                bad[xref] = re.sub(r"[^A-Za-z0-9+._-]", "_", re.sub(r"^[A-Z]{6}\+", "", str(base)))[:48]
    lines = [f"- glyph check cannot read font {x} ({name}): its DescendantFonts is not one CIDFont. Glyphs it draws "
             f"that the text layer maps to no character are not found or counted." for x, name in sorted(bad.items())]
    return lines, ["fonts not checked for unmapped glyphs"] if lines else []

if man.get("route") == "pdf":
    _fb = P / "work/tex_fallback.json"
    if _fb.exists():
        _fbd = json.loads(_fb.read_text())
        why = f"automatic PDF-route fallback after {_fbd.get('stage', 'TeX build')} failed (see {_fbd.get('log', 'build/l1.log')})"
    else:
        why = "no TeX source" if (P / "raw/no_tex_source").exists() else "PAPER_ROUTE=pdf"
    head = [f"Route: PDF text layer ({why}). {('Text layer: ' + man['ocr'] + '. ') if man.get('ocr') else ''}"
            f"Equation LaTeX engine: {man.get('equation_engine')}."]
    gr = man.get("glyph_repair") or {}
    if gr.get("unmapped"):
        head.append(f"Text layer: `work/text.pdf`, the PDF with characters added for {gr['unmapped']} glyphs its text layer "
                    f"maps to none ({gr['labelled_exact']} by exact outline match with a full copy of the font, "
                    f"{gr['labelled_agent']} from agent/glyphs.json, {gr['unknown']} unknown and shown as ⍰); every count "
                    f"below is against that text.")
        head += [f"- glyph label error: {p}" for p in gr.get("problems", [])]
        head += [f"- glyph label warning (shape suggestion disagrees; not a failure): {w}" for w in gr.get("warnings", [])]
        if gr.get("engine_read"):
            head.append(f"- checked equation proposals read {gr['engine_read']} of these glyphs (`work/glyphs/engine_labels.json`; "
                        f"{gr['engine_read_unknown']} still unknown); disagreements with their labels: {len(gr.get('engine_warnings', []))}")
        head += [f"- glyph label warning (checked proposal reads another character; not a failure): {w}"
                 for w in gr.get("engine_warnings", [])]
        if gr.get("ocr_shape_read"):
            head.append(f"- OCR and the shape match agree on {gr['ocr_shape_read']} of these glyphs (`ocr_shape` in "
                        f"`work/glyphs/unmapped.json`; {gr.get('ocr_shape_read_unknown', 0)} still unknown); disagreements "
                        f"with their labels: {len(gr.get('ocr_warnings', []))}")
        if gr.get("labelled_agent"):
            head.append(f"- agent labels that agree with a machine reading made without the agent (proposal, or OCR + shape): "
                        f"{gr.get('agent_checked', 0)} of {gr['labelled_agent']}")
        head += [f"- glyph label warning (OCR and the shape match read another character; not a failure): {w}"
                 for w in gr.get("ocr_warnings", [])]
        if gr.get("problems"):
            failures.append("glyph labels")
    _lines, _fails = unreadable_type0_fonts(_doc)
    head += _lines
    failures += _fails
    report[2:2] = head + [""]
if furniture_seen:
    report += ["", f"Page headers/footers and repeated table headers excluded ({len(furniture_seen)}; text as printed, "
                   f"NOT FOUND = not excluded):", ""]
    report += [f"- p{p} ({k}): `{t[:120]}`" + ("" if ok else " NOT FOUND") for p, k, t, ok in furniture_seen]
if RUNNING:
    report += ["", f"Running heads/feet excluded ({len(RUNNING)} lines; margin text repeated on several pages):", ""]
    report += [f"- p{p + 1}: `{t[:120]}`" for (p, _, _), t in sorted(RUNNING.items())][:12]
    if len(RUNNING) > 12:
        report.append(f"- … {len(RUNNING) - 12} more")
report += ["", f"Unaccounted runs ({len(unaccounted)}):", ""]
for p, run, left, before, after, diag in unaccounted:
    report.append(f"- p{p}: …{before} **`{run[:300]}`** {after}… — missing: {left} ({diag})")
if unaccounted:
    failures.append("unaccounted text")

# ---------- 1b. symmetric body-prose precision (output -> PDF) ----------
_BOILER_RE = re.compile(
    r"^(?:\*?(?:Images?|Data|Printed label|Crop of the printed display|Merged cells|Code|Source|Table notes?):|"
    r"\*?The transcription below was written during extraction|"
    r"Text printed inside the figure, machine-extracted|"
    r"\*?\(verbatim from the paper\)|"
    r"\*\*(?:Figure|Table|Eq\.|Unnumbered equation)\b)"
)
_NEG_WORDS = {"not", "never", "no", "none", "neither", "nor", "without", "cannot", "false", "incorrect", "untrue"}
_prose_line = []
_in_code = _in_refs = _past_hdr = False
for _ln in md_lines:
    _s = _ln.strip()
    if _s.startswith("```"):
        _in_code = not _in_code
        _prose_line.append(False)
        continue
    if _s.startswith("## "):
        _past_hdr = True
        if re.match(r"^##\s+(?:References|Bibliography)\b", _s, re.I):
            _in_refs = True
        _prose_line.append(False)
        continue
    _prose_line.append(
        _past_hdr and not _in_code and not _in_refs and bool(_s)
        and not _s.startswith(("#", "|", ">", "![", "[^", "---"))
        and not _BOILER_RE.match(_s)
    )
_pw_vocab = set(pw)
_prose_toks = [k for k in range(len(mw)) if _prose_line[ml[k]]]
_prose_exact = sum(1 for k in _prose_toks if md_cov[k])
_prose_prec = (_prose_exact / len(_prose_toks)) if _prose_toks else 1.0
inserted_runs = []
_k = 0
while _k < len(mw):
    if md_cov[_k] or not _prose_line[ml[_k]]:
        _k += 1
        continue
    _j = _k
    while _j < len(mw) and not md_cov[_j] and _prose_line[ml[_j]] and ml[_j] == ml[_k]:
        _j += 1
    # Case 1: intra-paragraph extra words between bracketing exact 8-grams
    if _k >= N and _j + N <= len(mw) and ml[_k - 1] == ml[_k] and ml[_j] == ml[_k]:
        ls = [s + N for s in pdf_gram_pos.get(tuple(mw[_k - N:_k]), [])]
        rs = pdf_gram_pos.get(tuple(mw[_j:_j + N]), [])
        cap = 6 * (_j - _k) + 300
        best = min(((r - l, l, r) for l in ls for r in rs if 0 <= r - l <= cap), default=None)
        if best:
            _, l, r = best
            p_bag = Counter(pw[l:r])
            m_bag = Counter(mw[_k:_j])
            glued_p = "".join(pw[max(0, l - 2):min(len(pw), r + 2)])
            extra = {w: c for w, c in (m_bag - p_bag).items() if w.isalpha() and len(w) >= 2 and w not in glued_p}
            # Ignore pure author-year citation formatting differences when the window in PDF was empty (e.g. split cite)
            has_neg = any(w in _NEG_WORDS for w in extra)
            extra_words = [w for w in mw[_k:_j] if w in extra]
            if has_neg or (len(extra_words) >= 3 and not (len(extra) <= 3 and "et" in extra and "al" in extra)):
                inserted_runs.append((ml[_k] + 1, dict(extra), " ".join(mw[_k:_j])[:120]))
    _k = _j
# Case 2: whole inserted/hallucinated prose paragraphs (>= 8 alphabetic words with < 50% present in PDF)
for _li, _ln in enumerate(md_lines):
    if not _prose_line[_li]:
        continue
    _toks = [w for w in norm(strip_md(_ln)) if w.isalpha() and len(w) >= 3]
    if len(_toks) >= 8:
        _hit = sum(1 for w in _toks if w in _pw_vocab)
        if _hit / len(_toks) < 0.5:
            inserted_runs.append((_li + 1, {"ungrounded_paragraph": f"{_hit}/{len(_toks)} words in PDF"}, _ln.strip()[:120]))

report += ["", f"- Body-prose exact 8-gram precision (output -> PDF): **{_prose_prec:.2%}** ({_prose_exact}/{len(_prose_toks)} prose tokens); ungrounded inserted runs: {len(inserted_runs)}"]
for _lnno, _ex, _snip in inserted_runs[:20]:
    report.append(f"  - L{_lnno}: `{_snip}` — extra: {_ex}")
if inserted_runs:
    failures.append("inserted/ungrounded text")

# ---------- 2. numbers ----------
report += ["", "## 2. Numbers", ""]
pdf_n = unicodedata.normalize("NFKC", pdf)
pdf_nums = Counter(re.findall(r"\d+(?:\.\d+)?", pdf_n))
out_n = unicodedata.normalize("NFKC", md + sidecars)     # both sides: superscript digits (10⁻¹³⁵) are digits
_joined = re.sub(r"(\d)\^\{?(\d+)", r"\1\2", out_n)        # 10^{18} prints as 1018
md_nums = set(re.findall(r"\d+(?:\.\d+)?", out_n)) | set(re.findall(r"\d+", out_n)) | set(re.findall(r"\d+", _joined))
miss = sorted((n for n in pdf_nums if n not in md_nums), key=lambda s: (len(s), s))
# Signed negative numbers: flipping -12.5 to +12.5 must be caught even though "12.5" is in md_nums
_neg_rx = re.compile(r"(?:^|[\s(\[=<>≤≥≈~±,;:])([-−]\d+(?:\.\d+)?)")
pdf_negs = {n for m in _neg_rx.finditer(pdf_n) if float(n := m.group(1).replace("−", "-")) != 0.0}
out_neg_norm = re.sub(r"-\s+(\d)", r"-\1", out_n.replace("−", "-").replace("–", "-"))
md_negs = set(re.findall(r"-\d+(?:\.\d+)?", out_neg_norm))
miss_neg = sorted(n for n in pdf_negs if n not in md_negs)
report.append(f"- distinct numeric tokens in PDF: {len(pdf_nums)}; missing from output: {len(miss)}; signed negatives: {len(pdf_negs)} (missing sign: {len(miss_neg)})")
if miss:
    failures.append("missing numbers")
if miss_neg:
    failures.append("missing signed numbers")
for n in miss:
    ctx = re.search(r".{0,50}(?<![\d.])" + re.escape(n) + r"(?![\d.]).{0,50}", pdf_n.replace("\n", " "))
    report.append(f"  - `{n}` — context: `{ctx.group(0).strip() if ctx else '?'}`")
for n in miss_neg[:20]:
    report.append(f"  - signed `{n}` missing minus sign in output")
# Sidecar consistency: agent/data/fig*.json must match out/figures/fig*.json
_sidecar_bad = []
if (P / "agent/data").is_dir():
    for _adf in sorted((P / "agent/data").glob("*.json")):
        _odf = O / "figures" / _adf.name
        if not _odf.exists() or _odf.read_text() != _adf.read_text():
            _sidecar_bad.append(f"out/figures/{_adf.name} missing or out of sync with agent/data/{_adf.name}")
if _sidecar_bad:
    report += [f"- sidecar consistency: FAIL ({len(_sidecar_bad)})"] + [f"  - {b}" for b in _sidecar_bad]
    failures.append("sidecar consistency")
report += ["", "## 3. Structure", ""]
eq_code = "\n".join(re.findall(r"```text\n(.*?)```", md, re.S))
eq_numbers = {n for e in man["equations"] for n in (e.get("numbers") or ([e["number"]] if e["number"] else []))}
checks = {
    # numbers as printed: 3, S2, 2a, B.1, A1, 1.4, IV, or a \tag name
    "figures": (len(re.findall(r"^\*\*Figure (?:[\w.]+?|\(unnumbered\))\.\*\*", md, re.M)), len(man["figures"])),
    "tables": (len(re.findall(r"^\*\*Table (?:[\w.]+?(?:, part \w+)?|\(unnumbered\))\.\*\*", md, re.M)), len(man["tables"])),
    "numbered equations": (sum(1 for n in eq_numbers if re.search(r" \(" + re.escape(n) + r"\)\s*$", eq_code, re.M)),
                           len(eq_numbers)),
    "unnumbered equations": (len(set(re.findall(r"(?m)^\*\*Unnumbered equation \((eq\d+)\)", md))
                                 & {e["id"] for e in man["equations"] if not e["number"]}),
                             sum(1 for e in man["equations"] if not e["number"])),
    "prompts": (md.count("(verbatim from the paper)"), len(man["prompts"])),
    "references": (len(re.findall(r"^- \*\*\[", md, re.M)), len(man["bibliography"])),
}
for k, (got, want) in checks.items():
    ok = got == want
    report.append(f"- {k}: {got}/{want} {'OK' if ok else 'MISMATCH'}")
    if not ok:
        failures.append(k)
if man.get("citations") and not man["bibliography"]:
    # 0 = 0 above: a bibliography format the parser does not know yields no entries at all
    report.append(f"- bibliography: the text cites {len(man['citations'])} keys but no reference entry was parsed: FAIL")
    failures.append("no reference entries parsed")
# code blocks blanked line for line, so match positions keep paper.md's line numbers
body_no_code = re.sub(r"```.*?```", lambda m: "\n" * m.group().count("\n"), md, flags=re.S)
# Commands literally printed in the PDF (e.g., dataset excerpts quoting LaTeX or \n escapes) are content, not converter debris
_latex_cmd_matches = [m for m in re.finditer(r"\\[A-Za-z]{2,}", body_no_code) if m.group() not in pdf]
leftovers = {"placeholders": re.findall(r"ZZ[A-Z]+\d*ZZ", md), "latex commands": [m.group() for m in _latex_cmd_matches],
             "unresolved refs": re.findall(r"\?\?|UNRESOLVED", md),
             # converter debris: pandoc's empty-group separator, symbol names left as words in superscripts
             "html comments": re.findall(r"<!--.*?-->", prose_rules.without_spans(
                 body_no_code, prose_rules.declared_pair_spans(body_no_code, "paper.md")), re.S),
             "symbol names as superscripts": re.findall(r"\^\{\\?(?:dag|ddag|dagger|ddagger|circ|prime|star|ast|S|P)\}",
                                                        body_no_code)}


def where(pos):
    """paper.md line of a position and the heading or object it sits under (explanation bullets are scanned too)."""
    head = re.findall(r"(?m)^(?:#+ .+|\*\*(?:Figure|Table|Eq\.|Unnumbered equation)[^*]*\*\*)", md[:pos])
    return f"line {md.count(chr(10), 0, pos) + 1}" + (f", under {head[-1].strip('#* ')[:60]}" if head else "")


for k, v in leftovers.items():
    report.append(f"- leftover {k}: {len(v)} {sorted(set(v))[:15]}")
    if k == "latex commands" and v:
        report += [f"  - `{m.group()}` ({where(m.start())})" for m in _latex_cmd_matches[:20]]
    if v:
        failures.append(k)
cited = set(re.findall(r"\(([^()]*?\d{4}[a-z]?)\)", md))
labels = {b["label"] for b in man["bibliography"]}
used = {l for l in labels if l in md}
report.append(f"- bibliography entries cited in text: {len(used)}/{len(labels)}")

# ---------- 3b. slim view and index ----------
report += ["", "## 3b. Slim view and index", ""]
slim_f, idx_f = O / "paper.slim.md", O / "index.json"
if slim_f.exists() and idx_f.exists():
    slim = slim_f.read_text()
    expanded = re.sub(r"(?m)^> \*\*Slim view:\*\* .*?→ `(parts/[\w.]+\.md)`.*$",
                      lambda m: (O / m.group(1)).read_text().rstrip("\n"), slim)
    same = expanded == md
    report.append(f"- expanding every pointer in paper.slim.md reproduces paper.md exactly: {'OK' if same else 'FAIL'}")
    if not same:
        failures.append("slim view expansion")
    idx = json.loads(idx_f.read_text())
    lines = md.split("\n")
    bad = [s["title"] for s in idx["sections"] if not lines[s["line_start"] - 1].lstrip("#").strip() == s["title"]]
    bad += [f"{o['kind']} {o['number'] or o.get('id')}" for o in idx["objects"]
            if not re.match(r"\s*\*\*(Figure|Table|Eq\.) \(?" + re.escape(o["number"]) + r"(?!\w|\.\w)" if o["number"]
                            else r"\*\*Unnumbered equation \(" + str(o.get("id")) + r"\)", lines[o["line_start"] - 1])]
    bad += [f"byte range of {s['title']}" for s in idx["sections"]
            if md.encode()[s["byte_start"]:s["byte_end"]].decode(errors="replace").split("\n")[0].lstrip("#").strip() != s["title"]]
    kinds = Counter(o["kind"] for o in idx["objects"])
    want = {"figure": sum(1 for f in man["figures"] if f["number"]),
            "table": sum(1 for t in man["tables"] if t["number"] and not t.get("part")),
            "equation": len(man["equations"])}
    bad += [f"index lists {kinds[k]} {k}s, paper has {n}" for k, n in want.items() if kinds[k] != n]
    report.append(f"- index.json: {len(idx['sections'])} sections, {len(idx['objects'])} objects; "
                  f"ranges that do not start at their heading/object: {len(bad)}" + (f" {bad}" if bad else ""))
    report.append(f"- tokens ({idx['tokenizer']}): paper.md {idx['files']['paper.md']['tokens']}, "
                  f"paper.slim.md {idx['files']['paper.slim.md']['tokens']}")
    if bad:
        failures.append("index ranges")
else:
    report.append("- paper.slim.md / index.json missing")
    failures.append("slim view / index missing")
try:
    mrep, mfail = meaning.run(P, O, man)
except Exception as e:          # agent data that stops a check fails the run; it does not end it without a verdict
    mrep, mfail = [f"- FAIL; the meaning checks stopped on {type(e).__name__}: {str(e)[:120]}"], ["meaning checks stopped"]
failures += mfail

report += ["", "## 4. Claim re-computation", ""]
claim_lines, claims_failed = claims_check.check(P)
report += claim_lines
if claims_failed:
    failures.append("claims")
report += mrep
warnings = list(meaning.WARNINGS)
if (_w := sign_budget_warning(_sign_budget)):
    warnings.append(_w)
if (P / "work/ocr_prepass.json").exists():
    _ocd = json.loads((P / "work/ocr_prepass.json").read_text())
    if _ocd.get("ran"):
        _wb = _ocd.get("words_before", 0)
        _prefix = (f"PDF was re-OCRed from scan images ({_wb} embedded words across {_ocd.get('pages', 0)} pages)"
                   if _wb >= 25 * max(1, _ocd.get("pages", 1))
                   else f"PDF had no embedded text layer ({_wb} words across {_ocd.get('pages', 0)} pages)")
        warnings.insert(0, f"{_prefix}; ran Tesseract OCR pre-pass ({_ocd.get('words_after', 0)} words; "
                           f"searchable copy at {_ocd.get('ocr_pdf', 'work/ocr.pdf')}, raw/paper.pdf untouched)")
if man.get("route") == "pdf" and (P / "work/tex_fallback.json").exists():
    _fbd = json.loads((P / "work/tex_fallback.json").read_text())
    warnings.insert(0, f"TeX stage {_fbd.get('stage', '1b build TeX')!r} failed; fell back automatically to the PDF route "
                       f"(see {_fbd.get('log', 'build/l1.log')})")
# ---------- 6. agent text ----------
try:
    _prep_rep, _prep_fail = prose_rules.run(P, man, pdf, "\n".join(_page_raw[k] for k in sorted(_page_raw)), _page_sup)
except Exception as e:          # as above
    _prep_rep = ["", "## 6. Agent text (written during extraction)", "",
                 f"- FAIL; the agent-text checks stopped on {type(e).__name__}: {str(e)[:120]}"]
    _prep_fail = ["agent text checks stopped"]
report += _prep_rep
failures += _prep_fail

mf = P / "work/missing_agent_files.json"
if mf.exists() and json.loads(mf.read_text()):
    warnings.insert(0, f"agent files not written yet: {json.loads(mf.read_text())} (the run can pass without them, "
                       f"but the extraction is not finished; see the README's agent-file table)")
# a line that may quote agent text is written only beside a failure; one in a passing report fails the run
_stray = [] if failures else report_guard.stray(report)
if _stray:
    report += ["", "## Report guard", "", f"- FAIL; a passing report holds lines only a failing one may hold: {_stray}"]
    failures.append("report guard")
head = [f"**Verdict: {'PASS' if not failures else 'FAIL'}**" + (f" (failures: {', '.join(failures)})" if failures else
        " (every check below that can fail the run passed)"), ""]
if warnings:
    head += ["**Warnings** (do not fail the run):", ""] + [f"- {w}" for w in warnings] + [""]
report[2:2] = head
(O / "validation_report.md").write_text("\n".join(report) + "\n")
print("\n".join(head))
print("\n".join(l for l in report if re.match(r"- (PDF words|Exact 8-gram|Accounted for|Unaccounted)", l)))
print("failures:", failures)
sys.exit(1 if failures else 0)

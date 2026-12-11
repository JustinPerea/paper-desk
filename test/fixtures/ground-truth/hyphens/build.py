"""Builds ground-truth/hyphens/<id>.json: every line-end hyphen in a PDF's text layer, classified and anchored.

usage: python3 build.py <id> <paper.pdf> <latexml.html> <ground-truth/tables/<id>.json> <out.json> [--dict WORDS COMPOUNDS]

Needs PyMuPDF (the harness pins pymupdf==2.2; the committed files were built with it). The PDF is arxiv.org/pdf/<id>;
the HTML is test/fixtures/<id>.html, arXiv's LaTeXML rendering of the same source.

1. Enumerate. PyMuPDF's words in the order the PDF writes them (blocks, lines, words). A line-end hyphen is the last
   word of a line ending in "-" (or U+2010, U+2011, U+00AD) after a letter or digit. Its continuation is the first word
   of the next line; when the line ends its text block, the first word of a following block (this page or the next)
   that the HTML joins or hyphenates with it, and a flag says what text came between (a running head, a table).
2. Classify, in this order of evidence: (1) the HTML at the same place, matched by the words around it; (2) the word
   printed unbroken elsewhere in the PDF, only joined or only hyphenated; (3) a dictionary, when --dict gives one, with
   a flag; (4) otherwise the script stops and names the hyphen for a reader. A suspended hyphen ("pre- and post-") needs
   a conjunction after it. When (1) and (2) disagree, (1) stands and the entry gets a flag.
3. Exclude hyphens inside table cells: the hyphen's whole line, the broken word joined, runs contiguously in one cell
   of a table the grid truth records on that page. table-cells grades those.
4. Anchor. The context is up to four words either side, from the hyphen's text block and its continuation's, in a word
   stream where every other break is already resolved. The check reads one token each side, none on a side whose
   nearest word is math (a math font or character) or part of a URL. The anchor must match no broken form anywhere in
   the PDF's own resolved text; where one does, it widens until it doesn't, with a flag. `repeats` counts the anchored
   form in that text.
5. Count. Of those occurrences, `uncounted` lists the ones paper.md need not print as running words: across the cells
   of a table the grid truth records on that page (the form in no single cell, but in the table's rows read in order),
   or in a figure's picture. The line-end breaks and words inside one table cell always count. Any other occurrence
   that sits inside a drawing or an image, or that the HTML doesn't hold with two words either side, needs a reader:
   READ records what the page image shows for each such occurrence, keyed by page, block and its words, and the
   script stops on an occurrence READ doesn't name, a READ entry that matches none, or one that matches two.
"""
import importlib.util, json, os, re, sys, unicodedata
from collections import Counter
from html.parser import HTMLParser

import pymupdf

HY = "-\u2010\u2011\u00ad"
# How many tokens more than the PDF paper.md may write for the math an anchor reaches past (step 4), and never fewer.
# Measured on 2026-12-11 at the six places in the six papers where math stands between a break and the nearest plain
# word (2611.26897v1 p3 fail-/ures and p6 near-/est, 2611.27139v1 p20 Parlia-/ment, 2611.33402v1 p3 sub-/task on both
# sides and p15 dele-/gate): the PDF route writes the PDF's count at all six, and the TeX route one more at two ("𝑘nn"
# as "k nn", "sk" as "s k"). The bound is the measurement: one more, and a dropped token fails.
REACH_EXTRA = 1
TOK = re.compile(r"[^\W_]+(?:-[^\W_]+)*", re.U)


def _mark_class():
    """Every combining mark (Unicode category M) as a character class body; `re` has no \\p{M}."""
    spans, start = [], None
    for c in range(0x110001):
        m = c < 0x110000 and unicodedata.category(chr(c))[0] == "M"
        if m and start is None:
            start = c
        elif not m and start is not None:
            spans.append((start, c - 1))
            start = None
    return "".join(f"\\U{a:08x}-\\U{b:08x}" for a, b in spans)


# a letter or digit with the combining marks after it, which print over it as one letter ("q̄" is one letter, as "ḡ"
# is): NFKC composes most of them, and where Unicode has no precomposed letter the mark stays and must not split the word
UNIT = rf"[^\W_][{_mark_class()}]*"
# the checker's tokenizer: a trailing hyphen stays on its token when a space follows ("pre- and")
CHECK_TOK = re.compile(rf"(?:{UNIT})+(?:-(?:{UNIT})+)*(?:-(?=\s|$))?", re.U)
CONT = re.compile(r"^([^\W_]+(?:[\-\u2010\u2011][^\W_]+|(?<=\d)\.\d+)*)", re.U)
LEAD = re.compile(r"^[^\w]*", re.U)
SUSPEND_NEXT = {"and", "or", "nor", "to", "vs", "versus"}
MATH_FONT = re.compile(r"^(?:[A-Z]{6}\+)?(?:CMMI|CMSY|CMEX|CMBSY|CMMIB|MSBM|MSAM|EUFM|EUSM|RSFS|LMMath|STIXMath|.*Math|.*Symbol)", re.I)
MATH_CHARS = set("{}∈∉=<>^_\\|∑∏√∞≤≥±×·∗†‡∀∃∂∇→←↦⊂⊆∪∩")
# What a reader saw on the page image for each occurrence that needs one (step 5), keyed by page, PyMuPDF block number
# and the occurrence with two words either side, as the script names it; a key that matches two occurrences stops the script: "figure: " for a figure's picture, whose words paper.md need not print, "text: " for running text.
READ = {
    "2611.27139v1": {
        (5, 3, "gpt-5 6 luna glm-5 3 glm-5 3-flash qwen3"): "figure: Figure 2's model labels",
        (11, 9, "published 2025-06-13 accessed 2026-09-10 anthropic orchestrate"): "text: a reference",
        (11, 13, "published 2026-08-13 accessed 2026-09-10 aryaman arora"): "text: a reference",
        (12, 12, "not stated accessed 2026-09-10 yann dubois"): "text: a reference",
    },
    "2611.33402v1": {
        (8, 24, "p the-craft-of-designing-resource-efficient accessed 2026-10-06 thomas kwa"): "text: a reference",
        (8, 32, "conference on learning representations iclr yasmin moslem"): "text: a reference",
        (9, 1, "conference on learning representations iclr yujin tang"): "text: a reference",
        (9, 9, "conference on learning representations iclr andrew zhao"): "text: a reference",
    },
    "2611.33791v1": {
        (1, 4, "pro a schema-guided document extraction benchmark that"): "text: the abstract, in a shaded box",
        (1, 4, "agents and eight extraction api configurations for"): "text: the abstract, in a shaded box",
        (1, 4, "improved frontier extraction systems technical report"): "text: the abstract, in a shaded box",
        (1, 4, "in which deterministic document generators assemble challenging"): "text: the abstract, in a shaded box",
        (1, 4, "the strongest general-purpose coding agents claude code"): "text: the abstract, in a shaded box",
        (1, 4, "created following a framework for synthetic document"): "text: the abstract, in a shaded box",
        (10, 25, "llamaparse extract 2026 accessed 2026-07-01 17 micro1"): "text: a reference",
    },
}

assert all(isinstance(k, tuple) and len(k) == 3 and isinstance(k[0], int) and isinstance(k[1], int) and isinstance(k[2], str) and k[2]
           and v.startswith(("figure: ", "text: ")) for r in READ.values() for k, v in r.items()), "READ keys are (page, block, words)"


# One glyph the text layer gives at a second code point, folded to the letter it prints, and nothing else. A font's glyph named "Delta" is the Greek capital, but the Adobe Glyph List maps that
# name to U+2206 INCREMENT: glyphlist.txt (table version 2.0) line 151 is "Delta;2206" and the letter is line 152,
# "Deltagreek;0394"; aglfn.txt's revision history records 1.5 moving Delta to U+0394 and 1.7 reverting it
# (github.com/adobe-type-tools/agl-aglfn). 2611.33896v1 sets \Delta in LMRoman10-Regular, whose /Encoding names code 1
# /Delta and whose ToUnicode maps <01> to <2206>. NFKC already folds the list's other two such names, Omega (U+2126)
# and mu (U+00B5); it leaves this one.
LETTER_FOLD = str.maketrans({"\u2206": "\u0394"})


# A hat is one mark however the text writes it ("ˆz", z with U+0302, ẑ: each ẑ, never z): `hats` in
# ../text/math_alphabets.py, which lib/acceptance-hyphens.ts reads alike.
_ma_spec = importlib.util.spec_from_file_location("math_alphabets", os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "text", "math_alphabets.py"))
MA = importlib.util.module_from_spec(_ma_spec)
_ma_spec.loader.exec_module(MA)
hats = MA.hats


def norm(s):
    return hats(unicodedata.normalize("NFKC", s)).translate(LETTER_FOLD).replace("\u2010", "-").replace("\u2011", "-").replace("\u00ad", "")


def toks(s):
    return [t.lower() for t in TOK.findall(norm(s))]


def ctoks(s):
    return CHECK_TOK.findall(norm(s).lower())


def count(hay, needle):
    if not needle:
        return 0
    n, f = 0, needle[0]
    for i in range(len(hay) - len(needle) + 1):
        if hay[i] == f and hay[i:i + len(needle)] == needle:
            n += 1
    return n


def reach_occurrences(text, reach, word):
    """Where a reaching anchor's form occurs in a token stream, as (start, tokens) from its before token to its after
    token: the word, with `before` a number of tokens before it and `after` a number after it that `between` allows."""
    (lb, hb), (la, ha) = reach["between"]
    out = []
    for g in range(len(text) - len(word) + 1):
        if text[g:g + len(word)] != word:
            continue
        b = next((g - 1 - d for d in range(lb, hb + 1) if g - 1 - d >= 0 and text[g - 1 - d] == reach["before"]), None)
        e = len(word) + g
        a = next((e + d for d in range(la, ha + 1) if e + d < len(text) and text[e + d] == reach["after"]), None)
        if b is not None and a is not None:
            out.append((b, text[b:a + 1]))
    return out


def form(kind, a, b):
    return {"split": a + b, "compound": a + "-" + b, "suspended": a + "- " + b, "spaced": a + " " + b}[kind]


class Text(HTMLParser):
    """Visible text of the LaTeXML article, math as its alttext, scripts and styles dropped."""

    def __init__(self):
        super().__init__()
        self.out, self.skip = [], 0

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if tag in ("script", "style", "annotation", "annotation-xml"):
            self.skip += 1
        elif tag == "math":
            self.out.append(" " + (a.get("alttext") or "") + " ")
            self.skip += 1
        elif tag in ("p", "div", "td", "th", "li", "br", "h1", "h2", "h3", "h4", "h5", "h6", "figcaption", "span") and not self.skip:
            self.out.append(" ")

    def handle_endtag(self, tag):
        if tag in ("script", "style", "annotation", "annotation-xml", "math") and self.skip:
            self.skip -= 1

    def handle_data(self, d):
        if not self.skip:
            self.out.append(d)


def html_text(path):
    p = Text()
    p.feed(open(path, encoding="utf-8").read())
    return re.sub(r"\s+", " ", norm(" ".join(p.out)))


def hand_break(raw, a, b):
    """The author typed the hyphen and a line break into the source: the HTML keeps "Cross- references"."""
    return re.search(re.escape(norm(a)) + r"- " + re.escape(norm(b)) + r"(?![^\W_])", raw, re.I | re.U) is not None


def load_words(doc):
    ws = []
    for pno, page in enumerate(doc):
        for w in page.get_text("words", sort=False):
            ws.append({"page": pno + 1, "x0": w[0], "y0": w[1], "x1": w[2], "y1": w[3], "t": w[4], "b": w[5], "l": w[6]})
    return ws


def enumerate_hits(ws, html_toks):
    hits = []
    for i, w in enumerate(ws):
        t = w["t"]
        if len(t) < 2 or t[-1] not in HY or not re.match(r"[^\W_]", t[-2], re.U):
            continue
        if i + 1 < len(ws) and (ws[i + 1]["page"], ws[i + 1]["b"], ws[i + 1]["l"]) == (w["page"], w["b"], w["l"]):
            continue  # not the last word on its line
        if i + 1 >= len(ws):
            continue
        a = LEAD.sub("", t[:-1])
        lead = t[: len(t) - 1 - len(a)]
        j = i + 1
        flags = []
        if (ws[j]["page"], ws[j]["b"]) != (w["page"], w["b"]):
            # the line ends its text block: the continuation may sit after a float, a running head or a page break
            starts = [k for k in range(i + 1, len(ws)) if ws[k]["page"] <= w["page"] + 1 and (k == i + 1 or (ws[k]["page"], ws[k]["b"]) != (ws[k - 1]["page"], ws[k - 1]["b"]))]
            pick = None
            for k in starts:
                m = CONT.match(ws[k]["t"])
                if not m:
                    continue
                b = m.group(1)
                if any(count(html_toks, f) for f in (toks(a + b), toks(a + "-" + b))) or (b.lower() in SUSPEND_NEXT and count(html_toks, toks(a) + toks(b))):
                    pick = k
                    break
            if pick is None:
                flags.append("line ends its text block and no following block starts with a continuation the HTML knows")
            else:
                j = pick
                if pick != i + 1:
                    skipped = " ".join(x["t"] for x in ws[i + 1:pick])[:80]
                    flags.append(f"continuation found after other text in content order: {skipped!r}")
        nxt = ws[j]
        m = CONT.match(nxt["t"])
        b = m.group(1) if m else ""
        rest = nxt["t"][len(b):]
        hits.append({
            "page": w["page"], "a": a, "b": b, "printed": f"{a}-/{b}",
            "before": [x["t"] for x in ws[max(0, i - 4):i]], "after_first": rest, "after": [x["t"] for x in ws[j + 1:j + 5]],
            "flags": flags, "_i": i, "_j": j,
            "_line": [x["t"] for x in ws if (x["page"], x["b"], x["l"]) == (w["page"], w["b"], w["l"])][:-1],
        })
    return hits


def classify(hits, ws, html_toks, html_raw, dictionary):
    # tier 2 evidence: the PDF's own tokens, from words that take no part in any line-end break
    used = {h["_i"] for h in hits} | {h["_j"] for h in hits}
    pdf_toks = toks(" ".join(w["t"] for k, w in enumerate(ws) if k not in used))
    for h in hits:
        a, b = h["a"], h["b"]
        forms = {"split": toks(a + b), "compound": toks(a + "-" + b), "suspended": toks(a) + toks(b)}
        prev = toks(" ".join(h["before"]))
        nxt = toks(h["after_first"] + " " + " ".join(h["after"]))
        found = None
        for np_, nn in ((2, 2), (2, 1), (1, 2), (1, 1), (3, 0), (0, 3)):
            p, n = (prev[-np_:] if np_ else []), nxt[:nn]
            if len(p) < np_ or len(n) < nn:
                continue
            got = {k: count(html_toks, p + f + n) for k, f in forms.items()}
            # a suspended hyphen only when the next word is a conjunction; otherwise two plain tokens are a split
            if b.lower() not in SUSPEND_NEXT:
                got["suspended"] = 0
            hit = [k for k, v in got.items() if v > 0]
            if hit:
                found = (hit, p, n, got)
                break
        j_pdf = count(pdf_toks, forms["split"])
        c_pdf = count(pdf_toks, forms["compound"])
        h["pdf_elsewhere"] = {"split": j_pdf, "compound": c_pdf}
        if found and len(found[0]) == 1:
            k = found[0][0]
            h["kind"], h["tier"] = k, "html"
            h["html_anchor"] = " ".join(found[1] + forms[k] + found[2])
            other = "compound" if k == "split" else "split" if k == "compound" else None
            if other and h["pdf_elsewhere"][other] > 0 and h["pdf_elsewhere"][k] == 0:
                h["flags"].append(f"the HTML at this place reads {k}; elsewhere the PDF prints only the {other} form ({h['pdf_elsewhere'][other]}x)")
            continue
        if not found and hand_break(html_raw, a, b):
            h["kind"], h["tier"] = "compound", "html"
            h["html_anchor"] = f"{a}- {b}"
            h["flags"].append("the HTML keeps the author's own hyphen before a line break typed into the source")
            continue
        if found:
            h["flags"].append(f"the HTML at this place matches more than one form: {found[3]}")
        if j_pdf and not c_pdf:
            h["kind"], h["tier"] = "split", "pdf"
            continue
        if c_pdf and not j_pdf:
            h["kind"], h["tier"] = "compound", "pdf"
            continue
        if dictionary:
            words, compounds = dictionary
            joined, hyph = (a + b).lower(), (a + "-" + b).lower()
            if joined in words and hyph not in compounds:
                h["kind"], h["tier"] = "split", "dictionary"
                h["flags"].append(f"dictionary: '{joined}' is a word")
                continue
            if hyph in compounds and joined not in words:
                h["kind"], h["tier"] = "compound", "dictionary"
                h["flags"].append(f"dictionary: '{hyph}' is a listed compound")
                continue
        h["kind"], h["tier"] = None, "reader"
        h["flags"].append("no tier decides: for a reader")
    return hits


def exclude_table_cells(hits, grids):
    for h in hits:
        for t in grids:
            if h["page"] not in t["pages"]:
                continue
            for r in t["rows"]:
                for c in r["cells"]:
                    ct = toks(c)
                    if not ct:
                        continue
                    for f in (toks(h["a"] + h["b"]), toks(h["a"] + "-" + h["b"]), toks(h["a"]) + toks(h["b"])):
                        # the line may open with the end of a word broken on the line above ("swer/executable")
                        lt = toks(" ".join(h["_line"])) + f
                        for st in range(len(ct) - len(lt) + 1):
                            if ct[st + 1:st + len(lt)] == lt[1:] and (ct[st] == lt[0] or ct[st].endswith(lt[0])):
                                h["exclude"] = f"table grid: {t['label']} cell {c[:60]!r} (table-cells owns it)"


def is_math(word, fonts=()):
    if any(0x1D400 <= ord(c) <= 0x1D7FF or 0x0370 <= ord(c) <= 0x03FF or c in MATH_CHARS for c in word):
        return True
    return any(MATH_FONT.match(f) for f in fonts)


def is_url(word):
    return "://" in word or "www." in word or word.count("/") >= 2


def word_fonts(doc, cache, page, bbox):
    """Fonts of the characters inside a word box."""
    if page not in cache:
        chars = []
        for b in doc[page - 1].get_text("rawdict")["blocks"]:
            for l in b.get("lines", []):
                for sp in l["spans"]:
                    for ch in sp["chars"]:
                        chars.append((ch["bbox"], sp["font"]))
        cache[page] = chars
    x0, y0, x1, y1 = bbox
    return {f for (cx0, cy0, cx1, cy1), f in cache[page] if x0 - 0.5 <= (cx0 + cx1) / 2 <= x1 + 0.5 and y0 - 0.5 <= (cy0 + cy1) / 2 <= y1 + 0.5}


def trips(pdf_text, kind, a, b, p, n):
    """The broken forms the PDF's own resolved text prints at this anchor."""
    good = ctoks(form(kind, a, b))
    out = [k for k in ("split", "compound", "suspended", "spaced") if ctoks(form(k, a, b)) != good and count(pdf_text, p + ctoks(form(k, a, b)) + n)]
    if kind != "suspended" and p and count(pdf_text, p + [ctoks(a + "- ")[-1]]):
        out.append("bare")
    return out


def build(pid, pdf, html, grids_file, dictionary=None):
    doc = pymupdf.open(pdf)
    ws = load_words(doc)
    hraw = html_text(html)
    hits = classify(enumerate_hits(ws, toks(hraw)), ws, toks(hraw), hraw, dictionary)
    tables = json.load(open(grids_file, encoding="utf-8"))["tables"]
    exclude_table_cells(hits, tables)
    undecided = [h for h in hits if not h.get("kind") and not h.get("exclude")]
    if undecided:
        raise SystemExit("for a reader: " + "; ".join(f"p{h['page']} {h['printed']}" for h in undecided))
    cache = {}
    bbox = lambda k: (ws[k]["x0"], ws[k]["y0"], ws[k]["x1"], ws[k]["y1"])
    # the resolved word stream: every break joined as its kind says
    res = [w["t"] for w in ws]
    for h in hits:
        if not h.get("kind"):
            continue
        i, j = h["_i"], h["_j"]
        lead = ws[i]["t"][: len(ws[i]["t"]) - 1 - len(h["a"])]
        rest = ws[j]["t"][len(h["b"]):]
        if h["kind"] == "suspended":
            res[i], res[j] = lead + h["a"] + "-", h["b"] + rest
        else:
            res[i], res[j] = lead + form(h["kind"], h["a"], h["b"]) + rest, ""
    # the text anchors are counted on: what interrupts a displaced continuation moved to the end
    moved = set()
    for h in hits:
        if h.get("kind") and h["_j"] > h["_i"] + 1:
            moved.update(range(h["_i"] + 1, h["_j"]))
    order = [k for k in range(len(ws)) if k not in moved] + sorted(moved)
    pdf_text, owner = [], []  # the tokens, and the word each came from
    for k in order:
        for t in ctoks(res[k]) if res[k] else ():
            pdf_text.append(t)
            owner.append(k)
    at_break = {h[x] for h in hits if h.get("kind") for x in ("_i", "_j")}
    hct = ctoks(hraw)
    table_rows = {t["label"]: [x for r in t["rows"] for c in r["cells"] for x in ctoks(c)] for t in tables}
    pictures = {}

    def in_picture(k):
        pg = ws[k]["page"]
        if pg not in pictures:
            page = doc[pg - 1]
            pictures[pg] = [pymupdf.Rect(i["bbox"]) for i in page.get_image_info()] + [r for r in page.cluster_drawings() if r.width * r.height > 3000]
        return any(p.contains(pymupdf.Rect(*bbox(k))) for p in pictures[pg])

    read_used, unread = {}, []

    def uncounted_of(seq):
        """The occurrences of an anchored form that paper.md need not print as running words (step 5)."""
        return uncounted_at([(at, seq) for at in range(len(pdf_text) - len(seq) + 1) if pdf_text[at:at + len(seq)] == seq])

    def uncounted_at(occurrences):
        """Of the occurrences (start, tokens) of an anchored form, the ones paper.md need not print as running words."""
        out = []
        for at, seq in occurrences:
            ks = owner[at:at + len(seq)]
            if any(k in at_break for k in ks):
                continue
            page = ws[ks[0]]["page"]
            tabs = [t for t in tables if page in t["pages"]]
            if any(count(ctoks(c), seq) for t in tabs for r in t["rows"] for c in r["cells"]):
                continue
            win = pdf_text[max(0, at - 2):at + len(seq) + 2]
            across = [t["label"] for t in tabs if count(table_rows[t["label"]], seq) and count(table_rows[t["label"]], win)]
            if across:
                out.append({"page": page, "why": f"across the cells of {across[0]}"})
                continue
            key = (page, ws[ks[0]]["b"], " ".join(win))
            read = READ.get(pid, {}).get(key)
            if read is not None:
                read_used.setdefault(key, set()).add(at)
                if read.startswith("figure: "):
                    out.append({"page": page, "why": f"in {read[len('figure: '):]}"})
            elif any(in_picture(k) for k in ks) or not count(hct, win):
                unread.append(f"p{page} block {key[1]}: {key[2]!r}")
        return out
    entries, excluded = [], []
    for h in hits:
        i, j = h["_i"], h["_j"]
        if h.get("exclude"):
            excluded.append({"page": h["page"], "printed": h["printed"], "why": h["exclude"]})
            continue
        blk_i, blk_j = (ws[i]["page"], ws[i]["b"]), (ws[j]["page"], ws[j]["b"])
        bk = [k for k in range(max(0, i - 12), i) if (ws[k]["page"], ws[k]["b"]) == blk_i and res[k]][-4:]
        ak = [k for k in range(j + 1, min(len(ws), j + 13)) if (ws[k]["page"], ws[k]["b"]) == blk_j and res[k]][:4]
        lead = ws[i]["t"][: len(ws[i]["t"]) - 1 - len(h["a"])]
        rest = ws[j]["t"][len(h["b"]):]
        printed = h["printed"]
        context = " ".join([res[k] for k in bk] + [f"{lead}{printed}{rest}"] + [res[k] for k in ak])
        assert context.count(printed) == 1, (pid, printed, context)
        at = context.index(printed)
        btoks, atoks = ctoks(context[:at]), ctoks(context[at + len(printed):])
        flags = list(h["flags"])
        nb, na = (1 if btoks else 0), (1 if atoks else 0)
        # the nearest whole word each side (the lead or rest of the broken word itself when it carries a token)
        if ctoks(lead):
            bw, bf = lead, word_fonts(doc, cache, ws[i]["page"], bbox(i))
        elif bk:
            bw, bf = res[bk[-1]], word_fonts(doc, cache, ws[bk[-1]]["page"], bbox(bk[-1]))
            # a URL broken across lines: the word continues the one before it ("blog/ introducing-…")
            prev = res[bk[-2]] if len(bk) > 1 else ""
            if (prev.endswith(("/", "-", "_")) or (prev.endswith(".") and "/" in bw)) and is_url(prev + bw):
                bw = prev + bw
        else:
            bw, bf = "", set()
        if ctoks(rest):
            aw, af = rest, word_fonts(doc, cache, ws[j]["page"], bbox(j))
        elif ak:
            aw, af = res[ak[0]], word_fonts(doc, cache, ws[ak[0]]["page"], bbox(ak[0]))
        else:
            aw, af = "", set()
        # math and URLs are written differently by each route, so they don't anchor
        emptied = set()
        for side, w, fonts in (("before", bw, bf), ("after", aw, af)):
            if not w or not ((side == "before" and nb) or (side == "after" and na)):
                continue
            why = "math" if is_math(w, fonts) else "a URL" if is_url(w) else None
            if why:
                emptied.add(side)
                if side == "before":
                    nb = 0
                else:
                    na = 0
                flags.append(f"anchor: the word {side} ({w}) is {why}, so the check reads only the other side")

        def past_math(ks, end):
            """Of words ks, nearest first: the check token next to the math of the first plain word, and the math's tokens.
            None past a URL: it reaches past math only."""
            gap = 0
            for k in ks:
                t = ctoks(res[k])
                if is_url(res[k]):
                    return None, gap
                if is_math(res[k], word_fonts(doc, cache, ws[k]["page"], bbox(k))):
                    gap += len(t)
                elif t:
                    return t[end], gap
            return None, gap

        # math on both sides, so no token next to the word anchors it: the anchor reaches past the math to the nearest
        # plain word each side, and the math between may read with up to REACH_EXTRA tokens more, never fewer
        reach = None
        if emptied == {"before", "after"} and not ctoks(lead) and not ctoks(rest):
            (pb, gb), (pa, ga) = past_math(bk[::-1], -1), past_math(ak, 0)
            if pb is not None and pa is not None:
                reach = {"before": pb, "after": pa, "between": [[gb, gb + REACH_EXTRA], [ga, ga + REACH_EXTRA]]}
                flags = [f for f in flags if not f.endswith("so the check reads only the other side")]
                flags.append(f"anchor: the words either side are math, so it reaches past them to \"{pb}\" and \"{pa}\", with {gb} and {ga}"
                             f" math tokens between in the PDF, each read with up to {REACH_EXTRA} more and none fewer")

        def anchored(nb_, na_):
            return (btoks[len(btoks) - nb_:] if nb_ else []), atoks[:na_]

        widened = None
        bad = trips(pdf_text, h["kind"], h["a"], h["b"], *anchored(nb, na))
        if bad:
            tries = sorted((db + da, db, da) for db in range(4) for da in range(4)
                           if (db or da) and (db == 0 or nb) and (da == 0 or na) and nb + db <= len(btoks) and na + da <= len(atoks))
            for _, db, da in tries:
                if not trips(pdf_text, h["kind"], h["a"], h["b"], *anchored(nb + db, na + da)):
                    widened = (nb, na, bad)
                    nb, na = nb + db, na + da
                    break
            else:
                flags.append(f"anchor: the PDF prints {', '.join(bad)} at this anchor elsewhere and no wider anchor in the context avoids it")
        p_, n_ = anchored(nb, na)
        if reach:
            occurrences = reach_occurrences(pdf_text, reach, ctoks(form(h["kind"], h["a"], h["b"])))
            repeats, uncounted = len(occurrences), uncounted_at(occurrences)
        else:
            repeats = count(pdf_text, p_ + ctoks(form(h["kind"], h["a"], h["b"])) + n_)
            uncounted = uncounted_of(p_ + ctoks(form(h["kind"], h["a"], h["b"])) + n_)
        assert repeats >= 1, (pid, printed, p_, n_)
        assert repeats - len(uncounted) >= 1, (pid, printed, uncounted)
        for u in uncounted:
            if not u["why"].startswith("across "):
                flags.append(f"count: read on the page image, the occurrence on p{u['page']} is {u['why'][len('in '):]}")
        if widened:
            flags.append(f"anchor: widened from {list(widened[:2])}, where the PDF prints {', '.join(widened[2])} elsewhere")
        e = {"page": h["page"], "printed": printed,
             "word": form(h["kind"], h["a"], h["b"]) if h["kind"] != "suspended" else h["a"] + "-",
             "kind": h["kind"], "tier": h["tier"], "context": context}
        if (nb, na) != (1, 1):
            e["anchor"] = [nb, na]
        if reach:
            e["reach"] = reach
        e["repeats"] = repeats
        if uncounted:
            e["uncounted"] = uncounted
        if h.get("html_anchor") and h["tier"] == "html":
            e["evidence"] = f"HTML: {h['html_anchor']}"
        e["elsewhere"] = {"joined": h["pdf_elsewhere"]["split"], "hyphenated": h["pdf_elsewhere"]["compound"]}
        if flags:
            e["flags"] = flags
        entries.append(e)
    stale = sorted(set(READ.get(pid, {})) - set(read_used))
    double = sorted(k for k, ats in read_used.items() if len(ats) > 1)
    if unread or stale or double:
        raise SystemExit("for a reader: " + "; ".join(
            unread + [f"READ names p{p} block {b} {w!r}, which holds no occurrence" for p, b, w in stale]
            + [f"READ's p{p} block {b} {w!r} matches {len(read_used[(p, b, w)])} occurrences; one entry reads one" for p, b, w in double]))
    return {"id": pid, "found": len(hits), "entries": entries, "excluded": excluded}


def main(argv):
    if len(argv) not in (5, 8) or (len(argv) == 8 and argv[5] != "--dict"):
        raise SystemExit(__doc__)
    dictionary = None
    if len(argv) == 8:
        dictionary = ({l.strip().lower() for l in open(argv[6], encoding="utf-8")}, {l.strip().lower() for l in open(argv[7], encoding="utf-8")})
    t = build(*argv[:4], dictionary=dictionary)
    with open(argv[4], "w", encoding="utf-8") as f:
        json.dump(t, f, ensure_ascii=False, indent=1)
    es = t["entries"]
    print(t["id"], "found", t["found"], "entries", len(es), "excluded", len(t["excluded"]),
          dict(Counter((e["kind"], e["tier"]) for e in es)), "flagged", sum(1 for e in es if e.get("flags")))


if __name__ == "__main__":
    main(sys.argv[1:])

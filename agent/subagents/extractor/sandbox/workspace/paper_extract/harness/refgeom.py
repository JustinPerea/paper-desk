"""The numbered objects a paper prints, read from the arXiv PDF's own text lines.

validate.py calls read_pdf(<paper>/raw/paper.pdf). It opens that file itself (never a copy the manifest names),
reads each page's text lines with PyMuPDF and returns what the pages print:

- figure and table captions: a line that starts "Figure 3", "Fig. 3", "FIG. 3", "Table 3", "TABLE III" or
  "Supplementary Figure 4" (numbered S4, as the writers number it). Numbers as printed: 3, S2, 2a, A1, B.1, 1.2,
  and Roman numerals for tables, compared by value. A line that goes on like a sentence is not a caption: a
  lowercase letter, a comma or an opening parenthesis right after the number, with no ".", ":" or "|" between
  ("Figure 5 shows", "Figure 3, left,", "Figure 2 (right) shows").
- equation tags: a line's last span that is only "(N)" (3, 3a, 2.1, A1, B.4), alone on its line or at least two
  body type sizes right of the text before it, and ending within EDGE_TOL of a text column's right edge. The
  column edges are where the paper's full body lines end, so a value in a table column is not a tag.
- a numbered reference list: after the first line that is only "References" or "Bibliography" (or a numbered
  "7 References"), the first line that starts with each "[N]" (a later one, "[32] and a ...", is a citation that
  starts a line). It is counted only when those run [1], [2], ..., [K] in reading order with no gap; any other
  list is reported, not counted.

paper_md() reads the same things from paper.md, and missing() lists the printed numbers paper.md lacks. A number
is met by itself or by its lettered parts (Table S2 by Tables S2a and S2b).
"""
import re
from collections import Counter

import pymupdf

NUM = r"(?:[A-Z]\.?)?\d+(?:\.\d+)*[a-z]?(?![A-Za-z0-9])"
CAPTION = re.compile(r"^\s*(?P<sup>(?:Supplementary|SUPPLEMENTARY)\s+)?"
                     r"(?:(?:Fig\.|Figure|FIG\.|FIGURE)\s*(?P<fn>" + NUM + r")"
                     r"|(?:Table|TABLE)\s*(?P<tn>" + NUM + r"|[IVX]+(?![A-Za-z])))"
                     r"(?P<sep>\s*[.:|]?\s*)")
TAG = re.compile(r"\(\s*(" + NUM + r")\s*\)")
REF_HEAD = re.compile(r"(?:\d+\.?\s*|[A-Z]\.?\s+)?(?:References|REFERENCES|R\s?EFERENCES|Bibliography|BIBLIOGRAPHY"
                      r"|Literature Cited|LITERATURE CITED)")
REF_ENTRY = re.compile(r"\s*\[(\d+)\]")
EDGE_TOL = 3.0      # pt: a tag's right edge is a column's right edge to within this
EDGE_MIN = 5        # body lines that end at one x before it counts as a column edge
TAG_GAP = 2.0       # body type sizes between a tag and the text before it on its line
ROMAN = {"I": 1, "V": 5, "X": 10}


def norm(n):
    """A printed number as compared: a Roman numeral by value ("III" -> "3"), anything else as printed."""
    if re.fullmatch(r"[IVX]+", n):
        v = [ROMAN[c] for c in n]
        return str(sum(-a if a < b else a for a, b in zip(v, v[1:] + [0])))
    return n


def lines_of(blocks):
    """The text lines of one page's blocks: text, box and the spans that print something."""
    out = []
    for b in blocks:
        if b.get("type") != 0:
            continue
        for l in b["lines"]:
            spans = [s for s in l["spans"] if s["text"].strip()]
            if spans:
                out.append({"text": "".join(s["text"] for s in l["spans"]).strip(), "bbox": l["bbox"],
                            "spans": spans})
    return out


def caption(text):
    """(kind, number) when the line starts a figure or table caption, else None."""
    m = CAPTION.match(text)
    if not m:
        return None
    rest = text[m.end():]
    if rest and not re.search(r"[.:|]", m.group("sep")) and (rest[0].islower() or rest[0] in ",("):
        return None
    n = m.group("fn") or m.group("tn")
    if m.group("sup") and re.fullmatch(r"\d+[a-z]?", n):
        n = "S" + n
    return ("figure" if m.group("fn") else "table"), norm(n)


def column_edges(pages, body):
    """x positions where at least EDGE_MIN full body lines end: the right edges of the text columns."""
    ends = Counter()
    for ls in pages:
        for l in ls:
            if len(l["text"]) >= 40 and all(abs(s["size"] - body) <= 0.6 for s in l["spans"]):
                ends[round(l["bbox"][2])] += 1
    edges = sorted(x for x, n in ends.items() if n >= EDGE_MIN)
    return [x for k, x in enumerate(edges) if not k or x - edges[k - 1] > 1]


def tag(l, edges, body):
    """The equation number a line ends with, or None."""
    last = l["spans"][-1]
    m = TAG.fullmatch(last["text"].strip())
    if not m or not any(abs(last["bbox"][2] - e) <= EDGE_TOL for e in edges):
        return None
    before = l["spans"][:-1]
    if before and last["bbox"][0] - max(s["bbox"][2] for s in before) < TAG_GAP * body:
        return None
    return m.group(1)


def body_size(pages):
    """The type size most of the text is set in (by characters)."""
    sizes = Counter()
    for ls in pages:
        for l in ls:
            for s in l["spans"]:
                sizes[round(s["size"], 1)] += len(s["text"].strip())
    return sizes.most_common(1)[0][0] if sizes else 0


def read_pdf(path):
    """read() on the pages of the PDF at path, opened here."""
    with pymupdf.open(path) as doc:
        return read([page.get_text("dict")["blocks"] for page in doc])


def read(pages_blocks):
    """What the pages print: {"figure": {n: [pages]}, "table": ..., "equation": ..., "references": {...},
    "text": whether the pages have a text layer at all}."""
    pages = [lines_of(bl) for bl in pages_blocks]
    body = body_size(pages)
    edges = column_edges(pages, body)
    found = {"figure": {}, "table": {}, "equation": {}}
    head, entries = None, []
    for pno, ls in enumerate(pages, 1):
        for l in ls:
            c = caption(l["text"])
            if c:
                found[c[0]].setdefault(c[1], []).append(pno)
            t = tag(l, edges, body)
            if t:
                found["equation"].setdefault(t, []).append(pno)
            if head is None and REF_HEAD.fullmatch(l["text"]):
                head = (pno, l["text"])
            elif head:
                m = REF_ENTRY.match(l["text"])
                # a number's first line in reading order: a later line that starts "[32] and a ..." is a citation
                if m and int(m.group(1)) not in entries:
                    entries.append(int(m.group(1)))
    # counted only when the entries run [1], [2], ..., [K] in reading order with no gap
    k = len(entries) if entries and entries == list(range(1, len(entries) + 1)) else None
    found["references"] = {"heading": head, "numbered": k, "entries": len(set(entries))}
    found["text"] = any(pages)
    return found


def paper_md(md):
    """The same objects as paper.md presents them: numbered figure and table blocks, equation numbers (the "(N)"
    that ends a line of an equation's text block, alone or with others, "(10) (11)", or in its "**Eq. (N).**"
    label), the reference section's
    heading and its entries' printed numbers ("- **[N]**" or "- [N]")."""
    eq_code = "\n".join(re.findall(r"```text\n(.*?)```", md, re.S))
    eqs = set()
    for run in re.findall(r"(?:^|\s)((?:\([^()\s]+\)\s*)+)$", eq_code, re.M):
        eqs |= set(re.findall(r"\(([^()\s]+)\)", run))
    for lab in re.findall(r"(?m)^\*\*Eq\. (.+?)\.\*\*", md):
        eqs |= set(re.findall(r"\(([^()\s]+)\)", lab))
    return {"figure": {norm(n) for n in re.findall(r"(?m)^\*\*Figure ([\w.]+?)\.\*\*", md)},
            "table": {norm(n) for n in re.findall(r"(?m)^\*\*Table ([\w.]+?)(?:, part \w+)?\.\*\*", md)},
            "equation": eqs,
            "references": {"heading": bool(re.search(r"(?mi)^#+ .*\b(?:references|bibliography|literature cited)\b", md)),
                           "numbers": {int(n) for n in re.findall(r"(?m)^- (?:\*\*)?\[(\d+)\]", md)}}}


def missing(printed, have):
    """The printed numbers paper.md lacks; a number is met by itself or by a lettered part (S2 by S2a)."""
    return sorted((n for n in printed if n not in have and not any(re.fullmatch(re.escape(n) + r"[a-z]", h) for h in have)),
                  key=lambda n: (len(n), n))

"""The page each numbered figure, table and equation of a bundle is printed on, read from the PDF's own text layer.

A figure or table is on the page whose text layer starts a caption with its label: the kind's printed label, the
number exactly as printed, then ':', '.', '|' or an em dash, the end of the line, or a space and a capital letter or a
digit ("Figure 3:", "Fig. 3 Results", "Fig. 3 2024 rates", "TABLE II."). The caption must start a text block, or follow
a line of its block that does not end in a lowercase letter, a comma or a hyphen: a label that ends a sentence of body
text ("shown in" / "Table 2.") is not a caption. A caption that starts its block outranks one that follows a line: the
second kind counts only when no page has the first (a list of supplementary items, each after the page number of the
one before, repeats the captions' opening words). A few fixed conventions give more printed forms of one number: an arabic table number as
a Roman numeral (revtex's "TABLE I"); a supplementary number Sk as "Supplementary Figure k", "Supplementary Figure Sk"
or "Figure Sk", while a plain number never matches a caption that opens with "Supplementary"; a subfigure number (2a,
B2a, S1a) as "Figure 2a" or "Figure 2(a)", a supplementary one (S1a) in each supplementary form as well ("Supplementary
Table S1a", "Supplementary Table 1(a)"), and, only when none of these is printed, its parent's caption, if that is on
exactly one page.

An equation is on the page that prints its tag "(N)" alone on a line whose right end is on a column edge of that page
(a right end shared by at least three long lines).

Every candidate page of every form counts: one page places the object, two or more are a tie. A tie is broken only by
the PDF's own named destination (figure.N, table.N, equation.N), and only when that family of destinations agrees with
every object of the paper placed on one page. An object with no candidate page, or a tie left, has no page.

An unnumbered figure or table (PDF route) is on the page stated for it when the box stated for it holds what such an
object prints: for a figure, an image at least 80% inside the box or a drawn path whose own rectangle is more than half
inside it; for a table, at least one text line more than half inside it. No line more than half inside may belong to
a body paragraph or be the caption of a numbered figure or table placed on that page, and the box may overlap no other
box stated for an unnumbered figure, table or display on that page. Its words are those lines, read from the PDF."""
import json, math, re
from collections import Counter, defaultdict

import meaning

# the printed labels of each kind (a closed table: a kind or a form is added only with a paper that prints it)
LABELS = {"Figure": r"(?:Figure|FIGURE|Fig\.|FIG\.)", "Table": r"(?:Table|TABLE|Tab\.)", "Algorithm": r"Algorithm"}
# the named-destination family of each kind (hyperref's figure.N, table.N, equation.N)
FAMILY = {"Figure": "figure", "Table": "table", "Algorithm": None}
ROMAN = ("I II III IV V VI VII VIII IX X XI XII XIII XIV XV XVI XVII XVIII XIX XX XXI XXII XXIII XXIV XXV XXVI XXVII "
         "XXVIII XXIX XXX").split()
SUBFIGURE = re.compile(r"((?:S|[A-Z])?\d+)([a-z])")      # one trailing lowercase letter: 2a, B2a, S1a (not 12ab)
SUPPLEMENTARY = re.compile(r"S(\d+[a-z]?)")      # S1, and a supplementary subfigure S1a
SUPP = r"Supplementary\s+"
AFTER_LABEL = r"(?:\s*(?:[:|\u2014]|\.(?!\w))|\s*$|\s+(?=[A-Z0-9]))"
LABEL_START = re.compile(rf"(?:{SUPP})?(?:{'|'.join(LABELS.values())})")
# a line that starts a caption of any number: the label, a number as printed (3, S2, B1, 3.1, IV, 2a, 2(a)), the shape after it
CAPTION_SHAPE = re.compile(rf"(?:{SUPP})?(?:{'|'.join(LABELS.values())})\s*[A-Z]?(?:\d+(?:\.\d+)*|[IVXLC]+)"
                           rf"(?:[a-z]|\([a-z]\))?{AFTER_LABEL}")
TAG = re.compile(r"\([^()\s]{1,12}\)")
LONG_LINE, EDGE_LINES = 40, 3


def continues_sentence(line):
    """A line that ends in a lowercase letter, a comma or a hyphen: the next line goes on with its sentence."""
    t = line.rstrip()
    return bool(t) and (t[-1].islower() or t[-1] in ",-\u2010\u00ad")


def page_lines(widths, dict_pages, line_text):
    """[(page width, [block: [(text, bbox)]])] for the text blocks of each page (text_dict blocks), blank lines left
    out. line_text(line) reads one line."""
    out = []
    for width, blocks in zip(widths, dict_pages):
        page = []
        for b in blocks:
            if b.get("type") != 0:
                continue
            ls = [(line_text(l).strip(), tuple(l["bbox"])) for l in b["lines"]]
            ls = [x for x in ls if x[0]]
            if ls:
                page.append(ls)
        out.append((width, page))
    return out


class Paper:
    """The caption starts and edge tags of one PDF's pages (from page_lines), and its named destinations."""

    def __init__(self, lines, dests):
        self.dests = dests
        self.captions = []                 # (page, text, starts its block) of each line that may start a caption
        self.tags = defaultdict(set)       # "(N)" -> pages printing it alone on a column edge
        for k, (width, blocks) in enumerate(lines, 1):
            ends = defaultdict(int)
            for bl in blocks:
                for i, (t, bb) in enumerate(bl):
                    if len(t) > LONG_LINE:
                        ends[round(bb[2])] += 1
                    if LABEL_START.match(t) and not (i and continues_sentence(bl[i - 1][0])):
                        self.captions.append((k, t, i == 0))
            edges = [x for x, c in ends.items() if c >= EDGE_LINES]
            for bl in blocks:
                for t, bb in bl:
                    if TAG.fullmatch(t) and any(abs(bb[2] - x) <= 0.01 * width + 1 for x in edges):
                        self.tags[t].add(k)

    @staticmethod
    def forms(kind, n):
        """The printed forms of (kind, n), each a pattern that matches the start of a caption of that number."""
        lab = LABELS[kind]
        forms = [(lab, n)]
        if kind == "Table" and n.isdigit() and 1 <= int(n) <= len(ROMAN):
            forms.append((lab, ROMAN[int(n) - 1]))
        m = SUPPLEMENTARY.fullmatch(n)
        if m:
            forms += [(SUPP + lab, m.group(1)), (SUPP + lab, n)]
        forms += [(pat, SUBFIGURE.sub(r"\1(\2)", num)) for pat, num in forms if SUBFIGURE.fullmatch(num)]
        return [re.compile(rf"{pat}\s*{re.escape(num)}{AFTER_LABEL}") for pat, num in forms]

    def caption_pages(self, kind, n):
        """The pages that start a caption with one of the printed forms of (kind, n): the pages where that caption starts
        a text block, or, when no page has one there, the pages where it follows a line of its block."""
        first, after = set(), set()
        for rx in self.forms(kind, n):
            for k, t, starts in self.captions:
                if rx.match(t):
                    (first if starts else after).add(k)
        return first or after

    def float_pages(self, kind, n):
        """Candidate pages of a numbered figure, table or algorithm: its own caption's, else (a subfigure) its
        parent's when that is on exactly one page."""
        pages = self.caption_pages(kind, n)
        m = SUBFIGURE.fullmatch(n)
        if not pages and m:
            parent = self.caption_pages(kind, m.group(1))
            if len(parent) == 1:
                return parent
        return pages

    def tag_pages(self, n):
        return set(self.tags.get(f"({n})", ()))

    def resolve(self, objects):
        """objects: dicts with "family" (figure, table, equation or None), "n" and "pages" (candidate pages). Sets
        "page" on each (None when it has no page). A family's destinations break ties only when at least one object
        placed on one page has a destination of that family, and every such destination is on its object's page.
        Returns the families used."""
        agree = defaultdict(lambda: [0, 0])          # family -> [agreeing, disagreeing]
        for o in objects:
            d = self.dests.get(f"{o['family']}.{o['n']}") if o["family"] else None
            if len(o["pages"]) == 1 and d is not None:
                agree[o["family"]][0 if d in o["pages"] else 1] += 1
        trusted = {f for f, (a, b) in agree.items() if a and not b}
        for o in objects:
            if len(o["pages"]) == 1:
                o["page"] = next(iter(o["pages"]))
            else:
                d = self.dests.get(f"{o['family']}.{o['n']}") if o["family"] in trusted else None
                o["page"] = d if d in o["pages"] else None
        return trusted


def destinations(doc):
    """name -> 1-based page of the PDF's named destinations."""
    try:
        names = doc.resolve_names()
    except Exception:
        return {}
    return {k: v["page"] + 1 for k, v in names.items() if isinstance(v, dict) and isinstance(v.get("page"), int)
            and v["page"] >= 0}


# ---------- a bundle's figures, tables and equations ----------
DISPLAY = re.compile(r"(?m)^\*\*(Figure|Table) ([^*\n]+?)\.\*\*")      # the title the writers give each figure and table
HEADING = re.compile(r"(?m)^(?:#{1,6} |\*\*(?:Figure|Table|Algorithm|Eq\.|Unnumbered equation)\b)[^\n]*")
STATED = re.compile(r"\(page (\d+) of the PDF")
LISTS = (("Figure", "figures"), ("Table", "tables"))


def numbers(e):
    """An equation entry's printed numbers."""
    return [str(n) for n in (e.get("numbers") or ([e["number"]] if e.get("number") else []))]


def shown_as(kind, o):
    """The number in the title the writers give a figure or table entry: **Figure 3.**, **Table 2, part 1.**"""
    return str(o["number"]) + (f", part {o['part']}" if kind == "Table" and o.get("part") else "")


def _page_box(x, n_pages):
    """(page, bbox) of an equations.json entry when both are well formed, else None."""
    try:
        p, b = int(str(x["page"])), [float(v) for v in x["bbox"]]
    except (KeyError, TypeError, ValueError):
        return None
    if not 1 <= p <= n_pages or len(b) != 4 or not all(math.isfinite(v) for v in b) or b[2] <= b[0] or b[3] <= b[1]:
        return None
    return p, b


UNNUMBERED = re.compile(r"(?m)^\*\*(Figure|Table) \(unnumbered\)\.\*\*[^\n]*\n(?:[ \t]*\n)*\*Image: `figures/([^`/\n]+)\.png`")
FIGURE_OR_TABLE = re.compile(rf"(?:{SUPP})?(?:{LABELS['Figure']}|{LABELS['Table']})")


def unnumbered_sections(md):
    """(kind, id) -> the offset in paper.md of each **Figure (unnumbered).** or **Table (unnumbered).** title whose image
    line (its next line with text) names figures/<id>.png."""
    out = defaultdict(list)
    for m in UNNUMBERED.finditer(md):
        out[(m.group(1), m.group(2))].append(m.start())
    return out


def body_size(dict_pages):
    """The body text size: the span size (to 0.1 pt) that prints the most characters of the PDF; 0 when it prints none."""
    sizes = Counter()
    for blocks in dict_pages:
        for b in blocks:
            if b.get("type") == 0:
                for l in b["lines"]:
                    for s in l["spans"]:
                        sizes[round(s["size"], 1)] += len(s["text"].strip())
    return sizes.most_common(1)[0][0] if sizes else 0


def body_paragraph(b, width, size):
    """A body paragraph: a text block of two or more lines, at least 30% of the page wide, at least 80% of whose
    characters are in the body size (within 0.3 pt)."""
    if b.get("type") != 0 or len(b["lines"]) < 2 or b["bbox"][2] - b["bbox"][0] < 0.3 * width:
        return False
    spans = [s for l in b["lines"] for s in l["spans"]]
    n_all = sum(len(s["text"].strip()) for s in spans)
    return bool(n_all) and sum(len(s["text"].strip()) for s in spans if abs(s["size"] - size) <= 0.3) >= 0.8 * n_all


def inside(a, box):
    """The share of rectangle a's area that is inside box. A rectangle less than a point wide or high (a rule, a dot) is
    first grown by half a point on each side across it."""
    try:
        x0, y0, x1, y1 = (float(v) for v in a)
    except (TypeError, ValueError):
        return 0.0
    if not all(math.isfinite(v) for v in (x0, y0, x1, y1)):
        return 0.0
    x0, x1 = sorted((x0, x1))
    y0, y1 = sorted((y0, y1))
    if x1 - x0 < 1:
        x0, x1 = x0 - 0.5, x1 + 0.5
    if y1 - y0 < 1:
        y0, y1 = y0 - 0.5, y1 + 0.5
    w, h = min(x1, box[2]) - max(x0, box[0]), min(y1, box[3]) - max(y0, box[1])
    return max(w, 0.0) * max(h, 0.0) / ((x1 - x0) * (y1 - y0))


def box_lines(blocks, box, line_text, body):
    """The text lines of one page's text_dict blocks that are more than half inside box, in order, each as (text, in a
    body paragraph, starts a caption). body(block) says whether a block is a body paragraph. A line starts a caption
    when it has a caption's shape and does not follow a line of its block that ends mid-sentence (as in Paper)."""
    out = []
    for b in blocks:
        if b.get("type") != 0:
            continue
        in_body, prev = None, ""
        for l in b["lines"]:
            t = line_text(l).strip()
            if not t:
                continue
            if inside(l["bbox"], box) > 0.5:
                if in_body is None:
                    in_body = body(b)
                out.append((t, in_body, bool(CAPTION_SHAPE.match(t)) and not continues_sentence(prev)))
            prev = t
    return out


def has_graphic(page, box):
    """Whether the page prints an image at least 80% inside box, or a drawn path whose own rectangle is more than half
    inside it."""
    if any(inside(i["bbox"], box) >= 0.8 for i in page.get_image_info()):
        return True
    return any(inside(d["rect"], box) > 0.5 for d in page.get_drawings())


def numbered_for(line, man):
    """Whether a numbered figure or table entry of the manifest, or a subfigure of that number, has a printed form that
    starts line."""
    for kind, key in LISTS:
        for o in man.get(key, []):
            if o.get("number"):
                n = str(o["number"])
                m = SUBFIGURE.fullmatch(n)
                if any(rx.match(line) for rx in Paper.forms(kind, n) + (Paper.forms(kind, m.group(1)) if m else [])):
                    return True
    return False


def place(md, man, out, doc, dict_pages, line_text):
    """The page each figure, table and equation entry of the manifest is printed on, as this module finds it from the
    PDF and the bundle's own text, with counts and the boxes of the unnumbered figures and tables placed:
    ({("figures", i): page or None, ("tables", i): ..., ("equations", i): ...}, counts, {("figures", i): {"line":
    paper.md line of its title, "text": the lines in its box, read from the PDF}, ...}). dict_pages are the PDF's
    text_dict blocks, page by page; line_text(line) reads one line.

    A numbered figure or table is placed only when paper.md shows its title (**Figure 3.**) exactly once and no other
    entry claims that title; the kind its caption is looked for under is the title's. A numbered equation is placed
    when every one of its numbers is on the same page and no other entry claims one of them. An unnumbered equation is
    placed only on the PDF route, on the page out/equations.json states for it, when paper.md shows its display
    exactly once and that display is the glyphs printed in the stated box (meaning.display_in_box). An unnumbered
    figure or table is placed only on the PDF route, on the page the manifest states for it, when no other figure or
    table has its id, paper.md shows exactly one title of its kind (**Figure (unnumbered).**) whose image line names
    figures/<id>.png, and the stated box holds what the module docstring says. Two stated boxes (of displays or of
    unnumbered figures and tables) that overlap on one page give neither object a page. A table part has no page.

    counts["numbered objects written as unnumbered"] counts the unnumbered figures and tables whose stated box holds
    exactly one line that starts a caption, and that line is a Figure or Table number no numbered entry has."""
    paper = Paper(page_lines([page.rect.width for page in doc], dict_pages, line_text), destinations(doc))
    shown = Counter(DISPLAY.findall(md))
    claimed = Counter((kind, shown_as(kind, o)) for kind, key in LISTS for o in man.get(key, []) if o.get("number"))
    eq_claims = Counter(n for e in man.get("equations", []) for n in numbers(e))
    objs, why = [], {}
    for kind, key in LISTS:
        for i, o in enumerate(man.get(key, [])):
            if not o.get("number"):
                continue
            t = (kind, shown_as(kind, o))
            # "(unnumbered)" is the title of an unnumbered entry, never a number
            if shown[t] != 1 or claimed[t] != 1 or o.get("part") or t[1] == "(unnumbered)":
                why[(key, i)] = "title"
                continue
            n = str(o["number"])
            objs.append({"entry": (key, i), "family": FAMILY[kind], "n": n, "pages": paper.float_pages(kind, n)})
    eq_objs = defaultdict(list)
    for i, e in enumerate(man.get("equations", [])):
        ns = numbers(e)
        if ns and any(eq_claims[n] != 1 for n in ns):
            why[("equations", i)] = "title"
        elif ns:
            for n in ns:
                o = {"entry": ("equations", i), "family": "equation", "n": n, "pages": paper.tag_pages(n)}
                objs.append(o)
                eq_objs[i].append(o)
    trusted = paper.resolve(objs)
    pages = {o["entry"]: o["page"] for o in objs if o["entry"][0] != "equations"}
    for i, os in eq_objs.items():
        ps = {o["page"] for o in os}
        pages[("equations", i)] = ps.pop() if len(ps) == 1 and None not in ps else None
        if None not in ps and len(ps) > 1:
            why[("equations", i)] = "numbers on different pages"
    for o in objs:
        if o["page"] is None:
            why.setdefault(o["entry"], "tie" if len(o["pages"]) > 1 else "not found")
    # the boxes stated for displays (out/equations.json) and for unnumbered figures and tables (the manifest)
    pub = []
    f = out / "equations.json"
    if f.exists():
        try:
            pub = json.loads(f.read_text())
        except ValueError:
            pub = []
    pub = [x for x in pub if isinstance(x, dict)] if isinstance(pub, list) else []
    ids = Counter(str(x.get("id")) for x in pub)
    boxes = {str(x.get("id")): _page_box(x, len(doc)) for x in pub if ids[str(x.get("id"))] == 1}
    pdf = man.get("route") == "pdf"
    fig_ids = Counter(str(o.get("id")) for _, key in LISTS for o in man.get(key, []))
    un_boxes = {(key, i): _page_box(o, len(doc)) for _, key in LISTS for i, o in enumerate(man.get(key, []))
                if pdf and not o.get("number") and fig_ids[str(o.get("id"))] == 1}
    stated = [(("display", k), v) for k, v in boxes.items() if v] + [(k, v) for k, v in un_boxes.items() if v]
    overlapping = set()
    for a in range(len(stated)):
        for b in range(a + 1, len(stated)):
            (ka, (pa, ba)), (kb, (pb, bb)) = stated[a], stated[b]
            if pa == pb and min(ba[2], bb[2]) > max(ba[0], bb[0]) and min(ba[3], bb[3]) > max(ba[1], bb[1]):
                overlapping |= {ka, kb}
    man_ids = Counter(str(e.get("id")) for e in man.get("equations", []))
    n_unnumbered = n_boxed = 0
    for i, e in enumerate(man.get("equations", [])):
        eid = str(e.get("id"))
        if ("display", eid) in overlapping or man_ids[eid] != 1:
            pages[("equations", i)] = None
            why.setdefault(("equations", i), "overlapping box" if ("display", eid) in overlapping else "title")
        if numbers(e):
            continue
        n_unnumbered += 1
        pages[("equations", i)] = None
        pb = boxes.get(eid) if pdf and ("display", eid) not in overlapping and man_ids[eid] == 1 else None
        shows = re.findall(r"(?m)^\*\*Unnumbered equation \(" + re.escape(eid) + r"\)\.\*\*\n+```text\n(.*?)```", md, re.S)
        if pb and len(shows) == 1 and meaning.display_in_box(shows[0], doc[pb[0] - 1], pb[1]):
            pages[("equations", i)] = pb[0]
            n_boxed += 1
    # unnumbered figures and tables: the box stated for each, read from the PDF
    sections = unnumbered_sections(md)
    placed_forms = defaultdict(list)       # page -> the caption forms of the numbered figures and tables placed there
    for kind, key in LISTS:
        for i, o in enumerate(man.get(key, [])):
            if o.get("number") and pages.get((key, i)):
                n = str(o["number"])
                m = SUBFIGURE.fullmatch(n)
                placed_forms[pages[(key, i)]] += Paper.forms(kind, n) + (Paper.forms(kind, m.group(1)) if m else [])
    size = body_size(dict_pages)
    held_boxes, n_figtab, written = {}, 0, 0
    for kind, key in LISTS:
        for i, o in enumerate(man.get(key, [])):
            if o.get("number"):
                continue
            n_figtab += 1
            pages[(key, i)] = None
            pb = _page_box(o, len(doc)) if pdf else None
            if not pb:
                continue
            page = doc[pb[0] - 1]
            held = box_lines(dict_pages[pb[0] - 1], pb[1], line_text,
                             lambda b, w=page.rect.width: body_paragraph(b, w, size))
            caps = [t for t, _, starts in held if starts]
            if len(caps) == 1 and FIGURE_OR_TABLE.match(caps[0]) and not numbered_for(caps[0], man):
                written += 1
            secs = sections.get((kind, str(o.get("id"))), [])
            if (un_boxes.get((key, i)) and len(secs) == 1 and (key, i) not in overlapping
                    and not any(in_body for _, in_body, _ in held)
                    and not any(starts and any(rx.match(t) for rx in placed_forms[pb[0]]) for t, _, starts in held)
                    and (held if kind == "Table" else has_graphic(page, pb[1]))):
                pages[(key, i)] = pb[0]
                held_boxes[(key, i)] = {"line": md.count("\n", 0, secs[0]), "text": "\n".join(t for t, _, _ in held)}
    for key in ("figures", "tables", "equations"):
        for i in range(len(man.get(key, []))):
            pages.setdefault((key, i), None)
    numbered = [k for k in pages if k[0] != "equations" and man[k[0]][k[1]].get("number")
                or k[0] == "equations" and numbers(man["equations"][k[1]])]
    counts = Counter("placed" if pages[k] else why.get(k, "not found") for k in numbered)
    counts["unnumbered equations"], counts["unnumbered equations placed"] = n_unnumbered, n_boxed
    counts["unnumbered figures and tables"], counts["unnumbered figures and tables placed"] = n_figtab, len(held_boxes)
    counts["numbered objects written as unnumbered"] = written
    counts["destination families"] = len(trusted)
    return pages, counts, held_boxes


def stated_pages(md, man, out, pages):
    """The pages the bundle states for a figure, table or equation that are not the page place() found for it (None
    is never equal), counted by where the statement is: "paper.md" for "(page N of the PDF" under a figure's or
    table's title (an unnumbered one's entry is the one with the id its image line names; under anything else the
    statement has no object to check), "equations.json" and "tables" for the page fields the writers put there,
    "other" for a page field anywhere else in out/."""
    bad = Counter()
    shown, un_page = {}, defaultdict(list)
    for kind, key in LISTS:
        for i, o in enumerate(man.get(key, [])):
            if not o.get("number"):
                un_page[(kind, str(o.get("id")))].append(pages.get((key, i)))
            elif shown_as(kind, o) != "(unnumbered)":
                shown[(kind, shown_as(kind, o))] = pages.get((key, i))
    un_at = {at: entry for entry, ats in unnumbered_sections(md).items() for at in ats}
    heads = [(m.start(), m.group()) for m in HEADING.finditer(md)]
    for m in STATED.finditer(md):
        at, h = next(((p, t) for p, t in reversed(heads) if p < m.start()), (None, ""))
        if at in un_at:
            got = un_page.get(un_at[at], [])
            got = got[0] if len(got) == 1 else None
        else:
            d = DISPLAY.match(h)
            got = shown.get(d.groups()) if d else None
        if got != int(m.group(1)):
            bad["paper.md"] += 1
    eq_page = {str(e.get("id")): pages.get(("equations", i)) for i, e in enumerate(man.get("equations", []))}
    tab_page = {str(t.get("id")): pages.get(("tables", i)) for i, t in enumerate(man.get("tables", []))}
    ids = Counter(str(t.get("id")) for t in man.get("tables", [])) + Counter(str(e.get("id")) for e in man.get("equations", []))

    def same(v, page):
        return page is not None and str(v).strip() == str(page)

    def walk(x, where, known):
        if isinstance(x, dict):
            for k, v in x.items():
                if k in ("page", "pages") and v not in (None, "", []):
                    if known is None or k != "page" or not same(v, known()):
                        bad[where if known is not None else "other"] += 1
                walk(v, where, None)
        elif isinstance(x, list):
            for v in x:
                walk(v, where, None)

    for f in sorted(out.rglob("*.json")):
        try:
            d = json.loads(f.read_text())
        except (ValueError, UnicodeDecodeError):
            continue
        rel = f.relative_to(out).as_posix()
        if rel == "equations.json" and isinstance(d, list):
            for x in d:
                eid = str(x.get("id")) if isinstance(x, dict) else None
                walk(x, "equations.json", (lambda eid=eid: eq_page.get(eid) if ids[eid] == 1 else None))
        elif re.fullmatch(r"tables/[^/]+\.json", rel) and isinstance(d, dict):
            walk(d, "tables", (lambda s=f.stem: tab_page.get(s) if ids[s] == 1 else None))
        else:
            walk(d, "other", None)
    return bad

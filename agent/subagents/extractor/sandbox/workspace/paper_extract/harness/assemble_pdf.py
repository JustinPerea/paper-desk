#!/usr/bin/env python3
"""PDF route (no TeX source on arXiv): build work/manifest.json and out/ from the PDF's text layer.

Words come from the PDF text layer exactly as printed; PyMuPDF's layout model (pymupdf.layout) supplies reading
order and box classes (heading, text, caption, table, picture, formula, page header/footer). Engines are only
proposers: an optional Docling adapter proposes LaTeX for display equations, and a proposal is used only if its
letters, digits and operators match the glyphs the PDF prints for that display (meaning.glyph_check).
Scanned PDFs (no text layer) are OCRed with ocrmypdf first; the report then says accounting is against OCR text.
Writes the same out/ formats as the TeX route (paper.md, paper.slim.md, parts/, index.json, equations.json,
references.json, figures/, tables/) plus out/equations/eqN.png crops.
usage: assemble_pdf.py <paper_dir>
"""
import csv, io, json, os, pathlib, re, shutil, sys, unicodedata
from collections import Counter
import pymupdf
import safe_exec
import pairing
import table_grid
from pymupdf4llm.helpers.document_layout import parse_document
from texmath import tex_to_text
from views import Views, auto_header, count_tokens
from pdftext import ACCENTS, footnote_marks, mark_boxes, script_words, text_dict
import hyphenation
from meaning import glyph_check, _letters as meaning_letters
from glyphs import repair, UNKNOWN, engine_readings, glyph_at, same_letter, _fold as glyph_fold
from eqlayout import CMEX_BIG_OPS, cmex_text, layout as eq_layout, layout_marked as eq_layout_marked

P = pathlib.Path(sys.argv[1]).resolve()
W, A, O, R = P / "work", P / "agent", P / "out", P / "raw"
W.mkdir(exist_ok=True)
O.mkdir(exist_ok=True)
for sub in ("figures", "tables", "equations"):
    shutil.rmtree(O / sub, ignore_errors=True)
    (O / sub).mkdir()
shutil.rmtree(W / "figsrc", ignore_errors=True)
(W / "figsrc").mkdir()
for sub, dest in (("data", O / "figures"), ("code", O / "code")):
    for f in sorted((A / sub).glob("*")) if (A / sub).is_dir() else []:
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(f, dest / f.name)
meta = json.loads((R / "metadata.json").read_text())
STAMP = re.compile(r"arXiv:\d{4}\.\d{4,5}v\d+\s*\[[^\]\n]+\]\s*\d{1,2}\s+\w{3}\s+\d{4}")
CAPTION = re.compile(r"^\s*(?P<label>(?P<sup>(?:Supplementary|SUPPLEMENTARY)\s+)?"
                     r"(?:(?:Fig\.|Figure|FIG\.|FIGURE)\s*(?P<fn>S?\d+[a-z]?(?![A-Za-z]))|(?:Table|TABLE)\s*(?P<tn>S?\d+[a-z]?(?![A-Za-z])|[IVX]+)))"
                     r"(?P<sep>\s*[.:|]?\s*)")


def cap_number(m, key):
    """The printed number; "Supplementary Figure 4" is numbered S4 (its printed label is kept with the object)."""
    n = m.group(key)
    return "S" + n if m.group("sup") and re.fullmatch(r"\d+[a-z]?", n) else n


# ---------- text layer, OCR for scans ----------
def has_text_layer(pdf):
    doc = pymupdf.open(pdf)
    chars = [len(p.get_text().strip()) for p in doc]
    return sum(c >= 200 for c in chars) >= 0.5 * len(chars)


src_pdf, text_pdf, ocr = R / "paper.pdf", "raw/paper.pdf", None
_ocr_out, _ocr_meta = W / "ocr.pdf", W / "ocr_prepass.json"
if _ocr_out.exists() and _ocr_meta.exists() and json.loads(_ocr_meta.read_text()).get("ran"):
    src_pdf, text_pdf = _ocr_out, "work/ocr.pdf"
    ocr = "PyMuPDF + Tesseract pre-pass (work/ocr.pdf) generated the text layer; every word below is OCR output, not text the PDF stored"
elif not has_text_layer(src_pdf):
    out = W / "ocr.pdf"
    if True:
        exe = safe_exec.which("ocrmypdf")
        if not exe:
            sys.exit("scanned PDF (no text layer) and ocrmypdf not found: install it (pip install ocrmypdf)")
        if not out.exists():
            # ocrmypdf calls tesseract and ghostscript from PATH; keep its own bin directory on PATH too
            env = dict(os.environ, PATH=f"{pathlib.Path(exe).parent}:/usr/local/bin:{os.environ.get('PATH', '')}")
            safe_exec.run([exe, "--skip-text", "--output-type", "pdf", "--quiet", str(src_pdf), str(out)], check=True, env=env)
        src_pdf, text_pdf = out, "work/ocr.pdf"
        ver = safe_exec.run([exe, "--version"], capture_output=True, text=True).stdout.strip()
        ocr = f"ocrmypdf {ver} (Tesseract) added the text layer; every word below is OCR output, not text the PDF stored"
glyph_fix = {"unmapped": 0}
if not ocr:      # glyphs the text layer maps to no character: work/text.pdf maps them (glyphs.py)
    fixed, glyph_fix = repair(src_pdf, P)
    if fixed:
        src_pdf, text_pdf = fixed, "work/text.pdf"
un_glyphs = json.loads((W / "glyphs/unmapped.json").read_text())["glyphs"] if glyph_fix["unmapped"] else []
glyph_id_at = glyph_at(un_glyphs)
unverified_glyphs = {g["id"] for g in un_glyphs if not (g["label_source"] or "").startswith("exact")}
glyph_votes, glyph_vote_eqs = {}, {}     # unknown glyph id -> Counter of characters checked proposals read there
doc = pymupdf.open(src_pdf)
layout = parse_document(str(src_pdf), use_ocr=False, force_text=True)
_fm = footnote_marks(doc)
marks = mark_boxes(doc, _fm)
# numbers that start a footnote, per page: a raised number with none on its page or the next is a citation, an
# affiliation mark (written ^{16}, like ^{1,2}) or an exponent, not a footnote reference. A numbered affiliation list
# at the end of a paper looks like footnotes: counted for the whole PDF, it made c² in 1602.03837 read c[^2]
note_defs = {}
AFFIL_PAGES = getattr(footnote_marks, "affiliation_pages", set())
for _p, _keys in _fm.items():
    if _p in AFFIL_PAGES:
        continue          # numbered affiliations: their numbers label the list, the authors' marks point to it
    _blocks = doc[_p].get_text("dict")["blocks"]
    note_defs[_p] = {_blocks[bi]["lines"][li]["spans"][k]["text"].strip() for bi, li, k in _keys if k == 0}


def unknown_glyph_lines():
    """Lines that print a glyph the text layer maps to no character (shown as ⍰): [(page, text around it)]."""
    found = []
    for p in doc:
        for blk in p.get_text("dict")["blocks"]:
            for l in blk.get("lines", []):
                t = "".join(s["text"] for s in l["spans"])
                if UNKNOWN in t:
                    k = t.index(UNKNOWN)
                    found.append((p.number + 1, " ".join(t[max(0, k - 30):k + 25].split())))
    return found


broken_math = unknown_glyph_lines()


# ---------- optional engine adapter: Docling formula LaTeX ----------
def docling_formulas():
    """[{page, bbox (top-left origin), latex}] from Docling's formula model, cached in work/docling/. Used only when
    PAPER_EXTRACT_DOCLING is on (1, on, yes or true): the sandbox has no Docling, and a docling that happens to be on
    a local PATH would make a run's equations differ from production's."""
    if os.environ.get("PAPER_EXTRACT_DOCLING", "").lower() not in ("1", "on", "yes", "true"):
        return None, "Docling not enabled"
    cache = W / "docling/formulas.json"
    if cache.exists():
        d = json.loads(cache.read_text())
        return d["formulas"], d["engine"]
    exe = safe_exec.which("docling")
    if not exe:
        return None, "not installed (put the docling executable on PATH to enable)"
    (W / "docling").mkdir(exist_ok=True)
    r = safe_exec.run([exe, str(src_pdf), "--to", "json", "--output", str(W / "docling"), "--enrich-formula",
                        "--no-ocr", "--no-tables", "--image-export-mode", "placeholder"], capture_output=True, text=True)
    js = next((f for f in (W / "docling").glob("*.json") if f.name != "formulas.json"), None)
    if r.returncode or js is None:
        return None, f"failed (exit {r.returncode}): {r.stderr.strip().splitlines()[-1] if r.stderr.strip() else ''}"
    d = json.loads(js.read_text())
    ver = re.search(r"Docling version:\s*(\S+)", safe_exec.run([exe, "--version"], capture_output=True, text=True).stdout)
    engine = f"Docling {ver.group(1) if ver else '?'} (formula enrichment model)"
    forms = []
    for t in d["texts"]:
        if t.get("label") == "formula" and t.get("prov") and t.get("text"):
            pr = t["prov"][0]
            h = d["pages"][str(pr["page_no"])]["size"]["height"]
            bb = pr["bbox"]
            forms.append({"page": pr["page_no"], "bbox": [bb["l"], h - bb["t"], bb["r"], h - bb["b"]], "latex": t["text"]})
    cache.write_text(json.dumps({"engine": engine, "formulas": forms}, indent=1, ensure_ascii=False))
    return forms, engine


proposals, engine = docling_formulas()


# ---------- boxes → text ----------
def rect(b):
    return pymupdf.Rect(b.x0, b.y0, b.x1, b.y1)


def clean_text(t, font="", big_ops=False):
    """A span's text without control codes or private-use glyphs (fonts with no usable character map), with
    extension-font codes mapped. TeX's big operators are mapped only with big_ops, for the glyphs an equation is
    checked against (Σ, not X); region text keeps the letter, which the validator matches glued (Σ_k → "Pk")."""
    t = cmex_text(t, font, big_ops)
    return re.sub(r"[\x00-\x08\x0b-\x1f\x7f\ue000-\uf8ff]", "", t)


def span_text(s, pno, k, spans):
    t = s["text"]
    if re.match(r"CMEX|LMMathExtension", s.get("font", ""), re.I) and t.strip() and all(c in CMEX_BIG_OPS for c in t.strip()):
        return cmex_text(t.strip(), s["font"])      # TeX's big operators extract as ASCII characters, in two sizes
    t = clean_text(t, s.get("font", ""))
    for x0, y0, x1, y1, mt in marks.get(pno, []):
        if mt and t.strip() == mt and abs(s["bbox"][0] - x0) < 1 and abs(s["bbox"][1] - y0) < 1:
            if re.fullmatch(r",?[a-z]", mt):      # a note letter: Heefner,^{1,a}; ^{a} Deceased, April 2012
                return "^{" + mt + "}" + (" " if k == 0 else "")
            if mt.isdigit():
                if k == 0:
                    return "^{" + mt + "} " if pno in AFFIL_PAGES else f"[^{mt}]: "
                return f"[^{mt}]" if mt in note_defs.get(pno, set()) | note_defs.get(pno + 1, set()) else "^{" + mt + "}"
            return "^{" + mt + "}" if re.search(r"\d", mt) else mt      # raised citation numbers: context^{1,2}
    prev = spans[k - 1] if k > 0 else None
    if s["flags"] & 1 and t.strip() and prev is not None and s["size"] < 0.9 * prev["size"] \
            and s["bbox"][3] < prev["bbox"][3] - 0.15 * prev["size"]:   # raised and smaller, not a footnote mark: R^2
        t = t.strip()
        return "^" + (t if len(t) == 1 else "{" + t + "}")
    return t


_raw = {}


def raw_spans(pno):
    """The page's spans in content-stream order, with their geometry (the layout model merges same-font spans)."""
    if pno not in _raw:
        _raw[pno] = [dict(s, used=False, line=(bi, li)) for bi, blk in enumerate(text_dict(doc[pno], accents=True)["blocks"])
                     for li, l in enumerate(blk.get("lines", [])) for s in l["spans"]]
    return _raw[pno]


_line_cache = {}      # id(line) -> (line, spans): the entry holds the line, so its id is not reused while cached


def fold_accents(t):
    """Text without its accents, for comparing a raw span (accents merged into their letters, ě) with the layout
    model's text of the same line (the accent as its own glyph, ˇe)."""
    t = "".join(c for c in unicodedata.normalize("NFD", t) if not unicodedata.combining(c) and c not in ACCENTS)
    return t.replace("ı", "i").replace("ȷ", "j")


def line_spans(l, pno):
    """The text of a layout line from the PDF's own spans: those whose centre lies in the line's box, used only when
    they hold exactly the line's characters (otherwise the layout model's spans)."""
    if (c := _line_cache.get(id(l))) and c[0] is l:
        return c[1]
    r = pymupdf.Rect(l["bbox"]) + (-0.5, -1.5, 0.5, 1.5)
    hit = [s for s in raw_spans(pno) if not s["used"]
           and r.contains(pymupdf.Point((s["bbox"][0] + s["bbox"][2]) / 2, (s["bbox"][1] + s["bbox"][3]) / 2))]
    chars = lambda spans: Counter(fold_accents("".join(s["text"] for s in spans)).replace(" ", "").replace("\u00a0", ""))
    lay = chars(l["spans"])
    unknown = lay.pop("\ufffd", 0)      # glyphs the layout model could not map (TeX's cmex Σ prints "P")
    if hit and sum(chars(hit).values()) == sum(lay.values()) + unknown and not lay - chars(hit):
        for s in hit:
            s["used"] = True
    else:
        hit = l["spans"]
    _line_cache[id(l)] = (l, hit)
    return hit


def box_lines(b, pno):
    if not b.textlines and b.boxclass not in ("picture", "table", "formula"):
        return clip_lines(doc[pno], rect(b))      # e.g. footers on an OCR text layer come without text lines
    out = []
    for l in b.textlines or []:
        sp = line_spans(l, pno)
        parts = []
        for k, s in enumerate(sp):
            t = span_text(s, pno, k, sp)
            # an asymmetric error 410 +160/−180: the lower bound is set smaller, below the raised upper bound
            low = k >= 2 and t.strip() and parts and parts[-1].startswith("^") and not t.startswith(("^", "[^")) \
                and s.get("size", 10) < 0.9 * sp[k - 2].get("size", 10) \
                and s["bbox"][1] >= sp[k - 1]["bbox"][1] + 0.3 * sp[k - 1].get("size", 10)
            if low and s["bbox"][0] < sp[k - 1]["bbox"][2] - 0.3 * sp[k - 1].get("size", 10):
                t = "_{" + t.strip() + "}"
            # a subscript of the superscript (e^{γ_g}): smaller again, after it and lower, still above the baseline
            elif low and s.get("size", 10) < 0.9 * sp[k - 1].get("size", 10) and s["bbox"][3] < sp[k - 2]["bbox"][3] \
                    and s["bbox"][0] - sp[k - 1]["bbox"][2] < 0.15 * s.get("size", 10):
                sup = parts.pop()[1:]
                t = "^{" + (sup[1:-1] if sup.startswith("{") else sup) + "_{" + t.strip() + "}}"
            # the layout model drops whitespace-only spans ("Nature", " ", "596"): restore the space from the gap
            # spans from different PDF text lines (a superscript stacked over a subscript) are separate words
            gap = s["bbox"][0] - sp[k - 1]["bbox"][2]
            if parts and t and not t[0].isspace() and not parts[-1][-1:].isspace() and not t.startswith(("_{", "^{")) \
                    and (gap > 0.15 * s.get("size", 10) or s.get("line", 0) != sp[k - 1].get("line", 0)):
                parts.append(" ")
            if t:
                parts.append(t)
        out.append(unicodedata.normalize("NFC", radical_groups(merge_scripts("".join(parts).strip()), l["bbox"], pno)))
    return [x for x in out if x]


_draw = {}


def radical_groups(t, lbox, pno):
    """An inline radical's extent is the bar printed from the √'s right end, either a rule or a run of filler glyphs
    (APS PDFs set it as 'ﬃﬃﬃ', blank once repaired); the text read under the bar is grouped: √2Ec/(1+En/Ec) →
    √(2Ec/(1 + En/Ec)). Left unchanged unless the glyphs under the bar are found, in order, right after the √."""
    if "√" not in t:
        return t
    if pno not in _draw:
        _draw[pno] = [d["rect"] for d in doc[pno].get_drawings() if d["rect"].height < 1.5 and d["rect"].width > 2]
    y0, y1 = lbox[1] - 6, lbox[3] + 1
    sp = [s for s in raw_spans(pno) if s["bbox"][3] > y0 and s["bbox"][1] < y1
          and s["bbox"][2] > lbox[0] - 1 and s["bbox"][0] < lbox[2] + 1]
    pos = 0
    for root in sorted((s for s in sp if s["text"].strip() == "√"), key=lambda s: s["bbox"][0]):
        rx1, ry0, ry1 = root["bbox"][2], root["bbox"][1], root["bbox"][3]
        bars = [s["bbox"][2] for s in sp if len(s["text"]) >= 2 and not s["text"].strip(" \u00a0ﬀﬁﬂﬃﬄ")
                and abs(s["bbox"][0] - rx1) < 1.5 and s["bbox"][1] < ry1 and s["bbox"][3] > ry0]
        bars += [r.x1 for r in _draw[pno] if abs(r.x0 - rx1) < 1.5 and ry0 - 2 < r.y0 < (ry0 + ry1) / 2]
        if not bars:
            continue
        bx1 = max(bars)
        body = "".join(s["text"] for s in sorted(sp, key=lambda s: s["bbox"][0]) if s is not root and s["text"].strip(" \u00a0ﬀﬁﬂﬃﬄ")
                       and rx1 - 0.5 < (s["bbox"][0] + s["bbox"][2]) / 2 < bx1 + 0.5
                       and lbox[1] - 1 < (s["bbox"][1] + s["bbox"][3]) / 2 < lbox[3] + 1)   # not the line above
        body = re.sub(r"\s", "", body)
        k = t.find("√", pos)
        if k < 0:
            break
        j, n = k + 1, 0
        while j < len(t) and n < len(body):
            if t[j] == body[n]:
                n += 1
            elif not (t[j].isspace() or t[j] in "_^{}"):
                break
            j += 1
        pos = k + 1
        if n == len(body) and len(body) > 1 and not (t[k + 1:j].startswith("(") and t[k + 1:j].endswith(")")):
            t = t[:k + 1] + "(" + t[k + 1:j] + ")" + t[j:]
            pos = j + 2
    return t


_SCRIPT_PAIR = re.compile(r"(?<!\[)\^(\{[^{}]*\}|[^\s{}\[\]^_])([./]?)\^(\{[^{}]*\}|[^\s{}\[\]^_])")


def merge_scripts(t):
    """Raised pieces set one after another are one superscript: 10^−^{6} → 10^{−6}, (…)^{1}/^{3} → (…)^{1/3},
    3.0^+^{0}.^{5} → 3.0^{+0.5} (the PDF stores the sign, digits and point as separate raised spans)."""
    while (t2 := _SCRIPT_PAIR.sub(lambda m: "^{" + m.group(1).strip("{}") + m.group(2) + m.group(3).strip("{}") + "}", t)) != t:
        t = t2
    return t


# how the document writes words inside its lines, for telling a line-end word split from a compound's own hyphen
EVIDENCE = hyphenation.Evidence()
for pg in layout.pages:
    for b in pg.boxes:
        EVIDENCE.add_block([" ".join(s["text"] for s in l["spans"]) for l in b.textlines or []])


def join_lines(lines):
    """One paragraph from its lines: hyphenation.join_lines (line-end hyphens, URLs broken across lines)."""
    return hyphenation.join_lines(lines, EVIDENCE)


def carry_on(para, text):
    """A paragraph broken by a column or page change goes on in the next box when that box starts in lower case or
    with "(" and the paragraph does not end a sentence. Returns the two joined by the same rules as a line break
    inside a box (a word hyphenated at the break is put back together), or None when text starts a new paragraph."""
    if para is not None and re.match(r"^[a-z(]", text) and not re.search(r"[.!?:]$", para):
        return join_lines([para, text])
    return None


def join_split_refs(refs, numbered):
    """The layout model can split one reference in two ("5. Howard, … medRxiv" | "https://doi.org/… (2026)."): in a
    numbered list (numbered=True) an entry without a number continues the one before; otherwise only one starting in
    lower case or a URL. Any short token closed by . ) or ] counts as a number here: OCR prints "(20)", "19)", "12]"
    or "uy)". The two are joined by the same rules as a line break inside a box."""
    out = []
    for r in refs:
        cont = not re.match(r"^(?:\[\w+\]|[\[(]?\w{1,3}[.)\]])\s", r) if numbered \
            else bool(re.match(r"^(?:[a-z]|https?://|doi[:.])", r))
        if out and cont:
            out[-1] = join_lines([out[-1], r])
        else:
            out.append(r)
    return out


def clip_lines(page, r, unreadable=None):
    """Text printed inside a region, line by line, in block order. Lines whose font has no character map (only
    control codes) are left out and counted in unreadable[0]."""
    out = []
    for b in text_dict(page, accents=True, clip=r)["blocks"]:
        for l in b.get("lines", []):
            raw = "".join(s["text"] for s in l["spans"])
            t = unicodedata.normalize("NFC", " ".join("".join(clean_text(s["text"], s["font"]) for s in l["spans"]).split()))
            if t:
                out.append(t)
            elif raw.strip() and unreadable is not None:
                unreadable[0] += 1
    return out


def inside(small, big, frac=0.6):
    s = small & big
    return not s.is_empty and s.get_area() >= frac * max(small.get_area(), 1e-6)


# ---------- collect blocks in reading order ----------
items, furniture, front, title_lines = [], [], [], []
seen_heading = False
# the layout model often classes the title as a section heading; a page-1 block before the abstract whose words are
# the arXiv title's words is the title (some papers print it twice, in capitals and in sentence case)
_title_words = set(re.findall(r"[a-z0-9]+", unicodedata.normalize("NFKC", meta.get("title", "")).lower()))
# page 1: blocks between the title and the Abstract heading are the author block, whatever class the layout model gives
_abs_y = min((rect(b).y0 for b in layout.pages[0].boxes
              if re.match(r"^\s*(Abstract|ABSTRACT)\b", " ".join(box_lines(b, 0)))), default=None) if layout.pages else None
def is_title(lines):
    w = re.findall(r"[a-z0-9]+", unicodedata.normalize("NFKC", " ".join(lines)).lower())
    return bool(w) and sum(x in _title_words for x in w) >= 0.8 * len(w)
for pg in layout.pages:
    pno = pg.page_number - 1
    page = doc[pno]
    pics = [rect(b) for b in pg.boxes if b.boxclass == "picture"]
    for b in pg.boxes:
        r, cls = rect(b), b.boxclass
        if cls in ("page-header", "page-footer"):
            t = " ".join(" ".join(box_lines(b, pno)).split())
            if t:
                furniture.append({"page": pno + 1, "kind": cls, "text": t})
            continue
        if cls in ("text", "list-item", "caption", "footnote", "section-header", "title") and any(inside(r, q) for q in pics) \
                and not CAPTION.match(" ".join(box_lines(b, pno))):
            continue      # label inside a figure: reported with the figure
        lines = [STAMP.sub("", l).strip() for l in box_lines(b, pno)]
        lines = [l for l in lines if l]
        if cls not in ("picture", "table", "formula") and not lines:
            continue
        if not seen_heading and pno == 0 and (cls == "title" or cls == "section-header" and is_title(lines)):
            title_lines += lines
            continue
        if not seen_heading and pno == 0 and title_lines and cls == "section-header" and _abs_y is not None \
                and r.y1 <= _abs_y + 1:
            front += lines
            continue
        if cls == "section-header" or (pno == 0 and lines and re.match(r"^(Abstract|ABSTRACT)\b", lines[0])):
            seen_heading = True
        if not seen_heading and pno == 0 and cls in ("text", "list-item", "caption", "footnote"):
            front += lines
            continue
        items.append({"cls": cls, "page": pno + 1, "rect": r, "lines": lines, "box": b})


class _PartBox:
    """Part of a layout block (text cut out of a block, a grid found in one, a table block cut in two): what the code
    after this reads from a layout box."""

    def __init__(self, boxclass, rect, textlines=None, table=None):
        self.boxclass, self.textlines, self.table = boxclass, textlines or [], table
        self.x0, self.y0, self.x1, self.y1 = rect


def _centre(bb):
    return pymupdf.Point((bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2)


_drawn, _words = {}, {}


def page_drawings(page):
    """The boxes of a page's drawings and the page's width, read once per page (page numbered from 1)."""
    if page not in _drawn:
        _drawn[page] = ([d["rect"] for d in doc[page - 1].get_drawings()], doc[page - 1].rect.width)
    return _drawn[page]


def page_words(page):
    """The (x0, y0, x1, y1) of a page's words from its text layer, read once per page (page numbered from 1)."""
    if page not in _words:
        _words[page] = [tuple(w[:4]) for w in doc[page - 1].get_text("words")]
    return _words[page]


def _text_part(it, keep, cls):
    """A text item holding only the spans of it whose centres keep() accepts, line by line, read as box_lines reads a
    layout block (the spans are the ones its lines already matched), or None when no text is left."""
    pno, tl = it["page"] - 1, []
    for l in it["box"].textlines or []:
        sp = [x for x in line_spans(l, pno) if keep(_centre(x["bbox"]))]
        if sp:
            nl = dict(l, spans=sp, bbox=[min(x["bbox"][0] for x in sp), min(x["bbox"][1] for x in sp),
                                         max(x["bbox"][2] for x in sp), max(x["bbox"][3] for x in sp)])
            _line_cache[id(nl)] = (nl, sp)
            tl.append(nl)
    if not tl:
        return None
    r = pymupdf.Rect(min(l["bbox"][0] for l in tl), min(l["bbox"][1] for l in tl), max(l["bbox"][2] for l in tl), max(l["bbox"][3] for l in tl))
    box = _PartBox(cls, r, tl)
    lines = [x for x in (STAMP.sub("", x).strip() for x in box_lines(box, pno)) if x]
    return {**it, "cls": cls, "rect": r, "lines": lines, "box": box} if lines else None


def _wrap_split(it):
    """A text block holding ruled tables set in its right-hand column, with body text wrapped round them on the left
    (pairing.wrap_tables): the body text, then each table's caption and grid, as items, or None. Each span goes to
    one part (pairing.wrap_part)."""
    if it["cls"] not in ("text", "caption") or not it["box"].textlines or doc[it["page"] - 1].rotation:
        return None      # a rotated page is left alone: its rules and gutter are not horizontal and vertical
    pno, r = it["page"] - 1, it["rect"]
    labels = []      # spans that start a table caption's label, read with the spans after them ("Table", "3", …)
    for l in it["box"].textlines:
        sp = [x for x in line_spans(l, pno) if x["text"].strip()]
        for k, x in enumerate(sp):
            t = " ".join(y["text"].strip() for y in sp[k:k + 4])
            if (m := CAPTION.match(t)) and m.group("tn") and not re.match(r"[a-z]", t[m.end():]):
                labels.append(tuple(x["bbox"]))
    if not labels:
        return None
    page = doc[pno]
    words = [w for w in page_words(it["page"]) if r.contains(_centre(w))]
    # a rule: a drawing at most 1 pt high and at least 10 pt wide (shorter ones are underlines and marks)
    rules = [tuple(d) for d in page_drawings(it["page"])[0] if d.height <= 1 and d.width >= 10]
    # a reference inside a sentence ("(Table 3)") fails wrap_table's inset, gutter or rules test; the block's other
    # caption labels end a table's run of rules, and a second table in the column is found from its own label
    kept = pairing.wrap_tables(tuple(r), labels, words, rules)
    sw = [w[:4] for w in script_words(page)]
    while kept:
        # a table whose caption does not read as a table caption, or whose grid has no cells, is dropped, and the
        # parts are assigned again without it, so its words go back to the body
        parts = []
        for k, (cap_b, grid_b) in enumerate(kept):
            cells = pairing.grid_cells(grid_b, sw)
            cap = _text_part(it, lambda c, k=k: pairing.wrap_part(kept, (c.x, c.y)) == ("caption", k), "caption")
            m = CAPTION.match(cap["lines"][0]) if cap else None
            if not cells or not m or not m.group("tn") or re.match(r"[a-z]", cap["lines"][0][m.end():]):
                break
            grid_r = pymupdf.Rect(grid_b)
            table = {"bbox": list(grid_r), "row_count": len(cells), "col_count": len(cells[0]), "cells": cells,
                     "extract": [["" for _ in row] for row in cells], "markdown": None}
            grid = {**it, "cls": "table", "rect": grid_r, "lines": [], "box": _PartBox("table", grid_r, table=table)}
            parts += [cap, grid]
        else:
            body = _text_part(it, lambda c: pairing.wrap_part(kept, (c.x, c.y)) is None, it["cls"])
            return [dict(x, split_from=it["box"]) for x in [body] + parts if x]
        kept = kept[:k] + kept[k + 1:]
    return None


# a ruled table in the right-hand column of a text block, the body text wrapped round it, that the layout model read as
# one text block (2611.33896 Table 3): the body text stays where the block was, then the caption and the grid
items = [x for it in items for x in (_wrap_split(it) or [it])]

# a caption the layout model split in two ("…Section 23" / "of WSJ)"): the unlabeled part joins the labeled one
merged = []
for it in items:
    prev = merged[-1] if merged else None
    if prev and it["cls"] == "caption" and prev["cls"] in ("caption", "text") and prev["page"] == it["page"] \
            and prev["lines"] and CAPTION.match(prev["lines"][0]) and it["lines"] and not CAPTION.match(it["lines"][0]) \
            and 0 <= it["rect"].y0 - prev["rect"].y1 < 6 and it["rect"].x0 < prev["rect"].x1:
        prev["lines"] += it["lines"]
        prev["rect"] |= it["rect"]
        continue
    # a caption that runs over the page break: its tail opens the next page in lower case
    if prev and it["cls"] in ("text", "caption") and prev["cls"] in ("caption", "text") and prev["lines"] \
            and CAPTION.match(prev["lines"][0]) and it["page"] == prev["page"] + 1 and it["lines"] \
            and re.match(r"^[a-z(]", it["lines"][0]) and not re.search(r"[.!?]$", prev["lines"][-1]) \
            and prev["rect"].y1 > 0.75 * doc[prev["page"] - 1].rect.height:
        prev["lines"] += it["lines"]
        continue
    merged.append(it)
items = merged

# ---------- captions ↔ pictures / tables ----------
# the rules live in pairing.py, which reads only the blocks' class, page, rect and lines (so they can be tested
# without PyMuPDF)
_front_blocks = []      # page-1 caption blocks the collection above put in the author block
for b in (layout.pages[0].boxes if layout.pages and front else []):
    if b.boxclass in ("caption", "text") and not any(it["box"] is b or it.get("split_from") is b for it in items):
        _ls = [l for l in (STAMP.sub("", l).strip() for l in box_lines(b, 0)) if l]
        if _ls and CAPTION.match(_ls[0]):
            _front_blocks.append({"cls": b.boxclass, "page": 1, "rect": rect(b), "lines": _ls, "box": b})
_front_skipped = []
pairing.recover_front_captions(items, _front_blocks, front, CAPTION, skipped=_front_skipped)
for _b in _front_skipped:
    print(f"pairing: a caption on page {_b['page']} sits under its picture or table but its lines were not found in "
          f"the author block, so it stays there: {_b['first_line'][:80]!r}")
def _rows_of(it):
    # a rotated page is left alone: its caption bands are not horizontal
    return None if doc[it["page"] - 1].rotation else pairing.table_rows(it["box"].table)


def _words_in(it):
    r = it["rect"]
    return [w for w in page_words(it["page"]) if r.x0 <= (w[0] + w[2]) / 2 <= r.x1 and r.y0 <= (w[1] + w[3]) / 2 <= r.y1]


# a table block with a table caption inside it holds more than one table (pairing.cut_tables): each part gets only
# its own rows of the layout model's grid (pairing.part_table)
items = pairing.cut_tables(items, CAPTION, _rows_of, _words_in)
for it in items:
    if "cut" in it:
        it["box"] = _PartBox("table", it["rect"], table=pairing.part_table(it["box"].table, it["cut"], it["rect"]))

pairing.pair(items, CAPTION, drawn=page_drawings)


# every block in reading order with its class and owner: evidence for agents, and for debugging the pairing above
_ids = {id(it): k for k, it in enumerate(items)}
(W / "layout_items.json").write_text(json.dumps([{
    "k": k, "page": it["page"], "cls": it["cls"], "bbox": [round(v, 1) for v in it["rect"]],
    "first_line": (it["lines"] or [""])[0][:90], "n_lines": len(it["lines"]),
    **({"caption": it["caption"].group("label").strip()} if it.get("caption") else {}),
    **({"objs": [_ids[id(o)] for o in it["objs"]]} if it.get("objs") else {}),
    **({"owned": True} if it.get("owned") else {}), **({"continued": True} if it.get("continued") else {}),
} for k, it in enumerate(items)], indent=0, ensure_ascii=False))

# ---------- render ----------
man = {"route": "pdf", "text_pdf": text_pdf, "ocr": ocr, "glyph_repair": glyph_fix, "broken_math_glyphs": len(broken_math), "src_root": "work/figsrc", "labels": {}, "bibliography": [],
       "prompts": [], "source_comments": [], "abstract": None, "figures": [], "tables": [], "equations": [],
       "furniture": furniture, "equation_engine": engine, "equation_source": "docling" if proposals is not None else "layout",
       "title_block": {"author": front, "source_text": "\n".join(title_lines + front)}}
V = Views(O, meta, man)
missing = []


def agent_file(rel):
    f = A / rel
    if f.exists():
        return f.read_text().strip()
    if rel not in missing:
        missing.append(rel)
    return None


def esc(c):
    return " ".join((c or "").split()).replace("|", "\\|")


def figure_region(cap, objs):
    """Where a captioned figure is printed: its objects' boxes, or with none the drawings above its caption."""
    page = doc[cap["page"] - 1]
    region = pymupdf.Rect()
    for o in objs:
        region |= o["rect"]
    if any(o["cls"] == "table" for o in objs):
        # a chart read as a table: its box can stop inside the frames and bars it draws, so it grows to the drawings
        # it cuts through (pairing.grow_to_frames)
        region = pymupdf.Rect(pairing.grow_to_frames(tuple(region), cap["rect"], page_drawings(cap["page"])[0],
                                                     page.rect.width))
    if not objs:
        # no picture or table block (a chart drawn as paths that the layout model read as text): the drawings and
        # small labels above the caption, in its column
        stops = [o["rect"] for o in items if o["page"] == cap["page"] and o is not cap
                 and (o.get("caption") or o["cls"] in ("picture", "table", "formula"))]
        lines = [(pymupdf.Rect(l["bbox"]), max(sp["size"] for sp in l["spans"]), sum(len(sp["text"]) for sp in l["spans"]))
                 for b in text_dict(page)["blocks"] for l in b.get("lines", []) if l["spans"]]
        drawn = pairing.drawn_region(cap["rect"], page_drawings(cap["page"])[0], lines, stops, page.rect.width,
                                     page.rect.height)
        if drawn:
            region = pymupdf.Rect(drawn)
    return region


def crop_with_claims(region, claimed, has_text):
    """A figure's crop and the claimed text listed with the figure but outside its crop. The crop grows over each
    claimed block when the figure's own crop prints text-layer words (has_text). When it prints none, the crop stays
    as it is and the claimed blocks' text is returned to be listed and kept as source text: meaning.check_figure_text
    reads text off the figure's image (OCR) only when the crop's file holds no text lines, so a claimed label must not
    turn that check off (2611.32084 Figures 4, 7 and 8: "(a) (b)" printed above figures whose labels are outlines)."""
    if has_text:
        for c in claimed:
            region |= c["rect"]
        return region, []
    return region, [join_lines(c["lines"]) for c in claimed]


def figure_block(cap, objs):
    m = cap["caption"]
    n = cap_number(m, "fn")
    fid = f"fig{n}"
    page = doc[cap["page"] - 1]
    region = pymupdf.Rect(cap["region"]) if "region" in cap else figure_region(cap, objs)
    # text the figure prints around its objects (claim_figure_text)
    region, beside = crop_with_claims(region, cap.get("claimed", []), not region.is_empty and bool(clip_lines(page, region)))
    rest = join_lines(cap["lines"])[m.end():].strip()
    label = m.group("label").strip()
    images, source = [], None
    if not region.is_empty:
        page.get_pixmap(dpi=150, clip=region).save(O / "figures" / f"{fid}.png")
        (W / "figures_hires").mkdir(exist_ok=True)       # for reading small labels; not part of the bundle
        page.get_pixmap(dpi=300, clip=region).save(W / "figures_hires" / f"{fid}.png")
        images.append(f"figures/{fid}.png")
        inner = clip_lines(page, region, unreadable := [0])
        drawn = sum(1 for d in page.get_drawings() if inside(d["rect"], region, 0.5))
        is_scanned_page = drawn < 10 and any(
            (pymupdf.Rect(im["bbox"]) & page.rect).get_area() >= 0.35 * max(1.0, page.rect.get_area())
            for im in page.get_image_info(xrefs=True) if im.get("xref")
        )
        if (inner and not ocr and not is_scanned_page) or drawn >= 10:     # vector figure: a cropped PDF for chart_points.py (OCR text inside a scanned picture does not make it vector)
            # Gently pad the vector crop by up to 4 pt (avoiding caption/body text) so edge tick labels aren't clipped
            vreg = (region + (-4, -4, 4, 4)) & page.rect
            for blk in items:
                if blk["page"] == cap["page"] and (blk is cap or (not blk.get("owned") and blk["cls"] in ("text", "section-header", "title"))):
                    br = blk["rect"]
                    if not (vreg & br).is_empty:
                        if br.y0 >= region.y1 - 1:
                            vreg.y1 = min(vreg.y1, max(region.y1, br.y0 - 0.5))
                        elif br.y1 <= region.y0 + 1:
                            vreg.y0 = max(vreg.y0, min(region.y0, br.y1 + 0.5))
                        elif br.x0 >= region.x1 - 1:
                            vreg.x1 = min(vreg.x1, max(region.x1, br.x0 - 0.5))
                        elif br.x1 <= region.x0 + 1:
                            vreg.x0 = max(vreg.x0, min(region.x0, br.x1 + 0.5))
            if vreg.is_empty:
                vreg = region
            sub = pymupdf.open()
            sp = sub.new_page(width=vreg.width, height=vreg.height)
            sp.show_pdf_page(sp.rect, doc, page.number, clip=vreg)
            sub.save(W / "figsrc" / f"{fid}.pdf")
            source = f"{fid}.pdf"
    else:
        inner, unreadable = [], [0]
    legend_md, legend_src = "", []
    for lg in cap.get("legends", []):
        lp = doc[lg["page"] - 1]
        grid = [[esc(c) for c in r] for r in regrid(lg["box"].table or {}, lp)]
        if grid:
            w = max(len(r) for r in grid)
            grid = [r + [""] * (w - len(r)) for r in grid]
            legend_md += ("\n\n*Table printed with the figure, between the image and the caption (cells from the PDF "
                          "text layer):*\n\n" + "\n".join(["| " + " | ".join(grid[0]) + " |", "|" + "---|" * w]
                                                       + ["| " + " | ".join(r) + " |" for r in grid[1:]]))
        legend_src += clip_lines(lp, lg["rect"])
    man["figures"].append({"id": fid, "number": n, "caption": rest, "page": str(cap["page"]),
                           "bbox": [round(v, 1) for v in region] if not region.is_empty else None,
                           "source_file": source, "sources": [source] if source else [],
                           "source_text": "\n".join(cap["lines"] + inner + beside + legend_src)})
    body = agent_file(f"figures/{fid}.md")
    files = ([A / "data" / f"{fid}.json"] if (A / "data" / f"{fid}.json").exists() else []) + sorted(
        (A / "data").glob(f"{fid}_*.json"))
    data = "".join(f" · data: `figures/{p.name}`" for p in files)
    if body:
        body = V.part(fid, body, "figure transcription", data)
    else:
        note = "> **Extraction note:** no transcription written for this figure yet."
        auto = ("Text printed inside the figure, machine-extracted from the PDF text layer in block order "
                "(positions and meaning not interpreted):\n\n" + "\n".join(f"- {l}" for l in inner + beside)) if inner + beside else None
        body = note + ("\n\n" + V.part(fid, auto, "figure text") if auto else "")
        if unreadable[0]:
            k = unreadable[0]
            body += (f"\n\n> {k} text line{'s are' if k > 1 else ' is'} printed inside this figure in a font with no "
                     f"character map in the PDF, so {'they' if k > 1 else 'it'} cannot be extracted; read the image.")
    shots = ", ".join(f"`{i}`" for i in images) or "none (no picture found for this caption)"
    return (f"**Figure {n}.** {rest}".rstrip() + f"\n\n*Printed label: \"{label}\". Image: {shots} (page {cap['page']} of "
            f"the PDF, cropped). The transcription below was written during extraction; it is not text from the paper.*"
            f"\n\n{body}{legend_md}")


_page_text = {}


def page_text(page):
    """What the table grid (table_grid) reads from a page: its words (pdftext.script_words), each PDF text line's
    font and direction keyed (block, line) as the words number them, and its horizontal rules."""
    if page.number not in _page_text:
        _page_text.clear()
        _page_text[page.number] = (script_words(page), table_grid.line_info(page.get_text("rawdict")),
                                   table_grid.hrules(page.get_drawings()))
    return _page_text[page.number]


def regrid(t, page):
    """Rows of cell text for a layout table, from the PDF's words (table_grid.regrid)."""
    words, info, rules = page_text(page)
    return table_grid.regrid(t, words, join_lines, info, rules)[0]


def rows_from_words(page, region, starts):
    """Rows rebuilt from the PDF's words in a region: one row per printed line, each word in the column whose
    start (from the table part above) is the last one left of the word's centre."""
    words = [w for w in script_words(page) if region.contains(pymupdf.Point((w[0] + w[2]) / 2, (w[1] + w[3]) / 2))]
    lines = []
    for w in sorted(words, key=lambda w: ((w[1] + w[3]) / 2, w[0])):
        yc = (w[1] + w[3]) / 2
        if lines and abs(lines[-1][0] - yc) < 3:
            lines[-1][1].append(w)
        else:
            lines.append([yc, [w]])
    rows = []
    for _, ws in lines:
        row = [[] for _ in starts]
        for w in sorted(ws, key=lambda w: w[0]):
            xc = (w[0] + w[2]) / 2
            row[max([k for k, s in enumerate(starts) if s <= xc + 1] or [0])].append(w[4])
        rows.append([" ".join(c) for c in row])
    return rows


TABLE_OV = json.loads((A / "table_overrides.json").read_text()) if (A / "table_overrides.json").exists() else {}


def apply_overrides(rows, ov):
    """agent/table_overrides.json on the PDF route: structure only (cells are joined, never rewritten), plus header
    names and a note as on the TeX route. Indices are 0-based rows/columns of the CSV written without overrides."""
    for a, b in sorted(ov.get("merge_columns", []), reverse=True):
        rows = [r[:a] + [" ".join(x for x in r[a:b + 1] if x)] + r[b + 1:] for r in rows]
    for a, b in sorted(ov.get("merge_rows", []), reverse=True):
        rows[a:b + 1] = [[" ".join(x for x in col if x) for col in zip(*rows[a:b + 1])]]
    if ov.get("header_rows", 1) > 1:
        k = ov["header_rows"]
        rows = [[" / ".join(x for x in col if x) for col in zip(*rows[:k])]] + rows[k:]
    elif ov.get("header_rows") == 0:      # no header printed: an empty header row, so the first row stays data
        rows = [[""] * max(len(r) for r in rows)] + rows
    if ov.get("columns"):
        rows[0] = [esc(c) for c in ov["columns"]] + rows[0][len(ov["columns"]):]
    return rows


def table_block(cap, objs):
    m = cap["caption"]
    n = cap_number(m, "tn")
    num = n if re.fullmatch(r"S?\d+[a-z]?", n) else str(sum(1 for t in man["tables"] if t["number"]) + 1)   # roman → sequential
    tid = f"table{int(num):02d}" if num.isdigit() else f"table_{num}"
    rest = join_lines(cap["lines"])[m.end():].strip()
    label = m.group("label").strip()
    ov = TABLE_OV.get(tid) or TABLE_OV.get(num) or {}
    rows, src = [], list(cap.get("lead", []))
    for o in objs:
        t = o["box"].table or {}
        page = doc[o["page"] - 1]
        words, info, rules = page_text(page)
        raw, starts = table_grid.grid(t, words, join_lines, info, rules)
        repeat = None    # the header row printed again on a continuation page: given once, listed as excluded
        if rows and raw and len(raw[0]) == len(rows[0]) and any("\n" in (c or "") for c in raw[0]) and \
                all(esc((c or "").split("\n")[0]) == h for c, h in zip(raw[0], rows[0])):
            repeat = [(c or "").split("\n")[0] for c in raw[0]]
            raw[0] = ["\n".join((c or "").split("\n")[1:]) for c in raw[0]]   # fused into the first data row
        grid = [[esc(c) for c in r] for r in raw]
        if rows and grid and grid[0] == rows[0]:
            repeat = raw[0]
            grid = grid[1:]
        if repeat:
            furniture.append({"page": o["page"], "kind": "repeated table header",
                              "text": " ".join(" ".join((c or "").split()) for c in repeat)})
        rows += grid
        src += clip_lines(page, o["rect"])
        if o.get("absorbed") and starts:
            region = pymupdf.Rect()
            for x in o["absorbed"]:
                region |= x["rect"]
            rows += [[esc(c) for c in r] for r in rows_from_words(page, region, starts)]
            src += clip_lines(page, region)
    pages = sorted({cap["page"]} | {o["page"] for o in objs})
    man["tables"].append({"id": tid, "number": num, "caption": rest, "page": str(cap["page"]),
                          "pages": [str(p) for p in pages], "source_text": "\n".join(cap["lines"] + src)})
    if rows:
        rows = [[esc(x)] for x in cap.get("lead", [])] + rows
        width = max(len(r) for r in rows)
        rows = table_grid.merge_wrapped([r + [""] * (width - len(r)) for r in rows])
        rows = apply_overrides(rows, ov) if ov else rows
        width = max(len(r) for r in rows)
        buf = io.StringIO()
        csv.writer(buf).writerows([[c.replace("\\|", "|") for c in r] for r in rows])
        (O / "tables" / f"{tid}.csv").write_text(buf.getvalue())
        md = "\n".join(["| " + " | ".join(rows[0]) + " |", "|" + "---|" * width] + ["| " + " | ".join(r) + " |" for r in rows[1:]])
        body = V.part(tid, md, f"table ({len(rows) - 1} rows)", f" · CSV: `tables/{tid}.csv`")
        tail = f"\n\n*Data: `tables/{tid}.csv`*"
    else:
        body = V.part(tid, "```text\n" + "\n".join(src) + "\n```", "table text (no cell grid detected)")
        tail = ""
    span = f" Printed across pages {pages[0]}–{pages[-1]}; the header row repeated on later pages is given once." \
        if len(pages) > 1 else ""
    note = f"\n\n{ov['notes']}" if ov.get("notes") else ""
    return f"**Table {num}.** {rest}".rstrip() + f"\n\n*Printed label: \"{label}\".{span}*\n\n{body}{tail}{note}"


eq_count = 0
n_checked = n_passed = 0


def tidy_latex(tex):
    """Engines emit token-spaced LaTeX (P _ { \\max }, I _ { b a r r i }); whitespace only, meaning unchanged."""
    # text groups print their spaces (\text{ if v has no error }): set aside, joined only when fully letter-spaced
    kept = []
    def keep(m):
        body = m.group(2).strip()
        if re.fullmatch(r"\S(?: \S)+", body):
            body = body.replace(" ", "")
        kept.append(m.group(1).rstrip() + "{" + body + "}")
        return f" \x00{len(kept) - 1}\x00 "
    tex = re.sub(r"(\\(?:text|textrm|textit|textbf|mbox)\s*)\{([^{}]*)\}", keep, tex)
    tex = re.sub(r"\{((?: ?[A-Za-z]){3,}) ?\}", lambda m: "{" + m.group(1).replace(" ", "") + "}", tex)
    tex = re.sub(r"\s*([_^])\s*", r"\1", tex)
    tex = re.sub(r"([_^{])\s+", r"\1", tex)
    tex = re.sub(r"\s+\}", "}", tex)
    # math-italic words come letter-spaced (I n v e s t m e n t); in math mode the spacing is not printed
    tex = re.sub(r"(?<![\\A-Za-z])[A-Za-z](?:[ ]+[A-Za-z](?![A-Za-z]))+",
                 lambda m: m.group(0).replace(" ", ""), tex)
    # upright names and spaced digits print without the spaces too: \mathrm{L 2 n o r m} → L2norm, 1 0^4 → 10^4
    tex = re.sub(r"(\\(?:mathrm|operatorname|mathit|mathbf)\s*)\{([A-Za-z0-9 ]+)\}",
                 lambda m: m.group(1).rstrip() + "{" + m.group(2).replace(" ", "") + "}", tex)
    tex = re.sub(r"(?<![\\A-Za-z\d])\d(?: +\d)+(?!\d)", lambda m: m.group(0).replace(" ", ""), tex)
    tex = re.sub(r"(?<![\w.])(\d+) ?\. ?(\d+)(?![\w.])", r"\1.\2", tex)       # 0 . 5 → 0.5
    # letters and digits spaced apart print as one run (L 2 norm → L2norm); a command name keeps its space (\sum k)
    toks = re.findall(r"\\[A-Za-z]+|\\.|\s+|[A-Za-z0-9]+|.", tex)
    out = []
    for k, t in enumerate(toks):
        if t.isspace() and 0 < k < len(toks) - 1 and re.fullmatch(r"[A-Za-z0-9]+", toks[k - 1]) \
                and re.fullmatch(r"[A-Za-z0-9]+", toks[k + 1]) and not (k >= 2 and toks[k - 2] == "\\"):
            continue
        out.append(t)
    tex = " ".join("".join(out).split())
    tex = re.sub(r"\s*\x00(\d+)\x00\s*", lambda m: " " + kept[int(m.group(1))] + " ", tex).strip()
    return re.sub(r"\s+([_^])", r"\1", tex)


# Characters an engine confuses that the PDF's glyphs settle: (printed, proposed, pattern in the LaTeX, replacement).
# A correction is applied only when the check's difference is exactly those characters, one for one.
CONFUSABLE = [("⋆", "*", r"(?<![\\A-Za-z])\*", lambda tex: r"\\star "),
              ("I", "l", r"(?<![\\A-Za-z])l(?![A-Za-z])", lambda tex: "I"),
              (">", "→", r"\\(?:rightarrow|to)(?![A-Za-z])\s*", lambda tex: "> "),
              # a calligraphic V read as nu: written as the display's other V's are
              ("V", "ν", r"\\nu(?![A-Za-z])\s*", lambda tex: r"\\mathcal{V} " if re.search(r"\\mathcal\s*\{\s*V\s*\}", tex) else "V ")]


def repair_proposal(tex, glyphs, checked, tags, unmapped):
    """Narrow corrections of an engine's LaTeX that the printed glyphs settle: confusable characters (* for ⋆, l for
    I), a printed underscore read as a subscript minus (PCC_{-} spot for PCC_spot), and words cut short or missing a
    letter where the printed run of letters supplies exactly the missing ones (I_{barri} → I_{barrier}, Muti →
    Multi). Returns (repaired LaTeX, [changes]) when the repaired proposal passes the full glyph check, else None."""
    changes = []
    ok, miss, extra = glyph_check(tex_to_text(tex), checked, tags, unmapped)
    miss = Counter({k: v for k, v in miss.items() if not k.startswith("word")})
    extra = Counter(extra)
    # the engine copied the printed tag (also one printed outside the display's box) and invented something after it
    # (ResNet: "(1) \quad c/e")
    for t in tags or re.findall(r"\\q?quad\s*\(\s*(\d+[a-z]?)\s*\)", tex):
        m = re.search(rf"(?:\\q?quad\s*)?(?:\\tag\{{{re.escape(t)}\}}|\(\s*{re.escape(t)}\s*\))", tex)
        if m and tex[m.end():].strip():
            rest = Counter(c for c in tex_to_text(tex[m.end():]) if c.isalnum() or c in extra)   # "\\" renders as ";"
            if rest and not (rest - extra):
                changes.append(f"text after the copied tag ({t}) dropped (characters {', '.join(sorted(rest.elements()))})")
                tex, extra = tex[:m.start()].rstrip(), extra - rest
    for printed, proposed, pat, rep in CONFUSABLE:
        n = len(re.findall(pat, tex))
        if n and miss[printed] >= n and extra[proposed] == n:
            tex = re.sub(pat, rep(tex), tex)
            miss[printed] -= n; extra[proposed] -= n
            changes.append(f"{proposed} → {printed} (×{n})" if n > 1 else f"{proposed} → {printed}")
    # a printed name with an underscore (pcc_ct, cos_spot) read as a subscript, its first part sometimes spelled
    # with letters swapped: \ pc {c}_{-} ct, \cos_{S} spot, \text{spare}_{-} ct
    for a, b in sorted(set(re.findall(r"(?<![A-Za-z])([A-Za-z]{2,})_([A-Za-z]{2,})(?![A-Za-z])", glyphs))):
        pat = re.compile(r"(?:\\(?:text|mathrm|operatorname)\s*\{\s*|\\\s+|\\(?=[A-Za-z]))?((?:[A-Za-z]\s*[{}]?\s*)+?)\}?\s*_\s*"
                         r"\{\s*[^{}]{0,2}\}\s*" + re.escape(b) + r"(?![A-Za-z])")
        for m in reversed(list(pat.finditer(tex))):
            got = re.sub(r"[^A-Za-z]", "", m.group(1))
            if sorted(got) == sorted(a):
                tex = tex[:m.start()] + rf"\mathrm{{{a}\_{b}}}" + tex[m.end():]
                changes.append(f"{got}, subscript, {b} → printed name {a}_{b}")
    n = len(re.findall(r"_\{[^{}]*?,\s*\}", tex))
    if n and miss["·"] >= n:          # an empty slot after a comma in a subscript where the print has a centred dot
        tex = re.sub(r"(_\{[^{}]*?,)\s*\}", r"\1 \\cdot}", tex)
        miss["·"] -= n
        changes.append(f"empty subscript slot → printed · (×{n})" if n > 1 else "empty subscript slot → printed ·")
    n = len(re.findall(r"_\{-\}\s*", tex))
    if n and extra["-"] >= n and glyphs.count("_") >= n:
        tex = re.sub(r"_\{-\}\s*", r"\\_", tex)
        extra["-"] -= n
        changes.append(f"subscript minus → printed underscore (×{n})" if n > 1 else "subscript minus → printed underscore")
    runs = re.findall(r"[^\W\d_]+", re.sub(r"\s+", "", meaning_letters(glyphs)))
    for w in sorted(set(re.findall(r"(?<![\\A-Za-z])[A-Za-z]{3,}(?![A-Za-z])", tex)), key=len, reverse=True):
        if not +miss:
            break
        best = None
        for run in runs:
            for a in range(len(run)):      # w as a subsequence of the run starting at a, gaps filled by missing letters
                if run[a] != w[0]:
                    continue
                k, b = 0, a
                while b < len(run) and k < len(w):
                    k += run[b] == w[k]
                    b += 1
                if k < len(w):
                    continue
                inserted = Counter(run[a:b]) - Counter(w)
                while b < len(run) and miss[run[b]] - inserted[run[b]] > 0:       # letters cut off at the end
                    inserted[run[b]] += 1
                    b += 1
                cand = run[a:b]
                if cand != w and not (inserted - miss) and (best is None or len(cand) < len(best)):
                    best = cand
        uses = len(re.findall(rf"(?<![\\A-Za-z]){w}(?![A-Za-z])", tex))
        if best:
            need = Counter({c: n * uses for c, n in (Counter(best) - Counter(w)).items()})
            if not (need - miss):
                tex = re.sub(rf"(?<![\\A-Za-z]){w}(?![A-Za-z])", best, tex)
                miss -= need
                changes.append(f"{w} → {best}" + (f" (×{uses})" if uses > 1 else ""))
    if not changes:
        return None
    ok, _, _ = glyph_check(tex_to_text(tex), checked, tags, unmapped)
    return (tex, changes) if ok else None


def equation_block(it):
    global eq_count, n_checked, n_passed
    eq_count += 1
    eid = f"eq{eq_count}"
    b, pno = it["box"], it["page"] - 1
    r = it["rect"]
    tags, parts = [], []
    for l in b.textlines or []:
        for s in l["spans"]:
            m = re.fullmatch(r"\s*\((\d+[a-z]?)\)\s*", s["text"])
            if m and s["bbox"][0] > r.x0 + 0.5 * r.width:
                tags.append(m.group(1))
            else:
                parts.append(s["text"])
    # glyphs as the page's own text lines print them, the reading validate.py matches against (layout span order can
    # split a subscript from its base: "𝐼 𝜎 median" where the page text has "𝐼median")
    box = r + (-1, -1, 1, 1)
    # a spacing accent drawn over its glyph (¯ before c) is attached to it as a combining mark (c + U+0304)
    lines = [l for blk in text_dict(doc[pno], accents=True, respace=False)["blocks"] for l in blk.get("lines", [])
             if pymupdf.Rect(l["bbox"]).intersect(box).get_area() > 0.5 * pymupdf.Rect(l["bbox"]).get_area()]
    for l in lines:
        for s in l["spans"]:
            s["text"] = clean_text(s["text"], s["font"], big_ops=True)
    glyphs = " ".join(" ".join("".join(s["text"] for s in l["spans"]) for l in lines).split())
    # glyphs the text layer maps to no character (⍰, see glyphs.py) are left out of the check and counted; a
    # proposal that fails on such a display cannot be told apart from a wrong one, so it is reported as unverifiable
    unmapped = glyphs.count(UNKNOWN)
    broken = unmapped > 0
    checked = " ".join(glyphs.replace(UNKNOWN, " ").split())
    for t in tags:
        glyphs = re.sub(rf"\s*\({re.escape(t)}\)\s*", " ", glyphs).strip()
        checked = re.sub(rf"\s*\({re.escape(t)}\)\s*", " ", checked).strip()
    if not tags:
        m = re.search(r"\((\d+[a-z]?)\)\s*$", glyphs)
        if m:
            tags, glyphs = [m.group(1)], glyphs[:m.start()].strip()
            checked = re.sub(r"\(\d+[a-z]?\)\s*$", "", checked).strip()
    doc[pno].get_pixmap(dpi=200, clip=r + (-2, -2, 2, 2)).save(O / "equations" / f"{eid}.png")
    prop, check = None, None
    if proposals is not None:
        cands = [f for f in proposals if f["page"] == pno + 1]
        def overlap(f):
            q = pymupdf.Rect(f["bbox"]) & r
            return 0 if q.is_empty else q.get_area() / max((pymupdf.Rect(f["bbox"]) | r).get_area(), 1e-6)
        best = max(cands, key=overlap, default=None)
        if best and overlap(best) > 0.3:
            prop = tidy_latex(best["latex"])
            for t in tags:    # the engine may copy the printed tag; the block adds it once
                prop = re.sub(rf"(?:\s*&)*\s*(?:\\q?quad\s*)?(?:\\tag\{{{re.escape(t)}\}}|\(\s*{re.escape(t)}\s*\))\s*$", "", prop)
            ok, miss, extra = glyph_check(tex_to_text(prop), checked, tags, unmapped)
            fixed = None if ok else repair_proposal(prop, glyphs, checked, tags, unmapped)
            if fixed:
                engine_raw, (prop, repairs) = prop, fixed
                ok, miss, extra = glyph_check(tex_to_text(prop), checked, tags, unmapped)
            # "partial": passes only with the display's unknown glyphs left out of the check
            check = {"ok": ok, "status": ("partial" if unmapped else "match") if ok else "unverifiable" if broken else "mismatch",
                     "missing": miss, "extra": extra, "unmapped_glyphs": unmapped,
                     "repairs": fixed[1] if fixed else [], "engine_latex": engine_raw if fixed else None}
            n_checked += 1
            n_passed += ok and not unmapped
            if un_glyphs:
                # a blind reading of the glyphs not verified against the font: hide them (agent labels included),
                # and if the proposal still passes the check without them, read what it puts at each one's spot
                hide = lambda a: glyph_id_at(pno + 1, a["ox"], a["base"]) in unverified_glyphs
                lay, at = eq_layout_marked(doc[pno], box, pick=hide)
                for t in tags:
                    lay = re.sub(rf"[ \t]*\(\s*{re.escape(t)}\s*\)[ \t]*$", "", lay, flags=re.M)
                if at and glyph_check(tex_to_text(prop), " ".join(lay.replace(UNKNOWN, " ").split()), tags, len(at))[0]:
                    for gid, ch in engine_readings(lay, [glyph_id_at(pno + 1, x, y) for x, y in at], tex_to_text(prop)):
                        glyph_votes.setdefault(gid, Counter())[ch] += 1
                        glyph_vote_eqs.setdefault(gid, set()).add(eid)
    num = tags[0] if tags else None
    man["equations"].append({"id": eid, "number": num, "numbers": tags, "page": str(pno + 1),
                             "bbox": [round(v, 1) for v in r], "glyphs": glyphs, "latex": None,
                             "glyphs_checked": checked, "glyphs_unmapped": unmapped,
                             "latex_proposal": prop, "latex_proposal_engine": engine if prop else None,
                             "proposal_check": check, "crop": f"equations/{eid}.png"})
    custom = agent_file(f"equations/{eid}.md")
    if custom:
        crop = f"equations/{eid}.png"
        return custom if crop in custom else custom + f"\n\n*Crop of the printed display: `{crop}`.*"
    head = (f"**Eq. ({tags[0]}).**" if len(tags) == 1 else f"**Eq. ({tags[0]}) to ({tags[-1]}).**" if tags
            else f"**Unnumbered equation ({eid}).**")
    tagtxt = "".join(f" ({t})" for t in tags)
    if check and check["ok"]:
        rendering = " ".join(tex_to_text(prop).split())
        n_extra = sum(check["extra"].values())
        partial = (f" except {unmapped} glyph{'s' if unmapped > 1 else ''} the PDF text layer maps to no character "
                   f"(shown as {UNKNOWN}), which {'were' if unmapped > 1 else 'was'} left out of the check"
                   + (f" ({n_extra} unchecked character{'s' if n_extra > 1 else ''} of the rendering stand for them)"
                      if n_extra else "")) if unmapped else ""
        fix = (f" after {len(check['repairs'])} correction{'s' if len(check['repairs']) > 1 else ''} taken from the printed "
               f"glyphs ({'; '.join(check['repairs'])}; the engine's original LaTeX is in `equations.json`)") if check["repairs"] else ""
        note = (f"*Automatic rendering{' (partly checked)' if unmapped else ''}: LaTeX proposed by {engine}{fix}; its letters, digits and operators match the glyphs "
                f"the PDF prints for this display{partial}{'' if unmapped else ', and its words are printed in the same letter order'}. "
                f"Crop: `{man['equations'][-1]['crop']}`.*")
    elif check and check["status"] == "unverifiable":
        rendering, placed = display_text(pno, box, glyphs, checked, tags, unmapped)
        note = (f"*Automatic rendering: {placed}. {unmapped} of this display's glyphs map to no character in the PDF "
                f"text layer (shown as {UNKNOWN}), so the LaTeX proposed by {engine} could not be fully checked against "
                f"it. Read the crop: `{man['equations'][-1]['crop']}`.*\n\n"
                f"Unverified LaTeX proposal (not checked; compare with the crop before use):\n\n```latex\n{prop}\n```")
    else:
        rendering, placed = display_text(pno, box, glyphs, checked, tags, unmapped)
        why = (f"the LaTeX proposed by {engine} did not match the PDF glyphs (missing "
               + json.dumps(check["missing"], ensure_ascii=False) + ", extra " + json.dumps(check["extra"], ensure_ascii=False)
               + ")") if check else "there is no LaTeX proposal for this display"
        note = f"*Automatic rendering: {placed}. Not engine LaTeX: {why}. Crop: `{man['equations'][-1]['crop']}`.*"
    man["equations"][-1]["rendering"] = ("proposal" if check and check["ok"] else
                                         "layout" if rendering != glyphs else "glyph order")
    return f"{head}\n\n```text\n{rendering}{tagtxt}\n```\n\n{note}"


def display_text(pno, box, glyphs, checked, tags, unmapped):
    """The display rebuilt from glyph positions (eqlayout.py) if it still holds exactly the printed glyphs, else the
    glyphs in text-layer order. Returns (text, how it was made)."""
    lay = eq_layout(doc[pno], box)
    for t in tags:
        lay = re.sub(rf"[ \t]*\(\s*{re.escape(t)}\s*\)[ \t]*$", "", lay, flags=re.M)
    lay = lay.strip()
    if lay and glyph_check(lay, checked, tags, unmapped)[0]:
        return lay, ("the glyphs the PDF prints, placed by where it draws them: scripts (_ ^), limits, fractions "
                     "((a)/(b)), radicals (√) and stacked cases ({ row ; row }) are inferred from glyph positions and "
                     "sizes, not read from a source; its letters, digits and operators match the printed glyphs (check "
                     "the structure against the crop)")
    return glyphs, "the glyphs the PDF prints, in text-layer order; fractions, scripts and stacking are lost"


out, refs, in_refs, para, notes = [], [], False, None, []
ref_src = {}     # page -> the reference list's lines as printed there (the validator's source for the list)
REFHEAD = re.compile(r"^(?:\d+\.?\s*)?(References|REFERENCES|Bibliography|BIBLIOGRAPHY|Literature Cited|Works Cited)\s*$")


def flush():
    global para
    if para is not None:
        out.append(para)
        para = None
    out.extend(notes)
    notes.clear()


pending_floats = []
_orig_flush = flush


def flush():
    _orig_flush()
    if pending_floats:
        out.extend(pending_floats)
        pending_floats.clear()


# ---------- section headings the layout model labelled list-item or text ----------
SECNUM = re.compile(r"^(\d+(?:\.\d+)*|[A-Z](?:\.\d+)+)\.?\s+(?=[^\W\d_])")


def sec_number(text):
    """A heading's section number as a tuple ("4", "2") when the text starts with one and a word follows, else None."""
    m = SECNUM.match(text)
    return tuple(m.group(1).split(".")) if m else None


def _next_part(p):
    return str(int(p) + 1) if p.isdigit() else chr(ord(p) + 1) if len(p) == 1 and p.isalpha() and p < "Z" else None


def follows(a, b):
    """Whether section number b can be the heading right after a: a's first child (4.1 → 4.1.1), the next number at a's
    level (4.1 → 4.2) or at a level above it (4.1 → 5). a is None before the first numbered heading, where only a
    first number (1, A) can come."""
    if a is None:
        return b in (("1",), ("A",))
    if b == a + ("1",):
        return True
    return any(len(b) == n and b[:n - 1] == a[:n - 1] and b[n - 1] == _next_part(a[n - 1]) for n in range(1, len(a) + 1))


def _spans(it):
    pno = it["page"] - 1
    return [s for l in it["box"].textlines or [] for s in line_spans(l, pno) if s.get("text", "").strip()]


def _style(s):
    return re.sub(r"^[A-Z]{6}\+", "", s.get("font", "")), round(s.get("size", 0), 1)


def span_style(it):
    """The set of (font, size) a block's printed spans use: a numbered heading prints its number and words in the
    paper's heading style (2611.27139v1: the number at 10 pt, the words in 8 pt small capitals)."""
    return frozenset(_style(s) for s in _spans(it))


def body_style(items):
    """The (font, size) that prints the most characters of the paper's text blocks."""
    n = Counter()
    for it in items:
        if it["cls"] == "text":
            for s in _spans(it):
                n[_style(s)] += len(s["text"].strip())
    return n.most_common(1)[0][0] if n else None


TOC_LINE = re.compile(r"(?:\.\s*){3,}|…|\s\d+$")


def numbered_headings(items):
    """Blocks the layout model labelled list-item or text that are section headings: one printed line starting with a
    section number that fills a gap in the paper's sequence of numbered headings (1, [2], 2.1; 4.1, [4.2, 4.3], 4.4)
    and set in exactly the spans' style of a section-header block of the same depth. 2611.27139v1 prints "2 ROLE
    INTEGRITY AND THE RI-BENCH SCENARIOS", "4.2 COURT: …" and "4.3 PARLIAMENT: …" in its heading style and the
    layout model labels them list-item. Not taken: a numbered list item, which rarely fills such a gap and is set
    in the body's style (so a paper whose headings are set in the body's style gets nothing from this rule); a
    contents line, which ends with a page number or dot leaders; anything in the reference list. Returns the set of
    id(block)."""
    heads = [it for it in items if not it.get("owned") and it["cls"] == "section-header" and it["lines"]
             and sec_number(join_lines(it["lines"]))]
    body = frozenset([body_style(items)])
    styles = {}
    for it in heads:
        styles.setdefault(len(sec_number(join_lines(it["lines"]))), set()).add(span_style(it))
    head_ids = {id(h) for h in heads}
    seq, in_list = [], False
    for it in items:
        if it.get("owned") or not it["lines"]:
            continue
        t = join_lines(it["lines"])
        if it["cls"] in ("section-header", "title"):
            in_list = bool(REFHEAD.match(t))
        if id(it) in head_ids:
            seq.append((sec_number(t), it, False))
        elif it["cls"] in ("list-item", "text") and not in_list and len(it["lines"]) == 1 and (n := sec_number(t)) \
                and not TOC_LINE.search(t) and (st := span_style(it)) != body and st in styles.get(len(n), ()):
            seq.append((n, it, True))
    out, prev = set(), None
    for k, (n, it, cand) in enumerate(seq):
        if cand:
            nxt = seq[k + 1][0] if k + 1 < len(seq) else None
            if not (follows(prev, n) and (nxt is None or follows(n, nxt))):
                continue
            out.add(id(it))
        prev = n
    return out


NARROW_LETTERS, WIDE_LETTERS = frozenset("iljtfrI"), frozenset("mwMW")


_chars = {}


def page_chars(pno):
    """A page's printed characters, (character, bbox, font size, font name), from the PDF's rawdict. The spans
    raw_spans and line_spans give carry no characters: text_dict (pdftext.py) keeps only each span's text. Text drawn
    invisibly (alpha 0: render mode 3, as a scan's OCR layer is drawn over the page image) prints nothing and is left
    out: its font is the one the OCR tool chose, not the one on the page."""
    if pno not in _chars:
        _chars[pno] = [(c["c"], c["bbox"], s["size"], s["font"]) for b in doc[pno].get_text("rawdict")["blocks"]
                       for l in b.get("lines", []) for s in l["spans"] if s.get("alpha", 255) for c in s["chars"]]
    return _chars[pno]


_pitch = None


def font_pitch(font):
    """Whether a font is fixed-width (monospaced: True, False, or None when unclassified), measured on the narrow and
    wide letters the whole document prints in it, so a font that prints only a few of them in one block is still
    classified. The name is only the key that groups a font's glyphs: neither it nor the font's fixed-pitch flag is read
    (LMMono10 reports flags 12, Inconsolata 4)."""
    global _pitch
    if _pitch is None:
        narrow, wide = {}, {}
        for pno in range(len(doc)):
            for ch, bb, size, f in page_chars(pno):
                if ch in NARROW_LETTERS or ch in WIDE_LETTERS:
                    (narrow if ch in NARROW_LETTERS else wide).setdefault(f, []).append((bb[2] - bb[0]) / max(size, 1e-6))
        _pitch = {f: monospaced(narrow.get(f, []), wide.get(f, [])) for f in set(narrow) | set(wide)}
    return _pitch.get(font)


# an address, which a paper sets in a fixed-width font in running text and reference lists alike: a URL (scheme://,
# //, www.) or an email (name@domain)
ADDRESS = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://|^//|www\.|[^@\s]@[^@\s]+\.[A-Za-z]")


def fixed_width_block(it):
    """True when a block is printed in a fixed-width font: each of its lines with 8 or more letters has 90% of them in
    fonts font_pitch measures as fixed-width, and at least one line has 8. The letters of an address (ADDRESS) are not
    counted, since an address is set that way wherever it is printed. A paragraph with code inline in it has a line
    mostly in its text font, and so has an author's name above a typewriter address. Letters are the PDF's own
    characters (page_chars) whose centre is on one of the block's lines, each line's box padded as line_spans pads it,
    read in the page's order; a short line (a brace, x = f(y) in the math font) says too little and is not judged.
    On the 26 corpus papers, prose lines with code or an identifier inline reach 0.88 and listing lines 1.00 (with
    addresses counted, reference lines that are mostly a URL fill 0.5 to 1.0)."""
    boxes = [pymupdf.Rect(l["bbox"]) + (-0.5, -1.5, 0.5, 1.5) for l in it["box"].textlines or []]
    if not boxes:
        return False
    whole = pymupdf.Rect(boxes[0])
    for r in boxes[1:]:
        whole |= r
    lines = [[] for _ in boxes]          # each line's characters, (character, set in a fixed-width font)
    for ch, bb, size, font in page_chars(it["page"] - 1):
        p = pymupdf.Point((bb[0] + bb[2]) / 2, (bb[1] + bb[3]) / 2)
        if whole.contains(p):
            k = next((k for k, r in enumerate(boxes) if r.contains(p)), None)
            if k is not None:
                lines[k].append((ch, font_pitch(font) is True))
    judged = []
    for chars in lines:
        text = "".join(c for c, _ in chars)
        kept = [chars[i] for m in re.finditer(r"\S+", text) if not ADDRESS.search(m.group())
                for i in range(m.start(), m.end()) if chars[i][0].isascii() and chars[i][0].isalpha()]
        if len(kept) >= 8:
            judged.append((len(kept), sum(f for _, f in kept)))
    return bool(judged) and all(m >= 0.9 * n for n, m in judged)


def monospaced(narrow, wide):
    """True when a font is fixed-width: the narrow letters' median advance is at least 0.9 of the wide ones'. A
    proportional font gives 0.3 to 0.65; under 0.75 is False. None, left unclassified, with fewer than 4 narrow or 2
    wide letters or between the two bounds. Only letters are read: digits have one width in most proportional fonts
    too."""
    if len(narrow) < 4 or len(wide) < 2:
        return None
    r = sorted(narrow)[len(narrow) // 2] / sorted(wide)[len(wide) // 2]
    return True if r >= 0.9 else False if r < 0.75 else None


def code_block(lines):
    """A block's lines as printed, one per line, in a fence with no info string (a ```text fence is an equation's,
    eq_blocks in validate.py): # at a line's start is a comment, never a Markdown heading. The fence is longer than
    any run of backticks inside."""
    fence = "`" * max(3, 1 + max((len(m) for l in lines for m in re.findall(r"`+", l)), default=0))
    return fence + "\n" + "\n".join(lines) + "\n" + fence


def indented_headings(items):
    """Unnumbered section-header blocks that are lines of an indented passage, such as a quoted prompt: 2611.33402v1
    page 11 prints "Work the worker handles well — hand these off by default" inside the prompt excerpt under "Prose
    guidance, …", at x 327.5, with the excerpt's blocks before and after it at 327.7 and 327.6 and the column's edge
    at 306.1. The column edges are where the paper's numbered headings start. A heading at least one body em right of
    its column's edge, whose blocks just before and after it on the page are text starting where it does (within
    1.5 pt), is a line of that passage. A centred heading has body text at the edge around it, a heading at the edge
    (the excerpt's own title) is kept, and a numbered heading starts an edge of its own. Returns the set of
    id(block)."""
    body = body_style(items)
    edges = sorted({round(it["rect"].x0, 1) for it in items if it["cls"] == "section-header" and it["lines"]
                    and sec_number(join_lines(it["lines"]))})
    if not body or not edges:
        return set()
    live = [it for it in items if not it.get("owned") and it["lines"]]
    out = set()
    for k, it in enumerate(live):
        if it["cls"] != "section-header":
            continue
        x = it["rect"].x0
        edge = max((e for e in edges if e <= x + 1.5), default=None)
        if edge is None or x - edge < body[1]:
            continue
        near = [live[j] for j in (k - 1, k + 1) if 0 <= j < len(live)]
        if len(near) == 2 and all(n["page"] == it["page"] and n["cls"] in ("text", "list-item")
                                  and abs(n["rect"].x0 - x) <= 1.5 for n in near):
            out.add(id(it))
    return out


def prose_line_boxes(blocks, width, size):
    """The line boxes of the body paragraphs among a page's text-layer blocks, as validate.py finds them (its
    prose_text): blocks of 2+ lines, at least 30% of the page wide, with at least 80% of their characters within
    0.3 pt of the paper's commonest size. validate.py reads such a block's lines' text, so a word counts as in one
    when it is on one of its lines: the block's own box can be far larger (2611.33896v1 page 1: the paragraph beside
    Figure 1 runs full width under it, so its box covers the figure's legend, which is no line of it)."""
    out = []
    for b in blocks:
        if b["type"] != 0 or len(b["lines"]) < 2 or b["bbox"][2] - b["bbox"][0] < 0.3 * width:
            continue
        sp = [x for l in b["lines"] for x in l["spans"]]
        n = sum(len(x["text"].strip()) for x in sp)
        if n and sum(len(x["text"].strip()) for x in sp if abs(x["size"] - size) <= 0.3) >= 0.8 * n:
            out += [pymupdf.Rect(l["bbox"]) for l in b["lines"]]
    return out


_prose = {}


def prose_rects(pno):
    """prose_line_boxes for a page (numbered from 0), the paper's commonest size counted as validate.py counts it.
    A figure cannot account for words printed on these lines, so no rule here moves them out of the body."""
    if not _prose:
        sizes = Counter(round(sp["size"], 1) for pg in doc for b in text_dict(pg)["blocks"] if b["type"] == 0
                        for l in b["lines"] for sp in l["spans"] for _ in sp["text"].strip())
        _prose["size"] = sizes.most_common(1)[0][0] if sizes else 0
    if pno not in _prose:
        _prose[pno] = prose_line_boxes(text_dict(doc[pno])["blocks"], doc[pno].rect.width, _prose["size"])
    return _prose[pno]


def in_prose_block(it):
    """Whether any of a block's printed spans has its centre on a line of a body paragraph (prose_rects)."""
    rs = prose_rects(it["page"] - 1)
    return any(r.contains(_centre(s["bbox"])) for s in _spans(it) for r in rs)


def words_in(pno, r):
    """The words the text layer prints inside r on a page (numbered from 0), read as figure_block reads a figure's
    source text (clip_lines)."""
    return Counter(w for l in clip_lines(doc[pno], r) for w in l.split())


def crop_growth(pno, region, took, log, cap):
    """The claims whose blocks figure_block may grow the crop over. The crop is what the figure's source text reads
    (validate.py credits figure text from it), so the grown crop may take in only the claimed blocks' own words: when
    it takes in any other word, the claims whose own growth reaches such a word are refused (logged "refused"), or
    all of them when the word comes only from their union, and the rest is checked again."""
    words = lambda r: words_in(pno, r)
    base = words(region)
    while took:
        grown = pymupdf.Rect(region)
        for b, _ in took:
            grown |= b["rect"]
        extra = words(grown) - base - sum((words(b["rect"] + (-1, -1, 1, 1)) for b, _ in took), Counter())
        if not extra:
            break
        bad = [t for t in took if (words(region | t[0]["rect"]) - base) & extra] or list(took)
        log += [(cap, b, "refused") for b, _ in bad]
        took = [t for t in took if all(t is not x for x in bad)]
    return took


_clips = {}


def graphic_clips(pno):
    """The boxes of the graphics a page includes whole (a form XObject's box, which PyMuPDF reports as a clip at
    level 0), page numbered from 0."""
    if pno not in _clips:
        _clips[pno] = [pymupdf.Rect(x["scissor"]) & doc[pno].rect for x in doc[pno].get_drawings(extended=True)
                       if x.get("type") == "clip" and x.get("level") == 0 and x.get("scissor")]
    return _clips[pno]


def clip_growth(region, clips, keep_out):
    """The included graphic a figure's region belongs to, or None: the smallest clip box that holds at least 90% of
    the region, is at most twice its area, and has none of keep_out's points inside (the figure's caption, other
    floats and their captions, body paragraph lines). 2611.33791v1 pages 13 to 22 include each example card whole:
    the card's title and question sit in its box above the pictures the layout model found, and on page 15 left of
    them. Most level-0 clips on the 26 test PDFs are table cells, arXiv's side stamp or a picture's own box; the area
    and keep-out tests leave those out."""
    area = region.get_area()
    fit = [c for c in clips if area > 0 and inside(region, c, 0.9) and c.get_area() <= 2 * area
           and not any(c.contains(p) for p in keep_out)]
    return min(fit, key=lambda c: c.get_area()) if fit else None


def claim_figure_text(items):
    """Text a captioned figure prints around or inside its objects that the layout model gave as separate blocks:
    chart titles and panel labels (2611.26897v1 Figures 4, 5 and 9), a label between the picture and its caption
    ("ExtractBench Pro" on 2611.33791v1 page 5) and an example card's title and question above its picture (33791
    pages 13 to 22). The figure claims a block when
    - the block lies inside the figure's region (figure_region), or
    - it lies inside the box of the graphic the figure's objects belong to (clip_growth) and is printed in a style
      that shares no (font, size) with the body text, or
    - it is a label of at most two lines in the figure's column, between its objects and the caption or above its
      objects, each within 12 pt of the figure or of a label already claimed, printed in a style that shares no
      (font, size) with the body text or with the paper's numbered headings (so a run-in heading or
      "Acknowledgements" set like the other headings stays in the body).
    Never claimed: a caption, a block with a span in a style of the paper's numbered headings (so no numbered heading
    either), or one with words in a body paragraph as validate.py finds them (prose_rects). A claimed block is owned, so it leaves the
    body, and figure_block grows the crop to cover it, so its words are in the figure's source text and its block.
    A claim whose growth of the crop would take in words of anything but the claimed block is refused and logged
    "refused" (crop_growth): the crop decides what the figure's source text holds, and validate.py reads that text.
    A paragraph that runs through a figure's region or its caption's box (2611.33896v1 page 1: the text beside
    Figure 1 read as one box with the chart's legend and the caption's lines) loses the spans printed there that
    are not in a body paragraph, and all the spans inside the caption's box, which the caption prints.
    Returns [(caption, block, rule)] for the work file."""
    body = frozenset([body_style(items)])
    heads = frozenset().union(*[span_style(it) for it in items if it["cls"] == "section-header" and it["lines"]
                                and sec_number(join_lines(it["lines"]))])
    log = []
    for cap in [c for c in items if c.get("caption") and c.get("kind") == "figure"]:
        region = figure_region(cap, cap.get("objs", []))
        cap["region"] = tuple(region)
        if region.is_empty:
            continue
        free = [b for b in items if b["page"] == cap["page"] and b is not cap and not b.get("owned")
                and not b.get("caption") and b["cls"] in ("text", "section-header", "list-item") and b["lines"]
                and not span_style(b) & heads]
        took = []
        for b in free:
            if inside(b["rect"], region, 0.9) and not in_prose_block(b):
                took.append((b, "inside"))
        if cap.get("objs"):
            # the included graphic the figure's objects are part of: text in its box, not in the body's style
            objs = {id(o) for o in cap["objs"]}
            keep_out = [_centre(o["rect"]) for o in items if o["page"] == cap["page"] and id(o) not in objs
                        and (o.get("caption") or o["cls"] in ("picture", "table", "formula"))]
            keep_out += [_centre(r) for r in prose_rects(cap["page"] - 1)]
            clip = clip_growth(region, graphic_clips(cap["page"] - 1), keep_out)
            if clip is not None:
                took += [(b, "clip") for b in free if all(b is not t for t, _ in took) and inside(b["rect"], clip, 0.9)
                         and not span_style(b) & body and not in_prose_block(b)]
        label = [b for b in free if len(b["lines"]) <= 2 and not span_style(b) & body
                 and b["rect"].x0 >= region.x0 - 2 and b["rect"].x1 <= region.x1 + 2 and not in_prose_block(b)
                 and all(b is not t for t, _ in took)]
        below = cap["rect"].y0 >= region.y1 - 1
        top, bottom = region.y0, region.y1
        while True:      # labels above the figure, nearest first
            near = [b for b in label if 0 <= top - b["rect"].y1 <= 12 and (below or b["rect"].y0 >= cap["rect"].y1)]
            if not near:
                break
            took += [(b, "above") for b in near]
            label = [b for b in label if all(b is not n for n in near)]
            top = min(b["rect"].y0 for b in near)
        if below:        # labels between the figure and its caption under it
            took += [(b, "below") for b in label if b["rect"].y0 >= bottom - 1 and b["rect"].y1 <= cap["rect"].y0 + 1]
        took = crop_growth(cap["page"] - 1, region, took, log, cap)
        for b, why in took:
            b["owned"] = True
            cap.setdefault("claimed", []).append(b)
            log.append((cap, b, why))
        # a paragraph running through the figure or its caption keeps only what it prints elsewhere
        cbox = cap["rect"]
        for k, b in enumerate(items):
            if b["page"] != cap["page"] or b.get("owned") or b.get("caption") or b["cls"] not in ("text", "list-item") \
                    or not b["box"].textlines or ((b["rect"] & region).is_empty and (b["rect"] & cbox).is_empty):
                continue
            rs = prose_rects(b["page"] - 1)
            out = lambda c: cbox.contains(c) or (region.contains(c) and not any(r.contains(c) for r in rs))
            spans = _spans(b)
            if any(out(_centre(x["bbox"])) for x in spans) and not all(out(_centre(x["bbox"])) for x in spans):
                part = _text_part(b, lambda c: not out(c), b["cls"])
                if part is not None:
                    items[k] = part
                    log.append((cap, part, "cut"))
    return log


_claims = claim_figure_text(items)
(W / "figure_claims.json").write_text(json.dumps([
    {"figure": c["caption"].group("label").strip(), "page": b["page"], "rule": why,
     "bbox": [round(v, 1) for v in b["rect"]], "text": join_lines(b["lines"])[:120]} for c, b, why in _claims],
    indent=1, ensure_ascii=False))
_promoted = numbered_headings(items)
for it in items:
    if id(it) in _promoted:
        it["cls"] = "section-header"
_demoted = indented_headings(items)
for it in items:
    if id(it) in _demoted:
        it["cls"] = "text"

prev_it = None
for it in items:
    cls, lines = it["cls"], it["lines"]
    if it.get("owned"):
        continue
    last_it, prev_it = prev_it, it
    if it.get("caption"):
        blk = figure_block(it, it.get("objs", [])) if it["kind"] == "figure" else table_block(it, it.get("objs", []))
        if para is not None and para.endswith("-"):
            # float interrupts a mid-word hyphenation across a column/page break: let the word finish before emitting it
            pending_floats.append(blk)
        else:
            flush()
            out.append(blk)
        continue
    if cls == "formula":
        flush()
        out.append(equation_block(it))
        continue
    if cls in ("picture", "table"):     # no caption found: still published, unnumbered
        flush()
        page = doc[it["page"] - 1]
        if cls == "picture" and it["rect"].height <= 6 and it["rect"].width >= 8 * it["rect"].height \
                and not clip_lines(page, it["rect"]):
            continue      # a rule (a line across the page under the running head), not a figure
        k = sum(1 for x in out if x.startswith("**Figure (unnumbered)") or x.startswith("**Table (unnumbered)")) + 1
        name = f"unnumbered{k}"
        page.get_pixmap(dpi=150, clip=it["rect"]).save(O / "figures" / f"{name}.png")
        inner = clip_lines(page, it["rect"])
        unnum_src = None
        if cls == "picture":
            (W / "figures_hires").mkdir(exist_ok=True)
            page.get_pixmap(dpi=300, clip=it["rect"]).save(W / "figures_hires" / f"{name}.png")
            drawn = sum(1 for d in page.get_drawings() if inside(d["rect"], it["rect"], 0.5))
            if (inner and not ocr) or drawn >= 10:
                sub = pymupdf.open()
                sp = sub.new_page(width=it["rect"].width, height=it["rect"].height)
                sp.show_pdf_page(sp.rect, doc, page.number, clip=it["rect"])
                sub.save(W / "figsrc" / f"{name}.pdf")
                unnum_src = f"{name}.pdf"
        what = "Figure" if cls == "picture" else "Table"
        (man["figures"] if cls == "picture" else man["tables"]).append(
            {"id": name, "number": None, "caption": "", "page": str(it["page"]),
             "bbox": [round(v, 1) for v in it["rect"]],
             "source_file": unnum_src, "sources": [unnum_src] if unnum_src else [],
             "source_text": "\n".join(inner)})
        body = agent_file(f"figures/{name}.md") if cls == "picture" else None
        if body:
            files = ([A / "data" / f"{name}.json"] if (A / "data" / f"{name}.json").exists() else []) + sorted(
                (A / "data").glob(f"{name}_*.json"))
            data = "".join(f" · data: `figures/{p.name}`" for p in files)
            body = V.part(name, body, "figure transcription", data)
            out.append(f"**{what} (unnumbered).**\n\n*Image: `figures/{name}.png` (page {it['page']} of the PDF, cropped; "
                       f"no caption found). The transcription below was written during extraction; it is not text from the paper.*\n\n{body}")
        else:
            out.append(f"**{what} (unnumbered).**\n\n*Image: `figures/{name}.png` (page {it['page']} of the PDF, cropped; "
                       f"no caption found).*" + ("\n\n" + "\n".join(f"- {l}" for l in inner) if inner else ""))
        continue
    text = join_lines(lines)
    if cls == "footnote" or re.match(r"^\[\^\d+\]:", text):
        notes.append(text)    # printed at the page foot: the paragraph it interrupts continues on the next page
        continue
    if cls in ("section-header", "title") and re.fullmatch(r"(?:\([a-z]\)\s*)+", text):
        flush()
        out.append(text)          # panel labels printed above a figure, not a heading
        continue
    if cls in ("section-header", "title") and last_it is not None and last_it["cls"] in ("section-header", "title") \
            and last_it["page"] == it["page"] and out and out[-1].startswith("#") \
            and not re.match(r"^(?:\d|[A-Z]\.\d|[IVX]+\.\s)", text) and not re.search(r"[.:!?]$", out[-1]) \
            and len(last_it["lines"][-1]) >= 40 \
            and 0 <= it["rect"].y0 - last_it["rect"].y1 < 1.5 * last_it["rect"].height / max(len(last_it["lines"]), 1):
        out[-1] += " " + text     # a long heading wrapped onto a second line is one heading
        continue
    if cls in ("section-header", "title"):
        flush()
        in_refs = bool(REFHEAD.match(text))
        if in_refs and "ZZREFSZZ" not in out:
            out += ["#" * 2 + " " + text, "ZZREFSZZ"]     # the list goes under its own heading, not at the end
            continue
        m = re.match(r"^(?:[A-Z]|\d+)((?:\.\d+)*)\.?\s+\S", text)
        depth = (1 + m.group(1).count(".")) if m and re.match(r"^\d|^[A-Z]\.\d", text) else 1
        out.append("#" * min(depth + 1, 4) + " " + text)
        continue
    if in_refs:
        flush()
        refs.append(text)
        ref_src.setdefault(str(it["page"]), []).extend(lines)
        continue
    if cls in ("text", "list-item") and fixed_width_block(it):
        flush()
        out.append(code_block(lines))     # a code listing printed in the text (2611.27106v1's Listings 2 to 5)
        continue
    if cls == "list-item":
        flush()
        out.append("- " + re.sub(r"^[•●▪◦‣∙·\-–]\s*", "", text))
        continue
    if (joined := carry_on(para, text)) is not None:
        para = joined
        continue
    flush()
    para = text
flush()

_numbered = lambda r: re.match(r"^(?:\[\d+\]|\(?\d+[.)])\s", r)
_is_numbered = bool(refs) and sum(bool(_numbered(r)) for r in refs) >= 0.6 * len(refs)
refs = join_split_refs(refs, _is_numbered)


def numbered_list_order(entries):
    """A numbered reference list as printed: two entries the layout model read as one block ("[77] … (2014). [78]
    M. Pürrer, …") split before the next label, and columns read in the wrong order ([25]–[33] before [1]) put back
    in label order when the labels are distinct numbers."""
    split = []
    for r in entries:
        while (lm := re.match(r"^\[(\d+)\]", r)) and (nm := re.search(rf"\s(?=\[{int(lm.group(1)) + 1}\]\s)", r)):
            split.append(r[:nm.start()]); r = r[nm.end():]
        split.append(r)
    labels = [re.match(r"^\[(\d+)\]|^\(?(\d+)[.)]", r) for r in split]
    if all(labels):
        nums = [int(m.group(1) or m.group(2)) for m in labels]
        if len(set(nums)) == len(nums) and nums != sorted(nums):
            split = [r for _, r in sorted(zip(nums, split), key=lambda p: p[0])]
    return split


if _is_numbered:
    refs = numbered_list_order(refs)
# a reference list printed with no heading (revtex letters) reaches paper.md as list items "- [N] …"
_k = 0
while _k < len(out):
    _e = _k
    while _e < len(out) and isinstance(out[_e], str) and re.match(r"^- \[\d+\]\s", out[_e]):
        _e += 1
    if _e - _k >= 5:
        out[_k:_e] = ["- " + r for r in numbered_list_order([x[2:] for x in out[_k:_e]])]
    _k = max(_e, _k + 1)
ref_block = V.part("references", "\n".join(f"- {r}" for r in refs), f"reference list ({len(refs)} entries)",
                   " · data: `references.json`") if refs else None
if "ZZREFSZZ" in out:
    k = out.index("ZZREFSZZ")
    out[k:k + 1] = [ref_block] if ref_block else []
elif ref_block:
    out.append(ref_block)
(O / "references.json").write_text(json.dumps([{"printed": r} for r in refs], indent=1, ensure_ascii=False))
man["references_source"] = {p: "\n".join(v) for p, v in ref_src.items()}
(O / "equations.json").write_text(json.dumps(man["equations"], indent=1, ensure_ascii=False))
if un_glyphs:
    # what checked proposals read at each unknown glyph: a suggestion for agent/glyphs.json and a cross-check of it
    readings, glyph_fix["engine_warnings"] = [], []
    for g in un_glyphs:
        if g["id"] not in glyph_votes:
            continue
        votes = glyph_votes[g["id"]]
        top, n = votes.most_common(1)[0]
        readings.append({"id": g["id"], "reading": top, "votes": dict(votes), "displays": sorted(glyph_vote_eqs[g["id"]], key=lambda s: int(s[2:])),
                         "label": g["label"], "label_source": g["label_source"]})
        if len(votes) > 1:
            glyph_fix["engine_warnings"].append(f"{g['id']}: proposals read it differently ({dict(votes)})")
        elif g["label"] and not (same_letter(top, g["label"]) or glyph_fold(top) == glyph_fold(g["label"])):
            glyph_fix["engine_warnings"].append(f"{g['id']}: labelled {g['label']!r} ({g['label_source']}), but checked "
                                                f"proposals read {top!r} there ({n}x: {', '.join(readings[-1]['displays'][:4])})")
    (W / "glyphs/engine_labels.json").write_text(json.dumps(readings, indent=1, ensure_ascii=False))
    glyph_fix["engine_read"] = len(readings)
    glyph_fix["engine_read_unknown"] = sum(1 for r in readings if not r["label"])
    agrees = lambda r, lab: bool(r) and (same_letter(r, lab) or glyph_fold(r) == glyph_fold(lab))
    engine_of = {r["id"]: r["reading"] for r in readings if len(r["votes"]) == 1}
    glyph_fix["agent_checked"] = sum(1 for g in un_glyphs if g["label_source"] == "agent/glyphs.json"
                                     and (agrees(engine_of.get(g["id"]), g["label"]) or agrees(g.get("ocr_shape"), g["label"])))
(W / "manifest.json").write_text(json.dumps(man, indent=1, ensure_ascii=False, default=str))

if glyph_fix.get("unknown"):
    missing.append("glyphs.json")
header = agent_file("header.md") or auto_header(P, meta, man, author_source="page 1 of the PDF", venue=False)
why = ("arXiv has no TeX source for this paper" if (R / "no_tex_source").exists()
       else "the PDF route was requested (PAPER_ROUTE=pdf)")
n_status = lambda s: sum(1 for e in man["equations"] if (e["proposal_check"] or {}).get("status") == s)
n_unver, n_partial = n_status("unverifiable"), n_status("partial")
n_render = lambda s: sum(1 for e in man["equations"] if e.get("rendering") == s)
route = [f"*Extracted by the PDF route: {why}, so every word below comes from the PDF "
         f"text layer as printed. Equations: "
         # with no LaTeX engine (the sandbox) every display is the PDF's glyphs; work/manifest.json records the source
         + ("as printed in the PDF, placed from its layout; no LaTeX" if proposals is None else
            engine
            + (f"; {n_passed} of {n_checked} proposals passed the glyph check" if n_checked else "")
            + (f", {n_partial} more passed with unknown glyphs left out of the check" if n_partial else "")
            + (f", {n_unver} could not be checked" if n_unver else "")
            + (f"; {n_render('layout')} display{'s are' if n_render('layout') > 1 else ' is'} printed from where the PDF "
               f"draws its glyphs (structure inferred from positions)" if n_render("layout") else ""))
         + (f"; {n_render('glyph order')} in text-layer glyph order" if n_render("glyph order") else "") + ".*"]
if ocr:
    route.append(f"> **Scanned PDF:** {ocr}.")
if glyph_fix["unmapped"]:
    g = glyph_fix
    how = [f"{g['labelled_exact']} by an exact outline match with a full copy of the font installed on the extraction "
           f"machine" if g["labelled_exact"] else "",
           f"{g['labelled_agent']} from `agent/glyphs.json` (labels an agent read off the glyph sheet; not checked "
           f"against the font; {g.get('agent_checked', 0)} of them agree with a machine reading made without the agent: "
           f"a checked equation proposal, or OCR and the shape match together)" if g["labelled_agent"] else "",
           f"{g['unknown']} not identified, shown as {UNKNOWN}" if g["unknown"] else ""]
    how = [h for h in how if h]
    route.append(f"> **Repaired text layer:** the PDF draws {g['unmapped']} distinct glyphs that its text layer maps to no "
                 f"character (fonts: {', '.join(re.sub(r'^[A-Z]{6}[+]', '', f) for f in g['fonts'])}); extracted as printed "
                 f"they read as stray symbols or wrong letters. Identified: {'; '.join(how)}. Every word below comes "
                 f"from `work/text.pdf`, the PDF with those characters added to its text layer.")
if broken_math:
    ex = "; ".join(f"page {p}: \"…{t}…\"" for p, t in broken_math[:3])
    route.append(f"> **Unknown glyphs:** {len(broken_math)} printed line{'s' if len(broken_math) > 1 else ''} contain glyphs "
                 f"the PDF maps to no character, shown as {UNKNOWN} (e.g. {ex}). Read such spots on the page image; "
                 f"display equations are flagged one by one. To fix them, label the glyphs on "
                 f"`{(glyph_fix.get('sheets') or ['work/glyphs/sheet1.png'])[0]}` in `agent/glyphs.json` and rerun."
                 + (f" For {glyph_fix['engine_read_unknown']} of the unknown glyphs, a LaTeX proposal that passed the glyph "
                    f"check reads a character at the same spot (`work/glyphs/engine_labels.json`): a suggestion to confirm "
                    f"on the sheet, not applied." if glyph_fix.get("engine_read_unknown") else "")
                 + (f" For {glyph_fix['ocr_shape_read_unknown']} of the unknown glyphs, OCR and the shape match agree on a character "
                    f"(`ocr_shape` in `work/glyphs/unmapped.json`; letter case not distinguished): also a suggestion, "
                    f"not applied." if glyph_fix.get("ocr_shape_read_unknown") else ""))
overview = agent_file("overview.md") or ""
body = re.sub(r"\n{3,}", "\n\n", "\n\n".join(out))
paper, slim = V.write("\n\n".join(x for x in [header, "\n\n".join(route), overview, body.strip()] if x) + "\n")
(W / "missing_agent_files.json").write_text(json.dumps(missing))
print(f"wrote {O / 'paper.md'} ({count_tokens(paper)} tokens) and paper.slim.md ({count_tokens(slim)} tokens); "
      f"{len(man['figures'])} figures, {len(man['tables'])} tables, {len(man['equations'])} equations "
      f"(engine proposals: {n_passed} match the PDF glyphs, {n_partial} partial (unknown glyphs left out), "
      f"{n_unver} unverifiable, {n_status('mismatch')} mismatch, "
      f"{len(man['equations']) - n_checked} none); missing agent files: {missing}")

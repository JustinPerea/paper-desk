r"""Builds ground-truth/text/<id>.json: the PDF's printed words in reading order, each with its page and class.

usage: python3 build.py <id> <paper.pdf> <latexml.html> <out.json> [--overlay DIR]

Needs PyMuPDF (the harness pins pymupdf==2.2; the committed files were built with it). The PDF is arxiv.org/pdf/<id>;
the HTML is test/fixtures/<id>.html. Reads the grid truth ../tables/<id>.json, the hyphen builder ../hyphens/build.py
(its word list and line-end break classification) and overrides.json next to this file.

1. Table regions. For each page of each table in the grid truth, the band of text lines (across the page or in one
   column) whose words best match the table's cells (F1), narrowed to the x-extent of the table's own rules when it has
   any. Once words are classed (4), the script stops when a region's words, line-end breaks joined, match its grid
   below 0.9 precision or recall; `grid_match` records both.
2. Figure regions. Each printed caption ("Figure 3:", "Fig. 3.", "FIGURE 3", "Supplementary Figure S1") opens a float.
   Its region grows from the drawings, pictures and non-body text blocks within 45pt above the caption (else below),
   adding any such element within 12pt vertically and 40pt across, on the same side. Body text (the paper's body font,
   a full-column line) and other captions are never added, and a region must hold a drawing or a picture.
   overrides.json replaces a box a reader judged wrong on the page image, naming the builder's proposal and the reason.
   The script stops on a caption with no region, a region holding another float's caption or a table caption line,
   and a figure region overlapping a table region.
3. Words. PyMuPDF's words, split where math meets text or a raised or lowered run starts or ends (a baseline 0.15 of the
   size away, or 0.03 into or out of a smaller size; horizontal lines only), with
   every line-end break joined as the hyphen truth classifies it. A hyphen at such a split joins the two parts and stays
   with the part before ("τ- bench", "j- th", "τ 2- bench"), where the check tokenizer keeps it. A letter or digit set in a math-extension font (CMEX,
   LMMathExtension) is left out: those fonts hold only big operators, delimiters, radicals and wide accents, and the
   text layer names them by the letters of their slots (a display sum is "X", a text sum "P", big brackets "h" and
   "i"); the script stops if one is left in a word it could not split by character. a break's continuation is moved next to its first
   half, and the words printed between them (a running head, a footnote, a float) follow at the end of the stream.
4. Classes. x: page furniture (a margin line whose text, digits aside, recurs on three pages or more, a margin line
   that is only a number, a page's top or bottom line that is only a number at the same height on three pages or
   more, vertical text in the side margins). t: the word's centre is in a table region. f: the
   word's centre is in a figure region and not in its caption. r: everything else, the running text.
5. Equation numbers. A "(n)" word flush (within 3pt) with one of the paper's column right edges, with 15pt or more of
   space before it on its line and nothing after it, outside table and figure regions.
6. Displays. A printed line (PyMuPDF's pieces of one line, whose heights overlap by half, in one column on a two-column
   page) is a display line when it holds an equation number, or when it is not a body line, not an algorithm line
   ("3:", "Require:"), at least 35% of its letters are set in a math font or are operators, and it is centred in its
   column or indented by 8% of the column. Display lines of one column less than 6pt apart form one display. A word
   whose centre is in a display is class e. The script stops unless the displays and their numbers match the LaTeXML
   HTML's display equations (its top-level ltx_equation and ltx_equationgroup tables) one for one, in order.
7. Display contents. `letters`: the letters and digits of the display's words (NFKC keeping script, double-struck,
   fraktur, bold and sans-serif letters, ∆ U+2206 read as Δ as in the hyphen builder's LETTER_FOLD, lower case), each
   with the combining marks after it in its word, sorted. A capital set in a font whose capitals are a math alphabet
   reads as that alphabet's letter (ALPHABET_FONTS: \mathcal's cmsy capitals print script letters whose text layer says
   A to Z), and a letter or digit set in a bold or sans-serif font as Unicode's mathematical bold or sans-serif one
   (DISPLAY_FACES: \bf z prints LMRoman10-Bold "z", 𝐳); the script stops on a display letter in a font DISPLAY_FACES
   doesn't name, or in a monospace one. A hat is read with its letter (math_alphabets.py `hats`); other modifier letters
   are left out. `operators`: the relations, binary, large and prefix operators of OPERATORS among its
   characters, each folded by FOLD (one symbol at two code points), with a math-extension slot letter read as the large
   operator cmex10 puts there (fontmath.ltx lines 253-256: \sum "50, \prod "51, \int "52; the display sizes are their
   successors X, Y, Z) and a hyphen set in a text font counted apart as text. `fractions`: LaTeXML's <mfrac> without
   linethickness 0 (a \binom isn't one); the script stops unless that equals the horizontal rules drawn in the box.
   The script stops unless the operators equal those of LaTeXML's <mo> (and, for the prefix operators, <mi>) for the
   same equation, once `alternates` are applied: hyphens in text (the PDF's text font, LaTeXML's <mtext>, which must
   agree) and the sourced entries of alternates.json, where the page prints one symbol and the source means another.

Output: tables[], figures[] and displays[] with their boxes and contents, equation_numbers[] (each naming its display), and runs[]:
consecutive words of one page, class and region ("in"), as space-separated check tokens.
"""
import collections, importlib.util, json, os, re, sys, unicodedata

import pymupdf

HERE = os.path.dirname(os.path.abspath(__file__))
# the hyphen builder, by path: both builders are named build.py
_spec = importlib.util.spec_from_file_location("hyphen_build", os.path.join(HERE, "..", "hyphens", "build.py"))
B = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(B)
# the kept math alphabets (math-alphabets.json) and the NFKC that keeps them
_spec = importlib.util.spec_from_file_location("math_alphabets", os.path.join(HERE, "math_alphabets.py"))
MA = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(MA)

# Fonts whose capitals print a math alphabet while the text layer gives the plain capital (each font's AFM names its
# capitals A to Z, which the Adobe Glyph List maps to U+0041 to U+005A, glyphlist.txt:24 for A): the capital reads as
# that alphabet's letter. Paths in TeX Live 2024.
# - script: \mathcal is the symbols font's alphabet (fontmath.ltx:68), and the symbols font is cmsy (fontmath.ltx:61;
#   cmsy10.afm:85 "C 69 ; ... N E"), or lmsy under lmodern (lmodern.sty:24, whose fonts are named LMMathSymbols<size>,
#   lmsy10.afm:5). unicode-math writes \mathcal{D} as U+1D49F (unicode-math-table.tex:1611).
# - double-struck: \mathbb is the AMSb symbol font's alphabet (amsfonts.sty:108), msbm (amsfonts.sty:60;
#   msbm10.afm:3, :85 "C 69 ; ... N E"). unicode-math writes \mathbb{E} as U+1D53C (unicode-math-table.tex:1752).
# - fraktur: \mathfrak is euf (amsfonts.sty:104), the font EUFM<size> (eufm10.afm:3), capitals and small letters.
#   unicode-math writes \mathfrak{A} as U+1D504 (unicode-math-table.tex:1702).
ALPHABET_FONTS = [
    (re.compile(r"^(?:[A-Z]{6}\+)?(?:CMSY\d+|LMMathSymbols\d+-Regular)$"), "SCRIPT", "ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
    (re.compile(r"^(?:[A-Z]{6}\+)?MSBM\d+$"), "DOUBLE-STRUCK", "ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
    (re.compile(r"^(?:[A-Z]{6}\+)?EUFM\d+$"), "FRAKTUR", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"),
]


def alphabet_letter(ch, font):
    """The letter `ch` prints in `font`: its math alphabet's letter where ALPHABET_FONTS names the font, else `ch`."""
    for rx, alphabet, letters in ALPHABET_FONTS:
        if rx.match(font) and ch in letters:
            case = "CAPITAL" if ch.isupper() else "SMALL"
            names = [f"MATHEMATICAL {alphabet} {case} {ch.upper()}", f"{alphabet} {case} {ch.upper()}",
                     f"BLACK-LETTER {case} {ch.upper()}"]
            for n in names:
                try:
                    return unicodedata.lookup(n)
                except KeyError:
                    pass
            sys.exit(f"no {alphabet} letter for {ch!r}")
    return ch


# The face each font sets a display's letters and digits in, for `letters`: a bold or sans-serif letter or digit reads
# as Unicode's mathematical bold or sans-serif one, which math_alphabets.py's `styles` set keeps (2611.33896v1 sets
# \bf z in LMRoman10-Bold, whose text layer says "z": 𝐳; 2611.26897v1 sets \mathbf{1} in TeXGyrePagella-Bold: 𝟏), and
# a font named with no face sets the letter as alphabet_letter reads it. These are the fonts of every letter and digit
# in the six papers' display boxes, with their families' other sizes and their bold and sans-serif kin. The script
# stops on a display letter in a font not named here, or in a monospace font, which no set keeps. TeX's names: cmbx
# is Computer Modern bold extended, cmmib bold math italic, cmss sans-serif, cmssi its slanted and cmssbx its bold
# face; Latin Modern says the face in the name (LMRoman10-Bold, LMSans10-Regular). PyMuPDF cuts a span's font name at
# 24 characters ("TeXGyrePagellaMath-Regul"), so each pattern matches the start of a name.
DISPLAY_FACES = [
    (re.compile(r"CMBX\d|CMMIB\d|LMRoman\d+-Bold|LMMathItalic\d+-Bold|TeXGyrePagella-Bold"), "BOLD"),
    (re.compile(r"CMSSBX\d|LMSans\d+-Bold"), "SANS-SERIF BOLD"),
    (re.compile(r"CMSS\d|CMSSI\d|LMSans\d+-(?:Regular|Oblique)"), "SANS-SERIF"),
    (re.compile(r"CMTT\d|LMMono"), "MONOSPACE"),
    (re.compile(r"CMR\d|CMMI\d|CMSY\d|CMEX\d|MSBM\d|EUFM\d|LMRoman\d+-Regular|LMMathItalic\d+-Regular|LMMathSymbols\d"
                r"|LMMathExtension\d|NimbusRomNo9L-Regu|TeXGyrePagella-Regular|TeXGyrePagellaMath-Regul"), ""),
]


def display_face(font):
    """DISPLAY_FACES' face for `font`, or None when it names none."""
    name = font.split("+")[-1]
    return next((face for rx, face in DISPLAY_FACES if rx.match(name)), None)


def _faced(ch, font):
    """display_letter's reading of `ch`, and what it can't read: a letter or digit in a font DISPLAY_FACES doesn't name
    or names monospace, or one in a bold or sans-serif face with no mathematical letter of that face named for it."""
    face = display_face(font)
    if not any(c.isalnum() for c in ch):
        return ch, None
    if face is None or face == "MONOSPACE":
        return alphabet_letter(ch, font), f"{ch!r} in {font.split('+')[-1]}" + (" (monospace)" if face else "")
    if not face:
        return alphabet_letter(ch, font), None
    out = []
    # a ligature or other compatibility form is its letters (ﬀ is f f), each in the face; a mark stays after its letter
    for c0 in ch:
        keep = unicodedata.name(c0, "").startswith("MATHEMATICAL ") or not unicodedata.decomposition(c0).startswith("<")
        for c in unicodedata.normalize("NFD" if keep else "NFKD", c0):
            name = unicodedata.name(c, "")
            if "A" <= c <= "Z" or "a" <= c <= "z":
                want = f"MATHEMATICAL {face} {'CAPITAL' if c.isupper() else 'SMALL'} {c.upper()}"
            elif "0" <= c <= "9":
                want = f"MATHEMATICAL {face} {name}"
            elif name.startswith("GREEK ") and unicodedata.category(c)[0] == "L":
                want = f"MATHEMATICAL {face} " + name[len("GREEK "):].replace("LETTER ", "")
            elif c.isalnum() and not name.startswith("MATHEMATICAL "):
                return ch, f"{ch!r} in {font.split('+')[-1]} (no {face.lower()} letter named for {name})"
            else:
                out.append(c)
                continue
            try:
                out.append(unicodedata.lookup(want))
            except KeyError:
                return ch, f"{ch!r} in {font.split('+')[-1]} (no {want})"
    return unicodedata.normalize("NFC", "".join(out)), None


def display_letter(ch, font):
    """What `ch` prints in `font` in a display: in a bold or sans-serif face each Latin or Greek letter and digit in it
    as Unicode's mathematical letter of that face, its marks kept after it; otherwise alphabet_letter's."""
    return _faced(ch, font)[0]

GAP, HGAP, GAP_CAP = 12, 40, 45
CAP = re.compile(r"^(Supplementary\s+)?(Figure|Fig\.|FIGURE)\s*(S?\d+[a-z]?)\s*([.:|]|\n)")
TABLE_CAP = re.compile(r"^(Table|TABLE)\s*S?\d+\s*[.:|]?")
EQ_TAG = re.compile(r"^\(([A-Z]?\.?\d+[a-z]?)\)$")
OPERATORS = set("=<>≤≥≈≠∈∉∑∏∫√∞±×·∗∀∃∂∇→←↦⊂⊆∪∩∧∨¬^_+−∝⊤")   # brackets and punctuation don't count as math
# 7. the operators a display's fence is compared on: relations, binary, large and prefix operators. Delimiters, colons,
# primes, ⊤, ellipses and punctuation stay out.
RELATIONS = set("=≠<>≤≥⩽⩾≪≫≈≡∼≃≅∝∈∉∋⊂⊃⊆⊇⊊⊋→←↔⇒⇐⇔↦⟶⟹∣∤∥⊥⊢⊨⊮≔≺≻⪯⪰")
BINARY = set("+−×·∗∘±∓∧∨∪∩∖⊕⊗⊙÷/⋆")
LARGE = set("∑∏∫∬∮⋃⋂⋀⋁∐⨁⨂")
PREFIX = set("∀∃¬∂∇")
COMPARED = RELATIONS | BINARY | LARGE | PREFIX
# One printed glyph at two code points, each with the source that makes it one glyph (paths in TeX Live 2024). A
# different glyph never folds: ⩽ (\leqslant, msam slot "36, lessorequalslant) and ≤ (\leq, cmsy slot "14, lessequal)
# are compared apart, and so are ⩾ and ≥. lib/acceptance-display.ts holds the same table.
# - "-" -> "−": math "-" is cmsy slot 0 (fontmath.ltx:153), glyph minus (cmsy10.afm:16), U+2212 (glyphlist.txt:2656).
#   A text hyphen is another glyph (hyphen, U+002D); display_contents counts it as a hyphen, not an operator.
# - "⋅" -> "·": \cdot is cmsy slot 1 (fontmath.ltx:296), glyph periodcentered (cmsy10.afm:17), U+00B7
#   (glyphlist.txt:3059). unicode-math writes the same \cdot as U+22C5 (unicode-math-table.tex:525), and Latin Modern
#   Math and TeX Gyre Pagella Math draw U+22C5 and U+00B7 with one outline.
# - "*" -> "∗": math "*" and \ast are cmsy slot 3 (fontmath.ltx:150, :297), glyph asteriskmath (cmsy10.afm:19), U+2217
#   (glyphlist.txt:1190).
# - "|" -> "∣": math "|", \vert and \mid are cmsy slot "6A (fontmath.ltx:172, :469, :304), glyph bar (cmsy10.afm:122),
#   U+007C (glyphlist.txt:1226). unicode-math writes \mid as U+2223 (unicode-math-table.tex:361).
FOLD = {"-": "−", "\u22c5": "·", "*": "∗", "|": "∣"}
HYPHENS = set("-\u2010")
# cmex10's large operators, text and display size
CMEX_OPERATORS = {"P": "∑", "X": "∑", "Q": "∏", "Y": "∏", "R": "∫", "Z": "∫", "S": "⋃", "[": "⋃", "T": "⋂", "\\": "⋂",
                  "V": "⋀", "^": "⋀", "W": "⋁", "_": "⋁", "`": "∐", "a": "∐", "H": "∮", "I": "∮", "L": "⨁",
                  "M": "⨁", "N": "⨂", "O": "⨂"}
# TeX's \accent sets a spacing accent glyph over the letter after it, and the text layer keeps the two apart
# ("Sta´nczak", "Kamil˙e Lukoši¯ut˙e" in 2611.27139v1): the paper prints one accented letter, so the two are composed. The
# circumflex is left as the text layer has it, "ˆ" before its letter, which MA.hats reads as the letter with its hat.
COMBINING = {"\u00b4": "\u0301", "\u0060": "\u0300", "\u00a8": "\u0308", "\u00af": "\u0304", "\u00b8": "\u0327",
             "\u02d8": "\u0306", "\u02d9": "\u0307", "\u02da": "\u030a", "\u02db": "\u0328", "\u02dc": "\u0303",
             "\u02dd": "\u030b", "\u02c7": "\u030c"}
LOGOS = {"tex", "latex", "latexe", "bibtex", "xetex", "xelatex", "luatex", "lualatex", "pdftex", "pdflatex"}
MATH_EXTENSION = re.compile(r"^(?:[A-Z]{6}\+)?(?:CMEX|EUEX|.*MathExtension)", re.I)
ALGORITHM_LINE = re.compile(r"^\s*(\d+:|Algorithm\s+\d+|Require:|Ensure:|Input:|Output:)")
PAD = (-0.5, -0.5, 0.5, 0.5)   # a rule or an outline side has no area, and an empty rect intersects nothing


def ctoks(s):
    return B.ctoks(s)


def ctoks_keeping(s):
    """ctoks, with NFKC keeping the script, double-struck, fraktur, bold and sans-serif letters (MA.fold, its `styles`
    set) and the rest of B.norm after it."""
    t = MA.hats(MA.fold(s)).translate(B.LETTER_FOLD).replace("\u2010", "-").replace("\u2011", "-").replace("\u00ad", "")
    return B.CHECK_TOK.findall(t.lower())


def rect(r):
    return [round(v, 1) for v in r]


# ---- 1. table regions

def page_lines(page):
    out = []
    for b in page.get_text("dict", flags=pymupdf.TEXTFLAGS_WORDS)["blocks"]:
        for ln in b.get("lines", []):
            tt = ctoks(" ".join(s["text"] for s in ln["spans"]))
            if tt:
                out.append((*ln["bbox"], tt))
    return out


def table_region(page, bag):
    W = page.rect.width
    lines = page_lines(page)
    best, total = None, sum(bag.values())
    for xr in ((0, W), (0, W / 2 + 5), (W / 2 - 5, W)):
        ls = sorted([l for l in lines if l[0] >= xr[0] - 1 and l[2] <= xr[1] + 1], key=lambda l: l[1])
        tops = sorted({round(l[1], 1) for l in ls})
        for i, y0 in enumerate(tops):
            for y1 in tops[i:]:
                inside = collections.Counter(t for l in ls if y0 <= round(l[1], 1) <= y1 for t in l[4])
                hit = sum((inside & bag).values())
                if not hit:
                    continue
                p, r = hit / sum(inside.values()), hit / total
                f = 2 * p * r / (p + r)
                if best is None or f > best[0] + 1e-9:
                    ys = [l for l in ls if y0 <= round(l[1], 1) <= y1]
                    best = (f, p, r, pymupdf.Rect(min(l[0] for l in ys), y0, max(l[2] for l in ys), max(l[3] for l in ys)))
    if best is None:
        return None
    f, p, r, R = best

    def inside_band(d):
        return d.width >= 0.5 * R.width and min(d.x1, R.x1 + 3) - max(d.x0, R.x0 - 3) >= 0.8 * d.width
    wide = [d["rect"] for d in page.get_drawings() if d["rect"].height < 0.6 * R.height
            and d["rect"].y1 >= R.y0 - 15 and d["rect"].y0 <= R.y1 + 15 and inside_band(d["rect"])]
    if wide:
        R = pymupdf.Rect(max(R.x0, min(d.x0 for d in wide) - 2), R.y0, min(R.x1, max(d.x1 for d in wide) + 2), R.y1)
    return f, p, r, R


# ---- 2. figure regions

def body_signature(doc):
    c = collections.Counter()
    for page in doc:
        for b in page.get_text("dict", flags=pymupdf.TEXTFLAGS_WORDS)["blocks"]:
            for ln in b.get("lines", []):
                for s in ln["spans"]:
                    c[(s["font"], round(s["size"], 1))] += len(s["text"].strip())
    return c.most_common(1)[0][0]


def figure_regions(doc, tables):
    body = body_signature(doc)
    figures = []
    for pno, page in enumerate(doc):
        W, H = page.rect.width, page.rect.height
        blocks = [b for b in page.get_text("dict", flags=pymupdf.TEXTFLAGS_WORDS)["blocks"] if b.get("lines")]
        texts = {b["number"]: "\n".join(" ".join(s["text"] for s in ln["spans"]) for ln in b["lines"]) for b in blocks}
        lines_all = [ln for b in blocks for ln in b["lines"]]
        inner = [ln for ln in lines_all if ln["bbox"][1] > 0.08 * H and ln["bbox"][3] < 0.93 * H]
        left, right = (min(ln["bbox"][0] for ln in inner), max(ln["bbox"][2] for ln in inner)) if inner else (0, W)
        two_col = (sum(1 for ln in lines_all if ln["bbox"][2] < W / 2 + 5) > 10
                   and sum(1 for ln in lines_all if ln["bbox"][0] > W / 2 - 5) > 10)
        tables_here = [pymupdf.Rect(t["box"]) for t in tables if t["page"] == pno + 1]
        for b in blocks:
            m = CAP.match(texts[b["number"]].strip())
            if not m:
                continue
            cap = pymupdf.Rect(b["bbox"])
            if not two_col or cap.width > 0.6 * (right - left):
                col = (left, right)
            elif cap.x0 + cap.width / 2 < W / 2:
                col = (left, W / 2)
            else:
                col = (W / 2, right)
            colw = col[1] - col[0]

            def is_body(bb):
                for ln in bb["lines"]:
                    sig = collections.Counter()
                    for s in ln["spans"]:
                        sig[(s["font"], round(s["size"], 1))] += len(s["text"].strip())
                    if sig:
                        # font expansion (microtype) reports the body size a few tenths off from line to line
                        (font, size), _ = sig.most_common(1)[0]
                        if font == body[0] and abs(size - body[1]) <= 0.3 and ln["bbox"][2] - ln["bbox"][0] >= 0.85 * colw:
                            return True
                return False

            elems = []
            for dr in page.get_drawings():
                r = pymupdf.Rect(dr["rect"])
                if r.width * r.height > 0.5 * W * H or r.y1 < 0.07 * H or r.y0 > 0.94 * H:
                    continue
                if any(t.contains((r.tl + r.br) / 2) for t in tables_here):
                    continue
                elems.append(("g", r + PAD))
            for im in page.get_image_info():
                elems.append(("g", pymupdf.Rect(im["bbox"]) + PAD))
            for bb in blocks:
                if bb is b:
                    continue
                r = pymupdf.Rect(bb["bbox"])
                if r.y1 < 0.07 * H or r.y0 > 0.94 * H:
                    continue
                elems.append(("body" if is_body(bb) or CAP.match(texts[bb["number"]].strip()) else "t", r))
            elems = [(k, r) for k, r in elems if r.x1 > col[0] + 2 and r.x0 < col[1] - 2]

            def grow(side):
                if side == "above":
                    seeds = [r for k, r in elems if k != "body" and r.y1 <= cap.y0 + 2 and cap.y0 - r.y1 < GAP_CAP]
                else:
                    seeds = [r for k, r in elems if k != "body" and r.y0 >= cap.y1 - 2 and r.y0 - cap.y1 < GAP_CAP]
                if not seeds:
                    return None
                R = pymupdf.Rect(seeds[0])
                for r in seeds:
                    R |= r
                changed = True
                while changed:
                    changed = False
                    for k, r in elems:
                        if k == "body" or R.contains(r):
                            continue
                        on_side = r.y1 <= cap.y0 + 2 if side == "above" else r.y0 >= cap.y1 - 2
                        if on_side and pymupdf.Rect(R.x0 - HGAP, R.y0 - GAP, R.x1 + HGAP, R.y1 + GAP).intersects(r):
                            R |= r
                            changed = True
                # a float holds a drawing or a picture; text alone near a caption is running text set apart
                return R if any(k == "g" and R.contains(r) for k, r in elems) else None

            R = grow("above") or grow("below") or pymupdf.Rect(cap.x0, cap.y0, cap.x0, cap.y0)
            figures.append({"label": " ".join(m.group(0).strip().rstrip(".:|").split()), "number": m.group(3),
                            "page": pno + 1, "box": rect(R), "caption_box": rect(cap)})
    return figures


def apply_overrides(pid, figures, overrides):
    for o in overrides.get(pid, []):
        hit = [f for f in figures if f["number"] == o["number"] and f["page"] == o["page"]]
        if len(hit) != 1:
            sys.exit(f"{pid}: the override for figure {o['number']} on page {o['page']} matches {len(hit)} figures")
        f = hit[0]
        if f["box"] != o["proposed"]:
            sys.exit(f"{pid}: the override for figure {o['number']} expects the builder to propose {o['proposed']}, got {f['box']}")
        f["proposed"], f["box"], f["override"] = f["box"], o["box"], o["reason"]


def region_stops(doc, tables, figures):
    bad = []
    for f in figures:
        R = pymupdf.Rect(f["box"])
        if R.is_empty:
            bad.append(f"{f['label']} p{f['page']}: no region")
            continue
        for g in figures:
            if g is not f and g["page"] == f["page"] and R.intersects(pymupdf.Rect(g["caption_box"])):
                bad.append(f"{f['label']} p{f['page']}: holds the caption of {g['label']}")
        for t in tables:
            if t["page"] == f["page"] and R.intersects(pymupdf.Rect(t["box"])):
                bad.append(f"{f['label']} p{f['page']}: overlaps {t['label']}")
        for b in doc[f["page"] - 1].get_text("dict", flags=pymupdf.TEXTFLAGS_WORDS)["blocks"]:
            if b.get("lines"):
                first = " ".join(s["text"] for s in b["lines"][0]["spans"]).strip()
                if TABLE_CAP.match(first) and R.intersects(pymupdf.Rect(b["bbox"])):
                    bad.append(f"{f['label']} p{f['page']}: holds the table caption line {first[:30]!r}")
    return bad


# ---- 3 and 4. words and classes

def words(doc, ws, hits):
    lines = {}
    for pno, page in enumerate(doc):
        for b in page.get_text("rawdict", flags=pymupdf.TEXTFLAGS_WORDS, sort=False)["blocks"]:
            for ln, l in enumerate(b.get("lines", [])):
                lines[(pno + 1, b["number"], ln)] = [(c["c"], s["font"], s["size"], c["origin"][1], l["dir"], c["bbox"][0], c["bbox"][2])
                                                     for s in l["spans"] for c in s["chars"]]
    by_line = collections.defaultdict(list)
    for k, w in enumerate(ws):
        by_line[(w["page"], w["b"], w["l"])].append(k)
    split, vertical, stuck, joins, logos, styled, shown, faceless, unsplit = {}, set(), [], {}, [], {}, {}, {}, {}
    words.accents = words.marks = 0
    for key, ks in by_line.items():
        cw, cur = [], []
        for c in lines.get(key, []):
            if c[0].isspace() or ord(c[0]) < 32:   # MuPDF's words break at control characters too
                if cur:
                    cw.append(cur)
                    cur = []
            else:
                cur.append(c)
        if cur:
            cw.append(cur)
        if len(cw) != len(ks) or any("".join(c[0] for c in cw[n]) != ws[k]["t"] for n, k in enumerate(ks)):
            # PyMuPDF's words and its characters disagree on this line: the word stays whole
            if any(c[0].isalnum() and MATH_EXTENSION.match(c[1]) for c in lines.get(key, [])):
                stuck.append(f"p{key[0]}: {' '.join(ws[k]['t'] for k in ks)[:60]!r}")
            if any(alphabet_letter(c[0], c[1]) != c[0] for c in lines.get(key, [])):
                stuck.append(f"p{key[0]}: a math-alphabet letter in {' '.join(ws[k]['t'] for k in ks)[:60]!r}")
            # a bold or sans-serif letter is told only in a display, which isn't known yet: the display letters stop
            if any(_faced(c[0], c[1]) != (alphabet_letter(c[0], c[1]), None) for c in lines.get(key, [])):
                unsplit.update({k: ' '.join(ws[k]['t'] for k in ks)[:60] for k in ks})
            continue
        carry = None
        for n, k in enumerate(ks):
            if cw[n][0][4][0] < 0.9:
                vertical.add(k)
            chars = [c for c in cw[n] if not (c[0].isalnum() and MATH_EXTENSION.match(c[1]))]
            # a combining mark the text layer gives no width at the end of a word overprints the glyph after the space,
            # not the letter before it: "mean̄ 𝜙" (2611.26897v1) prints φ̄, "dj̸ =" (2611.33896v1) prints ≠. It moves
            # onto the next word's first glyph; a circumflex goes before the word instead, as the registry's hat form
            # reads it ("ˆ{1}"), and MA.hats sets it on the word's first letter (2611.26897v1 display 12 prints
            # \widehat{\Pr}, a wide hat the layer gives as a zero-width U+0302 after the ratio colon before it)
            if carry is not None and chars:
                if carry == "\u0302":
                    chars[0] = ("\u02c6" + chars[0][0],) + chars[0][1:]
                else:
                    chars[0] = (unicodedata.normalize("NFC", chars[0][0] + carry),) + chars[0][1:]
                words.marks += 1
            carry = None
            if chars and len(chars[-1][0]) == 1 and unicodedata.category(chars[-1][0])[0] == "M" and chars[-1][6] - chars[-1][5] < 0.01:
                carry = chars.pop()[0]
            for q in range(len(chars) - 2, -1, -1):
                acc, base = chars[q], chars[q + 1]
                if acc[0] in COMBINING and base[0].isalpha() and base[5] <= (acc[5] + acc[6]) / 2 <= base[6]:
                    chars[q:q + 2] = [(unicodedata.normalize("NFC", base[0] + COMBINING[acc[0]]),) + base[1:]]
                    words.accents += 1
            if not chars:
                split[k] = ""
                continue
            parts, cur, kinds = [], chars[0][0], []
            # the same parts with each letter as its font prints it (alphabet_letter), and as it prints in a display
            # (display_letter), for the display letters
            sparts, scur = [], alphabet_letter(chars[0][0], chars[0][1])
            dparts, dcur = [], display_letter(chars[0][0], chars[0][1])
            odd = sorted({p for p in (_faced(c[0], c[1])[1] for c in chars) if p})
            if odd:
                faceless[k] = odd
            for a, b in zip(chars, chars[1:]):
                switch = bool(B.MATH_FONT.match(a[1])) != bool(B.MATH_FONT.match(b[1]))
                # raised or lowered: a baseline 0.15 of the size away, or any visible step (0.03) into or out of a
                # smaller size, the way TeX sets a script (a subscript drops 0.15 em or less: f_θ in 2611.33896v1
                # drops 1.2 to 1.5 pt at 10 pt and was split in some places and not others under the first rule)
                dy, big = abs(a[3] - b[3]), max(a[2], b[2])
                shift = a[4][0] > 0.99 and (dy > 0.15 * big or (min(a[2], b[2]) < 0.85 * big and dy > 0.03 * big))
                if switch or shift:
                    parts.append(cur)
                    sparts.append(scur)
                    dparts.append(dcur)
                    # a split at a font switch alone (same size, same baseline, no shift, the letters touching) is
                    # inside one printed word: the checker may read the word written whole ("τ-bench", "top-p"); a
                    # script split never. Touching, measured over every such switch in the six: top-p, top-k, 2B and
                    # δSav sit 0.04 em apart or less, and τ-bench 0.06 to 0.11 em (the box of an italic letter leaves
                    # out its italic correction); a math letter before a text word whose space the text layer leaves
                    # out ("𝐴denote" in 2611.26897v1) is 0.18 em away or more. A switch between the two stops the build.
                    gap = (b[5] - a[6]) / big
                    level = abs(a[2] - b[2]) <= 0.01 * big and dy <= 0.03 * big
                    joinable = (a[0].isalnum() or a[0] in "-\u2010") and b[0].isalnum()
                    if not shift and level and joinable and 0.12 < gap < 0.17:
                        stuck.append(f"p{key[0]}: font switch {a[0]!r}|{b[0]!r} {gap:.3f} em apart, neither touching nor a space")
                    kinds.append(not shift and level and -0.1 <= gap <= 0.15)
                    cur = b[0]
                    scur = alphabet_letter(b[0], b[1])
                    dcur = display_letter(b[0], b[1])
                else:
                    cur += b[0]
                    scur += alphabet_letter(b[0], b[1])
                    dcur += display_letter(b[0], b[1])
            parts.append(cur)
            sparts.append(scur)
            dparts.append(dcur)
            # a TeX logo is one word set with shifts (LaTeX's raised A, TeX's lowered E): every split in it joins
            if len(parts) > 1 and re.sub(r"[^a-z]", "", unicodedata.normalize("NFKC", "".join(parts)).lower()) in LOGOS:
                kinds = [True] * len(kinds)
                logos.append(f"p{key[0]}: {''.join(parts)!r}")
            # a hyphen at the switch joins the parts ("τ-bench"): it stays at the end of the part before, where the
            # checker's tokenizer keeps it ("τ- bench", like "top- p"), not at the start of the next, where it is lost
            for n in range(1, len(parts)):
                if len(parts[n]) > 1 and parts[n][0] in "-\u2010" and parts[n - 1]:
                    parts[n - 1] += parts[n][0]
                    parts[n] = parts[n][1:]
                    sparts[n - 1] += sparts[n][0]
                    sparts[n] = sparts[n][1:]
                    dparts[n - 1] += dparts[n][0]
                    dparts[n] = dparts[n][1:]
            if " ".join(parts) != ws[k]["t"]:
                split[k] = " ".join(parts)
                joins[k] = (parts, kinds)
            if sparts != parts:
                styled[k] = " ".join(sparts)
            if dparts != parts:
                shown[k] = " ".join(dparts)
    if stuck:
        sys.exit("letters the script can't split or join by character:\n  " + "\n  ".join(stuck))
    res = [split.get(k, w["t"]) for k, w in enumerate(ws)]
    words.logos = logos
    sites = {}
    for h in hits:
        if not h.get("kind"):
            continue
        i, j = h["_i"], h["_j"]
        if any(ch in COMBINING for ch in ws[i]["t"] + ws[j]["t"]):
            sys.exit(f"line-end break {h['printed']!r} p{ws[i]['page']}: a spacing accent in a broken word")
        if i in styled or j in styled:
            sys.exit(f"line-end break {h['printed']!r} p{ws[i]['page']}: a math-alphabet letter in a broken word")
        # a bold or sans-serif letter in a broken word: shown[] holds the word unbroken, so a display can't read it
        for x in (i, j):
            if x in shown:
                unsplit[x] = f"line-end break {h['printed']!r}"
        lead = ws[i]["t"][: len(ws[i]["t"]) - 1 - len(h["a"])]
        rest = ws[j]["t"][len(h["b"]):]
        if h["kind"] == "suspended":
            res[i], res[j] = lead + h["a"] + "-", h["b"] + rest
        else:
            res[i], res[j] = lead + B.form(h["kind"], h["a"], h["b"]) + rest, ""
            sites[i] = (lead + h["a"], h["b"] + rest, h)
    words.styled, words.shown, words.faceless, words.unsplit = styled, shown, faceless, unsplit
    return res, vertical, joins, sites


def classes(doc, ws, vertical, tables, figures, displays):
    H = {p + 1: doc[p].rect.height for p in range(len(doc))}
    W = {p + 1: doc[p].rect.width for p in range(len(doc))}
    by_line = collections.defaultdict(list)
    for k, w in enumerate(ws):
        by_line[(w["page"], w["b"], w["l"])].append(k)

    def margin(w):
        return w["y1"] < 0.08 * H[w["page"]] or w["y0"] > 0.93 * H[w["page"]]
    shape = {key: re.sub(r"\d+", "#", " ".join(ws[k]["t"] for k in ks)).strip()
             for key, ks in by_line.items() if all(margin(ws[k]) for k in ks)}
    recurs = collections.Counter(shape.values())
    # a page number: a line that is only a number, the top or bottom line of its page, at the same height on three pages
    # or more, wherever it sits (2611.26897v1 sets its page numbers a little above the bottom band)
    top, bottom = {}, {}
    for key, ks in by_line.items():
        y0, y1 = min(ws[k]["y0"] for k in ks), max(ws[k]["y1"] for k in ks)
        top[key[0]] = min(top.get(key[0], y0), y0)
        bottom[key[0]] = max(bottom.get(key[0], y1), y1)
    placed = {}
    for key, ks in by_line.items():
        y0, y1 = min(ws[k]["y0"] for k in ks), max(ws[k]["y1"] for k in ks)
        text = " ".join(ws[k]["t"] for k in ks).strip()
        if (y0 == top[key[0]] or y1 == bottom[key[0]]) and re.fullmatch(r"\d+|[ivxlc]+", text):
            placed[key] = round(y0)
    pages_at = collections.defaultdict(set)
    for key, v in placed.items():
        pages_at[v].add(key[0])
    cls, where = ["r"] * len(ws), {}
    for key, ks in by_line.items():
        s = shape.get(key)
        if (s is not None and (recurs[s] >= 3 or re.fullmatch(r"[#ivxlc]+", s))) or (key in placed and len(pages_at[placed[key]]) >= 3):
            for k in ks:
                cls[k] = "x"
    for k in vertical:
        w = ws[k]
        if w["x1"] < 0.12 * W[w["page"]] or w["x0"] > 0.88 * W[w["page"]]:
            cls[k] = "x"
    tab = collections.defaultdict(list)
    for t in tables:
        tab[t["page"]].append((t["label"], pymupdf.Rect(t["box"]) + (-2, -2, 2, 2)))
    fig = collections.defaultdict(list)
    for f in figures:
        fig[f["page"]].append((f["label"], pymupdf.Rect(f["box"]), pymupdf.Rect(f["caption_box"])))
    for k, w in enumerate(ws):
        if cls[k] != "r":
            continue
        c = pymupdf.Point((w["x0"] + w["x1"]) / 2, (w["y0"] + w["y1"]) / 2)
        for lab, R in tab[w["page"]]:
            if R.contains(c):
                cls[k], where[k] = "t", lab
        if cls[k] == "r":
            for lab, R, cap in fig[w["page"]]:
                if R.contains(c) and not cap.contains(c):
                    cls[k], where[k] = "f", lab
        if cls[k] == "r":
            for d in displays:
                if d["page"] == w["page"] and pymupdf.Rect(d["box"]).contains(c):
                    cls[k], where[k] = "e", d["id"]
    return cls, where


# ---- 5. equation numbers

def equation_numbers(doc, tables, figures):
    rights = collections.Counter()
    for page in doc:
        lines = collections.defaultdict(list)
        for w in page.get_text("words", sort=False):
            lines[(w[5], w[6])].append(w)
        rights.update(max(round(w[2]) for w in ws) for ws in lines.values() if len(ws) >= 6)
    edges = [x for x, n in rights.most_common(3) if n >= 0.05 * sum(rights.values())]
    boxes = collections.defaultdict(list)
    for r in tables + figures:
        boxes[r["page"]].append(pymupdf.Rect(r["box"]))
    out = []
    for pno, page in enumerate(doc, 1):
        words = page.get_text("words", sort=False)
        for w in words:
            m = EQ_TAG.match(w[4])
            if not m:
                continue
            r = pymupdf.Rect(w[:4])
            c = (r.tl + r.br) / 2
            if any(b.contains(c) for b in boxes[pno]) or min(abs(r.x1 - e) for e in edges) > 3:
                continue
            same = [v for v in words if v is not w and abs((v[1] + v[3]) / 2 - c.y) < 3]
            if any(v[0] >= r.x1 - 0.5 for v in same):
                continue
            if r.x0 - max((v[2] for v in same if v[2] <= r.x0 + 0.5), default=0) < 15:
                continue
            out.append({"number": m.group(1), "page": pno, "box": rect(r)})
    return out


# ---- 6. displays

def display_regions(doc, tables, figures, eqnums):
    body = body_signature(doc)

    def is_body_font(f):
        return f[0] == body[0] and abs(f[1] - body[1]) <= 0.3
    regs = collections.defaultdict(list)
    for r in tables + figures:
        regs[r["page"]].append(pymupdf.Rect(r["box"]))
        if "caption_box" in r:
            regs[r["page"]].append(pymupdf.Rect(r["caption_box"]))
    tags = collections.defaultdict(list)
    for e in eqnums:
        tags[e["page"]].append(e)
    out = []
    for pno, page in enumerate(doc, 1):
        W, H = page.rect.width, page.rect.height
        pieces = []
        for b in page.get_text("dict", flags=pymupdf.TEXTFLAGS_WORDS)["blocks"]:
            for ln in b.get("lines", []):
                r = pymupdf.Rect(ln["bbox"])
                if r.y1 < 0.08 * H or r.y0 > 0.93 * H or ln["dir"][0] < 0.99:
                    continue
                if any(g.contains((r.tl + r.br) / 2) for g in regs[pno]):
                    continue
                n = m = 0
                fonts = collections.Counter()
                for sp in ln["spans"]:
                    for ch in sp["text"]:
                        if not ch.isspace():
                            n += 1
                            m += bool(B.MATH_FONT.match(sp["font"]) or ch in OPERATORS)
                    fonts[(sp["font"], round(sp["size"], 1))] += len(sp["text"].strip())
                if n:
                    pieces.append({"r": r, "n": n, "m": m, "font": fonts.most_common(1)[0][0],
                                   "text": " ".join(sp["text"] for sp in ln["spans"])})
        if not pieces:
            continue
        body_pieces = [q for q in pieces if is_body_font(q["font"])]
        two = (sum(1 for q in body_pieces if q["r"].x1 < W / 2 + 5) > 8
               and sum(1 for q in body_pieces if q["r"].x0 > W / 2 - 5) > 8)

        def side(r):
            return "L" if r.x1 < W / 2 + 5 else "R" if r.x0 > W / 2 - 5 else "M"
        # printed lines: PyMuPDF breaks a line where inline math changes font or baseline
        lines = []
        for q in sorted(pieces, key=lambda q: (q["r"].y0, q["r"].x0)):
            for ln in lines:
                r = ln["r"]
                overlap = min(r.y1, q["r"].y1) - max(r.y0, q["r"].y0)
                if ((not two or side(r) == side(q["r"])) and overlap >= 0.5 * min(r.height, q["r"].height)
                        and abs((r.y0 + r.y1) / 2 - (q["r"].y0 + q["r"].y1) / 2) < 0.6 * max(r.height, q["r"].height)):
                    ln["parts"].append(q)
                    ln["r"] = r | q["r"]
                    break
            else:
                lines.append({"r": pymupdf.Rect(q["r"]), "parts": [q]})
        for ln in lines:
            ps = sorted(ln["parts"], key=lambda q: q["r"].x0)
            fonts = collections.Counter()
            for q in ps:
                fonts[q["font"]] += q["n"]
            ln["math"] = sum(q["m"] for q in ps) / sum(q["n"] for q in ps)
            ln["font"] = fonts.most_common(1)[0][0]
            ln["text"] = " ".join(q["text"] for q in ps)
        body_lines = [ln for ln in lines if is_body_font(ln["font"])]
        left = min((ln["r"].x0 for ln in body_lines), default=0)
        right = max((ln["r"].x1 for ln in body_lines), default=W)

        def column(r):
            if not two:
                return (left, right)
            return (left, W / 2) if (r.x0 + r.x1) / 2 < W / 2 else (W / 2, right)
        found = []
        for ln in lines:
            r = ln["r"]
            c0, c1 = column(r)
            cw = c1 - c0
            tagged = any(pymupdf.Rect(t["box"]).intersects(r) for t in tags[pno])
            body_line = is_body_font(ln["font"]) and r.width >= 0.85 * cw and ln["math"] < 0.3
            centred = abs((r.x0 + r.x1) / 2 - (c0 + c1) / 2) < 0.12 * cw and r.width < 0.85 * cw
            indented = r.x0 > c0 + 0.08 * cw
            if tagged or (not body_line and not ALGORITHM_LINE.match(ln["text"]) and ln["math"] >= 0.35
                          and (centred or indented)):
                found.append(ln)
        found.sort(key=lambda ln: (column(ln["r"])[0], ln["r"].y0))
        groups = []
        for ln in found:
            if groups and column(groups[-1]) == column(ln["r"]) and ln["r"].y0 - groups[-1].y1 < 6:
                groups[-1] |= ln["r"]
            else:
                groups.append(pymupdf.Rect(ln["r"]))
        for R in groups:
            nums = [t["number"] for t in tags[pno] if R.contains((pymupdf.Rect(t["box"]).tl + pymupdf.Rect(t["box"]).br) / 2)]
            out.append({"page": pno, "box": rect(R), "numbers": nums})
    for k, d in enumerate(out, 1):
        d["id"] = f"display {k}"
    return out


def html_displays(html):
    """The LaTeXML HTML's display equations in order, each top-level ltx_equation or ltx_equationgroup table: its tags,
    its folded operators (from <mo>, and from <mi> for the prefix operators), its fractions (<mfrac> without
    linethickness 0) and the hyphens inside its <mtext>."""
    from html.parser import HTMLParser
    EQ = {"ltx_equation", "ltx_equationgroup"}

    class P(HTMLParser):
        def __init__(self):
            super().__init__()
            self.stack, self.out, self.tag_open, self.tok, self.tok_tag = [], [], None, None, None

        def handle_starttag(self, tag, attrs):
            a = dict(attrs)
            cls = set((a.get("class") or "").split())
            inside = any(self.stack)
            if tag == "table":
                top = bool(EQ & cls) and not inside
                self.stack.append(top or (bool(EQ & cls) and "inner"))
                if top:
                    self.out.append({"numbers": [], "operators": collections.Counter(), "fractions": 0, "text_hyphens": 0})
            elif not inside:
                return
            elif {"ltx_tag_equation", "ltx_tag_equationgroup"} & cls:
                self.tag_open = ""
            elif tag in ("mo", "mi", "mtext"):
                self.tok, self.tok_tag = "", tag
            elif tag == "mfrac" and a.get("linethickness") not in ("0", "0pt", "0.0pt"):
                self.out[-1]["fractions"] += 1

        def handle_endtag(self, tag):
            if tag == "table" and self.stack:
                self.stack.pop()
            elif tag == "span" and self.tag_open is not None:
                self.out[-1]["numbers"].append(self.tag_open.strip().strip("()"))
                self.tag_open = None
            elif tag in ("mo", "mi", "mtext") and self.tok is not None:
                for ch in self.tok:
                    if self.tok_tag == "mtext":
                        self.out[-1]["text_hyphens"] += ch in HYPHENS
                        continue
                    x = FOLD.get(ch, ch)
                    if x in COMPARED and (self.tok_tag == "mo" or x in PREFIX):
                        self.out[-1]["operators"][x] += 1
                self.tok = None

        def handle_data(self, data):
            if self.tag_open is not None:
                self.tag_open += data
            if self.tok is not None:
                self.tok += data
    p = P()
    p.feed(open(html, encoding="utf-8").read())
    return p.out


def display_contents(doc, d):
    """The display's operators and text hyphens from the PDF characters in its box, its letters from its words, and
    the horizontal rules drawn in it."""
    R = pymupdf.Rect(d["box"])
    ops, hyphens, letters = collections.Counter(), 0, []
    for b in doc[d["page"] - 1].get_text("rawdict", flags=pymupdf.TEXTFLAGS_WORDS)["blocks"]:
        for ln in b.get("lines", []):
            for sp in ln["spans"]:
                for ch in sp["chars"]:
                    r = pymupdf.Rect(ch["bbox"])
                    if not R.contains((r.tl + r.br) / 2):
                        continue
                    x = ch["c"]
                    if MATH_EXTENSION.match(sp["font"]):
                        x = CMEX_OPERATORS.get(x, "")
                    elif x in HYPHENS and not B.MATH_FONT.match(sp["font"]):
                        hyphens += 1
                        continue
                    x = FOLD.get(x, x)
                    if x in COMPARED:
                        ops[x] += 1
    rules = sum(1 for dr in doc[d["page"] - 1].get_drawings()
                if dr["rect"].height <= 1.2 and dr["rect"].width >= 3 and (R + (-1, -2, 1, 2)).contains(dr["rect"]))
    return ops, hyphens, rules


def display_letters(tokens):
    """The display's letters and digits, each with the combining marks right after it in its token ("c̄" is one letter,
    as "ḡ" is), sorted. A hat is read as MA.hats reads it: "ˆz", z with U+0302 and ẑ are each ẑ, never z. Other modifier
    letters are left out."""
    out = []
    for t in tokens:
        after_letter = False
        for ch in MA.hats(MA.fold(t)).translate(B.LETTER_FOLD).lower():
            cat = unicodedata.category(ch)
            if cat in ("Ll", "Lu", "Lt", "Lo", "Nd", "Nl", "No"):
                out.append(ch)
                after_letter = True
            elif cat[0] == "M" and after_letter:
                out[-1] = unicodedata.normalize("NFC", out[-1] + ch)
            else:
                after_letter = False
    return "".join(sorted(out))


def overlay(doc, ws, cls, tables, figures, displays, dest):
    """Every page with its word classes painted: figure green, table blue, display orange, furniture grey; regions
    outlined."""
    os.makedirs(dest, exist_ok=True)
    fill = {"f": (0.2, 0.75, 0.3), "t": (0.25, 0.45, 0.95), "e": (0.95, 0.55, 0.1), "x": (0.55, 0.55, 0.55)}
    for k, w in enumerate(ws):
        if cls[k] in fill:
            doc[w["page"] - 1].draw_rect(pymupdf.Rect(w["x0"], w["y0"], w["x1"], w["y1"]), color=None,
                                         fill=fill[cls[k]], fill_opacity=0.35)
    for f in figures:
        doc[f["page"] - 1].draw_rect(pymupdf.Rect(f["box"]), color=(0.9, 0.1, 0.1), width=1)
    for t in tables:
        doc[t["page"] - 1].draw_rect(pymupdf.Rect(t["box"]), color=(0.1, 0.3, 0.9), width=1)
    for d in displays:
        doc[d["page"] - 1].draw_rect(pymupdf.Rect(d["box"]), color=(0.85, 0.4, 0.0), width=1)
    for pno, page in enumerate(doc, 1):
        page.get_pixmap(dpi=80).save(os.path.join(dest, f"page-p{pno:02d}.png"))


def build(pid, pdf, html):
    doc = pymupdf.open(pdf)
    grids = json.load(open(os.path.join(HERE, "..", "tables", f"{pid}.json")))["tables"]
    overrides = json.load(open(os.path.join(HERE, "overrides.json")))
    tables, stops = [], []
    for t in grids:
        bag = collections.Counter(x for row in t["rows"] for c in row["cells"] for x in ctoks(c))
        for p in t["pages"]:
            got = table_region(doc[p - 1], bag)
            if got is None:
                stops.append(f"{t['label']} p{p}: no line on the page holds a word of its grid")
                continue
            tables.append({"label": t["label"], "page": p, "box": rect(got[3])})
    figures = figure_regions(doc, tables)
    apply_overrides(pid, figures, overrides)
    stops += region_stops(doc, tables, figures)
    if stops:
        sys.exit(f"{pid}: the regions can't be truth:\n  " + "\n  ".join(stops))

    ws = B.load_words(doc)
    hraw = B.html_text(html)
    hits = B.classify(B.enumerate_hits(ws, B.toks(hraw)), ws, B.toks(hraw), hraw, None)
    B.exclude_table_cells(hits, grids)
    res, vertical, joins, sites = words(doc, ws, hits)
    # LaTeXML's own credit in the page footer (ltx_LaTeXML_logo) is not paper text
    in_html = len(re.findall(r'class="[^"]*\bltx_(?!LaTeXML_)[A-Za-z]*TeX[A-Za-z]*_logo\b', open(html, encoding="utf-8").read()))
    if len(words.logos) != in_html:
        sys.exit(f"{pid}: the PDF prints {len(words.logos)} TeX logos split by shifts ({words.logos}), LaTeXML marks {in_html}")
    eqnums = equation_numbers(doc, tables, figures)
    displays = display_regions(doc, tables, figures, eqnums)
    printed = [d["numbers"] for d in displays]
    from_html = html_displays(html)
    expected = [h["numbers"] for h in from_html]
    if printed != expected:
        sys.exit(f"{pid}: the PDF's displays {printed} don't match the HTML's {expected}")
    alternates = json.load(open(os.path.join(HERE, "alternates.json"), encoding="utf-8")).get(pid, [])
    gate = []
    for d, h in zip(displays, from_html):
        ops, hyphens, rules = display_contents(doc, d)
        if h["fractions"] != rules:
            gate.append(f"{d['id']} {d['numbers']}: {h['fractions']} fractions in the HTML, {rules} rules drawn in the box")
        if h["text_hyphens"] != hyphens:
            gate.append(f"{d['id']} {d['numbers']}: {hyphens} hyphens in a text font, {h['text_hyphens']} in the HTML's <mtext>")
        alts = [a for a in alternates if a["equation"] in d["numbers"]]
        if hyphens:
            alts.append({"printed": "", "source": "-", "n": hyphens,
                         "why": "text inside the display: hyphens set in a text font in the PDF and inside <mtext> in the LaTeXML HTML"})
        read = collections.Counter(ops)
        for a in alts:
            if a["printed"]:
                read[a["printed"]] -= a["n"]
            if a["source"] in COMPARED:
                read[a["source"]] += a["n"]
        read = +read
        if read != h["operators"]:
            gate.append(f"{d['id']} {d['numbers']}: PDF only {dict(read - h['operators'])}, HTML only {dict(h['operators'] - read)}")
        d["operators"] = dict(sorted(ops.items()))
        d["fractions"] = h["fractions"]
        d["alternates"] = [{k: a[k] for k in ("printed", "source", "n", "why")} for a in alts]
    for a in alternates:
        if not any(a["equation"] in d["numbers"] for d in displays):
            gate.append(f"alternates.json names equation ({a['equation']}), which no display holds")
    if gate:
        sys.exit(f"{pid}: the display operators don't match the HTML's:\n  " + "\n  ".join(gate))
    for e in eqnums:
        e["display"] = next(d["id"] for d in displays if e["number"] in d["numbers"] and d["page"] == e["page"])
    cls, where = classes(doc, ws, vertical, tables, figures, displays)
    # each table's region words, breaks joined, against its grid: a region that misses rows or takes in other text
    # stops the build
    for t in tables:
        g = next(x for x in grids if x["label"] == t["label"])
        bag = collections.Counter(x for row in g["rows"] for c in row["cells"] for x in ctoks(c))
        if len(g["pages"]) > 1:
            stops.append(f"{t['label']}: printed over pages {g['pages']}; the grid truth doesn't say which rows are on which")
        got = collections.Counter(x for k in range(len(ws)) if where.get(k) == t["label"] and ws[k]["page"] == t["page"]
                                  for x in (ctoks(res[k]) if res[k] else []))
        hit = sum((bag & got).values())
        t["grid_match"] = [round(hit / max(1, sum(got.values())), 3), round(hit / max(1, sum(bag.values())), 3)]
        if min(t["grid_match"]) < 0.9:
            stops.append(f"{t['label']} p{t['page']}: its region's words match the grid at precision "
                         f"{t['grid_match'][0]}, recall {t['grid_match'][1]}")
    if stops:
        sys.exit(f"{pid}: the table regions can't be truth:\n  " + "\n  ".join(stops))
    moved, listed, in_cells = set(), [], []
    for h in hits:
        if h.get("kind") and h["_j"] > h["_i"] + 1:
            moved.update(range(h["_i"] + 1, h["_j"]))
    runs = []
    for k in [k for k in range(len(ws)) if k not in moved] + sorted(moved):
        tt = ctoks(res[k]) if res[k] else []
        if not tt:
            continue
        # which tokens continue the one before them as one printed word, across a font switch
        glue = []
        if k in joins and " ".join(joins[k][0]) == res[k]:
            parts, kinds = joins[k]
            pt = [ctoks(x) for x in parts]
            assert sum(pt, []) == tt
            at = 0
            for q in range(len(parts) - 1):
                at += len(pt[q])
                edge = unicodedata.normalize("NFKC", parts[q][-1:] + parts[q + 1][:1])
                if kinds[q] and pt[q] and pt[q + 1] and len(edge) == 2 and (edge[0].isalnum() or edge[0] in "-\u2010") and edge[1].isalnum():
                    glue.append(at)
        # a line-end break the hyphen family judges: the token it resolves to, and its printed pieces
        site = None
        if k in sites:
            L, R = ctoks(sites[k][0]), ctoks(sites[k][1])
            word = L[-1] + ("" if sites[k][2]["kind"] == "split" else "-") + R[0] if L and R else None
            if word is None or len(tt) != len(L) + len(R) - 1 or tt[len(L) - 1] != word:
                sys.exit(f"{pid}: line-end break {sites[k][2]['printed']!r} p{ws[k]['page']} doesn't resolve to one token: {tt}")
            # one in a table's region is left to table-cells, as the hyphen truth's excluded[] says, and isn't marked
            if cls[k] == "t":
                in_cells.append((ws[k]["page"], sites[k][2]["printed"]))
            else:
                site = (len(L) - 1, L[-1], R[0])
                listed.append((ws[k]["page"], sites[k][2]["printed"], sites[k][2]["kind"]))
        key = (ws[k]["page"], cls[k], where.get(k))
        if runs and (runs[-1]["p"], runs[-1]["c"], runs[-1].get("in")) == key:
            base = len(runs[-1]["t"].split(" "))
            runs[-1]["t"] += " " + " ".join(tt)
        else:
            base = 0
            runs.append({"p": key[0], "c": key[1], "t": " ".join(tt)})
            if key[2]:
                runs[-1]["in"] = key[2]
        if glue:
            runs[-1].setdefault("j", []).extend(base + g for g in glue)
        if site:
            runs[-1].setdefault("h", []).append([base + site[0], site[1], site[2]])
    # the sites are the hyphen truth's: its list, not this script's reading, says which breaks that family judges
    hy = json.load(open(os.path.join(HERE, "..", "hyphens", f"{pid}.json"), encoding="utf-8"))
    for mine, theirs, name in ((listed, [(e["page"], e["printed"], e["kind"]) for e in hy["entries"]], "entries[]"),
                               (in_cells, [(e["page"], e["printed"]) for e in hy["excluded"]], "excluded[]")):
        a, b = collections.Counter(mine), collections.Counter(theirs)
        if a != b:
            sys.exit(f"{pid}: the line-end breaks differ from the hyphen truth's {name}: here only "
                     f"{sorted((a - b).elements())}, there only {sorted((b - a).elements())}")
    odd = [f"{d['id']}: {ws[k]['t']!r} in {', '.join(words.faceless[k])}" for d in displays for k in range(len(ws))
           if where.get(k) == d["id"] and k in words.faceless]
    odd += [f"{d['id']}: {ws[k]['t']!r}, whose bold or sans-serif letters can't be read by character ({words.unsplit[k]!r})"
            for d in displays for k in range(len(ws)) if where.get(k) == d["id"] and k in words.unsplit]
    if odd:
        sys.exit(f"{pid}: display letters this script can't read:\n  " + "\n  ".join(odd))
    for d in displays:
        d["letters"] = display_letters([t for k in range(len(ws)) if where.get(k) == d["id"] and res[k]
                                        for t in ctoks_keeping(words.shown.get(k, res[k]))])
    out = {"id": pid, "pages": len(doc), "tables": tables, "figures": figures, "displays": displays,
           "equation_numbers": eqnums, "runs": runs}
    return out, (doc, ws, cls, tables, figures, displays)


def main(argv):
    pid, pdf, html, dest = argv[:4]
    out, parts = build(pid, pdf, html)
    with open(dest, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=0)
        fh.write("\n")
    if "--overlay" in argv:
        overlay(*parts, argv[argv.index("--overlay") + 1])
    n = collections.Counter()
    for r in out["runs"]:
        n[r["c"]] += len(r["t"].split())
    print(pid, "words:", dict(sorted(n.items())), "tables", len(out["tables"]), "figures", len(out["figures"]),
          "displays", len(out["displays"]), "equation numbers", [e["number"] for e in out["equation_numbers"]])


if __name__ == "__main__":
    main(sys.argv[1:])

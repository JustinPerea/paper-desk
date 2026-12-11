"""PDF text-layer helpers shared by validate.py and the PDF route (assemble_pdf.py)."""
import re
import unicodedata
from collections import Counter

# Math fonts: TeX (Computer/Latin Modern, AMS, txfonts) and Word/OpenType math (Cambria Math, STIX, XITS).
MATHFONT = re.compile(r"^(CMMI|CMSY|CMEX|MSAM|MSBM|CMBSY|LMMathItalic|LMMathSymbols|rsfs|eufm|stmary|txsy|txmi"
                      r"|CambriaMath|Cambria-Math|STIXMath|STIXTwoMath|XITSMath|LatinModernMath)", re.I)


def footnote_marks(doc):
    """Footnote/affiliation marks: raised digits or symbols in the text font, note numbers that start a small-font
    line in the lower part of a page, and raised note letters after a mark or at the start of a note. Math superscripts (math fonts, or after a digit) are kept.
    Returns {page index: {(block, line, span)}} in page.get_text("dict") numbering."""
    sizes = Counter()
    for page in doc:
        for b in page.get_text("dict")["blocks"]:
            for l in b.get("lines", []):
                for s in l["spans"]:
                    sizes[round(s["size"], 1)] += len(s["text"])
    if not sizes:
        return {}
    body = sizes.most_common(1)[0][0]
    small_start = lambda sp, s: (0.5 * body <= s["size"] <= 0.75 * body and len(sp) > 1
                                 and re.fullmatch(r"\d{1,3}", s["text"].strip()))
    # a page listing many numbered affiliations (each line starts with its small raised number, anywhere on the page)
    starts = [sum(1 for b in page.get_text("dict")["blocks"] for l in b.get("lines", [])
                  if l["spans"] and small_start(l["spans"], l["spans"][0])) for page in doc]
    affil = set()
    for pno, n in enumerate(starts):
        if n >= 8 or (n >= 3 and pno - 1 in affil):   # the list's last few entries on the next page
            affil.add(pno)
    marks = {}
    for pno, page in enumerate(doc):
        for bi, b in enumerate(page.get_text("dict")["blocks"]):
            for li, l in enumerate(b.get("lines", [])):
                sp = l["spans"]
                for k, s in enumerate(sp):
                    prev = sp[k - 1] if k else None
                    nxt = sp[k + 1] if k + 1 < len(sp) else None
                    # a note letter, set small and high: after an author's affiliation mark ("Heefner,1,a") and
                    # before the note it keys ("a Deceased, April 2012"), where the text layer runs it into the word
                    if (re.fullmatch(r",?[a-z]", s["text"].strip()) and s["size"] <= 0.75 * body
                            and not MATHFONT.match(s["font"])):
                        line = max(sp, key=lambda x: x["size"])
                        high = s["bbox"][3] < line["bbox"][3] - 0.15 * line["size"]
                        if high and ((k and (bi, li, k - 1) in marks.get(pno, ()))
                                     or (k == 0 and nxt is not None and (s["bbox"][1] > 0.5 * page.rect.height or pno in affil))):
                            marks.setdefault(pno, set()).add((bi, li, k))
                        continue
                    if (not re.fullmatch(r"[\d∗*†‡§¶,]{1,5}", s["text"].strip()) or s["size"] >= 0.85 * body
                            or MATHFONT.match(s["font"])):
                        continue
                    # R² = 0.94: a raised digit between a one-letter variable and a relation is an exponent
                    power = (prev is not None and nxt is not None and re.search(r"(?:^|\W)[A-Za-z]$", prev["text"])
                             and re.match(r"\s*[=<>≈≤≥]", nxt["text"]))
                    raised = (s["flags"] & 1 and prev is not None and not re.search(r"\d$", prev["text"])
                              and not MATHFONT.match(prev["font"]) and not power)
                    affil_p1 = (pno == 0 and k == 0 and nxt is not None
                                and s["size"] < 0.85 * nxt["size"] and s["bbox"][3] < nxt["bbox"][3]
                                and 0.45 * body <= s["size"] <= 0.75 * body
                                and re.fullmatch(r"\d{1,2}", s["text"].strip())
                                and bool(nxt["text"].lstrip()[:1].isupper()))
                    note_start = (k == 0 and 0.5 * body <= s["size"] <= 0.75 * body and k + 1 < len(sp)
                                  and (s["bbox"][1] > 0.5 * page.rect.height or pno in affil))
                    if raised or note_start or affil_p1:
                        marks.setdefault(pno, set()).add((bi, li, k))
    footnote_marks.affiliation_pages = affil
    return marks


def mark_boxes(doc, marks):
    """The same marks as {page index: [(x0, y0, x1, y1, text)]}, for code that walks spans by position."""
    out = {}
    for pno, keys in marks.items():
        blocks = doc[pno].get_text("dict")["blocks"]
        for bi, li, k in keys:
            s = blocks[bi]["lines"][li]["spans"][k]
            out.setdefault(pno, []).append((*s["bbox"], s["text"].strip()))
    return out

def _respace(chars, size):
    """A span's text from its characters. Some PDFs store a run of words with no space characters at all, only
    wider gaps ("LIGOandconstructionandoperation"): in a long space-less span, a gap of 7% of the font size or
    more between two characters is a word space."""
    text = "".join(c["c"] for c in chars)
    if len(text) < 20 or " " in text or "\u00a0" in text:
        return text
    cut = [k for k in range(1, len(chars)) if chars[k]["bbox"][0] - chars[k - 1]["bbox"][2] > 0.07 * size]
    if len(cut) < 2:
        return text
    out, last = [], 0
    for k in cut:
        out.append(text[last:k]); last = k
    out.append(text[last:])
    return " ".join(out)


# TeX prints an accent as a glyph of its own, drawn over the glyph it belongs to: the text layer reads "Matˇej",
# "Grali´nski", "Lo¨ıc" (on a dotless i), and in math a bar before its letter ("¯c" for c with a bar). Each spacing
# accent and the combining mark it stands for.
ACCENTS = {"\u00b4": "\u0301", "\u02ca": "\u0301", "\u0060": "\u0300", "\u02cb": "\u0300", "\u00a8": "\u0308",
           "\u02c6": "\u0302", "\u02dc": "\u0303", "\u00af": "\u0304", "\u203e": "\u0305", "\u02d8": "\u0306",
           "\u02c7": "\u030c", "\u00b8": "\u0327", "\u02da": "\u030a", "\u02d9": "\u0307", "\u02dd": "\u030b",
           "\u02db": "\u0328"}
_DOTLESS = {"\u0131": "i", "\u0237": "j"}


def compose_accents(chars):
    """Characters (rawdict "chars", in text order; they may come from several spans of one line) with each spacing
    accent attached to its base: of the glyphs just after and just before it, the one its box overlaps more (the one
    after on a tie), when the accent's box covers at least half its own width of that glyph's box. Two narrow letters
    can both pass that test ("ı" and "l" under one acute), so the larger overlap decides, not the order. The base
    must be a letter or digit; it gets the accent as a combining mark
    and is NFC-normalised, so ˇ over e is ě and ¯ over c is c + U+0304, which has no composed form. An accent that
    stands apart from its neighbours (a backtick in code, a quoted accent) is left alone. Returns the characters
    without the attached accents."""
    chars = [dict(c) for c in chars]
    gone = set()
    for i, c in enumerate(chars):
        mark = ACCENTS.get(c["c"])
        if not mark:
            continue
        x0, x1 = c["bbox"][0], c["bbox"][2]
        if x1 - x0 <= 0:
            continue
        best, most = None, 0.5 * (x1 - x0)
        for j in (i + 1, i - 1):           # the glyph after first, so it keeps a tie
            if not 0 <= j < len(chars) or j in gone or not chars[j]["c"][:1].isalnum():
                continue
            b = chars[j]["bbox"]
            over = min(x1, b[2]) - max(x0, b[0])
            if over > most or best is None and over == most:
                best, most = j, over
        if best is not None:
            base = chars[best]["c"]
            chars[best]["c"] = unicodedata.normalize("NFC", _DOTLESS.get(base[0], base[0]) + base[1:] + mark)
            gone.add(i)
    return [c for k, c in enumerate(chars) if k not in gone]


# TeX's math symbol fonts (OMS encoding: cmsy, Latin Modern's LMMathSymbols) hold the calligraphic capitals in the A-Z
# slots, and the text layer reads them as plain letters: \mathcal{L} prints ℒ and reads "L". The same letters as
# texmath.py writes for \mathcal on the TeX route.
CALLIGRAPHIC = dict(zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "𝒜ℬ𝒞𝒟ℰℱ𝒢ℋℐ𝒥𝒦ℒℳ𝒩𝒪𝒫𝒬ℛ𝒮𝒯𝒰𝒱𝒲𝒳𝒴𝒵"))
_OMS = re.compile(r"(?:[A-Z]{6}\+)?(?:CMSY|CMBSY|LMMathSymbols)\d", re.I)
# The AMS font msbm holds the double-struck capitals in the same slots, read as plain letters too: \mathbb{E} prints 𝔼
# and reads "E" (2305.18290's expectations, and ℝ in 1706.03762, 1810.04805 and 2611.33896v1). texmath.py writes 𝔼 for
# \mathbb{E}.
DOUBLE_STRUCK = dict(zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "𝔸𝔹ℂ𝔻𝔼𝔽𝔾ℍ𝕀𝕁𝕂𝕃𝕄ℕ𝕆ℙℚℝ𝕊𝕋𝕌𝕍𝕎𝕏𝕐ℤ"))
_MSBM = re.compile(r"(?:[A-Z]{6}\+)?MSBM\d", re.I)
# A font whose capitals are another alphabet, and that alphabet: the letter it prints is not the letter it reads as.
ALPHABETS = ((_OMS, CALLIGRAPHIC), (_MSBM, DOUBLE_STRUCK))


def alphabet_char(c, font):
    """The character a glyph prints: a capital of a font in ALPHABETS as that alphabet's capital (cmsy's "D" is 𝒟,
    msbm's "E" is 𝔼); any other character as it is."""
    for pat, letters in ALPHABETS:
        if c in letters and pat.match(font or ""):
            return letters[c]
    return c

# Small caps. A font's small-cap glyphs sit in one block in alphabetical order, so a glyph's id minus its capital's
# code is the same for every letter of the block. The text layer gives each the code the font's map names, and some
# maps name one of them in lower case: 2611.26897v1's Source Sans maps every small cap to its capital but the small-cap
# I to "i", so "AGENT BEHAVIOUR" reads "BEHAViOUR" (A 1349, E 1353, I 1357, V 1370: 1284 above each capital's code).
_SC_CANDIDATE = re.compile(r"(?=[A-Za-z]*[a-z])(?:[A-Za-z]*[A-Z]){3}[A-Za-z]*")


def small_caps(chars):
    """Characters (dicts with "c", and "font" and "gid" where the glyph is known) of one line, in text order, with a
    lower-case letter raised to a capital when it sits in a word of three or more capitals and every letter of that
    word, its own glyph included, is on one glyph-id offset from its capital's code in one font. A real lower-case
    letter (GiB, LiDAR) has its glyph in another block, so its offset differs and the word is left alone."""
    out = [dict(c) for c in chars]
    k = 0
    while k < len(out):
        if not ("A" <= out[k]["c"] <= "Z" or "a" <= out[k]["c"] <= "z"):
            k += 1
            continue
        j = k
        while j < len(out) and ("A" <= out[j]["c"] <= "Z" or "a" <= out[j]["c"] <= "z"):
            j += 1
        word = out[k:j]
        if _SC_CANDIDATE.fullmatch("".join(c["c"] for c in word)) and all(c.get("gid") is not None for c in word) \
                and len({c.get("font") for c in word}) == 1 and len({c["gid"] - ord(c["c"].upper()) for c in word}) == 1:
            for c in word:
                c["c"] = c["c"].upper()
        k = j
    return out


_GLYPH_IDS = {}


def _glyph_ids(page):
    """{rounded origin of a character: (font, glyph id)} for the page's text, from MuPDF's text trace; kept per page,
    with the document it belongs to, as words such as LLMs or GPUs ask for it on most pages."""
    key = (id(page.parent), page.number)
    if key not in _GLYPH_IDS or _GLYPH_IDS[key][0] is not page.parent:
        _GLYPH_IDS[key] = (page.parent, {(round(c[2][0], 2), round(c[2][1], 2)): (tr["font"], c[1])
                                         for tr in page.get_texttrace() for c in tr["chars"]})
    return _GLYPH_IDS[key][1]


# Combining marks (Unicode category Mn) the text layer puts in the wrong place. MuPDF writes a zero-width mark where
# the pen stood after the glyph drawn before it, which is not where it prints: TeX draws a math accent before its base
# and moves it over the base (2611.26897v1's \bar{\phi} reads "mean̄ 𝜙", the macron after "mean"), and \not before
# the relation it strikes ("̸ =" for ≠, 2611.33896v1). The text trace has the mark's own origin and glyph id, and the
# glyph's outline gives where its ink is.
_MARK_INK = {}                  # (id of the document, page number) -> (the document, mark_ink's map)
_FONTS = {"doc": None, "xref": {}}      # one document's embedded fonts, read once each


def _outline_x(page, fonts, name, gid):
    """The x-range of glyph gid's outline at font size 1, in the page font the text trace names name; None when no
    embedded font matches the name, the matches disagree (two subsets of one font number their glyphs apart) or an
    outline can't be read."""
    import pymupdf
    got = set()
    for xref, base in fonts:
        if not (base.startswith(name) or name.startswith(base)):
            continue
        try:
            if _FONTS["doc"] is not page.parent:
                _FONTS["doc"], _FONTS["xref"] = page.parent, {}
            if xref not in _FONTS["xref"]:
                buf = page.parent.extract_font(xref)[-1]
                _FONTS["xref"][xref] = pymupdf.Font(fontbuffer=buf) if buf else None
            f = _FONTS["xref"][xref]
            path = pymupdf.mupdf.fz_outline_glyph(f.this, gid, pymupdf.mupdf.FzMatrix()) if f else None
            if path is None or not path.m_internal:
                return None
            r = pymupdf.Rect(pymupdf.mupdf.fz_bound_path(path, pymupdf.mupdf.FzStrokeState(None),
                                                         pymupdf.mupdf.FzMatrix()))
        except Exception:       # a font MuPDF can't read or outline: no evidence, no move
            return None
        got.add((round(r.x0, 4), round(r.x1, 4)))
    return got.pop() if len(got) == 1 else None


def mark_ink(page):
    """{(mark, rounded origin of the glyph drawn just before it): (x0, x1) of the mark's ink on the page} for each
    combining mark the page draws on a horizontal line, from MuPDF's text trace and the glyph outline (see above). The
    key is how the text layer places the mark: after that glyph. A mark whose ink can't be measured is left out. Kept
    per page, with the document it belongs to."""
    key = (id(page.parent), page.number)
    if key in _MARK_INK and _MARK_INK[key][0] is page.parent:
        return _MARK_INK[key][1]
    out, fonts, prev = {}, None, None
    for tr in page.get_texttrace():
        horizontal = tuple(round(v, 3) for v in tr.get("dir", (1, 0))) == (1, 0) and not tr.get("wmode")
        for c in tr["chars"]:
            if horizontal and prev is not None and 0 <= c[0] < 0x110000 and unicodedata.category(chr(c[0])) == "Mn":
                if fonts is None:
                    fonts = [(f[0], f[3].split("+")[-1]) for f in page.get_fonts()]
                x = _outline_x(page, fonts, tr["font"], c[1])
                if x and x[1] > x[0]:
                    out[(chr(c[0]), round(prev[0], 2), round(prev[1], 2))] = (c[2][0] + x[0] * tr["size"],
                                                                               c[2][0] + x[1] * tr["size"])
            prev = c[2]
    _MARK_INK[key] = (page.parent, out)
    return out


def place_marks(chars, ink):
    """Characters (rawdict "chars" of one line, in text order) with each combining mark moved onto the glyph its ink
    lies over: of the line's other characters, the one whose box holds the most of the ink, when that is at least 80%
    of its width. ink: mark_ink's map, which knows a mark by the glyph before it. A mark over two glyphs (2611.26897v1's
    hat over "Pr", TeX's widehat) and one with no measured ink stay where the text layer put them. The base is
    NFC-normalised, so "=" with U+0338 is ≠. Returns the characters without the moved marks."""
    chars = [dict(c) for c in chars]
    gone = set()
    for i, c in enumerate(chars):
        if i == 0 or len(c["c"]) != 1 or unicodedata.category(c["c"]) != "Mn":
            continue
        o = chars[i - 1]["origin"]
        x = ink.get((c["c"], round(o[0], 2), round(o[1], 2)))
        if not x:
            continue
        best, most = None, 0.8 * (x[1] - x[0])
        for j, d in enumerate(chars):
            if j == i or j in gone or not d["c"].strip() or unicodedata.category(d["c"][0]).startswith("M"):
                continue
            over = min(x[1], d["bbox"][2]) - max(x[0], d["bbox"][0])
            if over >= most:
                best, most = j, over
        if best is not None:
            chars[best]["c"] = unicodedata.normalize("NFC", chars[best]["c"] + c["c"])
            gone.add(i)
    return [c for k, c in enumerate(chars) if k not in gone]


def as_printed(page, lines, compose=True):
    """rawdict lines (changed in place) with what the text layer misreads put right: combining marks moved onto the
    glyphs they print over (place_marks), TeX's spacing accents attached to their glyphs (compose_accents, over the
    whole line, as an accent and its glyph may sit in different spans; a span left with no characters is dropped),
    small caps given as capitals (small_caps) and the capitals of fonts that print another alphabet as that alphabet:
    TeX's calligraphic ℒ, 𝒲 and the double-struck 𝔼, ℝ (alphabet_char). compose=False leaves spacing accents as their
    own glyphs, for eqlayout.py, which places them by geometry."""
    gids = ink = None
    for l in lines:
        spans = l["spans"]
        flat = [dict(c, span=k) for k, s in enumerate(spans) for c in s["chars"]]
        if any(len(c["c"]) == 1 and unicodedata.category(c["c"]) == "Mn" for c in flat):
            ink = mark_ink(page) if ink is None else ink
            flat = place_marks(flat, ink)
        kept = compose_accents(flat) if compose else flat
        if _SC_CANDIDATE.search("".join(c["c"] for c in kept)):
            gids = _glyph_ids(page) if gids is None else gids
            for c in kept:
                c["font"], c["gid"] = gids.get((round(c["origin"][0], 2), round(c["origin"][1], 2)), (None, None))
            kept = [{k: v for k, v in c.items() if k not in ("font", "gid")} for c in small_caps(kept)]
        for s in spans:
            s["chars"] = []
        for c in kept:
            s = spans[c.pop("span")]
            c["c"] = alphabet_char(c["c"], s.get("font", ""))
            s["chars"].append(c)
        l["spans"] = [s for s in spans if s["chars"]]


def text_dict(page, accents=False, respace=True, **kw):
    """page.get_text("dict", ...) with word spaces restored where the PDF stores none (see _respace); the block and
    line numbering is unchanged. accents=True reads the characters as printed (as_printed: accents attached, small
    caps and calligraphic capitals); validate.py reads the text layer without it. respace=False keeps each span's
    characters as printed."""
    d = page.get_text("rawdict", **kw)
    if accents:
        as_printed(page, [l for b in d["blocks"] for l in b.get("lines", [])])
    for b in d["blocks"]:
        for l in b.get("lines", []):
            spans = l["spans"]
            for s in spans:
                chars = s.pop("chars", [])
                s["text"] = _respace(chars, s["size"]) if respace else "".join(c["c"] for c in chars)
    return d


def script_words(page):
    """page.get_text("words") with superscripts and subscripts marked: a run of smaller characters set higher than the
    full-size text it follows is ^{…}, set lower _{…}. A lower bound printed under an upper one (410 +160 over −180,
    stored as a separate line) joins the word it belongs to: 410^{+160}_{−180}. Same tuple layout as "words"."""
    spans = []
    # a minus sign a plotting library draws as a short filled bar (matplotlib's mathtext), not as a character
    dashes = []
    for dr in page.get_drawings():
        for it in dr["items"]:
            if it[0] == "l" and abs(it[1].y - it[2].y) < 0.3:
                dashes.append((min(it[1].x, it[2].x), max(it[1].x, it[2].x), it[1].y))
            elif it[0] in ("re", "qu"):
                q = it[1] if it[0] == "re" else it[1].rect
                if q.height < 1.5 and q.width > 2 * q.height:
                    dashes.append((q.x0, q.x1, (q.y0 + q.y1) / 2))
    d = page.get_text("rawdict")
    as_printed(page, [l for b in d["blocks"] for l in b.get("lines", [])])
    for bi, b in enumerate(d["blocks"]):
        for li, l in enumerate(b.get("lines", [])):
            if l.get("dir", (1, 0))[1] != 0:
                spans += [(bi, li, s, "") for s in l["spans"]]
                continue
            for s in l["spans"]:
                spans.append((bi, li, s, None))
    full = [s for _, _, s, _ in spans]
    role = []
    for k, (bi, li, s, r) in enumerate(spans):
        minus = None
        if r is None:
            r = ""
            x0, y0, _, y1 = s["bbox"]
            base_at = lambda x: [o for o in full if o["size"] >= 1.15 * s["size"] and abs(o["bbox"][2] - x) < 1.5
                                 and "".join(c["c"] for c in o["chars"]).strip()
                                 and min(o["bbox"][3], y1) - max(o["bbox"][1], y0) > 0.4 * (y1 - y0)]
            base = base_at(x0)
            if not base:       # 10, a drawn minus, then the exponent: 10^{−8}
                for dx0, dx1, dy in dashes:
                    if abs(dx1 - x0) < 1.5 and y0 < dy < y1 and dx1 - dx0 < 1.2 * s["size"] and (base := base_at(dx0)):
                        minus = base
                        break
            prev = role[-1] if role else None
            if prev and prev[3] and abs(prev[2]["size"] - s["size"]) < 0.1 and abs(prev[2]["bbox"][2] - x0) < 1.5 \
                    and (abs(prev[2]["bbox"][1] - y0) < 0.15 * s["size"]
                         or abs(prev[2]["origin"][1] - s["origin"][1]) < 0.15 * s["size"]):
                r = prev[3]          # the next piece of the same script (+ then 160; a symbol font's − then 4)
            elif base:
                o = max(base, key=lambda o: min(o["bbox"][3], y1) - max(o["bbox"][1], y0))
                shift = (o["origin"][1] - s["origin"][1]) / o["size"]      # above the base's baseline, in its size
                if y1 < o["bbox"][3] - 0.15 * o["size"]:
                    r = "^"
                elif y0 > o["bbox"][1] + 0.25 * o["size"] and y1 > o["bbox"][3] - 0.05 * o["size"]:
                    r = "_"          # a subscript reaches down to the base's line or below it
                # A box runs from the font's ascender to its descender, so the boxes miss a math symbol set raised
                # (LoopSpec^{∗}: the symbol font's descender reaches below the base's box) and a subscript in a font
                # with a tall box (z_{0}, τ_{c}). The baselines decide then. They don't decide first: a script on a
                # big operator or delimiter (∑, a tall parenthesis) has a baseline that says nothing about height.
                elif shift > 0.25:
                    r = "^"
                elif shift < -0.1:
                    r = "_"
            if r != "^":
                minus = None
        role.append((bi, li, s, r, minus))
    words, cur = [], None
    for bi, li, s, r, minus in role:
        for n, c in enumerate(s["chars"]):
            if c["c"].isspace():
                cur = None
                continue
            ch, joined = c["c"], False
            if n == 0 and minus:
                # the drawn minus bridges the gap to the base: the exponent joins the base's word
                o = max(minus, key=lambda o: o["bbox"][3] - o["bbox"][1])
                cur = next((w for w in reversed(words) if abs(w["bbox"][2] - o["bbox"][2]) < 1.5
                            and min(w["bbox"][3], o["bbox"][3]) - max(w["bbox"][1], o["bbox"][1]) > 0), None)
                joined, ch = cur is not None, "−" + ch
            if cur is None or (not joined and (cur["key"] != (bi, li) or c["bbox"][0] - cur["bbox"][2] > 0.15 * s["size"])):
                cur = {"key": (bi, li), "bbox": list(c["bbox"]), "runs": []}
                words.append(cur)
            if cur["runs"] and cur["runs"][-1][0] == r:
                cur["runs"][-1][1] += ch
            else:
                cur["runs"].append([r, ch, c["bbox"][0]])
            cur["bbox"] = [min(cur["bbox"][0], c["bbox"][0]), min(cur["bbox"][1], c["bbox"][1]),
                           max(cur["bbox"][2], c["bbox"][2]), max(cur["bbox"][3], c["bbox"][3])]
    # a word that starts with a lower script set directly under another word's final raised script (on its own
    # text line) is that word's lower bound: the two words are one
    for w in words:
        if w["runs"][0][0] != "_" or w.get("gone"):
            continue
        for o in words:
            if o is w or o.get("gone") or o["runs"][-1][0] != "^":
                continue
            if abs(o["runs"][-1][2] - w["bbox"][0]) < 1.5 and 0 < w["bbox"][1] - o["bbox"][1] < 1.5 * (o["bbox"][3] - o["bbox"][1]):
                o["runs"] += w["runs"]
                o["bbox"] = [min(o["bbox"][0], w["bbox"][0]), o["bbox"][1], max(o["bbox"][2], w["bbox"][2]), o["bbox"][3]]
                w["gone"] = True
                break
    # a script that the layout breaks at a wide glyph (mathtext sets "0" and ".050" apart) continues the script of the
    # word just before it: T^{−0} ^{.47} → T^{−0.47}
    p = None
    for w in words:
        if w.get("gone"):
            continue
        r, h = w["runs"][0][0], w["bbox"][3] - w["bbox"][1]
        if p is not None and r and p["runs"][-1][0] == r and w["key"][0] == p["key"][0] \
                and -0.5 < w["bbox"][0] - p["bbox"][2] < 0.3 * h and abs(w["bbox"][1] - p["bbox"][1]) < 0.3 * h:
            p["runs"][-1][1] += w["runs"][0][1]
            p["runs"] += w["runs"][1:]
            p["bbox"] = [p["bbox"][0], min(p["bbox"][1], w["bbox"][1]), w["bbox"][2], max(p["bbox"][3], w["bbox"][3])]
            w["gone"] = True
            continue
        p = w
    out, n = [], {}
    for w in words:
        if w.get("gone"):
            continue
        t = "".join(x if r == "" else f"{r}{{{x}}}" for r, x, _ in w["runs"])
        k = n[w["key"]] = n.get(w["key"], -1) + 1
        out.append((*w["bbox"], t, w["key"][0], w["key"][1], k))
    return out


def is_bold(s):
    """A span set in a bold face: PyMuPDF's bold flag, or a bold font name (TeX's Times bold is NimbusRomNo9L-Medi,
    Computer Modern's is CMBX)."""
    return bool(s.get("flags", 0) & 16) or bool(re.search(r"Bold|Black|Heavy|Semibold|Medi$|CMBX|-Bd\b",
                                                          s.get("font", "")))


def runin_title(first, nxt=()):
    """The bold title a paragraph opens with, run into its text on the same baseline: a run-in "Abstract.", a
    \\paragraph title ("Residual Representations."). first: the spans of the paragraph's first line; nxt: those of
    its next line, for a title the layout reads as a line of its own. Returns the title's text, or None when the
    line is not a bold title followed by regular text: a heading printed alone on its line stays a heading."""
    k = 0
    while k < len(first) and (is_bold(first[k]) or not first[k]["text"].strip()):
        k += 1
    bold = [s for s in first[:k] if s["text"].strip()]
    rest = [s for s in first[k:] if s["text"].strip()]
    if not bold:
        return None
    base = lambda s: s.get("origin", (0, s["bbox"][3]))[1]
    size = bold[-1].get("size", 10)
    if not rest and nxt and nxt[0]["text"].strip() and abs(base(nxt[0]) - base(bold[-1])) < 0.3 * size \
            and nxt[0]["bbox"][0] >= bold[-1]["bbox"][2] - 0.5:
        rest = [s for s in nxt if s["text"].strip()]
    if not rest or is_bold(rest[0]) or abs(base(rest[0]) - base(bold[-1])) >= 0.3 * size:
        return None
    title = re.sub(r"\s+", " ", "".join(s["text"] for s in first[:k])).strip()
    # a title is a few words that end the way a title ends, or are followed by a new sentence
    if not 1 <= len(title.split()) <= 12 or not re.search(r"[^\W\d_]", title) \
            or not (re.search(r"[.:!?]$", title) or re.match(r"[A-Z\d]", rest[0]["text"].lstrip())):
        return None
    return unicodedata.normalize("NFC", title)

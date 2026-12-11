#!/usr/bin/env python3
"""Glyphs a PDF draws but its text layer maps to no character, and a repaired copy of the PDF that maps them.

Word's Cambria Math (and other TrueType fonts) can ship a ToUnicode map that omits glyphs it could not map back to a
character: script-size letters, big delimiters, accents. Text extraction then falls back to the raw code byte, so a
subscript s reads "$". The glyph outlines are still embedded, so each unmapped glyph is identified by:
  1. an exact outline match against a full local copy of the same font (system fonts, matplotlib's DejaVu, or folders
     in PAPER_EXTRACT_FONT_DIRS); variant glyphs resolve to their base character through the font's GSUB and MATH
     tables. Deterministic, applied automatically.
  2. otherwise agent/glyphs.json ({"<font xref>:<hex code>": "<character>"}), written by an agent that reads the
     contact sheet work/glyphs/sheet*.png. A shape-similarity suggestion against the PDF's mapped glyphs is shown on
     the sheet and disagreements are reported; it is never applied by itself. Where Tesseract's one-character reading
     of the drawn glyph (most common answer over up to 3 occurrences, none on a tie) agrees with that suggestion (letter
     case aside), the glyph gets an `ocr_shape` reading: on SCATTER, 42 such agreements all matched the label. A label that disagrees with it is reported, never changed.
Type1C fonts whose ToUnicode map the glyph shapes contradict (APS's math fonts map "=" to "¼") are treated the same way:
their glyphs that the shape does not confirm are unmapped and need labels (_misleading_cff).
work/text.pdf is the PDF with those characters added to its ToUnicode maps; glyphs still unidentified extract as
"⍰" (U+2370), never as a wrong character. Everything downstream (layout, equations, validate.py) reads it.
usage: glyphs.py <paper_dir>    (assemble_pdf.py calls repair() itself)
"""
import glob, io, json, os, pathlib, re, sys
import safe_exec
import unicodedata
from collections import Counter
import pymupdf
from fontTools.ttLib import TTFont
from fontTools.pens.basePen import BasePen
from fontTools.pens.recordingPen import DecomposingRecordingPen

# U+FFFD cannot be used: MuPDF treats a ToUnicode entry of U+FFFD as missing and falls back to the code byte
UNKNOWN = "\u2370"


# ---------- ToUnicode CMaps ----------
def _hex(h):
    s = re.sub(r"\s", "", h)
    if len(s) % 2:
        s = "0" + s
    return bytes.fromhex(s)


def parse_cmap(data):
    """{code: text} from a ToUnicode CMap (bfchar, bfrange with a start value or an array), and the code length."""
    s = data.decode("latin1")
    out, nbytes = {}, None
    m = re.search(r"begincodespacerange\s*<([0-9A-Fa-f\s]+)>", s)
    if m:
        nbytes = len(_hex(m.group(1)))
    utf16 = lambda h: _hex(h).decode("utf-16-be", "replace")
    for blk in re.findall(r"beginbfchar(.*?)endbfchar", s, re.S):
        for a, b in re.findall(r"<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]*)>", blk):
            out[int.from_bytes(_hex(a), "big")] = utf16(b)
            nbytes = nbytes or len(_hex(a))
    for blk in re.findall(r"beginbfrange(.*?)endbfrange", s, re.S):
        for a, b, dst in re.findall(r"<([0-9A-Fa-f\s]+)>\s*<([0-9A-Fa-f\s]+)>\s*(<[0-9A-Fa-f\s]*>|\[[^\]]*\])", blk):
            lo, hi = int.from_bytes(_hex(a), "big"), int.from_bytes(_hex(b), "big")
            nbytes = nbytes or len(_hex(a))
            if dst.startswith("["):
                for k, d in enumerate(re.findall(r"<([0-9A-Fa-f\s]*)>", dst)):
                    out[lo + k] = utf16(d)
            else:
                base = utf16(dst[1:-1])
                for k in range(hi - lo + 1):
                    out[lo + k] = base[:-1] + chr(ord(base[-1]) + k) if base else ""
    return out, nbytes or 1


def write_cmap(entries, nbytes):
    lo, hi = "00" * nbytes, "FF" * nbytes
    items = sorted(entries.items())
    blocks = []
    for i in range(0, len(items), 100):
        chunk = items[i:i + 100]
        lines = [f"<{c:0{2 * nbytes}X}> <{t.encode('utf-16-be').hex().upper()}>" for c, t in chunk]
        blocks.append(f"{len(chunk)} beginbfchar\n" + "\n".join(lines) + "\nendbfchar")
    return ("/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n"
            "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n"
            "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n"
            f"1 begincodespacerange\n<{lo}> <{hi}>\nendcodespacerange\n" + "\n".join(blocks) +
            "\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n").encode("latin1")


def usable(t):
    return bool(t) and not re.search(r"[\x00-\x1f\x7f\ue000-\uf8ff\ufffd]", t)


# ---------- fonts and the codes they draw ----------
def safe_font_name(name):
    """A font's name, subset prefix removed, for the run log and the validation report: the PDF chooses it, so only
    letters, digits and + . _ - are kept (others become _), and at most 48 characters."""
    return re.sub(r"[^A-Za-z0-9+._-]", "_", re.sub(r"^[A-Z]{6}\+", "", str(name)))[:48]


_ONE_REF = re.compile(r"\s*\[\s*(\d+) 0 R\s*\]\s*")


def _ref(doc, xref, key):
    """The object a key refers to: a reference, or an array that is exactly one reference, written in place or as an
    object of its own ([83 0 R]). Any other array gives None. The first "N 0 R" in an array's text can belong to a
    dictionary written inside it: 2612.07781's font 104 writes its CIDFont inline, and the first reference in its
    DescendantFonts is the Ordering string of that CIDFont's CIDSystemInfo."""
    k = doc.xref_get_key(xref, key)
    if k[0] == "xref":
        x = int(k[1].split()[0])
        obj = doc.xref_object(x, compressed=True)
        if obj.lstrip().startswith("["):                 # an array of its own
            m = _ONE_REF.fullmatch(obj)
            return int(m.group(1)) if m else None
        return x
    if k[0] == "array":
        m = _ONE_REF.fullmatch(k[1])
        return int(m.group(1)) if m else None
    return None


def _lift_inline_descendants(doc):
    """Make each inline CIDFont an object of its own, so that it is read and renamed like a referenced one. A Type0
    font may write its CIDFont inside the DescendantFonts array (2612.07781's font 104). PyMuPDF's key paths reach
    dictionary keys, not array entries: "DescendantFonts/0/BaseFont" reads as null, and xref_set_key on that path
    replaces the whole array. The lifted object is the same dictionary, so nothing drawn or extracted changes; only
    fonts_with_gaps' scratch copy is changed. {Type0 xref: lifted xref}."""
    out = {}
    for page in doc:
        for xref, _, typ, *_ in page.get_fonts(full=True):
            if typ != "Type0" or xref in out:
                continue
            k = doc.xref_get_key(xref, "DescendantFonts")
            text = doc.xref_object(int(k[1].split()[0]), compressed=True) if k[0] == "xref" else k[1]
            m = re.fullmatch(r"\s*\[\s*(<<.*>>)\s*\]\s*", text, re.S) if k[0] in ("xref", "array") else None
            if not m:
                continue
            n = doc.get_new_xref()
            try:                                  # one CIDFont dictionary, read back whole: "<<…>> <<…>>" is not
                doc.update_object(n, m.group(1))
                whole = doc.xref_object(n, compressed=True) == m.group(1)
            except Exception:
                whole = False
            if not whole or doc.xref_get_key(n, "Subtype")[1] not in ("/CIDFontType0", "/CIDFontType2"):
                doc.update_object(n, "null")
                continue
            doc.xref_set_key(xref, "DescendantFonts", f"[{n} 0 R]")
            out[xref] = n
    return out



class _Rec(BasePen):
    def __init__(s, gs):
        super().__init__(gs)
        s.ops = []

    def _moveTo(s, p): s.ops.append(("M", p))
    def _lineTo(s, p): s.ops.append(("L", p))
    def _curveToOne(s, a, b, c): s.ops.append(("C", a, b, c))
    def _closePath(s): s.ops.append(("Z",))


def outline_key(gs, gname):
    pen = DecomposingRecordingPen(gs)
    gs[gname].draw(pen)
    return repr([(op, tuple((round(x), round(y)) for x, y in pts)) for op, pts in pen.value])


# ---------- Type1C (CFF) fonts whose character map contradicts the shapes ----------
# Some journal math fonts (APS's Advent "pi" fonts) name their symbols after Latin-1 characters and ship a ToUnicode
# map to match: "=" extracts as "¼", "(" as "ð", "+" as "þ", "{" as "f". The text layer is then wrong, not missing,
# so the font's own map cannot be checked against itself; the drawn shapes are compared with the characters instead.
_SYMBOLS = "=+−-()[]{}<>√±×·∼≈≤≥∫∑∏∂∇∞|/\\"


class _CFFFont:
    """The parts of a TTFont this module uses, for a bare CFF font program (a PDF's Type1C FontFile3)."""
    def __init__(s, buf):
        from fontTools.cffLib import CFFFontSet
        cff = CFFFontSet()
        cff.decompile(io.BytesIO(buf), None)
        s.top = cff[cff.fontNames[0]]
        fm = getattr(s.top, "FontMatrix", None) or [0.001]
        s.upm = round(1 / fm[0]) if fm[0] else 1000

    def getGlyphSet(s):
        return s.top.CharStrings

    def getGlyphOrder(s):
        return list(s.top.charset)

    def __getitem__(s, key):
        if key == "head":
            return type("Head", (), {"unitsPerEm": s.upm})()
        raise KeyError(key)


def _local_font(patterns, chars):
    """(glyph set, cmap, bitmap cache) of the first local font matching one of `patterns` that maps every one of
    `chars`, or None."""
    for name in patterns:
        for d in _font_dirs():
            for f in sorted(glob.glob(f"{d}/**/{name}", recursive=True)):
                try:
                    tt = TTFont(f, lazy=True)
                    cmap = tt.getBestCmap() or {}
                except Exception:
                    continue
                if all(ord(c) in cmap for c in chars):
                    return tt.getGlyphSet(), cmap, {}
    return None


_ref_fonts = None


def _reference_fonts():
    """An upright font with every character of _SYMBOLS, then an italic one if found (math letters are italic)."""
    global _ref_fonts
    if _ref_fonts is None:
        up = _local_font(("STIXTwoMath*.otf", "STIXGeneral.otf", "DejaVuSans.ttf"), _SYMBOLS)
        it = _local_font(("STIXTwoText-Italic.ttf", "STIXGeneralItalic.otf", "DejaVuSans-Oblique.ttf"), "fx")
        _ref_fonts = [r for r in (up, it) if r] if up else []
    return _ref_fonts


def _char_bitmaps(ch):
    """Bitmaps of one character as the reference fonts draw it (upright, italic)."""
    out = []
    for gs, cmap, cache in _reference_fonts():
        if len(ch) == 1 and ord(ch) in cmap:
            if ch not in cache:
                cache[ch] = _bitmap(gs, cmap[ord(ch)])
            out.append(cache[ch])
    return out


def _symbol_refs():
    refs = _reference_fonts()
    return [(c, _char_bitmaps(c)[0]) for c in _SYMBOLS] if refs else []


def _differences(doc, xref):
    """{code: glyph name} from a simple font's /Encoding /Differences array."""
    k = doc.xref_get_key(xref, "Encoding")
    obj = doc.xref_object(int(k[1].split()[0])) if k[0] == "xref" else k[1] if k[0] == "dict" else ""
    m = re.search(r"/Differences\s*\[(.*?)\]", obj, re.S)
    names, code = {}, None
    for tok in (re.findall(r"\d+|/[^\s/\[\]<>()]+", m.group(1)) if m else []):     # "[33/a/b 40/c]": spaces optional
        if tok.isdigit():
            code = int(tok)
        elif code is not None:
            names[code] = tok.lstrip("/")
            code += 1
    return names


def _misleading_cff(doc, xref, base):
    """A Type1C font whose ToUnicode map the drawn shapes contradict, as a candidate whose suspect codes must be
    labelled like unmapped ones; None for every other font. A code is contradicted when its glyph looks nothing like
    the character it maps to (shape score under 0.2 against both an upright and an italic drawing of it: an italic f
    alone resembles ∫) and clearly like a common symbol (0.35 or more, 0.15 above). The font is misleading when two
    or more codes are: a sans-serif "l" alone resembles "|" (0.29 against "l", 1512.03385). _candidates also accepts
    a font with one, when another font of the same PDF has two or more. Then every code whose shape does not confirm
    its character (score under 0.2) is suspect; this also catches the radical sign, mapped "p", whose shape matches
    no whole symbol. Codes are read through the PDF encoding: /Differences over WinAnsi (by glyph name) or over the
    font program's own encoding; APS's italic math font draws "/" in the slot named "equal"."""
    from fontTools import agl
    syms = _symbol_refs()
    if not syms:
        return None
    try:
        font = _CFFFont(doc.extract_font(xref)[3])
    except Exception:
        return None
    gs = font.getGlyphSet()
    order = font.getGlyphOrder()
    names = {}
    enc = doc.xref_get_key(xref, "Encoding")
    enc_obj = doc.xref_object(int(enc[1].split()[0])) if enc[0] == "xref" else enc[1]
    if "WinAnsiEncoding" in enc_obj:    # each glyph is drawn by the cp1252 byte of its name's character
        for g in order:
            try:
                b = agl.toUnicode(g).encode("cp1252")
            except UnicodeEncodeError:
                continue
            if len(b) == 1:
                names.setdefault(b[0], g)
    else:                               # the font program's own encoding
        from fontTools.encodings.StandardEncoding import StandardEncoding
        builtin = getattr(font.top, "Encoding", None)
        builtin = StandardEncoding if builtin in (None, "StandardEncoding") else builtin
        if isinstance(builtin, list):
            names = {c: g for c, g in enumerate(builtin) if g and g != ".notdef"}
    names.update(_differences(doc, xref))
    tu_xref = _ref(doc, xref, "ToUnicode")
    tu = parse_cmap(doc.xref_stream(tu_xref))[0] if tu_xref else {}
    own, contradicted = {}, 0
    for code, g in names.items():
        if g not in gs:
            continue
        bm = _bitmap(gs, g)
        t = tu.get(code) or agl.toUnicode(g)
        # math alphanumerics (𝐺, 𝛼) are drawn as their base letters by the reference fonts
        rbs = (_char_bitmaps(t) or _char_bitmaps(unicodedata.normalize("NFKC", t))) if usable(t) else []
        if not rbs:     # no drawing of the mapped character to compare with: no evidence either way
            continue
        own[code] = max(suggest(bm, [(t, rb)])[1] for rb in rbs)
        best = suggest(bm, [r for r in syms if r[0] != t])[1]
        if own[code] < 0.2 and best >= 0.35 and best - own[code] >= 0.15:
            contradicted += 1
    if not contradicted:
        return None
    gid = {g: i for i, g in enumerate(order)}
    codes_of_gid = {}
    for c, g in sorted(names.items()):
        if g in gid:
            codes_of_gid.setdefault(gid[g], []).append(c)
    return {"xref": xref, "base": base, "name": re.sub(r"^[A-Z]{6}\+", "", base), "cid": None, "nbytes": 1,
            "tu_xref": tu_xref, "tu": tu, "font": font, "order": order,
            "codes_of_gid": codes_of_gid,
            "suspect": {c for c, s in own.items() if s < 0.2}, "contradicted": contradicted}

def _candidates(doc, unchecked=None):
    """Embedded TrueType fonts whose codes can reach extraction unmapped: simple fonts without an /Encoding
    (symbolic subsets such as Word's Cambria Math) and Identity-encoded CID fonts; and Type1C fonts whose character
    map the glyph shapes contradict (_misleading_cff). {xref: info}."""
    seen, out, cff = set(), {}, {}
    for page in doc:
        for xref, ext, typ, base, *_ in page.get_fonts(full=True):
            if xref in seen:
                continue
            if ext == "cff" and typ == "Type1":
                seen.add(xref)
                info = _misleading_cff(doc, xref, base)
                if info:
                    cff[xref] = info
                continue
            if ext != "ttf" or typ not in ("TrueType", "Type0"):
                continue
            seen.add(xref)
            if typ == "TrueType" and doc.xref_get_key(xref, "Encoding")[0] != "null":
                continue      # text fonts with an encoding extract through it
            cid = None
            if typ == "Type0":
                if "Identity" not in doc.xref_get_key(xref, "Encoding")[1]:
                    continue
                cid = _ref(doc, xref, "DescendantFonts")
                if cid is None:
                    # neither one reference nor one CIDFont written inline (_lift_inline_descendants): which glyph a
                    # code draws cannot be read, so the font's unmapped glyphs cannot be found. (A descendant that is
                    # not a CIDFont never gets here: MuPDF does not load the font, so it is not "ttf" above.)
                    if unchecked is not None:
                        unchecked.append({"xref": xref, "font": safe_font_name(base),
                                          "reason": "its DescendantFonts is not one CIDFont"})
                    continue
                c2g = doc.xref_get_key(cid, "CIDToGIDMap")
                if c2g[0] != "null" and "Identity" not in c2g[1]:
                    continue
            buf = doc.extract_font(xref)[3]
            try:
                tt = TTFont(io.BytesIO(buf)) if buf else None
            except Exception:
                tt = None
            if tt is None:
                continue
            order = tt.getGlyphOrder()
            if typ == "Type0":
                codes_of_gid = {i: [i] for i in range(len(order))}
                nbytes = 2
            else:
                sub = next((t for t in tt["cmap"].tables if (t.platformID, t.platEncID) in ((3, 0), (1, 0))), None)
                if sub is None:
                    continue
                gid = {g: i for i, g in enumerate(order)}
                codes_of_gid = {}
                for c, g in sorted(sub.cmap.items()):
                    if g in gid:
                        code = c & 0xFF if c >= 0xF000 else c
                        lst = codes_of_gid.setdefault(gid[g], [])
                        if code not in lst:
                            lst.append(code)
                nbytes = 1
            tu_xref = _ref(doc, xref, "ToUnicode")
            tu = parse_cmap(doc.xref_stream(tu_xref))[0] if tu_xref else {}
            out[xref] = {"xref": xref, "base": base, "name": re.sub(r"^[A-Z]{6}\+", "", base), "cid": cid,
                         "nbytes": nbytes, "tu_xref": tu_xref, "tu": tu, "font": tt, "order": order,
                         "codes_of_gid": codes_of_gid}
    # a font with a single contradicted code is misleading only beside one that is clearly so (same producer)
    if any(f["contradicted"] >= 2 for f in cff.values()):
        out.update({x: f for x, f in cff.items()})
    return out


def fonts_with_gaps(path, limit=3, unchecked=None):
    """Fonts that draw glyphs extraction maps to no character, measured rather than inferred: in a copy whose
    candidate fonts are renamed to their xref, the text trace gives every drawn glyph's font, code and extracted
    character. A drawn code with no ToUnicode entry is unmapped when extraction falls back to the code itself or
    gives a control / private-use character (MuPDF may also recover it from the font's own cmap: then it is kept).
    Returns [{xref, name, base, nbytes, tounicode {code: text} for every drawn mapped code, tu_xref, font,
    glyph_of {code: glyph name}, unmapped [codes], mapped {code: text}, contexts {code: [...]}}]. Fonts that could
    not be checked are appended to unchecked."""
    scan = pymupdf.open(path)
    _lift_inline_descendants(scan)
    cands = _candidates(scan, unchecked)      # the fonts of path, each inline CIDFont an object of its own
    if not cands:
        return []
    for x, f in cands.items():
        scan.xref_set_key(x, "BaseFont", f"/PXF{x}")
        if f["cid"]:
            scan.xref_set_key(f["cid"], "BaseFont", f"/PXF{x}")
    drawn = {x: {} for x in cands}
    ctx = {x: {} for x in cands}
    where = {x: {} for x in cands}      # code -> [(page, origin x, origin y)] for every time it is drawn
    for page in scan:
        lines = [[ch for s in l["spans"] for ch in s["chars"]]
                 for b in page.get_text("rawdict")["blocks"] for l in b.get("lines", [])]
        at = {(round(ch["origin"][0], 1), round(ch["origin"][1], 1)): (li, k)
              for li, chars in enumerate(lines) for k, ch in enumerate(chars)}
        for sp in page.get_texttrace():
            m = re.fullmatch(r"PXF(\d+)", sp["font"])
            if not m or int(m.group(1)) not in cands:
                continue
            x = int(m.group(1))
            for ucs, gid, origin, bbox in sp["chars"]:
                codes = cands[x]["codes_of_gid"].get(gid)
                if not codes:
                    continue
                ch = chr(ucs) if 0 <= ucs < 0x110000 else ""
                if len(codes) > 1:
                    matched = [c for c in codes if cands[x]["tu"].get(c) == ch]
                    if matched:
                        codes = matched
                for code in codes:
                    drawn[x].setdefault(code, ch)
                    where[x].setdefault(code, []).append((page.number + 1, round(origin[0], 1), round(origin[1], 1)))
                got = ctx[x].setdefault(code, [])
                pos = at.get((round(origin[0], 1), round(origin[1], 1)))
                if len(got) < limit and pos is not None:
                    chars = lines[pos[0]]
                    k = pos[1]
                    txt = "".join(c["c"] for c in chars[max(0, k - 30):k]) + "«" + chars[k]["c"] + "»" + \
                        "".join(c["c"] for c in chars[k + 1:k + 31])
                    got.append({"page": page.number + 1, "size": round(sp["size"], 1), "line": " ".join(txt.split())})
    out = []
    for x, f in cands.items():
        tu, mapped, unmapped = f["tu"], {}, []
        for code, got in sorted(drawn[x].items()):
            if code in f.get("suspect", ()):
                unmapped.append(code)
            elif usable(tu.get(code, "")):
                mapped[code] = tu[code]
            elif usable(got) and (got != chr(code) or "suspect" in f):     # a Type1C font extracts by name
                mapped[code] = got           # recovered by MuPDF without a ToUnicode entry; kept as is
            else:
                unmapped.append(code)
        if unmapped:
            gname = {c: f["order"][g] for g, cs in f["codes_of_gid"].items() for c in cs}
            out.append({"xref": x, "name": f["name"], "base": f["base"], "nbytes": f["nbytes"], "tu_xref": f["tu_xref"],
                        "tounicode": mapped, "font": f["font"], "glyph_of": {c: gname[c] for c in drawn[x]},
                        "unmapped": unmapped, "mapped": mapped, "raw_tu": tu, "suspect": f.get("suspect", set()),
                        "extracted": {c: drawn[x][c] for c in unmapped}, "contexts": ctx[x], "where": where[x]})
    return out

# ---------- 1. exact match against a full local copy of the font ----------
def _font_dirs():
    dirs = [d for d in os.environ.get("PAPER_EXTRACT_FONT_DIRS", "").split(os.pathsep) if d]
    dirs += ["/usr/share/fonts", "/usr/local/share/fonts", str(pathlib.Path.home() / ".fonts"), "C:/Windows/Fonts"]
    for pat in (f"{sys.prefix}/lib/python3*/site-packages/matplotlib/mpl-data/fonts/ttf",):
        dirs += glob.glob(os.path.expanduser(pat))
    return [d for d in dirs if os.path.isdir(d)]


_ref_index = None


def _norm(n):
    return re.sub(r"[^a-z0-9]", "", n.lower())


def reference_font(name):
    """A full local copy of the font named `name` (PostScript name, subset prefix removed), or None."""
    global _ref_index
    if _ref_index is None:
        _ref_index = {}
        for d in _font_dirs():
            for f in glob.glob(f"{d}/**/*.tt[fc]", recursive=True) + glob.glob(f"{d}/**/*.otf", recursive=True):
                stem = _norm(pathlib.Path(f).stem)
                _ref_index.setdefault(stem, []).append(f)
    want = _norm(name)
    for f in _ref_index.get(want, []) + [f for k, v in _ref_index.items() if k != want and want.startswith(k[:6]) for f in v]:
        try:
            n = 0
            while True:
                tt = TTFont(f, fontNumber=n, lazy=True)
                if _norm(tt["name"].getDebugName(6) or "") == want:
                    return f, tt
                n += 1
                if not f.endswith(".ttc"):
                    break
        except Exception:
            continue
    return None


def _base_chars(tt):
    """{glyph name: character} for every glyph the font maps from Unicode, plus variants reached through GSUB single /
    alternate substitutions (script-size forms, ssty) and MATH size variants and assembly parts."""
    best = tt.getBestCmap() or {}
    chars = {}
    for cp, g in sorted(best.items(), key=lambda kv: (0xE000 <= kv[0] <= 0xF8FF, kv[0])):
        chars.setdefault(g, chr(cp))
    for _ in range(3):      # variants of variants (ssty level 2 of a size variant)
        if "GSUB" in tt:
            for lk in tt["GSUB"].table.LookupList.Lookup:
                for st in lk.SubTable:
                    st = getattr(st, "ExtSubTable", st)
                    for src, dst in (getattr(st, "mapping", None) or {}).items():
                        if src in chars:
                            chars.setdefault(dst, chars[src])
                    for src, alts in (getattr(st, "alternates", None) or {}).items():
                        if src in chars:
                            for a in alts:
                                chars.setdefault(a, chars[src])
        if "MATH" in tt and tt["MATH"].table.MathVariants:
            mv = tt["MATH"].table.MathVariants
            for cov, cons in ((mv.VertGlyphCoverage, mv.VertGlyphConstruction), (mv.HorizGlyphCoverage, mv.HorizGlyphConstruction)):
                for g, c in zip(cov.glyphs if cov else [], cons or []):
                    if g in chars:
                        for v in c.MathGlyphVariantRecord or []:
                            chars.setdefault(v.VariantGlyph, chars[g])
    return chars


def exact_labels(f):
    """{code: (character, source)} for unmapped glyphs whose outline matches a glyph of a full local copy."""
    ref = reference_font(f["name"])
    if not ref:
        return {}
    path, rt = ref
    rgs = rt.getGlyphSet()
    chars = _base_chars(rt)
    index = {}
    for g in chars:
        try:
            index.setdefault(outline_key(rgs, g), g)
        except Exception:
            continue
    gs = f["font"].getGlyphSet()
    out = {}
    for c in f["unmapped"]:
        g = index.get(outline_key(gs, f["glyph_of"][c]))
        if g:
            out[c] = (chars[g], f"exact outline match in {pathlib.Path(path).name}")
    return out


# ---------- 2. shape suggestion (shown, never applied) ----------
def _bitmap(gs, gname, n=24):
    pen = _Rec(gs)
    gs[gname].draw(pen)
    pts = [p for op in pen.ops for p in op[1:]]
    if not pts:
        return None
    x0, x1 = min(p[0] for p in pts), max(p[0] for p in pts)
    y0, y1 = min(p[1] for p in pts), max(p[1] for p in pts)
    s = (n - 2) / max(x1 - x0, y1 - y0, 1)
    doc = pymupdf.open()
    page = doc.new_page(width=n, height=n)
    sh = page.new_shape()
    ox, oy = (n - (x1 - x0) * s) / 2, (n + (y1 - y0) * s) / 2
    tp = lambda p: pymupdf.Point(ox + (p[0] - x0) * s, oy - (p[1] - y0) * s)
    cur = start = None
    for op in pen.ops:
        if op[0] == "M":
            cur = start = tp(op[1])
        elif op[0] == "L":
            nx = tp(op[1]); sh.draw_line(cur, nx); cur = nx
        elif op[0] == "C":
            a, b, c = map(tp, op[1:]); sh.draw_bezier(cur, a, b, c); cur = c
        elif op[0] == "Z" and cur is not None:
            sh.draw_line(cur, start); cur = start
    sh.finish(color=None, fill=(0, 0, 0))
    sh.commit()
    pix = page.get_pixmap(colorspace=pymupdf.csGRAY, alpha=False)
    return frozenset(i for i, v in enumerate(pix.samples) if v < 128), (x1 - x0) / max(y1 - y0, 1)


def suggest(target, refs):
    """Best (character, score) among mapped glyphs: overlap of normalized bitmaps, penalized by aspect difference."""
    if not target:
        return None, 0.0
    best = (None, 0.0)
    for ch, bm in refs:
        if not bm:
            continue
        inter = len(target[0] & bm[0])
        iou = inter / max(len(target[0] | bm[0]), 1)
        iou *= min(target[1], bm[1]) / max(target[1], bm[1], 1e-6)
        if iou > best[1]:
            best = (ch, iou)
    return best[0], round(best[1], 2)


# ---------- contact sheet ----------
def draw_sheet(glyphs, gaps, out_dir, cols=10):
    fonts = {f["xref"]: f for f in gaps}
    for old in out_dir.glob("sheet*.png"):
        old.unlink()
    cw, ch, per = 84, 96, cols * 8
    files = []
    for n, start in enumerate(range(0, len(glyphs), per), 1):
        chunk = glyphs[start:start + per]
        rows = (len(chunk) + cols - 1) // cols
        doc = pymupdf.open()
        page = doc.new_page(width=cols * cw, height=rows * ch)
        for i, g in enumerate(chunk):
            f = fonts[g["xref"]]
            gs = f["font"].getGlyphSet()
            pen = _Rec(gs)
            gs[f["glyph_of"][g["code"]]].draw(pen)
            upm = f["font"]["head"].unitsPerEm
            cx, cy = (i % cols) * cw, (i // cols) * ch
            s = 44 / upm
            ox, oy = cx + 20, cy + 54
            sh = page.new_shape()
            cur = start_pt = None
            tp = lambda p: pymupdf.Point(ox + p[0] * s, oy - p[1] * s)
            for op in pen.ops:
                if op[0] == "M":
                    cur = start_pt = tp(op[1])
                elif op[0] == "L":
                    nx = tp(op[1]); sh.draw_line(cur, nx); cur = nx
                elif op[0] == "C":
                    a, b, c = map(tp, op[1:]); sh.draw_bezier(cur, a, b, c); cur = c
                elif op[0] == "Z" and cur is not None:
                    sh.draw_line(cur, start_pt); cur = start_pt
            sh.finish(color=None, fill=(0, 0, 0))
            sh.commit()
            page.draw_line(pymupdf.Point(cx + 4, oy), pymupdf.Point(cx + cw - 4, oy), color=(0.6, 0.8, 1), width=0.4)
            page.insert_text((cx + 3, cy + 80), g["id"], fontsize=8, color=(0.7, 0, 0))
            info = f"size {g['size']}" if g.get("size") else ""
            page.insert_text((cx + 3, cy + 91), info, fontsize=6.5, color=(0.35, 0.35, 0.35))
            page.draw_rect(pymupdf.Rect(cx, cy, cx + cw, cy + ch), color=(0.85, 0.85, 0.85), width=0.5)
        f = out_dir / f"sheet{n}.png"
        page.get_pixmap(dpi=120).save(f)
        files.append(f.name)
    return files


# ---------- main entry ----------
def _tesseract():
    return safe_exec.which("tesseract")


def ocr_reading(doc, where, exe, limit=3):
    """Tesseract's one-character reading (--psm 10) of a glyph at up to `limit` of its occurrences: each glyph box
    from the text layer, rendered at 1200 dpi with a white margin; the most common answer, or None."""
    import tempfile
    import numpy as np
    reads = []
    with tempfile.TemporaryDirectory() as d:
        for k, (pg, x, y) in enumerate(where[:limit]):
            page = doc[pg - 1]
            chars = [(ch["origin"], ch["bbox"]) for b in page.get_text("rawdict", clip=pymupdf.Rect(x - 20, y - 20, x + 20, y + 20))["blocks"]
                     for l in b.get("lines", []) for s in l["spans"] for ch in s["chars"]]
            if not chars:
                continue
            o, bb = min(chars, key=lambda c: (c[0][0] - x) ** 2 + (c[0][1] - y) ** 2)
            pix = page.get_pixmap(clip=pymupdf.Rect(bb), dpi=1200, colorspace=pymupdf.csGRAY)
            if pix.width < 2 or pix.height < 2:
                continue
            a = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.stride)[:, :pix.width]
            a = np.ascontiguousarray(np.pad(a, 60, constant_values=255))
            f = os.path.realpath(f"{d}/g{k}.png")       # Leptonica cannot open some symlinked paths (/tmp on macOS)
            pymupdf.Pixmap(pymupdf.csGRAY, a.shape[1], a.shape[0], a.tobytes(), 0).save(f)
            r = safe_exec.run([exe, f, "stdout", "--psm", "10"], capture_output=True, stdin=safe_exec.DEVNULL)
            t = r.stdout.decode("utf-8", "replace").strip()
            if r.returncode == 0 and t:
                reads.append(t)
    top = Counter(reads).most_common(2)
    return top[0][0] if top and (len(top) == 1 or top[0][1] > top[1][1]) else None


def _ocr_fold(c):
    return _fold(c).replace("—", "-").replace("–", "-")

def repair(pdf_path, paper_dir):
    """Find unmapped glyphs, label them, write work/text.pdf. Returns (text pdf path or None, summary dict)."""
    P = pathlib.Path(paper_dir)
    W, A = P / "work", P / "agent"
    out_dir = W / "glyphs"
    doc = pymupdf.open(pdf_path)
    unchecked = []
    gaps = fonts_with_gaps(pdf_path, unchecked=unchecked)
    for f in unchecked:
        print(f"WARNING glyphs: font {f['xref']} ({f['font']}) not checked for glyphs without a character: {f['reason']}")
    if not gaps:
        if out_dir.exists():
            for f in out_dir.glob("*"):
                f.unlink()
        (W / "text.pdf").unlink(missing_ok=True)
        return None, {"unmapped": 0, **({"fonts_unchecked": unchecked} if unchecked else {})}
    out_dir.mkdir(parents=True, exist_ok=True)
    agent = json.loads((A / "glyphs.json").read_text()) if (A / "glyphs.json").exists() else {}
    agent = {k.lower(): v for k, v in agent.items() if not k.startswith("_")}
    refs = []
    for f in gaps:
        gs = f["font"].getGlyphSet()
        for c, t in f["mapped"].items():
            refs.append((t, _bitmap(gs, f["glyph_of"][c])))
    glyphs, problems, warnings, ocr_warnings = [], [], [], []
    exe = _tesseract()
    for f in gaps:
        exact = exact_labels(f)
        gs = f["font"].getGlyphSet()
        for c in f["unmapped"]:
            gid = f"{f['xref']}:{c:0{2 * f['nbytes']}x}"
            today = f["extracted"][c]
            # a misleading font's glyphs are mostly symbols, which the PDF's other mapped glyphs rarely include
            sug, score = suggest(_bitmap(gs, f["glyph_of"][c]), refs + _symbol_refs() if f.get("suspect") else refs)
            g = {"id": gid, "xref": f["xref"], "code": c, "font": f["base"], "extracted_as": today,
                 "size": (f["contexts"].get(c) or [{}])[0].get("size"),
                 "contexts": f["contexts"].get(c, []), "where": f["where"].get(c, []), "suggestion": sug, "suggestion_score": score,
                 "label": None, "label_source": None}
            if c in exact:
                g["label"], g["label_source"] = exact[c]
                if gid in agent and agent[gid] != g["label"]:
                    problems.append(f"{gid}: agent/glyphs.json says {agent[gid]!r}, the font itself says {g['label']!r} (kept)")
            elif gid in agent:
                lab = agent[gid]
                if not isinstance(lab, str) or not lab or not usable(lab):
                    problems.append(f"{gid}: label {lab!r} is not a printable character (ignored)")
                else:
                    g["label"], g["label_source"] = lab, "agent/glyphs.json"
                    if sug and score >= 0.8 and sug != lab and not same_letter(sug, lab):
                        warnings.append(f"{gid}: labelled {lab!r}, but its shape is a close match for {sug!r} "
                                        f"(score {score}); check the sheet")
            if c not in exact and sug and exe:
                # two independent readings that agree (letter case aside): OCR of the drawn glyph and the shape match
                g["ocr_reading"] = ocr_reading(doc, g["where"], exe)
                if g["ocr_reading"] and _ocr_fold(g["ocr_reading"]) == _ocr_fold(sug):
                    g["ocr_shape"] = sug
                    if g["label"] and _ocr_fold(g["label"]) != _ocr_fold(sug):
                        ocr_warnings.append(f"{gid}: labelled {g['label']!r}, but OCR ({g['ocr_reading']!r}) and the shape "
                                            f"match ({sug!r}) both read another character; check the sheet")
            glyphs.append(g)
    unknown_ids = sorted(set(agent) - {g["id"] for g in glyphs})
    for k in unknown_ids:
        problems.append(f"{k}: agent/glyphs.json labels a glyph that is not unmapped in this PDF (ignored)")
    todo = [g for g in glyphs if not g["label"]]
    sheets = draw_sheet(todo or glyphs, gaps, out_dir)
    # the repaired copy: every drawn code mapped, unknown ones to U+FFFD
    rep = pymupdf.open(pdf_path)
    by_font = {}
    for g in glyphs:
        by_font.setdefault(g["xref"], {})[g["code"]] = g["label"] or UNKNOWN
    for f in gaps:
        # every drawn code keeps what extraction gives it today; entries the producer wrote for other codes stay
        entries = {c: t for c, t in f["raw_tu"].items() if usable(t)}
        entries.update(f["tounicode"])
        entries.update(by_font[f["xref"]])
        data = write_cmap(entries, f["nbytes"])
        if f["tu_xref"]:
            rep.update_stream(f["tu_xref"], data)
        else:
            nx = rep.get_new_xref()
            rep.update_object(nx, "<<>>")
            rep.update_stream(nx, data)
            rep.xref_set_key(f["xref"], "ToUnicode", f"{nx} 0 R")
    rep.save(W / "text.pdf", garbage=0)
    summary = {"unmapped": len(glyphs),
               "labelled_exact": sum(1 for g in glyphs if g["label_source"] and g["label_source"].startswith("exact")),
               "labelled_agent": sum(1 for g in glyphs if g["label_source"] == "agent/glyphs.json"),
               "unknown": len(todo), "fonts": sorted({f["base"] for f in gaps}), "sheets": [f"work/glyphs/{s}" for s in sheets],
               "problems": problems, "warnings": warnings,
               "ocr_shape_read": sum(1 for g in glyphs if g.get("ocr_shape")),
               "ocr_shape_read_unknown": sum(1 for g in glyphs if g.get("ocr_shape") and not g["label"]),
               "ocr_warnings": ocr_warnings, **({"fonts_unchecked": unchecked} if unchecked else {})}
    (out_dir / "unmapped.json").write_text(json.dumps({"summary": summary, "glyphs": glyphs}, indent=1, ensure_ascii=False))
    return W / "text.pdf", summary


def same_letter(a, b):
    """Math italic 𝑠 and plain s are the same letter for the suggestion check."""
    import unicodedata
    k = lambda t: unicodedata.normalize("NFKC", t).lower()
    return k(a) == k(b)


# ---------- 3. readings from checked equation proposals (shown, never applied) ----------
_FOLD = {"∑": "Σ", "∏": "Π", "−": "-", "∥": "‖", "⋅": "·", "∣": "|", "∗": "*", "ϵ": "ε", "′": "'", "…": "..."}


def _fold(c):
    import unicodedata
    return "".join(_FOLD.get(x, x) for x in unicodedata.normalize("NFKC", c)).lower()


def engine_readings(layout_text, unknown_ids, proposal_text):
    """[(glyph id, character)] for the ⍰ glyphs of one display: the layout text (eqlayout.layout_marked, its ⍰ in
    order with ids unknown_ids, None where unknown) is aligned with the text of a LaTeX proposal that passed the glyph
    check with ⍰ left out; a ⍰ inside a run that the alignment pairs character for character reads as the proposal's
    character there. Markup (_ ^ { }), spaces and combining marks are skipped on both sides."""
    import difflib, unicodedata
    skip = lambda c: c.isspace() or c in "_^{}" or unicodedata.combining(c)
    a, k = [], 0
    for c in layout_text:
        if skip(c):
            continue
        if c == UNKNOWN:
            a.append((UNKNOWN, unknown_ids[k] if k < len(unknown_ids) else None))
            k += 1
        else:
            a.append((_fold(c), None))
    b = [c for c in proposal_text if not skip(c)]
    sm = difflib.SequenceMatcher(None, [x[0] for x in a], [_fold(c) for c in b], autojunk=False)
    out = []
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == "replace" and i2 - i1 == j2 - j1:
            out += [(a[i][1], b[j]) for i, j in zip(range(i1, i2), range(j1, j2)) if a[i][1]]
    return out


def glyph_at(glyphs):
    """Lookup (page, origin x, origin y) -> glyph id for the glyphs listed in work/glyphs/unmapped.json."""
    by_page = {}
    for g in glyphs:
        for pg, x, y in g.get("where", []):
            by_page.setdefault(pg, []).append((x, y, g["id"]))
    return lambda pg, x, y: next((gid for gx, gy, gid in by_page.get(pg, []) if abs(gx - x) < 0.3 and abs(gy - y) < 0.3), None)


if __name__ == "__main__":
    P = pathlib.Path(sys.argv[1]).resolve()
    path, summ = repair(P / "raw/paper.pdf", P)
    print(json.dumps(summ, indent=1, ensure_ascii=False))

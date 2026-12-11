"""Runs the vendored harness's glyph check, and its validator, on Type0 fonts whose CIDFont is written each way a PDF
can write it.

Usage: <harness python> -I -B inline-cidfont.py <harness dir>. Needs the harness's own Python (PyMuPDF, fontTools).
A TrueType font made here draws A, B and C, which the font's ToUnicode maps, and a fourth glyph it maps to no
character. Each PDF draws the four with one Type0 font, and "Widget" in Helvetica below them, the Type0 font's
DescendantFonts written as
  one reference          [10 0 R], as PyMuPDF writes it
  one reference, object  an object of its own holding [10 0 R]
  inline                 [<<CIDFont>>], the CIDFont written in the array, its CIDSystemInfo's Ordering and Registry
                         indirect strings, so that the array's first "N 0 R" is the Ordering string (2612.07781's
                         font 104, which made fonts_with_gaps rename a string)
  inline, object         an object of its own holding [<<CIDFont>>]
  two references         [10 0 R 11 0 R]
  two inline             [<<CIDFont>> <<CIDFont>>]
  empty                  []
  not a CIDFont          [12 0 R], 12 a string
  inline, not a CIDFont  [<</Type/Font>>]
  hostile name           two references, the Type0 font's BaseFont holding Markdown: Evil(x)[l]`*
Prints JSON, per PDF: what extraction gives today for the Type0 font's line; what _ref returns for DescendantFonts on the file as written and
the Subtype of that object; fonts_with_gaps' unmapped and mapped codes and the fonts it could not check; repair's
summary, the text of the work/text.pdf it writes with agent/glyphs.json labelling the fourth glyph Ω, its WARNING
lines, and whether the input file is unchanged; and "validate": validate.py run as a script on a bundle of that PDF
whose manifest lists no font as unchecked, giving its failures and the report's lines about unreadable fonts.
"safe names" holds glyphs.safe_font_name for three names.
"""
import contextlib, hashlib, io, json, os, pathlib, re, subprocess, sys, tempfile

H = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(H))
import glyphs  # noqa: E402
import pymupdf  # noqa: E402
pymupdf.TOOLS.mupdf_display_errors(False)      # MuPDF reports a font it cannot load on stdout
from fontTools.fontBuilder import FontBuilder  # noqa: E402
from fontTools.pens.ttGlyphPen import TTGlyphPen  # noqa: E402


def font_bytes():
    names = [".notdef", "A", "B", "C", "orphan"]

    def box(k):
        pen = TTGlyphPen(None)
        pen.moveTo((100, 0))
        pen.lineTo((100, 200 + 120 * k))
        pen.lineTo((500, 200 + 120 * k))
        pen.lineTo((500, 0))
        pen.closePath()
        return pen.glyph()

    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(names)
    fb.setupCharacterMap({0x41: "A", 0x42: "B", 0x43: "C"})
    fb.setupGlyf({n: box(i) for i, n in enumerate(names)})
    fb.setupHorizontalMetrics({n: (600, 100) for n in names})
    fb.setupHorizontalHeader(ascent=800, descent=-200)
    fb.setupNameTable({"familyName": "PaperDeskTest", "styleName": "Regular"})
    fb.setupOS2(sTypoAscender=800, sTypoDescender=-200, usWinAscent=800, usWinDescent=200)
    fb.setupPost()
    out = io.BytesIO()
    fb.save(out)
    return out.getvalue()


LINE = pymupdf.Rect(0, 0, 300, 125)       # the line the Type0 font draws; "Widget" is below it


def base_pdf():
    """One page drawing codes 1 to 4 (A, B, C and the unmapped glyph) with one Type0 font, and "Widget" below them in
    Helvetica, so that the page has a word whatever the Type0 font gives. (bytes, Type0 xref, CIDFont xref)."""
    doc = pymupdf.open()
    page = doc.new_page(width=300, height=200)
    page.insert_font(fontname="F0", fontbuffer=font_bytes())
    page.insert_text((40, 100), "ABC", fontname="F0", fontsize=24)
    page.insert_text((40, 160), "Widget", fontname="helv", fontsize=12)
    x = next(f[0] for f in page.get_fonts(full=True) if f[2] == "Type0")
    cid = int(re.fullmatch(r"\[(\d+) 0 R\]", doc.xref_get_key(x, "DescendantFonts")[1]).group(1))
    streams = page.get_contents()
    doc.update_stream(streams[0], b"BT /F0 24 Tf 40 100 Td <0001000200030004> Tj ET BT /helv 12 Tf 40 40 Td (Widget) Tj ET")
    for c in streams[1:]:
        doc.update_stream(c, b"")
    return doc.tobytes(), x, cid


def variant(data, x, cid, form):
    doc = pymupdf.open("pdf", data)
    if form == "one reference":
        pass
    elif form == "one reference, object":
        n = doc.get_new_xref()
        doc.update_object(n, f"[{cid} 0 R]")
        doc.xref_set_key(x, "DescendantFonts", f"{n} 0 R")
    elif form in ("two references", "hostile name"):
        n = doc.get_new_xref()
        doc.update_object(n, doc.xref_object(cid, compressed=True))
        doc.xref_set_key(x, "DescendantFonts", f"[{cid} 0 R {n} 0 R]")
        if form == "hostile name":
            doc.xref_set_key(x, "BaseFont", "/Evil#28x#29#5Bl#5D#60*")
    elif form == "empty":
        doc.xref_set_key(x, "DescendantFonts", "[]")
    elif form == "inline, not a CIDFont":
        doc.xref_set_key(x, "DescendantFonts", "[<</Type/Font>>]")
    elif form == "not a CIDFont":
        n = doc.get_new_xref()
        doc.update_object(n, "(Identity)")
        doc.xref_set_key(x, "DescendantFonts", f"[{n} 0 R]")
    else:
        strings = {}
        for key, text in (("Ordering", "(Identity)"), ("Registry", "(Adobe)")):
            strings[key] = doc.get_new_xref()
            doc.update_object(strings[key], text)
        info = f"/CIDSystemInfo<</Ordering {strings['Ordering']} 0 R/Registry {strings['Registry']} 0 R/Supplement 0>>"
        inline, k = re.subn(r"/CIDSystemInfo<<[^<>]*>>", info, doc.xref_object(cid, compressed=True))
        assert k == 1, doc.xref_object(cid, compressed=True)
        assert re.search(r"(\d+) 0 R", inline).group(1) == str(strings["Ordering"])
        array = f"[{inline} {inline}]" if form == "two inline" else f"[{inline}]"
        if form == "inline, object":
            n = doc.get_new_xref()
            doc.update_object(n, array)
            doc.xref_set_key(x, "DescendantFonts", f"{n} 0 R")
        else:
            doc.xref_set_key(x, "DescendantFonts", array)
        doc.update_object(cid, "null")         # the CIDFont exists only where it is written inline
    return doc.tobytes()


def subtype(doc, xref):
    if xref is None:
        return None
    k = doc.xref_get_key(xref, "Subtype")
    return k[1] if k[0] == "name" else doc.xref_object(xref, compressed=True)[:20]


def check(path, x):
    doc = pymupdf.open(path)
    ref = glyphs._ref(doc, x, "DescendantFonts")
    unchecked = []
    gaps = glyphs.fonts_with_gaps(str(path), unchecked=unchecked)
    paper = path.parent / "paper"
    (paper / "work").mkdir(parents=True)
    (paper / "agent").mkdir()
    (paper / "agent/glyphs.json").write_text(json.dumps({f"{x}:0004": "Ω"}))
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    log = io.StringIO()
    with contextlib.redirect_stdout(log):
        fixed, summary = glyphs.repair(str(path), str(paper))
    return {
        "extracted": doc[0].get_text(clip=LINE).strip(),
        "ref": {"xref": ref, "subtype": subtype(doc, ref)},
        "gaps": [{"xref": g["xref"], "unmapped": g["unmapped"], "mapped": {str(c): t for c, t in g["mapped"].items()}}
                 for g in gaps],
        "unchecked": [{**f, "is the font": f["xref"] == x} for f in unchecked],
        "repair": {
            "text": pymupdf.open(fixed)[0].get_text(clip=LINE).strip() if fixed else None,
            "unmapped": summary["unmapped"],
            "labelled_agent": summary.get("labelled_agent"),
            "fonts_unchecked": summary.get("fonts_unchecked", []),
            "warnings": [l for l in log.getvalue().splitlines() if l.startswith("WARNING")],
            "input unchanged": hashlib.sha256(path.read_bytes()).hexdigest() == before,
        },
    }


MANIFEST = {"route": "pdf", "text_pdf": "raw/paper.pdf", "ocr": None, "glyph_repair": {"unmapped": 0},
            "broken_math_glyphs": 0, "src_root": "work/figsrc", "labels": {}, "bibliography": [], "prompts": [],
            "source_comments": [], "abstract": None, "figures": [], "tables": [], "equations": [], "furniture": [],
            "equation_engine": None, "equation_source": "layout", "title_block": {"author": [], "source_text": ""}}


def validate(path):
    """validate.py, as the harness runs it, on a bundle of path whose manifest says no font went unchecked: its
    failures and the report's lines about fonts it cannot read. Started without -I, so that it imports its siblings and
    stays offline (test/support/offline-python)."""
    paper = path.parent / "bundle"
    for d in ("raw", "work", "out"):
        (paper / d).mkdir(parents=True)
    (paper / "raw/paper.pdf").write_bytes(path.read_bytes())
    (paper / "work/manifest.json").write_text(json.dumps(MANIFEST))
    (paper / "out/paper.md").write_text("ABC\n\nWidget\n")
    env = {**os.environ, "PAPER_ROUTE": "pdf", "PAPER_ROUTE_REASON": "route_forced_pdf"}   # the route the caller gives
    r = subprocess.run([sys.executable, "-B", str(H / "validate.py"), str(paper)], cwd=H, capture_output=True, text=True, env=env)
    report = (paper / "out/validation_report.md").read_text(encoding="utf-8")
    head = report.split("\n")
    assert head[3] == "Route: PDF text layer (the PDF route was requested).", head[:8]
    # a FAIL names its failures on line 8 of the report's fixed head
    failures = head[7][len("Failures: "):] if len(head) > 7 and head[7].startswith("Failures: ") else ""
    return {"exit": r.returncode, "failures": [f for f in failures.split(", ") if f],
            "lines": [l for l in report.splitlines() if "glyph check cannot read font" in l]}


FORMS = ["one reference", "one reference, object", "inline", "inline, object", "two references", "two inline",
         "empty", "not a CIDFont", "inline, not a CIDFont", "hostile name"]
data, x, cid = base_pdf()
out = {}
with tempfile.TemporaryDirectory() as tmp:
    for i, form in enumerate(FORMS):
        d = pathlib.Path(tmp) / str(i)
        d.mkdir()
        (d / "in.pdf").write_bytes(variant(data, x, cid, form))
        out[form] = {**check(d / "in.pdf", x), "validate": validate(d / "in.pdf")}
out["safe names"] = [glyphs.safe_font_name(n) for n in ("ABCDEF+CMR10", "PaperDeskTest Regular", "x`[l](h)\n" + "y" * 60)]
print(json.dumps(out, ensure_ascii=False, indent=1))

"""Lines the harness writes into paper.md word for word, and the test that excuses them from validate.py's
inserted-text check.

assemble_pdf.py writes these lines and validate.py imports the same text from here, so what the validator excuses is
code rather than anything the run being graded wrote. A line is excused only when it is one of these lines whole. The
parts that vary carry no words: a file name made of an object's id, which must be a regular file in the bundle, a page
number, an equation's tag, and a figure's or table's printed label from a closed set of words and a number. A figure's
or table's first line is excused only up to its caption: the caption is the paper's text, graded like the body.
"""
import pathlib
import re
import stat

# How the PDF route made a display's text (assemble_pdf.display_text)
PLACED = ("the glyphs the PDF prints, placed by where it draws them: scripts (_ ^), limits, fractions ((a)/(b)), "
          "radicals (√) and stacked cases ({ row ; row }) are inferred from glyph positions and sizes, not read from a "
          "source; its letters, digits and operators match the printed glyphs (check the structure against the crop)")
TEXT_LAYER = "the glyphs the PDF prints, in text-layer order; fractions, scripts and stacking are lost"

NO_PROPOSAL = "there is no LaTeX proposal for this display"


def equation_note(placed, crop):
    """The note under a PDF-route display that no engine proposed LaTeX for: the only note the sandbox writes there,
    since it has no Docling."""
    return f"*Automatic rendering: {placed}. Not engine LaTeX: {NO_PROPOSAL}. Crop: `{crop}`.*"


_CROP = r"(?P<crop>equations/eq[0-9]{1,4}\.png)"   # assemble_pdf.equation_block names a crop equations/eq<N>.png
_SLOT = "\x00"
_EXCUSED = [re.compile(re.escape(a) + _CROP + re.escape(b))
            for a, b in (equation_note(p, _SLOT).split(_SLOT) for p in (PLACED, TEXT_LAYER))]


def _held(root, rel):
    """Whether root/<rel> is a regular file inside root, reached through no symbolic link. A path that cannot be read
    is not held."""
    try:
        d = root
        for part in pathlib.PurePosixPath(rel).parts[:-1]:
            d = d / part
            if d.is_symlink():
                return False
        f = root / rel
        if not stat.S_ISREG(f.lstat().st_mode):
            return False
        return f.resolve().is_relative_to(root.resolve())
    except OSError:
        return False


# ---------- the lines around figures, tables and displays ----------
# assemble_pdf.py and latex_tables.py write these through the functions below. assemble.py, the TeX route's assembler,
# writes its own figure lines; TEX_KINDS, TEX_PLACES, TEX_NO_IMAGE and TEX_PRINTED_INSIDE mirror them, and
# test/fixed-lines.test.ts holds the mirror to assemble.py's source.

TRANSCRIBED = "The transcription below was written during extraction; it is not text from the paper."
NO_PICTURE = "none (no picture found for this caption)"
PRINTED_INSIDE = ("Text printed inside the figure, machine-extracted from the PDF text layer in block order "
                  "(positions and meaning not interpreted):")
LEGEND_TABLE = "*Table printed with the figure, between the image and the caption (cells from the PDF text layer):*"
TEX_NO_IMAGE = "none (no image file in the source)"
TEX_PRINTED_INSIDE = ("Text printed inside the figure, machine-extracted from the vector PDF in block order "
                      "(positions and meaning not interpreted; raised and lowered characters are marked ^{…} and _{…}):")


def shots(images, none):
    """The image files a figure line names, or what it says when there is none."""
    return ", ".join(f"`{i}`" for i in images) or none


def head(what, number, caption="", part=None):
    """The first line of a figure or table: **Figure 3.** and the caption, **Table 2, part 2.**, **Figure
    (unnumbered).**"""
    title = (f"{what} {number}" + (f", part {part}" if part else "")) if number else f"{what} (unnumbered)"
    return f"**{title}.** {caption}".rstrip()


def _figure_label(label, shown, page):
    return f"*Printed label: \"{label}\". Image: {shown} (page {page} of the PDF, cropped). {TRANSCRIBED}*"


def figure_label(label, images, page):
    """The line under a captioned figure's caption (assemble_pdf.figure_block)."""
    return _figure_label(label, shots(images, NO_PICTURE), page)


def table_label(label, pages):
    """The line under a table's caption (assemble_pdf.table_block); pages are the pages it is printed on."""
    span = (f" Printed across pages {pages[0]}–{pages[-1]}; the header row repeated on later pages is given once."
            if len(pages) > 1 else "")
    return f"*Printed label: \"{label}\".{span}*"


def uncaptioned(name, page, transcribed):
    """The line under a picture with no caption (assemble_pdf's main loop)."""
    return (f"*Image: `figures/{name}.png` (page {page} of the PDF, cropped; no caption found)."
            + (f" {TRANSCRIBED}*" if transcribed else "*"))


def data(name):
    """The line after a table that names its CSV."""
    return f"*Data: `tables/{name}.csv`*"


def crop(path):
    """The line after an agent's equation file that does not name the display's crop."""
    return f"*Crop of the printed display: `{path}`.*"


def equation_head(tags, eid):
    """The first line of a display: **Eq. (3).**, **Eq. (3) to (5).**, **Unnumbered equation (eq7).**"""
    return (f"**Eq. ({tags[0]}).**" if len(tags) == 1 else f"**Eq. ({tags[0]}) to ({tags[-1]}).**" if tags
            else f"**Unnumbered equation ({eid}).**")


def _tex_figure(kind, shown, where):
    return f"*{kind}: {shown} ({where}). {TRANSCRIBED}*"


def tex_figure(kind, images, where):
    """assemble.py's line under a figure's caption, as fig_block writes it: kind is one of TEX_KINDS, where one of
    TEX_PLACES."""
    return _tex_figure(kind, shots(images, TEX_NO_IMAGE), where)


# assemble.py's kinds of figure line ({fid}: the figure's id, in its vector copy's name) and its places
TEX_KINDS = ("Image", "Images", "Image (whole PDF page; the figure is drawn in LaTeX)",
             "Image (the figure is drawn in LaTeX; cropped from the PDF, vector copy `work/figsrc/{fid}.pdf`)")
TEX_PLACES = ("page {page} of the PDF", "page not labelled in the source")

# The slots. Each is ASCII (Python's \d takes any script's digits) and holds no space, so none carries words.
_FIG_ID = r"(?:fig[SU]?[0-9]{1,4}[a-z]?|unnumbered[0-9]{1,4})"
_TABLE_ID = r"table(?:[0-9]{2,4}[a-z]{0,2}|U[0-9]{1,4}|_S?[0-9]{1,4}[a-z]{0,2})"
_IMAGE = rf"figures/{_FIG_ID}(?:_[0-9]{{1,3}}|_page[0-9]{{1,5}})?\.(?:png|jpe?g)"
_PAGE = r"[0-9]{1,5}"
# a printed label as assemble_pdf.CAPTION reads one: Figure 3, Fig. S2, FIG. 4, Supplementary Table 2, TABLE II
_LABEL = (r"(?:(?:Supplementary|SUPPLEMENTARY) {1,3})?(?:(?:Fig\.|Figure|FIG\.|FIGURE) {0,3}S?[0-9]{1,4}[a-z]?|"
          r"(?:Table|TABLE) {0,3}(?:S?[0-9]{1,4}[a-z]?|[IVX]{1,6}))")
# a figure's or table's number (3, 3a, S4, B1, B.1, II) and an equation's tag (3, B.2, BH(1)): the manifest must hold
# an object so numbered
_NUMBER = r"(?:[A-Z]{0,3}\.?[0-9]{1,4}(?:\.[0-9]{1,3}){0,2}[a-z]?|[IVXL]{1,6})"
_TAG = r"[^\s*`]{1,16}?"


def _s(name):
    return f"\x00{name}\x00"


def _grammar(text, **slots):
    """A template's text with each \x00name\x00 in it a named group of slots[name], the rest literal."""
    parts = text.split("\x00")
    return "".join(re.escape(p) if k % 2 == 0 else f"(?P<{p}>{slots[p]})" for k, p in enumerate(parts))


def _shown(image, none):
    return rf"(?:`{image}`(?:, `{image}`)*|{re.escape(none)})"


_EXACT = {PRINTED_INSIDE, TEX_PRINTED_INSIDE, LEGEND_TABLE}
_LINES = [re.compile(g) for g in (
    _grammar(_figure_label(_s("label"), _s("shots"), _s("page")), label=_LABEL, shots=_shown(_IMAGE, NO_PICTURE),
             page=_PAGE),
    _grammar(table_label(_s("label"), [_s("first")]), label=_LABEL),
    _grammar(table_label(_s("label"), [_s("first"), _s("last")]), label=_LABEL, first=_PAGE, last=_PAGE),
    _grammar(uncaptioned(_s("name"), _s("page"), True), name=r"unnumbered[0-9]{1,4}", page=_PAGE),
    _grammar(uncaptioned(_s("name"), _s("page"), False), name=r"unnumbered[0-9]{1,4}", page=_PAGE),
    _grammar(data(_s("table")), table=_TABLE_ID),
    _grammar(crop(_s("crop")), crop=r"equations/eq[0-9]{1,4}\.png"),
    _grammar(_tex_figure(_s("kind"), _s("shots"), _s("where")),
             kind="|".join(_grammar(k.format(fid=_s("vec")), vec=_FIG_ID) for k in TEX_KINDS),
             shots=_shown(_IMAGE, TEX_NO_IMAGE),
             where="|".join(_grammar(w.format(page=_s("page")), page=_PAGE) for w in TEX_PLACES)),
)]
_HEADS = [re.compile(_grammar(h, what="Figure|Table", number=_NUMBER, part="[0-9a-z]{1,3}")) for h in (
    head(_s("what"), _s("number")), head(_s("what"), _s("number"), part=_s("part")), head(_s("what"), None))]
_EQUATIONS = [re.compile(_grammar(equation_head(tags, eid), a=_TAG, b=_TAG, eid=r"eq[0-9]{1,4}")) for tags, eid in (
    ([_s("a")], None), ([_s("a"), _s("b")], None), ([], _s("eid")))]


def _files_held(m, out):
    """Whether every file a matched line names is a regular file in the bundle: its images, CSV and crop in out/, a
    figure's vector copy in work/."""
    g = {k: v for k, v in m.groupdict().items() if v is not None}
    files = [(out, f) for f in re.findall(r"`([^`]*)`", g.get("shots", ""))]
    files += [(out, f"figures/{g['name']}.png")] if "name" in g else []
    files += [(out, f"tables/{g['table']}.csv")] if "table" in g else []
    files += [(out, g["crop"])] if "crop" in g else []
    files += [(out.parent / "work", f"figsrc/{g['vec']}.pdf")] if "vec" in g else []
    return all(_held(root, rel) for root, rel in files)


def _objects(man, key):
    objs = man.get(key) if isinstance(man, dict) else None
    return [o for o in objs if isinstance(o, dict)] if isinstance(objs, list) else []


def head_of(line, man):
    """The head of a figure's or table's first line (**Figure 3.**, **Table 2, part 2.**, **Figure (unnumbered).**)
    when the manifest (man) holds a figure or table so numbered, else None. The caption after it is not part of it."""
    for p in _HEADS:
        m = p.match(line)
        if m is None or line[m.end():m.end() + 1] not in ("", " "):
            continue
        g = m.groupdict()
        num, part = g.get("number"), g.get("part") or ""
        for o in _objects(man, "figures" if g["what"] == "Figure" else "tables"):
            if (str(o.get("number")) == num if num else not o.get("number")) and str(o.get("part") or "") == part:
                return m.group(0)
    return None


def _equation(line, man):
    """Whether line is a display's first line whose tags, or id, are a manifest equation's."""
    for k, p in enumerate(_EQUATIONS):
        m = p.fullmatch(line)
        if m is None:
            continue
        for e in _objects(man, "equations"):
            tags = e.get("numbers") or ([e["number"]] if e.get("number") else [])
            tags = [str(t) for t in tags] if isinstance(tags, list) else []
            if (k == 0 and tags == [m["a"]] or k == 1 and len(tags) > 1 and [tags[0], tags[-1]] == [m["a"], m["b"]]
                    or k == 2 and not tags and e.get("id") == m["eid"]):
                return True
    return False


def excused(line, out, man=None):
    """Whether a paper.md line, stripped, is one of the lines above, whole: a display note naming a crop that is a
    regular file in out/, a fixed line whose files are in the bundle, a figure's or table's first line with no
    caption, or a display's first line, numbered as the manifest (man) holds."""
    m = next((m for p in _EXCUSED if (m := p.fullmatch(line))), None)
    if m is not None:
        return _held(out, m.group("crop"))
    if line in _EXACT:
        return True
    m = next((m for p in _LINES if (m := p.fullmatch(line))), None)
    if m is not None:
        return _files_held(m, out)
    return head_of(line, man) == line or _equation(line, man)

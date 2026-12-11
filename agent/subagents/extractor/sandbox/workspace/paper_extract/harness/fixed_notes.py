"""Notes the harness writes into paper.md word for word, and the test that excuses them from validate.py's
inserted-text check.

assemble_pdf.py writes these notes and validate.py imports the same text from here, so what the validator excuses is
code rather than anything the run being graded wrote. A line is excused only when it is one of these notes exactly;
the one part that varies is the display's number in its crop's file name, which is digits and carries no words.
"""
import re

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


_CROP = r"equations/eq[0-9]+\.png"        # assemble_pdf.equation_block names a display's crop equations/eq<N>.png
_SLOT = "\x00"
_EXCUSED = [re.compile(re.escape(a) + _CROP + re.escape(b))
            for a, b in (equation_note(p, _SLOT).split(_SLOT) for p in (PLACED, TEXT_LAYER))]


def excused(line):
    """Whether a paper.md line, stripped, is one of the notes above, whole."""
    return any(p.fullmatch(line) for p in _EXCUSED)

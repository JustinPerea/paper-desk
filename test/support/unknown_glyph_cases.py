# usage: unknown_glyph_cases.py <harness dir>
# validate.py runs a whole validation when imported, so this takes plain, norm and unknown_as_space from its source and
# runs those three functions as written. Each case gives the words paper.md's side and the text layer's side read; the
# test wants them equal, and both sides must call unknown_as_space.
import ast, json, re, sys, unicodedata
from pathlib import Path

src = (Path(sys.argv[1]) / "validate.py").read_text()
tree = ast.parse(src)
keep = [n for n in tree.body if (isinstance(n, ast.FunctionDef) and n.name in ("plain", "norm", "unknown_as_space", "strip_md"))
        or (isinstance(n, ast.Assign) and any(getattr(t, "id", "") == "UNKNOWN" for t in n.targets))]
ns = {"re": re, "unicodedata": unicodedata}
exec(compile(ast.Module(body=[n for n in keep if getattr(n, "name", "") != "strip_md"], type_ignores=[]), "validate.py", "exec"), ns)
plain, norm, unknown_as_space = ns["plain"], ns["norm"], ns["unknown_as_space"]


def md_words(t):
    """paper.md's side as strip_md starts it: accents dropped, then ⍰ handled, then norm."""
    return norm(unknown_as_space(plain(t)))


def pdf_words(t):
    """The text layer's side: ⍰ handled, then norm."""
    return norm(unknown_as_space(t))


CASES = {
    # 2611.34798 p17: a barred r before an unmapped glyph; the text layer sets the bar as a spacing overline
    "a barred letter against ⍰": ("the mean 𝑟̅⍰ of", "the mean 𝑟‾⍰ of"),
    "the same with the glyph read as $ in the text layer": ("the mean 𝑟̅⍰ of", "the mean 𝑟‾$ of"),
    "a plain letter against ⍰": ("width w⍰ and", "width w⍰ and"),
    "⍰ inside a word, as an unmapped ligature": ("the fi⍰ld here", "the fi⍰ld here"),
    "⍰ alone between words": ("a ⍰ b", "a ⍰ b"),
}
out = {name: [md_words(md), pdf_words(pdf)] for name, (md, pdf) in CASES.items()}

# both sides go through unknown_as_space, and nothing takes word pieces out around ⍰ any more
strip_md = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "strip_md")
calls = lambda node: {c.func.id for c in ast.walk(node) if isinstance(c, ast.Call) and isinstance(c.func, ast.Name)}
module_level = [n for n in tree.body if not isinstance(n, (ast.FunctionDef, ast.ClassDef))]
out["paper.md's side calls unknown_as_space"] = "unknown_as_space" in calls(strip_md)
out["the text layer's side calls unknown_as_space"] = any("unknown_as_space" in calls(n) for n in module_level)
out["no pattern takes word pieces around ⍰"] = not re.search(r"\[[^\]]*⍰[^\]]*\][*+]", src)
print(json.dumps(out, ensure_ascii=False))

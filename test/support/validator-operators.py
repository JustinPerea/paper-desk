"""The validator's handling of the sum and product signs, from the vendored harness without PyMuPDF.

Usage: python3 -I -B validator-operators.py <harness dir>. Prints JSON:
  text     for each [paper.md text, the PDF's text layer]: norm(strip_md(...)) of the first and norm(...) of the second,
           the word tokens validate.py's text accounting compares
  meaning  for each [LaTeX, agent block]: "OK" or "FAIL" from meaning.check_equations on the TeX route
validate.py is a script that opens a paper when imported, so strip_md, norm and the helpers they call are loaded
from its source on their own (ast); nothing else in it runs. meaning.py needs PyMuPDF only for types it does not use
here, so an empty stand-in is enough.
"""
import ast, json, pathlib, re, sys, tempfile, types, unicodedata

sys.modules.setdefault("pymupdf", types.SimpleNamespace())
H = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(H))
import meaning  # noqa: E402

src = (H / "validate.py").read_text(encoding="utf-8")
names = {"plain", "strip_md", "stack_parts", "norm", "SUB", "SUP", "STACKED", "UNKNOWN_WORD"}
keep = [n for n in ast.parse(src).body
        if isinstance(n, ast.FunctionDef) and n.name in names
        or isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names
                                             or isinstance(t, ast.Tuple) and any(getattr(e, "id", "") in names for e in t.elts)
                                             for t in n.targets)]
v = {"re": re, "unicodedata": unicodedata}
exec(compile(ast.Module(body=keep, type_ignores=[]), "validate.py", "exec"), v)

TEXT = [
    # 2611.33896v1 p5: π_{b,j} = ∏_{i=1}^{j} α_{b,i}; the PDF route lays the limits out as ^j_{i}=1, the text
    # layer prints the cmex product as "Q" with its upper limit glued to it
    ["πb,j = ∏^j_{i}=1 α_{b,i}", "πb,j = Qj i=1 αb,i"],
    ["πb,j = Π^j_{i}=1 α_{b,i}", "πb,j = Qj i=1 αb,i"],
    ["∏_{i=1}^{j} α_{b,i}", "Qj i=1 αb,i"],
    # a sum: Σ_{i=1}^{d_k} prints "Pdk i 1" (validate.py's own example), as the letter or the operator
    ["Σ_{i=1}^{d_k} x", "Pdk i 1 x"],
    ["∑_{i=1}^{d_k} x", "Pdk i 1 x"],
    ["log ∑_y π(y)", "log P y π(y)"],
]


def check(latex, block):
    with tempfile.TemporaryDirectory() as d:
        P = pathlib.Path(d)
        (P / "agent/equations").mkdir(parents=True)
        (P / "agent/equations/eq1.md").write_text(f"```text\n{block} (1)\n```\n", encoding="utf-8")
        man = {"equations": [{"id": "eq1", "number": "1", "latex": latex}]}
        rep, fails = meaning.check_equations(P, P / "out", man)
    return "FAIL" if fails else "OK"


MEANING = [
    [r"\prod_{k=1}^K x_k", "Π_{k=1}^K x_k"],
    [r"\prod_{k=1}^K x_k", "∏_{k=1}^K x_k"],
    [r"\sum_{i=1}^n x_i", "Σ_{i=1}^n x_i"],
    [r"\sum_{i=1}^n x_i", "∑_{i=1}^n x_i"],
    [r"\prod_{k=1}^K x_k", "∑_{k=1}^K x_k"],
]
print(json.dumps({
    "text": [[v["norm"](v["strip_md"](md)), v["norm"](pdf)] for md, pdf in TEXT],
    "meaning": [check(t, b) for t, b in MEANING],
}, ensure_ascii=False))

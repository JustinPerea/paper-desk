"""The validator's handling of the sum and product signs, from the vendored harness without PyMuPDF.

Usage: python3 -I -B validator-operators.py <harness dir>. Prints JSON:
  text     for each [paper.md text, the PDF's text layer]: norm(strip_md(...)) of the first and norm(...) of the second,
           the word tokens validate.py's text accounting compares, for a PDF set in TeX's fonts (cmex prints the signs
           as P and Q)
  printed  the same for a PDF whose text layer prints ∑ or ∏ itself, each sign settled by validate.signs_as_printed
  meaning  for each [LaTeX, agent block]: "OK" or "FAIL" from meaning.check_equations on the TeX route
  bound    signs_as_printed on hostile lines and at its limits: for each, how many lines it changed (the rest keep
           the text-size reading, as written), its time over the time of one norm(strip_md(...)) pass on the same text
           (the fastest of three runs of each), and the budget after; "budget" runs 400 lines at the sign cap under a
           300,000-character budget, "searched" four with the whole budget, "cap" and "over" 50 and 51 signs
  warning  validate.sign_budget_warning after "searched", "budget" and "many": the report's line, or null
validate.py is a script that opens a paper when imported, so strip_md, norm and the helpers they call are loaded
from its source on their own (ast); nothing else in it runs. meaning.py needs PyMuPDF only for types it does not use
here, so an empty stand-in is enough.
"""
import ast, itertools, json, pathlib, re, sys, tempfile, time, types, unicodedata

_TOOLS = types.SimpleNamespace(unset_quad_corrections=lambda on=None: True)   # pdftext switches it at import
sys.modules.setdefault("pymupdf", types.SimpleNamespace(TOOLS=_TOOLS))
H = pathlib.Path(sys.argv[1])
sys.path.insert(0, str(H))
import meaning  # noqa: E402

src = (H / "validate.py").read_text(encoding="utf-8")
names = {"plain", "strip_md", "stack_parts", "norm", "SUB", "SUP", "STACKED", "UNKNOWN_WORD", "signs_as_printed",
         "SIGN_SEP", "DISPLAY", "_script", "_display", "SIGN_MAX", "SIGN_BUDGET", "sign_budget",
         "sign_budget_warning"}
keep = [n for n in ast.parse(src).body
        if isinstance(n, ast.FunctionDef) and n.name in names
        or isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names
                                             or isinstance(t, ast.Tuple) and any(getattr(e, "id", "") in names for e in t.elts)
                                             for t in n.targets)]
v = {"re": re, "unicodedata": unicodedata, "itertools": itertools}
exec(compile(ast.Module(body=keep, type_ignores=[]), "validate.py", "exec"), v)

TEXT = [
    # 2611.33896v1 p5: π_{b,j} = ∏_{i=1}^{j} α_{b,i}; the PDF route lays the limits out as ^j_{i}=1, the text
    # layer prints the cmex product as "Q" with its upper limit glued to it
    ["πb,j = ∏^j_{i}=1 α_{b,i}", "πb,j = Qj i=1 αb,i"],
    # the letter Π is a letter: the text layer prints it as Π, which norm drops, so it must not become a word
    ["profits Π taxed at τ_Π, a share s_Π = Π/Y", "profits Π taxed at τΠ, a share sΠ = Π/Y"],
    ["∏_{i=1}^{j} α_{b,i}", "Qj i=1 αb,i"],
    # a sum: ∑_{i=1}^{d_k} prints "Pdk i 1" (validate.py's own example); the letter Σ prints as Σ (2611.34867 p3)
    ["∑_{i=1}^{d_k} x", "Pdk i 1 x"],
    ["the surface density Σ(r)∝r^{-1} exp", "the surface density Σ(r) ∝ r−1 exp"],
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
# A PDF set in an OpenType math font prints ∑ and ∏ themselves (2611.26897v1 p21: d_in(K) = … ∑_{{r,r′}⊆K} sim), which
# norm drops on both sides. Each case's PDF text is the whole PDF here, and the last case's one page prints a cmex sum
# ("Pdk i 1") and a real ∑ in one sentence: each sign is decided on its own.
PRINTED = [
    ["the density statistics are d_{in}(K) = ∑_{{r,r′}⊆K}sim(r,r′), so that",
     "the density statistics are din(K) = ∑ {r,r′}⊆K sim(r,r′), so that"],
    ["the odds of the run are ∏_{i}p_i of all its steps", "the odds of the run are ∏ i pi of all its steps"],
    ["the attention sum ∑_{i=1}^{d_k} x over heads and the mean ∑_{r∈D}ϕ(r) over every run",
     "the attention sum Pdk i=1 x over heads and the mean ∑r∈Dϕ(r) over every run"],
]


def tokens(md, pdf):
    w = v["norm"](pdf)
    grams = {tuple(w[i:i + 3]) for i in range(len(w) - 2)} if re.search("[∑∏]", md) else set()
    return [v["norm"](v["strip_md"](v["signs_as_printed"](md, grams))), w]


# a sign at display size: X or Y between its limits, the upper one first
DISPLAY_SIZE = [
    # 2305.18290 p17: a display product and, in the fraction under it, a text-size sum
    ["= ∏_{k=1}^K (exp(r(x,y_{τ(k)}) + f(x)))/(∑_{j=k}^K exp(r(x,y_{τ(j)}) + f(x)))",
     "=\nK\nY\nk=1\nexp(r(x, yτ(k)) + f(x))\nPK\nj=k exp(r(x, yτ(j)) + f(x))"],
    # 2611.34722 p5 Eq. 6 (CMEX), the sign and its limits; 2611.27106v1 p7 Eq. 1 (Latin Modern), a lower limit only
    ["J_s = ∑_{l=0}^{s−1}", "Js =\ns−1\nX\nl=0"],
    ["FinalValid(f,t) = 1/(|D_{f,t}|) ∑_{i∈D_{f,t}} ⊮[v_i = 1], (1)",
     "FinalValid(f, t) =\n1\n|Df,t|\nX\ni∈Df,t\n⊮[vi = 1],\n(1)"],
]
text = [tokens(md, pdf) for md, pdf in TEXT]
printed = [tokens(md, pdf) for md, pdf in PRINTED]
display = [tokens(md, pdf) for md, pdf in DISPLAY_SIZE]


def fastest(f):
    best = None
    for _ in range(3):
        t0 = time.perf_counter()
        out = f()
        dt = time.perf_counter() - t0
        best = dt if best is None else min(best, dt)
    return best, out


# the display reading of this sum prints "X" before its lower limit, "x i 1" in tokens: a trigram of the PDF's here,
# so a search over a line of them changes every sign, and a line read with no search comes back as written
GRAMS = {("x", "i", "1")}
SUM = "∑_{i=1}^{n} x_i"


def bound(lines, left=None):
    """[how many lines signs_as_printed changed, its time over the time of one norm(strip_md) pass over the same
    lines, the budget after (left, over_cap, over_budget)]; all lines share one budget from sign_budget(), with
    left set when given"""
    after = {}

    def signs():
        b = v["sign_budget"]()
        if left is not None:
            b["left"] = left
        out = [v["signs_as_printed"](ln, GRAMS, b) for ln in lines]
        after.update(b)
        return out

    t_signs, out = fastest(signs)
    t_line, _ = fastest(lambda: [v["norm"](v["strip_md"](ln)) for ln in lines])
    return [sum(a != b for a, b in zip(out, lines)), t_signs / t_line, after]


at_cap = " + ".join([SUM] * v["SIGN_MAX"])
bounds = {
    "many": bound([" + ".join([SUM] * 10000)]),                # 10,000 signs on one line
    "unbalanced": bound(["∑_{" * 5000]),                       # each would scan to the line's end for its "}"
    "budget": bound([at_cap] * 400, left=300_000),             # the search fits two of these lines
    "searched": bound([at_cap] * 4),                           # the whole budget: each line is searched
    "cap": bound([at_cap]),                                    # 50 signs: searched
    "over": bound([at_cap + " + " + SUM]),                     # 51: not
}
print(json.dumps({
    "text": text,
    "printed": printed,
    "display": display,
    "meaning": [check(t, b) for t, b in MEANING],
    "bound": bounds,
    "warning": [v["sign_budget_warning"](b) for _, _, b in (bounds["searched"], bounds["budget"], bounds["many"])],
    "cap": [v["SIGN_MAX"], len(at_cap)],
}, ensure_ascii=False))

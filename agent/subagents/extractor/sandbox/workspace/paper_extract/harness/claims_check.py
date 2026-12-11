"""Section 4 of the validation report: the arithmetic the agent re-checks, listed in agent/claims.json.

A claim is {"claim", "where", "expr", "stated", "op"?, "expect"?}. expr is the agent's own arithmetic over numbers the
paper prints, recomputed here (an AST walk over + - * / **, a list, a comparison and the functions in FUNCS; no
eval); stated is the value the paper prints for it; op (==, <, >, <=, >=; == by default) is the relation the claim
states between them. A claim may state several values: stated is then a list, paired with a list of expressions or
one expression giving a list, and op is one relation or one per value.

Every number in expr and every stated value passes the numbers rule of section 6, through the same
prose_rules.Witness: printed in the PDF's text, or a value code measured in a figure that the claim's where cites
("Figure 3", "Fig. 3b": prose_rules.cited_figures); a value measured in another figure is not one. A number in expr
may also be one
of CONSTANTS or a power of ten, which convert a printed spelling inside expr (61.7/100 for 61.7%, 43.9*1000 for
43.9K, 1 + 40/100 for +40%). A stated value is printed or measured.

How exact a number is comes from how it is printed, never from the claim: a number with a decimal point, in expr or
stated, stands for every value that rounds to it, half a unit of its last digit either side (trailing zeros count:
0.50 is 0.495 to 0.505; in e-notation the mantissa's digits set it, so 3.3e9 is 3.25e9 to 3.35e9). An integer, and
an e-notation number whose mantissa is an integer (1e2, 3e9), is exact. The arithmetic is exact over fractions; sqrt,
log, exp and a power whose exponent is not an exact integer round outward. A tol key is not read.

== holds when the two sides can be equal within that precision. <, >, <= and >= are decided at the printed values
themselves, with no precision either side: 7.5 < 7.5 does not hold, and neither does 1.44 < 1.4. A comparison the
outward rounding of a function leaves undecided is ERROR.

Verdicts: OK, the stated relation holds; DIFF, it does not. A claim with expect "mismatch" is one where the printed
values disagree (a total that is not the sum of its printed rows): PAPER when the relation does not hold for some
stated value, STALE when it holds for all. UNPRINTED when a number in the claim passes no rule above, ERROR when the
claim cannot be evaluated. DIFF, STALE, UNPRINTED and ERROR fail the run.

expr is the agent's own, so a claim checks the agent's arithmetic and is evidence of nothing else: OK vouches for no
number, and PAPER says the printed values disagree, not that the paper is wrong. No other check reads claims.json as
a witness. The report is published with the bundle and claims.json is not, so the report gives counts only; each
claim's verdict, with its expr and values, goes to check/claim_verdicts.json, which the worklist reads.
"""
import ast, decimal, json, math, os, re
from fractions import Fraction

import agent_data
import owned
import prose_rules

# integers a claim may use without the paper printing them: unit and structural constants (a power of ten is one too)
CONSTANTS = frozenset({0, 1, 2, 12, 24, 60, 365, 3600, 1024})
FUNCS = ("abs", "min", "max", "round", "sum", "len", "sqrt", "log", "exp")
OPS = ("==", "<", ">", "<=", ">=")
MAX_EXPR = 2000         # characters in one expression
MAX_NODES = 400         # AST nodes in one expression, which also bounds how deep the walk goes
MAX_VALUES = 50         # stated values, or expressions, in one claim
MAX_BITS = 4096         # bits in a numerator or denominator of any value
MAX_EXP10 = 300         # the size of a written exponent
SIDECAR = "claim_verdicts.json"
VERDICTS = ("OK", "DIFF", "PAPER", "STALE", "UNPRINTED", "ERROR")
FAILING = ("DIFF", "STALE", "UNPRINTED", "ERROR")
# a number as a claim writes it: digits, then a fraction, then an exponent, the last two optional
_LIT = re.compile(r"(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([-+]?[0-9]{1,3}))?")


class Bad(ValueError):
    """A claim that cannot be evaluated. The reason is fixed harness text, never the claim's own."""


class Val:
    """A value two ways: iv, the interval its numbers' printed precision allows (what == reads), and pt, the value at
    the numbers as printed (what <, >, <= and >= read), an interval only as wide as outward rounding makes it."""
    __slots__ = ("iv", "pt")

    def __init__(self, iv, pt):
        self.iv, self.pt = iv, pt


def _number(text):
    """Val of a number written as text: iv is every value that rounds to it (an integer, or an integer mantissa in
    e-notation, is exact), pt is the value itself."""
    m = _LIT.fullmatch(text)
    if not m:
        raise Bad("a number written other than as digits, a point and an exponent")
    whole, frac, exp = m.group(1), m.group(2) or "", int(m.group(3) or 0)
    if abs(exp) > MAX_EXP10 or len(text) > 40:
        raise Bad("a number too long or with too large an exponent")
    unit = Fraction(10) ** (exp - len(frac))
    v = int(whole + frac) * unit
    if not frac:
        return Val((v, v), (v, v))
    return Val((v - unit / 2, v + unit / 2), (v, v))


def _neg(r):
    return -r[1], -r[0]


def _stated(s):
    """(Val, spelling) of a stated value, a JSON number kept as the file spells it."""
    if not isinstance(s, agent_data.Spelled):
        raise Bad("a stated value that is not a JSON number")
    t = s.text
    v = _number(t.lstrip("-"))
    return (Val(_neg(v.iv), _neg(v.pt)) if t.startswith("-") else v), t


def _size(r):
    for x in r:
        if max(x.numerator.bit_length(), x.denominator.bit_length()) > MAX_BITS:
            raise Bad("a value past the size limit")
    return r


def _one(x):
    if isinstance(x, list):
        raise Bad("a list where a number belongs")
    return x


def _outward(lo, hi):
    """Float bounds as fractions, each moved one float outward for the rounding of the function that gave them."""
    if not (math.isfinite(lo) and math.isfinite(hi)):
        raise Bad("a value past a float's range")
    return Fraction(math.nextafter(lo, -math.inf)), Fraction(math.nextafter(hi, math.inf))


def _corners(f, a, b):
    vals = [f(x, y) for x in a for y in b]
    return min(vals), max(vals)


def _pow(a, b):
    if b[0] == b[1] and b[0].denominator == 1:
        n = int(b[0])
        bits = max(max(x.numerator.bit_length(), x.denominator.bit_length()) for x in a)
        if abs(n) * max(bits, 1) > MAX_BITS:
            raise Bad("a value past the size limit")
        if n < 0 and a[0] <= 0 <= a[1]:
            raise Bad("a negative power of a value that can be 0")
        lo, hi = sorted((a[0] ** n, a[1] ** n))
        if n > 0 and n % 2 == 0 and a[0] < 0 < a[1]:
            lo = Fraction(0)
        return lo, hi
    # an exponent that is not an exact integer, of a positive base: x ** y = exp(y log x), and y log x is bilinear in
    # (y, log x), so the extremes over the box are at its corners
    if a[0] <= 0:
        raise Bad("a power, with an exponent that is not an exact integer, of a value that can be 0 or less")
    return _outward(*_corners(lambda x, y: float(x) ** float(y), a, b))


def _round(q, n):
    """q rounded to n decimal places, a half away from zero."""
    s = q * Fraction(10) ** n
    r = math.floor(abs(s) + Fraction(1, 2))
    return (r if s >= 0 else -r) / Fraction(10) ** n


def _rel(op, a, b):
    """Does op hold between Vals a and b? == on the printed precision: True when the intervals meet, False when they
    do not. The others at the printed values: True when op holds for every value of a.pt and of b.pt (they are wider
    than one value only by outward rounding), False when for none, None in between."""
    if op == "==":
        a, b = a.iv, b.iv
        return not (a[1] < b[0] or b[1] < a[0])
    a, b = a.pt, b.pt
    if op == "<":
        return True if a[1] < b[0] else False if a[0] >= b[1] else None
    if op == ">":
        return True if a[0] > b[1] else False if a[1] <= b[0] else None
    if op == "<=":
        return True if a[1] <= b[0] else False if a[0] > b[1] else None
    if op == ">=":
        return True if a[0] >= b[1] else False if a[1] < b[0] else None
    raise Bad("an op other than ==, <, >, <= and >=")


_CMP = {ast.Eq: "==", ast.Lt: "<", ast.Gt: ">", ast.LtE: "<=", ast.GtE: ">="}


def _call(name, args):
    if name == "len":
        if len(args) != 1 or not isinstance(args[0], list):
            raise Bad("len of something other than one list")
        n = Fraction(len(args[0]))
        return n, n
    if name in ("min", "max", "sum"):
        if len(args) == 1 and isinstance(args[0], list):
            vals = args[0]
        else:
            vals = args if name != "sum" else []
        if not vals or not all(isinstance(v, tuple) for v in vals):
            raise Bad(f"{name} of something other than numbers")
        if name == "sum":
            return sum(v[0] for v in vals), sum(v[1] for v in vals)
        g = min if name == "min" else max
        return g(v[0] for v in vals), g(v[1] for v in vals)
    args = [_one(a) for a in args]
    if name == "round":
        if len(args) not in (1, 2):
            raise Bad("round with other than one or two arguments")
        n = 0
        if len(args) == 2:
            if args[1][0] != args[1][1] or args[1][0].denominator != 1 or abs(args[1][0]) > 15:
                raise Bad("round to a number of places that is not an exact integer up to 15")
            n = int(args[1][0])
        return _round(args[0][0], n), _round(args[0][1], n)
    if len(args) != 1:
        raise Bad(f"{name} with other than one argument")
    lo, hi = args[0]
    if name == "abs":
        return (Fraction(0) if lo <= 0 <= hi else min(abs(lo), abs(hi))), max(abs(lo), abs(hi))
    if name == "sqrt":
        if lo < 0:
            raise Bad("sqrt of a value that can be negative")
        r = _outward(math.sqrt(float(lo)), math.sqrt(float(hi)))
        return max(r[0], Fraction(0)), r[1]
    if name == "log":
        if lo <= 0:
            raise Bad("log of a value that can be 0 or less")
        return _outward(math.log(float(lo)), math.log(float(hi)))
    return _outward(math.exp(float(lo)), math.exp(float(hi)))


def _binop(op, a, b):
    if isinstance(op, ast.Add):
        return _size((a[0] + b[0], a[1] + b[1]))
    if isinstance(op, ast.Sub):
        return _size((a[0] - b[1], a[1] - b[0]))
    if isinstance(op, ast.Mult):
        return _size(_corners(lambda x, y: x * y, a, b))
    if isinstance(op, ast.Div):
        if b[0] <= 0 <= b[1]:
            raise Bad("a divisor that can be 0")
        return _size(_corners(lambda x, y: x / y, a, b))
    if isinstance(op, ast.Pow):
        return _size(_pow(a, b))
    raise Bad("an operator other than + - * / and **")


def _side(args, k):
    """The iv (k == "iv") or pt intervals of a call's arguments, a list argument as a list."""
    return [[getattr(x, k) for x in a] if isinstance(a, list) else getattr(a, k) for a in args]


def _ev(node, src, lits):
    """The Val (or list of Vals) node stands for; the text of every number literal goes to lits."""
    if isinstance(node, ast.Expression):
        return _ev(node.body, src, lits)
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        text = ast.get_source_segment(src, node) or ""
        lits.append(text)
        return _number(text)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        a = _one(_ev(node.operand, src, lits))
        return Val(_neg(a.iv), _neg(a.pt)) if isinstance(node.op, ast.USub) else a
    if isinstance(node, ast.BinOp):
        a, b = _one(_ev(node.left, src, lits)), _one(_ev(node.right, src, lits))
        return Val(_binop(node.op, a.iv, b.iv), _binop(node.op, a.pt, b.pt))
    if isinstance(node, (ast.List, ast.Tuple)):
        return [_one(_ev(e, src, lits)) for e in node.elts]
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in FUNCS
            and not node.keywords):
        args = [_ev(a, src, lits) for a in node.args]
        return Val(_size(_call(node.func.id, _side(args, "iv"))), _size(_call(node.func.id, _side(args, "pt"))))
    if isinstance(node, ast.Compare) and all(type(o) in _CMP for o in node.ops):
        vals = [_one(_ev(node.left, src, lits))] + [_one(_ev(c, src, lits)) for c in node.comparators]
        holds = [_rel(_CMP[type(o)], vals[i], vals[i + 1]) for i, o in enumerate(node.ops)]
        if None in holds:
            raise Bad("a comparison the evaluator cannot decide")
        z = Fraction(1 if all(holds) else 0)
        return Val((z, z), (z, z))
    raise Bad("an expression other than arithmetic over numbers")


def evaluate(expr):
    """(Val or list of Vals, the text of every number literal) for one expression."""
    if not isinstance(expr, str) or not expr.strip():
        raise Bad("an expr that is not a string")
    if len(expr) > MAX_EXPR or not expr.isascii():
        raise Bad("an expr too long or with a character outside ASCII")
    src = expr.strip()
    try:
        tree = ast.parse(src, mode="eval")
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        raise Bad("an expr that is not an expression") from None
    if sum(1 for _ in ast.walk(tree)) > MAX_NODES:
        raise Bad("an expr with too many parts")
    lits = []
    return _ev(tree, src, lits), lits


def _unprinted(texts, W, constants, measured):
    """The numbers among these texts that pass no rule: printed, or one of measured (the values of the figures the
    claim cites), or (with constants) one of CONSTANTS or an exact power of ten (10, 1000, 1e9, 1e-3)."""
    bad = []
    for t in texts:
        if constants and (re.fullmatch(r"10*|1[eE][-+]?[0-9]{1,3}", t)
                          or (re.fullmatch(r"[0-9]+", t) and int(t) in CONSTANTS)):
            continue
        nums = prose_rules.numbers(t)
        if len(nums) != 1 or W.where(nums[0], measured) is None:
            bad.append(t)
    return bad


def _show(r):
    """An interval as the worklist shows it, to six significant digits: one value, or the range (through Decimal for a
    value past a float's range)."""
    def f(q):
        try:
            return format(float(q), ".6g")
        except OverflowError:
            with decimal.localcontext() as ctx:
                ctx.prec = 6
                return format(decimal.Decimal(q.numerator) / decimal.Decimal(q.denominator), ".6g")
    lo, hi = f(r[0]), f(r[1])
    return lo if lo == hi else f"{lo} to {hi}"


def verdict(c, W):
    """The record of one claim: {"verdict": ...} and what the worklist shows for it."""
    try:
        if not isinstance(c, dict):
            raise Bad("a claim that is not an object")
        if c.get("expect", "match") not in ("match", "mismatch"):
            raise Bad("an expect other than match and mismatch")
        many = isinstance(c.get("stated"), list)
        stated = c["stated"] if many else [c.get("stated")]
        exprs = c.get("expr") if isinstance(c.get("expr"), list) else [c.get("expr")]
        if not stated or len(stated) > MAX_VALUES or len(exprs) > MAX_VALUES:
            raise Bad("a claim with no stated value, or more than 50")
        vals, lits = [], []
        for e in exprs:
            v, ls = evaluate(e)
            lits += ls
            vals += v if many and not isinstance(c["expr"], list) and isinstance(v, list) else [v]
        if len(vals) != len(stated) or any(isinstance(v, list) for v in vals):
            raise Bad("recomputed and stated values that differ in number")
        ops = c.get("op", "==")
        ops = ops if isinstance(ops, list) else [ops] * len(stated)
        if len(ops) != len(stated) or not all(isinstance(o, str) and o in OPS for o in ops):
            raise Bad("an op other than ==, <, >, <= and >=, or not one per stated value")
        st = [_stated(s) for s in stated]
    except Bad as e:
        return {"verdict": "ERROR", "why": str(e)}
    except (ArithmeticError, ValueError, RecursionError, MemoryError):
        return {"verdict": "ERROR", "why": "arithmetic past the evaluator's range"}
    wh = c.get("where")
    measured = W.cited(" ".join(x for x in (wh if isinstance(wh, list) else [wh]) if isinstance(x, str)))
    unprinted = list(dict.fromkeys(_unprinted(lits, W, True, measured) + _unprinted([t for _, t in st], W, False,
                                                                                    measured)))
    if unprinted:
        return {"verdict": "UNPRINTED", "numbers": unprinted[:20]}
    holds = [_rel(o, v, s) for o, v, (s, _) in zip(ops, vals, st)]
    if None in holds:
        return {"verdict": "ERROR", "why": "a comparison the evaluator cannot decide"}
    if c.get("expect", "match") == "mismatch":
        tag = "PAPER" if False in holds else "STALE"
    else:
        tag = "DIFF" if False in holds else "OK"
    if tag == "OK":
        return {"verdict": "OK"}
    return {"verdict": tag, "expr": exprs, "op": ops,
            "gives": [_show(v.iv if o == "==" else v.pt) for o, v in zip(ops, vals)], "prints": [t for _, t in st]}


def _records(P, W):
    """(report lines, failed, records) for the claims in P/agent/claims.json."""
    cf = P / "agent/claims.json"
    if not cf.exists():
        return ["- none (no `agent/claims.json`)"], False, []
    try:
        claims = agent_data.load_json_spelled(cf.read_text())
    except agent_data.AmbiguousJSON as e:
        return [f"- FAIL; `agent/claims.json`: {e.reason}"], True, []
    except (ValueError, RecursionError, OSError, UnicodeDecodeError):
        return ["- FAIL; `agent/claims.json` is not readable JSON"], True, []
    if not isinstance(claims, list):
        return ["- FAIL; `agent/claims.json` is not a list of claims"], True, []
    if not claims:
        return ["- none (`agent/claims.json` lists no claims)"], False, []
    if W is None:
        return ["- FAIL; claims: the paper's numbers could not be read, so no claim is checked"], True, []
    recs = [verdict(c, W) for c in claims]
    bad = sum(r["verdict"] in FAILING for r in recs)
    if not bad:
        return [f"- claims: {len(recs)} checked; OK"], False, recs
    return [f"- FAIL; claims: {len(recs)} checked, {bad} {'does' if bad == 1 else 'do'} not check"], True, recs


def check(P, W):
    """(report lines, failed) for section 4 of the paper folder P, with W the prose_rules.Witness section 6 reads
    numbers through (None when it could not be built: then no claim passes). Writes check/claim_verdicts.json on
    every run, so the worklist never shows an earlier run's verdicts."""
    lines, failed, recs = _records(P, W)
    fd = owned.folder(P / "check")
    ok = False
    if fd is not None:
        try:
            ok = owned.write_text(fd, SIDECAR, json.dumps({"version": 1, "claims": recs}, indent=1,
                                                          ensure_ascii=False))
        finally:
            os.close(fd)
    if not ok:
        lines, failed = lines + [f"- FAIL; `check/{SIDECAR}` could not be written"], True
    return lines, failed

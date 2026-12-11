"""Section 4 of the validation report: the arithmetic the agent re-checks, listed in agent/claims.json.

A claim is {"claim", "where", "expr", "stated", "op"?, "expect"?}. expr is the agent's own arithmetic over numbers the
paper prints, recomputed here (an AST walk over + - * / **, a list, a comparison and the functions in FUNCS; no
eval); stated is the value the paper prints for it; op (==, <, >, <=, >=; == by default) is the relation the claim
states between them. A claim may state several values: stated is then a list, paired with a list of expressions or
one expression giving a list, and op is one relation or one per value.

Every number in expr and every stated value passes the numbers rule of section 6, through the same
prose_rules.Witness: printed in the PDF's text, or a value code measured in a figure that the claim's where cites
("Figure 3", "Fig. 3b": prose_rules.cited_figures); a value measured in another figure is not one. A number in expr
may also be one of CONSTANTS or a power of ten (10, 1000, 0.01, 1e9), by its value however it is written (60.0 is
60), which convert a printed spelling inside expr (61.7/100 for 61.7%, 43.9*1000 for 43.9K, 1 + 40/100 for +40%);
one the paper prints is a number like any other, and one it does not print is exact. A number the paper prints in
scientific notation is written in expr as its mantissa times a power of ten (3.3*1e9 for 3.3 × 10^9). Any other
number written in e-notation in expr (3.3e9, 0e5) is ERROR. A stated value may be written in e-notation only as a
number the paper prints in scientific notation, with the same exponent, and a mantissa other than zero; any other is
ERROR. A value code measured in a figure decides no claim: a claim with a number that only a measurement witnesses is UNDECIDED. In a claim with expect "mismatch" every
number is printed: a measured value is no witness there, since PAPER says the printed values disagree.

How exact a number is comes from how the paper prints it; the claim's writing only chooses among the paper's own
printings of a stated value. A number printed with a decimal point stands for every value that rounds to it, half a
unit of its last digit either side (trailing zeros count: 0.50 is 0.495 to 0.505; in scientific notation the
mantissa's digits set it, so 3.3 × 10^9 is 3.25e9 to 3.35e9), and one printed as an integer, or with an integer
mantissa (10^2, 3 × 10^9), is exact. A number in expr the paper prints more than one way takes its coarsest printing
(0.75 and 0.750: 0.745 to 0.755; 1 and 1.000: 0.9995 to 1.0005). A stated value the paper prints as the claim writes
it is judged at that printing (34.50, printed as 34.5 and 34.50: 34.495 to 34.505; 34, printed as 34 and 34.0:
exactly 34); one written with fewer digits than any printing takes the coarsest printing (34 where the paper prints
only 34.0: 33.95 to 34.05). A number the claim writes with more digits than the paper prints (0.750 where it prints
only 0.75) is not printed. The arithmetic is exact over fractions; sqrt, log,
exp and a power whose exponent is not an exact integer round outward: the argument's bounds outward to floats first,
then the result one float outward. A tol key is not read.

== against a stated value holds when every value the expression takes, over every value its printed numbers stand
for, prints as the stated value at the precision it is judged at above (lies within half a unit of that last
digit, a half either way); it does not hold when none does; a range between, one that crosses a rounding
boundary, is UNDECIDED. A stated value printed as an
integer is exact, so only arithmetic that gives exactly it, or round() of a value that rounds to it, holds.
== inside expr holds between two exact equal values and fails between two that cannot meet; anything else is
ERROR. <, >, <= and >= are decided at the printed values themselves, with no precision either side: 7.5 < 7.5 does
not hold, and neither does 1.44 < 1.4. A comparison the outward rounding of a function leaves undecided is ERROR.

Verdicts: OK, the stated relation holds; DIFF, it does not. A claim with expect "mismatch" is one where the printed
values disagree (a total that is not the sum of its printed rows): each verdict under the reading that makes it
hardest to reach, PAPER when the relation does not hold for some stated value over its printing's whole rounding
interval, half a unit of its last printed digit either side, an integer's included (41/97*100 against a printed 42
is not PAPER, against 43 it is), STALE when it holds for all at the precision above, UNDECIDED in between. UNDECIDED when a measured value or a range across a rounding boundary
leaves it open, UNPRINTED when a number in the claim passes no rule above, ERROR when the claim cannot be evaluated.
DIFF, STALE, UNDECIDED, UNPRINTED and ERROR fail the run.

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
MAX_CLAIMS = 200        # claims in agent/claims.json
MAX_FILE = 256 * 1024   # bytes of agent/claims.json
# distinct numbers in agent/claims.json: each is looked up in the PDF's text once, and one in scientific notation
# costs a search of the whole text, about a millisecond on a long paper
MAX_NUMBERS = 4000
NONE_MEASURED = prose_rules.MeasuredSet([], ())
SIDECAR = "claim_verdicts.json"
VERDICTS = ("OK", "DIFF", "PAPER", "STALE", "UNDECIDED", "UNPRINTED", "ERROR")
FAILING = ("DIFF", "STALE", "UNDECIDED", "UNPRINTED", "ERROR")
# why a claim is UNDECIDED: fixed harness text
MEASURED_ONLY = "a value only a figure measurement witnesses"
ACROSS = "a range that prints as the stated value only in part"
ROUNDING = "a difference the rounding of the printed value may account for"
# a number as a claim writes it: digits, then a fraction, then an exponent, the last two optional
_LIT = re.compile(r"(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([-+]?[0-9]{1,3}))?")


class Bad(ValueError):
    """A claim that cannot be evaluated. The reason is fixed harness text, never the claim's own."""


class TooMany(Exception):
    """agent/claims.json holds more than MAX_NUMBERS distinct numbers: the file fails, no claim is checked."""


class Val:
    """A value two ways: iv, the interval its numbers' printed precision allows (what == reads), and pt, the value at
    the numbers as printed (what <, >, <= and >= read), an interval only as wide as outward rounding makes it."""
    __slots__ = ("iv", "pt")

    def __init__(self, iv, pt):
        self.iv, self.pt = iv, pt


def _parts(text):
    """(value, decimal places, exponent) of a number written as text: digits, then a fraction, then an exponent."""
    m = _LIT.fullmatch(text)
    if not m:
        raise Bad("a number written other than as digits, a point and an exponent")
    whole, frac, exp = m.group(1), m.group(2) or "", int(m.group(3) or 0)
    if abs(exp) > MAX_EXP10 or len(text) > 40:
        raise Bad("a number too long or with too large an exponent")
    return int(whole + frac) * Fraction(10) ** (exp - len(frac)), len(frac), exp


def _around(v, places, exp):
    """Every value that rounds to v at this many decimal places of a mantissa times 10**exp."""
    unit = Fraction(10) ** (exp - places)
    return v - unit / 2, v + unit / 2


def _neg(r):
    return -r[1], -r[0]


def _is_constant(t, v):
    """Whether expr's number t, of value v, is one of CONSTANTS or an exact power of ten (10, 1000, 0.001, 1e9,
    1e-3): by its value, so 60 and 60.0 are the same constant; in e-notation only as 1eN."""
    if re.fullmatch(r"1[eE][-+]?[0-9]{1,3}", t):
        return True
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", t) or v <= 0:
        return v == 0 and bool(re.fullmatch(r"0(?:\.0+)?", t))
    n, d = v.numerator, v.denominator
    return v in CONSTANTS or (d == 1 and re.fullmatch(r"10*", str(n)) is not None) or (
        n == 1 and re.fullmatch(r"10*", str(d)) is not None)


def _plain_text(v):
    """A constant's value as the paper would print it plainly: 60, 1000, 0.001."""
    return str(v.numerator) if v.denominator == 1 else format(decimal.Decimal(v.numerator) / v.denominator, "f")


_SCI_FACTORS = (re.compile(r"[0-9]+(?:\.[0-9]+)?"), re.compile(r"1[eE][-+]?[0-9]{1,3}"))


def _sci_product(node, src):
    """"3.3*1e9" when node is a plain number times a power of ten written 1eN, which is how expr writes a number the
    paper prints in scientific notation (3.3 × 10^9); else None."""
    if not (isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mult)):
        return None
    sides = [ast.get_source_segment(src, x) or "" if isinstance(x, ast.Constant) and type(x.value) in (int, float)
             else "" for x in (node.left, node.right)]
    return "*".join(sides) if all(p.fullmatch(t) for p, t in zip(_SCI_FACTORS, sides)) else None


def _sci_text(core):
    """"3.3e9" for "3.3*1e9": the number a product of _sci_product writes."""
    mant, _, power = core.partition("*")
    return f"{mant}e{int(power[2:])}"


def _literal(text, W, measured, constants, stated=False):
    """(Val, how) for one number as the claim writes it (with its sign, for a stated value). how: "printed",
    "measured" (only a figure measurement witnesses it) or None (it passes no rule). The Val of a number that is not
    printed reads the claim's own digits, only so the expression can still be evaluated for its ERROR. A product
    from _sci_product is one number in scientific notation when the paper prints it so, with its mantissa's printed
    places; otherwise its two factors are read on their own."""
    if "*" in text:
        val, how = _literal_one(_sci_text(text), W, measured, False, sci=True)
        if how is not None:
            return val, how
        (m, h), (p, _) = _literal(text.partition("*")[0], W, measured, constants), _literal(
            text.partition("*")[2], W, measured, True)
        return Val(_binop(ast.Mult(), m.iv, p.iv), _binop(ast.Mult(), m.pt, p.pt)), h
    return _literal_one(text, W, measured, constants, stated=stated)


def _literal_one(text, W, measured, constants, sci=False, stated=False):
    neg, core = text.startswith("-"), text.lstrip("-")
    v, places, exp = _parts(core)
    v = -v if neg else v
    if constants and not neg and _is_constant(core, v):
        # a constant is an operand like any other: printed, in any spelling, it takes its coarsest printing's width;
        # the list only makes one the paper does not print exact rather than unprinted
        printed = W.places_of(prose_rules.numbers(_plain_text(v))[0])
        coarse = [k for k in printed if k > 0]
        return Val(_around(v, min(coarse), 0) if coarse else (v, v), (v, v)), "printed"
    stated_sci = "e" in core.lower() and not sci
    if stated_sci and constants:
        raise Bad("a number in e-notation other than a power of ten in expr")
    if stated_sci and v == 0:
        raise Bad("a stated value in e-notation with a zero mantissa")
    own = (v, v) if not places else _around(v, places, exp)
    nums = prose_rules.numbers(text)
    if stated_sci:
        # a stated value in e-notation is the paper's own printing of it in scientific notation (_sci_mantissas, on
        # the validator's reading of the PDF), never a figure measurement, or it is refused
        printed = W.places_of(nums[0]) if len(nums) == 1 else set()
        if not printed or places > max(printed):
            raise Bad("a stated value in e-notation the paper does not print in scientific notation")
    else:
        w = W.where(nums[0], measured) if len(nums) == 1 else None
        if w == "chart":
            return Val((v, v), (v, v)), "measured"
        printed = W.places_of(nums[0]) if w is not None else set()
        if not printed or places > max(printed):
            return Val(own, (v, v)), None
    if stated and places in printed:
        # a stated value is judged at the precision it is written with when the paper prints it so: a decimal at its
        # own last digit (34.50 printed as 34.5 and 34.50 is 34.495 to 34.505), an integer or an integer mantissa
        # exactly
        return Val(_around(v, places, exp) if places else (v, v), (v, v)), "printed"
    coarse = [k for k in printed if k > 0]
    return Val(_around(v, min(coarse), exp) if coarse else (v, v), (v, v)), "printed"


def _rounding(iv, text):
    """The whole rounding interval of a stated value's printing: its interval iv when that is a range, else half a
    unit of its last printed digit either side (42 is 41.5 to 42.5, 1e2 is 50 to 150)."""
    if iv[0] != iv[1]:
        return iv
    _, places, exp = _parts(text.lstrip("-"))
    return _around(iv[0], places, exp)


def _stated_text(s):
    """The spelling of a stated value, a JSON number kept as the file spells it."""
    if not isinstance(s, agent_data.Spelled):
        raise Bad("a stated value that is not a JSON number")
    return s.text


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


def _down(q):
    """The largest float at or below the fraction q (float() rounds to the nearest, which may be above it)."""
    f = float(q)
    return f if Fraction(f) <= q else math.nextafter(f, -math.inf)


def _up(q):
    """The smallest float at or above the fraction q."""
    f = float(q)
    return f if Fraction(f) >= q else math.nextafter(f, math.inf)


def _rising(f, lo, hi):
    """Bounds of an increasing function f over [lo, hi]: the argument's bounds rounded outward to floats first, then
    f's results moved one float outward for f's own rounding (sqrt, log and exp are within a float of the true
    value). log(1 + 1e-15) needs the first: float(1 + 1e-15) is above it, and its log is 11% too large."""
    return _outward(f(_down(lo)), f(_up(hi)))


def _corners(f, a, b):
    vals = [f(x, y) for x in a for y in b]
    return min(vals), max(vals)


def _pow(a, b):
    if b[0] == b[1] and b[0].denominator == 1:
        n = int(b[0])
        bits = max(max(x.numerator.bit_length(), x.denominator.bit_length()) for x in a)
        # before the power is worked out: 3 ** 10 ** 9 would take minutes and gigabytes before _size saw it
        if abs(n) * max(bits, 1) > MAX_BITS:
            raise Bad("a power past the size limit")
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
    # the box rounded outward to floats, so its corners hold every value of a and b; then pow's own rounding
    return _outward(*_corners(lambda x, y: x ** y, (_down(a[0]), _up(a[1])), (_down(b[0]), _up(b[1]))))


def _round(q, n):
    """q rounded to n decimal places, a half away from zero."""
    s = q * Fraction(10) ** n
    r = math.floor(abs(s) + Fraction(1, 2))
    return (r if s >= 0 else -r) / Fraction(10) ** n


def _equals(e, s):
    """== between an expression's interval e and a stated value's printed interval s (one value when printed as an
    integer, else half a unit of its last printed digit either side): True when all of e lies in s, so every value
    the expression takes prints as the stated value, False when none of it does, None when e reaches past an end of
    s. A value exactly half a unit away counts as printing as the stated value, since papers round a half either way;
    the intervals are closed for the same reason (a printed 1.4 stands for 1.35 to 1.45)."""
    if s[0] <= e[0] and e[1] <= s[1]:
        return True
    if e[1] < s[0] or e[0] > s[1]:
        return False
    return None


def _rel(op, a, b):
    """Does op hold between Vals a and b (two values inside expr)? ==: True when both are one exact value, the same,
    False when their printed precision keeps them apart, None in between. The others at the printed values: True when
    op holds for every value of a.pt and of b.pt (they are wider than one value only by outward rounding), False when
    for none, None in between."""
    if op == "==":
        a, b = a.iv, b.iv
        if a[0] == a[1] == b[0] == b[1]:
            return True
        return False if a[1] < b[0] or b[1] < a[0] else None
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
        r = _rising(math.sqrt, lo, hi)
        return max(r[0], Fraction(0)), r[1]
    if name == "log":
        if lo <= 0:
            raise Bad("log of a value that can be 0 or less")
        return _rising(math.log, lo, hi)
    return _rising(math.exp, lo, hi)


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


def _ev(node, src, num):
    """The Val (or list of Vals) node stands for, with num(text) the Val of a number literal written as text."""
    if isinstance(node, ast.Expression):
        return _ev(node.body, src, num)
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        return num(ast.get_source_segment(src, node) or "")
    if (sci := _sci_product(node, src)) is not None:
        return num(sci)
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, (ast.USub, ast.UAdd)):
        a = _one(_ev(node.operand, src, num))
        return Val(_neg(a.iv), _neg(a.pt)) if isinstance(node.op, ast.USub) else a
    if isinstance(node, ast.BinOp):
        a, b = _one(_ev(node.left, src, num)), _one(_ev(node.right, src, num))
        return Val(_binop(node.op, a.iv, b.iv), _binop(node.op, a.pt, b.pt))
    if isinstance(node, (ast.List, ast.Tuple)):
        return [_one(_ev(e, src, num)) for e in node.elts]
    if (isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in FUNCS
            and not node.keywords):
        args = [_ev(a, src, num) for a in node.args]
        return Val(_size(_call(node.func.id, _side(args, "iv"))), _size(_call(node.func.id, _side(args, "pt"))))
    if isinstance(node, ast.Compare) and all(type(o) in _CMP for o in node.ops):
        vals = [_one(_ev(node.left, src, num))] + [_one(_ev(c, src, num)) for c in node.comparators]
        holds = [_rel(_CMP[type(o)], vals[i], vals[i + 1]) for i, o in enumerate(node.ops)]
        if None in holds:
            raise Bad("a comparison the evaluator cannot decide")
        z = Fraction(1 if all(holds) else 0)
        return Val((z, z), (z, z))
    raise Bad("an expression other than arithmetic over numbers")


def parse(expr):
    """(source, AST, the text of every number literal in order) of one expression."""
    if not isinstance(expr, str) or not expr.strip():
        raise Bad("an expr that is not a string")
    if len(expr) > MAX_EXPR or not expr.isascii():
        raise Bad("an expr too long or with a character outside ASCII")
    src = expr.strip()
    try:
        tree = ast.parse(src, mode="eval")
    except (SyntaxError, ValueError, RecursionError, MemoryError):
        raise Bad("an expr that is not an expression") from None
    nodes = list(ast.walk(tree))
    if len(nodes) > MAX_NODES:
        raise Bad("an expr with too many parts")
    sci = {n: t for n in nodes if (t := _sci_product(n, src)) is not None}
    inside = {id(x) for n in sci for x in (n.left, n.right)}
    lits = sorted([n for n in nodes if isinstance(n, ast.Constant) and type(n.value) in (int, float)
                   and id(n) not in inside] + list(sci), key=lambda n: (n.lineno, n.col_offset))
    return src, tree, [sci.get(n) or ast.get_source_segment(src, n) or "" for n in lits]


def evaluate(expr, num=None):
    """Val or list of Vals for one expression, with num(text) the Val of a literal (by default its own digits read
    as printed numbers: no witness behind them)."""
    src, tree, _ = parse(expr)
    if num is None:
        def num(t):
            v, places, exp = _parts(_sci_text(t) if "*" in t else t)
            return Val((v, v) if not places else _around(v, places, exp), (v, v))
    return _ev(tree, src, num)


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


def verdict(c, W, seen=None):
    """The record of one claim: {"verdict": ...} and what the worklist shows for it. seen: a dict that the claims of
    one file share, so each number is looked up once for each set of figures cited."""
    seen = {} if seen is None else seen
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
        parsed = [parse(e) for e in exprs]
        ops = c.get("op", "==")
        ops = ops if isinstance(ops, list) else [ops] * len(stated)
        st_texts = [_stated_text(s) for s in stated]
        wh = c.get("where")
        # PAPER says the printed values disagree, so a mismatch claim's numbers are all printed
        measured = NONE_MEASURED if c.get("expect", "match") == "mismatch" else W.cited(
            " ".join(x for x in (wh if isinstance(wh, list) else [wh]) if isinstance(x, str)))
        def look(t, stated):
            k = (t, stated, measured.key)   # the figures cited: the same number may be measured in one, not another
            if k not in seen:
                if len(seen) >= MAX_NUMBERS:
                    raise TooMany()
                seen[k] = _literal(t, W, measured, not stated, stated)   # constants in expr only
            return seen[k]

        table = {t: look(t, False) for _, _, ls in parsed for t in dict.fromkeys(ls)}
        st = [look(t, True) for t in st_texts]
        vals = []
        for src, tree, _ in parsed:
            v = _ev(tree, src, lambda t: table[t][0])
            vals += v if many and not isinstance(c["expr"], list) and isinstance(v, list) else [v]
        if len(vals) != len(stated) or any(isinstance(v, list) for v in vals):
            raise Bad("recomputed and stated values that differ in number")
        if len(ops) != len(stated) or not all(isinstance(o, str) and o in OPS for o in ops):
            raise Bad("an op other than ==, <, >, <= and >=, or not one per stated value")
    except Bad as e:
        return {"verdict": "ERROR", "why": str(e)}
    except (ArithmeticError, ValueError, RecursionError, MemoryError):
        return {"verdict": "ERROR", "why": "arithmetic past the evaluator's range"}
    lits = [t for _, _, ls in parsed for t in ls]
    how = [table[t][1] for t in lits] + [h for _, h in st]
    unprinted = list(dict.fromkeys([t for t in lits if table[t][1] is None]
                                   + [t for t, (_, h) in zip(st_texts, st) if h is None]))
    if unprinted:
        return {"verdict": "UNPRINTED", "numbers": unprinted[:20]}
    st = [(v, t) for (v, _), t in zip(st, st_texts)]
    mismatch = c.get("expect", "match") == "mismatch"
    if "measured" in how:
        # stage A writes work/charts, so a value measured there vouches for nothing a model wrote
        return {"verdict": "UNDECIDED", "why": MEASURED_ONLY, "expr": exprs, "op": ops,
                "gives": [_show(v.pt) for v in vals], "prints": [t for _, t in st]}
    holds = [_equals(v.iv, s.iv) if o == "==" else _rel(o, v, s) for o, v, (s, _) in zip(ops, vals, st)]
    if any(h is None and o != "==" for h, o in zip(holds, ops)):
        return {"verdict": "ERROR", "why": "a comparison the evaluator cannot decide"}
    why = ACROSS
    if mismatch:
        # each verdict under the reading that makes it hardest to reach: PAPER only when the relation fails over the
        # stated value's whole rounding interval (an integer is half a unit either side), STALE only when it holds at
        # the exact reading
        loose = [_equals(v.iv, r) if o == "==" else _rel(o, Val(v.iv, v.iv), Val(r, r))
                 for o, v, r in zip(ops, vals, (_rounding(s.iv, t) for s, t in st))]
        tag = "PAPER" if False in loose else "STALE" if all(h is True for h in holds) else "UNDECIDED"
        why = ACROSS if None in holds else ROUNDING
    else:
        tag = "DIFF" if False in holds else "UNDECIDED" if None in holds else "OK"
    if tag == "UNDECIDED":
        return {"verdict": tag, "why": why, "expr": exprs, "op": ops,
                "gives": [_show(v.iv if o == "==" else v.pt) for o, v in zip(ops, vals)], "prints": [t for _, t in st]}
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
        data = cf.read_bytes()
        if len(data) > MAX_FILE:
            return [f"- FAIL; `agent/claims.json` is over {MAX_FILE // 1024} KB"], True, []
        claims = agent_data.load_json_spelled(data.decode("utf-8"))
    except agent_data.AmbiguousJSON as e:
        return [f"- FAIL; `agent/claims.json`: {e.reason}"], True, []
    except (ValueError, RecursionError, OSError, UnicodeDecodeError):
        return ["- FAIL; `agent/claims.json` is not readable JSON"], True, []
    if not isinstance(claims, list):
        return ["- FAIL; `agent/claims.json` is not a list of claims"], True, []
    if not claims:
        return ["- none (`agent/claims.json` lists no claims)"], False, []
    if len(claims) > MAX_CLAIMS:
        return [f"- FAIL; `agent/claims.json` lists more than {MAX_CLAIMS} claims"], True, []
    if W is None:
        return ["- FAIL; claims: the paper's numbers could not be read, so no claim is checked"], True, []
    seen = {}
    try:
        recs = [verdict(c, W, seen) for c in claims]
    except TooMany:
        return [f"- FAIL; `agent/claims.json` holds more than {MAX_NUMBERS} distinct numbers"], True, []
    bad = sum(r["verdict"] in FAILING for r in recs)
    if not bad:
        return [f"- claims: {len(recs)} checked; OK"], False, recs
    lines = [f"- FAIL; claims: {len(recs)} checked, {bad} {'does' if bad == 1 else 'do'} not check"]
    und = [r["why"] for r in recs if r["verdict"] == "UNDECIDED"]
    if und:
        lines.append(f"- claims undecided: {len(und)} ({MEASURED_ONLY}: {und.count(MEASURED_ONLY)}; {ACROSS}: "
                     f"{und.count(ACROSS)}); a figure measurement decides no claim, and == holds only when the whole "
                     f"recomputed range prints as the stated value")
    return lines, True, recs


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

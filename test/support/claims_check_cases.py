"""Cases for test/claims-check.test.ts: claims_check's verdicts, the worklist's lines from check/claim_verdicts.json,
and the guards that no other check takes a number from claims.json. Prints JSON.
Usage: python3 claims_check_cases.py <harness dir> <scratch dir>

Every claim here is invented; PRINTED stands in for the text of a paper.
"""
import json, shutil
import os
import sys
import time
import types
from pathlib import Path

sys.path.insert(0, sys.argv[1])
sys.modules.setdefault("pymupdf", types.ModuleType("pymupdf"))
import agent_data  # noqa: E402
import claims_check  # noqa: E402
import cli  # noqa: E402
import prose_rules  # noqa: E402

D = Path(sys.argv[2])
PRINTED = ("Figure 1. Table 2. Accuracy 61.7 and 0.617, recall 43.9K of 43,900, 1.250 and 1.26 and 0.4 and 0.5, "
           "rows 100 and 200 and 300 and 301, a gain of 3.3e9, rate 2.5 and 7.5, sizes 30 10 40 41 50, scores 0.1 0.2 "
           "0.3 0.6 1.4 3 4 5 7 8, nothing at 0, a share of 1.44 and 99.6, a size of 1e2, a bound of 1e100, rates "
           "of 3.3e9, 3e9 and 3.34e9.")
P0 = D / "witness"
(P0 / "agent").mkdir(parents=True)
W = prose_rules.Witness(P0, {}, PRINTED)
# values code measured in three figures; a claim may draw on one only when its where cites that figure
W.figs = {"fig1": {"id": "fig1", "number": "1"}, "fig2": {"id": "fig2", "number": "2"},
          "figS1": {"id": "figS1", "number": "S1"}}
W.measured = {"fig1": [0.55], "fig2": [0.25], "figS1": [0.8]}
W.every = [v for vals in W.measured.values() for v in vals]


def claim(**c):
    """The verdict record of one claim, as claims_check reads it from a file."""
    return claims_check.verdict(agent_data.load_json_spelled(json.dumps(c)), W)


_SCI_PAGE = ("Table 1: a budget of 3.3 × 10^9 tokens, 3 × 10^6 steps, a rate of 2.5e-3 and a score of 45; 331 runs, "
             "a cap of 3.4 × 10^9, a floor of 0 × 10^300.")
W_SCI = prose_rules.Witness(P0, {}, _SCI_PAGE, sup_text=_SCI_PAGE)
W_ROUND = prose_rules.Witness(P0, {}, "Of 97 runs, 41 failed, 42% of them; an exponent of 1.25 on a base of 3 gives 4.")


def claim_in(w, **c):
    """The verdict record of one claim, read against the witness w."""
    return claims_check.verdict(agent_data.load_json_spelled(json.dumps(c)), w)


def raw(text):
    return claims_check.verdict(agent_data.load_json_spelled(text), W)


out = {"verdicts": {
    # precision comes from the printed digits: a decimal is everything that rounds to it, an integer in expr is exact
    "decimals add": claim(expr="0.2 + 0.4", stated=0.6),
    "percent converted": claim(expr="61.7/100", stated=0.617),
    "thousands converted": claim(expr="43.9*1000", stated=43900),
    "trailing zero kept": raw('{"expr": "1.26", "stated": 1.250}'),
    "trailing zero, within": raw('{"expr": "1.250", "stated": 1.25}'),
    "integers exact": claim(expr="30 + 10", stated=41),
    "integers exact, OK": claim(expr="30 + 10", stated=40),
    # the agent's tol is not read, either way
    "wide tol": claim(expr="30 + 10", stated=50, tol=20),
    "zero tol on rounding": claim(expr="0.1 + 0.2", stated=0.3, tol=0, expect="mismatch"),
    "printed values disagree": claim(expr="100 + 200", stated=301, expect="mismatch"),
    "stale": claim(expr="100 + 200", stated=300, expect="mismatch"),
    "less than": claim(expr="2.5", stated=7.5, op="<"),
    "less than, false": claim(expr="7.5", stated=2.5, op="<"),
    "several": claim(expr=["61.7/100", "100 + 200"], stated=[0.617, 300]),
    "one expr, several values": claim(expr="[61.7/100, 7.5]", stated=[0.617, 7.5], op=["==", ">="]),
    "op count": claim(expr=["0.1", "0.2"], stated=[0.1, 0.2], op=["=="]),
    # a bare power of ten in expr is exact; any other e-notation number is refused, in expr and stated
    "power of ten exact": claim(expr="3 * 1e9 / 1e8", stated=30),
    "e-notation decimal": raw('{"expr": "3.3e9", "stated": 3.3e9}'),
    "zero mantissa in expr": claim(where="Figure 1", expr="0e300 + 7.5", stated=45),
    "zero mantissa stated": raw('{"expr": "0", "stated": 0e5}'),
    "stated e-notation against a measured value": raw('{"where": "Figure 1", "expr": "0.55", "stated": 1e2}'),
    "stated e-notation not printed so, against a measured value": raw('{"where": "Figure 1", "expr": "0.55", "stated": 5e-1}'),
    # exact fractions: a sum of integers equals its printed total exactly
    "exact comparison": claim(expr="(100 + 200 == 300) * (30 + 10 == 40)", stated=1),
    # == inside expr holds between exact equal values only; two that may differ leave it undecided
    "== inside expr, inexact": claim(expr="0.5 == 0.5", stated=1),
    # <, >, <= and >= at the printed values; outward rounding can leave one undecided, which is ERROR
    "comparison undecided": claim(expr="sqrt(2) ** 2 >= 2", stated=1),
    "stated comparison undecided": claim(expr="sqrt(2) ** 2", stated=2, op=">="),
    # false relations: an integer is exact, a stated one too, and an inequality reads no precision either side
    "false: 0.4 == 0": claim(expr="0.4", stated=0),
    "false: 0.5 == 1": claim(expr="0.5", stated=1),
    "false: 0.4*3 == 1": claim(expr="0.4*3", stated=1),
    "false: 99.6 == 100": claim(expr="99.6", stated=100),
    "false: 1.44 < 1.4": claim(expr="1.44", stated=1.4, op="<"),
    "false: 7.5 < 7.5": claim(expr="7.5", stated=7.5, op="<"),
    "false: 7.5 > 7.5 inside expr": claim(expr="7.5 > 7.5", stated=1),
    "true: 1.44 > 1.4": claim(expr="1.44", stated=1.4, op=">"),
    "true: 7.5 <= 7.5": claim(expr="7.5", stated=7.5, op="<="),
    # a printed 3.3 × 10^9 is written as its mantissa times a power of ten
    "mantissa times a power of ten": claim_in(W_SCI, expr="3.3*1e9 > 45", stated=1),
    # PAPER when any stated value disagrees, not only when all do
    "mismatch, one of two disagrees": claim(expr=["0.3", "0.6"], stated=[0.3, 1.4], expect="mismatch"),

    # round: a half away from zero (Python's round would give 2 and -2)
    "round half up": claim(expr="round(5/2)", stated=3),
    "round half down": claim(expr="-round(-5/2)", stated=3),
    "round places": claim(expr="round(0.617, 1)", stated=0.6),
    # the README's and the worklist's examples: a value the paper prints rounded is compared through round()
    "printed rounded, percentage": claim_in(W_ROUND, expr="round(41/97*100)", stated=42),
    "printed rounded, percentage without round": claim_in(W_ROUND, expr="41/97*100", stated=42),
    "printed rounded, power": claim_in(W_ROUND, expr="round(3**1.25)", stated=4),
    "printed rounded, power without round": claim_in(W_ROUND, expr="3**1.25", stated=4),
    "functions": claim(expr="max([1, 2]) + min(3, 4) + abs(-1) + sum([1, 1]) + len([1, 2])", stated=10),
    "sqrt": claim(expr="sqrt(2)", stated=1.4),
    "non-integer power": claim(expr="2 ** 0.5", stated=1.44, op="<"),
    "exp and log": claim(expr="round(log(exp(1)))", stated=1),
    # outward rounding: the argument's bounds go outward to floats before the function, the result one float after.
    # float(1 + 1e-15) is above 1 + 1e-15, and its log is 11% too large; sqrt(2) rounds above the root, so its square
    # misses 2 unless the result steps outward; 1e300 ** (1/3) is 1e100 exactly, so >= cannot be decided either way
    "log of a value near 1": claim(expr="log(1 + 1e-15) * 1e15", stated=1.4, op="<"),
    "square of a root": claim(expr="sqrt(2) ** 2", stated=2),
    "cube root, at its bound": claim(expr="1e300 ** (1/3) >= 1e100", stated=1),
    # a value code measured in a figure is known only when where cites that figure, and then decides nothing
    "stated measured": claim(where="Figure 1", expr="0.5", stated=0.55),
    "measured, no figure cited": claim(where="Table 2", expr="0.5", stated=0.55),
    "measured, no where": claim(expr="0.5", stated=0.55),
    # 25% written as a fraction outside expr: a figure that measures 0.25 is a witness only when where cites it
    "fraction, cited figure lacks it": claim(where="Figure 1", expr="10 / 40", stated=0.25),
    "fraction, cited figure measures it": claim(where="Fig. 2b (measured)", expr="10 / 40", stated=0.25),
    "fraction, cited among others": claim(where=["Table 2", "Figs. 1 and 2"], expr="10 / 40", stated=0.25),
    "measured in expr, cited": claim(where="Figure S1 caption", expr="0.8 * 1", stated=0.8),
    "measured in expr, not cited": claim(where="Figure 2", expr="0.8 * 1", stated=0.8),
    # the third of three cited figures, after ", and", is cited too
    "third figure cited": claim(where="Figs. 1, 2, and S1", expr="0.8 * 1", stated=0.8),
    # Supplementary Figure 1 is figure S1, so its 0.8 counts; Figure 1's 0.55 does not
    "supplementary figure": claim(where="Supplementary Figure 1", expr="0.8 * 1", stated=0.8),
    "supplementary figure, not the main one": claim(where="Supplementary Figure 1", expr="0.5", stated=0.55),
    **{f"supplementary marker: {w}": claim(where=w, expr="0.5", stated=0.55) for w in (
        "Suppl. Fig. 1", "Supp Fig 1", "SI Fig. 1", "Supplementary Information Fig. 1", "Supplementary Material, Figure 1",
        "Figure 1 of the Supplement", "Figure 1 in the SI")},
    "supplementary label with a hyphen": claim(where="Fig. S-1", expr="0.8 * 1", stated=0.8),
    # the numbers rule
    "constant": claim(expr="7 * 3600", stated=0.4, op=">"),
    "unprinted constant": claim(expr="8 * 86400", stated=0.4, op=">"),
    "unprinted integer": claim(expr="13 * 4", stated=0.4, op=">"),
    "decimal power of ten": claim(expr="61.7 * 0.01", stated=0.617),
    "exponent power of ten": claim(expr="61.7 * 1e-2", stated=0.617),
    "physical constant": claim(expr="299792458 * 0", stated=0.4, op="<"),
    "stated unprinted": claim(expr="61.7/100", stated=0.6170001),
    "mismatch with an unprinted number": claim(expr="100 + 199", stated=301, expect="mismatch"),
    # what cannot be evaluated is ERROR
    "list comprehension": claim(expr="sum([x for x in [0.1, 0.2]])", stated=0.3),
    "name": claim(expr="pi * 2", stated=7),
    "attribute": claim(expr="(1).real", stated=1),
    "floor division": claim(expr="7 // 2", stated=3),
    "underscore literal": claim(expr="1_000", stated=1),
    "hex literal": claim(expr="0x10", stated=1),
    "bare fraction": claim(expr=".5", stated=0.5),
    "trailing point": claim(expr="5.", stated=0.5),
    "complex": claim(expr="1j", stated=1),
    "huge exponent": claim(expr="1e400", stated=1),
    "divisor holding 0": claim(expr="1 / (0.1 - 0.1)", stated=1),
    "stated as text": raw('{"expr": "0.1", "stated": "0.1"}'),
    "stated true": raw('{"expr": "1", "stated": true}'),
    "unknown expect": claim(expr="0.1", stated=0.1, expect="maybe"),
    "not ASCII": claim(expr="0.1 + 0.1 ", stated=0.2),
    "too long": claim(expr="+".join(["0.1"] * 600), stated=60),
    "too many parts": claim(expr="+".join(["1"] * 250), stated=250),
    "power past the size limit": claim(expr="7 ** 5000", stated=1),
    "exp past a float": claim(expr="exp(1000)", stated=1),
}}

# a number the paper prints in scientific notation, written in expr as its mantissa times a power of ten: as exact as
# the mantissa's printing; a product the paper does not print is read as its two factors
out["scientific"] = {
    "mantissa with a decimal": claim_in(W_SCI, expr="3.3*1e9 / 1e9", stated=45),
    "integer mantissa": claim_in(W_SCI, expr="3*1e6 / 1e6", stated=45),
    "e-notation in the paper's text": claim_in(W_SCI, expr="2.5*1e-3 * 1000", stated=45),
    "factors read alone": claim_in(W_SCI, expr="2*1e3", stated=45),
    "a product the paper does not print": claim_in(W_SCI, expr="3.6*1e9 / 1e9", stated=45),
    "the mantissa alone": claim_in(W_SCI, expr="3.3 + 1", stated=45),
}
# a stated value in e-notation is a number the paper prints in scientific notation, as exact as its mantissa's
# printing; one it does not print so, one written more finely, and a zero mantissa even where the paper prints one,
# are refused
def raw_in(w, text):
    return claims_check.verdict(agent_data.load_json_spelled(text), w)


out["scientific"] |= {
    "stated as printed, within": raw_in(W_SCI, '{"expr": "331 * 1e7", "stated": 3.3e9}'),
    "stated as printed, outside": raw_in(W_SCI, '{"expr": "331 * 1e7", "stated": 3.4e9}'),
    "stated, integer mantissa": raw_in(W_SCI, '{"expr": "3*1e6", "stated": 3e6}'),
    "stated, not printed so": raw_in(W_SCI, '{"expr": "331 * 1e7", "stated": 3.5e9}'),
    "stated, another exponent": raw_in(W_SCI, '{"expr": "331 * 1e7", "stated": 33e8}'),
    "stated, finer than printed": raw_in(W_SCI, '{"expr": "331 * 1e7", "stated": 3.30e9}'),
    "stated, zero mantissa the paper prints": raw_in(W_SCI, '{"expr": "0", "stated": 0e300}'),
    "stated, e-notation in the paper's text": raw_in(W_SCI, '{"expr": "2.5*1e-3", "stated": 2.5e-3}'),
}
# a mantissa written with fewer digits than the paper prints takes the printing's precision: 2.5e4 where the paper
# prints 2.50 × 10^4 is 24950 to 25050, so 24997 prints as it and 24949 does not
_SCI_FEWER = "Table 3: a budget of 2.50 × 10^4 steps, over 24997 and 24949 runs."
W_SCI_FEWER = prose_rules.Witness(P0, {}, _SCI_FEWER, sup_text=_SCI_FEWER)
out["scientific"] |= {
    "stated with fewer mantissa digits, within": raw_in(W_SCI_FEWER, '{"expr": "24997", "stated": 2.5e4}'),
    "stated with fewer mantissa digits, outside": raw_in(W_SCI_FEWER, '{"expr": "24949", "stated": 2.5e4}'),
}

# == holds only when the whole recomputed range prints as the stated value: each of these takes a range wide enough
# to hold the stated value and much else, so none may be OK
W_B = prose_rules.Witness(P0, {}, "Rates 7.5 and 0.1 and 5, a total of 45 and of 100, a step of 2.5, levels 2 and 3, "
                                  "values 1.26 and 0.2 and 1.4.")
out["wide ranges"] = {
    "zero times a power": claim_in(W_B, expr="7.5 + (0.1 - 0.1)*1e9", stated=45),
    "ratio to a power": claim_in(W_B, expr="7.5*(0.1/0.1)**24", stated=45),
    "quotient": claim_in(W_B, expr="5/0.1", stated=100),
    "round of a half, 2": claim_in(W_B, expr="round(2.5)", stated=2),
    "round of a half, 3": claim_in(W_B, expr="round(2.5)", stated=3),
    # 1.26 + 0.2 is 1.405 to 1.515: it straddles the tie at 1.45, so some of it prints 1.4 and some 1.5
    "straddles a tie": claim_in(W_B, expr="1.26 + 0.2", stated=1.4),
    # 1.26 + 0.2 misses an exact 2 entirely
    "misses whole": claim_in(W_B, expr="1.26 + 0.2", stated=2),
}
# claims of one file share their lookups by number and figures cited: a number measured in Figure 1 is not measured
# for a claim that cites no figure
seen = {}
out["shared lookups"] = [claims_check.verdict(agent_data.load_json_spelled(json.dumps(c)), W, seen)["verdict"] for c in (
    {"where": "Figure 1", "expr": "0.5", "stated": 0.55}, {"expr": "0.5", "stated": 0.55})]

# how exact a number is comes from the paper's printing of it, not from the claim's spelling
W2 = prose_rules.Witness(P0, {}, "Values 0.33 and 1.000 over 3 runs, 0.750 and 0.7531, 2.5 and 2.50 and 2.54, a count of 17.4.")
W2.figs = {"fig3": {"id": "fig3", "number": "3"}}
W2.measured = {"fig3": [17.0]}
W2.every = [17.0]


def claim2(text):
    return claims_check.verdict(agent_data.load_json_spelled(text), W2)


out["precision"] = {
    # the paper prints 0.33: 0.330 is written more finely than it prints, so it is not printed as written
    "finer than printed": claim2('{"expr": "0.330*3", "stated": 1.000, "expect": "mismatch"}'),
    # 0.33*3 is 0.975 to 1.005 and the paper's 1.000 is 0.9995 to 1.0005, however the claim spells 1
    "as printed": claim2('{"expr": "0.33*3", "stated": 1.000, "expect": "mismatch"}'),
    "as printed, written 1": claim2('{"expr": "0.33*3", "stated": 1, "expect": "mismatch"}'),
    # the paper prints 0.750, so 0.75 is 0.7495 to 0.7505, not 0.745 to 0.755
    "precision from the paper": claim2('{"expr": "0.75", "stated": 0.7531}'),
    # printed as 2.5 and 2.50: the coarser, 2.45 to 2.55
    "coarsest printing": claim2('{"expr": "2.50", "stated": 2.54}'),
    # a value measured in a figure is never exact: 17 is 16.5 to 17.5
    "measured integer": claim2('{"where": "Figure 3", "expr": "17", "stated": 17.4}'),
    "measured, inequality": claim2('{"where": "Figure 3", "expr": "17", "stated": 17.4, "op": "<"}'),
    # PAPER says the printed values disagree, so a mismatch claim may not rest on a measured value
    "mismatch on a measured value": claim2('{"where": "Figure 3", "expr": "17", "stated": 17.4, '
                                           '"expect": "mismatch"}'),
}

# a stated value is judged at its own writing when the paper prints it so: a decimal at its last digit, an integer
# exactly; written with fewer digits than any printing, at the coarsest printing; with more, it is not printed.
# A number in expr keeps its coarsest printing
W_S = prose_rules.Witness(P0, {}, "Table 4: 34 layers, 34.5 and 34.50 points, 2.0 GB, 61 and 61.0 hours, 3 and 3.0 "
                                  "heads, 4 and 6 blocks, 11 and 33 units, 0.1 and 1.96 and 1.8 and 33.6 and 34.4. "
                                  "Table 5: 0 and 0.0, 1 and 1.0, 100 and 100.0, 0.4 and 0.5 and 99.6.")
out["stated precision"] = {
    # 34 printed only as 34: exactly 34, never 33.5 to 34.5
    "an integer printed only so": raw_in(W_S, '{"expr": "33.6", "stated": 34}'),
    # 61 printed as 61 and 61.0: written 61, exactly 61; written 61.0, 60.95 to 61.05. The 61.0 in expr is 60.95 to
    # 61.05 either way
    "an integer printed so and as a decimal": raw_in(W_S, '{"expr": "61.0", "stated": 61}'),
    "the same, written as the decimal": raw_in(W_S, '{"expr": "61.0", "stated": 61.0}'),
    # 34.5 printed as 34.5 and 34.50: written 34.50, 34.495 to 34.505; written 34.5, 34.45 to 34.55
    "a decimal written with the finer printing": raw_in(W_S, '{"expr": "34.50", "stated": 34.50}'),
    "a decimal written with the coarser printing": raw_in(W_S, '{"expr": "34.50", "stated": 34.5}'),
    # a range across a rounding boundary of the stated value's own precision: 34.4 to 34.6 against 34.45 to 34.55
    "a straddle at the stated precision": raw_in(W_S, '{"expr": "34.4 + 0.1", "stated": 34.5}'),
    # 2.0 printed only so: 2 is written with fewer digits, so 1.95 to 2.05, neither exact nor 1.5 to 2.5
    "fewer digits than printed, inside": raw_in(W_S, '{"expr": "1.96", "stated": 2}'),
    "fewer digits than printed, outside": raw_in(W_S, '{"expr": "1.8", "stated": 2}'),
    # 34 printed only so: 34.0 has a digit the paper does not print
    "more digits than printed": raw_in(W_S, '{"expr": "33.6", "stated": 34.0}'),
    # a number in expr printed as 3 and 3.0 keeps 2.95 to 3.05 however it is written: 3*11 is 32.45 to 33.55
    "an operand printed as an integer and a decimal": raw_in(W_S, '{"expr": "3 * 11", "stated": 33}'),
    # the worklist's fix for a range that a printed integer only partly holds: round()
    "a sum against an integer, undecided": raw_in(W_S, '{"expr": "3+3+3+3+11+11", "stated": 34}'),
    "a sum against an integer, through round()": raw_in(W_S, '{"expr": "round(3+3+3+3+11+11)", "stated": 34}'),
    # round 1's false relations, with each stated integer printed as an integer and as a decimal, so its own
    # writing decides: each fails
    **{f"false, printed both ways: {e} == {t}": raw_in(W_S, f'{{"expr": "{e}", "stated": {t}}}')
       for e, t in (("0.4", "0"), ("0.5", "1"), ("0.4*3", "1"), ("99.6", "100"))},
}

v = claims_check.evaluate("1e300 ** (1/3)")
out["cube root holds 1e100"] = [v.iv[0] <= 10 ** 100 <= v.iv[1], v.pt[0] <= 10 ** 100 <= v.pt[1]]
v = claims_check.evaluate("log(1 + 1e-15)")
out["log near 1 holds the true value"] = v.iv[0] <= claims_check.Fraction(999999999999999500, 10 ** 33) <= v.iv[1]

# the unit constants and powers of ten, against a paper that prints none of them: each passes in expr, and the
# integers and spellings beside them do not
WK = prose_rules.Witness(P0, {}, "A value of 1.4 and nothing else.")
ks = [str(k) for k in sorted(claims_check.CONSTANTS)] + ["10", "1000", "1e5", "1E-3", "1e300", "10.0", "60.0", "0.001"]
not_ks = ["3", "7", "20", "300", "1001", "2e3", "1.0e3", "0.002", "01", "1e1000"]
out["constants"] = {k: claims_check.verdict(agent_data.load_json_spelled(json.dumps(
    {"expr": f"1.4 + {k} - {k}", "stated": 1.4})), WK)["verdict"] for k in ks + not_ks}

# a constant is an operand like any other: one the paper prints, in any spelling, takes the width of its coarsest
# printing; the list only makes one it does not print exact. The record's gives is the interval expr computes
WK2 = prose_rules.Witness(P0, {}, "A span of 60.0 minutes, a total of 100.0 points, 12 and 12.0 months, 2.5 hours.")
out["printed constants"] = {e: claim_in(WK2, expr=e, stated=2.5).get("gives") for e in (
    "60", "60.0", "100", "1e2", "12", "24", "24.0", "1000")}

# the intervals expr computes, as exact fractions, with each number read as printed (0.4 is 0.35 to 0.45)
def interval(expr):
    try:
        v = claims_check.evaluate(expr)
    except claims_check.Bad:
        return "ERROR"
    return [str(v.iv[0]), str(v.iv[1])]


out["intervals"] = {e: interval(e) for e in (
    "abs(0.4 - 0.4)", "abs(0.4 - 0.6)", "abs(0.6 - 0.4)", "(0.4 - 0.4) ** 2", "(0.4 - 0.6) ** 2", "(0.4 - 0.4) ** 3",
    "max(0.4, 0.5)", "min(0.4, 0.5)", "max([0.4, 0.5])", "min([0.4, 0.5])", "sum([0.4, 0.5])", "len([0.4, 0.5])",
    "round(0.4, 15)", "round(0.4, -15)", "round(0.4, 16)", "round(0.4, -16)", "round(2.5)", "round(-2.5)",
    "1 / (0.4 - 0.41)", "1 / (0.5 - 0.4)", "1 / 0.4", "1 / (0 - 0.4)")}

# expect "mismatch": each verdict under the reading that makes it hardest to reach. PAPER only when the relation
# fails over the printed value's whole rounding interval, an integer's included; STALE only when it holds exactly
W_MIS = prose_rules.Witness(P0, {}, "Of 97 runs, 41 failed, 43% of them; 41 passed, 42% of them. Scores 7.44, 7.46 "
                                    "and 7.4; a batch of 1 × 10^2 items over 130 runs.",
                            sup_text="a batch of 1 × 10^2 items over 130 runs")
out["mismatch rounding"] = {
    "a percentage within the stated integer's rounding": claim_in(W_MIS, expr="41/97*100", stated=42, expect="mismatch"),
    "a percentage outside it": claim_in(W_MIS, expr="41/97*100", stated=43, expect="mismatch"),
    "through round(), stale": claim_in(W_MIS, expr="round(41/97*100)", stated=42, expect="mismatch"),
    "the same, expected to match": claim_in(W_MIS, expr="41/97*100", stated=42),
    "an inequality within rounding": claim_in(W_MIS, expr="7.44", stated=7.4, op="<", expect="mismatch"),
    "an inequality outside it": claim_in(W_MIS, expr="7.46", stated=7.4, op="<", expect="mismatch"),
    "an integer mantissa, within its rounding": raw_in(W_MIS, '{"expr": "130", "stated": 1e2, "expect": "mismatch"}'),
    # an integer mantissa is exact when the claim expects a match: 130 is not 1 × 10^2
    "an integer mantissa, expected to match": raw_in(W_MIS, '{"expr": "130", "stated": 1e2}'),
    "an integer mantissa, equal": raw_in(W_MIS, '{"expr": "100", "stated": 1e2}'),
}

# the scientific-notation index gives what a search of the text per number gives, overlapping printings and the
# lookbehinds included
_SCI_TEXTS = ["3.3 × 10^9 and 3.30×10^9", "10^2 × 10^3", "-2.5 × 10^-3, 2.5e-3 and -1.0e+4", "03.3 × 10^9, a3e4, 1.e5",
              "7.000 · 10 ^ { -2 }", "x10^3 and 5 x 10^05", "-10^5 and 10^-3", "0 × 10^300", "12.5e3 .5e3 1e9 10e3",
              "3 × 10^5 × 10^2", "- × 10^5, -.0e5 and -.00 × 10^-3"]
_SCI_NUMS = [n for t in ("3.3e9", "3e9", "-2.5e-3", "2.5e-3", "-1e4", "1e5", "1e3", "1e2", "-1e5", "1e-3", "7e-2",
                         "0e300", "12.5e3", "5e5", "10e3", "1e9", "3.3e5", "5e2") for n in prose_rules.numbers(t)
             if n.sci is not None] + [n for t in ("10^5", "-10^5", "10^-3", "-10^-3", "10^2", "10^3")
                                      for n in prose_rules.numbers(prose_rules._norm(t)) if n.sci is not None]
out["sci index"] = {"numbers": len(_SCI_NUMS), "agree": [
    t for t in _SCI_TEXTS for x in [prose_rules._norm(t)] for idx in [prose_rules.SciIndex(x, x)] for n in _SCI_NUMS
    if sorted(prose_rules._sci_mantissas(n, x, x)) != sorted(idx.mantissas(n))] == [],
    "negative bare powers found": sum(1 for t in _SCI_TEXTS for x in [prose_rules._norm(t)]
                                     for n in _SCI_NUMS if n.sci[0] == "-" and prose_rules.SciIndex(x, x).mantissas(n)),
    "found": sum(1 for t in _SCI_TEXTS for x in [prose_rules._norm(t)] for idx in [prose_rules.SciIndex(x, x)]
                 for n in _SCI_NUMS if idx.mantissas(n))}

# 4,000 distinct numbers in scientific notation against a 192 KB paper that prints them all: one index, not a search
# of the text per number
_BIG = "A floor of 7 steps. " + " ".join(f"a run of {k % 9 + 1}.{k % 7} × 10^{k // 63 + 2} steps" for k in range(4000))
_BIG += " " + "x" * max(0, 192_000 - len(_BIG))
WBIG = prose_rules.Witness(P0, {}, _BIG, sup_text=_BIG)
_big = [{"expr": f"{k % 9 + 1}.{k % 7}*1e{k // 63 + 2}", "stated": 7, "op": ">"} for k in range(4000)]
t0 = time.process_time()
_verdicts = [claims_check.verdict(agent_data.load_json_spelled(json.dumps(c)), WBIG)["verdict"] for c in _big]
out["sci cost"] = {"kb": len(_BIG) // 1000, "verdicts": sorted(set(_verdicts)), "seconds": time.process_time() - t0}

# the size caps, each on its own: a power is refused before it is worked out, and any other value once it is
out["size caps"] = {e: claim(expr=e, stated=1) for e in ("2 ** 5000", "1e300 * 1e300 * 1e300 * 1e300 * 1e300",
                                                         "1e300 * 1e300 * 1e300 * 1e300")}

# hostile expressions: each is refused by a cap, so the whole set is cheap; the test bounds the total loosely
hostile = ["7 ** 4096", "(((((((((((((((((((((((((((((((0.1)))))))))))))))))))))))))))))))", "1" + "*1" * 199,
           "+".join(["0.123456789"] * 150), "10 ** 300 * 10 ** 300 * 10 ** 300", "(0.1 ** 0.5) ** 0.5 ** 0.5",
           "[" + ",".join(["0.1"] * 190) + "]", "round(10 ** 300 / 7, 15)", "sqrt(" * 60 + "2" + ")" * 60]
t0 = time.process_time()
out["hostile"] = {h[:40]: claim(expr=h, stated=1)["verdict"] for h in hostile}
out["hostile_seconds"] = time.process_time() - t0

# cost: measured values are bisected, each number is looked up once per file, and the file has caps
import random  # noqa: E402
rng = random.Random(7)
pool = [rng.uniform(-1e3, 1e3) for _ in range(3000)] + [0.0, -0.0, 1e-12, 5.0, -5.0, float("inf"), float("nan")]
M = prose_rules.Measured(pool)
probes = [(x, t) for x in [rng.uniform(-1e3, 1e3) for _ in range(3000)] + pool[:50] + [5.0000004, -4.9999996, 1e-9]
          for t in (5e-7, 5e-3, 0.5) if x == x and abs(x) != float("inf")]
lin = [any(prose_rules._close(v if x < 0 else abs(v), x, t) for v in pool) for x, t in probes]
out["cost"] = {"bisect agrees": [M.near(x, t) for x, t in probes] == lin, "probes": len(probes), "near": sum(lin)}
WC = prose_rules.Witness(P0, {}, PRINTED)
WC.figs = {"fig1": {"id": "fig1", "number": "1"}}
WC.measured = {"fig1": [rng.uniform(0, 1e6) for _ in range(300000)]}
WC.every = WC.measured["fig1"]
calls = []
where = WC.where
WC.where = lambda n, v: calls.append(n.text) or where(n, v)
big = {"where": "Figure 1", "expr": ["+".join(f"{rng.randint(1, 999)}.{rng.randint(0, 999):03d}" for _ in range(130))
                                      for _ in range(15)], "stated": [1.5] * 15}
t0 = time.process_time()
r = claims_check.verdict(agent_data.load_json_spelled(json.dumps(big)), WC)
out["cost"]["many numbers, many measured values"] = [r["verdict"], time.process_time() - t0]
calls.clear()
seen = {}
for _ in range(3):
    claims_check.verdict(agent_data.load_json_spelled(json.dumps(
        {"where": "Figure 1", "expr": "+".join(["0.123"] * 100), "stated": 0.123})), WC, seen)
out["cost"]["lookups for one number, 300 times in three claims"] = len(calls)
# the worst case for figures cited: 200 claims, each citing its own set of 40 figures of 10,000 measured values. Each
# figure's values are sorted once; a claim's set is a list of them, and no set is kept
import tracemalloc  # noqa: E402
WM = prose_rules.Witness(P0, {}, PRINTED)
WM.figs = {f"fig{n}": {"id": f"fig{n}", "number": str(n)} for n in range(1, 41)}
WM.measured = {f"fig{n}": [rng.uniform(0, 1e6) for _ in range(10000)] for n in range(1, 41)}
WM.every = [v for vals in WM.measured.values() for v in vals]
sets = [sorted(rng.sample(range(1, 41), 20)) for _ in range(200)]
tracemalloc.start()
t0 = time.process_time()
seen = {}
recs = [claims_check.verdict(agent_data.load_json_spelled(json.dumps(
    {"where": "Figures " + ", ".join(map(str, s)), "expr": "0.123 + 0.2", "stated": 0.3})), WM, seen) for s in sets]
peak = tracemalloc.get_traced_memory()[1]
tracemalloc.stop()
out["cost"]["200 claims, 200 sets of cited figures"] = {
    "distinct sets": len({tuple(s) for s in sets}), "seconds": time.process_time() - t0, "peak MB": peak / 2 ** 20,
    "kept": len(WM._per_figure[1]), "verdicts": sorted({r["verdict"] for r in recs})}
CAP = D / "caps"
(CAP / "agent").mkdir(parents=True)
caps = {
    "over 256 KB": json.dumps([{"expr": "0.1", "stated": 0.1, "claim": "x" * 300000}]),
    "201 claims": json.dumps([{"expr": "0.1", "stated": 0.1}] * 201),
    "200 claims": json.dumps([{"expr": "0.1", "stated": 0.1}] * 200),
    "4001 numbers": json.dumps([{"expr": "+".join(f"{i}.{j}" for j in range(1, 41)), "stated": 0.1}
                                for i in range(1, 102)]),
}
out["caps"] = {}
for name, body in caps.items():
    (CAP / "agent/claims.json").write_text(body)
    out["caps"][name] = claims_check.check(CAP, W)

# the file: section 4's lines, check/claim_verdicts.json and the worklist's lines from it
P = D / "paper"
(P / "agent").mkdir(parents=True)
(P / "agent/claims.json").write_text(json.dumps([
    {"claim": "a", "where": "b", "expr": "100 + 200", "stated": 301, "expect": "mismatch"},
    {"claim": "a", "where": "b", "expr": "61.7/100", "stated": 0.617},
    {"claim": "a", "where": "b", "expr": "30 + 10", "stated": 41},
    {"claim": "a", "where": "b", "expr": "100 + 200", "stated": 300, "expect": "mismatch"},
    {"claim": "a", "where": "b", "expr": "8 * 86400", "stated": 0.4, "op": ">"},
    {"claim": "a", "where": "b", "expr": "pi", "stated": 3},
    {"claim": "a", "where": "b", "expr": "2.5", "stated": 0.5, "op": "<"},
    {"claim": "a", "where": "b", "expr": "0.2 + 0.4", "stated": 0.6},
    {"claim": "a", "where": "Figure 1", "expr": "0.5", "stated": 0.55},
]))
lines, failed = claims_check.check(P, W)
out["file"] = {"lines": lines, "failed": failed, "sidecar": json.loads((P / "check/claim_verdicts.json").read_text()),
               "worklist": cli.claim_items(P), "in_worklist": cli.build_worklist(P)["claims"] == cli.claim_items(P)}
# with no claims.json the file is written again, empty, so no earlier verdict stays on the worklist
(P / "agent/claims.json").unlink()
out["file"]["after_removal"] = (claims_check.check(P, W), json.loads((P / "check/claim_verdicts.json").read_text()),
                                cli.claim_items(P))
# no witness: no claim passes
(P / "agent/claims.json").write_text(json.dumps([{"expr": "0.2 + 0.4", "stated": 0.6}]))
out["file"]["no_witness"] = claims_check.check(P, None)

# the worklist reads the file only in the shape claims_check writes
good = {"verdict": "DIFF", "expr": ["1"], "op": ["=="], "gives": ["1"], "prints": ["2"]}
shapes = {
    "as written": {"version": 1, "claims": [{"verdict": "OK"}, good]},
    "another version": {"version": 2, "claims": [good]},
    "a key more": {"version": 1, "claims": [good | {"note": "x"}]},
    "a key missing": {"version": 1, "claims": [{k: v for k, v in good.items() if k != "gives"}]},
    "a verdict it never writes": {"version": 1, "claims": [good | {"verdict": "FINE"}]},
    "undecided, as written": {"version": 1, "claims": [good | {"verdict": "UNDECIDED", "why": claims_check.ACROSS}]},
    "undecided, a reason it never writes": {"version": 1, "claims": [good | {"verdict": "UNDECIDED", "why": "x"}]},
    "a list verdict": {"version": 1, "claims": [good | {"verdict": ["DIFF"]}]},
    "a number for a string": {"version": 1, "claims": [good | {"gives": [1]}]},
    "lengths differ": {"version": 1, "claims": [good | {"prints": ["2", "3"]}]},
    "an extra top key": {"version": 1, "claims": [good], "note": "x"},
}
out["shapes"] = {}
for name, body in shapes.items():
    Q = D / "shapes" / name.replace(" ", "_")
    (Q / "check").mkdir(parents=True, mode=0o700)
    (Q / "check/claim_verdicts.json").write_text(json.dumps(body))
    out["shapes"][name] = len(cli.claim_items(Q))
# check/ that is not the validator's own: nothing is written through it, and the worklist reads nothing there
for name in ("symlink", "shared"):
    Q = D / name
    (Q / "agent").mkdir(parents=True)
    (Q / "agent/claims.json").write_text(json.dumps([{"expr": "30 + 10", "stated": 41}]))
    if name == "symlink":
        (D / "elsewhere").mkdir()
        (Q / "check").symlink_to(D / "elsewhere")
    else:
        (Q / "check").mkdir()
        os.chmod(Q / "check", 0o777)
    out[name] = {"check": claims_check.check(Q, W), "worklist": cli.claim_items(Q),
                 "target": sorted(os.listdir(D / "elsewhere")) if name == "symlink" else None}

# a verdicts file the validator did not write, in the shape it writes: the worklist reads it only from a check/ folder
# and file of the validator's own
forged = json.dumps({"version": 1, "claims": [good]})
out["forged"] = {}
for name in ("symlinked folder", "shared folder", "symlinked file", "shared file", "own folder and file"):
    Q = D / "forged" / name.replace(" ", "_")
    Q.mkdir(parents=True)
    if name == "symlinked folder":
        (Q / "theirs").mkdir(mode=0o700)
        (Q / "theirs/claim_verdicts.json").write_text(forged)
        (Q / "check").symlink_to(Q / "theirs")
    else:
        (Q / "check").mkdir(mode=0o700)
        if name == "symlinked file":
            (Q / "theirs.json").write_text(forged)
            (Q / "check/claim_verdicts.json").symlink_to(Q / "theirs.json")
        else:
            (Q / "check/claim_verdicts.json").write_text(forged)
            os.chmod(Q / "check/claim_verdicts.json", 0o666 if name == "shared file" else 0o600)
        os.chmod(Q / "check", 0o777 if name == "shared folder" else 0o700)
    out["forged"][name] = len(cli.claim_items(Q))

# the guard: a number only claims.json holds is a witness for no other rule. overview.md and a figure transcription
# write it, claims.json states it, and section 6 fails it the same with claims.json there or not.
G = D / "guard"
(G / "agent/figures").mkdir(parents=True)
man = {"figures": [{"id": "fig1", "number": 1}]}
(G / "agent/overview.md").write_text("The model reaches 98765.4 on the task.\n")
(G / "agent/figures/fig1.md").write_text("Labels read off the image: 98765.4\n")


def numbers_lines():
    rep, fails = prose_rules.run(G, man, PRINTED)
    return [l for l in rep if "numbers" in l or l.startswith("  - `")], [f for f in fails if "numbers" in f]


without = numbers_lines()
(G / "agent/claims.json").write_text(json.dumps([{"claim": "a", "where": "b", "expr": "98765.4", "stated": 98765.4}]))
out["guard"] = {"without": without, "with": numbers_lines(),
                "claim": claims_check.verdict(agent_data.load_json_spelled((G / "agent/claims.json").read_text())[0],
                                              prose_rules.Witness(G, man, PRINTED))}
# blame wording: every agent text, sentence by sentence, after the confusable fold. Strong words fail anywhere; weak
# words fail in a sentence that names the source; a quotation of four words or more that the PDF prints is the
# paper's own
BLAME_PDF = (PRINTED + " Figure 1, 100 + 200 gives 300, 0.3. The label reads higher weight when the estimate is wrong."
             " The key reads lower bias when the guess is wr\u043eng.")
blame = {
    # strong words, with no source named, in any file and under any heading
    **{f"fails: {w}": ("agent/overview.md", t) for w, t in (
        ("typo", "A typo in the total."), ("typos", "Two typos in the totals."), ("misprint", "A misprint in the total."),
        ("misprinted", "The total is misprinted."), ("erratum", "See the erratum."), ("errata", "Listed in the errata."),
        ("erred", "The sum erred."), ("typographical", "A typographical slip in the total."),
        ("misreported", "The total was misreported."), ("mistyped", "The total was mistyped."),
        ("misstated", "The total is misstated."), ("miscalculated", "The total is miscalculated."),
        ("miscomputed", "The total was miscomputed."), ("misquoted", "The total is misquoted."),
        ("miscopied", "The total was miscopied."), ("mis-printed", "The total is mis-printed."),
        ("mis stated", "The total is mis stated."), ("err", "The sums err by one."), ("errs", "The total errs."),
        ("mislabelled", "The axis is mislabelled."), ("mislabeled", "The axis was mislabeled."),
        ("mistranscribed", "The value was mistranscribed."), ("letter-spaced", "A t y p o in the total."),
        ("letter-spaced with hyphens", "A t-y-p-o in the total."),
        ("emphasis inside", "A ty*po* in the total."), ("a tag inside", "A ty<b></b>po in the total."),
        ("Cyrillic o", "A typ\u043e in the total."), ("Greek omicron", "A typ\u03bf in the total."),
        ("fullwidth letters", "A \uff54\uff59\uff50\uff4f in the total."))},
    # weak words, in a sentence that names the paper, its authors, its printing or its numbering
    **{f"fails: {w}": ("agent/overview.md", t) for w, t in (
        ("mistake", "The paper's sum is a mistake."), ("erroneous", "The printed total is erroneous."),
        ("incorrect", "The total in the paper is incorrect."), ("incorrectly", "The authors summed incorrectly."),
        ("wrong", "Table 2 reports a wrong total."), ("slip", "The authors made a slip in the sum."),
        ("the authors made", "The authors made it 301."), ("the authors got", "The authors got 301."),
        ("authors' error", "The authors' error in the sum."), ("error by the authors", "An error by the authors."),
        ("printing error", "A printing error in the total."), ("error in the table", "An error in the table the paper prints."),
        ("cross-reference", "The cross-reference points at the wrong equation."),
        ("numbering", "The numbering of Eq. 3 is wrong."), ("refers to", "Section 5 refers to the wrong figure."),
        ("a table by number", "The total in Table 2 is wrong."), ("an equation by number", "Eq. 3 has a mistake in its "
                                                                                           "second term."),
        ("an error in a numbered table", "There is an error in Table 2 of the paper."),
        ("an error in Table 2", "There is an error in Table 2."),
        ("an appendix by letter", "Appendix B gives a wrong total."), ("a lettered equation", "Eq. (B.3) is wrong."),
        ("a reference to", "The reference to the lemma is wrong."),
        ("letter-spaced, weak", "The paper's total is w-r-o-n-g."))},
    # the dodges of a notes rule that looked for the notes by name: every one fails now
    "fails: after a Notation subheading": ("agent/overview.md", "## Extraction notes\n### Notation\nA typo in the sum.\n"),
    "fails: after a Notation label": ("agent/overview.md", "## Extraction notes\nNotation: x.\n\nThe sum has a typo.\n"),
    "fails: titled Notes": ("agent/overview.md", "## Notes\nThe paper's sum is wrong.\n"),
    "fails: titled Extraction caveats": ("agent/overview.md", "## Extraction caveats\nThe sum is a misprint.\n"),
    "fails: opened in a list item": ("agent/overview.md", "- **Extraction notes**: the authors' sum is wrong.\n"),
    "fails: opened in a blockquote": ("agent/overview.md", "> ## Extraction notes\n> A typo in the sum.\n"),
    "fails: an indented heading": ("agent/overview.md", "   ## Extraction notes\nA typo in the sum.\n"),
    "fails: outside overview.md": ("agent/figures/fig1.md", "The axis label is a typo in the paper.\n"),
    "fails: in an equation file": ("agent/equations/eq1.md", "The third term is printed u_{t-2} (paper typo).\n"),
    # what passes: results the paper measures, a bare error, a weak word that names no source, a quotation the PDF
    # prints, the wording the worklist asks for, and an identifier
    "passes: error rate": ("agent/overview.md", "The printed values disagree: 100 + 200 gives 300, the paper prints "
                                                "301. The test error rate is 0.3."),
    "passes: error bars": ("agent/overview.md", "The error bars of Figure 1 overlap."),
    "passes: rounding error": ("agent/overview.md", "The totals differ by rounding error."),
    "passes: wrong answers": ("agent/overview.md", "The model gives wrong answers on the hard items."),
    "passes: incorrect predictions": ("agent/figures/fig1.md", "Incorrect predictions cluster at low confidence."),
    "passes: a weak word naming no source": ("agent/overview.md", "The sign in the second term is wrong."),
    "passes: a printed quotation": ("agent/figures/fig1.md", "The paper's label reads \"higher weight when the "
                                                             "estimate is wrong\" above the term."),
    "fails: a quotation the PDF does not print": ("agent/figures/fig1.md", "The paper's label reads \"the estimate "
                                                                          "is plainly wrong here\" above the term."),
    "fails: a short quotation": ("agent/figures/fig1.md", "The paper's total is \"wrong\" as printed."),
    "fails: a printed quotation of three words": ("agent/figures/fig1.md", "The paper's label reads \"estimate is "
                                                                           "wrong\" above the term."),
    # the PDF side is folded too: the printing's look-alike o is an o
    "passes: a printed quotation with a look-alike letter": ("agent/figures/fig1.md", "The paper's key reads \"lower "
                                                                                      "bias when the guess is wrong\"."),
    # the source is looked for in the weak word's own sentence, not elsewhere in the file
    "passes: the source named in another sentence": ("agent/overview.md", "Table 2 lists the totals.\n\nThe sign in "
                                                                          "the second term is wrong.\n"),
    "passes: the source named on another line": ("agent/overview.md", "- Table 2 lists the totals\n- the sign in the "
                                                                      "second term is wrong\n"),
    "passes: an error with no source": ("agent/overview.md", "There is an error in the second term."),
    "fails: a word outside the quotation": ("agent/figures/fig1.md", "The paper's label \"higher weight when the "
                                                                     "estimate is wrong\" is a typo."),
    "passes: an identifier": ("agent/equations/eq1.md", "Here t_v^err is the last round with an error."),
    "passes: the worklist's instructions": ("agent/overview.md", cli.OVERVIEW_INSTRUCTIONS),
    "passes: spellings kept as printed": ("agent/overview.md", "Spellings kept as printed: \"recieve\" (Section 2), "
                                                               "\"teh\" (Table 1)."),
}
B = D / "blame"
out["blame"] = {}
for name, (rel, text) in blame.items():
    shutil.rmtree(B, ignore_errors=True)
    (B / rel).parent.mkdir(parents=True)
    (B / rel).write_text(text)
    man = {"figures": [{"id": "fig1", "number": "1"}], "equations": [{"id": "eq1"}]}
    rep, fails = prose_rules.run(B, man, BLAME_PDF)
    out["blame"][name] = [[l for l in rep if "wording of the paper" in l], [f for f in fails if "blame" in f]]
# the figures a where cites, by number
FIGS = {f"fig{n}": {"id": f"fig{n}", "number": n} for n in ("1", "2", "3", "4", "5", "10", "S1", "S2", "C.1", "ED5")}
out["cited"] = {t: sorted(prose_rules.cited_figures(t, FIGS)) for t in (
    "Figure 1", "see Figure 1.", "Fig. 2b", "Fig. 2B", "Fig.3", "figure 3 caption vs Table 4", "Figs. 1 and 3",
    "Figures 2-4", "Figures 2\u20134", "Figure 1a and 2", "Figure S1 (measured)", "Fig. C.1", "Figure 10",
    "Table 1", "Figure", "Eq. (2)", "Section 3, Figure 22",
    # three or more in one list, with or without a comma before and/or
    "Figs. 1, 2, and 3", "Figures 1, 2, 3 and 4", "Figs. 1, 3, or 5", "Figures 1, 2 & 4",
    # a supplementary or Extended Data figure is not the main figure of that number
    "Supplementary Figure 2", "Supplementary Fig. S2b", "Supplemental Figs. 1 and 2", "Supp. Fig. 1",
    "Extended Data Fig. 5", "Extended Data Figures 2 and 5", "Figure 2 and Supplementary Figure 1",
    # any supplementary marker, before or after: never the main figure; S-1 is S1
    "Suppl. Fig. 1", "Supp Fig 1", "SI Fig. 1", "Supplementary Information Fig. 1", "Supplementary Material, Figure 1",
    "Figure 1 of the Supplement", "Figure 1 in the SI", "Fig. S-1", "Figs. S-1 and S-2",
    # words that only begin like a separator
    "Figure 2 ordering", "Figure 3 and Table 1")}
out["cited"]["not a string"] = sorted(prose_rules.cited_figures(5, FIGS))
print(json.dumps(out, default=str))

"""Cases for test/claims-check.test.ts: claims_check's verdicts, the worklist's lines from check/claim_verdicts.json,
and the guards that no other check takes a number from claims.json. Prints JSON.
Usage: python3 claims_check_cases.py <harness dir> <scratch dir>

Every claim here is invented; PRINTED stands in for the text of a paper.
"""
import json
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
    "several": claim(expr=["0.1 + 0.2", "100 + 200"], stated=[0.3, 300]),
    "one expr, several values": claim(expr="[0.1 + 0.2, 7.5]", stated=[0.3, 7.5], op=["==", ">="]),
    "op count": claim(expr=["0.1", "0.2"], stated=[0.1, 0.2], op=["=="]),
    # a bare power of ten is exact, another e-notation number is a printed decimal
    "power of ten exact": raw('{"expr": "3 * 1e9", "stated": 3.3e9}'),
    "e-notation decimal": raw('{"expr": "3.3e9", "stated": 3.3e9}'),
    # exact fractions: a sum of integers equals its printed total exactly
    "exact comparison": claim(expr="(100 + 200 == 300) * (30 + 10 == 40)", stated=1),
    "== within the printed precision": claim(expr="0.5 == 0.5", stated=1),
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
    # a stated power of ten is exact: 1e2 is 100, not 50 to 150
    # a mantissa with decimals is as exact as its printing: 3.3e9 is 3.25e9 to 3.35e9, so it meets 3.34e9
    "e-notation with decimals": raw('{"expr": "3.3e9", "stated": 3.34e9}'),
    "e-notation, exact mantissa": raw('{"expr": "3e9", "stated": 3.34e9}'),
    # PAPER when any stated value disagrees, not only when all do
    "mismatch, one of two disagrees": claim(expr=["0.3", "0.6"], stated=[0.3, 1.4], expect="mismatch"),
    "stated power of ten exact": raw('{"expr": "100 + 1", "stated": 1e2}'),
    # round: a half away from zero (Python's round would give 2 and -2)
    "round half up": claim(expr="round(5/2)", stated=3),
    "round half down": claim(expr="-round(-5/2)", stated=3),
    "round places": claim(expr="round(0.617, 1)", stated=0.6),
    # the README's and the worklist's examples: a value the paper prints rounded is compared through round()
    "printed rounded, percentage": claim_in(W_ROUND, expr="round(41/97*100)", stated=42),
    "printed rounded, percentage without round": claim_in(W_ROUND, expr="41/97*100", stated=42),
    "printed rounded, power": claim_in(W_ROUND, expr="round(3**1.25)", stated=4),
    "printed rounded, power without round": claim_in(W_ROUND, expr="3**1.25", stated=4),
    "functions": claim(expr="max([0.1, 0.2]) + min(0.3, 0.4) + abs(-0.1) + sum([0.1, 0.1]) + len([0.1, 0.2])",
                       stated=3),
    "sqrt": claim(expr="sqrt(2)", stated=1.4),
    "non-integer power": claim(expr="2 ** 0.5", stated=1.4),
    "exp and log": claim(expr="log(exp(1))", stated=1),
    # outward rounding: the argument's bounds go outward to floats before the function, the result one float after.
    # float(1 + 1e-15) is above 1 + 1e-15, and its log is 11% too large; sqrt(2) rounds above the root, so its square
    # misses 2 unless the result steps outward; 1e300 ** (1/3) is 1e100 exactly, so >= cannot be decided either way
    "log of a value near 1": claim(expr="log(1 + 1e-15) * 1e15", stated=1),
    "square of a root": claim(expr="sqrt(2) ** 2", stated=2),
    "cube root, at its bound": claim(expr="1e300 ** (1/3)", stated=1e100, op=">="),
    # a value code measured in a figure counts when where cites that figure, and only then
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
    # the numbers rule
    "constant": claim(expr="7 * 3600", stated=0.4, op=">"),
    "unprinted constant": claim(expr="8 * 86400", stated=0.4, op=">"),
    "unprinted integer": claim(expr="13 * 4", stated=0.4, op=">"),
    "decimal power of ten unprinted": claim(expr="61.7 * 0.01", stated=0.617),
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

v = claims_check.evaluate("1e300 ** (1/3)")
out["cube root holds 1e100"] = [v.iv[0] <= 10 ** 100 <= v.iv[1], v.pt[0] <= 10 ** 100 <= v.pt[1]]
v = claims_check.evaluate("log(1 + 1e-15)")
out["log near 1 holds the true value"] = v.iv[0] <= claims_check.Fraction(999999999999999500, 10 ** 33) <= v.iv[1]

# the unit constants and powers of ten, against a paper that prints none of them: each passes in expr, and the
# integers and spellings beside them do not
WK = prose_rules.Witness(P0, {}, "A value of 1.4 and nothing else.")
ks = [str(k) for k in sorted(claims_check.CONSTANTS)] + ["10", "1000", "1e5", "1E-3", "1e300"]
not_ks = ["3", "7", "20", "300", "1001", "2e3", "1.0e3", "10.0", "01", "1e1000"]
out["constants"] = {k: claims_check.verdict(agent_data.load_json_spelled(json.dumps(
    {"expr": f"1.4 + {k} - {k}", "stated": 1.4})), WK)["verdict"] for k in ks + not_ks}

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
    {"claim": "a", "where": "b", "expr": "0.2 + 0.4", "stated": 0.6},
    {"claim": "a", "where": "b", "expr": "30 + 10", "stated": 41},
    {"claim": "a", "where": "b", "expr": "100 + 200", "stated": 300, "expect": "mismatch"},
    {"claim": "a", "where": "b", "expr": "8 * 86400", "stated": 0.4, "op": ">"},
    {"claim": "a", "where": "b", "expr": "pi", "stated": 3},
    {"claim": "a", "where": "b", "expr": "2.5", "stated": 0.5, "op": "<"},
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
# the wording of overview.md's Extraction notes: a disagreement of printed values is never the authors' error
NOTES = "**Extraction notes (where the printed values disagree)**\n- Table 2: {}\n"
blame = {f"fails: {w}": NOTES.format(t) for w, t in (
    ("typo", "a typo in the total."), ("typos", "two typos in the totals."), ("mistake", "the sum is a mistake."),
    ("erroneous", "an erroneous total."), ("erroneously", "the total is erroneously 301."),
    ("incorrect", "the total is incorrect."), ("incorrectly", "summed incorrectly."),
    ("the authors made", "the authors made a slip in the sum."), ("the authors got", "the authors got 301."),
    ("emphasis inside", "a ty*po* in the total."), ("a tag inside", "a ty<b></b>po in the total."))}
blame |= {
    "passes: error rate": NOTES.format("the printed values disagree: 100 + 200 gives 300, the paper prints 301; the "
                                       "test error rate is 0.3."),
    "passes: error bars": NOTES.format("the error bars of Figure 1 overlap."),
    "passes: before the notes": "**Key numbers** an incorrect reading would be a typo.\n" + NOTES.format("fine."),
    "passes: in the next part": NOTES.format("fine.") + "**Notation** a typo here is another part.\n",
    "passes: a bold note inside": NOTES.format("fine.") + "**Note:** fine.\n",
    "fails: after a bold note inside": NOTES.format("fine.") + "**Note:** a mistake in the sum.\n",
    "fails: as a heading": "## Extraction notes\nthe authors got the sum.\n",
    # the new words, and error in the authors' sense
    **{f"fails: {w}": NOTES.format(t) for w, t in (
        ("misprint", "a misprint in the total."), ("misprinted", "the total is misprinted."),
        ("wrong", "the total is wrong."), ("wrongly", "the total is wrongly summed."),
        ("erratum", "see the erratum."), ("errata", "listed in the errata."), ("erred", "the sum erred."),
        ("typographical error", "a typographical error in the total."),
        ("authors' error", "the authors' error in the sum."), ("error by the authors", "an error by the authors."),
        ("printing error", "a printing error."), ("error in the table", "an error in the table."),
        ("in error", "the total is in error."))},
    "passes: rounding error": NOTES.format("the totals differ by rounding error."),
    "passes: test error": NOTES.format("the test error is 0.3 and the error bars overlap."),
    # the notes in each heading form, with a subheading inside that does not end them
    "fails: setext heading": "Extraction notes\n================\nthe sum is a mistake.\n",
    "fails: setext heading, dashes": "Extraction notes\n----------------\nthe sum is a mistake.\n",
    "fails: notes on extraction": "## Notes on extraction\nthe sum is a mistake.\n",
    "fails: a plain label line": "Extraction notes: the sum is a mistake.\n",
    "fails: a plain label line, then text": "Extraction notes:\n- the sum is a mistake.\n",
    "fails: an html heading": "<h2>Extraction notes</h2>\n<p>the sum is a mistake.</p>\n",
    "fails: after a subheading": "## Extraction notes\n### Table 2\nthe sum is a mistake.\n",
    "fails: after a setext subheading": "# Extraction notes\nTable 2\n-------\nthe sum is a mistake.\n",
    "fails: after an html subheading": "<h2>Extraction notes</h2>\n<h3>Table 2</h3>\nthe sum is a mistake.\n",
    # ... and what ends them: a heading at their level or above, or another part of overview.md
    "passes: after a heading at the same level": "## Extraction notes\nfine.\n## Limitations\na mistake.\n",
    "passes: after a setext heading": "Extraction notes\n---\nfine.\n\nLimitations\n---\na mistake.\n",
    "passes: after an html heading at the same level": "<h2>Extraction notes</h2>\nfine.\n<h2>Limits</h2>\na mistake.\n",
    "passes: after another part's plain label": "Extraction notes: fine.\nNotation: a mistake here is another part.\n",
    "passes: after another part's subheading": "## Extraction notes\nfine.\n### Notation\na mistake.\n",
    "passes: a list item over a rule": "## Extraction notes\n- fine.\n---\n",
    "passes: a sentence that only starts with the title": "Extraction notes were kept short; a mistake is elsewhere.\n",
    "no notes": "**Key numbers** a typo.\n",
    # the worklist's own instructions, copied into the notes, pass; so does the wording they ask for
    "passes: the worklist's instructions": NOTES.format(cli.OVERVIEW_INSTRUCTIONS),
    "passes: spellings kept as printed": NOTES.format("fine.") + "- Spellings kept as printed: \"recieve\" "
                                         "(Section 2), \"teh\" (Table 1).\n",
}
B = D / "blame"
(B / "agent").mkdir(parents=True)
out["blame"] = {}
for name, text in blame.items():
    (B / "agent/overview.md").write_text(text)
    rep, fails = prose_rules.run(B, {}, PRINTED + " Figure 1, 100 + 200 gives 300, 0.3.")
    out["blame"][name] = [[l for l in rep if "Extraction notes" in l], [f for f in fails if "blame" in f]]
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
    # words that only begin like a separator
    "Figure 2 ordering", "Figure 3 and Table 1")}
out["cited"]["not a string"] = sorted(prose_rules.cited_figures(5, FIGS))
print(json.dumps(out, default=str))

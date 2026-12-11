import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * agent/claims.json is the agent's own arithmetic over the paper's numbers. claims_check recomputes each claim from
 * the numbers as printed (how exact each is comes from its printed digits, never from the claim), requires every
 * number to be one the paper prints or code measured (or a unit constant in expr), and gives the published report
 * counts only. Each claim's verdict goes to check/claim_verdicts.json for the worklist. No other check reads a
 * number from claims.json.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Rec = { verdict: string; why?: string; numbers?: string[]; expr?: string[]; op?: string[]; gives?: string[]; prints?: string[] };
let cases: any;
const run = () => {
  if (!cases) {
    const dir = mkdtempSync(join(tmpdir(), "paper-desk-claims-"));
    try {
      const r = runPython([join(ROOT, "test/support/claims_check_cases.py"), HARNESS, dir]);
      assert.equal(r.status, 0, r.stderr);
      cases = JSON.parse(r.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return cases;
};
const verdicts = () => run().verdicts as Record<string, Rec>;
const v = (name: string) => verdicts()[name]!.verdict;
const why = (name: string) => verdicts()[name]!.why;
const ACROSS = "a range that prints as the stated value only in part";
const MEASURED = "a value only a figure measurement witnesses";
const ROUNDING = "a difference the rounding of the printed value may account for";
const ENOT = "a number in e-notation other than a power of ten in expr";
const STATED_SCI = "a stated value in e-notation the paper does not print in scientific notation";
const ZERO_SCI = "a stated value in e-notation with a zero mantissa";

test("how exact a number is comes from its printed digits, and the claim's tol is not read", { skip: !hasPython }, () => {
  for (const name of ["percent converted", "trailing zero, within", "integers exact, OK", "less than", "several", "one expr, several values", "power of ten exact", "mantissa times a power of ten"])
    assert.equal(v(name), "OK", name);
  // 0.2 + 0.4 is 0.5 to 0.7, and 43.9*1000 is 43,850 to 43,950: only part of each prints as 0.6 or as 43,900
  for (const name of ["decimals add", "thousands converted"]) assert.deepEqual([v(name), why(name)], ["UNDECIDED", ACROSS], name);
  // a number printed in scientific notation is written in expr as its mantissa times 1eN, as exact as the mantissa's
  // printing; a product the paper does not print is its two factors, and its mantissa alone is not printed
  const sci = run().scientific as Record<string, Rec>;
  assert.deepEqual([sci["mantissa with a decimal"]!.verdict, sci["mantissa with a decimal"]!.gives], ["DIFF", ["3.25 to 3.35"]]);
  assert.deepEqual([sci["integer mantissa"]!.verdict, sci["integer mantissa"]!.gives], ["DIFF", ["3"]]);
  assert.deepEqual([sci["e-notation in the paper's text"]!.verdict, sci["e-notation in the paper's text"]!.gives], ["DIFF", ["2.45 to 2.55"]]);
  assert.deepEqual([sci["factors read alone"]!.verdict, sci["factors read alone"]!.gives], ["DIFF", ["2000"]]);
  assert.deepEqual(sci["a product the paper does not print"], { verdict: "UNPRINTED", numbers: ["3.6*1e9"] });
  assert.deepEqual(sci["the mantissa alone"], { verdict: "UNPRINTED", numbers: ["3.3"] });
  // a stated value in e-notation is a number the paper prints in scientific notation, as exact as its mantissa's
  // printing: 3.31e9 is within 3.3 × 10^9 and misses 3.4 × 10^9
  for (const name of ["stated as printed, within", "stated, integer mantissa", "stated, e-notation in the paper's text"]) assert.equal(sci[name]!.verdict, "OK", name);
  assert.deepEqual(sci["stated as printed, outside"], { verdict: "DIFF", expr: ["331 * 1e7"], op: ["=="], gives: ["3.31e+09"], prints: ["3.4e9"] });
  // one the paper does not print so (another mantissa, another exponent, more digits) is refused, and so is a zero
  // mantissa, even where the paper prints 0 × 10^300
  for (const name of ["stated, not printed so", "stated, another exponent", "stated, finer than printed"])
    assert.deepEqual(sci[name], { verdict: "ERROR", why: STATED_SCI }, name);
  assert.deepEqual(sci["stated, zero mantissa the paper prints"], { verdict: "ERROR", why: ZERO_SCI });
  // 2.5e4 where the paper prints 2.50 × 10^4: the printing's precision, 24950 to 25050, not exactly 25000
  assert.equal(sci["stated with fewer mantissa digits, within"]!.verdict, "OK");
  assert.deepEqual(sci["stated with fewer mantissa digits, outside"], { verdict: "DIFF", expr: ["24949"], op: ["=="], gives: ["24949"], prints: ["2.5e4"] });
  // in expr, e-notation other than a power of ten is refused, a zero mantissa too
  for (const name of ["e-notation decimal", "zero mantissa in expr"]) assert.deepEqual(verdicts()[name], { verdict: "ERROR", why: ENOT }, name);
  assert.deepEqual(verdicts()["zero mantissa stated"], { verdict: "ERROR", why: ZERO_SCI });
  // a stated 1e2 the paper prints is exact; a measured value against it still decides nothing, and a stated 5e-1 the
  // paper does not print is refused
  assert.deepEqual([v("stated e-notation against a measured value"), why("stated e-notation against a measured value")], ["UNDECIDED", MEASURED]);
  assert.deepEqual(verdicts()["stated e-notation not printed so, against a measured value"], { verdict: "ERROR", why: STATED_SCI });
  // 1.250 is 1.2495 to 1.2505, which 1.26 misses; 30 + 10 is exactly 40
  assert.deepEqual(verdicts()["trailing zero kept"], { verdict: "DIFF", expr: ["1.26"], op: ["=="], gives: ["1.255 to 1.265"], prints: ["1.250"] });
  assert.deepEqual(verdicts()["integers exact"], { verdict: "DIFF", expr: ["30 + 10"], op: ["=="], gives: ["40"], prints: ["41"] });
  assert.equal(v("less than, false"), "DIFF");
  // a wide tol passes no false statement, and a zero tol turns no rounding into a disagreement
  assert.equal(v("wide tol"), "DIFF");
  assert.equal(v("zero tol on rounding"), "UNDECIDED");
  assert.equal(v("printed values disagree"), "PAPER");
  assert.equal(v("stale"), "STALE");
});

test("the arithmetic is exact over fractions, round takes a half away from zero, and the functions round outward", { skip: !hasPython }, () => {
  for (const name of ["exact comparison", "round half up", "round half down", "round places", "functions", "sqrt", "non-integer power", "exp and log"])
    assert.equal(v(name), "OK", name);
  // == inside expr holds between two exact equal values only
  assert.deepEqual(verdicts()["== inside expr, inexact"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
  // the README's and the worklist's examples: a value printed rounded checks through round(), and only through it
  for (const kind of ["percentage", "power"]) {
    assert.equal(v(`printed rounded, ${kind}`), "OK", kind);
    assert.equal(v(`printed rounded, ${kind} without round`), "DIFF", kind);
  }
  assert.deepEqual(verdicts()["comparison undecided"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
  // a mismatch claim is PAPER when one stated value of several disagrees
  assert.equal(v("mismatch, one of two disagrees"), "PAPER");
  // the bounds hold the true value: arguments go outward to floats first, results one float outward after
  assert.equal(v("log of a value near 1"), "OK");
  // sqrt(2) ** 2 steps outward either side of 2, so it holds 2 and is undecided against an exact 2, never DIFF
  assert.deepEqual([v("square of a root"), why("square of a root")], ["UNDECIDED", ACROSS]);
  assert.deepEqual(run()["cube root holds 1e100"], [true, true]);
  assert.equal(run()["log near 1 holds the true value"], true);
  // 1e300 ** (1/3) is 1e100 exactly: >= is true, and no float evaluation may call it false
  assert.deepEqual(verdicts()["cube root, at its bound"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
  assert.deepEqual(verdicts()["stated comparison undecided"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
});

test("how exact a number is comes from the paper's printing of it; a measured value decides no claim, and is never a witness for PAPER", { skip: !hasPython }, () => {
  const p = run().precision as Record<string, Rec>;
  assert.deepEqual(p["finer than printed"], { verdict: "UNPRINTED", numbers: ["0.330"] });
  // the same claim reaches the same verdict however it spells the paper's 1.000
  assert.deepEqual(p["as printed"]!.gives, ["0.975 to 1.005"]);
  assert.equal(p["as printed"]!.verdict, "UNDECIDED");
  assert.deepEqual([p["as printed, written 1"]!.verdict, p["as printed, written 1"]!.gives], ["UNDECIDED", ["0.975 to 1.005"]]);
  assert.deepEqual(p["precision from the paper"], { verdict: "DIFF", expr: ["0.75"], op: ["=="], gives: ["0.7495 to 0.7505"], prints: ["0.7531"] });
  // printed as 2.5 and 2.50: the coarser, 2.45 to 2.55
  assert.deepEqual([p["coarsest printing"]!.verdict, p["coarsest printing"]!.gives], ["UNDECIDED", ["2.45 to 2.55"]]);
  for (const name of ["measured integer", "measured, inequality"]) assert.deepEqual([p[name]!.verdict, p[name]!.why], ["UNDECIDED", MEASURED], name);
  assert.deepEqual(p["mismatch on a measured value"], { verdict: "UNPRINTED", numbers: ["17"] });
});

test("a stated value is judged at its own writing when the paper prints it so, an integer exactly; a number in expr at its coarsest printing", { skip: !hasPython }, () => {
  const p = run()["stated precision"] as Record<string, Rec>;
  const at = (name: string) => [p[name]!.verdict, p[name]!.gives];
  // an integer the paper prints as one is exact, whether or not it also prints it as a decimal
  assert.deepEqual(at("an integer printed only so"), ["DIFF", ["33.55 to 33.65"]]);
  assert.deepEqual(at("an integer printed so and as a decimal"), ["UNDECIDED", ["60.95 to 61.05"]]);
  assert.equal(p["the same, written as the decimal"]!.verdict, "OK");
  // a decimal printed two ways is judged at the printing the claim writes: 34.50 is 34.495 to 34.505
  assert.deepEqual(at("a decimal written with the finer printing"), ["UNDECIDED", ["34.45 to 34.55"]]);
  assert.equal(p["a decimal written with the coarser printing"]!.verdict, "OK");
  assert.deepEqual(at("a straddle at the stated precision"), ["UNDECIDED", ["34.4 to 34.6"]]);
  // 2 where the paper prints only 2.0: 1.95 to 2.05
  assert.equal(p["fewer digits than printed, inside"]!.verdict, "OK");
  assert.deepEqual(at("fewer digits than printed, outside"), ["DIFF", ["1.75 to 1.85"]]);
  assert.deepEqual(p["more digits than printed"], { verdict: "UNPRINTED", numbers: ["34.0"] });
  // an operand keeps its coarsest printing, so 3 printed as 3 and 3.0 is 2.95 to 3.05
  assert.deepEqual(at("an operand printed as an integer and a decimal"), ["UNDECIDED", ["32.45 to 33.55"]]);
  // a range a stated integer only partly holds is settled through round(), as the worklist says
  assert.deepEqual(at("a sum against an integer, undecided"), ["UNDECIDED", ["33.8 to 34.2"]]);
  assert.equal(p["a sum against an integer, through round()"]!.verdict, "OK");
  // round 1's false relations stay false when the stated integer's own writing decides its precision
  for (const name of ["0.4 == 0", "0.5 == 1", "0.4*3 == 1", "99.6 == 100"])
    assert.equal(p[`false, printed both ways: ${name}`]!.verdict, "DIFF", name);
});

test("claims cost little: measured values are bisected, each number is looked up once, and the file has caps", { skip: !hasPython }, () => {
  const c = run().cost;
  // the bisection gives what a scan of every value gives, for values either side, sizes and the tolerance's edge
  assert.equal(c["bisect agrees"], true);
  assert.ok(c.near > 0 && c.near < c.probes, String(c.near));
  // 1,950 numbers against 300,000 measured values: a scan took minutes; a second is far above the bisection
  assert.equal(c["many numbers, many measured values"][0], "UNPRINTED");
  assert.ok(c["many numbers, many measured values"][1] < 1, String(c["many numbers, many measured values"][1]));
  // the stated 0.123 is a second lookup: a stated value may not be a unit constant, so it is looked up apart
  assert.equal(c["lookups for one number, 300 times in three claims"], 2);
  // 200 claims, each citing its own 20 of 40 figures of 10,000 measured values: one sort per figure, no set kept.
  // On the same input, the code that kept one per set took 16.8 s and peaked at 1.5 GB (traced the same way); this
  // takes about 0.3 s and 16 MB, and the bounds leave room for a loaded machine
  const m = c["200 claims, 200 sets of cited figures"];
  assert.deepEqual([m["distinct sets"], m.kept, m.verdicts], [200, 40, ["UNPRINTED"]]);
  assert.ok(m.seconds < 3, String(m.seconds));
  assert.ok(m["peak MB"] < 64, String(m["peak MB"]));
  const caps = run().caps;
  assert.deepEqual(caps["over 256 KB"], [["- FAIL; `agent/claims.json` is over 256 KB"], true]);
  assert.deepEqual(caps["201 claims"], [["- FAIL; `agent/claims.json` lists more than 200 claims"], true]);
  assert.equal(caps["200 claims"][1], false);
  assert.deepEqual(caps["4001 numbers"], [["- FAIL; `agent/claims.json` holds more than 4000 distinct numbers"], true]);
});

test("a claim may use 0, 1, 2, 12, 24, 60, 365, 3600, 1024 and powers of ten unprinted, in any spelling, and no other number; each size cap refuses on its own", { skip: !hasPython }, () => {
  const r = run();
  const ok = ["0", "1", "2", "12", "24", "60", "365", "1024", "3600", "10", "1000", "1e5", "1E-3", "1e300", "10.0", "60.0", "0.001"];
  const not = ["3", "7", "20", "300", "1001", "2e3", "1.0e3", "0.002", "01", "1e1000"];
  // a leading zero and an exponent past the cap cannot be read; e-notation other than a power of ten is refused
  assert.deepEqual(r.constants, Object.fromEntries([...ok.map((k) => [k, "OK"]), ...not.map((k) => [k, ["01", "1e1000", "2e3", "1.0e3"].includes(k) ? "ERROR" : "UNPRINTED"])]));
  assert.deepEqual(r["size caps"], {
    "2 ** 5000": { verdict: "ERROR", why: "a power past the size limit" },
    "1e300 * 1e300 * 1e300 * 1e300 * 1e300": { verdict: "ERROR", why: "a value past the size limit" },
    "1e300 * 1e300 * 1e300 * 1e300": r["size caps"]["1e300 * 1e300 * 1e300 * 1e300"],
  });
  assert.equal(r["size caps"]["1e300 * 1e300 * 1e300 * 1e300"].verdict, "DIFF");
});

test("a constant the paper prints takes the width of its coarsest printing, in any spelling; one it does not print is exact", { skip: !hasPython }, () => {
  // the paper prints 60.0, 100.0, 12 and 12.0, and none of 24 or 1000
  assert.deepEqual(run()["printed constants"], {
    "60": ["59.95 to 60.05"], "60.0": ["59.95 to 60.05"], "100": ["99.95 to 100.05"], "1e2": ["99.95 to 100.05"],
    "12": ["11.95 to 12.05"], "24": ["24"], "24.0": ["24"], "1000": ["1000"],
  });
});

test("the functions keep every value of their arguments: abs and an even power of a range across 0 reach 0, min and max bound each end, round's places stop at 15, and a divisor that can be 0 is refused", { skip: !hasPython }, () => {
  assert.deepEqual(run().intervals, {
    "abs(0.4 - 0.4)": ["0", "1/10"], "abs(0.4 - 0.6)": ["1/10", "3/10"], "abs(0.6 - 0.4)": ["1/10", "3/10"],
    "(0.4 - 0.4) ** 2": ["0", "1/100"], "(0.4 - 0.6) ** 2": ["1/100", "9/100"], "(0.4 - 0.4) ** 3": ["-1/1000", "1/1000"],
    "max(0.4, 0.5)": ["9/20", "11/20"], "min(0.4, 0.5)": ["7/20", "9/20"], "max([0.4, 0.5])": ["9/20", "11/20"],
    "min([0.4, 0.5])": ["7/20", "9/20"], "sum([0.4, 0.5])": ["4/5", "1"], "len([0.4, 0.5])": ["2", "2"],
    "round(0.4, 15)": ["7/20", "9/20"], "round(0.4, -15)": ["0", "0"], "round(0.4, 16)": "ERROR", "round(0.4, -16)": "ERROR",
    "round(2.5)": ["2", "3"], "round(-2.5)": ["-3", "-2"],
    // a divisor whose range crosses 0, or reaches it, is refused, not only one that is exactly 0
    "1 / (0.4 - 0.41)": "ERROR", "1 / (0.5 - 0.4)": "ERROR", "1 / 0.4": ["20/9", "20/7"], "1 / (0 - 0.4)": ["-20/7", "-20/9"],
  });
});

test("a claim that expects a mismatch is PAPER only when the relation fails over the printed value's whole rounding interval, and STALE only when it holds exactly", { skip: !hasPython }, () => {
  const m = run()["mismatch rounding"] as Record<string, Rec>;
  const at = (name: string) => [m[name]!.verdict, m[name]!.why];
  // 41/97*100 is 42.27: a printed 42 may be its rounding, a printed 43 cannot be
  assert.deepEqual(at("a percentage within the stated integer's rounding"), ["UNDECIDED", ROUNDING]);
  assert.deepEqual(m["a percentage outside it"], { verdict: "PAPER", expr: ["41/97*100"], op: ["=="], gives: ["42.268"], prints: ["43"] });
  assert.equal(m["through round(), stale"]!.verdict, "STALE");
  assert.equal(m["the same, expected to match"]!.verdict, "DIFF");
  // an inequality: 7.44 may be below the 7.4 a 7.449 prints as; 7.46 cannot be
  assert.deepEqual(at("an inequality within rounding"), ["UNDECIDED", ROUNDING]);
  assert.equal(m["an inequality outside it"]!.verdict, "PAPER");
  // 1 × 10^2 is exactly 100 when the claim expects a match, and 50 to 150 before PAPER may say the values disagree
  assert.deepEqual(at("an integer mantissa, within its rounding"), ["UNDECIDED", ROUNDING]);
  assert.deepEqual(m["an integer mantissa, expected to match"], { verdict: "DIFF", expr: ["130"], op: ["=="], gives: ["130"], prints: ["1e2"] });
  assert.deepEqual(m["an integer mantissa, equal"], { verdict: "OK" });
});

test("numbers in scientific notation are found through one index of the paper's printings, which finds what a search per number finds", { skip: !hasPython }, () => {
  const r = run();
  assert.deepEqual([r["sci index"].numbers, r["sci index"].agree], [24, true]);
  assert.ok(r["sci index"].found > 0, String(r["sci index"].found));
  // a negative bare power (-10^5 in agent text) is indexed too, in the form the search reads it
  assert.equal(r["sci index"]["negative bare powers found"], 2);
  // 4,000 distinct numbers against a 192 KB paper took 20.9 s with a search of the text per number; this takes about
  // 0.2 s, and the bound leaves room for a loaded machine
  const c = r["sci cost"];
  assert.deepEqual([c.kb, c.verdicts], [192, ["OK"]]);
  assert.ok(c.seconds < 5, String(c.seconds));
});

test("== holds when the whole recomputed range prints as the stated value; <, >, <= and >= are decided at the printed values; an integer is exact, stated or not", { skip: !hasPython }, () => {
  // a range wide enough to hold the stated value and much else is undecided, never OK; one that misses it is DIFF
  const w = run()["wide ranges"] as Record<string, Rec>;
  for (const name of ["zero times a power", "ratio to a power", "quotient", "round of a half, 2", "round of a half, 3", "straddles a tie"])
    assert.deepEqual([w[name]!.verdict, w[name]!.why], ["UNDECIDED", ACROSS], name);
  assert.deepEqual(w["straddles a tie"]!.gives, ["1.405 to 1.515"]);
  assert.equal(w["misses whole"]!.verdict, "DIFF");
  // a range ending exactly on a tie prints as the stated value: 61.7/100 is 0.6165 to 0.6175, the 0.617 the paper prints
  assert.equal(v("percent converted"), "OK");
  // each of these is false, and none may come out OK
  for (const name of ["false: 0.4 == 0", "false: 0.5 == 1", "false: 0.4*3 == 1", "false: 99.6 == 100", "false: 1.44 < 1.4", "false: 7.5 < 7.5"])
    assert.equal(v(name), "DIFF", name);
  assert.deepEqual(verdicts()["false: 7.5 < 7.5"], { verdict: "DIFF", expr: ["7.5"], op: ["<"], gives: ["7.5"], prints: ["7.5"] });
  assert.deepEqual(verdicts()["false: 99.6 == 100"], { verdict: "DIFF", expr: ["99.6"], op: ["=="], gives: ["99.55 to 99.65"], prints: ["100"] });
  assert.equal(v("false: 7.5 > 7.5 inside expr"), "DIFF");
  assert.equal(v("true: 1.44 > 1.4"), "OK");
  assert.equal(v("true: 7.5 <= 7.5"), "OK");
});

test("every number is printed or measured; in expr a unit constant or a power of ten passes too", { skip: !hasPython }, () => {
  assert.equal(v("constant"), "OK");
  assert.equal(v("exponent power of ten"), "OK");
  // a power of ten is one by its value, however it is written: 0.01 is 1e-2
  assert.equal(v("decimal power of ten"), "OK");
  // a value code measured in a figure is known only when the claim's where cites that figure, and decides nothing
  for (const name of ["stated measured", "fraction, cited figure measures it", "fraction, cited among others", "measured in expr, cited"])
    assert.deepEqual([v(name), why(name)], ["UNDECIDED", MEASURED], name);
  // claims of one file share lookups by figures cited: Figure 1's 0.55 is not measured for a claim citing no figure
  assert.deepEqual(run()["shared lookups"], ["UNDECIDED", "UNPRINTED"]);
  assert.deepEqual(verdicts()["measured, no figure cited"], { verdict: "UNPRINTED", numbers: ["0.55"] });
  assert.deepEqual(verdicts()["measured, no where"], { verdict: "UNPRINTED", numbers: ["0.55"] });
  assert.deepEqual(verdicts()["fraction, cited figure lacks it"], { verdict: "UNPRINTED", numbers: ["0.25"] });
  assert.deepEqual(verdicts()["measured in expr, not cited"], { verdict: "UNPRINTED", numbers: ["0.8"] });
  assert.deepEqual(verdicts()["unprinted constant"], { verdict: "UNPRINTED", numbers: ["86400"] });
  assert.deepEqual(verdicts()["unprinted integer"], { verdict: "UNPRINTED", numbers: ["13"] });
  assert.deepEqual(verdicts()["physical constant"], { verdict: "UNPRINTED", numbers: ["299792458"] });
  assert.deepEqual(verdicts()["stated unprinted"], { verdict: "UNPRINTED", numbers: ["0.6170001"] });
  // the printed values disagree only when every number is the paper's
  assert.deepEqual(verdicts()["mismatch with an unprinted number"], { verdict: "UNPRINTED", numbers: ["199"] });
});

test("what the evaluator does not support is ERROR, with a reason of its own words; hostile input stops at a cap", { skip: !hasPython }, () => {
  const errors: Record<string, string> = {
    "list comprehension": "an expression other than arithmetic over numbers",
    name: "an expression other than arithmetic over numbers",
    attribute: "an expression other than arithmetic over numbers",
    complex: "an expression other than arithmetic over numbers",
    "floor division": "an operator other than + - * / and **",
    "underscore literal": "a number written other than as digits, a point and an exponent",
    "hex literal": "a number written other than as digits, a point and an exponent",
    "bare fraction": "a number written other than as digits, a point and an exponent",
    "trailing point": "a number written other than as digits, a point and an exponent",
    "huge exponent": "a number too long or with too large an exponent",
    "divisor holding 0": "a divisor that can be 0",
    "stated as text": "a stated value that is not a JSON number",
    "stated true": "a stated value that is not a JSON number",
    "unknown expect": "an expect other than match and mismatch",
    "op count": "an op other than ==, <, >, <= and >=, or not one per stated value",
    "not ASCII": "an expr too long or with a character outside ASCII",
    "too long": "an expr too long or with a character outside ASCII",
    "too many parts": "an expr with too many parts",
    "power past the size limit": "a power past the size limit",
    "exp past a float": "arithmetic past the evaluator's range",
  };
  for (const [name, why] of Object.entries(errors)) assert.deepEqual(verdicts()[name], { verdict: "ERROR", why }, name);
  const h = run().hostile as Record<string, string>;
  assert.equal(Object.keys(h).length, 9);
  assert.equal(h["7 ** 4096"], "ERROR");
  // the caps bound the work, so nine hostile expressions take milliseconds; a second is far above that on any load
  assert.ok(run().hostile_seconds < 1, String(run().hostile_seconds));
});

test("section 4 gives counts; check/claim_verdicts.json holds each verdict, and the worklist words each claim that is not OK", { skip: !hasPython }, () => {
  const f = run().file;
  assert.deepEqual([f.lines, f.failed], [["- FAIL; claims: 9 checked, 7 do not check", `- claims undecided: 2 (${MEASURED}: 1; ${ACROSS}: 1); a figure measurement decides no claim, and == holds only when the whole recomputed range prints as the stated value`], true]);
  assert.deepEqual(f.sidecar.claims.map((r: Rec) => r.verdict), ["PAPER", "OK", "DIFF", "STALE", "UNPRINTED", "ERROR", "DIFF", "UNDECIDED", "UNDECIDED"]);
  assert.equal(f.in_worklist, true);
  assert.deepEqual(f.worklist.map((w: { claim: number; verdict: string }) => [w.claim, w.verdict]), [[1, "PAPER"], [3, "DIFF"], [4, "STALE"], [5, "UNPRINTED"], [6, "ERROR"], [7, "DIFF"], [8, "UNDECIDED"], [9, "UNDECIDED"]]);
  const text = (i: number) => f.worklist.find((w: { claim: number }) => w.claim === i).instructions as string;
  // the printed values disagree, without blaming the authors
  assert.match(text(1), /^Claim 1: the printed values disagree: `100 \+ 200` gives 300, the paper prints 301\. /);
  assert.match(text(1), /without blaming the authors\.$/);
  assert.match(text(3), /^Claim 3 does not check: `30 \+ 10` gives 40, the paper prints 41\. /);
  assert.match(text(3), /a value the paper prints rounded is compared through round\(\) \(round\(41\/97\*100\) == 42 /);
  assert.match(text(4), /^Claim 4 has expect mismatch, but the printed values agree: /);
  assert.match(text(5), /: 86400\. Write each number in expr as the paper prints it, with no more digits than it prints, /);
  assert.equal(text(6), "Claim 6 cannot be evaluated: an expression other than arithmetic over numbers.");
  assert.match(text(8), /^Claim 8 is undecided: `0\.2 \+ 0\.4` gives 0\.5 to 0\.7, the paper prints 0\.6, and over every value /);
  assert.match(text(8), /compare through round\(\) \(round\(41\/97\*100\) == 42\); if the printed numbers cannot settle it, remove the claim\.$/);
  assert.match(text(9), /^Claim 9 rests on a value only a figure measurement gives: `0\.5` gives 0\.5, the paper prints 0\.55\. A value measured in a figure decides no claim; /);
  // < is decided at the printed value, so the line shows 2.5 itself
  assert.match(text(7), /`2\.5` gives 2\.5, the paper states < 0\.5\. /);
  // with claims.json gone the file is written again, so the worklist shows no earlier verdict
  assert.deepEqual(f.after_removal, [[["- none (no `agent/claims.json`)"], false], { version: 1, claims: [] }, []]);
  // with no witness no claim passes
  assert.deepEqual(f.no_witness, [["- FAIL; claims: the paper's numbers could not be read, so no claim is checked"], true]);
});

test("check/claim_verdicts.json is written only into a folder of the validator's own, and read only in its shape", { skip: !hasPython }, () => {
  const c = run();
  for (const name of ["symlink", "shared"]) {
    assert.deepEqual(c[name].check, [["- FAIL; claims: 1 checked, 1 does not check", "- FAIL; `check/claim_verdicts.json` could not be written"], true], name);
    assert.deepEqual(c[name].worklist, [], name);
  }
  assert.deepEqual(c.symlink.target, []);
  // a verdicts file in the shape the validator writes, which it did not write: read only from a folder and file of
  // its own (the last, as a control, is read)
  assert.deepEqual(c.forged, { "symlinked folder": 0, "shared folder": 0, "symlinked file": 0, "shared file": 0, "own folder and file": 1 });
  assert.deepEqual(c.shapes, {
    "as written": 1,
    "another version": 0,
    "a key more": 0,
    "a key missing": 0,
    "a verdict it never writes": 0,
    "undecided, as written": 1,
    "undecided, a reason it never writes": 0,
    "a list verdict": 0,
    "a number for a string": 0,
    "lengths differ": 0,
    "an extra top key": 0,
  });
});

test("no other check takes a number from claims.json", { skip: !hasPython }, () => {
  // a number only claims.json holds: overview.md and a figure transcription still fail it, the same with claims.json
  // there or not, and the claim itself fails the numbers rule
  const g = run().guard;
  assert.deepEqual(g.with, g.without);
  assert.deepEqual(g.with[1], ["agent text: numbers not in the paper"]);
  assert.equal(g.with[0].filter((l: string) => l.includes("['98765.4']")).length, 2);
  assert.deepEqual(g.claim, { verdict: "UNPRINTED", numbers: ["98765.4"] });

  // and in the code: only claims_check reads claims.json; prose_rules names it in its sets of agent file names (the
  // text rules read every agent file, and NOT_PROSE keeps this one out of the numbers rule) and in shown_as_markdown
  // (no reader puts its strings into Markdown), cli only in a heading.
  // The verdict file is claims_check's to write and cli's to read.
  const r = runPython([join(ROOT, "test/support/claims_readers.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  const readers = JSON.parse(r.stdout) as Record<string, [string, string][]>;
  assert.deepEqual(Object.keys(readers).sort(), ["claims_check.py", "cli.py", "prose_rules.py"]);
  assert.deepEqual(readers["prose_rules.py"], [["AGENT_TOP", "claims.json"], ["BUNDLE_FILES", "claims.json"], ["NOT_PROSE", "agent/claims.json"], ["shown_as_markdown", "agent/claims.json"]]);
  assert.deepEqual(readers["cli.py"], [["_claim_verdicts", "claim_verdicts.json"], ["cmd_worklist", "Claims in agent/claims.json ("]]);
  assert.deepEqual([...new Set(readers["claims_check.py"]!.map(([name]) => name))].sort(), ["SIDECAR", "_records"]);
});

test("agent text never words the paper's printed values or spellings as its or its authors' error: strong words in any sentence, weak words where the sentence names the source, a printed quotation excepted", { skip: !hasPython }, () => {
  const b = run().blame as Record<string, [string[], string[]]>;
  const line = (hits: string) => `- wording of the paper's printed values and spellings in agent files: FAIL (${hits}): where the printed values disagree, say so, without blaming the paper or its authors; a spelling kept from the paper is "as printed"`;
  const ok = [["- wording of the paper's printed values and spellings in agent files: OK"], []];
  for (const [name, got] of Object.entries(b)) {
    if (name.startsWith("passes: ")) assert.deepEqual(got, ok, name);
    else {
      assert.ok(name.startsWith("fails: "), name);
      assert.equal(got[0]!.length, 1, name);
      assert.ok(got[0]![0]!.startsWith(line("").slice(0, line("").indexOf("FAIL (") + 6)), name);
      assert.deepEqual(got[1], ["agent text: blame wording"], name);
    }
  }
  // each failing case names its word and file; look-alike letters and markup inside a word fold to the word
  const hit = (name: string) => b[name]![0]![0]!.match(/FAIL \((.*?)\): where/)![1];
  for (const [name, h] of [["fails: Cyrillic o", "typo in `agent/overview.md`"], ["fails: Greek omicron", "typo in `agent/overview.md`"],
    ["fails: fullwidth letters", "typo in `agent/overview.md`"], ["fails: a tag inside", "typo in `agent/overview.md`"],
    ["fails: misreported", "misreport in `agent/overview.md`"], ["fails: mistyped", "mistype in `agent/overview.md`"],
    ["fails: slip", "slip in `agent/overview.md`; the authors made in `agent/overview.md`"],
    ["fails: after a Notation subheading", "typo in `agent/overview.md`"], ["fails: titled Notes", "wrong in `agent/overview.md`"],
    ["fails: opened in a blockquote", "typo in `agent/overview.md`"], ["fails: in an equation file", "typo in `agent/equations/eq1.md`"],
    ["fails: a word outside the quotation", "typo in `agent/figures/fig1.md`"], ["fails: a quotation the PDF does not print", "wrong in `agent/figures/fig1.md`"],
    // a hyphen or space after mis, the verb err as a word, letters spaced apart, and a source named by number or letter
    ["fails: mis-printed", "misprint in `agent/overview.md`"], ["fails: mis stated", "misstate in `agent/overview.md`"],
    ["fails: err", "err in `agent/overview.md`"], ["fails: erred", "err in `agent/overview.md`"],
    ["fails: mislabelled", "mislabel in `agent/overview.md`"], ["fails: mistranscribed", "mistranscribe in `agent/overview.md`"],
    ["fails: letter-spaced", "typo in `agent/overview.md`"], ["fails: letter-spaced with hyphens", "typo in `agent/overview.md`"],
    ["fails: letter-spaced, weak", "wrong in `agent/overview.md`"], ["fails: an error in Table 2", "error in `agent/overview.md`"],
    ["fails: a lettered equation", "wrong in `agent/overview.md`"], ["fails: a printed quotation of three words", "wrong in `agent/figures/fig1.md`"]] as const)
    assert.equal(hit(name), h, name);
  // the cases cover every strong and weak word, and the weak ones also pass where no source is named
  assert.equal(Object.keys(b).filter((k) => k.startsWith("fails: ")).length, 65);
  assert.equal(Object.keys(b).filter((k) => k.startsWith("passes: ")).length, 14);
});

test("a where cites a figure by its number, with a panel letter or in a list of any length; a range cites its ends; a supplementary or Extended Data figure is never the main one", { skip: !hasPython }, () => {
  assert.deepEqual(run().cited, {
    "Figure 1": ["fig1"],
    "see Figure 1.": ["fig1"],
    "Fig. 2b": ["fig2"],
    "Fig. 2B": ["fig2"],
    "Fig.3": ["fig3"],
    "figure 3 caption vs Table 4": ["fig3"],
    "Figs. 1 and 3": ["fig1", "fig3"],
    "Figures 2-4": ["fig2", "fig4"],
    "Figures 2\u20134": ["fig2", "fig4"],
    "Figure 1a and 2": ["fig1", "fig2"],
    "Figure S1 (measured)": ["figS1"],
    "Fig. C.1": ["figC.1"],
    "Figure 10": ["fig10"],
    "Table 1": [],
    "Figure": [],
    "Eq. (2)": [],
    "Section 3, Figure 22": [],
    "Figs. 1, 2, and 3": ["fig1", "fig2", "fig3"],
    "Figures 1, 2, 3 and 4": ["fig1", "fig2", "fig3", "fig4"],
    "Figs. 1, 3, or 5": ["fig1", "fig3", "fig5"],
    "Figures 1, 2 & 4": ["fig1", "fig2", "fig4"],
    "Supplementary Figure 2": ["figS2"],
    "Supplementary Fig. S2b": ["figS2"],
    "Supplemental Figs. 1 and 2": ["figS1", "figS2"],
    "Supp. Fig. 1": ["figS1"],
    "Extended Data Fig. 5": ["figED5"],
    "Extended Data Figures 2 and 5": ["figED5"],
    "Figure 2 and Supplementary Figure 1": ["fig2", "figS1"],
    "Suppl. Fig. 1": ["figS1"],
    "Supp Fig 1": ["figS1"],
    "SI Fig. 1": ["figS1"],
    "Supplementary Information Fig. 1": ["figS1"],
    "Supplementary Material, Figure 1": ["figS1"],
    "Figure 1 of the Supplement": ["figS1"],
    "Figure 1 in the SI": ["figS1"],
    "Fig. S-1": ["figS1"],
    "Figs. S-1 and S-2": ["figS1", "figS2"],
    "Figure 2 ordering": ["fig2"],
    "Figure 3 and Table 1": ["fig3"],
    "not a string": [],
  });
  // the third of three figures is cited, and a supplementary figure's values count for it and not the main one's
  for (const name of ["third figure cited", "supplementary figure", "supplementary label with a hyphen"])
    assert.deepEqual([v(name), why(name)], ["UNDECIDED", MEASURED], name);
  for (const name of ["supplementary figure, not the main one", ...["Suppl. Fig. 1", "Supp Fig 1", "SI Fig. 1", "Supplementary Information Fig. 1",
    "Supplementary Material, Figure 1", "Figure 1 of the Supplement", "Figure 1 in the SI"].map((w) => `supplementary marker: ${w}`)])
    assert.deepEqual(verdicts()[name], { verdict: "UNPRINTED", numbers: ["0.55"] }, name);
});

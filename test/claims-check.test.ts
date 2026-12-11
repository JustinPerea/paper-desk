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

test("how exact a number is comes from its printed digits, and the claim's tol is not read", { skip: !hasPython }, () => {
  for (const name of ["decimals add", "percent converted", "thousands converted", "trailing zero, within", "integers exact, OK", "less than", "several", "one expr, several values", "e-notation decimal"])
    assert.equal(v(name), "OK", name);
  // 1.250 is 1.2495 to 1.2505, which 1.26 misses; 30 + 10 is exactly 40
  assert.deepEqual(verdicts()["trailing zero kept"], { verdict: "DIFF", expr: ["1.26"], op: ["=="], gives: ["1.255 to 1.265"], prints: ["1.250"] });
  assert.deepEqual(verdicts()["integers exact"], { verdict: "DIFF", expr: ["30 + 10"], op: ["=="], gives: ["40"], prints: ["41"] });
  assert.equal(v("less than, false"), "DIFF");
  // a wide tol passes no false statement, and a zero tol turns no rounding into a disagreement
  assert.equal(v("wide tol"), "DIFF");
  assert.equal(v("zero tol on rounding"), "STALE");
  assert.equal(v("printed values disagree"), "PAPER");
  assert.equal(v("stale"), "STALE");
  // a bare power of ten is exact: 3 * 1e9 misses a printed 3.3e9
  assert.deepEqual(verdicts()["power of ten exact"]!.gives, ["3e+09"]);
  assert.equal(v("power of ten exact"), "DIFF");
});

test("the arithmetic is exact over fractions, round takes a half away from zero, and the functions round outward", { skip: !hasPython }, () => {
  for (const name of ["exact comparison", "== within the printed precision", "round half up", "round half down", "round places", "functions", "sqrt", "non-integer power", "exp and log"])
    assert.equal(v(name), "OK", name);
  // the README's and the worklist's examples: a value printed rounded checks through round(), and only through it
  for (const kind of ["percentage", "power"]) {
    assert.equal(v(`printed rounded, ${kind}`), "OK", kind);
    assert.equal(v(`printed rounded, ${kind} without round`), "DIFF", kind);
  }
  assert.deepEqual(verdicts()["comparison undecided"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
  // a printed mantissa with decimals stands for its rounding, in e-notation too; an integer mantissa is exact
  assert.equal(v("e-notation with decimals"), "OK");
  assert.equal(v("e-notation, exact mantissa"), "DIFF");
  // a mismatch claim is PAPER when one stated value of several disagrees
  assert.equal(v("mismatch, one of two disagrees"), "PAPER");
  // the bounds hold the true value: arguments go outward to floats first, results one float outward after
  assert.equal(v("log of a value near 1"), "OK");
  assert.equal(v("square of a root"), "OK");
  assert.deepEqual(run()["cube root holds 1e100"], [true, true]);
  assert.equal(run()["log near 1 holds the true value"], true);
  // 1e300 ** (1/3) is 1e100 exactly: >= is true, and no float evaluation may call it false
  assert.deepEqual(verdicts()["cube root, at its bound"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
  assert.deepEqual(verdicts()["stated comparison undecided"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
});

test("how exact a number is comes from the paper's printing of it; a measured value is never exact, and never a witness for PAPER", { skip: !hasPython }, () => {
  const p = run().precision as Record<string, Rec>;
  assert.deepEqual(p["finer than printed"], { verdict: "UNPRINTED", numbers: ["0.330"] });
  // the same claim reaches the same verdict however it spells the paper's 1.000
  assert.equal(p["as printed"]!.verdict, "STALE");
  assert.equal(p["as printed, written 1"]!.verdict, "STALE");
  assert.deepEqual(p["precision from the paper"], { verdict: "DIFF", expr: ["0.75"], op: ["=="], gives: ["0.7495 to 0.7505"], prints: ["0.7531"] });
  assert.equal(p["coarsest printing"]!.verdict, "OK");
  assert.equal(p["measured integer"]!.verdict, "OK");
  assert.deepEqual(p["measured, inequality"], { verdict: "ERROR", why: "a comparison the evaluator cannot decide" });
  assert.deepEqual(p["mismatch on a measured value"], { verdict: "UNPRINTED", numbers: ["17"] });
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
  const caps = run().caps;
  assert.deepEqual(caps["over 256 KB"], [["- FAIL; `agent/claims.json` is over 256 KB"], true]);
  assert.deepEqual(caps["201 claims"], [["- FAIL; `agent/claims.json` lists more than 200 claims"], true]);
  assert.equal(caps["200 claims"][1], false);
  assert.deepEqual(caps["4001 numbers"], [["- FAIL; `agent/claims.json` holds more than 4000 distinct numbers"], true]);
});

test("a claim may use 0, 1, 2, 12, 24, 60, 365, 3600, 1024 and powers of ten unprinted, and no other number; each size cap refuses on its own", { skip: !hasPython }, () => {
  const r = run();
  const ok = ["0", "1", "2", "12", "24", "60", "365", "1024", "3600", "10", "1000", "1e5", "1E-3", "1e300"];
  const not = ["3", "7", "20", "300", "1001", "2e3", "1.0e3", "10.0", "01", "1e1000"];
  assert.deepEqual(r.constants, Object.fromEntries([...ok.map((k) => [k, "OK"]), ...not.map((k) => [k, k === "01" || k === "1e1000" ? "ERROR" : "UNPRINTED"])]));
  assert.deepEqual(r["size caps"], {
    "2 ** 5000": { verdict: "ERROR", why: "a power past the size limit" },
    "1e300 * 1e300 * 1e300 * 1e300 * 1e300": { verdict: "ERROR", why: "a value past the size limit" },
    "1e300 * 1e300 * 1e300 * 1e300": r["size caps"]["1e300 * 1e300 * 1e300 * 1e300"],
  });
  assert.equal(r["size caps"]["1e300 * 1e300 * 1e300 * 1e300"].verdict, "DIFF");
});

test("== holds within the printed precision; <, >, <= and >= are decided at the printed values; an integer is exact, stated or not", { skip: !hasPython }, () => {
  // each of these is false, and none may come out OK
  for (const name of ["false: 0.4 == 0", "false: 0.5 == 1", "false: 0.4*3 == 1", "false: 99.6 == 100", "false: 1.44 < 1.4", "false: 7.5 < 7.5"])
    assert.equal(v(name), "DIFF", name);
  assert.deepEqual(verdicts()["false: 7.5 < 7.5"], { verdict: "DIFF", expr: ["7.5"], op: ["<"], gives: ["7.5"], prints: ["7.5"] });
  assert.deepEqual(verdicts()["false: 99.6 == 100"], { verdict: "DIFF", expr: ["99.6"], op: ["=="], gives: ["99.55 to 99.65"], prints: ["100"] });
  assert.equal(v("false: 7.5 > 7.5 inside expr"), "DIFF");
  assert.equal(v("true: 1.44 > 1.4"), "OK");
  assert.equal(v("true: 7.5 <= 7.5"), "OK");
  // 1e2 stands for 100 alone, so 101 misses it
  assert.deepEqual(verdicts()["stated power of ten exact"], { verdict: "DIFF", expr: ["100 + 1"], op: ["=="], gives: ["101"], prints: ["1e2"] });
});

test("every number is printed or measured; in expr a unit constant or a power of ten passes too", { skip: !hasPython }, () => {
  assert.equal(v("constant"), "OK");
  assert.equal(v("exponent power of ten"), "OK");
  // a value code measured in a figure is a witness only when the claim's where cites that figure
  for (const name of ["stated measured", "fraction, cited figure measures it", "fraction, cited among others", "measured in expr, cited"])
    assert.equal(v(name), "OK", name);
  assert.deepEqual(verdicts()["measured, no figure cited"], { verdict: "UNPRINTED", numbers: ["0.55"] });
  assert.deepEqual(verdicts()["measured, no where"], { verdict: "UNPRINTED", numbers: ["0.55"] });
  assert.deepEqual(verdicts()["fraction, cited figure lacks it"], { verdict: "UNPRINTED", numbers: ["0.25"] });
  assert.deepEqual(verdicts()["measured in expr, not cited"], { verdict: "UNPRINTED", numbers: ["0.8"] });
  assert.deepEqual(verdicts()["unprinted constant"], { verdict: "UNPRINTED", numbers: ["86400"] });
  assert.deepEqual(verdicts()["unprinted integer"], { verdict: "UNPRINTED", numbers: ["13"] });
  // a power of ten written as a decimal is a printed number like any other
  assert.deepEqual(verdicts()["decimal power of ten unprinted"], { verdict: "UNPRINTED", numbers: ["0.01"] });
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
  assert.deepEqual([f.lines, f.failed], [["- FAIL; claims: 7 checked, 5 do not check"], true]);
  assert.deepEqual(f.sidecar.claims.map((r: Rec) => r.verdict), ["PAPER", "OK", "DIFF", "STALE", "UNPRINTED", "ERROR", "DIFF"]);
  assert.equal(f.in_worklist, true);
  assert.deepEqual(f.worklist.map((w: { claim: number; verdict: string }) => [w.claim, w.verdict]), [[1, "PAPER"], [3, "DIFF"], [4, "STALE"], [5, "UNPRINTED"], [6, "ERROR"], [7, "DIFF"]]);
  const text = (i: number) => f.worklist.find((w: { claim: number }) => w.claim === i).instructions as string;
  // the printed values disagree, without blaming the authors
  assert.match(text(1), /^Claim 1: the printed values disagree: `100 \+ 200` gives 300, the paper prints 301\. /);
  assert.match(text(1), /without blaming the authors\.$/);
  assert.match(text(3), /^Claim 3 does not check: `30 \+ 10` gives 40, the paper prints 41\. /);
  assert.match(text(3), /a value the paper prints rounded is compared through round\(\) \(round\(41\/97\*100\) == 42 /);
  assert.match(text(4), /^Claim 4 has expect mismatch, but the printed values agree: /);
  assert.match(text(5), /: 86400\. Write each number in expr as the paper prints it, with no more digits than it prints, /);
  assert.equal(text(6), "Claim 6 cannot be evaluated: an expression other than arithmetic over numbers.");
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

test("the Extraction notes, under any heading form and to the next heading at their level, never word a disagreement as the authors' error; a bare error passes, and so does text outside the notes", { skip: !hasPython }, () => {
  const b = run().blame as Record<string, [string[], string[]]>;
  const line = (words: string) => `- wording of the Extraction notes in \`agent/overview.md\`: FAIL (${words}): where the printed values disagree, say so, without blaming the authors; a spelling kept from the paper is "as printed"`;
  const fails = (words: string) => [[line(words)], ["agent text: blame wording"]];
  const ok = [["- wording of the Extraction notes in `agent/overview.md`: OK"], []];
  const expect: Record<string, unknown> = {
    "fails: typo": fails("typo"),
    "fails: typos": fails("typo"),
    "fails: mistake": fails("mistake"),
    "fails: erroneous": fails("erroneous"),
    "fails: erroneously": fails("erroneous"),
    "fails: incorrect": fails("incorrect"),
    "fails: incorrectly": fails("incorrect"),
    "fails: the authors made": fails("the authors made"),
    "fails: the authors got": fails("the authors got"),
    // read in what a viewer shows as well, so markup inside a word does not hide it
    "fails: emphasis inside": fails("typo"),
    "fails: a tag inside": fails("typo"),
    "passes: error rate": ok,
    "passes: error bars": ok,
    "passes: before the notes": ok,
    "passes: in the next part": ok,
    "passes: a bold note inside": ok,
    "fails: after a bold note inside": fails("mistake"),
    "fails: as a heading": fails("the authors got"),
    "fails: misprint": fails("misprint"),
    "fails: misprinted": fails("misprint"),
    "fails: wrong": fails("wrong"),
    "fails: wrongly": fails("wrong"),
    "fails: erratum": fails("erratum"),
    "fails: errata": fails("erratum"),
    "fails: erred": fails("erred"),
    "fails: typographical error": fails("typographical error"),
    "fails: authors' error": fails("error"),
    "fails: error by the authors": fails("error"),
    "fails: printing error": fails("error"),
    "fails: error in the table": fails("error"),
    "fails: in error": fails("error"),
    "passes: rounding error": ok,
    "passes: test error": ok,
    "fails: setext heading": fails("mistake"),
    "fails: setext heading, dashes": fails("mistake"),
    "fails: notes on extraction": fails("mistake"),
    "fails: a plain label line": fails("mistake"),
    "fails: a plain label line, then text": fails("mistake"),
    "fails: an html heading": fails("mistake"),
    "fails: after a subheading": fails("mistake"),
    "fails: after a setext subheading": fails("mistake"),
    "fails: after an html subheading": fails("mistake"),
    "passes: after a heading at the same level": ok,
    "passes: after a setext heading": ok,
    "passes: after an html heading at the same level": ok,
    "passes: after another part's plain label": ok,
    "passes: after another part's subheading": ok,
    "passes: a list item over a rule": ok,
    "passes: a sentence that only starts with the title": [[], []],
    "no notes": [[], []],
    "passes: the worklist's instructions": ok,
    "passes: spellings kept as printed": ok,
  };
  assert.deepEqual(b, expect);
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
    "Figure 2 ordering": ["fig2"],
    "Figure 3 and Table 1": ["fig3"],
    "not a string": [],
  });
  // the third of three figures is cited, and a supplementary figure's values count for it and not the main one's
  assert.equal(v("third figure cited"), "OK");
  assert.equal(v("supplementary figure"), "OK");
  assert.deepEqual(verdicts()["supplementary figure, not the main one"], { verdict: "UNPRINTED", numbers: ["0.55"] });
});

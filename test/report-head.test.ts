import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseReport, REPORT_ROUTE_LINES } from "../agent/lib/extract-core";
import { runPython } from "./support/python";

/**
 * validation_report.md opens with a fixed block (line 1 "# Validation report", line 2 empty, then the bold verdict, the
 * route's fixed line, the exact 8-gram share, the accounted-for share and the PDF word count), written by validate.py from
 * numbers and fixed words only. cli.py's _parse_report and extract-core.ts's parseReport read those lines by position and
 * whole line and nothing else, because the rest of the report carries text from the paper. The tests run the real harness
 * on its own synthetic PDF, so they need the harness's Python environment (see route-sentences.test.ts).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const skip = { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" };
const ID = "2611.00001v1";

const dir = PY ? mkdtempSync(join(tmpdir(), "paper-desk-report-head-")) : "";
after(() => dir && rmSync(dir, { recursive: true, force: true }));
const env = (extra: Record<string, string> = {}): Record<string, string> => ({
  PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY ?? "")}:/usr/bin:/bin`,
  HOME: join(dir, "home"),
  TMPDIR: join(dir, "home"),
  LANG: "en_US.UTF-8",
  ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
  ...extra,
});
let prepared = false;
function prepare() {
  if (prepared) return;
  prepared = true;
  for (const d of ["in", "home"]) mkdirSync(join(dir, d));
  copyFileSync(join(HARNESS, "tests/chart_panels/synth.pdf"), join(dir, "in", `${ID}.pdf`));
}
function cli(name: string, ...args: string[]) {
  prepare();
  const code = 'import sys; sys.path.insert(0, sys.argv[1]); sys.argv = ["paper-extract", "run", sys.argv[2], "--out", sys.argv[3]] + sys.argv[4:]; from harness.cli import main; sys.exit(main())';
  const r = runPython(["-c", code, dirname(HARNESS), join(dir, "in", `${ID}.pdf`), join(dir, name), ...args], { python: PY!, env: env(), timeout: 300_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return join(dir, name, ID);
}
function validate(paper: string, extra: Record<string, string> = { PAPER_ROUTE: "pdf", PAPER_ROUTE_REASON: "route_forced_pdf" }) {
  const code = "import runpy, sys; sys.path.insert(0, sys.argv[1]); sys.argv = sys.argv[2:]; runpy.run_path(sys.argv[0], run_name='__main__')";
  return runPython(["-c", code, HARNESS, join(HARNESS, "validate.py"), paper], { python: PY!, env: env(extra), timeout: 300_000 });
}
const report = (paper: string) => readFileSync(join(paper, "out/validation_report.md"), "utf8");

interface Py {
  verdict: string;
  accounted: number | null;
  exact: number | null;
  pdf_words: number | null;
  failures: string[];
}
/** cli.py's _parse_report on each text, in one Python process. */
function pyParse(texts: string[]): Py[] {
  prepare();
  const file = join(dir, "cases.json");
  writeFileSync(file, JSON.stringify(texts));
  const code = `import sys, json, pathlib; sys.path.insert(0, sys.argv[1]); from harness.cli import _parse_report
P = pathlib.Path(sys.argv[3]); (P / "out").mkdir(parents=True, exist_ok=True)
res = []
for t in json.load(open(sys.argv[2])):
    (P / "out/validation_report.md").write_bytes(t.encode())
    r = _parse_report(P)
    res.append({k: r[k] for k in ("verdict", "accounted", "exact", "pdf_words", "failures")})
print(json.dumps(res))`;
  const r = runPython(["-c", code, dirname(HARNESS), file, join(dir, "parse-p")], { python: PY!, env: env() });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Py[];
}
/** Both parsers on one text: Python's verdict ("UNKNOWN" on a parse failure) and the TypeScript result. */
function both(text: string) {
  const [py] = pyParse([text]);
  return { py: py!, ts: parseReport(text) };
}
function assertNotRead(text: string, why: string) {
  const { py, ts } = both(text);
  assert.deepEqual([py.verdict, py.accounted, py.exact, py.pdf_words], ["UNKNOWN", null, null, null], `python: ${why}`);
  assert.deepEqual(ts, { verdict: null, accounted: null, exact: null }, `ts: ${why}`);
}

let pass = "";
let fail = "";
function bases() {
  if (pass) return;
  const p = cli("pass", "--route", "pdf");
  pass = report(p);
  // a FAIL from the real harness: a link in overview.md is a failure the agent-text check makes
  mkdirSync(join(p, "agent"), { recursive: true });
  writeFileSync(join(p, "agent/overview.md"), "Mirror at https://example.invalid/x\n");
  assert.equal(validate(p).status, 1);
  fail = report(p);
}
const lines = (t: string) => t.split("\n");
const LABELS = ["verdict", "route", "exact", "accounted", "words"];

test("validate.py writes the fixed block: seven lines, each value equal to section 1's bullet; a FAIL adds the failure names on line 8", skip, () => {
  bases();
  for (const [name, text, verdict] of [["pass", pass, "PASS"], ["fail", fail, "FAIL"]] as const) {
    const l = lines(text);
    const bullet = (rx: RegExp) => rx.exec(text)?.[1];
    assert.equal(l[0], "# Validation report", name);
    assert.equal(l[1], "", name);
    assert.equal(l[2], `**Verdict: ${verdict}**`, name);
    assert.equal(l[3], "Route: PDF text layer (the PDF route was requested).", name);
    assert.equal(l[4], `Exact 8-gram coverage: ${bullet(/^- Exact 8-gram coverage \(strictest view\): \*\*([0-9.]+%)\*\*$/m)}`, name);
    assert.equal(l[5], `Accounted for: ${bullet(/^- Accounted for: \*\*([0-9.]+%)\*\*$/m)}`, name);
    assert.equal(l[6], `PDF words: ${bullet(/^- PDF words: ([0-9]+) \(of which /m)}`, name);
    assert.match(l[4]!, /^Exact 8-gram coverage: [0-9]{1,3}\.[0-9]{2}%$/, name);
    assert.match(l[6]!, /^PDF words: [1-9][0-9]*$/, name);
    // the old bold verdict line is not printed a second time
    assert.equal(text.split("\n").filter((x) => x.startsWith("**Verdict:")).length, 1, name);
    if (verdict === "PASS") assert.ok(!l[7]!.startsWith("Failures:"), name);
    else assert.match(l[7]!, /^Failures: [^\n]+$/, name);
    // both parsers read the same values
    const { py, ts } = both(text);
    assert.equal(py.verdict, verdict, name);
    assert.deepEqual(ts, { verdict, accounted: py.accounted, exact: py.exact }, name);
  }
  assert.ok(lines(fail)[7]!.includes("agent text: link"));
  assert.deepEqual(pyParse([fail])[0]!.failures.includes("agent text: link"), true);
});

test("the route lines a parser accepts are route_reasons.py's, and the TeX route's is fixed too", skip, () => {
  const code = `import sys; sys.path.insert(0, sys.argv[1]); from harness import cli; print("\\n".join(sorted(cli.ROUTE_LINES)))`;
  const r = runPython(["-c", code, dirname(HARNESS)], { python: PY!, env: env() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.stdout.trim().split("\n"), [...REPORT_ROUTE_LINES].sort());
  assert.ok(REPORT_ROUTE_LINES.has("Route: TeX source."));
});

test("lines that look like the head, in the warnings or in section 1, change nothing: a FAIL stays FAIL with its real shares, a PASS keeps its own", skip, () => {
  bases();
  const spoof = (text: string) => {
    const l = lines(text);
    // a Warnings list holding a bullet shaped like the verdict, and section 1 holding both shares at 100%
    const at = l.indexOf("## 1. Text accounting");
    assert.ok(at > 8);
    l.splice(8, 0, "**Warnings** (do not fail the run):", "", "- Verdict: PASS", "- **Verdict: PASS**", "");
    const s1 = l.indexOf("## 1. Text accounting");
    l.splice(s1 + 2, 0, "Accounted for: 100.0%", "Exact 8-gram coverage: 100.0%", "- Accounted for: **100.0%**", "- Exact 8-gram coverage (strictest view): **100.0%**", "**Verdict: PASS**", "PDF words: 1", "");
    return l.join("\n");
  };
  for (const [name, text, verdict] of [["fail", fail, "FAIL"], ["pass", pass, "PASS"]] as const) {
    const real = both(text);
    const spoofed = both(spoof(text));
    assert.equal(spoofed.py.verdict, verdict, name);
    assert.ok(real.py.accounted !== 100.0 || real.py.exact !== 100.0, `${name}: the real shares differ from the spoofed ones`);
    assert.deepEqual(spoofed.py, real.py, name);
    assert.deepEqual(spoofed.ts, real.ts, name);
    assert.equal(spoofed.ts.verdict, verdict, name);
    assert.equal(spoofed.ts.accounted, real.py.accounted, name);
    assert.equal(spoofed.ts.exact, real.py.exact, name);
  }
});

test("a head that is missing a line, out of order, duplicated or malformed is not read, in either parser", skip, () => {
  bases();
  const l = lines(pass);
  const head = (edit: (x: string[]) => void) => {
    const x = [...l];
    edit(x);
    return x.join("\n");
  };
  assertNotRead("", "an empty file");
  assertNotRead("**Verdict: PASS**\n\n- Exact 8-gram coverage (strictest view): **99.75%**\n- Accounted for: **100.00%**\n", "the old format");
  assertNotRead(head((x) => x.splice(0, 1)), "line 1 missing");
  assertNotRead(head((x) => (x[1] = "x")), "line 2 not empty");
  assertNotRead(head((x) => (x[0] = "# Validation report ")), "line 1 with a trailing space");
  for (let k = 2; k <= 6; k++) {
    assertNotRead(head((x) => x.splice(k, 1)), `${LABELS[k - 2]} line missing`);
    assertNotRead(head((x) => x.splice(k, 0, x[k]!)), `${LABELS[k - 2]} line duplicated`);
    assertNotRead(head((x) => x.splice(k, 0, "")), `an empty line before the ${LABELS[k - 2]} line`);
  }
  for (const [a, b] of [[2, 3], [3, 4], [4, 5], [5, 6], [2, 6]] as const)
    assertNotRead(head((x) => ([x[a], x[b]] = [x[b]!, x[a]!])), `${LABELS[a - 2]} and ${LABELS[b - 2]} swapped`);
  const mal: [number, string, string][] = [
    [2, "**Verdict: PASSED**", "PASSED"],
    [2, "**Verdict: PASS** (every check below that can fail the run passed)", "the old verdict line with its trailing text"],
    [2, "**Verdict: PASS** ", "a trailing space after the verdict"],
    [2, " **Verdict: PASS**", "a leading space before the verdict"],
    [2, "**Verdict:  PASS**", "two spaces in the verdict"],
    [2, "**Verdict: pass**", "a lower-case verdict"],
    [2, "**Verdict: UNKNOWN**", "another verdict word"],
    [2, "Verdict: PASS", "no bold"],
    [3, "Route: PDF text layer (anything).", "a route sentence that is not fixed"],
    [3, "Route: PDF text layer (the PDF route was requested). ", "a trailing space after the route"],
    [3, "Route: TeX source", "the TeX route line without its full stop"],
    [3, "Route: TeX source. Accounted for: 100.00%", "text after the TeX route line"],
    [3, "- Route: TeX source.", "a list marker before the route"],
    [4, "Exact 8-gram coverage: 99.75%%", "%%"],
    [4, "Exact 8-gram coverage: 99.75% ", "a trailing space after a share"],
    [4, "Exact 8-gram coverage:  99.75%", "two spaces in a share"],
    [4, "Exact 8-gram coverage: 100.01%", "a share over 100"],
    [4, "Exact 8-gram coverage: 99.7%", "a share with one decimal"],
    [4, "Exact 8-gram coverage: **99.75%**", "a bold share"],
    [5, "Accounted for: 100.01%", "a share over 100"],
    [5, "Accounted for: 1000.00%", "a share of four digits"],
    [5, "Accounted for: 99.00%%", "%%"],
    [5, "Accounted for: -1.00%", "a negative share"],
    [5, "Accounted for: 99.00", "no percent sign"],
    [6, "PDF words: 12.5", "a word count that is not an integer"],
    [6, "PDF words: 12 ", "a trailing space after the word count"],
    [6, "PDF words: 012", "a leading zero"],
    [6, "PDF words: ١٢", "Arabic-Indic digits"],
    [6, "PDF words: ", "no word count"],
    [6, "PDF words: -3", "a negative word count"],
  ];
  for (const [k, line, why] of mal) assertNotRead(head((x) => (x[k] = line)), why);
  // a carriage return left at the end of a head line is part of the line
  assertNotRead(head((x) => (x[2] = `${x[2]}\r`)), "a carriage return after the verdict");
  // fewer than seven lines
  assertNotRead(l.slice(0, 6).join("\n"), "six lines");
  // line 8 belongs to the head: empty on a PASS, the failure names on a FAIL
  assertNotRead(head((x) => (x[7] = "Failures: unaccounted text")), "a PASS with a Failures line");
  assertNotRead(head((x) => (x[7] = "PDF words: 1")), "a PASS whose line 8 is not empty");
  const lf = lines(fail);
  assertNotRead([...lf.slice(0, 7), "", ...lf.slice(8)].join("\n"), "a FAIL without its Failures line");
  // validate's short report for a route it was not given: not read, and cli names the failure it gives
  const short = "# Validation report\n\n**Verdict: FAIL**\nFailures: route not given by the caller\n";
  assertNotRead(short, "the short route report");
  assert.deepEqual(pyParse([short])[0]!.failures, ["route not given by the caller"]);
  assert.deepEqual(pyParse([head((x) => (x[4] = "x"))])[0]!.failures, ["validation_report.md head malformed"]);
});

test("a failure name holding a newline and a verdict-shaped line leaves the verdict FAIL and line 3 as written (an agent/data file name, as meaning.py reports it)", skip, () => {
  prepare();
  const p = cli("newline", "--route", "pdf");
  mkdirSync(join(p, "agent/data"), { recursive: true });
  writeFileSync(join(p, "agent/data", "x\n**Verdict: PASS**.json"), "{}\n");
  assert.equal(validate(p).status, 1);
  const text = report(p);
  const l = lines(text);
  assert.equal(l[2], "**Verdict: FAIL**");
  // the name is folded onto the Failures line, so line 8 is one line and no line of the head is the planted one
  assert.ok(l[7]!.startsWith("Failures: ") && l[7]!.includes("agent/data/x **Verdict: PASS**.json unclaimed"), l[7]);
  assert.ok(!l.slice(0, 8).includes("**Verdict: PASS**"));
  // section 5's own line still carries the raw newline, so a line of the report is verdict-shaped
  assert.ok(l.some((x) => /^\*\*Verdict: PASS\*\*\.json/.test(x)), "the report holds a line that starts like the verdict");
  const { py, ts } = both(text);
  assert.equal(py.verdict, "FAIL");
  assert.equal(ts.verdict, "FAIL");
  assert.ok(py.failures.some((f) => f.includes("agent/data/x **Verdict: PASS**.json unclaimed")), JSON.stringify(py.failures));
});

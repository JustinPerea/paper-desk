import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The verifier (validate.py) grades a bundle from references it makes itself, from the PDF, and not from what the
 * extraction wrote into work/ or out/.
 *
 * Page furniture. furniture.py reads the PDF's own lines and names the ones the text accounting leaves out: page
 * numbers, running heads and feet, arXiv's margin stamp, and table header rows printed again on a continuation page.
 * The manifest's furniture list is compared with that and reported by page and kind; a line it names that the rules
 * do not call furniture stays in the accounting. test/support/furniture_cases.py runs the rules on synthetic pages;
 * test/support/verifier_references.py builds a synthetic paper, writes a passing bundle for it, then grades one
 * change at a time with the real validate.py.
 *
 * Printed objects. refgeom.py opens raw/paper.pdf and lists the figure and table captions, equation numbers and
 * numbered reference entries its pages print; each must be in paper.md. test/support/refgeom_cases.py runs it on
 * small PDFs made for the test; a second synthetic paper in verifier_references.py grades bundles that write a
 * printed object another way, with the manifest to match.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Row = [page: number, text: string, reason: string | null];
let cases: Record<string, unknown> | undefined;
function furniture(): Record<string, unknown> {
  if (!cases) {
    const r = runPython([join(ROOT, "test/support/furniture_cases.py"), HARNESS]);
    assert.equal(r.status, 0, r.stderr);
    cases = JSON.parse(r.stdout) as Record<string, unknown>;
  }
  return cases;
}
const rows = (name: string): Row[] => {
  const v = furniture()[name] as Row[] | undefined;
  assert.ok(v && v.length > 0, `no lines for case "${name}"`);
  return v;
};
const reasons = (name: string) => [...new Set(rows(name).map(([, , r]) => r))];

test("page numbers are furniture where a segment prints them, a supplement numbered from 1 again included", { skip: !hasPython }, () => {
  assert.deepEqual(reasons("page numbers at the foot"), ["page number"]);
  assert.deepEqual(reasons("a supplement numbered from 1 again"), ["page number"]);
  assert.deepEqual(furniture()["a supplement numbered from 1 again: numbers"], [1, 2, 3, 4, 5, 6, 7, 8, 1, 2, 3, 4]);
  assert.deepEqual(furniture()["a supplement numbered from 1 again: offsets"], [0, -8]);
});

test("a number off a segment is no page number: figure ticks at different heights, decimals in a table, nothing below 1", { skip: !hasPython }, () => {
  assert.deepEqual(reasons("figure ticks 1, 2, 3 at different heights"), [null]);
  assert.deepEqual(furniture()["figure ticks 1, 2, 3 at different heights: numbers"], Array(9).fill(null));
  assert.deepEqual(furniture()["table values 90.4, 91.2, 92.7 at one height: numbers"], Array(9).fill(null));
  assert.deepEqual(furniture()["offset -1: numbers"], [null, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test("running heads and feet: the page number inside them, a date holding a page's number, a head cut into pieces, alternating heads", { skip: !hasPython }, () => {
  for (const name of ["041207-N feet", "page N of 15", "a date that holds page 12's number", "alternating heads"]) {
    assert.deepEqual(reasons(name), ["running head"], name);
  }
  const prl = rows("letter-spaced head cut into pieces");
  assert.deepEqual([...new Set(prl.filter(([p]) => p === 10 || p === 11).map(([, , r]) => r))], ["running-head piece"]);
  assert.deepEqual([...new Set(prl.filter(([p]) => p !== 10 && p !== 11).map(([, , r]) => r))], ["running head"]);
});

test("lines that stay paper text: too few pages, something beyond them, a body line at a page's top, the title, line numbers", { skip: !hasPython }, () => {
  for (const name of [
    "a table row repeated on 2 of 12 pages",
    "a table row repeated on 6 pages above its table's rule",
    "an equation line at the top of a page",
    "a heading at the top of a page",
    "a section head on 8 of 40 pages",
    "a table header under its top rule",
  ]) {
    assert.deepEqual(reasons(name), [null], name);
  }
  // the title on page 1 is set taller than the head that starts at its height on the other pages
  assert.deepEqual(rows("the title at the running head's height").filter(([p]) => p === 1).map(([, , r]) => r), [null]);
  // a label printed at one place on 2 of 30 pages; the head on all 30 is furniture
  assert.deepEqual(rows("a figure label on 2 of 30 pages").filter(([, t]) => t === "N").map(([, , r]) => r), [null, null]);
  // page 1's head has a banner above it: both stay; the head on the other pages is furniture
  const banner = rows("a head under a banner on page 1");
  assert.deepEqual(banner.filter(([p]) => p === 1).map(([, , r]) => r), [null, null]);
  assert.deepEqual([...new Set(banner.filter(([p]) => p !== 1).map(([, , r]) => r))], ["running head"]);
  // a column of numbers down the left margin: only the page's own number at the foot is furniture
  assert.deepEqual(rows("a column of numbers in the left margin").filter(([, , r]) => r !== null), [[5, "5", "page number"]]);
});

test("the arXiv stamp is furniture only alone in the side margin", { skip: !hasPython }, () => {
  assert.deepEqual(rows("the arXiv stamp").map(([, t, r]) => [t, r]), [
    ["arXiv:2611.99999v1 [cs.LG] 30 Nov 2026", "arXiv stamp"],
    ["arXiv:2611.99999v1 [cs.LG] 30 Nov 2026", null],
    ["arXiv:2611.99999v1", null],
  ]);
});

test("a table header printed again: the copies on the following pages of rows that open a table under its caption, at the same places, and not the first printing", { skip: !hasPython }, () => {
  const r = rows("a table header repeated on the next two pages");
  assert.deepEqual([...new Set(r.filter(([p]) => p === 5).map(([, , x]) => x))], [null]);
  assert.deepEqual(r.filter(([p]) => p === 6 || p === 7).map(([, , x]) => x), Array(6).fill("repeated table header"));
  assert.deepEqual(reasons("the same rows without a table caption"), [null]);
  assert.deepEqual(reasons("the same rows with one cell moved"), [null]);
  // a body row printed again has the table's header row between it and the caption; one line alone is too few
  assert.deepEqual(reasons("a body row printed again at the next page's top"), [null]);
  assert.deepEqual(reasons("one line printed again at the next page's top"), [null]);
});

test("known limit: a passage that opens 2 of 6 pages at one height, with nothing above it, is read as a running head", { skip: !hasPython }, () => {
  assert.deepEqual(reasons("known limit: a passage opening 2 of 6 pages"), ["running head"]);
});

/**
 * The real validate.py on a synthetic paper. It needs the harness's Python environment (pymupdf, tiktoken with
 * o200k_base cached): PAPER_EXTRACT_PYTHON names its interpreter, TIKTOKEN_CACHE_DIR the cache, and
 * PAPER_EXTRACT_PATH the PATH it runs with (the default is the interpreter's folder, /usr/bin and /bin).
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
type Graded = { rc: number; verdict: string | null; failures: string[]; nominations: string; stderr: string };
let graded: Record<string, Graded | string[]> | undefined;
function grade(): Record<string, Graded | string[]> {
  if (!graded) {
    const dir = mkdtempSync(join(tmpdir(), "paper-desk-verifier-refs-"));
    temps.push(dir);
    mkdirSync(join(dir, "home"));
    const env: Record<string, string> = {
      PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
      HOME: join(dir, "home"),
      TMPDIR: join(dir, "home"),
      LANG: "en_US.UTF-8",
      ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
    };
    const r = runPython([join(ROOT, "test/support/verifier_references.py"), HARNESS, join(dir, "cases")], { python: PY!, env, timeout: 900_000 });
    assert.equal(r.status, 0, r.stderr);
    graded = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, Graded | string[]>;
  }
  return graded;
}
const at = (name: string): Graded => {
  const g = grade()[name] as Graded | undefined;
  assert.ok(g, `no case "${name}"`);
  assert.equal(g.stderr, "", name);
  return g;
};
const GATE = { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" };

test("the base bundle passes, with the layout model's furniture list matching the PDF's furniture", GATE, () => {
  const g = at("base");
  assert.equal(g.verdict, "PASS", JSON.stringify(g));
  assert.match(g.nominations, /^Layout-model furniture nominations: 12; not furniture by the rule, so their lines stay in the accounting: 0$/m);
});

test("a line the furniture list names, left out of paper.md, fails as unaccounted text unless the PDF's own rules call it furniture", GATE, () => {
  for (const [name, entry] of [
    ["a page-header entry naming a body line in the top band", "- p3 (page-header)"],
    ["a page-footer entry naming a note in the bottom band", "- p2 (page-footer)"],
    ["a repeated-table-header entry naming one copy of a passage printed twice", "- p5 (repeated table header)"],
  ] as const) {
    const g = at(name);
    assert.equal(g.verdict, "FAIL", name);
    assert.ok(g.failures.includes("unaccounted text"), `${name}: ${g.failures.join(", ")}`);
    assert.ok(g.nominations.split("\n").includes(entry), `${name}: ${g.nominations}`);
  }
});

test("printed text left out of paper.md fails as unaccounted text: an arXiv-style reference in the body, a margin number, the page's own number in a sentence", GATE, () => {
  for (const name of [
    "an arXiv-style reference in a body line left out",
    "a number in the page margin left out",
    "the page's number in a body sentence left out",
  ]) {
    const g = at(name);
    assert.equal(g.verdict, "FAIL", name);
    assert.ok(g.failures.includes("unaccounted text"), `${name}: ${g.failures.join(", ")}`);
  }
});

test("a note number set as a line of its own beside its note is a footnote mark; a small number inside a paragraph line is not", GATE, () => {
  assert.deepEqual(grade().marks, ["5"]);
});

/** refgeom.py on small PDFs made for the test (invented text), with the harness's Python. */
let rg: Record<string, unknown> | undefined;
function refgeom(): Record<string, unknown> {
  if (!rg) {
    const dir = mkdtempSync(join(tmpdir(), "paper-desk-refgeom-"));
    temps.push(dir);
    const r = runPython([join(ROOT, "test/support/refgeom_cases.py"), HARNESS, dir], { python: PY! });
    assert.equal(r.status, 0, r.stderr);
    rg = JSON.parse(r.stdout) as Record<string, unknown>;
  }
  return rg;
}

test("captions: a line that starts a figure or table label; a sentence that starts with one is not a caption", GATE, () => {
  // "Figure 3 shows …", "Figure 4, left, …" and "Figure 5 (right) …" are sentences; "Fig. 2. continued …" is a caption
  assert.deepEqual(refgeom().captions, { figure: ["1", "2"], table: ["2", "B.1", "S3"] });
});

test("equation numbers: a \"(N)\" set apart at a text column's right edge, to within 3 pt; not a value in a table column", GATE, () => {
  // (1) ends at the edge, (2) 2 pt short of it; (3) is 6 pt short, (100) ends in a table column, (4) follows its text
  assert.deepEqual(refgeom().tags, ["1", "2"]);
});

test("a Roman table number matches its value; a number is met by its lettered parts", GATE, () => {
  assert.deepEqual(refgeom()["Table I against paper.md"], {
    "**Table 1.** Widget counts.": [],
    "**Table I.** Widget counts.": [],
    "**Table 2.** Widget counts.": ["1"],
  });
  assert.deepEqual(refgeom()["Table S2 against paper.md"], {
    "**Table S2a.** Models.\n\n**Table S2b.** Models.": [],
    "**Table S3.** Models.": ["S2"],
  });
});

test("a reference list is counted only when its entries run [1] to [K] with no gap; a later line that starts with a citation is not an entry", GATE, () => {
  assert.deepEqual(refgeom()["a numbered list"], { numbered: 3, entries: 3, heading: true });
  assert.deepEqual(refgeom()["a numbered list with a gap"], { numbered: null, entries: 4, heading: true });
  assert.deepEqual(refgeom()["a numbered list, then a line that starts with a citation"], { numbered: 3, entries: 3, heading: true });
  assert.deepEqual(refgeom()["text layer: a page of text, a page with only a drawing"], [true, false]);
});

test("the second synthetic paper's base bundle passes, with its figure, equation number and reference list found in the PDF", GATE, () => {
  const g = at("counts: base");
  assert.equal(g.verdict, "PASS", JSON.stringify(g));
});

test("an object the PDF prints, written another way in paper.md with the manifest to match, fails on that object alone", GATE, () => {
  for (const [name, failure] of [
    ["counts: a figure left out, its caption kept as text", "printed figures missing"],
    ["counts: a figure written as Figure (unnumbered)", "printed figures missing"],
    ["counts: an equation left inline in a paragraph", "printed equation numbers missing"],
    ["counts: the references heading left out, its entries in a paragraph", "printed references missing"],
    ["counts: a numbered entry joined to the one before", "printed references missing"],
  ] as const) {
    const g = at(name);
    assert.equal(g.verdict, "FAIL", name);
    assert.deepEqual(g.failures, [failure], name);
  }
});

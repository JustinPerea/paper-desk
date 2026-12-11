import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as core from "../agent/lib/extract-core";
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
 * Page limit. The verifier reads at most as many pages as the pipeline takes (MAX_PAGES), and a longer PDF fails.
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
  // numbers a few points higher or lower on each page: one place, centred where most of them lie within its reach
  assert.deepEqual(furniture()["page numbers a few points apart: numbers"], [1, 2, 3]);
  // two heights reach as many numbers: the place is centred on the one printed first, and page 4's lies out of reach
  assert.deepEqual(furniture()["page numbers with two equally good centres: numbers"], [1, 2, 3, null]);
});

test("a number off a segment is no page number: ticks at different heights or on too few pages, numbers on under half their run, decimals, two offsets tied, other lines in the band", { skip: !hasPython }, () => {
  assert.deepEqual(reasons("figure ticks 1, 2, 3 at different heights"), [null]);
  assert.deepEqual(furniture()["figure ticks 1, 2, 3 at different heights: numbers"], Array(9).fill(null));
  assert.deepEqual(furniture()["table values 90.4, 91.2, 92.7 at one height: numbers"], Array(9).fill(null));
  assert.deepEqual(furniture()["offset -1: numbers"], [null, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(furniture()["table values 3.6, 3.7, 3.8 at one height: numbers"], Array(9).fill(null));
  assert.deepEqual(furniture()["table values 6.5, 7.5, 8.5 at one height: numbers"], Array(9).fill(null));
  // a segment needs three pages, and half the pages of its run
  assert.deepEqual(furniture()["figure ticks 1, 2 at one height on two pages: numbers"], Array(9).fill(null));
  assert.deepEqual(furniture()["page numbers on pages 1, 5 and 9: numbers"], Array(9).fill(null));
  // two offsets equally supported on the same pages: neither
  assert.deepEqual(furniture()["two numberings on the same pages: numbers"], Array(9).fill(null));
  // only the line that is the number alone, where a segment of bare numbers prints it, is the page number
  assert.deepEqual(rows("the page's number in other band lines").filter(([p]) => p === 7 || p === 8).map(([p, t, r]) => [p, t, r]), [
    [7, "7", "page number"], [7, "Table 7", null], [8, "8", "page number"], [8, "8", null],
  ]);
  assert.deepEqual(rows("a bare number beside a running foot that holds it").map(([, t, r]) => [t, r]), [
    ["041207-7", "running head"], ["7", null],
  ]);
});

test("running heads and feet: the page number inside them, a date holding a page's number, alternating heads", { skip: !hasPython }, () => {
  for (const name of ["041207-N feet", "page N of 15", "a date that holds page 12's number", "alternating heads"]) {
    assert.deepEqual(reasons(name), ["running head"], name);
  }
});

test("lines that stay paper text: too few pages, something nearer the page edge, a body line at a page's top, the title, line numbers", { skip: !hasPython }, () => {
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
  // something nearer the page edge, by vertical centre: a line whose box overlaps the candidate's from above, a rule
  // drawn across the top of its box; a larger line beside it on the same baseline is not nearer
  assert.deepEqual(reasons("a line under another that overlaps it"), [null]);
  assert.deepEqual(reasons("a line with a rule drawn across the top of its box"), [null]);
  assert.deepEqual(reasons("a head with a larger line beside it on page 1"), ["running head"]);
  // a column of numbers down the left margin: only the page's own number at the foot is furniture
  assert.deepEqual(rows("a column of numbers in the left margin").filter(([, , r]) => r !== null), [[5, "5", "page number"]]);
});

test("the arXiv stamp is furniture only alone in the side margin, with a category from arXiv's list and a date", { skip: !hasPython }, () => {
  assert.deepEqual(rows("the arXiv stamp").map(([, t, r]) => [t, r]), [
    ["arXiv:2611.99999v1 [cs.LG] 30 Nov 2026", "arXiv stamp"],
    ["arXiv:2611.99999v1 [cs.LG] 30 Nov 2026", null],
    ["arXiv:2611.99999v1", null],
  ]);
  // its category is one on arXiv's list and its date a real day and month
  assert.deepEqual(rows("stamp forms").map(([, , r]) => r), ["arXiv stamp", "arXiv stamp", null, null, null]);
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
  // a caption's label ends in ".", ":" or "|", ends the line, or is followed by a word that starts with a capital
  assert.deepEqual(reasons("a header under a caption with no full stop after its label"), ["repeated table header"]);
  assert.deepEqual(reasons("a header row printed again under a sentence that starts with a table label"), [null]);
  // the block holds a row of two or more lines: a passage of prose printed again under a caption is not a header
  for (const lead of ["Table 1 lists the widget scores for each round.", "Table 1. Widget scores for each round.",
    "Table 1 Lists the widget scores for each round."]) {
    assert.deepEqual(reasons(`a passage printed again under: ${lead}`), [null], lead);
  }
  // the block ends at the first row the page before does not print: the rows after it stay paper text
  assert.deepEqual(rows("a header whose middle row differs on the next page").map(([, t, r]) => [t, r]), [
    ["Method", "repeated table header"], ["Accuracy", "repeated table header"], ["(top-1)", null], ["(top-5)", null],
  ]);
  // a block holds ten rows at most: the rows past them stay paper text
  const tall = rows("a header of twelve rows printed again").map(([, , r]) => r);
  assert.deepEqual(tall, [...Array(20).fill("repeated table header"), null, null, null, null]);
});

test("twice the band lines take about twice the comparisons; a numbered line copied over and over on each page is no furniture", { skip: !hasPython }, () => {
  const n = furniture()["comparisons"] as unknown as Record<string, [number, number]>;
  assert.equal(Object.keys(n).length, 5);
  for (const [name, [k, k2]] of Object.entries(n)) assert.ok(k2 <= 2.1 * k, `${name}: ${k} then ${k2}`);
  // more copies of one numbered line on a page than a page prints its number: none of them is a page number
  assert.deepEqual(furniture()["furniture in the copied numbered line"], []);
  assert.deepEqual(reasons("a page that prints its number ten times at the foot"), [null]);
  assert.deepEqual(furniture()["a page that prints its number ten times at the foot: numbers"], [1, 2, 3, 4, null, 6, 7, 8, 9]);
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
let graded: Record<string, Graded | Record<string, string[]>> | undefined;
function grade(): Record<string, Graded | Record<string, string[]>> {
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
    graded = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Record<string, Graded | Record<string, string[]>>;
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

test("a paper with more than 8% of its words in page furniture fails", GATE, () => {
  // a running foot of 13 words over ten lines of text a page (9.0% of the words), and one of 6 (4.0%)
  const g = at("a paper whose running foot is long");
  assert.equal(g.verdict, "FAIL");
  assert.deepEqual(g.failures, ["too much page furniture"]);
  assert.equal(at("a paper whose running foot is short").verdict, "PASS");
});

test("the verifier reads a PDF of 150 pages, as many as the pipeline takes, and fails one of 151", GATE, () => {
  assert.equal(at("a paper of 150 pages").verdict, "PASS");
  const g = at("a paper of 151 pages");
  assert.equal(g.verdict, "FAIL");
  assert.deepEqual(g.failures, ["pdf too long"]);
});

test("the verifier's page limit is the pipeline's", () => {
  const m = /^MAX_PAGES = (\d+)$/m.exec(readFileSync(join(HARNESS, "validate.py"), "utf8"));
  assert.ok(m, "validate.py sets MAX_PAGES");
  assert.equal(Number(m[1]), core.MAX_PAGES);
});

test("agent text: a number the paper prints only as a page number is not in the paper", GATE, () => {
  assert.equal(at("an overview with a number printed in the text").verdict, "PASS");
  const g = at("an overview with a number printed only as a page number");
  assert.equal(g.verdict, "FAIL");
  assert.deepEqual(g.failures, ["agent text: numbers not in the paper"]);
});

test("a note number set as a line of its own beside its note, in smaller type than the body, in the bottom band or under a footnote rule, is a footnote mark", GATE, () => {
  // page 1: the note in the bottom band, not the small "1" inside a paragraph line; page 2: the note under its rule;
  // page 3: the same note with no rule, above the band; page 4: a small number beside text in the body size
  assert.deepEqual(grade().marks, { "page 1": ["5"], "page 2": ["5"] });
});

test("furniture, footnote marks and page 1's venue lines read the same on pages turned by /Rotate 90, 180 or 270, every page or two", GATE, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-rotation-"));
  temps.push(dir);
  const env: Record<string, string> = {
    TMPDIR: dir,
    HOME: dir,
    LANG: "en_US.UTF-8",
    ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
  };
  const r = runPython([join(ROOT, "test/support/furniture_rotation.py"), HARNESS], { python: PY!, env });
  assert.equal(r.status, 0, r.stderr);
  const v = JSON.parse(r.stdout) as Record<string, unknown>;
  const base = v["/Rotate 0, every page"];
  assert.deepEqual(Object.keys(v).length, 7);
  for (const [name, got] of Object.entries(v)) assert.deepEqual(got, base, name);
  // the head on pages 2-6 and every page number; the sentence at 73% of the height on pages 5 and 6 stays paper text
  const LOW = "We restate the main result for each widget list here.";
  assert.deepEqual(base, {
    lines: [
      [1, "1", "page number"],
      ...[2, 3, 4, 5, 6].flatMap((p) => [
        [p, "Widget Letters", "running head"],
        ...(p >= 5 ? [[p, LOW, null]] : []),
        [p, String(p), "page number"],
      ]),
    ],
    marks: { "3": ["5"], "4": ["6"] },
    venue: ["Copyright 2026 the Widget Society."],
  });
});

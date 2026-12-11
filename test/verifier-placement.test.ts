import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * The page the verifier credits each figure, table and equation on, found from the PDF itself (placement.py).
 *
 * A numbered figure or table is on the one page whose text layer starts its caption. The caption is its label, its
 * number as printed, and then ':', '.', '|', an em dash, the end of the line, or a space and a capital or a digit. The
 * line must start a text block, or follow a line of its block that does not end in a lowercase letter, a comma or a
 * hyphen, and a block start outranks a line that follows another. Roman table numbers, supplementary numbers and a
 * subfigure's parent are fixed extra forms. A numbered equation is on the page that prints its tag alone at a column
 * edge. Two candidate pages are a tie, broken only by the PDF's own destination of that family, when the family agrees
 * with every object placed on one page. A figure or table is placed only under a title paper.md shows once and one
 * entry claims, and an equation only when one entry claims its number. An unnumbered display is placed on the PDF
 * route on the page stated for it, when it is the glyphs printed in its stated box (meaning.display_in_box), and not
 * when its box overlaps another display's. Every page the bundle states ("(page N of the PDF" under a title, a page
 * field in out/) must be the page found, or the run fails; the manifest's own pages are not read.
 *
 * test/support/verifier_placement.py asks placement.Paper about made-up text lines, draws a two-page synthetic paper
 * for the rest, and grades bundles of it with the real validate.py. It needs the harness's Python environment
 * (pymupdf, tiktoken with o200k_base cached): PAPER_EXTRACT_PYTHON names its interpreter, TIKTOKEN_CACHE_DIR the
 * cache, and PAPER_EXTRACT_PATH the PATH it runs with (the default is the interpreter's folder, /usr/bin and /bin).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const temps: string[] = [];
after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});
type Pages = Record<string, number | null>;
type Graded = { rc: number; verdict: string | null; failures: string[]; line: string | null; report: string; stderr: string };
type Result = {
  captions: Record<string, number[]>;
  tags: Record<string, number[]>;
  ties: Record<string, (number | null)[]>;
  boxes: Record<string, boolean>;
  place: Record<string, Pages>;
  stated: Record<string, Record<string, number>>;
  graded: Record<string, Graded>;
};
let result: Result | undefined;
function run(): Result {
  if (!result) {
    const dir = mkdtempSync(join(tmpdir(), "paper-desk-verifier-placement-"));
    temps.push(dir);
    mkdirSync(join(dir, "home"));
    const env: Record<string, string> = {
      PATH: process.env.PAPER_EXTRACT_PATH ?? `${dirname(PY!)}:/usr/bin:/bin`,
      HOME: join(dir, "home"),
      TMPDIR: join(dir, "home"),
      LANG: "en_US.UTF-8",
      ...(process.env.TIKTOKEN_CACHE_DIR ? { TIKTOKEN_CACHE_DIR: process.env.TIKTOKEN_CACHE_DIR } : {}),
    };
    const r = runPython([join(ROOT, "test/support/verifier_placement.py"), HARNESS, join(dir, "cases")], {
      python: PY!,
      env,
      timeout: 600_000,
    });
    assert.equal(r.status, 0, r.stderr);
    result = JSON.parse(r.stdout.trim().split("\n").at(-1)!) as Result;
  }
  return result;
}
const GATE = { skip: !PY && "PAPER_EXTRACT_PYTHON is not set" };
const BASE: Pages = {
  "equations:eq1": 1,
  "equations:eq2": 1,
  "equations:eq3": 1,
  "figures:fig1": 1,
  "tables:table01": 2,
};

test("a caption starts with the label, the number as printed, and then a mark, the line's end, a capital or a digit", GATE, () => {
  const { captions } = run();
  for (const c of ["colon", "period", "end of line", "bar", "em dash", "space and a capital", "space and a digit", "an algorithm"])
    assert.deepEqual(captions[c], [1], c);
  for (const c of ["space and a lowercase word", "a longer number", "another number", "another kind"])
    assert.deepEqual(captions[c], [], c);
});

test("a label that goes on from a line ending in a lowercase letter, a comma or a hyphen is not a caption", GATE, () => {
  const { captions } = run();
  for (const c of [
    "after a line ending in a lowercase word",
    "after a line ending in a comma",
    "after a line ending in a hyphen",
    "a wrapped mention with a digit after it",
  ])
    assert.deepEqual(captions[c], [], c);
  for (const c of ["after a line ending in a digit", "after a line ending in a capital", "a block start after a lowercase line of another block"])
    assert.deepEqual(captions[c], [1], c);
});

test("a caption that starts its block outranks one that follows a line, and two of a kind are a tie", GATE, () => {
  const { captions } = run();
  // a list of supplementary items repeats each caption's opening after the page number of the item before
  assert.deepEqual(captions["a list entry and the real caption"], [2]);
  assert.deepEqual(captions["list entries that start their blocks and the real caption"], [1, 3]);
  assert.deepEqual(captions["two captions after lines"], [1, 2]);
});

test("the fixed conventions: a Roman table number, a supplementary number, a subfigure's parent", GATE, () => {
  const { captions } = run();
  assert.deepEqual(captions["a Roman table number"], [1]);
  assert.deepEqual(captions["a Roman and an arabic table number"], [1, 2]);
  for (const c of ["Sk as Supplementary Figure k", "Sk as Supplementary Figure Sk", "Sk as Figure Sk"]) assert.deepEqual(captions[c], [1], c);
  // a plain number never matches a supplementary caption
  assert.deepEqual(captions["k against Supplementary Figure k"], []);
  // the subfigure's own caption wins; its parent counts only when on one page; one letter only
  assert.deepEqual(captions["a subfigure printed as 2a"], [1]);
  assert.deepEqual(captions["a subfigure printed as 2(a)"], [1]);
  assert.deepEqual(captions["a subfigure through its parent"], [1]);
  assert.deepEqual(captions["a subfigure whose parent is on two pages"], []);
  assert.deepEqual(captions["B2a through B2"], [1]);
  assert.deepEqual(captions["S1a through Supplementary Figure 1"], [1]);
  assert.deepEqual(captions["S2a as Supplementary Table S2a"], [2]);
  assert.deepEqual(captions["S2a as Supplementary Table 2(a)"], [1]);
  assert.deepEqual(captions["12ab has no parent"], []);
});

test("an equation is on the page that prints its tag alone at a right end three long lines share", GATE, () => {
  const { tags } = run();
  assert.deepEqual(tags["at the column edge"], [1]);
  assert.deepEqual(tags["a letter tag"], [1]);
  for (const c of ["off the column edge", "with two long lines at the edge", "sharing its line"]) assert.deepEqual(tags[c], [], c);
});

test("a destination breaks a tie only when its family agrees with every object placed on one page", GATE, () => {
  const { ties } = run();
  assert.deepEqual(ties["destinations that agree"], [1, 2]);
  for (const c of ["no destinations", "a family shifted by one", "another family's destination", "a destination on neither candidate page"])
    assert.deepEqual(ties[c], [1, null], c);
});

test("an unnumbered display is placed only when it is exactly the glyphs printed in its stated box", GATE, () => {
  const { boxes, place } = run();
  assert.equal(boxes["the display in its box"], true);
  assert.equal(boxes["a two-row display in its box"], true);
  for (const c of [
    "a box grown over a prose line",
    "a box that leaves out a row",
    "a display with a glyph left out",
    "a display with a glyph added",
    "the right box on the other page",
  ])
    assert.equal(boxes[c], false, c);
  assert.deepEqual(place.base, BASE);
  for (const [c, eq] of <[string, string][]>[
    ["a box grown over a prose line", "eq2"],
    ["a box that leaves out a row", "eq3"],
    ["a display with a glyph left out", "eq2"],
    ["a display with a glyph added", "eq2"],
    ["the right box on the other page", "eq2"],
    ["no page or box", "eq2"],
  ])
    assert.deepEqual(place[c], { ...BASE, [`equations:${eq}`]: null }, c);
  // two displays whose boxes overlap, and the TeX route's unnumbered displays (no box stated), have no page
  assert.deepEqual(place["boxes that overlap"], { ...BASE, "equations:eq2": null, "equations:eq3": null });
  assert.deepEqual(place["the TeX route"], { ...BASE, "equations:eq2": null, "equations:eq3": null });
});

test("a figure is placed under the title paper.md shows once and one entry claims, by the title's kind", GATE, () => {
  const { place } = run();
  // the manifest's pages are not read, nor a label's prefix
  assert.deepEqual(place["manifest pages changed"], BASE);
  assert.deepEqual(place["a figure entry with a table's label"], BASE);
  for (const c of ["the figure's title not shown", "the figure's title shown twice"])
    assert.deepEqual(place[c], { ...BASE, "figures:fig1": null }, c);
  assert.deepEqual(place["two entries claim the figure's title"], { ...BASE, "figures:fig1": null, "figures:fig2": null });
  assert.deepEqual(place["two entries claim an equation number"], { ...BASE, "equations:eq1": null, "equations:eq4": null });
});

test("every page the bundle states must be the page the verifier finds", GATE, () => {
  const { stated } = run();
  for (const c of ["base", "manifest pages changed", "a figure entry with a table's label", "a table file states its page", "no page or box"])
    assert.deepEqual(stated[c], {}, c);
  assert.deepEqual(stated["paper.md states another page"], { "paper.md": 1 });
  // a page stated under a heading that is no figure's or table's title has nothing to check it against
  assert.deepEqual(stated["a page stated under a section heading"], { "paper.md": 1 });
  // an unnumbered figure has no page yet
  assert.deepEqual(stated["an unnumbered figure with a stated page"], { "paper.md": 1 });
  assert.deepEqual(stated["the figure's title not shown"], { "paper.md": 1 });
  assert.deepEqual(stated["equations.json states another page"], { "equations.json": 1 });
  assert.deepEqual(stated["a box grown over a prose line"], { "equations.json": 1 });
  assert.deepEqual(stated["boxes that overlap"], { "equations.json": 2 });
  assert.deepEqual(stated["a table file states another page"], { tables: 1 });
  assert.deepEqual(stated["a page field elsewhere in out"], { other: 1 });
});

test("validate.py: the manifest's pages change nothing, and a wrong stated page fails the run without quoting it", GATE, () => {
  const { graded } = run();
  const base = graded.base;
  assert.ok(base, "base");
  assert.equal(base.rc, 0, base.stderr);
  assert.equal(base.verdict, "PASS");
  assert.equal(base.line, "- pages stated for a figure, table or equation that are not the page it is printed on: 0 OK");
  assert.match(base.report, /^- numbered figures, tables and equations on the one page that prints their caption or tag: 3\/3$/m);
  assert.match(base.report, /^- unnumbered equations whose display is the glyphs printed in the box stated for them: 2\/2$/m);
  assert.equal(graded["manifest pages changed"]?.report, base.report);
  for (const c of ["paper.md states another page", "equations.json states another page"]) {
    const g = graded[c];
    assert.ok(g, c);
    assert.equal(g.verdict, "FAIL", c);
    assert.deepEqual(g.failures, ["stated pages"], c);
    assert.equal(g.line, "- pages stated for a figure, table or equation that are not the page it is printed on: 1 FAIL", c);
  }
});

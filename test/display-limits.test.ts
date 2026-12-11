import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * The PDF route takes displays from PyMuPDF's layout model, which can cut a limit off its display: on page 3 of
 * 2611.33402v1 the i under "max" in equation (3) became a display of its own, unnumbered, whose box overlaps (3)'s.
 * eqlayout.limit_boxes puts such a box back when eqlayout would place it as a limit of the other display, and
 * assemble_pdf.py then reads, crops and numbers the display whole. test/support/display-limits.py runs assemble_pdf.py
 * on that page (test/fixtures/display-limits/) and limit_boxes on invented glyph boxes near each of the rule's bounds,
 * in the harness's Python environment (PAPER_EXTRACT_PYTHON, which CI sets).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

interface Eq { id: string; numbers: string[]; bbox: number[]; glyphs: string }
interface Out { assemble_pdf: number; page: Eq[]; cases: Record<string, (number | null)[]> }

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/display-limits.py"), HARNESS,
    join(ROOT, "test/fixtures/display-limits/2611.33402v1-p3.pdf")], { python: PY!, timeout: 300_000 });
  assert.equal(r.status, 0, r.stderr);
  return (cached = JSON.parse(r.stdout) as Out);
}

test("the i under max stays in equation (3) of 2611.33402v1, and no display is that i alone", { skip }, () => {
  const out = run();
  assert.equal(out.assemble_pdf, 0, String(out.page));
  assert.deepEqual(out.page.map((e) => e.numbers), [["1"], ["2"], ["3"], ["4"], ["5"]]);
  const eq3 = out.page[2]!;
  assert.equal(eq3.glyphs, "gmax k = max(0, max i dk,i),");
  // its box takes in the i's box, [435.6, 599.6, 438.5, 604.9], so the two no longer overlap as two displays
  assert.deepEqual(eq3.bbox, [355.0, 589.0, 525.1, 604.9]);
  assert.ok(out.page.every((e) => e.glyphs.trim() !== "i"));
});

test("a box joins a display only as eqlayout would place a limit: script size, centred on the operator, near it", { skip }, () => {
  const { cases } = run();
  // the display "g = max(0)" at size 10 is box 0; the script under or over max is box 1
  for (const c of ["under max, 0.3 base sizes below", "over max, 0.3 base sizes above",
    "under max, 0.95 base sizes below", "a script at 0.85 of the size", "centre 0.4 pt right of max"]) {
    assert.deepEqual(cases[c], [null, 0], c);
  }
  // each bound just missed: the gap (at most one base size), the size (under 0.88 of it), the centre (0.5 pt slack)
  for (const c of ["under max, 1.1 base sizes below", "a script at 0.9 of the size", "centre 0.6 pt right of max",
    "under the single letter g"]) {
    assert.deepEqual(cases[c], [null, null], c);
  }
});

test("a box between two displays joins the nearer, and a limit's own limit joins the display", { skip }, () => {
  const { cases } = run();
  assert.deepEqual(cases["between two displays"], [null, 2, null]);
  assert.deepEqual(cases["a limit of a limit"], [null, 0, 0]);
});

test("a glyph whose size is not a number joins nothing", { skip }, () => {
  assert.deepEqual(run().cases["a glyph size that is not a number"], [null, null]);
});

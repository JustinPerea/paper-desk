import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * The crop of a figure drawn in the LaTeX (TikZ, pgfplots) on the TeX route: chart_points.drawn_region grows it up
 * from the caption, through drawings and small text, until body text or a gap. On 2611.33402v1's page 6, Figure 3 is
 * drawn 13.3 pt under Figure 2's caption, which is set smaller than body text, so Figure 3's crop climbed over that
 * caption and Figure 2. test/support/drawn-region.py runs the vendored drawn_region on synthetic pages of that shape.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Box = [number, number, number, number] | null;
type Out = Record<string, Record<string, Box>>;

function run(): Out {
  const r = runPython([join(ROOT, "test/support/drawn-region.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

const skip = !hasPython && "no python3 on this machine";
const UPPER: Box = [80, 70, 280, 221];      // the upper figure's frame, labels and axis title
const LOWER: Box = [85, 280, 280, 442];     // the lower figure's gridlines, axes, labels and axis title

test("a figure drawn under another one stops at the upper figure's caption, every line of it", { skip }, () => {
  const out = run();
  assert.deepEqual(out.stacked, { "1": UPPER, "2": LOWER });
  assert.deepEqual(out.alone, { "2": LOWER }, "the same figure with nothing above it");
});

test("a table's, an algorithm's or a 'Fig.' caption above stops the crop the same way", { skip }, () => {
  const out = run();
  for (const k of ["table-above", "algorithm-above", "fig-dot-above"]) assert.deepEqual(out[k]!["2"], LOWER, k);
});

test("a label inside the figure that opens like a caption, at label size, stays in the crop", { skip }, () => {
  assert.deepEqual(run()["label-like-caption"], { "1": UPPER, "2": [85, 271, 280, 442] });
});

import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * chart_points.py reads a chart's axes from its tick labels. A label's printed centre is only near its value's place;
 * the drawn tick mark or grid line is where the value is. fit_axis snaps each label to its own mark, the one the
 * axis's labels agree on (_own_marks), and fits the axis through the snapped ticks. test/support/axis-snap.py draws
 * invented chart pages with PyMuPDF and runs fit_axis and analyse() on them, in the harness's Python environment
 * (PAPER_EXTRACT_PYTHON, which CI sets).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

interface Fit { scale: string; snapped: number; n: number; pos: number[]; slope: number; intercept: number; disagree?: number | null }
type Out = Record<string, Fit> & {
  "figure log x": { x: string; y: string; markers: number[][] };
  "figure row of two sizes": { n: number; bottoms: number[] };
  "figure two panels": { x: number | null; y: number | null; panels: number[][] };
};

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/axis-snap.py"), HARNESS], { python: PY!, timeout: 300_000 });
  assert.equal(r.status, 0, r.stderr);
  return (cached = JSON.parse(r.stdout) as Out);
}

const MARKS = [60, 110, 160, 210, 260];
const CENTRES = MARKS.map((x) => x + 0.8);
const close = (a: number, b: number, what: string) => assert.ok(Math.abs(a - b) < 1e-6, `${what}: ${a} is not ${b}`);

test("a label snaps to its own tick mark or grid line, not to a filled shape", { skip }, () => {
  const out = run();
  for (const k of ["ticks", "grid only", "there and back"]) {
    assert.equal(out[k]!.snapped, 5, k);
    assert.deepEqual(out[k]!.pos, MARKS, k);
    close(out[k]!.slope, 0.02, k);
    close(out[k]!.intercept, -1.2, k);
  }
  assert.equal(out["filled ticks"]!.snapped, 0);
  assert.deepEqual(out["filled ticks"]!.pos, CENTRES);
});

test("a piece of a data curve, or a line through a label, nearer than its tick, takes no label", { skip }, () => {
  const out = run();
  for (const k of ["data curve", "a line through a label"]) {
    assert.equal(out[k]!.snapped, 5, k);
    assert.deepEqual(out[k]!.pos, MARKS, k);
  }
  // a step's vertical piece where the "2" label's missing tick would be, ending where the ticks end
  assert.equal(out["a step of a data line"]!.snapped, 4);
  assert.deepEqual(out["a step of a data line"]!.pos, [60, 110, 160.8, 210, 260]);
});

test("on a log axis each label snaps to its major tick, not a minor one, and the line goes through the snapped ticks", { skip }, () => {
  const out = run();
  // log10 v = (x - 60) / 60: 1, 10, 100 and 1000 at 60, 120, 180 and 240
  for (const k of ["log with minor ticks", "log, a short tick nearer than the label's own"]) {
    assert.equal(out[k]!.scale, "log10", k);
    assert.equal(out[k]!.snapped, 4, k);
    assert.deepEqual(out[k]!.pos, [60, 120, 180, 240], k);
    close(out[k]!.slope, 1 / 60, k);
    close(out[k]!.intercept, -1, k);
  }
  // the "10" printed 4 pt left of its major: it keeps its centre, and the fit does not move
  const shifted = out["log, a label nearer a minor tick"]!;
  assert.equal(shifted.snapped, 3);
  assert.deepEqual(shifted.pos, [60, 116.8, 180, 240]);
  close(shifted.slope, 1 / 60, "slope");
  close(shifted.intercept, -1, "intercept");
});

test("each bound of the rule: 8 pt along the axis, 24 pt from the label, a quarter into its box, 0.5 pt agreement", { skip }, () => {
  const out = run();
  for (const k of ["window 7.5", "band 23", "into 0.2", "agree 0.4"]) assert.equal(out[k]!.snapped, 5, k);
  for (const k of ["window 8.5", "band 25", "into 0.3"]) assert.equal(out[k]!.snapped, 0, k);
  // the two labels whose marks are 0.6 pt off the others' keep their centres
  assert.equal(out["agree 0.6"]!.snapped, 3);
  assert.deepEqual(out["agree 0.6"]!.pos, [60, 110.2, 160, 210.2, 260]);
});

test("a snap needs more than half the axis's labels, and a tie snaps none", { skip }, () => {
  const out = run();
  assert.equal(out["3 of five"]!.snapped, 3);
  assert.deepEqual(out["3 of five"]!.pos, [60, 110, 160, 210.8, 260.8]);
  close(out["3 of five"]!.slope, 0.02, "slope");
  assert.equal(out["2 of five"]!.snapped, 0);
  assert.equal(out["2 of four"]!.snapped, 0);
  assert.equal(out["two and two"]!.snapped, 0);
  // every label with a tick 1 pt either side: both offsets have every label, so neither wins
  assert.equal(out["a tie"]!.snapped, 0);
  assert.deepEqual(out["a tie"]!.pos, MARKS);
});

test("a line at the agreed offset that does not end where the others' marks end is not the label's mark", { skip }, () => {
  const f = run()["end elsewhere"]!;
  assert.equal(f.snapped, 4);
  assert.deepEqual(f.pos, [60, 110, 160.8, 210, 260]);
});

test("a stray number with no mark does not move the line through the snapped ticks", { skip }, () => {
  const out = run();
  const f = out["a stray number"]!;
  assert.equal(f.snapped, 5);
  assert.equal(f.n, 6);
  close(f.slope, 0.02, "slope");
  close(f.intercept, -1.2, "intercept");
});

test("the scale comes from the snapped ticks: 100, 110, 120 linear; 2, 3, 5 at log places log10", { skip }, () => {
  const out = run();
  assert.equal(out["100 110 120"]!.scale, "linear");
  close(out["100 110 120"]!.slope, 0.2, "slope");
  assert.equal(out["2 3 5 on a log axis"]!.scale, "log10");
  assert.equal(out["2 3 5 on a log axis"]!.snapped, 3);
  assert.equal(out["2 3 5 on a log axis"]!.disagree, undefined);
});

test("snapped ticks on no line, or one value at two places, fall back to every label and say so", { skip }, () => {
  const out = run();
  const f = out["ticks on no line"]!;
  assert.equal(f.snapped, 4);
  assert.ok(typeof f.disagree === "number" && f.disagree > 0.5, String(f.disagree));
  assert.equal(out["a value twice"]!.disagree, null);
});

test("a figure-level log axis maps a point to its value, not to its logarithm", { skip }, () => {
  const f = run()["figure log x"];
  assert.equal(f.x, "log10");
  assert.equal(f.y, "linear");
  assert.deepEqual(f.markers, [[31.6228, 2]]);
});

test("one row of tick labels on one baseline stays one row when the labels' boxes end either side of a half point", { skip }, () => {
  const f = run()["figure row of two sizes"];
  assert.equal(f.bottoms.length, 2);
  assert.ok(Math.round(f.bottoms[0]!) !== Math.round(f.bottoms[1]!), String(f.bottoms));
  assert.equal(f.n, 5);
});

test("a row of tick labels across two panels gives the figure no x axis; each panel keeps its own", { skip }, () => {
  const f = run()["figure two panels"];
  assert.equal(f.x, null);
  assert.equal(f.y, 5);
  assert.equal(f.panels.length, 2);
  for (const [n, slope] of f.panels) {
    assert.equal(n, 5);
    close(slope!, 0.025, "slope");
  }
});

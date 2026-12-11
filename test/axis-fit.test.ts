import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * chart_points.fit_axis fits an axis through the ticks that snapped to a drawn tick mark or grid line when two or more
 * did, in the axis's own scale, and through every label otherwise or when the snapped ticks disagree; _ring takes
 * only a closed run of curves for an open marker. test/support/axis-fit.py runs both in the harness's Python
 * environment (PAPER_EXTRACT_PYTHON, which CI sets).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

interface Fit {
  scale?: string;
  slope: number;
  intercept: number;
  snapped_to_lines: number;
  n_ticks: number;
  snapped_disagree_pt?: number | null;
  ticks: { value: number; pos: number }[];
}
type Case = { fit: Fit | null; at: Record<string, number | null> };
type Out = Record<string, Case> & { rings: Record<string, boolean>; "ring items": string[]; "run log": string[] };

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/axis-fit.py"), HARNESS], { python: PY!, timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  return (cached = JSON.parse(r.stdout) as Out);
}

const near = (got: number | null | undefined, want: number, tol: number, what: string) =>
  assert.ok(typeof got === "number" && Math.abs(got - want) <= tol, `${what}: ${got} (want ${want} ± ${tol})`);

test("two snapped ticks place the axis; an unsnapped label's centre does not move it", { skip }, () => {
  const c = run()["two snapped, one not"]!;
  near(c.at["75"], 175.915, 0.005, "75 sits midway between the lines of 100 and 50");
  near(c.at["100"], 161.26, 0.005, "100 on its grid line");
  near(c.at["50"], 190.57, 0.005, "50 on its grid line");
  assert.equal(c.fit!.snapped_to_lines, 2);
  assert.equal(c.fit!.snapped_disagree_pt, undefined);
  assert.deepEqual(c.fit!.ticks.map((t) => t.pos), [161.26, 176.85, 190.57], "every label is still listed, 75 at its centre");
});

test("a log axis is fitted through its snapped ticks in log space", { skip }, () => {
  const three = run()["log, three snapped"]!;
  assert.equal(three.fit!.scale, "log10");
  near(three.at["1000"], 80, 0.005, "1000 one decade past 100, 40 pt on");
  near(three.at["10"], 160, 0.005, "10 on its line");
  const two = run()["log, two snapped"]!;
  assert.equal(two.fit!.scale, "log10");
  near(two.at["100"], 120, 0.005, "100 two decades from 1");
  near(two.at["1000"], 80, 0.005, "1000 three decades from 1");
});

test("snapped ticks that do not lie on one line are not trusted: every label decides, and the axis says so", { skip }, () => {
  const c = run()["snapped ticks off one line"]!;
  assert.equal(typeof c.fit!.snapped_disagree_pt, "number");
  assert.ok(c.fit!.snapped_disagree_pt! > 0.5, `${c.fit!.snapped_disagree_pt}`);
  // the line through every label (100, 120, 143 snapped; 160.5 for 30)
  const xs = [100, 120, 143, 160.5], vs = [0, 10, 20, 30];
  const mx = xs.reduce((a, b) => a + b) / 4, mv = vs.reduce((a, b) => a + b) / 4;
  const m = xs.reduce((s, x, i) => s + (x - mx) * (vs[i]! - mv), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  near(c.fit!.slope, m, 1e-9, "slope of the all-labels line");
  near(c.fit!.intercept, mv - m * mx, 1e-7, "intercept of the all-labels line");
  const one = run()["two on one line"]!;
  assert.equal(one.fit!.snapped_disagree_pt, null, "two ticks on one line give no line at all");
});

test("two snapped lines at different distances from their labels' centres are not both ticks: every label decides", { skip }, () => {
  const c = run()["snapped lines at different distances from their labels"]!;
  near(c.fit!.snapped_disagree_pt ?? null, 1.38, 0.01, "0.84 and 2.22 pt below their labels");
  // the line through every label: 28.4 and 56.82 (snapped) and 40.41 (4.8's centre)
  const xs = [28.4, 40.41, 56.82], vs = [5.4, 4.8, 4.2];
  const mx = xs.reduce((a, b) => a + b) / 3, mv = vs.reduce((a, b) => a + b) / 3;
  const m = xs.reduce((s, x, i) => s + (x - mx) * (vs[i]! - mv), 0) / xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  near(c.fit!.slope, m, 1e-9, "slope of the all-labels line");
  assert.deepEqual(run()["run log"], [
    "WARNING chart_points fig7.pdf: panels[0].y_axis: the ticks that snapped to drawn lines disagree (by 1.38 pt); " +
      "fitted through every tick label instead",
  ]);
});

test("one snapped tick, or every tick snapped, fits every label as before", { skip }, () => {
  const one = run()["one snapped"]!;
  assert.equal(one.fit!.snapped_disagree_pt, undefined);
  near(one.fit!.slope, 10 / 20.6, 1e-9, "the line through 100 (snapped) and 120.6 (label centre)");
  const all = run()["all snapped"]!;
  near(all.at["20"], 140, 0.005, "20 on its line");
  assert.equal(all.fit!.snapped_to_lines, 3);
});

test("an open marker is a closed run of curves; one curve or an unclosed run is an arc", { skip }, () => {
  const out = run();
  assert.deepEqual(out["ring items"], ["cccc", "c", "ccc"], "the page holds a 4-curve circle, one curve and three");
  assert.deepEqual(out.rings, { circle: true, "one curve": false, "open curves": false });
});

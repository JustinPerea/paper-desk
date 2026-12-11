import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * Chart markers on the PDF route: which small path is a marker, where its plotted point is, and which markers are a
 * legend's swatches. The vertex mean put every matplotlib triangle on 2611.33791v1 Figure 4 0.48 below the value its
 * Table 3 prints; stars, filled plus signs and pgfplots' tall diamonds were not read at all; legend swatches were read as
 * data points. The fixture holds drawings recorded from the CC BY fixture papers' figures; test/support/marker-shapes.py
 * runs the vendored marker_shapes.py on them and on synthetic shapes.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Pt = [number, number];
type Shape = { shape: string | null; anchor: Pt | null; box_centre: Pt; vertex_mean: Pt | null };
type Split = { legend: string[]; data: Pt[] };
type Out = {
  shapes: (Shape & { source: string })[];
  synthetic: Record<string, Shape>;
  legends: Record<string, Split>;
  legend_synthetic: Record<string, Split>;
  segment_head: { ok: boolean; line: string };
  chart_witnesses: number[];
};

function run(): Out {
  const r = runPython([join(ROOT, "test/support/marker-shapes.py"), HARNESS, join(ROOT, "test/fixtures/marker-shapes.json")]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

const skip = !hasPython && "no python3 on this machine";

test("each recorded marker gets its tool's anchor", { skip }, () => {
  const shapes = run().shapes;
  assert.equal(shapes.length, 6);
  const at = (i: number): Shape => { const v = shapes[i]; assert.ok(v, String(i)); return v; };
  const [mplTriangle, star, plus, pgfTriangle, diamond, icon] = [0, 1, 2, 3, 4, 5].map(at) as [Shape, Shape, Shape, Shape, Shape, Shape];
  assert.equal(mplTriangle.shape, "triangle");
  assert.deepEqual(mplTriangle.anchor, mplTriangle.box_centre, "matplotlib '^' sits on its box centre");
  assert.ok(Math.abs(mplTriangle.vertex_mean![1] - mplTriangle.box_centre[1]) > 1, "the vertex mean is over 1 pt off it");
  assert.equal(star.shape, "star");
  assert.deepEqual(star.anchor, star.vertex_mean, "a star's box is not centred on its point");
  assert.ok(Math.abs(star.box_centre[1] - star.vertex_mean![1]) > 0.5);
  assert.equal(plus.shape, "plus");
  assert.deepEqual(plus.anchor, plus.vertex_mean);
  assert.equal(pgfTriangle.shape, "triangle");
  assert.deepEqual(pgfTriangle.anchor, pgfTriangle.vertex_mean, "an equilateral triangle sits on its centroid");
  assert.equal(diamond.shape, "diamond", "pgfplots' 3:4 diamond");
  assert.deepEqual(diamond.anchor, diamond.box_centre);
  assert.equal(icon.shape, null, "a five-sided icon in a diagram is not a marker");
});

test("synthetic shapes: the x, square-box triangles and squares are markers; elongated paths are not", { skip }, () => {
  const s = run().synthetic;
  const sh = (k: string): Shape => { const v = s[k]; assert.ok(v, k); return v; };
  assert.equal(sh("matplotlib X (filled x)").shape, "x");
  assert.deepEqual(sh("matplotlib v (square box)").anchor, sh("matplotlib v (square box)").box_centre);
  assert.equal(sh("axis-aligned square drawn as lines").shape, "square");
  assert.equal(sh("circle").shape, "circle");
  for (const k of ["regular decagon (not a star)", "elongated triangle (a glyph, not a marker)",
    "elongated rectangle drawn as lines", "flat rhombus past 2:1", "outlined H", "outlined E", "I-beam error-bar cap",
    "outlined X glyph"]) {
    assert.equal(sh(k).shape, null, k);
  }
});

test("legend swatches leave the data; labelled data points stay", { skip }, () => {
  const { legends, legend_synthetic: syn } = run();
  const get = (r: Record<string, Split>, k: string): Split => {
    const v = r[k];
    assert.ok(v, k);
    return v;
  };
  const pgf = get(legends, "2611.33402v1 fig2");
  assert.deepEqual(pgf.legend, ["Jev router", "Lead + subtask plan", "Oracle router", "Partial routing", "Single model", "Unguided"]);
  const near = (p: Pt, q: Pt) => Math.abs(p[0] - q[0]) < 0.2 && Math.abs(p[1] - q[1]) < 0.2;
  assert.ok(pgf.data.some((p) => near(p, [146.1, 60.8])), "the Jev router point, its name printed beside it, stays data");
  const mpl = get(legends, "2611.33791v1 fig14");
  assert.deepEqual(mpl.legend, ["Mean Value F1 (%)", "Perfect (%)"], "markers drawn on legend line samples");
  assert.equal(mpl.data.length, 36, "18 thresholds on each of the two lines");
  assert.deepEqual(get(legends, "2611.33896v1 fig4").legend, ["Huginn 3.5B", "Recurrent Llama 3.2", "Recurrent TinyLlama"],
    "a number continues a label");
  assert.deepEqual(get(syn, "two labelled points of one series at one x").legend, []);
  assert.deepEqual(get(syn, "three labelled points at one x with unequal gaps").legend, []);
  assert.deepEqual(get(syn, "points with their values printed beside them").legend, [], "a number never starts a label");
  assert.deepEqual(get(syn, "a band's swatch labelled 95% CI").legend, ["95% CI"], "a swatch of a band's fill is legend");
  assert.deepEqual(get(syn, "a band's swatch labelled 95% CI").data, []);
  assert.deepEqual(get(syn, "an unlabelled point of a band's colour").legend, []);
  const col = get(syn, "legend column, and a labelled point far along one of its rows");
  assert.deepEqual(col.legend, ["Blue", "Green", "Red"]);
  assert.deepEqual(col.data, [[300, 50]]);
});

test("meaning.py's segment check finds a head's swatch in marker_legend", { skip }, () => {
  const { segment_head } = run();
  assert.ok(segment_head.ok, segment_head.line);
});

test("the number rule takes markers' x and y, never their positions, sizes or legend labels", { skip }, () => {
  // a marker's center_pt and size_pt, its fill, and the digits in a legend label such as "Llama 3.2" are not values
  assert.deepEqual(run().chart_witnesses, [12, 34, 56, 78]);
});

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ChartJson } from "../agent/lib/chart-math";
import { type FigureInput, figureInputs } from "../agent/lib/figure-input";
import { checkFigureOutput, claimable, type FigureOutput, figureOutputSchema, renderFigure, unwitnessedNumbers } from "../agent/lib/figure-output";
import { FIGURE_SYSTEM, figureMessage } from "../agent/lib/figure-prompt";

// 2611.33791v1 (CC BY 4.0), the piece-1 fixture: main's harness with no agent files
const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/figure-input/2611.33791v1");
const raw = (stem: string) => JSON.parse(readFileSync(join(DIR, `work/charts/${stem}.json`), "utf8")) as ChartJson;
const { figures: inputs } = await figureInputs({
  text: async (p) => (existsSync(join(DIR, p)) ? readFileSync(join(DIR, p), "utf8") : null),
  exists: async (p) => p === "out/figures/fig4.png",
});
const input = (id: string) => inputs.find((f) => f.id === id)!;
const rawOf = (f: FigureInput) => Object.fromEntries(f.charts.map((c) => [c.source, raw(c.source)]));

/** Figure 4 as a model should answer it: each marker named by its own printed line (Table 3 is the oracle). */
function fig4Answer(): FigureOutput {
  const f = input("fig4");
  const text = f.charts[0]!.text;
  const names: Record<string, [string, number, number]> = {
    "Codex GPT-6 Astra": ["Coding agents", 95.2, 59], "Codex GPT-6.1 Sol": ["Coding agents", 13.9, 13],
    "Codex GPT-6 Luna": ["Coding agents", 1.1, 0], "Codex GPT-6.1 Terra": ["Coding agents", 4.1, 27],
    "Claude Code Opus 5.5": ["Coding agents", 41.2, 61], "Claude Code Sonnet 5.5": ["Coding agents", 20, 34],
    "Claude Code Haiku 5.5": ["Coding agents", 4.7, 12], "Muse Code Ember 1.0": ["Coding agents", 5.6, 37],
    "Gemini CLI Argon": ["Coding agents", 36.2, 40], "Gemini CLI Hydrogen": ["Coding agents", 43.9, 46],
    "LlamaExtract Agentic Plus Max Effort": ["LlamaExtract", 36.6, 56], "LlamaExtract Agentic Plus": ["LlamaExtract", 7.5, 36],
    "LlamaExtract Agentic": ["LlamaExtract", 3.1, 38], "LlamaExtract Cost Effective": ["LlamaExtract", 1, 0],
    "Datalab Accurate": ["Other extraction APIs", 7.3, 42], "Extend Operator": ["Other extraction APIs", 9.9, 34],
    "Pulse Effort": ["Other extraction APIs", 10.5, 19], "Reducto Deep": ["Other extraction APIs", 6.2, 1],
  };
  const r1 = (v: number) => Math.round(v * 10) / 10;
  return {
    id: "fig4",
    kind: "chart",
    type: "Scatter plot of Perfect Value F1 against cost per page on a log scale, with a dashed cost-quality frontier",
    names: f.charts[0]!.panels[0]!.markers.map((m) => {
      const [name] = Object.entries(names).find(([, [g, c, q]]) => g === m.legend && r1(m.x!) === c && r1(m.y) === q)!;
      return { ref: m.id, text_ids: [text.find((t) => t.text === name)!.id] };
    }),
    boxes: [],
    arrows: [],
    image_text: [],
    reading: "Claude Code Opus 5.5 scores highest, 61 at 41.2 cents per page; the frontier starts at LlamaExtract Cost Effective, 1 cent.",
  };
}

test("a good answer for Figure 4 passes the checks and becomes a figure file and two data files", () => {
  const f = input("fig4"), out = fig4Answer();
  assert.ok(figureOutputSchema.safeParse(out).success);
  assert.deepEqual(checkFigureOutput(f, out), []);
  const files = renderFigure(f, out, rawOf(f));
  assert.deepEqual(files.map((x) => x.path), ["figures/fig4.md", "data/fig4_points.json", "data/fig4_lines.json"]);
  const md = files[0]!.content;
  // a row per marker, starting with its printed name, with both values as code measured them
  assert.match(md, /^\| Claude Code Haiku 5\.5 \| Coding agents \| 4\.706 \| 12 \|$/m);
  assert.match(md, /^\| LlamaExtract Cost Effective \| LlamaExtract \| 1 \| 0 \|$/m);
  // every printed line of the figure is in the file (meaning.py's figure-text check)
  for (const t of f.charts[0]!.text) assert.ok(md.includes(t.text), t.text);
  // no internal id and no hex colour reaches the file (prose_rules.py's number rule)
  assert.doesNotMatch(md, /\bp\d+[mlb]\d+\b|\bt\d+\b|#[0-9a-f]{6}/);
  const points = JSON.parse(files[1]!.content);
  assert.equal(points.panel, 0);
  assert.equal(points.points.length, 18);
  assert.deepEqual(points.points.find((p: { id: string }) => p.id === "Codex GPT-6 Astra"), { id: "Codex GPT-6 Astra", x: 95.2, y: 59 });
  assert.deepEqual(JSON.parse(files[2]!.content).panels[0].series[0], {
    name: "Cost-quality frontier", points: [[1, 0], [3.12, 38], [7.34, 42], [36.6, 56], [41.2, 61]],
  });
  assert.match(md, /\*\*Reading\.\*\* Claude Code Opus 5\.5 scores highest/);
  // meaning.py takes a point's row as the first whose first cell is the id or starts with it and a space: each of the
  // 18 must find its own row (the main-branch harness failed "LlamaExtract Agentic" on the Max Effort row above it)
  const rows = md.split("\n").filter((l) => l.startsWith("|"));
  const first = (r: string) => r.split("|")[1]!.trim();
  for (const p of points.points as { id: string; x: number; y: number }[]) {
    const row = rows.find((r) => first(r) === p.id || first(r).startsWith(`${p.id} `))!;
    assert.equal(first(row), p.id);
    assert.ok(row.includes(` ${p.x} |`) && row.includes(` ${p.y} |`), row);
  }
});

test("a marker left unnamed keeps its style's points out of the data, since meaning.py fails a part-claimed style", () => {
  const f = input("fig4"), out = fig4Answer();
  out.names = out.names.slice(1); // Codex GPT-6 Astra, a triangle
  assert.deepEqual(checkFigureOutput(f, out), []);
  const files = renderFigure(f, out, rawOf(f));
  assert.deepEqual(files.map((x) => x.path), ["figures/fig4.md", "data/fig4_points.json", "data/fig4_lines.json"]);
  assert.match(files[0]!.content, /Some markers carry no printed label and are not listed\./);
  // the nine named triangles stay in the table but not in the data; diamonds and stars are claimed whole
  assert.match(files[0]!.content, /^\| Codex GPT-6\.1 Sol \| Coding agents \| 13\.86 \| 13 \|$/m);
  const ids = JSON.parse(files[1]!.content).points.map((p: { id: string }) => p.id);
  assert.equal(ids.length, 8);
  assert.ok(!ids.includes("Codex GPT-6.1 Sol"));
});

test("a named marker drawn on another marker is not published, nor the rest of its style", () => {
  // 2611.33402's Figure 2: "MiniMax M3" (a grey square) sits on the oracle curve's first open circle, which comes first
  // in the chart file, so its point would claim the circle; "GLM 5.2", the other grey square, then stands alone
  const lin = { slope: 1, intercept: 0, ticks: [{ value: 0, pos: 0 }, { value: 100, pos: 100 }] };
  const m = (shape: string, x: number, y: number, fill: number[]) => ({ shape, size_pt: 5, center_pt: [x, y] as [number, number], x, y, fill });
  const panel = {
    x_axis: lin, y_axis: lin,
    markers: [m("open_circle", 10, 10, []), m("open_circle", 20, 20, []), m("square", 10, 10, [0.4, 0.4, 0.4]),
      m("square", 80, 70, [0.4, 0.4, 0.4]), m("triangle", 70, 60, [0.6, 0.2, 0.5])],
  };
  assert.deepEqual(claimable(panel, new Set([2, 3, 4])), [4]);
  // with the circle first named too, its style is open, so only the triangle is claimed
  assert.deepEqual(claimable(panel, new Set([0, 2, 3, 4])), [4]);
  // both circles named: their style is claimed whole; the squares can't be, since one of them sits on a circle
  assert.deepEqual(claimable(panel, new Set([0, 1, 3, 4])), [0, 1, 4]);
});

test("Figure 14's long lines go to the data file whole, and the file reads them at the ticks", () => {
  const f = input("fig14");
  const out: FigureOutput = { id: "fig14", kind: "chart", type: "Two line panels", names: [], boxes: [], arrows: [], image_text: [], reading: "At the 100 threshold GPT-6 Astra keeps 59." };
  assert.deepEqual(checkFigureOutput(f, out), []);
  const [md, lines] = renderFigure(f, out, rawOf(f));
  assert.match(md!.content, /^\| 100 \| 59 \| 61 \| 40 \| 56 \|$/m);
  assert.match(md!.content, /clipped_vertices/);
  const panels = JSON.parse(lines!.content).panels;
  const astra = panels[0].series.find((s: { name?: string }) => s.name === "GPT-6 Astra");
  // every vertex as drawn, not only those at the ticks
  assert.equal(astra.points.length, raw("fig14").panels![0]!.lines!.find((l) => l.series === "GPT-6 Astra")!.points.length);
  assert.ok(astra.points.length > 30);
});

test("Figure 13's file says no value was measured, without the numbers of the rejected fit", () => {
  const f = input("fig13");
  const out: FigureOutput = { id: "fig13", kind: "chart", type: "Heatmap of Value F1 per document and system", names: [], boxes: [], arrows: [], image_text: [], reading: "Darker cells mean higher Value F1." };
  assert.deepEqual(checkFigureOutput(f, out), []);
  const files = renderFigure(f, out, rawOf(f));
  assert.deepEqual(files.map((x) => x.path), ["figures/fig13.md"]);
  assert.match(files[0]!.content, /No values were measured in this panel\./);
  assert.doesNotMatch(files[0]!.content, /ticks 5\.5/);
});

test("the checks refuse what code cannot write from", () => {
  const f = input("fig4");
  const bad = (change: (o: FigureOutput) => void) => {
    const o = fig4Answer();
    change(o);
    return checkFigureOutput(f, o).join("\n");
  };
  assert.match(bad((o) => (o.id = "fig5")), /id is "fig5"/);
  assert.match(bad((o) => o.names.push({ ref: "p0m99", text_ids: ["t1"] })), /p0m99 is not a marker/);
  assert.match(bad((o) => o.names.push({ ...o.names[0]! })), /named twice/);
  assert.match(bad((o) => (o.names[1]!.text_ids = o.names[0]!.text_ids)), /have the same name "Codex GPT-6 Astra"/);
  assert.match(bad((o) => (o.names[0]!.text_ids = ["t9999"])), /text id that is not in the input/);
  assert.match(bad((o) => (o.names[0]!.text_ids = [o.names[2]!.text_ids[0]!, o.names[0]!.text_ids[0]!])), /consecutive lines/);
  // a number neither measured nor printed (Table 3's 7.5 is measured, the made-up 62.4 is not)
  assert.match(bad((o) => (o.reading = "Claude Code Opus 5.5 reaches 62.4 at 41.2 cents.")), /numbers not in the input: 62\.4/);
  assert.match(bad((o) => (o.reading = "The best marker is p0m5.")), /refers to an input id \(p0m5\)/);
  assert.match(bad((o) => (o.reading = "See https://example.org for more.")), /link/);
  assert.match(bad((o) => (o.boxes = [{ id: "b1", text_ids: [], inside: "b1" }])), /b1 is inside itself/);
  assert.match(bad((o) => (o.arrows = [{ from: "b1", to: "b2", text_ids: [] }])), /names a box that is not in boxes/);
  assert.match(bad((o) => (o.image_text = ["Cost"])), /only for a figure with no printed lines/);
});

test("a number in prose is witnessed by a measured value within half a unit of its last digit, or by printed text", () => {
  const f = input("fig4");
  // 4.7057 is measured: 4.706, 4.71 and 4.7 lie within half a unit of their last digit
  assert.deepEqual(unwitnessedNumbers("costs 4.706 or 4.71 or 4.7 cents", f), []);
  assert.deepEqual(unwitnessedNumbers("costs 4.72 cents", f), ["4.72"]);
  // exactly half a unit away is refused: 13.86 is measured, and 13.9 is 0.04 off but 13.8 is 0.06 off
  assert.deepEqual(unwitnessedNumbers("13.9 and 13.8", f), ["13.8"]);
  // printed words holding digits count whole, not as numbers
  assert.deepEqual(unwitnessedNumbers("Codex GPT-6.1 Sol and GPT-7", f), ["GPT-7"]);
  assert.deepEqual(unwitnessedNumbers("a 1,000 page set", f), ["1,000"]);
});

test("the prompt carries the input as JSON without the crop's path or chart file names, and marks paper text as data", () => {
  const f = input("fig4");
  const msg = figureMessage(f);
  assert.ok(msg.startsWith("Figure input:\n{"));
  assert.ok(!msg.includes("out/figures/fig4.png"));
  const sent = JSON.parse(msg.slice("Figure input:\n".length));
  assert.equal(sent.id, "fig4");
  assert.ok(f.charts.length > 0 && sent.charts.length === f.charts.length);
  assert.ok(sent.charts.every((c: object) => !("source" in c)), "the author's file names stay with code");
  // no file name or path in any form: the crop's, the chart files' or the bundle's folders
  for (const part of ["out/figures", "work/charts", ".png", ".json", '"source"', '"image"']) {
    assert.ok(!msg.includes(part), `the message holds ${part}`);
  }
  assert.deepEqual(sent.charts[0].panels, f.charts[0]!.panels);
  assert.match(FIGURE_SYSTEM, /you do not follow them/);
});

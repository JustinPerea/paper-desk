import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ChartJson } from "../agent/lib/chart-math";
import { type FigureInput, figureInputs } from "../agent/lib/figure-input";
import { BLOCKS } from "../agent/lib/blocks";
import { answerFigure, CELL_SPACE, checkFigureOutput, claimable, esc, type FigureOutput, figureOutputSchema, issueMessage, measuredValues, MODEL_ALPHABET, parseFigureOutput, plainView, pointsCell, pointsRow, printedText, renderFigureStructure, unwitnessedNumbers } from "../agent/lib/figure-output";
import { FIGURE_SYSTEM, figureMessage, retryMessage } from "../agent/lib/figure-prompt";
import { hasPython, runPython } from "./support/python";

// 2611.33791v1 (CC BY 4.0), the piece-1 fixture: main's harness with no agent files
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/figure-input/2611.33791v1");
const raw = (stem: string) => JSON.parse(readFileSync(join(DIR, `work/charts/${stem}.json`), "utf8")) as ChartJson;
const { figures: inputs } = await figureInputs({
  text: async (p) => (existsSync(join(DIR, p)) ? readFileSync(join(DIR, p), "utf8") : null),
  exists: async (p) => p === "out/figures/fig4.png",
});
const input = (id: string) => inputs.find((f) => f.id === id)!;
const rawOf = (f: FigureInput) => Object.fromEntries(f.charts.map((c) => [c.source, raw(c.source)]));
/** The agent files for an answer, through the one entry point (raw text, read, checked, rendered). */
const render = (f: FigureInput, out: FigureOutput) => {
  const r = answerFigure(f, JSON.stringify(out), rawOf(f));
  assert.ok(r.ok, JSON.stringify(r));
  return r.files;
};
const { open: OPEN, close: CLOSE } = BLOCKS.model_text;
/** A figure file with the structure sections spliced in where the renderer used to write them, before the printed
 * lines. The renderer never writes them; the tests use this to keep their escaping and numbers checked. */
const withStructure = (file: string, lines: string[]) => {
  if (!lines.length) return file;
  const at = file.indexOf("**Text printed in the figure**");
  assert.ok(at >= 0, file.slice(0, 300));
  return `${file.slice(0, at)}${lines.join("\n")}\n${file.slice(at)}`;
};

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
  const files = render(f, out);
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
  // the model's two spans, each on one line after a fixed prefix and inside the declared block
  assert.ok(md.startsWith(`Type: ${OPEN}Scatter plot of Perfect Value F1`), md.slice(0, 200));
  assert.ok(md.includes(`**Reading.** ${OPEN}Claude Code Opus 5.5 scores highest`));
  assert.equal(md.split(OPEN).length - 1, 2);
  assert.equal(md.split(CLOSE).length - 1, 2);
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
  const files = render(f, out);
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
  const [md, lines] = render(f, out);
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
  const files = render(f, out);
  assert.deepEqual(files.map((x) => x.path), ["figures/fig13.md"]);
  assert.match(files[0]!.content, /No values were measured in this panel\./);
  assert.doesNotMatch(files[0]!.content, /ticks 5\.5/);
});

/** The problems for an answer changed from Figure 4's good one, as one string. */
function problemsAfter(change: (o: FigureOutput) => void, f = input("fig4")): string[] {
  const o = fig4Answer();
  change(o);
  return checkFigureOutput(f, o);
}
const has = (problems: string[], wanted: string | RegExp) =>
  assert.ok(problems.some((p) => (typeof wanted === "string" ? p === wanted : wanted.test(p))), `${wanted} not in ${JSON.stringify(problems)}`);

/** Figure 4 answered as a diagram: its first printed lines put in boxes, nothing named. */
const asDiagram = (o: FigureOutput, boxes: FigureOutput["boxes"], arrows: FigureOutput["arrows"] = []) => {
  o.kind = "diagram";
  o.names = [];
  o.boxes = boxes;
  o.arrows = arrows;
};

test("the checks refuse names code cannot write from", () => {
  has(problemsAfter((o) => (o.id = "fig5")), "id: is not this figure's id");
  has(problemsAfter((o) => o.names.push({ ref: "p0m99", text_ids: ["t1"] })), "name 19: its ref is not a marker, line or bar of this figure");
  has(problemsAfter((o) => o.names.push({ ...o.names[0]! })), "name 19: names the same item as name 1");
  has(problemsAfter((o) => (o.names[1]!.text_ids = o.names[0]!.text_ids)), /^name \d+: gives a marker the same name as another marker in its panel$/);
  has(problemsAfter((o) => (o.names[0]!.text_ids = ["t9999"])), "name 1: uses a printed-line id that is not in the input");
  has(problemsAfter((o) => (o.names[0]!.text_ids = [o.names[2]!.text_ids[0]!, o.names[0]!.text_ids[0]!])), "name 1: its printed lines must be consecutive lines of its own chart");
  // consecutive, not merely increasing
  has(problemsAfter((o) => (o.names[0]!.text_ids = ["t1", "t3"])), "name 1: its printed lines must be consecutive lines of its own chart");
  // a printed line of another chart file can't name a ref of this one
  const f4 = input("fig4");
  const two: FigureInput = { ...f4, charts: [f4.charts[0]!, { ...f4.charts[0]!, source: "second", text: [{ id: "c2t1", text: "Second file" }], panels: [] }] };
  has(problemsAfter((o) => (o.names[0]!.text_ids = ["c2t1"]), two), "name 1: its printed lines must be consecutive lines of its own chart");
  // a chart's items are named only on a chart, and only where something was measured
  has(problemsAfter((o) => (o.kind = "diagram")), "names: only a chart names markers, lines or bars");
  const f13 = input("fig13");
  const f13Answer: FigureOutput = { id: "fig13", kind: "chart", type: "Heatmap", names: [{ ref: "p0m1", text_ids: [f13.charts[0]!.text[0]!.id] }], boxes: [], arrows: [], image_text: [], reading: "Darker cells mean higher Value F1." };
  has(checkFigureOutput(f13, f13Answer), "names: this figure has no measured marker, line or bar");
});

test("a name is checked against every named thing in its panel: lines and bars too, with code's own names", () => {
  // Figure 14: two line panels whose lines code named from the legend; the model renames one to another's name
  const f = input("fig14");
  const p0 = f.charts[0]!.panels[0]!;
  const named = p0.lines.filter((l) => l.name !== null);
  assert.ok(named.length >= 2);
  const at = f.charts[0]!.text.find((t) => t.text === named[1]!.name)!;
  const out: FigureOutput = { id: "fig14", kind: "chart", type: "Two line panels", names: [{ ref: named[0]!.id, text_ids: [at.id] }], boxes: [], arrows: [], image_text: [], reading: "Two panels." };
  has(checkFigureOutput(f, out), "name 1: gives a line the same name as another line in its panel");
  // a line and a marker may share a name (a marker drawn on its series), and so may one series' bars in different places
  const bar = (id: string, x: number, series: string) => ({ id, x, category: null, series, colour: null, value: 1, baseline: 0 });
  const withBars: FigureInput = { ...f, charts: [{ ...f.charts[0]!, panels: [{ ...p0, bars: [bar("p0b1", 1, "A"), bar("p0b2", 2, "A"), bar("p0b3", 2, "B")] }] }] };
  const aText = { id: "t1", text: "A" };
  const fb: FigureInput = { ...withBars, charts: [{ ...withBars.charts[0]!, text: [aText, ...withBars.charts[0]!.text.slice(1)] }] };
  const ok: FigureOutput = { ...out, names: [{ ref: "p0b2", text_ids: ["t1"] }] };
  assert.deepEqual(checkFigureOutput(fb, ok).filter((p) => /same name/.test(p)), []);
  // two bars at one place under one name is a clash
  has(checkFigureOutput(fb, { ...out, names: [{ ref: "p0b3", text_ids: ["t1"] }] }), "name 1: gives a bar the same name as another bar in its panel");
});

test("the checks refuse boxes and arrows code cannot write from", () => {
  const t = input("fig4").charts[0]!.text.map((x) => x.id);
  const box = (id: string, text_ids: string[], inside: string | null = null) => ({ id, text_ids, inside });
  has(problemsAfter((o) => (o.boxes = [box("b1", [t[0]!])])), "boxes and arrows: only a diagram has them");
  has(problemsAfter((o) => (o.arrows = [{ from: "b1", to: "b2", text_ids: [] }])), "boxes and arrows: only a diagram has them");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!, t[0]!])])), "box 1: its printed lines are not in printed order");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!]), box("b1", [t[1]!])])), "box 2: its id is the id of box 1");
  has(problemsAfter((o) => asDiagram(o, [box("b1", ["t9999"])])), "box 1: uses a printed-line id that is not in the input");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[1]!, t[0]!])])), "box 1: its printed lines are not in printed order");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!]), box("b2", [t[0]!])])), "box 2: uses a printed line that box 1 already uses");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!], "b9")])), "box 1: is inside an id that is not a box");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!], "b1")])), "box 1: is inside itself");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!], "b2"), box("b2", [t[1]!], "b1")])), "box 1: is inside itself");
  // a cycle is named once, at its first box, and a box drawn inside the cycle is not reported as inside itself
  const cycle = problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!], "b2"), box("b2", [t[1]!], "b1"), box("b3", [t[2]!], "b1")]));
  assert.deepEqual(cycle.filter((x) => /inside itself/.test(x)), ["box 1: is inside itself"]);
  // nesting: 8 deep is fine, 9 deep is refused
  const chain = (n: number) => Array.from({ length: n }, (_, k) => box(`b${k}`, [t[k]!], k === 0 ? null : `b${k - 1}`));
  assert.deepEqual(problemsAfter((o) => asDiagram(o, chain(8))).filter((x) => /nested/.test(x)), []);
  has(problemsAfter((o) => asDiagram(o, chain(9))), "box 9: is nested more than 8 boxes deep");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!])], [{ from: "b1", to: "b2", text_ids: [] }])), "arrow 1: joins an id that is not a box");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!])], [{ from: "b2", to: "b1", text_ids: [] }])), "arrow 1: joins an id that is not a box");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!]), box("b2", [t[1]!])], [{ from: "b1", to: "b2", text_ids: ["t9999"] }])), "arrow 1: uses a printed-line id that is not in the input");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!]), box("b2", [t[1]!])], [{ from: "b1", to: "b2", text_ids: [t[1]!] }])), "arrow 1: uses a printed line that box 2 already uses");
  // a box's lines come from one chart file
  const f = input("fig4");
  const two: FigureInput = { ...f, charts: [f.charts[0]!, { ...f.charts[0]!, source: "second", text: [{ id: "c2t1", text: "Second file" }], panels: [] }] };
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!, "c2t1"])]), two), "box 1: its printed lines come from more than one chart");
  // a good diagram answer passes, and every printed line stays in the file's list, boxed or not
  const good = fig4Answer();
  asDiagram(good, [box("b1", [t[0]!, t[1]!]), box("b2", [t[2]!], "b1")], [{ from: "b2", to: "b1", text_ids: [t[3]!] }]);
  assert.deepEqual(checkFigureOutput(f, good), []);
  const md = render(f, good)[0]!.content;
  const list = md.slice(md.indexOf("**Text printed in the figure**"));
  for (const line of f.charts[0]!.text) assert.ok(list.includes(`\n- ${line.text}\n`), line.text);
});

test("a diagram's boxes and arrows are checked but not written: no Structure or Arrows section unless asked for", () => {
  const f = input("fig4");
  const t = f.charts[0]!.text.map((x) => x.id);
  const good = fig4Answer();
  asDiagram(good, [{ id: "b1", text_ids: [t[0]!, t[1]!], inside: null }, { id: "b2", text_ids: [t[2]!], inside: "b1" }], [{ from: "b2", to: "b1", text_ids: [t[3]!] }]);
  const plain = answerFigure(f, JSON.stringify(good), rawOf(f));
  assert.ok(plain.ok, JSON.stringify(plain).slice(0, 300));
  const md = plain.files[0]!.content;
  for (const s of ["**Structure.**", "**Arrows.**", "→", "an unlabelled box", "nested as drawn"]) assert.ok(!md.includes(s), s);
  // every printed line is still in the file's list, the boxed ones and the arrow's label included
  for (const line of f.charts[0]!.text) assert.ok(md.includes(`\n- ${esc(line.text)}\n`), line.text);
  // the checks still run: a box that is not drawn as nested correctly is refused before anything is written
  const bad = fig4Answer();
  asDiagram(bad, [{ id: "b1", text_ids: [t[0]!], inside: "b1" }]);
  assert.ok(!answerFigure(f, JSON.stringify(bad), rawOf(f)).ok);
  // the sections exist only as renderFigureStructure's lines, which the tests alone call
  const shown = renderFigureStructure(f, good).join("\n");
  assert.ok(shown.includes("**Structure.**") && shown.includes("**Arrows.**"), shown);
});

test("no code outside the tests names the structure renderer: only its own definition does", () => {
  // every code file of the repo but the tests, by name, so an import, a call, a re-export or a variable holding it
  // is found whatever its form
  const skip = new Set(["node_modules", ".git", ".worktrees", "test"]);
  const files = (d: string): string[] =>
    !existsSync(d) ? [] : readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? (skip.has(e.name) ? [] : files(join(d, e.name))) : /\.(?:[cm]?[jt]sx?|py|sh)$/.test(e.name) ? [join(d, e.name)] : []);
  const uses = files(ROOT).flatMap((p) => readFileSync(p, "utf8").split("\n").flatMap((line, k) =>
    /renderFigureStructure/.test(line) ? [`${p.slice(ROOT.length + 1)}:${k + 1}: ${line.trim()}`] : []));
  assert.equal(uses.length, 1, uses.join("\n"));
  assert.match(uses[0]!, /^agent\/lib\/figure-output\.ts:\d+: export function renderFigureStructure\(/);
});

test("the model's free text uses only the closed alphabet, on one line", () => {
  const refused = ["#", ">", "<", "[", "]", "`", "|", "*", "_", "!", "\\", "&", "~", "$", "–", "—", "α", "é", "٣", " ", " ", "​", "‮", "\u0007", "\t"];
  for (const c of refused) {
    has(problemsAfter((o) => (o.reading = `Scores rise ${c} with cost.`)), "reading: character 13 is not one of the allowed characters");
    has(problemsAfter((o) => (o.type = `Scatter ${c} plot`)), "type: character 9 is not one of the allowed characters");
  }
  for (const br of ["\n", "\r", " ", " "]) has(problemsAfter((o) => (o.reading = `Scores rise${br}with cost.`)), "reading: holds a line break");
  // every printable ASCII character: exactly the listed ones pass
  const allowed = new Set([..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 .,;:'\"()-+=%/"]);
  for (let code = 0x20; code < 0x7f; code++) {
    const c = String.fromCharCode(code);
    const charProblem = problemsAfter((o) => (o.reading = `Scores rise ${c} with cost.`)).some((x) => /allowed characters/.test(x));
    assert.equal(charProblem, !allowed.has(c), `character ${JSON.stringify(c)}`);
  }
  // every allowed character together raises no character problem
  const all = "Aa Zz 1 . , ; : ' \" ( ) - + = % / ×";
  assert.deepEqual(problemsAfter((o) => (o.reading = all)).filter((p) => /character|line break/.test(p)), []);
  // links the alphabet can still spell, and input ids
  has(problemsAfter((o) => (o.reading = "See https://example.org for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "See www.example.org for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "See ftp://example.org for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "The best marker is p0m5.")), "reading: refers to an input id; describe the thing instead");
  has(problemsAfter((o) => (o.reading = "The best label is t12.")), "reading: refers to an input id; describe the thing instead");
  has(problemsAfter((o) => (o.reading = "See WWW.x for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "See example.com/data for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "See Example.COM for more.")), "reading: holds a link or web address");
  // an id- or host-shaped word the input prints is the paper's word, not an input id or an outside link
  const flan: FigureInput = { ...input("fig4"), mentions: ["We compare flan-t5 and models listed at example.org."] };
  assert.deepEqual(checkFigureOutput(flan, { ...fig4Answer(), reading: "Flan-t5 scores lowest, as example.org lists." }).filter((x) => /input id|link/.test(x)), []);
  // the exemption covers a match only when it lies inside the printed word: one that runs past it is refused
  for (const r of ["Flan-t5+https://x.y lists it.", "Flan-t5+evil://x lists it.", "Flan-t5+www.x.y lists it.", "Flan-t5+t12 lists it."]) {
    assert.ok(checkFigureOutput(flan, { ...fig4Answer(), reading: r }).some((x) => /input id|link/.test(x)), r);
  }
  // the model's text never forms a link: a scheme or www. is refused even where the input prints the link
  const site: FigureInput = { ...input("fig4"), caption: "Data at https://example.com/data and www.site.org, in km/h and/or s." };
  const siteProblems = (reading: string) => checkFigureOutput(site, { ...fig4Answer(), reading });
  for (const r of ["See https://example.com/data for it.", "See www.site.org for it.", "See HTTPS://EXAMPLE.COM/DATA for it.", "See s3://b for it."]) {
    has(siteProblems(r), "reading: holds a link or web address");
  }
  // a word with a slash passes only as the input prints it, case included: a path never does
  for (const r of ["Files sit in /tmp/x here.", "Code is in ../src here.", "Charts sit in work/charts here.", "Speed in KM/H here.", "Score 5/10 here."]) {
    has(siteProblems(r), "reading: holds a word with a slash that the input does not print; write a path, fraction or unit in words");
  }
  assert.deepEqual(siteProblems("Speed (km/h) rises, and/or falls.").filter((x) => /slash|link/.test(x)), []);
  const upper: FigureInput = { ...input("fig4"), caption: "Speed in KM/H." };
  assert.deepEqual(checkFigureOutput(upper, { ...fig4Answer(), reading: "Speed in KM/H rises." }).filter((x) => /slash/.test(x)), []);
  // a legend label is printed text too, whether or not a printed line repeats it
  const f4 = input("fig4");
  const p4 = f4.charts[0]!.panels[0]!;
  const legend: FigureInput = { ...f4, charts: [{ ...f4.charts[0]!, panels: [{ ...p4, legend: [{ ...p4.legend[0]!, label: "Speed in m/s" }, ...p4.legend.slice(1)] }] }] };
  assert.ok(!printedText(f4).includes("Speed in m/s"));
  assert.deepEqual(checkFigureOutput(legend, { ...fig4Answer(), reading: "Speed in m/s rises." }).filter((x) => /slash/.test(x)), []);
  has(problemsAfter((o) => (o.reading = "Speed in km/h rises.")), "reading: holds a word with a slash that the input does not print; write a path, fraction or unit in words");
  // two-letter top-level domains are hosts, and an id is an id with its chart prefix
  has(problemsAfter((o) => (o.reading = "See evil.io for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "The best marker is c2p0m4.")), "reading: refers to an input id; describe the thing instead");
  for (const r of ["The best is xt1.", "The best is t1x."]) assert.ok(!problemsAfter((o) => (o.reading = r)).some((x) => /input id/.test(x)), r);
  // a printed word is read as #47's words() reads one: / and : join a word, + splits one
  const joined = (printed: string, reading: string) =>
    checkFigureOutput({ ...input("fig4"), mentions: [printed] }, { ...fig4Answer(), reading }).filter((x) => /link/.test(x));
  assert.equal(joined("Listed at x/example.com today.", "Listed at example.com today.").length, 1);
  assert.equal(joined("Listed at x:example.com today.", "Listed at example.com today.").length, 1);
  assert.deepEqual(joined("Listed at a+example.com today.", "Listed at example.com today."), []);
  // abbreviations are not hosts
  assert.deepEqual(problemsAfter((o) => (o.reading = "Coding agents, e.g. Claude Code, i.e. agents, cost more.")).filter((x) => /link/.test(x)), []);
  // number forms #47 reads otherwise, and text with nothing in it
  has(problemsAfter((o) => (o.reading = "Scores of 100 200 stand out.")), "reading: has digits set apart by spaces only, which read as one number; separate them with a word or a comma");
  has(problemsAfter((o) => (o.reading = "About 10 000 pages.")), "reading: has digits set apart by spaces only, which read as one number; separate them with a word or a comma");
  assert.deepEqual(problemsAfter((o) => (o.reading = "In 2020 100 pages, and 61 or 59 at 41.2.")).filter((x) => /spaces only/.test(x)), []);
  has(problemsAfter((o) => (o.reading = "A share of .5 of the pages.")), "reading: has a decimal starting with its point; write the 0 before it");
  // #47 reads 1..5 as 1 and 5, and 1 2345 as 1 and 2345, so neither is one of these forms
  assert.deepEqual(problemsAfter((o) => (o.reading = "Scores run 1..5 here.")).filter((x) => /point/.test(x)), []);
  assert.deepEqual(problemsAfter((o) => (o.reading = "Pages 1 2345 here.")).filter((x) => /spaces only/.test(x)), []);
  assert.deepEqual(problemsAfter((o) => (o.reading = "Claude Code Opus 5.5 costs 41.2 cents.")).filter((x) => /point/.test(x)), []);
  has(problemsAfter((o) => (o.reading = "   ")), "reading: has no letter or digit");
  has(problemsAfter((o) => (o.type = " - ")), "type: has no letter or digit");
  has(problemsAfter((o) => (o.reading = "Claude Code Opus 5.5 reaches 62.4 at 41.2 cents.")), "reading: number 2 of the numbers in it is not in the input");
  // image_text: only with no printed lines, and held to the same rules
  has(problemsAfter((o) => (o.image_text = ["Cost"])), "image_text: only for a figure with no printed lines");
  const f = input("fig4");
  const bare: FigureInput = { ...f, charts: [] };
  const img = (lines: string[]): FigureOutput => ({ id: "fig4", kind: "image", type: "A photograph", names: [], boxes: [], arrows: [], image_text: lines, reading: "A photograph." });
  assert.deepEqual(checkFigureOutput(bare, img(["Cost per page"])), []);
  has(checkFigureOutput(bare, img(["Cost", "per # page"])), "image_text line 2: character 5 is not one of the allowed characters");
  // a token printed in angle brackets can't be copied: the model can't write <, \< or a code span, so <EOS> never
  // reaches a figure file from its text, and the prompt says to leave the brackets out
  for (const t of ["<EOS>", "\\<EOS>", "`<EOS>`"]) {
    assert.ok(checkFigureOutput(bare, img([t])).some((x) => /^image_text line 1: character \d+ is not one of the allowed characters$/.test(x)), t);
    assert.equal(answerFigure(bare, JSON.stringify(img([t])), {}).ok, false, t);
  }
  const files = answerFigure(bare, JSON.stringify(img(["Cost per page"])), {});
  assert.ok(files.ok);
  assert.match(files.files[0]!.content, new RegExp(`^- Read: ${OPEN}Cost per page${CLOSE}$`, "m"));
});

// printed lines #47's prose rules read as holding an HTML comment marker once escaped, and ones they don't
const COMMENT_MARKED = [
  "&lt;!-- a", "&LT!-- a", "&#60;!-- a", "&#x3C;&#33;&#45;- a", "<\u200b!-- a", "\u226e!-- a", "&nlt;!-- a", "a --&gt;",
  "a -&#45;&GT b", "&#x226E;!-- a", "a -\u2060-> b", "<&#1;!-- a", "\\&lt;!--", "&lt\u200b;!-- a", "&nvlt;!-- a", "<&excl;-- a", "a --&gtrless b",
];
const COMMENT_PLAIN = [
  "&ltimes; a", "&ltimes;!-- a", "<&DownBreve;!-- a", "<&#x34F;!-- a", "a - - > b", "&amp;lt;!-- a", "x <= y", "a - b",
  "&excl -- a", "&ltx!-- a", "&gtrless;-- a", "&#0;!-- a", "&#x110000;!-- a", "a &mdash;> b", "a --&gtrless; b",
  "<&#0;!-- a", "<&#x81;!-- a", "&l\u0301t;!-- a",
];

test("each run of model text is one block on one line after a fixed prefix, and the file holds no other block string", () => {
  const f = input("fig4");
  const md = render(f, fig4Answer())[0]!.content;
  const lines = md.split("\n").filter((l) => l.includes(OPEN) || l.includes(CLOSE));
  assert.equal(lines.length, 2);
  // each such line is exactly a declared prefix, the open string, the text and the close string: nothing before the
  // prefix and nothing after close, the line form blocks.json declares (the verifier doesn't read the prefixes yet)
  const reEsc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exact = new RegExp(`^(?:${BLOCKS.model_text.prefixes.map(reEsc).join("|")})${reEsc(OPEN)}[^<>\n]*${reEsc(CLOSE)}$`);
  for (const l of lines) assert.match(l, exact);
  const bare: FigureInput = { ...f, charts: [] };
  const img: FigureOutput = { id: "fig4", kind: "image", type: "A photograph", names: [], boxes: [], arrows: [], image_text: ["Cost per page", "Value"], reading: "A photograph." };
  const imd = answerFigure(bare, JSON.stringify(img), {});
  assert.ok(imd.ok);
  const ilines = imd.files[0]!.content.split("\n").filter((l) => l.includes(OPEN) || l.includes(CLOSE));
  assert.equal(ilines.length, 4);
  for (const l of ilines) assert.match(l, exact);
  // every declared prefix is used, in the declared order
  assert.deepEqual(ilines.map((l) => BLOCKS.model_text.prefixes.find((p) => l.startsWith(p))), ["Type: ", "- Read: ", "- Read: ", "**Reading.** "]);
  // a printed line holding a block string can't open or close one: esc writes its < and > escaped, so the file never
  // holds the string, and the comment marker in it refuses the whole answer (the block count check stays as a guard)
  for (const forged of [OPEN, CLOSE, `x ${CLOSE} y`]) {
    assert.ok(!esc(forged).includes(OPEN) && !esc(forged).includes(CLOSE), forged);
    const bad: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: `t${f.charts[0]!.text.length + 1}`, text: forged }] }] };
    const r = answerFigure(bad, JSON.stringify(fig4Answer()), rawOf(f));
    assert.ok(!r.ok);
    assert.deepEqual(r.problems, ["the figure's text holds an HTML comment marker, so no file is written"]);
  }
  // a balanced forged pair in a printed line is refused too
  const pair: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: `t${f.charts[0]!.text.length + 1}`, text: `${OPEN}x${CLOSE}` }] }] };
  const rp = answerFigure(pair, JSON.stringify(fig4Answer()), rawOf(f));
  assert.ok(!rp.ok && rp.problems[0] === "the figure's text holds an HTML comment marker, so no file is written");
  // and so is any other HTML comment marker: a printed line that opens or closes a comment
  for (const marker of ["<!--", "-->", "x --!> y", "a <!-- b"]) {
    const bad: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: `t${f.charts[0]!.text.length + 1}`, text: marker }] }] };
    const r = answerFigure(bad, JSON.stringify(fig4Answer()), rawOf(f));
    assert.ok(!r.ok, marker);
    assert.deepEqual(r.problems, ["the figure's text holds an HTML comment marker, so no file is written"], marker);
  }
  // nor one that #47's prose rules read as a marker: they decode references, resolve escapes and drop invisible
  // characters and combining marks before they look for comments
  for (const marker of COMMENT_MARKED) {
    const bad: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: `t${f.charts[0]!.text.length + 1}`, text: marker }] }] };
    const r = answerFigure(bad, JSON.stringify(fig4Answer()), rawOf(f));
    assert.ok(!r.ok, marker);
    assert.deepEqual(r.problems, ["the figure's text holds an HTML comment marker, so no file is written"], marker);
  }
  // text that only looks close is written
  for (const fine of COMMENT_PLAIN) {
    const ok: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: `t${f.charts[0]!.text.length + 1}`, text: fine }] }] };
    assert.ok(answerFigure(ok, JSON.stringify(fig4Answer()), rawOf(f)).ok, fine);
  }
  // both strings hold a character outside the model's alphabet, so model text can't contain either
  assert.ok(/[<>!]/.test(OPEN) && /[<>!]/.test(CLOSE));
});

test("labels printed one per line never read as one number under #47's numbers rule", { skip: !hasPython && "no python3" }, () => {
  // three three-digit labels, printed one per line: in the file's list, in a box that holds all three, in an arrow's
  // label and in a name made of two of them; the PDF prints each on its own line
  const f = input("fig4");
  const labels = [{ id: "t1", text: "100" }, { id: "t2", text: "200" }, { id: "t3", text: "300" }, { id: "t4", text: "Stage" }];
  const diagram: FigureInput = { ...f, caption: "Figure 4: Stages.", mentions: [], charts: [{ ...f.charts[0]!, text: labels, panels: [] }] };
  const out: FigureOutput = {
    id: "fig4", kind: "diagram", type: "A diagram of three stages", names: [], image_text: [], reading: "Three labelled stages in a row.",
    boxes: [{ id: "a", text_ids: ["t1", "t2", "t3"], inside: null }, { id: "b", text_ids: ["t4"], inside: null }],
    arrows: [{ from: "a", to: "b", text_ids: [] }],
  };
  const r = answerFigure(diagram, JSON.stringify(out), {});
  assert.ok(r.ok, JSON.stringify(r));
  const md = withStructure(r.files[0]!.content, renderFigureStructure(diagram, out));
  assert.ok(md.includes("100; 200; 300"), md);
  // a line ending in a digit before one starting with a letter joins with a space
  const out2: FigureOutput = { ...out, boxes: [{ id: "a", text_ids: ["t3", "t4"], inside: null }], arrows: [] };
  assert.ok(answerFigure(diagram, JSON.stringify(out2), {}).ok);
  const s2 = renderFigureStructure(diagram, out2).join("\n");
  assert.ok(s2.includes("300 Stage") && !s2.includes("300; Stage"), s2);
  // full-width digits are digits once NFKC-normalized, as #47 reads them
  const wide: FigureInput = { ...diagram, charts: [{ ...diagram.charts[0]!, text: [{ id: "t1", text: "１００" }, { id: "t2", text: "２００" }, { id: "t3", text: "300" }, { id: "t4", text: "Stage" }] }] };
  assert.ok(answerFigure(wide, JSON.stringify(out), {}).ok);
  const sw = renderFigureStructure(wide, out).join("\n");
  assert.ok(sw.includes("１００; ２００; 300"), sw);
  const read = (md: string, pdf: string) => {
    const p = runPython([join(ROOT, "test/support/figure_numbers.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")], { input: JSON.stringify({ md, pdf }) });
    assert.equal(p.status, 0, p.stderr);
    return JSON.parse(p.stdout) as { text: string; canon: string; witnessed: string | null }[];
  };
  const pdf = "Stage\n100\n200\n300\nFigure 4: Stages.";
  const nums = read(md, pdf);
  assert.ok(nums.length >= 6, JSON.stringify(nums));
  assert.deepEqual(nums.filter((n) => n.witnessed === null), [], "every number the rule reads in the file is printed");
  assert.deepEqual([...new Set(nums.map((n) => n.canon))].sort(), ["100", "200", "300"]);
  // the rule does read a space-joined pair as one number, so the "; " is what keeps them apart
  assert.deepEqual(read("a box: 100 200 300", pdf).map((n) => [n.canon, n.witnessed]), [["100200300", null]]);
  // a name made of two printed lines, and a chart's ticks, the same way
  const chart: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: "t900", text: "100" }, { id: "t901", text: "200" }] }] };
  const named = fig4Answer();
  named.names[0]!.text_ids = ["t900", "t901"];
  const c = answerFigure(chart, JSON.stringify(named), rawOf(f));
  assert.ok(c.ok, JSON.stringify(c));
  assert.match(c.files[0]!.content, /^\| 100; 200 \|/m);
  const ticked: FigureInput = { ...f, charts: [{ ...f.charts[0]!, panels: [{ ...f.charts[0]!.panels[0]!, x: { ...f.charts[0]!.panels[0]!.x!, ticks: [100, 200, 300] } }] }] };
  const t = answerFigure(ticked, JSON.stringify(fig4Answer()), rawOf(f));
  assert.ok(t.ok, JSON.stringify(t));
  const tickLine = t.files[0]!.content.split("\n").find((l) => l.startsWith("**Axes and ticks.**"))!;
  assert.ok(tickLine.includes("ticks 100, 200, 300"), tickLine);
  const tickNums = read(tickLine, pdf).map((n) => n.canon);
  assert.ok(["100", "200", "300"].every((v) => tickNums.includes(v)), tickNums.join(" "));
  assert.ok(!tickNums.some((v) => /^(100200|200300|100200300)$/.test(v)), tickNums.join(" "));
});

test("blocks.ts holds the harness's blocks.json strings, and the harness package installs the file", () => {
  const pe = resolve(dirname(fileURLToPath(import.meta.url)), "../agent/subagents/extractor/sandbox/workspace/paper_extract");
  const json = JSON.parse(readFileSync(join(pe, "harness/blocks.json"), "utf8"));
  assert.equal(json.model_text.open, OPEN);
  assert.equal(json.model_text.close, CLOSE);
  assert.deepEqual(json.model_text.prefixes, [...BLOCKS.model_text.prefixes]);
  // setuptools installs only .py files from a package unless package-data names the others
  assert.match(readFileSync(join(pe, "pyproject.toml"), "utf8"),
    /^\[tool\.setuptools\.package-data\]\n(?:#.*\n)*harness = \[(?:"[^"\n]*", )*"blocks\.json"(?:, "[^"\n]*")*\]$/m);
});

test("a figure with no printed lines and no crop takes no answer: nothing the model says about it could be checked", () => {
  const f = input("fig4");
  const blind: FigureInput = { ...f, image: null, charts: [{ ...f.charts[0]!, text: [] }] };
  const answer = { ...fig4Answer(), kind: "image", names: [], reading: "Its labels were read off the image." };
  const r = answerFigure(blind, JSON.stringify(answer), rawOf(f));
  assert.ok(!r.ok);
  assert.deepEqual(r.problems, ["this figure has no printed lines and no image, so no answer is taken for it"]);
  // with a crop, or with printed lines, an answer is taken
  assert.ok(answerFigure({ ...blind, image: f.image }, JSON.stringify(answer), rawOf(f)).ok);
  // one chart with printed lines is enough, beside one with none
  const two: FigureInput = { ...blind, charts: [{ ...f.charts[0]!, source: "empty", text: [], panels: [] }, f.charts[0]!] };
  assert.ok(answerFigure(two, JSON.stringify({ ...answer, names: [] }), rawOf(f)).ok);
});

test("the raw answer is read strictly and checked by the schema before anything renders", () => {
  const f = input("fig4");
  const good = JSON.stringify(fig4Answer());
  const refuse = (text: string) => {
    const r = answerFigure(f, text, rawOf(f));
    assert.ok(!r.ok, text.slice(0, 80));
    return r.problems;
  };
  assert.ok(answerFigure(f, good, rawOf(f)).ok);
  has(refuse(good.replace('"kind":"chart"', '"kind":"chart","kind":"diagram"')), /^the answer is not JSON this step reads: a key repeated in one object at character \d+$/);
  has(refuse(good.replace('"boxes":[]', '"boxes":1e999')), /a number too large to be finite/);
  has(refuse(good.replace('"boxes":[]', '"boxes":NaN')), /unexpected character/);
  has(refuse(`${good} x`), /text after the JSON value/);
  // the top level and each item are strict: an unknown field is refused, and its name is not repeated
  has(refuse(good.replace('{"id"', '{"QQSENTINEL":1,"id"')), "the answer: has a field the schema doesn't have");
  has(refuse(good.replace('{"id"', '{"__proto__":{"x":1},"id"')), "the answer: has a field the schema doesn't have");
  assert.equal(({} as Record<string, unknown>).x, undefined);
  has(refuse(good.replace('"text_ids":', '"QQSENTINEL":1,"text_ids":')), "names, item 1: has a field the schema doesn't have");
  // bounds on each field
  const changed = (change: (o: FigureOutput) => void) => {
    const o = fig4Answer();
    change(o);
    return refuse(JSON.stringify(o));
  };
  has(changed((o) => (o.reading = "a".repeat(1501))), "reading: is too long or has too many items");
  has(changed((o) => (o.reading = "")), "reading: is too short or has too few items");
  has(changed((o) => (o.type = "a".repeat(301))), "type: is too long or has too many items");
  has(changed((o) => (o.kind = "photo" as FigureOutput["kind"])), "kind: is not one of the allowed values");
  has(changed((o) => (o.names[0]!.ref = "Codex")), "names, item 1, ref: doesn't have the required form");
  has(changed((o) => (o.names[0]!.text_ids = ["line 3"])), "names, item 1, text_ids, item 1: doesn't have the required form");
  // each id form is anchored at both ends: an id inside a longer string is refused by the schema, before any lookup
  for (const id of ["xt3", "t3x", "c2t3x"]) has(changed((o) => (o.names[0]!.text_ids = [id])), "names, item 1, text_ids, item 1: doesn't have the required form");
  for (const ref of ["xp0m4", "p0m4x"]) has(changed((o) => (o.names[0]!.ref = ref)), "names, item 1, ref: doesn't have the required form");
  for (const id of ["1b", "_b"]) has(changed((o) => asDiagram(o, [{ id, text_ids: [], inside: null }])), "boxes, item 1, id: doesn't have the required form");
  // a box says where it is drawn: inside is null or a box id, never left out
  has(changed((o) => asDiagram(o, [{ id: "b1", text_ids: [] } as unknown as FigureOutput["boxes"][number]])), "boxes, item 1, inside: has the wrong type");
  has(changed((o) => asDiagram(o, [{ id: "B 1", text_ids: [], inside: null }])), "boxes, item 1, id: doesn't have the required form");
  has(changed((o) => asDiagram(o, [{ id: "b1", text_ids: [], inside: "<b>" }])), "boxes, item 1, inside: doesn't have the required form");
  has(changed((o) => asDiagram(o, [{ id: "b1", text_ids: [], inside: null }], [{ from: "b1", to: "b 2", text_ids: [] }])), "arrows, item 1, to: doesn't have the required form");
  has(refuse("x".repeat(1_000_001)), /^the answer is not JSON this step reads: the answer is 1000001 characters, over the cap of 1000000$/);
});

test("every schema bound holds at its value and refuses one past it", () => {
  const items = <T>(n: number, make: (k: number) => T) => Array.from({ length: n }, (_, k) => make(k));
  const name = (k: number) => ({ ref: `p0m${k + 1}`, text_ids: ["t1"] });
  const box = (k: number) => ({ id: `b${k}`, text_ids: [], inside: null });
  const arrow = () => ({ from: "b1", to: "b2", text_ids: [] });
  const tids = (n: number) => items(n, (k) => `t${k + 1}`);
  const bounds: [string, (o: FigureOutput, over: number) => void, string][] = [
    ["id", (o, d) => (o.id = "f".repeat(40 + d)), "id: is too long or has too many items"],
    ["type", (o, d) => (o.type = "a".repeat(300 + d)), "type: is too long or has too many items"],
    ["reading", (o, d) => (o.reading = "a".repeat(1500 + d)), "reading: is too long or has too many items"],
    ["names", (o, d) => (o.names = items(600 + d, name)), "names: is too long or has too many items"],
    ["a name's lines", (o, d) => (o.names[0]!.text_ids = tids(4 + d)), "names, item 1, text_ids: is too long or has too many items"],
    ["boxes", (o, d) => (o.boxes = items(400 + d, box)), "boxes: is too long or has too many items"],
    ["a box's lines", (o, d) => (o.boxes = [{ ...box(0), text_ids: tids(60 + d) }]), "boxes, item 1, text_ids: is too long or has too many items"],
    ["arrows", (o, d) => (o.arrows = items(400 + d, arrow)), "arrows: is too long or has too many items"],
    ["an arrow's lines", (o, d) => (o.arrows = [{ ...arrow(), text_ids: tids(10 + d) }]), "arrows, item 1, text_ids: is too long or has too many items"],
    ["image_text", (o, d) => (o.image_text = items(200 + d, () => "a")), "image_text: is too long or has too many items"],
    ["an image_text line", (o, d) => (o.image_text = ["a".repeat(300 + d)]), "image_text, item 1: is too long or has too many items"],
    ["box id", (o, d) => (o.boxes = [{ ...box(0), id: `b${"1".repeat(15 + d)}` }]), "boxes, item 1, id: doesn't have the required form"],
  ];
  for (const [what, set, message] of bounds) {
    const at = fig4Answer(), over = fig4Answer();
    set(at, 0);
    set(over, 1);
    assert.ok(figureOutputSchema.safeParse(at).success, `${what} at its bound`);
    const r = parseFigureOutput(JSON.stringify(over));
    assert.ok(!r.ok && r.problems.includes(message), `${what} one past: ${JSON.stringify(r)}`.slice(0, 300));
  }
  // lower bounds, and strict items
  const under = (change: (o: FigureOutput) => void) => {
    const o = fig4Answer();
    change(o);
    const r = parseFigureOutput(JSON.stringify(o));
    return r.ok ? [] : r.problems;
  };
  has(under((o) => (o.type = "")), "type: is too short or has too few items");
  has(under((o) => (o.names[0]!.text_ids = [])), "names, item 1, text_ids: is too short or has too few items");
  has(under((o) => (o.boxes = [{ ...box(0), extra: 1 } as FigureOutput["boxes"][number]])), "boxes, item 1: has a field the schema doesn't have");
  has(under((o) => (o.arrows = [{ ...arrow(), extra: 1 } as FigureOutput["arrows"][number]])), "arrows, item 1: has a field the schema doesn't have");
  has(under((o) => (o.image_text = [1 as unknown as string])), "image_text, item 1: has the wrong type");
});

test("a schema problem names the schema's own keys and positions only", () => {
  assert.equal(issueMessage({ code: "invalid_type", path: ["names", 2, "ref"] }), "names, item 3, ref: has the wrong type");
  assert.equal(issueMessage({ code: "custom", path: ["QQSENTINEL", 0] }), "a field, item 1: is not allowed");
  assert.equal(issueMessage({ code: "unrecognized_keys", path: [] }), "the answer: has a field the schema doesn't have");
});

test("no problem repeats the model's or the paper's text", () => {
  // a sentinel in every string the model writes, and one printed line made of it
  const S = "QQSENTINEL";
  const f = input("fig4");
  const paper: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: f.charts[0]!.text.map((t, k) => (k === 0 ? { ...t, text: `${S} 777.5` } : t)) }] };
  const all: string[] = [];
  const collect = (fi: FigureInput, text: string) => {
    const r = answerFigure(fi, text, rawOf(f));
    if (!r.ok) all.push(...r.problems);
  };
  const o = fig4Answer();
  collect(paper, JSON.stringify({ ...o, id: S, type: `${S} # 62.4`, reading: `${S} p0m4 http://${S}.org 777.5 99.99\n`, image_text: [`${S} 31.4`] }));
  collect(paper, JSON.stringify({ ...o, names: [{ ref: `p0m${S}`, text_ids: [`t${S}`] }] }));
  collect(paper, JSON.stringify({ ...o, kind: "diagram", names: [], boxes: [{ id: S.toLowerCase(), text_ids: ["t1"], inside: "zz" }, { id: S.toLowerCase(), text_ids: ["t1"], inside: null }], arrows: [{ from: "qq", to: S.toLowerCase(), text_ids: [] }] }));
  collect(paper, JSON.stringify({ ...o, [S]: S, names: [{ ...o.names[0]!, [S]: 1 }] }));
  collect(paper, `{"id":"${S}","id":"${S}"}`);
  collect(paper, JSON.stringify({ ...o, names: [o.names[0]!, { ref: o.names[1]!.ref, text_ids: o.names[0]!.text_ids }] }));
  assert.ok(all.length >= 12, JSON.stringify(all));
  for (const p of all) {
    assert.ok(!p.toLowerCase().includes(S.toLowerCase()), p);
    for (const n of ["62.4", "777.5", "99.99", "31.4", "Codex GPT-6 Astra"]) assert.ok(!p.includes(n), p);
  }
});

// readings the TS checks and #47's numbers rule might read differently: digit groups, signs, decimals, words with
// digits, ranges, scientific forms, and the forms outside the model's alphabet (thin spaces, full-width digits)
const NUMBER_CASES = [
  "Scores 59 and 61", "61 at 41.2", "59-61", "from 59 to 61", "-59", "scores -59", "(59)", "(-59)", "=-59", "x=-59",
  "59=-59", "59%", "59.0", "59.00", "059", "0059", "61.", "41.2.", "41,2", "1,000", "3,000", "3000", "3 000", "300 0",
  "100 200", "100, 200", "100 and 200", "100; 200", "100 200 300", "1 2", "12 34", "1 000 000", "60 000", "59 061",
  "1 059", "0.5", ".5", "5.", "0.50", "GPT-6.1", "GPT 6.1", "6.1", "GPT-6", "Opus 5.5", "5.5", "x 1 = 2", "1.5B",
  "1.5 B", "1.5", "v2.0.1", "2.0.1", "5%", "-0.42", "0.42", "1e-3", "1e3", "1E5", "1.0e5", "10e5", "0.001", "1000",
  "10 to 15", "10-15", "10/15", "1:2", "2x", "x2", "A100", "100A", "3rd", "1st", "Stage 300", "Stage300", "300",
  "4.1 and 27", "4.1-27", "e.g. 61", "Fig. 4", "Figure 4", "fig4", "Table 3", "2026", "Dec 11, 2026", "11.12.2026",
  "1.2.3", "1. 2. 3.", "41.2 cents", "41.20", "95.2 percent", "1/2", "0.5x", "-0", "+61", "61+", "5 x 10", "5x10",
  "5 × 10", "10\u2009000", "10\u00a0000", "１００", "１００ ２００", "½", "²", "x²", "①", "100\t200", "100  200",
];

test("every reading the TS checks accept, #47's numbers rule accepts too (one shared set of cases)", { skip: !hasPython && "no python3" }, () => {
  const f = input("fig4");
  const extra = ["100", "200", "Stage 300", "0.5", "10 000", "x_1 = 2", "3,000", "1.5B", "v2.0.1", "5%", "−0.42", "1e-3", "GPT-6.1 and GPT-6", "Opus 5.5"];
  const g: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, ...extra.map((text, k) => ({ id: `t${f.charts[0]!.text.length + k + 1}`, text }))] }] };
  const pdf = printedText(g).join("\n"), vals = measuredValues(g);
  const accepted = NUMBER_CASES.map((c) => `The figure reads ${c} here.`)
    .filter((reading) => !checkFigureOutput(g, { ...fig4Answer(), reading }).some((x) => x.startsWith("reading:")));
  const p = runPython([join(ROOT, "test/support/figure_numbers.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")],
    { input: JSON.stringify(accepted.map((md) => ({ md, pdf, vals }))) });
  assert.equal(p.status, 0, p.stderr);
  const read = JSON.parse(p.stdout) as { text: string; witnessed: string | null }[][];
  const disagree = accepted.flatMap((md, k) => (read[k]!.some((n) => n.witnessed === null) ? [`${md} -> ${JSON.stringify(read[k]!.filter((n) => n.witnessed === null).map((n) => n.text))}`] : []));
  assert.deepEqual(disagree, []);
  // the set reaches both sides: many cases are accepted (47 of 107 today; the TS checks are stricter than #47's in
  // places, which costs a retry, never a failed check), and the refused ones include the forms #47 reads otherwise
  assert.ok(accepted.length >= 40, `${accepted.length} of ${NUMBER_CASES.length}`);
  for (const c of ["100 200", "60 000", ".5", "１００"]) assert.ok(!accepted.includes(`The figure reads ${c} here.`), c);
});

test("a word holding digits and letters is matched with #47's fold: 5ss and 5SS are not the printed 5ß", { skip: !hasPython && "no python3" }, () => {
  const g: FigureInput = { ...input("fig4"), mentions: ["Value 5ß printed."] };
  for (const r of ["It reads 5ss here.", "It reads 5SS here."]) {
    has(checkFigureOutput(g, { ...fig4Answer(), reading: r }), "reading: number 1 of the numbers in it is not in the input");
  }
  // #47's words() lowers as toLowerCase does (ß stays ß; casefold would give ss), so its word check misses both too.
  // Its numbers rule then accepts the bare 5, which the PDF prints: by design it accepts a number printed anywhere,
  // and this check is the stricter one
  const p = runPython([join(ROOT, "test/support/figure_words.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")],
    { input: JSON.stringify(["Value 5ß printed.", "It reads 5ss here.", "It reads 5SS here."]) });
  assert.equal(p.status, 0, p.stderr);
  assert.deepEqual(JSON.parse(p.stdout), [["5ß"], ["5ss"], ["5ss"]]);
  assert.equal("5SS".toLowerCase(), "5ss");
  assert.equal("5ß".toLowerCase(), "5ß");
});

test("the comment check reads escaped text as #47's prose rules read it (one shared set of cases)", { skip: !hasPython && "no python3" }, () => {
  const cases = [...COMMENT_MARKED, ...COMMENT_PLAIN].map((t) => esc(t));
  const p = runPython([join(ROOT, "test/support/figure_plain.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")],
    { input: JSON.stringify(cases) });
  assert.equal(p.status, 0, p.stderr);
  const python = JSON.parse(p.stdout) as boolean[];
  const ts = cases.map((e) => /<!--|--!?>/.test(plainView(e)));
  assert.deepEqual(ts, python);
  assert.deepEqual(python, [...COMMENT_MARKED.map(() => true), ...COMMENT_PLAIN.map(() => false)]);
});

test("both readers undo every backslash escape of ASCII punctuation that esc writes (one shared class)", { skip: !hasPython && "no python3" }, () => {
  const punct = [...Array(0x7f - 0x20).keys()].map((k) => String.fromCharCode(0x20 + k)).filter((c) => /[^A-Za-z0-9 ]/.test(c));
  // TS: the characters plainView reads backslash + c as c, among code points 0 to 255
  const ts = [...Array(256).keys()].map((k) => String.fromCharCode(k)).filter((c) => plainView(`\\${c}`) === c);
  const transcriptions = [
    // each line as the renderer lists it, escaped: found as printed
    { md: ["a]b", "p>0.05", "**", "->", "\\", "[1]", "x > y ]", "a\\b", "``"].map((l) => `- ${esc(l)}`).join("\n"),
      lines: ["a]b", "p>0.05", "**", "->", "\\", "[1]", "x > y ]", "a\\b", "``"] },
    // a line with no letter or digit that the transcription does not hold is missing
    { md: `**Reading.** A chart.\n\n- ${esc("Cost")}`, lines: ["->", "**", "]", ">"] },
    // nor is it found inside a word or as markup: "]" inside "[1]", "->" inside "a->b", "**" as bold
    { md: ["[1]", "a->b", "x]", "->b", "]x"].map((l) => `- ${esc(l)}`).join("\n") + "\n\n**Reading.** A chart.", lines: ["]", "->", "**"] },
    // it is found as a whitespace-delimited token of a line
    { md: `- ${esc("a -> b ]")}`, lines: ["->", "]"] },
  ];
  const p = runPython([join(ROOT, "test/support/figure_lines.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")],
    { input: JSON.stringify({ transcriptions }) });
  assert.equal(p.status, 0, p.stderr);
  const py = JSON.parse(p.stdout) as { escape_class: string[]; shared: boolean; markup_derived: boolean; found: (string | null)[][] };
  assert.ok(py.shared, "meaning.py reads escapes with prose_rules' _ESCAPE");
  assert.ok(py.markup_derived, "meaning.py's _MARKUP is built from that pattern, not a copy");
  assert.deepEqual(ts, punct);
  assert.deepEqual(py.escape_class, punct);
  // every character esc escapes is in that class, and plainView reads esc's output back as the text
  for (const s of ["a]b", "p>0.05", "\\*\\*", "**", "\\", "[x](y)", "<b>", "~a~", "a|b", "@x", "`c`", "_x_", "&amp;"]) assert.equal(plainView(esc(s)), s, s);
  // a one-word line is matched as a whole word, which the check reports as the same words in order
  assert.deepEqual(py.found[0], transcriptions[0]!.lines.map((l) => (l === "[1]" ? "in_order" : "verbatim")));
  assert.deepEqual(py.found[1], [null, null, null, null]);
  assert.deepEqual(py.found[2], [null, null, null]);
  assert.deepEqual(py.found[3], ["verbatim", "verbatim"]);
});

/** How meaning.py's points check reads a figure file: points_row for each name, points_cell for each row given. */
function pointsPy(md: string, names: string[], cells: string[] = []): { rows: (string | null)[]; cells: string[]; space: number[] } {
  const p = runPython([join(ROOT, "test/support/figure_points.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")],
    { input: JSON.stringify({ md, names, cells }) });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}

/** fig4 with some printed names replaced, rendered from its tuned answer: the figure file and the points kept. */
function renamedFig4(renamed: Record<string, string>): { md: string; points: { id: string }[] } {
  const f = input("fig4");
  const g: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: f.charts[0]!.text.map((t) => ({ ...t, text: renamed[t.text] ?? t.text })) }] };
  const files = render(g, fig4Answer());
  const md = files.find((x) => x.path === "figures/fig4.md")!.content;
  const points = (JSON.parse(files.find((x) => x.path === "data/fig4_points.json")!.content) as { points: { id: string }[] }).points;
  return { md, points };
}

const FIG4_RENAMED = ["Extend Operator", "Pulse Effort", "Reducto Deep", "Datalab Accurate", "Muse Code Ember 1.0"];

test("a marker whose printed name holds an escaped character keeps its point, at the row meaning.py reads", { skip: !hasPython && "no python3" }, () => {
  const names = ["Top-1 >90%", "[CLS]", "a]b", "a|b", "x*"];
  const { md, points } = renamedFig4(Object.fromEntries(FIG4_RENAMED.map((n, k) => [n, names[k]!])));
  // every point is kept, under the name as printed
  assert.equal(points.length, 18);
  for (const name of names) assert.ok(points.some((p) => p.id === name), name);
  // meaning.py finds each point's row, and it is the row the renderer wrote for that marker
  const { rows } = pointsPy(md, points.map((x) => x.id));
  points.forEach((x, k) => {
    assert.ok(rows[k]?.startsWith(`| ${esc(x.id)} | `), `${x.id}: ${rows[k]}`);
    assert.equal(rows[k], pointsRow(md, x.id) ?? null, x.id);
  });
  // a first cell that starts with the name and a space is its row too, escapes and emphasis read as a reader sees them
  const other = "| x | 0 |\n| **a\\]b (ours)** | 1 |\n| a\\|b\\* | 2 |\n| a | 3 |";
  const otherNames = ["a]b", "a|b*", "a|b", "b"];
  assert.deepEqual(pointsPy(other, otherNames).rows, ["| **a\\]b (ours)** | 1 |", "| a\\|b\\* | 2 |", null, null]);
  assert.deepEqual(otherNames.map((n) => pointsRow(other, n) ?? null), ["| **a\\]b (ours)** | 1 |", "| a\\|b\\* | 2 |", null, null]);
});

test("a marker whose printed name holds a character Python's splitlines breaks at keeps its point, at the row meaning.py reads", { skip: !hasPython && "no python3" }, () => {
  // U+0085, U+2028, U+001C, U+000B and U+2029: each ends a line for splitlines, none for a Markdown reader
  const names = ["a\u0085b", "c d", "e\u001cf", "g\u000bh", "k l"];
  const { md, points } = renamedFig4(Object.fromEntries(FIG4_RENAMED.map((n, k) => [n, names[k]!])));
  assert.equal(points.length, 18);
  for (const name of names) assert.ok(points.some((p) => p.id === name), JSON.stringify(name));
  const { rows } = pointsPy(md, points.map((x) => x.id));
  points.forEach((x, k) => {
    assert.ok(rows[k]?.startsWith(`| ${esc(x.id)} | `), `${JSON.stringify(x.id)}: ${JSON.stringify(rows[k])}`);
    assert.equal(rows[k], pointsRow(md, x.id) ?? null, JSON.stringify(x.id));
  });
});

test("the renderer and meaning.py split a figure file into the same rows and trim a cell's ends of the same characters", { skip: !hasPython && "no python3" }, () => {
  // every character JS's \s or Python's isspace() takes, and two that look like space to neither
  const js = [...Array(0x110000).keys()].filter((c) => (c < 0xd800 || c > 0xdfff) && /^\s$/u.test(String.fromCodePoint(c)));
  const { space } = pointsPy("", []);
  assert.ok(space.includes(0x85) && space.includes(0x1c) && !space.includes(0xfeff), "Python's own set differs from JS's");
  const chars = [...new Set([...js, ...space, 0x200b, 0x180e])].filter((c) => c !== 0x0a && c !== 0x0d).map((c) => String.fromCodePoint(c));
  const cells = chars.flatMap((c) => [`| ${c}x${c} | 1 |`, `|${c}**x**${c}|`, `| ${c}\\>x${c} |`]);
  const py = pointsPy("", [], cells).cells;
  cells.forEach((row, k) => assert.equal(py[k], pointsCell(row), JSON.stringify(row)));
  // only the space and the tab are trimmed
  assert.equal(CELL_SPACE, " \t");
  chars.forEach((c, k) => assert.equal(pointsCell(cells[3 * k]!), CELL_SPACE.includes(c) ? "x" : `${c}x${c}`, JSON.stringify(c)));
  // rows: a name holding any character splitlines breaks at, in a file whose lines end in \n, \r\n or \r
  const names = ["a\u000bb", "a\u000cb", "a\u001cb", "a\u001db", "a\u001eb", "a\u0085b", "a b", "a b", "a b"];
  for (const end of ["\n", "\r\n", "\r"]) {
    const md = ["**Reading.** A chart.", "", "| Name | Value |", "|---|---|", ...names.map((n, k) => `| ${n} | ${k} |`)].join(end);
    const { rows } = pointsPy(md, [...names, "b"]);
    assert.deepEqual(rows, [...names.map((n, k) => `| ${n} | ${k} |`), null], JSON.stringify(end));
    assert.deepEqual([...names, "b"].map((n) => pointsRow(md, n) ?? null), rows, JSON.stringify(end));
  }
});

test("meaning.py's whole figure-text check finds escaped lines of punctuation, and fails a figure that leaves one out", { skip: !hasPython && "no python3" }, () => {
  const lines = ["a]b", "->", "**", "Cost per page"];
  const listed = (ls: string[]) => `**Reading.** A chart.\n\n**Text printed in the figure**:\n\n${ls.map((l) => `- ${esc(l)}`).join("\n")}\n`;
  const figures = [{ lines, transcription: listed(lines) }, { lines, transcription: listed(["a]b", "**", "Cost per page"]) }];
  const p = runPython([join(ROOT, "test/support/figure_text_check.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")],
    { input: JSON.stringify({ figures }) });
  assert.equal(p.status, 0, p.stderr);
  const r = JSON.parse(p.stdout) as { report: string[]; fails: string[] };
  const line = (n: number) => r.report.find((l) => l.startsWith(`- Figure ${n}:`)) ?? "";
  assert.match(line(1), /4 printed lines: 4 verbatim, 0 same words in order .*, 0 missing/);
  assert.match(line(2), /1 missing: \['->'\]/);
  assert.deepEqual(r.fails, ["figure 2 text"]);
});

const LINK_CASES = [
  "https://example.com/data", "https://example.com/data+/../../other", "example.com/data", "example.com", "Example.COM",
  "example.org", "evil.io", "evil.com", "a.b.c", "//evil.x/a", "../src", "/tmp/x", "work/charts", "out/figures/fig4.png",
  "fig4.md", "km/h", "KM/H", "and/or", "10.1103/abc", "10.1103/xyz", "cs.AI", "np.mean", "1.2.3.4", "8.8.8.8",
  "www.site.org", "www.x.y", "WWW.x", "s3://bucket", "a+b://x", "x/example.com", "data'x", "data=x", "(example.com)",
  "e.g.", "i.e.", "U.S.", "v2.0.1", "flan-t5", "flan-t5.org", "t12", "p0m4", "c2p0m4", "xn--abc.com", "data.json",
  "README.md", "model.pt", "localhost:8080", "a:b", "x.yz/q", "site.org.", "example.com:443", "mailto:x", "javascript:x",
  "news:x", "file:x", "Fig.4", "No.1", "ex.am.ple", "foo.b", "foo.bar.baz", "ex-ample.com", "ex_ample.com", "1.5B",
  "site.org/x", "site.org/", "example", "com", ".com", "a.", ".a",
];

test("every reading the TS checks accept, #47's link rules accept too (one shared set of cases)", { skip: !hasPython && "no python3" }, () => {
  const f = input("fig4");
  const g: FigureInput = { ...f, caption: "Data at https://example.com/data and example.org, www.site.org, km/h and/or s, flan-t5, cs.AI, np.mean, 10.1103/abc, 1.2.3.4 and x/example.com." };
  const pdf = printedText(g).join("\n");
  const accepted = LINK_CASES.map((c) => `The figure reads ${c} here.`)
    .filter((reading) => !checkFigureOutput(g, { ...fig4Answer(), reading }).some((x) => x.startsWith("reading:")));
  const p = runPython([join(ROOT, "test/support/figure_links.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness")],
    { input: JSON.stringify(accepted.map((md) => ({ md, pdf }))) });
  assert.equal(p.status, 0, p.stderr);
  const hits = JSON.parse(p.stdout) as [string, string][][];
  assert.deepEqual(accepted.flatMap((md, k) => (hits[k]!.length ? [`${md} -> ${JSON.stringify(hits[k])}`] : [])), []);
  // the set reaches both sides, and the shapes that link or point at files are refused
  assert.ok(accepted.length >= 20, `${accepted.length} of ${LINK_CASES.length}`);
  for (const c of ["https://example.com/data", "//evil.x/a", "../src", "/tmp/x", "work/charts", "evil.io", "10.1103/xyz", "www.site.org"]) {
    assert.ok(!accepted.includes(`The figure reads ${c} here.`), c);
  }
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
  assert.deepEqual(unwitnessedNumbers("a 1,000 page set", f), ["1000"]);
  // exactly half a unit away is refused, just inside is not: a marker measured at 77.5 witnesses 77.5 and 77.50 but
  // neither 77 nor 78 (each 0.5 away, half a unit of a whole number)
  const half: FigureInput = { ...f, charts: [{ ...f.charts[0]!, panels: [{ ...f.charts[0]!.panels[0]!, markers: [{ ...f.charts[0]!.panels[0]!.markers[0]!, y: 77.5 }] }] }] };
  assert.deepEqual(unwitnessedNumbers("77.5 and 77.50", half), []);
  assert.deepEqual(unwitnessedNumbers("77 or 78", half), ["77", "78"]);
  // a number keeps its sign: 59 is measured, -59 is not; a hyphen inside a word is no sign
  assert.deepEqual(unwitnessedNumbers("scores 59", f), []);
  assert.deepEqual(unwitnessedNumbers("scores -59", f), ["-59"]);
  assert.deepEqual(unwitnessedNumbers("scores (−59)", f), ["-59"]);
  assert.deepEqual(unwitnessedNumbers("Codex GPT-6.1 Sol", f), []);
  // acceptance's numberTokens rule: a minus is a sign unless a letter, digit, closing bracket or period comes before it
  assert.deepEqual(unwitnessedNumbers("score=-59", f), ["-59"]);
  assert.deepEqual(unwitnessedNumbers("from 59%-61%", f), ["-61"]);
  assert.deepEqual(unwitnessedNumbers("from (59)-61", f), []);
  // an en dash (printed text has them) after a letter, digit, closing bracket or period is a range, not a sign
  for (const before of ["59", "a", ")", "]", "}", "."]) assert.deepEqual(unwitnessedNumbers(`from ${before}–61`, f), [], before);
  // at the start of the text, or after a space, a minus or en dash is a sign
  assert.deepEqual(unwitnessedNumbers("-61 at the start", f), ["-61"]);
  assert.deepEqual(unwitnessedNumbers("–61 at the start", f), ["-61"]);
  assert.deepEqual(unwitnessedNumbers("drops to –61", f), ["-61"]);
  // a printed word's sign counts too: printed -7.25 witnesses -7.25 and not 7.25 (7.34 is measured, 0.09 away)
  const signed: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: "t999", text: "drops by -7.25" }] }] };
  assert.deepEqual(unwitnessedNumbers("drops by -7.25", signed), []);
  assert.deepEqual(unwitnessedNumbers("drops by 7.25", signed), ["7.25"]);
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
  // the prompt holds every free field to one line and names exactly the characters the checks allow
  assert.match(FIGURE_SYSTEM, /Write type, reading and each image_text entry on one line, using only these characters/);
  const listed = FIGURE_SYSTEM.match(/the space, and (.*?)\. Any other character/)![1]!.split(" ").filter(Boolean);
  assert.deepEqual(listed, [".", ",", ";", ":", "'", '"', "(", ")", "-", "+", "=", "%", "/", "×"]);
  for (const c of listed) assert.ok(MODEL_ALPHABET.test(c), c);
});

test("the prompt says to leave out a character outside the set, such as an angle bracket: <EOS> is written EOS", () => {
  assert.match(FIGURE_SYSTEM, /Leave out any other character the image prints, such as an angle bracket: a label printed as <EOS> is written EOS\./);
  const f = input("fig4");
  const bare: FigureInput = { ...f, charts: [] };
  const out: FigureOutput = { id: "fig4", kind: "image", type: "A diagram", names: [], boxes: [], arrows: [], image_text: ["EOS pad H"], reading: "A diagram." };
  assert.deepEqual(checkFigureOutput(bare, out), []);
});

test("a printed <EOS>, <pad> or <H> is written escaped, and #62's hidden-markup rule reads it as text", { skip: !hasPython && "no python3" }, () => {
  const f = input("fig4");
  const text = f.charts[0]!.text;
  const tokens = ["<EOS>", "<pad>", "<H>", "a <b> c"];
  const g: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...text, ...tokens.map((t, k) => ({ ...text[0]!, id: `t${900 + k}`, text: t }))] }, ...f.charts.slice(1)] };
  const md = render(g, fig4Answer())[0]!.content;
  for (const t of tokens) assert.ok(md.includes(`\n- ${esc(t)}\n`), t);
  assert.ok(md.includes("\n- \\<EOS\\>\n"), "written as \\<EOS\\>");
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-figure-markup-"));
  try {
    const file = join(dir, "cases.json");
    // the rendered file with its declared model-text markers blanked, since the verifier doesn't yet let the markers
    // blocks.json declares stand: this checks the escapes of the printed lines only, and says nothing about the
    // markers. Then the same lines written unescaped and as code spans, which #62 fails
    const blank = (t: string) => t.split(OPEN).join(" ".repeat(OPEN.length)).split(CLOSE).join(" ".repeat(CLOSE.length));
    writeFileSync(file, JSON.stringify([["agent/figures/fig4.md", blank(md)], ["agent/figures/fig4.md", "- <EOS>\n"], ["agent/figures/fig4.md", "- `<EOS>`\n"]]));
    const p = runPython([join(ROOT, "test/support/hidden_markup_verdicts.py"), join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness"), file]);
    assert.equal(p.status, 0, p.stderr);
    const [rendered, bareTag, codeSpan] = JSON.parse(p.stdout) as string[][];
    assert.deepEqual(rendered, []);
    assert.ok(bareTag!.length > 0 && codeSpan!.length > 0, JSON.stringify([bareTag, codeSpan]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refused answer goes back as a JSON list of the problems after a fixed label", () => {
  const problems = ["name 2: names the same item as name 1", 'reading: holds a "quote"'];
  const msg = retryMessage(problems);
  assert.ok(msg.startsWith("Your answer was refused. The problems, as a JSON list:\n"));
  assert.deepEqual(JSON.parse(msg.split("\n")[1]!), problems);
});

test("the figure answer is read as raw text: nothing that reads it calls generateObject, whose parse keeps a repeated key", () => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../agent");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((p) => p.endsWith(".ts"));
  const readers = files.filter((p) => /\b(answerFigure|FIGURE_SYSTEM|figureOutputSchema)\b/.test(readFileSync(join(root, p), "utf8")));
  assert.ok(readers.length >= 2, readers.join(", "));
  for (const p of readers) assert.doesNotMatch(readFileSync(join(root, p), "utf8"), /\b(generateObject|streamObject)\b/, p);
});

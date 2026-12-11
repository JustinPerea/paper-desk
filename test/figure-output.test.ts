import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { ChartJson } from "../agent/lib/chart-math";
import { type FigureInput, figureInputs } from "../agent/lib/figure-input";
import { BLOCKS } from "../agent/lib/blocks";
import { answerFigure, checkFigureOutput, claimable, type FigureOutput, figureOutputSchema, issueMessage, MODEL_ALPHABET, parseFigureOutput, unwitnessedNumbers } from "../agent/lib/figure-output";
import { FIGURE_SYSTEM, figureMessage, retryMessage } from "../agent/lib/figure-prompt";
import { hasPython, runPython } from "./support/python";

// 2611.33791v1 (CC BY 4.0), the piece-1 fixture: main's harness with no agent files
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
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!]), box("b1", [t[1]!])])), "box 2: its id is the id of box 1");
  has(problemsAfter((o) => asDiagram(o, [box("b1", ["t9999"])])), "box 1: uses a printed-line id that is not in the input");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[1]!, t[0]!])])), "box 1: its printed lines are not in printed order");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!]), box("b2", [t[0]!])])), "box 2: uses a printed line that box 1 already uses");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!], "b9")])), "box 1: is inside an id that is not a box");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!], "b1")])), "box 1: is inside itself");
  has(problemsAfter((o) => asDiagram(o, [box("b1", [t[0]!], "b2"), box("b2", [t[1]!], "b1")])), "box 1: is inside itself");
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

test("the model's free text uses only the closed alphabet, on one line", () => {
  const refused = ["#", ">", "<", "[", "]", "`", "|", "*", "_", "!", "\\", "&", "~", "$", "–", "—", "α", "é", "٣", " ", " ", "​", "‮", "\u0007", "\t"];
  for (const c of refused) {
    has(problemsAfter((o) => (o.reading = `Scores rise ${c} with cost.`)), "reading: character 13 is not one of the allowed characters");
    has(problemsAfter((o) => (o.type = `Scatter ${c} plot`)), "type: character 9 is not one of the allowed characters");
  }
  for (const br of ["\n", "\r", " ", " "]) has(problemsAfter((o) => (o.reading = `Scores rise${br}with cost.`)), "reading: holds a line break");
  // every allowed character together raises no character problem
  const all = "Aa Zz 1 . , ; : ' \" ( ) - + = % / ×";
  assert.deepEqual(problemsAfter((o) => (o.reading = all)).filter((p) => /character|line break/.test(p)), []);
  // links the alphabet can still spell, and input ids
  has(problemsAfter((o) => (o.reading = "See https://example.org for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "See www.example.org for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "See ftp://example.org for more.")), "reading: holds a link or web address");
  has(problemsAfter((o) => (o.reading = "The best marker is p0m5.")), "reading: refers to an input id; describe the thing instead");
  has(problemsAfter((o) => (o.reading = "Claude Code Opus 5.5 reaches 62.4 at 41.2 cents.")), "reading: number 2 of the numbers in it is not in the input");
  // image_text: only with no printed lines, and held to the same rules
  has(problemsAfter((o) => (o.image_text = ["Cost"])), "image_text: only for a figure with no printed lines");
  const f = input("fig4");
  const bare: FigureInput = { ...f, charts: [] };
  const img = (lines: string[]): FigureOutput => ({ id: "fig4", kind: "image", type: "A photograph", names: [], boxes: [], arrows: [], image_text: lines, reading: "A photograph." });
  assert.deepEqual(checkFigureOutput(bare, img(["Cost per page"])), []);
  has(checkFigureOutput(bare, img(["Cost", "per # page"])), "image_text line 2: character 5 is not one of the allowed characters");
  const files = answerFigure(bare, JSON.stringify(img(["Cost per page"])), {});
  assert.ok(files.ok);
  assert.match(files.files[0]!.content, new RegExp(`^- Read: ${OPEN}Cost per page${CLOSE}$`, "m"));
});

test("each run of model text is one block on one line after a fixed prefix, and the file holds no other block string", () => {
  const f = input("fig4");
  const md = render(f, fig4Answer())[0]!.content;
  const lines = md.split("\n").filter((l) => l.includes(OPEN) || l.includes(CLOSE));
  assert.equal(lines.length, 2);
  for (const l of lines) assert.match(l, new RegExp(`^(Type: |\\*\\*Reading\\.\\*\\* )${OPEN}[^<>]*${CLOSE}$`));
  // a printed line holding a block string can't open or close one: the whole answer is refused
  for (const forged of [OPEN, CLOSE, `x ${CLOSE} y`]) {
    const bad: FigureInput = { ...f, charts: [{ ...f.charts[0]!, text: [...f.charts[0]!.text, { id: `t${f.charts[0]!.text.length + 1}`, text: forged }] }] };
    const r = answerFigure(bad, JSON.stringify(fig4Answer()), rawOf(f));
    assert.ok(!r.ok);
    assert.deepEqual(r.problems, ["the figure's printed text holds a block's open or close string, so no file is written"]);
  }
  // both strings hold a character outside the model's alphabet, so model text can't contain either
  assert.ok(/[<>!]/.test(OPEN) && /[<>!]/.test(CLOSE));
});

test("labels printed one per line never read as one number under #47's numbers rule", { skip: !hasPython && "no python3" }, () => {
  // three three-digit labels, printed one per line: in the file's list, in a box that holds all three, in an arrow's
  // label and in a name made of two of them; the PDF prints each on its own line
  const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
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
  const md = r.files[0]!.content;
  assert.ok(md.includes("100; 200; 300"), md);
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
  // setuptools installs only .py files from a package unless package-data names the others
  assert.match(readFileSync(join(pe, "pyproject.toml"), "utf8"), /^\[tool\.setuptools\.package-data\]\n(?:#.*\n)*harness = \["blocks\.json"\]$/m);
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
  // a number keeps its sign: 59 is measured, -59 is not; a hyphen inside a word is no sign
  assert.deepEqual(unwitnessedNumbers("scores 59", f), []);
  assert.deepEqual(unwitnessedNumbers("scores -59", f), ["-59"]);
  assert.deepEqual(unwitnessedNumbers("scores (−59)", f), ["-59"]);
  assert.deepEqual(unwitnessedNumbers("Codex GPT-6.1 Sol", f), []);
  // acceptance's numberTokens rule: a minus is a sign unless a letter, digit, closing bracket or period comes before it
  assert.deepEqual(unwitnessedNumbers("score=-59", f), ["-59"]);
  assert.deepEqual(unwitnessedNumbers("from 59%-61%", f), ["-61"]);
  assert.deepEqual(unwitnessedNumbers("from (59)-61", f), []);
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

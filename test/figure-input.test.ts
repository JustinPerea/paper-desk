import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type Axis,
  type ChartJson,
  DISPLAY_PT,
  displayValue,
  legendGroup,
  lineVertices,
  printedNumbers,
  sampleAtTicks,
  tickNumber,
  toPos,
  unprintedTicks,
} from "../agent/lib/chart-math";
import {
  bodyParagraphs,
  CAPS,
  chartInput,
  FIGURE_REFERENCE,
  FIGURE_REFERENCE_MAX_CHARS,
  figureInputs,
  figureReference,
  mentionsFigure,
  mentionsOf,
} from "../agent/lib/figure-input";

// 2611.33791v1 (CC BY 4.0; see test/fixtures/README.md), as the main-branch harness wrote it with no agent files
const DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/figure-input/2611.33791v1");
const chart = (n: string) => JSON.parse(readFileSync(join(DIR, `work/charts/${n}.json`), "utf8")) as ChartJson;
const fig4 = chart("fig4").panels![0]!;
/** The verifier's figure reference with these figures' OCR word counts, in the shape the validator writes. */
const referenceOf = (words: Record<string, number | null>) =>
  JSON.stringify({ version: 1, figures: Object.fromEntries(Object.entries(words).map(([id, w]) => [id, { printed_lines: 0, ocr_words: w }])) });
const fig14 = chart("fig14").panels!;

/** Table 3 of the paper: ¢/page and Perfect Value F1, as printed, by the legend group the figure draws it in. */
const TABLE3: [string, string, number, number][] = [
  ["Codex GPT-6 Astra", "Coding agents", 95.2, 59.0],
  ["Codex GPT-6.1 Sol", "Coding agents", 13.9, 13.0],
  ["Codex GPT-6 Luna", "Coding agents", 1.1, 0.0],
  ["Codex GPT-6.1 Terra", "Coding agents", 4.1, 27.0],
  ["CC Opus 5.5", "Coding agents", 41.2, 61.0],
  ["CC Sonnet 5.5", "Coding agents", 20.0, 34.0],
  ["CC Haiku 5.5", "Coding agents", 4.7, 12.0],
  ["Muse Code Ember 1.0", "Coding agents", 5.6, 37.0],
  ["Gemini CLI Argon", "Coding agents", 36.2, 40.0],
  ["Gemini CLI Hydrogen", "Coding agents", 43.9, 46.0],
  ["LE Agentic Plus Max", "LlamaExtract", 36.6, 56.0],
  ["LE Agentic Plus", "LlamaExtract", 7.5, 36.0],
  ["LE Agentic", "LlamaExtract", 3.1, 38.0],
  ["LE Cost Effective", "LlamaExtract", 1.0, 0.0],
  ["Datalab Accurate", "Other extraction APIs", 7.3, 42.0],
  ["Extend Operator", "Other extraction APIs", 9.9, 34.0],
  ["Pulse Effort", "Other extraction APIs", 10.5, 19.0],
  ["Reducto Deep", "Other extraction APIs", 6.2, 1.0],
];

test("Figure 4's markers, on a log10 x axis, come out at Table 3's values, one marker per row", () => {
  const xa = fig4.x_axis!, ya = fig4.y_axis!;
  assert.equal(xa.scale, "log10");
  const shown = fig4.markers!.map((m) => ({
    x: displayValue(m.x!, xa)!.value,
    y: displayValue(m.y!, ya)!.value,
    group: legendGroup(m, fig4.marker_legend ?? []),
  }));
  // the fewest decimals that sit within DISPLAY_PT of the drawn marker: 4.7057 is 4.706 (4.71 would be 0.07 pt off)
  assert.deepEqual(shown.map((s) => s.x), [95.2, 13.86, 1.14, 4.06, 41.2, 19.98, 4.706, 5.64, 36.16, 43.9, 7.34, 9.88, 10.5, 6.18, 36.6, 7.5, 3.12, 1]);
  assert.deepEqual(shown.map((s) => s.y), [59, 13, 0, 27, 61, 34, 12, 37, 40, 46, 42, 34, 19, 1, 56, 36, 38, 0]);
  // Table 3 is the oracle: at its one decimal, each row is exactly one marker of its legend group, and each marker a row
  const r1 = (v: number) => Math.round(v * 10) / 10;
  const used = new Set<number>();
  for (const [name, group, cents, perfect] of TABLE3) {
    const hits = shown.flatMap((s, i) => (s.group === group && r1(s.x) === cents && r1(s.y) === perfect ? [i] : []));
    assert.equal(hits.length, 1, `${name}: ${hits.length} markers at (${cents}, ${perfect})`);
    used.add(hits[0]!);
  }
  assert.equal(used.size, shown.length);
});

test("a displayed value is within DISPLAY_PT of the drawing, and one decimal fewer would not be", () => {
  const cases: [number, Axis][] = [
    ...fig4.markers!.flatMap((m): [number, Axis][] => [[m.x!, fig4.x_axis!], [m.y!, fig4.y_axis!]]),
    ...fig14.flatMap((p) => p.lines!.flatMap((l) => l.points.flatMap(([x, y]): [number, Axis][] => [[x!, p.x_axis!], [y!, p.y_axis!]]))),
  ];
  for (const [v, ax] of cases) {
    const d = displayValue(v, ax)!;
    assert.ok(Math.abs(toPos(d.value, ax)! - toPos(v, ax)!) <= DISPLAY_PT, `${v} -> ${d.text}`);
    const dec = d.text.includes(".") ? d.text.split(".")[1]!.length : 0;
    if (dec > 0) {
      const fewer = Number(v.toFixed(dec - 1));
      assert.ok(Math.abs(toPos(fewer, ax)! - toPos(v, ax)!) > DISPLAY_PT, `${v}: ${fewer} would do`);
    }
  }
  // on a log axis a value is never rounded up across a decade's worth of points: 1.051 stays 1.051, not 1.1
  assert.equal(displayValue(1.051, fig4.x_axis!)!.text, "1.051");
  assert.equal(displayValue(-0.000001, fig4.y_axis!)!.text, "0");
  assert.equal(displayValue(0, fig4.x_axis!), null, "a log axis has no place for 0");
  // below 10^-6 every decimal rounds to 0, which a log axis cannot place: significant digits instead
  const tiny: Axis = { scale: "log10", slope: 0.02, intercept: -8, ticks: [] };
  const t = displayValue(3e-7, tiny)!;
  assert.equal(t.value, 3e-7);
  assert.ok(Math.abs(toPos(t.value, tiny)! - toPos(3e-7, tiny)!) <= DISPLAY_PT);
  assert.equal(displayValue(3.14159e-9, tiny)!.value, 3.14e-9);
});

test("Figure 14(a)'s step functions are read at the x ticks from drawn vertices and flat runs, never between", () => {
  const a = fig14[0]!;
  const rows: Record<string, (number | string)[]> = {};
  for (const l of a.lines!.filter((l) => l.series)) {
    rows[l.series!] = sampleAtTicks(l, a.x_axis!, a.y_axis!).map((s) => (s.at === "vertex" || s.at === "flat" ? s.y : s.at));
  }
  // thresholds 0, 20, 40, 60, 80, 100; at 100 the values are those systems' Perfect Value F1 in Table 3
  assert.deepEqual(rows, {
    "GPT-6 Astra": [100, 100, 99, 99, 94, 59],
    "CC Opus 5.5": [100, 99, 96, 93, 90, 61],
    "Gemini CLI Argon": [100, 69, 65, 61, 58, 40],
    "LE Max Effort": [100, 98, 95, 91, 89, 56],
  });
  const astra = sampleAtTicks(a.lines!.find((l) => l.series === "GPT-6 Astra")!, a.x_axis!, a.y_axis!);
  assert.deepEqual(astra.map((s) => s.at), ["vertex", "flat", "flat", "flat", "vertex", "vertex"]);
  // both ends meet the plot's frame (chart_points.py's clipped_vertices), which the transcription has to say
  assert.deepEqual(astra.map((s) => "on_edge" in s && s.on_edge), [true, false, false, false, false, true]);
});

test("a tick inside a sloped segment gives the two drawn vertices, and a tick past the line gives none", () => {
  const frontier = fig4.lines![0]!;
  assert.equal(frontier.series, "Cost-quality frontier");
  assert.deepEqual(lineVertices(frontier, fig4.x_axis!, fig4.y_axis!), [[1, 0], [3.12, 38], [7.34, 42], [36.6, 56], [41.2, 61]]);
  assert.deepEqual(sampleAtTicks(frontier, fig4.x_axis!, fig4.y_axis!), [
    { x: 1, at: "vertex", y: 0, vertex: 0, on_edge: false },
    { x: 10, at: "between", from: [7.34, 42], to: [36.6, 56], vertices: [2, 3] },
    { x: 100, at: "outside" },
  ]);
  // a vertical step drawn exactly at a tick gives the level before and after it
  const step = { points: [[0, 10], [5, 10], [5, 20], [9, 20]] as [number, number][] };
  const lin: Axis = { slope: 0.1, intercept: 0, ticks: [{ value: 5, pos: 50 }] };
  assert.deepEqual(sampleAtTicks(step, lin, lin), [{ x: 5, at: "step", y_from: 10, y_to: 20, vertices: [1, 2], on_edge: false }]);
});

test("Figure 14(b)'s short lines are given whole, as §F.2 reads them", () => {
  const panel = chartInput("fig14", chart("fig14")).panels[1]!;
  const perfect = panel.lines.find((l) => l.name === "Perfect (%)")!;
  // §F.2: one system reaches 61% Perfect, two 79%, three 84%, and coverage stops at 91%
  assert.deepEqual(perfect.vertices!.slice(0, 7), [[1, 61], [2, 79], [3, 84], [4, 87], [5, 89], [6, 90], [7, 91]]);
  assert.ok(perfect.vertices!.slice(6).every((v) => v![1] === 91));
  assert.equal(panel.lines.find((l) => l.name === "Mean Value F1 (%)")!.vertices![0]![1], 93.06);
  assert.equal(perfect.at_ticks, undefined);
  assert.deepEqual(panel.x!.ticks, [1, 2, 3, 6, 9, 12, 15, 18]);
});

test("the chart input groups Figure 4's markers by legend and gives the printed lines near each as hints", () => {
  const c = chartInput("fig4", chart("fig4"));
  const p = c.panels[0]!;
  const text = (id: string) => c.text.find((t) => t.id === id)!.text;
  assert.deepEqual(p.x, { label: "Cost per page (cents, log scale)", scale: "log10", ticks: [1, 10, 100], fit_residual_pt: p.x!.fit_residual_pt });
  assert.ok(p.x!.fit_residual_pt! < 0.001);
  const count = (g: string) => p.markers.filter((m) => m.legend === g).length;
  assert.deepEqual([count("Coding agents"), count("Other extraction APIs"), count("LlamaExtract")], [10, 4, 4]);
  assert.deepEqual(p.markers[0], {
    id: "p0m1", shape: "triangle", colour: "#0891b2", legend: "Coding agents", x: 95.2, y: 59,
    labels_near: p.markers[0]!.labels_near,
  });
  assert.equal(text(p.markers[0]!.labels_near[0]!.text_id), "Codex GPT-6 Astra");
  // tick rows, the axis titles and the legend's labels name no marker
  const near = p.markers.flatMap((m) => m.labels_near.map((l) => text(l.text_id)));
  assert.ok(near.every((t) => !/^[\d\s.]+$/.test(t) && !["Cost per page (cents, log scale)", "Perfect Value F1 (%)", "Coding agents", "LlamaExtract"].includes(t)), near.join(" | "));
  // every system of Table 3 is printed in the figure as a line of its own, so a name can be chosen from the lines
  // rather than typed; the nearest line is the right one for 14 of the 18 markers, so it can't be taken as the answer
  const lines = c.text.map((t) => t.text);
  // the figure prints Table 3's systems in full, in Table 3's order here
  const names = ["Codex GPT-6 Astra", "Codex GPT-6.1 Sol", "Codex GPT-6 Luna", "Codex GPT-6.1 Terra", "Claude Code Opus 5.5",
    "Claude Code Sonnet 5.5", "Claude Code Haiku 5.5", "Muse Code Ember 1.0", "Gemini CLI Argon", "Gemini CLI Hydrogen",
    "LlamaExtract Agentic Plus Max Effort", "LlamaExtract Agentic Plus", "LlamaExtract Agentic", "LlamaExtract Cost Effective",
    "Datalab Accurate", "Extend Operator", "Pulse Effort", "Reducto Deep"];
  assert.deepEqual(names.filter((n) => !lines.includes(n)), []);
  const right = TABLE3.map(([, group, cents, perfect], i) => {
    const m = p.markers.find((m) => m.legend === group && Math.round(m.x! * 10) / 10 === cents && Math.round(m.y * 10) / 10 === perfect)!;
    return text(m.labels_near[0]!.text_id) === names[i];
  });
  assert.equal(right.filter(Boolean).length, 14);
  assert.deepEqual(p.lines.map((l) => [l.name, l.dashed, l.vertices!.length]), [["Cost-quality frontier", true, 5]]);
});

test("a legend label is cleaned to one line wherever it goes, and a shape is one the harness names", () => {
  const withLegend = (legend: (l: string) => string, shape: (s: string) => string, markerShape = (s: string) => s): ChartJson => {
    const c = chart("fig4");
    const p = c.panels![0]!;
    return { ...c, panels: [{ ...p, marker_legend: p.marker_legend!.map((e) => ({ ...e, label: legend(e.label), shape: shape(e.shape) })),
      markers: p.markers!.map((m) => ({ ...m, shape: markerShape(m.shape) })) }] };
  };
  const p = chartInput("fig4", withLegend((l) => l.replace(" ", "\n# "), (s) => s)).panels[0]!;
  assert.deepEqual([...new Set(p.markers.map((m) => m.legend))].sort(), ["Coding # agents", "LlamaExtract", "Other # extraction APIs"]);
  assert.ok(p.legend.every((e) => !/\s\s|\n/.test(e.label)));
  // a shape the harness doesn't name means the file isn't the harness's: the whole chart file is unreadable
  for (const bad of ["<img src=x onerror=alert(1)>", "Circle", "open circle", "_x", "x_", "a__b", "", "x".repeat(41)]) {
    assert.throws(() => chartInput("fig4", withLegend((l) => l, () => bad)), /shape/, bad);
    assert.throws(() => chartInput("fig4", withLegend((l) => l, (s) => s, () => bad)), /shape/, bad);
  }
  // an unmeasured panel's legend is still written, so its shapes are checked too
  const c = withLegend((l) => l, () => "<b>");
  assert.throws(() => chartInput("fig4", { ...c, panels: [{ ...c.panels![0]!, y_axis: null }] }), /shape/);
  for (const good of ["circle", "diamond", "square", "diamond_or_square", "triangle", "star", "plus", "x", "cross", "open_circle", "open_triangle", "open_square_or_diamond"]) {
    assert.doesNotThrow(() => chartInput("fig4", withLegend((l) => l, () => good, () => good)), good);
  }
});

test("an axis fit through numbers inside words gives no values, and says why (Figure 13, a heatmap)", () => {
  // chart_points.py fitted a y axis through "5.5" and "1.0" of the row labels "Claude Code Haiku 5.5" and "Muse Code
  // Ember 1.0"; through it the heatmap's white dots would read as values such as 68.5
  const raw = chart("fig13");
  assert.deepEqual(raw.panels![0]!.y_axis!.ticks!.map((t) => t.value), [5.5, 1]);
  assert.deepEqual(unprintedTicks(raw.panels![0]!.y_axis!, printedNumbers(raw.text_blocks!)), [5.5, 1]);
  const c = chartInput("fig13", raw);
  assert.equal(c.panels.length, 1);
  assert.deepEqual([c.panels[0]!.y, c.panels[0]!.markers, c.panels[0]!.lines, c.panels[0]!.bars], [null, [], [], []]);
  assert.match(c.panels[0]!.note!, /ticks 5\.5, 1 are not printed as tick labels/);
  // the real axes of Figures 4 and 14 have every tick printed, whether alone or in a row ("1 2 3", "0 20 40 …")
  for (const n of ["fig4", "fig14"]) {
    const ch = chart(n);
    const printed = printedNumbers(ch.text_blocks!);
    for (const p of ch.panels!) for (const ax of [p.x_axis!, p.y_axis!]) assert.deepEqual(unprintedTicks(ax, printed), [], n);
  }
});

test("bars on a numeric x axis get their measured x, not the word under them; empty panels are left out", () => {
  // 2611.33896's Figure 4: chart_points.py took the x title "Loop of the context" as four bars' category words
  const lin = (slope: number, ticks: number[]) => ({ slope, intercept: 0, ticks: ticks.map((v) => ({ value: v, pos: v / slope })) });
  const bars = [1, 2].map((x, i) => ({ value: [87.5, 54.3][i]!, baseline_value: 0, x_center_pt: x * 10, category_word: ["Loop", "of"][i]! }));
  const numeric: ChartJson = {
    panels: [
      { x_axis: lin(0.1, [1, 2]), y_axis: lin(1, [0, 100]), x_categorical: false, bars },
      // axes fitted on a diagram, with nothing measured (2611.33402's Figure 1)
      { x_axis: null, y_axis: lin(1, [77, 86]), x_categorical: true, markers: [], lines: [], bars: [] },
    ],
    text_blocks: [{ bbox: [0, 0, 1, 1], text: "1 2\n0\n100\n77\n86\nLoop of the context" }],
  };
  const c = chartInput("fig4", numeric);
  assert.equal(c.panels.length, 1);
  assert.deepEqual(c.panels[0]!.bars.map((b) => [b.id, b.x, b.category, b.value]), [["p0b1", 1, null, 87.5], ["p0b2", 2, null, 54.3]]);
  // on a categorical axis the word is what there is
  // on a log x axis the bar's place goes back through 10^x: bars at 10 and 100
  const logx = { scale: "log10" as const, slope: 0.1, intercept: 0, ticks: [{ value: 10, pos: 10 }, { value: 100, pos: 20 }] };
  const onLog = chartInput("fig5", { panels: [{ ...numeric.panels![0]!, x_axis: logx, bars: bars.map((b, i) => ({ ...b, x_center_pt: [10, 20][i]! })) }], text_blocks: [{ bbox: [0, 0, 1, 1], text: "10 100\n0\n100" }] });
  assert.deepEqual(onLog.panels[0]!.bars.map((b) => b.x), [10, 100]);
  const cat = chartInput("fig9", { panels: [{ ...numeric.panels![0]!, x_axis: null, x_categorical: true }], text_blocks: numeric.text_blocks }, "c2");
  assert.deepEqual(cat.panels[0]!.bars.map((b) => [b.id, b.x, b.category]), [["c2p0b1", null, "Loop"], ["c2p0b2", null, "of"]]);
  assert.deepEqual(cat.text.map((t) => t.id).slice(0, 2), ["c2t1", "c2t2"]);
});

test("tick labels are read in the forms papers print them", () => {
  assert.deepEqual(["2,000", "100k", "1M", "50%", "−0.5", "1e-3", "0", "−1e−3"].map(tickNumber), [2000, 100000, 1000000, 50, -0.5, 0.001, 0, -0.001]);
  assert.deepEqual(["5.5x", "v1", "1,00", "Haiku", ""].map(tickNumber), [null, null, null, null, null]);
  assert.deepEqual(printedNumbers([{ bbox: [0, 0, 1, 1], text: "1 2 3\nClaude Code Haiku 5.5\n100k" }]), [1, 2, 3, 100000]);
});

test("a paragraph mentions a figure by its own number, in a list or a range, and nothing else", () => {
  assert.ok(mentionsFigure("as shown in Figure 4.", "4"));
  assert.ok(mentionsFigure("(Fig. 4(a))", "4"));
  assert.ok(mentionsFigure("Figures 4 and 14 show", "14"));
  assert.ok(mentionsFigure("Figs. 3–5 compare", "4"));
  assert.ok(mentionsFigure("see Figure S2", "S2"));
  assert.ok(!mentionsFigure("Figure 14 plots", "4"));
  assert.ok(!mentionsFigure("Figure 14 plots", "1"));
  assert.ok(!mentionsFigure("Figure 4.2 of the survey", "4"));
  assert.ok(!mentionsFigure("Table 4 lists", "4"));
});

test("a paragraph too long for the budget is skipped, and later mentions are still taken", () => {
  assert.deepEqual(mentionsOf(["Figure 4 " + "x".repeat(7000), "See Figure 4."], "4"), ["See Figure 4."]);
  const many = Array.from({ length: 9 }, (_, i) => `Figure 4, paragraph ${i}.`);
  assert.equal(mentionsOf(many, "4").length, 6);
  assert.deepEqual(mentionsOf(["Figure 5 " + "y".repeat(7000), "See Figure 4."], "4"), ["See Figure 4."]);
});

test("a printed line is a panel's own only when its whole words appear in a title, axis title or legend label", () => {
  const lin = (ticks: number[]) => ({ slope: 1, intercept: 0, ticks: ticks.map((v) => ({ value: v, pos: v })) });
  const panel: ChartJson = {
    panels: [{ x_axis: lin([0, 100]), y_axis: lin([0, 100]), title: "GPT-4 results (a)", markers: [{ x: 50, y: 50, shape: "circle", fill: [0, 0, 0], center_pt: [50, 50] }] }],
    text_blocks: [{ bbox: [49, 52, 60, 56], text: "GPT" }, { bbox: [49, 44, 60, 48], text: "(a)" }, { bbox: [0, 0, 1, 1], text: "0 100\n0\n100" }],
  };
  const near = chartInput("fig6", panel).panels[0]!.markers[0]!.labels_near.map((l) => l.text_id);
  assert.ok(near.includes("t1"), "'GPT' is a word of its own, not part of 'GPT-4'");
  assert.ok(!near.includes("t2"), "'(a)' is the title's panel letter");
});

test("figure inputs come from body paragraphs only, never from the bundle's figure blocks or notes", () => {
  const md = readFileSync(join(DIR, "out/paper.md"), "utf8");
  const paras = bodyParagraphs(md);
  assert.ok(paras.length > 50);
  assert.ok(paras.every((p) => !/^(\*\*Figure|\*Printed label|> \*\*Extraction note|Text printed inside)/.test(p)));
  const four = mentionsOf(paras, "4");
  assert.ok(four.some((p) => p.startsWith("Viewing results against cost clarifies the tradeoff")), four.join("\n"));
  assert.ok(four.every((p) => mentionsFigure(p, "4")));
});

test("every figure of 2611.33791v1 but the page-1 icon gets an input; the charted ones carry their panels", async () => {
  // the fixture keeps the chart files of Figures 4, 13 and 14 only, so the others have no printed lines here; the
  // reference gives them a word each to stand for their printed lines, and the icon (no caption, no source file) none
  const charted = ["fig4", "fig13", "fig14"];
  const manifest = JSON.parse(readFileSync(join(DIR, "work/manifest.json"), "utf8")) as { figures: { id?: string; number: string | null }[] };
  const ids = manifest.figures.map((f) => f.id ?? `fig${f.number}`);
  const reference = referenceOf(Object.fromEntries(ids.filter((id) => !charted.includes(id)).map((id) => [id, id === "unnumbered1" ? 0 : 1])));
  const { figures: inputs, refused } = await figureInputs({
    text: async (p) => (p === FIGURE_REFERENCE ? reference : existsSync(join(DIR, p)) ? readFileSync(join(DIR, p), "utf8") : null),
    // the crops are not in the fixture; Figure 4's stands for all of them
    exists: async (p) => p === "out/figures/fig4.png",
  });
  assert.equal(inputs.length, 15);
  assert.deepEqual(refused, [{ id: "unnumbered1", reason: "it has no printed lines, and OCR reads no word in its image, so nothing would check a transcription of it" }]);
  const f4 = inputs.find((f) => f.id === "fig4")!;
  assert.equal(f4.number, "4");
  assert.equal(f4.image, "out/figures/fig4.png");
  assert.match(f4.caption, /^Perfect Value F1 and mean document-level cost per page\./);
  assert.deepEqual(f4.charts.map((c) => [c.source, c.panels.length, c.panels[0]!.markers.length]), [["fig4", 1, 18]]);
  assert.ok(f4.charts[0]!.text.some((t) => t.text === "Codex GPT-6 Astra"));
  assert.ok(f4.mentions.length >= 1);
  const f14 = inputs.find((f) => f.id === "fig14")!;
  assert.deepEqual(f14.charts[0]!.panels.map((p) => p.title), ["(a) Per-document scores", "(b) Greedy oracle coverage"]);
  assert.equal(f14.charts[0]!.panels[0]!.lines.filter((l) => l.at_ticks).length, 18);
  // the fixture keeps the chart files of Figures 4, 13 and 14 only; a figure without one gets an empty list
  assert.deepEqual(inputs.find((f) => f.id === "fig1")!.charts, []);
  assert.equal(inputs.find((f) => f.id === "fig1")!.image, null);
});

test("a figure whose id or number another figure shares gets no input", async () => {
  // the shape of 2611.33896v1's TeX-route manifest: a subfigure caption listed as a second fig1, with no file
  const manifest = {
    figures: [
      { id: "fig1", number: "1", caption: "Teaser.", source_file: "figures/teaser.pdf", sources: ["figures/teaser.pdf"] },
      { id: "fig2", number: "2", caption: "Overview.", source_file: "figures/overview.pdf" },
      { id: "fig1", number: "1", caption: "Training", source_file: null, sources: [] },
      { id: "fig3", number: "3", caption: "Speedups.", source_file: "figures/drafters.pdf" },
      { id: "fig9", number: "3", caption: "A second Figure 3.", source_file: "figures/other.pdf" },
    ],
  };
  const files: Record<string, string> = { "work/manifest.json": JSON.stringify(manifest), "out/paper.md": "", [FIGURE_REFERENCE]: referenceOf({ fig2: 1 }) };
  const { figures, refused } = await figureInputs({ text: async (p) => files[p] ?? null, exists: async () => true });
  assert.deepEqual(figures.map((f) => f.id), ["fig2"]);
  assert.deepEqual(refused, [
    { id: "fig1", reason: "the manifest lists 2 figures with id fig1" },
    { id: "fig3", reason: "the manifest lists 2 figures numbered 3" },
    { id: "fig9", reason: "the manifest lists 2 figures numbered 3" },
  ]);
});

const reader = (files: Record<string, string>) => ({
  text: async (p: string) => files[p] ?? null,
  exists: async () => true,
});
const manifestOf = (figures: unknown[]) => JSON.stringify({ figures });

test("an id, number or chart file name outside the harness's patterns is refused, and never echoed", async () => {
  const { figures, refused } = await figureInputs(reader({
    "work/manifest.json": manifestOf([
      { id: "../../agent/figures/x", number: "1", caption: "a" },
      { number: "../../y", caption: "b" },
      { id: "fig3", number: "../3", caption: "c" },
      { id: "fig4", number: "4", caption: "d", sources: ["figures/..png"] },
      { id: "fig5", number: "5", caption: "e", sources: ["figures/plot.pdf"] },
      { id: "figS2", number: "S2", caption: "f" },
      { id: "unnumbered1", number: null, caption: "g" },
      { id: 7, number: "7", caption: "h" },
      "not an object",
    ]),
    "out/paper.md": "",
    [FIGURE_REFERENCE]: referenceOf({ fig5: 1, figS2: 1, unnumbered1: 1 }),
  }));
  assert.deepEqual(figures.map((f) => f.id), ["fig5", "figS2", "unnumbered1"]);
  assert.deepEqual(refused, [
    { id: "manifest figure 1", reason: "its id is not a figure id the harness writes" },
    { id: "manifest figure 2", reason: "its id is not a figure id the harness writes" },
    { id: "fig3", reason: "its number is not a figure number the harness writes" },
    { id: "fig4", reason: "a chart file's name is not one this step reads" },
    { id: "manifest figure 8", reason: "its manifest entry has a field of the wrong type" },
    { id: "manifest figure 9", reason: "its manifest entry has a field of the wrong type" },
  ]);
  assert.ok(refused.every((r) => !r.reason.includes("..")));
});

test("a figure over a size cap is refused with the cap and its size, and the others still get input", async () => {
  const lin = (ticks: number[]) => ({ slope: 1, intercept: 0, ticks: ticks.map((v) => ({ value: v, pos: v })) });
  const chartWith = (panel: object, text = "0 100\n0\n100") => JSON.stringify({ panels: [{ x_axis: lin([0, 100]), y_axis: lin([0, 100]), ...panel }], text_blocks: [{ bbox: [0, 0, 1, 1], text }] });
  const marker = (k: number) => ({ x: k % 100, y: 50, shape: "circle", fill: [0, 0, 0], center_pt: [k % 100, 50] });
  const files: Record<string, string> = {
    "work/manifest.json": manifestOf([
      { id: "fig1", number: "1", caption: "x".repeat(CAPS.captionChars + 1) },
      { id: "fig2", number: "2", caption: "ok", sources: ["f2.pdf"] },
      { id: "fig3", number: "3", caption: "ok", sources: ["f3.pdf"] },
      { id: "fig4", number: "4", caption: "ok", sources: ["f4.pdf"] },
      { id: "fig5", number: "5", caption: "ok", sources: ["f5.pdf"] },
      { id: "fig6", number: "6", caption: "ok", sources: ["f6.pdf"] },
      { id: "fig7", number: "7", caption: "ok", sources: ["f7.pdf"] },
      { id: "fig8", number: "8", caption: "ok", sources: ["f8.pdf"] },
    ]),
    "out/paper.md": "",
    "work/charts/f2.json": chartWith({ markers: Array.from({ length: CAPS.panelMarkers + 1 }, (_, k) => marker(k)) }),
    "work/charts/f3.json": chartWith({}, Array.from({ length: CAPS.printedLines + 1 }, (_, k) => `line ${k}`).join("\n")),
    "work/charts/f4.json": chartWith({}, "y".repeat(CAPS.printedLineChars + 1)),
    // the ticks must be printed, or the x fit is not used and its ticks do not count
    "work/charts/f5.json": chartWith({ x_axis: lin(Array.from({ length: CAPS.axisTicks + 1 }, (_, k) => k)), lines: [{ points: [[0, 1], [1, 2]] }] },
      `${Array.from({ length: CAPS.axisTicks + 1 }, (_, k) => k).join(" ")}\n0\n100`),
    // 199 markers, each with labels, push the whole input past its cap
    "work/charts/f6.json": chartWith({ markers: Array.from({ length: CAPS.panelMarkers - 1 }, (_, k) => marker(k)) },
      Array.from({ length: CAPS.printedLines }, (_, k) => `${"label ".repeat(30)}${k}`).join("\n")),
    // a panel with no y-axis fit, or one whose ticks are not printed, is not measured: its markers, lines and bars
    // neither count against the caps nor reach the input
    "work/charts/f7.json": JSON.stringify({
      panels: [{ x_axis: null, y_axis: null }, { x_axis: lin([0, 100]), y_axis: lin([0, 100]) }].map((axes) => ({
        ...axes,
        markers: Array.from({ length: 999 }, (_, k) => marker(k)),
        lines: Array.from({ length: 999 }, (_, k) => ({ points: [[0, k], [100, k]] })),
        bars: Array.from({ length: 999 }, (_, k) => ({ x_center_pt: k, value: k, top_pt: k, bottom_pt: 0 })),
      })),
      text_blocks: [],
    }),
    "work/charts/f8.json": chartWith({ markers: [marker(1)] }),
    [FIGURE_REFERENCE]: referenceOf({ fig7: 1 }),
  };
  const { figures, refused } = await figureInputs(reader(files));
  assert.deepEqual(figures.map((f) => f.id), ["fig7", "fig8"]);
  const unmeasured = figures[0]!.charts[0]!.panels;
  assert.deepEqual(unmeasured.map((p) => [p.markers.length, p.lines.length, p.bars.length]), [[0, 0, 0], [0, 0, 0]]);
  assert.deepEqual(unmeasured.map((p) => p.note), [
    "no y-axis fit, so no value in this panel was measured",
    "the y-axis fit's ticks 0, 100 are not printed as tick labels, so no value in this panel was measured",
  ]);
  assert.ok(JSON.stringify(figures[0]).length < 2_000, `${JSON.stringify(figures[0]).length} characters`);
  assert.deepEqual(refused.map((r) => [r.id, r.reason.replace(/[\d,]+ characters of JSON/, "N characters of JSON")]), [
    ["fig1", "the caption is 2,001 characters (cap 2,000)"],
    ["fig2", "panel 0 of work/charts/f2.json has 201 markers (cap 200)"],
    ["fig3", "work/charts/f3.json has 301 printed lines (cap 300)"],
    ["fig4", "a printed line in work/charts/f4.json is 301 characters (cap 300)"],
    ["fig5", "panel 0 of work/charts/f5.json has 51 x ticks (cap 50)"],
    ["fig6", "its input is N characters of JSON (cap 60,000)"],
  ]);
});

test("a chart file that is not JSON, or not a chart file, refuses its figure only; a bad manifest gives no input", async () => {
  const { figures, refused } = await figureInputs(reader({
    "work/manifest.json": manifestOf([
      { id: "fig1", number: "1", caption: "a", sources: ["nan.pdf"] },
      { id: "fig2", number: "2", caption: "b", sources: ["odd.pdf"] },
      { id: "fig3", number: "3", caption: "c" },
    ]),
    "out/paper.md": "",
    // Python's json.dump writes NaN by default
    "work/charts/nan.json": '{"panels": [{"x_axis": {"slope": NaN}}]}',
    "work/charts/odd.json": '{"panels": "not a list", "text_blocks": 3}',
    [FIGURE_REFERENCE]: referenceOf({ fig3: 1 }),
  }));
  assert.deepEqual(figures.map((f) => f.id), ["fig3"]);
  assert.deepEqual(refused, [
    { id: "fig1", reason: "work/charts/nan.json is not a chart file this step can read" },
    { id: "fig2", reason: "work/charts/odd.json is not a chart file this step can read" },
  ]);
  assert.deepEqual(await figureInputs(reader({ "work/manifest.json": "{figures: NaN" })), { figures: [], refused: [], error: "work/manifest.json is not valid JSON" });
  assert.deepEqual(await figureInputs(reader({ "work/manifest.json": '{"figures": {}}' })), { figures: [], refused: [], error: "work/manifest.json has no figure list" });
});

test("an entry with no id and no number is refused on its own, not as a duplicate of another such entry", async () => {
  const { figures, refused } = await figureInputs(reader({
    "work/manifest.json": manifestOf([{ number: null, caption: "a" }, { number: null, caption: "b" }, { id: "fig3", number: "3", caption: "c" }]),
    "out/paper.md": "",
    [FIGURE_REFERENCE]: referenceOf({ fig3: 1 }),
  }));
  assert.deepEqual(figures.map((f) => f.id), ["fig3"]);
  assert.deepEqual(refused, [
    { id: "manifest figure 1", reason: "its manifest entry has no id and no number" },
    { id: "manifest figure 2", reason: "its manifest entry has no id and no number" },
  ]);
});

test("each count is checked before the work it bounds: chart files, panels, ticks on any panel, lines, bars, markers", async () => {
  const lin = (ticks: number[]) => ({ slope: 1, intercept: 0, ticks: ticks.map((v) => ({ value: v, pos: v })) });
  const many = <T>(k: number, v: T) => Array.from({ length: k }, () => v);
  // a measured panel: both fits' ticks are printed
  const measured = (panel: object) => JSON.stringify({ panels: [{ x_axis: lin([0, 100]), y_axis: lin([0, 100]), ...panel }], text_blocks: [{ bbox: [0, 0, 1, 1], text: "0 100\n0\n100" }] });
  // null items fail on any read, so a refusal for a count rather than "not a chart file" shows the count came first
  const files: Record<string, string> = {
    "work/manifest.json": manifestOf([
      { id: "fig1", number: "1", caption: "c", sources: Array.from({ length: CAPS.chartFiles + 1 }, (_, k) => `s${k}.pdf`) },
      { id: "fig2", number: "2", caption: "c", sources: ["f2.pdf"] },
      { id: "fig3", number: "3", caption: "c", sources: ["f3a.pdf", "f3b.pdf"] },
      { id: "fig4", number: "4", caption: "c", sources: ["f4.pdf"] },
      { id: "fig5", number: "5", caption: "c", sources: ["f5.pdf"] },
      { id: "fig6", number: "6", caption: "c", sources: ["f6.pdf"] },
      { id: "fig7", number: "7", caption: "c", sources: ["f7.pdf"] },
      { id: "fig8", number: "8", caption: "c", sources: ["f8.pdf"] },
      { id: "fig9", number: "9", caption: "c", sources: ["f9.pdf"] },
      { id: "fig10", number: "10", caption: "c", sources: ["f10.pdf"] },
      { id: "fig11", number: "11", caption: "c", sources: ["f11.pdf"] },
    ]),
    "out/paper.md": "",
    "work/charts/f2.json": JSON.stringify({ panels: many(CAPS.figurePanels + 1, null), text_blocks: [] }),
    // 40 panels that read, then 40 null ones: the second file is counted, and refused, before its panels are read
    "work/charts/f3a.json": JSON.stringify({ panels: many(40, { x_axis: null, y_axis: null }), text_blocks: [] }),
    "work/charts/f3b.json": JSON.stringify({ panels: many(40, null), text_blocks: [] }),
    "work/charts/f4.json": measured({ lines: many(CAPS.panelLines + 1, null) }),
    "work/charts/f5.json": measured({ bars: many(CAPS.panelBars + 1, null) }),
    "work/charts/f6.json": measured({ y_axis: { slope: 1, intercept: 0, ticks: many(CAPS.axisTicks + 1, null) } }),
    // a panel with no y fit is not measured, and its x ticks still count, before any is read
    "work/charts/f7.json": JSON.stringify({ panels: [{ x_axis: { slope: 1, intercept: 0, ticks: many(CAPS.axisTicks + 1, null) }, y_axis: null }], text_blocks: [] }),
    "work/charts/f8.json": measured({ markers: many(CAPS.panelMarkers + 1, null) }),
    // printed lines are counted before the panels are read: this file's panels are not a list
    "work/charts/f9.json": JSON.stringify({ panels: "not a list", text_blocks: [{ bbox: [0, 0, 1, 1], text: Array.from({ length: CAPS.printedLines + 1 }, (_, k) => `l${k}`).join("\n") }] }),
    "work/charts/f10.json": measured({ markers: [{ x: 50, y: 50, shape: "circle", fill: [0, 0, 0], center_pt: [50, 50] }] }),
    // the same panels-not-a-list file under the caps: chartInput fails on it
    "work/charts/f11.json": JSON.stringify({ panels: "not a list", text_blocks: [] }),
  };
  const { figures, refused } = await figureInputs(reader(files));
  assert.deepEqual(figures.map((f) => f.id), ["fig10"]);
  assert.deepEqual(refused.map((r) => [r.id, r.reason]), [
    ["fig1", "it lists 25 chart files (cap 24)"],
    ["fig2", "its chart files have 75 panels (cap 74)"],
    ["fig3", "its chart files have 80 panels (cap 74)"],
    ["fig4", "panel 0 of work/charts/f4.json has 61 lines (cap 60)"],
    ["fig5", "panel 0 of work/charts/f5.json has 201 bars (cap 200)"],
    ["fig6", "panel 0 of work/charts/f6.json has 51 y ticks (cap 50)"],
    ["fig7", "panel 0 of work/charts/f7.json has 51 x ticks (cap 50)"],
    ["fig8", "panel 0 of work/charts/f8.json has 201 markers (cap 200)"],
    ["fig9", "work/charts/f9.json has 301 printed lines (cap 300)"],
    ["fig11", "work/charts/f11.json is not a chart file this step can read"],
  ]);
});

// a page-1 icon as 2611.33791v1 and 2611.26897v1 have one: no caption, no source file, no printed lines, a small crop
const iconBundle = (reference: string | null) => {
  const files: Record<string, string> = {
    "work/manifest.json": manifestOf([
      { id: "unnumbered1", number: null, page: "1", caption: "", source_file: null, sources: [] },
      { id: "fig1", number: "1", caption: "a", sources: ["f1.pdf"] },
    ]),
    "out/paper.md": "",
    "work/charts/f1.json": JSON.stringify({ panels: [], text_blocks: [{ bbox: [0, 0, 1, 1], text: "Throughput" }] }),
  };
  if (reference !== null) files[FIGURE_REFERENCE] = reference;
  return { text: async (p: string) => files[p] ?? null, exists: async (p: string) => p === "out/figures/unnumbered1.png" };
};

test("an icon-sized figure whose image OCR reads no word in gets no input, so no file", async () => {
  const { figures, refused } = await figureInputs(iconBundle(referenceOf({ unnumbered1: 0 })));
  assert.deepEqual(figures.map((f) => f.id), ["fig1"]);
  assert.deepEqual(refused, [{ id: "unnumbered1", reason: "it has no printed lines, and OCR reads no word in its image, so nothing would check a transcription of it" }]);
});

test("the reference the verifier wrote for 2611.26897v1 reads as written, and its page-1 icon gets no input", async () => {
  // check/figure_reference.json as the validator wrote it (#71's harness, a full PDF-route run with no agent files),
  // and the icon's entry from the same run's work/manifest.json: the 0/0 case, no printed line and no word OCR reads
  const dir = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/figure-input/2611.26897v1");
  const real = readFileSync(join(dir, FIGURE_REFERENCE), "utf8");
  assert.deepEqual([...figureReference(real)!], [["unnumbered1", 0]]);
  const { figures, refused, error } = await figureInputs({
    text: async (p) => (existsSync(join(dir, p)) ? readFileSync(join(dir, p), "utf8") : null),
    exists: async (p) => p === "out/figures/unnumbered1.png",
  });
  assert.equal(error, undefined);
  assert.deepEqual(figures, []);
  assert.deepEqual(refused, [{ id: "unnumbered1", reason: "it has no printed lines, and OCR reads no word in its image, so nothing would check a transcription of it" }]);
});

test("the same figure gets an input when OCR reads words in its image; a figure with printed lines never needs an entry", async () => {
  const { figures, refused } = await figureInputs(iconBundle(referenceOf({ unnumbered1: 2 })));
  assert.deepEqual(refused, []);
  const icon = figures.find((f) => f.id === "unnumbered1")!;
  assert.deepEqual([icon.image, icon.charts, icon.caption], ["out/figures/unnumbered1.png", [], ""]);
  // the reference is read in one direction only: an entry for a figure that has printed lines changes nothing
  const both = await figureInputs(iconBundle(referenceOf({ unnumbered1: 2, fig1: 0 })));
  assert.deepEqual(both.figures.map((f) => f.id), ["unnumbered1", "fig1"]);
});

test("a figure with no printed lines and no known reference gets no input: no file, no entry, OCR not run", async () => {
  const reason = (r: { refused: { id: string; reason: string }[] }) => r.refused.find((x) => x.id === "unnumbered1")?.reason;
  const cases: [string | null, string][] = [
    [null, `it has no printed lines, and ${FIGURE_REFERENCE} is missing or unreadable, so nothing is known to check a transcription of it`],
    [referenceOf({}), `it has no printed lines, and ${FIGURE_REFERENCE} has no entry for it, so nothing is known to check a transcription of it`],
    [referenceOf({ unnumbered1: null }), "it has no printed lines, and the verifier's OCR did not run on it, so nothing would check a transcription of it"],
  ];
  for (const [file, why] of cases) {
    const r = await figureInputs(iconBundle(file));
    assert.deepEqual(r.figures.map((f) => f.id), ["fig1"], String(file));
    assert.equal(reason(r), why, String(file));
  }
});

test("a reference file that departs from the shape in any way counts as absent", () => {
  const entry = (e: object) => JSON.stringify({ version: 1, figures: { unnumbered1: e } });
  const good = referenceOf({ unnumbered1: 2, fig3: null, figS2: 0 });
  assert.deepEqual([...figureReference(good)!], [["unnumbered1", 2], ["fig3", null], ["figS2", 0]]);
  const bad = [
    "", "null", "[]", "{", "1", `${good} x`,
    '{"version": 1, "figures": {"unnumbered1": {"printed_lines": 0, "ocr_words": 2}, "unnumbered1": {"printed_lines": 0, "ocr_words": 0}}}',
    '{"version": 1, "version": 1, "figures": {}}',
    JSON.stringify({ version: 2, figures: {} }), JSON.stringify({ version: "1", figures: {} }), JSON.stringify({ figures: {} }),
    JSON.stringify({ version: 1 }), JSON.stringify({ version: 1, figures: [] }), JSON.stringify({ version: 1, figures: {}, note: "x" }),
    entry({ printed_lines: 1, ocr_words: 2 }), entry({ ocr_words: 2 }), entry({ printed_lines: 0 }), entry({ printed_lines: "0", ocr_words: 2 }),
    entry({ printed_lines: 0, ocr_words: 2, why: "x" }), entry({ printed_lines: 0, ocr_words: -1 }), entry({ printed_lines: 0, ocr_words: 1.5 }),
    entry({ printed_lines: 0, ocr_words: "2" }), entry({ printed_lines: 0, ocr_words: true }), entry({ printed_lines: 0, ocr_words: 2 ** 53 }),
    '{"version": 1, "figures": {"unnumbered1": {"printed_lines": 0, "ocr_words": 1e999}}}', entry([]) , entry(null as unknown as object),
    JSON.stringify({ version: 1, figures: { "Figure 1": { printed_lines: 0, ocr_words: 2 } } }),
    JSON.stringify({ version: 1, figures: { "../agent/figures/x": { printed_lines: 0, ocr_words: 2 } } }),
    '{"version": 1, "figures": {"__proto__": {"printed_lines": 0, "ocr_words": 2}}}',
    JSON.stringify({ version: 1, figures: Object.fromEntries(Array.from({ length: 5_000 }, (_, k) => [`fig${k}`, { printed_lines: 0, ocr_words: 1 }])) }),
  ];
  assert.ok(bad.at(-1)!.length > FIGURE_REFERENCE_MAX_CHARS);
  for (const text of bad) assert.equal(figureReference(text), null, text.slice(0, 120));
});

test("an unreadable reference never costs a figure with printed lines its input", async () => {
  for (const file of ["{", JSON.stringify({ version: 2, figures: {} }), referenceOf({ fig1: null })]) {
    const { figures } = await figureInputs(iconBundle(file));
    assert.ok(figures.some((f) => f.id === "fig1"), file);
  }
});

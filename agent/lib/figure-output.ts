/**
 * What the model returns for one figure, how code checks it, and the agent files code writes from it.
 *
 * The model never types a value or a printed string the input already holds. It names markers, lines and bars by
 * choosing printed lines (ids from the input), builds a diagram's boxes and arrows from printed lines, and writes a
 * short type and a reading. Code writes agent/figures/<id>.md (the values, the printed text, and the sentences the
 * harness's checks look for) and agent/data/<id>_*.json (markers and line vertices as measured), and nothing the
 * model wrote reaches a value.
 *
 * Rules the files must meet, from the harness (meaning.py, prose_rules.py):
 * - every printed line of the figure appears verbatim in the transcription; a figure with no text layer says its
 *   labels were "read off the image";
 * - a points file names its panel, every marker it claims has a table row starting with its id that prints both
 *   values, and every marker of a claimed style is claimed;
 * - every number in agent text is printed in the PDF or measured in the figure. Code's own sentences hold no number,
 *   and internal ids (p0m1, t12) never reach a file;
 * - agent/data names: <id>_points.json, <id>_<panel letter>_points.json, <id>_lines.json.
 *
 * No Node built-ins.
 */
import { z } from "zod";
import { type ChartJson, type ChartPanel, lineVertices } from "./chart-math";
import type { ChartInput, FigureInput, LineInput, PanelInput } from "./figure-input";

export const FIGURE_KINDS = ["chart", "diagram", "table", "image"] as const;

const textIds = (max: number) => z.array(z.string().max(16)).max(max);

export const figureOutputSchema = z
  .object({
    id: z.string().max(40).describe("The figure's id, as in the input."),
    kind: z
      .enum(FIGURE_KINDS)
      .describe("chart: values plotted on axes; diagram: boxes, arrows, flows; table: a table drawn as a figure; image: a photo, screenshot or example output."),
    type: z.string().min(1).max(300).describe("One sentence on what the figure is, for a reader who cannot see it."),
    names: z
      .array(
        z
          .object({
            ref: z.string().max(24).describe("A marker, line or bar id from the input."),
            text_ids: textIds(4).min(1).describe("The printed line(s) that name it, consecutive, in order."),
          })
          .strict(),
      )
      .max(600)
      .describe("For each marker, line or bar a printed label names: which label. Leave out what no printed label names."),
    boxes: z
      .array(
        z
          .object({
            id: z.string().max(16).describe("Your id for the box, such as b1."),
            text_ids: textIds(60).describe("The printed lines inside the box, in reading order."),
            inside: z.string().max(16).nullable().describe("The id of the box this one is drawn inside, or null."),
          })
          .strict(),
      )
      .max(400)
      .describe("A diagram's boxes (or groups, stages, panels), each with the printed lines it holds."),
    arrows: z
      .array(
        z
          .object({
            from: z.string().max(16),
            to: z.string().max(16),
            text_ids: textIds(10).describe("Printed lines labelling the arrow, if any."),
          })
          .strict(),
      )
      .max(400)
      .describe("A diagram's arrows or links, between box ids."),
    image_text: z
      .array(z.string().max(300))
      .max(200)
      .describe("Only when the input has no printed lines: the words you can read in the image, as printed."),
    reading: z
      .string()
      .min(1)
      .max(1500)
      .describe("Two to five plain sentences on what the figure shows. Any number must be copied from the input."),
  })
  .strict();

export type FigureOutput = z.infer<typeof figureOutputSchema>;

// ---------------------------------------------------------------------------------------------------------------------
// Lookups over an input

interface Ref {
  chart: ChartInput;
  chartIndex: number;
  panel: PanelInput;
  kind: "marker" | "line" | "bar";
}

function refsOf(input: FigureInput): Map<string, Ref> {
  const out = new Map<string, Ref>();
  input.charts.forEach((chart, chartIndex) => {
    for (const panel of chart.panels) {
      for (const m of panel.markers) out.set(m.id, { chart, chartIndex, panel, kind: "marker" });
      for (const l of panel.lines) out.set(l.id, { chart, chartIndex, panel, kind: "line" });
      for (const b of panel.bars) out.set(b.id, { chart, chartIndex, panel, kind: "bar" });
    }
  });
  return out;
}

function textOf(input: FigureInput): Map<string, { text: string; chart: number; index: number }> {
  const out = new Map<string, { text: string; chart: number; index: number }>();
  input.charts.forEach((c, chart) => c.text.forEach((t, index) => out.set(t.id, { text: t.text, chart, index })));
  return out;
}

const joined = (ids: string[], text: Map<string, { text: string }>) => ids.map((id) => text.get(id)?.text ?? "").join(" ").trim();

// ---------------------------------------------------------------------------------------------------------------------
// Numbers

const NUMBER_WORD = /[\p{L}\p{N}][\p{L}\p{N}.,_\-−]*/gu;

const canon = (s: string) => s.replace(/−/g, "-").replace(/,(?=\d{3}\b)/g, "").replace(/[.,]$/, "");

/** Values code measured or read from the axes for this figure, in data units. */
export function measuredValues(input: FigureInput): number[] {
  const out: number[] = [];
  const push = (v: unknown) => typeof v === "number" && Number.isFinite(v) && out.push(v);
  for (const c of input.charts) {
    for (const p of c.panels) {
      for (const ax of [p.x, p.y]) ax?.ticks.forEach(push);
      for (const m of p.markers) (push(m.x), push(m.y));
      for (const l of p.lines) {
        l.vertices?.forEach((v) => v && (push(v[0]), push(v[1])));
        l.values?.forEach(push);
        for (const s of l.at_ticks ?? []) {
          push(s.x);
          if (s.at === "vertex" || s.at === "flat") push(s.y);
          if (s.at === "step") (push(s.y_from), push(s.y_to));
          if (s.at === "between") (push(s.from[0]), push(s.from[1]), push(s.to[0]), push(s.to[1]));
        }
      }
      for (const b of p.bars) (push(b.value), push(b.baseline), push(b.x));
    }
  }
  return out;
}

/** The paper text the input carries: caption, mentions, printed lines, titles, axis and legend labels. */
export function printedText(input: FigureInput): string[] {
  const out = [input.caption, ...input.mentions];
  for (const c of input.charts) {
    out.push(...c.text.map((t) => t.text));
    for (const p of c.panels) out.push(p.title ?? "", p.x?.label ?? "", p.y?.label ?? "", ...p.legend.map((e) => e.label));
  }
  return out.filter(Boolean);
}

/**
 * Numbers in `text` that the input does not witness: a word holding digits and letters (GPT-6.1) must be printed as a
 * word, and a plain number must be printed or lie strictly within half a unit of its last digit of a measured value.
 * Stricter than prose_rules.py, which also accepts numbers printed anywhere in the PDF (the model is shown only this
 * input) and a value exactly half a unit away (88 for a bar measured at 87.5, which rounds either way).
 */
export function unwitnessedNumbers(text: string, input: FigureInput): string[] {
  const printed = printedText(input);
  const words = new Set(printed.flatMap((t) => (t.match(NUMBER_WORD) ?? []).map((w) => canon(w).toLowerCase())));
  const values = measuredValues(input);
  const out: string[] = [];
  for (const raw of text.match(NUMBER_WORD) ?? []) {
    const w = canon(raw);
    if (!/\d/.test(w)) continue;
    if (words.has(w.toLowerCase())) continue;
    const plain = w.match(/^-?\d+(?:\.(\d+))?$/);
    if (plain) {
      const half = 0.5 * 10 ** -(plain[1]?.length ?? 0);
      if (values.some((v) => Math.abs(v - Number(w)) < half - 1e-9)) continue;
    }
    out.push(raw);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Checks

const INTERNAL_ID = /\b(?:c\d+)?(?:p\d+[mlb]\d+|t\d+)\b/;
const LINK = /(?:https?:\/\/|www\.|@[A-Za-z0-9_]|\]\(|<a\s)/i;

/** Problems with the model's output for this input; empty when code can write the agent files from it. */
export function checkFigureOutput(input: FigureInput, out: FigureOutput): string[] {
  const problems: string[] = [];
  const refs = refsOf(input);
  const text = textOf(input);
  if (out.id !== input.id) problems.push(`id is ${JSON.stringify(out.id)}, not ${JSON.stringify(input.id)}`);

  const seenRef = new Set<string>();
  const namesInPanel = new Map<PanelInput, Map<string, string>>();
  for (const n of out.names) {
    const r = refs.get(n.ref);
    if (!r) { problems.push(`names: ${n.ref} is not a marker, line or bar of this figure`); continue; }
    if (seenRef.has(n.ref)) problems.push(`names: ${n.ref} is named twice`);
    seenRef.add(n.ref);
    const lines = n.text_ids.map((id) => text.get(id));
    if (lines.some((l) => !l)) { problems.push(`names: ${n.ref} uses a text id that is not in the input`); continue; }
    const ok = lines.every((l, i) => l!.chart === r.chartIndex && (i === 0 || l!.index === lines[i - 1]!.index + 1));
    if (!ok) problems.push(`names: ${n.ref}'s text ids must be consecutive lines of its own chart`);
    if (r.kind === "marker") {
      const name = joined(n.text_ids, text);
      const panelNames = namesInPanel.get(r.panel) ?? new Map<string, string>();
      if (panelNames.has(name)) problems.push(`names: ${n.ref} and ${panelNames.get(name)} have the same name "${name}"`);
      panelNames.set(name, n.ref);
      namesInPanel.set(r.panel, panelNames);
    }
  }

  const boxIds = new Set(out.boxes.map((b) => b.id));
  if (boxIds.size !== out.boxes.length) problems.push("boxes: two boxes share an id");
  for (const b of out.boxes) {
    if (b.text_ids.some((id) => !text.has(id))) problems.push(`boxes: ${b.id} uses a text id that is not in the input`);
    if (b.inside !== null && !boxIds.has(b.inside)) problems.push(`boxes: ${b.id} is inside ${b.inside}, which is not a box`);
  }
  for (const b of out.boxes) {
    // no box may end up inside itself
    const seen = new Set<string>();
    let cur: string | null = b.id;
    while (cur !== null && !seen.has(cur)) { seen.add(cur); cur = out.boxes.find((x) => x.id === cur)?.inside ?? null; }
    if (cur !== null) { problems.push(`boxes: ${b.id} is inside itself`); break; }
  }
  for (const a of out.arrows) {
    if (!boxIds.has(a.from) || !boxIds.has(a.to)) problems.push(`arrows: ${a.from} → ${a.to} names a box that is not in boxes`);
    if (a.text_ids.some((id) => !text.has(id))) problems.push(`arrows: ${a.from} → ${a.to} uses a text id that is not in the input`);
  }
  if (out.image_text.length && text.size) problems.push("image_text is only for a figure with no printed lines");
  if (input.charts.every((c) => c.panels.length === 0) && out.names.length) problems.push("names: this figure has no measured marker, line or bar");

  for (const [field, value] of [["type", out.type], ["reading", out.reading], ...out.image_text.map((t) => ["image_text", t])] as [string, string][]) {
    const bad = unwitnessedNumbers(value, input);
    if (bad.length) problems.push(`${field}: numbers not in the input: ${bad.join(", ")}`);
    if (INTERNAL_ID.test(value)) problems.push(`${field}: refers to an input id (${value.match(INTERNAL_ID)![0]}); describe the thing instead`);
    if (LINK.test(value)) problems.push(`${field}: holds a link, handle or markup`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rendering

export interface AgentFile {
  /** Path under agent/ (figures/<id>.md, data/<id>_points.json, ...). */
  path: string;
  content: string;
}

const letter = (i: number) => String.fromCharCode(97 + (i % 26));
const quote = (s: string) => `"${s}"`;
const cell = (s: string) => s.replace(/\|/g, "\\|");
const sentence = (s: string) => {
  const t = s.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
};

function axisLine(p: PanelInput): string | null {
  const ax = (name: string, a: PanelInput["x"]) =>
    a && `${name}: ${a.label ? quote(a.label) : "no title"}, ticks ${a.ticks.join(", ")}${a.scale === "log10" ? ", log scale" : ""}`;
  const parts = [ax("x", p.x), ax("y", p.y)].filter(Boolean);
  if (!parts.length) return null;
  if (p.x_categorical && !p.x) parts.unshift("x: categories");
  return `**Axes and ticks.** ${parts.join("; ")}.`;
}

function panelHeading(p: PanelInput, multi: boolean): string | null {
  if (!multi) return null;
  return `**${p.title ?? `Panel ${letter(p.panel)}`}.**`;
}

/**
 * Which named markers (raw indices into the panel's markers) a points file can claim, as meaning.py's _check_points
 * judges one: each published point claims the drawn marker nearest to it (the first, on a tie), and every marker in
 * the tick range drawn in a claimed style (shape, size, fill) must be claimed. A point whose nearest marker is another
 * one (2611.33402's Figure 2 draws Oracle on the oracle curve's last open circle) is left out, and so is every marker
 * of a style that has an unnamed marker.
 */
export function claimable(panel: ChartPanel, named: Set<number>): number[] {
  const all = (panel.markers ?? []).map((m, k) => ({ m, k })).filter(({ m }) => m.center_pt);
  const style = (m: (typeof all)[number]["m"]) => `${m.shape}|${Math.round(m.size_pt ?? 0)}|${(m.fill ?? []).map((v) => v.toFixed(2)).join(",")}`;
  const ticks = (ax: ChartPanel["x_axis"]) => (ax?.ticks ?? []).map((t) => t.pos).sort((a, b) => a - b);
  const xs = ticks(panel.x_axis), ys = ticks(panel.y_axis);
  const inRange = (c: [number, number]) =>
    xs.length > 0 && ys.length > 0 && c[0] >= xs[0]! - 40 && c[0] <= xs.at(-1)! + 40 && c[1] >= ys[0]! - 40 && c[1] <= ys.at(-1)! + 40;
  const nearest = (c: [number, number]) => {
    let best = -1, bd = Infinity;
    for (const { m, k } of all) {
      const d = Math.hypot(m.center_pt![0] - c[0], m.center_pt![1] - c[1]);
      if (d < bd) (best = k), (bd = d);
    }
    return best;
  };
  let keep = all.filter(({ k }) => named.has(k)).filter(({ m, k }) => nearest(m.center_pt!) === k);
  for (;;) {
    const kept = new Set(keep.map(({ k }) => k));
    const styles = new Set(keep.map(({ m }) => style(m)));
    const open = new Set(all.filter(({ m, k }) => !kept.has(k) && styles.has(style(m)) && inRange(m.center_pt!)).map(({ m }) => style(m)));
    if (!open.size) return keep.map(({ k }) => k);
    keep = keep.filter(({ m }) => !open.has(style(m)));
  }
}

/** Every vertex of a line as drawn, from the chart file the input was built from (the input lists long lines at ticks). */
function allVertices(raw: Record<string, ChartJson>, chart: ChartInput, p: PanelInput, l: LineInput): [number, number][] {
  const panel = raw[chart.source]?.panels?.[p.panel];
  const k = Number(l.id.match(/l(\d+)$/)![1]) - 1;
  const line = panel?.lines?.[k];
  if (!panel || !line || !panel.x_axis || !panel.y_axis) return [];
  return lineVertices(line, panel.x_axis, panel.y_axis).filter((v): v is [number, number] => v !== null);
}

/**
 * The agent files for one figure: agent/figures/<id>.md and its agent/data files, from the input, the model's
 * output and the chart files the input was built from (by stem). Call only when checkFigureOutput found no problem.
 */
export function renderFigure(input: FigureInput, out: FigureOutput, raw: Record<string, ChartJson>): AgentFile[] {
  const text = textOf(input);
  const nameOf = new Map(out.names.map((n) => [n.ref, joined(n.text_ids, text)]));
  const used = new Set<string>();
  const md: string[] = [`Type: ${sentence(out.type)}`, ""];
  const files: AgentFile[] = [];
  const measured = input.charts.some((c) => c.panels.length);
  const pointCandidates: { panel: number; rawPanel: ChartPanel; markers: PanelInput["markers"] }[] = [];
  const rowOf = new Map<string, string>();
  const linePanels: Record<string, unknown>[] = [];

  input.charts.forEach((chart, ci) => {
    const multi = chart.panels.length > 1 || input.charts.length > 1;
    for (const p of chart.panels) {
      const head = panelHeading(p, multi);
      if (head) md.push(head, "");
      // the note is for the model (it names the fit's ticks); the file says it without numbers
      if (p.note) md.push("No values were measured in this panel.", "");
      const axes = axisLine(p);
      if (axes) md.push(axes, "");
      if (p.legend.length) md.push(`**Legend.** ${p.legend.map((e) => `${quote(e.label)} (${e.shape})`).join(", ")}.`, "");

      const namedMarkers = p.markers.filter((m) => nameOf.has(m.id));
      if (p.markers.length && !namedMarkers.length) md.push("The panel's markers carry no printed label of their own.", "");
      if (namedMarkers.length) {
        const group = p.markers.some((m) => m.legend);
        const xh = p.x?.label ?? "x", yh = p.y?.label ?? "y";
        md.push(`| Name |${group ? " Group |" : ""}${p.x ? ` ${cell(xh)} |` : ""} ${cell(yh)} |`);
        md.push(`|---|${group ? "---|" : ""}${p.x ? "---:|" : ""}---:|`);
        // meaning.py finds a point's row as the first whose first cell is its id or starts with the id and a space, so
        // a name goes above any longer name it starts ("LlamaExtract Agentic" above "LlamaExtract Agentic Plus")
        const named: typeof namedMarkers = [];
        for (const m of namedMarkers) {
          const n = nameOf.get(m.id)!;
          const at = named.findIndex((o) => nameOf.get(o.id)!.startsWith(`${n} `));
          if (at < 0) named.push(m);
          else named.splice(at, 0, m);
        }
        for (const m of named) {
          const row = `| ${cell(nameOf.get(m.id)!)} |${group ? ` ${m.legend ? cell(m.legend) : ""} |` : ""}${p.x ? ` ${m.x} |` : ""} ${m.y} |`;
          md.push(row);
          rowOf.set(m.id, row);
        }
        md.push("");
        if (named.length < p.markers.length) md.push("Some markers carry no printed label and are not listed.", "");
        // points files are settled once the whole file is written (see pointsFor)
        const rawPanel = raw[chart.source]?.panels?.[p.panel];
        if (ci === 0 && p.x && rawPanel) pointCandidates.push({ panel: p.panel, rawPanel, markers: named });
      }

      const series: Record<string, unknown>[] = [];
      const ticked = p.lines.filter((l) => l.at_ticks);
      for (const l of p.lines.filter((l) => !l.at_ticks)) {
        const name = nameOf.get(l.id) ?? l.name;
        const label = name ? `**${name}**` : "An unlabelled line";
        const style = l.dashed ? " (dashed)" : "";
        if (l.vertices) {
          md.push(`${label}${style}, vertices as drawn: ${l.vertices.filter(Boolean).map((v) => `(${v![0]}, ${v![1]})`).join(", ")}.`, "");
          if (p.x) series.push({ ...(name ? { name } : {}), points: allVertices(raw, chart, p, l) });
        } else if (l.values) {
          md.push(`${label}${style}, values from left to right: ${l.values.map((v) => (v === null ? "none" : v)).join(", ")}.`, "");
        }
      }
      if (ticked.length) {
        const named = ticked.filter((l) => nameOf.get(l.id) ?? l.name);
        const xs = ticked[0]!.at_ticks!.map((s) => s.x);
        const show = (l: (typeof ticked)[number], i: number) => {
          const s = l.at_ticks![i]!;
          if (s.at === "vertex" || s.at === "flat") return String(s.y);
          if (s.at === "step") return `${s.y_from} then ${s.y_to}`;
          if (s.at === "between") return `between (${s.from[0]}, ${s.from[1]}) and (${s.to[0]}, ${s.to[1]})`;
          return "";
        };
        if (named.length) {
          md.push(`Lines read at each x tick, from the vertices drawn there (a step drawn at a tick gives the level before, then after):`, "");
          md.push(`| ${cell(p.x?.label ?? "x")} | ${named.map((l) => cell(nameOf.get(l.id) ?? l.name!)).join(" | ")} |`);
          md.push(`|---:|${named.map(() => "---:|").join("")}`);
          xs.forEach((x, i) => md.push(`| ${x} | ${named.map((l) => show(l, i)).join(" | ")} |`));
          md.push("");
        }
        if (named.length < ticked.length) md.push("The panel also draws lines that no printed label names; their vertices are in the data file.", "");
        for (const l of ticked) {
          const name = nameOf.get(l.id) ?? l.name;
          if (p.x) series.push({ ...(name ? { name } : {}), points: allVertices(raw, chart, p, l) });
        }
      }
      if (p.lines.some((l) => l.on_edge.length)) {
        md.push("Where a line meets the plot's frame (clipped_vertices in the chart data), the value there is the axis limit, as drawn.", "");
      }
      if (series.length && ci === 0) linePanels.push({ panel: p.panel, series });

      if (p.bars.length) {
        md.push(`| ${p.x ? cell(p.x.label ?? "x") : "Category"} | Series | ${cell(p.y?.label ?? "Value")} |`, "|---|---|---:|");
        for (const b of p.bars) md.push(`| ${b.x ?? (b.category ? cell(b.category) : "")} | ${cell(nameOf.get(b.id) ?? b.series ?? "")} | ${b.value} |`);
        md.push("");
      }
    }
  });

  if (out.boxes.length) {
    md.push("**Structure.** Boxes, with the text printed in each, nested as drawn:", "");
    const kids = (parent: string | null, depth: number) => {
      for (const b of out.boxes.filter((x) => x.inside === parent)) {
        const t = joined(b.text_ids, text);
        b.text_ids.forEach((id) => used.add(id));
        md.push(`${"  ".repeat(depth)}- ${t || "(a box with no printed text)"}`);
        kids(b.id, depth + 1);
      }
    };
    kids(null, 0);
    md.push("");
    if (out.arrows.length) {
      const label = (id: string) => joined(out.boxes.find((b) => b.id === id)!.text_ids, text) || "an unlabelled box";
      md.push("**Arrows.**", "");
      for (const a of out.arrows) {
        a.text_ids.forEach((id) => used.add(id));
        const t = joined(a.text_ids, text);
        md.push(`- ${label(a.from)} → ${label(a.to)}${t ? ` (labelled ${quote(t)})` : ""}`);
      }
      md.push("");
    }
  }

  // every printed line verbatim (meaning.py); lines a box or arrow already printed are not repeated
  const rest = input.charts.flatMap((c) => c.text.filter((t) => !used.has(t.id)).map((t) => t.text));
  if (rest.length) md.push("**Text printed in the figure**, line by line as the PDF's text layer holds it:", "", ...rest.map((t) => `- ${t}`), "");
  if (!text.size && input.image) {
    md.push("The figure has no text layer: its labels were read off the image.", "");
    if (out.image_text.length) md.push(...out.image_text.map((t) => `- ${t}`), "");
  }
  if (measured) {
    md.push("Values are positions in the drawing read through each axis fit by code, at the fewest decimals that keep each within a twentieth of a point of where it is drawn. Names were matched to markers and lines by reading the image.", "");
  }
  md.push(`**Reading.** ${out.reading.trim()}`, "");
  const content = md.join("\n");
  files.push({ path: `figures/${input.id}.md`, content });

  // the points meaning.py can check without failing: claimable by style and position, and each found at its own row
  const rows = content.split("\n").filter((l) => l.startsWith("|"));
  const first = (r: string) => r.split("|")[1]!.trim().replace(/^\*+|\*+$/g, "");
  const index = (id: string) => Number(id.match(/m(\d+)$/)![1]) - 1;
  const pointsFiles: { panel: number; points: Record<string, unknown>[] }[] = [];
  for (const c of pointCandidates) {
    const named = new Set(c.markers.map((m) => index(m.id)));
    for (;;) {
      const ok = new Set(claimable(c.rawPanel, named));
      const pts = c.markers.filter((m) => ok.has(index(m.id)));
      const lost = pts.filter((m) => {
        const id = nameOf.get(m.id)!;
        return rows.find((r) => first(r) === id || first(r).startsWith(`${id} `)) !== rowOf.get(m.id);
      });
      if (lost.length) {
        lost.forEach((m) => named.delete(index(m.id)));
        continue;
      }
      if (pts.length) pointsFiles.push({ panel: c.panel, points: pts.map((m) => ({ id: nameOf.get(m.id)!, x: m.x, y: m.y })) });
      break;
    }
  }

  const single = pointsFiles.length === 1;
  for (const pf of pointsFiles) {
    const path = single ? `data/${input.id}_points.json` : `data/${input.id}_${letter(pf.panel)}_points.json`;
    files.push({ path, content: JSON.stringify({ panel: pf.panel, x_key: "x", y_key: "y", points: pf.points }, null, 1) + "\n" });
  }
  if (linePanels.length) files.push({ path: `data/${input.id}_lines.json`, content: JSON.stringify({ panels: linePanels }, null, 1) + "\n" });
  return files;
}

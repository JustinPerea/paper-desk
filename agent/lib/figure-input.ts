/**
 * The per-figure input of the figure step: what code gives the model for one figure, built from a bundle the harness
 * wrote. The model gets the figure's crop (out/figures/<id>.png), its caption (from work/manifest.json), what
 * chart_points.py measured in it (work/charts/<stem>.json, through chart-math.ts), the text printed in it, and the
 * paragraphs of paper.md that mention it.
 *
 * Every string here except the ids, shapes and colours is paper text: captions, axis labels, legend labels, text
 * blocks and paragraphs come from the PDF. Build the input from the first, agent-less pass of the harness only, and
 * never from out/ after agent files exist: paper.md then holds the model's own transcriptions, which would come back
 * to it as paper text.
 *
 * No Node built-ins: files are read through the reader the caller passes.
 */
import {
  type Axis,
  type ChartJson,
  type ChartPanel,
  type TextBlock,
  type TickSample,
  displayValue,
  hex,
  fromPos,
  legendGroup,
  lineVertices,
  MAX_LISTED_VERTICES,
  printedNumbers,
  nearestLines,
  sampleAtTicks,
  type TextLine,
  textLines,
  unprintedTicks,
} from "./chart-math";

/** Reads a bundle's files by their paths in the paper folder (work/…, out/…). */
export interface BundleReader {
  /** The file's text, or null when it does not exist. */
  text(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
}

/** The fields of a work/manifest.json figure this module reads. */
export interface ManifestFigure {
  id?: string;
  number: string | null;
  caption?: string | null;
  page?: string | null;
  source_file?: string | null;
  sources?: string[] | null;
  drawn_in_tex?: boolean;
}

export interface AxisInput {
  label: string | null;
  scale: "linear" | "log10";
  ticks: number[];
  /** The largest tick's distance from the fitted line, in points. */
  fit_residual_pt: number | null;
}

export interface MarkerInput {
  id: string;
  shape: string;
  colour: string | null;
  /** The legend label drawn in this marker's shape and fill, if exactly one is. */
  legend: string | null;
  /** null on a categorical x axis. */
  x: number | null;
  y: number;
  /** Ids of the printed lines nearest the marker, nearest first, with the distance in points: hints, not answers. */
  labels_near: { text_id: string; pt: number }[];
}

export interface LineInput {
  id: string;
  /** The legend label chart_points.py matched to the line's colour and dash, if any. */
  name: string | null;
  colour: string | null;
  dashed: boolean;
  vertex_count: number;
  /** Every vertex as drawn, for a line of at most MAX_LISTED_VERTICES vertices on a numeric x axis. */
  vertices?: ([number, number] | null)[];
  /** The line read at each x tick, for a longer line (see sampleAtTicks). */
  at_ticks?: TickSample[];
  /** The y values in drawing order, for a line over a categorical x axis. */
  values?: (number | null)[];
  /** Vertices where the drawing meets the plot's frame (chart_points.py's clipped_vertices). */
  on_edge: number[];
}

export interface BarInput {
  id: string;
  /** The bar's centre through the x-axis fit, on a numeric x axis. */
  x: number | null;
  /** The word chart_points.py found under the bar, on a categorical x axis. */
  category: string | null;
  series: string | null;
  colour: string | null;
  value: number;
  baseline: number | null;
}

export interface PanelInput {
  panel: number;
  title: string | null;
  x: AxisInput | null;
  y: AxisInput | null;
  x_categorical: boolean;
  legend: { label: string; shape: string; colour: string | null }[];
  markers: MarkerInput[];
  lines: LineInput[];
  bars: BarInput[];
  /** Why values are missing, when they are. */
  note?: string;
}

export interface ChartInput {
  /** The chart file's stem (work/charts/<stem>.json). */
  source: string;
  /** Every line of text printed in the figure, in the chart file's block order, with an id to refer to it by. */
  text: { id: string; text: string }[];
  /** Panels with something measured in them, or a note on why nothing was. */
  panels: PanelInput[];
}

export interface FigureInput {
  id: string;
  number: string | null;
  page: string | null;
  caption: string;
  /** The crop's path in the paper folder, if the bundle has one. */
  image: string | null;
  charts: ChartInput[];
  /** Paragraphs of paper.md that mention the figure by number. */
  mentions: string[];
}

export const figureId = (f: ManifestFigure) => f.id ?? `fig${f.number}`;

const stemOf = (s: string) => s.replace(/\\/g, "/").split("/").pop()!.replace(/\.[A-Za-z0-9]{1,5}$/, "");

/** The chart files meaning.py would compare this figure's data with: one per source file, or the LaTeX-drawn crop. */
export function chartStems(f: ManifestFigure): string[] {
  const out: string[] = [];
  for (const s of [...(f.sources ?? []), f.source_file ?? null]) {
    if (s && !out.includes(stemOf(s))) out.push(stemOf(s));
  }
  if (f.drawn_in_tex && !out.includes(figureId(f))) out.push(figureId(f));
  return out;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();

function axisInput(ax: Axis | null, label: string | null | undefined): AxisInput | null {
  if (!ax) return null;
  const ticks = (ax.ticks ?? []).map((t) => displayValue(t.value, ax)?.value ?? t.value).sort((a, b) => a - b);
  return {
    label: label ? clean(label) : null,
    scale: ax.scale === "log10" ? "log10" : "linear",
    ticks,
    fit_residual_pt: typeof ax.max_residual === "number" ? Number((ax.max_residual / Math.abs(ax.slope)).toPrecision(2)) : null,
  };
}

/** The model's view of one panel: its axes, legend, and every marker, line and bar in display precision. */
export function panelInput(p: ChartPanel, index: number, blocks: TextBlock[], prefix = ""): PanelInput {
  // an axis fit made from numbers inside words is not used (see unprintedTicks)
  const printed = printedNumbers(blocks);
  const bad = (ax: Axis | null) => (ax ? unprintedTicks(ax, printed) : []);
  const badX = bad(p.x_axis), badY = bad(p.y_axis);
  const xa = badX.length ? null : p.x_axis, ya = badY.length ? null : p.y_axis;
  const legend = (p.marker_legend ?? []).map((e) => ({ label: clean(e.label), shape: e.shape, colour: hex(e.fill) }));
  // a line of the panel's title, an axis title or a legend label names no marker
  const own = [p.title, p.x_label, p.y_label, ...legend.map((e) => e.label)].filter((s): s is string => !!s).map(clean);
  const lines = textLines(blocks);
  const isOwn = (l: TextLine) => own.some((o) => o.includes(l.text));
  const out: PanelInput = {
    panel: index,
    title: p.title ? clean(p.title) : null,
    x: axisInput(xa, p.x_label),
    y: axisInput(ya, p.y_label),
    x_categorical: !!p.x_categorical,
    legend,
    markers: [],
    lines: [],
    bars: [],
  };
  if (badX.length) out.note = `the x-axis fit's ticks ${badX.join(", ")} are not printed as tick labels, so x is not measured`;
  if (!ya) {
    out.note = badY.length
      ? `the y-axis fit's ticks ${badY.join(", ")} are not printed as tick labels, so no value in this panel was measured`
      : "no y-axis fit, so no value in this panel was measured";
    return out;
  }
  const categorical = !!p.x_categorical || !xa;
  (p.markers ?? []).forEach((m, k) => {
    const y = m.y === null ? null : displayValue(m.y, ya);
    const x = categorical || m.x === null ? null : displayValue(m.x, xa!);
    if (!y || (!categorical && !x)) return;
    out.markers.push({
      id: `${prefix}p${index}m${k + 1}`,
      shape: m.shape,
      colour: hex(m.fill),
      legend: legendGroup(m, p.marker_legend ?? []),
      x: x ? x.value : null,
      y: y.value,
      labels_near: m.center_pt ? nearestLines(m.center_pt, lines, isOwn).map((n) => ({ text_id: `${prefix}t${n.line + 1}`, pt: n.pt })) : [],
    });
  });
  (p.lines ?? []).forEach((l, k) => {
    const li: LineInput = {
      id: `${prefix}p${index}l${k + 1}`,
      name: l.series ? clean(l.series) : null,
      colour: hex(l.stroke),
      dashed: !!l.dashes && !/^\[\s*\]/.test(l.dashes),
      vertex_count: l.points.length,
      on_edge: [...(l.clipped_vertices ?? [])],
    };
    if (categorical) li.values = l.points.map(([, y]) => (y === null ? null : displayValue(y, ya)?.value ?? null));
    else if (l.points.length <= MAX_LISTED_VERTICES) li.vertices = lineVertices(l, xa, ya);
    else li.at_ticks = sampleAtTicks(l, xa!, ya);
    out.lines.push(li);
  });
  (p.bars ?? []).forEach((b, k) => {
    const v = displayValue(b.value, ya);
    if (!v) return;
    // on a numeric x axis the bar's place is measured, and the word under it is usually part of the axis title
    const x = !categorical && typeof b.x_center_pt === "number" ? displayValue(fromPos(b.x_center_pt, xa!), xa!) : null;
    out.bars.push({
      id: `${prefix}p${index}b${k + 1}`,
      x: x ? x.value : null,
      category: categorical && b.category_word ? clean(b.category_word) : null,
      series: b.series ? clean(b.series) : null,
      colour: hex(b.fill),
      value: v.value,
      baseline: typeof b.baseline_value === "number" ? displayValue(b.baseline_value, ya)?.value ?? null : null,
    });
  });
  return out;
}

/** Ids are prefixed with `prefix` ("" for a figure's first chart file, "c2" for its second, and so on). */
export function chartInput(source: string, chart: ChartJson, prefix = ""): ChartInput {
  const blocks = chart.text_blocks ?? [];
  return {
    source,
    text: textLines(blocks).map((l, i) => ({ id: `${prefix}t${i + 1}`, text: l.text })),
    panels: (chart.panels ?? [])
      .map((p, i) => panelInput(p, i, blocks, prefix))
      // a panel with axes and nothing measured (2611.33402's Figure 1, a diagram) would only mislead
      .filter((p) => p.note || p.markers.length || p.lines.length || p.bars.length),
  };
}

/** Body paragraphs of paper.md (blank-line separated), without headings, captions, notes, lists, tables and code. */
export function bodyParagraphs(paperMd: string): string[] {
  return paperMd
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter((p) => p && !/^(#|\*\*(Figure|Table|Eq\.|Unnumbered)|\*Printed|>|\||- |\d+\. |```|Text printed inside)/.test(p));
}

/** The figure numbers a "Figures 3, 5 and 7" or "Figs. 3–5" list names. */
function listNumbers(list: string): string[] {
  const out: string[] = [];
  for (const m of list.matchAll(/(S?\d+)[a-z]?(?:\s*(?:–|-|to)\s*(S?\d+))?/g)) {
    const a = m[1]!, b = m[2];
    if (b && /^\d+$/.test(a) && /^\d+$/.test(b) && Number(b) > Number(a) && Number(b) - Number(a) < 50) {
      for (let n = Number(a); n <= Number(b); n++) out.push(String(n));
    } else {
      out.push(a);
      if (b) out.push(b);
    }
  }
  return out;
}

/** Does the paragraph name figure `number` ("Figure 4", "Fig. 4(a)", "Figures 4 and 14", "Figs. 3–5")? */
export function mentionsFigure(paragraph: string, number: string): boolean {
  const n = number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\b(?:Figure|Fig\\.)\\s*${n}(?![\\d])(?!\\.\\d)`).test(paragraph)) return true;
  for (const m of paragraph.matchAll(/\b(?:Figures|Figs\.)\s*((?:S?\d+[a-z]?(?:\s*(?:,|and|&|–|-|to)\s*)?)+)/g)) {
    if (listNumbers(m[1]!).includes(number)) return true;
  }
  return false;
}

export const MAX_MENTIONS = 6;
export const MAX_MENTION_CHARS = 6000;

/** The paragraphs that mention a figure, in paper order, at most MAX_MENTIONS and MAX_MENTION_CHARS in all. */
export function mentionsOf(paragraphs: string[], number: string | null): string[] {
  if (!number) return [];
  const out: string[] = [];
  let used = 0;
  for (const p of paragraphs) {
    if (out.length >= MAX_MENTIONS || used + p.length > MAX_MENTION_CHARS) break;
    if (mentionsFigure(p, number)) {
      out.push(p);
      used += p.length;
    }
  }
  return out;
}

/** A figure the step gives no input for, and why. */
export interface RefusedFigure {
  id: string;
  reason: string;
}

/**
 * Every figure's input, in manifest order, from a bundle's first (agent-less) pass. Reads work/manifest.json,
 * work/charts/<stem>.json, out/paper.md and checks for out/figures/<id>.png.
 *
 * A figure whose id or number another manifest figure shares is refused: the crop (out/figures/<id>.png), the agent
 * file (figures/<id>.md) and the mentions (by number) would each belong to either one. The TeX route listed a
 * subfigure caption of 2611.33896v1 as a second fig1 and fig2, and the second fig1 would have been sent the
 * teaser's crop.
 */
export async function figureInputs(bundle: BundleReader): Promise<{ figures: FigureInput[]; refused: RefusedFigure[] }> {
  const manifest = JSON.parse((await bundle.text("work/manifest.json")) ?? "{}") as { figures?: ManifestFigure[] };
  const paragraphs = bodyParagraphs((await bundle.text("out/paper.md")) ?? "");
  const all = manifest.figures ?? [];
  const count = (key: (f: ManifestFigure) => string | null | undefined, v: string | null | undefined) =>
    v == null ? 0 : all.filter((g) => key(g) === v).length;
  const out: FigureInput[] = [];
  const refused: RefusedFigure[] = [];
  for (const f of all) {
    const id = figureId(f);
    if (count(figureId, id) > 1 || count((g) => g.number, f.number) > 1) {
      const reason = count(figureId, id) > 1 ? `the manifest lists ${count(figureId, id)} figures with id ${id}`
        : `the manifest lists ${count((g) => g.number, f.number)} figures numbered ${f.number}`;
      if (!refused.some((r) => r.id === id)) refused.push({ id, reason });
      continue;
    }
    const charts: ChartInput[] = [];
    for (const stem of chartStems(f)) {
      const raw = await bundle.text(`work/charts/${stem}.json`);
      if (raw === null) continue;
      charts.push(chartInput(stem, JSON.parse(raw) as ChartJson, charts.length ? `c${charts.length + 1}` : ""));
    }
    const image = `out/figures/${id}.png`;
    out.push({
      id,
      number: f.number,
      page: f.page ?? null,
      caption: clean(f.caption ?? ""),
      image: (await bundle.exists(image)) ? image : null,
      charts,
      mentions: mentionsOf(paragraphs, f.number),
    });
  }
  return { figures: out, refused };
}

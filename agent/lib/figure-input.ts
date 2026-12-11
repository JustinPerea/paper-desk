/**
 * The per-figure input of the figure step: what code gives the model for one figure, built from a bundle the harness
 * wrote. The model gets the figure's crop (out/figures/<id>.png), its caption (from work/manifest.json), what
 * chart_points.py measured in it (work/charts/<stem>.json, through chart-math.ts), the text printed in it, and the
 * paragraphs of paper.md that mention it. A figure with no printed lines also needs the verifier's own reference
 * (FIGURE_REFERENCE) to show something could check a transcription of it, or it gets no input.
 *
 * Every string here except the ids, shapes and colours is paper text: captions, axis labels, legend labels, text
 * blocks and paragraphs come from the PDF. Build the input from the first, agent-less pass of the harness only, and
 * never from out/ after agent files exist: paper.md then holds the model's own transcriptions, which would come back
 * to it as paper text.
 *
 * Ids, numbers and chart file names are checked against fixed patterns before any is used, and a figure over the
 * size caps (CAPS) is refused, not cut. Refusals name the figure by its place in the manifest when its id fails the
 * pattern, so no unchecked manifest text is echoed.
 *
 * No Node built-ins: files are read through the reader the caller passes.
 */
import {
  type Axis,
  type ChartJson,
  type ChartMarker,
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
import { parseStrictJson } from "./strict-json";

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
  /** The chart file's stem (work/charts/<stem>.json), checked against CHART_STEM. For code only: the model's message
   * leaves it out, since it is the author's file name. */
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

/** A figure's id: its own, else fig<number>; null for an entry with neither, which figureInputs refuses. */
export const figureId = (f: ManifestFigure): string | null => f.id ?? (f.number !== null ? `fig${f.number}` : null);

/** The figure ids the harness writes (fig4, figS2, figU12, unnumbered1). An id names files (out/figures/<id>.png,
 * agent/figures/<id>.md), so nothing else is accepted. */
export const FIGURE_ID = /^(?:fig[A-Za-z0-9_-]{1,40}|unnumbered\d{1,4})$/;
/**
 * The verifier's reference for the figures with no printed lines, which the validator writes into its own folder on
 * every pass: for each such figure, how many words OCR reads in its image that could fail a transcription (4+
 * letters, printed elsewhere in the paper, OCR confidence 80 or more; 0 when there is no image), or null when OCR did
 * not run. Shape: {"version": 1, "figures": {"<id>": {"printed_lines": 0, "ocr_words": <integer or null>}}}.
 *
 * It is read only to skip a figure the verifier would fail as unchecked, and only in that direction: a wrong entry
 * can cost a figure its file, never let an unchecked transcription through, since the verifier checks every
 * transcription against its own reference at the end.
 */
export const FIGURE_REFERENCE = "check/figure_reference.json";
/** Over this, the reference file counts as unreadable (an entry is about 50 characters). */
export const FIGURE_REFERENCE_MAX_CHARS = 200_000;

const plain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const keysAre = (v: Record<string, unknown>, keys: string[]) => {
  const own = Object.keys(v).sort();
  return own.length === keys.length && own.every((k, i) => k === keys[i]);
};

/**
 * The reference's OCR word count by figure id, or null when the file is missing or not exactly the shape above:
 * strict JSON (no repeated key), version 1, every key a figure id, every entry exactly printed_lines 0 and ocr_words
 * a non-negative integer or null. Any departure makes the whole file count as absent, so every figure with no
 * printed lines gets no input.
 */
export function figureReference(text: string | null): ReadonlyMap<string, number | null> | null {
  if (text === null) return null;
  const read = parseStrictJson(text, FIGURE_REFERENCE_MAX_CHARS);
  if (!read.ok) return null;
  const v = read.value;
  if (!plain(v) || !keysAre(v, ["figures", "version"]) || v.version !== 1 || !plain(v.figures)) return null;
  const out = new Map<string, number | null>();
  for (const [id, e] of Object.entries(v.figures)) {
    if (!FIGURE_ID.test(id) || !plain(e) || !keysAre(e, ["ocr_words", "printed_lines"]) || e.printed_lines !== 0) return null;
    const words = e.ocr_words;
    if (words !== null && !(typeof words === "number" && Number.isSafeInteger(words) && words >= 0)) return null;
    out.set(id, words);
  }
  return out;
}

/** A figure number as the routes give it: "4", "10a", "S2", "B.1". */
export const FIGURE_NUMBER = /^[A-Za-z0-9.]{1,12}$/;
/** A chart file's stem (work/charts/<stem>.json): no path separators, and no leading dot. */
export const CHART_STEM = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

/**
 * Size caps on one figure's input. A figure over one is refused with the cap and its measured size. Across the six
 * test papers' 44 figures the largest caption is 607 characters, the most printed lines 84 (1,181 characters) and the
 * largest input 31,551 characters of JSON, so these leave about twice that room. The panel caps also bound
 * nearestLines, which compares every marker with every printed line. Over the six papers and 146 bundles of the TeX
 * route's runs, the figures read at most 12 chart files and 37 panels, and an axis lists at most 13 ticks; chartFiles
 * and figurePanels are twice the first two. Every count is checked before the work it bounds: chart files before any
 * is read, panels before any panel is looked at, ticks before any tick is, markers, lines and bars before any of them.
 */
export const CAPS = {
  captionChars: 2_000,
  printedLines: 300,
  printedLineChars: 300,
  chartFiles: 24,
  figurePanels: 74,
  panelMarkers: 200,
  panelLines: 60,
  panelBars: 200,
  axisTicks: 50,
  inputChars: 60_000,
} as const;

const stemOf = (s: string) => s.replace(/\\/g, "/").split("/").pop()!.replace(/\.[A-Za-z0-9]{1,5}$/, "");

/** The chart files meaning.py would compare this figure's data with: one per source file, or the LaTeX-drawn crop. */
export function chartStems(f: ManifestFigure): string[] {
  const out: string[] = [];
  for (const s of [...(f.sources ?? []), f.source_file ?? null]) {
    if (s && !out.includes(stemOf(s))) out.push(stemOf(s));
  }
  const id = figureId(f);
  if (f.drawn_in_tex && id && !out.includes(id)) out.push(id);
  return out;
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
/** A marker shape as the harness names one (circle, open_square_or_diamond); anything else is not a harness chart file. */
const SHAPE = /^(?=.{1,40}$)[a-z]+(?:_[a-z]+)*$/;
const shapeOf = (s: unknown): string => {
  if (typeof s !== "string" || !SHAPE.test(s)) throw new Error("a marker shape is not one the harness names");
  return s;
};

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

/** Thrown by panelInput for a panel it would measure that is over a cap in CAPS. */
export class OverCap extends Error {
  constructor(readonly panel: number, readonly detail: string) {
    super(`panel ${panel} ${detail}`);
  }
}

const n = (v: number) => v.toLocaleString("en-US");

/**
 * The model's view of one panel: its axes, legend, and every marker, line and bar in display precision. Throws
 * OverCap when the panel is measured and holds more markers, lines, bars or ticks than CAPS allows; a panel with no
 * y-axis fit is not measured, so its counts do not matter (2611.33791v1's Figure 13 heatmap draws 555 cells).
 */
export function panelInput(p: ChartPanel, index: number, blocks: TextBlock[], prefix = ""): PanelInput {
  // every panel's tick lists are counted before any tick is read, measured or not
  const ticks = ([["x ticks", p.x_axis], ["y ticks", p.y_axis]] as const)
    .map(([what, ax]) => [what, Array.isArray(ax?.ticks) ? ax.ticks.length : 0] as const)
    .find(([, have]) => have > CAPS.axisTicks);
  if (ticks) throw new OverCap(index, `has ${n(ticks[1])} ${ticks[0]} (cap ${n(CAPS.axisTicks)})`);
  // an axis fit made from numbers inside words is not used (see unprintedTicks)
  const printed = printedNumbers(blocks);
  const bad = (ax: Axis | null) => (ax ? unprintedTicks(ax, printed) : []);
  const badX = bad(p.x_axis), badY = bad(p.y_axis);
  const xa = badX.length ? null : p.x_axis, ya = badY.length ? null : p.y_axis;
  const legend = (p.marker_legend ?? []).map((e) => ({ label: clean(e.label), shape: shapeOf(e.shape), colour: hex(e.fill) }));
  // a line of the panel's title, an axis title or a legend label names no marker
  const own = [p.title, p.x_label, p.y_label, ...legend.map((e) => e.label)].filter((s): s is string => !!s).map(clean);
  const lines = textLines(blocks);
  // whole tokens, so a short label ("a", "GPT") inside a longer title word is not taken for part of the title
  const tokens = (t: string) => t.split(/\s+/).filter(Boolean);
  const ownTokens = own.map(tokens);
  const isOwn = (l: TextLine) => {
    const t = tokens(l.text);
    return t.length > 0 && ownTokens.some((o) => o.some((_, i) => t.every((w, j) => o[i + j] === w)));
  };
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
  const over = ([
    ["markers", p.markers?.length ?? 0, CAPS.panelMarkers],
    ["lines", p.lines?.length ?? 0, CAPS.panelLines],
    ["bars", p.bars?.length ?? 0, CAPS.panelBars],
  ] as const).find(([, have, cap]) => have > cap);
  if (over) throw new OverCap(index, `has ${n(over[1])} ${over[0]} (cap ${n(over[2])})`);
  // after the caps, which bound this walk too
  for (const m of p.markers ?? []) shapeOf(m.shape);
  const categorical = !!p.x_categorical || !xa;
  // the legend label is paper text like any other, cleaned to one line
  const group = (m: ChartMarker) => {
    const g = legendGroup(m, p.marker_legend ?? []);
    return g === null ? null : clean(g);
  };
  (p.markers ?? []).forEach((m, k) => {
    const y = m.y === null ? null : displayValue(m.y, ya);
    const x = categorical || m.x === null ? null : displayValue(m.x, xa!);
    if (!y || (!categorical && !x)) return;
    out.markers.push({
      id: `${prefix}p${index}m${k + 1}`,
      shape: m.shape,
      colour: hex(m.fill),
      legend: group(m),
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

/**
 * The paragraphs that mention a figure, in paper order, at most MAX_MENTIONS and MAX_MENTION_CHARS in all. A
 * paragraph that would pass the character budget is skipped, and later, shorter ones are still taken.
 */
export function mentionsOf(paragraphs: string[], number: string | null): string[] {
  if (!number) return [];
  const out: string[] = [];
  let used = 0;
  for (const p of paragraphs) {
    if (out.length >= MAX_MENTIONS) break;
    if (used + p.length > MAX_MENTION_CHARS || !mentionsFigure(p, number)) continue;
    out.push(p);
    used += p.length;
  }
  return out;
}

/** A figure the step gives no input for, and why. */
export interface RefusedFigure {
  id: string;
  reason: string;
}

const isStr = (v: unknown): v is string => typeof v === "string";
const optStr = (v: unknown) => v === undefined || v === null || isStr(v);

/** A manifest entry with the fields this module reads, of the types the harness writes, else null. */
function manifestFigure(v: unknown): ManifestFigure | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const f = v as Record<string, unknown>;
  if (!(f.id === undefined || isStr(f.id)) || !optStr(f.number) || !optStr(f.caption) || !optStr(f.page) || !optStr(f.source_file)) return null;
  if (!(f.sources === undefined || f.sources === null || (Array.isArray(f.sources) && f.sources.every(isStr)))) return null;
  // chart_points.py and prepare_tex.py write "tikz" or null
  if (!(f.drawn_in_tex === undefined || f.drawn_in_tex === null || typeof f.drawn_in_tex === "boolean" || isStr(f.drawn_in_tex))) return null;
  return {
    ...(isStr(f.id) ? { id: f.id } : {}),
    number: (f.number as string | null | undefined) ?? null,
    caption: (f.caption as string | null | undefined) ?? null,
    page: (f.page as string | null | undefined) ?? null,
    source_file: (f.source_file as string | null | undefined) ?? null,
    sources: (f.sources as string[] | null | undefined) ?? null,
    drawn_in_tex: !!f.drawn_in_tex,
  };
}

/** Why a chart file's printed lines are over a cap, or null. Counted before any other work on the file. */
function printedOverCap(chart: ChartJson, stem: string): string | null {
  const lines = textLines(chart.text_blocks ?? []);
  if (lines.length > CAPS.printedLines) return `work/charts/${stem}.json has ${n(lines.length)} printed lines (cap ${n(CAPS.printedLines)})`;
  const long = Math.max(0, ...lines.map((l) => l.text.length));
  if (long > CAPS.printedLineChars) return `a printed line in work/charts/${stem}.json is ${n(long)} characters (cap ${n(CAPS.printedLineChars)})`;
  return null;
}

/**
 * Every figure's input, in manifest order, from a bundle's first (agent-less) pass. Reads work/manifest.json,
 * work/charts/<stem>.json, out/paper.md and FIGURE_REFERENCE, and checks for out/figures/<id>.png. `error` says why
 * there is no input at all (a manifest that is not JSON, or has no figure list).
 *
 * A figure is refused, with the reason, when: its manifest entry has fields of the wrong type; its id fails
 * FIGURE_ID, its number FIGURE_NUMBER or a chart file's stem CHART_STEM; another manifest figure shares its id or
 * number (the crop out/figures/<id>.png, the agent file figures/<id>.md and the mentions, found by number, would each
 * belong to either one: the TeX route listed a subfigure caption of 2611.33896v1 as a second fig1 and fig2, and the
 * second fig1 would have been sent the teaser's crop); one of its chart files is not JSON or not a chart file; or its
 * input is over a cap in CAPS; or it has no printed lines and the reference does not show OCR words in its image
 * (no readable reference, no entry for it, OCR not run, or no word), so the verifier would have nothing to check a
 * transcription of it against. A refused figure gets no input, so no agent file.
 */
export async function figureInputs(bundle: BundleReader): Promise<{ figures: FigureInput[]; refused: RefusedFigure[]; error?: string }> {
  let manifest: unknown;
  try {
    manifest = JSON.parse((await bundle.text("work/manifest.json")) ?? "{}");
  } catch {
    return { figures: [], refused: [], error: "work/manifest.json is not valid JSON" };
  }
  const listed = (manifest as { figures?: unknown } | null)?.figures ?? [];
  if (!Array.isArray(listed)) return { figures: [], refused: [], error: "work/manifest.json has no figure list" };
  const paragraphs = bodyParagraphs((await bundle.text("out/paper.md")) ?? "");
  const reference = figureReference(await bundle.text(FIGURE_REFERENCE));
  const out: FigureInput[] = [];
  const refused: RefusedFigure[] = [];
  const entries = listed.map((v, k) => ({ k, f: manifestFigure(v) }));
  const named = entries.filter((e): e is { k: number; f: ManifestFigure } => !!e.f && FIGURE_ID.test(figureId(e.f) ?? ""));
  const count = (key: (f: ManifestFigure) => string | null | undefined, v: string | null | undefined) =>
    v == null ? 0 : named.filter((e) => key(e.f) === v).length;
  for (const { k, f } of entries) {
    // an entry whose id is not checked yet is named by its place in the manifest
    if (!f) {
      refused.push({ id: `manifest figure ${k + 1}`, reason: "its manifest entry has a field of the wrong type" });
      continue;
    }
    const id = figureId(f);
    if (id === null) {
      // it would be "fignull", and two such entries would refuse each other as duplicates
      refused.push({ id: `manifest figure ${k + 1}`, reason: "its manifest entry has no id and no number" });
      continue;
    }
    if (!FIGURE_ID.test(id)) {
      refused.push({ id: `manifest figure ${k + 1}`, reason: "its id is not a figure id the harness writes" });
      continue;
    }
    const refuse = (reason: string) => refused.push({ id, reason });
    if (f.number !== null && !FIGURE_NUMBER.test(f.number)) {
      refuse("its number is not a figure number the harness writes");
      continue;
    }
    if (count(figureId, id) > 1 || count((g) => g.number, f.number) > 1) {
      const reason = count(figureId, id) > 1 ? `the manifest lists ${count(figureId, id)} figures with id ${id}`
        : `the manifest lists ${count((g) => g.number, f.number)} figures numbered ${f.number}`;
      if (!refused.some((r) => r.id === id)) refuse(reason);
      continue;
    }
    const stems = chartStems(f);
    if (stems.some((t) => !CHART_STEM.test(t))) {
      refuse("a chart file's name is not one this step reads");
      continue;
    }
    if (stems.length > CAPS.chartFiles) {
      refuse(`it lists ${n(stems.length)} chart files (cap ${n(CAPS.chartFiles)})`);
      continue;
    }
    const caption = clean(f.caption ?? "");
    if (caption.length > CAPS.captionChars) {
      refuse(`the caption is ${n(caption.length)} characters (cap ${n(CAPS.captionChars)})`);
      continue;
    }
    const charts: ChartInput[] = [];
    let why: string | null = null;
    let panels = 0;
    for (const stem of stems) {
      const raw = await bundle.text(`work/charts/${stem}.json`);
      if (raw === null) continue;
      try {
        const chart = JSON.parse(raw) as ChartJson;
        // counted before any panel is looked at (a panels field that is not a list fails in chartInput)
        panels += Array.isArray(chart.panels) ? chart.panels.length : 0;
        if (panels > CAPS.figurePanels) {
          why = `its chart files have ${n(panels)} panels (cap ${n(CAPS.figurePanels)})`;
          break;
        }
        why = printedOverCap(chart, stem);
        if (why) break;
        charts.push(chartInput(stem, chart, charts.length ? `c${charts.length + 1}` : ""));
      } catch (e) {
        // Python's json writes NaN and Infinity, which are not JSON; a file of another shape fails in chartInput
        why = e instanceof OverCap ? `panel ${e.panel} of work/charts/${stem}.json ${e.detail}`
          : `work/charts/${stem}.json is not a chart file this step can read`;
        break;
      }
    }
    const printed = charts.reduce((a, c) => a + c.text.length, 0);
    if (!why && printed > CAPS.printedLines) why = `its chart files have ${n(printed)} printed lines (cap ${n(CAPS.printedLines)})`;
    if (why) {
      refuse(why);
      continue;
    }
    if (printed === 0) {
      // the verifier's only reference for such a figure is OCR of its image; without words there, nothing checks a
      // transcription, and the verifier fails it as unchecked
      const words = reference?.get(id);
      const unknown = reference === null ? `${FIGURE_REFERENCE} is missing or unreadable`
        : words === undefined ? `${FIGURE_REFERENCE} has no entry for it` : null;
      const reason = unknown ? `it has no printed lines, and ${unknown}, so nothing is known to check a transcription of it`
        : words === null ? "it has no printed lines, and the verifier's OCR did not run on it, so nothing would check a transcription of it"
        : words === 0 ? "it has no printed lines, and OCR reads no word in its image, so nothing would check a transcription of it"
        : null;
      if (reason) {
        refuse(reason);
        continue;
      }
    }
    const image = `out/figures/${id}.png`;
    const input: FigureInput = {
      id,
      number: f.number,
      page: f.page ?? null,
      caption,
      image: (await bundle.exists(image)) ? image : null,
      charts,
      mentions: mentionsOf(paragraphs, f.number),
    };
    const size = JSON.stringify(input).length;
    if (size > CAPS.inputChars) {
      refuse(`its input is ${n(size)} characters of JSON (cap ${n(CAPS.inputChars)})`);
      continue;
    }
    out.push(input);
  }
  return { figures: out, refused };
}

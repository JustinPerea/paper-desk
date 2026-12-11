/**
 * Chart math for the figure step: turns what the harness measured in a vector chart (work/charts/<stem>.json, written
 * by chart_points.py) into the values the model reads and the values code publishes in agent/data.
 *
 * chart_points.py already converts each panel's markers, line vertices and bars to data units through that panel's
 * axis fits, log10 axes included, and rounds them to six significant digits. This module reads panels[] only and
 * never fits an axis again. The figure's top-level markers and fits are not used: on a figure with several panels the
 * top-level fit spans them all, and on a diagram it is a fit through whatever numbers are printed.
 *
 * What it adds:
 * - Display precision. A value is written with the fewest decimals that put it within DISPLAY_PT of where the
 *   drawing places it, measured through the axis fit (log10 axes in log space). Rounding happens once, from the
 *   harness's value, so a published value is never a rounding of a rounding.
 * - Series at the axis ticks. A line with many vertices (a step function) is read at each x tick: the vertex drawn
 *   at the tick, or the level of a flat run through it, or else the two vertices on either side. A value between two
 *   vertices is never interpolated, because meaning.py checks published values against the drawn vertices and prose
 *   numbers against the values code measured.
 * - Marker groups and label candidates: each marker's legend entry (same shape and fill) and the printed text
 *   blocks nearest to it, for the model to choose from.
 *
 * Pure functions with no Node built-ins, so a workflow bundle can import it.
 */

/** A fit chart_points.py made: value (log10 of the value on a "log10" axis) = slope * position + intercept. */
export interface Axis {
  axis?: string;
  scale?: string | null;
  slope: number;
  intercept: number;
  max_residual?: number;
  ticks?: { value: number; pos: number }[];
}

export interface ChartMarker {
  shape: string;
  size_pt?: number;
  center_pt?: [number, number] | null;
  x: number | null;
  y: number | null;
  fill?: number[] | null;
  stroke?: number[] | null;
}

export interface ChartLine {
  points: [number | null, number | null][];
  series?: string | null;
  stroke?: number[] | null;
  dashes?: string | null;
  clipped_vertices?: number[];
}

export interface ChartBar {
  value: number;
  baseline_value?: number | null;
  x_center_pt?: number;
  category_word?: string | null;
  series?: string | null;
  fill?: number[] | null;
}

export interface LegendEntry {
  shape: string;
  fill?: number[] | null;
  label: string;
  center_pt?: [number, number];
}

export interface ChartPanel {
  bbox_pt?: [number, number, number, number];
  x_axis: Axis | null;
  y_axis: Axis | null;
  x_categorical?: boolean;
  title?: string | null;
  x_label?: string | null;
  y_label?: string | null;
  markers?: ChartMarker[];
  lines?: ChartLine[];
  bars?: ChartBar[];
  marker_legend?: LegendEntry[];
}

export interface TextBlock {
  bbox: [number, number, number, number];
  text: string;
}

/** The parts of work/charts/<stem>.json this module reads. */
export interface ChartJson {
  panels?: ChartPanel[];
  text_blocks?: TextBlock[];
}

/**
 * A twentieth of a point. Far below what a reader can tell apart on the page, ten times below the 0.5 pt floor of
 * meaning.py's vertex check and thirty below its 1.5 pt marker check, and far above the vector fits' residuals
 * (about 1e-5 pt on 2611.33791's Figures 4 and 14).
 */
export const DISPLAY_PT = 0.05;
const MAX_DECIMALS = 6;
/** On a log axis, a value too small for MAX_DECIMALS is rounded to at most this many significant digits instead. */
const MAX_SIGNIFICANT = 7;
/** Lines with at most this many vertices are given whole; longer ones are read at the x ticks. */
export const MAX_LISTED_VERTICES = 30;

const isLog = (ax: Axis) => ax.scale === "log10";

/** Where the axis places a value, in points; null for a value a log axis cannot place. */
export function toPos(v: number, ax: Axis): number | null {
  if (isLog(ax) && !(v > 0)) return null;
  const f = isLog(ax) ? Math.log10(v) : v;
  return (f - ax.intercept) / ax.slope;
}

/** The data value the axis fit gives a position in points (the inverse of toPos). */
export function fromPos(pos: number, ax: Axis): number {
  const f = ax.slope * pos + ax.intercept;
  return isLog(ax) ? 10 ** f : f;
}

/**
 * The value with the fewest decimals (0 to 6) whose position on the axis is within DISPLAY_PT of the measured one,
 * and its text. Rounded once from the measured value. On a log axis a value below 10^-6 rounds to 0 at every
 * decimal place, which the axis cannot place, so there it is rounded to the fewest significant digits (1 to 7)
 * instead. When nothing is that close, the value at the finest rounding; null for a value the axis cannot place.
 */
export function displayValue(v: number, ax: Axis): { value: number; text: string } | null {
  const p = toPos(v, ax);
  if (p === null || !Number.isFinite(v)) return null;
  const shown = (text: string) => {
    const r = Number(text);
    return { value: r === 0 ? 0 : r, text: /^-0(\.0*)?$/.test(text) ? text.slice(1) : text };
  };
  const near = (text: string) => {
    const q = toPos(Number(text), ax);
    return q !== null && Math.abs(q - p) <= DISPLAY_PT;
  };
  for (let d = 0; d <= MAX_DECIMALS; d++) if (near(v.toFixed(d))) return shown(v.toFixed(d));
  if (isLog(ax)) {
    for (let s = 1; s <= MAX_SIGNIFICANT; s++) if (near(String(Number(v.toPrecision(s))))) return shown(String(Number(v.toPrecision(s))));
  }
  const text = isLog(ax) ? String(Number(v.toPrecision(MAX_SIGNIFICANT))) : v.toFixed(MAX_DECIMALS);
  return toPos(Number(text), ax) === null ? null : shown(text);
}

const num = (v: number, ax: Axis): number | null => displayValue(v, ax)?.value ?? null;

/** A fill or stroke colour as #rrggbb. */
export function hex(c: number[] | null | undefined): string | null {
  if (!c || c.length < 3) return null;
  return "#" + c.slice(0, 3).map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, "0")).join("");
}

/** A series read at one x tick. */
export type TickSample =
  | { x: number; at: "vertex"; y: number; vertex: number; on_edge: boolean }
  | { x: number; at: "step"; y_from: number; y_to: number; vertices: [number, number]; on_edge: boolean }
  | { x: number; at: "flat"; y: number; vertices: [number, number] }
  | { x: number; at: "between"; from: [number, number]; to: [number, number]; vertices: [number, number] }
  | { x: number; at: "outside" };

/**
 * Reads a polyline at each x tick, never between vertices: the vertex drawn at the tick (within DISPLAY_PT); a
 * vertical step at the tick (two or more vertices there, first and last level given); the level of a flat run
 * through it (both ends within DISPLAY_PT of each other); else the two vertices on either side. on_edge says the
 * vertex is one chart_points.py lists in clipped_vertices, where the drawing meets the plot's frame: the value may be
 * the axis limit rather than a data value.
 */
export function sampleAtTicks(line: ChartLine, xa: Axis, ya: Axis): TickSample[] {
  const ticks = [...(xa.ticks ?? [])].map((t) => t.value).sort((a, b) => a - b);
  const pts: { i: number; x: number; y: number; px: number; py: number }[] = [];
  line.points.forEach(([x, y], i) => {
    if (x === null || y === null) return;
    const px = toPos(x, xa), py = toPos(y, ya);
    if (px !== null && py !== null) pts.push({ i, x, y, px, py });
  });
  const edge = new Set(line.clipped_vertices ?? []);
  const out: TickSample[] = [];
  for (const t of ticks) {
    const pt = toPos(t, xa);
    if (pt === null) continue;
    const tx = num(t, xa) ?? t;
    const at = pts.filter((p) => Math.abs(p.px - pt) <= DISPLAY_PT);
    if (at.length) {
      const first = at[0]!, last = at[at.length - 1]!;
      const onEdge = at.some((p) => edge.has(p.i));
      if (Math.abs(first.py - last.py) <= DISPLAY_PT) {
        out.push({ x: tx, at: "vertex", y: num(first.y, ya)!, vertex: first.i, on_edge: onEdge });
      } else {
        out.push({ x: tx, at: "step", y_from: num(first.y, ya)!, y_to: num(last.y, ya)!, vertices: [first.i, last.i], on_edge: onEdge });
      }
      continue;
    }
    let seg: [typeof pts[number], typeof pts[number]] | null = null;
    for (let k = 0; k + 1 < pts.length; k++) {
      const a = pts[k]!, b = pts[k + 1]!;
      if (Math.min(a.px, b.px) < pt && pt < Math.max(a.px, b.px)) {
        seg = [a, b];
        break;
      }
    }
    if (!seg) {
      out.push({ x: tx, at: "outside" });
      continue;
    }
    const [a, b] = seg;
    if (Math.abs(a.py - b.py) <= DISPLAY_PT) {
      out.push({ x: tx, at: "flat", y: num(a.y, ya)!, vertices: [a.i, b.i] });
    } else {
      out.push({ x: tx, at: "between", from: [num(a.x, xa)!, num(a.y, ya)!], to: [num(b.x, xa)!, num(b.y, ya)!], vertices: [a.i, b.i] });
    }
  }
  return out;
}

/** A line's drawn vertices in display precision; null where an axis cannot place one (categorical x, log of 0). */
export function lineVertices(line: ChartLine, xa: Axis | null, ya: Axis): ([number, number] | null)[] {
  return line.points.map(([x, y]) => {
    if (x === null || y === null || !xa) return null;
    const dx = num(x, xa), dy = num(y, ya);
    return dx === null || dy === null ? null : [dx, dy];
  });
}

const styleKey = (shape: string, fill: number[] | null | undefined) =>
  `${shape}|${(fill ?? []).slice(0, 3).map((v) => v.toFixed(2)).join(",")}`;

/** The legend label drawn in a marker's style (same shape and fill), if the panel's legend has one. */
export function legendGroup(m: ChartMarker, legend: LegendEntry[]): string | null {
  const k = styleKey(m.shape, m.fill);
  const hits = legend.filter((e) => styleKey(e.shape, e.fill) === k);
  return hits.length === 1 ? hits[0]!.label : null;
}

/** Distance in points from a point to a box (0 inside it). */
export function boxDistance(p: [number, number], b: [number, number, number, number]): number {
  const dx = Math.max(b[0] - p[0], 0, p[0] - b[2]);
  const dy = Math.max(b[1] - p[1], 0, p[1] - b[3]);
  return Math.hypot(dx, dy);
}

const TICK_TOKEN = /^[−\-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?(e[−\-+]?\d+)?([kKMB])?%?$/;

/** A tick label's value: "2,000", "100k", "1M", "50%", "−0.5", "1e-3"; null for anything else. */
export function tickNumber(token: string): number | null {
  if (!TICK_TOKEN.test(token)) return null;
  let s = token.replaceAll("−", "-").replace(/,/g, "").replace(/%$/, "");
  const mult = ({ k: 1e3, K: 1e3, M: 1e6, B: 1e9 } as Record<string, number>)[s.slice(-1)] ?? 1;
  if (mult !== 1) s = s.slice(0, -1);
  const v = Number(s) * mult;
  return Number.isFinite(v) ? v : null;
}

/** The numbers printed on lines of the figure that hold nothing but numbers (tick rows and columns). */
export function printedNumbers(blocks: TextBlock[]): number[] {
  const out: number[] = [];
  for (const b of blocks) {
    for (const line of b.text.split("\n")) {
      const nums = line.split(/\s+/).filter(Boolean).map(tickNumber);
      if (nums.length && nums.every((n) => n !== null)) out.push(...(nums as number[]));
    }
  }
  return out;
}

/**
 * The tick values of an axis fit that are not printed as numbers on a line of numbers. A fit whose ticks are not
 * all printed that way was made from numbers inside words: on 2611.33791's Figure 13, a heatmap, "5.5" and "1.0" of
 * the row labels "Claude Code Haiku 5.5" and "Muse Code Ember 1.0". Every other axis of the six test papers passes.
 */
export function unprintedTicks(ax: Axis, printed: number[]): number[] {
  return (ax.ticks ?? []).map((t) => t.value).filter((v) => !printed.some((p) => Math.abs(p - v) <= 1e-9 * Math.max(1, Math.abs(v))));
}

/** Text that is only numbers, signs and punctuation (tick labels), which no marker is named by. */
const NUMERIC = /^[\s\d.,−\-+%×eE()[\]/]*$/;

/** One printed line of a figure, with its box: the block's box cut into equal bands, one per line of the block. */
export interface TextLine {
  text: string;
  bbox: [number, number, number, number];
  /** Only numbers and signs (a tick label or a row of them). */
  numeric: boolean;
}

/** Every printed line of the figure's text blocks, in block order. A line's box is approximate (see TextLine). */
export function textLines(blocks: TextBlock[]): TextLine[] {
  const out: TextLine[] = [];
  for (const b of blocks) {
    const lines = b.text.split("\n").map((l) => l.replace(/\s+/g, " ").trim());
    const h = (b.bbox[3] - b.bbox[1]) / lines.length;
    lines.forEach((text, i) => {
      if (text) out.push({ text, bbox: [b.bbox[0], b.bbox[1] + i * h, b.bbox[2], b.bbox[1] + (i + 1) * h], numeric: NUMERIC.test(text) });
    });
  }
  return out;
}

/**
 * The indices of the printed lines nearest to a point (at most `k`, within `within` points), nearest first, with their
 * distance in points, leaving out numeric lines and those `skip` rejects. On 2611.33791's Figure 4 the right name is
 * the nearest line for 14 of 18 markers and the fourth for one (22 pt away), and a one-to-one match by distance gets
 * 13 right: these are hints for a reader who sees the image, not answers.
 */
export function nearestLines(c: [number, number], lines: TextLine[], skip: (l: TextLine) => boolean, k = 3, within = 60): { line: number; pt: number }[] {
  return lines
    .map((l, line) => ({ line, l, pt: Number(boxDistance(c, l.bbox).toFixed(1)) }))
    .filter(({ l, pt }) => !l.numeric && !skip(l) && pt <= within)
    .sort((a, b) => a.pt - b.pt)
    .slice(0, k)
    .map(({ line, pt }) => ({ line, pt }));
}

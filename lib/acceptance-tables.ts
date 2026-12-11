/**
 * Complete table checks: every printed row, column and number of every table, against the grid truth in
 * test/fixtures/ground-truth/tables/<id>.json (read from page images, one record per printed row).
 *
 * Families:
 * - `table-shape`: the bundle grid has the printed body rows and leaf columns, and a header of between `header_rows`
 *   (wrapped labels joined) and `header_lines` (one row per printed line) rows whose letters and digits are exactly
 *   the printed header's.
 * - `table-md`: each pipe table of paper text in paper.md equals its table's part file cell for cell, both read the way
 *   the families above read a part file. The cells the families above grade are then the
 *   cells paper.md shows.
 * - `table-numbers`: the multiset of numbers in the bundle grid equals the multiset printed in the table's grid.
 * - `table-cells`: every cell reads as printed (`cellKey` on both sides, each bundle cell read as it renders first).
 *   Body and group cells are compared at their printed row and column. The header is compared column by column, each
 *   column's text read top to bottom, since a label that wraps inside the header may come out on one row or on a row
 *   per printed line; then every label the truth records as spanning columns (`spans`) must sit on a row above each
 *   label printed under it, so header rows cannot trade places.
 *
 * Numbers come from one tokenizer, `numberTokens`, used on the truth's cells and the bundle's alike. A raised or
 * lowered run (`^{1}`, `_{2}`, `<sup>1</sup>`, a Unicode superscript digit) is a token of its own, so a footnote mark
 * never joins the number before it: 0.81 with a raised 1 gives 0.81 and 1, and a bundle that prints 0.811 fails.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { micromark, type Options } from "micromark";
import { gfm, gfmHtml } from "micromark-extension-gfm";
import { CELL_FOLDS } from "./acceptance-alphabets.ts";
import { clip as clipText } from "./acceptance-clip.ts";

export interface GridRow {
  part: "header" | "body" | "group";
  cells: string[];
}

export interface TableGridTruth {
  label: string;
  pages: number[];
  /** Header rows as logical rows: a label that wraps inside its cell is one row. */
  header_rows: number;
  /** Printed text lines in the header, at least header_rows: a wrapped label may also come out as a row per line. */
  header_lines: number;
  body_rows: number;
  columns: number;
  rows: GridRow[];
  /**
   * Header labels that span columns, counted from 1: the label is the cell at `row` and `column`, the `columns` - 1
   * cells to its right in that row are empty, and everything printed under those columns sits below it.
   */
  spans?: Array<{ row: number; column: number; columns: number }>;
  notes_below?: string | null;
  flags?: Array<{ row: number | null; why: string }>;
}

export interface TableGridsFile {
  id: string;
  tables: TableGridTruth[];
}

interface Verdict {
  family: string;
  item: string;
  pass: boolean;
  reason: string;
}

// ---------------------------------------------------------------- number tokens

const SUP: Record<string, string> = Object.fromEntries([..."⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻"].map((c, i) => [c, "0123456789+-"[i] as string]));
const SUB: Record<string, string> = Object.fromEntries([..."₀₁₂₃₄₅₆₇₈₉₊₋"].map((c, i) => [c, "0123456789+-"[i] as string]));
const SPACES = /[  -   　\t\n\r]/g;
const ZERO_WIDTH = /[​-‍⁠﻿­]/g;
const NUMBER = /[0-9]+(?:,[0-9]{3}(?![0-9]))*(?:\.[0-9]+)?/g;
const SIGNS = new Set(["-", "−", "–", "+"]);

/**
 * Numbers in a cell or a line, in order. A sign belongs to a number only when nothing alphanumeric or closing comes
 * before it ("ResNet-50" gives 50, "(−0.5)" gives -0.5); U+2212 and an en dash count as minus. Thin and no-break spaces
 * are spaces; NFKC folds mathematical and fullwidth digits after the scripts have been split off.
 */
export function numberTokens(s: string): string[] {
  let t = s.normalize("NFC").replace(ZERO_WIDTH, "");
  t = Array.from(t, (ch) => (SUP[ch] !== undefined ? ` ${SUP[ch]} ` : SUB[ch] !== undefined ? ` ${SUB[ch]} ` : ch)).join("");
  t = t.replace(/<(sup|sub)>(.*?)<\/\1>/gi, " $2 ");
  t = t.replace(/[\^_]\{([^{}]*)\}/g, " $1 ").replace(/[\^_]/g, " ");
  t = t.normalize("NFKC").replace(SPACES, " ");
  const out: string[] = [];
  for (const m of t.matchAll(NUMBER)) {
    const i = m.index ?? 0;
    let sign = "";
    const c = t[i - 1];
    if (c !== undefined && SIGNS.has(c)) {
      const before = t[i - 2] ?? " ";
      if (!/[\p{L}\p{N})\].}]/u.test(before)) sign = c === "+" ? "+" : "-";
    }
    out.push(sign + m[0]);
  }
  return out;
}

const SCRIPT_TAG = /<(sup|sub)>(.*?)<\/\1>/gi;
const HYPHENS = /[\u2010\u2011]/g;
/**
 * The compatibility characters a table cell folds, and no others: fullwidth ASCII, Latin ligatures, and the
 * math-alphabet characters in `CELL_FOLDS` (plain math italic, the face a variable is set in, so 𝑞 is q and ℎ the
 * italic h; digits of every face). Every other letter of the math alphabets stays itself: ℒ is not L, 𝐳 is not z.
 * ℓ, ①, µ, ℃, №, ™, ℵ, segmented and outlined digits and the rest stay themselves too.
 */
const COMPAT_FOLDS = /[\uFF01-\uFF5E\uFB00-\uFB06]/gu;
const MATH_ALPHABETS = /[\u2100-\u214F\u{1D400}-\u{1D7FF}\u{1EE00}-\u{1EEFF}]/gu;

/**
 * A table cell as both of its readers compare it: `cellKey` (the `table-cells` family, scripts kept) and `normCell`
 * in lib/acceptance.ts (the `table` family, scripts unwrapped). Raised and lowered runs become `^{…}` and `_{…}` whatever
 * the markup (`<sup>`, a Unicode superscript or subscript, the truth's own braces), adjacent runs of one kind merge, and
 * a run sits against the text before it. Then NFC with the folds in `COMPAT_FOLDS` (not NFKC, which makes ℒ an L, 𝐳 a
 * z and ① a 1), the characters that print nothing in a cell dropped (`ZERO_WIDTH`: U+200B to U+200D, U+2060, the
 * BOM and the soft hyphen, so "1", U+00AD, "2" reads 12, as a reader sees it), spaces of every width as one space, a
 * hyphen (U+2010, U+2011) as "-", and a sign before a number (the same rule as `numberTokens`) as U+2212. Dropping them
 * here can't pass a hidden character, because the verifier fails an agent file that holds one written as itself
 * (`prose_rules.invisible`, pinned in `test/acceptance-tables.test.ts`) or, once HTML references are decoded before
 * the checks, written as a reference such as `&#x200B;`. Case is kept. Dashes that stand for no value,
 * or join a range, stay as printed. With `scripts` "unwrap", a run reads as its text (`^{‡}` is ‡, `_{L}` is L) before
 * the sign rule, so "x^{-1}" reads as "x-1" there. A bundle cell is read as it renders first (`renderedRow`); the
 * truth's cell is read as written.
 */
export function readCell(s: string, scripts: "keep" | "unwrap"): string {
  let t = s.normalize("NFC").replace(ZERO_WIDTH, "");
  t = t.replace(SCRIPT_TAG, (_m, tag: string, x: string) => `${tag.toLowerCase() === "sup" ? "^" : "_"}{${x}}`);
  t = t.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+/g, (r) => `^{${Array.from(r, (c) => SUP[c]).join("")}}`);
  t = t.replace(/[₀₁₂₃₄₅₆₇₈₉₊₋]+/g, (r) => `_{${Array.from(r, (c) => SUB[c]).join("")}}`);
  t = t.normalize("NFC").replace(COMPAT_FOLDS, (c) => c.normalize("NFKC")).replace(MATH_ALPHABETS, (c) => (CELL_FOLDS.has(c) ? c.normalize("NFKC") : c));
  t = t.replace(ZERO_WIDTH, "").replace(SPACES, " ").replace(HYPHENS, "-");
  t = t.replace(/([\^_])\{\s*([^{}]*?)\s*\}/g, "$1{$2}");
  let prev = "";
  while (prev !== t) {
    prev = t;
    t = t.replace(/\^\{([^{}]*)\}\^\{([^{}]*)\}/g, "^{$1$2}").replace(/_\{([^{}]*)\}_\{([^{}]*)\}/g, "_{$1$2}");
  }
  t = t.replace(/\s+(?=[\^_]\{)/g, "");
  if (scripts === "unwrap") t = t.replace(/[\^_]\{([^{}]*)\}/g, "$1");
  t = t.replace(/(^|[^\p{L}\p{N})\].}])[-\u2212\u2013](?=[0-9])/gu, "$1\u2212");
  return t.replace(/\s+/g, " ").trim();
}

/** A cell as compared by `table-cells`: `readCell` with raised and lowered runs kept. */
export const cellKey = (s: string): string => readCell(s, "keep");

const multiset = (xs: string[]): Map<string, number> => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
};

/** What `a` holds beyond `b`, as "value" or "value ×n", in first-seen order. */
function excess(a: string[], b: string[]): string[] {
  const mb = multiset(b);
  const ma = multiset(a);
  const out: string[] = [];
  for (const [k, n] of ma) {
    const d = n - (mb.get(k) ?? 0);
    if (d > 0) out.push(d > 1 ? `${k} ×${d}` : k);
  }
  return out;
}

/**
 * The letters and digits of a text as a sorted multiset: NFKC after the script markup is unwrapped, accents removed,
 * lower-cased. Indifferent to how wrapped labels are split into lines or rows, to spans' placement, to hyphens at a
 * wrap and to accents (`table-cells` compares those).
 */
export function alnumKey(s: string): string {
  const t = s
    .replace(/<\/?(?:sup|sub)>/gi, " ")
    .replace(/[\^_]\{([^{}]*)\}/g, " $1 ")
    .normalize("NFKC")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase();
  return [...(t.match(/[\p{L}\p{N}]/gu) ?? [])].sort().join("");
}

const clip = (cells: string[]): string => {
  const s = cells.filter((c) => c.trim() !== "").join(" | ");
  return clipText(s, 90);
};

const list = (xs: string[], max = 12): string => (xs.length > max ? `${xs.slice(0, max).join(", ")} … (${xs.length} in all)` : xs.join(", "));

// ---------------------------------------------------------------- bundle grids

const SEPARATOR_ROW = /^\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?$/;

/** Cells of one pipe row, raw: an escaped pipe is a pipe, nothing else is changed. */
export function splitRowRaw(line: string): string[] {
  const t = line.trim();
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < t.length; i++) {
    const c = t[i] as string;
    if (c === "\\" && t[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (c === "|") {
      cells.push(cur);
      cur = "";
    } else cur += c;
  }
  cells.push(cur);
  if (t.startsWith("|")) cells.shift();
  if (t.endsWith("|") && !t.endsWith("\\|")) cells.pop();
  return cells.map((c) => c.trim());
}

/**
 * Markdown backslash escapes undone: a backslash before ASCII punctuation (CommonMark) gives the punctuation, so
 * provider\_calls reads provider_calls. Any other backslash is text, and a doubled one is one. The prose readers
 * (`text`, hyphens, figure phrases) use it; table cells are read by micromark (`renderedRow`).
 */
export function unescapeMarkdown(s: string): string {
  return s.replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, "$1");
}

const MD_SPACE = /\s/u;
const MD_PUNCT = /[\p{P}\p{S}]/u;

/**
 * Removes the emphasis delimiter runs of `s` that CommonMark pairs: a run of `*` or `_` opens when it is
 * left-flanking and closes when it is right-flanking (for `_`, not inside a word), and an opener pairs with the next
 * closer of the same character and length. So "5.1*–6.2*" and "419*" keep their stars: a star after a digit and
 * before punctuation or the end can't open. Runs pair only at equal length, so "**a*" keeps every star where
 * CommonMark renders "*" and an emphasised "a": a false FAIL, never a false PASS.
 */
export function unwrapEmphasis(s: string): string {
  const runs: Array<{ at: number; len: number; ch: string; open: boolean; close: boolean }> = [];
  for (let i = 0; i < s.length; ) {
    const ch = s[i] as string;
    if ((ch !== "*" && ch !== "_") || (i > 0 && s[i - 1] === "\\")) {
      i++;
      continue;
    }
    let n = 1;
    while (s[i + n] === ch) n++;
    // whole code points either side, so an astral symbol counts as punctuation
    const lo = i > 1 && /[\uDC00-\uDFFF]/.test(s[i - 1] as string) ? 2 : 1;
    const hi = i + n + 1 < s.length && /[\uD800-\uDBFF]/.test(s[i + n] as string) ? 2 : 1;
    const before = i > 0 ? s.slice(i - lo, i) : " ";
    const after = i + n < s.length ? s.slice(i + n, i + n + hi) : " ";
    const left = !MD_SPACE.test(after) && (!MD_PUNCT.test(after) || MD_SPACE.test(before) || MD_PUNCT.test(before));
    const right = !MD_SPACE.test(before) && (!MD_PUNCT.test(before) || MD_SPACE.test(after) || MD_PUNCT.test(after));
    const open = ch === "*" ? left : left && (!right || MD_PUNCT.test(before));
    const close = ch === "*" ? right : right && (!left || MD_PUNCT.test(after));
    runs.push({ at: i, len: n, ch, open, close });
    i += n;
  }
  const drop = new Set<number>();
  const openers: typeof runs = [];
  for (const r of runs) {
    let k = -1;
    if (r.close) for (let q = openers.length - 1; q >= 0 && k < 0; q--) if (openers[q]?.ch === r.ch && openers[q]?.len === r.len) k = q;
    if (k >= 0) {
      const o = openers[k] as (typeof runs)[number];
      for (let u = 0; u < o.len; u++) drop.add(o.at + u);
      for (let u = 0; u < r.len; u++) drop.add(r.at + u);
      openers.splice(k);
    } else if (r.open) openers.push(r);
  }
  let out = "";
  for (let i = 0; i < s.length; i++) if (!drop.has(i)) out += s[i];
  return out;
}

/**
 * Markdown read the way a viewer shows it: micromark 4 with GFM, the parser the repo's own Markdown tests read with.
 * Raw HTML is passed to the browser, as `prose_rules.hidden_markup` reads it, so a tag's source is no text a reader
 * sees, with two exceptions: `<sup>` and `<sub>` stay as written, for `readCell` to read as a raised or lowered run,
 * and `<br>` separates the words either side.
 */
const MARKDOWN: Options = {
  extensions: [gfm()],
  htmlExtensions: [
    gfmHtml(),
    {
      exit: {
        htmlTextData(token) {
          const tag = this.sliceSerialize(token);
          if (/^<\/?su[bp]\s*>$/i.test(tag)) this.raw(this.encode(tag));
          else if (/^<br\s*\/?>$/i.test(tag)) this.raw(" ");
        },
        htmlFlowData() {},
      },
    },
  ],
};

const ENTITY: Record<string, string> = { quot: '"', lt: "<", gt: ">", amp: "&" };
/** The text of micromark's HTML: its own tags dropped (an image's alt text is not shown as text), its escapes undone. */
const shownText = (html: string): string => html.replace(/<[^>]*>/g, "").replace(/&(quot|lt|gt|amp);/g, (_m, n: string) => ENTITY[n] as string);

/**
 * The cells of one pipe row as a viewer shows them. micromark splits the row and renders each cell, so emphasis,
 * code spans, strikethrough and links are unwrapped, escapes and character references undone, and a printed
 * asterisk ("419*") or an underscore inside a word ("output_type", "q_{ℒ}") stays. The row is read as a table's
 * header row, at the one width at which GFM reads a table from it. Null when it reads none at any width.
 */
export function renderedRow(line: string): string[] | null {
  const t = line.trim();
  const guess = splitRowRaw(t).length;
  const widths = [guess, ...Array.from({ length: t.split("|").length }, (_v, i) => i + 1).filter((n) => n !== guess)];
  for (const n of widths) {
    const head = /^<table>\n<thead>\n<tr>\n([\s\S]*?)<\/tr>\n<\/thead>/.exec(micromark(`${t}\n|${" - |".repeat(n)}\n`, MARKDOWN));
    if (head) return [...(head[1] as string).matchAll(/<th>([\s\S]*?)<\/th>/g)].map((m) => shownText(m[1] as string).trim());
  }
  return null;
}

/**
 * A piece of one Markdown line (a cell named in a sentence, a header path) read on its own as a viewer shows it,
 * by the same parser as `renderedRow`. A no-break space before it keeps it one paragraph line (no heading, list or
 * quote starts after one) and reads as the line's start, since CommonMark counts it as whitespace.
 */
export function renderedCell(s: string): string {
  const p = /^<p>\u00a0([\s\S]*)<\/p>\n?$/.exec(micromark(`\u00a0${s}`, MARKDOWN));
  if (!p) throw new Error(`renderedCell: no paragraph for ${JSON.stringify(s)}`);
  return shownText(p[1] as string).trim();
}

/**
 * Rows of every pipe grid in a part file, each cell as a viewer shows it (`renderedRow`); separator rows and rows
 * whose source holds nothing but spaces, stars and backticks left out. A line GFM reads no row from keeps its raw
 * cells.
 */
export function gridRows(text: string): string[][] {
  const rows: string[][] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|") || SEPARATOR_ROW.test(t)) continue;
    const cells = splitRowRaw(t);
    if (cells.every((c) => c.replace(/[*`\s]/g, "") === "")) continue;
    rows.push(renderedRow(t) ?? cells);
  }
  return rows;
}

interface IndexObject {
  kind?: string;
  number?: string | number;
  part?: string | null;
}

function bundleGrids(dir: string): Map<string, string[][] | string> | string {
  const p = join(dir, "index.json");
  if (!existsSync(p)) return "index.json is missing";
  let idx: unknown;
  try {
    idx = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    return `index.json is not valid JSON: ${(e as Error).message}`;
  }
  const objects = idx && typeof idx === "object" ? (idx as { objects?: unknown }).objects : undefined;
  if (!Array.isArray(objects) || objects.length === 0) return "index.json has no objects[]";
  const grids = new Map<string, string[][] | string>();
  for (const o of objects as IndexObject[]) {
    if (o.kind !== "table") continue;
    const num = String(o.number);
    if (grids.has(num)) {
      grids.set(num, `index.json has more than one table object numbered ${num}`);
      continue;
    }
    if (!o.part) {
      grids.set(num, "the index entry has no part file");
      continue;
    }
    const f = join(dir, o.part);
    if (!existsSync(f)) {
      grids.set(num, `${o.part} is missing`);
      continue;
    }
    const rows = gridRows(readFileSync(f, "utf8"));
    grids.set(num, rows.length > 0 ? rows : `${o.part} holds no grid rows`);
  }
  return grids;
}

// ---------------------------------------------------------------- the checks

const tableNumber = (label: string): string => /(\d+)\s*$/.exec(label)?.[1] ?? label;

const isCount = (v: unknown, min: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;

/**
 * What is wrong with the grid records for a truth whose tables.items carry `labels`, or null. One record per label, in
 * the same order; each with counts that add up, and every row as wide as `columns`.
 */
export function gridTruthProblem(labels: string[], grids: unknown): string | null {
  if (labels.length === 0) return grids === undefined || grids === null || (Array.isArray(grids) && grids.length === 0) ? null : "grid records for a paper with no tables";
  if (!Array.isArray(grids)) return "missing: the grid records come from ground-truth/tables/<id>.json";
  const have = grids.map((g) => (g && typeof g === "object" ? (g as { label?: unknown }).label : undefined));
  if (have.length !== labels.length || have.some((l, i) => l !== labels[i])) {
    return `labels ${JSON.stringify(have)} differ from tables.items ${JSON.stringify(labels)}`;
  }
  for (const g of grids as TableGridTruth[]) {
    const where = `${g.label}:`;
    if (!isCount(g.header_rows, 0) || !isCount(g.header_lines, g.header_rows) || !isCount(g.body_rows, 1) || !isCount(g.columns, 1)) {
      return `${where} needs header_rows, header_lines (at least header_rows), body_rows and columns as counts`;
    }
    if (!Array.isArray(g.rows) || g.rows.length !== g.header_rows + g.body_rows) return `${where} rows must number header_rows + body_rows`;
    for (const [i, r] of g.rows.entries()) {
      const header = i < g.header_rows;
      if (!r || (header ? r.part !== "header" : r.part !== "body" && r.part !== "group")) return `${where} row ${i + 1} has the wrong part`;
      if (!Array.isArray(r.cells) || r.cells.length !== g.columns || !r.cells.every((c) => typeof c === "string")) {
        return `${where} row ${i + 1} needs ${g.columns} string cells`;
      }
    }
    if (g.spans !== undefined && !Array.isArray(g.spans)) return `${where} spans must be a list`;
    for (const s of g.spans ?? []) {
      if (!s || !isCount(s.row, 1) || !isCount(s.column, 1) || !isCount(s.columns, 2)) {
        return `${where} each span needs row and column (from 1) and columns (at least 2)`;
      }
      if (s.row >= g.header_rows) return `${where} a span sits in a header row above the last`;
      if (s.column + s.columns - 1 > g.columns) return `${where} the span at row ${s.row}, column ${s.column} runs past the last column`;
      const cells = (g.rows[s.row - 1] as GridRow).cells;
      if ((cells[s.column - 1] as string).trim() === "" || cells.slice(s.column, s.column - 1 + s.columns).some((c) => c.trim() !== "")) {
        return `${where} the span at row ${s.row}, column ${s.column} needs its label there and the rest of its cells empty`;
      }
    }
  }
  return null;
}

const quote = (s: string): string => JSON.stringify(clipText(s, 60));

/**
 * The `table-cells` verdict for a grid whose shape lets it be aligned with the truth: `head` header rows (between
 * header_rows and header_lines), then body rows and columns as printed. Null reason when every cell reads as printed.
 */
/**
 * A column's header text, top to bottom. Fragments join with a space, except after one that ends in a hyphen: a
 * compound broken at a line end ("Hand-" over "offs") reads "Hand-offs", while "inte-" over "grations" stays wrong.
 */
export const columnText = (cells: string[]): string =>
  cells
    .map((c) => c.trim())
    .filter((c) => c !== "")
    .reduce((acc, c) => (acc === "" ? c : /[-\u2010\u2011]$/.test(acc) ? acc + c : `${acc} ${c}`), "");

/**
 * Where the truth's header rows above `upto` end in grid column `col`: the grid rows holding their text (the shortest
 * run of the column's non-empty header cells that reads the same) and the grid row of the next text below. Null when
 * no run reads the same.
 */
function headerRun(rows: string[][], head: number, col: number, truthHead: GridRow[], upto: number): { used: number[]; next: number | undefined } | null {
  const frags = rows
    .slice(0, head)
    .map((r, i) => ({ i, text: (r[col] ?? "").trim() }))
    .filter((f) => f.text !== "");
  const want = cellKey(columnText(truthHead.slice(0, upto).map((r) => r.cells[col] ?? "")));
  if (want === "") return { used: [], next: frags[0]?.i };
  for (let k = 0; k < frags.length; k++) {
    if (cellKey(columnText(frags.slice(0, k + 1).map((f) => f.text))) === want) return { used: frags.slice(0, k + 1).map((f) => f.i), next: frags[k + 1]?.i };
  }
  return null;
}

function cellMismatches(g: TableGridTruth, rows: string[][], head: number): string[] {
  const out: string[] = [];
  const truthHead = g.rows.slice(0, g.header_rows);
  // the header by column: which printed line a wrapped label's words sit on is layout, not content
  const wrong = new Set<number>();
  for (let j = 0; j < g.columns; j++) {
    const want = columnText(truthHead.map((r) => r.cells[j] ?? ""));
    const have = columnText(rows.slice(0, head).map((r) => r[j] ?? ""));
    if (cellKey(have) !== cellKey(want)) {
      out.push(`header, column ${j + 1}: printed ${quote(want)}, grid ${quote(have)}`);
      wrong.add(j);
    }
  }
  // which row a label sits on is content when the label spans columns: it heads what is printed under it
  for (const s of g.spans ?? []) {
    const r0 = s.row - 1;
    const j0 = s.column - 1;
    if (wrong.has(j0)) continue;
    const label = truthHead[r0]?.cells[j0] ?? "";
    const span = `columns ${s.column}-${s.column + s.columns - 1}`;
    // no run of grid rows holds the label alone: it shares a cell with what is printed under it
    const run = headerRun(rows, head, j0, truthHead, r0 + 1);
    const at = run?.used.at(-1);
    if (at === undefined) {
      out.push(`header, column ${s.column}: ${quote(label)}, which spans ${span}, shares a grid cell with the label under it`);
      continue;
    }
    for (let c = j0; c < j0 + s.columns; c++) {
      if (wrong.has(c)) continue;
      for (let r = r0 + 1; r < g.header_rows; r++) {
        const sub = truthHead[r]?.cells[c] ?? "";
        if (sub.trim() === "") continue;
        const below = headerRun(rows, head, c, truthHead, r);
        if (below === null) {
          out.push(`header, column ${c + 1}: ${quote(sub)} shares a grid cell with the text above it, under ${quote(label)}, which spans ${span}`);
        } else if (below.next !== undefined && below.next <= at) {
          out.push(`header, column ${c + 1}: ${quote(sub)} on grid row ${below.next + 1}, not below ${quote(label)} (row ${at + 1}), which spans ${span}`);
        }
      }
    }
  }
  g.rows.slice(g.header_rows).forEach((r, i) =>
    r.cells.forEach((c, j) => {
      const have = rows[head + i]?.[j] ?? "";
      if (cellKey(have) !== cellKey(c)) out.push(`body row ${i + 1}, column ${j + 1}: printed ${quote(c)}, grid ${quote(have)}`);
    }),
  );
  return out;
}

/**
 * `table-shape`, `table-numbers` and `table-cells` verdicts for every table the truth lists. `labels` are the tables in the main
 * truth file (tables.items); each must have a grid record, or every family FAILs for it.
 */
export function checkTableGrids(dir: string, labels: string[], grids: TableGridTruth[] | null | undefined): Verdict[] {
  const out: Verdict[] = [];
  const families = ["table-shape", "table-numbers", "table-cells"];
  if (labels.length === 0 && (!grids || grids.length === 0)) return [];
  if (!grids || grids.length === 0) {
    for (const f of families) out.push({ family: f, item: "grid truth", pass: false, reason: "the truth lists tables but has no grid records" });
    return out;
  }
  const byLabel = new Map(grids.map((g) => [g.label, g]));
  const all = [...new Set([...labels, ...grids.map((g) => g.label)])];
  const bundle = bundleGrids(dir);
  for (const label of all) {
    const g = byLabel.get(label);
    if (!g) {
      for (const f of families) out.push({ family: f, item: label, pass: false, reason: "no grid record in the truth for this table" });
      continue;
    }
    const num = tableNumber(label);
    const rows = typeof bundle === "string" ? bundle : (bundle.get(num) ?? `index.json has no table object numbered ${num}`);
    if (typeof rows === "string") {
      for (const f of families) out.push({ family: f, item: label, pass: false, reason: `grid unusable: ${rows}` });
      continue;
    }
    // shape
    const width = Math.max(...rows.map((r) => r.length));
    const widths = [...new Set(rows.map((r) => r.length))];
    const head = rows.length - g.body_rows;
    const shape: string[] = [];
    if (head < g.header_rows || head > g.header_lines) {
      const printed = g.header_lines > g.header_rows ? `${g.header_rows}-${g.header_lines} header` : `${g.header_rows} header`;
      shape.push(`${rows.length} rows, printed ${printed} + ${g.body_rows} body`);
    } else {
      // The header/body boundary is tied to content: the top `head` rows must hold exactly the printed header's
      // letters and digits, so an extra header line cannot hide a dropped body row.
      const want = g.rows.filter((r) => r.part === "header").flatMap((r) => r.cells);
      const have = rows.slice(0, head).flat();
      if (alnumKey(want.join(" ")) !== alnumKey(have.join(" "))) {
        shape.push(`the top ${head} rows read "${clip(have)}", the printed header "${clip(want)}"`);
      }
    }
    if (width !== g.columns) shape.push(`${width} columns, printed ${g.columns}`);
    if (widths.length > 1) shape.push(`rows of unequal width (${widths.join(", ")} cells)`);
    out.push(
      shape.length === 0
        ? { family: "table-shape", item: label, pass: true, reason: `${rows.length} rows (${head} header), ${width} columns, as printed` }
        : { family: "table-shape", item: label, pass: false, reason: shape.join("; ") },
    );
    // cells: only a grid with the printed rows and columns can be aligned with the truth, cell for cell
    const aligned = head >= g.header_rows && head <= g.header_lines && width === g.columns && widths.length === 1;
    const bad = aligned ? cellMismatches(g, rows, head) : null;
    const cells = g.rows.reduce((n, r) => n + r.cells.length, 0);
    const cellVerdict: Verdict =
      bad === null
        ? { family: "table-cells", item: label, pass: false, reason: `not compared: the grid has ${rows.length} rows of ${widths.join("/")} cells, printed ${g.header_rows}${g.header_lines > g.header_rows ? `-${g.header_lines}` : ""} header + ${g.body_rows} body rows of ${g.columns}` }
        : bad.length === 0
          ? { family: "table-cells", item: label, pass: true, reason: `all ${cells} cells read as printed` }
          : { family: "table-cells", item: label, pass: false, reason: `${bad.length} of ${cells} cells differ: ${bad.slice(0, 4).join("; ")}${bad.length > 4 ? " …" : ""}` };
    // numbers
    const want = g.rows.flatMap((r) => r.cells.flatMap(numberTokens));
    const have = rows.flatMap((r) => r.flatMap(numberTokens));
    const missing = excess(want, have);
    const extra = excess(have, want);
    out.push(
      missing.length === 0 && extra.length === 0
        ? { family: "table-numbers", item: label, pass: true, reason: `the grid's ${have.length} numbers are the ${want.length} printed` }
        : {
            family: "table-numbers",
            item: label,
            pass: false,
            reason: [
              missing.length > 0 ? `printed but not in the grid: ${list(missing)}` : "",
              extra.length > 0 ? `in the grid but not printed: ${list(extra)}` : "",
            ]
              .filter(Boolean)
              .join("; "),
          },
      cellVerdict,
    );
  }
  return out;
}

/** A pipe table of paper text in paper.md: its line, its raw lines, and the number of the table head it is under. */
export interface MdPipeTable {
  line: number;
  text: string;
  table: string | null;
}

/**
 * The table-md family: one verdict per printed table, passing when paper.md's pipe tables under its head, rows in
 * order, equal the grid of its part file (index.json's table object) cell for cell; and one verdict for pipe tables
 * under no printed table's head, which no part file holds.
 */
export function checkPipeTables(dir: string, labels: string[], tables: MdPipeTable[]): Verdict[] {
  const fam = "table-md";
  const bundle = bundleGrids(dir);
  const nums = labels.map(tableNumber);
  const out: Verdict[] = [];
  for (const [i, label] of labels.entries()) {
    const num = nums[i] as string;
    const mine = tables.filter((t) => t.table === num);
    const part = typeof bundle === "string" ? bundle : (bundle.get(num) ?? `index.json has no table object numbered ${num}`);
    if (mine.length === 0) {
      out.push({ family: fam, item: label, pass: false, reason: `paper.md writes no pipe table under the head of ${label}${typeof part === "string" ? "" : ", while its part file holds one"}` });
      continue;
    }
    const where = `L${mine.map((t) => t.line).join(", L")}`;
    if (typeof part === "string") {
      out.push({ family: fam, item: label, pass: false, reason: `the pipe table at ${where} has no part file to equal: ${part}` });
      continue;
    }
    const rows = mine.flatMap((t) => gridRows(t.text));
    const diff = gridDifference(rows, part);
    out.push(
      diff === null
        ? { family: fam, item: label, pass: true, reason: `the pipe table at ${where} equals its part file, ${rows.length} rows` }
        : { family: fam, item: label, pass: false, reason: `the pipe table at ${where} differs from its part file: ${diff}` },
    );
  }
  const strays = tables.filter((t) => t.table === null || !nums.includes(t.table));
  out.push(
    strays.length === 0
      ? { family: fam, item: "strays", pass: true, reason: "every pipe table of paper text is under a printed table's head" }
      : { family: fam, item: "strays", pass: false, reason: `pipe tables under no printed table's head, which no part file holds: ${strays.map((t) => `L${t.line}${t.table === null ? "" : ` (Table ${t.table})`}`).join(", ")}` },
  );
  return out;
}

/** The first difference between two grids, or null when they are equal cell for cell. */
function gridDifference(a: string[][], b: string[][]): string | null {
  for (let r = 0; r < Math.max(a.length, b.length); r++) {
    const x = a[r];
    const y = b[r];
    if (x === undefined) return `the part file has ${b.length} rows, paper.md ${a.length}`;
    if (y === undefined) return `paper.md has ${a.length} rows, the part file ${b.length}`;
    if (x.length !== y.length) return `row ${r + 1} has ${x.length} cells in paper.md, ${y.length} in the part file`;
    const c = x.findIndex((v, k) => v !== y[k]);
    if (c >= 0) return `row ${r + 1}, column ${c + 1}: paper.md ${quote(x[c] as string)}, the part file ${quote(y[c] as string)}`;
  }
  return null;
}

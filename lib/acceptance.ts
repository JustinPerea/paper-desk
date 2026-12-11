/**
 * Acceptance checks for an extraction bundle (a harness `out/` dir or a published `papers/<id>/` dir) against the
 * hand-read ground truth in test/fixtures/ground-truth/. Pure apart from reading the bundle's files.
 *
 * Every expected value comes from the truth. Nothing is derived from a bundle, and nothing is skipped: a missing
 * file, object or grid, or an unknown LaTeX command, is a FAIL with a reason. Every truth field is required; null or
 * [] says the PDF has none, and that family then gives no verdicts (the table count still compares 0). A missing or
 * malformed field FAILs (family `truth`), and so does a family that gives another number of verdicts than its truth
 * entries call for (`coverage`). `url-split` needs no truth and gives one verdict.
 *
 * Families: truth, table, table-shape, table-numbers, table-cells, table-md, heading, heading-body, references, text,
 * figure-text, display, slot, blocks, hyphen, accent, equation1, break, url-split, coverage. The table-shape,
 * table-numbers, table-cells and table-md families are in lib/acceptance-tables.ts; their truth, every printed row of
 * every table, is in ground-truth/tables/<id>.json, which `loadTruth` reads into `table_grids`. The hyphen family is in
 * lib/acceptance-hyphens.ts; its truth, every line-end hyphen of the PDF, is in ground-truth/hyphens/<id>.json, which
 * `loadTruth` reads into `hyphens`. The text, figure-text, display, slot and blocks families read paper.md through the
 * extractor's block registry (lib/acceptance-registry.ts); their truth, every word the PDF prints with its class, is in
 * ground-truth/text/<id>.json, which `loadTruth` reads into `text`. The text and figure-text families are in
 * lib/acceptance-text.ts, display in lib/acceptance-display.ts, slot in lib/acceptance-slots.ts.
 */
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { checkHyphenTruth, hats, hyphenTruthProblem, type HyphenTruth } from "./acceptance-hyphens.ts";
import { checkPipeTables, checkTableGrids, gridTruthProblem, type MdPipeTable, type TableGridTruth } from "./acceptance-tables.ts";
import { loadRegistry, type Registry } from "./acceptance-registry.ts";
import { checkFigureText, checkRunningText, paperTextOnly, readPaperText, type TextTruth } from "./acceptance-text.ts";
import { nfkcKeeping } from "./acceptance-alphabets.ts";
import { checkDisplays } from "./acceptance-display.ts";
import { checkSlots, slotFamilyItems } from "./acceptance-slots.ts";
import { head } from "./acceptance-clip.ts";

export interface Verdict {
  family: string;
  item: string;
  pass: boolean;
  reason: string;
}

export interface GroundTruth {
  id?: string;
  /** The PDF's page count; every page a truth file names must be one of these. */
  pages?: number;
  tables?: {
    count?: number;
    items?: Array<{ label: string; caption_start: string; distinct_cell: string }> | null;
  } | null;
  headings?: Array<{ text: string; text_directly_under?: boolean }> | null;
  /**
   * `numbered`: the list prints its keys as numbers, which the reference keys must read 1 to count in order; false for
   * an author-year list, which prints none. Required, so a truth that leaves it out fails instead of reading author-year.
   */
  references?: { count: number; numbered: boolean; first_entry_start: string; last_entry_start: string } | null;
  /** The hand-read sample of line-end hyphens; `hyphens` must hold each of them as it is. */
  line_end_hyphens?: Array<{ page: number; printed: string; word: string; context: string }> | null;
  accented_names?: Array<{ name: string }> | null;
  breaks?: Array<{ page?: number; sentence: string }> | null;
  /**
   * `unordered`: groups of runs that `symbols` holds side by side once and the PDF prints in no order (a subscript
   * and a superscript at one x). Each run keeps its own order; the runs of a group may come in any order.
   */
  equation1?: { symbols: string; unordered?: string[][] } | null;
  /** Every printed row of every table, from ground-truth/tables/<id>.json; required when tables.items is not empty. */
  table_grids?: TableGridTruth[] | null;
  /**
   * Every line-end hyphen of the PDF, from ground-truth/hyphens/<id>.json; required when line_end_hyphens is not empty.
   * Absent when there is no such file; null only when the file reads null, which the truth check fails.
   */
  hyphens?: HyphenTruth | null;
  /**
   * The arXiv record's metadata, which the header's slots are read against; null when the paper has no arXiv record.
   * Required, every key of it too (null where arXiv gives no value), so a truth that leaves one out fails instead of
   * passing the header's slots as "not covered" or "arXiv gives none".
   */
  arxiv?: {
    id: string;
    title: string;
    authors: string[];
    submitted: string | null;
    updated: string | null;
    categories: string[];
    comment: string | null;
    licence: string | null;
  } | null;
  /** Every word the PDF prints, with its class and region, from ground-truth/text/<id>.json; always required. */
  text?: TextTruth | null;
}

/** The truth fields every truth file must have, each explicitly null or [] when the PDF has none. */
export const TRUTH_FIELDS = [
  "id", "pages", "tables", "headings", "references", "line_end_hyphens", "accented_names", "breaks", "equation1", "arxiv",
] as const;

/** Every family, in the order checkBundle reports them. */
export const FAMILIES = [
  "truth", "table", "table-shape", "table-numbers", "table-cells", "table-md", "heading", "heading-body", "references", "text",
  "figure-text", "display", "slot", "blocks", "hyphen", "accent", "equation1", "break", "url-split", "coverage",
] as const;

// ---------------------------------------------------------------- normalization

const nfc = (s: string): string => s.normalize("NFC");
/**
 * Compatibility forms folded: a PDF sets math in mathematical alphanumerics (𝑅, U+1D445) and the bundle copies them,
 * while the truth writes the letter (R). The accent family compares NFC instead, since NFKC would hide a detached
 * accent.
 */
const nfkc = (s: string): string => s.normalize("NFKC");

/** NFKC, lower-cased, split on letter and digit runs. */
export function tokens(s: string): string[] {
  return nfkc(s).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}


/**
 * NFKC keeping every letter of the math alphabets but plain math italic (nfkcKeeping's `cells`: ℒ is not L and 𝐳 is not
 * z, while 𝑞 is q and a digit of any face is the digit), whitespace collapsed, `**`, `*` and backticks removed (bold
 * emphasis around a plain letter is the letter), the PDF route's script markup unwrapped (`^{‡}` is a raised ‡, `_{L}`
 * a lowered L), trimmed. `cellKey` in lib/acceptance-tables.ts reads the math alphabets from the same set.
 */
export function normCell(s: string): string {
  return nfkcKeeping(s, "cells")
    .replace(/[\^_]\{([^{}]*)\}/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/\*\*/g, "")
    .replace(/[*`]/g, "")
    .trim();
}

const collapseWs = (s: string): string => s.replace(/\s+/g, " ");

function startsWithSeq(hay: string[], needle: string[]): boolean {
  if (needle.length > hay.length) return false;
  return needle.every((t, i) => hay[i] === t);
}

function containsSeq(hay: string[], needle: string[]): boolean {
  if (needle.length === 0) return true;
  const first = needle[0];
  for (let i = 0; i + needle.length <= hay.length; i++) {
    if (hay[i] !== first) continue;
    let ok = true;
    for (let k = 1; k < needle.length; k++) {
      if (hay[i + k] !== needle[k]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// ---------------------------------------------------------------- bundle files

interface IndexObject {
  kind?: string;
  number?: string | number;
  line_start?: number;
  line_end?: number;
  part?: string | null;
}

interface Loaded<T> {
  value: T | null;
  error: string | null;
}

function readText(dir: string, rel: string): Loaded<string> {
  const p = join(dir, rel);
  if (!existsSync(p)) return { value: null, error: `${rel} is missing` };
  try {
    return { value: readFileSync(p, "utf8"), error: null };
  } catch (e) {
    return { value: null, error: `${rel} cannot be read: ${(e as Error).message}` };
  }
}

function readJson(dir: string, rel: string): Loaded<unknown> {
  const t = readText(dir, rel);
  if (t.value === null) return { value: null, error: t.error };
  try {
    return { value: JSON.parse(t.value), error: null };
  } catch (e) {
    return { value: null, error: `${rel} is not valid JSON: ${(e as Error).message}` };
  }
}

// ---------------------------------------------------------------- Markdown helpers

interface Heading {
  line: number; // 1-based
  level: number;
  text: string; // normalized
  raw: string;
}

export function normHeading(s: string): string {
  return (
    nfkc(s)
      .replace(/\*/g, "")
      .replace(/\s+/g, " ")
      .trim()
      // a period right after the section number ("1. Introduction") is typography: some routes print it, some do not
      .replace(/^(\d+(?:\.\d+)*|[A-Z](?:\.\d+)*)\.(?=\s)/, "$1")
      // TeX sets a relation in math with space around it ("δ = 0.75"); a route that copies the source writes "δ=0.75"
      .replace(/ ?([=<>≤≥≈≠∈]) ?/g, "$1")
      .toLowerCase()
  );
}

/** ATX headings outside fenced code blocks. */
export function atxHeadings(lines: string[]): Heading[] {
  const out: Heading[] = [];
  let fence: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (f) {
      const mark = f[1] as string;
      if (fence === null) fence = mark[0] as string;
      else if (mark[0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const m = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (m) out.push({ line: i + 1, level: (m[1] as string).length, text: normHeading(m[2] as string), raw: (m[2] as string).trim() });
  }
  return out;
}

const SEPARATOR_ROW = /^\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?$/;

function splitRow(line: string): string[] {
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
  return cells.map(normCell);
}

/** Rows of a Markdown pipe grid, separator rows left out. Empty when the text holds no grid. */
export function parseGrid(text: string): string[][] {
  const rows: string[][] = [];
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("|")) continue;
    if (SEPARATOR_ROW.test(t)) continue;
    rows.push(splitRow(t));
  }
  return rows;
}

/**
 * True when `cell` is a whole cell of the grid. With `headerSides`, one side of a " / " cell in the grid's first row
 * counts too: the TeX route flattens a grouped header as "Group / Column". A data cell such as "0.81 / 0.41" is never
 * split.
 */
export function gridHasCell(rows: string[][], cell: string, headerSides = false): boolean {
  const want = normCell(cell);
  for (const [i, row] of rows.entries()) {
    for (const c of row) {
      const have = normCell(c);
      if (have === want) return true;
      if (headerSides && i === 0 && have.includes(" / ") && have.split(" / ").some((p) => normCell(p) === want)) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- LaTeX reduction

const LATEX_DROP = new Set([
  "left", "right", ",", ";", "!", "quad", "qquad", "\\", "nonumber", " ",
  // sizing commands: the truth describes some displays with \big
  "big", "Big", "bigl", "bigr", "Bigl", "Bigr",
]);
const LATEX_SYMBOL: Record<string, string> = {
  eta: "η",
  theta: "θ",
  leq: "≤",
  le: "≤",
  in: "∈",
  sum: "∑",
  ldots: "…",
  dots: "…",
  cdot: "·",
  times: "×",
  mid: "|",
  max: "max",
};
/**
 * The face a typed letter or digit is set in: \mathcal's, bold or sans-serif, or "" for the letter itself (math italic,
 * roman, and monospace, which the folds read as the letter). A bold or sans-serif letter is Unicode's mathematical
 * one, which nfkcKeeping keeps (𝐳 is not z; lib/acceptance-alphabets.ts).
 */
type Face = "" | "cal" | "bf" | "sf";
/** Commands that set their argument in a face. \text keeps the face around it. */
const LATEX_FACE_COMMAND: Record<string, Face> = { mathrm: "", operatorname: "", mathit: "", mathtt: "", mathbf: "bf", mathsf: "sf" };
/** Old-style font switches: they set the face from the switch to the end of the enclosing group. */
const LATEX_FONT_SWITCH: Record<string, Face> = { bf: "bf", it: "", rm: "", sf: "sf", tt: "", cal: "cal" };
/** Code points of the capital A, small a and digit zero of Unicode's mathematical bold and sans-serif letters. */
const FACE_START: Record<"bf" | "sf", [number, number, number]> = { bf: [0x1d400, 0x1d41a, 0x1d7ce], sf: [0x1d5a0, 0x1d5ba, 0x1d7e2] };
const MATHBB: Record<string, string> = { E: "𝔼", "1": "⊮" }; // the truth prints \mathbb{1} as U+22AE
const MATHCAL: Record<string, string> = { I: "ℐ", D: "𝒟", W: "𝒲", L: "ℒ" };

class LatexError extends Error {}

/** Reduces LaTeX to the symbols a reader sees, in reading order. Throws LatexError on a command it does not know. */
export function latexToSymbols(src: string): string {
  let pos = 0;
  /** The face typed letters are set in here; a command's own letters (\max, \theta) keep their font. */
  let face: Face = "";
  const peek = (): string => src[pos] ?? "";

  function inFace<T>(f: Face, read: () => T): T {
    const outer = face;
    face = f;
    try {
      return read();
    } finally {
      face = outer;
    }
  }

  /** A typed character as the face sets it. */
  function typed(c: string): string {
    if (face === "cal" && /[A-Za-z]/.test(c)) {
      const hit = MATHCAL[c];
      if (hit === undefined) throw new LatexError(`unknown LaTeX command \\cal{${c}}`);
      return hit;
    }
    if (face === "bf" || face === "sf") {
      const [capital, small, zero] = FACE_START[face];
      if (/[A-Z]/.test(c)) return String.fromCodePoint(capital + c.charCodeAt(0) - 65);
      if (/[a-z]/.test(c)) return String.fromCodePoint(small + c.charCodeAt(0) - 97);
      if (/[0-9]/.test(c)) return String.fromCodePoint(zero + c.charCodeAt(0) - 48);
    }
    return c === "-" ? "−" : c;
  }

  function skipSpace(): void {
    while (/\s/.test(peek())) pos++;
  }

  /** One argument: a braced group or a single token. */
  function arg(): string {
    skipSpace();
    if (peek() === "{") {
      pos++;
      const inner = seq("}");
      return inner;
    }
    if (peek() === "") throw new LatexError("missing argument");
    if (peek() === "\\") return command();
    const c = peek();
    pos++;
    return typed(c);
  }

  function braced(): string {
    skipSpace();
    if (peek() !== "{") throw new LatexError("missing { argument");
    pos++;
    return seq("}");
  }

  function command(): string {
    pos++; // backslash
    let name = "";
    const m = /^[A-Za-z]+/.exec(src.slice(pos));
    if (m) {
      name = m[0];
      pos += name.length;
    } else {
      name = peek();
      pos++;
    }
    if (LATEX_DROP.has(name)) return "";
    if (name === "label" || name === "tag") {
      skipSpace();
      if (peek() === "{") braced();
      return "";
    }
    if (name === "frac") {
      const a = arg();
      const b = arg();
      return a + b;
    }
    if (name === "text") return arg();
    const set = LATEX_FACE_COMMAND[name];
    if (set !== undefined) return inFace(set, arg);
    const sw = LATEX_FONT_SWITCH[name];
    if (sw !== undefined) {
      // the switch sets the letters typed after it in its group; TeX skips the spaces after a control word
      skipSpace();
      face = sw;
      return seq("}", true);
    }
    if (name === "bar") return arg() + "̄";
    if (name === "mathbb" || name === "mathcal") {
      const table = name === "mathbb" ? MATHBB : MATHCAL;
      const raw = inFace("", arg);
      const hit = table[raw];
      if (hit === undefined) throw new LatexError(`unknown LaTeX command \\${name}{${raw}}`);
      return hit;
    }
    const sym = LATEX_SYMBOL[name];
    if (sym !== undefined) return sym;
    throw new LatexError(`unknown LaTeX command \\${name}`);
  }

  /** With `scope`, reads up to the enclosing group's closing brace (left unread) or the end of the input. */
  function seq(close: string | null, scope = false): string {
    let out = "";
    const outer = face;
    while (pos < src.length) {
      const c = peek();
      if (close !== null && c === close) {
        if (!scope) pos++;
        face = outer;
        return out;
      }
      if (c === "\\") out += command();
      else if (c === "{") {
        pos++;
        out += seq("}");
      } else if (c === "}") throw new LatexError("unbalanced }");
      else if (c === "_" || c === "^" || c === "&") pos++;
      else {
        out += typed(c);
        pos++;
      }
    }
    if (close !== null && !scope) throw new LatexError("unbalanced {");
    face = outer;
    return out;
  }

  return seq(null);
}

/**
 * The glyphs of Eq. (1) compared symbol for symbol: whitespace removed and compatibility forms folded (NFKC), so a
 * PDF's mathematical italic letters (U+1D702 for the printed eta) and "..." for an ellipsis match the plain letters
 * the truth records, and U+2223 (the bar a math font prints for "|") matches "|". Script, double-struck and fraktur
 * letters are kept (𝒲 is not W, 𝔼 is not E; lib/acceptance-alphabets.ts), as are letters from another script (a
 * Greek capital sigma for a summation sign) and the order of the glyphs. A hat is read as its letter's (hats): "ˆz",
 * z with U+0302 and ẑ are each ẑ, never z.
 */
export const foldSymbols = (s: string): string => hats(nfkcKeeping(s).replace(/\s+/g, "")).replace(/\u2223/g, "|");

// ---------------------------------------------------------------- the checks

function lcsLength(a: string[], b: string[]): number {
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i]![j] = a[i - 1] === b[j - 1] ? dp[i - 1]![j - 1]! + 1 : Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
    }
  }
  return dp[a.length]![b.length]!;
}

const fail = (family: string, item: string, reason: string): Verdict => ({ family, item, pass: false, reason });
const ok = (family: string, item: string, reason: string): Verdict => ({ family, item, pass: true, reason });

function allFail(family: string, items: string[], reason: string): Verdict[] {
  return items.map((i) => fail(family, i, reason));
}

function checkTables(dir: string, truth: GroundTruth, paperLines: string[] | null, paperErr: string | null): Verdict[] {
  const items = truth.tables?.items ?? [];
  const want = truth.tables?.count ?? 0;
  const idx = readJson(dir, "index.json");
  const objects: IndexObject[] =
    idx.value && typeof idx.value === "object" && Array.isArray((idx.value as { objects?: unknown }).objects)
      ? ((idx.value as { objects: IndexObject[] }).objects)
      : [];
  if (idx.error || (objects.length === 0 && want > 0)) {
    return allFail("table", ["count", ...items.map((t) => t.label)], idx.error ?? "index.json has no objects[]");
  }
  const tableObjs = objects.filter((o) => o.kind === "table");
  const counted =
    tableObjs.length === want
      ? ok("table", "count", `${want} table objects in index.json`)
      : fail("table", "count", `${tableObjs.length} table objects in index.json, printed ${want}`);
  const grids = new Map<string, string[][] | string>(); // number -> rows, or an error string
  for (const o of tableObjs) {
    const num = String(o.number);
    if (!o.part) {
      grids.set(num, "the index entry has no part file");
      continue;
    }
    const t = readText(dir, o.part);
    if (t.value === null) {
      grids.set(num, t.error ?? "part file unreadable");
      continue;
    }
    const rows = parseGrid(t.value);
    grids.set(num, rows.length > 0 ? rows : `${o.part} holds no grid rows`);
  }

  const out: Verdict[] = [counted];
  for (const t of items) {
    const item = t.label;
    const num = /(\d+)\s*$/.exec(t.label)?.[1] ?? t.label;
    const obj = tableObjs.find((o) => String(o.number) === num);
    if (!obj) {
      out.push(fail("table", item, `index.json has no table object numbered ${num}`));
      continue;
    }
    const problems: string[] = [];

    // caption
    if (paperLines === null) problems.push(paperErr ?? "paper.md unavailable");
    else {
      const start = obj.line_start ?? 1;
      const end = obj.line_end ?? start;
      const labelRe = new RegExp(`^\\s*\\*\\*Table ${num}\\.\\*\\*`);
      const find = (from: number, to: number): number => {
        for (let l = Math.max(1, from); l <= Math.min(paperLines.length, to); l++) {
          if (labelRe.test(paperLines[l - 1] ?? "")) return l;
        }
        return -1;
      };
      let at = find(start, end);
      if (at < 0) at = find(start - 8, end + 8);
      if (at < 0) problems.push(`caption line **Table ${num}.** not found within lines ${start}-${end} or 8 lines around`);
      else {
        const parts: string[] = [];
        for (let l = at; l <= paperLines.length; l++) {
          const line = paperLines[l - 1] ?? "";
          if (line.trim() === "") break;
          parts.push(line);
        }
        const text = parts.join(" ").replace(labelRe, "");
        if (!startsWithSeq(tokens(text), tokens(t.caption_start))) {
          problems.push(`caption at line ${at} starts "${head(collapseWs(text).trim(), 60)}", not the printed "${head(t.caption_start, 60)}"`);
        }
      }
    }

    // grid
    const own = grids.get(num);
    if (typeof own === "string" || own === undefined) problems.push(`grid unusable: ${own ?? "no grid"}`);
    else if (!gridHasCell(own, t.distinct_cell, true)) problems.push(`grid lacks the whole cell "${t.distinct_cell}"`);
    // pairing
    const foreign: string[] = [];
    for (const [n, rows] of grids) {
      if (n === num || typeof rows === "string") continue;
      // another table's cell must match whole: its own " / " headers name its own columns
      if (gridHasCell(rows, t.distinct_cell)) foreign.push(`Table ${n}`);
    }
    if (foreign.length > 0) problems.push(`"${t.distinct_cell}" is also a whole cell of ${foreign.join(", ")}: a grid is paired with the wrong caption`);

    out.push(
      problems.length === 0
        ? ok("table", item, `caption starts as printed; grid holds "${t.distinct_cell}" and no other table does`)
        : fail("table", item, problems.join("; ")),
    );
  }
  return out;
}

function checkHeadings(truth: GroundTruth, paperLines: string[] | null, paperErr: string | null): Verdict[] {
  const th = truth.headings;
  if (!th || th.length === 0) return [];
  const items = th.map((h) => h.text);
  if (paperLines === null) {
    return [
      ...allFail("heading", items, paperErr ?? "paper.md unavailable"),
      fail("heading", "extra headings", paperErr ?? "paper.md unavailable"),
      ...allFail("heading-body", th.filter((h) => h.text_directly_under).map((h) => h.text), paperErr ?? "paper.md unavailable"),
    ];
  }
  let heads = atxHeadings(paperLines);
  const firstH1 = heads.findIndex((h) => h.level === 1);
  if (firstH1 >= 0) heads = heads.filter((_, i) => i !== firstH1);
  const bundle = heads.map((h) => h.text);
  const truthNorm = th.map((h) => normHeading(h.text));
  const truthCount = new Map<string, number>();
  for (const t of truthNorm) truthCount.set(t, (truthCount.get(t) ?? 0) + 1);
  const lcs = lcsLength(truthNorm, bundle);

  const out: Verdict[] = [];
  th.forEach((h, i) => {
    const norm = truthNorm[i] as string;
    const found = heads.filter((b) => b.text === norm);
    if (found.length === 0) {
      out.push(fail("heading", h.text, "missing from paper.md"));
    } else if (found.length > (truthCount.get(norm) ?? 1)) {
      out.push(fail("heading", h.text, `appears ${found.length} times (lines ${found.map((f) => f.line).join(", ")})`));
    } else {
      // A heading is in order when it is on every longest in-order run (dropping it shortens the run). One that is on
      // only some of them, as in a swapped pair, is flagged too.
      const without = truthNorm.filter((_, k) => k !== i);
      const onEvery = lcsLength(without, bundle) < lcs;
      out.push(
        onEvery
          ? ok("heading", h.text, `line ${found[0]!.line}, in order`)
          : fail("heading", h.text, `line ${found[0]!.line}, out of order against the printed sequence`),
      );
    }
  });

  const truthSet = new Set(truthNorm);
  const extra = heads.filter((b) => !truthSet.has(b.text));
  out.push(
    extra.length === 0
      ? ok("heading", "extra headings", "every heading is a printed one")
      : fail("heading", "extra headings", extra.map((e) => `line ${e.line}: ${"#".repeat(e.level)} ${e.raw}`).join("; ")),
  );

  // heading-body
  for (const h of th) {
    if (!h.text_directly_under) continue;
    const norm = normHeading(h.text);
    const at = heads.findIndex((b) => b.text === norm);
    if (at < 0) {
      out.push(fail("heading-body", h.text, "heading missing from paper.md"));
      continue;
    }
    const from = heads[at]!.line; // line numbers are 1-based, so this is the next line's 0-based index
    const to = at + 1 < heads.length ? heads[at + 1]!.line - 1 : paperLines.length;
    // headings inside fences are not headings, so the next heading is the next ATX heading found above
    const body = paperLines.slice(from, to).filter((l) => l.trim() !== "");
    out.push(
      body.length > 0
        ? ok("heading-body", h.text, `${body.length} body lines`)
        : fail("heading-body", h.text, `no text between line ${heads[at]!.line} and the next heading${at + 1 < heads.length ? ` at line ${heads[at + 1]!.line}` : ""}`),
    );
  }
  return out;
}

function entryText(e: unknown): string | null {
  if (!e || typeof e !== "object") return null;
  const p = (e as { printed?: unknown }).printed;
  let s: string | null = null;
  if (typeof p === "string") s = p;
  else if (Array.isArray(p) && p.every((x) => typeof x === "string")) s = (p as string[]).join(" ");
  if (s === null) return null;
  return s.replace(/^\s*(?:\[\d+\]|\d+\.)\s*/, "");
}

function checkReferences(dir: string, truth: GroundTruth): Verdict[] {
  const tr = truth.references;
  if (!tr) return [];
  const names = ["count", "first entry", "last entry"];
  const r = readJson(dir, "references.json");
  if (r.error) return allFail("references", names, r.error);
  if (!Array.isArray(r.value)) return allFail("references", names, "references.json is not a list");
  const texts = (r.value as unknown[]).map(entryText);
  const out: Verdict[] = [];
  out.push(
    texts.length === tr.count
      ? ok("references", "count", `${texts.length} entries`)
      : fail("references", "count", `${texts.length} entries, printed ${tr.count}`),
  );
  const start = (item: string, text: string | null | undefined, want: string): Verdict => {
    if (text === undefined) return fail("references", item, "there is no such entry");
    if (text === null) return fail("references", item, "the entry has no printed text");
    return startsWithSeq(tokens(text), tokens(want))
      ? ok("references", item, "starts as printed")
      : fail("references", item, `starts "${head(text, 60)}", printed "${head(want, 60)}"`);
  };
  out.push(start("first entry", texts[0], tr.first_entry_start));
  out.push(start("last entry", texts[texts.length - 1], tr.last_entry_start));
  return out;
}

const stripAccents = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "");
/** Spacing accent characters that a PDF text layer can print beside a letter instead of combining with it. */

const SPACING_ACCENT = /[\u00A8\u00AF\u00B4\u0060\u02C6\u02C7\u02D8-\u02DD]/u;
const marks = (s: string): number => (s.normalize("NFD").match(/\p{M}/gu) ?? []).length;

/**
 * Every place `name` appears in `text` with its letters, whatever its accents: each as the raw span and where it
 * starts. Matched on a skeleton of the text with marks and spacing accents removed and whitespace runs as one space,
 * so a dropped, decomposed or detached accent is found as well as the right form.
 */
function nameSpans(text: string, name: string): Array<{ span: string; at: number }> {
  const skel: string[] = [];
  const map: number[] = [];
  for (let i = 0; i < text.length; ) {
    const c = String.fromCodePoint(text.codePointAt(i)!);
    if (/\s/u.test(c)) {
      if (skel.at(-1) !== " ") {
        skel.push(" ");
        map.push(i);
      }
    } else {
      for (const ch of c.normalize("NFD")) {
        if (/\p{M}/u.test(ch) || SPACING_ACCENT.test(ch)) continue;
        skel.push(ch);
        for (let u = 0; u < ch.length; u++) map.push(i); // one entry per UTF-16 unit, as indexOf counts
      }
    }
    i += c.length;
  }
  const hay = skel.join("");
  const want = collapseWs(stripAccents(name)).trim();
  const out: Array<{ span: string; at: number }> = [];
  for (let k = hay.indexOf(want); k >= 0; k = hay.indexOf(want, k + 1)) {
    if (/\p{L}/u.test(hay[k - 1] ?? "") || /\p{L}/u.test(hay[k + want.length] ?? "")) continue;
    let a = map[k]!;
    let b = map[k + want.length - 1]!;
    b += String.fromCodePoint(text.codePointAt(b)!).length;
    while (a > 0 && SPACING_ACCENT.test(text[a - 1]!)) a--;
    while (b < text.length && (/\p{M}/u.test(text[b]!) || SPACING_ACCENT.test(text[b]!))) b++;
    out.push({ span: text.slice(a, b), at: a });
  }
  return out;
}

function checkAccents(dir: string, truth: GroundTruth, paper: string | null, paperErr: string | null): Verdict[] {
  const names = truth.accented_names;
  if (!names || names.length === 0) return [];
  // paper.md and the printed text of each reference entry; a broken form anywhere fails, even beside a right one
  const sources: Array<{ where: (at: number) => string; text: string }> = [];
  const problems: string[] = [];
  if (paper === null) problems.push(paperErr ?? "paper.md unavailable");
  else sources.push({ where: (at) => `paper.md line ${paper.slice(0, at).split("\n").length}`, text: paper });
  const r = readJson(dir, "references.json");
  if (r.error) problems.push(r.error);
  else if (!Array.isArray(r.value)) problems.push("references.json is not a list");
  else {
    (r.value as unknown[]).forEach((e, i) => {
      const raw = e && typeof e === "object" ? (e as { printed?: unknown }).printed : undefined;
      const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.join(" ") : "";
      sources.push({ where: () => `references.json entry ${i + 1}`, text });
    });
  }
  if (problems.length > 0) return allFail("accent", names.map((n) => n.name), problems.join("; "));
  return names.map((n): Verdict => {
    const name = collapseWs(nfc(n.name)).trim();
    let good = 0;
    const bad: string[] = [];
    for (const src of sources) {
      for (const { span, at } of nameSpans(src.text, name)) {
        const s = collapseWs(span);
        if (s === name) good++;
        else if (nfc(s) === name) bad.push(`decomposed form at ${src.where(at)}`);
        else if (SPACING_ACCENT.test(s)) bad.push(`accent printed as a separate spacing mark beside the letter at ${src.where(at)} ("${s}")`);
        else if (marks(s) < marks(name)) bad.push(`accent dropped at ${src.where(at)} ("${s}")`);
        else bad.push(`other accents at ${src.where(at)} ("${s}")`);
      }
    }
    if (bad.length > 0) {
      const more = bad.length > 3 ? ` (and ${bad.length - 3} more)` : "";
      return fail("accent", n.name, bad.slice(0, 3).join("; ") + more);
    }
    return good > 0
      ? ok("accent", n.name, `composed form at ${good} place(s), no broken form`)
      : fail("accent", n.name, "not found in paper.md or references.json");
  });
}

function checkEquation(dir: string, truth: GroundTruth): Verdict[] {
  const eq = truth.equation1;
  if (!eq) return [];
  const item = "Eq. (1)";
  const r = readJson(dir, "equations.json");
  if (r.error) return [fail("equation1", item, r.error)];
  if (!Array.isArray(r.value)) return [fail("equation1", item, "equations.json is not a list")];
  const entry = (r.value as Array<{ number?: unknown; numbers?: unknown; glyphs?: unknown; latex?: unknown }>).find(
    (e) => String(e?.number) === "1",
  );
  if (!entry) return [fail("equation1", item, 'equations.json has no entry numbered "1"')];
  let got: string;
  let source: string;
  if (typeof entry.glyphs === "string" && entry.glyphs.trim() !== "") {
    got = entry.glyphs;
    source = "glyphs";
  } else if (typeof entry.latex === "string" && entry.latex.trim() !== "") {
    try {
      got = latexToSymbols(entry.latex);
    } catch (e) {
      if (e instanceof LatexError) return [fail("equation1", item, e.message)];
      throw e;
    }
    source = "latex";
  } else return [fail("equation1", item, "entry has neither glyphs nor latex")];
  const a = foldSymbols(got);
  const b = foldSymbols(eq.symbols);
  const unordered = (eq.unordered ?? []).map((g) => g.map(foldSymbols));
  for (const g of unordered) {
    if (b.split(g.join("")).length !== 2) {
      return [fail("equation1", item, `truth marks "${g.join(" | ")}" unordered, but "${g.join("")}" is not once in "${b}"`)];
    }
  }
  const note = unordered.length > 0 ? ` (${unordered.map((g) => g.join(" | ")).join(", ")} in either order)` : "";
  return [
    symbolsMatch(a, b, unordered)
      ? ok("equation1", item, `${source} reads "${a}"${note}`)
      : fail("equation1", item, `${source} reads "${a}", printed "${b}"${note}`),
  ];
}

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

/**
 * Do the folded symbols `a` match `b`? Each group in `unordered` is runs that `b` holds side by side once (the truth
 * marks them); in `a` that place may hold the runs in any order, each run in its own order. Every other symbol must
 * be in place.
 */
export function symbolsMatch(a: string, b: string, unordered: string[][] = []): boolean {
  let options = [a];
  for (const g of unordered) {
    const at = b.indexOf(g.join(""));
    if (at < 0) return false;
    const len = g.join("").length;
    const orders = permutations(g).map((p) => p.join(""));
    // a must hold one of the orders at the same place as b, since everything before it matches symbol for symbol
    options = options.flatMap((o) => (orders.includes(o.slice(at, at + len)) ? [o.slice(0, at) + g.join("") + o.slice(at + len)] : []));
  }
  return options.includes(b);
}

function checkBreaks(truth: GroundTruth, paper: string | null, paperErr: string | null): Verdict[] {
  const br = truth.breaks;
  if (!br || br.length === 0) return [];
  const item = (b: { page?: number; sentence: string }): string => `${b.page !== undefined ? `p${b.page} ` : ""}${head(b.sentence, 40)}`;
  if (paper === null) return br.map((b) => fail("break", item(b), paperErr ?? "paper.md unavailable"));
  const t = tokens(paper.replace(/\[\^[^\]]*\]/g, ""));
  return br.map((b): Verdict =>
    containsSeq(t, tokens(b.sentence))
      ? ok("break", item(b), "sentence is contiguous")
      : fail("break", item(b), "sentence is not contiguous in paper.md"),
  );
}

const URL_SPLITS = [/\b(?:https?|ftp):\s+\/\//gi, /\b(?:https?|ftp):\/\s+\//gi];

function checkUrlSplit(dir: string, paper: string | null, paperErr: string | null): Verdict[] {
  const item = "urls";
  const hits: string[] = [];
  const problems: string[] = [];
  if (paper === null) problems.push(paperErr ?? "paper.md unavailable");
  else {
    for (const re of URL_SPLITS) {
      for (const m of paper.matchAll(re)) {
        const line = paper.slice(0, m.index).split("\n").length;
        hits.push(`paper.md line ${line}: "${m[0].replace(/\s+/g, " ")}"`);
      }
    }
  }
  const r = readJson(dir, "references.json");
  if (r.error) problems.push(r.error);
  else if (Array.isArray(r.value)) {
    (r.value as unknown[]).forEach((e, i) => {
      const raw = e && typeof e === "object" ? (e as { printed?: unknown }).printed : undefined;
      const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.join(" ") : "";
      for (const re of URL_SPLITS) {
        for (const m of text.matchAll(re)) hits.push(`references.json entry ${i + 1}: "${m[0].replace(/\s+/g, " ")}"`);
      }
    });
  } else problems.push("references.json is not a list");
  if (hits.length > 0) {
    const more = hits.length > 5 ? ` (and ${hits.length - 5} more)` : "";
    return [fail("url-split", item, `${hits.length} split URL(s): ${hits.slice(0, 5).join("; ")}${more}`)];
  }
  if (problems.length > 0) return [fail("url-split", item, problems.join("; "))];
  return [ok("url-split", item, "no split URL in paper.md or references.json")];
}

const isArrayOrNull = (v: unknown): boolean => v === null || Array.isArray(v);
const isObjectOrNull = (v: unknown): boolean => v === null || (typeof v === "object" && !Array.isArray(v));

/** Problems with the truth's own shape: a field missing, or of another type than the checks read. */
export function truthProblems(truth: GroundTruth): Verdict[] {
  const t = truth as Record<string, unknown>;
  const out: Verdict[] = [];
  for (const k of TRUTH_FIELDS) {
    if (!(k in t)) out.push(fail("truth", k, "missing; write [] or null when the PDF has none"));
  }
  const bad = (k: string, why: string): void => void out.push(fail("truth", k, why));
  if ("id" in t && (typeof t.id !== "string" || t.id === "")) bad("id", "not a non-empty string");
  if ("pages" in t && !(Number.isInteger(t.pages) && (t.pages as number) >= 1)) bad("pages", "not a page count");
  if ("tables" in t) {
    const tb = t.tables as { count?: unknown; items?: unknown } | null;
    if (!isObjectOrNull(tb)) bad("tables", "not an object or null");
    else if (tb !== null && (typeof tb.count !== "number" || !isArrayOrNull(tb.items ?? null))) {
      bad("tables", "needs a numeric count and items as a list or null");
    }
  }
  for (const k of ["headings", "line_end_hyphens", "accented_names", "breaks"] as const) {
    if (k in t && !isArrayOrNull(t[k])) bad(k, "not a list or null");
  }
  if ("references" in t) {
    const r = t.references as { count?: unknown; numbered?: unknown; first_entry_start?: unknown; last_entry_start?: unknown } | null;
    if (!isObjectOrNull(r)) bad("references", "not an object or null");
    else if (r !== null && (typeof r.count !== "number" || typeof r.numbered !== "boolean" || typeof r.first_entry_start !== "string" || typeof r.last_entry_start !== "string")) {
      bad("references", "needs count, numbered (true or false), first_entry_start and last_entry_start");
    }
  }
  if ("arxiv" in t) {
    const why = arxivProblem(t.arxiv);
    if (why !== null) bad("arxiv", why);
  }
  if ("tables" in t) {
    const items = (t.tables as { items?: unknown } | null)?.items;
    const labels = Array.isArray(items) ? items.map((i) => String((i as { label?: unknown })?.label)) : [];
    const why = gridTruthProblem(labels, t.table_grids);
    if (why !== null) bad("table_grids", why);
  }
  // whenever hyphens/<id>.json was read, whatever the main truth samples; loadTruth sets `hyphens` only then
  if ("line_end_hyphens" in t || "hyphens" in t) {
    const why = hyphenTruthProblem(t.id, t.line_end_hyphens, t.hyphens, t.pages);
    if (why !== null) bad("hyphens", why);
  }
  {
    const why = textTruthProblem(t.text, t.id, t.pages);
    if (why !== null) bad("text", why);
  }
  if ("equation1" in t) {
    const e = t.equation1 as { symbols?: unknown; unordered?: unknown } | null;
    if (!isObjectOrNull(e)) bad("equation1", "not an object or null");
    else if (e !== null && (typeof e.symbols !== "string" || !(e.unordered === undefined || (Array.isArray(e.unordered) && e.unordered.every((g) => Array.isArray(g) && g.length >= 2 && g.every((r) => typeof r === "string" && r !== "")))))) {
      bad("equation1", "needs symbols as a string, and unordered (if any) as groups of two or more runs");
    }
  }
  return out;
}

/** What is wrong with the arXiv record's shape, or null. Every key is required; null stands where arXiv gives no value. */
export function arxivProblem(a: unknown): string | null {
  if (a === null) return null;
  if (typeof a !== "object" || Array.isArray(a)) return "not an object or null";
  const x = a as Record<string, unknown>;
  const text = (v: unknown): boolean => typeof v === "string" && v !== "";
  const texts = (v: unknown): boolean => Array.isArray(v) && v.every(text);
  const keys: Array<[string, (v: unknown) => boolean, string]> = [
    ["id", text, "a string"],
    ["title", text, "a string"],
    ["authors", texts, "a list of strings"],
    ["submitted", (v) => v === null || text(v), "a string or null"],
    ["updated", (v) => v === null || text(v), "a string or null"],
    ["categories", texts, "a list of strings"],
    ["comment", (v) => v === null || text(v), "a string or null"],
    ["licence", (v) => v === null || text(v), "a string or null"],
  ];
  const wrong = keys.filter(([k, good]) => !(k in x) || !good(x[k]));
  if (wrong.length === 0) return null;
  return `needs ${wrong.map(([k, , what]) => `${k} (${what})`).join(", ")}${wrong.some(([k]) => !(k in x)) ? "; a key left out is not the value null" : ""}`;
}

/** What is wrong with the text truth's shape, or null. Each run's region must be a figure or display the truth lists. */
export function textTruthProblem(text: unknown, id: unknown, pages: unknown): string | null {
  if (text === undefined || text === null) return "missing: every printed word comes from ground-truth/text/<id>.json";
  const x = text as Partial<TextTruth>;
  if (typeof x !== "object" || Array.isArray(x)) return "not an object";
  if (x.id !== id) return `its id ${JSON.stringify(x.id)} is not the truth's ${JSON.stringify(id)}`;
  if (x.pages !== pages) return `${x.pages} pages, the truth's ${pages}`;
  for (const k of ["tables", "figures", "displays", "equation_numbers", "runs"] as const) if (!Array.isArray(x[k])) return `${k} is not a list`;
  const figures = new Set((x.figures ?? []).map((f) => f.label));
  const displays = new Set((x.displays ?? []).map((d) => d.id));
  for (const r of x.runs ?? []) {
    if (!(Number.isInteger(r.p) && r.p >= 1 && r.p <= (pages as number)) || !["r", "f", "t", "e", "x"].includes(r.c) || typeof r.t !== "string" || r.t === "") return `a run is malformed: ${JSON.stringify(r).slice(0, 80)}`;
    if (r.c === "f" && !figures.has(r.in as string)) return `a figure run is in ${JSON.stringify(r.in)}, which figures[] doesn't list`;
    if (r.c === "e" && !displays.has(r.in as string)) return `a display run is in ${JSON.stringify(r.in)}, which displays[] doesn't list`;
  }
  for (const e of x.equation_numbers ?? []) if (!displays.has(e.display)) return `equation (${e.number}) names ${e.display}, which displays[] doesn't list`;
  return null;
}

/** The number of verdicts each family must give for this truth. */
export function expectedCounts(truth: GroundTruth): Record<string, number> {
  const n = (v: unknown[] | null | undefined): number => v?.length ?? 0;
  const heads = truth.headings ?? [];
  return {
    table: 1 + n(truth.tables?.items),
    "table-shape": n(truth.tables?.items),
    "table-numbers": n(truth.tables?.items),
    "table-cells": n(truth.tables?.items),
    heading: heads.length > 0 ? heads.length + 1 : 0,
    "heading-body": heads.filter((h) => h.text_directly_under).length,
    references: truth.references ? 3 : 0,
    hyphen: n(truth.hyphens?.entries),
    accent: n(truth.accented_names),
    equation1: truth.equation1 ? 1 : 0,
    break: n(truth.breaks),
    "url-split": 1,
    "table-md": n(truth.tables?.items) + 1,
    text: truth.text?.pages ?? 0,
    "figure-text": n(truth.text?.figures) + 1,
    display: n(truth.text?.displays) + 1,
    slot: slotFamilyItems(true).length,
    blocks: 1,
  };
}

/** Verdicts per family, every family listed. */
export function familyCounts(verdicts: Verdict[]): Map<string, { pass: number; fail: number }> {
  const fam = new Map<string, { pass: number; fail: number }>(FAMILIES.map((f) => [f, { pass: 0, fail: 0 }]));
  for (const v of verdicts) {
    const c = fam.get(v.family) ?? { pass: 0, fail: 0 };
    if (v.pass) c.pass++;
    else c.fail++;
    fam.set(v.family, c);
  }
  return fam;
}

/**
 * Reads a truth file and, when there are any, its table grids from tables/<same name> and its line-end hyphens from
 * hyphens/<same name> beside it. A paper with tables or hand-read hyphens and no such file fails the truth check, so a
 * missing file is never a silent pass.
 */
export function loadTruth(file: string): GroundTruth {
  const truth = JSON.parse(readFileSync(file, "utf8")) as GroundTruth;
  const grids = join(dirname(file), "tables", basename(file));
  if (existsSync(grids)) truth.table_grids = (JSON.parse(readFileSync(grids, "utf8")) as { tables: TableGridTruth[] }).tables;
  const hyphens = join(dirname(file), "hyphens", basename(file));
  if (existsSync(hyphens)) truth.hyphens = JSON.parse(readFileSync(hyphens, "utf8")) as HyphenTruth;
  const text = join(dirname(file), "text", basename(file));
  if (existsSync(text)) truth.text = JSON.parse(readFileSync(text, "utf8")) as TextTruth;
  return truth;
}

/** Runs every family against the bundle in `dir`. */
export function checkBundle(dir: string, truth: GroundTruth): Verdict[] {
  const shape = truthProblems(truth);
  if (shape.length > 0) return shape;
  const paperRead = readText(dir, "paper.md");
  const paper = paperRead.value === null ? null : paperRead.value.replace(/\r\n/g, "\n");
  const lines = paper === null ? null : paper.split("\n");
  const paperFamilies = checkPaperText(dir, truth, paper, paperRead.error);
  const vs = [
    ...checkTables(dir, truth, lines, paperRead.error),
    ...checkTableGrids(dir, (truth.tables?.items ?? []).map((t) => t.label), truth.table_grids),
    ...checkHeadings(truth, lines, paperRead.error),
    ...checkReferences(dir, truth),
    ...paperFamilies.verdicts,
    ...(paperFamilies.paperText === null
      ? hyphenItemsFail(truth, paperFamilies.problem ?? paperRead.error ?? "paper.md unavailable")
      : checkHyphenTruth(truth.hyphens, paperFamilies.paperText, null)),
    ...checkAccents(dir, truth, paper, paperRead.error),
    ...checkEquation(dir, truth),
    ...checkBreaks(truth, paper, paperRead.error),
    ...checkUrlSplit(dir, paper, paperRead.error),
  ];
  return [...vs, ...coverageVerdicts(truth, vs)];
}

function hyphenItemsFail(truth: GroundTruth, reason: string): Verdict[] {
  return checkHyphenTruth(truth.hyphens, null, reason);
}

/** The families that read paper.md through the block registry, and the paper text the hyphen family reads. */
function checkPaperText(dir: string, truth: GroundTruth, paper: string | null, paperErr: string | null): { verdicts: Verdict[]; paperText: string | null; problem: string | null } {
  const text = truth.text as TextTruth;
  const items = (): Array<[string, string[]]> => [
    ["table-md", [...(truth.tables?.items ?? []).map((t) => t.label), "strays"]],
    ["text", Array.from({ length: text.pages }, (_, i) => `page ${i + 1}`)],
    ["figure-text", [...text.figures.map((f) => f.label), "strays"]],
    ["display", [...text.displays.map((d) => d.id), "strays"]],
    ["slot", slotFamilyItems(true)],
    ["blocks", ["declared forms"]],
  ];
  const failAll = (why: string): { verdicts: Verdict[]; paperText: null; problem: string } => ({ verdicts: items().flatMap(([f, is]) => allFail(f, is, why)), paperText: null, problem: why });
  if (paper === null) return failAll(paperErr ?? "paper.md unavailable");
  let reg: Registry;
  try {
    reg = loadRegistry();
  } catch (e) {
    return failAll(`the block registry doesn't load: ${(e as Error).message}`);
  }
  const r = readPaperText(reg, paper, text);
  const pipes: MdPipeTable[] = r.pieces
    .filter((p) => p.reader === "table")
    .map((p) => {
      const scope = r.reading.segments[p.segment]?.scope ?? null;
      return { line: p.line, text: p.text ?? "", table: scope?.kind === "table" ? scope.number : null };
    });
  const problems = r.reading.problems;
  const verdicts = [
    ...checkPipeTables(dir, (truth.tables?.items ?? []).map((t) => t.label), pipes),
    ...checkRunningText(text, r),
    ...checkFigureText(text, r),
    ...checkDisplays(reg, text, r),
    ...checkSlots(r.reading, {
      id: truth.id as string,
      pages: truth.pages as number,
      arxiv: truth.arxiv ?? null,
      references: truth.references ?? null,
      grids: truth.table_grids ?? [],
      text,
      running: r.pdf.words,
      dir,
    }),
    problems.length === 0
      ? ok("blocks", "declared forms", "every block of a declared form is whole")
      : fail("blocks", "declared forms", `${problems.length} ${problems.length === 1 ? "block reads" : "blocks read"} as no whole form: ${problems.slice(0, 4).map((x) => `L${x.line} ${x.form}: ${x.problem}`).join("; ")}${problems.length > 4 ? `; and ${problems.length - 4} more` : ""}`),
  ];
  return { verdicts, paperText: paperTextOnly(reg, paper), problem: null };
}

/**
 * The `coverage` FAILs for a run's verdicts: every family gives one verdict per truth entry, and fewer or more means a
 * check skipped or doubled something.
 */
export function coverageVerdicts(truth: GroundTruth, vs: Verdict[]): Verdict[] {
  const counts = familyCounts(vs);
  const cover: Verdict[] = [];
  for (const [f, want] of Object.entries(expectedCounts(truth))) {
    const c = counts.get(f)!;
    if (c.pass + c.fail !== want) cover.push(fail("coverage", f, `${c.pass + c.fail} verdicts, the truth calls for ${want}`));
  }
  if (vs.length === 0) cover.push(fail("coverage", "all", "no verdicts"));
  return cover;
}

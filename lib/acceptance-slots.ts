/**
 * Checks of the typed slots in the extractor's declared blocks (lib/acceptance-registry.ts reads them), one function
 * per slot type that needs more than its pattern.
 */
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { cellKey, renderedCell, type TableGridTruth, unescapeMarkdown, unwrapEmphasis } from "./acceptance-tables.ts";
import { SLOT_TYPES, type Reading, type Scope, type SlotType, type SlotValue } from "./acceptance-registry.ts";
import { hyphenTokens } from "./acceptance-hyphens.ts";
import { type TextTruth, truthWords } from "./acceptance-text.ts";

/**
 * Why `rel` is not a regular file of the bundle at `dir`, or null if it is: a relative path of non-empty components,
 * none "." or "..", with no symbolic link at any step and a regular file at the end.
 */
export function bundlePathProblem(dir: string, rel: string): string | null {
  if (rel === "") return "an empty path";
  if (rel.startsWith("/") || rel.includes("\\")) return `"${rel}" is not a relative path with "/" between its parts`;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return `"${rel}" has an empty, "." or ".." part`;
  let at = dir;
  for (const [i, p] of parts.entries()) {
    at = join(at, p);
    let st;
    try {
      st = lstatSync(at);
    } catch {
      return `"${rel}" is not in the bundle (${parts.slice(0, i + 1).join("/")} is missing)`;
    }
    if (st.isSymbolicLink()) return `"${rel}" goes through a symbolic link (${parts.slice(0, i + 1).join("/")})`;
    if (i < parts.length - 1 && !st.isDirectory()) return `"${rel}": ${parts.slice(0, i + 1).join("/")} is not a folder`;
    if (i === parts.length - 1 && !st.isFile()) return `"${rel}" is not a regular file`;
  }
  return null;
}

// ---------------------------------------------------------------- the slot family

interface Verdict {
  family: string;
  item: string;
  pass: boolean;
  reason: string;
}

/** What the slot checks read: the main truth's fields, the text truth, and the bundle folder when there is one. */
export interface SlotContext {
  id: string;
  pages: number;
  arxiv: {
    id: string;
    title: string;
    authors: string[];
    submitted: string | null;
    updated: string | null;
    categories: string[];
    comment: string | null;
    licence: string | null;
  } | null;
  references: { count: number; numbered?: boolean } | null;
  grids: TableGridTruth[];
  text: TextTruth;
  /** The PDF's running words, for author-year citation keys. */
  running: string[];
  /** The bundle folder, or null when only paper.md is read (bundle-path slots are then not checked here). */
  dir: string | null;
}

/** Slot types other families read: their values are paper text. */
export const READ_BY_FAMILY: readonly SlotType[] = ["text", "figure-text"];
/** Slot types whose pattern is the whole check: a value that doesn't match leaves the block unmatched, and paper text. */
export const PATTERN_ONLY: readonly SlotType[] = ["int", "version", "equation-id", "figure-source-id"];
/** Slot types read against the bundle folder. */
export const BUNDLE_TYPES: readonly SlotType[] = ["bundle-path", "bundle-paths"];

const spaced = (s: string): string => s.normalize("NFKC").replace(/\s+/g, " ").trim();
const scopeFigure = (c: SlotContext, s: Scope) => (s?.kind === "figure" ? c.text.figures.find((f) => f.number === s.number) : undefined);
const tableNo = (label: string): string => /(S?\d+)\s*$/.exec(label)?.[1] ?? label;
const scopeTable = (c: SlotContext, s: Scope) => (s?.kind === "table" ? c.text.tables.find((t) => tableNo(t.label) === s.number) : undefined);
const scopeGrid = (c: SlotContext, s: Scope) => (s?.kind === "table" ? c.grids.find((g) => tableNo(g.label) === s.number) : undefined);
const isPage = (c: SlotContext, v: string): boolean => /^[0-9]+$/.test(v) && Number(v) >= 1 && Number(v) <= c.pages;
const equal = (what: string, want: string | null, v: string): string | null =>
  want === null ? `the truth has no ${what}` : v === want ? null : `"${v}", the truth's ${what} is "${want}"`;

/**
 * Whether the check tokens of `phrase` stand in a row in `words`, a word the truth marks as continuing the one before it
 * read either apart or joined ("top-" "p" or "top-p"). An empty phrase stands anywhere.
 */
export function inARow(phrase: readonly string[], words: readonly string[], joins: ReadonlySet<number>): boolean {
  const from = (i: number, k: number): boolean => {
    if (k === phrase.length) return true;
    if (i >= words.length) return false;
    if (words[i] === phrase[k] && from(i + 1, k + 1)) return true;
    let w = words[i] as string;
    for (let j = i + 1; j < words.length && joins.has(j); j++) {
      w += words[j] as string;
      if (w === phrase[k] && from(j + 1, k + 1)) return true;
    }
    return false;
  };
  for (let i = 0; i < words.length || i === 0; i++) if (from(i, 0)) return true;
  return false;
}

/**
 * Why a restatement of what a figure prints (a pgfplots data block's axis label or header cell) is not a phrase it
 * prints, or null: its words must stand in a row among the figure's words, or among the running words under an
 * unnumbered head, as figure text is read there. It adds nothing to the figure's text, which the figure-text list carries.
 */
function phraseProblem(v: SlotValue, s: Scope, c: SlotContext): string | null {
  const phrase = hyphenTokens(unescapeMarkdown(unwrapEmphasis(v.value)));
  if (s?.kind === "unnumbered") return inARow(phrase, c.running, new Set()) ? null : `"${v.value}" is not printed in the running text`;
  const f = scopeFigure(c, s);
  if (!f) return `"${v.value}" is not under the head of a figure the PDF prints`;
  const t = truthWords(c.text.runs, (x) => x.c === "f" && x.in === f.label);
  return inARow(phrase, t.words, t.marks.joins) ? null : `"${v.value}" is not a phrase ${f.label} prints`;
}

/** The writer's name for a plot the figure doesn't name: "series {k}" in the k-th plot column (column 0 holds x). */
const SERIES = /^series ([0-9]+)$/;

/**
 * For one value, what is wrong with it, or null. The table holds every checked type. `row` holds the values that share
 * the value's table row or list item (all of the block's values when it has neither).
 */
type Check = (v: SlotValue, scope: Scope, c: SlotContext, row: SlotValue[]) => string | null;

export const SLOT_CHECKS: Readonly<Record<Exclude<SlotType, "text" | "figure-text" | "int" | "version" | "equation-id" | "figure-source-id" | "cite-label">, Check>> = {
  page: (v, _s, c) => (isPage(c, v.value) ? null : `${v.value} is not a page of the PDF (1-${c.pages})`),
  "page-list": (v, _s, c) => {
    const ps = v.value.split(", ");
    if (ps.some((p) => !isPage(c, p))) return `${v.value}: not all pages of the PDF (1-${c.pages})`;
    return ps.every((p, i) => i === 0 || Number(p) > Number(ps[i - 1])) ? null : `${v.value}: not ascending`;
  },
  pages: (v, _s, c) => (Number(v.value) === c.pages ? null : `${v.value}, the PDF has ${c.pages} pages`),
  "arxiv-id": (v, _s, c) => equal("id", c.id, v.value),
  submitted: (v, _s, c) => equal("arxiv.submitted", c.arxiv?.submitted ?? null, v.value),
  updated: (v, _s, c) => equal("arxiv.updated", c.arxiv?.updated ?? null, v.value),
  categories: (v, _s, c) => equal("arxiv.categories", c.arxiv ? c.arxiv.categories.join("; ") : null, v.value),
  licence: (v, _s, c) => equal("arxiv.licence", c.arxiv?.licence ?? null, v.value),
  "arxiv-comment": (v, _s, c) => equal("arxiv.comment", c.arxiv?.comment ?? null, v.value),
  authors: (v, _s, c) => equal("arxiv.authors", c.arxiv ? spaced(c.arxiv.authors.join(", ")) : null, spaced(v.value)),
  "arxiv-title": (v, _s, c) => equal("arxiv.title", c.arxiv ? spaced(c.arxiv.title) : null, spaced(v.value)),
  "source-file": (v, _s, c) => equal("source file", `${c.id}.pdf`, v.value),
  "bundle-path": (v, _s, c) => (c.dir === null ? "no bundle folder to read" : bundlePathProblem(c.dir, v.value)),
  "bundle-paths": (v, _s, c) => {
    if (c.dir === null) return "no bundle folder to read";
    const bad = v.value.split(", ").map((p) => bundlePathProblem(c.dir as string, p.replace(/^`|`$/g, ""))).filter((x) => x !== null);
    return bad.length === 0 ? null : bad.join("; ");
  },
  "figure-number": (v, _s, c) => (c.text.figures.some((f) => f.number === v.value) ? null : `Figure ${v.value}: the PDF prints no such figure`),
  "figure-label": (v, s, c) => {
    const f = scopeFigure(c, s);
    if (!f) return `"${v.value}" is not under the head of a figure the PDF prints`;
    return spaced(v.value) === spaced(f.label) ? null : `"${v.value}", the figure prints "${f.label}"`;
  },
  "figure-page": (v, s, c) => {
    const f = scopeFigure(c, s);
    if (!f) return `page ${v.value} is not under the head of a figure the PDF prints`;
    return Number(v.value) === f.page ? null : `page ${v.value}, ${f.label} is printed on page ${f.page}`;
  },
  "figure-phrase": phraseProblem,
  "plot-header": (v, s, c) => {
    if (spaced(v.value) === "") return `an empty header cell in column ${(v.column ?? 0) + 1}`;
    const m = SERIES.exec(spaced(v.value));
    if (m === null) return phraseProblem(v, s, c);
    if (v.column === undefined || v.column < 1) return `"${v.value}" heads the x column; "series {k}" names only the k-th plot column`;
    return Number(m[1]) === v.column ? null : `"${v.value}" heads plot column ${v.column}; "series {k}" names only the k-th plot column`;
  },
  // the readers check each value's pattern; a row is told by its x cell, so each row is told once
  "plot-value": (v, _s, _c, row) => {
    if (v.column !== 0) return null;
    const n = (v.item ?? 0) + 1;
    if (v.value === "") return `row ${n} has no x`;
    return row.some((x) => (x.column ?? 0) >= 1 && x.value !== "") ? null : `row ${n} (x = ${v.value}) has a point in no plot column`;
  },
  "table-number": (v, _s, c) => (c.text.tables.some((t) => tableNo(t.label) === v.value) ? null : `Table ${v.value}: the PDF prints no such table`),
  "table-label": (v, s, c) => {
    const t = scopeTable(c, s);
    if (!t) return `"${v.value}" is not under the head of a table the PDF prints`;
    return spaced(v.value) === spaced(t.label) ? null : `"${v.value}", the table prints "${t.label}"`;
  },
  "table-page": (v, s, c) => {
    const t = scopeTable(c, s);
    if (!t) return `page ${v.value} is not under the head of a table the PDF prints`;
    const pages = scopeGrid(c, s)?.pages ?? [t.page];
    return pages.includes(Number(v.value)) ? null : `page ${v.value}, ${t.label} is printed on page${pages.length > 1 ? "s" : ""} ${pages.join(", ")}`;
  },
  cell: (v, s, c) => {
    const g = scopeGrid(c, s);
    if (!g) return `"${v.value}" is not under the head of a table the PDF prints`;
    const k = cellKey(renderedCell(v.value));
    return g.rows.some((r) => r.cells.some((x) => cellKey(x) === k)) ? null : `"${v.value}" is not a cell of ${g.label}`;
  },
  column: (v, s, c, row) => {
    const g = scopeGrid(c, s);
    if (!g) return `"${v.value}" is not under the head of a table the PDF prints`;
    const k = cellKey(renderedCell(v.value));
    const at = headerPaths(g).flatMap((p, j) => (p !== "" && cellKey(p) === k ? [j + 1] : []));
    if (at.length === 1) return orderProblem(v, row, g);
    if (at.length > 1) return `"${v.value}" is the header path of columns ${at.join(", ")} of ${g.label}, so only "column N" names one`;
    return `"${v.value}" is not the header path of a column of ${g.label}`;
  },
  "column-number": (v, s, c, row) => {
    const g = scopeGrid(c, s);
    if (!g) return `column ${v.value} is not under the head of a table the PDF prints`;
    const n = Number(v.value);
    if (n < 1 || n > g.columns) return `column ${v.value}: ${g.label} has columns 1 to ${g.columns}`;
    return orderProblem(v, row, g);
  },
  "equation-number": (v, _s, c) => (c.text.equation_numbers.some((e) => e.number === v.value) ? null : `(${v.value}): the PDF prints no such equation number`),
};

/** The column a column slot names, 1-based: its number, or the one column its header path names; null when neither. */
function columnOf(v: SlotValue, g: TableGridTruth): number | null {
  if (v.type === "column-number") return Number(v.value);
  const k = cellKey(renderedCell(v.value));
  const at = headerPaths(g).flatMap((p, j) => (p !== "" && cellKey(p) === k ? [j + 1] : []));
  return at.length === 1 ? (at[0] as number) : null;
}

/**
 * Within one list item, the columns its column slots name run in order, each at or after the one before (a merged
 * cell spans from its first column to its last). Told on the later value; a value that names no column is told by its
 * own check.
 */
function orderProblem(v: SlotValue, row: SlotValue[], g: TableGridTruth): string | null {
  const cols = row.filter((x) => x.type === "column" || x.type === "column-number");
  const i = cols.indexOf(v);
  if (i <= 0) return null;
  const prev = cols[i - 1] as SlotValue;
  const a = columnOf(prev, g);
  const b = columnOf(v, g);
  if (a === null || b === null || a <= b) return null;
  return `"${v.value}" (column ${b}) comes after "${prev.value}" (column ${a}) in its item; a span runs from its first column to its last`;
}

/**
 * Each column's header path, as a column slot names it: the column's header cells top to bottom, a spanning head
 * (the grid's `spans[]`) counted over every column it spans, joined by " / " ("BBH / Sampling"). "" for a column with
 * no header text.
 */
export function headerPaths(g: TableGridTruth): string[] {
  const paths: string[][] = Array.from({ length: g.columns }, () => []);
  g.rows.forEach((r, i) => {
    if (r.part !== "header") return;
    for (let j = 0; j < g.columns; j++) {
      const span = (g.spans ?? []).find((x) => x.row === i + 1 && x.column - 1 <= j && j < x.column - 1 + x.columns);
      const cell = (span ? r.cells[span.column - 1] : r.cells[j])?.trim() ?? "";
      if (cell !== "") (paths[j] as string[]).push(cell);
    }
  });
  return paths.map((p) => p.join(" / "));
}

/**
 * Whether the key's words are printed in a row in `words`, or inside a compressed group after the names: years, each
 * perhaps with a letter, and bare letters for the year before ("Li et al., 2024a,b, 2025"; "OpenAI, 2024, 2026").
 */
export function citedInText(key: string[], words: string[]): boolean {
  if (key.length === 0) return false;
  const last = key[key.length - 1] as string;
  const lead = key.slice(0, -1);
  const year = /^[0-9]{4}[a-z]?$/.test(last);
  for (let i = 0; i + lead.length <= words.length; i++) {
    if (!lead.every((w, k) => words[i + k] === w)) continue;
    const j = i + lead.length;
    if (words[j] === last) return true;
    if (!year) continue;
    let base: string | null = null;
    for (let k = j; k < Math.min(words.length, j + 8); k++) {
      const w = words[k] as string;
      const y = /^([0-9]{4})([a-z]?)$/.exec(w);
      if (y) {
        base = y[1] as string;
        if (w === last) return true;
      } else if (/^[a-z]$/.test(w) && base !== null) {
        if (`${base}${w}` === last) return true;
      } else break;
    }
  }
  return false;
}

/** Problems with the citation keys of the reference list: one list, since numbered keys are read as a sequence. */
function citeProblems(values: Array<{ v: SlotValue; line: number }>, c: SlotContext): string[] {
  if (values.length === 0) return [];
  if (!c.references) return [`${values.length} keys, and the truth lists no references`];
  if (c.references.numbered) {
    const want = Array.from({ length: c.references.count }, (_, i) => String(i + 1));
    const have = values.map((x) => x.v.value);
    const first = want.findIndex((w, i) => have[i] !== w);
    if (have.length === want.length && first < 0) return [];
    if (first < 0) return [`keys 1 to ${have.length}, the PDF numbers ${want.length} references`];
    return [`key ${first + 1} reads "${have[first] ?? "(none)"}" at L${values[first]?.line ?? values[values.length - 1]?.line}; numbered keys read 1 to ${want.length} in order`];
  }
  const count = values.length === c.references.count ? [] : [`${values.length} keys, the PDF lists ${c.references.count} references`];
  return [...count, ...values.filter((x) => !citedInText(hyphenTokens(x.v.value), c.running)).map((x) => `L${x.line} "${x.v.value}" is not printed in the running text`)];
}

// ---------------------------------------------------------------- what the truth says paper.md holds

type Placed = { v: SlotValue; scope: Scope; line: number; row: SlotValue[] };

/**
 * For one slot type, what the truth says paper.md must hold: `each` lists the things the truth has (a figure, the
 * submission date) with those paper.md gives no slot for; `none` says the truth has none; `uncovered` says the truth
 * doesn't record the fact, so an absent slot isn't checked.
 */
type Expected = { kind: "each"; what: string[]; missing: string[]; held?: string } | { kind: "none"; why: string } | { kind: "uncovered"; why: string };

const UNCOVERED_GLYPHS = "the truth records neither the lines whose glyphs map to no character nor images printed without a caption";
const UNCOVERED_PLOTS = "the truth doesn't record which figures are drawn from pgfplots data";
const UNCOVERED_SPANS = "the truth records the header labels that span columns, which the header paths carry, and not a body value covering several columns";

/** One expected thing, present when `has` holds. */
const each = (things: Array<[string, boolean]>): Extract<Expected, { kind: "each" }> => ({ kind: "each", what: things.map(([w]) => w), missing: things.filter(([, h]) => !h).map(([w]) => w) });
const one = (what: string, values: Placed[]): Expected => each([[what, values.length > 0]]);
const inScope = (x: Placed, kind: "figure" | "table", n: string): boolean => x.scope?.kind === kind && x.scope.number === n;
const figureNumbers = (c: SlotContext): string[] => c.text.figures.map((f) => f.number ?? f.label.replace(/^Figure\s+/, ""));
const tableNumber = (label: string): string => label.replace(/^Table\s+/, "");

/** An equation head's numbers: "Eq. (2) to (5)" covers 2 to 5 when both are integers, else only its two numbers. */
function equationCovers(reading: Reading, n: string): boolean {
  return reading.segments.some((s) => {
    const first = s.slots.find((v) => v.type === "equation-number" && v.name === "first")?.value;
    if (first === undefined) return false;
    const last = s.slots.find((v) => v.type === "equation-number" && v.name === "last")?.value ?? first;
    if (n === first || n === last) return true;
    const [a, b, k] = [first, last, n].map((x) => (/^[0-9]+$/.test(x) ? Number(x) : NaN));
    return !Number.isNaN(a) && !Number.isNaN(b) && !Number.isNaN(k) && (a as number) <= (k as number) && (k as number) <= (b as number);
  });
}

/** The truth fact behind each slot family item, and whether paper.md holds it. */
function expected(type: SlotType, mine: Placed[], all: Placed[], reading: Reading, c: SlotContext): Expected {
  const a = c.arxiv;
  const noRecord: Expected = { kind: "uncovered", why: "the truth has no arXiv record for the paper" };
  switch (type) {
    case "pages":
      return one(`its ${c.pages} pages (the header always gives them)`, mine);
    case "authors":
      return a && a.authors.length > 0 ? one(`its ${a.authors.length} authors`, mine) : noRecord;
    case "arxiv-id":
      return a ? one(`its arXiv id ${a.id}`, mine) : { kind: "none", why: "the truth has no arXiv record" };
    case "source-file":
      return a ? { kind: "none", why: "the paper has an arXiv record, which the header names instead" } : { kind: "uncovered", why: "the truth doesn't record the input file's name" };
    case "submitted":
      return !a ? noRecord : a.submitted ? one(`its submission date ${a.submitted}`, mine) : { kind: "none", why: "arXiv gives no submission date" };
    case "updated":
      return !a ? noRecord : a.updated ? one(`its update date ${a.updated}`, mine) : { kind: "none", why: "arXiv lists no update" };
    case "categories":
      return !a ? noRecord : a.categories.length > 0 ? one(`its arXiv categories ${a.categories.join(", ")}`, mine) : { kind: "none", why: "arXiv lists no category" };
    case "licence":
      return !a ? noRecord : a.licence ? one(`its licence <${a.licence}>`, mine) : { kind: "none", why: "arXiv lists no licence" };
    case "arxiv-comment":
      return !a ? noRecord : a.comment ? one("its arXiv comment", mine) : { kind: "none", why: "arXiv lists no comment" };
    case "arxiv-title":
      return { kind: "uncovered", why: "the truth records the arXiv title, not whether the printed title differs from it" };
    case "page":
    case "page-list":
      return { kind: "uncovered", why: UNCOVERED_GLYPHS };
    case "bundle-path":
    case "bundle-paths":
      return { kind: "uncovered", why: "the truth records no bundle files" };
    case "figure-phrase":
    case "plot-header":
    case "plot-value":
      return { kind: "uncovered", why: UNCOVERED_PLOTS };
    case "cell":
    case "column":
    case "column-number":
      return { kind: "uncovered", why: UNCOVERED_SPANS };
    case "figure-number": {
      const ns = figureNumbers(c);
      return ns.length === 0 ? { kind: "none", why: "the PDF prints no numbered figure" } : each(ns.map((n) => [`Figure ${n}`, mine.some((x) => x.v.value === n)]));
    }
    case "figure-page": {
      const ns = figureNumbers(c);
      return ns.length === 0 ? { kind: "none", why: "the PDF prints no numbered figure" } : each(ns.map((n) => [`Figure ${n}`, mine.some((x) => inScope(x, "figure", n))]));
    }
    case "figure-label": {
      // the TeX route's image block (figure-label-tex) names the figure's files instead of its printed label
      const ns = figureNumbers(c);
      const tex = (n: string) => reading.segments.some((s) => s.form === "figure-label-tex" && s.scope?.kind === "figure" && s.scope.number === n);
      if (ns.length === 0) return { kind: "none", why: "the PDF prints no numbered figure" };
      return { ...each(ns.map((n) => [`Figure ${n}`, mine.some((x) => inScope(x, "figure", n)) || tex(n)])), held: "its image block in the TeX form, which names the figure's files instead of its printed label" };
    }
    case "table-number": {
      const ns = c.grids.map((g) => tableNumber(g.label));
      return ns.length === 0 ? { kind: "none", why: "the PDF prints no numbered table" } : each(ns.map((n) => [`Table ${n}`, mine.some((x) => x.v.value === n)]));
    }
    case "table-label": {
      const ns = c.grids.map((g) => tableNumber(g.label));
      return ns.length === 0 ? { kind: "none", why: "the PDF prints no numbered table" } : each(ns.map((n) => [`Table ${n}`, mine.some((x) => inScope(x, "table", n))]));
    }
    case "table-page": {
      const ns = c.grids.filter((g) => g.pages.length > 1).map((g) => tableNumber(g.label));
      return ns.length === 0 ? { kind: "none", why: "the PDF prints no table across pages" } : each(ns.map((n) => [`Table ${n}`, mine.some((x) => inScope(x, "table", n))]));
    }
    case "equation-number": {
      const ns = c.text.equation_numbers.map((e) => e.number);
      return ns.length === 0 ? { kind: "none", why: "the PDF numbers no equation" } : each(ns.map((n) => [`(${n})`, equationCovers(reading, n)]));
    }
    case "cite-label":
      return c.references && c.references.count > 0 ? one(`its list of ${c.references.count} references`, mine) : { kind: "none", why: "the PDF prints no reference list" };
    default:
      void all;
      throw new Error(`slot type "${type}" has no expectation`);
  }
}

/** A list of things for a reason, the first `n` named. */
const listed = (xs: string[], n = 6): string => `${xs.slice(0, n).join(", ")}${xs.length > n ? `, and ${xs.length - n} more` : ""}`;

/**
 * The slot family: one verdict per checked slot type, every value of that type in paper.md's declared blocks, and
 * every thing the truth says paper.md holds a slot for (a figure's head, the header's submission date). An item with
 * no slot passes only when the truth has none, or doesn't record the fact (said in the reason). Types read as paper
 * text and types whose pattern is the check give none; bundle paths are checked only with a bundle.
 */
export function checkSlots(reading: Reading, c: SlotContext): Verdict[] {
  const values: Placed[] = [];
  for (const s of reading.segments) {
    const rows = new Map<number | undefined, SlotValue[]>();
    for (const v of s.slots) rows.set(v.item, [...(rows.get(v.item) ?? []), v]);
    for (const v of s.slots) values.push({ v, scope: s.scope, line: s.block.start + 1, row: rows.get(v.item) as SlotValue[] });
  }
  const out: Verdict[] = [];
  for (const type of slotFamilyItems(c.dir !== null)) {
    const mine = values.filter((x) => x.v.type === type);
    const bad =
      type === "cite-label"
        ? citeProblems(mine, c)
        : mine.flatMap((x) => {
            const why = (SLOT_CHECKS as Record<string, Check>)[type]?.(x.v, x.scope, c, x.row) ?? null;
            return why === null ? [] : [`L${x.line} ${x.v.name}: ${why}`];
          });
    const want = expected(type, mine, values, reading, c);
    const missing = want.kind === "each" ? want.missing : [];
    const parts = [
      ...(bad.length > 0 ? [`${bad.length} of ${mine.length} wrong: ${bad.slice(0, 4).join("; ")}${bad.length > 4 ? `; and ${bad.length - 4} more` : ""}`] : []),
      ...(missing.length > 0 && want.kind === "each"
        ? [`expected block missing: ${missing.length === want.what.length && want.what.length === 1 ? `the truth has ${missing[0]}` : `${missing.length} of ${want.what.length} with no slot (${listed(missing)})`}`]
        : []),
    ];
    const none =
      want.kind === "none"
        ? `none in paper.md, and ${want.why}`
        : want.kind === "uncovered"
          ? `none in paper.md; not covered: ${want.why}`
          : `none in paper.md; each of the ${want.what.length} has ${want.held ?? "its slot"}`;
    out.push(
      parts.length > 0
        ? { family: "slot", item: type, pass: false, reason: parts.join("; ") }
        : { family: "slot", item: type, pass: true, reason: mine.length === 0 ? none : `all ${mine.length} read as the truth says` },
    );
  }
  return out;
}

/** The slot family's items, in SLOT_TYPES order: every type with a check, the bundle-path types only with a bundle. */
export function slotFamilyItems(withBundle: boolean): SlotType[] {
  return SLOT_TYPES.filter((t) => !READ_BY_FAMILY.includes(t) && !PATTERN_ONLY.includes(t) && (withBundle || !BUNDLE_TYPES.includes(t)));
}

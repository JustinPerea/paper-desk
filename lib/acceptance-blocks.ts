/**
 * paper.md cut into its Markdown blocks, the way CommonMark reads them, as far as the acceptance checks need: which
 * lines are code (fenced or indented, at any depth of quote and list item), which are a heading, a pipe table or a
 * paragraph, and where each block starts. Emphasis pairs only inside one paragraph, heading or table cell, and never in
 * code, so the hyphen family reads "**eval**uation" as "evaluation" in prose and leaves `x**2` alone in a code block.
 *
 * Containers: a quote ("> ", up to three spaces before it) and a list item ("- ", "1. "; its content column is where
 * the text after the marker starts). A line stays in a container while it carries the quote marker or is indented to
 * the item's content column, or while it is a blank line inside an item that holds a block already, or continues a
 * paragraph lazily. Inside a container, a fence may be indented up to three columns past the content column, and four
 * columns past it begin an indented code block unless a paragraph is open (an indented line can't interrupt a paragraph).
 * A list item can interrupt a paragraph only when it has text and, if ordered, starts at 1 ("foo\n2019. bar" is one
 * paragraph). Tabs count to the next multiple of four columns, after a marker too ("-\tx", "1.\tx").
 *
 * Not modelled, because no check depends on them: HTML blocks, setext headings (the underline is read as a thematic
 * break, which ends the paragraph either way) and link reference definitions.
 */

export type BlockKind = "paragraph" | "heading" | "code" | "table";

export interface MdBlock {
  kind: BlockKind;
  /** 0-based line of paper.md where the block starts. */
  start: number;
  /** The block's lines as paper.md writes them, quote markers and list markers included. */
  lines: string[];
  /** The same lines with the container prefixes removed; the first line of a list item without its marker. */
  content: string[];
  /** How many quotes and list items the block sits in. */
  quotes: number;
  items: number;
  /** The block is the first of a list item (its first line carried the marker). */
  itemStart: boolean;
  /** A fenced code block's info string ("text", "python"), "" for none; undefined for an indented code block. */
  info?: string;
}

/** An item is `empty` until a block opens in it: a blank line then ends it ("-\n\n  text" leaves "text" outside). */
type Container = { type: "quote" } | { type: "item"; col: number; empty: boolean };

/** Every tab expanded to the next multiple of four columns, counted from the start of the line, so a tab after a quote
 * or list marker counts the columns it fills there. */
function expandTabs(line: string): string {
  if (!line.includes("\t")) return line;
  let out = "";
  for (const c of line) out += c === "\t" ? " ".repeat(4 - (out.length % 4)) : c;
  return out;
}

const indentOf = (s: string): number => (/^ */.exec(s)?.[0].length ?? 0);
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const THEMATIC = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +|$)/;
const TABLE = /^\s*\|/;
const DELIMITER_CELL = /^ *:?-+:? *$/;

/** A pipe-table row's cells: the outer pipes off, split at every pipe not escaped. */
export function rowCells(row: string): string[] {
  let r = row.trim();
  if (r.startsWith("|")) r = r.slice(1);
  if (r.endsWith("|") && !r.endsWith("\\|")) r = r.slice(0, -1);
  return r.split(/(?<!\\)\|/);
}

/**
 * Whether a row and the row under it open a pipe table, as GFM reads one: the row under it is a delimiter row (every
 * cell hyphens, with a colon at either end or none) with as many cells as the header. A line that only starts with a
 * pipe ("|-- docs/" in a directory listing) is text.
 */
export function opensTable(header: string, under: string | null): boolean {
  if (!TABLE.test(header) || under === null || indentOf(under) >= 4 || !under.includes("-")) return false;
  const d = rowCells(under);
  return d.every((c) => DELIMITER_CELL.test(c)) && d.length === rowCells(header).length;
}

/** Whether a line (after its containers) starts a block of its own, so it can't continue a paragraph lazily. */
function startsBlock(rest: string, under: string | null): boolean {
  return rest.trim() === "" || FENCE.test(rest) || HEADING.test(rest) || THEMATIC.test(rest) || QUOTE.test(rest) || ITEM.test(rest) || opensTable(rest, under);
}

export function mdBlocks(md: string): MdBlock[] {
  const out: MdBlock[] = [];
  const stack: Container[] = [];
  let leaf: MdBlock | null = null;
  /** For a fenced block: its fence and the container depth it belongs to. */
  let fence: { ch: string; len: number; depth: number } | null = null;
  let indented = false;
  let pendingItem = false;

  const close = (): void => {
    if (leaf !== null) out.push(leaf);
    leaf = null;
    fence = null;
    indented = false;
  };
  const filled = (): void => {
    for (const c of stack) if (c.type === "item") c.empty = false;
  };
  const open = (kind: BlockKind, n: number, line: string, content: string, info?: string): void => {
    close();
    filled();
    const quotes = stack.filter((c) => c.type === "quote").length;
    leaf = { kind, start: n, lines: [line], content: [content], quotes, items: stack.length - quotes, itemStart: pendingItem };
    if (info !== undefined) leaf.info = info;
    pendingItem = false;
  };
  const add = (line: string, content: string): void => {
    (leaf as MdBlock).lines.push(line);
    (leaf as MdBlock).content.push(content);
  };

  const all = md.split("\n");
  /** Line n+1 with the first `depth` open containers taken off, or null when it doesn't continue them. */
  const under = (n: number, depth: number): string | null => {
    const next = all[n + 1];
    if (next === undefined) return null;
    let r = expandTabs(next);
    for (const c of stack.slice(0, depth)) {
      if (c.type === "quote") {
        const m = QUOTE.exec(r);
        if (!m) return null;
        r = r.slice(m[0].length);
      } else if (indentOf(r) >= c.col) r = r.slice(c.col);
      else return null;
    }
    return r;
  };
  all.forEach((line, n) => {
    // 1. the open containers this line continues
    let rest = expandTabs(line);
    let matched = 0;
    for (const c of stack) {
      if (c.type === "quote") {
        const m = QUOTE.exec(rest);
        if (!m) break;
        rest = rest.slice(m[0].length);
      } else if (rest.trim() === "") {
        if (c.empty) break;
        rest = "";
      } else if (indentOf(rest) >= c.col) {
        rest = rest.slice(c.col);
      } else break;
      matched++;
    }
    const inFence = fence !== null && matched === stack.length && fence.depth === stack.length;
    if (matched < stack.length) {
      const lazy = leaf !== null && (leaf as MdBlock).kind === "paragraph" && fence === null && !startsBlock(rest, under(n, matched));
      if (lazy) {
        add(line, rest.trimStart());
        return;
      }
      close();
      stack.length = matched;
      // an item closed before a block opened in it gives the next block nothing to start
      pendingItem = false;
    }
    // 2. a fenced block in this container goes on until its closing fence
    if (inFence) {
      const m = FENCE.exec(rest);
      const f = fence as { ch: string; len: number; depth: number };
      add(line, rest);
      if (m && (m[1] as string)[0] === f.ch && (m[1] as string).length >= f.len && (m[2] as string).trim() === "") close();
      return;
    }
    // 3. new containers: quotes and list items, nested on one line ("- > a")
    for (;;) {
      if (indentOf(rest) >= 4) break;
      const q = QUOTE.exec(rest);
      if (q) {
        close();
        filled();
        stack.push({ type: "quote" });
        rest = rest.slice(q[0].length);
        continue;
      }
      if (THEMATIC.test(rest)) break;
      const it = ITEM.exec(rest);
      const marker = (it?.[2] ?? "") as string;
      const blank = it !== null && rest.slice(it[0].length).trim() === "";
      // an open paragraph here would take the line as its next line: an item without text, or ordered from any number but
      // 1, can't interrupt it
      const continues = leaf !== null && (leaf as MdBlock).kind === "paragraph" && (blank || (/^\d/.test(marker) && parseInt(marker, 10) !== 1));
      if (it && !continues) {
        close();
        filled();
        const spaces = blank ? 0 : (it[3] as string).length;
        const width = (it[1] as string).length + marker.length + (spaces >= 5 || spaces === 0 ? 1 : spaces);
        stack.push({ type: "item", col: width, empty: true });
        rest = rest.slice(Math.min(rest.length, width));
        pendingItem = true;
        continue;
      }
      break;
    }
    // 4. the leaf block
    if (rest.trim() === "") {
      close();
      return;
    }
    if (indented && indentOf(rest) >= 4) {
      add(line, rest.slice(4));
      return;
    }
    if (indentOf(rest) >= 4 && !(leaf !== null && (leaf as MdBlock).kind === "paragraph")) {
      open("code", n, line, rest.slice(4));
      indented = true;
      return;
    }
    const f = FENCE.exec(rest);
    if (f && !((f[1] as string)[0] === "`" && (f[2] as string).includes("`"))) {
      open("code", n, line, rest, (f[2] as string).trim().split(/\s+/)[0] ?? "");
      fence = { ch: (f[1] as string)[0] as string, len: (f[1] as string).length, depth: stack.length };
      return;
    }
    if (HEADING.test(rest)) {
      open("heading", n, line, rest.trim());
      close();
      return;
    }
    if (THEMATIC.test(rest)) {
      close();
      return;
    }
    if (leaf !== null && (leaf as MdBlock).kind === "table" && TABLE.test(rest)) {
      add(line, rest);
      return;
    }
    if (opensTable(rest, under(n, stack.length))) {
      open("table", n, line, rest);
      return;
    }
    if (leaf !== null && (leaf as MdBlock).kind === "paragraph" && !pendingItem) add(line, rest.trimStart());
    else open("paragraph", n, line, rest.trimStart());
  });
  close();
  return out;
}

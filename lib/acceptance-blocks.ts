/**
 * paper.md cut into its Markdown blocks, the way CommonMark reads them, as far as the acceptance checks need: which
 * lines are code (fenced or indented, at any depth of quote and list item), which are a heading, a pipe table or a
 * paragraph, and where each block starts. Emphasis pairs only inside one paragraph, heading or table cell, and never in
 * code, so the hyphen family reads "**eval**uation" as "evaluation" in prose and leaves `x**2` alone in a code block.
 *
 * Containers: a quote ("> ", up to three spaces before it) and a list item ("- ", "1. "; its content column is where
 * the text after the marker starts). A line stays in a container while it carries the quote marker or is indented to
 * the item's content column, or while it is a blank line inside an item, or continues a paragraph lazily. Inside a
 * container, a fence may be indented up to three columns past the content column, and four columns past it begin an
 * indented code block unless a paragraph is open (an indented line can't interrupt a paragraph).
 *
 * Not modelled, because no check depends on them: HTML blocks, setext headings (the underline is read as a thematic
 * break, which ends the paragraph either way), link reference definitions, and a list item that opens with a blank line.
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

type Container = { type: "quote" } | { type: "item"; col: number };

/** Leading tabs expanded to the next multiple of four columns. */
function expandTabs(line: string): string {
  const lead = /^[ \t]*/.exec(line)?.[0] ?? "";
  if (!lead.includes("\t")) return line;
  let col = 0;
  for (const c of lead) col = c === "\t" ? col + 4 - (col % 4) : col + 1;
  return " ".repeat(col) + line.slice(lead.length);
}

const indentOf = (s: string): number => (/^ */.exec(s)?.[0].length ?? 0);
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const THEMATIC = /^ {0,3}([-*_])(?: *\1){2,} *$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +|$)/;
const TABLE = /^\s*\|/;

/** Whether a line (after its containers) starts a block of its own, so it can't continue a paragraph lazily. */
function startsBlock(rest: string): boolean {
  return rest.trim() === "" || FENCE.test(rest) || HEADING.test(rest) || THEMATIC.test(rest) || QUOTE.test(rest) || ITEM.test(rest) || TABLE.test(rest);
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
  const open = (kind: BlockKind, n: number, line: string, content: string, info?: string): void => {
    close();
    const quotes = stack.filter((c) => c.type === "quote").length;
    leaf = { kind, start: n, lines: [line], content: [content], quotes, items: stack.length - quotes, itemStart: pendingItem };
    if (info !== undefined) leaf.info = info;
    pendingItem = false;
  };
  const add = (line: string, content: string): void => {
    (leaf as MdBlock).lines.push(line);
    (leaf as MdBlock).content.push(content);
  };

  md.split("\n").forEach((raw, n) => {
    const line = expandTabs(raw);
    // 1. the open containers this line continues
    let rest = line;
    let matched = 0;
    for (const c of stack) {
      if (c.type === "quote") {
        const m = QUOTE.exec(rest);
        if (!m) break;
        rest = expandTabs(rest.slice(m[0].length));
      } else if (rest.trim() === "") {
        rest = "";
      } else if (indentOf(rest) >= c.col) {
        rest = rest.slice(c.col);
      } else break;
      matched++;
    }
    const inFence = fence !== null && matched === stack.length && fence.depth === stack.length;
    if (matched < stack.length) {
      const lazy = leaf !== null && (leaf as MdBlock).kind === "paragraph" && fence === null && !startsBlock(rest);
      if (lazy) {
        add(line, rest.trimStart());
        return;
      }
      close();
      stack.length = matched;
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
        stack.push({ type: "quote" });
        rest = expandTabs(rest.slice(q[0].length));
        continue;
      }
      if (THEMATIC.test(rest)) break;
      const it = ITEM.exec(rest);
      // an empty item or an ordered item other than 1 can't interrupt a paragraph; neither matters here, so any marker opens
      if (it && !(it[3] === "" && leaf !== null && (leaf as MdBlock).kind === "paragraph")) {
        close();
        const spaces = (it[3] as string).length;
        const width = (it[1] as string).length + (it[2] as string).length + (spaces >= 5 || spaces === 0 ? 1 : spaces);
        stack.push({ type: "item", col: width });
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
    if (TABLE.test(rest)) {
      if (leaf !== null && (leaf as MdBlock).kind === "table") add(line, rest);
      else open("table", n, line, rest);
      return;
    }
    if (leaf !== null && (leaf as MdBlock).kind === "paragraph" && !pendingItem) add(line, rest.trimStart());
    else open("paragraph", n, line, rest.trimStart());
  });
  close();
  return out;
}

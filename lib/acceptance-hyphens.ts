/**
 * The `hyphen` family: every line-end hyphen in the PDF's text layer, graded at its own place in paper.md.
 *
 * The truth is ground-truth/hyphens/<id>.json (`HyphenTruth`): every hyphen that ends a line of the PDF, either as an
 * entry or as an exclusion (a hyphen inside a table cell, which table-cells grades), with `found` equal to their sum.
 * Each entry says what the PDF prints there: a word broken at the line end (`split`, "re-/view" is "review"), a
 * compound whose own hyphen falls at the line end (`compound`, "multi-/hop" is "multi-hop") or a suspended hyphen
 * (`suspended`, "pre-/ and post-" keeps "pre-" followed by a space).
 *
 * An entry is read at its anchor: the tokens either side of the word in its context (one each side by default,
 * `anchor: [before, after]` otherwise). It passes when paper.md holds the printed form between them, holds none of the
 * other forms (the hyphen kept, dropped, left before a space, or a space in its place) between them, and, for a word
 * that isn't suspended, never leaves its first half ending in a hyphen right after the token before (the continuation
 * gone elsewhere: a figure or a running head spliced in). The truth builder checks each anchor against the PDF's own
 * text: none of those broken forms occurs at it anywhere in the PDF.
 *
 * paper.md must also print the anchored form as often as the PDF's running text does (`repeats`, less the `uncounted`
 * occurrences in a figure's picture or across table cells), so a word lost at the break can't hide behind the same
 * words printed elsewhere. Entries that share an anchored form ("Accessed 2026-10-06" after three references) don't
 * vouch for each other: of k breaks at a form the PDF prints n times, the i-th needs it n - k + i times.
 *
 * An entry with no anchor tokens (math on both sides) can fail the count but never pass: it fails as "unchecked", since
 * no count of a bare word shows that word printed at this break.
 */
import { mdBlocks } from "./acceptance-blocks.ts";
import { unescapeMarkdown, unwrapEmphasis } from "./acceptance-tables.ts";
import { clip } from "./acceptance-clip.ts";

interface Verdict {
  family: string;
  item: string;
  pass: boolean;
  reason: string;
}

export type HyphenKind = "split" | "compound" | "suspended";

export interface HyphenEntry {
  page: number;
  /** The PDF's text at the break, "-/" where the line ends: "re-/view". */
  printed: string;
  /** The word as the PDF means it: "review", "multi-hop", or "pre-" for a suspended hyphen. */
  word: string;
  kind: HyphenKind;
  /** What settled the kind: the HTML at the same place, the same word unbroken elsewhere in the PDF, a dictionary, a reader. */
  tier: "html" | "pdf" | "dictionary" | "reader";
  /** Up to four words either side, from the hyphen's text block and its continuation's, with `printed` once. */
  context: string;
  /** Context tokens the check reads before and after the word; [1, 1] when absent. */
  anchor?: [number, number];
  /**
   * Where math stands on both sides of the word, so the anchor is [0, 0], it reaches past the math: `before` and
   * `after` are the check tokens of the nearest plain words, and `between` the [least, most] tokens paper.md may write
   * between each and the word: the PDF's math tokens, up to REACH_EXTRA more, and never fewer.
   */
  reach?: Reach;
  /** How often the anchored form occurs in the PDF's own text (at least once: here). */
  repeats: number;
  /**
   * Occurrences among `repeats` that paper.md need not print as running words: across the cells of a table (a bundle
   * may lay the table out otherwise) or in a figure's picture. paper.md must print the form the other times.
   */
  uncounted?: Array<{ page: number; why: string }>;
  /** The word unbroken elsewhere in the PDF: how often joined, how often with its hyphen. */
  elsewhere: { joined: number; hyphenated: number };
  /** For the html tier, the anchored words the HTML holds. */
  evidence?: string;
  /** A judgment the reader made, or a note on the anchor. */
  flags?: string[];
}

export interface Reach {
  before: string;
  after: string;
  between: [[number, number], [number, number]];
}

export interface HyphenTruth {
  id: string;
  /** Every line-end hyphen in the text layer: entries plus exclusions. */
  found: number;
  entries: HyphenEntry[];
  excluded: Array<{ page: number; printed: string; why: string }>;
}

const KINDS: readonly HyphenKind[] = ["split", "compound", "suspended"];
const TIERS = ["html", "pdf", "dictionary", "reader"] as const;

/** The forms a broken word can take in paper.md, by name. */
const FORMS = {
  split: (a: string, b: string): string => a + b,
  compound: (a: string, b: string): string => `${a}-${b}`,
  suspended: (a: string, b: string): string => `${a}- ${b}`,
  spaced: (a: string, b: string): string => `${a} ${b}`,
} as const;
type FormName = keyof typeof FORMS;

/** What paper.md did when it holds another form than the PDF's, by the PDF's kind and the form found. */
const BROKEN: Record<HyphenKind, Partial<Record<FormName, string>>> = {
  split: { compound: "the hyphen kept", suspended: "left broken before a space", spaced: "a space where the PDF breaks the line" },
  compound: { split: "the hyphen dropped", suspended: "left broken before a space", spaced: "a space where the PDF has a hyphen" },
  suspended: { split: "the hyphen and the space after it dropped", compound: "joined to the next word", spaced: "the hyphen dropped" },
};

// A letter or digit with the combining marks after it, which print over it as one letter ("q̄" is one letter, as "ḡ"
// is): NFKC composes most of them, and where Unicode has no precomposed letter the mark stays and must not split the word.
const HYPHEN_TOKEN = /(?:[\p{L}\p{N}]\p{M}*)+(?:-(?:[\p{L}\p{N}]\p{M}*)+)*(?:-(?=\s|$))?/gu;

/**
 * One glyph the text layer gives at a second code point, read as the letter it prints, and nothing else: ∆ U+2206 as Δ U+0394. A font's glyph named "Delta" is the Greek capital, and the Adobe
 * Glyph List maps that name to U+2206 (glyphlist.txt line 151; the letter is "Deltagreek", line 152). The truth's
 * builder folds the same (LETTER_FOLD in ground-truth/hyphens/build.py, which gives the evidence); NFKC already folds
 * the list's other two such names, Omega U+2126 and mu U+00B5.
 */
export const foldLetters = (s: string): string => s.replace(/\u2206/g, "\u0394");

/**
 * A hat is one mark however the text writes it: "ˆz" (U+02C6 before its letter, as the registry's hat form reads and
 * as a text layer gives TeX's \hat), z with a combining circumflex U+0302, and ẑ U+1E91 all read as ẑ (NFC), and never
 * as z. A hat over a group ("ˆPr", the registry's widehat form) sits on its first letter. A letter is category L other
 * than a modifier letter (Lm, as ˆ itself is). The truth's builders read the same (`hats` in
 * ground-truth/text/math_alphabets.py), and a test holds the two equal.
 */
export const hats = (s: string): string => s.replace(/\u02C6((?!\p{Lm})\p{L}\p{M}*)/gu, "$1\u0302").normalize("NFC");

/**
 * NFKC, a hat read as its letter's (hats), ∆ read as Δ (foldLetters), the Unicode hyphens U+2010 and U+2011 as "-", soft hyphens dropped, lower-cased, split on letter and digit runs
 * (each letter with its combining marks) joined by single hyphens. A hyphen before a space or the end stays on its token, so "re- view" reads ["re-", "view"]
 * and "re-view" ["re-view"].
 */
export function hyphenTokens(s: string): string[] {
  return foldLetters(hats(s.normalize("NFKC"))).replace(/[\u2010\u2011]/g, "-").replace(/\u00AD/g, "").toLowerCase().match(HYPHEN_TOKEN) ?? [];
}

/**
 * Emphasis unwrapped where CommonMark pairs it: within a paragraph, a heading or one cell of a pipe table, never across
 * them, and never in a code block, fenced or indented, at any depth of quote and list item. So "**eval**uation" reads
 * "evaluation" and "MATH-*500*" "MATH-500", while `x**2` in code keeps its stars.
 */
export function unwrapBlocks(md: string): string {
  const lines = md.split("\n");
  for (const b of mdBlocks(md)) {
    if (b.kind === "code") continue;
    const done = b.kind === "table"
      ? b.lines.map((l) => l.split(/(?<!\\)\|/).map(unwrapEmphasis).join("|"))
      : unwrapEmphasis(b.lines.join("\n")).split("\n");
    lines.splice(b.start, done.length, ...done);
  }
  return lines.join("\n");
}

/** paper.md as it reads: link destinations dropped, paired emphasis unwrapped, backslash escapes undone. */
export function renderedText(md: string): string {
  return unescapeMarkdown(unwrapBlocks(md.replace(/\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+"[^"]*")?\)/g, "]")));
}

const times = (n: number): string => (n === 1 ? "once" : `${n} times`);
const quote = (s: string): string => JSON.stringify(clip(s, 80));
const isInt = (v: unknown, min: number): v is number => Number.isInteger(v) && (v as number) >= min;
const halves = (printed: string): [string, string] => printed.split("-/") as [string, string];

/** The word an entry's kind makes of its printed halves. */
export function hyphenWord(kind: HyphenKind, printed: string): string {
  const [a, b] = halves(printed);
  return kind === "split" ? a + b : kind === "compound" ? `${a}-${b}` : `${a}-`;
}

/** The anchor tokens of an entry: `before` ends where the printed word starts, `after` starts where it ends. */
export function anchorTokens(e: Pick<HyphenEntry, "context" | "printed" | "anchor">): { before: string[]; after: string[] } {
  const at = e.context.indexOf(e.printed);
  const [nb, na] = e.anchor ?? [1, 1];
  const bt = hyphenTokens(e.context.slice(0, at));
  return { before: nb > 0 ? bt.slice(bt.length - nb) : [], after: hyphenTokens(e.context.slice(at + e.printed.length)).slice(0, na) };
}

/**
 * How many tokens more than the PDF's math a reach lets paper.md write between the word and each plain word: one, for
 * the TeX route's "s_k" where the PDF prints "sk". The builder's REACH_EXTRA, which a test holds equal to this.
 */
export const REACH_EXTRA = 1;

function entryProblem(e: Record<string, unknown>, pages: number | null): string | null {
  if (!isInt(e.page, 1)) return "page is not a page number";
  if (pages !== null && (e.page as number) > pages) return `page ${e.page as number} is past the PDF's ${pages}`;
  const printed = e.printed;
  if (typeof printed !== "string" || printed.split("-/").length !== 2 || !/[\p{L}\p{N}]-\/[\p{L}\p{N}]/u.test(printed)) {
    return "printed needs one line end, written \"-/\" between a letter or digit and the next";
  }
  const context = e.context;
  if (typeof context !== "string") return "no context";
  const at = context.indexOf(printed);
  if (at < 0 || context.indexOf(printed, at + 1) >= 0) return `the context holds ${quote(printed)} ${at < 0 ? "nowhere" : "more than once"}`;
  if (/[\p{L}\p{N}]$/u.test(context.slice(0, at)) || /^[\p{L}\p{N}]/u.test(context.slice(at + printed.length))) {
    return "the printed word runs into the context's next word";
  }
  if (!KINDS.includes(e.kind as HyphenKind)) return `kind ${JSON.stringify(e.kind)} is none of ${KINDS.join(", ")}`;
  const kind = e.kind as HyphenKind;
  if (e.word !== hyphenWord(kind, printed)) return `word ${JSON.stringify(e.word)}, its kind makes ${JSON.stringify(hyphenWord(kind, printed))}`;
  if (!TIERS.includes(e.tier as (typeof TIERS)[number])) return `tier ${JSON.stringify(e.tier)} is none of ${TIERS.join(", ")}`;
  const flags = e.flags;
  if (flags !== undefined && !(Array.isArray(flags) && flags.length > 0 && flags.every((f) => typeof f === "string" && f !== ""))) {
    return "flags, when present, are a list of notes";
  }
  const flagged = Array.isArray(flags) && flags.length > 0;
  if ((e.tier === "dictionary" || e.tier === "reader") && !flagged) return `the ${e.tier} tier needs a flag saying why`;
  const el = e.elsewhere as { joined?: unknown; hyphenated?: unknown } | undefined;
  if (typeof el !== "object" || el === null || !isInt(el.joined, 0) || !isInt(el.hyphenated, 0)) return "elsewhere needs joined and hyphenated counts";
  const joined = el.joined as number;
  const hyphenated = el.hyphenated as number;
  if (e.tier === "pdf") {
    const agrees = kind === "split" ? joined > 0 && hyphenated === 0 : kind === "compound" ? hyphenated > 0 && joined === 0 : false;
    if (!agrees) return `the pdf tier needs the word printed only ${kind === "split" ? "joined" : "hyphenated"} elsewhere (joined ${joined}, hyphenated ${hyphenated})`;
  }
  if (e.tier === "html") {
    if (typeof e.evidence !== "string" || !e.evidence.startsWith("HTML: ")) return "the html tier needs evidence: \"HTML: \" and the words the HTML holds there";
    const disagrees = (kind === "split" && hyphenated > 0 && joined === 0) || (kind === "compound" && joined > 0 && hyphenated === 0);
    if (disagrees && !flagged) return "the HTML and the PDF elsewhere disagree, which needs a flag";
  }
  const anchor = e.anchor;
  if (anchor !== undefined) {
    if (!Array.isArray(anchor) || anchor.length !== 2 || !isInt(anchor[0], 0) || !isInt(anchor[1], 0)) return "anchor is [before, after], two counts";
    if (anchor[0] === 0 && anchor[1] === 0 && !flagged) return "an anchor of no tokens needs a flag saying why";
  }
  const reach = e.reach as Record<string, unknown> | undefined;
  if (reach !== undefined) {
    if (!Array.isArray(anchor) || anchor[0] !== 0 || anchor[1] !== 0) return "reach stands only for an anchor of [0, 0]";
    const pair = (p: unknown): boolean => Array.isArray(p) && p.length === 2 && isInt(p[0], 0) && isInt(p[1], 0) && (p[0] as number) <= (p[1] as number);
    const btw = reach.between;
    if (typeof reach !== "object" || reach === null || !Array.isArray(btw) || btw.length !== 2 || !btw.every(pair)) {
      return "reach needs before, after and between: two [least, most] counts";
    }
    const sides = [
      ["before", reach.before, hyphenTokens(context.slice(0, at)).reverse()],
      ["after", reach.after, hyphenTokens(context.slice(at + printed.length))],
    ] as const;
    for (const [k, [side, tok, toks]] of sides.entries()) {
      if (typeof tok !== "string" || hyphenTokens(tok).join(" ") !== tok || !toks.includes(tok)) return `reach's ${side} is not one check token of the context ${side} the word`;
      // the math between is the context's tokens between the word and the nearest plain word; the range is exactly
      // those, up to REACH_EXTRA more, so a truth can't widen what paper.md may write there, or narrow it
      const math = toks.indexOf(tok);
      const [least, most] = btw[k] as [number, number];
      if (least !== math || most !== math + REACH_EXTRA) {
        return `reach's ${side} range is [${least}, ${most}], where the context has ${math} tokens between "${tok}" and the word, so [${math}, ${math + REACH_EXTRA}]`;
      }
    }
  }
  const [nb, na] = (anchor as [number, number] | undefined) ?? [1, 1];
  if (hyphenTokens(context.slice(0, at)).length < nb || hyphenTokens(context.slice(at + printed.length)).length < na) {
    return `the context has fewer tokens than the anchor [${nb}, ${na}] reads`;
  }
  if (!isInt(e.repeats, 1)) return "repeats is a count of at least 1";
  const un = e.uncounted;
  if (un !== undefined) {
    if (!Array.isArray(un) || un.length === 0 || !un.every((u) => typeof u === "object" && u !== null && isInt(u.page, 1) && typeof u.why === "string" && u.why !== "")) {
      return "uncounted, when present, is a list of {page, why}";
    }
    const past = pages === null ? undefined : (un as Array<{ page: number }>).find((u) => u.page > pages);
    if (past !== undefined) return `an uncounted occurrence on page ${past.page} is past the PDF's ${pages as number}`;
    if (un.length >= (e.repeats as number)) return `uncounted leaves none of the ${e.repeats as number} occurrences for paper.md, where the break itself is one`;
  }
  return null;
}

/** The tokens paper.md must print at an entry's place: its anchor and the word in the form the PDF means. */
function anchoredForm(e: HyphenEntry): string[] {
  const { before, after } = anchorTokens(e);
  const [a, b] = halves(e.printed);
  return [...before, ...hyphenTokens(FORMS[e.kind](a, b)), ...after];
}

/** An entry's anchored form as text, its reach written in ("model …2-4… subtask …0-2… and"): entries that share it share their count. */
function formKey(e: HyphenEntry): string {
  if (!e.reach) return anchoredForm(e).join(" ");
  const [[lb, hb], [la, ha]] = e.reach.between;
  return `${e.reach.before} …${lb}-${hb}… ${anchoredForm(e).join(" ")} …${la}-${ha}… ${e.reach.after}`;
}

/**
 * How often paper.md prints `form` where a reaching anchor places it: with `before` some number of tokens before it and
 * `after` some number after it that `between` allows (`after` unread when `withAfter` is false). Each occurrence of the
 * form counts once, as the truth's builder counts it.
 */
function reachCount(toks: string[], index: Map<string, number[]>, r: Reach, form: string[], withAfter = true): number {
  const [[lb, hb], [la, ha]] = r.between;
  let n = 0;
  for (const g of index.get(form[0] as string) ?? []) {
    if (!form.every((t, k) => toks[g + k] === t)) continue;
    let b = false;
    for (let d = lb; d <= hb && !b; d++) b = toks[g - 1 - d] === r.before;
    let a = !withAfter;
    for (let d = la; d <= ha && !a; d++) a = toks[g + form.length + d] === r.after;
    if (b && a) n++;
  }
  return n;
}

/** How often paper.md must print an entry's anchored form: the PDF's occurrences less the uncounted ones. */
const counted = (e: HyphenEntry): number => e.repeats - (e.uncounted?.length ?? 0);

/**
 * Problems with the complete hyphen truth, or null. `sample` is the main truth's `line_end_hyphens`, the hand-read
 * entries: the complete list must exist when the sample isn't empty, and must hold every sample entry as it is.
 * `ht` is undefined when there is no hyphens/<id>.json; a file that reads null is malformed like any other non-object.
 * `pages` is the PDF's page count from the main truth: every page the file names must be one of them. The main truth's
 * own check fails a `pages` that isn't a count, so here any other value leaves the pages unchecked.
 */
export function hyphenTruthProblem(id: unknown, sample: unknown, ht: unknown, pages?: unknown): string | null {
  const last = isInt(pages, 1) ? pages : null;
  const hasSample = Array.isArray(sample) && sample.length > 0;
  if (ht === undefined) return hasSample ? "missing: ground-truth/hyphens/<id>.json lists every line-end hyphen" : null;
  if (ht === null || typeof ht !== "object" || Array.isArray(ht)) return "not an object";
  const t = ht as Record<string, unknown>;
  if (t.id !== id) return `id ${JSON.stringify(t.id)}, the truth's is ${JSON.stringify(id)}`;
  if (!isInt(t.found, 0) || !Array.isArray(t.entries) || !Array.isArray(t.excluded)) return "needs found (a count) and entries and excluded (lists)";
  const entries = t.entries as Array<Record<string, unknown>>;
  const excluded = t.excluded as Array<Record<string, unknown>>;
  if (t.found !== entries.length + excluded.length) {
    return `found ${t.found} line-end hyphens, but lists ${entries.length} entries and ${excluded.length} exclusions`;
  }
  const problems: string[] = [];
  entries.forEach((e, i) => {
    const why = typeof e === "object" && e !== null ? entryProblem(e, last) : "not an object";
    if (why !== null) problems.push(`entry ${i + 1}${typeof e?.printed === "string" ? ` (${e.printed})` : ""}: ${why}`);
  });
  excluded.forEach((x, i) => {
    const okay = typeof x === "object" && x !== null && isInt(x.page, 1) && typeof x.printed === "string" && x.printed.split("-/").length === 2
      && typeof x.why === "string" && x.why !== "";
    if (!okay) problems.push(`exclusion ${i + 1}: needs page, printed (one "-/") and why`);
    else if (last !== null && (x.page as number) > last) problems.push(`exclusion ${i + 1}: page ${x.page as number} is past the PDF's ${last}`);
  });
  if (problems.length === 0) {
    // entries at one anchored form are breaks of the same text: they agree on its count, and it counts each of them
    const groups = new Map<string, HyphenEntry[]>();
    for (const e of entries as unknown as HyphenEntry[]) {
      const k = formKey(e);
      groups.set(k, [...(groups.get(k) ?? []), e]);
    }
    for (const [k, g] of groups) {
      const first = g[0] as HyphenEntry;
      const name = g.map((e) => `p${e.page} ${e.printed}`).join(", ");
      if (g.some((e) => e.repeats !== first.repeats || counted(e) !== counted(first))) {
        problems.push(`${name} share ${quote(k)} but not its repeats and uncounted`);
      } else if (counted(first) < g.length) {
        problems.push(`${name} break ${quote(k)} ${g.length} times, but it counts ${counted(first)}`);
      }
    }
  }
  if (Array.isArray(sample)) {
    for (const s of sample as Array<Record<string, unknown>>) {
      if (!entries.some((e) => e.page === s?.page && e.printed === s?.printed && e.word === s?.word)) {
        problems.push(`the hand-read entry p${String(s?.page)} ${JSON.stringify(s?.printed)} (${JSON.stringify(s?.word)}) is not an entry`);
      }
    }
  }
  if (problems.length === 0) return null;
  return problems.slice(0, 3).join("; ") + (problems.length > 3 ? `; and ${problems.length - 3} more` : "");
}

/** Item names: page and printed form, numbered when a page prints the same break twice ("p8 Ac-/cessed #2"). */
export function hyphenItems(entries: Array<Pick<HyphenEntry, "page" | "printed">>): string[] {
  const seen = new Map<string, number>();
  return entries.map((e) => {
    const base = `p${e.page} ${e.printed}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base} #${n}`;
  });
}

/** Positions of each token, so a sequence is counted from its first token's places only. */
function indexTokens(toks: string[]): Map<string, number[]> {
  const at = new Map<string, number[]>();
  toks.forEach((t, i) => {
    const l = at.get(t);
    if (l) l.push(i);
    else at.set(t, [i]);
  });
  return at;
}

function countSeq(toks: string[], index: Map<string, number[]>, needle: string[]): number {
  if (needle.length === 0) return 0;
  let n = 0;
  for (const i of index.get(needle[0] as string) ?? []) {
    let k = 1;
    while (k < needle.length && toks[i + k] === needle[k]) k++;
    if (k === needle.length) n++;
  }
  return n;
}

/** One verdict per entry of the complete truth; none when there is no truth (the truth check owns that case). */
export function checkHyphenTruth(ht: HyphenTruth | null | undefined, paper: string | null, paperErr: string | null): Verdict[] {
  const entries = ht?.entries ?? [];
  const items = hyphenItems(entries);
  if (paper === null) return items.map((item) => ({ family: "hyphen", item, pass: false, reason: paperErr ?? "paper.md unavailable" }));
  const toks = hyphenTokens(renderedText(paper));
  const index = indexTokens(toks);
  // entries that share an anchored form: of k breaks at a form the PDF prints n times, the i-th needs it n - k + i times
  const group = new Map<string, number>();
  const rank = entries.map((e) => {
    const k = formKey(e);
    group.set(k, (group.get(k) ?? 0) + 1);
    return group.get(k) as number;
  });
  return entries.map((e, i): Verdict => {
    const item = items[i] as string;
    const verdict = (pass: boolean, reason: string): Verdict => ({ family: "hyphen", item, pass, reason });
    const [a, b] = halves(e.printed);
    const { before, after } = anchorTokens(e);
    const r = e.reach;
    const show = (mid: string[]): string => quote(r ? `${r.before} … ${mid.join(" ")} … ${r.after}` : [...before, ...mid, ...after].join(" "));
    // how often paper.md prints a form of the word at this place: between its anchor tokens, or where its reach allows
    const at = (form: string[]): number => (r ? reachCount(toks, index, r, form) : countSeq(toks, index, [...before, ...form, ...after]));
    const good = hyphenTokens(FORMS[e.kind](a, b));
    const pdfReads = `where the PDF reads ${show(good)}`;
    for (const f of Object.keys(FORMS) as FormName[]) {
      const form = hyphenTokens(FORMS[f](a, b));
      if (f === e.kind || form.join(" ") === good.join(" ")) continue;
      if (at(form) > 0) return verdict(false, `${BROKEN[e.kind][f]}: paper.md reads ${show(form)}, ${pdfReads}`);
    }
    if (e.kind !== "suspended" && (before.length > 0 || r)) {
      const bare = hyphenTokens(`${a}- `);
      if (r ? reachCount(toks, index, r, bare, false) > 0 : countSeq(toks, index, [...before, ...bare]) > 0) {
        return verdict(false, `left broken: paper.md reads ${r ? quote(`${r.before} … ${bare.join(" ")}`) : quote([...before, ...bare].join(" "))} with the rest of the word elsewhere, ${pdfReads}`);
      }
    }
    const here = at(good);
    const shared = group.get(formKey(e)) as number;
    // the truth check holds counted(e) >= shared; reading it so here too keeps every break of a group counted
    const n = Math.max(counted(e), shared);
    const need = n - shared + (rank[i] as number);
    if (here >= need && before.length === 0 && after.length === 0 && !r) {
      // nothing either side to place it: the count can show the word missing, never the word present at this break
      return verdict(false, `unchecked: no words either side anchor ${show(good)} at this break; paper.md prints it ${times(here)}`
        + ` (the PDF's ${n}), but no count shows one of them here`);
    }
    if (here >= need) return verdict(true, `${e.kind}: ${show(good)}${n > 1 ? `, ${times(here)} for the PDF's ${n}` : ""}`);
    if (here > 0) {
      const un = e.uncounted?.length ?? 0;
      return verdict(false, `${show(good)} is in paper.md ${times(here)}, where the PDF prints it ${times(n)}`
        + (shared > 1 ? `, ${shared} of them broken at a line end` : "")
        + (un > 0 ? ` (and ${un} more in a figure or across table cells)` : ""));
    }
    const loose = countSeq(toks, index, good);
    return verdict(false, `${show(good)} is not in paper.md${loose > 0 ? `; ${quote(good.join(" "))} is, ${times(loose)}, not between these words` : ""}`);
  });
}

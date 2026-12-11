/**
 * The text families: every word of paper.md read against the words the PDF prints (ground-truth/text/<id>.json).
 *
 * paper.md is cut into its blocks by the extractor's block registry (lib/acceptance-registry.ts), and every block, or
 * every slot of a declared block, goes to exactly one reader:
 * - `running`: paper text, and the `text` slots of declared blocks. Read in order against the PDF's running words.
 *   Figure text under a figure with no number reads here too: the PDF prints it with no figure to read it against.
 * - `figure`: the `figure-text` slots under a numbered figure, read against the words inside that figure.
 * - `display`: the fence after an equation head, read against its display (lib/acceptance-display.ts).
 * - `table`: a pipe table of paper text (read by the table families).
 * - `slot`: any other typed slot, checked by its type (lib/acceptance-slots.ts). A citation key of digits only is the
 *   "[n]" a numbered list prints, and reads as running text as well.
 * - `markup`: a declared block's own words, which the paper doesn't print, except the words its form `prints` (a
 *   caption's label), which read as running text.
 */
import { hyphenTokens } from "./acceptance-hyphens.ts";
import type { MdBlock } from "./acceptance-blocks.ts";
import { printedWords, readPaper, type Reading, type Registry, type Segment, type SlotValue } from "./acceptance-registry.ts";
import { unescapeMarkdown, unwrapEmphasis } from "./acceptance-tables.ts";

export interface TextRun {
  p: number;
  c: "r" | "f" | "t" | "e" | "x";
  /** The run's check tokens, space-separated. */
  t: string;
  in?: string;
  /** Tokens that continue the one before as one printed word, split only at a font switch (by index into `t`). */
  j?: number[];
  /** Line-end breaks the hyphen family judges: [token index, printed piece before, printed piece after]. */
  h?: Array<[number, string, string]>;
}

export interface TextDisplay {
  id: string;
  page: number;
  box: number[];
  numbers: string[];
  letters: string;
  operators: Record<string, number>;
  fractions: number;
  alternates: Array<{ printed: string; source: string; n: number; why: string }>;
}

export interface TextTruth {
  id: string;
  pages: number;
  tables: Array<{ label: string; page: number; box: number[] }>;
  figures: Array<{ label: string; number?: string; page: number; box: number[] }>;
  displays: TextDisplay[];
  equation_numbers: Array<{ number: string; page: number; display: string }>;
  runs: TextRun[];
}

export type Reader = "running" | "figure" | "display" | "table" | "slot" | "markup";

export interface Piece {
  reader: Reader;
  /** The check tokens the piece holds, for the running, figure and display readers. */
  tokens: string[];
  /** 1-based line of its block in paper.md. */
  line: number;
  segment: number;
  form: string | null;
  /** For a figure piece, the label of its figure ("Figure 3"). */
  figure?: string;
  /** For a display piece, the equation numbers of its head, or the id of an unnumbered one. */
  equations?: { first: string; last?: string } | { eid: string };
  slot?: SlotValue;
  /** A block's raw text, for a table piece; the fence's lines, for a display piece. */
  text?: string;
}

/** A block's paper text as it reads: container markers off (an ordered list keeps its number), emphasis unwrapped. */
export function blockWords(b: MdBlock): string {
  let lines = b.content.slice();
  if (b.kind === "heading") lines = lines.map((l) => l.replace(/^ {0,3}#{1,6}(?:[ \t]+|$)/, "").replace(/[ \t]+#+[ \t]*$/, ""));
  if (b.kind === "code") {
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0] ?? "");
    if (open) {
      lines = lines.slice(1);
      const f = open[1] as string;
      const last = lines[lines.length - 1];
      if (last !== undefined && new RegExp(`^ {0,3}${f[0] === "`" ? "`" : "~"}{${f.length},}\\s*$`).test(last)) lines.pop();
    }
    return lines.join("\n");
  }
  if (b.itemStart) {
    const marker = /(\d{1,9})[.)](?:[ \t]|$)/.exec((b.lines[0] as string).slice(0, (b.lines[0] as string).length - (b.content[0] as string).length));
    if (marker) lines[0] = `${marker[1]} ${lines[0]}`;
  }
  return unescapeMarkdown(unwrapEmphasis(lines.join("\n")));
}

const joinFolds = new WeakMap<Registry, Array<{ re: RegExp; reads: string; groups: number }>>();

/**
 * The registry's inline notation read as printed (foldInline), with the truth's rule for a hyphen at a break: where a
 * form reads as a break after its text (raised or lowered text, a footnote mark) and a hyphen follows it straight away
 * ("𝜏^{2}-Bench"), the hyphen stays with the text before the break ("𝜏 2- Bench"). The truth splits the printed word the
 * same way at the shift ("τ 2- bench"; ground-truth/text/build.py).
 */
export function foldForText(reg: Registry, s: string): string {
  let forms = joinFolds.get(reg);
  if (!forms) {
    forms = reg.inline.map((f) => ({
      re: new RegExp(`(?:${f.re.source})(-(?=[\\p{L}\\p{N}]))?`, "gu"),
      reads: f.reads,
      groups: (new RegExp(`${f.re.source}|`, "u").exec("") as RegExpExecArray).length - 1,
    }));
    joinFolds.set(reg, forms);
  }
  for (const f of forms)
    s = s.replace(f.re, (...m: unknown[]) => {
      const out = f.reads.replace(/\{(\d+)\}/g, (_, n: string) => (m[Number(n)] as string | undefined) ?? "");
      if (m[f.groups + 1] === undefined) return out;
      return /\s$/u.test(out) ? `${out.trimEnd()}- ` : `${out}-`;
    });
  return s;
}

/** Check tokens of paper text: the registry's inline notation read as printed, then the truth's tokenizer. */
export const textTokens = (reg: Registry, s: string): string[] => hyphenTokens(foldForText(reg, s));

/**
 * A citation key the paper prints: a key of digits only is the "[n]" a numbered list prints before its entry, so it
 * also reads as running text. An author-year key isn't printed and stays unread. Nor are
 * alpha-style keys ("[Smi20]") read yet, though the PDF prints them: a list of them fails the text family on its keys.
 */
const printedKey = (v: SlotValue): boolean => v.type === "cite-label" && /^[0-9]+$/.test(v.value);

/** Every piece of paper.md, each with one reader. */
export function pieces(reg: Registry, md: string): { pieces: Piece[]; reading: Reading } {
  const reading = readPaper(reg, md);
  const out: Piece[] = [];
  reading.segments.forEach((s: Segment, i) => {
    const line = s.block.start + 1;
    const base = { line, segment: i, form: s.form };
    if (s.form === null) {
      if (s.block.kind === "table") out.push({ ...base, reader: "table", tokens: [], text: s.block.lines.join("\n") });
      else out.push({ ...base, reader: "running", tokens: textTokens(reg, blockWords(s.block)) });
      return;
    }
    if (s.part === "fence") {
      const head = reading.segments.slice(0, i).reverse().find((x) => x.part === "head");
      const v = (n: string): string | undefined => head?.slots.find((x) => x.name === n)?.value;
      const equations = v("eid") !== undefined ? { eid: v("eid") as string } : { first: v("first") as string, ...(v("last") ? { last: v("last") } : {}) };
      out.push({ ...base, reader: "display", tokens: textTokens(reg, s.fence ?? ""), equations, text: s.fence ?? "" });
      return;
    }
    out.push({ ...base, reader: "markup", tokens: [] });
    const printed = s.part === "head" ? printedWords(reg, s.form, s.slots) : null;
    if (printed !== null) out.push({ ...base, reader: "running", tokens: textTokens(reg, printed) });
    for (const v of s.slots) {
      if (v.type === "text") out.push({ ...base, reader: "running", tokens: textTokens(reg, unescapeMarkdown(unwrapEmphasis(v.value))), slot: v });
      else if (v.type === "figure-text") {
        const tokens = textTokens(reg, unescapeMarkdown(unwrapEmphasis(v.value)));
        if (s.scope?.kind === "figure") out.push({ ...base, reader: "figure", tokens, figure: `Figure ${s.scope.number}`, slot: v });
        else out.push({ ...base, reader: "running", tokens, slot: v });
      } else {
        out.push({ ...base, reader: "slot", tokens: [], slot: v });
        if (printedKey(v)) out.push({ ...base, reader: "running", tokens: textTokens(reg, v.value), slot: v });
      }
    }
  });
  return { pieces: out, reading };
}

// ---------------------------------------------------------------- alignment

/** What the truth marks on the PDF words read, by index into them. */
export interface Marks {
  /**
   * A word that continues the word before it as one printed word, split only at a font switch with the letters touching
   * ("top-" "p"; build.py's `j`). A word paper.md writes whole may read across these joins, and only these: a split at a
   * raised or lowered script never joins.
   */
  joins: ReadonlySet<number>;
  /**
   * A line-end break the hyphen family judges (build.py's `h`, the hyphen truth's entries[]): the printed pieces before
   * and after the break. Where paper.md writes the word in one of the forms that family judges (joined, hyphen kept, or
   * the pieces with the hyphen, the space or both), the word is that family's to judge and this one reads it as read.
   * Anything else there (another word, other letters, a word more or less) stays this family's.
   */
  sites: ReadonlyMap<number, readonly [string, string]>;
}

export const NO_MARKS: Marks = { joins: new Set(), sites: new Map() };

/** The shortest run of equal words that seeds an alignment. */
export const SEED = 4;

export interface Alignment {
  /** For each md word, the PDF word it is read as, or null. */
  at: Array<number | null>;
  /**
   * How each md word was read: in a seed, in the window between two seeds, glued across a marked join, as one of the
   * hyphen family's forms at a listed site, or null when it wasn't read.
   */
  how: Array<"seed" | "window" | "glued" | "hyphen" | null>;
  /** PDF words read. */
  used: boolean[];
}

/** The truth's words for the runs `keep` selects, with their pages and marks. */
export function truthWords(runs: TextRun[], keep: (r: TextRun) => boolean): { words: string[]; page: number[]; marks: Marks } {
  const words: string[] = [];
  const page: number[] = [];
  const joins = new Set<number>();
  const sites = new Map<number, readonly [string, string]>();
  for (const r of runs) {
    if (!keep(r)) continue;
    const base = words.length;
    for (const t of r.t.split(" ")) {
      words.push(t);
      page.push(r.p);
    }
    for (const j of r.j ?? []) joins.add(base + j);
    for (const [k, a, b] of r.h ?? []) sites.set(base + k, [a, b]);
  }
  return { words, page, marks: { joins, sites } };
}

/**
 * Reads the md words (each with the paper.md block it comes from) against the PDF words, strictly: no gap is filled,
 * and no short run of extra or unread words, and no short block, passes unreported.
 * 1. Seeds: runs of SEED or more equal words inside one block, each PDF word used once. First the runs that hold a
 *    SEED-word key printed once in each text, longest first; then each run of repeated words (a prompt quoted twice, a
 *    contents line that repeats a heading) at the copy that keeps order with the seeds around it, the nearest where
 *    several do, as patience diff does.
 * 2. Between two seeds, across blocks: a listed hyphen site in one of the hyphen family's forms; then the longest
 *    common subsequence of the md words and the free PDF words; then a word written whole against PDF words split at
 *    marked joins. Where the seeds lie far apart (a float or a moved line between them), each reads only the PDF words
 *    near one seed.
 */
export function align(md: string[], owner: number[], pdf: string[], marks: Marks = NO_MARKS): Alignment {
  const n = md.length;
  const at: Array<number | null> = new Array(n).fill(null);
  const how: Alignment["how"] = new Array(n).fill(null);
  const used: boolean[] = new Array(pdf.length).fill(false);
  const K = SEED;
  const key = (a: string[], i: number): string => a.slice(i, i + K).join("\u0000");
  const pos = new Map<string, number[]>();
  for (let j = 0; j + K <= pdf.length; j++) {
    const k = key(pdf, j);
    const l = pos.get(k);
    if (l) l.push(j);
    else pos.set(k, [j]);
  }
  const same = (i: number, d: number): boolean => owner[i + d] === owner[i];
  const cand: Array<[number, number, number]> = [];
  for (let i = 0; i + K <= n; i++) {
    if (!same(i, K - 1)) continue;
    for (const j of pos.get(key(md, i)) ?? []) {
      if (i > 0 && j > 0 && md[i - 1] === pdf[j - 1] && same(i - 1, 1)) continue;
      let L = K;
      while (i + L < n && j + L < pdf.length && md[i + L] === pdf[j + L] && same(i, L)) L++;
      cand.push([L, i, j]);
    }
  }
  const mdCount = new Map<string, number>();
  for (let i = 0; i + K <= n; i++) if (same(i, K - 1)) mdCount.set(key(md, i), (mdCount.get(key(md, i)) ?? 0) + 1);
  const unique = (i: number, j: number): boolean => {
    const k = key(md, i);
    return mdCount.get(k) === 1 && (pos.get(k) ?? []).length === 1 && (pos.get(k) as number[])[0] === j;
  };
  const free = (L: number, i: number, j: number): [number, number] => {
    let best = 0;
    let run = 0;
    let start = 0;
    for (let d = 0; d < L; d++) {
      if (at[i + d] === null && !used[j + d]) {
        run++;
        if (run > best) [best, start] = [run, d - run + 1];
      } else run = 0;
    }
    return [best, start];
  };
  const take = (i: number, j: number, best: number, start: number): void => {
    for (let d = start; d < start + best; d++) {
      at[i + d] = j + d;
      how[i + d] = "seed";
      used[j + d] = true;
    }
  };
  cand.sort((a, b) => b[0] - a[0] || a[1] - b[1] || a[2] - b[2]);
  const rest: Array<[number, number, number]> = [];
  for (const c of cand) {
    const [L, i, j] = c;
    let anchored = false;
    for (let d = 0; d + K <= L && !anchored; d++) anchored = same(i + d, K - 1) && unique(i + d, j + d);
    if (!anchored) {
      rest.push(c);
      continue;
    }
    const [best, start] = free(L, i, j);
    if (best >= K) take(i, j, best, start);
  }
  const groups = new Map<number, Array<[number, number, number]>>();
  for (const c of rest) groups.set(c[1], [...(groups.get(c[1]) ?? []), c]);
  const first = (g: Array<[number, number, number]>): [number, number, number] => g[0] as [number, number, number];
  const order = [...groups.values()].sort((x, y) => first(y)[0] - first(x)[0] || first(x)[1] - first(y)[1]);
  for (const g of order) {
    const i = first(g)[1];
    let li = i - 1;
    while (li >= 0 && at[li] === null) li--;
    let ri = i;
    while (ri < n && at[ri] === null) ri++;
    const left = li >= 0 ? (at[li] as number) : null;
    const right = ri < n ? (at[ri] as number) : null;
    let pick: { j: number; best: number; start: number; fits: boolean; far: number } | null = null;
    for (const [L, , j] of g) {
      const [best, start] = free(L, i, j);
      if (best < K) continue;
      const fits = (left === null || left < j + start) && (right === null || j + start + best - 1 < right || ri < i + start + best);
      const want = left !== null ? left + (i - li) : right !== null ? right - (ri - i) : j;
      const far = Math.abs(j - want);
      if (pick === null || (fits && !pick.fits) || (fits === pick.fits && (best > pick.best || (best === pick.best && far < pick.far))))
        pick = { j, best, start, fits, far };
    }
    if (pick) take(i, pick.j, pick.best, pick.start);
  }

  /** The stretches of md words not yet read, each with the PDF words of its seeds on either side. */
  const stretches = (): Array<{ a: number; b: number; left: number | null; right: number | null }> => {
    const out: Array<{ a: number; b: number; left: number | null; right: number | null }> = [];
    for (let i = 0; i < n; ) {
      if (how[i] !== null) {
        i++;
        continue;
      }
      const a = i;
      while (i < n && how[i] === null) i++;
      let l = a - 1;
      while (l >= 0 && at[l] === null) l--;
      let r = i;
      while (r < n && at[r] === null) r++;
      out.push({ a, b: i, left: l >= 0 ? (at[l] as number) : null, right: r < n ? (at[r] as number) : null });
    }
    return out;
  };
  /**
   * The free PDF words a stretch may read: all of them between its seeds when those lie within `near` words of each
   * other; otherwise the `reach` words after the left seed and the `reach` before the right one, as two spans. With no
   * seed on either side, every PDF word.
   */
  const spans = (left: number | null, right: number | null, near: number, reach: number): number[][] => {
    const ordered = left !== null && right !== null && left < right;
    const out: Array<[number, number]> = [];
    if (left === null && right === null) out.push([0, pdf.length]);
    else if (ordered && right - left - 1 <= near) out.push([left + 1, right]);
    else {
      if (left !== null) out.push([left + 1, Math.min(pdf.length, left + 1 + reach, ordered ? right : pdf.length)]);
      if (right !== null) out.push([Math.max(0, right - reach, ordered ? left + 1 : 0), right]);
    }
    return out.map(([lo, hi]) => {
      const js: number[] = [];
      for (let j = lo; j < hi; j++) if (!used[j]) js.push(j);
      return js;
    });
  };
  const read = (x: number, j: number, h: "window" | "glued" | "hyphen"): void => {
    at[x] = j;
    how[x] = h;
    used[j] = true;
  };

  // 2a. listed hyphen sites, in order within each stretch
  if (marks.sites.size > 0)
    for (const { a, b, left, right } of stretches())
      for (const js of spans(left, right, 2 * (b - a) + 8, b - a + 4)) {
        let y = 0;
        for (let x = a; x < b && y < js.length; x++) {
          if (how[x] !== null) continue;
          for (let k = y; k < js.length; k++) {
            const j = js[k] as number;
            const site = marks.sites.get(j);
            if (!site || used[j]) continue;
            const [l, r] = site;
            const one = md[x] !== pdf[j] && (md[x] === l + r || md[x] === `${l}-${r}`);
            const two = x + 1 < b && how[x + 1] === null && md[x + 1] === r && (md[x] === l || md[x] === `${l}-`);
            if (!one && !two) continue;
            read(x, j, "hyphen");
            if (two) {
              at[x + 1] = j;
              how[x + 1] = "hyphen";
              x++;
            }
            y = k + 1;
            break;
          }
        }
      }

  // 2b. the longest common subsequence between seeds
  for (const { a, b, left, right } of stretches()) {
    let best: Array<[number, number]> = [];
    for (const js of spans(left, right, 2 * (b - a) + 8, b - a + 4)) {
      const pairs = lcs(a, b, js);
      if (pairs.length > best.length) best = pairs;
    }
    for (const [x, j] of best) read(x, j, "window");
  }

  /** The longest common subsequence of md[a..b) and the PDF words at js, as (md index, PDF index) pairs. */
  function lcs(a: number, b: number, js: number[]): Array<[number, number]> {
    const w = js.length;
    if (w === 0 || (b - a) * w > 4_000_000) return [];
    const dp = new Uint32Array((b - a + 1) * (w + 1));
    for (let x = b - a - 1; x >= 0; x--)
      for (let y = w - 1; y >= 0; y--)
        dp[x * (w + 1) + y] = md[a + x] === pdf[js[y] as number]
          ? (dp[(x + 1) * (w + 1) + y + 1] as number) + 1
          : Math.max(dp[(x + 1) * (w + 1) + y] as number, dp[x * (w + 1) + y + 1] as number);
    const out: Array<[number, number]> = [];
    for (let x = 0, y = 0; x < b - a && y < w; ) {
      if (md[a + x] === pdf[js[y] as number]) {
        out.push([a + x, js[y] as number]);
        x++;
        y++;
      } else if ((dp[(x + 1) * (w + 1) + y] as number) >= (dp[x * (w + 1) + y + 1] as number)) x++;
      else y++;
    }
    return out;
  }

  // 2c. a word written whole against PDF words split at marked joins, in order within each stretch
  if (marks.joins.size > 0)
    for (const { a, b, left, right } of stretches()) {
      const letters = md.slice(a, b).reduce((t, w) => t + w.length, 0);
      for (const js of spans(left, right, letters + 4, letters + 4)) {
        let y = 0;
        for (let x = a; x < b && y < js.length; x++) {
          if (how[x] !== null) continue;
          for (let k = y; k < js.length; k++) {
            let acc = pdf[js[k] as number] as string;
            let e = k;
            while (acc.length < (md[x] as string).length && e + 1 < js.length && js[e + 1] === (js[e] as number) + 1 && marks.joins.has(js[e + 1] as number))
              acc += pdf[js[++e] as number];
            if (e === k || acc !== md[x]) continue;
            for (let q = k; q <= e; q++) used[js[q] as number] = true;
            at[x] = js[k] as number;
            how[x] = "glued";
            y = e + 1;
            break;
          }
        }
      }
    }

  return { at, how, used };
}

// ---------------------------------------------------------------- the text and figure-text families

interface Verdict {
  family: string;
  item: string;
  pass: boolean;
  reason: string;
}

/** paper.md read once for the families that read paper text: its pieces, and its running words read against the PDF's. */
export interface PaperText {
  reading: Reading;
  pieces: Piece[];
  /** The running words in order, each with its piece's segment and paper.md line. */
  running: { tokens: string[]; owner: number[]; line: number[] };
  /** The PDF's running words (class r) with their pages and marks. */
  pdf: { words: string[]; page: number[]; marks: Marks };
  alignment: Alignment;
}

export function readPaperText(reg: Registry, md: string, truth: TextTruth): PaperText {
  const { pieces: ps, reading } = pieces(reg, md);
  const tokens: string[] = [];
  const owner: number[] = [];
  const line: number[] = [];
  for (const p of ps) {
    if (p.reader !== "running") continue;
    for (const t of p.tokens) {
      tokens.push(t);
      owner.push(p.segment);
      line.push(p.line);
    }
  }
  const pdf = truthWords(truth.runs, (r) => r.c === "r");
  return { reading, pieces: ps, running: { tokens, owner, line }, pdf, alignment: align(tokens, owner, pdf.words, pdf.marks) };
}

/** Consecutive indices of `idx` (ascending), as [first, length]. */
function spans(idx: number[]): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const i of idx) {
    const last = out[out.length - 1];
    if (last && last[0] + last[1] === i) last[1]++;
    else out.push([i, 1]);
  }
  return out;
}

const SHOWN = 3;
const quote = (ws: string[]): string => `"${ws.slice(0, 10).join(" ")}${ws.length > 10 ? " …" : ""}"`;

/** "n words <what> (a; b; c; and k more)" for a list of described spans. */
function listed(n: number, what: string, items: string[]): string {
  const more = items.length > SHOWN ? `; and ${items.length - SHOWN} more` : "";
  return `${n} ${n === 1 ? "word" : "words"} ${what} (${items.slice(0, SHOWN).join("; ")}${more})`;
}

/** The md words not read and the PDF words not read, as described spans. */
function leftovers(md: string[], a: Alignment, pdf: string[]): { extra: Array<[number, number]>; unread: Array<[number, number]> } {
  const extra = spans(md.map((_, i) => i).filter((i) => a.how[i] === null));
  const unread = spans(pdf.map((_, j) => j).filter((j) => !a.used[j]));
  return { extra, unread };
}

/**
 * The text family: one verdict per page of the PDF. A page passes when every running word the PDF prints on it is read
 * in paper.md and nothing paper.md adds is reported on it. An md word that isn't read has no page of its own, so a run
 * of them is reported on the page of the nearest md word that is; when no md word is read at all, every page fails.
 */
export function checkRunningText(truth: TextTruth, r: PaperText): Verdict[] {
  const { tokens, line } = r.running;
  const { at } = r.alignment;
  const pages = Array.from({ length: truth.pages }, (_, i) => i + 1);
  const fam = "text";
  if (tokens.length > 0 && !at.some((x) => x !== null)) {
    return pages.map((p) => ({ family: fam, item: `page ${p}`, pass: false, reason: `none of paper.md's ${tokens.length} running words reads as the PDF's ${r.pdf.words.length}` }));
  }
  const { extra, unread } = leftovers(tokens, r.alignment, r.pdf.words);
  const extraOn = new Map<number, string[]>();
  const extraN = new Map<number, number>();
  for (const [s, n] of extra) {
    let before = s - 1;
    while (before >= 0 && at[before] === null) before--;
    let after = s + n;
    while (after < tokens.length && at[after] === null) after++;
    const near = before < 0 ? after : after >= tokens.length ? before : s - before <= after - (s + n - 1) ? before : after;
    const page = near >= 0 && near < tokens.length ? r.pdf.page[at[near] as number] as number : 1;
    extraOn.set(page, [...(extraOn.get(page) ?? []), `L${line[s]} ${quote(tokens.slice(s, s + n))}`]);
    extraN.set(page, (extraN.get(page) ?? 0) + n);
  }
  const unreadOn = new Map<number, string[]>();
  const unreadN = new Map<number, number>();
  for (const [s, n] of unread) {
    // a span can cross a page break: report each page's part on its page
    let i = s;
    while (i < s + n) {
      const p = r.pdf.page[i] as number;
      let k = i;
      while (k < s + n && r.pdf.page[k] === p) k++;
      unreadOn.set(p, [...(unreadOn.get(p) ?? []), quote(r.pdf.words.slice(i, k))]);
      unreadN.set(p, (unreadN.get(p) ?? 0) + (k - i));
      i = k;
    }
  }
  const printed = new Map<number, number>();
  const read = new Map<number, number>();
  r.pdf.page.forEach((p, j) => {
    printed.set(p, (printed.get(p) ?? 0) + 1);
    if (r.alignment.used[j]) read.set(p, (read.get(p) ?? 0) + 1);
  });
  return pages.map((p) => {
    const parts: string[] = [];
    if (extraN.get(p)) parts.push(listed(extraN.get(p) as number, "in paper.md that the PDF doesn't print here", extraOn.get(p) as string[]));
    if (unreadN.get(p)) parts.push(listed(unreadN.get(p) as number, "printed here that paper.md leaves out", unreadOn.get(p) as string[]));
    if (parts.length > 0) return { family: fam, item: `page ${p}`, pass: false, reason: parts.join("; ") };
    const n = printed.get(p) ?? 0;
    return { family: fam, item: `page ${p}`, pass: true, reason: n === 0 ? "no running text printed on this page, and none reported here" : `all ${n} running words read` };
  });
}

/**
 * The figure-text family: one verdict per figure the PDF prints, and one for figure text under a figure it doesn't.
 * Each figure's figure-text slots are read, in order, against the words printed inside it; a figure whose words paper.md
 * doesn't write fails, as does one whose words it writes twice.
 */
export function checkFigureText(truth: TextTruth, r: PaperText): Verdict[] {
  const fam = "figure-text";
  const out: Verdict[] = [];
  const labels = truth.figures.map((f) => f.label);
  for (const label of labels) {
    const tokens: string[] = [];
    const owner: number[] = [];
    const line: number[] = [];
    for (const p of r.pieces) {
      if (p.reader !== "figure" || p.figure !== label) continue;
      for (const t of p.tokens) {
        tokens.push(t);
        owner.push(p.segment);
        line.push(p.line);
      }
    }
    const pdf = truthWords(truth.runs, (x) => x.c === "f" && x.in === label);
    const a = align(tokens, owner, pdf.words, pdf.marks);
    const { extra, unread } = leftovers(tokens, a, pdf.words);
    const parts: string[] = [];
    const nx = extra.reduce((k, [, n]) => k + n, 0);
    const nu = unread.reduce((k, [, n]) => k + n, 0);
    if (nx) parts.push(listed(nx, "in paper.md that the figure doesn't print", extra.map(([s, n]) => `L${line[s]} ${quote(tokens.slice(s, s + n))}`)));
    if (nu) parts.push(listed(nu, "printed in the figure that paper.md leaves out", unread.map(([s, n]) => quote(pdf.words.slice(s, s + n)))));
    if (parts.length > 0) out.push({ family: fam, item: label, pass: false, reason: parts.join("; ") });
    else out.push({ family: fam, item: label, pass: true, reason: pdf.words.length === 0 ? "the figure prints no text, and paper.md writes none for it" : `all ${pdf.words.length} words printed in the figure read, in order` });
  }
  const strays = r.pieces.filter((p) => p.reader === "figure" && !labels.includes(p.figure as string));
  out.push(
    strays.length === 0
      ? { family: fam, item: "strays", pass: true, reason: "all figure text is under a figure the PDF prints" }
      : { family: fam, item: "strays", pass: false, reason: `figure text under a figure the PDF doesn't print: ${strays.slice(0, SHOWN).map((p) => `L${p.line} (${p.figure})`).join(", ")}${strays.length > SHOWN ? ` and ${strays.length - SHOWN} more` : ""}` },
  );
  return out;
}

/**
 * paper.md with only its paper text: each declared block gives way to the words the paper prints in it (its form's
 * `prints`, its text and figure-text slots, a numbered list's key) on the block's first line, its other lines blank; model-text spans go. The
 * hyphen family reads this, so a note that quotes the paper can't stand in for it.
 */
export function paperTextOnly(reg: Registry, md: string): string {
  const reading = readPaper(reg, md);
  const lines: string[] = new Array(md.split("\n").length).fill("");
  for (const s of reading.segments) {
    const b = s.block;
    if (s.form === null || s.part === "fence") {
      b.lines.forEach((l, k) => {
        lines[b.start + k] = l;
      });
      continue;
    }
    const words: string[] = [];
    const printed = s.part === "head" ? printedWords(reg, s.form, s.slots) : null;
    if (printed !== null) words.push(printed);
    for (const v of s.slots) if (v.type === "text" || v.type === "figure-text" || printedKey(v)) words.push(v.value);
    lines[b.start] = words.join(" ");
  }
  return lines.join("\n");
}

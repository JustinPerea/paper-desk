/**
 * The text families: every word of paper.md read against the words the PDF prints (ground-truth/text/<id>.json).
 *
 * paper.md is cut into its blocks by the extractor's block registry (lib/acceptance-registry.ts), and every block, or
 * every slot of a declared block, goes to exactly one reader:
 * - `running`: paper text, and the `text` slots of declared blocks. Read in order against the PDF's running words.
 *   Figure text under a figure with no number reads here too (the coordinator's ruling Q4).
 * - `figure`: the `figure-text` slots under a numbered figure, read against the words inside that figure.
 * - `display`: the fence after an equation head, read against its display (lib/acceptance-display.ts).
 * - `table`: a pipe table of paper text (read by the table families).
 * - `slot`: any other typed slot, checked by its type (lib/acceptance-slots.ts).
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
  /** A block's raw text, for a table piece. */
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
      out.push({ ...base, reader: "display", tokens: textTokens(reg, s.fence ?? ""), equations });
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
      } else out.push({ ...base, reader: "slot", tokens: [], slot: v });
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
   * raised or lowered script never joins (the coordinator's ruling C).
   */
  joins: ReadonlySet<number>;
  /**
   * A line-end break the hyphen family judges (build.py's `h`, the hyphen truth's entries[]): the printed pieces before
   * and after the break. Where paper.md writes the word in one of the forms that family judges (joined, hyphen kept, or
   * the pieces with the hyphen, the space or both), the word is that family's to judge and this one reads it as read.
   * Anything else there (another word, other letters, a word more or less) stays this family's (ruling B).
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
 * Reads the md words (each with the paper.md block it comes from) against the PDF words, strictly (the coordinator's
 * ruling A):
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

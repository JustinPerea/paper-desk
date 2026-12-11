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
  t: string;
  in?: string;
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

export interface AlignOptions {
  /** The shortest run of words that seeds an alignment. */
  seed: number;
  /** Seeds may not cross a block's border (the prototype's rule). */
  seedInBlock: boolean;
  /** Windows and glue read the words between two seeds even where those seeds lie in other blocks. */
  crossBlocks: boolean;
  /** Up to this many md words between two aligned words, against as many PDF words, count as read (0: none). */
  gapFill: number;
  /** Between two anchors, the longest common subsequence of the md words and the free PDF words counts as read. */
  windows: boolean;
  /** Words written together that the PDF splits at a font or size change ("o0" for "o 0") count as read. */
  glued: boolean;
}

export const STRICT: AlignOptions = { seed: 4, seedInBlock: true, crossBlocks: true, gapFill: 0, windows: true, glued: true };
export const PROTOTYPE: AlignOptions = { seed: 4, seedInBlock: true, crossBlocks: false, gapFill: 3, windows: false, glued: true };

export interface Alignment {
  /** For each md word, the PDF word it is read as, or null. */
  at: Array<number | null>;
  /** How each md word was read: "seed", "window", "gap", "glued", or null when it wasn't. */
  how: Array<"seed" | "window" | "gap" | "glued" | null>;
  /** PDF words read. */
  used: boolean[];
}

/**
 * Reads the md words (each with the block it comes from) against the PDF words. Runs of `seed` or more equal words
 * align first, longest first, each PDF word used once; then the words between two aligned ones are read against the
 * free PDF words between theirs.
 */
export function align(md: string[], owner: number[], pdf: string[], o: AlignOptions): Alignment {
  const n = md.length;
  const at: Array<number | null> = new Array(n).fill(null);
  const how: Alignment["how"] = new Array(n).fill(null);
  const used: boolean[] = new Array(pdf.length).fill(false);
  const K = o.seed;
  const key = (a: string[], i: number): string => a.slice(i, i + K).join("\u0000");
  const pos = new Map<string, number[]>();
  for (let j = 0; j + K <= pdf.length; j++) {
    const k = key(pdf, j);
    const l = pos.get(k);
    if (l) l.push(j);
    else pos.set(k, [j]);
  }
  const same = (i: number, d: number): boolean => !o.seedInBlock || owner[i + d] === owner[i];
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
  // Seeds in two passes, as patience diff does. First the runs that hold a key printed once in each text, longest
  // first; then each run of repeated words (a prompt quoted twice, a contents line that repeats a heading) at the
  // copy that keeps order with the seeds around it, the nearest where several do.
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
  const order = [...groups.values()].sort((x, y) => (y[0] as [number, number, number])[0] - (x[0] as [number, number, number])[0] || (x[0] as [number, number, number])[1] - (y[0] as [number, number, number])[1]);
  for (const g of order) {
    const i = (g[0] as [number, number, number])[1];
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

  const stretches = (): Array<[number, number]> => {
    const out: Array<[number, number]> = [];
    for (let i = 0; i < n; ) {
      if (how[i] !== null) {
        i++;
        continue;
      }
      const a = i;
      while (i < n && how[i] === null && (o.crossBlocks || owner[i] === owner[a])) i++;
      out.push([a, i]);
    }
    return out;
  };
  const anchor = (i: number, step: -1 | 1, a: number): number | null => {
    for (let k = i; k >= 0 && k < n; k += step) {
      if (!o.crossBlocks && owner[k] !== owner[a]) return null;
      if (at[k] !== null) return at[k] as number;
    }
    return null;
  };

  if (o.gapFill > 0)
    for (const [a, b] of stretches()) {
      const left = a > 0 && owner[a - 1] === owner[a] ? at[a - 1] : null;
      const right = b < n && owner[b] === owner[a] ? at[b] : null;
      if (left === null || right === null || left === undefined || right === undefined) continue;
      const pg = right - left - 1;
      if (b - a <= o.gapFill && pg >= 0 && pg <= o.gapFill) {
        for (let d = a; d < b; d++) how[d] = "gap";
        for (let j = left + 1; j < right; j++) used[j] = true;
      }
    }

  if (o.windows)
    for (const [a, b] of stretches()) {
      const left = anchor(a - 1, -1, a);
      const right = anchor(b, 1, a);
      // The PDF words between the two seeds, or, where those are far apart (a float or a moved line between them), the
      // stretch's length of words after the left seed or before the right one, whichever reads more of it.
      const len = b - a;
      const spans: Array<[number, number]> = [];
      if (left !== null && right !== null && left < right && right - left - 1 <= 2 * len + 8) spans.push([left + 1, right]);
      else {
        if (left !== null) spans.push([left + 1, Math.min(pdf.length, left + 1 + len + 4, right !== null && right > left ? right : pdf.length)]);
        if (right !== null) spans.push([Math.max(0, right - len - 4, left !== null && left < right ? left + 1 : 0), right]);
      }
      let best: Array<[number, number]> = [];
      for (const [lo, hi] of spans) {
        const js: number[] = [];
        for (let j = lo; j < hi; j++) if (!used[j]) js.push(j);
        const pairs = lcs(a, b, js);
        if (pairs.length > best.length) best = pairs;
      }
      for (const [x, j] of best) {
        at[x] = j;
        how[x] = "window";
        used[j] = true;
      }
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

  if (o.glued)
    for (const [a, b] of stretches()) {
      const left = anchor(a - 1, -1, a);
      const right = anchor(b, 1, a);
      // a word written whole is split in the PDF into at most as many words as it has letters
      const reach = md.slice(a, b).join("").length + 4;
      const spans: Array<[number, number]> = [];
      if (left !== null && right !== null && left < right && right - left - 1 <= reach) spans.push([left + 1, right]);
      else {
        if (left !== null) spans.push([left + 1, Math.min(pdf.length, left + 1 + reach, right !== null && right > left ? right : pdf.length)]);
        if (right !== null) spans.push([Math.max(0, right - reach, left !== null && left < right ? left + 1 : 0), right]);
      }
      for (const [lo, hi] of spans) {
        let seg: number[] = [];
        for (let d = a; d < b; d++) if (how[d] === null) seg.push(d);
        while (seg.length > 0 && glueOnce(seg, lo, hi)) seg = seg.filter((d) => how[d] === null);
      }
    }

  /** The longest stretch of `seg` whose letters, joined, equal a run of free PDF words in [lo, hi); marks it. */
  function glueOnce(seg: number[], lo: number, hi: number): boolean {
    const js: number[] = [];
    for (let j = lo; j < hi; j++) if (!used[j]) js.push(j);
    if (js.length === 0) return false;
    for (let size = seg.length; size > 0; size--)
      for (let x = 0; x + size <= seg.length; x++) {
        const part = seg.slice(x, x + size);
        if (part.some((d, k) => k > 0 && d !== (part[k - 1] as number) + 1)) continue;
        const g = part.map((d) => md[d]).join("");
        if (g.length < 2) continue;
        for (let y0 = 0; y0 < js.length; y0++) {
          let acc = "";
          let y1 = y0;
          for (; y1 < js.length; y1++) {
            if (y1 > y0 && js[y1] !== (js[y1 - 1] as number) + 1) break;
            acc += pdf[js[y1] as number];
            if (acc.length >= g.length) break;
          }
          if (acc === g && (size > 1 || y1 > y0)) {
            for (const d of part) how[d] = "glued";
            for (let y = y0; y <= y1; y++) used[js[y] as number] = true;
            return true;
          }
        }
      }
    return false;
  }

  return { at, how, used };
}

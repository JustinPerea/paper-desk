/**
 * The display family: every display the PDF prints (ground-truth/text/<id>.json `displays`) is read against the fences
 * paper.md writes for it, order- and spacing-free.
 *
 * Which fence is read against which display:
 * - A fence after an equation head ("**Eq. (2) to (4).**") belongs to the displays that print those numbers, from the
 *   truth's equation_numbers.
 * - A fence after an unnumbered head belongs to the one unnumbered display the PDF prints between the running words
 *   paper.md writes before and after it (the text family's reading). Bundle files never place a fence: they are the
 *   extractor's word about itself.
 * Fences and displays that share a reading are read together, so three heads for the three numbers of one display read
 * their fences against it as one. A fence that belongs to no display, or to one it can't single out, fails `strays`.
 *
 * What is compared: the letters and digits (NFKC keeping script, double-struck and fraktur letters, lower case, a
 * combining mark kept with its letter), and the operators
 * of COMPARED with FOLD applied, both as multisets. A display may be written with up to `fractions` more "/" (one for
 * each printed bar, the registry's fraction form) and with each of its `alternates` (a symbol the page prints and the
 * source means another way: up to n of `source` read as `printed`). Nothing else is forgiven.
 */
import { nfkcKeeping } from "./acceptance-alphabets.ts";
import { foldLetters } from "./acceptance-hyphens.ts";
import { foldInline, type Registry } from "./acceptance-registry.ts";
import type { PaperText, TextDisplay, TextTruth } from "./acceptance-text.ts";

interface Verdict {
  family: string;
  item: string;
  pass: boolean;
  reason: string;
}

/**
 * The operators a display is compared on, as ground-truth/text/build.py lists them: relations, binary, large and
 * prefix operators. Delimiters, colons, primes and punctuation stay out.
 */
export const RELATIONS = "=≠<>≤≥⩽⩾≪≫≈≡∼≃≅∝∈∉∋⊂⊃⊆⊇⊊⊋→←↔⇒⇐⇔↦⟶⟹∣∤∥⊥⊢⊨⊮≔≺≻⪯⪰";
export const BINARY = "+−×·∗∘±∓∧∨∪∩∖⊕⊗⊙÷/⋆";
export const LARGE = "∑∏∫∬∮⋃⋂⋀⋁∐⨁⨂";
export const PREFIX = "∀∃¬∂∇";
export const COMPARED: ReadonlySet<string> = new Set([...RELATIONS, ...BINARY, ...LARGE, ...PREFIX]);
/**
 * One printed glyph at two code points, each with the source that makes it one glyph (paths in TeX Live 2024). A
 * different glyph never folds: ⩽ (\leqslant, msam slot "36, `lessorequalslant`) and ≤ (\leq, cmsy slot "14,
 * `lessequal`) are compared apart, and so are ⩾ and ≥. The same table is in ground-truth/text/build.py.
 * - "-" → "−": math "-" is cmsy slot 0 (fontmath.ltx:153), glyph `minus` (cmsy10.afm:16), U+2212 (glyphlist.txt:2656).
 *   A text hyphen is another glyph (`hyphen`, U+002D), and the truth builder counts it as a hyphen, not an operator.
 * - "⋅" → "·": \cdot is cmsy slot 1 (fontmath.ltx:296), glyph `periodcentered` (cmsy10.afm:17), U+00B7
 *   (glyphlist.txt:3059). unicode-math writes the same \cdot as U+22C5 (unicode-math-table.tex:525), and Latin Modern
 *   Math and TeX Gyre Pagella Math draw U+22C5 and U+00B7 with one outline.
 * - "*" → "∗": math "*" and \ast are cmsy slot 3 (fontmath.ltx:150, :297), glyph `asteriskmath` (cmsy10.afm:19), U+2217
 *   (glyphlist.txt:1190).
 * - "|" → "∣": math "|", \vert and \mid are cmsy slot "6A (fontmath.ltx:172, :469, :304), glyph `bar` (cmsy10.afm:122),
 *   U+007C (glyphlist.txt:1226). unicode-math writes \mid as U+2223 (unicode-math-table.tex:361).
 */
export const FOLD: Readonly<Record<string, string>> = { "-": "−", "⋅": "·", "*": "∗", "|": "∣" };

const LETTER = /[\p{Ll}\p{Lu}\p{Lt}\p{Lo}\p{Nd}\p{Nl}\p{No}]/u;
const MARK = /\p{M}/u;

/**
 * Letters and digits as the truth's `letters` reads them: NFKC keeping script, double-struck and fraktur letters (𝒟 is
 * not D; lib/acceptance-alphabets.ts), ∆ read as Δ (foldLetters), lower case, each with the combining marks right after
 * it; modifier letters (ˆ) and a combining circumflex left out.
 */
export function letterUnits(s: string): string[] {
  const out: string[] = [];
  let after = false;
  // a circumflex is read after decomposition, so a letter composed with it (ẑ U+1E91) is its letter too
  const bare = nfkcKeeping(s).normalize("NFD").replace(/\u0302/gu, "").normalize("NFC");
  for (const ch of foldLetters(bare).toLowerCase()) {
    if (LETTER.test(ch)) {
      out.push(ch);
      after = true;
    } else if (MARK.test(ch) && after) {
      if (ch !== "̂") out[out.length - 1] += ch;
    } else after = false;
  }
  return out;
}

/** The compared operators of `s`, each folded. */
export function operators(s: string): string[] {
  const out: string[] = [];
  for (const ch of s) {
    const x = FOLD[ch] ?? ch;
    if (COMPARED.has(x)) out.push(x);
  }
  return out;
}

type Bag = Map<string, number>;

function add(b: Bag, xs: Iterable<string>, k = 1): void {
  for (const x of xs) b.set(x, (b.get(x) ?? 0) + k);
}

/** The words of `a` that `b` lacks, with their counts. */
function over(a: Bag, b: Bag): Array<[string, number]> {
  const out: Array<[string, number]> = [];
  for (const [k, v] of a) if (v > (b.get(k) ?? 0)) out.push([k, v - (b.get(k) ?? 0)]);
  return out.sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
}

const shown = (xs: Array<[string, number]>): string => xs.map(([k, n]) => (n > 1 ? `"${k}" ×${n}` : `"${k}"`)).join(", ");

interface Allowance {
  printed: string;
  source: string;
  n: number;
}

/**
 * Whether the fences' letters and operators equal the displays', using up to n of each allowance's source as its
 * printed symbol (none when printed is ""), and if not, the closest reading's differences.
 */
export function compareDisplay(need: Bag, have: Bag, allow: Allowance[]): { pass: boolean; extra: Array<[string, number]>; missing: Array<[string, number]> } {
  let best: { size: number; extra: Array<[string, number]>; missing: Array<[string, number]> } | null = null;
  const tryWith = (i: number, h: Bag): boolean => {
    if (i === allow.length) {
      const extra = over(h, need);
      const missing = over(need, h);
      const size = [...extra, ...missing].reduce((k, [, n]) => k + n, 0);
      if (best === null || size < best.size) best = { size, extra, missing };
      return size === 0;
    }
    const a = allow[i] as Allowance;
    const top = Math.min(a.n, h.get(a.source) ?? 0);
    for (let k = 0; k <= top; k++) {
      const g = new Map(h);
      g.set(a.source, (g.get(a.source) ?? 0) - k);
      if (a.printed !== "") g.set(a.printed, (g.get(a.printed) ?? 0) + k);
      if (tryWith(i + 1, g)) return true;
    }
    return false;
  };
  const pass = tryWith(0, have);
  const b = best as unknown as { extra: Array<[string, number]>; missing: Array<[string, number]> };
  return pass ? { pass, extra: [], missing: [] } : { pass, extra: b.extra, missing: b.missing };
}

/** How the displays' allowances read: alternates folded and summed by symbol pair, and one "/" per printed bar. */
function allowances(ds: TextDisplay[]): Allowance[] {
  const by = new Map<string, Allowance>();
  const put = (printed: string, source: string, n: number): void => {
    if (n <= 0) return;
    const p = FOLD[printed] ?? printed;
    const s = FOLD[source] ?? source;
    const k = `${p}\u0000${s}`;
    const a = by.get(k);
    if (a) a.n += n;
    else by.set(k, { printed: p, source: s, n });
  };
  for (const d of ds) {
    put("", "/", d.fractions);
    for (const a of d.alternates) put(a.printed, a.source, a.n);
  }
  return [...by.values()];
}

/** For each display, the number of running words the PDF prints before it. */
function runningBefore(truth: TextTruth): Map<string, number> {
  const out = new Map<string, number>();
  let n = 0;
  for (const r of truth.runs) {
    if (r.c === "r") n += r.t.split(" ").length;
    else if (r.c === "e" && r.in !== undefined && !out.has(r.in)) out.set(r.in, n);
  }
  return out;
}

export function checkDisplays(reg: Registry, truth: TextTruth, r: PaperText): Verdict[] {
  const fam = "display";
  const fences = r.pieces.filter((p) => p.reader === "display");
  const ids = truth.displays.map((d) => d.id);
  const order = truth.equation_numbers.map((e) => e.number);
  const displayOf = new Map(truth.equation_numbers.map((e) => [e.number, e.display]));
  const claims = new Map<number, Set<string>>(); // fence index -> display ids
  const stray: string[] = [];

  fences.forEach((f, i) => {
    const eq = f.equations;
    if (eq && "first" in eq) {
      const a = order.indexOf(eq.first);
      const b = eq.last === undefined ? a : order.indexOf(eq.last);
      if (a < 0 || b < 0 || b < a) {
        stray.push(`L${f.line} (Eq. (${eq.first})${eq.last ? ` to (${eq.last})` : ""}): the PDF prints no such equation number${eq.last && a >= 0 && b >= 0 ? " range" : ""}`);
        return;
      }
      claims.set(i, new Set(order.slice(a, b + 1).map((n) => displayOf.get(n) as string)));
    }
  });
  const numbered = new Set([...claims.values()].flatMap((s) => [...s]));
  const before = runningBefore(truth);
  const { owner } = r.running;
  const { at } = r.alignment;
  fences.forEach((f, i) => {
    const eq = f.equations;
    if (!eq || !("eid" in eq)) return;
    let lo = -1;
    let hi = Number.POSITIVE_INFINITY;
    for (let k = 0; k < owner.length; k++) {
      if (at[k] === null) continue;
      if ((owner[k] as number) < f.segment) lo = at[k] as number;
      else if ((owner[k] as number) > f.segment) {
        hi = at[k] as number;
        break;
      }
    }
    const fit = truth.displays.filter((d) => d.numbers.length === 0 && !numbered.has(d.id) && lo < (before.get(d.id) ?? -2) && (before.get(d.id) ?? -2) <= hi);
    if (fit.length === 1) claims.set(i, new Set([(fit[0] as TextDisplay).id]));
    else stray.push(`L${f.line} (unnumbered ${eq.eid}): ${fit.length === 0 ? "no unnumbered display is printed where it stands" : `${fit.map((d) => d.id).join(" and ")} are both printed where it stands`}`);
  });

  // displays and the fences read against them, joined wherever a fence names several displays
  const parent = new Map<string, string>(ids.map((d) => [d, d]));
  const find = (x: string): string => {
    while (parent.get(x) !== x) x = parent.get(x) as string;
    return x;
  };
  for (const s of claims.values()) {
    const [first, ...rest] = [...s];
    for (const d of rest) parent.set(find(d), find(first as string));
  }
  const out: Verdict[] = [];
  for (const d of truth.displays) {
    const root = find(d.id);
    const group = truth.displays.filter((x) => find(x.id) === root);
    const mine = [...claims.entries()].filter(([, s]) => [...s].some((x) => find(x) === root)).map(([i]) => fences[i] as (typeof fences)[number]);
    const names = group.length > 1 ? ` (read with ${group.filter((x) => x !== d).map((x) => x.id).join(", ")})` : "";
    if (mine.length === 0) {
      out.push({ family: fam, item: d.id, pass: false, reason: d.numbers.length > 0 ? `no fence in paper.md is read against it: no equation head names (${d.numbers.join("), (")})` : "no unnumbered fence in paper.md stands where the PDF prints it" });
      continue;
    }
    const need: Bag = new Map();
    for (const x of group) {
      add(need, x.letters.match(/[\p{L}\p{N}]\p{M}*/gu) ?? []);
      for (const [op, n] of Object.entries(x.operators)) add(need, [op], n);
    }
    const have: Bag = new Map();
    for (const f of mine) {
      const t = foldInline(reg, f.text ?? "");
      add(have, letterUnits(t));
      add(have, operators(t));
    }
    const c = compareDisplay(need, have, allowances(group));
    const where = mine.map((f) => `L${f.line}`).join(", ");
    if (c.pass) out.push({ family: fam, item: d.id, pass: true, reason: `the fence at ${where}${names} holds its letters, digits and operators` });
    else {
      const parts: string[] = [];
      if (c.extra.length) parts.push(`adds ${shown(c.extra)}`);
      if (c.missing.length) parts.push(`leaves out ${shown(c.missing)}`);
      out.push({ family: fam, item: d.id, pass: false, reason: `the fence at ${where}${names} ${parts.join(" and ")}` });
    }
  }
  out.push(
    stray.length === 0
      ? { family: fam, item: "strays", pass: true, reason: `each of the ${fences.length} fences is read against a display the PDF prints` }
      : { family: fam, item: "strays", pass: false, reason: `fences read against no display: ${stray.slice(0, 4).join("; ")}${stray.length > 4 ? `; and ${stray.length - 4} more` : ""}` },
  );
  return out;
}

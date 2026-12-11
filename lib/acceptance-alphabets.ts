/**
 * NFKC that keeps the letters a math alphabet sets apart. NFKC turns every mathematical alphanumeric into its plain
 * letter, which is right for math italic (the letter style math sets by default) and wrong for \mathcal, \mathbb,
 * \mathfrak, \mathbf and \mathsf, which print other glyphs: 𝒟 is not D, 𝔼 is not E, 𝐳 is not z. The kept letters come
 * from Unicode's data, written by test/fixtures/ground-truth/text/math_alphabets.py into math-alphabets.json beside
 * it, which the truth builder reads too. Two sets: `styles` keeps script, double-struck, fraktur, bold and sans-serif
 * letters and digits as printed, italic read as upright (a display's letters and Eq. (1)'s symbols); `cells` keeps
 * every letter of the math alphabets as itself except plain math italic, and folds digits of every face (both readers
 * of a table cell: `normCell` and `cellKey`). `CELL_FOLDS` lists the math-alphabet characters a cell folds.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MATH_ALPHABETS_FILE = fileURLToPath(new URL("../test/fixtures/ground-truth/text/math-alphabets.json", import.meta.url));

export type KeptSet = "cells" | "styles";

const STORED = JSON.parse(readFileSync(MATH_ALPHABETS_FILE, "utf8")) as { kept: Record<KeptSet, Record<string, string>>; cell_folds: string };

/** Each kept character and the letter it reads as, per set. */
export const KEPT: Readonly<Record<KeptSet, ReadonlyMap<string, string>>> = {
  cells: new Map(Object.entries(STORED.kept.cells)),
  styles: new Map(Object.entries(STORED.kept.styles)),
};

/** The math-alphabet characters a table cell reads as their plain form: plain math italic, and digits of every face. */
export const CELL_FOLDS: ReadonlySet<string> = new Set(STORED.cell_folds);

const HOLD = 0xf0000;
const held = (which: KeptSet) => {
  const m = KEPT[which];
  return { index: new Map([...m.keys()].map((ch, i) => [ch, i])), targets: [...m.values()] };
};
const HELD: Record<KeptSet, ReturnType<typeof held>> = { cells: held("cells"), styles: held("styles") };

/**
 * NFKC, keeping the letters of the set named. Each is held at a private-use code point while NFKC runs, so a combining
 * mark after it stays a mark after it; math_alphabets.py's `fold` does the same.
 */
export function nfkcKeeping(s: string, which: KeptSet = "styles"): string {
  const { index, targets } = HELD[which];
  let h = "";
  for (const ch of s) {
    const i = index.get(ch);
    h += i === undefined ? ch : String.fromCodePoint(HOLD + i);
  }
  let out = "";
  for (const ch of h.normalize("NFKC")) {
    const c = ch.codePointAt(0) as number;
    out += c >= HOLD && c < HOLD + targets.length ? (targets[c - HOLD] as string) : ch;
  }
  return out;
}

/**
 * NFKC that keeps the script, double-struck and fraktur letters. NFKC turns every mathematical alphanumeric into its
 * plain letter, which is right for math italic (the letter style math sets by default) and wrong for \mathcal,
 * \mathbb and \mathfrak, which print other glyphs: 𝒟 is not D, 𝔼 is not E. The kept letters come from Unicode's data,
 * written by test/fixtures/ground-truth/text/math_alphabets.py into math-alphabets.json beside it, which the truth
 * builder reads too; a bold script or fraktur letter reads as its plain-weight letter.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const MATH_ALPHABETS_FILE = fileURLToPath(new URL("../test/fixtures/ground-truth/text/math-alphabets.json", import.meta.url));

/** Each kept character and the letter it reads as. */
export const KEPT: ReadonlyMap<string, string> = new Map(
  Object.entries((JSON.parse(readFileSync(MATH_ALPHABETS_FILE, "utf8")) as { kept: Record<string, string> }).kept),
);

const HOLD = 0xf0000;
const index = new Map([...KEPT.keys()].map((ch, i) => [ch, i]));
const targets = [...KEPT.values()];

/**
 * NFKC, keeping the kept letters. Each is held at a private-use code point while NFKC runs, so a combining mark after
 * it stays a mark after it; math_alphabets.py's `fold` does the same.
 */
export function nfkcKeeping(s: string): string {
  let held = "";
  for (const ch of s) {
    const i = index.get(ch);
    held += i === undefined ? ch : String.fromCodePoint(HOLD + i);
  }
  let out = "";
  for (const ch of held.normalize("NFKC")) {
    const c = ch.codePointAt(0) as number;
    out += c >= HOLD && c < HOLD + targets.length ? (targets[c - HOLD] as string) : ch;
  }
  return out;
}

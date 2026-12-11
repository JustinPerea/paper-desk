import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * line_spans gives a layout line the PDF's own spans when they hold the line's characters, comparing them with case
 * and calligraphic capitals folded: the text layer reads a small capital as a capital (BEHAVIOUR) and TeX's mathcal D
 * as 𝒟 where the layout model has "BEHAViOUR" and "D". The fold decides only which source gives the line; the spans
 * come from the line's own box, and the line keeps the characters the PDF's spans hold.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const skip = !hasPython && "no python3 on this machine";

type Box = [number, number, number, number];
function run(raw: [string, Box][], lines: [string, Box][]): [string, string][] {
  const r = runPython([join(ROOT, "test/support/line-spans.py"), HARNESS], { input: JSON.stringify({ raw, lines }) });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as [string, string][];
}

const UPPER: Box = [72, 100, 160, 110];
const LOWER: Box = [72, 112, 160, 122];

test("two lines that differ only in case each take the spans in their own box", { skip }, () => {
  const raw: [string, Box][] = [["Data Set", UPPER], ["DATA SET", LOWER]];
  // the layout model reads both lines the same way; the lines meet line_spans in either order
  assert.deepEqual(run(raw, [["data set", UPPER], ["data set", LOWER]]), [["pdf", "Data Set"], ["pdf", "DATA SET"]]);
  assert.deepEqual(run(raw, [["data set", LOWER], ["data set", UPPER]]), [["pdf", "DATA SET"], ["pdf", "Data Set"]]);
});

test("a line whose box holds the other line's text in another case keeps the layout model's spans", { skip }, () => {
  // the PDF's span in the lower box holds other letters: the case fold doesn't reach for the span above
  assert.deepEqual(run([["Data Set", UPPER], ["DATA SAT", LOWER]], [["data set", LOWER]]), [["layout", "data set"]]);
});

test("the line keeps the characters the PDF prints", { skip }, () => {
  assert.deepEqual(run([["BEHAVIOUR", UPPER]], [["BEHAViOUR", UPPER]]), [["pdf", "BEHAVIOUR"]]);
  assert.deepEqual(run([["𝒟 = {x}", UPPER]], [["D = {x}", UPPER]]), [["pdf", "𝒟 = {x}"]]);
  assert.deepEqual(run([["ℒ𝒲", UPPER]], [["LW", UPPER]]), [["pdf", "ℒ𝒲"]]);
});

test("a capital sigma counts as one letter in both sources, whether or not a space precedes it", { skip }, () => {
  // 2611.34867: the layout model's text runs "asΣ(r)" together, where the text layer has "as Σ(r)"; lower() made the
  // first a final ς and the second σ, so the line fell back to the layout model's spans, which print cmex parentheses
  // as U+FFFD
  assert.deepEqual(run([["set as Σ(r) ∝ r", UPPER]], [["setasΣ(r)∝r", UPPER]]), [["pdf", "set as Σ(r) ∝ r"]]);
  assert.deepEqual(run([["ΑΣ x", UPPER]], [["ας x", UPPER]]), [["pdf", "ΑΣ x"]], "and a final ς is a σ");
});

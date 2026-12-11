import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * Two characters in equations. A sum is the operator ∑ (U+2211) and a product ∏ (U+220F), never the Greek letters
 * Σ and Π, so a display holding a sum and a covariance Σ keeps them apart; TeX's cmex font prints the sum as "P" or
 * "X", the PDF route maps it, and the TeX route renders \sum. And a spacing accent TeX draws over a glyph (¯ before c
 * for \bar{c}) becomes that glyph's combining mark, c + U+0304, in the glyph string, the layout and the text. A capital
 * in TeX's msbm or cmsy font is the double-struck or calligraphic letter it prints (𝔼, 𝒟), not the plain letter its
 * slot holds, and the glyph check tells the two apart.
 * test/support/equation-chars.py runs the vendored harness on small synthetic displays.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const MACRON = String.fromCodePoint(0x304);
const SUM = String.fromCodePoint(0x2211); // N-ARY SUMMATION
const SIGMA = String.fromCodePoint(0x3a3); // GREEK CAPITAL LETTER SIGMA

type Out = {
  pdf_sum_sigma: string;
  pdf_glyphs: string;
  tex_sum_sigma: string;
  pdf_log_sum: string;
  pdf_macron: string;
  text_macron: string[];
  text_macron_raw: string[];
  pdf_alphabets: string;
  tex_alphabets: string;
  tex_vs_pdf: [boolean, Record<string, number>, Record<string, number>];
  glyph_alphabets: [string, string, boolean, Record<string, number>][];
  spacing: Record<string, string>;
};

function run(): Out {
  const r = runPython([join(ROOT, "test/support/equation-chars.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

const skip = !hasPython && "no python3 on this machine";

test("a sum and a covariance Σ stay two different characters on both routes", { skip }, () => {
  const out = run();
  assert.equal(out.pdf_sum_sigma, "∑_i Σ_{ii}x_i", "PDF route, layout from glyph positions");
  assert.equal(out.pdf_glyphs, "∑ i Σ ii x i", "PDF route, glyphs in text order");
  assert.equal(out.tex_sum_sigma, "∑_i Σ_{ii} x_i", "TeX route, texmath");
  for (const s of [out.pdf_sum_sigma, out.pdf_glyphs, out.tex_sum_sigma]) {
    assert.ok(s.includes(SUM) && s.includes(SIGMA), s);
  }
});

test("a sum keeps the space the text layer prints before it (log ∑_y)", { skip }, () => {
  // TeX's thin space after \log is narrower than the layout's gap test; the letter Σ followed the text layer, and ∑ does too
  assert.equal(run().pdf_log_sum, "log ∑_y x");
});

test("a bar drawn over c becomes c + U+0304, in the layout and in the text", { skip }, () => {
  const out = run();
  assert.deepEqual(out.text_macron_raw, ["¯", "c", "W"], "the text layer gives the bar first, in a span of its own");
  // the W, in cmsy, is the calligraphic 𝒲 it prints (2611.33402v1 Eq. (1)), in the display's layout as in the text
  assert.equal(out.pdf_macron, `c${MACRON}_𝒲`);
  // the bar's span is left empty and dropped
  assert.deepEqual(out.text_macron, [`c${MACRON}`, "𝒲"]);
});

test("a capital in msbm or cmsy is the letter it prints, on both routes, and the glyph check tells it from the plain one", {
  skip,
}, () => {
  const out = run();
  assert.equal(out.pdf_alphabets, "𝔼_{x∼𝒟}[ℒ]", "PDF route: msbm's E is 𝔼, cmsy's D and L are 𝒟 and ℒ");
  assert.equal(out.tex_alphabets, "𝔼_{x~𝒟}[ℒ]", "TeX route: \\mathbb and \\mathcal");
  assert.deepEqual(out.tex_vs_pdf, [true, {}, {}], "the TeX route's rendering passes against the PDF route's layout");
  const check = Object.fromEntries(out.glyph_alphabets.map(([r, g, ok, missing]) => [`${r} | ${g}`, [ok, missing]]));
  assert.deepEqual(check["D = {x} | 𝒟 = {x}"], [false, { "𝒟": 1 }], "a plain D where the PDF prints 𝒟 fails");
  assert.deepEqual(check["E_x[L] | 𝔼x[ℒ]"], [false, { "𝔼": 1, "ℒ": 1 }], "E for 𝔼 and L for ℒ fail");
  assert.deepEqual(check["R^d | ℝ𝑑"], [false, { "ℝ": 1 }]);
  assert.deepEqual(check["𝔼_x[ℒ] | 𝔼x[ℒ]"], [true, {}]);
  assert.deepEqual(check["s + t | 𝑠 + 𝑡"], [true, {}], "math italic is still the plain letter");
  assert.deepEqual(check["𝓓 | 𝒟"], [true, {}], "bold script counts as script");
});

test("upright letters join into one word only where the text layer prints no space between them", { skip }, () => {
  const { spacing } = run();
  // a math-italic Z reads as an ASCII letter; the space before it ended "log" in the text layer but not in the layout
  assert.equal(spacing.log_z, "log Z(x)", "2305.18290: log Z(x), not logZ(x)");
  assert.equal(spacing.split_word, "exp(x)", "a word split over two text-layer lines still joins");
  assert.equal(spacing.no_space, "softmax", "two spans with no space between them still join");
  assert.equal(spacing.lim, "lim_{ε→1}u(C)", "the limit stays on lim, not on a word limu");
  assert.equal(spacing.frac, "1/(d log P)", "a denominator holding spaces is written in parentheses");
});

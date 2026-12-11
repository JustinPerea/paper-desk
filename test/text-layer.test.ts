import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

/**
 * What the PDF route reads from the text layer where the layer misreads the print: a spacing accent before its
 * letter (¯g for ḡ), a small cap the font maps to lower case (BEHAViOUR), a calligraphic capital of TeX's math
 * symbol font read as a plain letter (L for ℒ), and a superscript or subscript the glyph boxes don't show. Table cells
 * read their words through pdftext.script_words, paragraphs through text_dict; both apply pdftext.as_printed.
 * test/support/text-layer.py runs the vendored harness on spans shaped like the six papers' (no PDF needed).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

type Out = {
  small_caps: Record<string, string>;
  as_printed: Record<string, { spans: string[]; traced: number }>;
  script_words: Record<string, string[]>;
  runin: Record<string, string | null>;
  place_marks: Record<string, string>;
};

function run(): Out {
  const r = runPython([join(ROOT, "test/support/text-layer.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Out;
}

const skip = !hasPython && "no python3 on this machine";

test("a lower-case letter in a word of small caps is a capital when its glyph is on the word's glyph-id offset", { skip }, () => {
  const out = run();
  assert.equal(out.small_caps["BEHAViOUR"], "BEHAVIOUR", "2611.26897v1 Table 4: the small-cap I mapped to i");
  // a real lower-case letter's glyph sits in another block, so its offset differs
  assert.equal(out.small_caps["LiDAR"], "LiDAR");
  assert.equal(out.small_caps["LLMs"], "LLMs");
  // fewer than three capitals, letters from two fonts, or a glyph the trace doesn't give: no evidence, no change
  assert.equal(out.small_caps["GiB"], "GiB");
  assert.equal(out.small_caps["mixed fonts"], "BEHAViOUR");
  assert.equal(out.small_caps["unknown glyph"], "BEHAViOUR");
  assert.deepEqual(out.as_printed["small caps"], { spans: ["for AGENT BEHAVIOUR"], traced: 1 });
});

test("a spacing accent joins its letter, and cmsy's capitals read as the calligraphic letters they print", { skip }, () => {
  const out = run();
  assert.deepEqual(out.as_printed["macron"]?.spans, ["ḡ"], "2611.33402v1 Table 6");
  // 2611.33402v1 Table 5's c̄ with a lowered calligraphic L; a roman L stays L
  assert.deepEqual(out.as_printed["calligraphic"]?.spans, ["c", "ℒ", " L", "𝒲"]);
  // no word that could be small caps: the page's glyph ids are not read
  assert.equal(out.as_printed["macron"]?.traced, 0);
  assert.equal(out.as_printed["calligraphic"]?.traced, 0);
});

test("the calligraphic letters are the ones the TeX route writes for \\mathcal", () => {
  const letters = "𝒜ℬ𝒞𝒟ℰℱ𝒢ℋℐ𝒥𝒦ℒℳ𝒩𝒪𝒫𝒬ℛ𝒮𝒯𝒰𝒱𝒲𝒳𝒴𝒵";
  for (const file of ["pdftext.py", "texmath.py"]) {
    assert.ok(readFileSync(join(HARNESS, file), "utf8").includes(letters), `${file} holds the \\mathcal letters`);
  }
});

test("a script is marked by its box, or by its baseline where the box shows nothing", { skip }, () => {
  const out = run();
  // 2611.33896v1 Table 1: the symbol font's box reaches below the base's box; its baseline is well above
  assert.deepEqual(out.script_words["LoopSpec*"], ["LoopSpec^{∗}"]);
  // the minus (symbol font) and the digit (roman) share one raised baseline: one script
  assert.deepEqual(out.script_words["10^-4"], ["10^{−4}"]);
  assert.deepEqual(out.script_words["tau_c"], ["τ_{c}"]);
  // the box still decides first: a script on cmex's sum (baseline at the glyph's top) and a shallow subscript
  assert.deepEqual(out.script_words["sum^d"], ["P^{d}"]);
  assert.deepEqual(out.script_words["d_model"], ["d_{model}"]);
  // a big delimiter's baseline is at the top of its box, so it never decides: N_c stays N_{c}, not a subscript "_{Nc}"
  assert.deepEqual(out.script_words["paren N_c"], ["\x14\x00", "N_{c}"]);
  // a symbol font's baseline sits lower in its box (0.45 of it in LM Math Symbols), and it does decide
  assert.deepEqual(out.script_words["symbol base_j"], ["⊤_{j}"]);
  // 2611.33402v1 Table 5's head: the bar joins c, cmsy's L and W are calligraphic, and they are subscripts
  assert.deepEqual(out.script_words["c-bar_L c-bar_W"], ["c̄_{ℒ}", "c̄_{𝒲}", "ḡ"]);
});

test("a combining mark the text layer writes after the glyph before it goes on the glyph its ink lies over", { skip }, () => {
  const m = run().place_marks;
  // 2611.26897v1: TeX draws \bar{\phi}'s macron before 𝜙; the text layer puts it after "mean"
  assert.equal(m["mean phi"], "mean 𝜙\u0304,");
  assert.equal(m["minus phi"], "− 𝜙\u0304)");
  // 2611.33896v1: \not before "=" is ≠ (U+2260) once the slash is on the "="
  assert.equal(m["not equal"], "j \u2260 y");
  // a hat over two glyphs (\widehat{\Pr}) and a mark with no measured ink stay where the text layer put them
  assert.equal(m["wide hat"], "∶\u0302 Pr");
  assert.equal(m["mean phi, no ink"], "mean\u0304 𝜙,");
  assert.equal(m["not equal, no ink"], "j\u0338 = y");
  // a mark already on its letter stays there, composed
  assert.equal(m["in place"], "\u00e9t");
  assert.equal(m["in place, no ink"], "e\u0301t");
});

/**
 * The same on the PDFs: pages of 2611.26897v1 (pages 6 and 21) and 2611.33896v1 (page 3), CC BY 4.0, cut to the lines
 * that hold a combining mark. The mark's ink comes from the embedded font's outline, so this needs PyMuPDF:
 * PAPER_EXTRACT_PYTHON names the harness's interpreter.
 */
const PY = process.env.PAPER_EXTRACT_PYTHON;
test("on the PDFs, each mark's ink puts it on its glyph: 𝜙̄ in text and in a display, and ≠; a wide hat stays", {
  skip: !PY && "PAPER_EXTRACT_PYTHON is not set",
}, () => {
  const files = ["marks-2611.26897v1.pdf", "marks-2611.33896v1.pdf"];
  const r = runPython([join(ROOT, "test/support/text-layer-pdf.py"), HARNESS, ...files.map((f) => join(ROOT, "test/fixtures", f))],
    { python: PY });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, string[][]>;
  assert.deepEqual(out["marks-2611.26897v1.pdf"], [
    [
      "this text as 𝜙(𝑟) = emb(𝜅(𝑟)), subtract the corpus mean 𝜙\u0304, and normalize:",
      "𝜙(𝑟) − 𝜙\u0304",
      "‖𝜙(𝑟) − 𝜙\u0304‖2",
    ],
    [
      "corpus description, use the available corpus. The mean in Equation (6) is 𝜙\u0304= |𝒟|−1 ∑",
      "𝜙(𝑟).",
      "𝜏",
      "= min{𝜏∶\u0302 Pr(𝐽= same ∣sim ≥𝜏) ≥𝑞},",
      "𝜏",
      "= max{𝜏∶\u0302 Pr(𝐽= different ∣sim ≤𝜏) ≥𝑞}.",
      "(11)",
    ],
  ]);
  assert.deepEqual(out["marks-2611.33896v1.pdf"], [
    ["and the drafts are accepted up to the first mismatch dj \u2260 yj, where the target model substitutes its own"],
  ]);
});

test("a bold title run into its paragraph is read as a run-in title; one printed alone on its line is not", { skip }, () => {
  const { runin } = run();
  assert.equal(runin["abstract"], "Abstract.", "2611.33896v1: the abstract runs in after a bold Abstract.");
  assert.equal(runin["paragraph"], "Residual Representations.", "1512.03385: text in the next layout line, same baseline");
  assert.equal(runin["no period"], "Pre-training data");
  assert.equal(runin["heading alone"], null, "a heading on its own line stays a heading");
  assert.equal(runin["bold word"], null);
  assert.equal(runin["all bold"], null);
  assert.equal(runin["regular start"], null);
  assert.equal(runin["long"], null);
});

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

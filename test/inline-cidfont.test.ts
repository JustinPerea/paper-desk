import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * glyphs.py finds the glyphs a Type0 font draws that the text layer maps to no character, through the font's CIDFont.
 * The CIDFont may be written inline in DescendantFonts (arXiv 2612.07781): it is then checked like a referenced one,
 * and the array's first "N 0 R", which there belongs to the CIDFont's own CIDSystemInfo, is never taken for it. Any
 * other DescendantFonts fails validation: validate.py reads the graded PDF's fonts itself, and the harness's list of
 * fonts it skipped (glyph_repair.fonts_unchecked) is information only. test/support/inline-cidfont.py builds the PDFs,
 * runs the glyph check and runs validate.py as a script, in the harness's Python environment (PAPER_EXTRACT_PYTHON,
 * which CI sets).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

interface Unchecked { xref: number; font: string; reason: string }
interface Form {
  extracted: string;
  ref: { xref: number | null; subtype: string | null };
  gaps: { xref: number; unmapped: number[]; mapped: Record<string, string> }[];
  unchecked: (Unchecked & { "is the font": boolean })[];
  repair: {
    text: string | null;
    unmapped: number;
    labelled_agent: number | null;
    fonts_unchecked: Unchecked[];
    warnings: string[];
    "input unchanged": boolean;
  };
  validate: { failures: string[]; lines: string[] };
}
type Out = Record<string, Form> & { "safe names": string[] };

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/inline-cidfont.py"), HARNESS], { python: PY!, timeout: 300_000 });
  assert.equal(r.status, 0, r.stderr);
  return (cached = JSON.parse(r.stdout) as Out);
}

const REASON = "its DescendantFonts is not one CIDFont";
const FAILURE = "fonts not checked for unmapped glyphs";
const line = (name: string) =>
  `- glyph check cannot read font 5 (${name}): ${REASON}. Glyphs it draws that the text layer maps to no character are not found or counted.`;
const warning = (name: string) => `WARNING glyphs: font 5 (${name}) not checked for glyphs without a character: ${REASON}`;

function readable(f: Form, form: string, gaps?: Form["gaps"]) {
  assert.equal(f.extracted, "ABC\u0004", `${form}: the fourth glyph extracts as its own code`);
  if (gaps) assert.deepEqual(f.gaps, gaps, `${form}: the same unmapped and mapped codes`);
  else assert.deepEqual(f.gaps.map((g) => [g.unmapped, g.mapped]), [[[4], { 1: "A", 2: "B", 3: "C" }]], form);
  assert.deepEqual(f.unchecked, [], form);
  assert.equal(f.repair.text, "ABCΩ", `${form}: work/text.pdf gives the agent's label`);
  assert.equal(f.repair.unmapped, 1, form);
  assert.equal(f.repair.labelled_agent, 1, form);
  assert.deepEqual(f.repair.warnings, [], form);
  assert.equal(f.repair["input unchanged"], true, form);
  assert.ok(!f.validate.failures.includes(FAILURE), `${form}: validation does not fail on the font`);
  assert.deepEqual(f.validate.lines, [], form);
}

test("one referenced CIDFont, in the array or in an array object of its own, is read and repaired", { skip }, () => {
  for (const form of ["one reference", "one reference, object"]) {
    const f = run()[form]!;
    assert.equal(f.ref.subtype, "/CIDFontType2", `${form}: _ref gives the CIDFont`);
    readable(f, form);
  }
});

test("a CIDFont written inline is checked like a referenced one, and the reference inside it is not taken for it", { skip }, () => {
  const out = run();
  for (const form of ["inline", "inline, object"]) {
    const f = out[form]!;
    // the first "N 0 R" in the array is the Ordering string of the CIDFont's CIDSystemInfo; renaming it as a font
    // stopped stage 2 ("not a dict (string)")
    assert.deepEqual(f.ref, { xref: null, subtype: null }, `${form}: _ref takes no object inside the array for the CIDFont`);
    readable(f, form, out["one reference"]!.gaps);
  }
});

test("validation fails on every Type0 font whose DescendantFonts is not one CIDFont, whatever the harness listed", { skip }, () => {
  const out = run();
  // the bundle's manifest lists no font as unchecked in every case: validate.py reads the PDF
  for (const form of ["two references", "two inline", "empty", "not a CIDFont", "inline, not a CIDFont"]) {
    const f = out[form]!;
    assert.ok(f.validate.failures.includes(FAILURE), `${form}: ${f.validate.failures.join(", ")}`);
    assert.deepEqual(f.validate.lines, [line("PaperDeskTest_Regular")], form);
    assert.deepEqual(f.gaps, [], form);
    assert.equal(f.repair.text, null, `${form}: no work/text.pdf`);
    assert.equal(f.repair["input unchanged"], true, form);
  }
  // with two entries MuPDF loads the font from the first, so the glyph check sees it and reports it as skipped
  for (const form of ["two references", "two inline"]) {
    const f = out[form]!;
    assert.equal(f.extracted, "ABC\u0004", form);
    assert.deepEqual(f.ref, { xref: null, subtype: null }, `${form}: _ref takes neither entry`);
    assert.deepEqual(f.unchecked, [{ xref: 5, font: "PaperDeskTest_Regular", reason: REASON, "is the font": true }], form);
    assert.deepEqual(f.repair.fonts_unchecked, [{ xref: 5, font: "PaperDeskTest_Regular", reason: REASON }], form);
    assert.deepEqual(f.repair.warnings, [warning("PaperDeskTest_Regular")], form);
  }
  // with none, with a string, or with a dictionary that is not a CIDFont, MuPDF cannot load the font: the text layer
  // gives the raw codes, and the glyph check never sees the font as one to check
  for (const form of ["empty", "not a CIDFont", "inline, not a CIDFont"]) {
    const f = out[form]!;
    assert.equal(f.extracted, "\u0000\u0001\u0000\u0002\u0000\u0003\u0000\u0004", form);
    assert.deepEqual(f.unchecked, [], form);
    assert.deepEqual(f.repair.warnings, [], form);
  }
});

test("a font's name reaches the run log and the report only as letters, digits and + . _ -", { skip }, () => {
  const out = run();
  assert.deepEqual(out["safe names"], ["CMR10", "PaperDeskTest_Regular", "x__l__h__" + "y".repeat(39)]);
  // the Type0 font's BaseFont is /Evil#28x#29#5Bl#5D#60*, which PyMuPDF reads as Evil(x)[l]`*
  const f = out["hostile name"]!;
  assert.ok(f.validate.failures.includes(FAILURE), `hostile name: ${f.validate.failures.join(", ")}`);
  assert.deepEqual(f.repair.warnings, [warning("Evil_x__l___")]);
  assert.deepEqual(f.validate.lines, [line("Evil_x__l___")]);
});

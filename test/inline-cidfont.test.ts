import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * glyphs.py finds the glyphs a Type0 font draws that the text layer maps to no character, through the font's CIDFont.
 * The CIDFont may be written inline in DescendantFonts (arXiv 2612.07781): it is then checked like a referenced one,
 * and the array's first "N 0 R", which there belongs to the CIDFont's own CIDSystemInfo, is never taken for it. A
 * DescendantFonts that is not one CIDFont is recorded, warned about, and fails validation. test/support/inline-cidfont.py
 * builds the PDFs and runs the checks in the harness's Python environment (PAPER_EXTRACT_PYTHON, which CI sets).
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
}
type Out = Record<string, Form> & {
  report: Record<"one skipped" | "none" | "hostile", [string[], string[]]>;
  "safe names": string[];
};

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/inline-cidfont.py"), HARNESS], { python: PY!, timeout: 300_000 });
  assert.equal(r.status, 0, r.stderr);
  return (cached = JSON.parse(r.stdout) as Out);
}

const REASON = "its DescendantFonts is not one CIDFont";

test("one referenced CIDFont, in the array or in an array object of its own, is read and repaired", { skip }, () => {
  for (const form of ["one reference", "one reference, object"]) {
    const f = run()[form]!;
    assert.equal(f.extracted, "ABC\u0004", `${form}: the fourth glyph extracts as its own code`);
    assert.equal(f.ref.subtype, "/CIDFontType2", `${form}: _ref gives the CIDFont`);
    assert.deepEqual(f.gaps.map((g) => [g.unmapped, g.mapped]), [[[4], { 1: "A", 2: "B", 3: "C" }]], form);
    assert.deepEqual(f.unchecked, [], form);
    assert.equal(f.repair.text, "ABCΩ", `${form}: work/text.pdf gives the agent's label`);
    assert.equal(f.repair.unmapped, 1, form);
    assert.equal(f.repair.labelled_agent, 1, form);
    assert.equal(f.repair["input unchanged"], true, form);
  }
});

test("a CIDFont written inline is checked like a referenced one, and the reference inside it is not taken for it", { skip }, () => {
  const out = run();
  for (const form of ["inline", "inline, object"]) {
    const f = out[form]!;
    assert.equal(f.extracted, "ABC\u0004", `${form}: MuPDF draws with the inline CIDFont`);
    // the first "N 0 R" in the array is the Ordering string of the CIDFont's CIDSystemInfo; renaming it as a font
    // stopped stage 2 ("not a dict (string)")
    assert.deepEqual(f.ref, { xref: null, subtype: null }, `${form}: _ref takes no object inside the array for the CIDFont`);
    assert.deepEqual(f.gaps, out["one reference"]!.gaps, `${form}: the same unmapped and mapped codes`);
    assert.deepEqual(f.unchecked, [], form);
    assert.equal(f.repair.text, "ABCΩ", `${form}: work/text.pdf gives the agent's label`);
    assert.equal(f.repair.unmapped, 1, form);
    assert.equal(f.repair.labelled_agent, 1, form);
    assert.deepEqual(f.repair.warnings, [], form);
    assert.equal(f.repair["input unchanged"], true, `${form}: the CIDFont is lifted in a copy only`);
  }
});

test("a DescendantFonts that is not one CIDFont is recorded and warned about, and fails validation", { skip }, () => {
  const out = run();
  for (const form of ["two references", "two inline"]) {
    const f = out[form]!;
    assert.equal(f.extracted, "ABC\u0004", form);
    assert.deepEqual(f.ref, { xref: null, subtype: null }, `${form}: _ref takes neither entry`);
    assert.deepEqual(f.gaps, [], form);
    assert.deepEqual(f.unchecked, [{ xref: 5, font: "PaperDeskTest_Regular", reason: REASON, "is the font": true }], form);
    assert.equal(f.repair.text, null, `${form}: no work/text.pdf`);
    assert.equal(f.repair.unmapped, 0, form);
    assert.deepEqual(f.repair.fonts_unchecked, [{ xref: 5, font: "PaperDeskTest_Regular", reason: REASON }], form);
    assert.deepEqual(f.repair.warnings, [
      `WARNING glyphs: font 5 (PaperDeskTest_Regular) not checked for glyphs without a character: ${REASON}`,
    ], form);
    assert.equal(f.repair["input unchanged"], true, form);
  }
  assert.deepEqual(out.report["one skipped"], [
    [`- glyph check skipped font 7 (F1): ${REASON}. Glyphs it draws that the text layer maps to no character are not found or counted.`],
    ["fonts not checked for unmapped glyphs"],
  ]);
  assert.deepEqual(out.report.none, [[], []]);
});

test("a font's name reaches the run log and the report only as letters, digits and + . _ -", { skip }, () => {
  const out = run();
  assert.deepEqual(out["safe names"], ["CMR10", "PaperDeskTest_Regular", "x__l__h__" + "y".repeat(39)]);
  assert.deepEqual(out.report.hostile, [
    [`- glyph check skipped font 7_ _x__https___e.example_ (A_B___b_): ${REASON}. Glyphs it draws that the text layer maps to no character are not found or counted.`],
    ["fonts not checked for unmapped glyphs"],
  ]);
});

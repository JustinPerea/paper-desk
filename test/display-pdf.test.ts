import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * Displays the PDF route rebuilds from where the PDF draws each glyph (eqlayout) hold the characters the PDF prints:
 * the calligraphic and double-struck capitals of TeX's symbol fonts as themselves, and each mark on the glyph its ink
 * lies over. The glyph check holds a rendering to those characters. The fixtures are pages of 2611.33896v1 (page 3, cut
 * to its display (2)) and 2611.26897v1 (page 6), CC BY 4.0; see test/fixtures/README.md. test/support/display-pdf.py
 * reads them with PyMuPDF: PAPER_EXTRACT_PYTHON names the harness's interpreter.
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const MACRON = String.fromCodePoint(0x304);

type Check = [boolean, Record<string, number>, Record<string, number>];
type Display = { layout: string; glyphs: string; checks: Check[] };

function displays(reqs: { pdf: string; page: number; box: number[]; renderings?: string[] }[]): Display[] {
  const req = reqs.map((r) => ({ ...r, pdf: join(ROOT, "test/fixtures", r.pdf) }));
  const r = runPython([join(ROOT, "test/support/display-pdf.py"), HARNESS, JSON.stringify(req)], { python: PY });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Display[];
}

const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

test("a display keeps the calligraphic ℒ and double-struck 𝔼 it prints, and a plain L or E fails the check", { skip }, () => {
  // ℒ in Latin Modern's math symbol font and 𝔼 in msbm both read as plain letters in the text layer
  const plain = "L_{loop}(θ) := E_x[∑_t ∑_{r=1}^R λ_r CE(g(z_r^t), x^{t+1})], (2)";
  const [d] = displays([{ pdf: "alphabets-2611.33896v1.pdf", page: 1, box: [212, 389, 548, 419], renderings: [plain] }]);
  assert.equal(d.layout, "ℒ_{loop}(θ) := 𝔼_x[∑_t ∑_{r=1}^R λ_r CE(g(z_r^t), x^{t+1})], (2)");
  assert.ok(d.glyphs.startsWith("ℒloop(θ) := 𝔼x"), d.glyphs);
  assert.deepEqual(d.checks[0], [true, {}, {}], "the rebuilt display passes against the printed glyphs");
  assert.deepEqual(d.checks[1], [false, { "ℒ": 1, "𝔼": 1 }, { L: 1, E: 1 }], "the plain letters fail");
});

test("a bar on the top edge of a display's box stays on its glyph (2611.26897v1's display (6))", { skip }, () => {
  // the numerator's glyphs start half a point above the box, and PyMuPDF's clip drops the zero-width bar there
  const [d] = displays([{ pdf: "marks-2611.26897v1.pdf", page: 1, box: [179, 358, 534, 385] }]);
  assert.equal(d.layout, `𝜙(𝑟) − 𝜙${MACRON}\n‖𝜙(𝑟) − 𝜙${MACRON}‖_2`);
  assert.deepEqual(d.checks[0], [true, {}, {}]);
});

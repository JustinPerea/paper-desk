import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * eqlayout.py rebuilds a display from where the PDF draws each glyph, and joins neighbouring letters into words. The
 * text layer gives a math italic letter as a plain one, so in 2611.33402v1's equation (3) the upright "max" and the
 * italic "d" a thin space after it became one word, "maxd", which took max's limit and failed the glyph check.
 * Letters join only when both are upright or both italic. test/support/operator-words.py draws displays with
 * PyMuPDF's standard fonts and lays them out, in the harness's Python environment (PAPER_EXTRACT_PYTHON, which CI
 * sets).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

let cached: Record<string, string | boolean[]> | undefined;
function run(): Record<string, string | boolean[]> {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/operator-words.py"), HARNESS], { python: PY!, timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
  return (cached = JSON.parse(r.stdout) as Record<string, string | boolean[]>);
}

test("the text layer marks Times-Italic and Helvetica-Oblique italic, and their roman fonts not", { skip }, () => {
  assert.deepEqual(run()["italic flags"], [false, true, false, true]);
});

test("an upright operator name and the italic variable after it are two words, and the limit stays with the operator", { skip }, () => {
  const out = run();
  assert.equal(out["max_i d"], "max_i d");
  assert.equal(out["lim_n u"], "lim_n u");
});

test("letters of one style stay one word: all upright, a ligature from a second upright font, two italic fonts", { skip }, () => {
  const out = run();
  assert.equal(out["max d upright"], "maxd_i");
  assert.equal(out["diff, ff from another font"], "diffx_t");
  assert.equal(out["two italic fonts"], "abc_k");
});

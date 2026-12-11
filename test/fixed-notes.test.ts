import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runPython } from "./support/python";

/**
 * The note the PDF route writes under a display that no engine proposed LaTeX for (every display in the sandbox,
 * which has no Docling) comes from harness/fixed_notes.py, and validate.py excuses that note from its inserted-text
 * check only as a whole line, from the same module, naming a crop the bundle holds. Before, the note counted as text
 * the paper does not print on any paper whose own words covered less than half of it. test/support/fixed-notes.py
 * draws a one-page paper with a display, runs assemble_pdf.py and validate.py on it, then writes each form of the
 * note in place of the one assemble_pdf.py wrote and runs validate.py again, in the harness's Python environment
 * (PAPER_EXTRACT_PYTHON, which CI sets).
 */
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");
const PY = process.env.PAPER_EXTRACT_PYTHON;
const skip = !PY && "PAPER_EXTRACT_PYTHON is not set";

interface Verdict { failures: string[]; "inserted lines": number[] }
type Out = Record<string, Verdict & { validate?: number }> & {
  notes: { layout: string; "text-layer order": string };
  assemble_pdf: number;
  validate: number;
  written: string[];
  "as written": Verdict & { "note line": number };
};

let cached: Out | undefined;
function run(): Out {
  if (cached) return cached;
  const r = runPython([join(ROOT, "test/support/fixed-notes.py"), HARNESS], { python: PY!, timeout: 300_000 });
  assert.equal(r.status, 0, r.stderr);
  return (cached = JSON.parse(r.stdout) as Out);
}

test("the PDF route writes the display note word for word from fixed_notes, as it did before the note moved there", { skip }, () => {
  const out = run();
  assert.equal(out.assemble_pdf, 0);
  assert.deepEqual(out.written, [out.notes.layout]);
  // the line the PDF route wrote for 2611.33791v1's first display before this change
  const before = readFileSync(join(ROOT, "test/fixtures/figure-input/2611.33791v1/out/paper.md"), "utf8").split("\n")[286];
  assert.equal(out.notes.layout, before);
});

test("validation excuses the note, either form, as a whole line", { skip }, () => {
  const out = run();
  assert.equal(out.validate, 0);
  assert.deepEqual(out["as written"], { failures: [], "inserted lines": [], "note line": 22 });
  for (const form of ["layout", "text-layer order", "another display's crop"]) {
    assert.deepEqual(out[form], { failures: [], "inserted lines": [] }, form);
  }
});

test("any other wording on the note's line counts as inserted text", { skip }, () => {
  const out = run();
  const line = out["as written"]["note line"];
  // a crop the bundle does not hold is a note the run made up; a display number has at most four digits
  for (const form of ["a word changed", "a sentence after it", "a sentence before it", "words in the crop",
    "a crop not in the bundle", "a five-digit display number", "Docling's mismatch note"]) {
    assert.deepEqual(out[form], { failures: ["inserted/ungrounded text"], "inserted lines": [line] }, form);
  }
});

test("the crop the note names is a regular file in out/, reached through no link, its number in ASCII digits", { skip }, () => {
  const out = run();
  const line = out["as written"]["note line"];
  // a folder or a link under the crop's name holds no crop; eq١٢.png has a file but its digits are Arabic-Indic
  for (const form of ["a folder named as the crop", "a link to a crop outside out", "a link to a crop in out",
    "Arabic-Indic digits"]) {
    assert.deepEqual(out[form], { failures: ["inserted/ungrounded text"], "inserted lines": [line] }, form);
  }
  // out/equations a link to a folder in out/ holding eq1.png: the note as written is not excused
  assert.deepEqual(out["a linked equations folder"],
    { validate: 1, failures: ["inserted/ungrounded text"], "inserted lines": [line] });
});

test("a crop folder validation cannot read leaves the note counted, and the report is still written", { skip }, (t) => {
  const out = run();
  if (!out["an unreadable equations folder"]) return t.skip("running as root, who reads any folder");
  assert.deepEqual(out["an unreadable equations folder"],
    { validate: 1, failures: ["inserted/ungrounded text"], "inserted lines": [out["as written"]["note line"]] });
});

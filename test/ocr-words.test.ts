import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasPython, runPython } from "./support/python";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const HARNESS = join(ROOT, "agent/subagents/extractor/sandbox/workspace/paper_extract/harness");

/**
 * A vector figure's OCR check fails on a word OCR reads in the render, at high confidence, that the paper prints
 * somewhere but neither the figure's text layer nor its transcription holds: text drawn as outlines. OCR can split one
 * printed word in two, so a word counts as in the text layer when it is a whole part of a printed word (a run of 4+
 * letters, split at a camelCase boundary as well as at non-letters), and only then. Each camelCase case fails when its
 * boundary is not split; the hyphen and digit cases pass without any boundary rule, through the lowercased text.
 */
test("an OCR word is in a figure's text layer when it is a whole part of a printed word, not any substring", { skip: !hasPython }, () => {
  const r = runPython([join(ROOT, "test/support/ocr_words_cases.py"), HARNESS]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, Record<string, number>>;
  assert.deepEqual(out, {
    "a camelCase word read as two words": {},
    "the same split with capitals": {},
    "the parts of a hyphenated word": {},
    "a part after a digit": {},
    "a substring that is not a part": { tract: 96 },
    "the start of a longer lowercase word": { extract: 96 },
    "a word the figure doesn't print at all": { extract: 96 },
    "a word the paper prints nowhere": {},
    "the whole word, as before": {},
  });
});

/**
 * The figure checks echo the words agent/ocr_misreads.json excuses. Only words OCR read in the figure and the
 * transcription lacks are echoed, so an entry holding markup, a line end, a link or a word OCR didn't read never
 * reaches the report.
 */
test("the excused words echoed are OCR's own words, whatever agent/ocr_misreads.json holds", { skip: !hasPython }, () => {
  const dir = mkdtempSync(join(tmpdir(), "paper-desk-ocr-verdict-"));
  try {
    const r = runPython([join(ROOT, "test/support/ocr_verdict_cases.py"), HARNESS, dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), { strong: [], weak: [], excused: ["accuracy", "noise"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
